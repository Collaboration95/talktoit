"""Synthetic in-process integration tests for hosted endpoint policy and settings."""

from __future__ import annotations

import json
import sqlite3
from collections.abc import Mapping
from pathlib import Path
from unittest.mock import MagicMock

import pytest
from httpx import ASGITransport, AsyncClient, AsyncHTTPTransport, HTTPTransport

from app.api import settings as settings_api
from app.llm import client as llm_client
from app.llm import litert, provider_gateway
from app.llm.hosted_http import HOSTED_URL_ERROR
from app.llm.local_http import LOOPBACK_URL_ERROR
from app.main import create_app
from app.state.app_state import DEFAULT_GROQ_BASE_URL, AppStateRepository
from app.state.diagnostics import DiagnosticsRepository

_BAD_CRED = "https://user:decoy-secret@legacy.example/v1"
_LOCAL_URL = "http://localhost:9444/v1"
_CUSTOM_HOSTED = "http://127.0.0.1:9801/team/V2"


def _seed_raw_provider_config(db_path: Path, payload: Mapping[str, object]) -> None:
    """Write a legacy raw provider_config JSON row directly to temporary SQLite."""
    with sqlite3.connect(db_path) as conn:
        conn.execute(
            "INSERT INTO app_state(key, value) VALUES ('provider_config', ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (json.dumps(payload, sort_keys=True),),
        )


def _read_raw_provider_config(db_path: Path) -> str:
    with sqlite3.connect(db_path) as conn:
        row = conn.execute("SELECT value FROM app_state WHERE key = 'provider_config'").fetchone()
    return str(row[0]) if row is not None else ""


@pytest.fixture
def isolated_settings(monkeypatch: pytest.MonkeyPatch, tmp_path: Path):
    db_path = tmp_path / "state.sqlite"
    monkeypatch.setenv("TTI_APP_STATE_PATH", str(db_path))
    monkeypatch.setenv("TTI_DB_PATH", str(tmp_path / "health.duckdb"))
    monkeypatch.setattr(litert, "status", lambda **_kw: {"running": False, "ownership": "none"})
    monkeypatch.setattr(
        litert,
        "health",
        lambda **_kw: {"ok": False, "endpoint_reachable": False, "model_available": False},
    )

    def forbidden_http(*_args: object, **_kwargs: object) -> None:
        pytest.fail("hosted settings/health must not make HTTP requests")

    monkeypatch.setattr(HTTPTransport, "handle_request", forbidden_http)
    monkeypatch.setattr(AsyncHTTPTransport, "handle_async_request", forbidden_http)

    repo = AppStateRepository(db_path)
    repo.migrate()
    return repo, db_path


def _asgi_client() -> AsyncClient:
    return AsyncClient(transport=ASGITransport(app=create_app()), base_url="http://test")


@pytest.mark.parametrize(
    ("provider", "field"),
    [("groq", "base_url"), ("groq", "groq_base_url"), ("local", "groq_base_url")],
)
@pytest.mark.parametrize(
    "bad_url",
    [
        "https://user:decoy-secret@api.example.test/v1",
        "https://@api.example.test/v1",
        "https://api.example.test/v1?token=decoy-secret",
        "https://api.example.test/v1\n",
        "\thttps://api.example.test/v1",
        "\n",
        "https://[::1]80/v1",
        "https://api.example.test/v1%ZZ",
    ],
)
async def test_put_rejects_invalid_hosted_urls_before_write_or_warmup(
    isolated_settings, monkeypatch: pytest.MonkeyPatch, provider: str, field: str, bad_url: str
) -> None:
    repo, db_path = isolated_settings
    before = repo.get_provider_config()
    raw_before = _read_raw_provider_config(db_path)
    warmup = MagicMock()
    monkeypatch.setattr(provider_gateway, "get_gateway_for_config", warmup)

    async with _asgi_client() as http:
        res = await http.put("/api/settings/provider", json={"provider": provider, field: bad_url})

    assert res.status_code == 422
    assert res.json()["detail"] == HOSTED_URL_ERROR
    assert "decoy-secret" not in res.text
    assert "api.example.test" not in res.text
    assert repo.get_provider_config() == before
    assert _read_raw_provider_config(db_path) == raw_before
    warmup.assert_not_called()


@pytest.mark.parametrize(
    ("payload", "expected_detail"),
    [
        pytest.param({"base_url": _BAD_CRED}, "provider", id="missing-provider"),
        pytest.param(
            {"provider": "groq", "base_url": [_BAD_CRED]},
            HOSTED_URL_ERROR,
            id="hosted-base-url-array",
        ),
        pytest.param(
            {"provider": "local", "groq_base_url": {"target": _BAD_CRED}},
            HOSTED_URL_ERROR,
            id="groq-base-url-object",
        ),
        pytest.param(
            {"provider": "local", "base_url": ["http://user:decoy-secret@localhost:9379/v1"]},
            LOOPBACK_URL_ERROR,
            id="local-base-url-array",
        ),
        pytest.param(
            {"provider": "invalid", "base_url": _BAD_CRED},
            "provider",
            id="invalid-provider",
        ),
        pytest.param(
            {"provider": "groq", "mode": "bogus", "base_url": _BAD_CRED},
            "provider",
            id="invalid-mode",
        ),
        pytest.param([_BAD_CRED], "provider", id="non-object-body"),
    ],
)
async def test_put_rejects_malformed_payloads_without_reflecting_credentials(
    isolated_settings,
    monkeypatch: pytest.MonkeyPatch,
    payload: object,
    expected_detail: str,
) -> None:
    repo, db_path = isolated_settings
    before = repo.get_provider_config()
    raw_before = _read_raw_provider_config(db_path)
    warmup = MagicMock()
    monkeypatch.setattr(provider_gateway, "get_gateway_for_config", warmup)

    async with _asgi_client() as http:
        res = await http.put("/api/settings/provider", json=payload)

    assert res.status_code == 422
    detail = res.json()["detail"]
    assert isinstance(detail, str) and expected_detail in detail
    assert "decoy-secret" not in res.text
    assert "legacy.example" not in res.text
    assert repo.get_provider_config() == before
    assert _read_raw_provider_config(db_path) == raw_before
    warmup.assert_not_called()


async def test_provider_schema_and_other_endpoint_validation_preserved(isolated_settings) -> None:
    app = create_app()
    schema = app.openapi()["components"]["schemas"]["ProviderUpdateRequest"]
    assert schema["required"] == ["provider"]
    assert schema["properties"]["provider"]["enum"] == ["local", "groq"]
    assert {"mode", "base_url", "groq_base_url", "litert_base_url"} <= set(schema["properties"])

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as http:
        other = await http.get("/api/settings?view=unknown")
    assert other.status_code == 422
    assert isinstance(other.json()["detail"], list)


async def test_put_and_health_preserve_valid_aliases_and_distinct_hosted_fields(
    isolated_settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("GROQ_BASE_URL", "https://alias.example.test/openai/v1")

    async with _asgi_client() as http:
        put = await http.put(
            "/api/settings/provider",
            json={"provider": "groq", "mode": "remote_planning"},
        )
        assert put.status_code == 200
        body = put.json()
        assert body["base_url"] == "https://alias.example.test/openai/v1"
        assert body["groq_base_url"] == "https://alias.example.test/openai/v1"
        assert len(body["egress_categories"]) == 1

        override = "https://[2001:db8::1]:8443/custom/v2/"
        dedicated = "http://localhost:8080/openai/v1"
        put2 = await http.put(
            "/api/settings/provider",
            json={
                "provider": "groq",
                "mode": "remote_planning_and_narration",
                "model": "  custom-model  ",
                "base_url": f"  {override}  ",
                "groq_base_url": f"  {dedicated}  ",
            },
        )
        assert put2.status_code == 200
        saved = put2.json()
        assert saved["base_url"] == override
        assert saved["groq_base_url"] == dedicated
        assert saved["model"] == "custom-model"
        assert len(saved["egress_categories"]) == 2

        # Mode-only update preserves distinct valid active and dedicated hosted fields.
        mode_update = await http.put(
            "/api/settings/provider",
            json={"provider": "groq", "mode": "remote_planning"},
        )
        assert mode_update.status_code == 200
        assert mode_update.json()["base_url"] == override
        assert mode_update.json()["groq_base_url"] == dedicated

        settings_provider = (await http.get("/api/settings")).json()["provider"]
        health = (await http.get("/api/settings/llm/health")).json()
        assert settings_provider["base_url"] == override
        assert settings_provider["groq_base_url"] == dedicated
        assert health["base_url"] == override
        assert health["ok"] is True


async def test_legacy_valid_active_hosted_url_derives_dedicated_and_survives_roundtrips(
    isolated_settings,
) -> None:
    repo, db_path = isolated_settings
    legacy = {"provider": "groq", "mode": "remote_planning", "base_url": _CUSTOM_HOSTED}

    async with _asgi_client() as http:
        # 1. Read derives groq_base_url from legacy active base_url; editor resave preserves it.
        _seed_raw_provider_config(db_path, legacy)
        view = (await http.get("/api/settings")).json()["provider"]
        assert view["base_url"] == _CUSTOM_HOSTED
        assert view["groq_base_url"] == _CUSTOM_HOSTED
        editor_res = await http.put(
            "/api/settings/provider",
            json={
                "provider": "groq",
                "mode": "remote_planning_and_narration",
                "base_url": view["groq_base_url"],
                "groq_base_url": view["groq_base_url"],
            },
        )
        assert editor_res.status_code == 200
        assert editor_res.json()["base_url"] == _CUSTOM_HOSTED
        assert editor_res.json()["groq_base_url"] == _CUSTOM_HOSTED

        # 2. Switch to local and back retains the legacy hosted target instead of default Groq.
        _seed_raw_provider_config(db_path, legacy)
        to_local = await http.put(
            "/api/settings/provider",
            json={"provider": "local", "litert_base_url": _LOCAL_URL, "base_url": _LOCAL_URL},
        )
        assert to_local.status_code == 200
        assert to_local.json()["base_url"] == _LOCAL_URL
        assert to_local.json()["groq_base_url"] == _CUSTOM_HOSTED

        back = await http.put(
            "/api/settings/provider",
            json={"provider": "groq", "mode": "remote_planning"},
        )
        assert back.status_code == 200
        assert back.json()["base_url"] == _CUSTOM_HOSTED
        assert back.json()["groq_base_url"] == _CUSTOM_HOSTED

        # 3. Explicit blank clear restores the default hosted destination.
        _seed_raw_provider_config(db_path, legacy)
        cleared = await http.put(
            "/api/settings/provider",
            json={"provider": "groq", "base_url": ""},
        )
        assert cleared.status_code == 200
        assert cleared.json()["base_url"] == DEFAULT_GROQ_BASE_URL
        assert repo.get_provider_config()["groq_base_url"] == DEFAULT_GROQ_BASE_URL


@pytest.mark.parametrize(
    "legacy_row",
    [
        pytest.param(
            {"provider": "groq", "mode": "remote_planning", "base_url": _BAD_CRED},
            id="bad-active-only",
        ),
        pytest.param(
            {"provider": "groq", "mode": "remote_planning", "groq_base_url": _BAD_CRED},
            id="bad-dedicated-only",
        ),
        pytest.param(
            {
                "provider": "groq",
                "mode": "remote_planning",
                "base_url": _BAD_CRED,
                "groq_base_url": DEFAULT_GROQ_BASE_URL,
            },
            id="bad-active-with-valid-alternate",
        ),
        pytest.param(
            {
                "provider": "groq",
                "mode": "remote_planning",
                "base_url": _BAD_CRED,
                "groq_base_url": _BAD_CRED,
            },
            id="both-bad",
        ),
        pytest.param(
            {
                "provider": "groq",
                "mode": "remote_planning",
                "base_url": f"{DEFAULT_GROQ_BASE_URL}\n",
            },
            id="edge-control-char",
        ),
        pytest.param(
            {"provider": "groq", "mode": "remote_planning", "base_url": {"target": _BAD_CRED}},
            id="non-string-active",
        ),
        pytest.param(
            {"provider": "groq", "mode": "remote_planning", "groq_base_url": [_BAD_CRED]},
            id="non-string-dedicated",
        ),
        pytest.param(
            {"provider": "groq", "mode": "remote_planning", "base_url": None},
            id="null-active",
        ),
    ],
)
async def test_legacy_bad_hosted_blocks_editor_mode_and_local_roundtrip_until_repaired(
    isolated_settings, monkeypatch: pytest.MonkeyPatch, legacy_row: dict[str, object]
) -> None:
    repo, db_path = isolated_settings
    _seed_raw_provider_config(db_path, legacy_row)
    raw_before = _read_raw_provider_config(db_path)
    warmup = MagicMock()
    monkeypatch.setattr(provider_gateway, "get_gateway_for_config", warmup)

    async with _asgi_client() as http:
        settings_res = await http.get("/api/settings")
        health_res = await http.get("/api/settings/llm/health")
        provider = settings_res.json()["provider"]
        health = health_res.json()

        assert provider["base_url"] == ""
        assert provider["groq_base_url"] == ""
        assert health["base_url"] == ""
        assert health["ok"] is False
        assert health["error"] == HOSTED_URL_ERROR
        assert "decoy-secret" not in settings_res.text + health_res.text
        assert "legacy.example" not in settings_res.text + health_res.text

        # Editor resave (reading groq_base_url), mode-only, and model-only updates stay blocked.
        editor_payload: dict[str, object] = {
            "provider": "groq",
            "mode": "remote_planning_and_narration",
        }
        if provider["groq_base_url"]:
            editor_payload["base_url"] = provider["groq_base_url"]
            editor_payload["groq_base_url"] = provider["groq_base_url"]
        for payload in (
            editor_payload,
            {"provider": "groq", "mode": "local_only"},
            {"provider": "groq", "groq_model": "other-model"},
        ):
            res = await http.put("/api/settings/provider", json=payload)
            assert res.status_code == 422
            assert res.json()["detail"] == HOSTED_URL_ERROR
            assert "decoy-secret" not in res.text

        with pytest.raises(ValueError, match=r"Hosted provider requires a valid HTTP\(S\)"):
            repo.set_provider_config({"mode": "local_only"})
        assert _read_raw_provider_config(db_path) == raw_before
        warmup.assert_not_called()

        # Switching to local succeeds, scrubs raw SQLite, and keeps groq blocked on switch-back.
        to_local = await http.put(
            "/api/settings/provider",
            json={"provider": "local", "litert_base_url": _LOCAL_URL, "base_url": _LOCAL_URL},
        )
        assert to_local.status_code == 200
        assert to_local.json()["groq_base_url"] == ""
        assert "decoy-secret" not in _read_raw_provider_config(db_path)
        assert "legacy.example" not in _read_raw_provider_config(db_path)

        warmup.reset_mock()
        re_enable = await http.put(
            "/api/settings/provider", json={"provider": "groq", "mode": "remote_planning"}
        )
        assert re_enable.status_code == 422
        assert re_enable.json()["detail"] == HOSTED_URL_ERROR
        assert repo.get_provider_config()["provider"] == "local"
        warmup.assert_not_called()

        # Explicit valid URL recovers cleanly.
        repaired = await http.put(
            "/api/settings/provider",
            json={"provider": "groq", "mode": "remote_planning", "groq_base_url": _CUSTOM_HOSTED},
        )
        assert repaired.status_code == 200
        assert repaired.json()["base_url"] == _CUSTOM_HOSTED
        assert repaired.json()["groq_base_url"] == _CUSTOM_HOSTED
        ok_health = (await http.get("/api/settings/llm/health")).json()
        assert ok_health["ok"] is True and ok_health["base_url"] == _CUSTOM_HOSTED


@pytest.mark.parametrize(
    "raw",
    ['{"base_url":', json.dumps(_BAD_CRED), json.dumps([_BAD_CRED])],
    ids=["truncated-json", "string", "array"],
)
async def test_unreadable_saved_configuration_does_not_reenable_first_run_defaults(
    isolated_settings, monkeypatch: pytest.MonkeyPatch, raw: str
) -> None:
    repo, db_path = isolated_settings
    monkeypatch.setenv("TTI_PROVIDER", "groq")
    monkeypatch.setenv("TTI_PROVIDER_MODE", "remote_planning")
    monkeypatch.setenv("LLM_BASE_URL", "https://environment.example/v1")
    assert repo.get_provider_config()["base_url"] == "https://environment.example/v1"
    with sqlite3.connect(db_path) as conn:
        conn.execute("INSERT INTO app_state(key,value) VALUES ('provider_config', ?)", (raw,))

    async with _asgi_client() as http:
        settings = await http.get("/api/settings")
        assert settings.json()["provider"]["base_url"] == ""
        assert settings.json()["provider"]["groq_base_url"] == ""
        assert "decoy-secret" not in settings.text
        health = await http.get("/api/settings/llm/health")
        assert health.json()["ok"] is False and health.json()["error"] == HOSTED_URL_ERROR
        retry = await http.put("/api/settings/provider", json={"provider": "groq"})
        assert retry.status_code == 422 and retry.json()["detail"] == HOSTED_URL_ERROR
        assert _read_raw_provider_config(db_path) == raw
        repaired = await http.put(
            "/api/settings/provider", json={"provider": "groq", "groq_base_url": _CUSTOM_HOSTED}
        )
        assert repaired.status_code == 200
        assert repo.get_provider_config()["base_url"] == _CUSTOM_HOSTED
        assert "decoy-secret" not in _read_raw_provider_config(db_path)


async def test_explicit_base_url_recovery_and_explicit_clear_scrub_legacy_bad_row(
    isolated_settings,
) -> None:
    _, db_path = isolated_settings
    _seed_raw_provider_config(
        db_path,
        {
            "provider": "groq",
            "mode": "local_only",
            "base_url": _BAD_CRED,
            "groq_base_url": _BAD_CRED,
        },
    )

    async with _asgi_client() as http:
        fixed = await http.put(
            "/api/settings/provider",
            json={"provider": "groq", "base_url": "https://direct.example.test/v1"},
        )
        assert fixed.status_code == 200
        assert fixed.json()["base_url"] == "https://direct.example.test/v1"
        assert fixed.json()["groq_base_url"] == ""
        assert "decoy-secret" not in _read_raw_provider_config(db_path)

        cleared = await http.put(
            "/api/settings/provider",
            json={"provider": "groq", "groq_base_url": ""},
        )
        assert cleared.status_code == 200
        assert cleared.json()["groq_base_url"] == DEFAULT_GROQ_BASE_URL
        assert cleared.json()["base_url"] == DEFAULT_GROQ_BASE_URL


async def test_malformed_env_alias_blocks_hosted_until_explicit_url(
    isolated_settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("TTI_PROVIDER", "groq")
    monkeypatch.setenv("LLM_BASE_URL", _BAD_CRED)
    monkeypatch.setenv("GROQ_BASE_URL", "https://secondary.example/v1")
    warmup = MagicMock()
    monkeypatch.setattr(provider_gateway, "get_gateway_for_config", warmup)

    async with _asgi_client() as http:
        settings_provider = (await http.get("/api/settings")).json()["provider"]
        health = (await http.get("/api/settings/llm/health")).json()
        assert settings_provider["base_url"] == ""
        assert settings_provider["groq_base_url"] == ""
        assert health["ok"] is False and health["error"] == HOSTED_URL_ERROR

        for payload in (
            {"provider": "groq", "mode": "remote_planning"},
            {"provider": "groq", "groq_base_url": ""},
        ):
            rejected = await http.put("/api/settings/provider", json=payload)
            assert rejected.status_code == 422
            assert rejected.json()["detail"] == HOSTED_URL_ERROR
        warmup.assert_not_called()

        local_res = await http.put("/api/settings/provider", json={"provider": "local"})
        assert local_res.status_code == 200 and local_res.json()["groq_base_url"] == ""

        explicit = await http.put(
            "/api/settings/provider",
            json={"provider": "groq", "groq_base_url": "https://explicit.example.test/v1"},
        )
        assert explicit.status_code == 200
        assert explicit.json()["base_url"] == "https://explicit.example.test/v1"


async def test_existing_local_settings_and_loopback_validation_preserved(isolated_settings) -> None:
    repo, _ = isolated_settings
    async with _asgi_client() as http:
        rejected = await http.put(
            "/api/settings/provider",
            json={"provider": "local", "base_url": "https://example.test/v1"},
        )
        assert rejected.status_code == 422
        assert rejected.json()["detail"] == LOOPBACK_URL_ERROR

        saved = await http.put(
            "/api/settings/provider",
            json={"provider": "local", "base_url": _LOCAL_URL, "model": "chosen"},
        )
        assert saved.status_code == 200
        assert saved.json()["base_url"] == _LOCAL_URL
        assert saved.json()["litert_base_url"] != _LOCAL_URL
        assert repo.get_provider_config()["base_url"] == _LOCAL_URL


@pytest.mark.parametrize(
    ("legacy_row", "expected_mode"),
    [
        pytest.param(
            {"provider": "groq", "mode": "local_only", "base_url": _BAD_CRED},
            "local_only",
            id="blocked-active-local-only",
        ),
        pytest.param(
            {"provider": "groq", "mode": "remote_planning", "groq_base_url": _BAD_CRED},
            "remote_planning",
            id="blocked-dedicated-only",
        ),
        pytest.param(
            {
                "provider": "groq",
                "mode": "remote_planning_and_narration",
                "base_url": _BAD_CRED,
                "groq_base_url": DEFAULT_GROQ_BASE_URL,
            },
            "remote_planning_and_narration",
            id="blocked-active-with-valid-alternate",
        ),
        pytest.param(
            {"provider": "groq", "mode": "remote_planning", "base_url": None},
            "remote_planning",
            id="blocked-null-active",
        ),
    ],
)
async def test_chat_settings_flags_blocked_hosted_endpoint_without_leaks_probes_or_extra_reads(
    isolated_settings,
    monkeypatch: pytest.MonkeyPatch,
    legacy_row: dict[str, object],
    expected_mode: str,
) -> None:
    _, db_path = isolated_settings
    _seed_raw_provider_config(db_path, legacy_row)
    raw_before = _read_raw_provider_config(db_path)

    read_calls = 0
    original_get_provider_config = AppStateRepository.get_provider_config

    def counting_get_provider_config(self: AppStateRepository, conn=None) -> dict[str, str]:
        nonlocal read_calls
        read_calls += 1
        return original_get_provider_config(self, conn=conn)

    def forbidden(*_args: object, **_kwargs: object) -> None:
        pytest.fail("chat settings must not run probes, gateway construction, or storage queries")

    monkeypatch.setattr(AppStateRepository, "get_provider_config", counting_get_provider_config)
    monkeypatch.setattr(settings_api, "_local_readiness", forbidden)
    monkeypatch.setattr(provider_gateway, "get_gateway_for_config", forbidden)
    monkeypatch.setattr(AppStateRepository, "cache_usage", forbidden)
    monkeypatch.setattr(AppStateRepository, "count_conversations", forbidden)
    monkeypatch.setattr(AppStateRepository, "saved_view_count", forbidden)
    monkeypatch.setattr(DiagnosticsRepository, "count", forbidden)

    async with _asgi_client() as http:
        res = await http.get("/api/settings?view=chat")

    assert res.status_code == 200
    body = res.json()
    assert set(body) == {"dataset", "provider", "quality"}
    assert body["provider"] == {
        "provider": "groq",
        "mode": expected_mode,
        "hosted_endpoint_blocked": True,
    }
    assert body["provider"]["hosted_endpoint_blocked"] is True
    assert "decoy-secret" not in res.text
    assert "legacy.example" not in res.text
    assert HOSTED_URL_ERROR not in res.text
    assert read_calls == 1
    assert _read_raw_provider_config(db_path) == raw_before


async def test_chat_settings_blocked_flag_env_aliases_unreadable_row_and_full_contract(
    isolated_settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    _, db_path = isolated_settings
    monkeypatch.setenv("TTI_PROVIDER", "groq")
    monkeypatch.setenv("TTI_PROVIDER_MODE", "remote_planning")
    monkeypatch.setenv("LLM_BASE_URL", _BAD_CRED)
    monkeypatch.setenv("GROQ_BASE_URL", "https://secondary.example/v1")

    async with _asgi_client() as http:
        chat_res = await http.get("/api/settings?view=chat")
        full_res = await http.get("/api/settings")

    assert chat_res.status_code == 200
    assert chat_res.json()["provider"] == {
        "provider": "groq",
        "mode": "remote_planning",
        "hosted_endpoint_blocked": True,
    }
    assert "decoy-secret" not in chat_res.text
    assert "legacy.example" not in chat_res.text
    assert "secondary.example" not in chat_res.text

    # Full settings keeps its existing masked contract without introducing the chat-only flag.
    full_provider = full_res.json()["provider"]
    assert full_provider["base_url"] == ""
    assert full_provider["groq_base_url"] == ""
    assert "hosted_endpoint_blocked" not in full_provider

    # Blank primary alias falls through to malformed secondary alias and stays blocked.
    monkeypatch.setenv("LLM_BASE_URL", "   ")
    monkeypatch.setenv("GROQ_BASE_URL", _BAD_CRED)
    async with _asgi_client() as http:
        secondary_blocked = await http.get("/api/settings?view=chat")
    assert secondary_blocked.json()["provider"] == {
        "provider": "groq",
        "mode": "remote_planning",
        "hosted_endpoint_blocked": True,
    }

    # Unreadable persisted JSON blocks active groq without mutating the row, but not local.
    monkeypatch.delenv("LLM_BASE_URL", raising=False)
    monkeypatch.delenv("GROQ_BASE_URL", raising=False)
    corrupt_raw = '{"base_url":'
    with sqlite3.connect(db_path) as conn:
        conn.execute(
            "INSERT INTO app_state(key, value) VALUES ('provider_config', ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (corrupt_raw,),
        )
    async with _asgi_client() as http:
        corrupt_groq = (await http.get("/api/settings?view=chat")).json()["provider"]
    assert corrupt_groq == {
        "provider": "groq",
        "mode": "remote_planning",
        "hosted_endpoint_blocked": True,
    }
    assert _read_raw_provider_config(db_path) == corrupt_raw

    monkeypatch.setenv("TTI_PROVIDER", "local")
    async with _asgi_client() as http:
        corrupt_local = (await http.get("/api/settings?view=chat")).json()["provider"]
    assert corrupt_local == {"provider": "local", "mode": "remote_planning"}
    assert "hosted_endpoint_blocked" not in corrupt_local
    assert _read_raw_provider_config(db_path) == corrupt_raw


async def test_chat_settings_omits_blocked_flag_for_valid_hosted_precedence_and_local(
    isolated_settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    _, db_path = isolated_settings

    # 1. Default local and default valid groq omit the flag.
    async with _asgi_client() as http:
        default_local = (await http.get("/api/settings?view=chat")).json()["provider"]
    assert default_local == {"provider": "local", "mode": "local_only"}
    assert "hosted_endpoint_blocked" not in default_local

    monkeypatch.setenv("TTI_PROVIDER", "groq")
    monkeypatch.setenv("TTI_PROVIDER_MODE", "remote_planning")
    async with _asgi_client() as http:
        default_groq = (await http.get("/api/settings?view=chat")).json()["provider"]
    assert default_groq == {"provider": "groq", "mode": "remote_planning"}
    assert "hosted_endpoint_blocked" not in default_groq

    # 2. Valid primary env URL overrides invalid inactive secondary alias.
    monkeypatch.setenv("LLM_BASE_URL", "https://primary.example.test/v1")
    monkeypatch.setenv("GROQ_BASE_URL", _BAD_CRED)
    async with _asgi_client() as http:
        primary_wins = await http.get("/api/settings?view=chat")
    assert primary_wins.json()["provider"] == {"provider": "groq", "mode": "remote_planning"}
    assert "hosted_endpoint_blocked" not in primary_wins.json()["provider"]
    assert "primary.example.test" not in primary_wins.text
    assert "decoy-secret" not in primary_wins.text

    # 3. Valid saved hosted URL overrides malformed env alias and invalid inactive groq_base_url.
    monkeypatch.setenv("LLM_BASE_URL", _BAD_CRED)
    monkeypatch.delenv("GROQ_BASE_URL", raising=False)
    for row in (
        {"provider": "groq", "mode": "remote_planning", "groq_base_url": _CUSTOM_HOSTED},
        {"provider": "groq", "mode": "remote_planning", "base_url": _CUSTOM_HOSTED},
        {
            "provider": "groq",
            "mode": "remote_planning",
            "base_url": _CUSTOM_HOSTED,
            "groq_base_url": _BAD_CRED,
        },
    ):
        _seed_raw_provider_config(db_path, row)
        async with _asgi_client() as http:
            res = await http.get("/api/settings?view=chat")
        assert res.json()["provider"] == {"provider": "groq", "mode": "remote_planning"}
        assert "hosted_endpoint_blocked" not in res.json()["provider"]
        assert "decoy-secret" not in res.text
        assert _CUSTOM_HOSTED not in res.text

    # 4. Blocked inactive hosted provider (or non-loopback local) never marks active local blocked.
    for row in (
        {"provider": "local", "mode": "remote_planning", "groq_base_url": _BAD_CRED},
        {"provider": "local", "mode": "local_only", "groq_base_url": ""},
        {"provider": "local", "mode": "local_only", "base_url": "https://example.test/v1"},
    ):
        _seed_raw_provider_config(db_path, row)
        async with _asgi_client() as http:
            res = await http.get("/api/settings?view=chat")
        assert res.json()["provider"] == {"provider": "local", "mode": row["mode"]}
        assert "hosted_endpoint_blocked" not in res.json()["provider"]
        assert "decoy-secret" not in res.text


async def test_chat_settings_blocked_local_fallback_reselect_rejection_and_repair(
    isolated_settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    _, db_path = isolated_settings
    _seed_raw_provider_config(
        db_path,
        {
            "provider": "groq",
            "mode": "remote_planning",
            "base_url": _BAD_CRED,
            "groq_model": "custom-groq-model",
            "litert_model": "custom-local-model",
            "litert_base_url": _LOCAL_URL,
        },
    )
    warmup = MagicMock()
    monkeypatch.setattr(provider_gateway, "get_gateway_for_config", warmup)

    async with _asgi_client() as http:
        blocked = await http.get("/api/settings?view=chat")
        assert blocked.json()["provider"] == {
            "provider": "groq",
            "mode": "remote_planning",
            "hosted_endpoint_blocked": True,
        }
        assert "decoy-secret" not in blocked.text
        assert "legacy.example" not in blocked.text

        # Minimal local switch (no groq_base_url) preserves unrelated values and keeps groq empty.
        to_local = await http.put("/api/settings/provider", json={"provider": "local"})
        assert to_local.status_code == 200
        local_body = to_local.json()
        assert local_body == {
            "provider": "local",
            "mode": "remote_planning",
            "model": "custom-local-model",
            "base_url": _LOCAL_URL,
            "groq_model": "custom-groq-model",
            "groq_base_url": "",
            "litert_model": "custom-local-model",
            "litert_base_url": _LOCAL_URL,
            "egress_categories": [],
        }
        raw_after_local = _read_raw_provider_config(db_path)
        for leaked in ("decoy-secret", "legacy.example"):
            assert leaked not in to_local.text + raw_after_local
        assert (await http.get("/api/settings?view=chat")).json()["provider"] == {
            "provider": "local",
            "mode": "remote_planning",
        }

        # Raw Groq re-selection without explicit repair returns 422 and keeps Local selected.
        warmup.reset_mock()
        denied = await http.put("/api/settings/provider", json={"provider": "groq"})
        assert denied.status_code == 422
        assert denied.json() == {"detail": HOSTED_URL_ERROR}
        assert "groq" not in denied.text.lower()
        assert "decoy-secret" not in denied.text
        assert _read_raw_provider_config(db_path) == raw_after_local
        warmup.assert_not_called()
        assert (await http.get("/api/settings?view=chat")).json()["provider"] == {
            "provider": "local",
            "mode": "remote_planning",
        }
        still_local = (await http.get("/api/settings")).json()["provider"]
        assert {key: still_local[key] for key in local_body} == local_body

        # Explicit safe groq_base_url repair clears the flag without losing preserved settings.
        repaired = await http.put(
            "/api/settings/provider",
            json={"provider": "groq", "groq_base_url": _CUSTOM_HOSTED},
        )
        assert repaired.status_code == 200
        repaired_body = repaired.json()
        assert len(repaired_body["egress_categories"]) == 1
        assert repaired_body == {
            "provider": "groq",
            "mode": "remote_planning",
            "model": "custom-groq-model",
            "base_url": _CUSTOM_HOSTED,
            "groq_model": "custom-groq-model",
            "groq_base_url": _CUSTOM_HOSTED,
            "litert_model": "custom-local-model",
            "litert_base_url": _LOCAL_URL,
            "egress_categories": repaired_body["egress_categories"],
        }
        repaired_chat = await http.get("/api/settings?view=chat")
        assert repaired_chat.json()["provider"] == {
            "provider": "groq",
            "mode": "remote_planning",
        }
        for leaked in (_CUSTOM_HOSTED, _LOCAL_URL, "custom-groq-model", "custom-local-model"):
            assert leaked not in repaired_chat.text


def test_chat_provider_fields_defensively_validates_unsanitized_hosted_url() -> None:
    # Even if called directly with an unsanitized config mapping, invalid hosted URLs are blocked.
    blocked = settings_api._chat_provider_fields(  # pyright: ignore[reportPrivateUsage]
        {"provider": "groq", "mode": "remote_planning", "base_url": _BAD_CRED}
    )
    assert blocked == {
        "provider": "groq",
        "mode": "remote_planning",
        "hosted_endpoint_blocked": True,
    }
    assert "decoy-secret" not in json.dumps(blocked)

    valid = settings_api._chat_provider_fields(  # pyright: ignore[reportPrivateUsage]
        {"provider": "groq", "mode": "remote_planning", "base_url": _CUSTOM_HOSTED}
    )
    assert valid == {"provider": "groq", "mode": "remote_planning"}
    assert "hosted_endpoint_blocked" not in valid


async def test_chat_settings_blocked_flag_aligns_with_disabled_startup_on_unreadable_config(
    isolated_settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo, db_path = isolated_settings
    monkeypatch.setenv("TTI_PROVIDER", "groq")
    monkeypatch.setenv("TTI_PROVIDER_MODE", "remote_planning")
    monkeypatch.setenv("LLM_API_KEY", "synthetic-decoy-key")

    corrupt_raw = '{"base_url":'
    with sqlite3.connect(db_path) as conn:
        conn.execute(
            "INSERT INTO app_state(key, value) VALUES ('provider_config', ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (corrupt_raw,),
        )

    factory = MagicMock(side_effect=AssertionError("blocked startup must not build hosted client"))
    monkeypatch.setattr(provider_gateway, "make_client", factory)
    try:
        provider_gateway.clear_gateway_cache()
        gateway = provider_gateway.make_provider_gateway()
        assert not gateway.permits("planning") and not gateway.permits("narration")
        factory.assert_not_called()

        async with _asgi_client() as http:
            chat_res = await http.get("/api/settings?view=chat")
        assert chat_res.status_code == 200
        assert chat_res.json()["provider"] == {
            "provider": "groq",
            "mode": "remote_planning",
            "hosted_endpoint_blocked": True,
        }
        assert "synthetic-decoy-key" not in chat_res.text

        # When the store itself fails to read, startup disables sharing and the chat lens agrees.
        monkeypatch.setattr(
            AppStateRepository,
            "get_provider_config",
            MagicMock(side_effect=OSError("synthetic read failure")),
        )
        disabled_groq = provider_gateway.resolve_provider_config(repo)
        assert settings_api._chat_provider_fields(disabled_groq) == {  # pyright: ignore[reportPrivateUsage]
            "provider": "groq",
            "mode": "local_only",
            "hosted_endpoint_blocked": True,
        }

        monkeypatch.setenv("TTI_PROVIDER", "local")
        disabled_local = provider_gateway.resolve_provider_config(repo)
        assert settings_api._chat_provider_fields(disabled_local) == {  # pyright: ignore[reportPrivateUsage]
            "provider": "local",
            "mode": "local_only",
        }
    finally:
        await provider_gateway.aclose_all_gateways()


@pytest.mark.parametrize("mode", ["remote_planning", "remote_planning_and_narration"])
async def test_settings_and_health_flag_active_remote_groq_missing_key_passively(
    isolated_settings, monkeypatch: pytest.MonkeyPatch, mode: str
) -> None:
    monkeypatch.setattr(llm_client, "_env_loaded", True)
    monkeypatch.setattr(llm_client, "_file_defaults", ({}, {}))
    monkeypatch.delenv("LLM_API_KEY", raising=False)
    monkeypatch.delenv("GROQ_API_KEY", raising=False)

    async with _asgi_client() as http:
        put_res = await http.put(
            "/api/settings/provider",
            json={"provider": "groq", "mode": mode, "groq_base_url": DEFAULT_GROQ_BASE_URL},
        )
        assert put_res.status_code == 200
        saved = put_res.json()
        assert saved["provider"] == "groq"
        assert saved["mode"] == mode
        assert saved["hosted_api_key_missing"] is True
        assert "hosted_endpoint_blocked" not in saved
        assert saved["egress_categories"]

        full_res = await http.get("/api/settings")
        assert full_res.status_code == 200
        full_provider = full_res.json()["provider"]
        assert full_provider["hosted_api_key_missing"] is True
        assert "hosted_endpoint_blocked" not in full_provider

        chat_res = await http.get("/api/settings?view=chat")
        assert chat_res.status_code == 200
        chat_provider = chat_res.json()["provider"]
        assert chat_provider == {"provider": "groq", "mode": mode}
        assert "hosted_api_key_missing" not in chat_provider
        assert "hosted_endpoint_blocked" not in chat_provider

        health_res = await http.get("/api/settings/llm/health")
        assert health_res.status_code == 200
        health = health_res.json()
        assert health["ok"] is False
        assert health["error"] == llm_client.GROQ_API_KEY_ERROR
        assert "api.groq.com" not in health["error"]

        # Placeholder and control-char env values stay missing.
        for bad_key in ("not-set", "NOT-SET", "   ", "bad\nkey"):
            monkeypatch.setenv("LLM_API_KEY", bad_key)
            assert (await http.get("/api/settings")).json()["provider"][
                "hosted_api_key_missing"
            ] is True
            bad_health = (await http.get("/api/settings/llm/health")).json()
            assert bad_health["ok"] is False
            assert bad_health["error"] == llm_client.GROQ_API_KEY_ERROR
            assert bad_key.strip() not in bad_health["error"] if bad_key.strip() else True

        # Configuring a usable key clears the indication and restores ok=True without restart.
        monkeypatch.setenv("LLM_API_KEY", "synthetic-groq-token")
        configured_settings = (await http.get("/api/settings")).json()["provider"]
        assert "hosted_api_key_missing" not in configured_settings
        assert "synthetic-groq-token" not in json.dumps(configured_settings)
        configured_health = (await http.get("/api/settings/llm/health")).json()
        assert configured_health["ok"] is True
        assert "error" not in configured_health
        assert "synthetic-groq-token" not in json.dumps(configured_health)

        # Removing the key immediately re-blocks without restart.
        monkeypatch.delenv("LLM_API_KEY", raising=False)
        assert (await http.get("/api/settings")).json()["provider"][
            "hosted_api_key_missing"
        ] is True
        assert (await http.get("/api/settings/llm/health")).json()["ok"] is False


async def test_settings_omits_missing_key_flag_for_local_disabled_custom_and_invalid(
    isolated_settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    _, db_path = isolated_settings
    monkeypatch.setattr(llm_client, "_env_loaded", True)
    monkeypatch.setattr(llm_client, "_file_defaults", ({}, {}))
    monkeypatch.delenv("LLM_API_KEY", raising=False)
    monkeypatch.delenv("GROQ_API_KEY", raising=False)

    async with _asgi_client() as http:
        # 1. Local provider (even with stale remote mode) never sets hosted_api_key_missing.
        local_put = await http.put(
            "/api/settings/provider",
            json={"provider": "local", "mode": "remote_planning"},
        )
        assert local_put.status_code == 200
        assert "hosted_api_key_missing" not in local_put.json()
        assert "hosted_api_key_missing" not in (await http.get("/api/settings")).json()["provider"]

        # 2. Groq in local_only mode (disabled) never sets hosted_api_key_missing; health ok=True.
        disabled_put = await http.put(
            "/api/settings/provider",
            json={
                "provider": "groq",
                "mode": "local_only",
                "groq_base_url": DEFAULT_GROQ_BASE_URL,
            },
        )
        assert disabled_put.status_code == 200
        assert "hosted_api_key_missing" not in disabled_put.json()
        assert "hosted_api_key_missing" not in (await http.get("/api/settings")).json()["provider"]
        disabled_health = (await http.get("/api/settings/llm/health")).json()
        assert disabled_health["ok"] is True
        assert "error" not in disabled_health

        # 3. Custom non-Groq hosted URL (keyless) never sets hosted_api_key_missing.
        custom_put = await http.put(
            "/api/settings/provider",
            json={
                "provider": "groq",
                "mode": "remote_planning",
                "groq_base_url": "https://api.groq.com.example/openai/v1",
            },
        )
        assert custom_put.status_code == 200
        assert "hosted_api_key_missing" not in custom_put.json()
        assert "hosted_api_key_missing" not in (await http.get("/api/settings")).json()["provider"]
        assert (await http.get("/api/settings/llm/health")).json()["ok"] is True

        # 4. Invalid hosted URL reports HOSTED_URL_ERROR and never conflates hosted_api_key_missing.
        _seed_raw_provider_config(
            db_path,
            {"provider": "groq", "mode": "remote_planning", "base_url": _BAD_CRED},
        )
        invalid_provider = (await http.get("/api/settings")).json()["provider"]
        assert invalid_provider["base_url"] == ""
        assert "hosted_api_key_missing" not in invalid_provider
        invalid_health = (await http.get("/api/settings/llm/health")).json()
        assert invalid_health["ok"] is False
        assert invalid_health["error"] == HOSTED_URL_ERROR

        # 5. Built-in Groq :443 variant with unscoped file key still reports missing key.
        monkeypatch.setattr(
            llm_client, "_file_defaults", ({"LLM_API_KEY": "default-scope-key"}, {})
        )
        port_put = await http.put(
            "/api/settings/provider",
            json={
                "provider": "groq",
                "mode": "remote_planning",
                "groq_base_url": "https://api.groq.com:443/openai/v1",
            },
        )
        assert port_put.status_code == 200
        assert port_put.json()["hosted_api_key_missing"] is True
        port_health = (await http.get("/api/settings/llm/health")).json()
        assert port_health["ok"] is False
        assert port_health["error"] == llm_client.GROQ_API_KEY_ERROR
        assert "443" not in str(port_health["error"])
