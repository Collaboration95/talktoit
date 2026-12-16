"""Interactive terminal follow-up hints and compact fallback wording."""

from __future__ import annotations

from collections.abc import Sequence
from typing import get_args

from app.llm.followups import followup_clarification
from app.models.chat import ChatResponse, FollowupSuggestion

MAX_FOLLOWUP_SUGGESTIONS = 3
ALLOWED_FOLLOWUP_SUGGESTIONS: frozenset[str] = frozenset(get_args(FollowupSuggestion.__value__))

_INCOMPATIBLE_FOLLOWUP_GUIDANCE = (
    "That change didn't apply. Ask the full question with the change included."
)
_NO_ACTIVE_PARENT_GUIDANCE = (
    "Start with a full question, then try a follow-up shown with the answer."
)
_RESUMED_UNSELECTED_GUIDANCE = (
    "No answer is selected. Ask a full question to start again. "
    "To choose a saved answer, use --conversation-id and --parent-turn-id together."
)
_UNSAVED_FOLLOWUP_GUIDANCE = "Ask a complete question that includes the change you want."


def format_followup_hint(response: ChatResponse) -> str | None:
    """Format up to 3 vetted literal suggestions for a saved non-fallback answer."""
    if (
        response.template_id == "fallback"
        or not response.metadata.turn_id
        or not response.metadata.dataset_version_id
    ):
        return None
    items = _filter_suggestions(response.metadata.followup_suggestions)
    if not items:
        return None
    label = "Follow-up" if len(items) == 1 else "Follow-ups"
    return f"{label}: {' · '.join(items)}"


def adapt_interactive_response(
    response: ChatResponse,
    *,
    question: str,
    had_parent: bool = False,
    resumed_without_parent: bool = False,
) -> ChatResponse:
    """Return a render-only copy for verified interactive follow-up clarification fallbacks."""
    if response.template_id != "fallback" or response.data.get("reason") != "clarification_needed":
        return response
    expected = followup_clarification(question)
    if expected is None:
        return response
    raw_text = response.narrative or response.data.get("text")
    if raw_text != expected:
        return response

    saved_turn = bool(response.metadata.turn_id and response.metadata.dataset_version_id)
    if had_parent and saved_turn:
        guidance = _INCOMPATIBLE_FOLLOWUP_GUIDANCE
    elif resumed_without_parent and saved_turn:
        guidance = _RESUMED_UNSELECTED_GUIDANCE
    elif saved_turn:
        guidance = _NO_ACTIVE_PARENT_GUIDANCE
    else:
        guidance = _UNSAVED_FOLLOWUP_GUIDANCE
    return response.model_copy(
        update={
            "narrative": guidance,
            "data": {**response.data, "text": guidance},
        }
    )


def _filter_suggestions(values: Sequence[object]) -> tuple[str, ...]:
    filtered: list[str] = []
    for item in values:
        if type(item) is str and item in ALLOWED_FOLLOWUP_SUGGESTIONS and item not in filtered:
            filtered.append(item)
            if len(filtered) == MAX_FOLLOWUP_SUGGESTIONS:
                break
    return tuple(filtered)
