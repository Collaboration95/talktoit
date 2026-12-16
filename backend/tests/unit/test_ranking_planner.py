"""Focused unit tests for deterministic local workout-ranking planning."""

from __future__ import annotations

import json
import re
from datetime import date
from typing import Any, cast

import pytest

from app.db.data_profile import DataProfile
from app.llm.cache_keys import snapshot_plan
from app.llm.followup_history import resolve_conversation_followup
from app.llm.followups import UNUSABLE_PARENT_MESSAGE
from app.llm.local_planner import plan_local_question
from app.state.app_state import AppStateRepository

_STR = "TraditionalStrengthTraining"
_D7 = ("2026-06-11", "2026-06-17")
_JUN5 = ("2026-06-05", "2026-06-05")


def _profile(latest_date: date | None = date(2026, 6, 17)) -> DataProfile:
    return DataProfile(
        first_date=date(2019, 1, 1) if latest_date else None,
        latest_date=latest_date,
        workout_types=("Running", "Cycling", "Traditional Strength Training")
        if latest_date
        else (),
        metrics=("Resting HR", "Steps", "Sleep") if latest_date else (),
    )


def _rank(
    activity: str, metric: str = "duration", n: int = 5, span: tuple[str, str] | None = None
) -> dict[str, Any]:
    args: dict[str, Any] = {"activity_type": activity, "metric": metric, "n": n}
    if span is not None:
        args["start_date"], args["end_date"] = span
    return {"tool_name": "get_top_workouts", "arguments": args}


def _fallback(
    question: str, reason: str = "clarification_needed", profile: DataProfile | None = None
) -> str:
    plan = plan_local_question(question, profile or _profile())
    assert plan is not None and plan["tool_name"] == "get_fallback_answer", question
    assert plan["arguments"]["reason"] == reason, question
    return str(plan["arguments"]["text"])


def test_word_counts_in_each_ranking_position() -> None:
    profile = _profile()
    for n, word in enumerate("one two three four five six seven eight nine ten".split(), 1):
        target = "run" if n == 1 else "runs"
        for q, metric in (
            (f"Show my {word} longest {target}", "duration"),
            (f"Show my longest {word} {target}", "duration"),
            (f"Top {word} longest {target}", "duration"),
            (f"Show my top {word} {target} by distance", "distance"),
        ):
            assert plan_local_question(q, profile) == _rank("Running", metric, n), q


@pytest.mark.parametrize(
    ("question", "expected"),
    [
        ("Top 2 runs in the last 7 days", _rank("Running", n=2, span=_D7)),
        ("Show my longest two runs by distance", _rank("Running", "distance", 2)),
        ("which was my longest ride?", _rank("Cycling", "duration", 1)),
        ("Show my longest runs", _rank("Running", "duration", 5)),
        ("Top runs by distance", _rank("Running", "distance", 5)),
        ("Top 100 runs by energy", _rank("Running", "energy", 100)),
        ("Show my 100 longest bike rides", _rank("Cycling", "duration", 100)),
        ("List my top 4 gym sessions by energy", _rank(_STR, "energy", 4)),
        (
            "Top 5 runs by energy in May 2026",
            _rank("Running", "energy", span=("2026-05-01", "2026-05-31")),
        ),
        ("Show my three longest strength training sessions", _rank(_STR, "duration", 3)),
        ("Top 3 bike workouts by avg hr", _rank("Cycling", "avg_hr", 3)),
        ("Top 3 runs by heart-rate", _rank("Running", "avg_hr", 3)),
        ("Which gym session had highest HR in the last 7 days?", _rank(_STR, "avg_hr", 1, _D7)),
        ("Show my highest heart rate runs", _rank("Running", "avg_hr", 5)),
        ("Show my top two runs with the highest heart rate", _rank("Running", "avg_hr", 2)),
        ("Could you please show my FIVE longest runs?", _rank("Running", "duration", 5)),
        ("May I see my top two rides by distance?", _rank("Cycling", "distance", 2)),
    ],
)
def test_supported_ranking_metrics_and_defaults(question: str, expected: dict[str, Any]) -> None:
    assert plan_local_question(question, _profile()) == expected


@pytest.mark.parametrize(
    "question",
    [
        "Top 5 runs by calories in May 2026",
        "List my top 4 gym sessions by calories",
        "Show my top ride by calorie last week",
    ],
)
def test_calorie_rankings_ask_instead_of_ranking_kj(question: str) -> None:
    text = _fallback(question)
    assert "kilojoules (kJ)" in text and "calories" in text and len(text) <= 240
    # The offered alternative is a working ranking of recorded kJ.
    example = re.search(r"“(.+?)”", text)
    assert example is not None
    plan = plan_local_question(example[1], _profile())
    assert plan is not None and plan["arguments"]["metric"] == "energy"


def test_calorie_rankings_keep_date_clarifications_first() -> None:
    assert "year" in _fallback("Top 5 runs by calories in May")


class _SavedRanking:
    """One saved ranking turn, as the app-state repository returns it."""

    def __init__(self, question: str, metric: str) -> None:
        args = {"activity_type": "Running", "metric": metric, "n": 5}
        args.update(start_date="2026-05-01", end_date="2026-05-31")
        plan = json.dumps(snapshot_plan({"tool_name": "get_top_workouts", "arguments": args}))
        self.turn = {"id": "t1", "question": question, "canonical_plan_json": plan}

    def conversation_plan_turns(self, *_args: object, **_kwargs: object) -> list[dict]:
        return [self.turn]


@pytest.mark.parametrize("parent_turn_id", ["t1", None])
@pytest.mark.parametrize(
    ("question", "metric", "reusable"),
    [
        # Earlier releases ranked these by recorded kJ; they now ask instead.
        ("Top 5 runs by calories in May 2026", "energy", False),
        ("Show my top runs by calorie in May 2026", "energy", False),
        ("Top 5 runs by energy in May 2026", "energy", True),
        ("Top 5 runs by distance in May 2026", "distance", True),
        ("Show my longest runs in May 2026", "duration", True),
    ],
)
def test_only_rides_never_reuses_a_saved_calorie_ranking(
    question: str, metric: str, reusable: bool, parent_turn_id: str | None
) -> None:
    resolved = resolve_conversation_followup(
        cast(AppStateRepository, _SavedRanking(question, metric)),
        "c1",
        "ds1",
        "Only rides",
        parent_turn_id=parent_turn_id,
        local_plan=None,
    )
    if not reusable:
        assert resolved.plan is None and resolved.clarification == UNUSABLE_PARENT_MESSAGE
        return
    assert resolved.clarification is None
    assert resolved.plan == _rank("Cycling", metric, span=("2026-05-01", "2026-05-31"))


def test_ranking_date_scopes_and_anchor_semantics() -> None:
    profile = _profile()
    for clause, span in (
        ("on 5 June 2026", _JUN5),
        ("on 2026-06-05", _JUN5),
        ("last week", ("2026-06-08", "2026-06-14")),
        ("this year", ("2026-01-01", "2026-06-17")),
        ("in May 2026", ("2026-05-01", "2026-05-31")),
        ("in the last 7 days", _D7),
        ("during the last 366 days", ("2025-06-17", "2026-06-17")),
        ("from 2026-06-01 to 2026-06-07", ("2026-06-01", "2026-06-07")),
        ("from 5\u20138 June 2026", ("2026-06-05", "2026-06-08")),
    ):
        assert plan_local_question(f"top three runs by duration {clause}", profile) == _rank(
            "Running", "duration", 3, span
        )

    older = _profile(date(2020, 2, 12))
    assert plan_local_question("top three runs by duration last week", older) == _rank(
        "Running", "duration", 3, ("2020-02-03", "2020-02-09")
    )
    empty = _profile(latest_date=None)
    assert plan_local_question("longest run on 5 June 2026", empty) == _rank(
        "Running", n=1, span=_JUN5
    )
    assert "date range" in _fallback("longest run on 31 June 2026", profile=empty)
    assert "Import" in _fallback("Show my five longest runs over the last 7 days", profile=empty)
    assert plan_local_question("Show my five longest runs", empty) is None
    assert plan_local_question("top three runs by duration last week", empty) is None


def test_unsupported_pace_and_speed_rankings() -> None:
    pace = "Ranking workouts by pace is not supported yet. Try: Top 5 longest runs this year."
    for q in ("Top runs by pace", "Rank my running workouts by pace this year"):
        assert _fallback(q, reason="unsupported") == pace
    for q in ("Show my five fastest runs", "Which was my fastest ride?", "Top 3 rides by speed"):
        assert "not supported" in _fallback(q, reason="unsupported").casefold()


def test_invalid_counts_ask_for_a_bounded_ranking() -> None:
    msg = _fallback("Top 0 runs")
    assert "Top 2 runs by distance last week" in msg and "1 to 100" in msg
    for bad in ("05", "101", "-3", "2.5", "\u0665", "eleven", "\u00bd", "\u221e"):
        _fallback(f"Show my longest {bad} runs")


@pytest.mark.parametrize(
    "question",
    [
        "Top 2 last week",
        "Top two by distance",
        "Top 5 workouts",
        "Top 3 swims",
        "Top a dozen runs",
        "Top5 runs",
        "Top 5runs",
        "5longest runs",
        "Show my five longest run",
        "Top 5 five longest runs",
        "Show my highest calorie runs",
        "Show my 3 shortest runs",
        "Top 3 longest runs and rides",
        "Show my longest two runs by energy",
        "Top 3 runs by distance and duration",
        "Top 3 runs by elevation",
        "Top 3 runs by steps",
        "Top 3 runs by active energy",
        "Top 3 runs over 10k",
        "Top 3 runs on Strava",
        "Top 3 runs daily",
        "Top 3 runs on 5 June 2026 last week",
        "Top 3 runs from 0001-01-01 to 0001-01-07",
        "Show my last 5 longest runs",
        "Top 5 most recent runs",
        "Show my last run and longest ride",
        "Compare my top2runs this week and last week",
        "Compare my top 3 runs this week vs last week",
        "How many top 3 runs?",
        "Top 3 runs volume",
    ],
)
def test_malformed_rankings_do_not_run_another_tool(question: str) -> None:
    _fallback(question)


def test_unrelated_prose_and_non_ranking_plans() -> None:
    profile = _profile()
    for q in (
        "How do I run a speed test?",
        "Can my laptop run at full speed?",
        "What is the fastest way to run this program?",
        "What is a speed workout?",
        "Show my top 2 runners",
        "Show my longest-running process",
        "Stop my run",
    ):
        assert plan_local_question(q, profile) is None, q
    for q, tool in (
        ("Show my last five runs", "get_recent_workouts"),
        ("Compare my running this week vs last week", "get_comparison"),
        ("Show running volume last week", "get_period_summary"),
        ("Show me my last long run", "get_last_workout"),
    ):
        plan = plan_local_question(q, profile)
        assert plan is not None and plan["tool_name"] == tool
