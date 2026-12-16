"""Versioned cache-key material for validated local chat results."""

from __future__ import annotations

import hashlib
import json
from collections.abc import Mapping
from pathlib import Path
from typing import Any, Literal

CACHE_KEY_VERSION = "chat-cache-v27"
"""Bump when a local fact, formatter, privacy, or response contract changes."""
SNAPSHOT_CONTRACT = "leased-generation-v1"
PLANNER_CONTRACT = "typed-plan-v9"
# Older plans may have discarded explicit time windows, metrics or grouping.


def snapshot_plan(
    plan: Mapping[str, Any] | None, *, generation_id: str | None = None
) -> dict[str, Any] | None:
    """Bind a saved intent to the planner and, for answer reuse, its provider."""
    if plan is None:
        return None
    return {
        **plan,
        "snapshot_contract": SNAPSHOT_CONTRACT,
        "planner_contract": PLANNER_CONTRACT,
        "generation_id": generation_id,
    }


def trusted_snapshot_plan(raw: object, *, generation_id: str | None = None) -> bool:
    """Allow a follow-up to edit a trusted plan, but only replay matching answers."""
    if not isinstance(raw, str):
        return False
    try:
        plan = json.loads(raw)
    except (ValueError, TypeError):
        return False
    return (
        isinstance(plan, dict)
        and plan.get("snapshot_contract") == SNAPSHOT_CONTRACT
        and plan.get("planner_contract") == PLANNER_CONTRACT
        and (generation_id is None or plan.get("generation_id") == generation_id)
    )


def matches_managed_database(database_path: Path, managed_database_path: Path) -> bool:
    """Require existing, canonical path equality before sharing managed identity.

    Arbitrary CLI databases have no manifest binding. Only the configured health
    database can borrow the active manifest; failed path resolution means bypass.
    """
    try:
        return database_path.resolve(strict=True) == managed_database_path.resolve(strict=True)
    except (OSError, RuntimeError):
        return False


def generation_identity(config: Mapping[str, object]) -> str:
    """Bind history reuse to the fact version and settings without storing model names or URLs."""
    fields = [
        str(config.get(key, ""))
        for key in ("provider", "mode", "model", "base_url", "litert_model", "litert_base_url")
    ]
    # History survives a cache clear, so its fingerprint must also expire on fact changes.
    material = json.dumps([CACHE_KEY_VERSION, fields], separators=(",", ":"))
    return hashlib.sha256(material.encode()).hexdigest()


def build_cache_key(
    kind: Literal["exact", "canonical"],
    value: str | Mapping[str, Any],
    *,
    generation_identity: str = "deterministic-local",
) -> str:
    """Hash cache dependencies in a stable, inspectable local envelope.

    Dataset identity is stored separately by the repository, while this key
    records the semantic contract that makes a cached answer reusable.
    """
    payload: dict[str, Any] = {
        "cache_key_version": CACHE_KEY_VERSION,
        "kind": kind,
        "timezone": "Asia/Singapore",
        "response_contract": "chat-v1",
        "formatter_contract": "health-format-v3",
        "planner_contract": PLANNER_CONTRACT,
        "narration_projection": "template-facts-v3",
        "generation_identity": generation_identity,
    }
    if kind == "exact":
        payload["normalized_question"] = str(value).strip().casefold()
    else:
        payload["canonical_intent"] = value
    encoded = json.dumps(payload, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(encoded.encode()).hexdigest()
