"""Safe, template-specific facts for optional answer narration.

This module is the health-data egress boundary for narration.  Query payloads
are deliberately *not* recursively compacted: each supported template gets a
small, documented projection and every other key is discarded.  The result is
also suitable for the deterministic narration used when the optional provider
is unavailable.
"""

from __future__ import annotations

import math
import re
from collections import deque
from collections.abc import Callable, Iterator
from dataclasses import dataclass
from datetime import date, datetime
from decimal import ROUND_HALF_UP, Context, Decimal
from typing import Any, Literal

from app.presentation import (
    AVERAGE_WORDS,
    format_date,
    format_date_range,
    format_label,
    format_step_total,
    format_value,
    format_whole_measure,
)

NARRATION_FACTS_VERSION = "v3"

TemplateId = Literal[
    "workout_card", "ranked_list", "trend_chart", "period_summary", "comparison", "fallback"
]

_MAX_RANKED_ROWS = 10
_MAX_METRICS = 8
_MAX_TREND_POINTS = 8
# Distances keep one decimal; every other measurement rounds to a whole number.
_DECIMAL_UNITS = frozenset({"km", "mi"})
_STEP_TREND_UNITS = frozenset({"count", "steps", "step"})
_SLEEP_TREND_LABELS = frozenset({"sleep", "sleep interval coverage"})
_RESTING_HR_LABEL_RE = re.compile(r"^resting\s+(?:hr|heart\s+rate)$", re.IGNORECASE)
_HRV_LABEL_RE = re.compile(
    r"^(?:hrv|heart\s+rate\s+variability)(?:\s+(?:sdnn|\(sdnn\)))?$",
    re.IGNORECASE,
)
_ACTIVE_ENERGY_LABEL_RE = re.compile(r"^active\s+energy$", re.IGNORECASE)


def classify_trend_metric(
    metric_label: str, metric_unit: str
) -> Literal["steps", "whole", "sleep"] | None:
    """Classify a validated trend metric into its precision-guarded display family."""
    label = metric_label.strip()
    unit = metric_unit.strip()
    label_key = label.casefold()
    if label_key == "steps" and unit.casefold() in _STEP_TREND_UNITS:
        return "steps"
    if label_key in _SLEEP_TREND_LABELS and unit.casefold() == "hours":
        return "sleep"
    if (
        (unit == "bpm" and _RESTING_HR_LABEL_RE.match(label))
        or (unit == "ms" and _HRV_LABEL_RE.match(label))
        or (unit == "kJ" and _ACTIVE_ENERGY_LABEL_RE.match(label))
    ):
        return "whole"
    return None


def _text(value: object) -> str | None:
    """Return a bounded string only when it is already a string."""
    if not isinstance(value, str):
        return None
    return value[:200]


def _number(value: object, unit: str = "") -> int | float | None:
    """Round finite measurements as the UI does without changing their unit."""
    if isinstance(value, bool) or not isinstance(value, int | float):
        return None
    if isinstance(value, float) and not math.isfinite(value):
        return None
    if isinstance(value, int):
        if unit not in _DECIMAL_UNITS:
            return int(value)
        try:
            return float(value)
        except OverflowError:
            return None
    dec = Decimal(str(value))
    if unit not in _DECIMAL_UNITS:
        return int(dec.to_integral_value(rounding=ROUND_HALF_UP))
    prec = max(28, dec.adjusted() + 3)
    rounded = dec.quantize(Decimal("0.1"), rounding=ROUND_HALF_UP, context=Context(prec=prec))
    return float(rounded)


def _date_text(value: object) -> str | None:
    if isinstance(value, datetime | date):
        return value.isoformat()
    return _text(value)


def _measurement(value: object, unit: object) -> dict[str, object] | None:
    unit_text = _text(unit)
    if unit_text is None:
        return None
    return {"value": _number(value, unit_text), "unit": unit_text}


def _workout_facts(payload: dict[str, Any]) -> dict[str, object]:
    facts: dict[str, object] = {}
    for key in ("activity_type",):
        if (value := _text(payload.get(key))) is not None:
            facts[key] = value
    if (value := _date_text(payload.get("date"))) is not None:
        facts["date"] = value

    duration = _measurement(payload.get("duration_minutes"), "min")
    if "duration_minutes" in payload and duration is not None:
        facts["duration"] = duration
    # ``distance_meters`` is deliberately named for its stored unit. Convert it
    # to the UI's compact km display, rather than pairing a meter value with a
    # payload-provided display label.
    raw_distance = payload.get("distance_meters")
    distance = (
        _measurement(float(raw_distance) / 1000, "km")
        if isinstance(raw_distance, int | float) and not isinstance(raw_distance, bool)
        else None
    )
    if "distance_meters" in payload and distance is not None:
        facts["distance"] = distance
    for source, target in (
        ("avg_heart_rate", "average_heart_rate"),
        ("max_heart_rate", "max_heart_rate"),
        ("energy_burned_kj", "energy"),
        ("elevation_ascent_meters", "elevation_ascent"),
    ):
        unit = "bpm" if "heart_rate" in source else "kJ" if source == "energy_burned_kj" else "m"
        measurement = _measurement(payload.get(source), unit)
        if source in payload and measurement is not None:
            facts[target] = measurement
    return facts


def _ranked_list_facts(payload: dict[str, Any]) -> dict[str, object]:
    facts: dict[str, object] = {}
    if (title := _text(payload.get("title"))) is not None:
        facts["title"] = title
    rows: list[dict[str, object]] = []
    raw_rows = payload.get("rows")
    if isinstance(raw_rows, list):
        for raw_row in raw_rows[:_MAX_RANKED_ROWS]:
            if not isinstance(raw_row, dict):
                continue
            unit = _text(raw_row.get("unit"))
            label = _text(raw_row.get("label"))
            rank = _number(raw_row.get("rank"))
            if unit is None or label is None or rank is None:
                continue
            row: dict[str, object] = {
                "rank": rank,
                "label": label,
                "value": _number(raw_row.get("value"), unit),
                "unit": unit,
            }
            secondary_unit = _text(raw_row.get("secondary_unit"))
            if secondary_unit is not None:
                row["secondary_value"] = _number(raw_row.get("secondary_value"), secondary_unit)
                row["secondary_unit"] = secondary_unit
            rows.append(row)
    facts["rows"] = rows
    return facts


def _representative_points(series: list[dict[str, object]]) -> list[dict[str, object]]:
    if len(series) <= _MAX_TREND_POINTS:
        return series
    half = _MAX_TREND_POINTS // 2
    return [*series[:half], *series[-half:]]


def _iter_trend_points(raw_series: object) -> Iterator[tuple[str, dict[str, object]]]:
    """Yield valid bucket entries in order, matching ``_trend_facts`` selection."""
    if not isinstance(raw_series, list):
        return
    for raw_point in raw_series:
        if not isinstance(raw_point, dict):
            continue
        bucket = _text(raw_point.get("bucket"))
        if bucket is None:
            continue
        yield bucket, raw_point


def _trend_facts(payload: dict[str, Any]) -> dict[str, object]:
    facts: dict[str, object] = {}
    for key in ("title", "metric_label", "metric_unit", "granularity"):
        if (value := _text(payload.get(key))) is not None:
            facts[key] = value
    unit = facts.get("metric_unit")
    series: list[dict[str, object]] = []
    if isinstance(unit, str):
        for bucket, raw_point in _iter_trend_points(payload.get("series")):
            # Missing values are an intentional fact, rather than a reason to
            # erase a bucket from the narration context.
            series.append({"bucket": bucket, "value": _number(raw_point.get("value"), unit)})
    facts["bucket_count"] = len(series)
    facts["missing_bucket_count"] = sum(point["value"] is None for point in series)
    facts["representative_points"] = _representative_points(series)
    return facts


def _period_summary_facts(payload: dict[str, Any]) -> dict[str, object]:
    facts: dict[str, object] = {}
    for key in ("title",):
        if (value := _text(payload.get(key))) is not None:
            facts[key] = value
    for source, target in (("period_start", "period_start"), ("period_end", "period_end")):
        if (value := _date_text(payload.get(source))) is not None:
            facts[target] = value
    facts["metrics"] = _metric_facts(payload.get("metrics"))
    return facts


def _metric_facts(raw_metrics: object) -> list[dict[str, object]]:
    metrics: list[dict[str, object]] = []
    if not isinstance(raw_metrics, list):
        return metrics
    for raw_metric in raw_metrics[:_MAX_METRICS]:
        if not isinstance(raw_metric, dict):
            continue
        label = _text(raw_metric.get("label"))
        unit = _text(raw_metric.get("unit"))
        if label is None or unit is None:
            continue
        metrics.append(
            {"label": label, "value": _number(raw_metric.get("value"), unit), "unit": unit}
        )
    return metrics


def _comparison_facts(payload: dict[str, Any]) -> dict[str, object]:
    facts: dict[str, object] = {}
    for key in ("title", "this_period_label", "last_period_label"):
        if (value := _text(payload.get(key))) is not None:
            facts[key] = value
    metrics: list[dict[str, object]] = []
    raw_metrics = payload.get("metrics")
    if isinstance(raw_metrics, list):
        for raw_metric in raw_metrics[:_MAX_METRICS]:
            if not isinstance(raw_metric, dict):
                continue
            label = _text(raw_metric.get("label"))
            unit = _text(raw_metric.get("unit"))
            direction = _text(raw_metric.get("direction"))
            if label is None or unit is None or direction not in {"up", "down", "flat"}:
                continue
            row: dict[str, object] = {
                "label": label,
                "this_value": _number(raw_metric.get("this_value"), unit),
                "last_value": _number(raw_metric.get("last_value"), unit),
                "delta": _number(raw_metric.get("delta"), unit),
                "unit": unit,
                "direction": direction,
            }
            for key in (
                "this_observed_days",
                "this_requested_days",
                "last_observed_days",
                "last_requested_days",
            ):
                value = raw_metric.get(key)
                if isinstance(value, int) and not isinstance(value, bool) and value >= 0:
                    row[key] = value
            if raw_metric.get("direction_tone") == "neutral":
                row["direction_tone"] = "neutral"
            if raw_metric.get("value_basis") in ("observed_day_mean", "observation_mean"):
                row["value_basis"] = raw_metric["value_basis"]
            metrics.append(row)
    facts["metrics"] = metrics
    return facts


def narration_facts(template_id: str, payload: dict[str, Any]) -> dict[str, object]:
    """Project validated template data to compact, narration-safe facts.

    ``fallback`` intentionally has no facts. It is a terminal local response,
    so its text must never become an ungrounded prompt to an optional provider.
    Unknown template IDs likewise fail closed.
    """
    projectors = {
        "workout_card": _workout_facts,
        "ranked_list": _ranked_list_facts,
        "trend_chart": _trend_facts,
        "period_summary": _period_summary_facts,
        "comparison": _comparison_facts,
    }
    projector = projectors.get(template_id)
    return projector(payload) if projector is not None else {}


_COVERAGE_NOUNS = {
    "Total Distance": "distance",
    "Total Duration": "duration",
    "Active Energy": "active energy",
}


def _wire_count(value: object) -> int | None:
    """Return a measured count as sent: a non-negative int, never a float or bool."""
    return value if type(value) is int and value >= 0 else None


def _sessions_count(value: object) -> int | None:
    """Return a sessions row value, such as 16.0, as a whole non-negative count."""
    if isinstance(value, float) and math.isfinite(value) and value.is_integer():
        value = int(value)
    return _wire_count(value)


def _all_counts(
    values: list[object], read: Callable[[object], int | None]
) -> tuple[int, ...] | None:
    """Return one count per period side, or ``None`` when any side has no valid count."""
    counts: list[int] = []
    for value in values:
        if (count := read(value)) is None:
            return None
        counts.append(count)
    return tuple(counts)


@dataclass(frozen=True)
class WorkoutCoverage:
    """Workouts summed into each workout total, per period side.

    Read from a validated answer's ``measured_sessions`` counts for local text only.
    Like ``miles``, it is never a narration fact, so no provider receives it.
    """

    sessions: tuple[int, ...]
    measured: dict[str, tuple[int, ...]]

    def partial(self, label: str) -> bool:
        """Return whether some side of this total sums only part of its workouts."""
        counts = self.measured.get(label)
        if counts is None:
            return False
        return any(0 < count < total for count, total in zip(counts, self.sessions, strict=True))


def workout_coverage(template_id: str, payload: dict[str, Any]) -> WorkoutCoverage | None:
    """Return measured workout counts when a workout total covers only some workouts.

    ``None`` keeps complete and earlier answers unchanged: a missing count is unknown.
    """
    if template_id == "period_summary":
        value_keys, count_keys = ("value",), ("measured_sessions",)
    elif template_id == "comparison":
        value_keys = ("this_value", "last_value")
        count_keys = ("this_measured_sessions", "last_measured_sessions")
    else:
        return None
    raw_metrics = payload.get("metrics")
    rows = [r for r in raw_metrics if isinstance(r, dict)] if isinstance(raw_metrics, list) else []
    session_rows = [r for r in rows if r.get("unit") == "sessions"]
    if len(session_rows) != 1:
        return None
    sessions = _all_counts([session_rows[0].get(key) for key in value_keys], _sessions_count)
    measured: dict[str, tuple[int, ...]] = {}
    for row in rows:
        counts = _all_counts([row.get(key) for key in count_keys], _wire_count)
        label = row.get("label")
        if counts is not None and isinstance(label, str):
            measured[label] = counts
    if sessions is None or not measured:
        return None
    coverage = WorkoutCoverage(sessions, measured)
    return coverage if any(coverage.partial(label) for label in measured) else None


_MEASURED_BASES = ("observed_day_mean", "observation_mean")
_COMPARISON_NUMBERS = ("this_value", "last_value", "delta")


def _measured_rows(template_id: str, payload: dict[str, Any]) -> list[dict[str, Any]]:
    metrics = payload.get("metrics") if template_id == "comparison" else None
    rows = metrics if isinstance(metrics, list) else []
    return [r for r in rows if isinstance(r, dict) and r.get("value_basis") in _MEASURED_BASES]


def has_subunit_average(template_id: str, payload: dict[str, Any]) -> bool:
    """Return whether a positive measured average rounds to 0, which the table shows as "<1"."""
    return any(
        not isinstance(value, bool)
        and isinstance(value, int | float)
        and value > 0
        and _number(value, _text(row.get("unit")) or "") == 0
        for row in _measured_rows(template_id, payload)
        for value in (row.get("this_value"), row.get("last_value"))
    )


def comparison_needs_local_text(template_id: str, payload: dict[str, Any]) -> bool:
    """Return whether separately rounded facts could lose or invent a measured change.

    A side or the change is missing, the rounded change is not the difference of the
    rounded sides, or a nonzero change or a positive average rounds to 0.
    """
    for row in _measured_rows(template_id, payload):
        unit = _text(row.get("unit")) or ""
        this, last, delta = (_number(row.get(key), unit) for key in _COMPARISON_NUMBERS)
        if this is None or last is None or delta is None or delta != this - last:
            return True
        if row.get("delta") != 0 and delta == 0:
            return True
    return has_subunit_average(template_id, payload)


def _trend_representative_raw(raw_series: object) -> list[dict[str, object]]:
    """Return the same first 4 and last 4 valid bucket dicts as ``_trend_facts``."""
    half = _MAX_TREND_POINTS // 2
    head: list[dict[str, object]] = []
    tail: deque[dict[str, object]] = deque(maxlen=half)
    for _, point in _iter_trend_points(raw_series):
        if len(head) < half:
            head.append(point)
        else:
            tail.append(point)
    return [*head, *tail]


def _is_at_risk_trend_value(
    raw: object, kind: Literal["steps", "whole", "sleep"], unit: str
) -> bool:
    """Return whether one representative reading could be misstated by rounded facts."""
    if type(raw) is not float or not 0 < raw < math.inf:
        return False
    if kind == "sleep":
        return raw * 60 < 0.5
    if kind == "whole":
        return raw < 0.5
    if raw.is_integer():
        return False
    fact = _number(raw, unit)
    return fact is not None and format_step_total(raw) != format_step_total(fact)


def trend_narration_misstates(template_id: str, payload: dict[str, Any]) -> bool:
    """Return whether a trend's rounded narration facts would misstate a shown reading.

    True when a representative reading in the first four or last four valid buckets is
    a positive bpm, ms or kJ value below 0.5, a tiny positive sleep reading whose binary
    minute product is below 0.5, or a step total whose displayed text differs from its
    whole rounded projection. Matches ``_trend_facts`` even if granularity is omitted
    or malformed so the provider path cannot bypass this guard.
    """
    if template_id != "trend_chart":
        return False
    label = _text(payload.get("metric_label"))
    unit = _text(payload.get("metric_unit"))
    if label is None or unit is None:
        return False
    kind = classify_trend_metric(label, unit)
    if kind is None:
        return False
    return any(
        _is_at_risk_trend_value(point.get("value"), kind, unit)
        for point in _trend_representative_raw(payload.get("series"))
    )


def _measured_text(label: str, coverage: WorkoutCoverage) -> str:
    """Qualify both sides of a partial comparison total in the narrated period order."""
    sides = " and ".join(
        f"{format_value(count)} of {format_value(total)}"
        for count, total in zip(coverage.measured[label], coverage.sessions, strict=True)
    )
    return f"{_COVERAGE_NOUNS.get(label, label.lower())} was recorded for {sides} workouts"


def _available_side_count(metric: dict[str, object]) -> int:
    this_available = isinstance(metric.get("this_value"), int | float)
    last_available = isinstance(metric.get("last_value"), int | float)
    return int(this_available) + int(last_available)


def _format_step_average(value: int | float) -> str:
    step_unit = "step" if value == 1 else "steps"
    return f"{format_value(value, step_unit)} per observed day"


def miles_fact(miles: float | None) -> dict[str, object]:
    """Round a local miles conversion as km is rounded, for a question that asked for miles."""
    return {"value": _number(miles, "mi"), "unit": "mi"}


def recorded_distance_meters(payload: dict[str, Any]) -> float | None:
    """Return a workout card's or period summary's unrounded recorded distance in metres.

    A summary is read from the km row its sentence reads. Only local sentences use the
    value, to convert miles once and to tell a short distance from zero. It is never a
    narration fact. A non-finite or overflowing reading has no value.
    """
    value: object = payload.get("distance_meters")
    metrics = payload.get("metrics")
    if isinstance(metrics, list):
        rows = [
            row
            for row in metrics[:_MAX_METRICS]
            if isinstance(row, dict)
            and row.get("label") == "Total Distance"
            and row.get("unit") == "km"
        ]
        km = rows[-1].get("value") if rows else None
        value = km * 1000 if isinstance(km, int | float) and not isinstance(km, bool) else None
    if isinstance(value, bool) or not isinstance(value, int | float):
        return None
    try:
        meters = float(value)
    except OverflowError:
        return None
    return meters if math.isfinite(meters) else None


def has_positive_distance(payload: dict[str, Any]) -> bool:
    """Return whether the recorded distance is above zero before any conversion or rounding."""
    meters = recorded_distance_meters(payload)
    return meters is not None and meters > 0


def _distance_value(rounded: int | float, unit: str, positive: bool) -> str:
    """Format a rounded distance; a positive one that rounds to 0 reads "<0.1", never "0"."""
    return f"<0.1 {unit}" if positive and rounded == 0 else format_value(rounded, unit)


def _distance_text(
    km: object, miles: dict[str, object] | None, positive: bool = False
) -> str | None:
    """Format a km distance, led by its miles conversion when the question asked for miles."""
    if not isinstance(km, int | float):
        return None
    km_text = _distance_value(km, "km", positive)
    mi = miles.get("value") if miles is not None else None
    if not isinstance(mi, int | float):
        return km_text
    return f"{_distance_value(mi, 'mi', positive)} ({km_text})"


def _workout_narrative(
    facts: dict[str, object],
    miles: dict[str, object] | None = None,
    positive_distance: bool = False,
) -> str:
    activity = _text(facts.get("activity_type"))
    subject = activity if activity and activity.casefold() != "workout" else "Your workout"
    raw_date = _text(facts.get("date"))
    when = f" on {format_date(raw_date)}" if raw_date else ""
    clauses: list[str] = []
    for key, verb in (("duration", "lasted"), ("distance", "covered")):
        measurement = facts.get(key)
        if not isinstance(measurement, dict):
            continue
        value = measurement.get("value")
        unit = _text(measurement.get("unit")) or ""
        if (
            key == "distance"
            and unit == "km"
            and (text := _distance_text(value, miles, positive_distance))
        ):
            clauses.append(f"{verb} {text}")
        elif isinstance(value, int | float):
            clauses.append(f"{verb} {format_value(value, unit)}")
    sentence = (
        f"{subject}{when} {' and '.join(clauses)}." if clauses else f"{subject} was recorded{when}."
    )
    # A question that asked for miles is told when no distance was recorded.
    if miles is not None and not any(clause.startswith("covered ") for clause in clauses):
        return f"{sentence} Distance is unavailable."
    return sentence


def _ranked_list_narrative(facts: dict[str, object]) -> str:
    rows = facts.get("rows")
    if not isinstance(rows, list) or not rows or not isinstance(rows[0], dict):
        return "No ranked results matched."
    first = rows[0]
    raw_label = _text(first.get("label"))
    label = format_label(raw_label) if raw_label else None
    rank = first.get("rank")
    if isinstance(rank, int) and not isinstance(rank, bool) and rank >= 1:
        rank_text = "first" if rank == 1 else f"#{rank}"
    else:
        rank_text = None
    value = first.get("value")
    unit = _text(first.get("unit")) or ""
    formatted_value = format_value(value, unit) if isinstance(value, int | float) else None

    if label and formatted_value and rank_text:
        return f"At {formatted_value}, {label} ranked {rank_text}."
    if label and rank_text:
        return f"{label} ranked {rank_text}, with value unavailable."
    if label and formatted_value:
        return f"At {formatted_value}, {label} matched."
    if formatted_value and rank_text:
        if rank_text == "first":
            return f"The first result was {formatted_value}."
        return f"Result {rank_text} was {formatted_value}."
    if formatted_value:
        return f"A ranked result was {formatted_value}."
    if label:
        return f"{label} matched, with value unavailable."
    return "No ranked results matched."


def _trend_narrative(facts: dict[str, object]) -> str:
    raw_label = _text(facts.get("metric_label"))
    if raw_label == "Sleep":
        return (
            "Measured sleep interval coverage includes awake and in-bed records. "
            "It does not measure time asleep. Missing periods have no matching records."
        )
    granularity = facts.get("granularity")
    unit = granularity if granularity in ("day", "week", "month") else "period"
    preposition = "on" if unit == "day" else "in"
    label = raw_label or "Metric"
    data_subject = f"{raw_label} data" if raw_label else "Metric data"
    total = facts.get("bucket_count")
    missing = facts.get("missing_bucket_count")

    if not isinstance(total, int) or total <= 0:
        return f"{data_subject} was unavailable."
    if not isinstance(missing, int):
        period_word = unit if total == 1 else f"{unit}s"
        return f"{data_subject} spans {total:,} {period_word}."

    recorded = max(total - missing, 0)
    if recorded == 0:
        span = f"{preposition} that {unit}" if total == 1 else f"across {total:,} {unit}s"
        return f"{data_subject} was unavailable {span}."

    verb = "were" if label in ("Steps", "Activity rings", "Workouts") else "was"
    if recorded == total:
        span = f"1 {unit}" if total == 1 else f"all {total:,} {unit}s"
        return f"{label} {verb} recorded {preposition} {span}."
    return f"{label} {verb} recorded {preposition} {recorded:,} of {total:,} {unit}s."


def _partial_summary(
    subject: str, totals: tuple[tuple[str, str | None], ...], coverage: WorkoutCoverage
) -> str:
    """Lead with complete totals; state each partial total only for the workouts it sums."""
    whole = [text for label, text in totals if text is not None and not coverage.partial(label)]
    sentences = [f"{subject} totaling {' and '.join(whole)}." if whole else f"{subject}."]
    for label, text in totals:
        if text is not None and coverage.partial(label):
            count = coverage.measured[label][0]
            noun = _COVERAGE_NOUNS[label]
            if count == 1:
                sentences.append(f"1 workout had {noun} data ({text}).")
            else:
                sentences.append(f"The {format_value(count)} with {noun} data totaled {text}.")
    missing = [_COVERAGE_NOUNS[label] for label, text in totals if text is None]
    if missing:
        verb = "are" if len(missing) > 1 else "is"
        sentences.append(f"{' and '.join(missing).capitalize()} {verb} unavailable.")
    return " ".join(sentences)


def _period_summary_narrative(
    facts: dict[str, object],
    miles: dict[str, object] | None = None,
    positive_distance: bool = False,
    coverage: WorkoutCoverage | None = None,
) -> str:
    """Describe recorded totals without assuming a missing measurement is zero."""
    metrics = facts.get("metrics")
    values = {
        (row.get("label"), row.get("unit")): row.get("value")
        for row in (metrics if isinstance(metrics, list) else [])
        if isinstance(row, dict)
    }
    count = values.get(("Workouts", "sessions"))
    if not isinstance(count, int):
        return "The workout count is unavailable for this period. Try a wider date range."
    if count == 0:
        return (
            "No workouts were recorded for the requested period. "
            "Try a wider date range or another workout type."
        )

    subject = f"You recorded {format_value(count)} {'workout' if count == 1 else 'workouts'}"
    distance = _distance_text(values.get(("Total Distance", "km")), miles, positive_distance)
    duration = values.get(("Total Duration", "min"))
    if coverage is not None:
        minutes = format_value(duration, "min") if isinstance(duration, int | float) else None
        totals = (("Total Distance", distance), ("Total Duration", minutes))
        return _partial_summary(subject, totals, coverage)
    if distance is None:
        if not isinstance(duration, int | float):
            return f"{subject}. Distance and duration are unavailable."
        return f"{subject} totaling {format_value(duration, 'min')}. Distance is unavailable."
    if not isinstance(duration, int | float):
        return f"{subject} totaling {distance}. Duration is unavailable."
    return f"{subject} totaling {distance} and {format_value(duration, 'min')}."


def _comparison_narrative(facts: dict[str, object], coverage: WorkoutCoverage | None = None) -> str:
    sentence = _comparison_sentence(facts)
    if coverage is None:
        return sentence
    # One note for every partial total, each side in the order just narrated.
    note = "; ".join(
        _measured_text(label, coverage) for label in coverage.measured if coverage.partial(label)
    )
    return f"{sentence} {note[0].upper()}{note[1:]}."


def _comparison_sentence(facts: dict[str, object]) -> str:
    raw_current = _text(facts.get("this_period_label"))
    raw_prior = _text(facts.get("last_period_label"))
    current_period = format_label(raw_current) if raw_current else "the current period"
    prior_period = format_label(raw_prior) if raw_prior else "the prior period"

    raw_metrics = facts.get("metrics")
    metrics: list[dict[str, object]] = []
    if isinstance(raw_metrics, list):
        for item in raw_metrics:
            if isinstance(item, dict):
                metrics.append(item)
    if not metrics:
        return f"Comparison data was unavailable for {current_period} and {prior_period}."

    chosen = max(metrics, key=_available_side_count)
    label = _text(chosen.get("label")) or "Measured metric"
    unit = _text(chosen.get("unit")) or ""
    basis = chosen.get("value_basis")
    this_value = chosen.get("this_value")
    last_value = chosen.get("last_value")
    this_num = this_value if isinstance(this_value, int | float) else None
    last_num = last_value if isinstance(last_value, int | float) else None

    if label == "Sessions" and unit == "sessions" and basis is None:
        this_text = format_value(this_num, unit) if this_num is not None else None
        last_text = format_value(last_num, unit) if last_num is not None else None
        if this_text is not None and last_text is not None:
            return f"You recorded {this_text} ({current_period}) and {last_text} ({prior_period})."
        if this_text is not None:
            return (
                f"You recorded {this_text} ({current_period}), "
                f"and session counts were unavailable ({prior_period})."
            )
        if last_text is not None:
            return (
                f"Session counts were unavailable ({current_period}), "
                f"and you recorded {last_text} ({prior_period})."
            )
        return f"Session counts were unavailable for {current_period} and {prior_period}."

    if basis == "observed_day_mean":
        name = label.removesuffix(" per observed day")
        is_steps = unit == "steps/day"
        value_unit = "" if is_steps else unit
        if this_num is not None and last_num is not None:
            this_text = format_value(this_num, value_unit)
            last_text = format_value(last_num, value_unit)
            return (
                f"{name} averaged {this_text} per observed day ({current_period}) "
                f"and {last_text} ({prior_period})."
            )
        if this_num is None and last_num is None:
            if is_steps or name == "Steps":
                return f"Step counts were unavailable for {current_period} and {prior_period}."
            return f"{name} data was unavailable for {current_period} and {prior_period}."
        if is_steps:
            if this_num is not None:
                return (
                    f"The average was {_format_step_average(this_num)} ({current_period}), "
                    f"and step counts were unavailable ({prior_period})."
                )
            if last_num is not None:
                return (
                    f"Step counts were unavailable ({current_period}), "
                    f"and the average was {_format_step_average(last_num)} ({prior_period})."
                )
        this_part = (
            f"{format_value(this_num, unit)} per observed day"
            if this_num is not None
            else "unavailable"
        )
        last_part = (
            f"{format_value(last_num, unit)} per observed day"
            if last_num is not None
            else "unavailable"
        )
        return (
            f"The average {name} was {this_part} ({current_period}) "
            f"and {last_part} ({prior_period})."
        )

    if basis == "observation_mean":
        this_text = format_value(this_num, unit) if this_num is not None else None
        last_text = format_value(last_num, unit) if last_num is not None else None
        if this_text is not None and last_text is not None:
            return (
                f"{label} readings averaged {this_text} ({current_period}) "
                f"and {last_text} ({prior_period})."
            )
        if this_text is None and last_text is None:
            return f"{label} readings were unavailable for {current_period} and {prior_period}."
        this_part = this_text if this_text is not None else "unavailable"
        last_part = last_text if last_text is not None else "unavailable"
        return (
            f"The average {label} reading was {this_part} ({current_period}) "
            f"and {last_part} ({prior_period})."
        )

    verb = "were" if label == "Steps" else "was"
    if this_num is None and last_num is None:
        return f"{label} {verb} unavailable for {current_period} and {prior_period}."
    this_part = format_value(this_num, unit) if this_num is not None else "unavailable"
    last_part = format_value(last_num, unit) if last_num is not None else "unavailable"
    return f"{label} {verb} {this_part} ({current_period}) and {last_part} ({prior_period})."


def recent_workouts_scope(start: date | str | None, end: date | str | None) -> str:
    """Describe the same inclusive window in successful and empty local answers."""
    if start is None or end is None:
        return ""
    start_day = date.fromisoformat(start) if isinstance(start, str) else start
    end_day = date.fromisoformat(end) if isinstance(end, str) else end
    if start_day == end_day:
        return f" on {format_date(start_day)}"
    return f" from {format_date_range(start_day, end_day)}"


def recent_workouts_narrative(payload: dict[str, Any]) -> str:
    """Build a short local-only narrative for validated chronological workouts."""
    count = len(payload["workouts"])
    scope = recent_workouts_scope(payload["start_date"], payload["end_date"])
    return (
        f"Showing 1 matching workout{scope}."
        if count == 1
        else f"Showing {count} matching workouts{scope}, newest first."
    )


STEP_TOTAL_GAP_NOTE = "Days without step data are not estimated."


def step_total_narrative(payload: dict[str, Any]) -> str:
    """Describe a validated step total with its dates, recorded days and any gaps."""
    start = date.fromisoformat(payload["start_date"])
    end = date.fromisoformat(payload["end_date"])
    total = format_step_total(payload["total_steps"])
    observed, requested = payload["observed_days"], payload["requested_days"]
    span = format_date_range(start, end)
    if observed == requested:
        return f"{span} · {total} recorded on all {requested:,} days."
    return f"{span} · {total} recorded on {observed:,} of {requested:,} days. {STEP_TOTAL_GAP_NOTE}"


def step_total_empty_text(start: date, end: date) -> str:
    """Explain an empty step-total period without assuming nothing was recorded."""
    return (
        f"No step readings to show for {format_date_range(start, end)}. "
        "Try another date range or check your import in Settings."
    )


METRIC_AVERAGE_GAP_NOTE = "Days without usable step readings are excluded."


def metric_average_value(payload: dict[str, Any]) -> str:
    """Show a validated average in whole units, per day with usable readings for steps."""
    metric_id = payload["metric_id"]
    text = format_whole_measure(payload["mean"], AVERAGE_WORDS[metric_id].unit)
    return f"{text} per day with usable readings" if metric_id == "steps" else text


def metric_average_basis(payload: dict[str, Any]) -> str:
    """Name the measured total or readings behind an average and the days they cover."""
    observed, requested = payload["observed_days"], payload["requested_days"]
    days = f"{observed:,} of {requested:,} days"
    if payload["metric_id"] == "steps" and payload["zero_days"] == observed:
        # Only a true count of zero days says so, never as "all" days of the range.
        return f"{days} {'was' if observed == 1 else 'were'} recorded as 0 steps"
    if observed == requested:
        days = f"all {requested:,} days"
    if payload["metric_id"] != "steps":
        count = payload["measurement_count"]
        return f"{count:,} {'reading' if count == 1 else 'readings'} on {days}"
    text = f"{format_step_total(payload['total_steps'])} over {days}"
    if zero_days := payload["zero_days"]:
        noun = "day" if zero_days == 1 else "days"
        text += f", including {zero_days:,} {noun} recorded as 0 steps"
    return text


def metric_average_narrative(payload: dict[str, Any]) -> str:
    """Describe a validated average with its dates, basis, coverage and method once."""
    metric_id = payload["metric_id"]
    span = format_date_range(
        date.fromisoformat(payload["start_date"]), date.fromisoformat(payload["end_date"])
    )
    lead = f"{AVERAGE_WORDS[metric_id].heading} · {span} · {metric_average_value(payload)}."
    basis = metric_average_basis(payload)
    if metric_id != "steps":
        return f"{lead} {basis}. Each reading counts equally."
    if payload["observed_days"] < payload["requested_days"]:
        return f"{lead} {basis}. {METRIC_AVERAGE_GAP_NOTE}"
    return f"{lead} {basis}."


def metric_average_empty_text(metric_id: str, start: date, end: date) -> str:
    """Explain a period without usable readings, never as an average of zero."""
    span = format_date_range(start, end)
    return (
        f"No usable {AVERAGE_WORDS[metric_id].data} to show for {span}, so there is no "
        "average. Try another date range or check your import in Settings."
    )


def metric_average_unreliable_text(metric_id: str, start: date, end: date) -> str:
    """Explain why usable readings that exist still give no average."""
    return (
        f"No average is shown for {format_date_range(start, end)} because the usable "
        f"{AVERAGE_WORDS[metric_id].data} can't be averaged reliably. Try another date range."
    )


_RANKED_SINGULAR = {"Running": "The run", "Cycling": "The ride"}
_RANKED_VERBS = {"min": "lasted", "km": "covered", "bpm": "averaged", "kJ": "recorded"}
_RANKED_SEC_JOINS = {
    ("min", "km"): "and covered",
    ("km", "min"): "in",
    ("bpm", "min"): "over",
    ("kJ", "min"): "in",
}


def _finite_number(value: object) -> float | None:
    if isinstance(value, bool) or not isinstance(value, int | float):
        return None
    numeric = float(value)
    return numeric if math.isfinite(numeric) else None


def _ranked_row_subject(raw_label: str) -> str:
    formatted = format_label(raw_label)
    activity, sep, rest = formatted.partition(" on ")
    if sep and activity in _RANKED_SINGULAR:
        return f"{_RANKED_SINGULAR[activity]} on {rest}"
    return formatted


def ranked_list_body(payload: dict[str, Any]) -> str:
    """Build a conservative local lead sentence for a validated ranked workout list."""
    raw_rows = payload.get("rows")
    rows = [r for r in raw_rows if isinstance(r, dict)] if isinstance(raw_rows, list) else []
    if not rows:
        return "No ranked results matched."

    first = rows[0]
    raw_label = _text(first.get("label"))
    subject = _ranked_row_subject(raw_label) if raw_label else None
    unit = _text(first.get("unit")) or ""
    first_raw = _finite_number(first.get("value"))
    first_rounded = _number(first_raw, unit) if first_raw is not None else None
    if not subject or first_rounded is None or first_raw is None:
        return _ranked_list_narrative(_ranked_list_facts(payload))

    first_val = format_value(first_rounded, unit)
    sec_unit = _text(first.get("secondary_unit")) or ""
    sec_rounded = _number(first.get("secondary_value"), sec_unit) if sec_unit else None
    sec_val = format_value(sec_rounded, sec_unit) if sec_rounded is not None else None
    sec_paren = f" ({sec_val})" if sec_val else ""
    rank = first.get("rank")
    valid_rank = rank if type(rank) is int and rank >= 1 else None

    if valid_rank is not None and valid_rank != 1:
        return f"{subject} ranked #{valid_rank} at {first_val}{sec_paren}."
    if len(rows) == 1 or valid_rank is None:
        verb = _RANKED_VERBS.get(unit, "recorded")
        sec_join = _RANKED_SEC_JOINS.get((unit, sec_unit), "")
        sec_clause = f" {sec_join} {sec_val}" if sec_val and sec_join else sec_paren
        return f"{subject} {verb} {first_val}{sec_clause}."

    rounded_top = [
        val
        for row in rows
        if (_text(row.get("unit")) or "") == unit
        and (val := _finite_number(row.get("value"))) is not None
        and _number(val, unit) == first_rounded
    ]
    if len(rounded_top) <= 1:
        return f"{subject} led at {first_val}{sec_paren}."
    mid_subject = f"t{subject[1:]}" if subject.startswith("The ") else subject
    if unit == "bpm":
        # queries.get_top_workouts rounds avg_hr to whole bpm before returning.
        return f"Multiple results matched {first_val}, starting with {mid_subject}{sec_paren}."
    if sum(val == first_raw for val in rounded_top) >= 2:
        return f"Top results tied at {first_val}, including {mid_subject}{sec_paren}."
    return f"Multiple results rounded to {first_val}, led by {mid_subject}{sec_paren}."


def deterministic_narrative(
    template_id: str,
    facts: dict[str, object],
    *,
    miles: dict[str, object] | None = None,
    positive_distance: bool = False,
    coverage: WorkoutCoverage | None = None,
) -> str:
    """Return a modest grounded sentence when optional narration is unavailable.

    ``miles`` comes from :func:`miles_fact` only when a local plan asked for miles,
    ``positive_distance`` from :func:`has_positive_distance` on the unrounded payload,
    and ``coverage`` from :func:`workout_coverage` when a workout total is partial.
    None is part of the narration facts, so no provider receives them.
    """
    if template_id == "workout_card":
        return _workout_narrative(facts, miles, positive_distance)
    if template_id == "ranked_list":
        return _ranked_list_narrative(facts)
    if template_id == "trend_chart":
        return _trend_narrative(facts)
    if template_id == "period_summary":
        summary = _period_summary_narrative(facts, miles, positive_distance, coverage)
        start, end = _text(facts.get("period_start")), _text(facts.get("period_end"))
        if start and end:
            # Keep the scope when the summary is read without its card, e.g. in the CLI.
            period = format_label(f"{start} to {end}")
            return f"{period} · {summary}"
        return summary
    if template_id == "comparison":
        return _comparison_narrative(facts, coverage)
    return "I found the matching data in your local health database."
