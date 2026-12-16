"""A latest-workout card is planned only when it answers the whole question."""

from __future__ import annotations

from contextlib import closing
from datetime import date
from typing import Any

import duckdb
import pytest

from app.db.data_profile import DataProfile
from app.db.schema import reset_schema
from app.llm import tools
from app.llm.local_planner import plan_local_question

_RANGE = ("2026-05-15", "2026-05-20")
_MAY = ("2026-05-01", "2026-05-31")
_CARD = "I can show your latest run, ride, session or workout"
_UNSUPPORTED_WORKOUT = "I can't answer that workout question. Try “Show my last run” for a summary."


def _profile() -> DataProfile:
    types = ("Running", "Cycling", "Traditional Strength Training")
    return DataProfile(date(2026, 3, 9), date(2026, 6, 10), types, ("Steps",))


def _last(span: tuple[str, str] | None = None, **args: Any) -> dict[str, Any]:
    if span is not None:
        args["start_date"], args["end_date"] = span
    return {"tool_name": "get_last_workout", "arguments": args}


@pytest.mark.parametrize(
    ("question", "expected"),
    [
        (
            f"How long was my last run from {_RANGE[0]} to {_RANGE[1]}?",
            _last(_RANGE, activity_type="Running"),
        ),
        (
            f"What was my last run from {_RANGE[0]} to {_RANGE[1]}?",
            _last(_RANGE, activity_type="Running"),
        ),
        ("How far was my last run in May 2026?", _last(_MAY, activity_type="Running")),
        ("When was my last run?", _last(activity_type="Running")),
        ("When did I last ride in May 2026?", _last(_MAY, activity_type="Cycling")),
        ("When did I last go for a run?", _last(activity_type="Running")),
        ("How long was my last workout?", _last()),
        ("Show my last session", _last()),
        ("Tell me about my last ride", _last(activity_type="Cycling")),
        ("How was my last run?", _last(activity_type="Running")),
        (
            "How long was my last run on 18 May 2026?",
            _last(("2026-05-18", "2026-05-18"), activity_type="Running"),
        ),
        (
            "How long was my last run over the last 30 days?",
            _last(("2026-05-12", "2026-06-10"), activity_type="Running"),
        ),
        # One duration or distance of one workout is a card value, never a 7-day total.
        ("How many minutes was my last run?", _last(activity_type="Running")),
        ("How many km was my last run?", _last(activity_type="Running")),
        ("How many km was my last ride in May 2026?", _last(_MAY, activity_type="Cycling")),
        ("How many minutes was my last workout?", _last()),
        ("How many hrs did my last workout take?", _last()),
        ("How many kilometres did my last ride cover?", _last(activity_type="Cycling")),
        ("Please, how many mins was the most recent run?", _last(activity_type="Running")),
        ("How much time was my last run?", _last(activity_type="Running")),
        (
            "How many minutes was my last long run?",
            _last(activity_type="Running", min_duration_minutes=30),
        ),
        (
            f"How many minutes was my last run from {_RANGE[0]} to {_RANGE[1]}?",
            _last(_RANGE, activity_type="Running"),
        ),
        (
            "How many minutes was my last run last week?",
            _last(("2026-06-01", "2026-06-07"), activity_type="Running"),
        ),
        # Openers on wording that always stayed local, as before the stricter head.
        ("And my latest ride?", _last(activity_type="Cycling")),
        ("Hey, show my last run", _last(activity_type="Running")),
        ("What\u2019s my last run?", _last(activity_type="Running")),
        ("Hi, how long was my last ride in May 2026?", _last(_MAY, activity_type="Cycling")),
        ("How long did my last run take?", _last(activity_type="Running")),
        ("How far did my last ride go?", _last(activity_type="Cycling")),
        ("How many min was my last run?", _last(activity_type="Running")),
        (
            "Hey, show my most recent long run",
            _last(activity_type="Running", min_duration_minutes=30),
        ),
        # Miles alone add a local display unit; the card keeps its recorded km.
        ("How many miles was my last run?", _last(activity_type="Running", distance_unit="mi")),
        (
            "How many miles did my last ride cover?",
            _last(activity_type="Cycling", distance_unit="mi"),
        ),
        (
            "How many miles was my last long run?",
            _last(activity_type="Running", min_duration_minutes=30, distance_unit="mi"),
        ),
        (
            "How many miles was my last ride in May 2026?",
            _last(_MAY, activity_type="Cycling", distance_unit="mi"),
        ),
        ("How many miles was my last session?", _last(distance_unit="mi")),
    ],
)
def test_complete_latest_workout_requests_keep_every_constraint(
    question: str, expected: dict[str, Any]
) -> None:
    assert plan_local_question(question, _profile()) == expected


@pytest.mark.parametrize(
    "question",
    ["Show me my last long run", "May I see my latest long run?", "How long was my last long run?"],
)
def test_long_run_keeps_its_documented_threshold(question: str) -> None:
    expected = _last(activity_type="Running", min_duration_minutes=30)
    assert plan_local_question(question, _profile()) == expected


@pytest.mark.parametrize(
    "question",
    [
        f"Did my last run belong to Strava from {_RANGE[0]} to {_RANGE[1]}?",
        "What was the weather like during my last run?",
        "Show my last run with Strava",
        "Show my last session of swimming",
        "What was my cadence during my last run?",
        "How fast was my last run?",
        "What shoes did I wear on my last run?",
        "Was my last ride faster than my previous ride?",
        "Show my last run over 10 km",
        "Show my last run indoors",
        "Show my last run along the river",
        "I loved my last run!",
        "How many minutes was my last workout with Strava?",
        "Show my last run volume",
        "How many minutes was my last run over 5 km?",
        "How many minutes was my last run this morning?",
        "How many minutes was my second to last run?",
        "How many minutes did my last run?",
    ],
)
def test_generic_latest_workout_failures_return_short_unsupported_fallback(question: str) -> None:
    plan = plan_local_question(question, _profile())
    assert plan is not None and plan["tool_name"] == "get_fallback_answer"
    assert plan["arguments"]["reason"] == "unsupported"
    assert plan["arguments"]["text"] == _UNSUPPORTED_WORKOUT
    assert len(plan["arguments"]["text"]) <= 240


@pytest.mark.parametrize(
    ("question", "needle"),
    [
        ("Show my last run and my last ride", "one workout at a time"),
        ("Show my last workout and my last run", "one workout at a time"),
        ("How many minutes was my last run and my last ride?", "one workout at a time"),
        ("Show my last long ride", "a long run means a run of at least 30 minutes"),
        ("Show my last long run longer than 45 minutes", "at least 30 minutes"),
        ("Show my last run with heart rate", "heart rate measurements"),
        # Latest-workout wording is answered as one workout, not with totals guidance.
        # Energy is never relabelled or converted to calories.
        ("How many calories did my last run burn?", "kilojoules (kJ)"),
        ("How many calories did my last workout burn?", "kilojoules (kJ)"),
        ("How many kcal did my last workout burn?", "kilojoules (kJ)"),
        ("Show my last run with calories", "doesn't convert energy to calories"),
        # Mixed distance units and other miles wording stay specific instead of falling through.
        ("Show my last run in miles and km", "one distance unit, km or miles"),
        ("How many mi was my latest workout?", "Try “How many miles was my last run?”"),
        ("Show my last run in miles", "Try “How many miles was my last run?”"),
        ("How far was my last run in miles?", "Try “How many miles was my last run?”"),
        ("Show my last run in miles with Strava", "Try “How many miles was my last run?”"),
        ("How many minutes was my last long ride?", "at least 30 minutes"),
        ("Hey, how many minutes was my last long workout?", "at least 30 minutes"),
        ("How many minutes was my most recent long run over 5 km?", _CARD),
        ("How many minutes was my last bike ride?", _CARD),
        ("How many km was my last gym session?", _CARD),
        ("Show my last run on May 18", "Include the year with the day and month"),
        ("Show my last run on 99 May 2026", "Give one date range"),
    ],
)
def test_unanswerable_latest_workout_details_ask_locally(question: str, needle: str) -> None:
    from app.cli.render import render_response
    from app.models.chat import ChatResponse

    plan = plan_local_question(question, _profile())
    assert plan is not None and plan["tool_name"] == "get_fallback_answer"
    assert plan["arguments"]["reason"] == "clarification_needed"
    text = plan["arguments"]["text"]
    assert needle.casefold() in text.casefold()
    assert len(text) <= 240
    rendered = render_response(
        ChatResponse(
            template_id="fallback",
            data={
                "question": question,
                "table": None,
                "text": text,
                "reason": "clarification_needed",
            },
            narrative="",
        ),
        question=question,
    )
    assert text in " ".join(rendered.split()) and "..." not in rendered


@pytest.mark.parametrize(
    ("question", "expected"),
    [
        ("How many runs last week", ("get_period_summary", "Running")),
        ("How many minutes did I run last week?", ("get_period_summary", "Running")),
        ("Give a training summary", ("get_period_summary", None)),
        ("What is my most recent workout?", None),
        ("Hey, show my last workout", None),
        ("How many minutes was my recent workout?", None),
    ],
)
def test_period_totals_and_open_questions_keep_their_routes(
    question: str, expected: tuple[str, str | None] | None
) -> None:
    plan = plan_local_question(question, _profile())
    if expected is None:
        assert plan is None  # Open wording still reaches the optional planner.
    else:
        assert plan is not None
        assert (plan["tool_name"], plan["arguments"].get("activity_type")) == expected


def test_duration_question_returns_the_true_last_run_in_range() -> None:
    """A 28-minute run is still the last run when someone asks how long it was."""
    conn = duckdb.connect(":memory:")
    reset_schema(conn)
    sql = (
        "INSERT INTO workouts (id, activity_type, duration, duration_unit, source_name, "
        "start_date, end_date) VALUES (?, ?, ?, ?, ?, ?, ?)"
    )
    rows = [
        (1, "Running", 58.0, "min", "Strava", "2026-05-17 01:00:00"),
        (2, "Running", 28.0, "min", "Synthetic Watch", "2026-05-18 01:00:00"),
    ]
    conn.executemany(sql, [(*row, row[5]) for row in rows])
    with closing(conn):
        for start, end in (_RANGE, ("2026-05-18", "2026-05-24")):
            question = f"How long was my last run from {start} to {end}?"
            plan = plan_local_question(question, _profile())
            assert plan is not None
            template, data = tools.dispatch_tool(
                plan["tool_name"], plan["arguments"], conn, question
            )
            assert template == "workout_card"
            assert (data["date"][:10], data["duration_minutes"]) == ("2026-05-18", 28.0)
