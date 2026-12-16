"""Planning averages locally: periods, clarifications, recording sources and edits."""

from __future__ import annotations

import re
from datetime import date
from typing import Any, cast

import pytest

from app.db.data_profile import DataProfile
from app.llm.cache_policy import exact_cache_eligible
from app.llm.followup_history import (
    ASK_AGAIN_MESSAGE,
    SKIPPED_REQUEST_MESSAGE,
    UNUSABLE_PARENT_MESSAGE,
    FollowupResolution,
    resolve_conversation_followup,
)
from app.llm.local_planner import (
    SOURCE_CLARIFICATION,
    _metric_average_plan,
    is_independent_data_source_request,
    names_data_source,
    plan_local_question,
)
from app.llm.local_planner_terms import normalize_request
from app.state.app_state import AppStateRepository
from tests.unit.test_followup_skipped_request import (
    Turn,
    _clarified,
    _History,
    _resolve,
)
from tests.unit.test_metric_average import PROFILE

EMPTY = DataProfile(None, None, (), ())
MAY = ("2026-05-01", "2026-05-31")
LAST_WEEK = ("2026-06-01", "2026-06-07")
LAST_30 = ("2026-05-12", "2026-06-10")
THIS_MONTH = ("2026-06-01", "2026-06-10")


def _average(metric_id: str, span: tuple[str, str]) -> dict[str, Any]:
    args = {"metric_id": metric_id, "start_date": span[0], "end_date": span[1]}
    return {"tool_name": "get_metric_average", "arguments": args}


def _clarify(text: str) -> dict[str, Any]:
    arguments = {"text": text, "reason": "clarification_needed"}
    return {"tool_name": "get_fallback_answer", "arguments": arguments}


@pytest.mark.parametrize(
    ("question", "metric_id", "span"),
    [
        ("What was my average HRV over the past 30 days, in ms?", "hrv", LAST_30),
        ("Average daily steps in May 2026", "steps", MAY),
        ("How many steps did I take on average last week?", "steps", LAST_WEEK),
        ("What was my average resting heart rate last month?", "resting_hr", MAY),
        ("What were my average steps last week?", "steps", LAST_WEEK),
        ("Average steps per day from 2026-05-01 to 2026-05-07", "steps", (MAY[0], "2026-05-07")),
        ("Mean HRV in May 2026", "hrv", MAY),
        ("Average HRV (SDNN) last month", "hrv", MAY),
        ("avg rhr from 2026-05-01 to 2026-05-31", "resting_hr", MAY),
        ("Show my average resting heart rate in bpm this month", "resting_hr", THIS_MONTH),
        ("How many steps did I take last week, on average?", "steps", LAST_WEEK),
        ("How many steps did I average per day this year?", "steps", ("2026-01-01", "2026-06-10")),
        ("Show average HRV last month", "hrv", MAY),
        ("Show average daily steps last week", "steps", LAST_WEEK),
    ],
)
def test_whole_average_requests_plan_one_metric_and_period(
    question: str, metric_id: str, span: tuple[str, str]
) -> None:
    assert plan_local_question(question, PROFILE) == _average(metric_id, span)


@pytest.mark.parametrize(
    ("question", "needle"),
    [
        ("Average HRV in seconds last month", "Other details"),
        ("Average HRV during my runs last month", "Other details"),
        ("Average daily steps over the last week", "1 Jun 2026 to 7 Jun 2026"),
        ("Average daily steps in May", "Include the year with the month"),
        ("What's my average resting heart rate?", "Give one date range"),
        ("Average HRV on 19 May 2026", "For one day"),
        ("Average steps per calendar day in May 2026 including days without data", "calendar"),
        ("Average steps on active days only in May 2026", "active days"),
        ("Average steps above 10,000 last week", "thresholds"),
        ("Average steps last week over 10000", "Give one date range"),
        ("Average HRV last 30 days", "over the last 30 days"),
        ("How many steps did I take per week on average last month?", "one value for the whole"),
        ("Average HRV by week last month", "one value for the whole"),
        ("Daily average HRV last month", "one value for the whole"),
        ("Average steps and HRV last week", "one average at a time"),
        ("Is my average resting heart rate normal last month?", "can't say whether"),
        ("Is my average HRV from my watch normal?", "can't say whether"),
        ("Is my average Apple Watch HRV normal?", "can't say whether"),
        ("Is my Apple Watch average HRV last month normal?", "can't say whether"),
        ("In Singapore, average daily steps last week", "Other details"),
        ("Average HRV on 19 May", "Give one date range"),
        ("Average daily steps on May 19", "Give one date range"),
        ("Average daily steps over the last 400 days", "2 to 366 days"),
        ("Average steps from 2025-01-01 to 2026-06-10", "shorter range"),
    ],
)
def test_other_average_requests_clarify_with_suggestions_that_plan(
    question: str, needle: str
) -> None:
    plan = plan_local_question(question, PROFILE)
    assert plan is not None and plan["tool_name"] == "get_fallback_answer"
    text = plan["arguments"]["text"]
    assert plan["arguments"]["reason"] == "clarification_needed"
    assert needle in text and len(text) <= 240
    # Every suggested request is answered, and none names a metric the question did not.
    suggestions = [s for s in re.findall(r"“([^”]+)”", text) if not s.startswith("The ")]
    for suggestion in suggestions:
        suggested = plan_local_question(suggestion, PROFILE)
        assert suggested is not None and suggested["tool_name"] != "get_fallback_answer"
    assert "hrv" in question.casefold() or not any("HRV" in s for s in suggestions)


@pytest.mark.parametrize(
    ("question", "latest", "suggestion"),
    [
        ("Average HRV on 5 June 2026", date(2026, 6, 10), "Show daily HRV on 2026-06-05"),
        ("Average daily steps this year", date(2026, 1, 1), "Show daily steps on 2026-01-01"),
    ],
)
def test_a_one_day_average_suggests_that_day_as_an_iso_date_that_plans(
    question: str, latest: date, suggestion: str
) -> None:
    profile = DataProfile(date(2025, 1, 1), latest, ("Running",), ("steps",))
    plan = plan_local_question(question, profile)
    assert plan is not None and f"“{suggestion}”" in plan["arguments"]["text"]
    suggested = plan_local_question(suggestion, profile)
    assert suggested is not None and suggested["tool_name"] == "get_trend"


LEADING = _clarify(
    "I can average steps, resting heart rate or HRV (SDNN) over one date range of 2 to 366 "
    "days. Other details, such as workouts, aren't supported. "
    "Try “Average daily steps over the last 30 days”."
)


@pytest.mark.parametrize(
    ("question", "expected"),
    [
        ("Last week, average daily steps", _average("steps", LAST_WEEK)),
        ("How many steps did I take last week, on average?", _average("steps", LAST_WEEK)),
        ("What was my average HRV over the past 30 days, in ms?", _average("hrv", LAST_30)),
        ("In Singapore, last week, average daily steps", LEADING),
        ("Last week, average daily steps in May 2026", LEADING),
        ("Hey, show my last run", None),
    ],
)
def test_only_one_leading_period_sets_an_average_range(
    question: str, expected: dict[str, Any] | None
) -> None:
    assert _metric_average_plan(normalize_request(question), PROFILE.latest_date) == expected


ENERGY_LIMIT = (
    "I can average steps, resting heart rate and HRV (SDNN). I can't average energy or calories."
)


@pytest.mark.parametrize(
    "question",
    [
        "Average active energy during runs last month",
        "Average dietary and active energy last month",
        "Average total energy last month",
        "Is my average active energy normal last month?",
        "Average resting energy last month",
        "Average basal energy burned last week",
        "What was my average active and passive energy last month?",
        "Average passive and active energy last month",
        "Average calories burned last week",
    ],
)
def test_energy_averages_get_one_limit_without_examples(question: str) -> None:
    assert plan_local_question(question, PROFILE) == _clarify(ENERGY_LIMIT)


def test_only_plain_active_energy_averages_suggest_daily_values_that_plan() -> None:
    plan = plan_local_question("Average active energy last month", PROFILE)
    assert plan is not None and plan["arguments"]["text"].startswith(f"{ENERGY_LIMIT} For daily")
    suggested = plan_local_question("Show daily active energy last month", PROFILE)
    assert suggested is not None and suggested["tool_name"] == "get_trend"


IMPORT = "Import data to use the latest recorded day, or give an explicit date range."


@pytest.mark.parametrize(
    ("question", "expected"),
    [
        ("Average HRV in May 2026", _average("hrv", MAY)),
        (
            "What was my average resting heart rate in February 2028?",
            _average("resting_hr", ("2028-02-01", "2028-02-29")),
        ),
        ("Average HRV from 2026-05-01 to 2026-05-31", _average("hrv", MAY)),
        ("Average HRV in May", _clarify("Include the year with the month.")),
        ("Average HRV last month", IMPORT),
        ("Average daily steps over the last 30 days", IMPORT),
        ("Average HRV from 2026-02-30 to 2026-03-05", "Give one date range"),
        ("Average HRV on 19 May 2026", "For one day"),
    ],
)
def test_without_an_import_only_periods_counted_from_the_latest_day_need_one(
    question: str, expected: dict[str, Any] | str
) -> None:
    plan = plan_local_question(question, EMPTY)
    if isinstance(expected, dict):
        assert plan == expected
    else:
        assert plan is not None and expected in plan["arguments"]["text"]


@pytest.mark.parametrize(
    "question",
    [
        "What does average resting heart rate mean?",
        "Why has my average HRV fallen?",
        "How does Apple Health calculate my average daily steps?",
        "How is my average HRV calculated?",
        "What is the average resting heart rate?",
        "What was my average body weight in May 2026?",
        "How many steps did I take per day last week?",
        "Compare average steps this month vs last month",
        "Show the average resting heart rate for adults",
    ],
)
def test_definitions_explanations_and_other_measures_are_not_average_requests(
    question: str,
) -> None:
    assert _metric_average_plan(normalize_request(question), PROFILE.latest_date) is None


# --- Recording sources --------------------------------------------------------------------

SOURCE_AVERAGES = (
    "Average steps from my Apple Watch last week",
    "Average HRV from my watch last month",
    "What was my average Apple Watch HRV last month?",
    "Mean daily steps from my iPhone in May 2026",
    "How many steps did I take on average on my Apple Watch last week?",
    "Average number of steps from my Apple Watch last week",
    "Average daily number of steps from my iPhone last week",
    "What was my Apple Watch average daily steps last week?",
    "Apple Watch average daily steps last week",
    "What was my Apple Watch daily average steps last week?",
    "My watch daily average steps last week",
    "What was the average daily steps from my Apple Watch last week?",
    "The average number of steps from my Apple Watch last week",
    "What was my watch's average daily steps last week?",
    "Average my watch daily steps last week",
    "At home, average my watch steps last week",
    "While traveling, average number of steps from my Apple Watch last week",
    "What is the average daily steps from my Apple Watch last week?",
    "What are the average daily steps from my iPhone in May 2026?",
    "What's the average HRV from my watch last month?",
    "My Apple Watch average daily steps last week",
    "My watch average daily steps last week",
    "Average my watch steps last week",
)


@pytest.mark.parametrize("question", SOURCE_AVERAGES)
def test_a_named_source_is_refused_before_any_other_average_reply(question: str) -> None:
    assert names_data_source(question) and is_independent_data_source_request(question)
    assert not exact_cache_eligible(question)
    for profile in (PROFILE, EMPTY):
        assert plan_local_question(question, profile) == _clarify(SOURCE_CLARIFICATION)


@pytest.mark.parametrize(
    ("question", "scoped", "independent"),
    [
        ("Average daily steps last week", False, False),
        ("Show my daily steps last week", False, False),
        ("Average steps for Apple Watch users", False, False),
        ("Is my average HRV from my watch normal?", False, False),
        ("What does average HRV on Apple Watch mean?", False, False),
        ("What does average mean on my Apple Watch?", False, False),
        ("In Singapore, average daily steps last week", False, False),
        ("What is the average resting heart rate?", False, False),
        ("What is the average HRV on Apple Watch?", False, False),
        ("Average steps by device last week", True, True),
        ("From my Apple Watch", True, False),
    ],
)
def test_source_controls_keep_their_reading(question: str, scoped: bool, independent: bool) -> None:
    assert names_data_source(question) is scoped
    assert is_independent_data_source_request(question) is independent
    assert exact_cache_eligible(question) is not scoped


# --- Edits after an average ---------------------------------------------------------------

TREND: Turn = (
    "Show daily HRV in May 2026",
    "deterministic_local",
    {
        "tool_name": "get_trend",
        "arguments": {
            "metric_id": "hrv",
            "granularity": "day",
            "start_date": MAY[0],
            "end_date": MAY[1],
        },
    },
)
AVERAGE: Turn = ("Average HRV in May 2026", "deterministic_local", _average("hrv", MAY))
GUIDANCE = _clarify(
    "This answer is one average for 1 May 2026 to 31 May 2026, so it can't be regrouped, "
    "compared or filtered here. For each day's values, ask “Show daily HRV from 2026-05-01 "
    "to 2026-05-31”."
)


@pytest.mark.parametrize(
    "question", ["By week", "Compare to previous period", "What about that?", "Only runs"]
)
def test_edits_to_the_only_or_selected_average_get_guidance_and_no_plan(question: str) -> None:
    for parent in (None, "tr_0"):
        assert _resolve(_History(AVERAGE), question, parent) == FollowupResolution(plan=GUIDANCE)
    suggested = plan_local_question("Show daily HRV from 2026-05-01 to 2026-05-31", PROFILE)
    assert suggested is not None and suggested["tool_name"] == "get_trend"


@pytest.mark.parametrize("order", [(TREND, AVERAGE), (AVERAGE, TREND)])
@pytest.mark.parametrize("question", ["By week", "Compare to previous period", "What about that?"])
def test_an_average_beside_a_trend_is_never_edited_offered_or_skipped(
    order: tuple[Turn, Turn], question: str
) -> None:
    history = _History(*order)
    unselected = _resolve(history, question)
    assert unselected.plan is None and unselected.clarification is not None
    assert TREND[0] in unselected.clarification and AVERAGE[0] not in unselected.clarification
    # Selecting each answer gives what that answer supports.
    trend_id, average_id = (f"tr_{order.index(turn)}" for turn in (TREND, AVERAGE))
    assert _resolve(history, question, average_id) == FollowupResolution(plan=GUIDANCE)
    edit = _resolve(history, question, trend_id)
    if question == "What about that?":
        assert edit == FollowupResolution()
    else:
        assert edit.plan is not None and edit.resolved_parent_turn_id == trend_id


RESTING: Turn = (
    "Average resting heart rate in May 2026",
    "deterministic_local",
    _average("resting_hr", MAY),
)


@pytest.mark.parametrize("question", ["By day", "Compare that"])
def test_edits_when_only_averages_could_be_meant_ask_again(question: str) -> None:
    resolved = _resolve(_History(AVERAGE, RESTING), question)
    assert resolved == FollowupResolution(clarification=ASK_AGAIN_MESSAGE)


@pytest.mark.parametrize("answer", [TREND, AVERAGE])
@pytest.mark.parametrize("refused", [*SOURCE_AVERAGES[:3], *SOURCE_AVERAGES[-2:]])
def test_an_unselected_edit_asks_instead_of_skipping_a_refused_source_average(
    answer: Turn, refused: str
) -> None:
    resolved = _resolve(_History(answer, _clarified(refused)), "By week")
    # Only an answer with edits is pointed to. An average gets a neutral request instead.
    expected = SKIPPED_REQUEST_MESSAGE if answer is TREND else ASK_AGAIN_MESSAGE
    assert resolved == FollowupResolution(clarification=expected)
    assert "Ask about" in SKIPPED_REQUEST_MESSAGE and "Ask about" not in ASK_AGAIN_MESSAGE
    # The refused question itself never edits or explains the selected answer.
    assert _resolve(_History(answer), refused, "tr_0") == FollowupResolution()


def test_invalid_saved_averages_and_complete_questions_get_no_guidance() -> None:
    for args in (
        {**AVERAGE[2]["arguments"], "end_date": MAY[0]},
        {**AVERAGE[2]["arguments"], "metric_id": "active_energy"},
        {"start_date": MAY[0], "end_date": MAY[1]},
    ):
        saved: Turn = (AVERAGE[0], "deterministic_local", {**AVERAGE[2], "arguments": args})
        for parent in (None, "tr_0"):
            resolved = _resolve(_History(saved), "By week", parent)
            assert resolved == FollowupResolution(clarification=UNUSABLE_PARENT_MESSAGE)
    # A complete local plan keeps precedence over guidance for the selected average.
    resolved = resolve_conversation_followup(
        cast(AppStateRepository, _History(AVERAGE)),
        "conv",
        "ds",
        "By week",
        parent_turn_id="tr_0",
        local_plan=TREND[2],
    )
    assert resolved == FollowupResolution()
