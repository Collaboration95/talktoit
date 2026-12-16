"""Plain-language totals of one workout type plan one explicit date range or ask locally."""

from __future__ import annotations

from collections.abc import Iterator, Mapping, Sequence
from contextlib import closing
from datetime import date
from typing import Any, Literal
from unittest.mock import MagicMock

import duckdb
import pytest

from app.cli.render import render_response
from app.db.data_profile import DataProfile
from app.db.schema import reset_schema
from app.llm.local_planner import plan_local_question, saved_summary_scope_is_current
from app.llm.orchestrator import ChatOrchestrator
from app.llm.provider_gateway import ProviderGateway
from app.models.chat import ChatResponse
from app.models.templates import FallbackData

_STR = "TraditionalStrengthTraining"
_PROFILE = DataProfile(
    first_date=date(2026, 3, 9),
    latest_date=date(2026, 6, 10),
    workout_types=("Cycling", "Running", "Traditional Strength Training"),
    metrics=("Steps",),
)
_MAY = ("2026-05-01", "2026-05-31")
_JUNE = ("2026-06-01", "2026-06-10")
_WEEK = ("2026-06-01", "2026-06-07")


def _summary(activity: str, span: tuple[str, str] = _MAY, **extra: str) -> dict[str, Any]:
    arguments = {"start_date": span[0], "end_date": span[1], "activity_type": activity, **extra}
    return {"tool_name": "get_period_summary", "arguments": arguments}


def _clarification(question: str) -> str:
    plan = plan_local_question(question, _PROFILE)
    assert plan is not None and plan["tool_name"] == "get_fallback_answer"
    assert plan["arguments"]["reason"] == "clarification_needed"
    text = plan["arguments"]["text"]
    # The CLI prints the whole sentence, example included, wrapped to the terminal.
    data = FallbackData(question=question, table=None, text=text, reason="clarification_needed")
    response = ChatResponse(template_id="fallback", data=data.model_dump(mode="json"), narrative="")
    assert len(text) <= 240 and text in " ".join(render_response(response).split())
    return text


@pytest.mark.parametrize(
    ("question", "expected"),
    [
        ("How far did I run in May 2026?", _summary("Running")),
        ("How far did I run last month?", _summary("Running")),
        ("How far did I ride this month?", _summary("Cycling", _JUNE)),
        ("How far did I cycle in km from 2026-05-01 to 2026-05-31?", _summary("Cycling")),
        (
            "How far did I run on May 19, 2026?",
            _summary("Running", ("2026-05-19", "2026-05-19"), title="19 May 2026"),
        ),
        ("How far did I go during my strength training workouts in May 2026?", _summary(_STR)),
        (
            "How far did I go during my bike rides over the last 10 days?",
            _summary("Cycling", _JUNE),
        ),
        ("Show my cycling duration last month", _summary("Cycling")),
        ("Show me my run count this month", _summary("Running", _JUNE)),
        ("My gym duration in May 2026", _summary(_STR)),
        ("Show my cycling distance in miles last month", _summary("Cycling", distance_unit="mi")),
        ("How much time did I spend jogging in May 2026?", _summary("Running")),
        ("How much time did I spend strength training last month?", _summary(_STR)),
    ],
)
def test_plain_language_totals_plan_one_workout_type(question: str, expected: dict) -> None:
    assert plan_local_question(question, _PROFILE) == expected


@pytest.mark.parametrize(
    ("question", "example"),
    [
        ("How far did I run?", "Show my running distance"),
        ("How far did I ride in miles?", "Show my cycling distance in miles"),
        ("How far did I go during my gym sessions?", "Show my strength training distance"),
        ("Show my cycling duration", "Show my cycling duration"),
        ("How much time did I spend running?", "Show my running duration"),
        ("Show my weight training count", "Show my strength training count"),
    ],
)
def test_a_missing_date_range_asks_with_the_same_total(question: str, example: str) -> None:
    assert _clarification(question).endswith(f"Try “{example} last month”.")
    # The example plans exactly the question with that date range, never the latest 7 days.
    dated = plan_local_question(f"{question.rstrip('?')} last month", _PROFILE)
    assert dated is not None and dated["tool_name"] == "get_period_summary"
    assert plan_local_question(f"{example} last month", _PROFILE) == dated


@pytest.mark.parametrize(
    ("question", "example", "planned"),
    [
        (
            "Show runs last week",
            "Show my running volume from 2026-06-01 to 2026-06-07",
            _summary("Running", _WEEK),
        ),
        (
            "Show my cycling pace in May 2026",
            "Show my cycling volume in May 2026",
            _summary("Cycling"),
        ),
        (
            "How far did I go during my strength workout last month?",
            "Show my strength training volume in May 2026",
            _summary(_STR),
        ),
        (
            "Show my weight lifting sessions in May 2026",
            "Show my strength training volume in May 2026",
            _summary(_STR),
        ),
        (
            "My runs in miles in May 2026",
            "Show my running volume in miles in May 2026",
            _summary("Running", distance_unit="mi"),
        ),
        (
            "How far did I go during my runs and rides this month?",
            "Show my running volume from 2026-06-01 to 2026-06-10",
            _summary("Running", _JUNE),
        ),
    ],
)
def test_unsupported_details_name_a_working_total_for_the_same_dates(
    question: str, example: str, planned: dict
) -> None:
    text = _clarification(question)
    assert ";" not in text and ":" not in text
    assert text.startswith("I can show the workout count, distance and duration for one activity.")
    assert text.endswith(f"Try “{example}”.")
    assert plan_local_question(example, _PROFILE) == planned


def test_boundary_date_activity_clarification_omits_unusable_example() -> None:
    assert (
        _clarification("Show my runs from 0001-01-01 to 0001-01-05")
        == "I can show the workout count, distance and duration for one activity."
    )


@pytest.mark.parametrize(
    ("question", "needle"),
    [
        ("My cycling calories in May 2026", "only as recorded active energy in kilojoules (kJ)"),
        ("My runs in miles and km in May 2026", "Ask for one distance unit, km or miles."),
        ("Show my runs using Strava in May 2026", "can't filter answers by the app or device"),
    ],
)
def test_named_units_and_sources_keep_their_own_guidance(question: str, needle: str) -> None:
    assert needle in _clarification(question)


@pytest.mark.parametrize(
    "question",
    [
        # One workout, several or unsupported activities, other measures, units and qualifiers.
        "How far did I run on my last run?",
        "How far did I go during my run in May 2026?",
        "Show my bike ride distance in May 2026",
        "Show my strength workout duration last month",
        "How far did I go during my workouts in May 2026?",
        "How far did I run and ride in May 2026?",
        "How far did I swim in May 2026?",
        "How far did I walk in May 2026?",
        "How much time did I spend walking last month?",
        "How much time did I spend at the gym last month?",
        "How far did I run per week in May 2026?",
        "How far did I run in yards in May 2026?",
        "How far did I run outdoors in May 2026?",
        "How far did I run in the rain last month?",
        "How far above my average did I run last month?",
        "How far didn't I run in May 2026?",
        "How far should I run last month?",
        "Show my cycle count last month",
        "Show my step count last month",
        "Show my running energy in kJ last month",
        "Show my running distance in miles and km last month",
        "How long did I run in May 2026?",
    ],
)
def test_other_wording_never_becomes_a_total(question: str) -> None:
    plan = plan_local_question(question, _PROFILE)
    assert plan is None or plan["tool_name"] != "get_period_summary"


@pytest.mark.parametrize(
    ("question", "needle"),
    [
        ("How far did I run yesterday?", "Give one date range, such as last week"),
        ("How far did I run last weekend?", "Give one date range, such as last week"),
        ("Show my cycling duration this quarter", "Give one date range, such as last week"),
        ("How far did I run in 2026?", "Give one date range, such as last week"),
        ("How far did I run in May?", "Include the year with the month, for example, May 2026."),
    ],
)
def test_unsupported_or_incomplete_dates_are_never_guessed(question: str, needle: str) -> None:
    assert needle in _clarification(question)


@pytest.mark.parametrize(
    ("question", "saved_activity", "current"),
    [
        ("How far did I run in May 2026?", "Running", True),
        ("How far did I run in miles in May 2026?", "Running", True),
        ("How much time did I spend strength training last month?", _STR, True),
        # Earlier optional plans could total other workouts or guess dates; they are never edited.
        ("How far did I run in May 2026?", None, False),
        ("How far did I run in miles in May 2026?", None, False),
        ("Show my cycling duration last month", "Running", False),
        ("How far did I run?", "Running", False),
        ("How far did I run yesterday?", "Running", False),
        ("How far did I run in May?", "Running", False),
    ],
)
def test_saved_plain_language_totals_keep_their_one_workout_type(
    question: str, saved_activity: str | None, current: bool
) -> None:
    assert saved_summary_scope_is_current(question, saved_activity) is current


class _Gateway(ProviderGateway):
    def __init__(self) -> None:
        super().__init__(MagicMock(), mode="remote_planning_and_narration", provider="groq")
        self.stages: list[str] = []

    async def complete(
        self, stage: Literal["planning", "narration"], messages: Sequence[Mapping[str, Any]]
    ) -> str:
        self.stages.append(stage)
        raise AssertionError("A plain-language total never reaches a provider")


@pytest.fixture
def conn() -> Iterator[duckdb.DuckDBPyConnection]:
    with closing(duckdb.connect(":memory:")) as db:
        reset_schema(db)
        db.execute(
            """
            INSERT INTO workouts
                (id, activity_type, duration, duration_unit, source_name, start_date, end_date)
            VALUES
                (1, 'TraditionalStrengthTraining', 50.0, 'min', 'Watch',
                 '2026-05-21 01:00:00', '2026-05-21 01:50:00'),
                (2, 'TraditionalStrengthTraining', 45.0, 'min', 'Watch',
                 '2026-05-28 01:00:00', '2026-05-28 01:45:00'),
                (3, 'Running', 30.0, 'min', 'Watch', '2026-05-20 00:00:00', '2026-05-20 00:30:00');
            INSERT INTO workout_statistics (workout_id, type, sum, unit)
            VALUES (3, 'HKQuantityTypeIdentifierDistanceWalkingRunning', 5600.0, 'm');
            """
        )
        yield db


@pytest.mark.parametrize(
    ("question", "sentence"),
    [
        (
            "How far did I go during my strength training workouts in May 2026?",
            "Traditional Strength Training · You recorded 2 workouts totaling 95 min. "
            "Distance is unavailable.",
        ),
        (
            "How far did I run in miles in May 2026?",
            "Running · You recorded 1 workout totaling 3.5 mi (5.6 km) and 30 min.",
        ),
        ("How far did I ride in May 2026?", "No workouts were recorded for the requested period."),
    ],
)
async def test_the_shared_chat_path_answers_measured_totals_locally(
    conn: duckdb.DuckDBPyConnection, question: str, sentence: str
) -> None:
    gateway = _Gateway()
    answer = await ChatOrchestrator(MagicMock(), conn, gateway=gateway).answer(
        question, data_profile=_PROFILE
    )
    assert gateway.stages == []
    assert answer.template_id == "period_summary"
    assert answer.metadata.provenance == "deterministic_local"
    assert sentence in answer.narrative
    assert "TraditionalStrengthTraining" not in answer.narrative
