"""Unit tests for named calendar-pair metric comparisons in the local planner."""

from datetime import date

import pytest

from app.db.data_profile import DataProfile
from app.llm.local_planner import plan_local_question
from app.presentation import format_date_range

_BOUNDS = ("this_start", "this_end", "last_start", "last_end")
_KEYS = {*_BOUNDS, "this_label", "last_label", "metric_ids"}


def _profile(latest: date | None = date(2026, 6, 17)) -> DataProfile:
    first = date(2023, 1, 1) if latest else None
    return DataProfile(first, latest, ("Running",), ("Steps", "Resting HR", "HRV SDNN"))


def _assert_comparison(plan: dict[str, object] | None, metrics: list[str], bounds: str) -> None:
    s1, e1, s2, e2 = bounds.split()
    assert plan is not None and plan["tool_name"] == "get_comparison"
    args = plan["arguments"]
    assert isinstance(args, dict) and set(args) == _KEYS and args["metric_ids"] == metrics
    assert [args[k] for k in _BOUNDS] == [s1, e1, s2, e2]
    assert args["this_label"] == format_date_range(date.fromisoformat(s1), date.fromisoformat(e1))
    assert args["last_label"] == format_date_range(date.fromisoformat(s2), date.fromisoformat(e2))


def _assert_clarify(plan: dict[str, object] | None, *terms: str) -> None:
    assert plan is not None and plan["tool_name"] == "get_fallback_answer"
    args = plan["arguments"]
    assert isinstance(args, dict) and args["reason"] == "clarification_needed"
    text = str(args.get("text", "")).casefold()
    assert text.strip() and all(term in text for term in terms)


def test_metric_list_and_period_order() -> None:
    profile = _profile()
    previous_first = "2026-06-08 2026-06-14 2026-06-15 2026-06-17"
    current_first = "2026-06-15 2026-06-17 2026-06-08 2026-06-14"
    pair = plan_local_question("Compare my steps and HRV last week with this week", profile)
    _assert_comparison(pair, ["steps", "hrv"], previous_first)
    short = plan_local_question("HRV last week vs. this week?", profile)
    _assert_comparison(short, ["hrv"], previous_first)
    all_metrics = plan_local_question(
        "Compare steps, resting heart rate, and HRV this week versus last week.", profile
    )
    _assert_comparison(all_metrics, ["steps", "resting_hr", "hrv"], current_first)


@pytest.mark.parametrize(
    ("anchor", "pair", "bounds"),
    [
        ("2026-06-01", "this week vs last week", "2026-06-01 2026-06-01 2026-05-25 2026-05-31"),
        ("2026-01-02", "this week vs last week", "2025-12-29 2026-01-02 2025-12-22 2025-12-28"),
        ("2026-01-02", "last month vs this month", "2025-12-01 2025-12-31 2026-01-01 2026-01-02"),
        ("2024-03-04", "this month vs last month", "2024-03-01 2024-03-04 2024-02-01 2024-02-29"),
        ("2025-03-04", "this month vs last month", "2025-03-01 2025-03-04 2025-02-01 2025-02-28"),
    ],
)
def test_calendar_pair_rollovers_and_monday_anchor(anchor: str, pair: str, bounds: str) -> None:
    plan = plan_local_question(f"Compare resting HR {pair}", _profile(date.fromisoformat(anchor)))
    _assert_comparison(plan, ["resting_hr"], bounds)


@pytest.mark.parametrize(
    ("anchor", "question", "terms"),
    [
        (None, "Compare resting heart rate this month vs last month", ("import", "date ranges")),
        (None, "Compare my steps and HRV last week with this week", ("import", "date ranges")),
        (date.max, "Compare steps this week vs last week", ()),
        (date.max, "Compare resting heart rate this month vs last month", ()),
        (date(1, 1, 5), "Compare steps this week vs last week", ()),
        (date(1, 1, 15), "Compare resting heart rate this month vs last month", ()),
    ],
)
def test_unusable_anchor_clarifies_without_crashing(
    anchor: date | None, question: str, terms: tuple[str, ...]
) -> None:
    _assert_clarify(plan_local_question(question, _profile(anchor)), *terms)


def test_explicit_dates_still_work_without_an_import_or_compare_verb() -> None:
    dates = "from 2026-06-01 to 2026-06-07 vs 2026-05-25 to 2026-05-31"
    bounds = "2026-06-01 2026-06-07 2026-05-25 2026-05-31"
    _assert_comparison(plan_local_question(f"Steps {dates}", _profile(None)), ["steps"], bounds)
    legacy = plan_local_question(f"Compare HRV and step {dates}", _profile(None))
    _assert_comparison(legacy, ["steps", "hrv"], bounds)


def test_existing_workout_and_sleep_comparisons_keep_their_own_plans() -> None:
    workout = plan_local_question("Compare my running this month vs last month", _profile())
    assert workout and workout["tool_name"] == "get_comparison"
    args = workout["arguments"]
    assert args["activity_type"] == "Running" and "metric_ids" not in args
    sleep = plan_local_question("Compare sleep this week vs last week", _profile())
    assert sleep and sleep["tool_name"] == "get_fallback_answer"
    assert sleep["arguments"]["reason"] == "unsupported"


@pytest.mark.parametrize(
    "question",
    [
        "Compare step during my runs this week vs last week",
        "Compare resting heart rate and running this month vs last month",
        "Compare Apple Watch steps this week vs last week",
        "Compare active energy this month vs last month",
        "Compare steps and blood pressure this month vs last month",
        "Compare daily steps this month vs last month",
        "Compare top 5 steps this week vs last week",
        "Compare steps this week vs this week",
        "Compare steps this week vs last month",
        "Compare steps this week",
        "Compare steps this week vs last",
        "Compare steps this and last month",
        "Compare steps this year vs last year",
        "Compare steps this week vs last week and yesterday",
        "Compare my HRV trend last month with this month",
        "Compare steps last 7 days vs previous 7 days",
        "Compare steps this week vs 2026-06-01 to 2026-06-07",
        "Compare steps this month vs last month except weekends",
        "Compare steps and steps this week vs last week",
    ],
)
def test_incomplete_or_unsupported_requests_clarify_locally(question: str) -> None:
    _assert_clarify(plan_local_question(question, _profile()), "steps", "resting hr", "hrv")


@pytest.mark.parametrize(
    ("question", "suggestion"),
    [
        ("Compare steps this week", "Compare steps this week vs last week"),
        ("Compare steps this week, vs last", "Compare steps this week vs last week"),
        ("Compare resting HR last month", "Compare resting HR last month vs this month"),
        (
            "Compare HRV and steps this month vs last",
            "Compare HRV and steps this month vs last month",
        ),
    ],
)
def test_repair_example_is_a_valid_local_comparison(question: str, suggestion: str) -> None:
    plan = plan_local_question(question, _profile())
    assert plan and plan["tool_name"] == "get_fallback_answer"
    assert f"“{suggestion}”" in plan["arguments"]["text"]
    repaired = plan_local_question(suggestion, _profile())
    assert repaired and repaired["tool_name"] == "get_comparison"
