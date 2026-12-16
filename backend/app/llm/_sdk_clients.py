"""Lazily imported static OpenAI SDK client subclasses.

Kept separate so importing ``app.llm`` modules does not eagerly import the
optional ``openai`` SDK before a provider client is actually constructed.
"""

from __future__ import annotations

import httpx
import openai

__all__ = ("HostedAsyncOpenAI", "LocalAsyncOpenAI")


class HostedAsyncOpenAI(openai.AsyncOpenAI):
    """Isolate hosted SDK requests from ambient OpenAI headers and credentials."""

    def __init__(
        self,
        *,
        base_url: str | httpx.URL,
        api_key: str,
        timeout: httpx.Timeout | float | None,
        max_retries: int,
        http_client: httpx.AsyncClient,
        **_ignored: object,
    ) -> None:
        """Construct a hosted AsyncOpenAI client without ambient OpenAI env inheritance."""
        super().__init__(
            base_url=base_url,
            api_key=api_key,
            admin_api_key="",
            organization="",
            project="",
            webhook_secret="",
            timeout=timeout,
            max_retries=max_retries,
            http_client=http_client,
        )
        self.admin_api_key = None
        self.organization = None
        self.project = None
        self.webhook_secret = None
        self._custom_headers = {}

    @property
    def default_headers(self) -> dict[str, str | openai.Omit]:
        """Return minimal JSON headers without ambient OpenAI org, project, or custom headers."""
        return {"Accept": "application/json", "Content-Type": "application/json"}


class LocalAsyncOpenAI(openai.AsyncOpenAI):
    """Keep hosted credentials and OPENAI_CUSTOM_HEADERS out of LiteRT requests."""

    @property
    def default_headers(self) -> dict[str, str | openai.Omit]:
        return {"Accept": "application/json", "Content-Type": "application/json"}
