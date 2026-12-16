"""Small, privacy-preserving facts about the locally stored health dataset.

The LLM uses this module only for planning.  It receives coverage dates,
metric names, and workout categories; individual health records remain in
DuckDB and are queried locally by the selected tool.

Coverage dates have two readings:

* The receipt (``get_receipt_profile``) is the v1 reading frozen into every
  dataset manifest as ``coverage_start``/``coverage_end``. Activation, recovery
  and legacy adoption validate a generation against this reading only, so it
  must never change. It reads each ActivitySummary key as a UTC instant.
* The analytical reading (``get_data_profile``) is what every surface shows and
  what relative dates anchor to. Records and workouts keep their UTC instants and
  their local (default time zone) days. An ActivitySummary key is already a local
  calendar label: it counts only as an exact ``YYYY-MM-DD`` day
  (``SQL_ACTIVITY_SUMMARY_DAY_KEY``) inside the queryable local range, and it is
  never shifted through UTC. When every key is such a day both readings agree, so
  the analytical span is recomputed only for a dataset holding another key.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, replace
from datetime import date, datetime, timedelta
from typing import TYPE_CHECKING

from app.db.aggregations import (
    DEFAULT_TZ,
    METRIC_META,
    QUERYABLE_UTC_END,
    QUERYABLE_UTC_START,
    to_local_dt,
)

if TYPE_CHECKING:
    import duckdb


# Pair each table's bounds so they share a scan when needed. Keeping metric
# discovery separate lets DuckDB use timestamp statistics on checkpointed files.
_SQL_COVERAGE = """
SELECT MIN(first_seen), MAX(last_seen)
FROM (
    SELECT MIN(start_date) AS first_seen, MAX(start_date) AS last_seen FROM records
    UNION ALL
    SELECT MIN(start_date), MAX(start_date) FROM workouts
    UNION ALL
    SELECT MIN(TRY_CAST(date_components AS TIMESTAMP)), MAX(TRY_CAST(date_components AS TIMESTAMP))
    FROM activity_summaries
) sources
"""

# Only a malformed extreme requires looking beyond the table statistics.
_SQL_BOUNDED_COVERAGE = """
SELECT MIN(ts), MAX(ts)
FROM (
    SELECT start_date AS ts FROM records
    UNION ALL
    SELECT start_date FROM workouts
    UNION ALL
    SELECT TRY_CAST(date_components AS TIMESTAMP) FROM activity_summaries
) dates
WHERE ts >= ? AND ts < ?
"""

_SQL_WORKOUT_TYPES = """
SELECT activity_type, COUNT(*) AS count
FROM workouts
GROUP BY activity_type
ORDER BY count DESC, activity_type
"""

# The catalog already has unique keys. Match them exactly, as in the Python
# lookup below, without grouping all the matching records by type.
_SQL_AVAILABLE_METRICS = (
    """
SELECT known.type
FROM (VALUES """
    + ", ".join("(?)" for _metric in METRIC_META)
    + """) AS known(type)
SEMI JOIN records ON records.type COLLATE "binary" = known.type
"""
)

# ActivitySummary dateComponents is a local calendar day kept as stored text.
# A usable day key is exactly ten ASCII digits and hyphens, YYYY-MM-DD, naming a
# real day in years 0001-9999. Nothing is trimmed, padded or read as a timestamp,
# so "2026-08-01 " or "2026-08-02T00:00:00" never stands in for a day.
SQL_ACTIVITY_SUMMARY_DAY_KEY = (
    "(regexp_full_match(date_components, '[0-9]{4}-[0-9]{2}-[0-9]{2}')"
    " AND date_components >= '0001-01-01'"
    " AND TRY_CAST(date_components AS DATE) IS NOT NULL)"
)

# The analytical span. The receipt SQL above stays frozen, so these queries share
# none of it: record and workout instants keep the receipt's queryable bounds, and
# summary labels are limited to the matching local days (0001-01-02..9999-12-30).
_SQL_NONCANONICAL_SUMMARY_KEY = f"""
SELECT EXISTS (
    SELECT 1 FROM activity_summaries WHERE ({SQL_ACTIVITY_SUMMARY_DAY_KEY}) IS NOT TRUE
)
"""  # noqa: S608
_SQL_EVENT_COVERAGE = """
SELECT MIN(first_seen), MAX(last_seen)
FROM (
    SELECT MIN(start_date) AS first_seen, MAX(start_date) AS last_seen FROM records
    UNION ALL
    SELECT MIN(start_date), MAX(start_date) FROM workouts
) sources
"""
_SQL_BOUNDED_EVENT_COVERAGE = """
SELECT MIN(ts), MAX(ts)
FROM (SELECT start_date AS ts FROM records UNION ALL SELECT start_date FROM workouts) dates
WHERE ts >= ? AND ts < ?
"""
_SQL_SUMMARY_DAY_SPAN = f"""
SELECT MIN(date_components), MAX(date_components)
FROM activity_summaries
WHERE {SQL_ACTIVITY_SUMMARY_DAY_KEY} AND date_components >= ? AND date_components <= ?
"""  # noqa: S608
_QUERYABLE_LABELS = [
    (date.min + timedelta(days=1)).isoformat(),
    (date.max - timedelta(days=1)).isoformat(),
]


def display_activity_type(activity_type: str) -> str:
    """Turn an Apple Health workout identifier into a compact human label."""
    value = re.sub(r"^HKWorkoutActivityType", "", activity_type)
    value = re.sub(r"([a-z])([A-Z])", r"\1 \2", value)
    return value or activity_type


def normalise_activity_type(activity_type: str) -> str:
    """Normalise an activity type to lowercase alphanumeric without the HK prefix."""
    return re.sub(r"[^a-z0-9]", "", activity_type.lower()).removeprefix("hkworkoutactivitytype")


_ACTIVITY_ALIASES = {
    "run": "running",
    "jog": "running",
    "bike": "cycling",
    "cycle": "cycling",
    "gym": "traditionalstrengthtraining",
    "strength": "traditionalstrengthtraining",
    "strengthtraining": "traditionalstrengthtraining",
    "weights": "traditionalstrengthtraining",
    "weightlifting": "traditionalstrengthtraining",
    "walk": "walking",
    "stairs": "stairclimbing",
}


def activity_type_key(activity_type: str) -> str:
    """Return the canonical local key for an Apple name or a supported alias."""
    key = normalise_activity_type(activity_type)
    return _ACTIVITY_ALIASES.get(key, key)


def resolve_activity_type(
    conn: duckdb.DuckDBPyConnection, requested_type: str, *, strict: bool = False
) -> str:
    """Resolve a workout label or supported alias to the exact local Apple Health value.

    Only a whole activity key matches, so "Hand Cycling" and
    "HKWorkoutActivityTypeHandCycling" find HandCycling, but "Cycling" never does.
    Without a stored match, the request is returned unchanged. Exact SQL filters then
    find no workouts instead of a lookalike activity or all workouts. ``strict``
    also rejects a request that names no activity.
    """
    target = activity_type_key(requested_type)
    if strict and not target:
        raise ValueError("activity_type must contain an activity name")
    if target:
        for activity_type, _count in conn.execute(_SQL_WORKOUT_TYPES).fetchall():
            if normalise_activity_type(activity_type) == target:
                return activity_type
    return requested_type


@dataclass(frozen=True)
class DataProfile:
    """Non-sensitive local metadata used to anchor relative date language."""

    first_date: date | None
    latest_date: date | None
    workout_types: tuple[str, ...]
    metrics: tuple[str, ...]

    def planner_summary(self) -> str:
        """Render the minimal local context that helps the model choose a tool."""
        if self.latest_date is None:
            return "No local health data is available yet."

        first_date = self.first_date or self.latest_date
        coverage = f"{first_date.isoformat()} to {self.latest_date.isoformat()}"
        workouts = ", ".join(self.workout_types) or "none"
        metrics = ", ".join(self.metrics) or "none"
        return (
            f"Local data coverage: {coverage}. Treat {self.latest_date.isoformat()} as today "
            "for relative dates such as today, this week, last week, and last month. "
            f"Available workout types: {workouts}. Available metrics: {metrics}. "
            "This is metadata only; individual health records stay local."
        )


def get_receipt_profile(conn: duckdb.DuckDBPyConnection) -> DataProfile:
    """Return the v1 receipt profile that manifests record and recovery validates.

    Keep this reading unchanged: existing generations are verified against it.
    """
    coverage_row = conn.execute(_SQL_COVERAGE).fetchone()
    # DuckDB also represents out-of-range timestamps as strings or Python's
    # datetime limits. Recover here so all panels and chat use the same dates.
    if coverage_row and any(
        value is not None
        and (
            not isinstance(value, datetime) or not QUERYABLE_UTC_START <= value < QUERYABLE_UTC_END
        )
        for value in coverage_row
    ):
        coverage_row = conn.execute(
            _SQL_BOUNDED_COVERAGE, [QUERYABLE_UTC_START, QUERYABLE_UTC_END]
        ).fetchone()
    first_raw, latest_raw = coverage_row if coverage_row is not None else (None, None)

    workout_types = tuple(
        display_activity_type(row[0]) for row in conn.execute(_SQL_WORKOUT_TYPES).fetchall()
    )
    metric_ids = [metric_id for metric_id, _label in METRIC_META.items()]
    available = {row[0] for row in conn.execute(_SQL_AVAILABLE_METRICS, metric_ids).fetchall()}
    metrics = tuple(
        label for metric_id, (label, _unit) in METRIC_META.items() if metric_id in available
    )

    return DataProfile(
        first_date=to_local_dt(first_raw, DEFAULT_TZ).date() if first_raw is not None else None,
        latest_date=to_local_dt(latest_raw, DEFAULT_TZ).date() if latest_raw is not None else None,
        workout_types=workout_types,
        metrics=metrics,
    )


def has_noncanonical_summary_key(conn: duckdb.DuckDBPyConnection) -> bool:
    """Return whether any stored ActivitySummary key is not an exact calendar day."""
    row = conn.execute(_SQL_NONCANONICAL_SUMMARY_KEY).fetchone()
    return row is None or bool(row[0])


def analytic_span(conn: duckdb.DuckDBPyConnection) -> tuple[date | None, date | None]:
    """Return the analytical first and latest local days, computed in full."""
    row = conn.execute(_SQL_EVENT_COVERAGE).fetchone()
    # Same queryable bounds as the receipt, so no anchor overflows its window.
    if row and any(
        value is not None
        and (
            not isinstance(value, datetime) or not QUERYABLE_UTC_START <= value < QUERYABLE_UTC_END
        )
        for value in row
    ):
        row = conn.execute(
            _SQL_BOUNDED_EVENT_COVERAGE, [QUERYABLE_UTC_START, QUERYABLE_UTC_END]
        ).fetchone()
    labels = conn.execute(_SQL_SUMMARY_DAY_SPAN, _QUERYABLE_LABELS).fetchone()
    span: list[date | None] = []
    pairs = zip(row or (None, None), labels or (None, None), (min, max), strict=True)
    for instant, label, pick in pairs:
        days = [date.fromisoformat(label)] if label is not None else []
        if instant is not None:
            days.append(to_local_dt(instant, DEFAULT_TZ).date())
        span.append(pick(days) if days else None)
    return span[0], span[1]


def analytic_profile(conn: duckdb.DuckDBPyConnection, receipt: DataProfile) -> DataProfile:
    """Return ``receipt`` with the analytical span; unchanged when every key is a day."""
    if not has_noncanonical_summary_key(conn):
        return receipt
    first_date, latest_date = analytic_span(conn)
    return replace(receipt, first_date=first_date, latest_date=latest_date)


def get_data_profile(conn: duckdb.DuckDBPyConnection) -> DataProfile:
    """Return analytical coverage, available metrics, and friendly workout labels."""
    return analytic_profile(conn, get_receipt_profile(conn))
