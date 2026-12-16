"""Same-loop HTTP responsiveness and concurrent-clear tests for local state/diagnostics APIs."""

from __future__ import annotations

import asyncio
import threading
from pathlib import Path
from typing import Any

import pytest
from httpx import ASGITransport, AsyncClient

from app.db import connection
from app.main import create_app
from app.state.app_state import AppStateRepository
from app.state.diagnostics import DiagnosticsRepository

_TIMEOUT = 5.0

_CASES = [
    ("POST", "/api/conversations", {"title": "New"}, "connection", "_open_snapshot_connection"),
    ("POST", "/api/conversations", {"title": "New"}, "app_repo", "create_conversation"),
    ("GET", "/api/conversations", None, "app_repo", "list_conversations"),
    ("GET", "/api/conversations/{cid}/turns", None, "app_repo", "get_turns"),
    ("GET", "/api/conversations/{cid}/turns/{tid}", None, "app_repo", "get_conversation_turn"),
    ("POST", "/api/conversations/{cid}/turns/{tid}/cancel", None, "app_repo", "terminate_turn"),
    ("PATCH", "/api/conversations/{cid}", {"title": "New"}, "app_repo", "rename_conversation"),
    ("POST", "/api/conversations/{cid}/archive", None, "app_repo", "archive_conversation"),
    ("DELETE", "/api/conversations/{cid}", None, "app_repo", "delete_conversation"),
    ("POST", "/api/saved-views", {"title": "Pace", "query": {}}, "app_repo", "create_saved_view"),
    ("GET", "/api/saved-views", None, "app_repo", "list_saved_views"),
    ("GET", "/api/diagnostics", None, "diag_repo", "aggregate"),
    ("GET", "/api/diagnostics/events", None, "diag_repo", "recent"),
    ("DELETE", "/api/diagnostics", None, "diag_repo", "clear"),
    ("POST", "/api/diagnostics/export", {"confirmed": True}, "diag_repo", "aggregate"),
]


def _setup_app(monkeypatch: pytest.MonkeyPatch, tmp_path: Path):
    state_path = tmp_path / "state.sqlite"
    monkeypatch.setenv("TTI_DB_PATH", str(tmp_path / "health.duckdb"))
    monkeypatch.setenv("TTI_APP_STATE_PATH", str(state_path))
    app_repo = AppStateRepository(state_path)
    app_repo.migrate()
    diag_repo = DiagnosticsRepository(state_path)
    diag_repo.migrate()
    cid = app_repo.create_conversation("Morning run", None)
    tid = app_repo.create_pending_turn(cid, "Show my last run", "default")
    diag_repo.record("panel", "panel:steps", status="ok")
    app = create_app()
    app.state.app_state_repository = app_repo
    app.state.diagnostics_repository = diag_repo
    return app, {"connection": connection, "app_repo": app_repo, "diag_repo": diag_repo}, cid, tid


async def _run_while_blocked(app, monkeypatch, target, attr, start_request, while_blocked):
    loop = asyncio.get_running_loop()
    loop_tid = threading.get_ident()
    entered, release = asyncio.Event(), threading.Event()
    ran_on_loop = released = False
    orig = getattr(target, attr)

    def _paused(*args: Any, **kwargs: Any) -> Any:
        nonlocal ran_on_loop, released
        loop.call_soon_threadsafe(entered.set)
        if threading.get_ident() == loop_tid:
            ran_on_loop = True
        else:
            released = release.wait(timeout=_TIMEOUT)
        return orig(*args, **kwargs)

    with monkeypatch.context() as mp:
        mp.setattr(target, attr, _paused)
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            task = asyncio.create_task(start_request(client))
            try:
                await asyncio.wait_for(entered.wait(), timeout=_TIMEOUT)
                assert not ran_on_loop, f"{attr} ran on the event loop thread"
                assert not task.done(), f"{attr} finished before concurrent request"
                concurrent = await asyncio.wait_for(while_blocked(client), timeout=_TIMEOUT)
                assert not task.done(), f"{attr} finished before release"
                release.set()
                response = await asyncio.wait_for(task, timeout=_TIMEOUT)
            finally:
                release.set()
                await asyncio.wait_for(
                    asyncio.gather(task, return_exceptions=True), timeout=_TIMEOUT
                )

    assert released, f"{attr} timed out waiting for release"
    return response, concurrent


@pytest.mark.asyncio
@pytest.mark.parametrize("case", _CASES, ids=[f"{m} {p} [{a}]" for m, p, _, _, a in _CASES])
async def test_local_api_endpoints_do_not_block_health(case, monkeypatch, tmp_path):
    method, path_tpl, body, target_key, attr = case
    app, targets, cid, tid = _setup_app(monkeypatch, tmp_path)
    path = path_tpl.format(cid=cid, tid=tid)
    response, health = await _run_while_blocked(
        app,
        monkeypatch,
        targets[target_key],
        attr,
        lambda c: c.request(method, path, json=body),
        lambda c: c.get("/health"),
    )
    assert health.status_code == 200
    assert health.json() == {"status": "ok"}
    assert response.status_code == 200


@pytest.mark.asyncio
async def test_diagnostics_export_handles_concurrent_clear(monkeypatch, tmp_path):
    app, targets, _, _ = _setup_app(monkeypatch, tmp_path)
    export_resp, clear_resp = await _run_while_blocked(
        app,
        monkeypatch,
        targets["diag_repo"],
        "recent",
        lambda c: c.post("/api/diagnostics/export", json={"confirmed": True}),
        lambda c: c.delete("/api/diagnostics"),
    )
    assert clear_resp.status_code == 200
    assert clear_resp.json()["cleared"] == 1
    assert export_resp.status_code == 200
    data = export_resp.json()
    assert data["redacted"] is True
    assert data["exported_at"] is None
    assert data["export"]["total_events"] == 0
    assert data["export"]["by_category"] == {}
