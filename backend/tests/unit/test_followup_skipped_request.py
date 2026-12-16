"""An unselected edit never silently skips a later failed question of its own."""

from __future__ import annotations

import json
from typing import Any, cast

import pytest

from app.llm.cache_keys import snapshot_plan
from app.llm.followup_history import (
    SKIPPED_REQUEST_MESSAGE,
    UNUSABLE_PARENT_MESSAGE,
    FollowupResolution,
    resolve_conversation_followup,
)
from app.state.app_state import AppStateRepository

Turn = tuple[str, str, dict[str, Any]]
MAY = {"start_date": "2026-05-01", "end_date": "2026-05-31"}
TOTAL: Turn = (
    "How many steps did I take in May 2026?",
    "deterministic_local",
    {"tool_name": "get_step_total", "arguments": MAY},
)
MAY_20: Turn = (
    "How many steps did I take on May 20, 2026?",
    "fallback",
    {
        "tool_name": "get_trend",
        "arguments": {
            "metric_id": "steps",
            "granularity": "day",
            "start_date": "2026-05-20",
            "end_date": "2026-05-20",
        },
    },
)
MAY_2025: Turn = (
    "How many steps did I take in May 2025?",
    "fallback",
    {
        "tool_name": "get_step_total",
        "arguments": {"start_date": "2025-05-01", "end_date": "2025-05-31"},
    },
)
JUNE_WORKOUTS = {"n": 2, "start_date": "2026-06-05", "end_date": "2026-06-08"}


def _clarified(question: str) -> Turn:
    """A failed turn whose saved plan only asked for a different question."""
    arguments = {"text": "Ask a complete question.", "reason": "clarification_needed"}
    return question, "fallback", {"tool_name": "get_fallback_answer", "arguments": arguments}


def _steps(question: str, metric_id: str, granularity: str) -> Turn:
    arguments = {**MAY, "metric_id": metric_id, "granularity": granularity}
    return question, "fallback", {"tool_name": "get_trend", "arguments": arguments}


class _History:
    """Saved turns in order, filtered as the app-state follow-up read filters them."""

    def __init__(self, *turns: Turn) -> None:
        self.reads: list[tuple[str | None, bool]] = []
        self.turns = [
            {
                "id": f"tr_{index}",
                "question": question,
                "cache_outcome": outcome,
                "canonical_plan_json": json.dumps(snapshot_plan(plan)),
            }
            for index, (question, outcome, plan) in enumerate(turns)
        ]

    def conversation_plan_turns(
        self, *_args: object, parent_turn_id: str | None, include_failed: bool = False
    ) -> list[dict[str, str]]:
        self.reads.append((parent_turn_id, include_failed))
        failed_too = include_failed and parent_turn_id is None
        return [
            {key: value for key, value in turn.items() if failed_too or key != "cache_outcome"}
            for turn in self.turns
            if (failed_too or turn["cache_outcome"] != "fallback")
            and parent_turn_id in (None, turn["id"])
        ]


def _resolve(history: _History, question: str, parent: str | None = None) -> FollowupResolution:
    return resolve_conversation_followup(
        cast(AppStateRepository, history),
        "conv",
        "ds",
        question,
        parent_turn_id=parent,
        local_plan=None,
    )


_SOURCE_REFUSALS: tuple[Turn, ...] = (
    _clarified("How many steps did my iPhone count last week?"),
    _clarified("How many steps did my Apple Watch record in May 2026?"),
    _clarified("Show my last Strava run"),
    _clarified("In May 2026 show only Apple Watch steps"),
    _clarified("Show only iPhone steps last week"),
    _clarified("Show only watch workouts in May 2026"),
    _clarified("Show only Apple Watch steps in May 2026"),
    _clarified("Filter to Apple Watch steps in May 2026"),
    _clarified("Show my iPhone steps last week instead"),
    _clarified("How many steps did my iPhone count this weekend?"),
    _clarified("How many steps did my iPhone count this past week?"),
    _clarified("How many steps did my iPhone count this morning?"),
    _clarified("How many steps did my iPhone count this June?"),
    _clarified("Show my iPhone steps these past 7 days"),
    _clarified("Show steps that my iPhone counted last week"),
    _clarified("Compare my steps across devices"),
    _clarified("How many steps did I take from my iPhone last week?"),
)


@pytest.mark.parametrize("failed", [MAY_20, MAY_2025, *_SOURCE_REFUSALS])
@pytest.mark.parametrize("question", ["By week", "By day", "Compare to previous period"])
def test_unselected_edit_asks_instead_of_skipping_a_later_failed_question(
    failed: Turn, question: str
) -> None:
    history = _History(TOTAL, failed)
    resolved = _resolve(history, question)
    assert resolved == FollowupResolution(clarification=SKIPPED_REQUEST_MESSAGE)
    # One read, with no selected parent, also returns the failed turns.
    assert history.reads == [(None, True)]
    # A selected answer is still edited as asked; selecting the refused turn fails closed.
    selected = _resolve(history, "By week", "tr_0")
    assert selected.plan is not None and selected.plan["arguments"]["granularity"] == "week"
    assert selected.resolved_parent_turn_id == "tr_0"
    assert history.reads[-1] == ("tr_0", False)
    assert _resolve(history, "By week", "tr_1") == FollowupResolution(
        clarification=UNUSABLE_PARENT_MESSAGE
    )


@pytest.mark.parametrize(
    "turns",
    [
        # The failed question came before the answer, so the answer is the latest request.
        (MAY_20, TOTAL),
        (_SOURCE_REFUSALS[0], TOTAL),
        # Failed questions with no saved data request: a rejected edit and a month without
        # a year keep today's behavior.
        (TOTAL, _clarified("Only runs")),
        (TOTAL, _clarified("Only rides")),
        (TOTAL, _clarified("How many steps did I take in May?")),
        # Reference-only source filters/edits and off-path commentary, advice or product
        # explanations are not independent source-specific data requests.
        (TOTAL, _clarified("From Strava")),
        (TOTAL, _clarified("From my Apple Watch")),
        (TOTAL, _clarified("Only from my phone")),
        (TOTAL, _clarified("Show that from my phone")),
        (TOTAL, _clarified("Exclude iPhone from that")),
        (TOTAL, _clarified("Show that by device")),
        (TOTAL, _clarified("Split it by source")),
        (TOTAL, _clarified("Did my Apple Watch record that?")),
        (TOTAL, _clarified("Keep that Watch-only filter and check 2026-06-01 to 2026-06-10.")),
        (TOTAL, _clarified("Only runs from my watch")),
        (TOTAL, _clarified("Show only Apple Watch steps")),
        (TOTAL, _clarified("Filter to Apple Watch steps")),
        (TOTAL, _clarified("Show my iPhone steps instead")),
        (TOTAL, _clarified("Show my iPhone steps by week instead")),
        (TOTAL, _clarified("Filter that to Apple Watch steps in May 2026")),
        (TOTAL, _clarified("Show my Apple Watch steps that week")),
        (TOTAL, _clarified("Show these Apple Watch steps in May 2026")),
        (TOTAL, _clarified("Only from my phone in May 2026")),
        (TOTAL, _clarified("Thanks")),
        (TOTAL, _clarified("Is my iPhone step count accurate?")),
        (TOTAL, _clarified("Should I run with my Apple Watch?")),
        (
            TOTAL,
            _clarified(
                "How does Apple Health avoid double-counting steps between Apple Watch and iPhone?"
            ),
        ),
        (TOTAL, _clarified("How do I connect Garmin to Apple Health?")),
        # The same steps and days, only grouped differently or named by Apple type.
        (TOTAL, _steps("Show daily steps from 2026-05-01 to 2026-05-31", "steps", "day")),
        (
            TOTAL,
            _steps(
                "Show weekly step count in May 2026", "HKQuantityTypeIdentifierStepCount", "week"
            ),
        ),
    ],
)
def test_unselected_edit_still_uses_the_only_answer(turns: tuple[Turn, ...]) -> None:
    resolved = _resolve(_History(*turns), "By week")
    assert resolved.plan == {
        "tool_name": "get_trend",
        "arguments": {**MAY, "metric_id": "steps", "granularity": "week"},
    }
    assert resolved.resolved_parent_turn_id == f"tr_{turns.index(TOTAL)}"


def test_a_failed_edit_is_not_a_question_of_its_own() -> None:
    workouts: Turn = (
        "Show my last 2 workouts from 2026-06-05 to 2026-06-08",
        "deterministic_local",
        {"tool_name": "get_recent_workouts", "arguments": JUNE_WORKOUTS},
    )
    no_swims: Turn = (
        "Only swims",
        "fallback",
        {
            "tool_name": "get_recent_workouts",
            "arguments": {**JUNE_WORKOUTS, "activity_type": "Swimming"},
        },
    )
    resolved = _resolve(_History(workouts, no_swims), "Only runs")
    assert resolved.plan is not None
    assert resolved.plan["arguments"]["activity_type"] == "Running"
    assert resolved.resolved_parent_turn_id == "tr_0"


@pytest.mark.parametrize("failed", [MAY_20, _SOURCE_REFUSALS[0]])
@pytest.mark.parametrize(
    "bad_plan",
    [
        None,
        "raw",
        "legacy",
    ],
)
def test_untrusted_failed_plans_are_not_evidence(failed: Turn, bad_plan: str | None) -> None:
    history = _History(TOTAL, failed)
    if bad_plan is None:
        history.turns[1]["canonical_plan_json"] = cast(str, None)
    elif bad_plan == "raw":
        history.turns[1]["canonical_plan_json"] = json.dumps(failed[2])
    else:
        snapshot = snapshot_plan(failed[2])
        assert snapshot is not None
        legacy = {**snapshot, "planner_contract": "typed-plan-v4"}
        history.turns[1]["canonical_plan_json"] = json.dumps(legacy)
    assert _resolve(history, "By week").resolved_parent_turn_id == "tr_0"


RESTING: Turn = (
    "Show daily resting HR from 2026-06-01 to 2026-06-10",
    "deterministic_local",
    {
        "tool_name": "get_trend",
        "arguments": {
            "metric_id": "resting_hr",
            "granularity": "day",
            "start_date": "2026-06-01",
            "end_date": "2026-06-10",
        },
    },
)


@pytest.mark.parametrize(
    "turns",
    [
        # Another kind of answer, and a later failed edit that does not hide the question.
        (RESTING, MAY_20),
        (RESTING, _SOURCE_REFUSALS[0]),
        (TOTAL, MAY_20, _clarified("Only runs")),
        (TOTAL, _SOURCE_REFUSALS[0], _clarified("Only runs")),
        (TOTAL, _SOURCE_REFUSALS[0], _clarified("From Strava")),
    ],
)
@pytest.mark.parametrize("question", ["By week", "Compare to previous period"])
def test_other_answers_and_later_failed_edits_still_ask(
    turns: tuple[Turn, ...], question: str
) -> None:
    assert _resolve(_History(*turns), question).clarification == SKIPPED_REQUEST_MESSAGE


def test_unset_arguments_measure_the_same_scope() -> None:
    week = {"start_date": "2026-06-01", "end_date": "2026-06-07"}
    summary: Turn = (
        "Show my training summary from 2026-06-01 to 2026-06-07",
        "deterministic_local",
        {"tool_name": "get_period_summary", "arguments": week},
    )
    retry: Turn = (
        "Summarize my training from 2026-06-01 to 2026-06-07",
        "fallback",
        {"tool_name": "get_period_summary", "arguments": {**week, "activity_type": None}},
    )
    resolved = _resolve(_History(summary, retry), "Only runs")
    assert resolved.plan is not None and resolved.resolved_parent_turn_id == "tr_0"


def test_two_answers_keep_the_existing_choice() -> None:
    expected = f"Which result should I use? Choose one: {TOTAL[0]}; {RESTING[0]}."
    for failed in (MAY_20, _SOURCE_REFUSALS[0]):
        for turns in ((TOTAL, failed, RESTING), (TOTAL, RESTING, failed)):
            assert _resolve(_History(*turns), "By week").clarification == expected
