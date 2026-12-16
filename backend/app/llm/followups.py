"""Deterministic, privacy-safe follow-up planning from structured local intent."""

from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import date, timedelta
from typing import Any

from app.analytics.metric_catalog import catalog_for_apple_type
from app.db.data_profile import normalise_activity_type
from app.llm.local_planner_terms import (
    GRANULARITIES,
    TREND_METRIC_PATTERN,
    TREND_METRICS,
    normalize_request,
)
from app.llm.tools import normalize_metric_id, validate_strict_tool_args
from app.llm.vocabulary import ACTIVITY_TERM_PATTERN, activity_type_for_term
from app.presentation import AVERAGE_WORDS, format_date, format_date_range

_UNIT = r"(?:by\s+(?P<by_unit>day|week|month)|(?P<adv_unit>daily|weekly|monthly))"
_METRIC = rf"(?P<metric>{TREND_METRIC_PATTERN})"
_ACTIVITY = rf"(?P<activity>(?:{ACTIVITY_TERM_PATTERN}|[a-z]+)(?:\s+(?:workouts?|sessions?))?)"
_PRIOR_PERIOD_RE = re.compile(
    r"compare(?:\s+(?:that|it|this))?\s+(?:to|with|against|vs\.?|versus)\s+"
    r"(?:the\s+)?(?:prior|previous)\s+period"
)
_REGROUP_PATTERNS = (
    re.compile(_UNIT),
    re.compile(rf"(?:re)?group(?:\s+(?:that|it|this))?\s+{_UNIT}(?:\s+instead)?"),
    re.compile(rf"(?:show|plot|chart|view)\s+(?:that|it|this)\s+{_UNIT}(?:\s+instead)?"),
    re.compile(
        rf"(?:(?:show|plot|chart|view|(?:re)?group)\s+)?(?:(?:my\s+)?{_METRIC}\s+)?{_UNIT}\s+instead"
    ),
)
_ACTIVITY_EDIT_PREFIX = (
    r"(?:(?:show|keep|list)(?:\s+me)?\s+|(?:show|keep)\s+(?:that|it|this)\s+(?:for\s+)?)?"
)
_ACTIVITY_EDIT_PATTERNS = (
    re.compile(rf"{_ACTIVITY_EDIT_PREFIX}only\s+(?:my\s+)?{_ACTIVITY}"),
    re.compile(rf"{_ACTIVITY_EDIT_PREFIX}(?:my\s+)?{_ACTIVITY}\s+only"),
    re.compile(
        rf"(?:filter|restrict|limit)(?:\s+(?:that|it|this))?\s+to\s+"
        rf"(?:only\s+)?(?:my\s+)?{_ACTIVITY}(?:\s+only)?"
    ),
)
_REFERENCE_RE = re.compile(r"(?:compare|what about|show) (?:that|it|this)|open selected")
# Even unsupported edits must not fall through to a fresh measurement or a provider.
_EDIT_PREFIX = re.compile(
    r"(?:(?:re)?group by|by (?:day|week|month|hour|quarter|year)|"
    r"(?:compare|do|(?:re)?group|show|plot|chart|graph|display|view) "
    r"(?:that|it|this(?! (?:week|month|year)\b))|"
    r"compare (?:to|with|against|vs\.?|versus) (?:the )?(?:prior|previous) period|"
    r"(?:(?:show|keep|list) (?:me )?)?only|(?:filter|restrict|limit) (?:to|by|that|it|this))\b"
)
# These shapes only *clarify* a rejected edit. They never supply filters or dates.
_ONLY_ITEM = (
    r"(?:(?:my|that|this|the|last|latest|previous|indoor|outdoor|top|not|no|\d+) ){0,2}"
    rf"(?:{TREND_METRIC_PATTERN}|strength training|[a-z]{{2,}})"
    r"(?: (?:workouts?|sessions?|runs?|rides?|#?\d+))?"
)
_BARE_ONLY_RE = re.compile(
    rf"{_ACTIVITY_EDIT_PREFIX}{_ONLY_ITEM}"
    # Don't backtrack through lists whose items match both a metric and a plain word.
    rf"(?: *(?:, *(?:and|or)\b|[,/&+]|\b(?:and|or|not|no)\b) *{_ONLY_ITEM})*+"
    r"(?: (?:yesterday|today|(?:last|this|by) (?:\d+ )?(?:days?|weeks?|months?|years?)|"
    r"(?:on|in|from) (?:[\d-]+|(?:\d+ )?[a-z]+(?: \d+)?)))? only"
)
_REGROUP_TIME_UNIT = r"(?:second|minute|hour|day|night|week|month|quarter|year)s?"
_REGROUP_UNIT_ATOM = (
    rf"(?:by (?:\d+ )?{_REGROUP_TIME_UNIT}|"
    r"minutely|hourly|daily|nightly|weekly|monthly|quarterly|yearly)"
)
_WORKOUT_ONLY_WORD = (
    r"(?:runs?|running|jogs?|jogging|bikes?|biking|cycles?|cycling|rides?|riding|"
    r"gym|weights?|weightlifting|strength(?: training)?|"
    r"swims?|swimming|walks?|walking|hikes?|hiking|rowing|yoga|pilates|"
    r"workouts?|sessions?)(?: (?:workouts?|sessions?|rides?|runs?))?"
)
_MONTH = (
    r"(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|"
    r"jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)"
)
_MIXED_DATE_TAIL = (
    r"(?:today|yesterday|year to date)\b"
    r"|(?:last|this|past|previous|prior) (?:\d+ )?(?:days?|weeks?|months?|years?)\b"
    r"|\d{4}(?:[-/]\d{1,2}(?:[-/]\d{1,2})?)?\b"
    rf"|(?:from|between) (?:\d|{_MONTH}\b|(?:last|this|yesterday|today)\b)"
    rf"|on (?:the )?(?:\d|{_MONTH}\b)"
    r"|(?:in|for|during|over) "
    rf"(?:(?:the )?(?:last|past|this|previous|prior)\b|\d{{4}}\b|{_MONTH}\b)"
)
_MIXED_QUERY_TAIL = (
    r"(?:show|plot|chart|graph|display|view|see|list|get|keep|compare|filter|restrict|limit|"
    r"only|top|longest|(?:re)?group|instead)\b"
    rf"|by (?:(?:\d+ )?{_REGROUP_TIME_UNIT}|"
    r"distance|duration|energy|calories?|heart|hr|pace|speed)\b"
    rf"|(?:(?:my|the) )?(?:last|latest|most recent|recent|previous|prior|top|longest) "
    rf"(?:(?:\d+ )?(?:long )?{_WORKOUT_ONLY_WORD}|{TREND_METRIC_PATTERN}|sleep)\b"
    r"|(?:how (?:many|was|is|has|have|much|long|did)|what (?:was|were|is|are)|when was)\b"
)
_MIXED_CONJUNCTION = r"(?:(?:and|or|but)(?: then)?|then|also)"
_MIXED_FILTER_OP = r"(?:not|no|without|except|plus|vs\.?|versus|with|for)"
_MIXED_TARGET = (
    rf"(?:(?:my|the|indoor|outdoor) )?(?:{TREND_METRIC_PATTERN}|sleep|{_WORKOUT_ONLY_WORD})\b"
)
_MIXED_TAIL_CORE = (
    rf"(?:{_MIXED_DATE_TAIL}|{_MIXED_QUERY_TAIL}"
    r"|(?:daily|weekly|monthly|hourly|quarterly|yearly)\b"
    rf"|(?:(?:my|the) )?(?:training (?:volume|summary)|{_WORKOUT_ONLY_WORD} volume)\b)"
)
_MIXED_LINKED_TAIL = (
    rf"(?:{_MIXED_CONJUNCTION} (?:{_MIXED_FILTER_OP} )?|{_MIXED_FILTER_OP} )"
    rf"(?:{_MIXED_TAIL_CORE}|{_MIXED_TARGET})"
)
_ACTIVITY_ONLY_MIXED_RE = re.compile(
    rf"{_ACTIVITY_EDIT_PREFIX}(?:(?:my|that|this|the|indoor|outdoor) )?{_WORKOUT_ONLY_WORD}"
    rf"(?: *(?:, *(?:and|or)\b|[,/&+]|\b(?:and|or)\b) *"
    rf"(?:(?:my|indoor|outdoor) )?{_WORKOUT_ONLY_WORD})*+ only"
    rf"(?: *[+/&|] *(?:{_MIXED_TAIL_CORE}|{_MIXED_TARGET})"
    rf"|(?: *[,;:.?!-] *| )(?:{_MIXED_TAIL_CORE}|{TREND_METRIC_PATTERN}\b|{_MIXED_LINKED_TAIL})"
    rf"| *[,;:.?!-] *(?:{_WORKOUT_ONLY_WORD}|sleep)\b)"
)
_REGROUP_FRAGMENT_PATTERN = (
    rf"(?:(?:re)?group )?{_REGROUP_UNIT_ATOM}"
    rf"(?: *(?:, *(?:and|or)\b|[,/+]|\b(?:and|or)\b) *"
    rf"(?:{_REGROUP_UNIT_ATOM}|(?:\d+ )?{_REGROUP_TIME_UNIT}))*+"
    rf"(?: for (?:(?:my|the) )?(?:{TREND_METRIC_PATTERN}))?"
)
_REGROUP_FRAGMENT_RE = re.compile(_REGROUP_FRAGMENT_PATTERN)
_REGROUP_MIXED_RE = re.compile(
    rf"{_REGROUP_FRAGMENT_PATTERN}"
    rf"(?: *[+/&|] *(?:{_MIXED_TAIL_CORE}|{_MIXED_TARGET})"
    rf"|(?: *[,;:.?!-] *| )(?:{_MIXED_CONJUNCTION} )?(?:{_MIXED_DATE_TAIL}|{_MIXED_QUERY_TAIL}"
    rf"|{_WORKOUT_ONLY_WORD} only\b)"
    rf"| *[,;:.?!-] *(?:(?:my|the) )?(?:training (?:volume|summary)|{_WORKOUT_ONLY_WORD} volume)\b)"
)
_ACTIVITY_EDIT_TOOLS = frozenset({"get_top_workouts", "get_recent_workouts", "get_comparison"})
UNUSABLE_PARENT_MESSAGE = (
    "This earlier answer cannot be reused safely. Ask a complete question about the current import."
)
# An average has no edits to choose, so a request that only averages could mean, or one
# skipped after the only average, is asked again in full.
ASK_AGAIN_MESSAGE = (
    "Which request do you mean? Ask again with the activity or measure and the dates you want."
)
_COMPARABLE_TREND_METRICS = frozenset({"steps", "resting_hr", "hrv"})
_TREND_METRIC_KEYS = _COMPARABLE_TREND_METRICS | {"active_energy"}


@dataclass(frozen=True)
class FollowupContext:
    """Minimal persisted context required to resolve a supported reference."""

    dataset_version_id: str
    tool_name: str
    arguments: dict[str, Any]
    turn_id: str | None = None
    label: str | None = None
    # False when the saved plan no longer matches its own question. It still counts as
    # a candidate, so an edit never silently moves to another answer, but is never edited.
    reusable: bool = True


def resolve_followup(
    question: str,
    contexts: list[FollowupContext],
    active_dataset_version_id: str | None,
) -> dict[str, Any] | None:
    """Resolve supported references without reading transcript text or payloads.

    A result is returned only for one unambiguous prior context in the active
    dataset and only when the entire question matches a supported follow-up.
    """
    if active_dataset_version_id is None:
        return None
    candidates = [item for item in contexts if item.dataset_version_id == active_dataset_version_id]
    normalized = normalize_request(question)
    if len(candidates) != 1 or not normalized or not candidates[0].reusable:
        return None
    context = candidates[0]
    args = context.arguments
    if context.tool_name == "get_period_summary" and _PRIOR_PERIOD_RE.fullmatch(normalized):
        summary = _valid_period_summary_parent(args)
        if summary is None:
            return None
        start, end, activity = summary
        return _prior_period_comparison(start, end, activity_type=activity)
    if context.tool_name == "get_trend":
        if _PRIOR_PERIOD_RE.fullmatch(normalized):
            trend = _valid_trend_parent(args)
            if trend is None:
                return None
            canonical_metric, start, end = trend
            if canonical_metric not in _COMPARABLE_TREND_METRICS:
                return None
            return _prior_period_comparison(start, end, metric_ids=[canonical_metric])
        regroup = _match_regroup(normalized)
        if regroup is not None:
            granularity, expected_metric = regroup
            trend = _valid_trend_parent(args, granularity)
            if trend is not None and (
                expected_metric is None or trend[0] == _canonical_trend_metric(expected_metric)
            ):
                return {"tool_name": "get_trend", "arguments": {**args, "granularity": granularity}}
        return None
    if context.tool_name == "get_sleep_trend":
        regroup = _match_regroup(normalized)
        if regroup is not None:
            granularity, expected_metric = regroup
            if expected_metric is None and is_valid_sleep_trend_args(args, granularity):
                return {
                    "tool_name": "get_sleep_trend",
                    "arguments": {**args, "granularity": granularity},
                }
        return None
    if context.tool_name == "get_metric_average":
        # One average has no edits. A regrouped view would show sums or daily values, and
        # a comparison or filter would answer a different question, so each is explained.
        return None
    if context.tool_name == "get_step_total":
        # Only a regrouped view of the same days. A prior-period comparison would
        # average steps per observed day, so it is explained instead of planned.
        regroup = _match_regroup(normalized)
        bounds = valid_step_total_bounds(args)
        if regroup is None or bounds is None or regroup[1] not in (None, "steps"):
            return None
        start, end = bounds
        if not _within_bucket_bounds(start, end, regroup[0]):
            return None
        return {
            "tool_name": "get_trend",
            "arguments": {
                "metric_id": "steps",
                "granularity": regroup[0],
                "start_date": start.isoformat(),
                "end_date": end.isoformat(),
            },
        }
    activity_type = _match_activity_edit(normalized)
    if activity_type is not None:
        if context.tool_name == "get_period_summary":
            summary = _valid_period_summary_parent(args)
            if summary is None:
                return None
            start, end, _activity = summary
            updated = {**args, "activity_type": activity_type}
            title = updated.get("title")
            if isinstance(title, str) and title not in _date_only_summary_titles(start, end):
                updated.pop("title", None)
            return {"tool_name": "get_period_summary", "arguments": updated}
        if _valid_activity_edit_parent(context.tool_name, args):
            return {
                "tool_name": context.tool_name,
                "arguments": {**args, "activity_type": activity_type},
            }
    return None


def followup_disambiguation(
    question: str,
    contexts: list[FollowupContext],
    active_dataset_version_id: str | None,
) -> str | None:
    """Return a concise local choice prompt for ambiguous supported references.

    Only persisted plan labels and user-written questions are used here.  Raw
    result payloads, route geometry, and metadata never enter this message or
    a provider prompt.
    """
    normalized = normalize_request(question)
    if not _supported_reference(normalized):
        return None
    if active_dataset_version_id is None:
        return "Start with a current-dataset result, then ask the follow-up again."
    candidates = [item for item in contexts if item.dataset_version_id == active_dataset_version_id]
    if not candidates:
        return "I could not find a current-dataset result to use for that follow-up."
    usable = [item for item in candidates if item.reusable]
    if not usable:
        return UNUSABLE_PARENT_MESSAGE
    if len(candidates) == 1:
        return None
    # An average has no edits, so it is never offered as an answer to change.
    editable = [item for item in usable if item.tool_name != "get_metric_average"]
    if not editable:
        return ASK_AGAIN_MESSAGE
    if (
        _match_activity_edit(normalized)
        or _PRIOR_PERIOD_RE.fullmatch(normalized)
        or _match_regroup(normalized)
    ):
        # Multiple turns still require explicit selection, even when only one
        # of them can accept the edit. Never suggest a known incompatible answer.
        choices: list[str] = []
        for item in reversed(candidates):
            if (
                item.label
                and item.label not in choices
                and resolve_followup(question, [item], active_dataset_version_id)
            ):
                choices.append(item.label)
                if len(choices) == 3:
                    break
        if not choices:
            return followup_clarification(question)
        if len(choices) == 1:
            return f"Use “Ask about this answer” on “{choices[0]}” to apply this change."
        choices.reverse()
    else:
        choices = [item.label or item.tool_name.replace("_", " ") for item in editable[-3:]]
    return "Which result should I use? Choose one: " + "; ".join(choices) + "."


def _within_query_bounds(start: date | None, end: date | None) -> bool:
    return start != date.min and end != date.max


def _within_bucket_bounds(start: date, end: date, granularity: str) -> bool:
    if not _within_query_bounds(start, end):
        return False
    if granularity == "week":
        return end < date.max - timedelta(days=date.max.weekday())
    if granularity == "month":
        return end < date.max.replace(day=1)
    return True


def _date_only_summary_titles(start: date, end: date) -> frozenset[str]:
    """Return exact date-only summary titles that match the requested bounds."""
    titles = {format_date_range(start, end), f"{start.isoformat()} to {end.isoformat()}"}
    if start == end:
        titles.update((format_date(start), start.isoformat()))
    if start.year == end.year and start.month == end.month:
        titles.update((format_date(start).split(" ", 1)[1], f"{start:%B} {start.year}"))
    return frozenset(titles)


def _valid_activity_arg(value: str | None) -> bool:
    return value is None or (bool(value.strip()) and bool(normalise_activity_type(value)))


def _valid_activity_edit_parent(tool_name: str, args: dict[str, Any]) -> bool:
    """Validate that a parent plan matches an activity-filterable tool contract."""
    if tool_name not in _ACTIVITY_EDIT_TOOLS:
        return False
    parsed = validate_strict_tool_args(tool_name, args)
    if parsed is None or not _valid_activity_arg(parsed["activity_type"]):
        return False
    if tool_name == "get_top_workouts":
        return _within_query_bounds(parsed["start_date"], parsed["end_date"])
    if tool_name == "get_comparison":
        return (
            parsed["metric_ids"] is None
            and bool(parsed["this_label"].strip())
            and bool(parsed["last_label"].strip())
            and _within_query_bounds(parsed["this_start"], parsed["this_end"])
            and _within_query_bounds(parsed["last_start"], parsed["last_end"])
        )
    return True


def _match_regroup(normalized: str) -> tuple[str, str | None] | None:
    match = next((m for p in _REGROUP_PATTERNS if (m := p.fullmatch(normalized))), None)
    if match is None:
        return None
    unit = match.group("by_unit") or GRANULARITIES[match.group("adv_unit")]
    metric = match.groupdict().get("metric")
    if not metric:
        return unit, None
    return unit, next(key for key, pattern in TREND_METRICS if re.fullmatch(pattern, metric))


def _prior_period_comparison(
    start: date,
    end: date,
    *,
    activity_type: str | None = None,
    metric_ids: list[str] | None = None,
) -> dict[str, Any] | None:
    """Build a contiguous equal-length prior-period comparison within query bounds."""
    if start == date.min or end == date.max or start > end:
        return None
    try:
        previous_end = start - timedelta(days=1)
        previous_start = previous_end - (end - start)
    except OverflowError:
        return None
    if previous_start == date.min:
        return None
    arguments: dict[str, Any] = {
        "this_start": start.isoformat(),
        "this_end": end.isoformat(),
        "last_start": previous_start.isoformat(),
        "last_end": previous_end.isoformat(),
        "this_label": format_date_range(start, end),
        "last_label": format_date_range(previous_start, previous_end),
    }
    if activity_type is not None:
        arguments["activity_type"] = activity_type
    if metric_ids is not None:
        arguments["metric_ids"] = metric_ids
    return {"tool_name": "get_comparison", "arguments": arguments}


def _valid_period_summary_parent(args: dict[str, Any]) -> tuple[date, date, str | None] | None:
    parsed = validate_strict_tool_args("get_period_summary", args)
    if parsed is None:
        return None
    start: date = parsed["start_date"]
    end: date = parsed["end_date"]
    title: str | None = parsed["title"]
    activity: str | None = parsed["activity_type"]
    if (
        not _within_query_bounds(start, end)
        or (title is not None and not title.strip())
        or not _valid_activity_arg(activity)
    ):
        return None
    return start, end, activity


def _valid_bucketed_bounds(
    parsed: dict[str, Any] | None, target_granularity: str | None = None
) -> tuple[date, date] | None:
    if parsed is None:
        return None
    start: date = parsed["start_date"]
    end: date = parsed["end_date"]
    if not _within_bucket_bounds(start, end, parsed["granularity"]):
        return None
    if target_granularity is not None and not _within_bucket_bounds(start, end, target_granularity):
        return None
    return start, end


def _valid_trend_parent(
    args: dict[str, Any], target_granularity: str | None = None
) -> tuple[str, date, date] | None:
    parsed = validate_strict_tool_args("get_trend", args)
    bounds = _valid_bucketed_bounds(parsed, target_granularity)
    if parsed is None or bounds is None:
        return None
    canonical_metric = _canonical_trend_metric(parsed["metric_id"])
    if canonical_metric is None:
        return None
    return canonical_metric, *bounds


def is_valid_sleep_trend_args(args: dict[str, Any], target_granularity: str | None = None) -> bool:
    """Return True when saved arguments satisfy the strict sleep trend contract."""
    parsed = validate_strict_tool_args("get_sleep_trend", args)
    return _valid_bucketed_bounds(parsed, target_granularity) is not None


def valid_step_total_bounds(args: dict[str, Any]) -> tuple[date, date] | None:
    """Return the saved inclusive dates when arguments satisfy the strict step-total contract."""
    parsed = validate_strict_tool_args("get_step_total", args)
    if parsed is None:
        return None
    return parsed["start_date"], parsed["end_date"]


def step_total_comparison_guidance(args: dict[str, Any]) -> str | None:
    """Explain why a selected step total is not compared with its previous period."""
    bounds = valid_step_total_bounds(args)
    if bounds is None:
        return None
    message = (
        "This answer is a step total. Comparing periods shows average steps per observed "
        "day, not totals, so ask for that comparison with both date ranges"
    )
    previous = _prior_period_comparison(*bounds, metric_ids=["steps"])
    if previous is None:
        return f"{message}."
    dates = previous["arguments"]
    return (
        f"{message}, such as “Compare steps from {dates['this_start']} to {dates['this_end']} "
        f"vs {dates['last_start']} to {dates['last_end']}”."
    )


def metric_average_edit_guidance(args: dict[str, Any]) -> str | None:
    """Explain that a saved average has no edits, or return ``None`` for invalid arguments."""
    parsed = validate_strict_tool_args("get_metric_average", args)
    if parsed is None:
        return None
    start, end = parsed["start_date"], parsed["end_date"]
    noun = AVERAGE_WORDS[parsed["metric_id"]].daily
    return (
        f"This answer is one average for {format_date_range(start, end)}, so it can't be "
        "regrouped, compared or filtered here. For each day's values, ask "
        f"“Show daily {noun} from {start.isoformat()} to {end.isoformat()}”."
    )


def is_prior_period_followup(question: str) -> bool:
    """Return True when the entire question asks to compare with the prior period."""
    return _PRIOR_PERIOD_RE.fullmatch(normalize_request(question)) is not None


def _canonical_trend_metric(metric_id: str) -> str | None:
    normalized = normalize_metric_id(metric_id)
    if normalized in _TREND_METRIC_KEYS:
        return normalized
    item = catalog_for_apple_type(normalized)
    if item is not None and item.id in _TREND_METRIC_KEYS:
        return item.id
    return None


def _match_activity_edit(normalized: str) -> str | None:
    match = next((m for p in _ACTIVITY_EDIT_PATTERNS if (m := p.fullmatch(normalized))), None)
    return activity_type_for_term(match.group("activity")) if match else None


def _supported_reference(text: str) -> bool:
    """Offer a parent choice only for edits that can use a prior result."""
    return (
        _REFERENCE_RE.fullmatch(text) is not None
        or _PRIOR_PERIOD_RE.fullmatch(text) is not None
        or _match_regroup(text) is not None
        or _match_activity_edit(text) is not None
    )


def followup_clarification(question: str) -> str | None:
    """Keep unresolved edits local when no selected answer can satisfy them."""
    normalized = normalize_request(question)
    if not normalized or not (
        _supported_reference(normalized)
        or _EDIT_PREFIX.match(normalized) is not None
        or _REGROUP_FRAGMENT_RE.fullmatch(normalized) is not None
        or _REGROUP_MIXED_RE.match(normalized) is not None
        or _BARE_ONLY_RE.fullmatch(normalized) is not None
        or _ACTIVITY_ONLY_MIXED_RE.match(normalized) is not None
        or re.match(
            r"(?!(?:what|why|how|when|where|who|which|is|are|do|does|did|should)\b).*\binstead\b",
            normalized,
        )
        is not None
    ):
        return None
    if normalized.startswith("compare "):
        return (
            "Use “Ask about this answer” on a training summary or a steps, resting HR, "
            "or HRV trend and ask to compare it with the previous period. "
            "For a different comparison, give both date ranges."
        )
    if re.search(r"\b(?:only|filter|restrict|limit)\b", normalized):
        return (
            "Use “Ask about this answer” on a recent workouts list, ranked list, "
            "training summary, or workout comparison and choose one workout type. "
            "For different dates or a different view, ask a new question."
        )
    return (
        "Trends can be grouped by day, week, or month. "
        "Use “Ask about this answer” for one change at a time, "
        "or ask a new question with the metric and dates."
    )
