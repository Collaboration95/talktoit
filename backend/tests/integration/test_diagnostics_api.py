"""Integration tests for the diagnostics API and chat/panel instrumentation.

The app-state store is isolated per test via TTI_APP_STATE_PATH so recorded
events never touch a real local database.
"""

from __future__ import annotations

import json
import sqlite3
import subprocess
import sys
from collections.abc import Iterator
from pathlib import Path

from httpx import ASGITransport, AsyncClient

from app.main import create_app
from app.state.diagnostics import DiagnosticsRepository


def test_diagnostics_cli_reads_only_the_temporary_app_state(monkeypatch, tmp_path) -> None:
    # Exercise the real entry point from verify-headless with a known store.
    monkeypatch.setenv("TTI_APP_STATE_PATH", str(tmp_path / "state.sqlite"))
    DiagnosticsRepository().record("panel", "panel:steps", status="empty", duration_ms=4.0)
    result = subprocess.run(
        [sys.executable, "-m", "app.cli.diagnostics", "summary"],
        cwd=Path(__file__).resolve().parents[2],
        capture_output=True,
        text=True,
        timeout=15,
        check=True,
    )
    body = json.loads(result.stdout)
    assert body["total_events"] == 1
    assert body["by_category"]["panel"]["count"] == 1
    assert body["by_category"]["panel"]["mean_duration_ms"] == 4.0


async def test_diagnostics_summary_and_events(monkeypatch, tmp_path) -> None:
    monkeypatch.setenv("TTI_APP_STATE_PATH", str(tmp_path / "state.sqlite"))
    DiagnosticsRepository().record(
        "panel",
        "panel:steps",
        status="empty",
        duration_ms=4.0,
        meta={"panel_name": "steps", "state": "empty"},
    )
    async with AsyncClient(
        transport=ASGITransport(app=create_app()), base_url="http://test"
    ) as client:
        summary = await client.get("/api/diagnostics")
        assert summary.status_code == 200
        body = summary.json()
        assert body["total_events"] >= 1
        assert "by_category" in body and "cache" in body
        assert body["by_category"]["panel"]["count"] >= 1

        events = await client.get("/api/diagnostics/events")
        assert events.status_code == 200
        assert events.json()["count"] >= 1
        assert events.json()["events"][0]["category"] == "panel"

        only_chat = await client.get("/api/diagnostics/events?category=chat")
        assert only_chat.status_code == 200
        assert all(event["category"] == "chat" for event in only_chat.json()["events"])


async def test_diagnostics_clear_is_independent(monkeypatch, tmp_path) -> None:
    monkeypatch.setenv("TTI_APP_STATE_PATH", str(tmp_path / "state.sqlite"))
    DiagnosticsRepository().record("app", "startup", meta={"app_version": "0.1.0"})
    DiagnosticsRepository().record(
        "panel", "panel:steps", status="empty", meta={"panel_name": "steps", "state": "empty"}
    )
    async with AsyncClient(
        transport=ASGITransport(app=create_app()), base_url="http://test"
    ) as client:
        cleared = await client.delete("/api/diagnostics")
        assert cleared.status_code == 200
        assert cleared.json()["cleared"] == 2
        assert (await client.get("/api/diagnostics")).json()["total_events"] == 0


async def test_diagnostics_export_requires_confirmation_and_is_redacted(
    monkeypatch, tmp_path
) -> None:
    monkeypatch.setenv("TTI_APP_STATE_PATH", str(tmp_path / "state.sqlite"))
    DiagnosticsRepository().record(
        "chat", "run", meta={"plan_mode": "local", "cache_outcome": "local"}
    )
    async with AsyncClient(
        transport=ASGITransport(app=create_app()), base_url="http://test"
    ) as client:
        refused = await client.post("/api/diagnostics/export", json={"confirmed": False})
        assert refused.status_code == 422

        exported = await client.post("/api/diagnostics/export", json={"confirmed": True})
        assert exported.status_code == 200
        body = exported.json()
        assert body["redacted"] is True
        payload = str(body).casefold()
        for token in ("question", "select ", "from workouts", "conversation_id", ".xml"):
            assert token not in payload


async def test_unknown_diagnostics_category_is_rejected(monkeypatch, tmp_path) -> None:
    monkeypatch.setenv("TTI_APP_STATE_PATH", str(tmp_path / "state.sqlite"))
    async with AsyncClient(
        transport=ASGITransport(app=create_app()), base_url="http://test"
    ) as client:
        response = await client.get("/api/diagnostics/events?category=secrets")
        assert response.status_code == 422


async def test_chat_and_planner_events_recorded_on_local_answer(monkeypatch, tmp_path) -> None:
    """A deterministic local chat answer records chat, planner, and query events."""
    from pathlib import Path
    from unittest.mock import MagicMock

    import duckdb

    from app.api.chat import _get_conn, _get_gateway
    from app.ingest.coordinator import ingest_v2 as ingest
    from app.main import create_app

    monkeypatch.setenv("TTI_APP_STATE_PATH", str(tmp_path / "state.sqlite"))
    fixture = Path(__file__).resolve().parent.parent / "fixtures" / "sample.xml"
    db = duckdb.connect(":memory:")
    ingest(str(fixture), db)

    stub = MagicMock()
    from app.llm.provider_gateway import ProviderGateway

    def _conn() -> Iterator[duckdb.DuckDBPyConnection]:
        yield db

    app = create_app()
    app.dependency_overrides[_get_conn] = _conn
    app.dependency_overrides[_get_gateway] = lambda: ProviderGateway(
        stub, mode="remote_planning_and_narration"
    )
    try:
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            response = await client.post("/api/chat", json={"question": "show my last run"})
            assert response.status_code == 200
            assert response.json()["metadata"]["provenance"] == "deterministic_local"
    finally:
        app.dependency_overrides.clear()

    repo = DiagnosticsRepository()
    chats = repo.recent(category="chat")
    planners = repo.recent(category="planner")
    queries = repo.recent(category="query")
    assert any(event.name == "chat_request" for event in chats)
    assert any(event.meta.get("plan_mode") == "local" for event in chats)
    assert any(event.meta.get("mode") == "local" for event in planners)
    assert any(event.meta.get("query_name") == "get_last_workout" for event in queries)


async def test_diagnostics_api_export_parity_and_events_json_safety(monkeypatch, tmp_path) -> None:
    state_path = tmp_path / "state.sqlite"
    monkeypatch.setenv("TTI_APP_STATE_PATH", str(state_path))
    with DiagnosticsRepository().buffer() as buf:
        for category, duration in (
            ("chat", 8.1),
            ("chat", 2.7),
            ("panel", 0.0),
            ("panel", None),
            ("app", None),
            ("import", 1e308),
            ("import", 1e308),
        ):
            buf.record(category, "op", duration_ms=duration)

    bad_rows = [
        ("de_bad_text", "raw-invalid-text"),
        ("de_bad_blob", b"\xff\xfe"),
        ("de_bad_neg", -4.5),
        ("de_bad_inf", float("inf")),
    ]
    with sqlite3.connect(state_path) as conn:
        conn.executemany(
            "INSERT INTO diagnostics_events VALUES "
            "(?, 'panel', 'op', 'ok', ?, '{}', '{}', '2026-08-05T00:00:00+00:00')",
            bad_rows,
        )

    async with AsyncClient(
        transport=ASGITransport(app=create_app()), base_url="http://test"
    ) as client:
        summary = (await client.get("/api/diagnostics")).json()
        assert summary["total_events"] == 11
        assert summary["by_category"] == {
            "chat": {"count": 2, "mean_duration_ms": 5.4, "p95_duration_ms": 8.1},
            "panel": {"count": 6, "mean_duration_ms": 0.0, "p95_duration_ms": 0.0},
            "app": {"count": 1, "mean_duration_ms": None, "p95_duration_ms": None},
            "import": {"count": 2, "mean_duration_ms": 1e308, "p95_duration_ms": 1e308},
        }

        export_res = await client.post("/api/diagnostics/export", json={"confirmed": True})
        assert export_res.status_code == 200
        assert export_res.json()["redacted"] is True
        assert export_res.json()["export"] == summary

        events_res = await client.get("/api/diagnostics/events?limit=20")
        assert events_res.status_code == 200
        assert "raw-invalid-text" not in events_res.text
        by_id = {event["id"]: event for event in events_res.json()["events"]}
        for bad_id, _ in bad_rows:
            assert by_id[bad_id]["duration_ms"] is None
