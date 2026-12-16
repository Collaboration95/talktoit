"""Render only the display fields of validated chat templates for a plain terminal."""

from __future__ import annotations

import math
import re
from calendar import monthrange
from collections.abc import Callable
from dataclasses import dataclass
from datetime import date, datetime, timedelta
from decimal import ROUND_HALF_UP, Decimal
from itertools import groupby
from textwrap import fill
from typing import Any, cast
from zoneinfo import ZoneInfo

from pydantic import BaseModel, ValidationError

from app.db.data_profile import display_activity_type
from app.db.queries import miles_from_meters
from app.llm.answer_facts import (
    METRIC_AVERAGE_GAP_NOTE,
    STEP_TOTAL_GAP_NOTE,
    WorkoutCoverage,
    classify_trend_metric,
    deterministic_narrative,
    has_positive_distance,
    has_subunit_average,
    metric_average_narrative,
    metric_average_value,
    miles_fact,
    narration_facts,
    ranked_list_body,
    recent_workouts_narrative,
    recorded_distance_meters,
    step_total_narrative,
    trend_narration_misstates,
    workout_coverage,
)
from app.models import templates as tmpl
from app.models.chat import ChatResponse
from app.presentation import (
    AVERAGE_WORDS,
    format_date,
    format_date_range,
    format_date_span,
    format_duration_filter,
    format_label,
    format_step_total,
    format_value,
)

_SINGAPORE = ZoneInfo("Asia/Singapore")
_MONTHS = ("Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec")
_DEFAULT_FALLBACK = "No answer available. Try a complete question."
_MISSING = "no data"
_NO_COMPARISON = "no comparison"
_STEP_COUNTING_NOTE = "Step totals include all sources. Two devices can count the same steps."
_STEP_COMPARISON_LABELS = frozenset({"steps per observed day", "steps"})

_MAX_TREND = 14
_MAX_RANKED = 10
_MAX_SUMMARY = 12
_MAX_COMPARISON = 8
_MAX_LABEL = 52
_MAX_TITLE = 96
_MAX_UNIT = 20
_MAX_PROSE = 240
_MIN_GAP_RUN = 3
_MAX_VALUE = 1e15

_GRANULARITY_ADJECTIVES = {"day": "daily", "week": "weekly", "month": "monthly"}
_GENERIC_COMPARISON_TITLES = frozenset({"", "compare", "comparison", "measured metric comparison"})
_NON_DISPLAY_FIELDS = {
    "metric_id",  # A validated identifier such as "resting_hr", shown only by its heading.
    "gps_route",
    "workout_id",
    "workout_fingerprint",
    "value_basis",
    "question",
    "reason",
    "table",
}

_ISO_DAY_RE = re.compile(r"^(\d{4})-(\d{2})-(\d{2})$")
_ISO_WEEK_RE = re.compile(r"^(\d{4})-W(\d{2})$")
_ISO_MONTH_RE = re.compile(r"^(\d{4})-(\d{2})$")
_ZERO_DAY_RE = re.compile(r"\b0([1-9]) ([A-Z][a-z]{2})\b")
_ANSI_RE = re.compile(
    r"\x1b\[[0-?]*[ -/]*[@-~]|\x9b[0-?]*[ -/]*[@-~]"
    r"|\x1b\][^\x07\x1b\n]*(?:\x07|\x1b\\|$)|\x9d[^\x07\x9c\n]*(?:\x07|\x9c|$)"
    r"|\x1b[PX^_][^\x1b\n]*(?:\x1b\\|$)|[\x90\x98\x9e\x9f][^\x9c\n]*(?:\x9c|$)|\x1b[@-Z\\-_]"
)
_SPACE_CTRL_RE = re.compile(r"[\t\n\r\x0b\x0c\x85\u2028\u2029]+")
# Display strings, including optional prose, can originate outside the app.
# Reject obvious internal content even when it appears in a valid text field.
_SUSPICIOUS_RE = re.compile(
    r"\b(?:select\b.{1,240}\bfrom|insert\s+into|delete\s+from|drop\s+table|create\s+table"
    r"|alter\s+table|pragma|union\s+select)\b|\bselect\s+[\d*('\"]|\bsql\s*:"
    r"|(?:^|[\s\"'(\[=])(?:[.~]{0,2}/[\w.-]+|[A-Za-z]:\\)|file://"
    r"|\b[\w.-]+\.(?:duckdb|sqlite3?|parquet|xml|env)\b|\byou are\b.{0,48}\bassistant\b"
    r"|\b(?:system prompt|developer prompt|ignore previous instructions"
    r"|debug|traceback|stack trace)\b"
    r"|\b(?:system|developer|source|workout id)\s*[:=]|[{}\[\]]|</?(?:system|developer)>"
    r"|\b\w+_\w+\b|\bHK\w*(?:TypeIdentifier|ActivityType)|\bcom\.apple\.|\b0x[a-f0-9]+\b"
    r"|\b[a-f0-9]{16,}\b|\b[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\b"
    r"|\b(?:coordinates|linestring|geojson|latitude|longitude)\b|\d+\.\d{3,},\s*-?\d+\.\d{3,}",
    re.IGNORECASE,
)


def sanitize_text(text: str) -> str:
    """Make terminal control sequences and BiDi overrides inert in plain text."""
    if text.isprintable():
        return text.strip()
    plain = _SPACE_CTRL_RE.sub(" ", _ANSI_RE.sub("", text))
    return "".join(char for char in plain if char.isprintable()).strip()


def _clean_text(text: str, limit: int) -> str:
    cleaned = sanitize_text(text)
    return cleaned if len(cleaned) <= limit else f"{cleaned[: limit - 3].rstrip()}..."


def _safe_prose(text: str) -> str:
    cleaned = sanitize_text(text)
    return "" if not cleaned or _SUSPICIOUS_RE.search(cleaned) else _clean_text(cleaned, _MAX_PROSE)


_SLEEP_NOTE = (
    "Records are grouped by start date and can include time awake or in bed. "
    "This does not measure time asleep."
)
_SLEEP_COUNT_UNAVAILABLE = "Count of start dates unavailable."


def _sleep_caveat(*, multi_day: bool = True) -> str:
    return f"{_SLEEP_NOTE} Some days may have no records." if multi_day else _SLEEP_NOTE


def _is_step_trend(metric_label: str, metric_unit: str) -> bool:
    return classify_trend_metric(metric_label, metric_unit) == "steps"


def _has_measured_step_comparison(metrics: list[tmpl.ComparisonMetric]) -> bool:
    def _measured(value: float | None, observed_days: int | None) -> bool:
        return (
            value is not None
            and math.isfinite(value)
            and (observed_days is None or observed_days > 0)
        )

    return any(
        m.value_basis != "observation_mean"
        and sanitize_text(m.label).casefold() in _STEP_COMPARISON_LABELS
        and sanitize_text(m.unit).casefold() == "steps/day"
        and (
            _measured(m.this_value, m.this_observed_days)
            or _measured(m.last_value, m.last_observed_days)
        )
        for m in metrics
    )


def _append_step_note(lines: list[str]) -> list[str]:
    if not lines or any(_STEP_COUNTING_NOTE in line for line in lines):
        return lines
    return [*lines, _STEP_COUNTING_NOTE]


def _valid_raw(value: object, raw: object) -> bool:
    """Reject lossy coercions and unsafe text in mutable response dictionaries."""
    if value is None:
        return True
    if isinstance(value, bool):
        return isinstance(raw, bool)
    if isinstance(value, int | float):
        valid_type = (
            isinstance(raw, int) if isinstance(value, int) else isinstance(raw, int | float)
        )
        return valid_type and not isinstance(raw, bool) and abs(value) <= _MAX_VALUE
    if isinstance(value, date | datetime):
        return isinstance(raw, str | date | datetime)
    if isinstance(value, str):
        return isinstance(raw, str) and not _SUSPICIOUS_RE.search(sanitize_text(value))
    if isinstance(value, BaseModel):
        return isinstance(raw, dict) and all(
            _valid_raw(getattr(value, field_name), raw[field_name])
            for field_name in type(value).model_fields
            if field_name in raw and field_name not in _NON_DISPLAY_FIELDS
        )
    if isinstance(value, list):
        return isinstance(raw, list) and all(
            _valid_raw(item, raw_item) for item, raw_item in zip(value, raw, strict=True)
        )
    return True


def _validate_strict[T: BaseModel](model_cls: type[T], data: dict[str, Any]) -> T | None:
    try:
        parsed = model_cls.model_validate(data)
    except (ValidationError, OverflowError):
        return None
    return parsed if _valid_raw(parsed, data) else None


def _retry_trend_counts(data: dict[str, Any]) -> tmpl.TrendChartData | None:
    raw_series = data.get("series")
    if not isinstance(raw_series, list) or not any(
        isinstance(r, dict) and r.get("record_start_days") is not None for r in raw_series
    ):
        return None
    stripped = [
        {k: v for k, v in r.items() if k != "record_start_days"}
        if isinstance(r, dict) and "record_start_days" in r
        else r
        for r in raw_series
    ]
    base = _validate_strict(tmpl.TrendChartData, {**data, "series": stripped})
    if not base or base.granularity == "day" or not (base.start_date and base.end_date):
        return base
    kept = list(stripped)
    reintroduced = False
    for idx, (pt, raw) in enumerate(zip(base.series, raw_series, strict=True)):
        cnt = raw.get("record_start_days") if isinstance(raw, dict) else None
        b = _parse_bucket(pt, base.granularity, base.start_date, base.end_date)
        if (
            pt.value is not None
            and type(cnt) is int
            and b
            and 1 <= cnt <= (b.end - b.start).days + 1
        ):
            kept[idx] = raw
            reintroduced = True
    if not reintroduced:
        return base
    return _validate_strict(tmpl.TrendChartData, {**data, "series": kept}) or base


def _validate[T: BaseModel](model_cls: type[T], data: object) -> T | None:
    if not isinstance(data, dict):
        return None
    parsed = _validate_strict(model_cls, data)
    if parsed is not None or model_cls is not tmpl.TrendChartData:
        return parsed
    return cast(T | None, _retry_trend_counts(data))


def _format_minutes(mins: int) -> str:
    """Format whole minutes as ``7 h 15 min``, ``7 h`` or ``15 min``."""
    hours, rem = divmod(abs(mins), 60)
    sign = "-" if mins < 0 else ""
    if not hours:
        return f"{sign}{format_value(rem, 'min')}"
    return (
        f"{sign}{format_value(hours, 'h')}"
        if not rem
        else f"{sign}{format_value(hours, 'h')} {format_value(rem, 'min')}"
    )


def _format_number(
    value: float | None,
    unit: str,
    *,
    label: str = "",
    divide: int = 1,
    signed: bool = False,
    short: bool = False,
) -> str | None:
    """Format one reading. ``short`` shows a positive value that rounds to 0 as "<0.1" or "<1"."""
    if value is None:
        return None
    amount = Decimal(str(value)) / divide
    if unit.casefold() == "hours" and label.casefold() == "sleep" and not signed:
        return _format_minutes(int((amount * 60).quantize(Decimal("1"), rounding=ROUND_HALF_UP)))
    if unit == "hours":
        amount, unit = amount * 60, "min"
    elif unit == "count" and label.casefold() == "steps":
        unit = "steps"
    quantum = Decimal("0.1" if unit == "km" else "1")
    rounded = amount.quantize(quantum, rounding=ROUND_HALF_UP)
    if signed and amount and not rounded:
        return f"{'Up' if amount > 0 else 'Down'} <{quantum} {unit}".rstrip()
    if short and amount > 0 and not rounded:
        return f"<{quantum} {unit}".rstrip()
    if abs(rounded) == 1 and unit in {"sessions", "steps"}:
        unit = unit[:-1]
    formatted = format_value(float(rounded) if unit == "km" else int(rounded), unit)
    return f"+{formatted}" if signed and rounded > 0 else formatted


def _format_trend_value(value: float | None, unit: str, label: str) -> str | None:
    """Format one trend reading so a positive reading never shows as a recorded 0.

    Steps use the shared step-total text. Sleep rounds the binary minute product half-up,
    matching the web chart so 30 seconds shows as 1 min and 29 seconds as "<1 min". A
    positive Resting HR, HRV or Active Energy reading below 0.5 shows as "<1". Every
    other reading, negative values included, keeps ``_format_number``.
    """
    if value is None or not math.isfinite(value) or value < 0:
        return _format_number(value, unit, label=label)
    kind = classify_trend_metric(label, unit)
    if kind == "steps":
        return format_step_total(value)
    if kind == "sleep":
        minutes = value * 60
        mins = int(Decimal(repr(minutes)).quantize(Decimal("1"), rounding=ROUND_HALF_UP))
        return "<1 min" if minutes and not mins else _format_minutes(mins)
    if kind == "whole" and 0 < value < 0.5:
        return f"<1 {unit.strip()}"
    return _format_number(value, unit, label=label)


def _format_local_datetime(value: datetime) -> str:
    local = value.astimezone(_SINGAPORE) if value.tzinfo is not None else value
    return f"{format_date(local)}, {local:%H:%M}"


def _align_columns(rows: list[tuple[str, ...]], gap: str = "   ") -> list[str]:
    widths = [max(map(len, column)) for column in zip(*rows, strict=True)]
    return [
        "  " + gap.join(cell.ljust(width) for cell, width in zip(row, widths, strict=True)).rstrip()
        for row in rows
    ]


def _omitted_notice(total: int, shown: int, noun: str) -> list[str]:
    remaining = total - shown
    if remaining <= 0:
        return []
    word = noun if remaining == 1 else f"{noun}s"
    return [f"  ... ({remaining:,} more {word} omitted)"]


def _strip_prefix(narrative: str, *prefixes: str) -> str:
    for prefix in prefixes:
        if prefix and narrative.startswith(prefix):
            return narrative[len(prefix) :]
    return narrative


def _is_redundant(template_id: str, parsed: BaseModel, narrative: str, prefix: str = "") -> bool:
    """Hide only the built-in description when the same facts are already visible."""
    if not narrative:
        return True
    data = parsed.model_dump(exclude={"gps_route", "workout_id", "workout_fingerprint"})
    if template_id == "recent_workouts":
        return narrative == recent_workouts_narrative(data)
    if template_id == "ranked_list" and narrative == sanitize_text(ranked_list_body(data)):
        return True
    facts = narration_facts(template_id, data)
    canonical = sanitize_text(
        deterministic_narrative(
            template_id,
            facts,
            positive_distance=has_positive_distance(data),
            coverage=workout_coverage(template_id, data),
        )
    )
    return narrative == canonical.removeprefix(prefix)


def _activity_label(name: str) -> str:
    return _clean_text(display_activity_type(sanitize_text(name)), _MAX_LABEL) or "Workout"


def _render_workout_card(payload: tmpl.WorkoutCardData, narrative: str) -> list[str]:
    activity = _activity_label(payload.activity_type)
    when = _format_local_datetime(payload.date)
    if payload.date.tzinfo is not None:
        when += " SGT"
    pairs = (
        ("Duration", _format_number(payload.duration_minutes, "min") or _MISSING),
        ("Distance", _format_number(payload.distance_meters, "km", divide=1000, short=True)),
        ("Avg HR", _format_number(payload.avg_heart_rate, "bpm")),
        ("Max HR", _format_number(payload.max_heart_rate, "bpm")),
        ("Energy", _format_number(payload.energy_burned_kj, "kJ")),
        ("Elevation gain", _format_number(payload.elevation_ascent_meters, "m")),
    )
    metrics = [(name, formatted) for name, formatted in pairs if formatted is not None]
    lead = [] if _is_redundant("workout_card", payload, narrative) else [narrative]
    scope = (
        [format_duration_filter(payload.min_duration_minutes)]
        if payload.min_duration_minutes is not None
        else []
    )
    return [*lead, f"{activity} — {when}", *scope, *_align_columns(metrics)]


def _render_recent_workouts(payload: tmpl.RecentWorkoutsData, narrative: str) -> list[str]:
    title = _clean_text(payload.title, _MAX_TITLE) or "Recent workouts"
    start, end = payload.start_date, payload.end_date
    workouts = payload.workouts
    qualifiers = ["SGT"]
    if start and end and start != end:
        qualifiers.insert(0, format_date_range(start, end))
    if len(workouts) > 1:
        qualifiers.append("newest first")
    lines = [f"{title} ({', '.join(qualifiers)})"]
    if not _is_redundant("recent_workouts", payload, narrative):
        lines.insert(0, narrative)

    # The shared contract enforces 1 to 20 workouts in newest-first order.
    rows: list[tuple[str, str]] = []
    for workout in workouts:
        metrics = (
            _format_number(workout.duration_minutes, "min"),
            _format_number(workout.distance_meters, "km", divide=1000),
            _format_number(workout.energy_burned_kj, "kJ"),
            _format_number(workout.avg_heart_rate, "bpm"),
        )
        summary = ", ".join(value for value in metrics if value is not None) or _MISSING
        when = _format_local_datetime(workout.date)
        rows.append((when, f"{_activity_label(workout.activity_type)} — {summary}"))
    lines.extend(_align_columns(rows))
    if payload.has_more:
        lines.append("More workouts match this request.")
    return lines


def _render_ranked_list(payload: tmpl.RankedListData, narrative: str) -> list[str] | None:
    if any(row.rank < 1 for row in payload.rows):
        return None
    raw_title = _clean_text(payload.title, _MAX_TITLE) or "Ranked results"
    title = raw_title
    if match := re.fullmatch(r"Top [0-9]+ (.+) by (Duration|Distance|Avg Hr|Energy)", title):
        metric = match[2].lower().replace("avg hr", "average heart rate")
        title = f"{match[1]} ranked by {metric}"
    span = format_date_span(payload.period_start, payload.period_end)
    heading = f"{title} ({span})" if span else title
    titles = (title,) if title == raw_title else (title, raw_title)
    headers = tuple(f"{item} · {span}" if span else item for item in titles)
    supplied = (
        "" if narrative in headers else _strip_prefix(narrative, *(f"{h} · " for h in headers))
    )
    if not payload.rows:
        return [heading, supplied or "No ranked results matched."]
    shown = payload.rows[:_MAX_RANKED]
    rank_width = max(len(f"#{row.rank}") for row in shown)
    rows: list[tuple[str, str]] = []
    for row in shown:
        label = _clean_text(format_label(sanitize_text(row.label)), _MAX_LABEL) or "Item"
        primary = _format_number(row.value, _clean_text(row.unit, _MAX_UNIT)) or _MISSING
        secondary_unit = _clean_text(row.secondary_unit, _MAX_UNIT) if row.secondary_unit else ""
        secondary = _format_number(row.secondary_value, secondary_unit) if secondary_unit else None
        value_text = f"{primary} ({secondary})" if secondary else primary
        rows.append((f"{f'#{row.rank}':<{rank_width}}  {label}", value_text))
    lead = [] if _is_redundant("ranked_list", payload, supplied) else [supplied]
    return [
        *lead,
        heading,
        *_align_columns(rows),
        *_omitted_notice(len(payload.rows), len(shown), "row"),
    ]


@dataclass(frozen=True, slots=True)
class _TrendBucket:
    sort_key: date
    start: date
    end: date
    is_partial: bool
    label: str
    value: float | None
    record_start_days: int | None = None


def _week_end(monday: date) -> date:
    return date.max if (date.max - monday).days < 6 else monday + timedelta(days=6)


def _format_compact_range(start: date, end: date) -> str:
    if start == end:
        return format_date(start)
    if start.year != end.year:
        return format_date_range(start, end)
    if start.month != end.month:
        return (
            f"{start.day} {_MONTHS[start.month - 1]} \u2013 "
            f"{end.day} {_MONTHS[end.month - 1]} {start.year}"
        )
    return f"{start.day}\u2013{end.day} {_MONTHS[start.month - 1]} {start.year}"


def _bucket_bounds(cleaned: str, granularity: str) -> tuple[date, date, str] | None:
    try:
        if granularity == "day" and (match := _ISO_DAY_RE.fullmatch(cleaned)):
            day = date(int(match[1]), int(match[2]), int(match[3]))
            return day, day, format_date(day)
        if granularity == "week" and (match := _ISO_WEEK_RE.fullmatch(cleaned)):
            monday = date.fromisocalendar(int(match[1]), int(match[2]), 1)
            return monday, _week_end(monday), f"Week of {format_date(monday)}"
        if (
            granularity == "month"
            and (match := _ISO_MONTH_RE.fullmatch(cleaned))
            and 1 <= (month := int(match[2])) <= 12
        ):
            year = int(match[1])
            first_day = date(year, month, 1)
            last_day = date(year, month, monthrange(year, month)[1])
            return first_day, last_day, f"{_MONTHS[month - 1]} {year:04d}"
    except ValueError:
        return None
    return None


def _parse_bucket(
    point: tmpl.TrendPoint,
    granularity: str,
    start_date: date | None = None,
    end_date: date | None = None,
) -> _TrendBucket | None:
    bounds = _bucket_bounds(sanitize_text(point.bucket), granularity)
    if bounds is None:
        return None
    bucket_start, bucket_end, full_label = bounds
    if start_date is None or end_date is None:
        eff_start, eff_end, is_partial = bucket_start, bucket_end, False
    else:
        eff_start = max(bucket_start, start_date)
        eff_end = min(bucket_end, end_date)
        if eff_start > eff_end:
            return None
        is_partial = eff_start != bucket_start or eff_end != bucket_end
    label = _format_compact_range(eff_start, eff_end) if is_partial else full_label
    return _TrendBucket(
        bucket_start, eff_start, eff_end, is_partial, label, point.value, point.record_start_days
    )


def _sleep_record_start_note(item: _TrendBucket) -> str | None:
    if item.value is None or item.record_start_days is None:
        return None
    total = (item.end - item.start).days + 1
    if not 1 <= item.record_start_days <= total:
        return None
    noun = "day" if total == 1 else "days"
    return f"Records started on {item.record_start_days} of {total} {noun}."


def _render_trend_chart(payload: tmpl.TrendChartData, narrative: str) -> list[str] | None:
    points: list[_TrendBucket] = []
    for point in payload.series:
        parsed_bucket = _parse_bucket(
            point, payload.granularity, payload.start_date, payload.end_date
        )
        if parsed_bucket is None:
            return None
        points.append(parsed_bucket)
    if len({item.sort_key for item in points}) != len(points):
        return None
    points.sort(key=lambda item: item.sort_key)

    title = _clean_text(payload.title, _MAX_TITLE)
    metric_label = _clean_text(payload.metric_label, _MAX_LABEL)
    metric_unit = _clean_text(payload.metric_unit, _MAX_UNIT)
    has_bounds = payload.start_date is not None and payload.end_date is not None
    is_sleep = metric_label.casefold() == "sleep"
    is_steps = _is_step_trend(metric_label, metric_unit)
    # Prose narrated from facts that rounded a shown reading stays in the stored answer
    # and is hidden beside that reading.
    stale = trend_narration_misstates("trend_chart", payload.model_dump())
    adjective = _GRANULARITY_ADJECTIVES[payload.granularity]
    measured = sum(item.value is not None for item in points)
    single_measured = len(points) == 1 and points[0].value is not None
    single_day_sleep = (
        is_sleep
        and single_measured
        and (payload.granularity == "day" or (has_bounds and points[0].start == points[0].end))
    )
    sleep_span = is_sleep and has_bounds and payload.granularity != "day"
    counted_sleep = sleep_span and metric_unit.casefold() == "hours" and not single_day_sleep

    base_heading = "Sleep records" if is_sleep else (title or metric_label or "Trend")
    qualifiers: list[str] = []
    if is_sleep:
        if not single_day_sleep:
            if single_measured:
                qual = "total" if has_bounds else f"{adjective} total"
            else:
                qual = "daily" if payload.granularity == "day" else f"{adjective} totals"
            qualifiers.append(qual)
    elif adjective not in base_heading.casefold():
        qualifiers.append(adjective)
    if payload.start_date is not None and payload.end_date is not None and len(points) != 1:
        range_text = _format_compact_range(payload.start_date, payload.end_date)
        if range_text.casefold() not in base_heading.casefold():
            qualifiers.append(range_text)
    heading = f"{base_heading} ({', '.join(qualifiers)})" if qualifiers else base_heading
    if not points:
        empty_message = "No trend data available. Try a wider date range."
        if is_sleep:
            return [heading, empty_message, _sleep_caveat()]
        return [heading, narrative or empty_message]

    if (
        measured
        and payload.granularity == "day"
        and len(points) == 1
        and metric_label.casefold() == "steps"
    ):
        formatted_value = (
            _format_trend_value(points[0].value, metric_unit, metric_label) or _MISSING
        )
        lead = [] if stale or _is_redundant("trend_chart", payload, narrative) else [narrative]
        lines = [*lead, f"{points[0].label}   {formatted_value}"]
        return _append_step_note(lines) if is_steps else lines

    def _row_label(item: _TrendBucket) -> str:
        if not sleep_span:
            return item.label
        span = _format_compact_range(item.start, item.end)
        if item.is_partial and not single_day_sleep:
            return f"{span} (partial {payload.granularity})"
        return span

    valid_notes = (
        [_sleep_record_start_note(item) for item in points]
        if counted_sleep
        else [None] * len(points)
    )
    valid_count = sum(note is not None for note in valid_notes)
    point_notes = (
        [
            note
            if note is not None
            else (_SLEEP_COUNT_UNAVAILABLE if item.value is not None else None)
            for item, note in zip(points, valid_notes, strict=True)
        ]
        if valid_count > 0
        else valid_notes
    )

    collapsed: list[tuple[str, str, str | None, int]] = []
    for missing, group in groupby(
        zip(points, point_notes, strict=True), key=lambda pair: pair[0].value is None
    ):
        run = list(group)
        if not missing:
            for item, note in run:
                value = _format_trend_value(item.value, metric_unit, metric_label) or _MISSING
                collapsed.append((_row_label(item), value, note, 1))
        elif len(run) < _MIN_GAP_RUN:
            collapsed.extend((_row_label(item), _MISSING, None, 1) for item, _ in run)
        else:
            first, last = run[0][0], run[-1][0]
            if first.is_partial or last.is_partial or sleep_span:
                span_label = _format_compact_range(first.start, last.end)
            else:
                first_label, last_label = first.label, last.label
                span_label = (
                    f"Weeks of {first_label.removeprefix('Week of ')} "
                    f"to {last_label.removeprefix('Week of ')}"
                    if payload.granularity == "week"
                    else f"{first_label} to {last_label}"
                )
            collapsed.append(
                (span_label, f"{_MISSING} ({len(run):,} {payload.granularity}s)", None, len(run))
            )

    hide_prose = is_sleep or stale or _is_redundant("trend_chart", payload, narrative)
    lines = [heading] if hide_prose else [narrative, heading]
    omitted = 0
    half = _MAX_TREND // 2
    shown = (*collapsed[:half], *collapsed[-half:]) if len(collapsed) > _MAX_TREND else collapsed
    aligned = _align_columns(
        [(label, f"{value} · {note}" if note else value) for label, value, note, _ in shown]
    )
    if valid_count > 0 and any(len(line) > 80 for line in aligned):
        base_aligned = _align_columns([(label, value) for label, value, _, _ in shown])
        aligned = [
            f"{row}\n    {note}" if note else row
            for row, (_, _, note, _) in zip(base_aligned, shown, strict=True)
        ]
    if len(collapsed) > _MAX_TREND:
        omitted = sum(count for _, _, _, count in collapsed[half:-half])
        unit_word = payload.granularity if omitted == 1 else f"{payload.granularity}s"
        lines.extend([*aligned[:half], f"  ... ({omitted:,} {unit_word} omitted)", *aligned[half:]])
    else:
        lines.extend(aligned)
    if omitted > 0 or (len(points) > 1 and measured < len(points)):
        lines.append(f"Recorded: {measured:,} of {len(points):,} {payload.granularity}s")
    if is_sleep:
        all_counted = counted_sleep and measured > 0 and valid_count == measured
        return [*lines, _sleep_caveat(multi_day=not single_day_sleep and not all_counted)]
    return _append_step_note(lines) if is_steps and measured else lines


_NARRATED_TOTALS = frozenset({"Total Distance", "Total Duration"})


def _local_miles_summary(data: dict[str, Any], coverage: WorkoutCoverage) -> str:
    """Return the local partial summary as worded for a question that asked for miles."""
    meters = recorded_distance_meters(data)
    miles = miles_fact(None if meters is None else miles_from_meters(meters))
    return sanitize_text(
        deterministic_narrative(
            "period_summary",
            narration_facts("period_summary", data),
            miles=miles,
            positive_distance=has_positive_distance(data),
            coverage=coverage,
        )
    )


def _render_period_summary(payload: tmpl.PeriodSummaryData, narrative: str) -> list[str] | None:
    start_date, end_date = payload.period_start, payload.period_end
    if start_date > end_date:
        return None
    span = (
        format_date(start_date)
        if start_date == end_date
        else format_date_range(start_date, end_date)
    )
    redundant_titles = {span.casefold(), f"{start_date:%d %b %Y} to {end_date:%d %b %Y}".casefold()}
    if (start_date.year, start_date.month) == (end_date.year, end_date.month):
        redundant_titles |= {
            start_date.strftime("%B %Y").casefold(),
            f"{_MONTHS[start_date.month - 1]} {start_date.year}".casefold(),
        }
    title = _clean_text(format_label(sanitize_text(payload.title)), _MAX_TITLE)
    heading = span if not title or title.casefold() in redundant_titles else f"{title} ({span})"

    activity = title[: -len(" summary")].strip() if title.casefold().endswith(" summary") else ""
    supplied = _strip_prefix(
        narrative,
        f"{span} · {activity} · " if activity else "",
        f"{span} · ",
    )
    is_redundant = _is_redundant("period_summary", payload, supplied, f"{span} · ")
    lines = [supplied, heading] if supplied and not is_redundant else [heading]
    if not payload.metrics:
        empty_line = supplied if supplied and is_redundant else "No data available for this period."
        return [*lines, empty_line]

    shown = payload.metrics[:_MAX_SUMMARY]
    data = payload.model_dump(mode="json")
    coverage = workout_coverage("period_summary", data)
    # A shown local miles sentence already qualifies distance and duration; say it once.
    narrated = (
        _NARRATED_TOTALS
        if coverage is not None
        and supplied
        and not is_redundant
        and supplied == _local_miles_summary(data, coverage).removeprefix(f"{span} · ")
        else frozenset()
    )
    rows: list[tuple[str, str, str]] = []
    for metric in shown:
        unit = _clean_text(metric.unit, _MAX_UNIT)
        value = _format_number(metric.value, unit, label=metric.label, short=unit == "km")
        measured = ""
        if coverage is not None and coverage.partial(metric.label) and metric.label not in narrated:
            count, total = coverage.measured[metric.label][0], coverage.sessions[0]
            measured = f"({count:,} of {total:,} workouts)"
        rows.append(
            (_clean_text(metric.label, _MAX_LABEL) or "Metric", value or _MISSING, measured)
        )
    lines.extend(
        [*_align_columns(rows), *_omitted_notice(len(payload.metrics), len(shown), "metric")]
    )
    no_sessions = all(metric.value is None for metric in payload.metrics) or any(
        metric.label == "Workouts" and metric.unit == "sessions" and metric.value in (None, 0)
        for metric in payload.metrics
    )
    return [*lines, supplied] if supplied and is_redundant and no_sessions else lines


def _render_step_total(payload: tmpl.StepTotalData, narrative: str) -> list[str]:
    title = _clean_text(payload.title, _MAX_TITLE) or "Step total"
    span = format_date_range(payload.start_date, payload.end_date)
    lines = [f"{title} ({span})"]
    if narrative and narrative != step_total_narrative(payload.model_dump(mode="json")):
        lines.insert(0, narrative)
    observed, requested = payload.observed_days, payload.requested_days
    rows = [
        ("Total", format_step_total(payload.total_steps)),
        ("Recorded days", f"{observed:,} of {requested:,}"),
    ]
    lines.extend(_align_columns(rows))
    if observed < requested:
        lines.append(STEP_TOTAL_GAP_NOTE)
    return _append_step_note(lines)


def _render_metric_average(payload: tmpl.MetricAverageData, narrative: str) -> list[str]:
    data = payload.model_dump(mode="json")
    span = _format_compact_range(payload.start_date, payload.end_date)
    lines = [f"{AVERAGE_WORDS[payload.metric_id].heading} · {span}"]
    # Compare the same safe, possibly shortened form so the default sentence never repeats.
    if narrative and narrative != _safe_prose(metric_average_narrative(data)):
        lines.insert(0, narrative)
    observed, requested = payload.observed_days, payload.requested_days
    rows = [("Average", metric_average_value(data))]
    if payload.total_steps is None or payload.zero_days is None:
        count = payload.measurement_count or 0
        rows.append(("Readings", f"{count:,} on {observed:,} of {requested:,} days"))
        lines.extend(_align_columns(rows))
        return [*lines, "Each reading counts equally."]
    days = f"{observed:,} of {requested:,}"
    if payload.zero_days:
        days += f" ({payload.zero_days:,} recorded as 0 steps)"
    rows += [("Total", format_step_total(payload.total_steps)), ("Days with readings", days)]
    lines.extend(_align_columns(rows))
    if observed < requested:
        lines.append(METRIC_AVERAGE_GAP_NOTE)
    return _append_step_note(lines)


def _render_comparison(payload: tmpl.ComparisonData, narrative: str) -> list[str]:
    raw_this = sanitize_text(payload.this_period_label)
    raw_last = sanitize_text(payload.last_period_label)
    this_label = (
        _clean_text(_ZERO_DAY_RE.sub(r"\1 \2", format_label(raw_this)), _MAX_LABEL)
        or "First period"
    )
    last_label = (
        _clean_text(_ZERO_DAY_RE.sub(r"\1 \2", format_label(raw_last)), _MAX_LABEL)
        or "Second period"
    )
    title = _ZERO_DAY_RE.sub(r"\1 \2", format_label(sanitize_text(payload.title)))
    for raw_period, clean_period in ((raw_this, this_label), (raw_last, last_label)):
        if raw_period:
            title = title.replace(raw_period, clean_period)
    title = _clean_text(title, _MAX_TITLE)
    if title.casefold() in _GENERIC_COMPARISON_TITLES:
        heading = f"{this_label} vs {last_label}"
    elif this_label in title and last_label in title:
        heading = title
    else:
        heading = f"{title}: {this_label} vs {last_label}"
    head_prefix, sep, _ = heading.partition(": ")
    supplied = (
        ""
        if narrative == heading
        else _strip_prefix(
            narrative, f"{heading} · ", f"{head_prefix} · " if sep and head_prefix else ""
        )
    )
    if not payload.metrics:
        return [heading, supplied or "No measurements to compare. Try a wider date range."]

    shown = payload.metrics[:_MAX_COMPARISON]
    data = payload.model_dump(mode="json")
    measured = workout_coverage("comparison", data)
    rows: list[tuple[str, ...]] = []
    has_coverage = has_measured = has_delta = False
    for metric in shown:
        label = _clean_text(metric.label, _MAX_LABEL) or "Metric"
        unit = _clean_text(metric.unit, _MAX_UNIT)
        if metric.value_basis == "observation_mean" and "avg" not in label.casefold():
            label += " (reading avg)"
        if unit == "steps/day" and label.casefold() == "steps per observed day":
            unit = ""
        average = metric.value_basis in ("observed_day_mean", "observation_mean")
        current = _format_number(metric.this_value, unit, label=label, short=average)
        prior = _format_number(metric.last_value, unit, label=label, short=average)
        change = (
            _format_number(metric.delta, unit, label=label, signed=True)
            if current and prior
            else None
        )
        has_delta |= change is not None

        pairs = (
            (metric.this_observed_days, metric.this_requested_days),
            (metric.last_observed_days, metric.last_requested_days),
        )
        coverage = [
            f"{observed:,}/{requested:,}" if observed is not None and requested is not None else "-"
            for observed, requested in pairs
        ]
        days = f"({' vs '.join(coverage)} days)" if coverage != ["-", "-"] else ""
        has_coverage |= bool(days)
        if measured is not None and measured.partial(metric.label):
            # A partial total on either side qualifies both, including a complete one.
            sides = zip(measured.measured[metric.label], measured.sessions, strict=True)
            days = f"({' vs '.join(f'{count:,}/{total:,}' for count, total in sides)} workouts)"
            has_measured = True
        rows.append(
            (label, current or _MISSING, f"vs {prior or _MISSING}", change or _NO_COMPARISON, days)
        )

    hide_prose = has_subunit_average("comparison", data) or _is_redundant(
        "comparison", payload, supplied
    )
    lines = [heading] if hide_prose else [supplied, heading]
    lines.extend(_align_columns(rows, gap="  "))
    lines.extend(_omitted_notice(len(payload.metrics), len(shown), "metric"))
    notes: list[str] = []
    if has_coverage:
        notes.append("Days = observed/requested.")
    if has_measured:
        notes.append("Workouts = with data/total.")
    if has_delta:
        notes.append("Change = first minus second before rounding.")
    if notes:
        lines.append(f"Note: {' '.join(notes)}")
    return _append_step_note(lines) if _has_measured_step_comparison(shown) else lines


_SPECS: dict[str, tuple[type[BaseModel], Callable[[Any, str], list[str] | None]]] = {
    "workout_card": (tmpl.WorkoutCardData, _render_workout_card),
    "recent_workouts": (tmpl.RecentWorkoutsData, _render_recent_workouts),
    "ranked_list": (tmpl.RankedListData, _render_ranked_list),
    "trend_chart": (tmpl.TrendChartData, _render_trend_chart),
    "period_summary": (tmpl.PeriodSummaryData, _render_period_summary),
    "comparison": (tmpl.ComparisonData, _render_comparison),
    "step_total": (tmpl.StepTotalData, _render_step_total),
    "metric_average": (tmpl.MetricAverageData, _render_metric_average),
}


def render_response(response: ChatResponse, *, question: str | None = None) -> str:
    """Render a ChatResponse as concise, terminal-safe plain text."""
    lines = [f"You: {sanitize_text(question)}"] if question is not None else []
    narrative = _safe_prose(response.narrative)
    body: list[str] | None = None
    if response.template_id == "fallback":
        fallback = None if narrative else _validate(tmpl.FallbackData, response.data)
        fallback_text = (
            _safe_prose(fallback.text)
            if fallback and fallback.reason is not None and fallback.text
            else ""
        )
        body = [narrative or fallback_text or _DEFAULT_FALLBACK]
    else:
        spec = _SPECS.get(response.template_id)
        if spec and (parsed := _validate(spec[0], response.data)) is not None:
            try:
                body = spec[1](parsed, narrative)
            except OverflowError:
                # A valid timestamp can cross the representable calendar in Singapore.
                body = None
    for line in body or [narrative or _DEFAULT_FALLBACK]:
        if len(line) > 80 and not line.startswith("  ") and "\n" not in line:
            line = fill(line, width=80, break_long_words=False, break_on_hyphens=False)
        lines.append(line)
    return "\n".join(lines)
