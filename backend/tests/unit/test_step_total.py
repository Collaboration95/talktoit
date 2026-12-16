"""Local period step totals: contract, summation, planning, follow-ups and plain text."""

from __future__ import annotations

import json
import sqlite3
from collections.abc import Sequence
from datetime import date, datetime, timedelta
from typing import Any

import duckdb
import pytest
from pydantic import ValidationError

from app.analytics.registry import QUERY_REGISTRY, execute_step_total
from app.cli.render import render_response
from app.db.data_profile import DataProfile
from app.db.queries import step_total_from_daily_trend
from app.db.schema import SQL_CREATE_TABLES
from app.llm.answer_facts import step_total_narrative
from app.llm.answer_metadata import bind_answer_metadata
from app.llm.cache_keys import snapshot_plan
from app.llm.followup_history import UNUSABLE_PARENT_MESSAGE, resolve_conversation_followup
from app.llm.followups import FollowupContext, resolve_followup, step_total_comparison_guidance
from app.llm.local_planner import plan_local_question
from app.llm.provider_projection import narration_projection
from app.llm.semantic_candidates import plan_fingerprint
from app.llm.tools import (
    REMOTE_TOOL_NAMES,
    TOOL_NAMES,
    TOOL_SCHEMAS,
    dispatch_tool,
    validate_strict_tool_args,
)
from app.models.chat import ChatResponse, ResponseMetadata
from app.models.templates import StepTotalData, TrendChartData, TrendPoint
from app.presentation import format_step_total
from app.state.app_state import (  # pyright: ignore[reportPrivateUsage]
    AppStateRepository,
    DatasetVersion,
    _response_matches,
)

NOTE = "Step totals include all sources. Two devices can count the same steps."
PROFILE = DataProfile(date(2026, 3, 9), date(2026, 6, 10), ("Running",), ("steps",))
MAY = {"start_date": "2026-05-01", "end_date": "2026-05-31"}
PAYLOAD = {**MAY, "title": "Step total", "total_steps": 300868.0}
PAYLOAD |= {"observed_days": 29, "requested_days": 31}


def _daily(start: date, values: Sequence[float | None]) -> TrendChartData:
    series = [
        TrendPoint(bucket=(start + timedelta(days=i)).isoformat(), value=value)
        for i, value in enumerate(values)
    ]
    return TrendChartData(
        title="Steps Trend",
        metric_label="Steps",
        metric_unit="count",
        granularity="day",
        series=series,
    )


@pytest.mark.parametrize(
    ("value", "text"),
    [
        (300868, "300,868 steps"),
        (300868.0, "300,868 steps"),
        (1, "1 step"),
        (1.0, "1 step"),
        (0, "0 steps"),
        (-0.0, "0 steps"),
        (1.5, "1.5 steps"),
        (1.005, "1.01 steps"),
        (2.675, "2.68 steps"),
        (1.004, "1 step"),
        (0.999, "1 step"),
        (0.004, "<0.01 steps"),
        (0.005, "<0.01 steps"),
        (0.009, "<0.01 steps"),
        (0.0099999, "<0.01 steps"),
        (1e-7, "<0.01 steps"),
        (0.01, "0.01 steps"),
        (0.014, "0.01 steps"),
        (0.015, "0.02 steps"),
        (12345.678, "12,345.68 steps"),
        (1234.1, "1,234.1 steps"),
        (1e16, "10,000,000,000,000,000 steps"),
    ],
)
def test_step_totals_round_half_up_from_their_decimal_form(value: float, text: str) -> None:
    assert format_step_total(value) == text


@pytest.mark.parametrize("value", [True, -1, -0.004, float("inf"), float("nan"), "1"])
def test_step_total_format_rejects_values_that_are_not_measured_totals(value: Any) -> None:
    with pytest.raises(ValueError):
        format_step_total(value)


def test_step_total_payload_contract_round_trips_through_the_envelope() -> None:
    response = ChatResponse(template_id="step_total", data=PAYLOAD, narrative="")
    assert response.data == PAYLOAD
    assert StepTotalData.model_validate({**PAYLOAD, "total_steps": 300868}).total_steps == 300868


@pytest.mark.parametrize(
    "change",
    [
        {"requested_days": 30},
        {"observed_days": 32, "requested_days": 31},
        {"observed_days": 0},
        {"observed_days": True},
        {"total_steps": -1.0},
        {"total_steps": float("inf")},
        {"total_steps": float("nan")},
        {"total_steps": "300868"},
        {"end_date": "2026-05-01", "requested_days": 1},
        {"end_date": "2027-05-02", "requested_days": 367},
        {"start_date": "2026-06-01", "end_date": "2026-05-31"},
        {"start_date": "2026-5-01"},
        {"end_date": None},
        {"title": " "},
        {"title": "Steps total"},
        {"extra": 1},
    ],
)
def test_step_total_payload_rejects_inconsistent_or_unbounded_fields(change: dict) -> None:
    with pytest.raises(ValidationError):
        ChatResponse(template_id="step_total", data={**PAYLOAD, **change}, narrative="")


def test_daily_step_series_sums_recorded_days_and_counts_a_recorded_zero() -> None:
    start = date(2026, 5, 18)
    total = step_total_from_daily_trend(
        _daily(start, [9000.5, 0.0, None, 8000.25, 7000.0, -0.0, 0.25]), start, date(2026, 5, 24)
    )
    assert total is not None
    assert (total.total_steps, total.observed_days, total.requested_days) == (24001.0, 6, 7)
    missing = step_total_from_daily_trend(_daily(start, [None, None]), start, date(2026, 5, 19))
    assert missing is None
    zero = step_total_from_daily_trend(_daily(start, [-0.0, None]), start, date(2026, 5, 19))
    assert zero is not None and str(zero.total_steps) == "0.0" and zero.observed_days == 1


@pytest.mark.parametrize(
    ("values", "end"),
    [
        ([1.0, -1.0], date(2026, 5, 2)),
        ([1.0, float("inf")], date(2026, 5, 2)),
        ([1.0, float("nan")], date(2026, 5, 2)),
        ([1e308, 1e308], date(2026, 5, 2)),
        ([1.0, 2.0], date(2026, 5, 3)),  # a requested day is absent
        ([1.0, 2.0, 3.0], date(2026, 5, 2)),  # an extra day
        ([1.0], date(2026, 5, 1)),  # one day is a trend value, not a total
    ],
)
def test_daily_step_series_never_manufactures_a_total(values: list[float], end: date) -> None:
    with pytest.raises(ValueError):
        step_total_from_daily_trend(_daily(date(2026, 5, 1), values), date(2026, 5, 1), end)


def test_daily_step_series_rejects_duplicate_reordered_or_other_metric_buckets() -> None:
    start, end = date(2026, 5, 1), date(2026, 5, 2)
    trend = _daily(start, [1.0, 2.0])
    swapped = trend.model_copy(update={"series": trend.series[::-1]})
    duplicated = trend.model_copy(update={"series": [trend.series[0], trend.series[0]]})
    for invalid in (
        swapped,
        duplicated,
        trend.model_copy(update={"granularity": "week"}),
        trend.model_copy(update={"metric_label": "Active Energy", "metric_unit": "kJ"}),
    ):
        with pytest.raises(ValueError):
            step_total_from_daily_trend(invalid, start, end)


def _records_db(rows: list[tuple[str, str | None, float | None]]) -> duckdb.DuckDBPyConnection:
    conn = duckdb.connect(":memory:")
    conn.execute(SQL_CREATE_TABLES)
    for idx, (local_start, unit, value) in enumerate(rows, 1):
        utc = datetime.fromisoformat(local_start) - timedelta(hours=8)
        conn.execute(
            "INSERT INTO records (id, type, source_name, unit, start_date, end_date, value) "
            "VALUES (?, 'HKQuantityTypeIdentifierStepCount', ?, ?, ?, ?, ?)",
            [idx, f"source {idx % 2}", unit, utc, utc, value],
        )
    return conn


class _CountingConnection:
    def __init__(self, conn: duckdb.DuckDBPyConnection) -> None:
        self.conn, self.calls = conn, 0

    def execute(self, *args: Any) -> duckdb.DuckDBPyConnection:
        self.calls += 1
        return self.conn.execute(*args)


def test_step_total_reuses_one_daily_trend_query_with_local_days_and_all_sources() -> None:
    conn = _records_db(
        [
            ("2026-05-18T00:00:00", "count", 4000.0),
            ("2026-05-18T23:59:59", None, 1000.0),  # second source, same local day
            ("2026-05-19T07:00:00", "count", 0.0),  # recorded zero
            ("2026-05-20T08:00:00", "km", 99.0),  # not a step unit
            ("2026-05-21T00:00:00", "count", 2500.5),
            ("2026-05-25T00:00:00", "count", 7777.0),  # after the period
        ]
    )
    counted = _CountingConnection(conn)
    total = execute_step_total(counted, {"start": date(2026, 5, 18), "end": date(2026, 5, 24)})
    assert counted.calls == 1
    assert total is not None
    assert (total.total_steps, total.observed_days, total.requested_days) == (7500.5, 3, 7)
    none = execute_step_total(conn, {"start": date(2025, 5, 18), "end": date(2025, 5, 24)})
    assert none is None
    assert QUERY_REGISTRY["step_total"].input_fields == ("start", "end")


def test_step_total_tool_is_local_only_and_reports_an_empty_period_as_missing() -> None:
    assert "get_step_total" in TOOL_NAMES and "get_step_total" not in REMOTE_TOOL_NAMES
    assert "get_step_total" not in {schema["function"]["name"] for schema in TOOL_SCHEMAS}
    with pytest.raises(ValueError, match="remain local"):
        narration_projection("How many steps?", "get_step_total", PAYLOAD)
    with pytest.raises(ValueError, match="remain local"):
        narration_projection("How many steps?", "get_trend", PAYLOAD, template_id="step_total")
    conn = _records_db([("2026-05-18T09:00:00", "count", 10.0)])
    question = "How many steps did I take in May 2025?"
    template_id, data = dispatch_tool(
        "get_step_total", {"start_date": "2025-05-01", "end_date": "2025-05-31"}, conn, question
    )
    assert (template_id, data["reason"]) == ("fallback", "no_matching_data")
    assert data["text"] == (
        "No step readings to show for 1 May 2025 to 31 May 2025. "
        "Try another date range or check your import in Settings."
    )
    assert "recorded" not in data["text"].lower()

    excluded_conn = _records_db(
        [
            ("2026-05-01T08:00:00", "count", -120.0),
            ("2026-05-02T08:00:00", "km", 99.0),
            ("2026-05-05T08:00:00", "count", 0.0),
        ]
    )
    excl_tpl, excl_data = dispatch_tool(
        "get_step_total",
        {"start_date": "2026-05-01", "end_date": "2026-05-03"},
        excluded_conn,
        "How many steps did I take from 2026-05-01 to 2026-05-03?",
    )
    assert (excl_tpl, excl_data["reason"]) == ("fallback", "no_matching_data")
    assert excl_data["text"] == (
        "No step readings to show for 1 May 2026 to 3 May 2026. "
        "Try another date range or check your import in Settings."
    )
    assert "recorded" not in excl_data["text"].lower()
    zero_tpl, zero_data = dispatch_tool(
        "get_step_total",
        {"start_date": "2026-05-03", "end_date": "2026-05-05"},
        excluded_conn,
        "How many steps did I take from 2026-05-03 to 2026-05-05?",
    )
    assert zero_tpl == "step_total"
    assert (
        zero_data["total_steps"],
        zero_data["observed_days"],
        zero_data["requested_days"],
    ) == (0.0, 1, 3)


@pytest.mark.parametrize(
    "args",
    [
        {"start_date": "2026-05-01"},
        {"start_date": "2026-05-01", "end_date": "2026-05-01"},
        {"start_date": "2025-05-01", "end_date": "2026-05-02"},
        {"start_date": "2026-05-31", "end_date": "2026-05-01"},
        {"start_date": "2026-05-01", "end_date": 20260531},
        {**MAY, "granularity": "day"},
        {"start_date": "0001-01-01", "end_date": "0001-01-02"},
    ],
)
def test_step_total_arguments_are_strict(args: dict[str, Any]) -> None:
    assert validate_strict_tool_args("get_step_total", args) is None
    with pytest.raises(ValidationError):
        dispatch_tool("get_step_total", args, duckdb.connect(":memory:"), "q")


def test_semantic_reuse_requires_both_dates_to_match() -> None:
    may = plan_fingerprint("get_step_total", MAY)
    assert may == plan_fingerprint("get_step_total", {**MAY, "ignored": 1})
    assert may != plan_fingerprint("get_step_total", {**MAY, "end_date": "2026-05-30"})
    assert may != plan_fingerprint("get_step_total", {**MAY, "start_date": "2026-05-02"})


def test_step_total_narrative_states_dates_coverage_and_gaps_without_the_source_note() -> None:
    partial = step_total_narrative(PAYLOAD)
    assert partial == (
        "1 May 2026 to 31 May 2026 · 300,868 steps recorded on 29 of 31 days. "
        "Days without step data are not estimated."
    )
    full = {**PAYLOAD, "end_date": "2026-05-07", "observed_days": 7, "requested_days": 7}
    assert step_total_narrative(full | {"total_steps": 1.0}) == (
        "1 May 2026 to 7 May 2026 · 1 step recorded on all 7 days."
    )
    zero = {**full, "total_steps": 0.0, "observed_days": 1}
    assert step_total_narrative(zero).startswith("1 May 2026 to 7 May 2026 · 0 steps recorded on 1")
    assert NOTE not in partial


_TOTALS = [
    ("How many steps did I take last week?", "2026-06-01", "2026-06-07"),
    ("how many steps did i walk this week", "2026-06-08", "2026-06-10"),
    ("How many steps did I take over the last 7 days?", "2026-06-04", "2026-06-10"),
    ("How many steps did I take in the past 30 days?", "2026-05-12", "2026-06-10"),
    ("How many steps did I take from 2026-06-04 to 2026-06-10?", "2026-06-04", "2026-06-10"),
    ("How many steps did I take in May 2026?", "2026-05-01", "2026-05-31"),
    ("How many steps did I take in total last month?", "2026-05-01", "2026-05-31"),
    ("How many steps did I take last week in total?", "2026-06-01", "2026-06-07"),
    ("Total steps from 2026-05-18 to 2026-05-24", "2026-05-18", "2026-05-24"),
    ("Please show my total steps this month.", "2026-06-01", "2026-06-10"),
    ("What was my total step count this year?", "2026-01-01", "2026-06-10"),
    ("Total steps last year", "2025-01-01", "2025-12-31"),
    ("Total steps from 2024-02-28 to 2024-03-01", "2024-02-28", "2024-03-01"),
    ("Total steps from 2025-06-10 to 2026-06-10", "2025-06-10", "2026-06-10"),
]


@pytest.mark.parametrize(("question", "start", "end"), _TOTALS)
def test_clear_step_total_questions_plan_one_inclusive_period(
    question: str, start: str, end: str
) -> None:
    plan = plan_local_question(question, PROFILE)
    assert plan == {
        "tool_name": "get_step_total",
        "arguments": {"start_date": start, "end_date": end},
    }


@pytest.mark.parametrize(
    "question",
    [
        "How many steps did I take on June 9, 2026?",
        "Total steps on 2026-06-09",
        "How many steps did I take on June 9, 2026 in total?",
        "How many steps did I take from 2026-06-09 to 2026-06-09?",
    ],
)
def test_one_resolved_day_keeps_the_dated_step_trend(question: str) -> None:
    assert plan_local_question(question, PROFILE) == {
        "tool_name": "get_trend",
        "arguments": {
            "metric_id": "steps",
            "granularity": "day",
            "start_date": "2026-06-09",
            "end_date": "2026-06-09",
        },
    }


@pytest.mark.parametrize(
    "question",
    [
        "How many steps did I take?",
        "How many steps did I take today?",
        "How many steps did I take last 7 days?",
        "How many steps did I take last week on my watch?",
        "How many steps did I take from my iPhone last week?",
        "How many steps did I take with my watch last week?",
        "How many steps did I take on my last run?",
        "How many steps did I take last week over 10000?",
        "How many steps did I take this week compared with last week?",
        "How many steps did I take last week and how far did I run?",
        "Total steps and active energy last week",
        "Total steps from 2025-06-09 to 2026-06-10",
        "How many steps did I take over the last 400 days?",
        "How many steps did I take this weekend?",
    ],
)
def test_unsupported_step_total_wording_is_clarified_locally(question: str) -> None:
    plan = plan_local_question(question, PROFILE)
    assert plan is not None and plan["tool_name"] == "get_fallback_answer"
    assert plan["arguments"]["reason"] == "clarification_needed"


@pytest.mark.parametrize(
    ("question", "text"),
    [
        ("How many steps did I take over the last week?", "1 Jun 2026 to 7 Jun 2026"),
        ("How many steps did I take in the past month?", "the last 30 days"),
        ("How many steps did I take in May?", "Include the year with the month"),
        ("How many steps did I take on May 19?", "Include the year with the day and month"),
    ],
)
def test_ambiguous_or_incomplete_periods_are_never_guessed(question: str, text: str) -> None:
    plan = plan_local_question(question, PROFILE)
    assert plan is not None and plan["tool_name"] == "get_fallback_answer"
    assert text in plan["arguments"]["text"]


def test_relative_totals_without_an_anchor_ask_for_data_but_explicit_ranges_still_plan() -> None:
    empty = DataProfile(None, None, (), ())
    relative = plan_local_question("How many steps did I take this week?", empty)
    assert relative is not None and relative["arguments"]["text"].startswith("Import data")
    explicit = plan_local_question("Total steps from 2026-06-04 to 2026-06-10", empty)
    assert explicit is not None and explicit["tool_name"] == "get_step_total"


@pytest.mark.parametrize(
    ("question", "tool"),
    [
        ("How many steps did I take per day last week?", None),
        ("How many steps did I take last week, by day?", None),
        ("Show my steps this month", "get_trend"),
        ("Steps last week", "get_trend"),
        ("Compare my steps this week with last week", "get_comparison"),
    ],
)
def test_grouped_trends_and_comparisons_keep_their_plans(question: str, tool: str | None) -> None:
    plan = plan_local_question(question, PROFILE)
    assert (plan and plan["tool_name"]) == tool


def _context(args: dict[str, Any]) -> list[FollowupContext]:
    return [FollowupContext("ds", "get_step_total", args, "tr_total", "How many steps?")]


@pytest.mark.parametrize(
    ("question", "granularity"),
    [
        ("By day", "day"),
        ("by week", "week"),
        ("Show it monthly", "month"),
        ("steps by week instead", "week"),
        ("group by month", "month"),
    ],
)
def test_regrouping_a_total_shows_the_same_days_as_a_step_trend(
    question: str, granularity: str
) -> None:
    assert resolve_followup(question, _context(MAY), "ds") == {
        "tool_name": "get_trend",
        "arguments": {"metric_id": "steps", "granularity": granularity, **MAY},
    }


@pytest.mark.parametrize(
    ("question", "args"),
    [
        ("Compare to previous period", MAY),
        ("Only runs", MAY),
        ("resting hr by week instead", MAY),
        ("By day", {"start_date": "2026-05-01"}),
        ("By day", {**MAY, "end_date": "2026-05-01"}),
        ("By day", {**MAY, "extra": True}),
        ("By day", {"start_date": date(2026, 5, 1), "end_date": date(2026, 5, 31)}),
        ("By day", {"start_date": "2025-01-01", "end_date": "2026-05-31"}),
    ],
)
def test_unsupported_edits_and_invalid_saved_totals_are_not_planned(
    question: str, args: dict[str, Any]
) -> None:
    assert resolve_followup(question, _context(args), "ds") is None
    assert resolve_followup("By day", _context(MAY), "other-dataset") is None


def test_comparing_a_total_explains_the_daily_average_and_names_both_ranges() -> None:
    assert step_total_comparison_guidance(MAY) == (
        "This answer is a step total. Comparing periods shows average steps per observed day, "
        "not totals, so ask for that comparison with both date ranges, such as “Compare steps "
        "from 2026-05-01 to 2026-05-31 vs 2026-03-31 to 2026-04-30”."
    )
    suggested = "Compare steps from 2026-05-01 to 2026-05-31 vs 2026-03-31 to 2026-04-30"
    plan = plan_local_question(suggested, PROFILE)
    assert plan is not None and plan["tool_name"] == "get_comparison"
    assert step_total_comparison_guidance({"start_date": "2026-05-01"}) is None


_ACTIVE = DatasetVersion(
    "ds", "prefix", 1, "v2", "1", 1, "2026-03-09", "2026-06-10", {}, (), "now", "now", "active"
)


@pytest.mark.parametrize(
    ("dates", "expected"),
    [
        (MAY, ["By day", "By week"]),
        ({"start_date": "2026-06-01", "end_date": "2026-06-07"}, ["By day"]),
        ({"start_date": "2026-06-04", "end_date": "2026-06-10"}, ["By day", "By week"]),
        ({"start_date": "2026-05-25", "end_date": "2026-06-10"}, ["By day", "By week", "By month"]),
    ],
)
def test_totals_suggest_only_regrouped_views_with_more_than_one_bucket(
    dates: dict[str, str], expected: list[str]
) -> None:
    days = (date.fromisoformat(dates["end_date"]) - date.fromisoformat(dates["start_date"])).days
    data = {**PAYLOAD, **dates, "observed_days": days + 1, "requested_days": days + 1}
    answer = ChatResponse(template_id="step_total", data=data, narrative="")
    plan = {"tool_name": "get_step_total", "arguments": dates}
    bind_answer_metadata(
        answer, active=_ACTIVE, turn_id="tr", plan=plan, profile=PROFILE, cacheable=False
    )
    assert answer.metadata.followup_suggestions == expected


def test_plain_text_shows_the_total_coverage_gap_and_source_note_once() -> None:
    response = ChatResponse(
        template_id="step_total",
        data=PAYLOAD,
        narrative=step_total_narrative(PAYLOAD),
        metadata=ResponseMetadata(provenance="deterministic_local"),
    )
    question = "How many steps did I take in May 2026?"
    assert render_response(response, question=question) == "\n".join(
        [
            "You: How many steps did I take in May 2026?",
            "Step total (1 May 2026 to 31 May 2026)",
            "  Total           300,868 steps",
            "  Recorded days   29 of 31",
            "Days without step data are not estimated.",
            NOTE,
        ]
    )
    full = {**PAYLOAD, "end_date": "2026-05-02", "observed_days": 2, "requested_days": 2}
    full["total_steps"] = 0.004
    text = render_response(ChatResponse(template_id="step_total", data=full, narrative="Other."))
    assert text.splitlines() == [
        "Other.",
        "Step total (1 May 2026 to 2 May 2026)",
        "  Total           <0.01 steps",
        "  Recorded days   2 of 2",
        NOTE,
    ]
    broken = ChatResponse.model_construct(
        template_id="step_total", data={**PAYLOAD, "observed_days": "29"}, narrative="Fallback."
    )
    assert render_response(broken) == "Fallback."


class _Turns(AppStateRepository):
    """Saved plan turns served from memory; no state store is configured or opened.

    The base initializer is skipped on purpose, so any repository call other than
    the one overridden read fails instead of reaching a local state database.
    """

    def __init__(self, *plans: dict[str, Any]) -> None:
        self.saved_turns: list[dict[str, object]] = [
            {
                "id": f"tr_{i}",
                "question": "q",
                "canonical_plan_json": json.dumps(snapshot_plan(plan)),
            }
            for i, plan in enumerate(plans)
        ]

    def conversation_plan_turns(
        self,
        conversation_id: str,
        dataset_version_id: str,
        *,
        parent_turn_id: str | None = None,
        include_failed: bool = False,
        conn: sqlite3.Connection | None = None,
    ) -> list[dict[str, object]]:
        return [turn for turn in self.saved_turns if parent_turn_id in (None, turn["id"])]


def _resolve(repo: _Turns, question: str, parent: str | None = None) -> Any:
    return resolve_conversation_followup(
        repo,
        "conv",
        "ds",
        question,
        parent_turn_id=parent,
        local_plan=None,
    )


def test_selected_or_only_total_explains_comparisons_and_rejects_invalid_saved_dates() -> None:
    total = {"tool_name": "get_step_total", "arguments": MAY}
    for parent in (None, "tr_0"):
        compared = _resolve(_Turns(total), "Compare to previous period", parent)
        assert compared.plan["tool_name"] == "get_fallback_answer"
        assert compared.plan["arguments"]["text"].startswith("This answer is a step total.")
        regrouped = _resolve(_Turns(total), "By week", parent)
        assert regrouped.plan["tool_name"] == "get_trend"
        assert regrouped.resolved_parent_turn_id == "tr_0"
    trend = {"tool_name": "get_trend", "arguments": {"metric_id": "steps", "granularity": "day"}}
    trend["arguments"] |= MAY
    both = _resolve(_Turns(total, trend), "Compare to previous period")
    assert both.plan is None and "Ask about this answer" in (both.clarification or "")
    invalid = {"tool_name": "get_step_total", "arguments": {**MAY, "end_date": "2026-05-01"}}
    assert _resolve(_Turns(invalid), "By day", "tr_0").clarification == UNUSABLE_PARENT_MESSAGE


def test_saved_totals_are_searchable_by_their_display_fields() -> None:
    raw = ChatResponse(template_id="step_total", data=PAYLOAD, narrative="").model_dump_json()
    for needle in ("300868", "2026-05-31", "step total"):
        assert _response_matches(raw, needle)
    assert not _response_matches(raw, "observed")


@pytest.mark.parametrize(
    ("question", "old", "new", "tool"),
    [
        ("How many steps did I get last week?", "get", "take", "get_step_total"),
        ("How many steps did I log in May 2026?", "log", "take", "get_step_total"),
        ("How many steps did I record over the last 7 days?", "record", "take", "get_step_total"),
        ("How many steps did I get on May 19, 2026?", "get", "take", "get_trend"),
        ("How many steps did I log from 2026-06-09 to 2026-06-09?", "log", "take", "get_trend"),
        ("Show my weekly step totals in May 2026", "step totals", "steps", "get_trend"),
        ("Show my daily step counts in May 2026", "step counts", "steps", "get_trend"),
        ("step totals by week", "step totals", "steps", "get_trend"),
        ("Show my step totals in May 2026, grouped by week", "step totals", "steps", "get_trend"),
    ],
)
def test_step_aliases_match_controls(question: str, old: str, new: str, tool: str) -> None:
    plan = plan_local_question(question, PROFILE)
    assert plan is not None and plan["tool_name"] == tool
    assert plan == plan_local_question(question.replace(old, new, 1), PROFILE)


def test_step_aliases_keep_exact_bounds_and_anchorless_single_day() -> None:
    assert plan_local_question("How many steps did I get last week?", PROFILE) == {
        "tool_name": "get_step_total",
        "arguments": {"start_date": "2026-06-01", "end_date": "2026-06-07"},
    }
    assert plan_local_question("Show my weekly step totals in May 2026", PROFILE) == {
        "tool_name": "get_trend",
        "arguments": {"metric_id": "steps", "granularity": "week", **MAY},
    }
    day = {"metric_id": "steps", "granularity": "day", "start_date": "2026-05-19"}
    expected = {"tool_name": "get_trend", "arguments": {**day, "end_date": "2026-05-19"}}
    empty = DataProfile(None, None, (), ())
    assert plan_local_question("How many steps did I get on May 19, 2026?", empty) == expected
    assert plan_local_question("Show my daily step counts on May 19, 2026", empty) == expected


@pytest.mark.parametrize(
    ("question", "needle"),
    [
        ("Show my weekly step totals in May", "Include the year with the month"),
        ("Show my daily step counts on May 19", "Include the year with the day and month"),
        ("How many steps did I get over the last week?", "1 Jun 2026 to 7 Jun 2026"),
        ("How many steps did I get yesterday?", "2 to 366 days"),
        ("How many steps did I record today?", "2 to 366 days"),
        ("How many steps did I get over the last 400 days?", "2 to 366 days"),
        ("How many steps did I get from my iPhone last week?", "sources, devices"),
        ("Show my weekly step totals from my iPhone in May 2026", "can't filter answers"),
        ("Show my weekly step totals on my Apple Watch in May 2026", "can't filter answers"),
        ("Show my weekly HRV totals in May 2026", "supported trend metric"),
        ("Show my weekly step totals and HRV in May 2026", "one metric"),
        ("Show my weekly step totals by day in May 2026", "interval"),
        ("Show my hourly step totals in May 2026", "interval"),
        ("Show my weekly step totals in May 2026 extra", "date range"),
        ("Show my weekly step totals over 50000 in May 2026", "supported trend metric"),
        ("Compare my weekly step totals this month vs last month", "resting HR"),
        ("Show my step totals on May 19, 2026", "Ask for one trend"),
    ],
)
def test_step_alias_guards_clarify_locally(question: str, needle: str) -> None:
    plan = plan_local_question(question, PROFILE)
    assert plan is not None and plan["tool_name"] == "get_fallback_answer"
    assert plan["arguments"]["reason"] == "clarification_needed"
    assert needle in plan["arguments"]["text"]


@pytest.mark.parametrize(
    "question",
    [
        "Show my step totals in May 2026",
        "Show my weekly step total in May 2026",
        "step counts",
        "How many steps did I get per day last week?",
        "What is the difference between daily and weekly step totals?",
        "Yesterday show my weekly step totals in May 2026",
    ],
)
def test_ungrouped_step_plurals_and_guarded_prefixes_stay_unplanned(question: str) -> None:
    assert plan_local_question(question, PROFILE) is None
