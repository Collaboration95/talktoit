"""Pure date/period utilities for health data aggregation.

All functions are database-free and unit-testable without a DuckDB connection.
Covers ISO bucketing, trend-series generation, and period-comparison helpers.
"""

from __future__ import annotations

from datetime import UTC, date, datetime, timedelta
from math import isfinite
from typing import Literal
from zoneinfo import ZoneInfo

from app.analytics.metric_catalog import METRIC_CATALOG

Granularity = Literal["day", "week", "month"]

# The catalog owns every user-facing metric label, unit, and aggregation policy.
METRIC_META: dict[str, tuple[str, str]] = {
    apple_type: (metric.label, metric.unit)
    for metric in METRIC_CATALOG.values()
    if metric.value_kind == "numeric"
    for apple_type in metric.apple_types
}
METRIC_AGGREGATION: dict[str, Literal["avg", "sum"]] = {
    apple_type: "sum" if metric.aggregation == "sum" else "avg"
    for metric in METRIC_CATALOG.values()
    if metric.value_kind == "numeric" and metric.aggregation in {"sum", "average"}
    for apple_type in metric.apple_types
}

# Apple Health workout_statistics types that represent distances
DISTANCE_STAT_TYPES: tuple[str, ...] = (
    "HKQuantityTypeIdentifierDistanceWalkingRunning",
    "HKQuantityTypeIdentifierDistanceCycling",
    "HKQuantityTypeIdentifierDistanceSwimming",
)


DEFAULT_TZ = "Asia/Singapore"


def utc_bounds(start: date, end: date, tz: str = DEFAULT_TZ) -> tuple[datetime, datetime]:
    """Return UTC half-open [start, end) bounds for a local date range.

    Converts local midnight on ``start`` and the midnight after ``end`` to UTC,
    then strips tzinfo since DuckDB stores timezone-naive UTC.

    Args:
        start: First local day (inclusive).
        end: Last local day (inclusive).
        tz: IANA timezone name.

    Returns:
        Pair of naive UTC datetimes for ``WHERE start_date >= ? AND start_date < ?``.
    """
    return utc_day_start(start, tz), utc_day_end(end, tz)


def utc_day_start(day: date, tz: str = DEFAULT_TZ) -> datetime:
    """Return the naive-UTC instant of local midnight starting a local day.

    Args:
        day: Local calendar day whose start is wanted.
        tz: IANA timezone name.

    Returns:
        Naive UTC datetime for an inclusive lower bound comparison.
    """
    zone = ZoneInfo(tz)
    return datetime(day.year, day.month, day.day, tzinfo=zone).astimezone(UTC).replace(tzinfo=None)


# A Singapore day needs representable UTC midnights on both sides. The
# earliest local midnight underflows in UTC and date.max has no next day.
QUERYABLE_UTC_START = utc_day_start(date.min + timedelta(days=1))
QUERYABLE_UTC_END = utc_day_start(date.max)


def utc_day_end(day: date, tz: str = DEFAULT_TZ) -> datetime:
    """Return the naive-UTC half-open end of a local day (the next midnight).

    The day is advanced before the new local midnight is constructed so DST
    transitions are never crossed with date arithmetic.

    Args:
        day: Local calendar day whose end is wanted.
        tz: IANA timezone name.

    Returns:
        Naive UTC datetime for an exclusive upper bound comparison.
    """
    next_day = day + timedelta(days=1)
    zone = ZoneInfo(tz)
    return (
        datetime(next_day.year, next_day.month, next_day.day, tzinfo=zone)
        .astimezone(UTC)
        .replace(tzinfo=None)
    )


def to_local_dt(utc_naive: datetime, tz: str = DEFAULT_TZ) -> datetime:
    """Attach UTC tzinfo and convert to the local timezone.

    Args:
        utc_naive: A naive datetime representing UTC (as returned by DuckDB).
        tz: Target IANA timezone.

    Returns:
        A timezone-aware datetime in the target timezone.
    """
    return utc_naive.replace(tzinfo=UTC).astimezone(ZoneInfo(tz))


def week_start(d: date) -> date:
    """Return the Monday of the ISO week containing ``d``.

    Args:
        d: Any calendar date.

    Returns:
        The Monday of the ISO week that contains ``d``.
    """
    return d - timedelta(days=d.weekday())


def to_iso_day(d: date) -> str:
    """Format a date as an ISO 8601 day string.

    Args:
        d: The date to format.

    Returns:
        A string like ``"2026-06-05"``.
    """
    return d.isoformat()


def to_iso_week(d: date) -> str:
    """Format a Monday date as an ISO 8601 week string.

    Args:
        d: A date that is the Monday of its ISO week.

    Returns:
        A string like ``"2026-W23"``.
    """
    iso_year, iso_week, _ = d.isocalendar()
    return f"{iso_year}-W{iso_week:02d}"


def to_iso_month(d: date) -> str:
    """Format a date as an ISO 8601 year-month string.

    Args:
        d: Any date within the month.

    Returns:
        A string like ``"2026-06"``.
    """
    return d.strftime("%Y-%m")


def bucket_key(d: date, granularity: Granularity) -> str:
    """Return the bucket label for a date at the given granularity.

    For ``"week"`` granularity, snaps ``d`` to its Monday first.

    Args:
        d: The date to bucket.
        granularity: One of ``"day"``, ``"week"``, or ``"month"``.

    Returns:
        A bucket label string (ISO day, ISO week, or ISO month).
    """
    if granularity == "day":
        return to_iso_day(d)
    if granularity == "week":
        return to_iso_week(week_start(d))
    return to_iso_month(d)


def generate_buckets(start: date, end: date, granularity: Granularity) -> list[str]:
    """Generate all bucket labels for the closed interval [start, end].

    Args:
        start: First day of the range (inclusive).
        end: Last day of the range (inclusive).
        granularity: One of ``"day"``, ``"week"``, or ``"month"``.

    Returns:
        Ordered list of unique bucket-label strings covering the full range.

    Each loop stops once its current bucket contains ``end``, so the last
    calendar week or month never needs a following day past ``date.max``.
    """
    buckets: list[str] = []
    seen: set[str] = set()

    if granularity == "day":
        current = start
        while current <= end:
            key = to_iso_day(current)
            if key not in seen:
                buckets.append(key)
                seen.add(key)
            if current == end:
                break
            current += timedelta(days=1)

    elif granularity == "week":
        # Start from the Monday of the week containing `start`
        current = week_start(start)
        while current <= end:
            key = to_iso_week(current)
            if key not in seen:
                buckets.append(key)
                seen.add(key)
            if (end - current).days < 7:
                break
            # Advance to next Monday (always +7 from the current week_start)
            current = week_start(current) + timedelta(weeks=1)

    else:  # month
        # Start from the 1st of the month containing `start`
        current = start.replace(day=1)
        while current <= end:
            key = to_iso_month(current)
            if key not in seen:
                buckets.append(key)
                seen.add(key)
            if (current.year, current.month) == (end.year, end.month):
                break
            # Advance to 1st of next month
            if current.month == 12:
                current = current.replace(year=current.year + 1, month=1)
            else:
                current = current.replace(month=current.month + 1)

    return buckets


def compute_direction(
    this_val: float | None,
    last_val: float | None,
) -> Literal["up", "down", "flat"]:
    """Compute the direction of change between two period values.

    Args:
        this_val: Value for the current period.
        last_val: Value for the prior period.

    Returns:
        ``"up"`` if this > last, ``"down"`` if this < last, ``"flat"`` otherwise.
        Returns ``"flat"`` when either input is ``None``.
    """
    if this_val is None or last_val is None:
        return "flat"
    if this_val > last_val:
        return "up"
    if this_val < last_val:
        return "down"
    return "flat"


def compute_delta(
    this_val: float | None,
    last_val: float | None,
) -> float | None:
    """Compute the numeric difference between two period values.

    Args:
        this_val: Value for the current period.
        last_val: Value for the prior period.

    Returns:
        ``this_val - last_val``, or ``None`` if either input is ``None``.
    """
    if this_val is None or last_val is None:
        return None
    return this_val - last_val


def minutes_from_duration(duration: float | None, unit: str | None) -> float | None:
    """Convert a non-negative finite duration value to minutes.

    Apple Health exports commonly use ``min`` or ``hr``. Seconds are accepted
    explicitly; padded unit strings are trimmed. Negative, non-finite,
    overflowing, or unknown-unit values return ``None`` so callers do not
    silently treat invalid readings as minutes.

    Args:
        duration: The numeric duration value, or ``None``.
        unit: The unit string (``"min"``, ``"hr"``, or ``"sec"``), or ``None``.

    Returns:
        Non-negative finite duration in minutes, or ``None`` if unavailable or invalid.
    """
    if duration is None or not isfinite(duration) or duration < 0:
        return None
    normalized = unit.strip().casefold() if unit else ""
    if normalized in {"hr", "hour", "hours"}:
        minutes = duration * 60.0
    elif normalized in {"sec", "second", "seconds", "s"}:
        minutes = duration / 60.0
    elif normalized in {"min", "minute", "minutes"}:
        minutes = float(duration)
    else:
        return None
    if not isfinite(minutes):
        return None
    return minutes + 0.0
