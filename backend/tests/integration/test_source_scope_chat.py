"""Source-limited requests stay local at the real chat and provider-gateway boundary.

The database is the synthetic fixture (a Strava ride and an Apple Watch run). The provider
client is a recording stub, so any planning or narration call would be visible.
"""

from __future__ import annotations

import json
from collections.abc import AsyncIterator, Iterator
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, MagicMock

import duckdb
import pytest
from httpx import ASGITransport, AsyncClient

from app.ingest.coordinator import ingest_v2 as ingest
from app.llm import cache_keys
from app.llm.cache_policy import serialize_for_cache
from app.llm.followup_history import UNUSABLE_PARENT_MESSAGE
from app.llm.provider_gateway import ProviderGateway, ProviderMode
from app.main import create_app
from app.models.chat import ChatResponse
from app.state.app_state import AppStateRepository
from tests.dataset_support import fixture_connection
from tests.integration import test_cli_database_identity as cli_id

databases = cli_id.databases
FIXTURE = Path(__file__).resolve().parent.parent / "fixtures" / "sample.xml"
_SOURCE = "Chat can't filter answers by the app or device that recorded your data"
# What a provider plans when it drops the source: every source's daily steps.
_ALL_SOURCES = {
    "tool_name": "get_trend",
    "arguments": {
        "metric_id": "steps",
        "granularity": "day",
        "start_date": "2026-06-01",
        "end_date": "2026-06-10",
    },
}
_OVERLAP = "In June, were there days where both my Apple Watch and iPhone recorded steps?"


def _reply(content: str) -> MagicMock:
    response = MagicMock()
    response.choices = [MagicMock()]
    response.choices[0].message.content = content
    return response


def _stub_client() -> MagicMock:
    """Plan every question as the latest ride, as a provider would for "bike ride"."""
    plan = {"tool_name": "get_last_workout", "arguments": {"activity_type": "Cycling"}}

    def complete(*, messages: list[dict[str, Any]], **_: object) -> MagicMock:
        planning = "planning assistant" in messages[0]["content"]
        return _reply(json.dumps(plan) if planning else "Your latest ride.")

    client = MagicMock()
    client.chat.completions.create = AsyncMock(side_effect=complete)
    return client


@pytest.fixture
def repository(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> AppStateRepository:
    monkeypatch.setenv("TTI_APP_STATE_PATH", str(tmp_path / "state.sqlite"))
    repo = AppStateRepository()
    dataset = repo.activate(
        source_bytes=b"",
        source_size_bytes=1,
        parser_version="v2",
        schema_version="1",
        worker_count=1,
        coverage_start="2026-06-01",
        coverage_end="2026-06-10",
        counts={"records": 1},
        content_hash_prefix="source-scope",
    )
    assert dataset is not None
    return repo


@asynccontextmanager
async def _client(
    mode: ProviderMode, stub: MagicMock, db: duckdb.DuckDBPyConnection
) -> AsyncIterator[AsyncClient]:
    from app.api.chat import _get_conn, _get_gateway

    def connection() -> Iterator[duckdb.DuckDBPyConnection]:
        yield from fixture_connection(db)

    app = create_app()
    app.dependency_overrides[_get_conn] = connection
    app.dependency_overrides[_get_gateway] = lambda: ProviderGateway(
        stub, mode=mode, provider="groq", max_retries=0
    )
    try:
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            yield client
    finally:
        app.dependency_overrides.clear()


async def _ask(client: AsyncClient, question: str, **extra: Any) -> dict[str, Any]:
    response = await client.post("/api/chat", json={"question": question, **extra})
    assert response.status_code == 200
    return response.json()


@pytest.fixture
def db() -> duckdb.DuckDBPyConnection:
    conn = duckdb.connect(":memory:")
    ingest(str(FIXTURE), conn)
    return conn


@pytest.mark.parametrize("mode", ["remote_planning_and_narration", "local_only"])
async def test_source_requests_never_reach_the_provider(
    mode: ProviderMode, db: duckdb.DuckDBPyConnection, repository: AppStateRepository
) -> None:
    stub = _stub_client()
    async with _client(mode, stub, db) as client:
        for question in (
            "Show my last Strava run",
            "How many Strava runs did I do last month?",
            "How many steps did my iPhone count last week?",
            "Show my last run on Apple Watch",
        ):
            body = await _ask(client, question)
            assert body["template_id"] == "fallback"
            assert body["data"]["reason"] == "clarification_needed"
            assert body["data"]["text"].startswith(_SOURCE)
            assert body["metadata"]["provenance"] == "fallback"
    stub.chat.completions.create.assert_not_awaited()
    assert repository.cache_usage()["entries"] == 0


async def test_activity_and_clinical_controls_keep_their_routes(
    db: duckdb.DuckDBPyConnection, repository: AppStateRepository
) -> None:
    stub = _stub_client()
    async with _client("remote_planning_and_narration", stub, db) as client:
        clinical = await _ask(client, "Do I have insomnia?")
        assert clinical["template_id"] == "fallback"
        assert not clinical["data"]["text"].startswith(_SOURCE)
        stub.chat.completions.create.assert_not_awaited()

        # Wording outside the local grammar without a source still uses the opted-in provider.
        ride = await _ask(client, "Show my last bike ride")
    assert ride["template_id"] == "workout_card"
    assert ride["data"]["activity_type"] == "Cycling"
    assert ride["metadata"]["provenance"] == "remote_planned"
    assert stub.chat.completions.create.await_count == 2

    async with _client("local_only", _stub_client(), db) as client:
        disabled = await _ask(client, "Show my last bike ride", cache_mode="fresh")
    assert disabled["data"]["reason"] == "provider_unavailable"


async def test_a_source_clarification_is_never_a_followup_parent(
    db: duckdb.DuckDBPyConnection, repository: AppStateRepository
) -> None:
    active = repository.get_active()
    assert active is not None
    conversation_id = repository.create_conversation("Sources", active.id)
    stub = _stub_client()
    async with _client("remote_planning_and_narration", stub, db) as client:
        first = await _ask(
            client, "How many Strava rides did I do this month?", conversation_id=conversation_id
        )
        edit = await _ask(client, "Compare to previous period", conversation_id=conversation_id)
    assert first["data"]["text"].startswith(_SOURCE)
    assert edit["template_id"] == "fallback"
    assert edit["data"]["reason"] == "clarification_needed"
    stub.chat.completions.create.assert_not_awaited()


@pytest.mark.parametrize("channel", ["http", "cli"])
async def test_source_requests_and_edits_fail_closed_with_an_enabled_planner(
    databases: Any, channel: str
) -> None:
    repo, _managed, _override, active, gateway = databases
    stages: list[str] = []

    async def complete(stage: str, _messages: object) -> str:
        stages.append(stage)
        return json.dumps(_ALL_SOURCES) if stage == "planning" else "Both recorded steps."

    gateway.complete = AsyncMock(side_effect=complete)

    async def ask(question: str, **options: Any) -> ChatResponse:
        options = {name: value for name, value in options.items() if value is not None}
        return await cli_id._ask_channel(channel, gateway, question, **options)

    # Positive control: the planner is enabled and answers wording outside the local grammar.
    control = await ask("Give me a quick recap of my month", cache_mode="fresh")
    assert control.metadata.provenance == "remote_planned"
    assert stages == ["planning", "narration"]

    cid = repo.create_conversation(f"{channel} sources", active.id)
    steps = await ask("Show my daily steps from 2026-06-01 to 2026-06-07", conversation_id=cid)
    run = await ask("Show my last run", conversation_id=cid)
    assert steps.template_id == "trend_chart" and run.template_id == "workout_card"
    # Answers saved before this recognizer, planned without the source their questions named.
    dropped = [
        repo.add_completed_turn(
            cid,
            question,
            steps.model_dump_json(),
            "default",
            "remote_planned",
            cache_keys.snapshot_plan(_ALL_SOURCES),
        )
        for question in (
            _OVERLAP,
            "In June 2026 show my daily steps from my watch",
            "Compare my steps across devices",
        )
    ]
    entries = repo.cache_usage()["entries"]
    for question, parent in (
        (_OVERLAP, None),
        ("Between 2026-06-01 and 2026-06-10, which device recorded more steps?", None),
        ("Show that by device", None),
        ("Keep that Watch-only filter and check 2026-06-01 to 2026-06-10.", steps),
        ("Only my Apple Watch runs", run),
        ("Between 2026-06-01 and 2026-06-10 which device recorded more steps?", None),
        ("Don't include iPhone workouts in June 2026", None),
        ("Show that from my phone", steps),
        ("From my Apple Watch", run),
        ("Compare my runs across devices", None),
        ("Compare my workouts across devices", None),
        ("Break down my steps across devices", None),
    ):
        parent_id = parent.metadata.turn_id if parent is not None else None
        answer = await ask(question, conversation_id=cid, parent_turn_id=parent_id)
        assert answer.template_id == "fallback"
        assert answer.data["text"].startswith(_SOURCE)

    compare_steps = await ask("Compare my steps across devices", conversation_id=cid)
    assert compare_steps.template_id == "fallback"
    assert compare_steps.data["reason"] == "clarification_needed"

    # No edit widens an answer that already lost its source.
    for parent_id in dropped:
        edit = await ask("Show weekly instead", conversation_id=cid, parent_turn_id=parent_id)
        assert edit.data["text"] == UNUSABLE_PARENT_MESSAGE
    assert stages == ["planning", "narration"]
    assert repo.cache_usage()["entries"] == entries


@pytest.mark.parametrize("channel", ["http", "cli"])
async def test_stale_exact_cache_is_never_replayed_for_source_requests(
    databases: Any, channel: str
) -> None:
    repo, _managed, _override, active, gateway = databases
    stages: list[str] = []

    async def complete(stage: str, _messages: object) -> str:
        stages.append(stage)
        return json.dumps(_ALL_SOURCES) if stage == "planning" else "Both recorded steps."

    gateway.complete = AsyncMock(side_effect=complete)

    async def ask(question: str, **options: Any) -> ChatResponse:
        options = {name: value for name, value in options.items() if value is not None}
        return await cli_id._ask_channel(channel, gateway, question, **options)

    # Seed an unfiltered success payload under the current exact key for source requests.
    plain_question = "Show my daily steps from 2026-06-01 to 2026-06-07"
    plain = await ask(plain_question)
    assert plain.template_id == "trend_chart"
    cache_id = cache_keys.generation_identity(repo.get_provider_config())
    stale_payload = serialize_for_cache(plain)
    source_questions = (
        _OVERLAP,
        "In June 2026 show my daily steps from my watch",
        "Compare my runs across devices",
        "Compare my steps across devices",
    )
    for question in source_questions:
        exact_key = cache_keys.build_cache_key("exact", question, generation_identity=cache_id)
        repo.put_cached_response(exact_key, active.id, stale_payload, canonical_plan=_ALL_SOURCES)

    for question in source_questions:
        answer = await ask(question)
        assert answer.template_id == "fallback"
        assert answer.metadata.provenance == "fallback"

    # Ordinary data requests still hit the exact cache without hitting the planner.
    cached_plain = await ask(plain_question)
    assert cached_plain.template_id == "trend_chart"
    assert cached_plain.metadata.provenance == "cached"
    assert stages == []
