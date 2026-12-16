"""Tests for the deterministic fallback planner."""

from __future__ import annotations

from datetime import date

import pytest

from app.db.data_profile import DataProfile
from app.llm.local_planner import plan_local_question


def _profile(latest_date: date | None = date(2026, 6, 17)) -> DataProfile:
    return DataProfile(
        first_date=date(2025, 12, 17) if latest_date else None,
        latest_date=latest_date,
        workout_types=("Running", "Cycling", "Traditional Strength Training"),
        metrics=("Resting HR", "Steps"),
    )


def test_plans_last_run() -> None:
    assert plan_local_question("Show me my last long run", _profile()) == {
        "tool_name": "get_last_workout",
        "arguments": {"activity_type": "Running", "min_duration_minutes": 30},
    }


def test_plans_highest_heart_rate_gym_session_last_month() -> None:
    plan = plan_local_question(
        "Which gym session had the highest heart rate last month?", _profile()
    )

    assert plan == {
        "tool_name": "get_top_workouts",
        "arguments": {
            "activity_type": "TraditionalStrengthTraining",
            "metric": "avg_hr",
            "n": 1,
            "start_date": "2026-05-01",
            "end_date": "2026-05-31",
        },
    }


def test_plans_longest_runs_this_year() -> None:
    plan = plan_local_question("Top 5 longest runs this year", _profile())

    assert plan is not None
    assert plan["tool_name"] == "get_top_workouts"
    assert plan["arguments"]["metric"] == "duration"
    assert plan["arguments"]["start_date"] == "2026-01-01"
    assert plan["arguments"]["end_date"] == "2026-06-17"


def test_plans_top_running_workouts_by_distance() -> None:
    plan = plan_local_question("Top running workouts by distance", _profile())

    assert plan is not None
    assert plan["tool_name"] == "get_top_workouts"
    assert plan["arguments"]["metric"] == "distance"


def test_plans_resting_heart_rate_trend() -> None:
    plan = plan_local_question("Show my resting heart rate trend this year", _profile())

    assert plan is not None
    assert plan["tool_name"] == "get_trend"
    assert plan["arguments"]["granularity"] == "week"
    assert plan["arguments"]["metric_id"] == "HKQuantityTypeIdentifierRestingHeartRate"


def test_plans_training_volume_last_week() -> None:
    plan = plan_local_question("How was my training volume last week?", _profile())

    assert plan == {
        "tool_name": "get_period_summary",
        "arguments": {"start_date": "2026-06-08", "end_date": "2026-06-14"},
    }


def test_plans_running_month_comparison() -> None:
    plan = plan_local_question("Compare my running this month vs last month", _profile())

    assert plan is not None
    assert plan["tool_name"] == "get_comparison"
    assert plan["arguments"]["activity_type"] == "Running"
    assert plan["arguments"]["this_start"] == "2026-06-01"
    assert plan["arguments"]["last_start"] == "2026-05-01"


def test_returns_none_for_unrecognised_question_or_empty_database() -> None:
    assert plan_local_question("What should I eat?", _profile()) is None
    assert plan_local_question("Show my last run", _profile(latest_date=None)) is None


def test_period_and_activity_matching_use_explicit_boundaries() -> None:
    """Last year is a prior calendar year and prose substrings are not workouts."""
    last_year = plan_local_question("resting heart rate last year", _profile())
    assert last_year is not None
    assert last_year["arguments"]["start_date"] == "2025-01-01"
    assert last_year["arguments"]["end_date"] == "2025-12-31"
    assert plan_local_question("Show my top brunch runs", _profile()) is None
    assert plan_local_question("my longest cyclone ride", _profile()) is None


def test_week_comparison_uses_monday_based_ranges() -> None:
    plan = plan_local_question("compare my runs this week and last week", _profile())
    assert plan is not None
    assert plan["arguments"]["this_start"] == "2026-06-15"
    assert plan["arguments"]["last_start"] == "2026-06-08"


def test_preserves_explicit_top_n_dates_and_daily_trend_granularity() -> None:
    ranking = plan_local_question("Top 10 cycling workouts by duration this year", _profile())
    assert ranking is not None
    assert ranking["arguments"]["n"] == 10
    assert ranking["arguments"]["start_date"] == "2026-01-01"

    explicit_count = plan_local_question("Which top 10 cycling workouts by duration?", _profile())
    assert explicit_count is not None
    assert explicit_count["arguments"]["n"] == 10

    trend = plan_local_question("Plot steps by day for June 2026", _profile())
    assert trend == {
        "tool_name": "get_trend",
        "arguments": {
            "metric_id": "steps",
            "granularity": "day",
            "start_date": "2026-06-01",
            "end_date": "2026-06-30",
        },
    }


def test_scopes_summaries_and_latest_workouts_to_explicit_constraints() -> None:
    summary = plan_local_question("Show running volume last year", _profile())
    assert summary == {
        "tool_name": "get_period_summary",
        "arguments": {
            "start_date": "2025-01-01",
            "end_date": "2025-12-31",
            "activity_type": "Running",
        },
    }
    latest = plan_local_question("Show my last run in May 2025", _profile())
    assert latest == {
        "tool_name": "get_last_workout",
        "arguments": {
            "activity_type": "Running",
            "start_date": "2025-05-01",
            "end_date": "2025-05-31",
        },
    }
    assert plan_local_question("Show my last workout", _profile()) == {
        "tool_name": "get_last_workout",
        "arguments": {},
    }


def test_returns_an_honest_fallback_for_unsupported_requested_metrics() -> None:
    assert plan_local_question("Top runs by pace", _profile()) == {
        "tool_name": "get_fallback_answer",
        "arguments": {
            "text": "Ranking workouts by pace is not supported yet. "
            "Try: Top 5 longest runs this year.",
            "reason": "unsupported",
        },
    }
    comparison = plan_local_question("Compare active energy this month vs last month", _profile())
    assert comparison is not None
    assert comparison["tool_name"] == "get_fallback_answer"
    assert comparison["arguments"]["reason"] == "clarification_needed"
    text = comparison["arguments"]["text"].casefold()
    assert all(metric in text for metric in ("steps", "resting hr", "hrv"))


def test_does_not_treat_a_period_only_workout_request_as_latest() -> None:
    plan = plan_local_question("Show runs last week", _profile())
    assert plan == {
        "tool_name": "get_fallback_answer",
        "arguments": {
            "text": "I can show the workout count, distance and duration for one activity. "
            "Try “Show my running volume from 2026-06-08 to 2026-06-14”.",
            "reason": "clarification_needed",
        },
    }


@pytest.mark.parametrize(
    "clause",
    [
        "from June 2026 to July 2026",
        "between June 2026 and July 2026",
        "in June 2026 and July 2026",
        "in June 2026 or July 2026",
        "in June 2026 and last week",
        "last week and this week",
        "this month except last week",
        "last week from 2026-06-01 to 2026-06-07",
        "from 2026-06-01 to 2026-06-07 and last week",
        "from June 2026",
        "since June 2026",
        "before June 2026",
        "in June 2026 through July",
        "in June 0000",
    ],
)
def test_sleep_requires_one_complete_supported_date_clause(clause):
    plan = plan_local_question(f"Show daily sleep {clause}", _profile())
    assert plan is not None
    assert plan["tool_name"] == "get_fallback_answer"
    assert plan["arguments"]["reason"] == "clarification_needed"
    assert "date range" in plan["arguments"]["text"]


@pytest.mark.parametrize(
    "clause,start,end",
    [
        ("from 2026-06-01 to 2026-07-31", "2026-06-01", "2026-07-31"),
        ("from 2026-06-01 through 2026-06-07", "2026-06-01", "2026-06-07"),
        ("between 2026-06-01 to 2026-06-07", "2026-06-01", "2026-06-07"),
        ("from 1\u20137 June 2026", "2026-06-01", "2026-06-07"),
        ("from June 1\u20137, 2026", "2026-06-01", "2026-06-07"),
        ("in June 2026", "2026-06-01", "2026-06-30"),
        ("for June 2026", "2026-06-01", "2026-06-30"),
        ("during June 2026", "2026-06-01", "2026-06-30"),
        ("June 2026", "2026-06-01", "2026-06-30"),
        ("last week", "2026-06-08", "2026-06-14"),
        ("this week", "2026-06-15", "2026-06-17"),
        ("last month", "2026-05-01", "2026-05-31"),
        ("this month", "2026-06-01", "2026-06-17"),
        ("last year", "2025-01-01", "2025-12-31"),
        ("this year", "2026-01-01", "2026-06-17"),
        ("year to date", "2026-01-01", "2026-06-17"),
    ],
)
def test_sleep_retains_supported_explicit_relative_and_month_scopes(clause, start, end):
    plan = plan_local_question(f"Show daily sleep {clause}.", _profile())
    assert plan == {
        "tool_name": "get_sleep_trend",
        "arguments": {"start_date": start, "end_date": end, "granularity": "day"},
    }


@pytest.mark.parametrize(
    "granularity,expected", [("daily", "day"), ("weekly", "week"), ("monthly", "month")]
)
def test_sleep_coverage_wording_keeps_its_measurement(granularity, expected):
    plan = plan_local_question(
        f"Show {granularity} sleep interval coverage including awake and in-bed records last week",
        _profile(),
    )
    assert plan == {
        "tool_name": "get_sleep_trend",
        "arguments": {
            "start_date": "2026-06-08",
            "end_date": "2026-06-14",
            "granularity": expected,
        },
    }


@pytest.mark.parametrize(
    ("question", "granularity", "start", "end"),
    [
        (
            "Show my daily sleep coverage from 28 Dec 2025 to 3 Jan 2026",
            "day",
            "2025-12-28",
            "2026-01-03",
        ),
        (
            "Show my weekly sleep coverage from 29 Feb 2024 to 15 Apr 2024",
            "week",
            "2024-02-29",
            "2024-04-15",
        ),
        (
            "Show my monthly sleep coverage from 1 Sep 2025 to 10 Jun 2026",
            "month",
            "2025-09-01",
            "2026-06-10",
        ),
        (
            "Show my weekly sleep coverage from 2 Jan 0001 to 15 Feb 0001",
            "week",
            "0001-01-02",
            "0001-02-15",
        ),
    ],
)
def test_sleep_coverage_starters_preserve_english_two_endpoint_dates(
    question: str, granularity: str, start: str, end: str
) -> None:
    assert plan_local_question(question, _profile()) == {
        "tool_name": "get_sleep_trend",
        "arguments": {"start_date": start, "end_date": end, "granularity": granularity},
    }


@pytest.mark.parametrize(
    "prompt,tool_name,extra",
    [
        ("Show daily steps", "get_trend", {"metric_id": "steps", "granularity": "day"}),
        ("Show running volume", "get_period_summary", {"activity_type": "Running"}),
        (
            "Top 3 longest runs",
            "get_top_workouts",
            {"activity_type": "Running", "metric": "duration", "n": 3},
        ),
        ("Show my last run", "get_last_workout", {"activity_type": "Running"}),
    ],
)
@pytest.mark.parametrize(
    "clause,start,end",
    [
        ("from 2026-06-01 to 2026-06-07", "2026-06-01", "2026-06-07"),
        ("from 2026-06-01 through 2026-06-07", "2026-06-01", "2026-06-07"),
        ("between 2026-06-01 and 2026-06-07", "2026-06-01", "2026-06-07"),
        ("from 2024-02-29 to 2024-02-29", "2024-02-29", "2024-02-29"),
        ("from 1\u20137 June 2026", "2026-06-01", "2026-06-07"),
        ("from June 1\u20137, 2026", "2026-06-01", "2026-06-07"),
    ],
)
def test_general_plans_preserve_complete_explicit_ranges(
    prompt, tool_name, extra, clause, start, end
):
    plan = plan_local_question(f"{prompt} {clause}.", _profile())
    assert plan == {
        "tool_name": tool_name,
        "arguments": {**extra, "start_date": start, "end_date": end},
    }


@pytest.mark.parametrize(
    "prompt", ["Show daily steps", "Show running volume", "Top 3 runs", "Show my last run"]
)
@pytest.mark.parametrize(
    "clause",
    [
        "from 2026-06-07 to 2026-06-01",
        "from 2026-02-29 to 2026-03-07",
        "from 2026-00-01 to 2026-06-07",
        "from 0000-06-01 to 2026-06-07",
        "from 2026-6-1 to 2026-6-7",
        "from 2026-06-01",
        "since 2026-06-01",
        "before 2026-06-07",
        "2026-06-01 to 2026-06-07",
        "from June 2026 to July 2026",
        "between June 2026 and July 2026",
        "in June 2026 and July 2026",
        "in June 2026 or July 2026",
        "in June 2026 and last week",
        "last week and this week",
        "this month except last week",
        "last week from 2026-06-01 to 2026-06-07",
        "from 2026-06-01 to 2026-06-07 and last week",
        "from 2026-06-01 to 2026-06-07 and 2026-06-09",
        "from 2026-06-01 to 2026-06-07 except weekends",
        "in June 0000",
        "in December 9999",
        "last 7 days",
        "last ten days",
        "last weekend",
        "on Monday",
        "06/01 to 06/07",
        "yesterday",
    ],
)
def test_general_plans_reject_invalid_incomplete_or_unsupported_date_scopes(prompt, clause):
    plan = plan_local_question(f"{prompt} {clause}", _profile())
    assert plan is not None
    assert plan["tool_name"] == "get_fallback_answer"
    assert plan["arguments"]["reason"] == "clarification_needed"
    assert "date range" in plan["arguments"]["text"]


@pytest.mark.parametrize(
    "metrics", ["steps and HRV", "resting heart rate and steps", "HRV and active energy"]
)
def test_single_metric_trends_do_not_silently_drop_other_metrics(metrics):
    plan = plan_local_question(f"Show daily {metrics} last week", _profile())
    assert plan is not None
    assert plan["tool_name"] == "get_fallback_answer"
    assert plan["arguments"]["reason"] == "clarification_needed"
    assert "one metric" in plan["arguments"]["text"]


@pytest.mark.parametrize(
    "latest,start,end",
    [
        (date(2020, 2, 12), "2020-02-03", "2020-02-09"),
        (date(2026, 6, 17), "2026-06-08", "2026-06-14"),
    ],
)
def test_general_relative_dates_remain_anchored_to_the_dataset(latest, start, end):
    plan = plan_local_question("Show daily steps last week", _profile(latest))
    assert plan is not None
    assert plan["arguments"]["start_date"] == start
    assert plan["arguments"]["end_date"] == end


def test_polite_may_is_not_a_month_constraint():
    assert plan_local_question("May I see my last run?", _profile()) == {
        "tool_name": "get_last_workout",
        "arguments": {"activity_type": "Running"},
    }


@pytest.mark.parametrize(
    "clause",
    [
        "this week and last month",
        "this week and this week",
        "this month vs last month except weekends",
        "this week and last week from 2026-06-01 to 2026-06-07",
        "from 2026-06-01 to 2026-06-07 and last week",
    ],
)
def test_workout_comparisons_do_not_discard_unsupported_date_constraints(clause):
    plan = plan_local_question(f"Compare my running {clause}", _profile())
    assert plan is not None
    assert plan["tool_name"] == "get_fallback_answer"
    assert plan["arguments"]["reason"] == "clarification_needed"


@pytest.mark.parametrize(
    ("clause", "first", "second"),
    [
        ("this week to last week", "2026-06-15", "2026-06-08"),
        ("last week and this week", "2026-06-08", "2026-06-15"),
        ("last month vs this month", "2026-05-01", "2026-06-01"),
    ],
)
def test_workout_comparisons_keep_named_period_order(clause, first, second):
    plan = plan_local_question(f"Compare my running {clause}", _profile())
    assert plan is not None
    assert plan["tool_name"] == "get_comparison"
    args = plan["arguments"]
    assert args["activity_type"] == "Running"
    assert args["this_start"] == first
    assert args["last_start"] == second


def test_partial_month_workout_comparison_labels_include_cutoff_and_year():
    question = "My strength training last month vs this month"
    plan = plan_local_question(question, _profile())
    assert plan is not None
    assert plan["tool_name"] == "get_comparison"
    args = plan["arguments"]
    assert args["this_label"] == "1 May 2026 to 31 May 2026"
    assert args["last_label"] == "1 Jun 2026 to 17 Jun 2026"
    assert args["activity_type"] == "TraditionalStrengthTraining"


@pytest.mark.parametrize(
    "head",
    [
        "my cycling and running",
        "my workouts by pace",
        "my running except weekends",
        "gym sessions from my watch",
        "my weight",
        "my weekly training and HRV",
        "workouts with routes",
    ],
)
def test_workout_comparisons_keep_unsupported_filters_out_of_totals(head):
    plan = plan_local_question(f"Compare {head} this month vs last month", _profile())
    assert plan is not None and plan["tool_name"] == "get_fallback_answer"
    assert plan["arguments"]["reason"] == "clarification_needed"


_RHR = "HKQuantityTypeIdentifierRestingHeartRate"
_JUNE_9 = ("2026-06-09", "2026-06-09")
_YTD, _M90 = ("2026-01-01", "2026-06-17"), ("2026-03-20", "2026-06-17")
_MO, _WK = ("2026-06-01", "2026-06-17"), ("2026-06-08", "2026-06-14")
_MAY, _JUN, _J17 = (
    ("2026-05-01", "2026-05-31"),
    ("2026-06-01", "2026-06-30"),
    ("2026-06-01", "2026-06-07"),
)


@pytest.mark.parametrize(
    ("question", "metric", "gran", "dates"),
    [
        ("Show daily steps on 2026-06-01", "steps", "day", ("2026-06-01", "2026-06-01")),
        ("Show my steps on 9 June 2026", "steps", "day", _JUNE_9),
        ("Show my daily steps ON 9 JUNE 2026?", "steps", "day", _JUNE_9),
        ("Show my weekly steps on 9 June 2026", "steps", "week", _JUNE_9),
        ("Show my steps on 2026-06-09 by week", "steps", "week", _JUNE_9),
        ("Show my HRV on 9 June 2026", "hrv", "day", _JUNE_9),
        ("Show my active energy on 2026-06-09", "active_energy", "day", _JUNE_9),
        ("Show my resting heart rate on 9 June 2026", _RHR, "day", _JUNE_9),
        ("Show steps on 2024-02-29", "steps", "day", ("2024-02-29", "2024-02-29")),
        ("Show steps on 0001-01-02", "steps", "day", ("0001-01-02", "0001-01-02")),
        ("Show steps on 9999-12-30", "steps", "day", ("9999-12-30", "9999-12-30")),
        ("Show my heart rate variability trend this year", "hrv", "week", _YTD),
        ("Heart rate variability", "hrv", "week", _M90),
        ("Show my heart-rate variability this month", "hrv", "week", _MO),
        ("Show my heart rate variability SDNN by day for June 2026", "hrv", "day", _JUN),
        ("Show HRV by week last week", "hrv", "week", _WK),
        ("Group HRV by week last week", "hrv", "week", _WK),
        ("RHR", _RHR, "week", _M90),
        ("Show daily RHR last month", _RHR, "day", _MAY),
        ("Show my resting heart-rate this year by day", _RHR, "day", _YTD),
        ("Show my active energy burned this year by month", "active_energy", "month", _YTD),
        ("Show my steps this month", "steps", "week", _MO),
        ("Show weekly steps this month", "steps", "week", _MO),
        ("Can you show steps over the last week, please?", "steps", "week", _WK),
        (
            "How have my daily steps changed this week?",
            "steps",
            "day",
            ("2026-06-15", "2026-06-17"),
        ),
        ("How has my heart-rate variability changed last month?", "hrv", "week", _MAY),
        ("Show my steps this year, grouped by month", "steps", "month", _YTD),
        ("Show my steps this year daily", "steps", "day", _YTD),
        ("Show my steps for June 2026 grouped by week", "steps", "week", _JUN),
        ("Show steps from 2026-06-01 to 2026-06-07 by day", "steps", "day", _J17),
        ("Show my steps over the last 30 days", "steps", "week", ("2026-05-19", "2026-06-17")),
        (
            "Show my daily steps from 28 Dec 2025 to 3 Jan 2026",
            "steps",
            "day",
            ("2025-12-28", "2026-01-03"),
        ),
        (
            "Show my weekly HRV from 29 Feb 2024 to 15 Apr 2024",
            "hrv",
            "week",
            ("2024-02-29", "2024-04-15"),
        ),
        (
            "Show my weekly resting heart rate from 1 Sep 2025 to 15 Oct 2025",
            _RHR,
            "week",
            ("2025-09-01", "2025-10-15"),
        ),
        (
            "Show my monthly active energy from 1 Sept 2025 to 10 Jun 2026",
            "active_energy",
            "month",
            ("2025-09-01", "2026-06-10"),
        ),
        (
            "Show my weekly steps from 2 Jan 0001 to 15 Feb 0001",
            "steps",
            "week",
            ("0001-01-02", "0001-02-15"),
        ),
        (
            "Show my weekly steps from 2 Jan 0002 to 15 Feb 0002",
            "steps",
            "week",
            ("0002-01-02", "0002-02-15"),
        ),
        (
            "Show my daily steps from 24 Dec 9999 to 30 Dec 9999",
            "steps",
            "day",
            ("9999-12-24", "9999-12-30"),
        ),
    ],
)
def test_trend_synonyms_and_explicit_grouping_preserve_scope(
    question: str, metric: str, gran: str, dates: tuple[str, str]
) -> None:
    args = {"metric_id": metric, "granularity": gran, "start_date": dates[0], "end_date": dates[1]}
    plan = plan_local_question(question, _profile())
    assert plan == {"tool_name": "get_trend", "arguments": args}


@pytest.mark.parametrize(
    ("question", "expected"),
    [
        ("Show daily and weekly steps", "interval"),
        ("Show weekly steps by day this month", "interval"),
        ("Show steps by day and week this month", "interval"),
        ("Show monthly steps daily", "interval"),
        ("Show my steps last week and this week by day", "date range"),
        ("Show daily steps except weekends", "date range"),
        ("Show my steps this year by hour", "interval"),
        ("Show my steps from 2026-06-01 daily", "date range"),
        ("Show RHR and HRV this year", "one metric"),
        ("Show my resting heart rate variability", "one metric"),
        ("resting heart rate variability", "one metric"),
        ("Show steps and blood pressure this year", "supported trend metric"),
        ("Show my HRV and workouts this month", "supported trend metric"),
        ("Show steps during my last run", "supported trend metric"),
        ("Show my steps by hour this year", "interval"),
        ("Show steps at night", "supported trend metric"),
        ("Show quarterly steps this year", "interval"),
        ("Group that by hour", "day, week, or month"),
        ("By week", "Ask about this answer"),
        ("Monthly", "Ask about this answer"),
        ("Running only", "Ask about this answer"),
        ("Do that by day and show my last workout", "Ask about this answer"),
        ("Show heart rate during my last workout", "workout summary"),
        ("Group that by week and month", "Ask about this answer"),
        ("Group that by day last week", "Ask about this answer"),
        ("Group by day and week", "Ask about this answer"),
        ("Show it hourly", "Ask about this answer"),
        ("Show only running and cycling", "one workout type"),
        ("Show only running last month", "ranked list"),
        ("Compare that to the prior period and HRV", "both date ranges"),
        ("Daily instead for steps", "Ask about this answer"),
        ("Show steps daily instead", "Ask about this answer"),
        ("Show my most recent workout from 2026-06-01", "date range"),
    ],
)
def test_unsupported_ambiguous_and_unresolved_requests_return_clarification(
    question: str, expected: str
) -> None:
    plan = plan_local_question(question, _profile())
    assert plan is not None and plan["tool_name"] == "get_fallback_answer"
    assert plan["arguments"]["reason"] == "clarification_needed"
    assert expected in plan["arguments"]["text"]


@pytest.mark.parametrize(
    ("question", "args"),
    [
        ("Show my most recent workout", {}),
        ("Show my most recent workout in May 2026", {"start_date": _MAY[0], "end_date": _MAY[1]}),
        ("Show my most recent workout over 5k", None),
        ("Show my last workout and blood pressure", None),
        ("What was my last workout?", {}),
        ("What is my most recent workout?", None),
    ],
)
def test_most_recent_workout_paraphrase_stays_narrow(
    question: str, args: dict[str, str] | None
) -> None:
    expected = None if args is None else {"tool_name": "get_last_workout", "arguments": args}
    assert plan_local_question(question, _profile()) == expected


@pytest.mark.parametrize(
    "question",
    [
        "Advice on nutrition",
        "Can I bike on wet roads?",
        "How can I improve my running on hills?",
        "What is the effect of coffee on my resting heart rate?",
        "What steps should I take before a marathon?",
        "Why did my HRV drop?",
        "Why did my HRV drop since last week?",
        "What is the difference between daily and weekly steps?",
        "Why are my resting heart rate and HRV correlated?",
        "How have my daily steps changed my health?",
    ],
)
def test_unrelated_prose_and_open_questions_remain_none(question: str) -> None:
    assert plan_local_question(question, _profile()) is None


@pytest.mark.parametrize(
    ("spelling", "day", "title"),
    [
        ("2026-06-01", "2026-06-01", "1 Jun 2026"),
        ("9 June 2026", "2026-06-09", "9 Jun 2026"),
        ("2026-06-09", "2026-06-09", "9 Jun 2026"),
        ("29 February 2024", "2024-02-29", "29 Feb 2024"),
        ("June 9, 2026", "2026-06-09", "9 Jun 2026"),
        ("9 Jun 2026", "2026-06-09", "9 Jun 2026"),
    ],
)
def test_workout_plans_preserve_single_day_and_summary_title(spelling, day, title):
    bounds = {"start_date": day, "end_date": day}
    running = {**bounds, "activity_type": "Running"}
    assert plan_local_question(f"Show my last run on {spelling}", _profile()) == {
        "tool_name": "get_last_workout",
        "arguments": running,
    }
    assert plan_local_question(f"Top 3 runs on {spelling}", _profile()) == {
        "tool_name": "get_top_workouts",
        "arguments": {**running, "metric": "duration", "n": 3},
    }
    assert plan_local_question(f"How many workouts on {spelling}?", _profile()) == {
        "tool_name": "get_period_summary",
        "arguments": {**bounds, "title": title},
    }
    assert plan_local_question(f"Show running volume on {spelling}", _profile()) == {
        "tool_name": "get_period_summary",
        "arguments": {**running, "title": title},
    }


@pytest.mark.parametrize(
    "question",
    [
        "Show daily steps on 2026-6-9",
        "Show daily steps on ٩ June 2026",
        "Show daily steps on 2026-02-29",
        "Show daily steps on 29 February 2026",
        "How many workouts on 31 June 2026?",
        "Top 3 runs on 0 June 2026",
        "Show my last run on 2026-13-01",
        "Show daily steps on 0001-01-01",
        "Show my last run on 9999-12-31",
        "How many workouts on 31 December 9999?",
        "Show HRV on 9999-12-30 by week",
        "Show sleep on 9999-12-01 by month",
        "Show daily steps and HRV on 9 June 2026",
        "Show weekly steps on 2026-06-09 by day",
        "Show my last run on a day in June 2026",
        "How many workouts on x June 2026?",
        "Top 3 longest runs on vacation last week",
        "Show my last run on:",
        "Show my last run exactly on",
        "Show my last run on 9",
        "How many workouts on 9 June",
        "Show my last run 9 June 2026",
        "Top 3 longest runs 9 June 2026",
        "Show my last run on 31 Jun 2026",
        "Show daily steps on June 9",
        "Show daily steps on 9th June 2026",
        "Show my last run 2026-06-09",
        "Show daily steps in 2026-06-09",
        "Show daily steps on 09-06-2026",
        "Show daily steps on 2026-06-01 and 2026-06-09",
        "Show my last run on 9 June 2026 in June 2026",
        "How many workouts on 9 June 2026 last week?",
        "Top 3 runs last week on 9 June 2026",
        "Show daily steps on 9 June 2026 over the last 7 days",
        "Compare steps on 2026-06-09 vs 2026-06-08",
        "Compare my running on 9 June 2026 vs 8 June 2026",
        "On 9 June 2026 show daily sleep",
        "On 2026-06-09 show my last run",
        "Show daily steps roughly on 9 June 2026",
        "Show daily steps on the 9 June 2026",
        "Show daily steps on 9 June 2026 morning",
        "How many workouts on 9 June 2026 after dinner?",
        "Top 0 runs on 9 June 2026",
        "Top 101 runs on 9 June 2026",
        "Top -3 runs on 9 June 2026",
        "Group that by day on 9 June 2026",
        "Compare that to the prior period on 9 June 2026",
        "Show only running on 9 June 2026",
        "Show steps daily instead on 2026-06-09",
        "Show runs on 9 June 2026",
        "Why did my HRV drop on 9 June 2026?",
        "Is my resting heart rate healthy on 9 June 2026?",
        "Diagnose my resting heart rate on 2026-06-09",
        "Show if my resting heart rate was normal on 9 June 2026",
        "On 9 June 2026 show my daily steps",
    ],
)
def test_single_day_rejects_invalid_and_unsafe_requests(question: str) -> None:
    plan = plan_local_question(question, _profile())
    assert plan is not None and plan["tool_name"] == "get_fallback_answer"
    assert plan["arguments"]["reason"] == "clarification_needed"


@pytest.mark.parametrize(
    "question",
    [
        "Show steps on 9 June 2026",
        "Show my daily sleep coverage on 2026-06-09",
        "Show my last run on 9 June 2026",
        "How many workouts on 9 June 2026?",
        "Top 3 runs on 9 June 2026",
        "Show daily steps on 31 June 2026",
    ],
)
def test_complete_day_does_not_require_an_import_date(question: str) -> None:
    expected = plan_local_question(question, _profile())
    assert expected is not None
    assert plan_local_question(question, _profile(latest_date=None)) == expected


@pytest.mark.parametrize(
    ("question", "start", "end"),
    [
        ("Average daily steps from 4 Jun 2026 to 10 Jun 2026", "2026-06-04", "2026-06-10"),
        ("Average daily steps from 29 Feb 2024 to 6 Mar 2024", "2024-02-29", "2024-03-06"),
        ("Average daily steps from 1 Sep 2026 to 7 Sep 2026", "2026-09-01", "2026-09-07"),
        ("Average daily steps from 1 Sept 2026 to 7 Sept 2026", "2026-09-01", "2026-09-07"),
        ("Average daily steps from 28 Dec 2025 to 3 Jan 2026", "2025-12-28", "2026-01-03"),
        ("Average daily steps from 2 Jan 0001 to 8 Jan 0001", "0001-01-02", "0001-01-08"),
        ("Average daily steps from 24 Dec 9999 to 30 Dec 9999", "9999-12-24", "9999-12-30"),
    ],
)
def test_dashboard_step_average_drafts_preserve_english_dates(
    question: str, start: str, end: str
) -> None:
    assert plan_local_question(question, _profile()) == {
        "tool_name": "get_metric_average",
        "arguments": {"metric_id": "steps", "start_date": start, "end_date": end},
    }


@pytest.mark.parametrize(
    ("question", "this_bounds", "last_bounds", "labels"),
    [
        (
            "Compare steps from 4 Jun 2026 to 10 Jun 2026 vs 28 May 2026 to 3 Jun 2026",
            ("2026-06-04", "2026-06-10"),
            ("2026-05-28", "2026-06-03"),
            ("4 Jun 2026 to 10 Jun 2026", "28 May 2026 to 3 Jun 2026"),
        ),
        (
            "Compare steps from 10 Jun 2026 to 10 Jun 2026 vs 9 Jun 2026 to 9 Jun 2026",
            ("2026-06-10", "2026-06-10"),
            ("2026-06-09", "2026-06-09"),
            ("10 Jun 2026 to 10 Jun 2026", "9 Jun 2026 to 9 Jun 2026"),
        ),
        (
            "Compare steps from 29 Feb 2024 to 6 Mar 2024 vs 22 Feb 2024 to 28 Feb 2024",
            ("2024-02-29", "2024-03-06"),
            ("2024-02-22", "2024-02-28"),
            ("29 Feb 2024 to 6 Mar 2024", "22 Feb 2024 to 28 Feb 2024"),
        ),
        (
            "Compare steps from 1 Sep 2026 to 7 Sep 2026 vs 25 Aug 2026 to 31 Aug 2026",
            ("2026-09-01", "2026-09-07"),
            ("2026-08-25", "2026-08-31"),
            ("1 Sep 2026 to 7 Sep 2026", "25 Aug 2026 to 31 Aug 2026"),
        ),
        (
            "Compare steps from 1 Sept 2026 to 7 Sept 2026 vs 25 Aug 2026 to 31 Aug 2026",
            ("2026-09-01", "2026-09-07"),
            ("2026-08-25", "2026-08-31"),
            ("1 Sep 2026 to 7 Sep 2026", "25 Aug 2026 to 31 Aug 2026"),
        ),
        (
            "Compare steps from 28 Dec 2025 to 3 Jan 2026 vs 21 Dec 2025 to 27 Dec 2025",
            ("2025-12-28", "2026-01-03"),
            ("2025-12-21", "2025-12-27"),
            ("28 Dec 2025 to 3 Jan 2026", "21 Dec 2025 to 27 Dec 2025"),
        ),
        (
            "Compare steps from 9 Jan 0001 to 15 Jan 0001 vs 2 Jan 0001 to 8 Jan 0001",
            ("0001-01-09", "0001-01-15"),
            ("0001-01-02", "0001-01-08"),
            ("9 Jan 1 to 15 Jan 1", "2 Jan 1 to 8 Jan 1"),
        ),
        (
            "Compare steps from 24 Dec 9999 to 30 Dec 9999 vs 17 Dec 9999 to 23 Dec 9999",
            ("9999-12-24", "9999-12-30"),
            ("9999-12-17", "9999-12-23"),
            ("24 Dec 9999 to 30 Dec 9999", "17 Dec 9999 to 23 Dec 9999"),
        ),
    ],
)
def test_dashboard_step_comparison_drafts_preserve_english_dates_and_order(
    question: str,
    this_bounds: tuple[str, str],
    last_bounds: tuple[str, str],
    labels: tuple[str, str],
) -> None:
    assert plan_local_question(question, _profile()) == {
        "tool_name": "get_comparison",
        "arguments": {
            "this_start": this_bounds[0],
            "this_end": this_bounds[1],
            "last_start": last_bounds[0],
            "last_end": last_bounds[1],
            "this_label": labels[0],
            "last_label": labels[1],
            "metric_ids": ["steps"],
        },
    }
