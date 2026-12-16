"""In-process transport isolation tests for the real hosted AsyncOpenAI client."""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

import httpx
import openai
import pytest

from app.llm import client as client_mod
from app.llm.local_http import discard_async_redirect
from app.llm.provider_gateway import ProviderGateway, ProviderUnavailableError

SYNTHETIC_MODEL = "synthetic-hosted-model"
SYNTHETIC_KEY = "synthetic-hosted-token"
SYNTHETIC_BASE = "https://hosted.example/openai/v1"


@pytest.fixture(autouse=True)
def _bypass_project_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(client_mod, "_env_loaded", True)
    monkeypatch.setattr(client_mod, "_file_defaults", None)
    monkeypatch.setattr(
        client_mod,
        "_load_repo_env_defaults",
        lambda: pytest.fail("project .env reads must stay bypassed"),
    )


def _chat_completion_payload(content: str = "synthetic reply") -> dict[str, Any]:
    return {
        "id": "chatcmpl-synthetic",
        "object": "chat.completion",
        "created": 1700000000,
        "model": SYNTHETIC_MODEL,
        "choices": [
            {
                "index": 0,
                "message": {"role": "assistant", "content": content},
                "finish_reason": "stop",
            }
        ],
    }


async def _attach_mock_transport(
    sdk_client: openai.AsyncOpenAI,
    handler: Callable[[httpx.Request], httpx.Response],
) -> None:
    """Swap only the default transport after real client construction completes."""
    http_client = sdk_client._client
    assert isinstance(http_client, httpx.AsyncClient)
    original_transport = http_client._transport
    http_client._transport = httpx.MockTransport(handler)
    await original_transport.aclose()


def _set_ambient_openai_and_proxy_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("no_proxy", "")
    for key in ("http_proxy", "https_proxy", "all_proxy"):
        monkeypatch.setenv(key, "decoy://proxy.example:8080")
    for key in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"):
        monkeypatch.setenv(key, "http://proxy.example:8080")
    monkeypatch.setenv("SSL_CERT_FILE", "/nonexistent/decoy-ca.example.pem")
    monkeypatch.setenv("SSL_CERT_DIR", "/nonexistent/decoy-certs.example")
    monkeypatch.setenv("OPENAI_API_KEY", "ambient-openai-key-decoy")
    monkeypatch.setenv("OPENAI_ADMIN_KEY", "ambient-admin-key-decoy")
    monkeypatch.setenv("OPENAI_ORG_ID", "ambient-org-decoy")
    monkeypatch.setenv("OPENAI_PROJECT_ID", "ambient-project-decoy")
    monkeypatch.setenv("OPENAI_WEBHOOK_SECRET", "ambient-webhook-decoy")
    monkeypatch.setenv("OPENAI_BASE_URL", "https://ambient-openai.example/v1")
    monkeypatch.setenv(
        "OPENAI_CUSTOM_HEADERS",
        "Authorization: Bearer ambient-header-decoy\n"
        "X-Ambient-Header: ambient-value-decoy\n"
        "OpenAI-Organization: ambient-hdr-org-decoy\n"
        "OpenAI-Project: ambient-hdr-proj-decoy",
    )


@pytest.mark.parametrize(
    "base_url",
    [
        SYNTHETIC_BASE,
        f"{SYNTHETIC_BASE}/",
        "https://gateway.example:8443/custom/prefix/v2",
    ],
)
async def test_hosted_client_suppresses_ambient_env_and_preserves_explicit_request(
    monkeypatch: pytest.MonkeyPatch,
    base_url: str,
) -> None:
    _set_ambient_openai_and_proxy_env(monkeypatch)
    monkeypatch.setenv("TTI_PROVIDER_TIMEOUT_SECONDS", "9.5")

    captured: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        captured.append(request)
        return httpx.Response(200, json=_chat_completion_payload())

    sdk_client = client_mod.make_client(base_url=base_url, api_key=SYNTHETIC_KEY)
    try:
        assert isinstance(sdk_client, openai.AsyncOpenAI)
        assert isinstance(sdk_client._client, httpx.AsyncClient)
        assert sdk_client._client._trust_env is False
        assert sdk_client._client._mounts == {}
        assert sdk_client._client.follow_redirects is False
        assert discard_async_redirect in sdk_client._client.event_hooks["response"]
        assert sdk_client.max_retries == 0
        expected_timeout = httpx.Timeout(9.5, connect=5.0, pool=5.0)
        assert sdk_client.timeout == expected_timeout
        assert sdk_client._client.timeout == expected_timeout
        assert sdk_client.api_key == SYNTHETIC_KEY
        assert sdk_client.admin_api_key is None
        assert sdk_client.organization is None
        assert sdk_client.project is None
        assert sdk_client.webhook_secret is None
        assert sdk_client._custom_headers == {}

        await _attach_mock_transport(sdk_client, handler)
        completion = await sdk_client.chat.completions.create(
            model=SYNTHETIC_MODEL,
            messages=[{"role": "user", "content": "ping"}],
        )
        assert completion.choices[0].message.content == "synthetic reply"
    finally:
        await sdk_client.close()

    assert sdk_client.is_closed()
    assert len(captured) == 1
    req = captured[0]
    assert req.method == "POST"
    assert str(req.url) == f"{base_url.rstrip('/')}/chat/completions"
    assert req.headers["authorization"] == f"Bearer {SYNTHETIC_KEY}"
    assert "openai-organization" not in req.headers
    assert "openai-project" not in req.headers
    assert "x-ambient-header" not in req.headers
    assert all("decoy" not in val.lower() for val in req.headers.values())
    assert req.headers["x-stainless-retry-count"] == "0"
    assert req.headers["x-stainless-read-timeout"] == "9.5"
    assert req.extensions["timeout"] == {
        "connect": 5.0,
        "read": 9.5,
        "write": 9.5,
        "pool": 5.0,
    }


async def test_hosted_client_ignores_valid_proxy_env_mounts(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("no_proxy", "")
    for key in ("http_proxy", "https_proxy", "all_proxy", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"):
        monkeypatch.setenv(key, "http://proxy.example:8080")

    captured: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        captured.append(request)
        return httpx.Response(200, json=_chat_completion_payload("direct reply"))

    sdk_client = client_mod.make_client(base_url=SYNTHETIC_BASE, api_key=SYNTHETIC_KEY)
    try:
        assert sdk_client._client._trust_env is False
        assert sdk_client._client._mounts == {}
        await _attach_mock_transport(sdk_client, handler)
        completion = await sdk_client.chat.completions.create(
            model=SYNTHETIC_MODEL,
            messages=[{"role": "user", "content": "direct"}],
        )
        assert completion.choices[0].message.content == "direct reply"
    finally:
        await sdk_client.close()

    assert [str(req.url) for req in captured] == [f"{SYNTHETIC_BASE}/chat/completions"]


@pytest.mark.parametrize(
    ("status", "location"),
    [
        (301, "https://redirect.example/openai/v1/chat/completions"),
        (302, "/other/v1/chat/completions"),
        (303, "https://redirect.example/elsewhere"),
        (307, "https://redirect.example/openai/v1/chat/completions"),
        (308, "https://redirect.example/openai/v1/chat/completions"),
        (307, "http://[bad]/next"),
        (308, "http://[bad]/next"),
    ],
)
async def test_hosted_client_blocks_redirects_and_discards_location_before_building_redirect(
    monkeypatch: pytest.MonkeyPatch,
    status: int,
    location: str,
) -> None:
    redirect_builds: list[str] = []
    original_build_redirect = httpx.AsyncClient._build_redirect_request

    def _spy_build_redirect(
        self: httpx.AsyncClient, request: httpx.Request, response: httpx.Response
    ) -> httpx.Request:
        redirect_builds.append(str(request.url))
        return original_build_redirect(self, request, response)

    monkeypatch.setattr(httpx.AsyncClient, "_build_redirect_request", _spy_build_redirect)

    captured: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        captured.append(request)
        return httpx.Response(
            status,
            headers={"Location": location},
            json={"error": {"message": "redirected"}},
        )

    sdk_client = client_mod.make_client(base_url=SYNTHETIC_BASE, api_key=SYNTHETIC_KEY)
    try:
        await _attach_mock_transport(sdk_client, handler)
        with pytest.raises(openai.APIStatusError) as exc_info:
            await sdk_client.chat.completions.create(
                model=SYNTHETIC_MODEL,
                messages=[{"role": "user", "content": "ping"}],
            )
        assert exc_info.value.status_code == status
        assert exc_info.value.response.next_request is None
        assert "location" not in exc_info.value.response.headers
    finally:
        await sdk_client.close()

    assert redirect_builds == []
    assert [(req.method, str(req.url)) for req in captured] == [
        ("POST", f"{SYNTHETIC_BASE}/chat/completions")
    ]


@pytest.mark.parametrize(
    ("status", "location"),
    [
        (307, "https://redirect.example/openai/v1/chat/completions"),
        (308, "http://[bad]/next"),
    ],
)
async def test_gateway_does_not_retry_hosted_redirects(
    status: int,
    location: str,
) -> None:
    captured: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        captured.append(request)
        return httpx.Response(
            status,
            headers={"Location": location},
            json={"error": {"message": "redirected"}},
        )

    sdk_client = client_mod.make_client(base_url=SYNTHETIC_BASE, api_key=SYNTHETIC_KEY)
    gateway = ProviderGateway(
        sdk_client,
        mode="remote_planning_and_narration",
        provider="groq",
        model=SYNTHETIC_MODEL,
        max_retries=2,
        retry_backoff_seconds=0.0,
    )
    try:
        await _attach_mock_transport(sdk_client, handler)
        with pytest.raises(ProviderUnavailableError):
            await gateway.complete("narration", [{"role": "user", "content": "ping"}])
    finally:
        await gateway.aclose()

    assert [str(req.url) for req in captured] == [f"{SYNTHETIC_BASE}/chat/completions"]


@pytest.mark.parametrize(
    ("outcome", "expected_error"),
    [
        (429, openai.RateLimitError),
        (500, openai.InternalServerError),
        (503, openai.InternalServerError),
        (httpx.ReadTimeout("synthetic timeout"), openai.APITimeoutError),
        (httpx.ConnectError("synthetic connect error"), openai.APIConnectionError),
    ],
)
async def test_hosted_client_never_performs_sdk_retries(
    outcome: int | Exception,
    expected_error: type[Exception],
) -> None:
    captured: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        captured.append(request)
        if isinstance(outcome, Exception):
            raise outcome
        return httpx.Response(outcome, json={"error": {"message": "transient"}})

    sdk_client = client_mod.make_client(base_url=SYNTHETIC_BASE, api_key=SYNTHETIC_KEY)
    try:
        await _attach_mock_transport(sdk_client, handler)
        with pytest.raises(expected_error):
            await sdk_client.chat.completions.create(
                model=SYNTHETIC_MODEL,
                messages=[{"role": "user", "content": "ping"}],
            )
    finally:
        await sdk_client.close()

    assert len(captured) == 1
    assert captured[0].headers["x-stainless-retry-count"] == "0"


async def test_hosted_client_with_options_and_short_timeout_preserve_isolation(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("TTI_PROVIDER_TIMEOUT_SECONDS", "2.5")
    captured: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        captured.append(request)
        return httpx.Response(200, json=_chat_completion_payload("copied reply"))

    sdk_client = client_mod.make_client(base_url=SYNTHETIC_BASE, api_key=SYNTHETIC_KEY)
    try:
        expected_short = httpx.Timeout(2.5, connect=2.5, pool=2.5)
        assert sdk_client.timeout == expected_short
        assert sdk_client._client.timeout == expected_short
        await _attach_mock_transport(sdk_client, handler)

        _set_ambient_openai_and_proxy_env(monkeypatch)
        copied = sdk_client.with_options(timeout=httpx.Timeout(4.0, connect=3.0, pool=3.0))
        assert copied.admin_api_key is None
        assert copied.organization is None
        assert copied.project is None
        assert copied.webhook_secret is None
        assert copied._custom_headers == {}
        assert copied.max_retries == 0
        assert copied._client is sdk_client._client

        completion = await copied.chat.completions.create(
            model=SYNTHETIC_MODEL,
            messages=[{"role": "user", "content": "ping"}],
        )
        assert completion.choices[0].message.content == "copied reply"
    finally:
        await sdk_client.close()

    assert len(captured) == 1
    req = captured[0]
    assert req.headers["authorization"] == f"Bearer {SYNTHETIC_KEY}"
    assert "openai-organization" not in req.headers
    assert "openai-project" not in req.headers
    assert "x-ambient-header" not in req.headers
    assert all("decoy" not in val.lower() for val in req.headers.values())
    assert req.headers["x-stainless-read-timeout"] == "4.0"
    assert req.extensions["timeout"] == {
        "connect": 3.0,
        "read": 4.0,
        "write": 4.0,
        "pool": 3.0,
    }
