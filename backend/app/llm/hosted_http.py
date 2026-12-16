"""Shared endpoint policy for hosted OpenAI-compatible HTTP(S) destinations."""

from __future__ import annotations

import ipaddress
import re
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    import httpx

HOSTED_URL_ERROR = (
    "Hosted provider requires a valid HTTP(S) base URL without credentials, "
    "a query, or a fragment. Update it in Settings."
)

# Reject whitespace, query/fragment/path-parameter delimiters, backslashes, and
# incomplete or non-hex percent escapes anywhere inside the trimmed URL.
_FORBIDDEN_CHARS = re.compile(r"[\s?#;\\]|%(?![0-9a-fA-F]{2})")

# Check the original spelling before HTTPX drops empty userinfo or treats
# [::1]80, :+80 and :8_0 as valid host/port pairs.
_AUTHORITY = re.compile(r"(?:[\w.-]+|\[[0-9a-fA-F:.]+\])(?::[0-9]+)?")
_HOST_LABEL = re.compile(r"[a-zA-Z0-9](?:[a-zA-Z0-9_-]{0,61}[a-zA-Z0-9])?")


def _valid_host(url: httpx.URL) -> bool:
    """Validate host labels after IDNA encoding, including local service names."""
    host = url.host  # Decoding also rejects malformed ASCII punycode.
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        name = url.raw_host.decode("ascii").removesuffix(".")
        labels = name.split(".")
        if len(name) > 253 or not all(_HOST_LABEL.fullmatch(label) for label in labels):
            return False
        # Avoid alternative IPv4 spellings such as 127.1 and 0x7f000001.
        return re.fullmatch(r"[0-9]+|0[xX][0-9a-fA-F]+", labels[-1]) is None
    return not address.is_unspecified


def safe_hosted_url(value: object) -> str:
    """Return the trimmed URL as supplied, or an empty string to block hosted use."""
    if not isinstance(value, str) or not value.isprintable():
        return ""
    cleaned = value.strip(" ")
    if not cleaned or _FORBIDDEN_CHARS.search(cleaned):
        return ""
    authority = cleaned.partition("://")[2].partition("/")[0]
    if not _AUTHORITY.fullmatch(authority):
        return ""

    import httpx

    try:
        url = httpx.URL(cleaned)
        if url.scheme not in {"http", "https"} or url.userinfo or not _valid_host(url):
            return ""
        if url.port is not None and not 1 <= url.port <= 65535:
            return ""
        # Percent-encoding can expand a short Unicode path beyond HTTPX's limit.
        final_url = url.copy_with(raw_path=url.raw_path.removesuffix(b"/") + b"/chat/completions")
        httpx.URL(str(final_url))
    except (httpx.InvalidURL, ValueError):
        return ""
    return cleaned
