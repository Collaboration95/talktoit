"""Deterministic fallback plans for common health-data questions.

Recognized questions use deterministic plans before any optional provider.
Sleep wording always stays local, including requests outside the supported
grammar. Explicit metric comparisons never infer missing date periods.
"""

from __future__ import annotations

import re
from collections.abc import Iterable, Mapping
from datetime import date, timedelta
from typing import Any, NamedTuple

from app.db.data_profile import DataProfile, activity_type_key
from app.llm.followups import followup_clarification
from app.llm.local_planner_terms import (
    GRANULARITIES,
    TREND_METRIC_PATTERN,
    TREND_METRICS,
    normalize_request,
)
from app.llm.vocabulary import (
    ACTIVITY_TERM_PATTERN,
    DATA_SOURCE_PATTERN,
    activity_type_for_term,
    activity_type_from_question,
)
from app.models.templates import MAX_STEP_TOTAL_DAYS
from app.presentation import AVERAGE_WORDS, format_date, format_date_range


def _activity_type(question: str) -> str | None:
    return activity_type_from_question(question)


def _month_bounds(value: date) -> tuple[date, date]:
    start = value.replace(day=1)
    if start.month == 12:
        next_start = start.replace(year=start.year + 1, month=1)
    else:
        next_start = start.replace(month=start.month + 1)
    return start, next_start - timedelta(days=1)


def _calendar_unit_bounds(rel: str, unit: str, as_of: date) -> tuple[date, date]:
    """Bound this or last calendar week, month or year, counted from ``as_of``."""
    if rel == "this":
        if unit == "week":
            return as_of - timedelta(days=as_of.weekday()), as_of
        if unit == "month":
            return _month_bounds(as_of)[0], as_of
        if unit == "year":
            return date(as_of.year, 1, 1), as_of
    elif rel == "last":
        if unit == "week":
            end = as_of - timedelta(days=as_of.weekday() + 1)  # The Sunday before this week.
            return end - timedelta(days=6), end
        if unit == "month":
            return _month_bounds(_month_bounds(as_of)[0] - timedelta(days=1))
        if unit == "year":
            return date(as_of.year - 1, 1, 1), date(as_of.year - 1, 12, 31)
    # A scope added to the grammar but not here asks for dates instead of using a default.
    raise ValueError("unsupported calendar period")


def _calendar_bounds(calendar: re.Match[str], as_of: date | None) -> tuple[date, date]:
    """Resolve one _CALENDAR_PERIOD_RE match. Only a named month needs no latest day."""
    if name := calendar["month"]:
        month = _MONTHS.index(name) + 1
        if calendar["year"] is None:
            raise _MissingYearError(month)
        return _month_bounds(date(int(calendar["year"]), month, 1))
    if as_of is None:
        raise ValueError("missing anchor date")
    if calendar["ytd"]:
        return _calendar_unit_bounds("this", "year", as_of)
    return _calendar_unit_bounds(calendar["rel"], calendar["unit"], as_of)


_GRAN_SUFFIX = r"(?:(?:grouped|group)\s+)?(?:by|per)\s+(?:day|week|month)|daily|weekly|monthly"
_EXPLICIT_GRAN_RE = re.compile(
    r"\b(?:(?:grouped|group)\s+)?(?:by|per)\s+(?:day|week|month)"
    r"(?:\s*(?:,|and|or|/)\s*(?:(?:by|per)\s+)?(?:day|week|month))*\b"
    r"|\b(?:daily|weekly|monthly)\b"
)
# Catch incomplete windows before a workout can fall back to an unbounded search.
# Only the full date clause below may supply dates.
_ROLLING_INTRO_RE = re.compile(
    r"\b(?:(?:over|for|in|during|on|within|across|throughout) (?:the )?"
    r"(?:last|past|previous|prior|next|preceding|recent)(?:\b|(?=\d))"
    r"|(?:last|past|previous|prior|next) *(?=[+\u2212-]?\d))"
    r"(?! (?:long )?(?:run|ride|session|workout)\b)"
)
_ROLLING_DAYS_RE = re.compile(r"(?:over|for|in|during) the (?:last|past) ([1-9][0-9]{0,2}) (days?)")
_ACTIVITY = (
    r"(?:runs?|running|jogs?|jogging|bikes?|biking|cycles?|cycling|"
    r"rides?|riding|gym|weights?|weightlifting|strength)"
)
_WORKOUT = (
    r"(?:runs?|jogs?|rides?|bike\s+rides?|"
    r"(?:running|jogging|cycling|biking|gym|strength|weight(?:s|lifting)?)\s+(?:workouts?|sessions?))"
)
_SHOW_PREFIX = r"(?:(?:show|display|view|see|get) (?:me )?)?"
# Words that request or connect a workout total without changing its scope.
_SUMMARY_NEUTRAL_WORDS = frozenset(
    (
        "a about all an are been burn burned burnt can complete completed could did display do "
        "does done finish finished for get give go gone got had has have how how's hows i i've "
        "in is like list log logged me much my of overall please recent see show spend spent "
        "tell the there total view was went were what what's whats would you"
    ).split()
)
# A summary reports these in its documented km, minute and kJ units.
_SUMMARY_MEASURES = frozenset(
    "times km kms kilometers kilometres miles hours hrs minutes mins min calories".split()
)
_SUMMARY_CUES = frozenset("training volume summary many workout workouts session sessions".split())
# Verb forms name an activity only in "how many <measure> did I ..." questions.
_ACTIVITY_VERBS = {
    **dict.fromkeys(("ran", "jogged"), "Running"),
    **dict.fromkeys(("rode", "ridden", "biked", "cycle", "cycled"), "Cycling"),
}
_ACTIVITY_TERM_RE = re.compile(rf"\b{ACTIVITY_TERM_PATTERN}\b")
_SUMMARY_SCOPE_CLARIFICATION = (
    "I can total all workouts, or only runs, rides or strength sessions, for one date range. "
    "Other details, such as a source, indoor workouts, a distance threshold or an average, "
    "aren't supported yet. Try “How many runs did I do last month?”"
)
# Distance words, by unit. Answers keep the recorded km; a request for miles alone adds a
# local conversion beside it. Of these, only "miles" is in the summary and latest-workout
# grammars; the others only choose a clarification.
_DISTANCE_WORDS = {
    **dict.fromkeys("km kms kilometer kilometers kilometre kilometres".split(), "km"),
    **dict.fromkeys("mi mile miles".split(), "mi"),
}
# Workout energy is recorded as active energy in kJ. "Calories" can name other measures,
# so chat neither converts energy to them nor answers them in kJ.
_ENERGY_WORDS = frozenset("cal cals calorie calories kcal kcals kilocalorie kilocalories".split())
_ENERGY_UNIT_NOTE = (
    "Chat shows workout energy only as recorded active energy in kilojoules (kJ). It doesn't "
    "convert energy to calories, which can mean different measures."
)
_ENERGY_UNIT_CLARIFICATION = (
    f"{_ENERGY_UNIT_NOTE} Try “Show my training summary last month” or “Show my last run”."
)
_ENERGY_RANKING_CLARIFICATION = (
    f"{_ENERGY_UNIT_NOTE} To rank recorded kJ, try “Top 5 runs by energy last month”."
)
_DISTANCE_UNIT_CLARIFICATION = (
    "Ask for one distance unit, km or miles. Try “How many miles did I run last month?”"
)
# Clarifications stay within the CLI's 240-character prose limit, so the example is kept.
_UNIT_SCOPE_CLARIFICATION = (
    "I can total km or miles for all workouts, or only runs, rides or strength sessions, "
    "over one date range. Sources, indoor workouts, distance thresholds and other activities "
    "aren't supported yet. Try “How many miles did I run last month?”"
)
_TREND_SUFFIX_RE = re.compile(rf"^(?P<body>.+?)(?:,\s*|\s+)(?:{_GRAN_SUFFIX})$")
_TREND_REQUEST_RE = re.compile(
    r"^(?:(?:show|plot|chart|graph|display|view|see|get|group)\b"
    r"|(?:(?:my|the|a)\s+)?(?:(?:daily|weekly|monthly|hourly|quarterly)"
    r"(?:\s*(?:,|and|or|/)\s*(?:daily|weekly|monthly|hourly|quarterly))*\s+)?"
    rf"(?:(?:trend|chart|graph)\s+(?:of|for)\s+(?:(?:my|the)\s+)?)?(?:{TREND_METRIC_PATTERN})\b)"
)
_TREND_HEAD_RE = re.compile(
    r"^(?:(?:show|plot|chart|graph|display|view|see|get|group)\s+(?:me\s+)?)?"
    r"(?:(?:(?:a|the|my)\s+)?(?:(?:daily|weekly|monthly)\s+)?(?:trend|chart|graph)\s+(?:of|for)\s+)?"
    r"(?:(?:my|the)\s+)?(?:(?:daily|weekly|monthly)\s+)?"
    rf"(?:{TREND_METRIC_PATTERN})(?:\s+(?:trends?|charts?|graphs?))?(?:\s+over\s+time)?"
    rf"(?:(?:,\s*|\s+)(?:{_GRAN_SUFFIX}))?$"
)
_GROUPED_STEP_ALIAS_RE = re.compile(r"\bstep (?:totals|counts)\b")
_CHANGE_REQUEST_RE = re.compile(
    rf"how (?:has|have) (?:my )?(?:(?:daily|weekly|monthly) )?(?:{TREND_METRIC_PATTERN}) changed"
)
# "How many steps did I take last week?" or "Total steps in May 2026" asks for one
# period's total. On one dated day, as in "on May 19, 2026", it is that day's trend value.
_STEP_TOTAL_HEAD = (
    r"(?:how many steps did i (?:take|walk|get|log|record)(?: in total)?"
    r"|(?:(?:show|give|tell) me |show |what (?:is|was|are|were) )?(?:my |the )?"
    r"total (?:steps|step count))"
)
_STEP_TOTAL_HEAD_RE = re.compile(_STEP_TOTAL_HEAD)
_STEP_TOTAL_PREFIX_RE = re.compile(rf"{_STEP_TOTAL_HEAD}\b")
_OTHER_GROUPING_RE = re.compile(r"\b(?:hourly|quarterly|yearly|(?:by|per) (?:hour|quarter|year))\b")
# "Over the last week" can mean the previous calendar week or the latest seven days.
_AMBIGUOUS_LAST_PERIOD_RE = re.compile(
    r"(?:(?:over|in|for|during|within|across|throughout) )?"
    r"the (?:last|past|previous|prior) (?P<unit>week|month|year)"
)
_ROLLING_DAYS_FOR = {"week": 7, "month": 30, "year": 365}
# Within the CLI's 240-character prose limit. Averages have their own grammar below.
_STEP_TOTAL_CLARIFICATION = (
    "I can total steps for one date range of 2 to 366 days, such as last week, May 2026 "
    "or over the last 7 days. Totals for sources, devices or workouts aren't supported. "
    "For a daily view, try “Show daily steps last week”."
)
_RECENT_WORKOUT_PREFIX = (
    r"(?:(?:show|display|view|see|get) (?:me )?|(?:what|when) was )?"
    r"(?:my |the )?(?:last|latest|most recent) (?:long )?"
)
_ROLLING_LATEST_HEAD_RE = re.compile(_RECENT_WORKOUT_PREFIX + r"(?:run|ride|session|workout)")
# A workout card shows one workout's date, duration and distance, plus heart rate,
# energy and elevation when recorded. Match only complete requests for one latest
# workout that the card answers, so no detail, filter, limit or second workout is lost.
_LATEST_WORKOUT_HEAD_RE = re.compile(
    r"(?:(?:show|display|view|see|get|give) (?:me )?|tell me about |(?:what|when) was "
    r"|how (?:(?:many|much) (?P<unit>[a-z]+) |long |far )?(?:(?P<did>did)|was) )?"
    r"(?:my |the )?(?:last|latest|most recent) (?P<long>long )?"
    r"(?P<target>run|ride|session|workout)(?(did) (?:take|last|cover|burn|go))"
    r"|when did i last (?:go for a )?(?P<verb>run|ride)"
)
# "How many minutes was my last run?" asks for one value of one workout, never a total.
# The card answers it in its own units, or in miles beside km; others ask locally.
_LATEST_WORKOUT_UNITS = frozenset(
    "minutes mins min hours hrs time km kms kilometers kilometres miles distance".split()
)
# Wording that has always stayed local. If the full request is not understood,
# ask locally instead of sending it elsewhere or showing a partial answer.
_LATEST_WORKOUT_MENTION_RE = re.compile(
    r"\b(?:last|latest|most recent) (?:long )?(?:run|ride|session)\b|\bhow (?:many|much) [a-z]+ "
    r"(?:did|was) (?:my |the )?(?:last|latest|most recent) (?:long )?workout\b"
)
_LATEST_WORKOUT_ITEM_RE = re.compile(
    r"\b(?:last|latest|most recent) (?:long )?(?:run|ride|session|workout)\b"
)
# Conversational openers ("And my latest ride?") for wording that always stayed local.
# Workout wording keeps its provider boundary, e.g. "What is my most recent workout?".
_LATEST_WORKOUT_OPENER_RE = re.compile(r"(?:(?:and|hey|hi|hello),? )?(?:what(?:'s|\u2019s| is) )?")
# "Long run" keeps its documented meaning; other workouts have no agreed threshold.
_LONG_RUN_MINUTES = 30
_WORKOUT_HR_CLARIFICATION = (
    "I can show a workout summary with available heart rate measurements. "
    "Try asking for your last workout."
)
_LATEST_WORKOUT_UNSUPPORTED = (
    "I can't answer that workout question. Try “Show my last run” for a summary."
)
_WORD_COUNTS = {
    word: idx
    for idx, word in enumerate("one two three four five six seven eight nine ten".split(), 1)
}
_RECENCY = r"(?:last|latest|most recent|recent)"
_RECENT_COUNT = rf"(?:1[0-9]|20|[1-9]|{'|'.join(_WORD_COUNTS)})"
_TYPED_WORKOUT = rf"(?:{_WORKOUT}|(?:bike|strength training) (?:workouts?|sessions?))"
_RECENT_TARGET = rf"(?:{_TYPED_WORKOUT}|workouts?|sessions?)"
_LIST_VERB = r"(?:(?:show|list|display|view|see|get) (?:me )?|what (?:are|were) )"
_RECENT_LIST_HEAD_RE = re.compile(
    rf"^{_LIST_VERB}?(?:my |the )?"
    rf"(?:{_RECENCY}(?: (?P<count_a>{_RECENT_COUNT}))?|(?P<count_b>{_RECENT_COUNT}) {_RECENCY})"
    rf" (?P<target>{_RECENT_TARGET})"
    r"(?:(?:,\s*|\s+)(?P<clause>.+))?$"
)
_RECENT_GUARD_NOUN = (
    rf"(?:{_ACTIVITY}|workouts?|sessions?|activities|"
    r"swims?|walks?|hikes?|swimming|walking|hiking|rowing|yoga|pilates)"
)
# A question about the user's own workouts that names a unit but that no grammar here
# answers, e.g. "How many runs over 5 miles did I do last month?". Like the loose summary
# cues, it only chooses a local clarification over an optional provider call.
_UNIT_QUESTION_RE = re.compile(
    r"^(?:(?:and|hey|hi|hello),? )?"
    r"(?:how (?:many|much|far)\b"
    r"(?=.*\b(?:(?:did|have|had) (?:i|my)|(?:was|were) my|i've|i have)\b)"
    r"|(?:show|display|view|see|get|give|tell) (?:me )?(?:my|the)\b)"
    rf"(?=.*\b(?:{_RECENT_GUARD_NOUN}|{'|'.join(_ACTIVITY_VERBS)}|swam|swum|walked|hiked|rowed)\b)"
)
_RECENT_TIME_UNIT_RE = re.compile(
    r"\b(?:seconds?|minutes?|hours?|days?|weeks?|months?|years?|"
    r"weekends?|fortnights?|quarters?|nights?|d|h|hrs?|w|wks?|mos?|yrs?)\b"
)
# A failed list parse still needs a local answer for malformed counts and mixed
# rankings. Keep the looser match separate from the grammar allowed to run a query.
_RECENT_GUARD_RE = re.compile(
    rf"(?:\b|(?<=\d)){_RECENCY}(?:\b|(?=\d))"
    rf"(?P<mid>\s*(?:\S+\s+){{0,3}}\S*?)"
    rf"\s*(?:\b|(?<=\d))(?P<noun>{_RECENT_GUARD_NOUN})\b"
)
_RECENT_RANK_RE = re.compile(r"\b(?:top|longest|fastest|shortest|highest|ranked|rank|compare)\b")
_RECENT_COUNT_HINT_RE = re.compile(
    rf"\d|\b(?:{'|'.join(_WORD_COUNTS)}|zero|eleven|twelve|[a-z]+teen|twenty|few|several)\b"
)
_RANK_COUNT = rf"(?:100|[1-9][0-9]?|{'|'.join(_WORD_COUNTS)})"
_RANK_PREFIX = rf"(?:{_LIST_VERB}|(?:which|what) (?:is|was|are|were) |which )?(?:my |the )?"
_HR = r"(?:(?:average|avg) )?(?:heart[- ]rate|hr)"
_RANK_HEADS = tuple(
    re.compile(f"{_RANK_PREFIX}{body}")
    for body in (
        rf"(?:top (?:(?P<count>{_RANK_COUNT}) )?longest|(?P<before>{_RANK_COUNT}) longest"
        rf"|longest(?: (?P<after>{_RANK_COUNT}))?) (?P<target>{_TYPED_WORKOUT})"
        r"(?: by (?P<metric>distance|duration))?",
        rf"top(?: (?P<count>{_RANK_COUNT}))? (?P<target>{_TYPED_WORKOUT})"
        rf"(?: by (?P<metric>distance|duration|energy|calories?|{_HR}))?",
        rf"(?:(?:top )?(?P<count>{_RANK_COUNT}) |top )?(?:(?P<target>{_TYPED_WORKOUT})"
        rf" (?:with|had) (?:the )?highest {_HR}|highest {_HR} (?P<after_hr>{_TYPED_WORKOUT}))",
    )
)
_RANK_CUE_RE = re.compile(
    r"(?:\b|(?<=\d))(?:top|longest|fastest|quickest|shortest|highest|lowest|rank|ranked)(?:\b|(?=\d))"
)
_RANK_SPEED_RE = re.compile(
    rf"\b(?:(?:fastest|quickest) (?:(?:{_RANK_COUNT}|\d+) )?|highest speed ){_RECENT_GUARD_NOUN}\b"
    r"|\bby (?:(?:average|avg|highest|max) )?speed\b"
)
_RANK_GUARD_RE = re.compile(
    r"(?:\b|(?<=\d))(?:top|longest|shortest|highest|lowest)(?=\s|[+\u2212-]?\d)"
    r"(?P<mid>\s*(?:\S+\s+){0,3}\S*?)"
    rf"\s*(?:\b|(?<=\d)){_RECENT_GUARD_NOUN}\b"
)
_RANK_HINT_RE = re.compile(
    rf"{_RECENT_COUNT_HINT_RE.pattern}|[^a-z\s]|\b(?:thirty|forty|fifty|sixty|seventy|"
    r"eighty|ninety|hundred|dozen|all|both|and|or|calories?|energy|distance|duration|"
    r"heart|hr|max|elevation|power|cadence|steps?)\b"
)
_RANK_MIXED_RE = re.compile(
    rf"\b(?:compare|versus|vs|volume|summary|how many|rank|ranked|shortest|lowest|{_RECENCY})\b"
    r"|\b(?:with|had) (?:the )?(?:highest|lowest)\b"
)


def _trend_metrics(text: str) -> list[str]:
    # Search separately to detect ambiguous overlaps such as “resting heart rate variability”.
    return [key for key, pattern in TREND_METRICS if re.search(rf"\b(?:{pattern})\b", text)]


def _trend_granularity(text: str, default: str = "week") -> str | None:
    """Use explicit grouping words only. 'Last 7 days' specifies a range."""
    granularities = {
        GRANULARITIES.get(token, token)
        for match in _EXPLICIT_GRAN_RE.finditer(text)
        for token in re.findall(r"\b(?:daily|weekly|monthly|day|week|month)\b", match.group(0))
    }
    if len(granularities) > 1 or re.search(
        r"\b(?:hourly|quarterly|yearly|(?:by|per) (?:hour|quarter|year))\b", text
    ):
        return None
    return next(iter(granularities), default)


def _without_trailing_grouping(text: str) -> str:
    suffix = _TREND_SUFFIX_RE.match(text)
    return suffix.group("body").rstrip(" ,") if suffix is not None else text


def _has_rolling_clause(text: str) -> bool:
    """Catch malformed windows while preserving calendar phrases like 'over the last week'."""
    body = _without_trailing_grouping(text)
    match = _ROLLING_INTRO_RE.search(body)
    return match is not None and _CALENDAR_PERIOD_RE.fullmatch(body[match.start() :]) is None


def _recent_workouts_plan(text: str, latest_date: date | None) -> dict[str, Any] | None:
    """Plan a bounded chronological workout list or clarify unsupported list constraints."""
    clarify = _fallback_plan(
        "Ask for 1 to 20 recent workouts, runs, rides, or gym sessions. "
        "Choose one workout type and up to one date range. Ask for rankings separately.",
        "clarification_needed",
    )
    if match := _RECENT_LIST_HEAD_RE.fullmatch(text):
        raw_count = match.group("count_a") or match.group("count_b")
        target = match.group("target")
        clause = match.group("clause")
        count = 5 if raw_count is None else _WORD_COUNTS.get(raw_count) or int(raw_count)
        if not target.endswith("s"):
            if raw_count is None:
                if re.match(rf"(?:and|or) (?:my )?{_RECENT_GUARD_NOUN}\b", clause or ""):
                    return clarify
                return None  # Leave implicit singular requests to the latest-workout planner.
            if count != 1:
                return clarify
        try:
            period = _general_period(clause, latest_date)
        except (ValueError, OverflowError):
            if clause is not None and _split_date_clause(clause)[1] == clause:
                missing = latest_date is None and not re.match(r"(?:from|between)\b", clause)
                return _date_clarification(missing_anchor=missing)
            return clarify
        arguments: dict[str, Any] = {"n": count}
        if activity_type := activity_type_from_question(f"my {target}"):
            arguments["activity_type"] = activity_type
        if period is not None:
            start, end = period
            if start == date.min or end == date.max:
                return _date_clarification()
            arguments.update({"start_date": start.isoformat(), "end_date": end.isoformat()})
        return {"tool_name": "get_recent_workouts", "arguments": arguments}
    guard = _RECENT_GUARD_RE.search(text)
    if guard is None or _RECENT_TIME_UNIT_RE.search(guard["mid"]):
        return None
    prefix = text[: guard.start()]
    if re.search(r"\bhow many\b", prefix):
        return None
    # Earlier numbers can describe a distance or another part of the question.
    preceding_word = prefix.rstrip().rpartition(" ")[2]
    if (
        _RECENT_COUNT_HINT_RE.search(guard["mid"])
        or _RECENT_COUNT_HINT_RE.search(preceding_word)
        or re.search(r"\b(?:and|or)\b", guard["mid"])
    ):
        return clarify
    if (
        guard["noun"].endswith("s")
        and guard["noun"] != "weights"
        and (
            _RECENT_RANK_RE.search(text)
            or re.match(rf"(?:{_LIST_VERB}|my |the |{_RECENCY}\b)", text)
        )
    ):
        return clarify
    return None


def _ranking_workouts_plan(
    text: str, head: str, clause: str | None, as_of: date
) -> dict[str, Any] | None:
    """Plan a bounded workout ranking or return a local fallback for malformed rankings."""
    if not _RANK_CUE_RE.search(text):
        return None
    has_workout = re.search(rf"\b{_RECENT_GUARD_NOUN}\b", text) is not None
    pace = re.search(r"\bpace\b", text)
    if has_workout and (pace or _RANK_SPEED_RE.search(text)):
        kind = "pace" if pace else "pace or speed"
        return _fallback_plan(
            f"Ranking workouts by {kind} is not supported yet. Try: Top 5 longest runs this year."
        )
    for pattern in _RANK_HEADS:
        if (match := pattern.fullmatch(head)) is None:
            continue
        fields = match.groupdict()
        target = fields["target"] or fields["after_hr"]
        raw_count = fields["count"] or fields.get("before") or fields.get("after")
        n = 5 if target.endswith("s") else 1
        if raw_count:
            n = _WORD_COUNTS.get(raw_count) or int(raw_count)
        activity = activity_type_from_question(f"my {target}")
        if activity is None or (not target.endswith("s") and n != 1):
            break
        try:
            period = _general_period(clause, as_of)
        except (ValueError, OverflowError):
            return _date_clarification()
        # Only the highest-heart-rate form has no optional "by" field.
        metric = fields.get("metric", "avg_hr") or "duration"
        if re.fullmatch(_HR, metric):
            metric = "avg_hr"
        args: dict[str, Any] = {"activity_type": activity, "metric": metric, "n": n}
        if period is not None:
            start, end = period
            if start == date.min or end == date.max:
                return _date_clarification()
            args.update({"start_date": start.isoformat(), "end_date": end.isoformat()})
        # Energy is ranked only in its recorded kJ, never relabelled as calories.
        if metric.startswith("calorie"):
            return _fallback_plan(_ENERGY_RANKING_CLARIFICATION, "clarification_needed")
        return {"tool_name": "get_top_workouts", "arguments": args}

    # Keep malformed rankings out of comparison, summary and latest-workout handlers.
    # Unknown words alone between the cue and noun can be unrelated prose.
    clarify = _fallback_plan(
        "Choose one workout type and one metric. Try “Top 2 runs by distance last week”. "
        "Ask for 1 to 100 workouts and at most one date range.",
        "clarification_needed",
    )
    if has_workout and _RANK_MIXED_RE.search(text):
        return clarify
    if re.fullmatch(rf"{_RANK_PREFIX}(?:top|longest) {_RANK_COUNT}(?: by .+)?", head):
        return clarify
    if guard := _RANK_GUARD_RE.search(text):
        preceding = text[: guard.start()].rstrip().rpartition(" ")[2]
        if (
            not guard["mid"].strip()
            or _RANK_HINT_RE.search(guard["mid"])
            or _RANK_HINT_RE.search(preceding)
            or re.search(r"\bby\b", head)
            or clause is not None
        ):
            return clarify
    return None


class _Totals(NamedTuple):
    """A complete request for workout totals: its tool filters or a unit to ask about.

    ``example`` is set only for a plain-language total, which needs a date range: it is
    the same request as a working question, to which a date range is added.
    """

    filters: dict[str, str]
    clarification: str | None
    example: str | None = None


# Unread marks or leading exclusion markers can qualify or negate an activity, so clarify.
_SUMMARY_MARKS_RE = re.compile(r"[a-z0-9 '\u2018\u2019\u02bc\"\u201c\u201d.,;:!?()-]*")
_SUMMARY_ACTIVITY_TERM = ACTIVITY_TERM_PATTERN.replace(" ", "[- ]")
_SUMMARY_OPERATOR_RE = re.compile(
    r"(?<![a-z0-9])[!-]+(?:"
    r"['\"\u2018\u201c(]*[a-z0-9]"
    rf"|\s+['\"\u2018\u201c(]*(?:{_SUMMARY_ACTIVITY_TERM}|{'|'.join(_ACTIVITY_VERBS)})\b"
    r")"
)


def _summary_filters(head: str) -> _Totals | None:
    """Return the tool filters when every word of the head asks for workout totals.

    Each word must be a neutral request word, a summary cue or measure, or part of the
    one supported activity name. Anything else, such as a source, a threshold, a second
    or unsupported activity, returns None so a narrower question never gets totals.
    The filters hold at most one activity and, for miles alone, the display unit.
    """
    words = " ".join(re.findall(r"[a-z0-9']+", re.sub(r"[\u2018\u2019\u02bc]", "'", head)))
    # An opener, as in "And my running volume?", does not change the scope.
    words = re.sub(r"^(?:and|hey|hi|hello) ", "", words)
    activities = {activity_type_for_term(term) for term in _ACTIVITY_TERM_RE.findall(words)}
    rest = _ACTIVITY_TERM_RE.sub(" ", words).split()
    # "How many minutes was my workout?" asks about one workout, not a total.
    if re.search(r"\b(?:was|is) (?:my|the) (?:recent )?(?:workout|session)\b", " ".join(rest)):
        return None
    counts = re.search(r"\bhow many\b", words) is not None
    measured = counts and not _SUMMARY_MEASURES.isdisjoint(rest)
    for word in rest:
        if measured and word in _ACTIVITY_VERBS:
            activities.add(_ACTIVITY_VERBS[word])
        elif word not in _SUMMARY_NEUTRAL_WORDS | _SUMMARY_CUES | _SUMMARY_MEASURES:
            return None
    if len(activities) > 1 or None in activities:
        return None
    activity = next(iter(activities), None)
    training = "training" in words.split()
    if counts:
        asked = activity is not None or not {"workout", "workouts"}.isdisjoint(rest)
    else:
        asked = ("summary" in rest and training) or (
            "volume" in rest and (training or activity is not None)
        )
    if not asked:
        return None
    if _SUMMARY_MARKS_RE.fullmatch(head) is None or _SUMMARY_OPERATOR_RE.search(head):
        return _Totals({}, _SUMMARY_SCOPE_CLARIFICATION)
    filters = {} if activity is None else {"activity_type": activity}
    unit, clarification = _requested_unit(rest)
    if unit is not None:
        filters["distance_unit"] = unit
    return _Totals(filters, clarification)


# Plain-language totals of one workout type, each matched in full: "How far did I run in
# miles", "How far did I go during my rides", "How much time did I spend cycling" and
# "Show my cycling duration". A period summary answers each with its count, distance and
# duration. Unlike the word-list totals above, they never default to the latest 7 days.
_TERM = rf"{ACTIVITY_TERM_PATTERN}(?: (?:workouts?|sessions?))?"
_IN_UNIT = r"(?: in (?P<unit>miles|km|kilometers|kilometres))?"
_MEASURE_HEADS = tuple(
    (re.compile(pattern), measure)
    for pattern, measure in (
        (rf"how far did i (?P<term>run|ride|cycle){_IN_UNIT}", "distance"),
        # A plural, as "during my run" asks about one workout.
        (rf"how far did i go during my (?P<term>{_TERM})(?<=s)", "distance"),
        (rf"how much time did i spend (?P<term>{ACTIVITY_TERM_PATTERN})(?<=ing)", "duration"),
        (rf"{_SHOW_PREFIX}my (?P<term>{_TERM}) count", "count"),
        # "My bike ride distance" can mean one ride, so only a count takes a singular.
        (
            rf"{_SHOW_PREFIX}my (?P<term>{_TERM})"
            r"(?<!run)(?<!ride)(?<!jog)(?<!bike)(?<!workout)(?<!session) "
            rf"(?:(?P<measure>duration)|distance{_IN_UNIT})",
            "distance",
        ),
    )
)
# How "Show my <name> volume" and the forms above name each activity.
_ACTIVITY_NAMES = {
    "Running": "running",
    "Cycling": "cycling",
    "TraditionalStrengthTraining": "strength training",
}


def _measure_totals(head: str) -> _Totals | None:
    """Return the filters of a plain-language total of one workout type, else ``None``."""
    for pattern, default_measure in _MEASURE_HEADS:
        if (match := pattern.fullmatch(head)) is None:
            continue
        fields = match.groupdict()
        activity = activity_type_for_term(fields["term"]) or _ACTIVITY_VERBS.get(fields["term"])
        if activity is None:
            return None
        filters = {"activity_type": activity}
        unit = " in miles" if _DISTANCE_WORDS.get(fields.get("unit") or "") == "mi" else ""
        if unit:
            filters["distance_unit"] = "mi"
        measure = fields.get("measure") or default_measure
        return _Totals(filters, None, f"Show my {_ACTIVITY_NAMES[activity]} {measure}{unit}")
    return None


def _workout_total_example(activity_type: str, start: date, end: date, unit: str) -> str:
    """Say what one workout type's total shows, with a question that plans it for these dates.

    ``unit`` is " in miles" when the question asked for miles, so the example keeps it.
    """
    base = "I can show the workout count, distance and duration for one activity."
    name = _ACTIVITY_NAMES.get(activity_type)
    if name is None or start == date.min or end == date.max:
        return base
    whole_month = (
        start.day == 1
        and (start.year, start.month) == (end.year, end.month)
        and (end + timedelta(days=1)).day == 1
    )
    dates = (
        f"in {_MONTHS[start.month - 1].capitalize()} {start.year:04d}"
        if whole_month
        else f"from {start.isoformat()} to {end.isoformat()}"
    )
    return f"{base} Try “Show my {name} volume{unit} {dates}”."


def _asks_for_workout_totals(lower: str, activity_type: str | None) -> bool:
    """Keep the former loose summary cues local after the full grammar rejects a head.

    These cues only choose a clarification over an unrelated plan or a provider call.
    They never choose an answer.
    """
    return (
        "training volume" in lower
        or "training summary" in lower
        or (
            activity_type is not None
            and ("volume" in lower or re.search(r"\bhow many\b", lower) is not None)
        )
        or (activity_type is None and re.search(r"\bhow many workouts?\b", lower) is not None)
    )


def _requested_unit(words: Iterable[str]) -> tuple[str | None, str | None]:
    """Return ``(display_unit, clarification)`` for the unit words of one request.

    km, or no distance word, keeps the recorded units. Miles alone return ``"mi"``.
    Two distance units, or any calorie word, return a clarification instead.
    """
    named = set(words)
    if not _ENERGY_WORDS.isdisjoint(named):
        return None, _ENERGY_UNIT_CLARIFICATION
    units = {_DISTANCE_WORDS[word] for word in named & _DISTANCE_WORDS.keys()}
    if len(units) > 1:
        return None, _DISTANCE_UNIT_CLARIFICATION
    return ("mi" if units == {"mi"} else None), None


def _unit_question_clarification(text: str) -> str | None:
    """Ask locally when an unanswered workout question names a distance or calorie unit."""
    words = set(re.findall(r"[a-z0-9']+", text))
    if _UNIT_QUESTION_RE.match(text) is None or (
        words.isdisjoint(_DISTANCE_WORDS) and words.isdisjoint(_ENERGY_WORDS)
    ):
        return None
    return _requested_unit(words)[1] or _UNIT_SCOPE_CLARIFICATION


def saved_summary_scope_is_current(question: str, activity_type: object) -> bool:
    """Return whether a saved workout total still has the scope its question asks for.

    Earlier releases planned a total from the loose cues above even when the question
    named an unsupported activity, a source, a threshold or one latest workout, and some
    dropped a strength scope. Only those questions are checked again, against the current
    rules. Totals planned for other wording, such as by the optional provider, keep their
    saved scope. Their dates are not checked; those rules did not change.

    The totals grammar also once answered calories, or two distance units, in recorded
    units. It now asks instead, so such a saved total is never reused. A plain-language
    total, as in "How far did I run in May 2026?", needs one workout type and one complete
    date range, so a total saved for any other scope, or without one, is never reused.
    """
    head, clause = _split_date_clause(normalize_request(question))
    totals = _summary_filters(head)
    if totals is not None and totals.clarification is not None:
        return False
    if (named := _measure_totals(head)) is not None:
        # Planned only for one complete date range; any anchor checks the clause's form.
        try:
            dated = _general_period(clause, _UNSUPPORTED_ANCHOR) is not None
        except (ValueError, OverflowError, _MissingYearError):
            dated = False
        return dated and named.filters["activity_type"] == activity_type
    asked = _activity_type(question)
    # They also read a bare term before "on <date>" as an activity ("my cycle volume").
    if asked is None and _is_on_clause(clause) and (term := re.search(rf"\b{_ACTIVITY}\b", head)):
        asked = _activity_type(f"my {term.group()} workout")
    if not _asks_for_workout_totals(question.lower(), asked):
        return True
    return totals is not None and totals.filters.get("activity_type") == activity_type


def saved_ranking_is_current(question: str) -> bool:
    """Return whether a saved workout ranking still answers its question.

    Earlier releases ranked "by calories" as recorded kJ energy. The current rules ask
    instead, so such a saved ranking is never reused. Other rankings keep their plan.
    """
    head, _clause = _split_date_clause(normalize_request(question))
    return not any(
        (match := pattern.fullmatch(head)) is not None
        and (match.groupdict().get("metric") or "").startswith("calorie")
        for pattern in _RANK_HEADS
    )


def _latest_workout_clarification(
    text: str, *, unsupported_generic: bool = False
) -> dict[str, Any]:
    """Explain what a latest-workout card can answer without dropping the request."""
    if re.search(rf"\b{_HR}\b", text):
        return _fallback_plan(_WORKOUT_HR_CLARIFICATION, "clarification_needed")
    words = re.findall(r"[a-z0-9']+", text)
    if not _ENERGY_WORDS.isdisjoint(words):
        return _fallback_plan(_ENERGY_UNIT_CLARIFICATION, "clarification_needed")
    distance_units = {_DISTANCE_WORDS[word] for word in words if word in _DISTANCE_WORDS}
    if len(distance_units) > 1:
        return _fallback_plan(_DISTANCE_UNIT_CLARIFICATION, "clarification_needed")
    asks_miles = "mi" in distance_units
    is_long = re.search(r"(?<!how )\blong(?:er)?\b", text) is not None
    if unsupported_generic and not is_long and not asks_miles:
        return _fallback_plan(_LATEST_WORKOUT_UNSUPPORTED, "unsupported")
    example = (
        "“How many miles was my last run?”"
        if asks_miles
        else "“How long was my last run?” or “Show my last ride last month”."
    )
    if is_long:
        message = (
            "I can show your latest run, ride, session or workout (date, duration, distance). "
            "Ask about one workout at a time. "
            f"A long run means a run of at least {_LONG_RUN_MINUTES} minutes. "
            f"Try {example}"
        )
    else:
        message = (
            "I can show your latest run, ride, session or workout (date, duration, distance, "
            "heart rate, energy and elevation when recorded). Ask about one workout at a time. "
            f"Try {example}"
        )
    return _fallback_plan(message, "clarification_needed")


def _latest_workout_plan(
    request: re.Match[str], period: tuple[date, date] | None, text: str
) -> dict[str, Any]:
    """Plan one latest workout from a request the card fully answers."""
    target = request["target"] or request["verb"]
    unit = request["unit"]
    if (request["long"] and target != "run") or (unit and unit not in _LATEST_WORKOUT_UNITS):
        return _latest_workout_clarification(text)
    arguments: dict[str, Any] = {}
    if activity_type := activity_type_from_question(f"my {target}"):
        arguments["activity_type"] = activity_type
    if request["long"]:
        arguments["min_duration_minutes"] = _LONG_RUN_MINUTES
    if unit == "miles":
        arguments["distance_unit"] = "mi"
    if period is not None:
        start, end = period
        arguments.update({"start_date": start.isoformat(), "end_date": end.isoformat()})
    return {"tool_name": "get_last_workout", "arguments": arguments}


def _grouped_step_trend_text(text: str) -> str | None:
    """Normalize grouped 'step totals'/'step counts' to 'steps' for trend planning."""
    if _EXPLICIT_GRAN_RE.search(text) is None and _OTHER_GROUPING_RE.search(text) is None:
        return None
    normalized, count = _GROUPED_STEP_ALIAS_RE.subn("steps", text)
    return normalized if count else None


def _trend_plan(text: str, metrics: list[str], as_of: date) -> dict[str, Any] | None:
    """Plan a bounded single-metric trend without discarding dates, metrics, or intervals."""
    head, clause = _split_date_clause(_without_trailing_grouping(text))
    change = _CHANGE_REQUEST_RE.fullmatch(head)
    if (
        change is None
        and _TREND_REQUEST_RE.match(text) is None
        and not _has_rolling_clause(text)
        and not _is_on_clause(clause)
    ):
        return None

    granularity = _trend_granularity(text, "day" if _is_on_clause(clause) else "week")
    if granularity is None:
        return _fallback_plan(
            "Choose one grouping interval. I can show daily, weekly, or monthly values.",
            "clarification_needed",
        )

    try:
        period = _general_period(clause, as_of, granularity=granularity)
    except (ValueError, OverflowError):
        return _date_clarification()

    if len(metrics) > 1:
        return _fallback_plan(
            "Choose one metric. Try steps, resting heart rate, HRV, or active energy.",
            "clarification_needed",
        )
    # Only one day's count is a single trend value. Period totals use _step_total_plan.
    step_count = (
        _STEP_TOTAL_HEAD_RE.fullmatch(head) is not None
        and _is_on_clause(clause)
        and granularity == "day"
    )
    if change is None and _TREND_HEAD_RE.fullmatch(head) is None and not step_count:
        return _fallback_plan(_TREND_CLARIFICATION, "clarification_needed")

    start, end = period or (as_of - timedelta(days=89), as_of)
    return {
        "tool_name": "get_trend",
        "arguments": {
            "metric_id": metrics[0],
            "granularity": granularity,
            "start_date": start.isoformat(),
            "end_date": end.isoformat(),
        },
    }


def _single_step_day_plan(day: date) -> dict[str, Any]:
    """Keep the dated one-day step trend that 'How many steps ... on <day>?' already plans."""
    arguments = {"metric_id": "steps", "granularity": "day"}
    return {
        "tool_name": "get_trend",
        "arguments": {**arguments, "start_date": day.isoformat(), "end_date": day.isoformat()},
    }


def _ambiguous_period_clarification(
    unit: str, as_of: date | None, ask: str = "How many steps did I take", end: str = "?"
) -> dict[str, Any]:
    """Name both readings of "the last week" instead of choosing one."""
    days = _ROLLING_DAYS_FOR[unit]
    calendar_dates = rolling_dates = ""
    try:
        if as_of is not None:
            calendar = _calendar_unit_bounds("last", unit, as_of)
            rolling_start = as_of - timedelta(days=days - 1)
            calendar_dates = f" ({format_date_range(calendar[0], calendar[1])})"
            rolling_dates = f" ({format_date_range(rolling_start, as_of)})"
    except (ValueError, OverflowError):
        calendar_dates = rolling_dates = ""
    return _fallback_plan(
        f"“The last {unit}” could mean last {unit}{calendar_dates} or the last {days} days"
        f"{rolling_dates}. Ask “{ask} last {unit}{end}” or “{ask} over the last {days} days{end}”",
        "clarification_needed",
    )


def _step_total_plan(text: str, as_of: date | None) -> dict[str, Any] | None:
    """Plan one period's step total, or clarify a step-total request without dropping words.

    Requests grouped by day, week or month stay trends, and one dated day keeps its
    trend plan. Every other word must belong to the step-total grammar.
    """
    if _STEP_TOTAL_PREFIX_RE.match(text) is None:
        return None
    if _EXPLICIT_GRAN_RE.search(text) or _OTHER_GROUPING_RE.search(text):
        return None
    body = re.sub(r" in total$", "", text)
    head, clause = _split_date_clause(body)
    if _is_on_clause(clause) and _ON_DATE_LIKE_RE.match(clause or ""):
        if body == text:
            return None
        # "... on June 9, 2026 in total" is the same dated day as "... in total on June 9, 2026".
        try:
            day = _parse_single_day(clause or "", "day")
        except (ValueError, OverflowError):
            return _date_clarification()
        return _single_step_day_plan(day) if _STEP_TOTAL_HEAD_RE.fullmatch(head) else None
    clarify = _fallback_plan(_STEP_TOTAL_CLARIFICATION, "clarification_needed")
    if clause is None or _STEP_TOTAL_HEAD_RE.fullmatch(head) is None:
        return clarify
    if ambiguous := _AMBIGUOUS_LAST_PERIOD_RE.fullmatch(clause):
        return _ambiguous_period_clarification(ambiguous["unit"], as_of)
    try:
        period = _general_period(clause, as_of)
    except (ValueError, OverflowError):
        relative = _ROLLING_DAYS_RE.fullmatch(clause) or _CALENDAR_PERIOD_RE.fullmatch(clause)
        if as_of is None and relative is not None:
            return _date_clarification(missing_anchor=True)
        return clarify
    if period is None:
        return clarify
    start, end = period
    if start == date.min or end == date.max:
        return _date_clarification()
    if start == end:
        return _single_step_day_plan(start)
    if (end - start).days + 1 > MAX_STEP_TOTAL_DAYS:
        return clarify
    return {
        "tool_name": "get_step_total",
        "arguments": {"start_date": start.isoformat(), "end_date": end.isoformat()},
    }


# One metric's average over one period, as in "What was my average HRV last month?",
# "Average daily steps in May 2026" or "How many steps did I take on average last week?".
# Average steps are per day with usable readings, and resting HR and HRV average their
# readings. Any other detail in a recognized average request is clarified locally, never
# dropped, and a source may come first, as in "Is my Apple Watch average HRV normal?". A
# question must name "my" average, unlike a request such as "Show average HRV", so "What is
# the average resting heart rate?" and "Show the average resting heart rate for adults" stay
# general questions.
_AVERAGE_OPENER_RE = re.compile(
    r"(?:(?:(?P<evaluate>(?:is|are|was|were) )|what (?:was|is|were|are) |what(?:'s|\u2019s) )?my "
    r"|(?:show|give|tell|get) (?:me )?(?:my )?)?"
    rf"(?P<source>(?:{DATA_SOURCE_PATTERN}|(?<=my )(?:phone|watch))(?:'s|\u2019s)? )?"
    r"(?P<adj>(?:daily|weekly|monthly) )?(?:average|avg|mean) (?P<rest>.+)"
)
_STEP_AVERAGE_RE = re.compile(
    r"how many steps (?:did|do) i (?:(?:take|walk|get|log|record) "
    r"(?:(?P<per>(?:per|a|each) (?:day|week|month)) )?on (?:an )?average|average)(?P<tail>.*)"
    r"|how many steps (?:did|do) i (?:take|walk|get|log|record)(?P<late> .+?),? on (?:an )?average"
)
_AVERAGE_NAME_RE = re.compile(
    r"(?:(?P<adj>daily|weekly|monthly) )?"
    r"(?:(?P<steps>steps|step count|number of steps)(?: (?:per|a|each) day)?"
    r"|(?P<resting_hr>resting (?:heart[- ]rate|hr)|rhr)"
    r"|(?P<hrv>(?:hrv|heart[- ]rate variability)(?: sdnn| \(sdnn\))?))(?=$|[ ,])"
)
# Only each metric's own unit may be named. Any other unit stays in the request words,
# so it is clarified like every other detail the average cannot answer.
_AVERAGE_UNIT_WORDS = {
    "steps": r"steps?",
    "resting_hr": r"bpm|beats per minute",
    "hrv": r"ms|milliseconds?",
}
_AVERAGE_GROUPING_RE = re.compile(
    rf"{_EXPLICIT_GRAN_RE.pattern}|{_OTHER_GROUPING_RE.pattern}"
    r"|\b(?:trends?|charts?|graphs?|over time|each (?:day|week|month))\b"
)
_AVERAGE_DAY_SCOPE_RE = re.compile(
    r"\b(?:calendar days?|days? without|without (?:any )?(?:step )?data|missing days?"
    r"|includ(?:e|es|ing)|exclud(?:e|es|ing)|zeros?|active days?|rest days?|only"
    r"|(?:above|below|under|more than|less than|at least|at most) [\d,.]+)\b"
)
_AVERAGE_CLARIFICATION = (
    "I can average steps, resting heart rate or HRV (SDNN) over one date range of 2 to 366 "
    "days. Other details, such as workouts, aren't supported."
)
_AVERAGE_ADVICE = (
    "Chat shows measured averages but can't say whether a value is normal, healthy, high or low."
)
_AVERAGE_ENERGY_RE = re.compile(r"\b(?:energy|calories?|k?cals?|kilocalories?|kilojoules?|kj)\b")
# Only active energy, as in "Average active energy last month", has daily values to suggest.
_ACTIVE_ENERGY_ONLY_RE = re.compile(r"active energy(?: burned)?\b")
_AVERAGE_ENERGY = (
    "I can average steps, resting heart rate and HRV (SDNN). I can't average energy or calories."
)
_AVERAGE_ACTIVE_ENERGY = (
    f"{_AVERAGE_ENERGY} For daily active energy, try “Show daily active energy last month”."
)


def _parse_average_request(text: str) -> tuple[str, str, str, str | None] | None:
    """Return the measure words, adjective, evaluation and source of one whole request."""
    if step_average := _STEP_AVERAGE_RE.fullmatch(text):
        words = step_average["tail"] or step_average["late"] or ""
        if (per := step_average["per"]) and not per.endswith("day"):
            # "Per week on average" asks for grouped values, so it is clarified, not answered.
            words = f" per {per.rsplit(' ', 1)[1]}{words}"
        return f"steps{words}", "", "", None
    if opener := _AVERAGE_OPENER_RE.fullmatch(text):
        return opener["rest"], opener["adj"] or "", opener["evaluate"] or "", opener["source"]
    return None


def _metric_average_plan(text: str, as_of: date | None) -> dict[str, Any] | None:
    """Plan one metric's average over 2 to 366 days, or clarify a recognized average request."""
    lead, request = "", _parse_average_request(text)
    if request is None:
        # A request may follow leading words, as in "Last week, average daily steps". A whole
        # request is read first, so its own commas, as in ", in ms", never split it.
        for comma in re.finditer(", ", text):
            if request := _parse_average_request(text[comma.end() :]):
                lead = text[: comma.start()]
                break
    if request is None:
        if _AVERAGE_CUE_RE.search(text) and names_data_source(text):
            # A source-restricted average in any other order, as in "What was the average
            # daily steps from my Apple Watch last week?".
            return _fallback_plan(SOURCE_CLARIFICATION, "clarification_needed")
        return None
    rest, adjective, evaluate, source = request
    metrics = _trend_metrics(rest)
    energy = _AVERAGE_ENERGY_RE.search(rest) is not None
    if not metrics and not energy:
        return None
    advice = bool(evaluate) or _ADVICE_RE.search(text) is not None
    # No answer keeps a recording source, so a named source is refused before any other
    # detail. Asking whether a source's average is normal gets the advice reply instead.
    if names_data_source(text) or (source and not advice):
        return _fallback_plan(SOURCE_CLARIFICATION, "clarification_needed")
    if energy:
        # Only plain active energy, with dates or none, has daily values to suggest. Other
        # energy, details or advice get the limit alone.
        only = _ACTIVE_ENERGY_ONLY_RE.match(rest)
        when = rest[only.end() :].strip(" ,") if only else ""
        plain = only is not None and not advice and (not when or not _split_date_clause(when)[0])
        return _fallback_plan(
            _AVERAGE_ACTIVE_ENERGY if plain else _AVERAGE_ENERGY, "clarification_needed"
        )
    name = _AVERAGE_NAME_RE.match(rest)
    metric_id = next((key for key in AVERAGE_WORDS if name and name[key]), None)
    # Only a named metric is suggested, so no reply offers one that wasn't asked for.
    example = AVERAGE_WORDS[metric_id].heading if metric_id else None
    if advice:
        suggestion = f" Try “{example} last month”." if example else ""
        return _fallback_plan(_AVERAGE_ADVICE + suggestion, "clarification_needed")
    if name is None or metric_id is None:
        return _fallback_plan(_AVERAGE_CLARIFICATION, "clarification_needed")
    if len(metrics) > 1:
        return _fallback_plan(
            "Ask for one average at a time, for steps, resting heart rate or HRV (SDNN). "
            f"Try “{example} last month”.",
            "clarification_needed",
        )
    return _metric_average_period(
        metric_id, rest[name.end() :], f"{adjective}{name['adj'] or ''}", as_of, lead
    )


def _named_month(clause: str) -> tuple[date, date] | None:
    """Return the bounds of a named month, which need no latest recorded day, or ``None``."""
    calendar = _CALENDAR_PERIOD_RE.fullmatch(clause)
    if calendar is None or calendar["month"] is None:
        return None
    return _calendar_bounds(calendar, None)


def _metric_average_period(
    metric_id: str, tail: str, adjectives: str, as_of: date | None, lead: str = ""
) -> dict[str, Any]:
    """Plan the recognized metric's average from the words after its name and any lead."""
    example, noun = AVERAGE_WORDS[metric_id].heading, AVERAGE_WORDS[metric_id].daily

    def clarify(message: str) -> dict[str, Any]:
        return _fallback_plan(message, "clarification_needed")

    unit = rf",? (?:in|as) (?:{_AVERAGE_UNIT_WORDS[metric_id]})"
    tail = re.sub(rf"{unit}$", "", re.sub(rf"^{unit}(?=$|[ ,])", "", tail))
    # "Average steps last week per day" is still per day with usable readings.
    if metric_id == "steps":
        tail = re.sub(r",? (?:per|a|each) day$", "", tail)
    tail = tail.strip(" ,")
    if lead:
        # One leading period, as in "Last week, average daily steps", is the date range. Other
        # leading details, or more words after the metric, are clarified instead of combined.
        if tail or ", " in lead or _split_date_clause(lead) != ("", lead):
            return clarify(f"{_AVERAGE_CLARIFICATION} Try “{example} over the last 30 days”.")
        tail = lead
    grouped = re.search(r"weekly|monthly", adjectives) or (metric_id != "steps" and adjectives)
    if grouped or _AVERAGE_GROUPING_RE.search(tail):
        return clarify(
            "An average is one value for the whole date range. For values by day, week or "
            f"month, try “Show weekly {noun} last month”."
        )
    if _AVERAGE_DAY_SCOPE_RE.search(tail):
        method = (
            "Average daily steps count only days with usable step readings."
            if metric_id == "steps"
            else "Averages count every usable reading equally."
        )
        return clarify(
            f"{method} Filters such as calendar days, active days, zero days or thresholds "
            f"aren't supported. Try “{example} last month”."
        )
    date_help = (
        "Give one date range of 2 to 366 days for the average, such as "
        f"“{example} last month” or “{example} over the last 30 days”."
    )
    head, clause = _split_date_clause(tail) if tail else ("", None)
    if head:
        return clarify(f"{_AVERAGE_CLARIFICATION} Try “{example} over the last 30 days”.")
    if clause is None:
        return clarify(date_help)
    if ambiguous := _AMBIGUOUS_LAST_PERIOD_RE.fullmatch(clause):
        return _ambiguous_period_clarification(ambiguous["unit"], as_of, ask=example, end="")
    try:
        named = _named_month(clause) if as_of is None else None
        period = named or _general_period(clause, as_of)
    except _MissingYearError as missing:
        # A day without a year still names one day, so it asks for a range, not the year.
        if missing.day is None:
            raise
        return clarify(date_help)
    except (ValueError, OverflowError):
        if as_of is None and _counts_from_latest_day(clause):
            return clarify(
                "Import data to use the latest recorded day, or give an explicit date range. "
                "An average covers 2 to 366 days."
            )
        return clarify(date_help)
    if period is None or period[0] == date.min or period[1] == date.max:
        return clarify(date_help)
    start, end = period
    if start == end:
        return clarify(
            "An average covers 2 to 366 days. For one day, try "
            f"“Show daily {noun} on {start.isoformat()}”."
        )
    if (end - start).days + 1 > MAX_STEP_TOTAL_DAYS:
        return clarify(
            f"An average covers 2 to 366 days. Try a shorter range, such as “{example} last year”."
        )
    return {
        "tool_name": "get_metric_average",
        "arguments": {
            "metric_id": metric_id,
            "start_date": start.isoformat(),
            "end_date": end.isoformat(),
        },
    }


def _fallback_plan(text: str, reason: str = "unsupported") -> dict[str, Any]:
    return {"tool_name": "get_fallback_answer", "arguments": {"text": text, "reason": reason}}


_WORKOUT_COMPARISON_HEAD_RE = re.compile(
    rf"(?:compare )?(?:my |the )?(?:(?P<activity>{_TYPED_WORKOUT}|running|jogging|"
    r"cycling|biking|riding|strength training)|workouts?|sessions?|training)(?: volume)?"
)
_RELATIVE_COMPARISON_PAIR_RE = re.compile(
    r"(?P<first>this|last) (?P<unit>week|month)\s+(?:vs\.?|versus|and|with|to)\s+"
    r"(?P<second>this|last) (?P=unit)"
)
_COMPARISON_METRICS = (
    ("steps", r"\bsteps?\b"),
    ("resting_hr", r"\bresting (?:heart rate|hr)\b"),
    ("hrv", r"\bhrv(?: sdnn)?\b"),
)


def _relative_comparison_pair(clause: str) -> tuple[str, str] | None:
    """Require both names and the same calendar unit, in either order."""
    match = _RELATIVE_COMPARISON_PAIR_RE.fullmatch(clause)
    if match is None or match.group("first") == match.group("second"):
        return None
    return match.group("first"), match.group("unit")


def _calendar_comparison_bounds(
    as_of: date, unit: str
) -> tuple[tuple[date, date], tuple[date, date]] | None:
    """Return inclusive (this_period, last_period) bounds within queryable calendar limits."""
    try:
        if unit == "week":
            this_start = as_of - timedelta(days=as_of.weekday())
            last_end = this_start - timedelta(days=1)
            last_start = last_end - timedelta(days=6)
        else:
            this_start = as_of.replace(day=1)
            last_end = this_start - timedelta(days=1)
            last_start = last_end.replace(day=1)
    except OverflowError:
        return None
    if last_start == date.min or as_of == date.max:
        return None
    return (this_start, as_of), (last_start, last_end)


def _is_sleep_category_question(question: str) -> bool:
    """Share known stage/category aliases with classification and unsupported planning."""
    text = re.sub(r"[\u2010-\u2014]", "-", question.casefold())
    return re.search(
        r"\b(?:nrem|(?:non[-\s]*)?rem|(?:non[-\s]*)?rapid[-\s]+eye[-\s]+movement|"
        r"stages?|categor(?:y|ies)|asleep|awake|awakenings?|bedtime)\b|\bin[- ]?bed\b",
        text,
    ) is not None or (
        re.search(r"\b(?:deep|core|light)\b", text) is not None
        and (re.search(r"\bsleep\w*\b", text) is not None or _activity_type(text) is None)
    )


def is_sleep_question(question: str) -> bool:
    """Keep sleep wording local even when it is outside the supported grammar."""
    return _is_sleep_category_question(question) or (
        re.search(
            r"\b(?:sleep\w*|slept|insomnia)\b",
            question.casefold(),
        )
        is not None
    )


_MONTHS: tuple[str, ...] = tuple(
    "january february march april may june july august september october november december".split()
)
_MONTH_PATTERN = "|".join(_MONTHS)
_ABBREV_MONTH_PATTERN = "jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec"
_ANY_MONTH_PATTERN = f"{_MONTH_PATTERN}|{_ABBREV_MONTH_PATTERN}"
# Each full name and English abbreviation the app displays, as in "9 Jun 2026" or "Sept".
_MONTH_NUMBERS = {
    **{name: number for number, name in enumerate(_MONTHS, 1)},
    **{name[:3]: number for number, name in enumerate(_MONTHS, 1)},
    "sept": 9,
}
_SINGLE_DAY_RE = re.compile(
    rf"on (?:(?P<iso>[0-9]{{4}}-[0-9]{{2}}-[0-9]{{2}})"
    rf"|(?P<day>[0-9]{{1,2}}) (?P<month>{_ANY_MONTH_PATTERN})(?: (?P<year>[0-9]{{4}}))?"
    # Month first, as in "May 19, 2026" or "Jun 3rd 2026". _named_day handles a missing year.
    rf"|(?P<us_month>{_ANY_MONTH_PATTERN}) (?P<us_day>[0-9]{{1,2}})(?P<ordinal>st|nd|rd|th)?"
    r"(?:,? (?P<us_year>[0-9]{4}))?)"
)
_ON_BOUNDARY_RE = re.compile(r"\bon(?:\b|(?=\d))")
_ON_DATE_LIKE_RE = re.compile(
    rf"on(?:\s*,)?\s*(?:the\s+)?(?:[+\u2212-]?\d|(?:{_ANY_MONTH_PATTERN})\b)"
)
_DATE_SCOPE_RE = re.compile(
    rf"\b(?:from|between|since|before|after|until|through)\b"
    rf"|\b(?:in|for|during)\s+(?:{_ANY_MONTH_PATTERN})\b"
    rf"|\b\d+\w*\s+(?:of\s+)?(?:{_ANY_MONTH_PATTERN})\b"
    rf"|\b(?:{_ANY_MONTH_PATTERN})\s+\d\w*\b"
    rf"|{_ROLLING_INTRO_RE.pattern}"
    r"|\b(?:(?:over|in|for|during|on|within)(?:\s+the)?\s+|the\s+)?"
    r"(?:this|last|next|past|previous|prior)\s+(?:\S+\s+)?"
    r"(?:seconds?|minutes?|hours?|days?|weeks?|months?|years?|weekends?|fortnights?|quarters?)\b"
    r"|\b(?:over|in|for|during|within)\s+\S+\s+"
    r"(?:seconds?|minutes?|hours?|days?|weeks?|months?|years?)\b"
    r"|\b(?:year to date|today|yesterday|tomorrow)\b"
    r"|\b(?:except\s+)?(?:(?:in|for|during|on|last|this|next)\s+)?"
    r"(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|weekends?|weekdays?)s?\b"
    r"|\b\d{1,4}[-/]\d{1,2}(?:[-/]\d{1,4})?\b"
    r"|\b\d{1,4}\.\d{1,2}\.\d{1,4}\b"
    r"|\b(?:(?:in|for|during)\s+)?\d{4}(?:[-/]\d{1,2})?\b"
)
_CALENDAR_PERIOD_RE = re.compile(
    rf"(?:(?:in|for|during|over)(?: the)? )?(?:(?P<month>{_MONTH_PATTERN})(?:\s+(?P<year>\d{{4}}))?"
    r"|(?P<rel>this|last)\s+(?P<unit>week|month|year)|(?P<ytd>year to date))"
)


class _MissingYearError(Exception):
    """A month, or a day of a month, that the date grammar accepts once a year is added.

    It is not a ValueError, so helpers that answer unsupported dates with a general
    clarification let it reach plan_local_question, which asks for the year instead.
    """

    def __init__(self, month: int, day: int | None = None) -> None:
        super().__init__("missing year")
        self.month = month
        self.day = day

    def clarification(self, profile: DataProfile) -> str:
        """Never pick a year. An example uses the same month in a year the data covers."""
        part = "month" if self.day is None else "day and month"
        latest = profile.latest_date
        first = profile.first_date or latest
        if latest is not None and first is not None:
            # Only four-digit years whose whole month the grammar and calendar can query.
            for year in range(min(latest.year, 9998), max(first.year, 1000) - 1, -1):
                try:
                    start = date(year, self.month, self.day or 1)
                except ValueError:  # February 29 outside a leap year
                    continue
                if start <= latest and (start if self.day else _month_bounds(start)[1]) >= first:
                    day = f" {self.day}," if self.day else ""
                    example = f"{_MONTHS[self.month - 1].capitalize()}{day} {year}"
                    return f"Include the year with the {part}, for example, {example}."
        return f"Include the year with the {part}."


def _is_on_clause(clause: str | None) -> bool:
    return clause is not None and _ON_BOUNDARY_RE.match(clause) is not None


def _ordinal_suffix(day: int) -> str:
    """Return the English ordinal suffix, as in 1st, 2nd, 3rd, 11th and 23rd."""
    if day % 100 in (11, 12, 13):
        return "th"
    return {1: "st", 2: "nd", 3: "rd"}.get(day % 10, "th")


def _named_day(year: str | None, month_name: str, day: str) -> date:
    """Build a day of a named month. Without a year, ask for one if the day can exist.

    An abbreviation, as in "Jun 9", counts only with its year and never asks for one.
    """
    month = _MONTH_NUMBERS[month_name]
    if year is None:
        if month_name not in _MONTHS:
            raise ValueError("abbreviated month without a year")
        date(2000, month, int(day))  # Validation only: leap year 2000 has every possible day.
        raise _MissingYearError(month, int(day))
    return date(int(year), month, int(day))


def _parse_single_day(clause: str, granularity: str | None) -> date:
    """Accept only a complete day that the local date and bucket bounds can represent."""
    match = _SINGLE_DAY_RE.fullmatch(clause)
    if match is None:
        raise ValueError("unsupported single-day clause")
    if iso := match.group("iso"):
        parsed = date.fromisoformat(iso)
    elif month := match.group("month"):
        parsed = _named_day(match.group("year"), month, match.group("day"))
    else:
        day = match.group("us_day")
        if (ordinal := match.group("ordinal")) and (
            day.startswith("0") or ordinal != _ordinal_suffix(int(day))
        ):
            raise ValueError("malformed ordinal day")
        parsed = _named_day(match.group("us_year"), match.group("us_month"), day)
    # Singapore midnight needs the preceding UTC day. The exclusive end and
    # the next chart bucket must also fit in Python's calendar.
    if parsed in (date.min, date.max):
        raise ValueError("single-day boundary out of queryable range")
    if granularity == "week" and parsed >= date.max - timedelta(days=date.max.weekday()):
        raise ValueError("weekly boundary out of queryable range")
    if granularity == "month" and parsed >= date.max.replace(day=1):
        raise ValueError("monthly boundary out of queryable range")
    return parsed


def _split_date_clause(text: str) -> tuple[str, str | None]:
    """Split a normalized request without mistaking 'last run' for a date clause."""
    scope = _DATE_SCOPE_RE.search(text)
    on_match = _ON_BOUNDARY_RE.search(text)
    if on_match is not None and (scope is None or on_match.start() < scope.start()):
        on_head = text[: on_match.start()].rstrip(" ,")
        on_clause = text[on_match.start() :]
        # A malformed 'on' must not disappear into a later month or an
        # unbounded workout lookup. Leave unrelated prose such as "advice on ..." alone.
        if (
            _ON_DATE_LIKE_RE.match(on_clause)
            or any(
                pattern.fullmatch(on_head)
                for pattern in (
                    _ROLLING_LATEST_HEAD_RE,
                    *_RANK_HEADS,
                    _TREND_HEAD_RE,
                    _CHANGE_REQUEST_RE,
                )
            )
            or _summary_filters(on_head) is not None
        ):
            return on_head, on_clause
        if (scope or re.fullmatch(r"on\W*", on_clause)) and (
            _trend_metrics(on_head)
            or re.search(rf"\b(?:{_ACTIVITY}|workouts?|sessions?|training)\b", on_head)
        ):
            return on_head, on_clause
    if scope is None:
        return text, None
    return text[: scope.start()].rstrip(" ,"), text[scope.start() :]


def _general_period(
    clause: str | None, as_of: date | None, *, granularity: str | None = None
) -> tuple[date, date] | None:
    """Require one complete supported clause before using a general date scope.

    An absent scope permits existing defaults. A present but unsupported scope
    must request clarification instead of changing the meaning of the question.
    """
    if clause is None:
        return None
    if re.match(r"(?:from|between)\b", clause):
        ranges = _explicit_ranges(clause)
        if len(ranges) == 1:
            return ranges[0]
        raise ValueError("unsupported date clause")
    if _is_on_clause(clause):
        day = _parse_single_day(clause, granularity)
        return day, day
    if as_of is None:
        raise ValueError("missing anchor date")
    if rolling := _ROLLING_DAYS_RE.fullmatch(clause):
        days = int(rolling[1])
        if days > 366 or rolling[2] != ("day" if days == 1 else "days"):
            raise ValueError("unsupported day count")
        return as_of - timedelta(days=days - 1), as_of
    if calendar := _CALENDAR_PERIOD_RE.fullmatch(clause):
        return _calendar_bounds(calendar, as_of)
    raise ValueError("unsupported date clause")


_TREND_CLARIFICATION = (
    "Ask for one supported trend metric (steps, resting heart rate, HRV, or active energy) "
    "grouped daily, weekly, or monthly over a supported date range."
)
_DATE_CLARIFICATION = (
    "Give one date range, such as last week or over the last 7 days. "
    "Rolling ranges can cover 1 to 366 days."
)


def _date_clarification(missing_anchor: bool = False) -> dict[str, Any]:
    if missing_anchor:
        return _fallback_plan(
            "Import data to use the latest recorded day, or give an explicit date range. "
            "Rolling ranges can cover 1 to 366 days.",
            "clarification_needed",
        )
    return _fallback_plan(_DATE_CLARIFICATION, "clarification_needed")


_RANGE_INTRO_RE = re.compile(r"\b(?P<intro>from|between)\b")
_RANGE_JOIN = r"\s+(?:to|through|and)\s+"
_RANGE_PAIR_JOIN_RE = re.compile(r"\s+(?:with|vs\.?|versus|and)\s+")


def _range_end_pattern(n: int) -> str:
    """Match range end ``n``, as in "9 Jun 2026" or "June 9, 2026", with its own year."""
    return (
        rf"(?:(?P<day{n}>[0-9]{{1,2}})\s+(?P<month{n}>{_ANY_MONTH_PATTERN})"
        rf"|(?P<us_month{n}>{_ANY_MONTH_PATTERN})\s+(?P<us_day{n}>[0-9]{{1,2}}),?)"
        rf"\s+(?P<year{n}>[0-9]{{4}})"
    )


# One explicit period: two ISO days, two whole days written the same way, as displayed in
# "1 Jun 2026 to 17 Jun 2026", or one month's days, as in "1-7 Jun 2026",
# "1 to 7 June 2026", or "June 1-7, 2026".
_DATE_RANGE_RE = re.compile(
    rf"(?P<iso_start>[0-9]{{4}}-[0-9]{{2}}-[0-9]{{2}}){_RANGE_JOIN}"
    rf"(?P<iso_end>[0-9]{{4}}-[0-9]{{2}}-[0-9]{{2}})"
    rf"|{_range_end_pattern(1)}{_RANGE_JOIN}{_range_end_pattern(2)}"
    rf"|(?P<days_from>[0-9]{{1,2}})(?:(?P<days_dash>\s*-\s*)|\s+(?:to|through)\s+)"
    rf"(?P<days_to>[0-9]{{1,2}})\s+(?P<days_month>{_ANY_MONTH_PATTERN})"
    r"\s+(?P<days_year>[0-9]{4})"
    rf"|(?P<us_month>{_MONTH_PATTERN})\s+(?P<us_from>[0-9]{{1,2}})\s*-\s*(?P<us_to>[0-9]{{1,2}})"
    r"(?:,?\s+(?P<us_year>[0-9]{4}))?"
)


def _range_form(match: re.Match[str]) -> str | None:
    """Name how a period is written. Ends written in two different ways have no form."""
    if match["iso_start"]:
        return "iso"
    if match["year1"]:
        first, second = (match[f"day{n}"] is not None for n in (1, 2))
        if first != second:
            return None
        return "day first" if first else "month first"
    if match["days_from"]:
        return "day range" if match["days_dash"] else "day word range"
    return "month range"


def _range_bounds(match: re.Match[str], shared_year: str | None) -> tuple[date, date]:
    """Return a period's inclusive bounds. Only a month-first day range takes a shared year."""
    if match["iso_start"]:
        return date.fromisoformat(match["iso_start"]), date.fromisoformat(match["iso_end"])
    if match["year1"]:
        start, end = (
            _named_day(
                match[f"year{n}"],
                match[f"month{n}"] or match[f"us_month{n}"],
                match[f"day{n}"] or match[f"us_day{n}"],
            )
            for n in (1, 2)
        )
        return start, end
    prefix = "days" if match["days_from"] else "us"
    year, month = match[f"{prefix}_year"] or shared_year, match[f"{prefix}_month"]
    if year is None:
        raise ValueError("a month-first day range needs a year")
    return (
        _named_day(year, month, match[f"{prefix}_from"]),
        _named_day(year, month, match[f"{prefix}_to"]),
    )


def _explicit_ranges(question: str) -> list[tuple[date, date]]:
    """Parse one or two complete ISO or English periods; never infer a year."""
    text = question.casefold().replace("\u2013", "-").replace("—", "-")
    intro = _RANGE_INTRO_RE.search(text)
    if intro is None or _DATE_SCOPE_RE.search(text[: intro.start()]) is not None:
        return []
    date_text = text[intro.end() :].strip().rstrip(".?!")
    # Match each period once and require the whole clause so a bad end is never dropped.
    first = _DATE_RANGE_RE.match(date_text)
    if first is None:
        return []
    matches: tuple[re.Match[str], ...]
    if first.end() == len(date_text):
        matches = (first,)
    else:
        join = _RANGE_PAIR_JOIN_RE.match(date_text, first.end())
        if join is None:
            return []
        second = _DATE_RANGE_RE.fullmatch(date_text, join.end())
        if second is None:
            return []
        matches = (first, second)
    forms = {_range_form(match) for match in matches}
    # Compared periods are written the same way, as in "1-7 June 2026 vs 8-14 June 2026".
    if len(forms) != 1 or None in forms:
        return []
    # Only "between June 1-7 and June 8-14, 2026" shares the second period's year.
    shared_year = (
        matches[1]["us_year"]
        if len(matches) == 2
        and intro["intro"] == "between"
        and matches[0]["us_year"] is None
        and matches[1]["us_year"] is not None
        else None
    )
    try:
        periods = [_range_bounds(match, shared_year) for match in matches]
    except ValueError:
        return []
    return periods if all(start <= end for start, end in periods) else []


def _parse_comparison_metrics(head: str) -> list[str] | None:
    """Consume every list item so filters and unsupported metrics cannot disappear."""
    ids: list[str] = []
    for item in re.split(r", ?(?:and )?| and ", head.removeprefix("compare ")):
        name = item.strip().removeprefix("my ")
        metric_id = next((key for key, pat in _COMPARISON_METRICS if re.fullmatch(pat, name)), None)
        if metric_id is None or metric_id in ids:
            return None
        ids.append(metric_id)
    return ids


def _relative_comparison_plan(
    text: str, scope: re.Match[str], latest_date: date | None
) -> dict[str, Any]:
    """Only accept one complete workout scope or a supported list of metrics."""
    head, clause = text[: scope.start()].rstrip(), text[scope.start() :]
    clarify = _fallback_plan(
        "Compare all workouts or one activity at a time. For measurements, choose steps, "
        "resting HR, or HRV. Use this week vs last week or this month vs last month.",
        "clarification_needed",
    )
    activity_type = None
    ids = None
    if workout := _WORKOUT_COMPARISON_HEAD_RE.fullmatch(head):
        if activity := workout["activity"]:
            activity_type = activity_type_from_question(f"my {activity} workouts")
            if activity_type is None:
                return clarify
    else:
        ids = _parse_comparison_metrics(head)
        if ids is None:
            return clarify

    pair = _relative_comparison_pair(clause)
    if pair is None:
        if ids is None:
            return _fallback_plan(
                "Choose two matching weeks or months. Try “Compare my workouts this week "
                "vs last week”.",
                "clarification_needed",
            )
        # Keep the requested measurements and the first named period in the repair.
        labels = {"steps": "steps", "resting_hr": "resting HR", "hrv": "HRV"}
        metrics = " and ".join(labels[item] for item in ids)
        first, unit = scope.groups()
        second = "last" if first == "this" else "this"
        return _fallback_plan(
            "For steps, resting HR or HRV, give two complete date ranges with years "
            f"or try “Compare {metrics} {first} {unit} vs {second} {unit}”.",
            "clarification_needed",
        )

    if latest_date is None:
        if ids is None:
            return _date_clarification(missing_anchor=True)
        return _fallback_plan(
            "Import data to use the latest recorded day, or give two explicit date ranges, "
            "including years.",
            "clarification_needed",
        )
    first, unit = pair
    bounds = _calendar_comparison_bounds(latest_date, unit)
    if bounds is None:
        return clarify
    if first == "last":
        bounds = bounds[1], bounds[0]
    return _comparison_plan(*bounds, metric_ids=ids, activity_type=activity_type)


def _explicit_metric_comparison_plan(question: str) -> dict[str, Any]:
    lower = question.casefold()
    metric_text = re.split(r"\b(?:from|between)\b", lower, maxsplit=1)[0]
    ids: list[str] = []
    for metric_id, pattern in _COMPARISON_METRICS:
        if re.search(pattern, metric_text):
            ids.append(metric_id)
            metric_text = re.sub(pattern, " ", metric_text)
    remaining = re.sub(r"\b(?:compare|my|and)\b|[,\s]", "", metric_text)
    ranges = _explicit_ranges(question)
    if remaining or not ids or len(ranges) != 2:
        return _fallback_plan(
            "Choose steps, resting HR, or HRV and give two complete date ranges, including years. "
            "For example: Compare steps from 2026-06-01 to 2026-06-07 vs "
            "2026-05-25 to 2026-05-31.",
            "clarification_needed",
        )
    return _comparison_plan(ranges[0], ranges[1], metric_ids=ids)


def _comparison_plan(
    first: tuple[date, date],
    second: tuple[date, date],
    *,
    metric_ids: list[str] | None = None,
    activity_type: str | None = None,
) -> dict[str, Any]:
    """The tool subtracts the second named period from the first, even in reverse order."""
    (start, end), (prior_start, prior_end) = first, second
    arguments: dict[str, Any] = {
        "this_start": start.isoformat(),
        "this_end": end.isoformat(),
        "last_start": prior_start.isoformat(),
        "last_end": prior_end.isoformat(),
        "this_label": format_date_range(start, end),
        "last_label": format_date_range(prior_start, prior_end),
    }
    if metric_ids is not None:
        arguments["metric_ids"] = metric_ids
    if activity_type is not None:
        arguments["activity_type"] = activity_type
    return {"tool_name": "get_comparison", "arguments": arguments}


def _sleep_clause(text: str) -> str | None:
    """Consume a bounded sleep request prefix and return its trailing date clause."""
    body = _without_trailing_grouping(text)
    request = re.fullmatch(
        r"(?:(?:show|plot|chart)\s+(?:me\s+)?(?:my\s+)?|my\s+)?"
        r"(?:(?:daily|weekly|monthly)\s+)?sleep"
        r"(?:\s+(?:interval coverage|coverage|duration|trend))?"
        rf"(?:\s+(?:{_GRAN_SUFFIX}))?\s+(?P<clause>.+)"
        r"|how\s+(?:did i sleep|much sleep did i get|long did i sleep)"
        rf"(?:\s+(?:{_GRAN_SUFFIX}))?\s+(?P<asked_clause>.+)",
        body,
    )
    if request is None:
        return None
    return (request.group("clause") or request.group("asked_clause")).strip()


_SLEEP_JUDGEMENT_RE = re.compile(
    r"\b(?:why|improve|badly|quality|score|diagnos\w*|compare|insomnia|healthy|normal)\b"
)
_SLEEP_AVERAGE_RE = re.compile(
    r"\b(?:average|avg|mean|median|typical\w*|usual\w*|per|each|every|nightly)\b"
)
# Direct requests for time asleep, optionally grouped and followed by one date clause.
_ASLEEP_TIME_RE = re.compile(
    r"(?:how much time was i asleep|how long was i asleep|show (?:me )?my time asleep"
    r"|how much (?:actual|real) sleep did i get|how much did i (?:actually|really) sleep)"
    rf"(?: (?:{_GRAN_SUFFIX}))?(?: (?P<clause>.+))?"
)
_SLEEP_AMOUNT_RE = re.compile(r"how (?:much|many hours) did i sleep\b.*")
_SLEEP_AMOUNT_GUIDANCE = (
    "Chat shows sleep records, which can include time awake or in bed. "
    "Try “How much sleep did I get last week?” "
    "For total time in records labeled asleep, see Measured asleep time "
    "under Measured Sleep Stages on the Dashboard."
)
_SLEEP_TOTAL_HEAD_RE = re.compile(r"how (?:much sleep did i get|long did i sleep) ")
_ISO_RANGE_CLAUSE_RE = re.compile(
    r"(?:from|between) \d{4}-\d{2}-\d{2} (?:to|through|and) \d{4}-\d{2}-\d{2}"
)


def _asleep_time_guidance(request: str, latest: date | None) -> dict[str, Any] | None:
    """Point a direct time-asleep request to the Dashboard. Other sleep asks stay separate."""
    match = _ASLEEP_TIME_RE.fullmatch(_without_trailing_grouping(request))
    if (
        match is None
        or _SLEEP_JUDGEMENT_RE.search(request)
        or _SLEEP_AVERAGE_RE.search(request)
        or _trend_granularity(request, "week") is None
    ):
        return None
    clause: str | None = match.group("clause")
    period: tuple[date, date] | None = None
    if clause is not None:
        if _is_sleep_category_question(clause):
            return None
        try:
            period = _general_period(clause, latest)
        except _MissingYearError:
            period = None
        except (ValueError, OverflowError):
            # Before an import, relative and named dates have no anchor. Omit them.
            if latest is not None or not _is_core_period(clause):
                return None
    if period is not None and (period[0] == date.min or period[1] == date.max):
        period = None
    if period is None:
        return _fallback_plan(
            "Chat doesn't show time asleep. On the Dashboard, see Measured asleep time under "
            "Measured Sleep Stages for total time in records labeled asleep."
        )
    return _fallback_plan(
        "Chat doesn't show time asleep. On the Dashboard, set Start to "
        f"{period[0].isoformat()} and End to {period[1].isoformat()}, then select Apply. "
        "See Measured asleep time under Measured Sleep Stages for total time in records "
        "labeled asleep."
    )


def _whole_month_total(request: str, clause: str | None) -> bool:
    """Return whether an ungrouped total question names one whole calendar or ISO month."""
    if (
        clause is None
        or _SLEEP_TOTAL_HEAD_RE.match(request) is None
        or _EXPLICIT_GRAN_RE.search(request) is not None
    ):
        return False
    if calendar := _CALENDAR_PERIOD_RE.fullmatch(clause):
        return calendar["month"] is not None and calendar["year"] is not None
    ranges = _explicit_ranges(clause) if _ISO_RANGE_CLAUSE_RE.fullmatch(clause) else []
    if len(ranges) != 1:
        return False
    start, end = ranges[0]
    try:
        return start > date.min and start.day == 1 and _month_bounds(start)[1] == end
    except ValueError:  # December 9999 has no following month to bound it.
        return False


def _sleep_plan(question: str, profile: DataProfile) -> dict[str, Any]:
    lower = question.casefold()
    # A coverage explanation may name included categories without asking to measure one.
    intent = re.sub(r"\bincluding awake and in[- ]?bed (?:records|intervals)\b", "", lower)
    # Check the full wording, so a mention of awake or in-bed records keeps its earlier reply.
    if guidance := _asleep_time_guidance(normalize_request(lower), profile.latest_date):
        return guidance
    if _is_sleep_category_question(intent):
        return _fallback_plan(
            "Sleep stages (REM, deep and core) and time asleep, awake or in bed are not supported "
            "in chat yet. I can show measured sleep interval coverage, including awake and "
            "in-bed records. Try: Show daily sleep last week."
        )
    if _SLEEP_JUDGEMENT_RE.search(lower):
        return _fallback_plan(
            "I can show measured sleep interval coverage, including awake and "
            "in-bed records. Ask for a sleep trend with a date range."
        )
    intent = normalize_request(intent)
    if (
        _SLEEP_AMOUNT_RE.fullmatch(intent)
        and not _SLEEP_AVERAGE_RE.search(intent)
        and _trend_granularity(intent, "week") is not None
        and not (profile.latest_date is None and _has_rolling_clause(intent))
    ):
        return _fallback_plan(_SLEEP_AMOUNT_GUIDANCE, "clarification_needed")
    clause = _sleep_clause(intent)
    # Keep the established monthly default for "sleep last month".
    default = "month" if clause and re.search(r"\bmonth\b", clause) else "week"
    if _is_on_clause(clause):
        default = "day"
    elif _whole_month_total(intent, clause):
        # One whole month answers with its single measured union, never summed weeks.
        default = "month"
    granularity = _trend_granularity(intent, default)
    if granularity is None:
        return _fallback_plan(
            "Choose one grouping interval. I can show daily, weekly, or monthly values.",
            "clarification_needed",
        )
    try:
        period = _general_period(clause, profile.latest_date, granularity=granularity)
    except (ValueError, OverflowError):
        period = None
    if period is None:
        if profile.latest_date is None and _has_rolling_clause(intent):
            return _date_clarification(missing_anchor=True)
        return _fallback_plan(
            "Give one date range. Try Show daily sleep last week or Show daily sleep over "
            "the last 7 days. Rolling ranges can cover 1 to 366 days.",
            "clarification_needed",
        )
    start, end = period
    return {
        "tool_name": "get_sleep_trend",
        "arguments": {
            "start_date": start.isoformat(),
            "end_date": end.isoformat(),
            "granularity": granularity,
        },
    }


# No tool can limit, group or compare answers by the app or device that recorded the data,
# and the answer never names one.
SOURCE_CLARIFICATION = (
    "Chat can't filter answers by the app or device that recorded your data, or group or "
    "compare sources. Try “Show my last run” or “Show my daily steps last week”."
)
# A request for the user's own data, not advice such as "Is Strava good for runs?",
# "What is active energy on Apple Watch?" or "Is my running heart rate normal?".
_DATA_REQUEST_RE = re.compile(
    r"(?:(?:and|hey|hi|hello),? )?"
    r"(?:(?:show|list|display|view|see|get|give|tell|plot|chart|graph|compare|find)\b"
    r"|how (?:many|much|far|long)\b|how (?:did|was|were|has|have) (?:i|my)\b"
    r"|what(?:'s|\u2019s| (?:was|were|is|are)) (?:my|the (?:last|latest|longest|shortest))\b"
    r"|what did i\b|(?:when|which)\b|(?:top|total)\b"
    r"|(?:did|has|have|had) (?:i|my)\b|(?:my|last|latest|most recent|recent|longest)\b)"
)
_ADVICE_RE = re.compile(r"\b(?:normal|(?:un)?healthy|safe|should|why|worr(?:y|ied))\b")
_SOURCE_MEASURE = (
    rf"(?:{_RECENT_GUARD_NOUN}|activity|steps?|step count|{TREND_METRIC_PATTERN}|{_HR}"
    r"|sleep|distance|energy|calories?|data|measurements?|records?)"
)
_SOURCE_DATA = rf"(?:{_SOURCE_MEASURE}|filters?)"
# A measure, or "that" or "it" for a selected answer, as in "Did my Apple Watch record that?".
_SOURCE_DATA_RE = re.compile(rf"\b(?:{_SOURCE_DATA}|that|it|those|them)\b")
_SOURCE_MEASURE_RE = re.compile(rf"\b{_SOURCE_MEASURE}\b")
# A period may lead without a comma, as in "In May 2026 show ..." or "Between 2026-05-01 and
# 2026-05-31 which ...".
_LEADING_PERIOD = (
    rf"(?:(?:in|on|during|between|from|for|over|since|this|past)(?: (?:{_ANY_MONTH_PATTERN}"
    r"|\d[\d/.-]*(?:st|nd|rd|th)?,?|and|to|through|the|last|this|past"
    r"|days?|weeks?|months?|years?|weekend))+|yesterday|today)"
)
# Asking to see only some data, or to filter, limit or group it.
_RETRIEVE = r"(?:(?:see|view|show|get|list) (?:only|just)|filter|restrict|limit|group|split)\b"
# An explanation, as in "How does Apple Health count steps?", "How accurate is it?" or "Tell me
# how ...", asks for no records.
_EXPLANATION_RE = re.compile(
    rf"\bhow (?:(?:do|can|could) (?:i|we|you)\b(?! {_RETRIEVE})|does\b|accurate\b)"
    r"|\bwhat does\b|\b(?:tell me|explain) (?:how|why|what)\b"
)
# An explicit average, with an optional frequency before or after it, as in "daily average
# steps" or "average daily number of steps". It is the shared cue for source-scoped averages.
_AVERAGE_OF = (
    r"(?:(?:daily|weekly|monthly) )?(?:average|avg|mean) "
    r"(?:(?:daily|weekly|monthly) )?(?:number of )?"
)
_AVERAGE_CUE_RE = re.compile(rf"\b{_AVERAGE_OF}")
# A source request may open with its period, with a request to see only some data, as in "Can
# I see only my Apple Watch steps?", or with its measure or source, as in "iPhone steps in May
# 2026" but not "Resting heart rate on Apple Watch: what does it mean?".
_SOURCE_REQUEST_RE = re.compile(
    rf"(?:{_LEADING_PERIOD},? "
    r"|(?:in|on|during|between|from|for|over|since|last|this|yesterday|today)\b[^,]{0,60}, )?"
    # Any opening may follow an average, after a short detail or "the", as in "Average my
    # watch steps", "The average number of steps from my iPhone" or "At home, average ...".
    # "What is the average" needs the user's own source, as in "What is the average daily
    # steps from my Apple Watch?", so "What is the average HRV on Apple Watch?" stays general.
    rf"(?:(?:[^,]{{1,60}}, )?(?:what (?:was|were) the |the "
    rf"|what(?: is| are|'s|\u2019s) the (?=.*\bmy (?:{DATA_SOURCE_PATTERN}|phone|watch)\b))?"
    rf"{_AVERAGE_OF})?"
    rf"(?:{_DATA_REQUEST_RE.pattern}|(?:were|was) there\b"
    r"|are there (?:any )?(?:days|weeks|months|nights)\b|(?:just|only|keep|do i have)\b"
    r"|what (?:about|devices?|sources?|apps?)\b"
    rf"|(?:(?:how (?:do|can|could) |can |could )(?:i|we) |is there a way to ){_RETRIEVE}"
    rf"|(?:(?:daily|weekly|monthly) )?(?:{DATA_SOURCE_PATTERN}|{_SOURCE_DATA})\b"
    r"(?!.*\b(?:what (?:does|do|is|are)|how(?! (?:many|much|far|long|often)\b))\b))"
)
_SOURCE = rf"(?:(?:my|the|an?) )?{DATA_SOURCE_PATTERN}"
# An unnamed device counts only as "my phone" or "the watch".
_DEVICE = r"(?:my|the) (?:phone|watch)"
_ANY_SOURCE = rf"(?:{_SOURCE}|{_DEVICE})"
# Right after a restriction or an exclusion, a bare "phone" or "watch" is a device too when it
# ends the phrase or comes before its data or period, as in "without watch", "only watch
# workouts" or "Exclude phone from ...", but not in "Filter my runs to watch progress".
_LIMITED_SOURCE = (
    rf"(?:{_ANY_SOURCE}\b|(?:an? )?(?:phone|watch)(?=$|,"
    rf"| (?:only|data|from|in|during|on|last|this|since|between|{_SOURCE_DATA})\b"
    rf"| for (?:{_ANY_MONTH_PATTERN}|\d+)\b))"
)
_EXCLUDE = (
    r"(?:exclud\w*|omit\w*|ignor\w*|without|except"
    r"|(?:do not|don['\u2019]?t) (?:include|count|use))"
)
# Restricting to, excluding or grouping/comparing by sources limits any answer, as in "Only from
# my phone", "Keep that Watch-only filter", "Don't count workouts from my phone", "Filter daily
# steps to Apple Watch", "Split it by source", "Compare my steps across devices" or, for a
# selected answer, "From my Apple Watch". "My watch only counts steps during workouts" describes
# the device instead.
_SOURCE_LIMIT_RE = re.compile(
    rf"\b(?:only|just) (?:(?:from|on|with|by|using|via) )?{_LIMITED_SOURCE}"
    rf"|\b{_EXCLUDE} (?:(?:{_SOURCE_DATA} )?(?:from|on|by|for) )?{_LIMITED_SOURCE}"
    rf"|\b(?:{DATA_SOURCE_PATTERN}|phone|watch|device)[- ]only\b"
    r"(?! (?:counts?|tracks?|records?|logs?|measures?)\b)"
    rf"|\b(?:filter|restrict|limit)\w*(?: [\w,'-]+){{0,8}} to {_LIMITED_SOURCE}"
    r"|\b(?:by|per|each) (?:(?:recording|tracking) )?(?:devices?|sources?|apps?)\b"
    r"|\b(?:compar(?:e|ing)|group(?:ed|ing)?|split(?:ting)?|break(?:ing)? down|broken down)"
    r"(?: [\w,'-]+){0,6} (?:across|between) (?:(?:my|the) )?(?:devices|sources|apps)\b"
    rf"|^(?:and |but )?(?:from|on|with|by|using|via) {_ANY_SOURCE}(?: only)?$"
)
# A question, as in "Can I track runs without my phone?", is limited only if it asks for data.
_QUESTION_RE = re.compile(
    r"(?:(?:and|hey|hi|hello),? )?(?:how|what|why|which|when|where|who|can|could|would|will"
    r"|do(?! not)|does|did|is|are|was|were|has|have|had)\b"
)
# Otherwise a named source must scope the data, as in "my Strava runs", "steps from both my
# Apple Watch and iPhone" or "did my iPhone count". A name alone, as in "Strava or Garmin for
# running?", does not.
_NAMED_SCOPE_RE = re.compile(
    # The data may follow an average, as in "Apple Watch daily average steps".
    rf"\b{DATA_SOURCE_PATTERN}(?:'s|\u2019s)? (?:{_AVERAGE_OF})?"
    r"(?:(?!(?:or|and|for|than|vs|versus)\b)[\w-]+ )?"
    rf"{_SOURCE_DATA}\b"
    rf"|\b(?:from|on|in|into|using|via|with|through|by|between|both|either) {_SOURCE}\b"
    rf"|\b(?:did|has|have|my|which|each|both) {_SOURCE} (?:\w+ ){{0,2}}"
    r"(?:count|record|track|log|measure)"
)
# or an unnamed device must hold, have recorded or compare it, as in "from my phone", "my watch
# workouts", "did my watch record", "which app recorded" or "which device has the most steps",
# but not "Which devices record heart rate?" or "My phone stopped counting steps".
_ANY_DEVICE = r"(?:(?:my|the) )?(?:phones?|watch(?:es)?|devices?|sources?|apps?)"
_DEVICE_SCOPE_RE = re.compile(
    rf"\b(?:from|on|in|into|using|via|with|through|by|between) {_DEVICE}\b"
    rf"|\b{_DEVICE}(?:'s|\u2019s)? (?:{_AVERAGE_OF}|(?:daily|weekly|monthly) )?{_SOURCE_DATA}\b"
    rf"|\b(?:did|has|have) {_ANY_DEVICE} (?:\w+ ){{0,2}}(?:count|record|track|log|measure)"
    rf"|\b(?:which|what|each|both) {_ANY_DEVICE} (?:\w+ ){{0,2}}"
    r"(?:count|record|track|logg|measur)ed\b"
    r"|\bwhich (?:devices?|sources?|apps?) (?:\w+ ){0,3}(?:more|most|fewer|less) "
    rf"(?!accurate\b)(?:\w+ )?{_SOURCE_DATA}\b"
)


def _is_data_request(text: str) -> bool:
    return _DATA_REQUEST_RE.match(text) is not None and _ADVICE_RE.search(text) is None


def names_data_source(question: str) -> bool:
    """Return whether a data request is limited to, grouped by or compares recording sources.

    Local planning, optional planning and saved-answer reuse share this one recognizer.
    """
    text = normalize_request(question)
    if _ADVICE_RE.search(text) is not None:
        return False
    explained = _EXPLANATION_RE.search(text) is not None
    limited = not explained and _SOURCE_LIMIT_RE.search(text) is not None
    if limited and _QUESTION_RE.match(text) is None:
        return True
    if _SOURCE_REQUEST_RE.match(text) is None or _SOURCE_DATA_RE.search(text) is None:
        return False
    # A named source keeps every form that was refused before. An explanation that mentions
    # an unnamed device, as in "My phone tracks steps, how do I turn that off?", asks for none.
    return (
        limited
        or _NAMED_SCOPE_RE.search(text) is not None
        or (not explained and _DEVICE_SCOPE_RE.search(text) is not None)
    )


_WEEKDAY_PATTERN = "monday|tuesday|wednesday|thursday|friday|saturday|sunday"
_PERIOD_COUNT = rf"(?:\d+|{'|'.join(_WORD_COUNTS)}|few|several)"
_TIME_UNIT = (
    r"(?:weeks?|months?|years?|weekends?|quarters?|mornings?|afternoons?|evenings?|nights?"
    rf"|{_ANY_MONTH_PATTERN}|{_WEEKDAY_PATTERN})"
)
_SOURCE_REFERENCE_RE = re.compile(r"\b(?:that|it|those|them|these|this)\b")
_NON_REF_DEMONSTRATIVE_RE = re.compile(
    rf"\bthis (?:(?:past|last) (?:{_PERIOD_COUNT} )?(?:days?|{_TIME_UNIT})|{_TIME_UNIT})\b"
    rf"|\bthese (?:past|last) (?:{_PERIOD_COUNT} )?(?:days?|weeks?|months?|years?|weekends?)\b"
    rf"|\b{_SOURCE_MEASURE} that (?:"
    rf"(?:{_ANY_SOURCE}|i) (?:(?:has|have|had|did) )?"
    r"(?:count|record|track|log|measur|took|did|ran|rode|walked|"
    r"completed|finished|got|had|burned|slept|saved|synced)\w*"
    r"|(?:came|were|was|are|is|have|had)\b)"
)
_SOURCE_TIME_SCOPE_RE = re.compile(
    rf"\b(?:in|for|during|on) (?:{_ANY_MONTH_PATTERN})\b"
    rf"|\b(?:in|for|during) \d{{4}}\b"
    rf"|\b(?:\d{{1,2}}(?:st|nd|rd|th)? (?:of )?(?:{_ANY_MONTH_PATTERN})"
    rf"|(?:{_ANY_MONTH_PATTERN}) (?:\d{{1,2}}(?:st|nd|rd|th)?|\d{{4}}))\b"
    rf"|\b(?:this|last|past|these) (?:(?:last|past) )?(?:{_PERIOD_COUNT} )?(?:days?|{_TIME_UNIT})\b"
    rf"|\b(?:year to date|today|yesterday|on (?:{_WEEKDAY_PATTERN})|\d{{4}}-\d{{2}}-\d{{2}})\b"
)


def _has_prior_answer_reference(text: str) -> bool:
    """Return whether ``text`` keeps an answer reference outside temporal/relative clauses."""
    return _SOURCE_REFERENCE_RE.search(_NON_REF_DEMONSTRATIVE_RE.sub(" ", text)) is not None


def is_independent_data_source_request(question: str) -> bool:
    """Return whether a source-scoped request names its own data instead of editing an answer."""
    text = normalize_request(question)
    if (
        not names_data_source(question)
        or _SOURCE_MEASURE_RE.search(text) is None
        or _has_prior_answer_reference(text)
    ):
        return False
    return followup_clarification(text) is None or _SOURCE_TIME_SCOPE_RE.search(text) is not None


# Other workout types, by local activity key. Only the optional provider answers these.
# "Walking" alone also means everyday walking, as in "How much walking did I do?".
_OTHER_WORKOUTS = (
    ("swimming", r"swims?|swimming"),
    ("walking", r"walks?|walking (?:workouts?|sessions?)"),
    ("hiking", r"hikes?|hiking"),
    ("rowing", r"rowing"),
    ("yoga", r"yoga"),
    ("pilates", r"pilates"),
)
_WORKOUT_TERM = "|".join((ACTIVITY_TERM_PATTERN, *(pattern for _, pattern in _OTHER_WORKOUTS)))
_WORKOUT_TERM_RE = re.compile(rf"\b(?:{_WORKOUT_TERM})\b")
# A workout type named as the subject of the request, as in "my last swim", "top 3
# rides" or "how many open-water swims", and not as a verb, as in "How many steps did I
# walk?".
_REQUESTED_WORKOUT_RE = re.compile(
    r"\b(?:my|last|latest|recent|the|top|longest|shortest|many|much|all|any|\d+) "
    rf"(?:[\w-]+ )?(?:{_WORKOUT_TERM})\b"
)
# Tools whose activity_type filter keeps one workout type.
_WORKOUT_TOOLS = frozenset(
    {
        "get_last_workout",
        "get_top_workouts",
        "get_recent_workouts",
        "get_period_summary",
        "get_comparison",
    }
)


def _workout_key(term: str) -> str | None:
    if (activity := activity_type_for_term(term)) is not None:
        return activity_type_key(activity)
    return next((key for key, pattern in _OTHER_WORKOUTS if re.fullmatch(pattern, term)), None)


def requested_workout_activity(question: str) -> str | None:
    """Return the activity key of the one workout type a data request is about, if any.

    Requests that name several workout types, or none, and advice return ``None``.
    """
    text = normalize_request(question)
    if not _is_data_request(text) or _REQUESTED_WORKOUT_RE.search(text) is None:
        return None
    keys = {_workout_key(term.group()) for term in _WORKOUT_TERM_RE.finditer(text)}
    return keys.pop() if len(keys) == 1 else None


def plan_drops_requested_activity(
    question: str, tool_name: str, arguments: Mapping[str, object]
) -> bool:
    """Return whether a plan would answer a one-workout-type request for other workouts.

    The plan keeps the request when a workout tool filters on the same activity, however
    it is spelled, or on a type the request names in full, as FunctionalStrengthTraining
    for "my last functional strength training". A missing filter, another activity or a
    tool without one drops it.
    """
    requested = requested_workout_activity(question)
    if requested is None or tool_name == "get_fallback_answer":
        return False
    planned = arguments.get("activity_type") if tool_name in _WORKOUT_TOOLS else None
    key = activity_type_key(planned) if isinstance(planned, str) else ""
    named = re.sub(r"[^a-z0-9]", "", normalize_request(question))
    return not key or (key != requested and key not in named)


_UNSUPPORTED_MEASUREMENT_LABELS = {
    "water": "water intake",
    "weight": "body weight",
    "spo2": "blood oxygen",
    "vo2": "VO2 max",
    "bp": "blood pressure",
}
_UNSUPPORTED_MEASUREMENT_RE = (
    r"(?P<water>(?:(?:logged|recorded|tracked) )?(?:dietary )?water intake"
    r"|(?:logged|recorded|tracked) (?:dietary )?water|dietary water)"
    r"|(?P<weight>body weight)"
    r"|(?P<spo2>(?:blood oxygen|spo2)(?: (?:saturation|levels?))?)"
    r"|(?P<vo2>vo2 ?max)"
    r"|(?P<bp>blood pressure)"
)
_UNSUPPORTED_MOD = (
    r"(?:(?:average|avg|mean|median|total|min|minimum|max|maximum|daily|weekly|monthly|"
    r"last|latest|most recent) ){0,2}"
)
_UNSUPPORTED_VIEW_OF = (
    r"(?:(?:a|the|my) )?(?:(?:daily|weekly|monthly|average|avg|mean|total) )?"
    r"(?:trend|chart|graph|history|summary|average|avg|mean|total) (?:of|for) (?:(?:my|the) )?"
)
_LOGGED_WATER_RE = re.compile(
    r"^how much (?:dietary )?water(?: intake)? "
    r"(?:did i (?:log|record|track)|have i (?:logged|recorded|tracked))"
    rf"(?: (?:{_GRAN_SUFFIX}))?(?:(?:, | )(?P<tail>.+))?$"
)
_UNSUPPORTED_RETRIEVAL_RE = re.compile(
    r"^(?:"
    r"(?P<show>(?:show|plot|chart|graph|display|view|see|get|give|list) (?:me )?)"
    rf"(?P<show_scope>{_UNSUPPORTED_VIEW_OF}|(?:my|the) )?"
    r"|(?P<past>what (?:was|were) my )"
    r"|(?P<present>what(?:'s|\u2019s| is| are) my )"
    r"|(?P<bare_my>my )"
    rf"){_UNSUPPORTED_MOD}(?:{_UNSUPPORTED_MEASUREMENT_RE})"
    r"(?: (?:trends?|charts?|graphs?|history|averages?|avg|readings?|measurements?))?"
    r"(?: over time)?"
    rf"(?: (?:{_GRAN_SUFFIX}))?"
    r"(?:(?:, | )(?P<tail>.+))?$"
)
_UNSUPPORTED_ANCHOR = date(2000, 6, 15)
_UNSUPPORTED_WEEK_OF_MONTH_RE = re.compile(
    rf"(?:(?:in|for|during|over) )?the (?:first|second|third|fourth|last) week of "
    rf"(?P<month>{_MONTH_PATTERN})(?: (?P<year>\d{{4}}))?"
)


def _unsupported_measurement_fallback(key: str) -> dict[str, Any]:
    label = _UNSUPPORTED_MEASUREMENT_LABELS[key]
    return _fallback_plan(
        f"Chat can't show {label}. You can check Apple Health for any entries.",
        "unsupported",
    )


def _is_core_period(clause: str) -> bool:
    """Return whether ``clause`` is a valid core date period or missing-year month/day."""
    try:
        return _general_period(clause, _UNSUPPORTED_ANCHOR) is not None
    except _MissingYearError:
        return True
    except (ValueError, OverflowError):
        return False


def _counts_from_latest_day(clause: str | None) -> bool:
    """Return whether a period is rolling, this or last week/month/year, or year to date.

    A named month, explicit range or single day carries its own dates instead.
    """
    if clause is None:
        return False
    calendar = _CALENDAR_PERIOD_RE.fullmatch(clause)
    return _ROLLING_DAYS_RE.fullmatch(clause) is not None or (
        calendar is not None and calendar["month"] is None
    )


def _is_trend_request(text: str, trend_metrics: list[str]) -> bool:
    """Return whether the anchored planner would plan ``text`` as one supported trend.

    The check mirrors the dated path in order (rankings first) on a fixed probe day.
    Only a real trend plan counts, not a clarification. The probe plan only answers
    "recognised?"; no date from it ever reaches a reply.
    """
    head, clause = _split_date_clause(text)
    if _ranking_workouts_plan(text, head, clause, _UNSUPPORTED_ANCHOR) is not None:
        return False
    if grouped := _grouped_step_trend_text(text):
        text, trend_metrics = grouped, _trend_metrics(grouped)
    plan = _trend_plan(text, trend_metrics, _UNSUPPORTED_ANCHOR) if trend_metrics else None
    return plan is not None and plan["tool_name"] == "get_trend"


def _is_unsupported_period(clause: str) -> bool:
    """Validate one core date period, week-of-month, or compared pair of core periods."""
    if match := _UNSUPPORTED_WEEK_OF_MONTH_RE.fullmatch(clause):
        month, year = match.group("month"), match.group("year")
        return year is None or _is_core_period(f"{month} {year}")
    parts = re.split(r" compared (?:to|with) ", clause)
    if len(parts) == 1:
        return _is_core_period(parts[0])
    return len(parts) == 2 and all(_is_core_period(part) for part in parts)


def _unsupported_measurement_plan(text: str) -> dict[str, Any] | None:
    """Return an unsupported fallback for explicit personal retrieval of 5 measurements."""
    body = _without_trailing_grouping(text)
    if water := _LOGGED_WATER_RE.fullmatch(body):
        tail = water.group("tail")
        if tail is None or _is_unsupported_period(tail):
            return _unsupported_measurement_fallback("water")
        return None
    match = _UNSUPPORTED_RETRIEVAL_RE.fullmatch(body)
    if match is None:
        return None
    tail = match.group("tail")
    if tail is not None and not _is_unsupported_period(tail):
        return None
    if (match.group("present") or match.group("bare_my")) and tail is None:
        return None
    if (
        match.group("show")
        and tail is None
        and not re.search(r"\bmy\b", match.group("show_scope") or "")
    ):
        return None
    key = next(name for name in _UNSUPPORTED_MEASUREMENT_LABELS if match.group(name) is not None)
    return _unsupported_measurement_fallback(key)


def plan_local_question(question: str, profile: DataProfile) -> dict[str, Any] | None:
    """Return a safe local tool plan for well-known question patterns.

    Returns ``None`` when the wording is outside the deliberately small
    fallback vocabulary so the caller can show the normal fallback response.
    """
    source_scoped = names_data_source(question)
    try:
        plan = _plan_question(question, profile)
    except _MissingYearError as missing:
        if not source_scoped:
            return _fallback_plan(missing.clarification(profile), "clarification_needed")
        plan = None
    # No tool keeps, groups or compares the apps or devices that recorded the data. Never
    # answer such a request for every source, send it to the optional provider, or ask it
    # for a year, date, metric or selected answer that still leaves it unanswered.
    # Specialized clarifications already explain unsupported details, so they stay.
    if source_scoped and (
        plan is None
        or plan["tool_name"] != "get_fallback_answer"
        or plan["arguments"].get("text")
        in (
            _DATE_CLARIFICATION,
            _TREND_CLARIFICATION,
            followup_clarification(normalize_request(question)),
        )
    ):
        return _fallback_plan(SOURCE_CLARIFICATION, "clarification_needed")
    return plan


def _plan_question(question: str, profile: DataProfile) -> dict[str, Any] | None:
    if is_sleep_question(question):
        return _sleep_plan(question, profile)
    text = normalize_request(question)
    if clarification := followup_clarification(text):
        return _fallback_plan(clarification, "clarification_needed")
    if recent_plan := _recent_workouts_plan(text, profile.latest_date):
        return recent_plan

    # A comparison must consume both periods before single-scope planning.
    trend_metrics = _trend_metrics(text)
    if re.search(r"\b(?:compare|versus|vs)\b", text):
        if scope := re.search(r"\b(this|last) (week|month)\b", text):
            return _relative_comparison_plan(text, scope, profile.latest_date)
        if (
            trend_metrics
            or re.search(r"\bstep\b", text)
            or (_activity_type(question) is None and not re.search(r"\bworkouts?\b", text))
        ):
            return _explicit_metric_comparison_plan(question)
        # Leave open-ended questions about selected workouts to optional planning.
        if _split_date_clause(text)[1] is None and not re.search(r"\b(?:week|month)\b", text):
            return None
        return _fallback_plan(
            "Compare this week with last week, or this month with last month.",
            "clarification_needed",
        )
    # Explicit ranges need no anchor; relative ones use the latest recorded day.
    if average_plan := _metric_average_plan(text, profile.latest_date):
        return average_plan
    if step_plan := _step_total_plan(text, profile.latest_date):
        return step_plan
    if (
        not trend_metrics
        and _activity_type(question) is None
        and _ADVICE_RE.search(text) is None
        and not names_data_source(question)
        and (unsupported := _unsupported_measurement_plan(text)) is not None
    ):
        return unsupported
    as_of = profile.latest_date
    if as_of is None:
        if _has_rolling_clause(text):
            return _date_clarification(missing_anchor=True)
        # A complete calendar date supplies its own bounds, even before an import.
        # Keep these requests local, including invalid dates that need clarification.
        _, scope = _split_date_clause(_without_trailing_grouping(text))
        if _counts_from_latest_day(scope) and _is_trend_request(text, trend_metrics):
            # "Show daily steps this week" counts back from the latest recorded day.
            # Without one, ask for explicit dates; remote planning must not pick a day.
            return _date_clarification(missing_anchor=True)
        if scope is None or not _is_on_clause(scope):
            return None
        try:
            as_of = _parse_single_day(scope, None)
        except ValueError:
            return _date_clarification()

    head, clause = _split_date_clause(text)
    if ranking_plan := _ranking_workouts_plan(text, head, clause, as_of):
        return ranking_plan
    if grouped_steps := _grouped_step_trend_text(text):
        return _trend_plan(grouped_steps, _trend_metrics(grouped_steps), as_of)
    if trend_metrics:
        return _trend_plan(text, trend_metrics, as_of)

    lower = question.lower()
    activity_type = _activity_type(question)
    has_rolling = _has_rolling_clause(text)
    has_on_date = _is_on_clause(clause)

    try:
        period = _general_period(clause, as_of)
    except (ValueError, OverflowError):
        return _date_clarification()

    if re.search(r"\b(?:heart[- ]rate|hr) during (?:my |the )?(?:last|latest|most recent)\b", text):
        return _fallback_plan(_WORKOUT_HR_CLARIFICATION, "clarification_needed")
    totals = _summary_filters(head) or _measure_totals(head)
    latest = _LATEST_WORKOUT_HEAD_RE.fullmatch(head)
    if latest is None and _LATEST_WORKOUT_MENTION_RE.search(head):
        opener = _LATEST_WORKOUT_OPENER_RE.match(head)
        latest = _LATEST_WORKOUT_HEAD_RE.fullmatch(head, opener.end() if opener else 0)
    if (has_rolling or has_on_date) and (period is None or (totals is None and latest is None)):
        return _fallback_plan(
            "Ask for one trend, a training summary, a recent workout, or a ranking. "
            "Try Top 3 longest runs in the last 30 days.",
            "clarification_needed",
        )

    # A period word is a scope, not evidence that the user asked for a latest
    # workout. Only a complete singular latest-workout request reaches the tool;
    # plural period-only requests are left for an honest fallback. One latest
    # workout is never a period total, so this runs before the summary rules.
    if latest is not None:
        return _latest_workout_plan(latest, period, text)
    if _LATEST_WORKOUT_MENTION_RE.search(text):
        return _latest_workout_clarification(
            text,
            unsupported_generic=len(_LATEST_WORKOUT_ITEM_RE.findall(text)) < 2,
        )

    if totals is not None:
        if totals.clarification is not None:
            return _fallback_plan(totals.clarification, "clarification_needed")
        if period is None and totals.example is not None:
            return _fallback_plan(
                "Give one date range for that total, such as last month or over the last "
                f"30 days. Try “{totals.example} last month”.",
                "clarification_needed",
            )
        start, end = period or (as_of - timedelta(days=6), as_of)
        arguments: dict[str, Any] = {"start_date": start.isoformat(), "end_date": end.isoformat()}
        if has_on_date:
            arguments["title"] = format_date(start)
        arguments.update(totals.filters)
        return {
            "tool_name": "get_period_summary",
            "arguments": arguments,
        }
    unit_clarification = _unit_question_clarification(text)
    if unit_clarification is not None or _asks_for_workout_totals(lower, activity_type):
        # One latest workout named another way, as in "my last bike ride", is not a total.
        if re.search(rf"\b(?:last|latest|most recent) (?:long )?{ACTIVITY_TERM_PATTERN}\b", text):
            return _latest_workout_clarification(text)
        return _fallback_plan(
            unit_clarification or _SUMMARY_SCOPE_CLARIFICATION, "clarification_needed"
        )

    if activity_type is not None and period is not None:
        # A named source or unit gets its own guidance; an example keeps a request for miles.
        unit, clarification = _requested_unit(re.findall(r"[a-z0-9']+", text))
        if names_data_source(question):
            clarification = SOURCE_CLARIFICATION
        start, end = period
        example = _workout_total_example(
            activity_type, start, end, " in miles" if unit == "mi" else ""
        )
        return _fallback_plan(clarification or example, "clarification_needed")

    return None
