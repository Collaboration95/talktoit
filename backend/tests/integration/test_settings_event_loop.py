"""Same-loop responsiveness, cancellation, and write-serialization tests for Settings routes."""

from __future__ import annotations

import asyncio
import threading
from functools import partial
from pathlib import Path
from typing import Any
from unittest.mock import Mock

import pytest
from httpx import ASGITransport, AsyncClient

from app.api import settings as settings_api
from app.llm import litert, provider_gateway
from app.main import create_app
from app.state.app_state import AppStateRepository
from app.state.diagnostics import DiagnosticsRepository

_TIMEOUT = 5.0
_PROVIDER = "/api/settings/provider"
_LLM = "/api/settings/llm"
_ENV_KEYS = (
    "TTI_PROVIDER TTI_LLM_PROVIDER TTI_PROVIDER_MODE LLM_MODEL GROQ_MODEL "
    "LLM_BASE_URL GROQ_BASE_URL LITERT_MODEL LITERT_BASE_URL"
).split()
_DELETE_CASES = [
    ("cache", "/api/settings/cache", "app", "clear_cache", "cleared", 2, "history"),
    ("history", "/api/settings/history", "app", "delete_all_conversations", "deleted", 1, "cache"),
    ("diagnostics", "/api/settings/diagnostics", "diag", "clear", "cleared", 2, "cache"),
]
# Cache entries, conversations, turns, saved views, diagnostics events.
_INITIAL = (2, 1, 1, 1, 2)
_AFTER = {"cache": (0, 1, 1, 1, 2), "history": (2, 0, 0, 1, 2), "diagnostics": (2, 1, 1, 1, 0)}


@pytest.fixture
def env(monkeypatch: pytest.MonkeyPatch, tmp_path: Path):
    for key in _ENV_KEYS:
        monkeypatch.delenv(key, raising=False)
    p = tmp_path / "state.sqlite"
    monkeypatch.setenv("TTI_DB_PATH", str(tmp_path / "health.duckdb"))
    monkeypatch.setenv("TTI_APP_STATE_PATH", str(p))
    app_repo, diag_repo = AppStateRepository(p), DiagnosticsRepository(p)
    app_repo.migrate()
    diag_repo.migrate()
    for i in (1, 2):
        app_repo.put_cached_response(f"ck_{i}", "ds_test", f'{{"answer": "{i}"}}')
        diag_repo.record("query", f"query:{i}", status="ok")
    cid = app_repo.create_conversation("Morning run", "ds_test")
    app_repo.add_completed_turn(cid, "Show my last run", '{"answer": "ok"}', "default", "miss")
    app_repo.create_saved_view("Pace trend", {"metric": "pace"})
    mocks = {
        "readiness": Mock(
            side_effect=lambda c: {**c, "status": {"available": True}, "health": {"ok": True}}
        ),
        "warmup": Mock(return_value=object()),
        "start": Mock(return_value={"started": True, "running": True}),
    }
    monkeypatch.setattr(provider_gateway, "get_gateway_for_config", mocks["warmup"])
    monkeypatch.setattr(settings_api, "_local_readiness", mocks["readiness"])
    monkeypatch.setattr(litert, "start", mocks["start"])
    monkeypatch.setattr(litert, "stop", Mock(return_value={"stopped": True}))
    app = create_app()
    app.state.app_state_repository, app.state.diagnostics_repository = app_repo, diag_repo
    return app, {"app": app_repo, "diag": diag_repo}, mocks, cid, partial(_block, app, monkeypatch)


def _counts(repos: dict[str, Any], cid: str) -> tuple[int, int, int, int, int]:
    a, d = repos["app"], repos["diag"]
    return (
        a.cache_usage()["entries"],
        a.count_conversations(),
        len(a.get_turns(cid)),
        a.saved_view_count(),
        d.count(),
    )


async def _block(
    app, mp, target, attr, method, path, *, json=None, fn=None, cancels=0, on_block=None
) -> tuple[Any, int]:
    """Pause the first call, probe the same loop, then release and drain all requests."""
    loop, loop_tid = asyncio.get_running_loop(), threading.get_ident()
    entered, release, exited = asyncio.Event(), threading.Event(), threading.Event()
    calls, ran_on_loop, released, exited_ok = 0, False, False, False
    orig = fn if fn is not None else getattr(target, attr)

    def _paused(*args: Any, **kwargs: Any) -> Any:
        nonlocal calls, ran_on_loop, released
        calls += 1
        if calls != 1:
            return orig(*args, **kwargs)
        loop.call_soon_threadsafe(entered.set)
        try:
            if threading.get_ident() == loop_tid:
                ran_on_loop = True
            else:
                released = release.wait(timeout=_TIMEOUT)
            return orig(*args, **kwargs)
        finally:
            exited.set()

    with mp.context() as ctx:
        ctx.setattr(target, attr, _paused)
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            tasks = [asyncio.create_task(client.request(method, path, json=json))]
            try:
                await asyncio.wait_for(entered.wait(), _TIMEOUT)
                assert not ran_on_loop, f"{attr} ran on the event loop thread"
                assert not tasks[0].done()
                if on_block is not None:
                    await on_block(client, tasks)
                for _ in range(max(1, cancels)):
                    if cancels:
                        tasks[0].cancel()
                        # ASGITransport can finish /health inline. Deliver cancellation first.
                        checkpoint = asyncio.Event()
                        loop.call_soon(checkpoint.set)
                        await asyncio.wait_for(checkpoint.wait(), _TIMEOUT)
                    health = await asyncio.wait_for(client.get("/health"), _TIMEOUT)
                    assert health.status_code == 200 and health.json() == {"status": "ok"}
                    assert all(not t.done() for t in tasks), (
                        f"Request ended while {attr} was paused"
                    )
                    assert not exited.is_set()
                release.set()
                if cancels:
                    with pytest.raises(asyncio.CancelledError):
                        await asyncio.wait_for(tasks[0], _TIMEOUT)
                    result = None
                else:
                    responses = await asyncio.wait_for(asyncio.gather(*tasks), _TIMEOUT)
                    result = responses if on_block else responses[0]
            finally:
                release.set()
                await asyncio.wait_for(asyncio.gather(*tasks, return_exceptions=True), _TIMEOUT)
                if entered.is_set() and not ran_on_loop:
                    exited_ok = await asyncio.to_thread(exited.wait, _TIMEOUT)
    assert released and exited_ok, f"{attr} timed out waiting for release"
    return result, calls


@pytest.mark.parametrize("provider", ["local", "groq"])
async def test_llm_health_responsive(provider, env):
    _, repos, mocks, _, block = env
    loc, host = "http://127.0.0.1:9444/v1", "https://api.example.test/v1"
    cfg = {"provider": "local", "litert_model": "g-loc", "litert_base_url": loc}
    if provider == "groq":
        cfg = {"provider": "groq", "mode": "remote_planning", "groq_model": "l-h"}
        cfg["groq_base_url"] = host
    repos["app"].set_provider_config(cfg)
    resp, calls = await block(repos["app"], "get_provider_config", "GET", f"{_LLM}/health")
    body = resp.json()
    assert resp.status_code == 200 and calls == 1
    if provider == "local":
        assert (body["provider"], body["model"], body["base_url"]) == ("local", "g-loc", loc)
        assert body["status"]["available"] is True and body["health"]["ok"] is True
        mocks["readiness"].assert_called_once()
    else:
        assert (body["provider"], body["model"], body["base_url"]) == ("groq", "l-h", host)
        assert body["mode"] == "remote_planning" and body["ok"] is True
        assert len(body["egress_categories"]) == 1 and "status" not in body and "health" not in body
        mocks["readiness"].assert_not_called()


async def test_llm_start_responsive(env):
    _, repos, mocks, _, block = env
    repo, url = repos["app"], "http://127.0.0.1:9555/v1"
    repo.set_provider_config({"provider": "groq", "litert_model": "g-s", "litert_base_url": url})
    resp, calls = await block(repo, "get_provider_config", "POST", f"{_LLM}/start")
    assert resp.status_code == 200 and resp.json()["started"] is True and calls == 1
    mocks["start"].assert_called_once_with(base_url=url, model="g-s")


async def test_put_provider_persists_normalized_fields_off_loop(env):
    _, repos, mocks, _, block = env
    repo, warm = repos["app"], mocks["warmup"]
    host, loc = "https://api.example.test/v1", "http://127.0.0.1:9666/v1"
    want = {"provider": "groq", "mode": "remote_planning_and_narration", "groq_model": "l-trim"}
    want.update({"groq_base_url": host, "litert_model": "g-keep", "litert_base_url": loc})
    padded = {k: (f"  {v}  " if "_" in k else v) for k, v in want.items()}
    resp, calls = await block(repo, "set_provider_config", "PUT", _PROVIDER, json=padded)
    body = resp.json()
    assert resp.status_code == 200 and calls == 1 and len(body["egress_categories"]) == 2
    assert {**want, "model": "l-trim", "base_url": host}.items() <= body.items()
    assert warm.call_count == 1 and warm.call_args.args[0]["model"] == "l-trim"


async def test_put_provider_finishes_save_and_warmup_on_cancellation(env):
    _, repos, mocks, _, block = env
    payload = {"provider": "local", "model": "saved-once"}
    _, calls = await block(
        repos["app"], "set_provider_config", "PUT", _PROVIDER, json=payload, cancels=2
    )
    saved = repos["app"].get_provider_config()
    assert calls == 1 and saved["model"] == "saved-once"
    mocks["warmup"].assert_called_once_with(saved)


async def test_put_provider_warmup_is_off_loop_and_best_effort(env):
    _, repos, mocks, _, block = env
    mocks["warmup"].side_effect = RuntimeError("warmup unavailable")
    url = "http://127.0.0.1:9777/v1"
    payload = {"provider": "local", "model": "  g-warm  ", "base_url": f"  {url}  "}
    resp, calls = await block(
        provider_gateway, "get_gateway_for_config", "PUT", _PROVIDER, json=payload
    )
    body = resp.json()
    assert resp.status_code == 200 and calls == 1
    assert (
        repos["app"].get_provider_config()["model"] == "g-warm" and body["egress_categories"] == []
    )
    assert (body["provider"], body["model"], body["base_url"]) == ("local", "g-warm", url)


async def test_put_provider_rejects_invalid_config_before_warmup(env):
    _, repos, mocks, _, block = env
    error = Mock(side_effect=ValueError("bad config"))
    resp, calls = await block(
        repos["app"], "set_provider_config", "PUT", _PROVIDER, json={"provider": "local"}, fn=error
    )
    assert resp.status_code == 422 and calls == 1 and resp.json()["detail"] == "bad config"
    mocks["warmup"].assert_not_called()


@pytest.mark.parametrize("case", _DELETE_CASES, ids=[c[0] for c in _DELETE_CASES])
@pytest.mark.parametrize("outcome", ["normal", "cancel", "cancel_fail"])
async def test_settings_delete_scopes(case, outcome, env):
    scope, path, rk, attr, ckey, ndel, _ = case
    _, repos, _, cid, block = env
    fail = Mock(side_effect=RuntimeError("boom")) if outcome == "cancel_fail" else None
    body, n = {"confirm": True, "scope": scope}, 0 if outcome == "normal" else 2
    resp, calls = await block(repos[rk], attr, "DELETE", path, json=body, fn=fail, cancels=n)
    assert calls == 1
    if outcome == "normal":
        assert resp.status_code == 200 and resp.json() == {ckey: ndel, "scope": scope}
    assert _counts(repos, cid) == (_INITIAL if outcome == "cancel_fail" else _AFTER[scope])


@pytest.mark.parametrize("case", _DELETE_CASES, ids=[c[0] for c in _DELETE_CASES])
async def test_settings_delete_validation(case, env, monkeypatch):
    scope, path, rk, attr, _, _, wrong = case
    app, repos, _, cid, _ = env
    spy = Mock(wraps=getattr(repos[rk], attr))
    monkeypatch.setattr(repos[rk], attr, spy)
    bad = ({"confirm": True, "scope": wrong}, {"confirm": False, "scope": scope})
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        for payload in bad:
            assert (await client.request("DELETE", path, json=payload)).status_code == 422
    spy.assert_not_called()
    assert _counts(repos, cid) == _INITIAL


async def test_put_provider_serializes_overlapping_writes(env, monkeypatch):
    _, repos, _, _, block = env
    repo, u0, u1 = repos["app"], "http://127.0.0.1:9400/v1", "http://127.0.0.1:9888/v1"
    repo.set_provider_config({"provider": "local", "litert_model": "g-i", "litert_base_url": u0})
    loop, second_wait = asyncio.get_running_loop(), asyncio.Event()
    real_lock = settings_api._PROVIDER_CONFIG_WRITE_LOCK
    set_spy = Mock(wraps=repo.set_provider_config)

    class _LockProxy:
        def __enter__(self) -> bool:
            # Submit the second PUT only after the first is paused inside this lock.
            if real_lock.locked():
                loop.call_soon_threadsafe(second_wait.set)
            return real_lock.__enter__()

        def __exit__(self, *exc: Any) -> None:
            real_lock.__exit__(*exc)

    async def start_second_save(client: AsyncClient, tasks: list[asyncio.Task[Any]]) -> None:
        p2 = {"provider": "local", "litert_base_url": u1}
        tasks.append(asyncio.create_task(client.put(_PROVIDER, json=p2)))
        await asyncio.wait_for(second_wait.wait(), _TIMEOUT)
        assert set_spy.call_count == 1

    monkeypatch.setattr(settings_api, "_PROVIDER_CONFIG_WRITE_LOCK", _LockProxy())
    monkeypatch.setattr(repo, "set_provider_config", set_spy)
    p1 = {"provider": "local", "litert_model": "g-next"}
    (r1, r2), _ = await block(
        repo, "get_provider_config", "PUT", _PROVIDER, json=p1, on_block=start_second_save
    )

    assert set_spy.call_count == 2 and r1.status_code == 200 and r2.status_code == 200
    assert (r1.json()["model"], r1.json()["base_url"]) == ("g-next", u0)
    for d in (r2.json(), repo.get_provider_config()):
        assert (d["model"], d["base_url"]) == ("g-next", u1)
        assert (d["litert_model"], d["litert_base_url"]) == ("g-next", u1)
