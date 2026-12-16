"""Contracts for bounded, local-first provider access."""

from __future__ import annotations

import asyncio
from typing import TYPE_CHECKING
from unittest.mock import AsyncMock, MagicMock, Mock

import pytest

from app.llm import provider_gateway as pg
from app.llm.client import DEFAULT_GROQ_BASE_URL, GROQ_API_KEY_ERROR
from app.llm.hosted_http import HOSTED_URL_ERROR
from app.llm.provider_gateway import (
    ProviderConfigurationError,
    ProviderGateway,
    ProviderUnavailableError,
    clear_gateway_cache,
    get_gateway_for_config,
    provider_mode_from_env,
)
from app.state import app_state

if TYPE_CHECKING:
    import openai


def _client(content: str = "planned") -> MagicMock:
    choice = MagicMock()
    choice.message.content = content
    response = MagicMock()
    response.choices = [choice]
    client = MagicMock()
    client.chat.completions.create = AsyncMock(return_value=response)
    client.close = AsyncMock()
    return client


def _sdk_client(gateway: ProviderGateway) -> openai.AsyncOpenAI:
    """Return the gateway's SDK client, failing clearly if it has none."""
    assert gateway.client is not None
    return gateway.client


async def test_local_only_mode_never_calls_provider() -> None:
    client = _client()
    gateway = ProviderGateway(client, mode="local_only", provider="groq")
    with pytest.raises(ProviderUnavailableError):
        await gateway.complete("planning", [{"role": "user", "content": "test"}])
    client.chat.completions.create.assert_not_awaited()


async def test_planning_mode_allows_planning_but_not_narration() -> None:
    client = _client()
    gateway = ProviderGateway(client, mode="remote_planning", provider="groq")
    assert await gateway.complete("planning", [{"role": "user", "content": "test"}]) == "planned"
    with pytest.raises(ProviderUnavailableError):
        await gateway.complete("narration", [{"role": "user", "content": "test"}])
    assert client.chat.completions.create.await_count == 1


async def test_gateway_retries_transient_failures_with_bounded_backoff() -> None:
    """A transient provider timeout is retried once without unbounded waiting."""
    client = _client()
    response = client.chat.completions.create.return_value
    client.chat.completions.create = AsyncMock(side_effect=[TimeoutError(), response])
    delays: list[float] = []

    async def record_sleep(delay: float) -> None:
        delays.append(delay)

    gateway = ProviderGateway(
        client,
        mode="remote_planning",
        provider="groq",
        max_retries=1,
        retry_backoff_seconds=0.1,
        sleep=record_sleep,
    )

    assert await gateway.complete("planning", [{"role": "user", "content": "test"}]) == "planned"
    assert client.chat.completions.create.await_count == 2
    assert delays == [0.1]


async def test_gateway_opens_circuit_after_repeated_transient_failures() -> None:
    """Repeated failures stop consuming provider calls until the reset window."""
    client = _client()
    client.chat.completions.create = AsyncMock(side_effect=TimeoutError())
    current_time = [0.0]
    gateway = ProviderGateway(
        client,
        mode="remote_planning",
        provider="groq",
        max_retries=0,
        circuit_failure_threshold=2,
        circuit_reset_seconds=10.0,
        clock=lambda: current_time[0],
    )

    with pytest.raises(ProviderUnavailableError):
        await gateway.complete("planning", [])
    with pytest.raises(ProviderUnavailableError):
        await gateway.complete("planning", [])
    calls_when_open = client.chat.completions.create.await_count
    with pytest.raises(ProviderUnavailableError):
        await gateway.complete("planning", [])
    assert client.chat.completions.create.await_count == calls_when_open

    current_time[0] = 11.0
    client.chat.completions.create.side_effect = None
    client.chat.completions.create.return_value = _client().chat.completions.create.return_value
    assert await gateway.complete("planning", []) == "planned"


async def test_gateway_closes_its_owned_client() -> None:
    client = _client()
    gateway = ProviderGateway(client)
    await gateway.aclose()
    client.close.assert_awaited_once()


async def test_local_provider_permits_both_stages_by_default(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """With no env set, the gateway is local and both stages stay on-device."""
    monkeypatch.delenv("TTI_PROVIDER", raising=False)
    monkeypatch.delenv("TTI_LLM_PROVIDER", raising=False)
    client = _client("answer")
    gateway = ProviderGateway(client)
    assert gateway.provider == "local"
    assert await gateway.complete("planning", [{"role": "user", "content": "test"}]) == "answer"
    assert await gateway.complete("narration", [{"role": "user", "content": "test"}]) == "answer"


def test_invalid_provider_mode_falls_back_to_local_only(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("TTI_PROVIDER_MODE", "unexpected")
    assert provider_mode_from_env() == "local_only"


async def test_local_provider_rejects_hosted_base_url_without_using_it() -> None:
    """A local flag cannot silently fall through to a hosted transport."""
    clear_gateway_cache()
    gateway = get_gateway_for_config(
        {
            "provider": "local",
            "mode": "local_only",
            "model": "gemma4-e2b",
            "base_url": "https://api.groq.com/openai/v1",
        }
    )

    with pytest.raises(ProviderConfigurationError):
        await gateway.complete("planning", [{"role": "user", "content": "test"}])

    assert str(_sdk_client(gateway).base_url).startswith("http://127.0.0.1:9/")
    await pg.aclose_all_gateways()


@pytest.fixture
async def isolated_gateways():
    await pg.aclose_all_gateways()
    yield
    await pg.aclose_all_gateways()


@pytest.mark.parametrize(
    "overrides,env_url",
    [
        ({"base_url": "", "groq_base_url": "https://saved.example/v1"}, "https://env.example"),
        ({"base_url": "https://user:secret@evil.example/v1?token=leak"}, ""),
        ({"base_url": None}, "https://env.example"),
        ({"groq_base_url": ""}, "https://env.example"),
        ({}, "ftp://bad-env.example/v1"),
    ],
)
async def test_invalid_explicit_hosted_url_disables_both_stages_before_client_creation(
    isolated_gateways, monkeypatch, overrides, env_url
) -> None:
    monkeypatch.setenv("LLM_API_KEY", "synthetic-hosted-key")
    monkeypatch.setenv("LLM_BASE_URL", env_url)
    forbid_hosted = Mock(side_effect=AssertionError("hosted client must not be built"))
    monkeypatch.setattr(pg, "make_client", forbid_hosted)
    gateway = get_gateway_for_config(
        {"provider": "groq", "mode": "remote_planning_and_narration", **overrides}
    )
    assert gateway.provider == "groq" and _sdk_client(gateway).api_key == "local"
    for stage in ("planning", "narration"):
        assert not gateway.permits(stage)
        with pytest.raises(ProviderConfigurationError) as error:
            await gateway.complete(stage, [{"role": "user", "content": "test"}])
        assert str(error.value) == HOSTED_URL_ERROR
    forbid_hosted.assert_not_called()
    assert all(key[-1] == "" for key in pg._gateway_cache)


async def test_invalid_settings_never_reuse_a_permitted_gateway(isolated_gateways, monkeypatch):
    monkeypatch.setenv("LLM_API_KEY", "synthetic-groq-key")
    config = {"provider": "groq", "mode": "remote_planning"}
    permitted = get_gateway_for_config(config)
    assert permitted.permits("planning")
    assert str(_sdk_client(permitted).base_url).rstrip("/") == DEFAULT_GROQ_BASE_URL

    blocked = get_gateway_for_config({**config, "base_url": ""})
    assert blocked is not permitted and not blocked.permits("planning")
    monkeypatch.setenv("LLM_BASE_URL", "ftp://bad.example/v1")
    assert get_gateway_for_config(config) is blocked
    assert "bad.example" not in str(pg._gateway_cache.keys())


async def test_hosted_gateway_prefers_saved_url_then_dedicated_url_then_env(
    isolated_gateways, monkeypatch
) -> None:
    config = {"provider": "groq", "mode": "remote_planning"}
    monkeypatch.setenv("LLM_BASE_URL", "ftp://bad-env.example/v1")
    saved = get_gateway_for_config(
        {
            **config,
            "base_url": "  https://saved.example/v1  ",
            "mode": "remote_planning_and_narration",
        }
    )
    assert str(_sdk_client(saved).base_url) == "https://saved.example/v1/"
    assert saved.permits("planning") and saved.permits("narration")
    dedicated = get_gateway_for_config({**config, "groq_base_url": "https://alias.example/v1"})
    assert str(_sdk_client(dedicated).base_url) == "https://alias.example/v1/"
    assert dedicated.permits("planning") and not dedicated.permits("narration")
    monkeypatch.setenv("LLM_BASE_URL", "https://env.example/v1")
    assert str(_sdk_client(get_gateway_for_config(config)).base_url) == "https://env.example/v1/"


async def test_stage_deadline_includes_wait_for_a_slot_without_blame_for_queueing():
    client = _client()
    gateway = ProviderGateway(
        client,
        provider="local",
        max_concurrency=1,
        timeout_seconds=0.03,
        circuit_failure_threshold=1,
    )
    async with gateway._semaphore, asyncio.timeout(1):
        with pytest.raises(ProviderUnavailableError, match="timed out"):
            await gateway.complete("planning", [])
    assert not gateway._circuit_is_open()
    assert gateway.active_calls == 0
    client.chat.completions.create.assert_not_awaited()
    assert await gateway.complete("planning", []) == "planned"


async def test_stage_deadline_expires_once_and_cancels_the_in_flight_call():
    client = _client()
    stopped = asyncio.Event()

    async def stall(**_):
        try:
            await asyncio.Event().wait()
        finally:
            stopped.set()

    client.chat.completions.create = AsyncMock(side_effect=stall)
    gateway = ProviderGateway(
        client,
        provider="local",
        max_concurrency=1,
        timeout_seconds=0.03,
        max_retries=2,
        retry_backoff_seconds=0.001,
        circuit_failure_threshold=2,
    )
    with pytest.raises(ProviderUnavailableError, match="timed out"):
        await gateway.complete("narration", [])
    assert stopped.is_set() and gateway.active_calls == 0
    client.chat.completions.create.assert_awaited_once()
    assert not gateway._circuit_is_open()
    with pytest.raises(ProviderUnavailableError, match="timed out"):
        await gateway.complete("narration", [])
    assert gateway._circuit_is_open()
    assert client.chat.completions.create.await_count == 2


async def test_stage_deadline_includes_backoff_without_a_second_circuit_failure():
    sleeping = asyncio.Event()

    async def blocked_sleep(_):
        sleeping.set()
        await asyncio.Event().wait()

    client = _client()
    client.chat.completions.create = AsyncMock(side_effect=TimeoutError())
    gateway = ProviderGateway(
        client,
        provider="groq",
        mode="remote_planning",
        max_concurrency=1,
        timeout_seconds=0.03,
        max_retries=1,
        retry_backoff_seconds=0.001,
        sleep=blocked_sleep,
        circuit_failure_threshold=2,
    )
    async with asyncio.timeout(1):
        with pytest.raises(ProviderUnavailableError, match="timed out"):
            await gateway.complete("planning", [])
    assert sleeping.is_set() and not gateway._circuit_is_open()
    client.chat.completions.create.assert_awaited_once()
    assert gateway.active_calls == 0
    client.chat.completions.create.side_effect = None
    client.chat.completions.create.return_value = _client().chat.completions.create.return_value
    assert await gateway.complete("planning", []) == "planned"


async def test_waiting_call_rechecks_circuit_after_acquiring_a_slot():
    client = _client()
    gateway = ProviderGateway(
        client, provider="local", max_concurrency=1, circuit_failure_threshold=1
    )
    async with gateway._semaphore:
        queued = asyncio.create_task(gateway.complete("planning", []))
        await asyncio.sleep(0)
        assert gateway.active_calls == 1
        gateway._record_failure()
    with pytest.raises(ProviderUnavailableError, match="circuit is open"):
        await queued
    client.chat.completions.create.assert_not_awaited()
    assert gateway.active_calls == 0


@pytest.mark.parametrize("provider", ["local", "groq"])
async def test_caller_cancellation_and_client_eviction_drain_one_request(provider):
    client = _client()
    started = asyncio.Event()

    async def stall(**_):
        started.set()
        await asyncio.Event().wait()

    client.chat.completions.create = AsyncMock(side_effect=stall)
    gateway = ProviderGateway(
        client,
        provider=provider,
        mode="remote_planning",
        timeout_seconds=5,
        circuit_failure_threshold=1,
    )
    request = asyncio.create_task(gateway.complete("planning", []))
    await asyncio.wait_for(started.wait(), timeout=1)
    try:
        await gateway.aclose()
        client.close.assert_not_called()
    finally:
        request.cancel()
        with pytest.raises(asyncio.CancelledError):
            await request
    client.close.assert_awaited_once()
    assert gateway.active_calls == 0 and not gateway._circuit_is_open()
    client.chat.completions.create.assert_awaited_once()


@pytest.mark.parametrize("raw", ["inf", "NaN", "-inf", "1e309"])
def test_nonfinite_provider_intervals_use_finite_defaults(monkeypatch, raw):
    from app.llm import litert, timeouts

    for variable in (
        "TTI_PROVIDER_TIMEOUT_SECONDS",
        "TTI_PROVIDER_RETRY_BACKOFF_SECONDS",
        "TTI_PROVIDER_CIRCUIT_RESET_SECONDS",
        "TTI_LOCAL_AUTOSTART_TIMEOUT_SECONDS",
    ):
        monkeypatch.setenv(variable, raw)
        assert timeouts.positive_seconds_from_env(variable, 15) == 15
    assert timeouts.provider_timeout_seconds() == 15.0
    assert litert.autostart_timeout_seconds() == 3.0


@pytest.mark.parametrize("failure", ["migrate", "get_provider_config", "_provider_defaults"])
async def test_startup_does_not_authorize_hosted_fallback_on_config_failure(
    isolated_gateways, monkeypatch, failure
) -> None:
    monkeypatch.setenv("TTI_PROVIDER", "groq")
    monkeypatch.setenv("TTI_PROVIDER_MODE", "remote_planning")
    monkeypatch.setenv("LLM_BASE_URL", "https://process.example/v1")
    monkeypatch.setenv("LLM_API_KEY", "synthetic-export")
    first_run = pg.make_provider_gateway()
    assert first_run.permits("planning")
    assert str(_sdk_client(first_run).base_url) == "https://process.example/v1/"

    target = app_state if failure == "_provider_defaults" else app_state.AppStateRepository
    monkeypatch.setattr(target, failure, Mock(side_effect=OSError("synthetic read failure")))
    factory = Mock(side_effect=AssertionError("cannot use a hosted key after a settings error"))
    monkeypatch.setattr(pg, "make_client", factory)
    gateway = pg.make_provider_gateway()
    assert gateway is not first_run
    assert not gateway.permits("planning") and not gateway.permits("narration")
    with pytest.raises(ProviderConfigurationError):
        await gateway.complete("planning", [])
    if failure == "_provider_defaults":
        assert pg.resolve_provider_config()["base_url"] == ""
    elif failure == "get_provider_config":
        assert pg.resolve_provider_config(app_state.AppStateRepository())["base_url"] == ""
    factory.assert_not_called()


@pytest.mark.parametrize(
    "config",
    [
        {"provider": "local", "mode": "local_only", "base_url": "http://127.0.0.1:9379/v1"},
        {
            "provider": "groq",
            "mode": "remote_planning",
            "base_url": "https://selected.example/v1",
        },
    ],
)
async def test_missing_optional_sdk_raises_provider_unavailable_without_caching(
    isolated_gateways, monkeypatch, config
) -> None:
    """Missing optional openai SDK maps to sanitized ProviderUnavailableError cleanly."""
    import sys

    from app.llm import client as cm

    monkeypatch.delitem(cm.__dict__, "_HostedAsyncOpenAI", raising=False)
    monkeypatch.delitem(pg.__dict__, "_LocalAsyncOpenAI", raising=False)
    monkeypatch.setitem(sys.modules, "openai", None)
    monkeypatch.delitem(sys.modules, "app.llm._sdk_clients", raising=False)
    with pytest.raises(ProviderUnavailableError, match="unavailable"):
        get_gateway_for_config(config)
    assert pg._gateway_cache == {}


@pytest.mark.parametrize(
    ("config", "stage", "env_key", "expected"),
    [
        (
            {
                "provider": "local",
                "mode": "local_only",
                "model": "m1",
                "base_url": "http://127.0.0.1:9379/v1",
            },
            "planning",
            None,
            (True, "m1"),
        ),
        (
            {
                "provider": "local",
                "mode": "local_only",
                "model": "m1",
                "base_url": "https://evil.example/v1",
            },
            "planning",
            None,
            (False, "m1"),
        ),
        (
            {
                "provider": "groq",
                "mode": "local_only",
                "model": "m2",
                "base_url": "https://api.groq.com/openai/v1",
            },
            "planning",
            None,
            (False, "m2"),
        ),
        (
            {
                "provider": "groq",
                "mode": "remote_planning",
                "model": "m2",
                "base_url": "https://api.groq.com/openai/v1",
            },
            "planning",
            None,
            (False, "m2"),
        ),
        (
            {
                "provider": "groq",
                "mode": "remote_planning",
                "model": "m2",
                "base_url": "https://api.groq.com/openai/v1",
            },
            "planning",
            "synthetic-groq-key",
            (True, "m2"),
        ),
        (
            {
                "provider": "groq",
                "mode": "remote_planning",
                "model": "m2",
                "base_url": "https://api.groq.com/openai/v1",
            },
            "narration",
            "synthetic-groq-key",
            (False, "m2"),
        ),
        (
            {
                "provider": "groq",
                "mode": "remote_planning",
                "model": "m2",
                "base_url": "https://custom.example/v1",
            },
            "planning",
            None,
            (True, "m2"),
        ),
        (
            {
                "provider": "groq",
                "mode": "remote_planning_and_narration",
                "model": "m2",
                "base_url": "",
            },
            "planning",
            None,
            (False, "m2"),
        ),
    ],
)
async def test_config_permits_stage_matches_gateway_policy(
    isolated_gateways, monkeypatch, config, stage, env_key, expected
) -> None:
    """Normalized selection helper matches ProviderGateway.permits and model."""
    if env_key is not None:
        monkeypatch.setenv("LLM_API_KEY", env_key)
    result = pg.config_permits_stage(config, stage)
    gateway = get_gateway_for_config(config)
    assert result == expected == (gateway.permits(stage), gateway.model)


async def test_missing_groq_key_blocks_before_sdk_and_handles_in_process_lifecycle(
    isolated_gateways, monkeypatch
) -> None:
    config = {
        "provider": "groq",
        "mode": "remote_planning_and_narration",
        "model": "llama-3.3-70b-versatile",
        "base_url": DEFAULT_GROQ_BASE_URL,
    }
    forbid_client = Mock(side_effect=AssertionError("hosted client must not be constructed"))
    monkeypatch.setattr(pg, "make_client", forbid_client)

    # 1. Absent key: blocked without caching or constructing SDK client.
    assert pg.config_permits_stage(config, "planning") == (False, config["model"])
    assert pg.config_permits_stage(config, "narration") == (False, config["model"])
    blocked_first = get_gateway_for_config(config)
    assert blocked_first.client is None
    assert not blocked_first.permits("planning")
    assert not blocked_first.permits("narration")
    for stage in ("planning", "narration"):
        with pytest.raises(ProviderConfigurationError, match=GROQ_API_KEY_ERROR):
            await blocked_first.complete(stage, [{"role": "user", "content": "test"}])
    assert pg._gateway_cache == {}
    forbid_client.assert_not_called()

    # 2. Key configured in-process with identical saved prefs: permits and caches.
    monkeypatch.undo()
    monkeypatch.setenv("LLM_API_KEY", "synthetic-live-key")
    assert pg.config_permits_stage(config, "planning") == (True, config["model"])
    ready = get_gateway_for_config(config)
    assert ready is not blocked_first
    assert ready.permits("planning") and ready.permits("narration")
    assert ready.client is not None and ready.client.api_key == "synthetic-live-key"
    assert get_gateway_for_config(config) is ready
    assert "synthetic-live-key" not in str(list(pg._gateway_cache.keys()))

    # 3. Key removed (or replaced with placeholder 'not-set'): evicts stale gateway immediately.
    monkeypatch.setenv("LLM_API_KEY", "NOT-SET")
    assert pg.config_permits_stage(config, "planning") == (False, config["model"])
    blocked_after_removal = get_gateway_for_config(config)
    assert blocked_after_removal is not ready
    assert blocked_after_removal.client is None
    assert not blocked_after_removal.permits("planning")
    assert not blocked_after_removal.permits("narration")
    assert pg._gateway_cache == {}

    # 4. Re-enabled with a new key: builds fresh credentialed gateway.
    monkeypatch.setenv("LLM_API_KEY", "synthetic-reenabled-key")
    assert pg.config_permits_stage(config, "narration") == (True, config["model"])
    reenabled = get_gateway_for_config(config)
    assert reenabled is not ready and reenabled is not blocked_after_removal
    assert reenabled.permits("planning") and reenabled.permits("narration")
    assert reenabled.client is not None and reenabled.client.api_key == "synthetic-reenabled-key"


async def test_mode_and_url_precede_groq_key_check_in_gateway(
    isolated_gateways, monkeypatch
) -> None:
    forbid_client = Mock(side_effect=AssertionError("hosted client must not be constructed"))
    monkeypatch.setattr(pg, "make_client", forbid_client)

    local_only_gw = get_gateway_for_config(
        {"provider": "groq", "mode": "local_only", "base_url": DEFAULT_GROQ_BASE_URL}
    )
    assert local_only_gw.client is None
    with pytest.raises(ProviderUnavailableError, match="Remote provider is disabled") as exc_info:
        await local_only_gw.complete("planning", [])
    assert not isinstance(exc_info.value, ProviderConfigurationError)

    planning_only_gw = get_gateway_for_config(
        {"provider": "groq", "mode": "remote_planning", "base_url": DEFAULT_GROQ_BASE_URL}
    )
    with pytest.raises(ProviderConfigurationError, match=GROQ_API_KEY_ERROR):
        await planning_only_gw.complete("planning", [])
    with pytest.raises(ProviderUnavailableError, match="Remote provider is disabled") as exc_narr:
        await planning_only_gw.complete("narration", [])
    assert not isinstance(exc_narr.value, ProviderConfigurationError)
    forbid_client.assert_not_called()
