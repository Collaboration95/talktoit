"""Month-first single days, such as "May 19, 2026", and the one-day step count question."""

from __future__ import annotations

from collections.abc import Iterator
from datetime import date, datetime
from typing import Any

import duckdb
import pytest

from app.db.data_profile import DataProfile
from app.db.schema import SQL_CREATE_TABLES
from app.llm.local_planner import plan_local_question
from app.llm.tools import dispatch_tool
from tests.bench import bench_numeric_timezones as numeric


def _profile(latest_date: date | None = date(2026, 6, 10)) -> DataProfile:
    return DataProfile(
        first_date=date(2026, 3, 9) if latest_date else None,
        latest_date=latest_date,
        workout_types=("Running", "Cycling", "Traditional Strength Training"),
        metrics=("Steps", "Resting HR"),
    )


def _steps_on(day: str) -> dict[str, Any]:
    bounds = {"start_date": day, "end_date": day}
    return {
        "tool_name": "get_trend",
        "arguments": {"metric_id": "steps", "granularity": "day", **bounds},
    }


@pytest.mark.parametrize(
    ("question", "day"),
    [
        ("How many steps did I take on May 19, 2026?", "2026-05-19"),
        ("How many steps did I walk on May 19 2026?", "2026-05-19"),
        ("How many steps did I take on May 3rd, 2026?", "2026-05-03"),
        ("How many steps did I take on May 22nd 2026?", "2026-05-22"),
        ("How many steps did I take on May 11th, 2026?", "2026-05-11"),
        ("How many steps did I take on 19 May 2026?", "2026-05-19"),
        ("How many steps did I take on 2026-05-19?", "2026-05-19"),
        ("Show daily steps on June 9, 2026", "2026-06-09"),
        ("How many steps did I take on Jun 9, 2026?", "2026-06-09"),
        ("May I see my daily steps on May 19, 2026?", "2026-05-19"),
        ("Show my steps on February 29th, 2024", "2024-02-29"),
    ],
)
def test_one_day_step_questions_plan_that_day(question: str, day: str) -> None:
    assert plan_local_question(question, _profile()) == _steps_on(day)
    # A complete date supplies its own year, with or without an import.
    assert plan_local_question(question, _profile(latest_date=None)) == _steps_on(day)


def test_month_first_day_reaches_sleep() -> None:
    assert plan_local_question("Show my daily sleep on May 19, 2026", _profile()) == {
        "tool_name": "get_sleep_trend",
        "arguments": {"start_date": "2026-05-19", "end_date": "2026-05-19", "granularity": "day"},
    }


@pytest.mark.parametrize(
    "question",
    [
        # A missing year is never taken from the import, the clock or the browser.
        "How many steps did I take on May 19?",
        "How many steps did I take on May 19th?",
        "May I see my daily steps in May?",
        # Impossible days and malformed ordinals.
        "How many steps did I take on May 32, 2026?",
        "How many steps did I take on June 31, 2026?",
        "How many steps did I take on Jun 31, 2026?",
        "How many steps did I take on February 29, 2026?",
        "How many steps did I take on May 0, 2026?",
        "How many steps did I take on May 3th, 2026?",
        "How many steps did I take on May 11st, 2026?",
        "How many steps did I take on May 03rd, 2026?",
        "How many steps did I take on 19th May 2026?",
        # Ambiguous or unsupported spellings.
        "How many steps did I take on 05/19/2026?",
        "How many steps did I take on Jun. 9, 2026?",
        "How many steps did I take on May 19, 26?",
        "How many steps did I take on May ١٩, 2026?",
        "How many steps did I take on Tuesday, May 19, 2026?",
        "How many steps did I take on December 31, 9999?",
        # Mixed or competing dates.
        "How many steps did I take on May 19, 2026 and May 20, 2026?",
        "How many steps did I take on May 19, 2026 last week?",
        "How many steps did I take on May 19, 2026 in May 2026?",
        "Show my daily steps on May 19, 2026 from May 10-12, 2026",
        "Show my daily steps from 2026-05-10 to 2026-05-12 on May 19, 2026",
        "On May 19, 2026 show my daily steps",
        # Details that one day's step count cannot represent.
        "How many steps did I take on my run on May 19, 2026?",
        "How many steps did I take on May 19, 2026 from my iPhone?",
        "How many steps did I take on average on May 19, 2026?",
        "How many steps did I take on May 19, 2026 weekly?",
        "How many steps did I run on May 19, 2026?",
    ],
)
def test_unrepresentable_month_first_requests_clarify_locally(question: str) -> None:
    plan = plan_local_question(question, _profile())
    assert plan is not None and plan["tool_name"] == "get_fallback_answer"
    assert plan["arguments"]["reason"] == "clarification_needed"


def test_missing_year_without_an_import_still_clarifies() -> None:
    plan = plan_local_question("How many steps did I take on May 19?", _profile(None))
    assert plan is not None and plan["arguments"]["reason"] == "clarification_needed"


@pytest.mark.parametrize(
    ("question", "tool"),
    [
        ("How many steps did I take last week?", "get_step_total"),
        ("How many steps did I take in May 2026?", "get_step_total"),
        ("How many steps did I take over the last 7 days?", "get_step_total"),
        # The range grammar has no "May 15 to May 21" form, so it is never guessed.
        ("How many steps did I take from May 15 to May 21, 2026?", "get_fallback_answer"),
    ],
)
def test_multi_day_step_totals_are_not_planned_as_one_day(question: str, tool: str) -> None:
    """A total over several days is not one trend value; it is a period total or a question."""
    plan = plan_local_question(question, _profile())
    assert plan is not None and plan["tool_name"] == tool


@pytest.fixture
def steps_db() -> Iterator[duckdb.DuckDBPyConnection]:
    conn = duckdb.connect(":memory:", config={"threads": 1})
    conn.execute(SQL_CREATE_TABLES)
    # UTC rows: a recorded zero on 19 May in Singapore. The other row is 20 May
    # in UTC but 21 May in Singapore, so 20 May has no record.
    numeric.insert_rows(
        conn,
        [
            (numeric.STEPS, datetime(2026, 5, 19, 2), 0.0),
            (numeric.STEPS, datetime(2026, 5, 20, 16, 30), 500.0),
        ],
    )
    yield conn
    conn.close()


@pytest.mark.parametrize(
    ("question", "value"),
    [
        ("How many steps did I take on May 19, 2026?", 0.0),
        # Chat then answers that no matching measurements were found.
        ("How many steps did I take on May 20, 2026?", None),
    ],
)
def test_one_day_step_count_keeps_zero_apart_from_no_record(
    steps_db: duckdb.DuckDBPyConnection, question: str, value: float | None
) -> None:
    plan = plan_local_question(question, _profile())
    assert plan is not None
    template_id, payload = dispatch_tool(plan["tool_name"], plan["arguments"], steps_db, question)
    assert template_id == "trend_chart"
    assert payload["series"] == [{"bucket": plan["arguments"]["start_date"], "value": value}]
