"""OpenAI-compatible LLM client factory and allowlisted dotenv defaults.

Read process settings first, then optional defaults from the source checkout.
Hosted URLs in a file restrict where its key may be used. Only explicit
settings and the process environment can select a hosted destination.
"""

from __future__ import annotations

import os
import stat
import threading
from collections.abc import Callable, Iterable, Mapping
from pathlib import Path
from types import MappingProxyType
from typing import TYPE_CHECKING
from urllib.parse import urlsplit

from app.llm.hosted_http import HOSTED_URL_ERROR, safe_hosted_url
from app.llm.local_http import discard_async_redirect, parse_loopback_url
from app.llm.timeouts import provider_timeout_seconds

if TYPE_CHECKING:
    import httpx
    import openai

    from app.llm._sdk_clients import HostedAsyncOpenAI as _HostedAsyncOpenAI

DEFAULT_MODEL = "llama-3.3-70b-versatile"
DEFAULT_GROQ_BASE_URL = "https://api.groq.com/openai/v1"
_DEFAULT_GROQ_SCOPE = f"{DEFAULT_GROQ_BASE_URL}/"
_GROQ_API_HOST = "api.groq.com"
_SYNTHETIC_API_KEY_PLACEHOLDER = "not-set"
GROQ_API_KEY_ERROR = (
    "Groq needs an API key. Set LLM_API_KEY where Talk to It runs, or switch to Local."
)
DEFAULT_LITERT_MODEL = "gemma4-e2b"
DEFAULT_LITERT_BASE_URL = "http://127.0.0.1:9379/v1"


class MissingApiKeyError(ValueError):
    """Built-in Groq endpoint requires a usable API key before client construction."""


_FILE_ALLOWED_KEYS = frozenset(
    {"LLM_API_KEY", "GROQ_API_KEY", "LLM_MODEL", "GROQ_MODEL", "LITERT_MODEL", "LITERT_BASE_URL"}
)
_HOSTED_KEY_NAMES = ("LLM_API_KEY", "GROQ_API_KEY")
_HOSTED_URL_NAMES = ("LLM_BASE_URL", "GROQ_BASE_URL")
_SOURCE_LAYOUT = ("backend", "app", "llm", "client.py")
_MAX_ENV_FILE_BYTES = 256 * 1024

_EMPTY_MAPPING: Mapping[str, str] = MappingProxyType({})
_EMPTY_FILE_DEFAULTS: tuple[Mapping[str, str], Mapping[str, str]] = (_EMPTY_MAPPING, _EMPTY_MAPPING)

_env_loaded = False
_file_defaults: tuple[Mapping[str, str], Mapping[str, str]] | None = None
_env_lock = threading.Lock()


def _has_control_chars(value: str) -> bool:
    return any(ord(ch) < 32 or ord(ch) == 127 for ch in value)


def _is_safe_endpoint_url(value: str, *, loopback_only: bool = False) -> bool:
    if not value or _has_control_chars(value) or any(ch.isspace() or ch in "?#;\\" for ch in value):
        return False
    if loopback_only:
        return parse_loopback_url(value) is not None
    try:
        p = urlsplit(value)
        port = p.port
    except ValueError:
        return False
    if p.scheme.lower() not in {"http", "https"} or not p.hostname:
        return False
    if p.username is not None or p.password is not None or "@" in p.netloc:
        return False
    if p.query or p.fragment or (port is not None and port <= 0):
        return False
    return True


def _is_blank_str(value: object) -> bool:
    """Only ordinary spaces may stand for an unset alias."""
    return isinstance(value, str) and not value.strip(" ")


def _normalize_endpoint_url(value: str) -> str | None:
    cleaned = safe_hosted_url(value)
    if not cleaned:
        return None
    parsed = urlsplit(cleaned)
    # The SDK appends one missing slash. Extra separators remain distinct paths.
    path = parsed.path if parsed.path.endswith("/") else f"{parsed.path}/"
    return f"{parsed.scheme.lower()}://{parsed.netloc.lower()}{path}"


def _resolve_file_key_scope(urls: Iterable[str]) -> str | None:
    """Reject ambiguous or invalid destinations, even for repeated declarations."""
    scopes = {_normalize_endpoint_url(url) for url in urls if not _is_blank_str(url)}
    if not scopes:
        return _DEFAULT_GROQ_SCOPE
    return scopes.pop() if len(scopes) == 1 else None


def _parse_env_value(raw: str) -> str:
    value = raw.strip()
    quote: str | None = None
    for index, char in enumerate(value):
        if char in {'"', "'"}:
            quote = None if quote == char else (char if quote is None else quote)
        elif char == "#" and quote is None and (index == 0 or value[index - 1].isspace()):
            value = value[:index].rstrip()
            break
    value = value.strip()
    if len(value) >= 2 and value[0] == value[-1] and value[0] in {'"', "'"}:
        value = value[1:-1]
    return value.strip()


def _read_env_file(path: Path) -> Mapping[str, str]:
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    try:
        # Do not even open devices, pipes or symlinks. Recheck the actual
        # descriptor below in case the file changed between stat and open.
        entry = path.lstat()
        if not stat.S_ISREG(entry.st_mode) or entry.st_size > _MAX_ENV_FILE_BYTES:
            return _EMPTY_MAPPING
        fd = os.open(path, flags)
        try:
            handle = os.fdopen(fd, "rb")
        except OSError:
            os.close(fd)
            return _EMPTY_MAPPING
        with handle:
            info = os.fstat(handle.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_size > _MAX_ENV_FILE_BYTES:
                return _EMPTY_MAPPING
            raw_bytes = handle.read(_MAX_ENV_FILE_BYTES + 1)
        if len(raw_bytes) > _MAX_ENV_FILE_BYTES:
            return _EMPTY_MAPPING
        text = raw_bytes.decode("utf-8").removeprefix("\ufeff")
    except (OSError, UnicodeDecodeError):
        return _EMPTY_MAPPING

    values: dict[str, str] = {}
    hosted_urls: list[str] = []
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, raw_value = line.split("=", 1)
        key, value = key.strip(), _parse_env_value(raw_value)
        if not value:
            continue
        if key in _HOSTED_URL_NAMES:
            hosted_urls.append(value)
            continue
        if key not in _FILE_ALLOWED_KEYS or _has_control_chars(value):
            continue
        if key == "LITERT_BASE_URL" and not _is_safe_endpoint_url(value, loopback_only=True):
            continue
        values[key] = value
    if hosted_urls:
        scope = _resolve_file_key_scope(hosted_urls)
        if scope is None:
            for key_name in _HOSTED_KEY_NAMES:
                values.pop(key_name, None)
        elif any(key_name in values for key_name in _HOSTED_KEY_NAMES):
            values["LLM_BASE_URL"] = scope
    return MappingProxyType(values) if values else _EMPTY_MAPPING


def _load_repo_env_defaults() -> tuple[Mapping[str, str], Mapping[str, str]]:
    try:
        module_path = Path(__file__).resolve()
    except OSError:
        return _EMPTY_FILE_DEFAULTS
    if len(module_path.parts) < 5 or module_path.parts[-4:] != _SOURCE_LAYOUT:
        return _EMPTY_FILE_DEFAULTS
    repo_root = module_path.parents[3]
    return (_read_env_file(repo_root / ".env"), _read_env_file(repo_root / "backend" / ".env"))


def _ensure_env_loaded() -> None:
    """Take a read-only snapshot once. Tests and the demo set _env_loaded to skip it."""
    global _env_loaded, _file_defaults
    with _env_lock:
        if _env_loaded:
            return
        _file_defaults = _load_repo_env_defaults()
        _env_loaded = True


def _resolve_value(
    names: tuple[str, ...],
    default: str,
    *,
    allow_file: bool = True,
    validator: Callable[[str], bool] | None = None,
    file_validator: Callable[[str], bool] | None = None,
) -> str:
    layers: list[tuple[Mapping[str, str], Callable[[str], bool] | None]] = [(os.environ, validator)]
    if allow_file:
        _ensure_env_loaded()
        layers.extend((m, file_validator) for m in (_file_defaults or _EMPTY_FILE_DEFAULTS))
    for source, check in layers:
        for name in names:
            value = (source.get(name) or "").strip()
            if value and not _has_control_chars(value) and (check is None or check(value)):
                return value
    return default


def _usable_api_key(value: object) -> str | None:
    """Return a trimmed usable credential, rejecting absent, blank, control, or 'not-set'."""
    if not isinstance(value, str) or _has_control_chars(value) or not value.isprintable():
        return None
    cleaned = value.strip()
    if not cleaned or cleaned.casefold() == _SYNTHETIC_API_KEY_PLACEHOLDER:
        return None
    return cleaned


def is_builtin_groq_url(base_url: object) -> bool:
    """Return whether ``base_url`` is a valid hosted URL targeting Groq's API host."""
    cleaned = safe_hosted_url(base_url)
    if not cleaned:
        return False
    import httpx

    try:
        url = httpx.URL(cleaned)
        raw_host = url.raw_host.decode("ascii").removesuffix(".").lower()
    except (httpx.InvalidURL, UnicodeDecodeError, ValueError):
        return False
    return raw_host == _GROQ_API_HOST


def _resolve_api_key(base_url: str) -> str | None:
    """Resolve one usable API key from process aliases or destination-scoped dotenv layers."""
    for name in _HOSTED_KEY_NAMES:
        usable = _usable_api_key(os.environ.get(name))
        if usable is not None:
            return usable
    target_scope = _normalize_endpoint_url(base_url)
    if target_scope is None:
        return None
    _ensure_env_loaded()
    for source in _file_defaults or _EMPTY_FILE_DEFAULTS:
        urls = (source.get(name, "") for name in _HOSTED_URL_NAMES)
        if _resolve_file_key_scope(urls) != target_scope:
            continue
        for name in _HOSTED_KEY_NAMES:
            usable = _usable_api_key(source.get(name))
            if usable is not None:
                return usable
    return None


def resolve_effective_api_key(
    base_url: str,
    *,
    api_key: str | None = None,
) -> str | None:
    """Resolve one usable hosted API key for ``base_url``, or ``None`` if absent/unusable."""
    if api_key is not None and not _is_blank_str(api_key):
        return _usable_api_key(api_key)
    return _usable_api_key(_resolve_api_key(base_url))


def hosted_missing_api_key(base_url: object, *, api_key: str | None = None) -> bool:
    """Return True iff ``base_url`` targets Groq's API and lacks a usable credential."""
    cleaned = safe_hosted_url(base_url)
    if not cleaned or not is_builtin_groq_url(cleaned):
        return False
    return resolve_effective_api_key(cleaned, api_key=api_key) is None


def _make_hosted_http_client(timeout: httpx.Timeout) -> httpx.AsyncClient:
    """Create an isolated async HTTP client for hosted OpenAI-compatible requests."""
    import httpx

    return httpx.AsyncClient(
        timeout=timeout,
        trust_env=False,
        follow_redirects=False,
        event_hooks={"response": [discard_async_redirect]},
    )


def __getattr__(name: str) -> object:
    """Lazily expose static SDK subclasses without eager openai imports."""
    if name == "_HostedAsyncOpenAI":
        from app.llm._sdk_clients import HostedAsyncOpenAI

        return HostedAsyncOpenAI
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


def _hosted_client_class() -> type[_HostedAsyncOpenAI]:
    """Resolve the hosted client constructor through the module attribute."""
    import app.llm.client as _module

    return _module._HostedAsyncOpenAI  # pyright: ignore[reportPrivateUsage]


def make_client(
    base_url: str | None = None,
    api_key: str | None = None,
) -> openai.AsyncOpenAI:
    """Create an AsyncOpenAI client from env vars or provided overrides.

    Args:
        base_url: Override for ``LLM_BASE_URL`` env var.
        api_key: Override for ``LLM_API_KEY`` env var.

    Returns:
        Configured async OpenAI client.
    """
    resolved_base_url = get_base_url() if base_url is None else safe_hosted_url(base_url)
    if not resolved_base_url:
        raise ValueError(HOSTED_URL_ERROR)
    effective_api_key = resolve_effective_api_key(resolved_base_url, api_key=api_key)
    if effective_api_key is None:
        if is_builtin_groq_url(resolved_base_url):
            raise MissingApiKeyError(GROQ_API_KEY_ERROR)
        resolved_api_key = _SYNTHETIC_API_KEY_PLACEHOLDER
    else:
        resolved_api_key = effective_api_key
    client_cls = _hosted_client_class()
    import httpx

    timeout_seconds = provider_timeout_seconds()
    timeout = httpx.Timeout(
        timeout_seconds,
        connect=min(timeout_seconds, 5.0),
        pool=min(timeout_seconds, 5.0),
    )
    return client_cls(
        base_url=resolved_base_url,
        api_key=resolved_api_key,
        timeout=timeout,
        max_retries=0,
        http_client=_make_hosted_http_client(timeout),
    )


def get_base_url() -> str:
    """Select the first nonblank alias, blocking hosted use if that choice is invalid.

    Only an unconfigured process gets the built-in Groq destination.
    """
    for name in _HOSTED_URL_NAMES:
        raw = os.environ.get(name)
        if raw is None or _is_blank_str(raw):
            continue
        return safe_hosted_url(raw)
    return DEFAULT_GROQ_BASE_URL


def get_model() -> str:
    """Return the hosted LLM model name from env, dotenv, or builtin default."""
    return _resolve_value(("LLM_MODEL", "GROQ_MODEL"), DEFAULT_MODEL)


def get_litert_model() -> str:
    """Return the local LiteRT model name from env, dotenv, or builtin default."""
    return _resolve_value(("LITERT_MODEL",), DEFAULT_LITERT_MODEL)


def get_litert_base_url() -> str:
    """Return the local LiteRT base URL from env, safe loopback dotenv, or builtin."""
    return _resolve_value(
        ("LITERT_BASE_URL",),
        DEFAULT_LITERT_BASE_URL,
        validator=_is_safe_endpoint_url,
        file_validator=lambda v: _is_safe_endpoint_url(v, loopback_only=True),
    )
