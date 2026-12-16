"""Integration tests for the chat endpoint and orchestrator.

The LLM client is replaced with a deterministic stub so tests run without
live API calls. The DuckDB connection is a real in-memory DB seeded from the
synthetic fixture — per ENGINEERING §2.4 (never mock the database).
"""

from __future__ import annotations

import json
from collections.abc import Iterator
from datetime import date
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, MagicMock

import duckdb
import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient

from app.db.data_profile import DataProfile
from app.ingest.archive_routes import read_archive_route, store_archive_routes
from app.ingest.coordinator import ingest_v2 as ingest
from app.llm.cache_keys import generation_identity, snapshot_plan
from app.llm.orchestrator import ChatOrchestrator
from app.main import create_app
from app.state.app_state import AppStateRepository
from tests.dataset_support import fixture_connection

FIXTURES = Path(__file__).resolve().parent.parent / "fixtures"
FIXTURE = FIXTURES / "sample.xml"
ROUTE_FIXTURE = FIXTURES / "route.gpx"


@pytest.fixture
def db() -> duckdb.DuckDBPyConnection:
    conn = duckdb.connect(":memory:")
    ingest(str(FIXTURE), conn)
    return conn


# ---------------------------------------------------------------------------
# Stub helpers
# ---------------------------------------------------------------------------


def _make_planner_response(tool_name: str, args: dict[str, Any]) -> MagicMock:
    """Build a minimal ChatCompletion mock for the planner turn."""
    message = MagicMock()
    message.tool_calls = None
    message.content = json.dumps({"tool_name": tool_name, "arguments": args})
    choice = MagicMock()
    choice.message = message
    response = MagicMock()
    response.choices = [choice]
    return response


def _make_narrative_response(text: str) -> MagicMock:
    """Build a minimal ChatCompletion mock for the narrative turn."""
    message = MagicMock()
    message.tool_calls = None
    message.content = text
    choice = MagicMock()
    choice.message = message
    response = MagicMock()
    response.choices = [choice]
    return response


def _make_stub_client(tool_name: str, args: dict[str, Any], narrative: str) -> MagicMock:
    """Create a stub LLM client that returns a fixed plan then a narrative."""
    plan_resp = _make_planner_response(tool_name, args)
    narrative_resp = _make_narrative_response(narrative)
    client = MagicMock()
    client.chat = MagicMock()
    client.chat.completions = MagicMock()
    client.chat.completions.create = AsyncMock(side_effect=[plan_resp, narrative_resp])
    return client


def _override_deps(app: FastAPI, db: duckdb.DuckDBPyConnection, stub_client: MagicMock) -> None:
    """Serve the seeded DB and the deterministic provider stub to the chat route."""
    from app.api.chat import _get_conn, _get_gateway
    from app.llm.provider_gateway import ProviderGateway

    def conn() -> Iterator[duckdb.DuckDBPyConnection]:
        yield from fixture_connection(db)

    app.dependency_overrides[_get_conn] = conn
    app.dependency_overrides[_get_gateway] = lambda: ProviderGateway(
        stub_client, mode="remote_planning_and_narration"
    )


def _stored_plan_json(repository: AppStateRepository, conversation_id: str) -> str:
    """Return the newest turn's saved plan, which an answered chat turn must record."""
    plan_json = repository.get_turns(conversation_id)[-1]["canonical_plan_json"]
    assert isinstance(plan_json, str)
    return plan_json


# ---------------------------------------------------------------------------
# Orchestrator tests
# ---------------------------------------------------------------------------


async def test_get_last_workout_returns_workout_card(
    db: duckdb.DuckDBPyConnection,
) -> None:
    client = _make_stub_client(
        "get_last_workout",
        {"activity_type": "Running"},
        "Test narrative.",
    )
    orchestrator = ChatOrchestrator(client=client, conn=db)  # type: ignore[arg-type]
    response = await orchestrator.answer("Show my last run")

    assert response.template_id == "workout_card"
    assert "activity_type" in response.data
    assert response.data["activity_type"] == "Running"
    assert response.data["duration_minutes"] == pytest.approx(45.5)
    assert "Running" in response.narrative
    assert "8.5 km" in response.narrative
    assert "min_duration_minutes" not in response.data
    assert response.metadata.provenance == "deterministic_local"
    client.chat.completions.create.assert_not_awaited()


async def test_validated_followup_plan_override_stays_local(
    db: duckdb.DuckDBPyConnection,
) -> None:
    """A resolved local follow-up plan must not ask the optional provider again."""
    client = _make_stub_client("get_fallback_answer", {"text": "unused"}, "unused")
    orchestrator = ChatOrchestrator(client=client, conn=db)  # type: ignore[arg-type]
    response = await orchestrator.answer(
        "Compare that to prior period",
        plan_override={"tool_name": "get_last_workout", "arguments": {"activity_type": "Running"}},
    )
    assert response.template_id == "workout_card"
    assert response.metadata.provenance == "deterministic_local"
    client.chat.completions.create.assert_not_awaited()


async def test_narrative_prompt_uses_compact_tool_result(
    db: duckdb.DuckDBPyConnection,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client = _make_stub_client(
        "get_last_workout",
        {"activity_type": "Running"},
        "Test narrative.",
    )

    def fake_dispatch(
        tool_name: str,
        args: dict[str, Any],
        conn: duckdb.DuckDBPyConnection,
        question: str,
    ):
        assert tool_name == "get_last_workout"
        return (
            "workout_card",
            {
                "activity_type": "Running",
                "date": "2026-06-08T20:08:48+08:00",
                "duration_minutes": 61.05181868268979,
                "avg_heart_rate": 157,
                "max_heart_rate": 171,
                "distance_meters": 10020.4,
                "distance_unit": "km",
                "energy_burned_kj": 886.059,
                "elevation_ascent_meters": 45.2,
                "gps_route": {
                    "type": "LineString",
                    "coordinates": [[103.8198, 1.3521], [103.8204, 1.3532]],
                },
            },
        )

    monkeypatch.setattr("app.llm.orchestrator.dispatch_tool", fake_dispatch)

    orchestrator = ChatOrchestrator(client=client, conn=db)  # type: ignore[arg-type]
    monkeypatch.setattr("app.llm.orchestrator.plan_local_question", lambda *_args: None)
    await orchestrator.answer("Show my last run")

    narrative_messages = client.chat.completions.create.await_args_list[1].kwargs["messages"]
    prompt_content = narrative_messages[1]["content"]
    assert '"duration":{"value":61,"unit":"min"}' in prompt_content
    assert '"average_heart_rate":{"value":157,"unit":"bpm"}' in prompt_content
    assert '"max_heart_rate":{"value":171,"unit":"bpm"}' in prompt_content
    assert '"distance":{"value":10.0,"unit":"km"}' in prompt_content
    assert '"energy":{"value":886,"unit":"kJ"}' in prompt_content
    assert '"gps_route"' not in prompt_content


async def test_planner_receives_local_coverage_instead_of_computer_date(
    db: duckdb.DuckDBPyConnection,
) -> None:
    """Relative language must be anchored to the health export's latest day."""
    client = _make_stub_client(
        "get_last_workout",
        {"activity_type": "Running"},
        "Test narrative.",
    )
    orchestrator = ChatOrchestrator(client=client, conn=db)  # type: ignore[arg-type]

    await orchestrator.answer("What is my most recent workout?")

    planner_messages = client.chat.completions.create.await_args_list[0].kwargs["messages"]
    planner_prompt = planner_messages[0]["content"]
    assert "Treat 2026-06-10 as today" in planner_prompt
    assert "Available workout types:" in planner_prompt
    assert "Running" in planner_prompt
    assert "Traditional Strength Training" in planner_prompt


@pytest.mark.parametrize(
    ("latest", "rule"),
    [
        # A past day that can never be the computer's date.
        (date(2000, 6, 10), "5. The local dataset is current through 2000-06-10;"),
        (None, "5. No dated local day is known; never use the computer clock,"),
    ],
)
async def test_prompts_never_take_today_from_the_computer_clock(
    db: duckdb.DuckDBPyConnection, monkeypatch: pytest.MonkeyPatch, latest, rule
) -> None:
    """Without a dated local day, neither prompt may fall back to the clock."""
    client = _make_stub_client("get_last_workout", {"activity_type": "Running"}, "Narrative.")
    monkeypatch.setattr("app.llm.orchestrator.plan_local_question", lambda *_args: None)
    orchestrator = ChatOrchestrator(client=client, conn=db)  # type: ignore[arg-type]
    profile = DataProfile(latest, latest, ("Running",), ())

    await orchestrator.answer("What is my most recent workout?", data_profile=profile)

    planner, narrative = (
        call.kwargs["messages"][0]["content"]
        for call in client.chat.completions.create.await_args_list
    )
    assert rule in narrative
    assert date.today().isoformat() not in planner + narrative


async def test_get_top_workouts_returns_ranked_list(
    db: duckdb.DuckDBPyConnection,
) -> None:
    client = _make_stub_client(
        "\tget_top_workouts",
        {"activity_type": "Running", "metric": "distance", "n": 5},
        "Test narrative.",
    )
    orchestrator = ChatOrchestrator(client=client, conn=db)  # type: ignore[arg-type]
    response = await orchestrator.answer("Top running workouts by distance")

    assert response.template_id == "ranked_list"
    assert "rows" in response.data
    assert len(response.data["rows"]) == 1
    assert response.data["rows"][0]["rank"] == 1


async def test_deterministic_plan_does_not_depend_on_invalid_remote_output(
    db: duckdb.DuckDBPyConnection,
) -> None:
    client = _make_stub_client(
        "not-a-real-tool",
        {"activity_type": "Running"},
        "Test narrative.",
    )
    orchestrator = ChatOrchestrator(client=client, conn=db)  # type: ignore[arg-type]
    response = await orchestrator.answer("Show my last run")

    assert response.template_id == "workout_card"
    assert "Running" in response.narrative
    client.chat.completions.create.assert_not_awaited()


async def test_get_trend_returns_trend_chart(
    db: duckdb.DuckDBPyConnection,
) -> None:
    client = _make_stub_client(
        "get_trend",
        {
            "metric_id": "HKQuantityTypeIdentifierRestingHeartRate",
            "granularity": "week",
            "start_date": "2026-06-01",
            "end_date": "2026-06-10",
        },
        "Test narrative.",
    )
    orchestrator = ChatOrchestrator(client=client, conn=db)  # type: ignore[arg-type]
    response = await orchestrator.answer("Plot my pulse metric")

    assert response.template_id == "trend_chart"
    assert "series" in response.data
    assert len(response.data["series"]) == 2
    assert response.narrative == "Test narrative."


async def test_get_period_summary(
    db: duckdb.DuckDBPyConnection,
) -> None:
    client = _make_stub_client(
        "get_period_summary",
        {"start_date": "2026-06-01", "end_date": "2026-06-10"},
        "Test narrative.",
    )
    orchestrator = ChatOrchestrator(client=client, conn=db)  # type: ignore[arg-type]
    response = await orchestrator.answer("Summarise my training this month")

    assert response.template_id == "period_summary"
    assert "metrics" in response.data
    assert response.data["metrics"][0]["label"] == "Workouts"


async def test_get_comparison(
    db: duckdb.DuckDBPyConnection,
) -> None:
    client = _make_stub_client(
        "get_comparison",
        {
            "this_start": "2026-06-06",
            "this_end": "2026-06-10",
            "last_start": "2026-06-01",
            "last_end": "2026-06-05",
            "this_label": "Jun 6-10",
            "last_label": "Jun 1-5",
        },
        "Test narrative.",
    )
    orchestrator = ChatOrchestrator(client=client, conn=db)  # type: ignore[arg-type]
    response = await orchestrator.answer("Compare my selected workout periods")

    assert response.template_id == "comparison"
    assert "metrics" in response.data
    sessions_metric = next(m for m in response.data["metrics"] if m["label"] == "Sessions")
    assert sessions_metric["this_value"] == pytest.approx(2)
    assert sessions_metric["last_value"] == pytest.approx(1)


async def test_fallback_tool(
    db: duckdb.DuckDBPyConnection,
) -> None:
    client = _make_stub_client(
        "get_fallback_answer",
        {"text": "I don't know"},
        "Test narrative.",
    )
    orchestrator = ChatOrchestrator(client=client, conn=db)  # type: ignore[arg-type]
    response = await orchestrator.answer("What is the meaning of life?")

    assert response.template_id == "fallback"
    assert "question" in response.data


async def test_no_matching_workout_falls_back(
    db: duckdb.DuckDBPyConnection,
) -> None:
    # Swimming does not exist in the fixture → returns None → fallback
    client = _make_stub_client(
        "get_last_workout",
        {"activity_type": "Swimming"},
        "Test narrative.",
    )
    orchestrator = ChatOrchestrator(client=client, conn=db)  # type: ignore[arg-type]
    response = await orchestrator.answer("Show my last swim")

    assert response.template_id == "fallback"


# ---------------------------------------------------------------------------
# FastAPI endpoint test
# ---------------------------------------------------------------------------


async def test_chat_endpoint_integration(
    db: duckdb.DuckDBPyConnection,
) -> None:
    """Test the /api/chat endpoint with a stubbed LLM and a real in-memory DB."""
    stub_client = _make_stub_client(
        "get_last_workout",
        {"activity_type": "Running"},
        "You ran 45 minutes on June 5.",
    )

    app = create_app()
    _override_deps(app, db, stub_client)

    try:
        transport = ASGITransport(app=app)
        async with AsyncClient(transport=transport, base_url="http://test") as client:
            resp = await client.post("/api/chat", json={"question": "show my last run"})
            long_resp = await client.post("/api/chat", json={"question": "Show my last long run"})
    finally:
        app.dependency_overrides.clear()

    assert resp.status_code == 200 and long_resp.status_code == 200
    body, long_body = resp.json(), long_resp.json()
    assert "template_id" in body and "data" in body and "narrative" in body
    assert body["template_id"] == "workout_card" and "min_duration_minutes" not in body["data"]
    assert long_body["template_id"] == "workout_card"
    assert long_body["data"]["min_duration_minutes"] == 30
    assert long_body["narrative"] == body["narrative"]


async def test_chat_endpoint_persists_executed_remote_plan(
    db: duckdb.DuckDBPyConnection, monkeypatch: pytest.MonkeyPatch, tmp_path
) -> None:
    """A model-resolved plan must be recorded for later local follow-ups."""
    monkeypatch.setenv("TTI_APP_STATE_PATH", str(tmp_path / "state.sqlite"))
    repository = AppStateRepository()
    dataset = repository.activate(
        source_bytes=b"",
        source_size_bytes=1,
        parser_version="v2",
        schema_version="1",
        worker_count=1,
        coverage_start="2026-06-01",
        coverage_end="2026-06-10",
        counts={"records": 1},
        content_hash_prefix="remote-plan",
    )
    assert dataset is not None
    conversation_id = repository.create_conversation("Remote plan", dataset.id)
    stub_client = _make_stub_client(
        "get_last_workout", {"activity_type": "Running"}, "Test narrative."
    )
    app = create_app()
    _override_deps(app, db, stub_client)
    try:
        transport = ASGITransport(app=app)
        async with AsyncClient(transport=transport, base_url="http://test") as client:
            response = await client.post(
                "/api/chat",
                json={
                    "question": "Tell me about a running session",
                    "conversation_id": conversation_id,
                },
            )
    finally:
        app.dependency_overrides.clear()

    assert response.status_code == 200
    assert response.json()["metadata"]["turn_id"]
    assert json.loads(_stored_plan_json(repository, conversation_id)) == snapshot_plan(
        {
            "tool_name": "get_last_workout",
            "arguments": {"activity_type": "Running"},
        },
        generation_id=generation_identity(repository.get_provider_config()),
    )


async def test_scoped_daily_followup_preserves_selected_trend_metric(
    db: duckdb.DuckDBPyConnection, monkeypatch: pytest.MonkeyPatch, tmp_path
) -> None:
    """An explicit parent turn must beat a generic local interpretation."""
    monkeypatch.setenv("TTI_APP_STATE_PATH", str(tmp_path / "state.sqlite"))
    repository = AppStateRepository()
    dataset = repository.activate(
        source_bytes=b"",
        source_size_bytes=1,
        parser_version="v2",
        schema_version="1",
        worker_count=1,
        coverage_start="2026-06-01",
        coverage_end="2026-06-10",
        counts={"records": 1},
        content_hash_prefix="scoped-followup",
    )
    assert dataset is not None
    conversation_id = repository.create_conversation("Heart rate", dataset.id)
    parent_turn_id = repository.create_pending_turn(
        conversation_id, "Show my resting heart rate trend", "default"
    )
    parent_plan = {
        "tool_name": "get_trend",
        "arguments": {
            "metric_id": "HKQuantityTypeIdentifierRestingHeartRate",
            "granularity": "week",
            "start_date": "2026-01-01",
            "end_date": "2026-06-10",
        },
    }
    repository.finish_turn(
        parent_turn_id,
        response_json='{"template_id":"trend_chart"}',
        cache_outcome="miss",
        canonical_plan=snapshot_plan(parent_plan),
    )
    stub_client = _make_stub_client("get_fallback_answer", {"text": "unused"}, "unused")
    app = create_app()
    _override_deps(app, db, stub_client)
    try:
        transport = ASGITransport(app=app)
        async with AsyncClient(transport=transport, base_url="http://test") as client:
            response = await client.post(
                "/api/chat",
                json={
                    "question": "daily instead",
                    "conversation_id": conversation_id,
                    "parent_turn_id": parent_turn_id,
                },
            )
    finally:
        app.dependency_overrides.clear()

    assert response.status_code == 200
    assert response.json()["metadata"]["provenance"] == "deterministic_local"
    stored_plan = json.loads(_stored_plan_json(repository, conversation_id))
    assert stored_plan["arguments"]["metric_id"] == "HKQuantityTypeIdentifierRestingHeartRate"
    assert stored_plan["arguments"]["granularity"] == "day"
    stub_client.chat.completions.create.assert_not_awaited()


async def test_chat_workout_card_and_narrator_never_disclose_route_timing(
    db: duckdb.DuckDBPyConnection,
) -> None:
    """Stored route timing and parts stay off workout_card payloads and real narrator prompts."""
    route_bytes = (
        ROUTE_FIXTURE.read_bytes()
        .replace(b"2026-06-05", b"2135-06-05")
        .replace(
            b'</trkpt>\n      <trkpt lat="1.3545"', b'</trkpt></trkseg><trkseg><trkpt lat="1.3545"'
        )
    )
    assert store_archive_routes(db, lambda _ref: route_bytes) == 2
    saved = read_archive_route(db, 1)
    assert saved and saved.track and saved.track.elapsed_s == [0.0, 60.0, 120.0]
    assert saved.track.segment_starts == (2,)
    client = _make_stub_client("get_last_workout", {"activity_type": "Running"}, "Test narrative.")
    orchestrator = ChatOrchestrator(client=client, conn=db)  # type: ignore[arg-type]

    response = await orchestrator.answer("Tell me about a running session", local_plan_checked=True)
    assert response.template_id == "workout_card"
    calls = client.chat.completions.create.await_args_list
    assert len(calls) == 2
    prompts = json.dumps([call.kwargs["messages"] for call in calls])
    assert "gps_route" not in prompts
    for surface in (response.model_dump_json(), prompts):
        for token in (
            "elapsed_s",
            "route_elevations_m",
            "segment_starts",
            "2135-06-05",
            "[0.0,60.0,120.0]",
        ):
            assert token not in surface.replace(" ", "")


async def test_chat_never_discloses_sampled_route_parts_or_track_distance(
    db: duckdb.DuckDBPyConnection,
) -> None:
    """A stored, sampled two-part route keeps its parts and track distances out of chat."""
    points = "".join(
        f'<trkpt lat="{1.35 + i * 1e-4 + (3e-5 if i % 4 < 2 else 0):.6f}" '
        f'lon="{103.8 + i * 1e-4:.6f}"/>' + ("</trkseg><trkseg>" if i == 299 else "")
        for i in range(600)
    )
    route_bytes = (
        '<gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1"><trk><trkseg>'
        f"{points}</trkseg></trk></gpx>"
    ).encode()
    assert store_archive_routes(db, lambda _ref: route_bytes) == 2
    saved = read_archive_route(db, 1)
    assert saved and saved.track and saved.track.segment_starts == (250,)
    distances = saved.track.track_distance_m
    assert distances is not None and len(distances) == 500
    client = _make_stub_client("get_last_workout", {"activity_type": "Running"}, "Test narrative.")
    orchestrator = ChatOrchestrator(client=client, conn=db)  # type: ignore[arg-type]

    response = await orchestrator.answer("Tell me about a running session", local_plan_checked=True)
    assert response.template_id == "workout_card"
    prompts = json.dumps(
        [c.kwargs["messages"] for c in client.chat.completions.create.await_args_list]
    )
    sample = ",".join(str(value) for value in distances[1:4])
    assert "gps_route" not in prompts and '"gps_route":null' in response.model_dump_json()
    for surface in (response.model_dump_json(), prompts):
        for token in ("segment_starts", "track_distance", sample):
            assert token not in surface.replace(" ", "")
