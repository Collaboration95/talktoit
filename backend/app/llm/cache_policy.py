"""Shared eligibility rules for persisted chat-response cache entries."""

from __future__ import annotations

import json
from collections.abc import Mapping
from typing import TYPE_CHECKING, Any, Literal

from app.llm.followups import followup_clarification
from app.llm.local_planner import names_data_source
from app.llm.local_presentation import plan_narrative
from app.models.chat import ChatResponse

if TYPE_CHECKING:
    from app.db.data_profile import DataProfile


def exact_cache_eligible(question: str, *, parent_turn_id: str | None = None) -> bool:
    """Return whether a request may read or write the exact-question cache.

    Follow-ups depend on conversation context, and deterministically
    source-scoped data requests are refused locally so they must never replay
    an older unfiltered cached success.
    """
    return (
        parent_turn_id is None
        and followup_clarification(question) is None
        and not names_data_source(question)
    )


def cacheable_response(response: ChatResponse) -> bool:
    """Return whether an envelope can be replayed as a successful answer.

    Fallback templates represent degraded answers, including provider failures.
    Persisting either form would make a recovered provider appear permanently
    unavailable until the local cache is cleared.
    """
    return response.template_id != "fallback" and response.metadata.provenance != "fallback"


def cacheable_envelope(raw: str) -> bool:
    """Return whether a serialized response is eligible for a cache hit."""
    try:
        response = ChatResponse.model_validate_json(raw)
    except Exception:
        return False
    return cacheable_response(response)


def hydrate_cached_response(
    raw: str,
    *,
    provenance: Literal["cached", "semantic_cached"] = "cached",
) -> ChatResponse:
    """Decode one cached envelope while scrubbing turn-scoped provenance."""
    response = ChatResponse.model_validate_json(raw)
    response.metadata.provenance = provenance
    response.metadata.turn_id = None
    response.metadata.resolved_parent_turn_id = None
    return response


def serialize_for_cache(response: ChatResponse) -> str:
    """Share the answer across conversations without sharing turn provenance."""
    return response.model_dump_json(exclude={"metadata": {"turn_id", "resolved_parent_turn_id"}})


def _intent(plan: Mapping[str, Any] | None) -> str | None:
    """Serialize a validated intent, ignoring snapshot bindings such as the planner contract."""
    if not isinstance(plan, Mapping):
        return None
    try:
        return json.dumps([plan.get("tool_name"), plan.get("arguments")], sort_keys=True)
    except (TypeError, ValueError):
        return None


def reuse_for_plan(
    raw: str,
    stored_plan: Mapping[str, Any] | None,
    plan: Mapping[str, Any] | None,
    profile: DataProfile | None,
    *,
    provenance: Literal["cached", "semantic_cached"],
) -> ChatResponse | None:
    """Reuse an answer recorded for another question only through an identical plan.

    Canonical and history entries may carry provider prose about the question
    that produced them. Their typed data depends on the stored plan alone, so
    reuse requires every argument (titles and labels included) to match, keeps
    that data and rebuilds the sentence this plan's local answer would say.
    Anything unproven is a miss, never a replay of the stored narrative.
    """
    intent = _intent(plan)
    if intent is None or intent != _intent(stored_plan) or not cacheable_envelope(raw):
        return None
    response = hydrate_cached_response(raw, provenance=provenance)
    narrative = plan_narrative(plan, response.template_id, response.data, profile)
    if narrative is None:
        return None
    response.narrative = narrative
    return response


def stored_provenance(raw: str) -> str:
    """Return how a stored envelope was produced, before a replay relabels it.

    Always a string, so an exact replay with a missing label is never mistaken
    for a fresh answer by :func:`shares_plan_text`.
    """
    try:
        provenance = json.loads(raw)["metadata"]["provenance"]
    except (ValueError, TypeError, KeyError):
        return "unknown"
    return provenance if isinstance(provenance, str) else "unknown"


def shares_plan_text(response: ChatResponse, replayed_provenance: str | None) -> bool:
    """Return whether an answer may fill the canonical slot that other questions reuse.

    ``replayed_provenance`` is the stored label of an exact replay, or ``None``
    for any other answer. An exact replay carries text written for its own
    question, so it refreshes the slot only when that text was stored as a
    local answer. A fresh provider-planned answer never does; plan-keyed
    reuses were reworded locally.
    """
    if replayed_provenance is not None:
        return replayed_provenance == "deterministic_local"
    return response.metadata.provenance != "remote_planned"
