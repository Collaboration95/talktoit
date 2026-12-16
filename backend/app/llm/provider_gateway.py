"""Bounded, application-owned gateway for optional remote LLM calls."""

from __future__ import annotations

import asyncio
import logging
import os
import sys
import threading
import time
from collections import OrderedDict
from collections.abc import Awaitable, Callable, Mapping, Sequence
from typing import TYPE_CHECKING, Any, Literal

from app.llm.client import (
    DEFAULT_LITERT_MODEL,
    DEFAULT_MODEL,
    GROQ_API_KEY_ERROR,
    MissingApiKeyError,
    get_base_url,
    hosted_missing_api_key,
    make_client,
)
from app.llm.hosted_http import HOSTED_URL_ERROR, safe_hosted_url
from app.llm.local_http import LOOPBACK_URL_ERROR, discard_async_redirect, parse_loopback_url
from app.llm.timeouts import positive_seconds_from_env, provider_timeout_seconds

if TYPE_CHECKING:
    import openai

    from app.llm._sdk_clients import LocalAsyncOpenAI as _LocalAsyncOpenAI

ProviderMode = Literal["local_only", "remote_planning", "remote_planning_and_narration"]
Provider = Literal["local", "groq"]
Sleep = Callable[[float], Awaitable[None]]
Clock = Callable[[], float]

logger = logging.getLogger(__name__)


class ProviderUnavailableError(RuntimeError):
    """A remote provider is disabled or unavailable; details stay private."""


class ProviderConfigurationError(ProviderUnavailableError):
    """The selected provider cannot safely use its configured destination."""


def provider_from_env() -> Provider:
    """Read the persisted provider choice, defaulting to local (LiteRT-LM)."""
    raw = os.environ.get("TTI_PROVIDER", os.environ.get("TTI_LLM_PROVIDER", "")).strip().lower()
    if raw in {"local", "groq"}:
        return raw  # type: ignore[return-value]
    return "local"


def provider_mode_from_env() -> ProviderMode:
    """Read the explicit egress mode, defaulting to no network access."""
    value = os.environ.get("TTI_PROVIDER_MODE", "local_only").strip().lower()
    if value in {"local_only", "remote_planning", "remote_planning_and_narration"}:
        return value  # type: ignore[return-value]
    return "local_only"


def _positive_int_from_env(name: str, default: int) -> int:
    """Read a bounded positive integer without allowing unsafe configuration."""
    try:
        value = int(os.environ.get(name, str(default)))
    except ValueError:
        return default
    return value if value >= 0 else default


def _stage_permitted(
    provider: Provider,
    mode: ProviderMode,
    stage: Literal["planning", "narration"],
    *,
    has_configuration_error: bool = False,
) -> bool:
    """Return whether a normalized provider selection permits one stage."""
    if has_configuration_error:
        return False
    if provider == "local":
        return True
    return mode == "remote_planning_and_narration" or (
        mode == "remote_planning" and stage == "planning"
    )


class ProviderGateway:
    """Serialize and bound optional provider requests for one app process."""

    def __init__(
        self,
        client: openai.AsyncOpenAI | None,
        *,
        mode: ProviderMode | None = None,
        model: str = DEFAULT_MODEL,
        provider: Provider | None = None,
        timeout_seconds: float = 15.0,
        max_concurrency: int = 4,
        max_retries: int = 2,
        retry_backoff_seconds: float = 0.25,
        circuit_failure_threshold: int = 3,
        circuit_reset_seconds: float = 30.0,
        sleep: Sleep | None = None,
        clock: Clock | None = None,
        configuration_error: str | None = None,
    ) -> None:
        """Configure a bounded gateway around an injected async client.

        Retry and circuit-breaker state lives in this process-owned gateway. The
        OpenAI client itself has internal retries disabled so there is exactly
        one bounded retry policy and request cancellation is observable here.
        """
        self.client = client
        self.mode: ProviderMode = mode or provider_mode_from_env()
        self.provider: Provider = provider or provider_from_env()
        self.model = model
        self._configuration_error = configuration_error
        self.timeout_seconds = timeout_seconds
        self._semaphore = asyncio.Semaphore(max_concurrency)
        self.max_retries = max_retries
        self.retry_backoff_seconds = retry_backoff_seconds
        self.circuit_failure_threshold = max(1, circuit_failure_threshold)
        self.circuit_reset_seconds = circuit_reset_seconds
        self._sleep = sleep or asyncio.sleep
        self._clock = clock or time.monotonic
        self._consecutive_failures = 0
        self._circuit_open_until = 0.0
        # The gateway is process-owned and shared by concurrent requests; the
        # circuit state must not be read while another task mutates it.
        self._circuit_lock = threading.Lock()
        self._active_calls = 0
        self._active_lock = threading.Lock()
        self._close_on_drain = False

    def permits(self, stage: Literal["planning", "narration"]) -> bool:
        """Return whether the configured egress mode permits this stage.

        The local provider (LiteRT-LM) is on-device; both stages are permitted
        without external egress. The Groq provider respects the explicit
        ``TTI_PROVIDER_MODE`` gating as before.
        """
        return _stage_permitted(
            self.provider,
            self.mode,
            stage,
            has_configuration_error=bool(self._configuration_error),
        )

    async def complete(
        self, stage: Literal["planning", "narration"], messages: Sequence[Mapping[str, Any]]
    ) -> str:
        """Run one provider call with deadlines, bounded retry, and cancellation safety."""
        if not self.permits(stage):
            if self._configuration_error and (
                self._configuration_error != GROQ_API_KEY_ERROR
                or _stage_permitted(self.provider, self.mode, stage)
            ):
                raise ProviderConfigurationError(self._configuration_error)
            raise ProviderUnavailableError("Remote provider is disabled")
        if self._circuit_is_open():
            raise ProviderUnavailableError("Remote provider circuit is open")

        with self._active_lock:
            self._active_calls += 1
        try:
            # One deadline covers queueing, all attempts and any backoff.
            async with asyncio.timeout(self.timeout_seconds) as deadline:
                return await self._complete_with_retries(messages, deadline)
        except TimeoutError as exc:
            raise ProviderUnavailableError("Remote provider timed out") from exc
        finally:
            with self._active_lock:
                self._active_calls -= 1
                should_close = self._close_on_drain and not self._active_calls
            if should_close:
                await _close_gateway(self)

    async def _complete_with_retries(
        self, messages: Sequence[Mapping[str, Any]], deadline: asyncio.Timeout
    ) -> str:
        """Retry transient failures only while the stage still has time."""
        delay = self.retry_backoff_seconds
        for attempt in range(self.max_retries + 1):
            try:
                async with self._semaphore:
                    # A different in-flight call can open the circuit while we wait.
                    if self._circuit_is_open():
                        raise ProviderUnavailableError("Remote provider circuit is open")
                    if self.client is None:
                        raise ProviderUnavailableError("Remote provider is unavailable")
                    try:
                        response = await self.client.chat.completions.create(
                            model=self.model,
                            messages=messages,  # type: ignore[arg-type]
                        )
                    except asyncio.CancelledError:
                        # Only a deadline during the request is a provider failure.
                        # Caller cancellation, queueing and backoff do not count.
                        if deadline.expired():
                            self._record_failure()
                        raise
                if not response.choices:
                    raise ProviderUnavailableError("Remote provider returned no answer")
                self._record_success()
                return response.choices[0].message.content or ""
            except ProviderUnavailableError:
                raise
            except Exception as exc:
                if not self._is_retryable(exc):
                    raise ProviderUnavailableError("Remote provider is unavailable") from exc
                self._record_failure()
                if attempt >= self.max_retries or self._circuit_is_open():
                    if isinstance(exc, TimeoutError):
                        raise ProviderUnavailableError("Remote provider timed out") from exc
                    raise ProviderUnavailableError("Remote provider is unavailable") from exc
                await self._sleep(delay)
                delay *= 2
        raise ProviderUnavailableError("Remote provider is unavailable")

    @staticmethod
    def _is_retryable(error: Exception) -> bool:
        """Return whether a provider error is safe to retry once bounded."""
        if isinstance(error, TimeoutError):
            return True
        status_code = getattr(error, "status_code", None)
        if isinstance(status_code, int):
            return status_code == 408 or status_code == 429 or status_code >= 500
        openai_mod = sys.modules.get("openai")
        if openai_mod is None:
            return False
        retryable_types = tuple(
            candidate
            for candidate in (
                getattr(openai_mod, "APIConnectionError", None),
                getattr(openai_mod, "APITimeoutError", None),
                getattr(openai_mod, "InternalServerError", None),
                getattr(openai_mod, "RateLimitError", None),
            )
            if isinstance(candidate, type)
        )
        return bool(retryable_types) and isinstance(error, retryable_types)

    def _circuit_is_open(self) -> bool:
        """Return whether transient failures currently suppress provider calls."""
        with self._circuit_lock:
            return self._clock() < self._circuit_open_until

    def _record_failure(self) -> None:
        """Record one retryable failure and open the circuit at the threshold."""
        with self._circuit_lock:
            self._consecutive_failures += 1
            if self._consecutive_failures >= self.circuit_failure_threshold:
                self._circuit_open_until = self._clock() + self.circuit_reset_seconds

    def _record_success(self) -> None:
        """Close the circuit and clear transient failure state after success."""
        with self._circuit_lock:
            self._consecutive_failures = 0
            self._circuit_open_until = 0.0

    async def aclose(self) -> None:
        """Let the last active call close its own pool after cache eviction."""
        with self._active_lock:
            if self._active_calls:
                self._close_on_drain = True
                return
        if self.client is not None:
            await self.client.close()

    @property
    def active_calls(self) -> int:
        """Return the number of provider calls currently in flight."""
        with self._active_lock:
            return self._active_calls


def __getattr__(name: str) -> object:
    """Lazily expose static SDK subclasses without eager openai imports."""
    if name == "_LocalAsyncOpenAI":
        from app.llm._sdk_clients import LocalAsyncOpenAI

        return LocalAsyncOpenAI
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


def _local_client_class() -> type[_LocalAsyncOpenAI]:
    """Resolve the local client constructor through the module attribute."""
    import app.llm.provider_gateway as _module

    return _module._LocalAsyncOpenAI  # pyright: ignore[reportPrivateUsage]


def _make_client_for_provider(provider: Provider, base_url: str | None) -> openai.AsyncOpenAI:
    """Use an isolated client for LiteRT and the existing hosted factory for Groq."""
    if provider == "local":
        if base_url is None:
            base_url = os.environ.get("LITERT_BASE_URL", "http://127.0.0.1:9379/v1")
        parsed_base = parse_loopback_url(base_url)
        if parsed_base is None:
            raise ProviderConfigurationError(LOOPBACK_URL_ERROR)
        try:
            import httpx

            local_client_cls = _local_client_class()
        except ImportError as exc:
            raise ProviderUnavailableError("Optional provider SDK is unavailable") from exc
        timeout_seconds = provider_timeout_seconds()
        timeout = httpx.Timeout(
            timeout_seconds,
            connect=min(timeout_seconds, 5.0),
            pool=min(timeout_seconds, 5.0),
        )
        return local_client_cls(
            base_url=parsed_base,
            api_key="local",
            admin_api_key="",
            organization="",
            project="",
            webhook_secret="",
            timeout=timeout,
            max_retries=0,
            http_client=httpx.AsyncClient(
                timeout=timeout,
                trust_env=False,
                follow_redirects=False,
                event_hooks={"response": [discard_async_redirect]},
            ),
        )
    try:
        return make_client(base_url=base_url)
    except MissingApiKeyError as exc:
        raise ProviderConfigurationError(GROQ_API_KEY_ERROR) from exc
    except ValueError as exc:
        raise ProviderConfigurationError(HOSTED_URL_ERROR) from exc
    except ImportError as exc:
        raise ProviderUnavailableError("Optional provider SDK is unavailable") from exc


def is_loopback_url(base_url: str) -> bool:
    """Return whether the actual LiteRT transport accepts this local endpoint."""
    return parse_loopback_url(base_url) is not None


def local_target(config: Mapping[str, str]) -> tuple[str, str]:
    """Use the active local overrides, or the saved LiteRT fields when switching from Groq."""
    base_url = config.get("litert_base_url", "")
    model = config.get("litert_model", "")
    if config.get("provider") == "local":
        return config.get("base_url", base_url), config.get("model", model)
    return base_url, model


_DISABLED_LOCAL_BASE_URL = "http://127.0.0.1:9/v1"


def _gateway_cache_key(config: Mapping[str, object]) -> tuple[Provider, ProviderMode, str, str]:
    """Resolve the actual destination before lookup, keeping invalid URLs out of the cache."""
    provider: Provider = "groq" if config.get("provider") == "groq" else "local"
    raw_mode = str(config.get("mode", "local_only"))
    mode: ProviderMode = (
        raw_mode
        if raw_mode in ("remote_planning", "remote_planning_and_narration")
        else "local_only"
    )
    model = str(config.get("model", DEFAULT_MODEL))
    if provider == "local":
        raw = config.get("base_url")
        base_url = raw if isinstance(raw, str) and is_loopback_url(raw) else ""
    elif "base_url" in config:
        # An empty value is a blocked selection. Only an absent key allows fallback.
        base_url = safe_hosted_url(config["base_url"])
    elif "groq_base_url" in config:
        base_url = safe_hosted_url(config["groq_base_url"])
    else:
        base_url = get_base_url()
    return provider, mode, model, base_url


def config_permits_stage(
    config: Mapping[str, object], stage: Literal["planning", "narration"]
) -> tuple[bool, str]:
    """Return ``(permitted, model)`` using the gateway's normalized selection."""
    provider, mode, model, base_url = _gateway_cache_key(config)
    if not _stage_permitted(provider, mode, stage, has_configuration_error=not base_url):
        return False, model
    if provider == "groq" and hosted_missing_api_key(base_url):
        return False, model
    return True, model


_gateway_cache: OrderedDict[tuple[str, str, str, str], ProviderGateway] = OrderedDict()
_gateway_cache_lock = threading.RLock()
_pending_closes: set[asyncio.Task[None]] = set()
_GATEWAY_CACHE_MAX = 8


def _build_gateway(
    client: openai.AsyncOpenAI | None,
    *,
    provider: Provider,
    mode: ProviderMode,
    model: str,
    sleep: Sleep | None = None,
    clock: Clock | None = None,
    configuration_error: str | None = None,
) -> ProviderGateway:
    return ProviderGateway(
        client,
        provider=provider,
        mode=mode,
        model=model,
        timeout_seconds=provider_timeout_seconds(),
        max_concurrency=_positive_int_from_env("TTI_PROVIDER_MAX_CONCURRENCY", 4) or 1,
        max_retries=_positive_int_from_env("TTI_PROVIDER_MAX_RETRIES", 2),
        retry_backoff_seconds=positive_seconds_from_env("TTI_PROVIDER_RETRY_BACKOFF_SECONDS", 0.25),
        circuit_failure_threshold=_positive_int_from_env(
            "TTI_PROVIDER_CIRCUIT_FAILURE_THRESHOLD", 3
        )
        or 1,
        circuit_reset_seconds=positive_seconds_from_env("TTI_PROVIDER_CIRCUIT_RESET_SECONDS", 30.0),
        sleep=sleep,
        clock=clock,
        configuration_error=configuration_error,
    )


def get_gateway_for_config(
    config: Mapping[str, object],
    *,
    sleep: Sleep | None = None,
    clock: Clock | None = None,
) -> ProviderGateway:
    """Return a cached gateway for ``config`` (provider, mode, model, base_url)."""
    key = _gateway_cache_key(config)
    provider, mode, model, base_url = key
    if provider == "groq" and base_url and hosted_missing_api_key(base_url):
        stale_gateways: list[ProviderGateway] = []
        with _gateway_cache_lock:
            for cached_key in [k for k in _gateway_cache if k[0] == "groq" and k[3] == base_url]:
                stale_gateways.append(_gateway_cache.pop(cached_key))
        for stale in stale_gateways:
            _schedule_gateway_close(stale)
        return _build_gateway(
            None,
            provider=provider,
            mode=mode,
            model=model,
            sleep=sleep,
            clock=clock,
            configuration_error=None if mode == "local_only" else GROQ_API_KEY_ERROR,
        )
    with _gateway_cache_lock:
        cached = _gateway_cache.get(key)
        if cached is not None:
            _gateway_cache.move_to_end(key)
            return cached
    configuration_error = None
    if not base_url:
        # Keep deterministic chat available without constructing a hosted client or reading keys.
        configuration_error = LOOPBACK_URL_ERROR if provider == "local" else HOSTED_URL_ERROR
        client = _make_client_for_provider("local", _DISABLED_LOCAL_BASE_URL)
    else:
        client = _make_client_for_provider(provider, base_url)
    gateway = _build_gateway(
        client,
        provider=provider,
        mode=mode,
        model=model,
        sleep=sleep,
        clock=clock,
        configuration_error=configuration_error,
    )
    with _gateway_cache_lock:
        existing = _gateway_cache.get(key)
        if existing is not None:
            _gateway_cache.move_to_end(key)
            _schedule_gateway_close(gateway)
            return existing
        _gateway_cache[key] = gateway
        while len(_gateway_cache) > _GATEWAY_CACHE_MAX:
            _old_key, old_gateway = _gateway_cache.popitem(last=False)
            _schedule_gateway_close(old_gateway)
        return gateway


async def _close_gateway(gateway: ProviderGateway) -> None:
    """Do not replace a completed answer or a cancellation with a cleanup error."""
    try:
        await gateway.aclose()
    except Exception:
        logger.debug("gateway close failed", exc_info=True)


def _schedule_gateway_close(gateway: ProviderGateway) -> None:
    """Close an evicted client's pool without blocking the request thread."""
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        asyncio.run(_close_gateway(gateway))
    else:
        task = loop.create_task(_close_gateway(gateway))
        _pending_closes.add(task)
        task.add_done_callback(_pending_closes.discard)


def clear_gateway_cache() -> None:
    """Clear the cached gateways (for tests), deferring in-flight clients.

    A gateway with calls still in flight stays cached so clearing never closes
    the client out from under a running request; it is closed when it drains or
    when the cache evicts it.
    """
    drained: list[ProviderGateway] = []
    with _gateway_cache_lock:
        for key, gateway in list(_gateway_cache.items()):
            if gateway.active_calls:
                continue
            _gateway_cache.pop(key)
            drained.append(gateway)
    for gateway in drained:
        _schedule_gateway_close(gateway)


async def aclose_all_gateways() -> None:
    """Close all cached gateways and clear the cache."""
    deadline = time.monotonic() + 5.0
    while True:
        with _gateway_cache_lock:
            gateways = list(_gateway_cache.values())
        if not any(gateway.active_calls for gateway in gateways) or time.monotonic() >= deadline:
            break
        await asyncio.sleep(0.05)
    with _gateway_cache_lock:
        gateways = list(_gateway_cache.values())
        _gateway_cache.clear()
    # An eviction can schedule cleanup on this loop immediately before shutdown.
    loop = asyncio.get_running_loop()
    pending = [task for task in _pending_closes.copy() if task.get_loop() is loop]
    for gateway in gateways:
        await _close_gateway(gateway)
    if pending:
        await asyncio.gather(*pending, return_exceptions=True)


def _disabled_provider_config() -> dict[str, str]:
    """Keep the gateway inert if the saved destination or permissions are unknown."""
    provider = provider_from_env()
    return {
        "provider": provider,
        "mode": "local_only",
        "model": DEFAULT_MODEL if provider == "groq" else DEFAULT_LITERT_MODEL,
        "base_url": "",
        "groq_model": DEFAULT_MODEL,
        "groq_base_url": "",
        "litert_model": DEFAULT_LITERT_MODEL,
        "litert_base_url": "",
    }


def resolve_provider_config(repository: object | None = None) -> dict[str, str]:
    """Use process defaults only when no store was requested or the store is new."""
    try:
        if repository is None:
            from app.state.app_state import _provider_defaults  # type: ignore[reportPrivateUsage]

            return _provider_defaults()
        get_config = getattr(repository, "get_provider_config", None)
        if callable(get_config):
            result = get_config()
            if isinstance(result, dict):
                return dict(result)
    except Exception:
        logger.debug("Provider settings could not be resolved")
    return _disabled_provider_config()


def make_provider_gateway() -> ProviderGateway:
    """Warm the lifespan gateway only with a successfully resolved selection."""
    try:
        from app.state.app_state import AppStateRepository

        repo = AppStateRepository()
        repo.migrate()
    except Exception:
        logger.debug("Provider settings store could not be opened")
        config = _disabled_provider_config()
    else:
        config = resolve_provider_config(repo)
    return get_gateway_for_config(config)
