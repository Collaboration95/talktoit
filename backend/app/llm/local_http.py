"""Shared endpoint and redirect policy for LiteRT chat and health."""

from __future__ import annotations

import ipaddress
import re
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    import httpx

LOOPBACK_URL_ERROR = "Local provider requires a loopback LiteRT endpoint"

# HTTPX normalizes away empty userinfo and coerces ports like +80 or [::1]80.
# Check the original authority spelling before trusting the parsed destination.
_AUTHORITY = re.compile(r"(?:[a-zA-Z0-9.]+|\[[a-fA-F0-9:.]+\])(?::[0-9]+)?")


def parse_loopback_url(base_url: object) -> httpx.URL | None:
    """Accept HTTP(S) loopback endpoints with a path and no credentials, query or fragment."""
    if not isinstance(base_url, str) or not base_url.isprintable():
        return None
    if re.search(r"[\s?#\\]|%(?![0-9a-fA-F]{2})", base_url):
        return None
    authority = base_url.partition("://")[2].partition("/")[0]
    if not _AUTHORITY.fullmatch(authority):
        return None

    import httpx

    try:
        url = httpx.URL(base_url)
        if url.scheme not in {"http", "https"}:
            return None
        if url.port is not None and not 1 <= url.port <= 65535:
            return None
        if url.host != "localhost":
            address = ipaddress.ip_address(url.host)
            if isinstance(address, ipaddress.IPv6Address):
                if address != ipaddress.IPv6Address("::1"):
                    return None
            elif not address.is_loopback:
                return None
        # Percent-encoding can expand a short Unicode path beyond HTTPX's limit.
        # Check the longer of the two request paths before enabling this endpoint.
        url.copy_with(raw_path=url.raw_path.removesuffix(b"/") + b"/chat/completions")
    except (httpx.InvalidURL, ValueError):
        return None
    return url


def discard_redirect(response: httpx.Response) -> None:
    """Keep the status, but prevent HTTPX from constructing even an unsent next request.

    HTTPX parses Location even with redirects disabled. A malformed value would
    turn a 3xx into a transport error and trigger chat retries or a server launch.
    """
    if response.is_redirect:
        response.headers.pop("location", None)


async def discard_async_redirect(response: httpx.Response) -> None:
    """Apply the same response hook on the async chat client."""
    discard_redirect(response)
