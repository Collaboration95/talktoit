"""Dates typed as the app displays them, such as "9 Jun 2026" or "1 Jun 2026 to 17 Jun 2026"."""

from __future__ import annotations

from datetime import date

import pytest

from app.db.data_profile import DataProfile
from app.llm.local_planner import SOURCE_CLARIFICATION, plan_local_question


def _profile(latest_date: date | None = date(2026, 6, 17)) -> DataProfile:
    return DataProfile(
        first_date=date(2025, 12, 17) if latest_date else None,
        latest_date=latest_date,
        workout_types=("Running", "Cycling", "Traditional Strength Training"),
        metrics=("Resting HR", "Steps"),
    )


@pytest.mark.parametrize(
    ("displayed", "iso"),
    [
        ("Show daily steps on 9 Jun 2026", "Show daily steps on 2026-06-09"),
        ("Show daily steps on Jun 9th, 2026", "Show daily steps on 2026-06-09"),
        ("Show daily steps on 29 Feb 2024", "Show daily steps on 2024-02-29"),
        ("Show daily sleep on 9 Sept 2026", "Show daily sleep on 2026-09-09"),
        ("Top 3 runs on Sep 9, 2026", "Top 3 runs on 2026-09-09"),
        ("How many workouts on 9 Jun 2026?", "How many workouts on 2026-06-09?"),
        ("Show my last run on 9 Jun 2026", "Show my last run on 2026-06-09"),
        ("How many miles did I run on 17 Jun 2026?", "How many miles did I run on 2026-06-17?"),
        (
            "Show daily steps from 1 Jun 2026 to 17 Jun 2026",
            "Show daily steps from 2026-06-01 to 2026-06-17",
        ),
        (
            "Show running volume from 1\u20137 Jun 2026",
            "Show running volume from 2026-06-01 to 2026-06-07",
        ),
        (
            "Top 3 longest runs between 28 May 2026 and 4 June 2026",
            "Top 3 longest runs between 2026-05-28 and 2026-06-04",
        ),
        (
            "Show my last run from May 28, 2026 through June 4, 2026",
            "Show my last run from 2026-05-28 through 2026-06-04",
        ),
        (
            "Show daily sleep from 28 Dec 2025 to 3 Jan 2026",
            "Show daily sleep from 2025-12-28 to 2026-01-03",
        ),
        (
            "How many steps did I take from 9 Jun 2026 to 9 Jun 2026?",
            "How many steps did I take from 2026-06-09 to 2026-06-09?",
        ),
        (
            "How many steps did I take from 28 Feb 2024 to 1 Mar 2024?",
            "How many steps did I take from 2024-02-28 to 2024-03-01?",
        ),
        (
            "Average HRV from 1 Jun 2026 to 17 Jun 2026",
            "Average HRV from 2026-06-01 to 2026-06-17",
        ),
        (
            "How far did I cycle in km from 1\u201330 Sept 2026?",
            "How far did I cycle in km from 2026-09-01 to 2026-09-30?",
        ),
        (
            "Steps from 1 Jun 2026 to 7 Jun 2026 vs 25 May 2026 to 31 May 2026",
            "Steps from 2026-06-01 to 2026-06-07 vs 2026-05-25 to 2026-05-31",
        ),
        (
            "Compare resting HR from 1\u20137 Jun 2026 vs 25\u201331 May 2026",
            "Compare resting HR from 2026-06-01 to 2026-06-07 vs 2026-05-25 to 2026-05-31",
        ),
        (
            "Compare steps between June 1\u20137 and June 8\u201314, 2026",
            "Compare steps from 2026-06-01 to 2026-06-07 vs 2026-06-08 to 2026-06-14",
        ),
        (
            "Show weekly sleep from 1 to 7 June 2026",
            "Show weekly sleep from 2026-06-01 to 2026-06-07",
        ),
        (
            "Show daily steps from 1 through 7 June 2026",
            "Show daily steps from 2026-06-01 to 2026-06-07",
        ),
        (
            "Show daily steps from 1 to 7 Jun 2026",
            "Show daily steps from 2026-06-01 to 2026-06-07",
        ),
        (
            "How many steps did I take from 28 to 29 Feb 2024?",
            "How many steps did I take from 2024-02-28 to 2024-02-29?",
        ),
        (
            "Compare steps from 1 to 7 June 2026 vs 25 to 31 May 2026",
            "Compare steps from 2026-06-01 to 2026-06-07 vs 2026-05-25 to 2026-05-31",
        ),
    ],
)
def test_displayed_dates_plan_exactly_like_their_iso_twins(displayed: str, iso: str) -> None:
    expected = plan_local_question(iso, _profile())
    assert expected is not None and expected["tool_name"] != "get_fallback_answer"
    assert plan_local_question(displayed, _profile()) == expected
    # Without an import, each wording also keeps the route of its ISO twin.
    unanchored = plan_local_question(iso, _profile(None))
    assert plan_local_question(displayed, _profile(None)) == unanchored


@pytest.mark.parametrize(
    ("displayed", "iso"),
    [
        ("Show daily steps on 31 Dec 9999", "Show daily steps on 9999-12-31"),
        (
            "Top 3 longest runs from 1 Jan 0001 to 7 Jan 0001",
            "Top 3 longest runs from 0001-01-01 to 0001-01-07",
        ),
        (
            "How many steps did I take from 1 Jun 2025 to 3 Jun 2026?",
            "How many steps did I take from 2025-06-01 to 2026-06-03?",
        ),
        (
            "Show blood pressure from 1 Jun 2026 to 7 Jun 2026",
            "Show blood pressure from 2026-06-01 to 2026-06-07",
        ),
    ],
)
def test_limits_and_unsupported_measurements_match_iso(displayed: str, iso: str) -> None:
    assert plan_local_question(displayed, _profile()) == plan_local_question(iso, _profile())


def test_unsupported_measurements_never_borrow_a_year() -> None:
    shown = plan_local_question("Show blood pressure from 1 Jun 2026 to 7 Jun 2026", _profile())
    assert shown is not None and shown["arguments"]["reason"] == "unsupported"
    partial = plan_local_question("Show blood pressure from 1 Jun to 7 Jun 2026", _profile())
    assert partial is not None and partial["arguments"]["reason"] == "clarification_needed"


@pytest.mark.parametrize(
    "prompt", ["Show daily steps", "Show running volume", "Top 3 longest runs", "Show my last run"]
)
@pytest.mark.parametrize(
    "clause",
    [
        # A year is never carried from one date to another.
        "from 1 Jun to 17 Jun 2026",
        "from 1 Jun 2026 to 17 Jun",
        "from 28 May \u2013 4 Jun 2026",
        "from 1\u20137 Jun",
        "on 9 Jun",
        "on Jun 9",
        # Only whole days written as displayed, with both ends in one form.
        "from 1 Jun 2026 to June 17, 2026",
        "from 2026-06-01 to 17 Jun 2026",
        "from Jun 1\u20137, 2026",
        "from 1st Jun 2026 to 7th Jun 2026",
        "from 1 Jun. 2026 to 7 Jun. 2026",
        "from 1 Jun 2026 \u2013 17 Jun 2026",
        "on 9th Jun 2026",
        "on Jun 9rd, 2026",
        "on Jun. 9, 2026",
        "on 9 Jun 26",
        "on 9 Juni 2026",
        # Impossible, reversed, unbounded or competing dates.
        "from 29 Feb 2026 to 3 Mar 2026",
        "from 17 Jun 2026 to 1 Jun 2026",
        "from 1 Jun 0000 to 7 Jun 0000",
        "on 31 Jun 2026",
        "on 1 Jan 0001",
        "from Jun 2026 to Jul 2026",
        "from 1 Jun 2026 to 7 Jun 2026 and 9 Jun 2026",
        "from 1 Jun 2026 to 7 Jun 2026 and last week",
    ],
)
def test_displayed_dates_never_guess_or_broaden(prompt: str, clause: str) -> None:
    plan = plan_local_question(f"{prompt} {clause}", _profile())
    assert plan is not None and plan["tool_name"] == "get_fallback_answer"
    assert plan["arguments"]["reason"] == "clarification_needed"
    assert "date range" in plan["arguments"]["text"]


def test_a_displayed_range_needs_from_or_between() -> None:
    plan = plan_local_question("Show daily steps 1 Jun 2026 to 17 Jun 2026", _profile())
    assert plan is not None and plan["arguments"]["reason"] == "clarification_needed"
    assert "date range" in plan["arguments"]["text"]


@pytest.mark.parametrize(
    "question",
    [
        "Compare steps from 1\u20137 Jun 2026 vs 25 May 2026 to 31 May 2026",
        "Compare steps between Jun 1\u20137 and Jun 8\u201314, 2026",
        "Compare steps from 1 Jun 2026 to 7 Jun 2026 vs 25 May to 31 May 2026",
    ],
)
def test_compared_displayed_periods_are_whole_and_written_alike(question: str) -> None:
    plan = plan_local_question(question, _profile())
    assert plan is not None and plan["arguments"]["reason"] == "clarification_needed"


def test_ungrouped_sleep_day_word_range_keeps_weekly_default() -> None:
    expected = plan_local_question("Show sleep from 1\u201330 June 2026", _profile())
    assert expected == {
        "tool_name": "get_sleep_trend",
        "arguments": {"start_date": "2026-06-01", "end_date": "2026-06-30", "granularity": "week"},
    }
    assert plan_local_question("Show sleep from 1 to 30 June 2026", _profile()) == expected
    assert plan_local_question("Show sleep from 1 through 30 Jun 2026", _profile()) == expected


@pytest.mark.parametrize(
    "question",
    [
        # Day-first same-month word form rejects missing spaces, "and", missing year, and bad days.
        "Show daily steps from 1to7 June 2026",
        "Show daily steps from 1 and 7 June 2026",
        "Show daily steps between 1 and 7 June 2026",
        "Show daily steps from 7 to 1 June 2026",
        "Show daily steps from 1 to 31 June 2026",
        "Show daily steps from 28 to 29 Feb 2026",
        "Show daily steps from 1 to 7 June",
        "Show daily steps from 1 to 7 June 2026 extra",
        "Show daily steps from 1 Jun to 7 Jun 2026",
        "Show daily steps from 1 to 7 June 2026 except Friday",
        "Show daily steps from \u0661 to \u0667 June 2026",
        # Month-only abbreviations stay unsupported.
        "Show daily steps in Jun 2026",
        # Stray earlier dates, appended fragments, and mixed range styles stay rejected.
        "Show daily steps 2026-06-09 from 2026-06-01 to 2026-06-07",
        "Show daily steps from 1 Jun 2026 to 7 Jun 2026 9 Jun 2026",
        "Compare steps 2026-06-09 from 2026-06-01 to 2026-06-07 vs 2026-05-25 to 2026-05-31",
        "Compare steps from 1 Jun 2026 to 7 Jun 2026 vs 25 May 2026 to 31 May 2026 and 9 Jun 2026",
        "Compare steps from 1\u20137 June 2026 vs 25 to 31 May 2026",
        # Shared-year exception requires literal "between" introducer and a trailing year.
        "Compare steps from June 1\u20137 and June 8\u201314, 2026",
        "Compare steps between June 1\u20137, 2025 and June 8\u201314",
        "Compare steps between June 1\u20137 and June 8\u201314",
    ],
)
def test_refined_range_boundaries_and_guards_reject_broadening(question: str) -> None:
    plan = plan_local_question(question, _profile())
    assert plan is not None and plan["tool_name"] == "get_fallback_answer"
    assert plan["arguments"]["reason"] == "clarification_needed"


@pytest.mark.parametrize(
    "question",
    [
        "Show daily steps from 1 Jun 2026 to 7 Jun 2026 from my Apple Watch",
        "Show daily steps from 1 to 7 June 2026 on my watch",
    ],
)
def test_displayed_ranges_preserve_source_scope_guard(question: str) -> None:
    plan = plan_local_question(question, _profile())
    assert plan == {
        "tool_name": "get_fallback_answer",
        "arguments": {"text": SOURCE_CLARIFICATION, "reason": "clarification_needed"},
    }
