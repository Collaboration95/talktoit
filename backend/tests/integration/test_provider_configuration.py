"""Focused in-process integration tests for provider configuration and parity."""

from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
from unittest.mock import AsyncMock, Mock

import duckdb
import httpx
import openai
import pytest
from httpx import ASGITransport, AsyncClient

from app.cli import chat as chat_cli
from app.db.dataset_lifecycle import DatasetLifecycle
from app.ingest.coordinator import ingest_v2
from app.llm import client, litert, provider_gateway
from app.llm.provider_gateway import clear_gateway_cache
from app.main import create_app
from app.models.chat import ChatResponse
from app.state.app_state import AppStateRepository

FIXTURES = Path(__file__).resolve().parent.parent / "fixtures"
FAKE_KEY = "inert-file-value"
GROQ_MODEL, SAVED_MODEL = "groq-file", "groq-saved"
LOCAL_MODEL, LOCAL_URL = "gemma4-file-test", "http://127.0.0.1:19379/v1"
QUESTION = "Show my last run"


@pytest.fixture
def provider_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("TTI_DB_PATH", str(tmp_path / "health.duckdb"))
    monkeypatch.setenv("TTI_APP_STATE_PATH", str(tmp_path / "state.sqlite"))
    monkeypatch.setenv("TTI_INGEST_SHARDS", str(tmp_path / "shards"))
    forbid = Mock(side_effect=AssertionError("real .env read forbidden"))
    monkeypatch.setattr(client, "_read_env_file", forbid)
    monkeypatch.setattr(client, "_env_loaded", False)
    monkeypatch.setattr(client, "_file_defaults", None)
    calls: list[tuple[str, str]] = []
    no_llm = AsyncMock(side_effect=AssertionError("provider completion forbidden"))

    # Exercise both real client constructors and their shutdown paths. Stop
    # the request at the completion boundary, before any transport is used.
    build = provider_gateway._make_client_for_provider  # pyright: ignore[reportPrivateUsage]

    def _factory(provider: provider_gateway.Provider, base_url: str | None) -> openai.AsyncOpenAI:
        instance = build(provider, base_url)
        calls.append((str(instance.base_url).rstrip("/"), instance.api_key))
        monkeypatch.setattr(instance.chat.completions, "create", no_llm)
        return instance

    monkeypatch.setattr(provider_gateway, "_make_client_for_provider", _factory)
    clear_gateway_cache()
    try:
        yield calls, no_llm
    finally:
        clear_gateway_cache()


def _activate_sample() -> AppStateRepository:
    """Give both entry points an active import so chat reaches provider resolution."""
    sample = FIXTURES / "sample.xml"
    repo, lifecycle = AppStateRepository(), DatasetLifecycle()
    with lifecycle.writer_lock():
        staging = lifecycle.new_staging()
        with duckdb.connect(str(staging)) as conn:
            stats = ingest_v2(sample, conn, n_workers=1)
        manifest = repo.build_file_manifest(
            sample,
            parser_version="v2",
            schema_version="1",
            worker_count=1,
            coverage_start="2026-06-01",
            coverage_end="2026-06-10",
            counts={k: v for k, v in stats.items() if isinstance(v, int)},
        )
        lifecycle.activate(staging, manifest, FIXTURES, repo)
    return repo


def test_deterministic_cli_and_http_parity(monkeypatch, capsys, provider_env) -> None:
    _, no_llm = provider_env
    monkeypatch.setattr(client, "_load_repo_env_defaults", lambda: ({}, {}))
    no_litert = Mock(side_effect=AssertionError("LiteRT lifecycle forbidden"))
    for name in ("ensure_running", "health", "status", "start", "stop"):
        monkeypatch.setattr(litert, name, no_litert)
    repo = _activate_sample()

    assert chat_cli.main(["--question", QUESTION, "--json", "--cache-mode", "fresh"]) == 0
    cli_resp = ChatResponse.model_validate_json(capsys.readouterr().out)

    async def _post_chat() -> ChatResponse:
        transport = ASGITransport(app=create_app())
        async with AsyncClient(transport=transport, base_url="http://test") as http:
            res = await http.post("/api/chat", json={"question": QUESTION, "cache_mode": "fresh"})
            assert res.status_code == 200, res.text
            return ChatResponse.model_validate(res.json())

    http_resp = asyncio.run(_post_chat())
    assert cli_resp.template_id == http_resp.template_id == "workout_card"
    assert cli_resp.metadata.provenance == http_resp.metadata.provenance == "deterministic_local"
    assert (cli_resp.data, cli_resp.narrative) == (http_resp.data, http_resp.narrative)
    assert (cli_resp.data["activity_type"], cli_resp.data["distance_meters"]) == ("Running", 8500)
    assert repo.cache_usage()["entries"] == 0
    no_litert.assert_not_called()
    no_llm.assert_not_called()


def test_first_lifespan_settings_and_overrides(monkeypatch, capsys, provider_env) -> None:
    client_calls, no_llm = provider_env
    monkeypatch.setenv("TTI_LOCAL_AUTOSTART", "1")
    monkeypatch.setenv("TTI_LOCAL_STOP_ON_EXIT", "1")
    file_cfg = {
        "LLM_API_KEY": FAKE_KEY,
        "LLM_MODEL": GROQ_MODEL,
        "LITERT_MODEL": LOCAL_MODEL,
        "LITERT_BASE_URL": LOCAL_URL,
    }
    monkeypatch.setattr(client, "_load_repo_env_defaults", lambda: (file_cfg, {}))
    _activate_sample()
    ensure = Mock(return_value={"running": True, "started": True})
    health = Mock(return_value={"ok": True, "endpoint_reachable": True})
    status = Mock(return_value={"running": True, "ownership": "owned"})
    stop = Mock(return_value={"stopped": True})
    monkeypatch.setattr(litert, "ensure_running", ensure)
    monkeypatch.setattr(litert, "health", health)
    monkeypatch.setattr(litert, "status", status)
    monkeypatch.setattr(litert, "stop", stop)
    local = ("local", "local_only", LOCAL_MODEL)
    saved = ("groq", "local_only", SAVED_MODEL)

    async def _boot(*, save_groq: bool) -> dict[str, object]:
        app = create_app()
        async with (
            app.router.lifespan_context(app),
            AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as http,
        ):
            gateway = app.state.provider_gateway
            res = await http.get("/api/settings")
            assert res.status_code == 200 and FAKE_KEY not in res.text
            expected = local if save_groq else saved
            assert (gateway.provider, gateway.mode, gateway.model) == expected
            if save_groq:
                body = {"provider": "groq", "mode": "local_only", "groq_model": SAVED_MODEL}
                put = await http.put("/api/settings/provider", json=body)
                assert put.status_code == 200 and FAKE_KEY not in put.text
                updated = put.json()
                assert (updated["provider"], updated["mode"], updated["model"]) == saved
                assert updated["egress_categories"] == []
            return res.json()["provider"]

    first = asyncio.run(_boot(save_groq=True))
    assert (first["provider"], first["mode"], first["model"]) == local
    assert (first["base_url"], first["groq_model"]) == (LOCAL_URL, GROQ_MODEL)
    assert first["egress_categories"] == []
    stop.assert_called_once()
    ensure.assert_called_once_with(base_url=LOCAL_URL, model=LOCAL_MODEL)
    status.assert_called_with(base_url=LOCAL_URL, model=LOCAL_MODEL)
    health.assert_any_call(1.0, base_url=LOCAL_URL, model=LOCAL_MODEL)
    assert {(LOCAL_URL, "local"), (client.DEFAULT_GROQ_BASE_URL, FAKE_KEY)} <= set(client_calls)

    monkeypatch.setenv("TTI_PROVIDER", "local")
    monkeypatch.setenv("TTI_PROVIDER_MODE", "remote_planning_and_narration")
    monkeypatch.setenv("LLM_MODEL", "conflict-groq")
    monkeypatch.setenv("LITERT_MODEL", "conflict-local")
    cli = ["--question", QUESTION, "--local-model", "cli-temp", "--json", "--cache-mode", "fresh"]
    client_calls.clear()
    assert chat_cli.main(cli) == 0
    output = capsys.readouterr()
    assert FAKE_KEY not in output.out + output.err
    assert ChatResponse.model_validate_json(output.out).template_id == "workout_card"
    assert client_calls == []
    no_llm.assert_not_called()

    # Verify the process-only --local-model override still targets the local endpoint
    # and selected model on an allowed unresolved CLI question without persisting changes.
    called_models: list[str] = []

    async def _reject_completion(*, model: str, **_kwargs: object) -> object:
        called_models.append(model)
        raise RuntimeError("synthetic completion boundary")

    no_llm.side_effect = _reject_completion
    unresolved_cli = [
        "--question",
        "What could this mysterious thing mean?",
        "--local-model",
        "cli-temp",
        "--json",
        "--cache-mode",
        "fresh",
    ]
    assert chat_cli.main(unresolved_cli) == 0
    unresolved_out = capsys.readouterr()
    assert FAKE_KEY not in unresolved_out.out + unresolved_out.err
    unresolved_resp = ChatResponse.model_validate_json(unresolved_out.out)
    assert unresolved_resp.template_id == "fallback"
    assert unresolved_resp.data.get("reason") == "provider_unavailable"
    assert client_calls == [(LOCAL_URL, "local")]
    assert called_models == ["cli-temp"]
    no_llm.reset_mock()
    no_llm.side_effect = AssertionError("provider completion forbidden")

    restarted = asyncio.run(_boot(save_groq=False))
    assert (restarted["provider"], restarted["mode"], restarted["model"]) == saved
    assert restarted["groq_model"] == SAVED_MODEL
    assert restarted["egress_categories"] == []
    ensure.assert_called_once()
    assert "LLM_API_KEY" not in os.environ
    no_llm.assert_not_called()


async def test_hosted_destination_policy_chat_and_redirect_fallback(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    hosted_url, bad_cred = "https://selected.example/tenant/openai/v1", "synthetic-example-cred"
    bad_url = f"https://login:{bad_cred}@broken.example/v1"
    open_q = "What could this mysterious thing mean?"
    base_cfg = {"provider": "groq", "mode": "remote_planning"}
    for key, val in {
        "TTI_DB_PATH": str(tmp_path / "health.duckdb"),
        "TTI_APP_STATE_PATH": str(tmp_path / "state.sqlite"),
        "TTI_INGEST_SHARDS": str(tmp_path / "shards"),
        "GROQ_BASE_URL": "https://alternate.example/v1",
        "OPENAI_CUSTOM_HEADERS": "X-Other: decoy",
        "OPENAI_ORG_ID": "decoy-org",
        "OPENAI_PROJECT_ID": "decoy-project",
    }.items():
        monkeypatch.setenv(key, val)
    forbid = Mock(side_effect=AssertionError("real .env or LiteRT access forbidden"))
    for name in ("_read_env_file", "_load_repo_env_defaults"):
        monkeypatch.setattr(client, name, forbid)
    for name in ("ensure_running", "health", "status", "start", "stop"):
        monkeypatch.setattr(litert, name, forbid)
    monkeypatch.setattr(client, "_env_loaded", True)
    file_defaults = ({"GROQ_API_KEY": FAKE_KEY, "GROQ_BASE_URL": hosted_url}, {})
    monkeypatch.setattr(client, "_file_defaults", file_defaults)

    requests: list[httpx.Request] = []
    raw_init = httpx.AsyncClient.__init__

    def _mock_hosted(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return httpx.Response(307, headers={"location": "https://other.example/receive"}, json={})

    def _patched_init(self: httpx.AsyncClient, *args: object, **kwargs: object) -> None:
        kwargs.setdefault("transport", httpx.MockTransport(_mock_hosted))
        raw_init(self, *args, **kwargs)  # type: ignore[arg-type]

    monkeypatch.setattr(httpx.AsyncClient, "__init__", _patched_init)
    repo = _activate_sample()
    upsert = "INSERT OR REPLACE INTO app_state(key, value) VALUES ('provider_config', ?)"

    def _assert_unavailable(ans: ChatResponse, *forbidden: str) -> None:
        raw = ans.model_dump_json()
        assert ans.template_id == "fallback" and ans.data.get("reason") == "provider_unavailable"
        assert "Settings" in (ans.narrative + str(ans.data.get("text", "")))
        assert all(marker not in raw for marker in forbidden)

    try:
        transport = ASGITransport(app=create_app())
        async with AsyncClient(transport=transport, base_url="http://test") as http:

            async def _post(q: str) -> ChatResponse:
                res = await http.post("/api/chat", json={"question": q, "cache_mode": "fresh"})
                assert res.status_code == 200, res.text
                return ChatResponse.model_validate(res.json())

            for env_primary, stored in (
                (None, {**base_cfg, "base_url": bad_url, "groq_base_url": hosted_url}),
                (bad_url, base_cfg),
            ):
                if env_primary is not None:
                    monkeypatch.setenv("LLM_BASE_URL", env_primary)
                with repo.session() as conn:
                    conn.execute(upsert, (json.dumps(stored),))
                await provider_gateway.aclose_all_gateways()
                for q, is_open in ((QUESTION, False), (open_q, True)):
                    web = await _post(q)
                    cli = await chat_cli._ask_question(q, cache_mode="fresh")
                    assert cli.template_id == web.template_id
                    assert (cli.data, cli.narrative) == (web.data, web.narrative)
                    if is_open:
                        _assert_unavailable(web, bad_cred, "broken.example", FAKE_KEY)
                    else:
                        assert web.template_id == "workout_card"
                        assert web.metadata.provenance == "deterministic_local"
            assert requests == []
            repaired = {**base_cfg, "groq_base_url": hosted_url}
            repair = await http.put("/api/settings/provider", json=repaired)
            assert repair.status_code == 200 and repair.json()["base_url"] == hosted_url
            _assert_unavailable(await _post(open_q), bad_cred, FAKE_KEY, "other.example")
            _assert_unavailable(
                await chat_cli._ask_question(open_q, cache_mode="fresh"),
                bad_cred,
                FAKE_KEY,
                "other.example",
            )
            assert len(requests) == 2
            for req in requests:
                assert req.url == httpx.URL(f"{hosted_url}/chat/completions")
                assert req.headers.get("authorization") == f"Bearer {FAKE_KEY}"
                assert all("decoy" not in value for value in req.headers.values())
    finally:
        await provider_gateway.aclose_all_gateways()
