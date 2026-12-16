"""A provider plan that drops the one workout type asked about is never shown.

The orchestrator runs against the synthetic fixture (runs, rides and strength sessions,
no swims) behind the real provider gateway. The provider client is a scripted stub.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, MagicMock

import duckdb
import pytest

from app.ingest.coordinator import ingest_v2 as ingest
from app.llm.orchestrator import ChatOrchestrator
from app.llm.provider_gateway import ProviderGateway

FIXTURE = Path(__file__).resolve().parent.parent / "fixtures" / "sample.xml"
_GUIDANCE = "I couldn't limit this answer to the workout type you asked about"
_JUNE = {"start_date": "2026-06-01", "end_date": "2026-06-10"}


@pytest.fixture(scope="module")
def db() -> duckdb.DuckDBPyConnection:
    conn = duckdb.connect(":memory:")
    ingest(str(FIXTURE), conn)
    return conn


def _reply(content: str) -> MagicMock:
    response = MagicMock()
    response.choices = [MagicMock()]
    response.choices[0].message.content = content
    return response


async def _answer(
    db: duckdb.DuckDBPyConnection, question: str, tool_name: str, arguments: dict[str, Any]
) -> tuple[dict[str, Any], list[str], dict[str, Any] | None]:
    """Return the answer, the provider stages called and the plan saved as executed."""
    stages: list[str] = []

    def complete(*, messages: list[dict[str, Any]], **_: object) -> MagicMock:
        planning = "planning assistant" in messages[0]["content"]
        stages.append("planning" if planning else "narration")
        plan = {"tool_name": tool_name, "arguments": arguments}
        return _reply(json.dumps(plan) if planning else "Narrative.")

    client = MagicMock()
    client.chat.completions.create = AsyncMock(side_effect=complete)
    gateway = ProviderGateway(
        client, mode="remote_planning_and_narration", provider="groq", max_retries=0
    )
    orchestrator = ChatOrchestrator(client, db, gateway=gateway)
    response = await orchestrator.answer(question)
    return response.model_dump(mode="json"), stages, orchestrator.executed_plan


@pytest.mark.parametrize(
    ("question", "tool_name", "arguments"),
    [
        ("Show my last swim", "get_last_workout", {}),
        ("Show my last swim", "get_last_workout", {"activity_type": "Running"}),
        ("How did my swimming go this month?", "get_period_summary", _JUNE),
        ("How many swims did I do this month?", "get_period_summary", _JUNE),
        (
            "Show my running heart rate trend",
            "get_trend",
            {"metric_id": "resting_hr", "granularity": "day", **_JUNE},
        ),
    ],
)
async def test_plans_that_drop_the_workout_type_clarify_before_dispatch(
    db: duckdb.DuckDBPyConnection, question: str, tool_name: str, arguments: dict[str, Any]
) -> None:
    body, stages, executed = await _answer(db, question, tool_name, arguments)

    assert body["template_id"] == "fallback"
    assert body["data"]["reason"] == "clarification_needed"
    assert body["data"]["text"].startswith(_GUIDANCE)
    assert stages == ["planning"]
    # The refused plan is never saved for the answer, a cache key or a later edit.
    assert executed is None


@pytest.mark.parametrize(
    ("question", "activity_type"),
    [
        ("Show my last swim", "Swimming"),
        # A more specific type the request names in full keeps it too.
        ("Show my last hand cycling workout", "HandCycling"),
    ],
)
async def test_the_requested_type_keeps_an_honest_no_match(
    db: duckdb.DuckDBPyConnection, question: str, activity_type: str
) -> None:
    plan = {"activity_type": activity_type}
    body, stages, executed = await _answer(db, question, "get_last_workout", plan)

    # The lookup runs for the requested type only and shows no other workout.
    assert executed == {"tool_name": "get_last_workout", "arguments": plan}
    assert body["template_id"] == "fallback"
    assert body["data"]["reason"] == "no_matching_data"
    assert body["data"]["table"] is None
    assert stages == ["planning"]


@pytest.mark.parametrize(
    ("question", "tool_name", "arguments", "template_id"),
    [
        (
            "Show my last bike ride",
            "get_last_workout",
            {"activity_type": "Cycling"},
            "workout_card",
        ),
        ("Tell me about my latest training", "get_last_workout", {}, "workout_card"),
        (
            "How much walking did I do this week?",
            "get_trend",
            {"metric_id": "steps", "granularity": "day", **_JUNE},
            "trend_chart",
        ),
        (
            "Did I walk enough steps this week?",
            "get_trend",
            {"metric_id": "steps", "granularity": "day", **_JUNE},
            "trend_chart",
        ),
    ],
)
async def test_other_requests_keep_their_provider_answers(
    db: duckdb.DuckDBPyConnection,
    question: str,
    tool_name: str,
    arguments: dict[str, Any],
    template_id: str,
) -> None:
    body, stages, executed = await _answer(db, question, tool_name, arguments)

    assert body["template_id"] == template_id
    assert body["metadata"]["provenance"] == "remote_planned"
    assert stages[0] == "planning"
    assert executed is not None and executed["tool_name"] == tool_name


@pytest.mark.parametrize(
    "question",
    ["Is swimming good for my resting heart rate?", "What is my safe running heart rate?"],
)
async def test_advice_about_a_sport_is_not_a_workout_request(
    db: duckdb.DuckDBPyConnection, question: str
) -> None:
    arguments = {"metric_id": "resting_hr", "granularity": "day", **_JUNE}
    body, stages, _ = await _answer(db, question, "get_trend", arguments)

    assert not body["data"].get("text", "").startswith(_GUIDANCE)
    assert stages[0] == "planning"
