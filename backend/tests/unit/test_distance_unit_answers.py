"""Explicit miles requests convert locally; calorie and mixed-unit requests ask locally."""

from __future__ import annotations

import json
import re
from collections.abc import Iterator, Mapping, Sequence
from contextlib import closing
from datetime import date
from typing import Any, Literal
from unittest.mock import MagicMock

import duckdb
import pytest

from app.cli.render import render_response
from app.db.data_profile import DataProfile
from app.db.queries import miles_from_meters
from app.db.schema import reset_schema
from app.llm.answer_facts import narration_facts
from app.llm.local_planner import plan_local_question
from app.llm.local_presentation import present_local_response
from app.llm.orchestrator import ChatOrchestrator
from app.llm.provider_gateway import ProviderGateway
from app.llm.semantic_candidates import plan_fingerprint
from app.llm.tools import TOOL_SCHEMAS
from app.models.chat import ChatResponse

_PROFILE = DataProfile(
    first_date=date(2026, 3, 9),
    latest_date=date(2026, 6, 10),
    workout_types=("Cycling", "Running", "Traditional Strength Training"),
    metrics=("Steps",),
)
_MAY = {"start_date": "2026-05-01", "end_date": "2026-05-31"}
_ENERGY = "kilojoules (kJ)"
_TWO_UNITS = "one distance unit, km or miles"
_UNIT_SCOPE = "I can total km or miles"


def _summary(**arguments: str) -> dict[str, Any]:
    return {"tool_name": "get_period_summary", "arguments": arguments}


@pytest.mark.parametrize(
    ("question", "expected"),
    [
        ("How many miles did I cycle in May 2026?", _summary(**_MAY, activity_type="Cycling")),
        ("How many miles have I biked in May 2026?", _summary(**_MAY, activity_type="Cycling")),
        ("Show my cycling volume in miles for May 2026", _summary(**_MAY, activity_type="Cycling")),
        ("Show my training summary in miles for May 2026", _summary(**_MAY)),
        ("How far did I run in miles in May 2026?", _summary(**_MAY, activity_type="Running")),
        (
            "How many miles, minutes did I run in May 2026?",
            _summary(**_MAY, activity_type="Running"),
        ),
        (
            "How many miles did I run on 2026-05-17?",
            _summary(
                start_date="2026-05-17",
                end_date="2026-05-17",
                title="17 May 2026",
                activity_type="Running",
            ),
        ),
    ],
)
def test_miles_alone_add_a_local_display_unit_to_the_same_scope(
    question: str, expected: dict[str, Any]
) -> None:
    expected["arguments"]["distance_unit"] = "mi"
    assert plan_local_question(question, _PROFILE) == expected


@pytest.mark.parametrize(
    "question",
    [
        "How many km did I cycle in May 2026?",
        "How many kilometers did I cycle in May 2026?",
        "How many minutes did I run in May 2026?",
        "How many mins did I bike in May 2026?",
        "Show my training summary in May 2026",
    ],
)
def test_canonical_requests_keep_byte_identical_plans(question: str) -> None:
    plan = plan_local_question(question, _PROFILE)
    assert plan is not None and plan["tool_name"] == "get_period_summary"
    assert "distance_unit" not in plan["arguments"]


@pytest.mark.parametrize(
    ("question", "needle"),
    [
        # Calories can name other measures; energy stays recorded kJ and is never relabelled.
        ("How many calories did I burn running in May 2026?", _ENERGY),
        ("How many calories did my workouts burn in May 2026?", _ENERGY),
        ("How many kcal did I burn during workouts in May 2026?", _ENERGY),
        ("How many kilocalories did I burn in my running workouts in May 2026?", _ENERGY),
        ("How many Cal did I burn in my cycling sessions in May 2026?", _ENERGY),
        # Two distance units are never answered with one of them.
        ("How many miles and km did I run in May 2026?", _TWO_UNITS),
        ("How many km or miles did I run in May 2026?", _TWO_UNITS),
        ("Show my running volume in km, miles in May 2026", _TWO_UNITS),
        # Thresholds, sources, other activities and other wording stay local, never totals.
        ("How many runs over 5 miles did I do in May 2026?", _UNIT_SCOPE),
        ("How many times did I run 5 km in May 2026?", _UNIT_SCOPE),
        ("How many miles did I swim in May 2026?", _UNIT_SCOPE),
        ("How many miles did I walk in May 2026?", _UNIT_SCOPE),
        ("How many miles did I run with my Apple Watch in May 2026?", _UNIT_SCOPE),
        ("Show my indoor running volume in miles in May 2026", _UNIT_SCOPE),
        ("How many mile did I run in May 2026?", _UNIT_SCOPE),
        ("How many mi did I bike in May 2026?", _UNIT_SCOPE),
        ("How many miles and minutes did I run in May 2026?", _UNIT_SCOPE),
        ("How many miles was my last Strava ride?", _UNIT_SCOPE),
    ],
)
def test_unanswerable_unit_requests_ask_locally(question: str, needle: str) -> None:
    plan = plan_local_question(question, _PROFILE)
    assert plan is not None and plan["tool_name"] == "get_fallback_answer"
    assert plan["arguments"]["reason"] == "clarification_needed"
    assert needle in plan["arguments"]["text"]
    # The CLI prints at most 240 characters of guidance; the example must survive.
    assert len(plan["arguments"]["text"]) <= 240


@pytest.mark.parametrize(
    "question",
    [
        "How many miles is 10 km?",
        "How many km did I drive in May 2026?",
        "What is a good weekly mileage for runners?",
        "How many miles do I run per week?",
        "What was my pace per mile running in May 2026?",
        "How far is 5 km in miles?",
        "How many km are in a mile?",
        "Convert 10 miles to km",
        "Is 5 miles a long run?",
        "How many calories are in a banana?",
        "Explain how calories are measured during runs",
        "Show my daily calories",
        "How many minutes did I lift in May 2026?",
        "How long did I run in May 2026?",
    ],
)
def test_unrelated_or_open_ended_unit_wording_keeps_its_route(question: str) -> None:
    assert plan_local_question(question, _PROFILE) is None


@pytest.mark.parametrize(
    ("meters", "miles"),
    [
        (1609.344, 1.0),
        (402.336, 0.25),  # A half-tenth tie stays exact before display rounding.
        (124_500.0, 124_500 / 1609.344),
        (0.0, 0.0),
    ],
)
def test_miles_convert_once_from_the_recorded_distance(meters: float, miles: float) -> None:
    assert miles_from_meters(meters) == pytest.approx(miles, rel=1e-15, abs=0)


def test_non_finite_and_huge_distances_never_invent_a_value() -> None:
    assert miles_from_meters(float("inf")) is None
    assert miles_from_meters(float("nan")) is None
    assert miles_from_meters(1e305) == pytest.approx(1e305 / 1609.344)


def _period(km: float | None, sessions: float = 4.0, minutes: float | None = 340.0) -> dict:
    return {
        "title": "May 2026",
        "period_start": "2026-05-01",
        "period_end": "2026-05-31",
        "metrics": [
            {"label": "Workouts", "value": sessions, "unit": "sessions"},
            {"label": "Total Distance", "value": km, "unit": "km"},
            {"label": "Total Duration", "value": minutes, "unit": "min"},
            {"label": "Active Energy", "value": 11050.0, "unit": "kJ"},
        ],
    }


@pytest.mark.parametrize(
    ("km", "sentence"),
    [
        (124.5, "totaling 77.4 mi (124.5 km) and 340 min."),
        (0.402336, "totaling 0.3 mi (0.4 km) and 340 min."),
        # A short positive distance never reads as zero; each unit still rounds half up.
        (0.04, "totaling <0.1 mi (<0.1 km) and 340 min."),
        (0.05, "totaling <0.1 mi (0.1 km) and 340 min."),
        (0.06, "totaling <0.1 mi (0.1 km) and 340 min."),
        (0.0804672, "totaling 0.1 mi (0.1 km) and 340 min."),  # exactly 0.05 mi
        (0.0, "totaling 0 mi (0 km) and 340 min."),
        (None, "totaling 340 min. Distance is unavailable."),
    ],
)
def test_period_summary_states_miles_once_beside_km(km: float | None, sentence: str) -> None:
    data = _period(km)
    args = {**_MAY, "activity_type": "Cycling", "distance_unit": "mi"}
    presented, narrative = present_local_response(
        "get_period_summary", args, "period_summary", data, _PROFILE
    )
    assert narrative.endswith(f"· Cycling · You recorded 4 workouts {sentence}")
    assert len(re.findall(r"\bmi\b", narrative)) == (km is not None)
    canonical, km_narrative = present_local_response(
        "get_period_summary", {**_MAY, "activity_type": "Cycling"}, "period_summary", data, _PROFILE
    )
    # Only the local sentence changes: the payload and provider facts stay canonical.
    assert presented == canonical
    assert narration_facts("period_summary", presented) == narration_facts(
        "period_summary", canonical
    )
    assert re.search(r"\bmi\b", km_narrative) is None
    assert km_narrative.endswith(re.sub(r"\S+ mi \(([^)]+)\)", r"\1", sentence))


def test_period_summary_without_workouts_has_no_distance_claim() -> None:
    args = {**_MAY, "distance_unit": "mi"}
    _, narrative = present_local_response(
        "get_period_summary", args, "period_summary", _period(None, 0.0, None), _PROFILE
    )
    assert narrative.endswith(
        "No workouts were recorded for the requested period. "
        "Try a wider date range or another workout type."
    )


def _card(meters: float | None) -> dict[str, Any]:
    return {
        "activity_type": "Running",
        "date": "2026-06-05T07:00:00+08:00",
        "duration_minutes": 45.5,
        "avg_heart_rate": None,
        "max_heart_rate": None,
        "distance_meters": meters,
        "distance_unit": "m",
        "energy_burned_kj": None,
        "elevation_ascent_meters": None,
    }


@pytest.mark.parametrize(
    ("args", "meters", "expected"),
    [
        (
            {"activity_type": "Running", "distance_unit": "mi"},
            8500.0,
            "Running on 5 Jun 2026 lasted 46 min and covered 5.3 mi (8.5 km).",
        ),
        (
            {"activity_type": "Running", "distance_unit": "mi"},
            None,
            "Running on 5 Jun 2026 lasted 46 min. Distance is unavailable.",
        ),
        (
            {"activity_type": "Running"},
            8500.0,
            "Running on 5 Jun 2026 lasted 46 min and covered 8.5 km.",
        ),
    ],
)
def test_workout_card_sentence_follows_the_requested_unit(
    args: dict[str, Any], meters: float | None, expected: str
) -> None:
    data = _card(meters)
    presented, narrative = present_local_response(
        "get_last_workout", args, "workout_card", data, _PROFILE
    )
    assert (presented, narrative) == (data, expected)


@pytest.mark.parametrize(
    ("meters", "rounded_km", "miles", "km"),
    [
        (40.0, 0.0, "<0.1 mi (<0.1 km)", "<0.1 km"),
        (50.0, 0.1, "<0.1 mi (0.1 km)", "0.1 km"),
        (60.0, 0.1, "<0.1 mi (0.1 km)", "0.1 km"),
        (80.4672, 0.1, "0.1 mi (0.1 km)", "0.1 km"),  # exactly 0.05 mi
        (5e-324, 0.0, "<0.1 mi (<0.1 km)", "<0.1 km"),  # underflows when converted
        (0.0, 0.0, "0 mi (0 km)", "0 km"),
    ],
)
def test_short_workout_distance_reads_alike_in_chat_and_cli(
    meters: float, rounded_km: float, miles: str, km: str
) -> None:
    data = _card(meters)
    for unit, text in (({"distance_unit": "mi"}, miles), ({}, km)):
        args = {"activity_type": "Running", **unit}
        presented, narrative = present_local_response(
            "get_last_workout", args, "workout_card", data, _PROFILE
        )
        assert narrative == f"Running on 5 Jun 2026 lasted 46 min and covered {text}."
        out = render_response(
            ChatResponse(template_id="workout_card", data=presented, narrative=narrative)
        )
        assert re.search(rf"^  Distance\s+{re.escape(km)}$", out, re.MULTILINE), out
        # The CLI hides a sentence its card already shows; a miles sentence adds to it.
        assert (narrative in out) == bool(unit)
    # The provider sees only the rounded km; positivity stays in local wording.
    assert narration_facts("workout_card", data)["distance"] == {
        "value": rounded_km,
        "unit": "km",
    }


@pytest.mark.parametrize(("km", "row"), [(0.04, "<0.1 km"), (0.06, "0.1 km"), (0.0, "0 km")])
def test_cli_period_summary_keeps_a_short_total_distinct_from_zero(km: float, row: str) -> None:
    data = _period(km)
    presented, narrative = present_local_response(
        "get_period_summary", _MAY, "period_summary", data, _PROFILE
    )
    out = render_response(
        ChatResponse(template_id="period_summary", data=presented, narrative=narrative)
    )
    assert re.search(rf"^  Total Distance\s+{re.escape(row)}$", out, re.MULTILINE), out
    assert "You recorded" not in out  # The km sentence repeats the card.


def test_short_distance_wording_follows_the_narrated_row_and_never_raises() -> None:
    # A repeated row: the sentence reads the last km total, and so does its "<0.1" check.
    data = _period(0.04)
    data["metrics"].append({"label": "Total Distance", "value": 0.0, "unit": "km"})
    args = {**_MAY, "distance_unit": "mi"}
    _, narrative = present_local_response(
        "get_period_summary", args, "period_summary", data, _PROFILE
    )
    assert narrative.endswith("totaling 0 mi (0 km) and 340 min.")
    # A total too large for a float has no value instead of raising.
    _, narrative = present_local_response(
        "get_period_summary", args, "period_summary", _period(10**400), _PROFILE
    )
    assert narrative.endswith("totaling 340 min. Distance is unavailable.")
    # The CLI decides on the unit it prints.
    padded = _period(0.04)
    padded["metrics"][1]["unit"] = " km "
    out = render_response(ChatResponse(template_id="period_summary", data=padded, narrative=""))
    assert re.search(r"^  Total Distance\s+<0\.1 km$", out, re.MULTILINE), out


def test_only_the_total_distance_row_in_km_is_converted() -> None:
    data = _period(None)
    data["metrics"].append({"label": "Distance", "value": 0.04, "unit": "km"})
    data["metrics"].append({"label": "Total Distance", "value": 0.04, "unit": "mi"})
    _, narrative = present_local_response(
        "get_period_summary", {**_MAY, "distance_unit": "mi"}, "period_summary", data, _PROFILE
    )
    assert narrative.endswith("You recorded 4 workouts totaling 340 min. Distance is unavailable.")


def test_semantic_reuse_never_crosses_display_units() -> None:
    for tool in ("get_period_summary", "get_last_workout"):
        km = {**_MAY, "activity_type": "Cycling"}
        assert plan_fingerprint(tool, km) != plan_fingerprint(tool, {**km, "distance_unit": "mi"})


def test_provider_catalog_offers_no_display_unit() -> None:
    assert "distance_unit" not in json.dumps(TOOL_SCHEMAS)


class _Gateway(ProviderGateway):
    def __init__(self, replies: Sequence[str] = ()) -> None:
        super().__init__(MagicMock(), mode="remote_planning_and_narration", provider="groq")
        self._replies = iter(replies)
        self.stages: list[str] = []

    async def complete(
        self, stage: Literal["planning", "narration"], messages: Sequence[Mapping[str, Any]]
    ) -> str:
        self.stages.append(stage)
        return next(self._replies)


@pytest.fixture
def conn() -> Iterator[duckdb.DuckDBPyConnection]:
    with closing(duckdb.connect(":memory:")) as db:
        reset_schema(db)
        db.execute(
            """
            INSERT INTO workouts
                (id, activity_type, duration, duration_unit, source_name, start_date, end_date)
            VALUES (7, 'Cycling', 90.0, 'min', 'Watch', '2026-05-22 02:00:00',
                    '2026-05-22 03:30:00');
            INSERT INTO workout_statistics (workout_id, type, sum, unit)
            VALUES (7, 'HKQuantityTypeIdentifierDistanceCycling', 45000.0, 'm');
            """
        )
        yield db


async def test_local_miles_answer_never_reaches_a_provider(conn) -> None:
    gateway = _Gateway(["Provider text that must not appear"])
    answer = await ChatOrchestrator(MagicMock(), conn, gateway=gateway).answer(
        "How many miles did I cycle in May 2026?", data_profile=_PROFILE
    )
    assert gateway.stages == []
    assert answer.metadata.provenance == "deterministic_local"
    assert answer.narrative.endswith("You recorded 1 workout totaling 28 mi (45 km) and 90 min.")


async def test_provider_plan_cannot_select_a_display_unit(conn) -> None:
    plan = {"tool_name": "get_period_summary", "arguments": {**_MAY, "distance_unit": "mi"}}
    gateway = _Gateway([json.dumps(plan), "Provider narration that must not run"])
    answer = await ChatOrchestrator(MagicMock(), conn, gateway=gateway).answer(
        "Tell me about my riding", data_profile=_PROFILE, local_plan_checked=True
    )
    assert gateway.stages == ["planning"]
    assert answer.template_id == "fallback" and answer.data["reason"] == "unavailable"
