"""Exercise the installed LiteRT clients with in-memory HTTP responses."""

from __future__ import annotations

import asyncio
from typing import TYPE_CHECKING

import httpx
import pytest

from app.llm import litert, provider_gateway
from app.llm.provider_gateway import (
    ProviderConfigurationError,
    ProviderGateway,
    ProviderUnavailableError,
    aclose_all_gateways,
    get_gateway_for_config,
    is_loopback_url,
)

if TYPE_CHECKING:
    import openai

MODEL = "synthetic"
BASE = "http://127.0.0.1:9379/v1"


@pytest.fixture(autouse=True)
async def _isolated_clients(monkeypatch):
    await aclose_all_gateways()
    monkeypatch.setattr(litert, "resolve_litert_binary", lambda: None)
    monkeypatch.setattr(
        litert, "_build_serve_command", lambda **kw: pytest.fail("unexpected spawn")
    )
    yield
    await aclose_all_gateways()


def _capture(monkeypatch, status=200, location="/unused"):
    """Keep the real proxy selection, header construction and redirect handling."""
    requests = []

    def reply(_transport, request):
        requests.append(request)
        body = (
            {"data": [{"id": MODEL}]}
            if request.method == "GET"
            else {"choices": [{"message": {"role": "assistant", "content": "synthetic reply"}}]}
        )
        if request.url.path == "/unused":
            return httpx.Response(200, json=body)
        return httpx.Response(status, headers={"Location": location}, json=body)

    async def async_reply(transport, request):
        return reply(transport, request)

    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", reply)
    monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", async_reply)
    return requests


def _gateway(url):
    return get_gateway_for_config({"provider": "local", "model": MODEL, "base_url": url})


def _sdk_client(gateway: ProviderGateway) -> openai.AsyncOpenAI:
    """Return the gateway's SDK client, failing clearly if it has none."""
    assert gateway.client is not None
    return gateway.client


@pytest.mark.parametrize(
    "base_url",
    [
        BASE,
        "https://localhost/custom/prefix/v1/",
        "http://127.0.0.2:65535/model%20path/@test",
        "http://[::1]:8080/local/v1",
        "https://[0:0:0:0:0:0:0:1]",
    ],
)
async def test_local_clients_ignore_proxy_and_hosted_credentials(monkeypatch, base_url):
    # An unsupported proxy scheme would fail client construction if trust_env were enabled.
    monkeypatch.setenv("no_proxy", "")
    for key in ("http_proxy", "https_proxy", "all_proxy"):
        monkeypatch.setenv(key, "decoy://unused.invalid")
    for key in ("OPENAI_API_KEY", "OPENAI_ORG_ID", "OPENAI_PROJECT_ID"):
        monkeypatch.setenv(key, "decoy")
    monkeypatch.setenv("OPENAI_CUSTOM_HEADERS", "Authorization: decoy\nX-Hosted: decoy")
    requests = _capture(monkeypatch)
    assert litert.health(base_url=base_url, model=MODEL)["ok"]
    gateway = _gateway(base_url)
    assert await gateway.complete("planning", [{"role": "user", "content": "ping"}]) == (
        "synthetic reply"
    )
    prefix = base_url.rstrip("/")
    assert [(r.method, str(r.url)) for r in requests] == [
        ("GET", f"{prefix}/models"),
        ("POST", f"{prefix}/chat/completions"),
    ]
    assert all("decoy" not in " ".join(r.headers.values()) for r in requests)
    await aclose_all_gateways()
    assert _sdk_client(gateway).is_closed()


@pytest.mark.parametrize(
    "status,location",
    [(307, "https://unused.invalid/unused"), (302, "/unused"), (308, "http://[bad]/unused")],
)
async def test_redirect_cannot_claim_readiness_or_replay_chat(monkeypatch, status, location):
    requests = _capture(monkeypatch, status, location)
    result = litert.start(base_url=BASE, model=MODEL)
    health = result["health"]
    assert not result["started"] and isinstance(health, dict) and not health["ok"]
    with pytest.raises(ProviderUnavailableError):
        await _gateway(BASE).complete("narration", [{"role": "user", "content": "ping"}])
    assert [str(r.url) for r in requests] == [f"{BASE}/models", f"{BASE}/chat/completions"]


@pytest.mark.parametrize(
    "url",
    [
        "http://localhost:bad/v1",
        "http://localhost:65536",
        "http://localhost:0",
        "http://localhost:9_379",
        "http://localhost:+80",
        "http://localhost:",
        "http://[::1",
        "http://[::1]90/v1",
        "http://[::1%lo0]/v1",
        "http://@localhost/v1",
        "http://user:decoy@127.0.0.1:9379/v1",
        "http://unused.invalid\\@localhost/v1",
        "http://local\thost/v1",
        "http://localhost/v1?key=decoy",
        "http://localhost/v1#decoy",
        "http://localhost/v1?",
        "http://localhost/v1#",
        pytest.param("http://localhost/" + "あ" * 7400, id="oversize-encoded-path"),
        "http://localhost.invalid:9379",
        "http://0.0.0.0",
        "http://[::]",
        "ftp://localhost",
    ],
)
async def test_invalid_local_url_blocks_probe_start_and_chat(monkeypatch, url):
    requests = _capture(monkeypatch)
    monkeypatch.setenv("TTI_LOCAL_AUTOSTART", "1")
    assert not is_loopback_url(url)
    probe = litert.health(base_url=url)
    startup = litert.ensure_running(base_url=url)
    assert not probe["ok"] and not probe["endpoint_reachable"]
    assert not startup["started"]
    gateway = _gateway(url)
    with pytest.raises(ProviderConfigurationError) as error:
        await gateway.complete("planning", [])
    assert "decoy" not in str((probe, startup, error.value, _sdk_client(gateway).base_url))
    assert requests == []


async def test_eviction_closes_local_client_only_after_its_request_finishes(monkeypatch):
    monkeypatch.setattr(provider_gateway, "_GATEWAY_CACHE_MAX", 1)
    first = _gateway(BASE)
    closed_during_request = []

    async def respond(_transport, _request):
        # Settings warms a changed gateway on a worker while chat is awaiting a reply.
        await asyncio.to_thread(_gateway, f"{BASE}/other")
        closed_during_request.append(_sdk_client(first).is_closed())
        return httpx.Response(200, json={"choices": [{"message": {"content": "ok"}}]})

    monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", respond)
    assert await first.complete("planning", []) == "ok"
    assert closed_during_request == [False]
    assert _sdk_client(first).is_closed()


async def test_shutdown_waits_for_evicted_and_cached_clients(monkeypatch):
    monkeypatch.setattr(provider_gateway, "_GATEWAY_CACHE_MAX", 1)
    evicted, current = _gateway(BASE), _gateway(f"{BASE}/other")
    await aclose_all_gateways()
    assert _sdk_client(evicted).is_closed() and _sdk_client(current).is_closed()
