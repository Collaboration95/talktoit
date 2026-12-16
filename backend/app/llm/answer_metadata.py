"""Bind an answer to its local import and offer edits supported by the executed plan."""

from __future__ import annotations

from datetime import date, timedelta
from typing import TYPE_CHECKING, Any

from app.db.data_profile import DataProfile, activity_type_key
from app.llm.cache_policy import cacheable_response, serialize_for_cache
from app.llm.followups import FollowupContext, resolve_followup, valid_step_total_bounds
from app.llm.tools import TOOL_TEMPLATE_IDS
from app.models.chat import ChatResponse, FollowupSuggestion

if TYPE_CHECKING:
    from app.state.app_state import DatasetVersion

_COMPARE: FollowupSuggestion = "Compare to previous period"
_REGROUP: dict[str, FollowupSuggestion] = {
    "day": "By day",
    "week": "By week",
    "month": "By month",
}
_ACTIVITY: dict[str, FollowupSuggestion] = {
    "running": "Only runs",
    "cycling": "Only rides",
    "traditionalstrengthtraining": "Only strength workouts",
}


def _has_several_buckets(start: date, end: date, unit: str) -> bool:
    """Skip a regrouped view that would repeat a total as one bucket."""
    if unit == "week":
        return start - timedelta(days=start.weekday()) != end - timedelta(days=end.weekday())
    if unit == "month":
        return (start.year, start.month) != (end.year, end.month)
    return start != end


def _suggestions(
    response: ChatResponse,
    plan: dict[str, Any] | None,
    active: DatasetVersion,
    profile: DataProfile | None,
) -> list[FollowupSuggestion]:
    """Use only the parent's validated scope and existing import metadata.

    Exact cache hits skip profiling. The cached list carries the import's
    available activity options only. Re-check every candidate against the
    plan, including on cache hits, without scanning any workout rows.
    """
    if not plan or not cacheable_response(response):
        return []
    tool, args = plan.get("tool_name"), plan.get("arguments")
    if (
        not isinstance(tool, str)
        or TOOL_TEMPLATE_IDS.get(tool) != response.template_id
        or not isinstance(args, dict)
    ):
        return []

    options: list[FollowupSuggestion] = []
    if response.template_id in {"period_summary", "trend_chart"}:
        options.append(_COMPARE)
    if response.template_id == "trend_chart" and args.get("start_date") != args.get("end_date"):
        options.extend(text for unit, text in _REGROUP.items() if unit != args.get("granularity"))
    if response.template_id == "step_total" and (bounds := valid_step_total_bounds(args)):
        # A comparison would average steps per observed day, so totals offer views only.
        options.extend(
            text for unit, text in _REGROUP.items() if _has_several_buckets(*bounds, unit)
        )
    if response.template_id in {"ranked_list", "recent_workouts", "period_summary", "comparison"}:
        selected = args.get("activity_type")
        current = activity_type_key(selected) if isinstance(selected, str) else ""
        if profile is not None:
            available = {activity_type_key(name) for name in profile.workout_types}
        else:
            cached = response.metadata.followup_suggestions
            available = {key for key, text in _ACTIVITY.items() if text in cached}
        options.extend(
            text for key, text in _ACTIVITY.items() if key in available and key != current
        )

    context = FollowupContext(active.id, tool, args)
    suggestions: list[FollowupSuggestion] = []
    for text in options:
        edit = resolve_followup(text, [context], active.id)
        if edit is None:
            continue
        if text == _COMPARE and active.coverage_start:
            if edit["arguments"]["last_end"] < active.coverage_start:
                continue
        suggestions.append(text)
        if len(suggestions) == 3:
            break
    return suggestions


_LOCAL_FOLLOWUP_PROVENANCES = frozenset({"deterministic_local", "cached", "semantic_cached"})


def _bound_parent_turn_id(
    response: ChatResponse,
    *,
    active: DatasetVersion | None,
    turn_id: str | None,
    resolved_parent_turn_id: str | None,
) -> str | None:
    """Bind a server-resolved parent only to a successful, persisted local answer."""
    if (
        active is None
        or not isinstance(turn_id, str)
        or not turn_id
        or turn_id != turn_id.strip()
        or not isinstance(resolved_parent_turn_id, str)
        or not resolved_parent_turn_id
        or resolved_parent_turn_id != resolved_parent_turn_id.strip()
        or resolved_parent_turn_id == turn_id
        or not cacheable_response(response)
        or response.metadata.provenance not in _LOCAL_FOLLOWUP_PROVENANCES
    ):
        return None
    return resolved_parent_turn_id


def bind_answer_metadata(
    response: ChatResponse,
    *,
    active: DatasetVersion | None,
    turn_id: str | None,
    plan: dict[str, Any] | None,
    profile: DataProfile | None,
    cacheable: bool,
    resolved_parent_turn_id: str | None = None,
) -> str | None:
    """Set per-turn metadata and return the optional conversation-independent cache payload."""
    metadata = response.metadata
    metadata.turn_id = turn_id
    metadata.resolved_parent_turn_id = _bound_parent_turn_id(
        response,
        active=active,
        turn_id=turn_id,
        resolved_parent_turn_id=resolved_parent_turn_id,
    )
    if active is not None:
        metadata.dataset_version_id = active.id
        metadata.coverage_start = active.coverage_start
        metadata.coverage_end = active.coverage_end
        metadata.generated_at = active.activated_at
        metadata.followup_suggestions = _suggestions(response, plan, active, profile)
    payload = serialize_for_cache(response) if cacheable else None
    # A standalone request may warm the cache for a future conversation, but
    # has no turn of its own that could accept one of these edits.
    if not turn_id or active is None:
        metadata.followup_suggestions = []
    return payload
