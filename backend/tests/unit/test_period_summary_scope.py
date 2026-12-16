"""Workout totals keep the requested activity scope or ask locally."""

from __future__ import annotations

import json
from collections.abc import Iterator
from contextlib import closing
from datetime import date
from typing import cast

import duckdb
import pytest

from app.db.data_profile import DataProfile
from app.db.schema import reset_schema
from app.llm.cache_keys import snapshot_plan
from app.llm.followup_history import resolve_conversation_followup
from app.llm.followups import UNUSABLE_PARENT_MESSAGE
from app.llm.local_planner import plan_local_question, saved_summary_scope_is_current
from app.llm.tools import dispatch_tool
from app.llm.vocabulary import activity_type_for_term
from app.state.app_state import AppStateRepository

_STR = "TraditionalStrengthTraining"
_PROFILE = DataProfile(
    first_date=date(2026, 3, 9),
    latest_date=date(2026, 6, 10),
    workout_types=("Cycling", "Running", "Traditional Strength Training"),
    metrics=("Steps",),
)
_RANGE = ("2026-05-12", "2026-06-10")
_MAY = ("2026-05-01", "2026-05-31")
_JUNE = ("2026-06-01", "2026-06-10")
_LAST_7 = ("2026-06-04", "2026-06-10")


def _summary(span: tuple[str, str], activity: str | None = None, **extra: str) -> dict:
    arguments = {"start_date": span[0], "end_date": span[1], **extra}
    if activity is not None:
        arguments["activity_type"] = activity
    return {"tool_name": "get_period_summary", "arguments": arguments}


@pytest.mark.parametrize(
    ("question", "expected"),
    [
        # Strength names used to fall back to all workouts.
        ("Show my strength training volume from 2026-05-12 to 2026-06-10", _summary(_RANGE, _STR)),
        ("Show my strength training summary in May 2026", _summary(_MAY, _STR)),
        ("Show my traditional strength training volume last month", _summary(_MAY, _STR)),
        ("Show my gym volume from 2026-05-12 to 2026-06-10", _summary(_RANGE, _STR)),
        ("How many strength training sessions did I do last month?", _summary(_MAY, _STR)),
        ("Show my strength training volume over the last 30 days", _summary(_RANGE, _STR)),
        (
            "How many strength training workouts on 2026-06-06?",
            _summary(("2026-06-06", "2026-06-06"), _STR, title="6 Jun 2026"),
        ),
        # Plural activity nouns now work with every supported date clause.
        ("How many runs did I do last month?", _summary(_MAY, "Running")),
        ("How many runs did I do over the last 7 days?", _summary(_LAST_7, "Running")),
        ("How many rides did I do in May 2026?", _summary(_MAY, "Cycling")),
        ("How many km did I ride in May 2026?", _summary(_MAY, "Cycling")),
        ("Show my training volume for running last month", _summary(_MAY, "Running")),
        # Existing generic, running and unit phrasings stay unchanged.
        ("Show my training volume from 2026-05-12 to 2026-06-10", _summary(_RANGE)),
        ("Give me a training summary for this month", _summary(_JUNE)),
        ("What was my total training volume last month?", _summary(_MAY)),
        ("How many workouts did I log last week?", _summary(("2026-06-01", "2026-06-07"))),
        ("How many kilometers did I run this month?", _summary(_JUNE, "Running")),
        # Miles keep the scope and add a local display unit beside the recorded km.
        ("How many miles did I run last month?", _summary(_MAY, "Running", distance_unit="mi")),
        ("How many recent runs?", _summary(_LAST_7, "Running")),
        # Abbreviated units and openers, as before the complete-request rules.
        ("How many mins did I run last week?", _summary(("2026-06-01", "2026-06-07"), "Running")),
        ("How many hrs did I ride last month?", _summary(_MAY, "Cycling")),
        ("Hey, show my training summary in May 2026", _summary(_MAY)),
        ("And my running volume last month?", _summary(_MAY, "Running")),
    ],
)
def test_summary_scope_comes_from_the_complete_request(question: str, expected: dict) -> None:
    assert plan_local_question(question, _PROFILE) == expected


@pytest.mark.parametrize(
    "question",
    [
        "Show my swimming training volume last month",
        "Show my yoga training summary in May 2026",
        "Show my interval training volume last month",
        "Show my functional strength training volume last month",
        "How many hand cycling workouts did I do last month?",
        "How many workouts did I do swimming last month?",
        "How many Strava running workouts did I do last month?",
        "How many indoor running workouts did I do this month?",
        "How many running workouts over 10 km did I do last month?",
        "Show my running volume without Strava last month",
        "What was my average training volume in May 2026?",
        "Show my weekly training volume last month",
        "Show my running and cycling volume last month",
        "How many running and cycling workouts did I do last month?",
        "How many long runs did I do last month?",
        "Show my running volume and cadence from 2026-05-12 to 2026-06-10",
        "Should I increase my running volume?",
    ],
)
def test_unconsumed_scope_words_clarify_instead_of_returning_totals(question: str) -> None:
    plan = plan_local_question(question, _PROFILE)
    assert plan is not None and plan["tool_name"] == "get_fallback_answer"
    assert plan["arguments"]["reason"] == "clarification_needed"
    assert "only runs, rides or strength sessions" in plan["arguments"]["text"]
    assert len(plan["arguments"]["text"]) <= 240


@pytest.mark.parametrize(
    ("question", "expected"),
    [
        # Neutral request words, punctuation and word order do not change the scope.
        ("Would you show all my training volume last month?", _summary(_MAY)),
        ("Tell me about my training volume last month", _summary(_MAY)),
        ("What has my training volume been this month?", _summary(_JUNE)),
        ("How\u02bcs my training volume this month?", _summary(_JUNE)),
        ("How much training volume did I have last month?", _summary(_MAY)),
        ("Show my running volume \u2014 last month", _summary(_MAY, "Running")),
        ("Training volume for all workouts last month", _summary(_MAY)),
        ("Training summary for my running workouts last month", _summary(_MAY, "Running")),
        ("How many workouts in total did I finish last month?", _summary(_MAY)),
        ("How many hours did I spend running last month?", _summary(_MAY, "Running")),
        ("How many times did I ride my bike last month?", _summary(_MAY, "Cycling")),
        ("How many times have I cycled this month?", _summary(_JUNE, "Cycling")),
        ("How many weight workouts did I do last month?", _summary(_MAY, _STR)),
        ("Show my weight training volume last month", _summary(_MAY, _STR)),
    ],
)
def test_neutral_wording_keeps_supported_totals(question: str, expected: dict) -> None:
    assert plan_local_question(question, _PROFILE) == expected


@pytest.mark.parametrize(
    "question",
    [
        # Unread marks and leading exclusion markers clarify instead of changing the scope.
        "How many workouts \u2260 running last week?",
        "How many workouts != running last week?",
        "How many workouts \u2212 running last week?",
        "How many workouts -running last week?",
        "How many workouts -Running last week?",
        "How many workouts !running last week?",
        "How many workouts - running last week?",
        "How many workouts ! running last week?",
        "How many workouts '-running' last week?",
        "How many workouts \u201c-running\u201d last week?",
        "How many workouts -\u201crunning\u201d last week?",
        "Show my training volume + running last month",
        "How many workouts \u4e0d\u662f running last week?",
        "How many workouts \u6e38\u6cf3 last month?",
        "How many \U0001f3ca workouts last month?",
        "How many runs\u0301 last month?",
        "How many runs\u200b last month?",
        # An unknown word still asks first, whatever mark sits beside it.
        "Show my running volume excluding \u6cf3 last month",
    ],
)
def test_unread_marks_clarify_instead_of_changing_the_total_scope(question: str) -> None:
    plan = plan_local_question(question, _PROFILE)
    assert plan is not None and plan["tool_name"] == "get_fallback_answer"
    assert plan["arguments"]["reason"] == "clarification_needed"
    assert "only runs, rides or strength sessions" in plan["arguments"]["text"]


@pytest.mark.parametrize(
    ("question", "expected"),
    [
        ("How many \u201cruns\u201d did I do last month?", _summary(_MAY, "Running")),
        ("How many runs - in total - did I do last month?", _summary(_MAY, "Running")),
        ("Hey! How many workouts did I log last week?", _summary(("2026-06-01", "2026-06-07"))),
        ("Show my strength-training volume last month", _summary(_MAY, _STR)),
        ("Show my running volume \u2014.", _summary(_LAST_7, "Running")),
        ("Show my running volume \u2014 last month.", _summary(_MAY, "Running")),
    ],
)
def test_plain_punctuation_keeps_the_same_total(question: str, expected: dict) -> None:
    assert plan_local_question(question, _PROFILE) == expected


@pytest.mark.parametrize(
    "question",
    [
        "Show my cycle volume last month",
        "How many cycles did I have last month?",
        "Show my body weight volume last month",
        "How many sessions did I do last month?",
        "How much did I run last month?",
    ],
)
def test_homonyms_and_missing_totals_cues_do_not_plan_totals(question: str) -> None:
    plan = plan_local_question(question, _PROFILE)
    assert plan is None or plan["tool_name"] != "get_period_summary"


def test_unconsumed_scope_in_rolling_and_single_day_clauses_still_clarifies() -> None:
    for question in (
        "Show my interval training volume over the last 30 days",
        "How many swims did I do over the last 7 days?",
        "How many indoor runs on 2026-06-05?",
    ):
        plan = plan_local_question(question, _PROFILE)
        assert plan is not None and plan["arguments"]["reason"] == "clarification_needed"


@pytest.mark.parametrize(
    ("term", "expected"),
    [
        ("runs", "Running"),
        ("jogging sessions", "Running"),
        ("bike rides", "Cycling"),
        ("biking", "Cycling"),
        ("strength training", _STR),
        ("Traditional  Strength Training workouts", _STR),
        ("gym sessions", _STR),
        ("weights", _STR),
        ("weight", None),
        ("weight workouts", _STR),
        ("cycle", None),
        ("cycle sessions", "Cycling"),
        ("cycles", None),
        ("hand cycling", None),
        ("functional strength training", None),
        ("swimming", None),
        ("running and cycling", None),
        ("workouts", None),
    ],
)
def test_activity_terms_resolve_whole_names_only(term: str, expected: str | None) -> None:
    assert activity_type_for_term(term) == expected


@pytest.fixture
def conn() -> Iterator[duckdb.DuckDBPyConnection]:
    with closing(duckdb.connect(":memory:")) as db:
        reset_schema(db)
        db.execute(
            """
            INSERT INTO workouts
                (id, activity_type, duration, duration_unit, source_name, start_date, end_date)
            VALUES
                (1, 'Running', 30.0, 'min', 'Watch', '2026-05-20 00:00:00', '2026-05-20 00:30:00'),
                (2, 'TraditionalStrengthTraining', 50.0, 'min', 'Watch',
                 '2026-05-21 01:00:00', '2026-05-21 01:50:00'),
                (3, 'Cycling', 90.0, 'min', 'Watch', '2026-05-22 02:00:00', '2026-05-22 03:30:00');
            """
        )
        yield db


def test_strength_volume_executes_only_strength_workouts(conn: duckdb.DuckDBPyConnection) -> None:
    question = "Show my strength training volume from 2026-05-12 to 2026-06-10"
    plan = plan_local_question(question, _PROFILE)
    assert plan is not None
    template_id, data = dispatch_tool(plan["tool_name"], plan["arguments"], conn, question)
    metrics = {metric["label"]: metric["value"] for metric in data["metrics"]}
    assert template_id == "period_summary"
    assert metrics["Workouts"] == 1
    assert metrics["Total Duration"] == pytest.approx(50.0)


@pytest.mark.parametrize(
    ("question", "saved_activity", "current"),
    [
        ("How many runs last week?", "Running", True),
        ("Show my training summary last week", None, True),
        ("Show my strength training volume last month", _STR, True),
        # Earlier planners saved these totals with a wrong or dropped scope.
        ("Show my strength training volume last month", None, False),
        ("Show my swimming training volume last month", None, False),
        ("How many runs and rides last month?", "Cycling", False),
        ("How many runs last week?", "Cycling", False),
        ("How many Strava runs last week?", "Running", False),
        ("How many workouts \u2260 running last week?", "Running", False),
        ("How many workouts - running last week?", "Running", False),
        ("How many workouts '-running' last week?", "Running", False),
        ("How many \U0001f3ca workouts last month?", None, False),
        ("How many minutes was my last run?", "Running", False),
        # A bare term before "on <date>" was read as an activity; it is now ambiguous.
        ("Show my cycle volume on 2026-06-05", "Cycling", False),
        ("How many cycles on 2026-06-05?", "Cycling", False),
        ("How many runs on 2026-06-05?", "Running", True),
        ("How many mins did I run last week?", "Running", True),
        # Wording the old cues never planned locally keeps its saved scope.
        ("How did my swimming go last month?", "Swimming", True),
        ("Only runs", "Running", True),
        # Calories and two distance units were answered in recorded units; now they ask.
        ("How many calories did I burn running in May 2026?", "Running", False),
        ("How many calories did my workouts burn in May 2026?", None, False),
        ("Show my running volume in km, miles in May 2026", "Running", False),
        # Miles saved before they were honoured keep their scope and replay in km.
        ("How many miles did I cycle in May 2026?", "Cycling", True),
    ],
)
def test_saved_total_scope_is_checked_against_current_rules(
    question: str, saved_activity: str | None, current: bool
) -> None:
    assert saved_summary_scope_is_current(question, saved_activity) is current


class _SavedTurns:
    """One saved summary turn, as the app-state repository returns it."""

    def __init__(self, question: str, arguments: dict[str, str]) -> None:
        plan = json.dumps(
            snapshot_plan({"tool_name": "get_period_summary", "arguments": arguments})
        )
        self.turn = {"id": "t1", "question": question, "canonical_plan_json": plan}

    def conversation_plan_turns(self, *_args: object, **_kwargs: object) -> list[dict]:
        return [self.turn]


@pytest.mark.parametrize("parent_turn_id", ["t1", None])
@pytest.mark.parametrize(
    ("question", "arguments", "edited"),
    [
        # An old calorie total never seeds a new answer.
        ("How many calories did I burn running in May 2026?", {"activity_type": "Running"}, None),
        # An old miles total edits in km, as it was shown; a current one keeps miles.
        ("How many miles did I run in May 2026?", {"activity_type": "Running"}, {}),
        (
            "How many miles did I run in May 2026?",
            {"activity_type": "Running", "distance_unit": "mi"},
            {"distance_unit": "mi"},
        ),
        ("How many km did I run in May 2026?", {"activity_type": "Running"}, {}),
    ],
)
def test_only_cycling_reuses_a_saved_total_only_when_its_scope_is_current(
    question: str,
    arguments: dict[str, str],
    edited: dict[str, str] | None,
    parent_turn_id: str | None,
) -> None:
    saved = _SavedTurns(question, {"start_date": _MAY[0], "end_date": _MAY[1], **arguments})
    resolved = resolve_conversation_followup(
        cast(AppStateRepository, saved),
        "c1",
        "ds1",
        "Only cycling",
        parent_turn_id=parent_turn_id,
        local_plan=None,
    )
    if edited is None:
        assert resolved.plan is None and resolved.clarification == UNUSABLE_PARENT_MESSAGE
        return
    assert resolved.clarification is None
    assert resolved.plan == _summary(_MAY, "Cycling", **edited)
