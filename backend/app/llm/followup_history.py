"""Shared follow-up history loading and plan validation for HTTP and CLI chat."""

from __future__ import annotations

import json
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any

from app.analytics.metric_catalog import catalog_for_apple_type
from app.llm.cache_keys import trusted_snapshot_plan
from app.llm.followups import (
    ASK_AGAIN_MESSAGE,
    UNUSABLE_PARENT_MESSAGE,
    FollowupContext,
    followup_clarification,
    followup_disambiguation,
    is_prior_period_followup,
    is_valid_sleep_trend_args,
    metric_average_edit_guidance,
    resolve_followup,
    step_total_comparison_guidance,
    valid_step_total_bounds,
)
from app.llm.local_planner import (
    is_independent_data_source_request,
    names_data_source,
    plan_drops_requested_activity,
    saved_ranking_is_current,
    saved_summary_scope_is_current,
)
from app.llm.tools import TOOL_NAMES, normalize_metric_id
from app.state.app_state import AppStateRepository

_SLEEP_GUIDANCE = (
    "This chart shows measured sleep interval coverage, including awake and in-bed records. "
    "It does not measure time asleep. I can group it by day, week, or month. "
    "I can't compare sleep periods or interpret sleep stages."
)
SKIPPED_REQUEST_MESSAGE = (
    "Which result should I use? Choose “Ask about this answer” on an earlier result, "
    "or ask again with the metric and dates."
)
_DATA_TOOLS = frozenset(TOOL_NAMES) - {"get_fallback_answer"}
# Arguments that only change how the same measurements are shown.
_VIEW_ARGUMENTS = frozenset({"granularity", "title", "distance_unit"})


@dataclass(frozen=True)
class FollowupResolution:
    """Server-resolved follow-up outcome for one conversation and import."""

    plan: dict[str, Any] | None = None
    clarification: str | None = None
    resolved_parent_turn_id: str | None = None


def _parse_followup_context(
    turn: Mapping[str, object],
    dataset_version_id: str,
) -> FollowupContext | None:
    """Parse one completed non-fallback turn into a trusted follow-up context."""
    raw_plan = turn.get("canonical_plan_json")
    if not isinstance(raw_plan, str) or not trusted_snapshot_plan(raw_plan):
        return None
    # trusted_snapshot_plan has checked the JSON envelope and both contracts.
    plan = json.loads(raw_plan)
    tool_name = plan.get("tool_name")
    arguments = plan.get("arguments")
    if (
        not isinstance(tool_name, str)
        or not tool_name
        or tool_name == "get_fallback_answer"
        or not isinstance(arguments, dict)
    ):
        return None
    raw_turn_id = turn.get("id")
    turn_id = (
        raw_turn_id
        if isinstance(raw_turn_id, str) and raw_turn_id and raw_turn_id == raw_turn_id.strip()
        else None
    )
    raw_question = turn.get("question")
    question = raw_question if isinstance(raw_question, str) else ""
    # Saved totals keep the activity scope their planner chose, even after a planner fix,
    # unless the current rules reject it. Saved calorie rankings and invalid step-total
    # bounds are never reused. An answer that already lost the source or the one workout
    # type its question named, as optional-provider plans could, is never edited either,
    # so no edit widens it further.
    if tool_name == "get_period_summary":
        reusable = saved_summary_scope_is_current(question, arguments.get("activity_type"))
    elif tool_name == "get_top_workouts":
        reusable = saved_ranking_is_current(question)
    elif tool_name == "get_step_total":
        reusable = valid_step_total_bounds(arguments) is not None
    elif tool_name == "get_metric_average":
        reusable = metric_average_edit_guidance(arguments) is not None
    else:
        reusable = True
    reusable = reusable and not (
        names_data_source(question) or plan_drops_requested_activity(question, tool_name, arguments)
    )
    return FollowupContext(
        dataset_version_id, tool_name, dict(arguments), turn_id, question, reusable=reusable
    )


def _measured_scope(tool_name: str, arguments: Mapping[str, object]) -> tuple[str, str]:
    """Return what a plan measures, ignoring how its result is grouped, titled or shown."""
    scope = {
        key: value
        for key, value in arguments.items()
        if key not in _VIEW_ARGUMENTS and value is not None
    }
    if tool_name == "get_step_total":
        tool_name, scope = "get_trend", {**scope, "metric_id": "steps"}
    metric = scope.get("metric_id")
    if tool_name == "get_trend" and isinstance(metric, str):
        normalized = normalize_metric_id(metric)
        item = catalog_for_apple_type(normalized)
        scope["metric_id"] = item.id if item is not None else normalized
    return tool_name, json.dumps(scope, sort_keys=True, default=str)


def _failed_request_scope(turn: Mapping[str, object]) -> tuple[str, str] | None:
    """Return what a failed turn requested when it was a complete question of its own.

    Its saved plan must be a trusted data request outside the edit grammar, or a
    trusted local refusal for an independent source-scoped data request. Edits are
    planned only from questions in that grammar, so a data plan outside it came from
    the question itself, never from an earlier answer.
    """
    raw_plan = turn.get("canonical_plan_json")
    question = turn.get("question")
    if not isinstance(question, str) or not question.strip() or not trusted_snapshot_plan(raw_plan):
        return None
    plan = json.loads(str(raw_plan))
    tool_name, arguments = plan.get("tool_name"), plan.get("arguments")
    if not isinstance(tool_name, str) or not isinstance(arguments, dict):
        return None
    if tool_name in _DATA_TOOLS:
        return (
            _measured_scope(tool_name, arguments)
            if followup_clarification(question) is None
            else None
        )
    if tool_name == "get_fallback_answer" and is_independent_data_source_request(question):
        return ("get_fallback_answer", "data_source")
    return None


def _skips_failed_request(
    context: FollowupContext, later_failed: list[Mapping[str, object]]
) -> bool:
    """Return whether using this answer would skip a later, different failed request."""
    scope = _measured_scope(context.tool_name, context.arguments)
    return any(
        (failed := _failed_request_scope(turn)) is not None and failed != scope
        for turn in later_failed
    )


def resolve_conversation_followup(
    repository: AppStateRepository,
    conversation_id: str,
    dataset_version_id: str,
    question: str,
    *,
    parent_turn_id: str | None,
    local_plan: Mapping[str, object] | None,
) -> FollowupResolution:
    """Return a scoped edit with its trusted parent turn ID, a clarification, or neither.

    Only HTTP requests may infer a parent. One-shot and interactive CLI
    requests enter here only when they have an explicit turn ID. An inferred
    parent is refused when a later question of its own asked for other data
    and failed, so the edit never silently answers the older question.
    """
    if names_data_source(question):
        # No answer keeps a recording source, so neither an edit nor another selected
        # answer can honor one. The local planner explains the limit instead.
        return FollowupResolution()
    turns = repository.conversation_plan_turns(
        conversation_id,
        dataset_version_id,
        parent_turn_id=parent_turn_id,
        include_failed=parent_turn_id is None,
    )
    contexts: list[FollowupContext] = []
    # Failed turns after the latest answer. They are never parents, but an
    # unselected edit must not silently skip one that asked for other data.
    later_failed: list[Mapping[str, object]] = []
    for turn in turns:
        if turn.get("cache_outcome") == "fallback":
            later_failed.append(turn)
        elif (context := _parse_followup_context(turn, dataset_version_id)) is not None:
            contexts.append(context)
            later_failed.clear()
    if parent_turn_id is not None and (len(contexts) != 1 or not contexts[0].reusable):
        return FollowupResolution(clarification=UNUSABLE_PARENT_MESSAGE)
    edit = resolve_followup(question, contexts, dataset_version_id)
    # The selected or only answer is a step total: explain why it is not compared.
    guidance = (
        step_total_comparison_guidance(contexts[0].arguments)
        if edit is None
        and len(contexts) == 1
        and contexts[0].reusable
        and contexts[0].tool_name == "get_step_total"
        and is_prior_period_followup(question)
        else None
    )
    # A selected or only average explains each edit, since none is planned or suggested.
    # A complete question of its own still gets its own answer.
    if (
        edit is None
        and len(contexts) == 1
        and contexts[0].reusable
        and contexts[0].tool_name == "get_metric_average"
        and followup_clarification(question) is not None
        and (local_plan is None or local_plan.get("tool_name") == "get_fallback_answer")
    ):
        guidance = metric_average_edit_guidance(contexts[0].arguments)
    if (
        (edit is not None or guidance is not None)
        and later_failed
        and _skips_failed_request(contexts[0], later_failed)
    ):
        average = contexts[0].tool_name == "get_metric_average"
        return FollowupResolution(
            clarification=ASK_AGAIN_MESSAGE if average else SKIPPED_REQUEST_MESSAGE
        )
    if edit is not None:
        resolved_parent = contexts[0].turn_id if len(contexts) == 1 else None
        if parent_turn_id is not None and resolved_parent != parent_turn_id:
            resolved_parent = None
        return FollowupResolution(plan=edit, resolved_parent_turn_id=resolved_parent)
    if guidance is not None:
        return FollowupResolution(
            plan={
                "tool_name": "get_fallback_answer",
                "arguments": {"text": guidance, "reason": "clarification_needed"},
            }
        )
    if parent_turn_id is None:
        return FollowupResolution(
            clarification=followup_disambiguation(question, contexts, dataset_version_id)
        )
    if contexts[0].tool_name == "get_sleep_trend":
        if not is_valid_sleep_trend_args(contexts[0].arguments):
            return FollowupResolution(clarification=UNUSABLE_PARENT_MESSAGE)
        # “Is that normal?” has no sleep keywords, and prior-period comparison
        # otherwise falls back to generic guidance that implies explicit dates
        # enable sleep comparison. Keep both local while complete plans still run.
        if local_plan is None or is_prior_period_followup(question):
            return FollowupResolution(
                plan={
                    "tool_name": "get_fallback_answer",
                    "arguments": {"text": _SLEEP_GUIDANCE, "reason": "clarification_needed"},
                }
            )
    return FollowupResolution()


def plan_conversation_followup(
    repository: AppStateRepository,
    conversation_id: str,
    dataset_version_id: str,
    question: str,
    *,
    parent_turn_id: str | None,
    local_plan: Mapping[str, object] | None,
) -> tuple[dict[str, Any] | None, str | None]:
    """Return a scoped edit, a clarification, or neither for a new question."""
    resolved = resolve_conversation_followup(
        repository,
        conversation_id,
        dataset_version_id,
        question,
        parent_turn_id=parent_turn_id,
        local_plan=local_plan,
    )
    return resolved.plan, resolved.clarification
