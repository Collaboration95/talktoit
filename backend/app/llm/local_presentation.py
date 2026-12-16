"""Local post-projection presentation helpers for standalone workout answers."""

from __future__ import annotations

import re
from collections.abc import Callable, Mapping
from datetime import date, timedelta
from typing import Any

from app.db.data_profile import (
    DataProfile,
    activity_type_key,
    display_activity_type,
    normalise_activity_type,
)
from app.db.queries import miles_from_meters
from app.llm.answer_facts import (
    deterministic_narrative,
    has_positive_distance,
    has_subunit_average,
    metric_average_narrative,
    miles_fact,
    narration_facts,
    ranked_list_body,
    recent_workouts_narrative,
    recorded_distance_meters,
    step_total_narrative,
    workout_coverage,
)
from app.presentation import format_date, format_date_span, format_label, parse_iso_day

# Templates whose local sentence comes from the result alone and is never narrated.
RESULT_NARRATIVES: dict[str, Callable[[dict[str, Any]], str]] = {
    "recent_workouts": recent_workouts_narrative,
    "step_total": step_total_narrative,
    "metric_average": metric_average_narrative,
}
# Templates worded from their plan and approved facts by present_local_response.
_PRESENTED_TEMPLATES = frozenset(
    {"workout_card", "ranked_list", "trend_chart", "period_summary", "comparison"}
)

# Canonical activities covered by data_profile._ACTIVITY_ALIASES and vocabulary.
_CANONICAL_ACTIVITIES = {
    activity_type_key(name): display_activity_type(name)
    for name in ("Running", "Cycling", "TraditionalStrengthTraining", "Walking", "StairClimbing")
}
_RANKED_SUBJECTS = {"Running": "Runs", "Cycling": "Rides"}
_RANKED_METRICS = {
    "distance": "distance",
    "duration": "duration",
    "avg_hr": "average heart rate",
    "energy": "energy",
}
_UNSAFE_TEXT_RE = re.compile(
    r"https?://|file://|\bwww\.|\bHK\w*(?:TypeIdentifier|ActivityType)|\bcom\.apple\."
    r"|[{}\[\]]|\b[a-f0-9]{16,}\b|\b[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\b"
    r"|\bworkout_?id\b|(?:^|[\s\"'(])(?:[.~]{0,2}/[\w.-]+|[A-Za-z]:\\)",
    re.IGNORECASE,
)
_GENERIC_EMPTY_FALLBACK = (
    "No matching measurements were found. Try a wider date range, "
    "another metric or workout type, or check available data in Settings."
)


def _is_safe_text(text: str) -> bool:
    cleaned = text.strip()
    return bool(cleaned) and cleaned.isprintable() and _UNSAFE_TEXT_RE.search(cleaned) is None


def _requested_miles(args: dict[str, Any], data: dict[str, Any]) -> dict[str, object] | None:
    """Convert the answer's unrounded recorded distance when the local plan asked for miles.

    The workout card holds metres and the period summary its exact km total; either is
    converted once here, never from a rounded display value.
    """
    if args.get("distance_unit") != "mi":
        return None
    meters = recorded_distance_meters(data)
    return miles_fact(None if meters is None else miles_from_meters(meters))


def resolve_display_activity(raw_activity: object, data_profile: DataProfile | None) -> str | None:
    """Resolve a tool activity filter to a safe local display label or ``None``."""
    if not isinstance(raw_activity, str) or not (key := activity_type_key(raw_activity)):
        return None
    if data_profile is not None:
        for name in data_profile.workout_types:
            if normalise_activity_type(name) == key:
                return name if _is_safe_text(name) else None
    return _CANONICAL_ACTIVITIES.get(key)


def empty_ranked_fallback_text(
    args: dict[str, Any] | None, data_profile: DataProfile | None
) -> str:
    """Build a safe scoped empty-state message for ranked workout queries."""
    if not isinstance(args, dict):
        return _GENERIC_EMPTY_FALLBACK
    activity = resolve_display_activity(args.get("activity_type"), data_profile)
    metric = _RANKED_METRICS.get(str(args.get("metric", "")))
    span = format_date_span(args.get("start_date"), args.get("end_date"))
    if not span:
        scope = ""
    elif span.startswith(("From ", "Through ")):
        scope = f" {span[0].lower()}{span[1:]}"
    else:
        scope = f" from {span}" if " to " in span else f" on {span}"

    if activity:
        lower = activity.strip().lower()
        noun = (
            lower
            if lower.endswith(" workouts")
            else (f"{lower}s" if lower.endswith(" workout") else f"{lower} workouts")
        )
        detail = f" with {metric} data" if metric else ""
        hint = "another metric or workout type" if metric else "another workout type"
        return f"No matching {noun}{detail} were found{scope}. Try a wider date range or {hint}."
    if scope:
        return (
            f"No matching workouts were found{scope}. Try a wider date range, "
            "another metric or workout type, or check available data in Settings."
        )
    return _GENERIC_EMPTY_FALLBACK


def _present_ranked_list(
    args: dict[str, Any], presented: dict[str, Any], data_profile: DataProfile | None
) -> tuple[dict[str, Any], str]:
    activity = resolve_display_activity(args.get("activity_type"), data_profile)
    if activity is None and data_profile is not None:
        rows = presented.get("rows")
        if isinstance(rows, list) and rows and isinstance(rows[0], dict):
            raw_label = rows[0].get("label")
            if isinstance(raw_label, str) and " — " in raw_label:
                activity = resolve_display_activity(raw_label.rpartition(" — ")[0], data_profile)
    metric = _RANKED_METRICS.get(str(args.get("metric", "")))
    subject = _RANKED_SUBJECTS.get(activity, activity) if activity else "Workouts"
    presented["title"] = f"{subject} by {metric}" if metric else "Ranked workouts"

    start_day, end_day = parse_iso_day(args.get("start_date")), parse_iso_day(args.get("end_date"))
    span = format_date_span(args.get("start_date"), args.get("end_date"))
    if not span or start_day == date.min or end_day == date.max:
        start_day = end_day = None
        span = ""
    for key, day in (("period_start", start_day), ("period_end", end_day)):
        if day is not None:
            presented[key] = day.isoformat()
        else:
            presented.pop(key, None)

    prefix = " · ".join(part for part in (presented["title"], span) if part)
    body = ranked_list_body(presented)
    return presented, (f"{prefix} · {body}" if prefix else body)


def _present_period_summary(
    args: dict[str, Any], presented: dict[str, Any], data_profile: DataProfile | None
) -> tuple[dict[str, Any], str]:
    start_day = parse_iso_day(presented.get("period_start"))
    end_day = parse_iso_day(presented.get("period_end"))
    span = format_date_span(start_day, end_day)
    raw_activity = args.get("activity_type")
    activity_label: str | None = None
    if raw_activity is not None:
        activity_label = resolve_display_activity(raw_activity, data_profile) or "Filtered workouts"
        presented["title"] = f"{activity_label} summary"
    elif start_day is not None and end_day is not None and start_day <= end_day:
        full_month = (
            start_day.day == 1
            and (start_day.year, start_day.month) == (end_day.year, end_day.month)
            and end_day < date.max
            and (end_day + timedelta(days=1)).day == 1
        )
        default_title = start_day.strftime("%B %Y") if full_month else span
        raw_title = args.get("title")
        supplied = raw_title.strip() if isinstance(raw_title, str) else ""
        bare_months = {
            start_day.strftime("%B %Y").casefold(),
            format_date(start_day).split(" ", 1)[1].casefold(),
            start_day.strftime("%Y-%m"),
        }
        if not supplied or not _is_safe_text(supplied):
            presented["title"] = default_title
        elif not full_month and supplied.casefold() in bare_months:
            presented["title"] = span
        else:
            presented["title"] = format_label(supplied)
    base = deterministic_narrative(
        "period_summary",
        narration_facts("period_summary", presented),
        miles=_requested_miles(args, presented),
        positive_distance=has_positive_distance(presented),
        coverage=workout_coverage("period_summary", presented),
    )
    if activity_label:
        body = base.removeprefix(f"{span} · ") if span else base
        prefix = " · ".join(part for part in (span, activity_label) if part)
        return presented, f"{prefix} · {body}"
    return presented, base


def _present_comparison(
    args: dict[str, Any], presented: dict[str, Any], data_profile: DataProfile | None
) -> tuple[dict[str, Any], str]:
    this_span = format_date_span(args.get("this_start"), args.get("this_end"))
    last_span = format_date_span(args.get("last_start"), args.get("last_end"))
    activity_label: str | None = None
    if this_span and last_span:
        presented["this_period_label"] = this_span
        presented["last_period_label"] = last_span
        if args.get("activity_type") is None:
            presented["title"] = f"All Activities: {this_span} vs {last_span}"
        else:
            activity_label = (
                resolve_display_activity(args.get("activity_type"), data_profile)
                or "Filtered workouts"
            )
            presented["title"] = f"{activity_label}: {this_span} vs {last_span}"
    base = deterministic_narrative(
        "comparison",
        narration_facts("comparison", presented),
        coverage=workout_coverage("comparison", presented),
    )
    return presented, (f"{activity_label} · {base}" if activity_label else base)


def present_local_response(
    tool_name: str,
    args: dict[str, Any],
    template_id: str,
    data: dict[str, Any],
    data_profile: DataProfile | None,
) -> tuple[dict[str, Any], str]:
    """Apply local standalone titles, date scope, and grounded narrative after projection."""
    presented = dict(data)
    if template_id == "ranked_list" and tool_name == "get_top_workouts":
        return _present_ranked_list(args, presented, data_profile)
    if template_id == "period_summary" and tool_name == "get_period_summary":
        return _present_period_summary(args, presented, data_profile)
    if has_subunit_average(template_id, presented):
        return presented, "A positive average that rounds to zero is shown as less than 1."
    if (
        template_id == "comparison"
        and tool_name == "get_comparison"
        and args.get("metric_ids") is None
    ):
        return _present_comparison(args, presented, data_profile)
    card = template_id == "workout_card"
    miles = _requested_miles(args, presented) if card else None
    facts = narration_facts(template_id, presented)
    return presented, deterministic_narrative(
        template_id,
        facts,
        miles=miles,
        positive_distance=card and has_positive_distance(presented),
        coverage=workout_coverage(template_id, presented),
    )


def local_answer_text(
    tool_name: str,
    args: dict[str, Any],
    template_id: str,
    data: dict[str, Any],
    data_profile: DataProfile | None,
) -> tuple[dict[str, Any], str]:
    """Return the presented data and local sentence for one non-empty validated result.

    Fresh local answers, the provider path's own fallback wording and answers
    reused through an identical plan all use this, so they cannot drift apart.
    """
    if (worded := RESULT_NARRATIVES.get(template_id)) is not None:
        return data, worded(data)
    facts = narration_facts(template_id, data)
    if not facts:
        return data, deterministic_narrative(template_id, facts)
    return present_local_response(tool_name, args, template_id, data, data_profile)


def plan_narrative(
    plan: Mapping[str, Any] | None,
    template_id: str,
    data: dict[str, Any],
    data_profile: DataProfile | None,
) -> str | None:
    """Reword data reused through ``plan`` exactly as a fresh local answer would.

    Returns ``None`` (a safe miss) when the plan cannot have produced this
    template or the template has no registered local wording.
    """
    from app.llm.tools import TOOL_TEMPLATE_IDS

    if not isinstance(plan, Mapping):
        return None
    tool_name, args = plan.get("tool_name"), plan.get("arguments")
    if (
        not isinstance(tool_name, str)
        or not isinstance(args, dict)
        or TOOL_TEMPLATE_IDS.get(tool_name) != template_id
        or (template_id not in RESULT_NARRATIVES and template_id not in _PRESENTED_TEMPLATES)
    ):
        return None
    return local_answer_text(tool_name, dict(args), template_id, data, data_profile)[1]
