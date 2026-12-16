"""Deterministic performance-policy benchmarks on synthetic data.

Each job asserts a documented threshold; a material regression fails the
benchmark suite. Thresholds are deliberately generous for CI machines; they
guard against order-of-magnitude regressions, not micro-differences. Every job
records a privacy-safe ``benchmark`` diagnostics event as a side effect.
"""

from __future__ import annotations

import json
from pathlib import Path

import duckdb
import openai
import pytest

from app.bench.runner import run_benchmark
from app.ingest.coordinator import ingest_v2, resolve_worker_count
from app.llm.local_planner import plan_local_question
from app.llm.orchestrator import ChatOrchestrator
from app.state.app_state import AppStateRepository
from app.state.diagnostics import DiagnosticsRepository

pytestmark = pytest.mark.benchmark

FIXTURE = Path(__file__).resolve().parent.parent / "fixtures" / "sample.xml"

# Documented thresholds (ms). Update only with a committed rationale.
THRESHOLDS = {
    "registry_microquery": 500.0,
    "deterministic_chat": 500.0,
    "cache_hit_chat": 200.0,
    "provider_timeout_chat": 500.0,
    "ingest_one_worker": 30_000.0,
    "ingest_auto_workers": 30_000.0,
    "ingest_explicit_workers": 30_000.0,
}

INGEST_COUNT_FIELDS = (
    "records",
    "record_metadata",
    "hrv_beats",
    "workouts",
    "workout_events",
    "workout_statistics",
    "workout_routes",
    "workout_metadata",
    "activity_summaries",
)
EXPECTED_INGEST_COUNTS = (40, 7, 7, 3, 6, 8, 2, 12, 5)


@pytest.fixture
def seeded_db() -> duckdb.DuckDBPyConnection:
    """One in-memory health DB seeded from the synthetic export fixture."""
    conn = duckdb.connect(":memory:")
    ingest_v2(xml_path=FIXTURE, db=conn, n_workers=1)
    return conn


@pytest.fixture
def isolated_state(tmp_path, monkeypatch) -> DiagnosticsRepository:
    """Isolate recorded benchmark events to a throwaway app-state store."""
    monkeypatch.setenv("TTI_APP_STATE_PATH", str(tmp_path / "bench.sqlite"))
    repo = DiagnosticsRepository()
    repo.clear()
    return repo


def _stub_client() -> openai.AsyncOpenAI:
    """A spec'd AsyncOpenAI client that is never awaited: the deterministic path stays local."""
    from unittest.mock import MagicMock

    return MagicMock(spec=openai.AsyncOpenAI)


def test_registry_microquery_benchmark(seeded_db) -> None:
    """A registry-owned trend query over the synthetic dataset is fast."""

    def run() -> object:
        from app.analytics.registry import execute_metric_trend

        return execute_metric_trend(
            seeded_db,
            {
                "metric_id": "steps",
                "start": "2024-01-01",
                "end": "2024-12-31",
                "granularity": "week",
            },
        )

    result, duration_ms = run_benchmark(
        "registry_microquery", THRESHOLDS["registry_microquery"], run
    )
    assert result is not None
    assert duration_ms <= THRESHOLDS["registry_microquery"]


def test_deterministic_chat_benchmark(seeded_db, isolated_state) -> None:
    """A recognised question resolves locally without touching a provider."""
    import asyncio

    client = _stub_client()

    def run() -> str:
        orchestrator = ChatOrchestrator(client=client, conn=seeded_db)
        return asyncio.run(orchestrator.answer("show my last run")).metadata.provenance

    result, duration_ms = run_benchmark("deterministic_chat", THRESHOLDS["deterministic_chat"], run)
    assert result == "deterministic_local"
    assert duration_ms <= THRESHOLDS["deterministic_chat"]


def test_cache_hit_chat_benchmark(seeded_db, isolated_state) -> None:
    """An exact cached answer is served without any provider or query work."""
    repository = AppStateRepository()
    repository.put_cached_response(
        "benchmark-key",
        "ds_benchmark",
        json.dumps({"template_id": "workout_card", "data": {}, "narrative": "cached"}),
    )

    def run() -> str | None:
        return repository.get_cached_response("benchmark-key", "ds_benchmark")

    result, duration_ms = run_benchmark("cache_hit_chat", THRESHOLDS["cache_hit_chat"], run)
    assert result is not None
    assert duration_ms <= THRESHOLDS["cache_hit_chat"]


def test_chat_request_sqlite_connection_budget(seeded_db, isolated_state, monkeypatch) -> None:
    """A cache-hit chat request opens a small, bounded number of SQLite connections.

    GH-3 acceptance: the request's SQLite syscalls drop from one migration
    connection per accessor (twice, once for each accessor phase) to a single
    session connection per phase plus one diagnostics flush. This is a
    connection-count policy check rather than a wall-clock benchmark.
    """
    import sqlite3
    import time

    from app.api.chat import _finalize_chat, _prepare_chat
    from app.models.chat import ChatRequest, ChatResponse, ResponseMetadata

    calls = {"n": 0}
    real_connect = sqlite3.connect

    def counting(*args, **kwargs):
        calls["n"] += 1
        return real_connect(*args, **kwargs)

    monkeypatch.setattr("app.state.app_state.sqlite3.connect", counting)
    monkeypatch.setattr("app.state.diagnostics.sqlite3.connect", counting)

    repository = AppStateRepository()
    repository.migrate()
    active = repository.activate(
        source_bytes=b"",
        source_size_bytes=1024,
        parser_version="v2",
        schema_version="1",
        worker_count=2,
        coverage_start="2024-01-01",
        coverage_end="2024-12-31",
        counts={"workouts": 3},
    )
    assert active is not None
    conversation_id = repository.create_conversation("Bench", active.id)
    request = ChatRequest(question="show my last run", conversation_id=conversation_id)

    hits: list[bool] = []

    def _run_request() -> None:
        diagnostics = DiagnosticsRepository()
        with diagnostics.buffer() as buffer:
            prepared = _prepare_chat(request, seeded_db, repository, buffer)
            from app.db.queries import get_last_workout

            hits.append(prepared.cache_hit)
            card = get_last_workout(seeded_db, activity_type="Running")
            assert card is not None
            response = prepared.response or ChatResponse(
                template_id="workout_card",
                data=card.model_dump(mode="json"),
                narrative="Synthetic local result.",
                metadata=ResponseMetadata(provenance="deterministic_local"),
            )
            _finalize_chat(prepared, request, response, time.perf_counter(), buffer)

    from app.db.connection import DatasetSnapshot, bind_dataset_snapshot

    with bind_dataset_snapshot(DatasetSnapshot(seeded_db, None, manifest=active)):
        _run_request()  # Seed a real cacheable envelope under this embedded identity.
        before = calls["n"]
        _run_request()
        budget = calls["n"] - before
    assert hits == [False, True]

    # One prepare session connection, one finalize session connection, and one
    # diagnostics flush connection — never one per accessor.
    assert budget <= 5, f"cache-hit chat request opened {budget} SQLite connections"


def test_provider_timeout_chat_benchmark(seeded_db, isolated_state) -> None:
    """An unresolved question degrades to a local fallback when the provider is gone."""
    import asyncio
    from unittest.mock import AsyncMock, MagicMock

    client = MagicMock()
    client.chat.completions.create = AsyncMock(side_effect=Exception("provider unreachable"))

    def run() -> str:
        orchestrator = ChatOrchestrator(client=client, conn=seeded_db)
        response = asyncio.run(orchestrator.answer("tell me a story about my health"))
        return response.template_id

    result, duration_ms = run_benchmark(
        "provider_timeout_chat", THRESHOLDS["provider_timeout_chat"], run
    )
    assert result == "fallback"
    assert duration_ms <= THRESHOLDS["provider_timeout_chat"]


@pytest.mark.parametrize(
    ("mode", "workers"),
    [
        ("ingest_one_worker", 1),
        ("ingest_auto_workers", None),
        ("ingest_explicit_workers", 4),
    ],
)
def test_ingest_worker_benchmarks(mode: str, workers: int | None, tmp_path) -> None:
    """Ingest is fast and preserves every canonical table count in each mode."""

    source_size = FIXTURE.stat().st_size
    resolved = resolve_worker_count(source_size, cpu_count=8) if workers is None else workers

    def run() -> tuple[int, ...]:
        conn = duckdb.connect(":memory:")
        try:
            stats = ingest_v2(xml_path=FIXTURE, db=conn, n_workers=resolved)
        finally:
            conn.close()
        return tuple(int(stats[field]) for field in INGEST_COUNT_FIELDS)

    result, duration_ms = run_benchmark(mode, THRESHOLDS[mode], run)
    assert result == EXPECTED_INGEST_COUNTS
    assert duration_ms <= THRESHOLDS[mode]


def test_benchmark_events_are_recorded_and_clearable(isolated_state) -> None:
    """Benchmark runs leave clearable, privacy-safe diagnostics events."""
    run_benchmark("probe", 1000.0, lambda: None)
    events = isolated_state.recent(category="benchmark")
    assert any(event.name == "benchmark:probe" for event in events)
    isolated_state.clear()
    assert isolated_state.count() == 0


def test_local_planner_deterministic_benchmark(seeded_db) -> None:
    """Local question planning is deterministic and bounded."""
    from app.db.data_profile import get_data_profile

    profile = get_data_profile(seeded_db)

    def run() -> object:
        return plan_local_question("show my last run", profile)

    plan, duration_ms = run_benchmark("local_planner", 100.0, run, baseline_ms=5.0)
    assert plan is not None
    assert duration_ms <= 100.0
