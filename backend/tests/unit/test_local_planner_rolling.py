"""Rolling calendar-day periods anchored to the latest imported date."""

from __future__ import annotations

from datetime import date

import pytest

from app.db.data_profile import DataProfile
from app.llm.local_planner import _counts_from_latest_day, plan_local_question

_RHR, _STR = "HKQuantityTypeIdentifierRestingHeartRate", "TraditionalStrengthTraining"
_D3, _D7 = ("2026-06-15", "2026-06-17"), ("2026-06-11", "2026-06-17")
_D30, _D90 = ("2026-05-19", "2026-06-17"), ("2026-03-20", "2026-06-17")
_MAY, _WK = ("2026-05-01", "2026-05-31"), ("2026-06-08", "2026-06-14")
_DEC, _MAX = ("2025-12-01", "2025-12-31"), ("9999-12-01", "9999-12-31")
_MIN, _MIN_OK = ("0001-01-01", "0001-01-31"), ("0001-02-01", "0001-02-28")
_MAX_OK = ("9999-11-01", "9999-11-30")


def _profile(latest: date | None = date(2026, 6, 17), first: date | None = date(2025, 12, 17)):
    return DataProfile(
        first_date=first if latest else None,
        latest_date=latest,
        workout_types=("Running", "Cycling", "Traditional Strength Training"),
        metrics=("Resting HR", "Steps", "Sleep"),
    )


def _trend(metric: str | None, gran: str, span: tuple[str, str]) -> dict[str, object]:
    args: dict[str, object] = {"granularity": gran, "start_date": span[0], "end_date": span[1]}
    if metric is None:
        return {"tool_name": "get_sleep_trend", "arguments": args}
    return {"tool_name": "get_trend", "arguments": {"metric_id": metric, **args}}


def _workout(tool: str, span: tuple[str, str], act: str | None = None, **extra: object):
    args: dict[str, object] = {**extra, "start_date": span[0], "end_date": span[1]}
    if act is not None:
        args["activity_type"] = act
    return {"tool_name": tool, "arguments": args}


def _top(span: tuple[str, str], act: str, metric: str, n: int) -> dict[str, object]:
    return _workout("get_top_workouts", span, act, metric=metric, n=n)


def _assert_fallback(
    q: str, reason: str = "clarification_needed", prof: DataProfile | None = None
) -> str:
    plan = plan_local_question(q, prof or _profile())
    assert plan is not None and plan["tool_name"] == "get_fallback_answer"
    assert plan["arguments"]["reason"] == reason
    return plan["arguments"]["text"]


@pytest.mark.parametrize(
    ("q", "metric", "gran", "span"),
    [
        ("Show daily steps over the last 7 days", "steps", "day", _D7),
        ("Show daily sleep over the last 7 days", None, "day", _D7),
        ("Show my resting heart rate for the past 30 days", _RHR, "week", _D30),
        ("Show daily steps DURING the PAST 7 Days?", "steps", "day", _D7),
        ("Show steps over the last 30 days daily", "steps", "day", _D30),
        ("How have my steps changed over the last 30 days?", "steps", "week", _D30),
        ("Show sleep over the last 7 days", None, "week", _D7),
        ("Show monthly sleep in the last 90 days", None, "month", _D90),
        ("Show sleep last month", None, "month", _MAY),
        ("Show weekly sleep last month", None, "week", _MAY),
        ("Show sleep during the past 7 days by day", None, "day", _D7),
        ("Show sleep over the last week", None, "week", _WK),
    ],
)
def test_rolling_and_baseline_trend_and_sleep_plans(q, metric, gran, span) -> None:
    assert plan_local_question(q, _profile()) == _trend(metric, gran, span)


_FEB28, _LEAP = ("2028-02-01", "2028-02-28"), ("2028-02-01", "2028-02-29")


@pytest.mark.parametrize(
    ("q", "latest", "gran", "span"),
    [
        ("How much sleep did I get in May 2026?", None, "month", _MAY),
        ("How long did I sleep for May 2026?", None, "month", _MAY),
        ("How much sleep did I get from 2026-05-01 to 2026-05-31?", None, "month", _MAY),
        ("How much sleep did I get in February 2028?", date(2028, 3, 1), "month", _LEAP),
        ("How long did I sleep from 2028-02-01 to 2028-02-29?", date(2028, 3, 1), "month", _LEAP),
        ("How much sleep did I get from 2025-12-01 to 2025-12-31?", None, "month", _DEC),
        ("How much sleep did I get from 0001-02-01 to 0001-02-28?", None, "month", _MIN_OK),
        ("How much sleep did I get from 9999-11-01 to 9999-11-30?", None, "month", _MAX_OK),
        # Grouping, other heads, partial or English ranges and rolling windows keep weeks.
        ("How much sleep did I get in May 2026 by week?", None, "week", _MAY),
        ("How much sleep did I get daily in May 2026?", None, "day", _MAY),
        ("How did I sleep in May 2026?", None, "week", _MAY),
        ("Show sleep in May 2026", None, "week", _MAY),
        ("How much sleep did I get from 1-31 May 2026?", None, "week", _MAY),
        ("How much sleep did I get from 2028-02-01 to 2028-02-28?", None, "week", _FEB28),
        ("How much sleep did I get over the last 31 days?", date(2026, 5, 31), "week", _MAY),
        ("How much sleep did I get from 0001-01-01 to 0001-01-31?", None, "week", _MIN),
        ("How much sleep did I get from 9999-12-01 to 9999-12-31?", None, "week", _MAX),
    ],
)
def test_whole_month_sleep_totals_use_one_monthly_bucket(q, latest, gran, span) -> None:
    prof = _profile(latest=latest) if latest else _profile()
    assert plan_local_question(q, prof) == _trend(None, gran, span)


def test_whole_month_sleep_totals_keep_date_clarifications() -> None:
    assert "Include the year" in _assert_fallback("How much sleep did I get in May?")
    assert "date range" in _assert_fallback("How much sleep did I get in December 9999?")


@pytest.mark.parametrize(
    ("q", "expected"),
    [
        ("Top 3 longest runs in the last 30 days", _top(_D30, "Running", "duration", 3)),
        ("Top 5 rides by distance in the last 30 days", _top(_D30, "Cycling", "distance", 5)),
        ("Which gym session had highest HR in the last 7 days?", _top(_D7, _STR, "avg_hr", 1)),
        (
            "Show running volume over the last 7 days",
            _workout("get_period_summary", _D7, "Running"),
        ),
        ("How many workouts did I do in the last 7 days?", _workout("get_period_summary", _D7)),
        ("Show my last run in the past 3 days", _workout("get_last_workout", _D3, "Running")),
        ("Show my last workout in the past 3 days", _workout("get_last_workout", _D3)),
        (
            "Show my most recent workout year to date",
            _workout("get_last_workout", ("2026-01-01", "2026-06-17")),
        ),
        ("Show my most recent workout in the past 3 days", _workout("get_last_workout", _D3)),
    ],
)
def test_supported_rolling_workout_plans(q: str, expected: dict[str, object]) -> None:
    assert plan_local_question(q, _profile()) == expected


@pytest.mark.parametrize(
    ("latest", "clause", "span"),
    [
        (date(2026, 6, 17), "over the last 1 day", ("2026-06-17", "2026-06-17")),
        (date(2024, 2, 29), "during the past 366 days", ("2023-03-01", "2024-02-29")),
        (date(2024, 3, 1), "over the last 2 days", ("2024-02-29", "2024-03-01")),
        (date(2025, 3, 1), "over the last 2 days", ("2025-02-28", "2025-03-01")),
        (date(2024, 12, 31), "for the last 366 days", ("2024-01-01", "2024-12-31")),
        (date(2026, 1, 1), "in the last 2 days", ("2025-12-31", "2026-01-01")),
    ],
)
def test_rolling_boundaries_leap_year_and_no_clamping(latest, clause, span) -> None:
    prof = _profile(latest=latest, first=latest)
    assert plan_local_question(f"Show daily steps {clause}", prof) == _trend("steps", "day", span)
    assert plan_local_question(f"Show daily sleep {clause}", prof) == _trend(None, "day", span)


def test_rolling_anchor_missing_underflow_and_nonrolling_guards() -> None:
    empty, low = _profile(latest=None), _profile(latest=date(1, 1, 1), first=date(1, 1, 1))
    exp = _trend(None, "day", ("2026-06-01", "2026-06-07"))
    assert plan_local_question("Show daily sleep from 2026-06-01 to 2026-06-07", empty) == exp
    for q in ("Show daily steps", "Show daily sleep", "Top 3 longest runs", "What should I eat"):
        assert "Import" in _assert_fallback(f"{q} over the last 7 days", prof=empty)
    one = _trend("steps", "day", ("0001-01-01", "0001-01-01"))
    assert plan_local_question("Show daily steps over the last 1 day", low) == one
    for q in ("Show daily steps over the last 7 days", "Show daily sleep over the last 7 days"):
        assert "date range" in _assert_fallback(q, prof=low)
    assert plan_local_question("Compare my running", _profile()) is None
    assert plan_local_question("What should I eat?", _profile()) is None


@pytest.mark.parametrize(
    "q",
    [
        "Top 3 longest runs over the past 3",
        "Top 3 longest runs in last 7d",
        "Show my last run last 7 business days",
        "Show running volume over past 4 hrs",
        "Show running volume over the past 2.5 days",
        "Top 3 longest runs in the last -7 days",
        "Show my last run in the last +5 days",
        "Show my last run in the last -2.5",
        "Show running volume over the last seven",
        "Show daily steps over the last",
        "Show daily steps last 7 days",
        "Show daily steps last ten days",
        "Show daily steps over the last 0 days",
        "Show daily steps over the last 01 day",
        "Show daily steps over the last 1 days",
        "Show daily steps over the last 367 days",
        "Show daily steps over the last \u0667 days",
        "Show daily steps over the last 2 weeks",
        "Show daily steps over the last 7 days and last week",
        "Show daily sleep from 2026-06-01 to 2026-06-07 over the last 7 days",
    ],
)
def test_malformed_and_mixed_rolling_clauses_clarify_locally(q: str) -> None:
    text = _assert_fallback(q)
    assert "date range" in text and "366 days" in text


@pytest.mark.parametrize(
    "q",
    [
        "Top 3 runs by elevation in the last 7 days",
        "Top 3 runs by distance and duration in the last 7 days",
        "Top 3 longest runs on Sundays in the last 7 days",
        "Show running volume by day over the past 7 days",
        "Top 101 longest runs in the last 7 days",
        "Top 3 longest runs and rides in the last 7 days",
        "Compare my running over the last 7 days vs the past 7 days",
        "Compare running volume over the last 7 days",
        "Show daily and weekly sleep over the last 7 days",
        "What should I eat over the last 7 days?",
        "Why did my HRV drop over the last 7 days?",
        "Should I rest for the past 7 days?",
    ],
)
def test_unsupported_rolling_workouts_comparisons_and_prose_stay_local(q: str) -> None:
    _assert_fallback(q)


def test_rolling_window_does_not_enable_sleep_stage_queries() -> None:
    _assert_fallback("Show deep sleep over the last 7 days", reason="unsupported")


def test_rolling_window_blood_pressure_stays_unsupported() -> None:
    text = _assert_fallback("Show blood pressure over the last 7 days", reason="unsupported")
    assert text == "Chat can't show blood pressure. You can check Apple Health for any entries."


_MISSING_ANCHOR = "Import data to use the latest recorded day, or give an explicit date range."


@pytest.mark.parametrize(
    ("clause", "relative"),
    [
        ("over the last 7 days", True),
        ("this week", True),
        ("over the last week", True),
        ("last month", True),
        ("this year", True),
        ("year to date", True),
        ("in may 2026", False),
        ("in may", False),
        ("from 2026-06-01 to 2026-06-07", False),
        ("on 9 june 2026", False),
        (None, False),
    ],
)
def test_only_rolling_this_last_and_year_to_date_count_from_the_latest_day(clause, relative):
    assert _counts_from_latest_day(clause) is relative


@pytest.mark.parametrize(
    ("q", "tool"),
    [
        ("Show daily steps this week", "get_trend"),
        ("Steps last week", "get_trend"),
        ("Show my steps this month", "get_trend"),
        ("Show my weekly step totals last month", "get_trend"),
        ("Show my resting heart rate trend this year", "get_trend"),
        ("How many steps did I log last week?", "get_step_total"),
    ],
)
def test_unanchored_relative_requests_ask_for_dates_locally(q: str, tool: str) -> None:
    dated = plan_local_question(q, _profile())  # positive control: recognised when dated
    assert dated is not None and dated["tool_name"] == tool
    text = _assert_fallback(q, prof=_profile(latest=None))
    assert text.startswith(_MISSING_ANCHOR) and "2000" not in text


@pytest.mark.parametrize(
    "q",
    [
        # Explicit dates and named months keep their route; rankings keep their pin.
        "Show daily steps from 2026-06-01 to 2026-06-07",
        "Show daily steps in May 2026",
        "top three runs by duration last week",
        # Definitions, health questions, multi-metric advice and other topics are no trend.
        "What does resting heart rate mean this week?",
        "Is my resting heart rate healthy this week?",
        "How can I improve my HRV and resting heart rate this week?",
        "What should I eat this week?",
        # Trend-shaped openings whose dated plan is only a clarification.
        "My resting heart rate is high this week",
        "Resting heart rate definition this week",
        "Get advice on my HRV and resting heart rate this week",
    ],
)
def test_unanchored_dated_ranges_rankings_and_prose_keep_their_paths(q: str) -> None:
    assert plan_local_question(q, _profile(latest=None)) is None


def test_unanchored_single_days_keep_their_own_dates() -> None:
    q = "Show steps on 9 June 2026"
    assert plan_local_question(q, _profile(latest=None)) == plan_local_question(q, _profile())


@pytest.mark.parametrize(
    ("latest", "clause"),
    [
        # December 9999 has no next month to bound, so this and last month ask for dates.
        (date(9999, 12, 15), "this month"),
        (date(9999, 12, 15), "last month"),
        (date(1, 1, 3), "last week"),
        (date(1, 1, 15), "last month"),
        (date(1, 6, 1), "last year"),
    ],
)
def test_calendar_periods_past_the_date_limits_ask_for_a_date_range(
    latest: date, clause: str
) -> None:
    prof = _profile(latest=latest, first=latest)
    assert "date range" in _assert_fallback(f"Show daily steps {clause}", prof=prof)


@pytest.mark.parametrize(
    ("month_clause", "span"),
    [
        ("in May 2026", _MAY),
        ("in February 2024", ("2024-02-01", "2024-02-29")),
        ("in February 1900", ("1900-02-01", "1900-02-28")),
    ],
)
def test_named_calendar_months_share_exact_bounds_across_planner_paths(
    month_clause: str, span: tuple[str, str]
) -> None:
    sleep_plan = plan_local_question(f"Show daily sleep {month_clause}", _profile())
    assert sleep_plan == _trend(None, "day", span)

    avg_plan = plan_local_question(
        f"What was my average resting heart rate {month_clause}?",
        _profile(latest=None),
    )
    assert avg_plan == {
        "tool_name": "get_metric_average",
        "arguments": {
            "metric_id": "resting_hr",
            "start_date": span[0],
            "end_date": span[1],
        },
    }
