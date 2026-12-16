"""Typed DuckDB query functions returning Pydantic models.

All public functions accept an open DuckDB connection and return typed model
instances from :mod:`app.models.templates`.  SQL is stored as module-level
constants; no f-strings appear in ``execute`` calls (S608).

Timestamps stored in DuckDB are UTC-naive (the ingestion pipeline converts
Apple Health's +0800 offsets to UTC before insert).  All date-filter helpers
therefore convert local dates to UTC bounds before querying.
"""

from __future__ import annotations

import fractions
import hashlib
import math
from collections import defaultdict
from collections.abc import Sequence
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, time, timedelta
from functools import lru_cache
from itertools import pairwise
from math import fsum, isfinite
from typing import Any, Literal
from zoneinfo import ZoneInfo

import duckdb

from app.analytics.metric_catalog import METRIC_CATALOG
from app.db.aggregations import (
    DEFAULT_TZ,
    DISTANCE_STAT_TYPES,
    METRIC_AGGREGATION,
    METRIC_META,
    QUERYABLE_UTC_END,
    QUERYABLE_UTC_START,
    bucket_key,
    compute_delta,
    compute_direction,
    generate_buckets,
    minutes_from_duration,
    to_iso_month,
    to_iso_week,
    to_local_dt,
    utc_bounds,
    utc_day_end,
    utc_day_start,
)
from app.db.data_profile import SQL_ACTIVITY_SUMMARY_DAY_KEY, display_activity_type
from app.models.dashboard import WorkoutFilters
from app.models.route_contract import MAX_ROUTE_POINTS
from app.models.templates import (
    AverageMetricId,
    ComparisonData,
    ComparisonMetric,
    FallbackData,
    FallbackTableRow,
    MetricAverageData,
    PeriodMetric,
    PeriodSummaryData,
    RankedListData,
    RankedListRow,
    RecentWorkoutItem,
    RecentWorkoutsData,
    StepTotalData,
    TrendChartData,
    TrendPoint,
    WorkoutCardData,
    metric_average_day_count,
    step_total_day_count,
    validate_date_pair,
)

# Unit-conversion fragments are closed module-level constants; all user values
# remain bound parameters in execute() calls.
# ruff: noqa: S608

# ---------------------------------------------------------------------------
# SQL constants (no f-strings in execute calls — avoids S608)
# ---------------------------------------------------------------------------

_UNIT_WHITESPACE_RE = r"[\x09-\x0d\x1c-\x1f\x{85}\p{Z}]"
_DISTANCE_EXPR = """CASE
    WHEN LOWER({unit}) IN ('m', 'meter', 'metre', 'meters', 'metres') THEN {value}
    WHEN LOWER({unit}) = 'km' THEN {value} * 1000.0
    WHEN LOWER({unit}) IN ('mi', 'mile', 'miles') THEN {value} * 1609.344
    ELSE NULL
END"""
_ENERGY_EXPR = """CASE
    WHEN {unit} = 'Cal' THEN {value} * 4.184
    WHEN {unit} = 'J' THEN {value} * 0.001
    WHEN LOWER({unit}) IN ('kcal', 'kilocalorie', 'kilocalories') THEN {value} * 4.184
    WHEN LOWER({unit}) = 'cal' THEN {value} * 0.004184
    WHEN LOWER({unit}) IN ('kj', 'kilojoule', 'kilojoules') THEN {value}
    ELSE NULL
END"""


def _normalize_unit_sql(column: str) -> str:
    """Return a fast-path SQL expression normalizing unit case and Unicode whitespace."""
    return (
        f"CASE WHEN {column} IN ('min', 'hr', 'sec', 's', 'count/min', 'bpm') THEN {column} "
        f"ELSE LOWER(TRIM(regexp_replace({column}, '{_UNIT_WHITESPACE_RE}', ' ', 'g'))) END"
    )


def _unit_match_sql(pattern: str, column: str = "unit") -> str:
    """Match a lowercased unit against a closed pattern with surrounding Unicode whitespace."""
    return (
        f"regexp_full_match(LOWER({column}), "
        f"'{_UNIT_WHITESPACE_RE}*({pattern}){_UNIT_WHITESPACE_RE}*')"
    )


def _duration_to_minutes_sql(unit: str = "duration_unit", value: str = "duration") -> str:
    """Return the canonical SQL expression converting duration units to minutes."""
    norm_unit = _normalize_unit_sql(unit)
    return f"""CASE
    WHEN NOT isfinite({value}) OR {value} < 0 THEN NULL
    WHEN ({norm_unit}) IN ('min', 'minute', 'minutes') THEN {value} + 0.0
    WHEN ({norm_unit}) IN ('hr', 'hour', 'hours')
        THEN CASE WHEN isfinite({value} * 60.0) THEN ({value} * 60.0) + 0.0 END
    WHEN ({norm_unit}) IN ('sec', 'second', 'seconds', 's') THEN ({value} / 60.0) + 0.0
END"""


def distance_to_metres_sql(unit: str = "unit", value: str = "sum") -> str:
    """Return the canonical SQL expression for distance units."""
    return _DISTANCE_EXPR.format(unit=unit, value=value)


def energy_to_kj_sql(unit: str = "unit", value: str = "sum") -> str:
    """Return the canonical SQL expression converting energy units to kilojoules.

    Recognized HealthKit ``HKUnit`` symbols are exact ``Cal`` (4.184 kJ),
    ``kcal`` (4.184 kJ), ``cal`` (0.004184 kJ), ``kJ``, and exact ``J``
    (0.001 kJ). Exact ``Cal`` is checked before case folding so large calories
    are not folded into small ``cal``. Exact ``J`` matches uppercase ``J`` only.

    App compatibility spellings remain distinct and keep original whitespace
    matching. Those spellings are ``kilocalorie``/``kilocalories``,
    ``kilojoule``/``kilojoules``, and legacy uppercase ``CAL`` as small
    calorie. Missing, padded, or unrecognized units yield NULL so they are not
    silently added to a kilojoule total.
    """
    return _ENERGY_EXPR.format(unit=unit, value=value)


_DISTANCE_TYPES_SQL = ", ".join(f"'{stat_type}'" for stat_type in DISTANCE_STAT_TYPES)
_STEPS_TYPE = METRIC_CATALOG["steps"].apple_types[0]
_RESTING_HR_TYPE = METRIC_CATALOG["resting_hr"].apple_types[0]
_HRV_TYPE = METRIC_CATALOG["hrv"].apple_types[0]
_ACTIVE_ENERGY_TYPE = METRIC_CATALOG["active_energy"].apple_types[0]
_HR_TYPE = "HKQuantityTypeIdentifierHeartRate"
_HR_UNIT_OK_SQL = f"({_normalize_unit_sql('unit')}) IN ('count/min', 'bpm')"
_DURATION_MIN_SQL = _duration_to_minutes_sql()
_ENERGY_RECORD_EXPR = energy_to_kj_sql(value="value")

type _NumericRecordKind = Literal["raw", "steps", "resting_hr", "hrv", "active_energy"]

# Closed canonical value expressions per supported numeric record type.
# Legacy SQL NULL units remain canonical for steps, resting HR, and HRV;
# blank/whitespace-only or unknown units yield NULL, and finiteness
# (including HRV seconds and energy conversion overflow) is enforced once.
# Their readings below zero also yield NULL before any unit match. Each unit
# scales by a positive factor, so the stored sign is the converted sign; zero
# and negative zero stay readings. Stored rows are never changed.
_NUMERIC_RECORD_SQL: dict[_NumericRecordKind, str] = {
    "raw": "value",
    "steps": f"""CASE
    WHEN value < 0 THEN NULL
    WHEN unit IS NULL OR unit = 'count' THEN value
    WHEN {_unit_match_sql("count")} THEN value
END""",
    "resting_hr": f"""CASE
    WHEN value < 0 THEN NULL
    WHEN unit IS NULL OR unit IN ('count/min', 'bpm') THEN value
    WHEN {_unit_match_sql("count/min|bpm")} THEN value
END""",
    "hrv": f"""CASE
    WHEN value < 0 THEN NULL
    WHEN unit IS NULL OR unit = 'ms' THEN value
    WHEN unit = 's' THEN value * 1000.0
    WHEN {_unit_match_sql("ms|milliseconds?")} THEN value
    WHEN {_unit_match_sql("s|sec|seconds?")} THEN value * 1000.0
END""",
    "active_energy": _ENERGY_RECORD_EXPR,
}

_NUMERIC_RECORD_KIND_BY_TYPE: dict[str, _NumericRecordKind] = {
    _STEPS_TYPE: "steps",
    _RESTING_HR_TYPE: "resting_hr",
    _HRV_TYPE: "hrv",
    _ACTIVE_ENERGY_TYPE: "active_energy",
}
_COMPARISON_NUMERIC_KINDS: frozenset[_NumericRecordKind] = frozenset(("steps", "resting_hr", "hrv"))

_DISTANCE_BY_WORKOUT = f"""SELECT
    workout_id,
    CASE WHEN MIN(val) >= 0 AND isfinite(SUM(val)) THEN SUM(val) + 0.0 END AS distance_m
FROM (
    SELECT workout_id, {distance_to_metres_sql()} AS val
    FROM {{src}}
    WHERE type IN ({_DISTANCE_TYPES_SQL})
)
GROUP BY workout_id"""

_ENERGY_BY_WORKOUT = f"""SELECT
    workout_id,
    CASE WHEN MIN(val) >= 0 AND isfinite(SUM(val)) THEN SUM(val) + 0.0 END AS energy_kj
FROM (
    SELECT workout_id, {energy_to_kj_sql()} AS val
    FROM {{src}}
    WHERE type = '{_ACTIVE_ENERGY_TYPE}'
)
GROUP BY workout_id"""


# Exact agreeing positive HR only for avg_hr; max_hr is sanitized independently.
def _hr_by_workout_sql(src: str = "workout_statistics") -> str:
    """Return the per-workout HR aggregation SQL over ``src``."""
    return f"""SELECT
    workout_id,
    CASE
        WHEN BOOL_AND(COALESCE({_HR_UNIT_OK_SQL} AND isfinite(average) AND average > 0, FALSE))
         AND MIN(average) = MAX(average)
        THEN MIN(average)
    END AS avg_hr,
    MAX(CASE
        WHEN {_HR_UNIT_OK_SQL} AND isfinite(maximum) AND maximum > 0
        THEN maximum
    END) AS max_hr
FROM {src}
WHERE type = '{_HR_TYPE}'
GROUP BY workout_id"""


_SQL_DISTANCE_BY_WORKOUT = _DISTANCE_BY_WORKOUT.format(src="workout_statistics")
_SQL_ENERGY_BY_WORKOUT = _ENERGY_BY_WORKOUT.format(src="workout_statistics")
_SQL_HR_BY_WORKOUT = _hr_by_workout_sql()

_SQL_ELEVATION_BY_WORKOUT = """SELECT
    workout_id,
    CASE
        WHEN BOOL_AND(COALESCE(isfinite(elev_m) AND elev_m >= 0, FALSE))
         AND MIN(elev_m) = MAX(elev_m)
        THEN MIN(elev_m) + 0.0
    END AS elevation_m
FROM (
    SELECT workout_id, TRY_CAST(value AS DOUBLE) AS elev_m
    FROM workout_metadata
    WHERE key = 'HKElevationAscended'
)
GROUP BY workout_id"""

# Shared with dashboard workout detail so both surfaces validate stats identically.
SQL_WORKOUT_DETAIL = f"""
SELECT
    w.id, w.activity_type, w.start_date, w.duration, w.duration_unit, w.source_name,
    hr.avg_hr, hr.max_hr, dist.distance_m, energy.energy_kj, elev.elevation_m
FROM workouts w
LEFT JOIN ({_SQL_HR_BY_WORKOUT}) hr ON hr.workout_id = w.id
LEFT JOIN ({_SQL_DISTANCE_BY_WORKOUT}) dist ON dist.workout_id = w.id
LEFT JOIN ({_SQL_ENERGY_BY_WORKOUT}) energy ON energy.workout_id = w.id
LEFT JOIN ({_SQL_ELEVATION_BY_WORKOUT}) elev ON elev.workout_id = w.id
WHERE w.id = ?
"""

_SQL_LAST_WORKOUT = f"""
WITH selected AS (
    SELECT id, activity_type, start_date, duration, duration_unit, source_name
    FROM workouts
    WHERE (? IS NULL OR activity_type = ?)
      AND (? IS NULL OR {_DURATION_MIN_SQL} >= ?)
      AND (? IS NULL OR start_date >= ?)
      AND (? IS NULL OR start_date < ?)
    ORDER BY start_date DESC, id DESC
    LIMIT 1
),
ws AS (
    SELECT workout_id, type, unit, sum, average, maximum
    FROM workout_statistics
    WHERE workout_id IN (SELECT id FROM selected)
)
SELECT
    w.id, w.activity_type, w.start_date, w.duration, w.duration_unit, w.source_name,
    hr.avg_hr, hr.max_hr, dist.distance_m, energy.energy_kj, elev.elevation_m
FROM selected w
LEFT JOIN ({_hr_by_workout_sql("ws")}) hr ON hr.workout_id = w.id
LEFT JOIN ({_DISTANCE_BY_WORKOUT.format(src="ws")}) dist ON dist.workout_id = w.id
LEFT JOIN ({_ENERGY_BY_WORKOUT.format(src="ws")}) energy ON energy.workout_id = w.id
LEFT JOIN ({_SQL_ELEVATION_BY_WORKOUT}) elev ON elev.workout_id = w.id
"""

_TOP_WORKOUT_SPECS: dict[
    Literal["distance", "duration", "avg_hr", "energy"],
    tuple[str, str],
] = {
    "distance": (_SQL_DISTANCE_BY_WORKOUT, "stat.distance_m"),
    "duration": (_SQL_DISTANCE_BY_WORKOUT, "stat.distance_m"),
    "energy": (_SQL_ENERGY_BY_WORKOUT, "stat.energy_kj"),
    "avg_hr": (_SQL_HR_BY_WORKOUT, "stat.avg_hr"),
}


def _top_workout_sql(metric: Literal["distance", "duration", "avg_hr", "energy"]) -> str:
    """Assemble the shared bound top-workouts SQL for one ranking metric."""
    stat_sql, stat_col = _TOP_WORKOUT_SPECS[metric]
    # Duration ranks even when there is no distance to show alongside it.
    is_duration = metric == "duration"
    join_sql = "LEFT JOIN" if is_duration else "JOIN"
    primary_col = "w.duration_min" if is_duration else stat_col
    secondary_col = stat_col if is_duration else "w.duration_min"
    # Ignore unit-conversion noise only when ordering ties. HR ranks by raw bpm.
    order_expr = primary_col if metric == "avg_hr" else f"ROUND({primary_col}, 9)"
    return f"""
SELECT
    w.id, w.activity_type, w.start_date, w.duration, w.source_name,
    {primary_col} AS primary_value,
    {secondary_col} AS secondary_value
FROM (
    SELECT
        id, activity_type, start_date, duration, source_name,
        {_DURATION_MIN_SQL} AS duration_min
    FROM workouts
    WHERE activity_type = ?
      AND (? IS NULL OR start_date >= ?)
      AND (? IS NULL OR start_date < ?)
) w
{join_sql} ({stat_sql}) stat ON stat.workout_id = w.id
WHERE {primary_col} IS NOT NULL
ORDER BY {order_expr} DESC, w.start_date DESC, w.id DESC
LIMIT ?
"""


_SQL_TOP_WORKOUTS = {metric: _top_workout_sql(metric) for metric in _TOP_WORKOUT_SPECS}

_SQL_WORKOUT_COLLECTION = f"""
WITH selected AS (
    SELECT id, activity_type, start_date, duration, duration_unit, source_name
    FROM workouts
    WHERE (? IS NULL OR start_date >= ?)
      AND (? IS NULL OR start_date < ?)
      AND (? IS NULL OR activity_type = ?)
      AND (? IS NULL OR source_name = ?)
      AND (? IS NULL OR (start_date, id) < (?, ?))
    ORDER BY start_date DESC, id DESC
    LIMIT ?
),
ws AS (
    SELECT workout_id, type, unit, sum, average, maximum
    FROM workout_statistics
    WHERE workout_id IN (SELECT id FROM selected)
)
SELECT
    w.id, w.activity_type, w.start_date, w.duration, w.duration_unit, w.source_name,
    hr.avg_hr, dist.distance_m, energy.energy_kj
FROM selected w
LEFT JOIN ({_hr_by_workout_sql("ws")}) hr ON hr.workout_id = w.id
LEFT JOIN ({_DISTANCE_BY_WORKOUT.format(src="ws")}) dist ON dist.workout_id = w.id
LEFT JOIN ({_ENERGY_BY_WORKOUT.format(src="ws")}) energy ON energy.workout_id = w.id
ORDER BY w.start_date DESC, w.id DESC
"""

_ARCHIVE_ROUTE_ID_TYPES = frozenset({"TINYINT", "SMALLINT", "INTEGER", "BIGINT", "HUGEINT"})

_SQL_ARCHIVE_ROUTES_TABLE_SCOPE = """
SELECT temporary
FROM duckdb_tables()
WHERE lower(table_name) = 'archive_routes'
  AND (
      (database_name = current_database() AND schema_name = current_schema())
      OR temporary
  )
UNION ALL
SELECT TRUE
FROM duckdb_views()
WHERE lower(view_name) = 'archive_routes'
  AND temporary
"""

# Matches read_archive_route: a present part list must be well formed, never joined.
_SQL_SAVED_ROUTE_PARTS = """
         AND segment_starts IS NOT NULL
         AND list_count(segment_starts) = len(segment_starts)
         AND list_sort(list_distinct(segment_starts), 'ASC') = segment_starts
         AND coalesce(
             list_min(segment_starts) >= 1 AND list_max(segment_starts) < len(coords), TRUE
         )"""

_SQL_SAVED_ARCHIVE_ROUTE_IDS = f"""
SELECT workout_id
FROM archive_routes
WHERE workout_id IN (SELECT CAST(unnest(str_split(?, ',')) AS BIGINT))
GROUP BY workout_id
HAVING COUNT(*) = 1
   AND COUNT(*) FILTER (
       WHERE state COLLATE "binary" = 'available'
         AND coords IS NOT NULL
         AND len(coords) BETWEEN 1 AND {MAX_ROUTE_POINTS}
         AND (
             elevations_m IS NULL
             OR (
                 len(elevations_m) = len(coords)
                 AND list_count(elevations_m) = len(coords)
                 AND isfinite(list_min(elevations_m))
                 AND isfinite(list_max(elevations_m))
             )
         )
         AND len(
             list_filter(
                 coords,
                 p -> p IS NOT NULL
                  AND isfinite(p[1]) AND isfinite(p[2])
                  AND p[1] BETWEEN -180.0 AND 180.0
                  AND p[2] BETWEEN -90.0 AND 90.0
             )
         ) = len(coords){{parts}}
   ) = 1
"""

_WORKOUT_FILTER_OPTION_LIMIT = 100

_SQL_WORKOUT_FILTERS = """
WITH scoped AS (
    SELECT activity_type, source_name, ($source IS NULL OR source_name = $source) AS source_match
    FROM workouts
    WHERE start_date >= $utc_start AND start_date < $utc_end
)
SELECT 'totals' AS kind, NULL AS name,
    COUNT(*) FILTER (WHERE source_match AND ($activity IS NULL OR activity_type = $activity))
        AS sessions,
    COUNT(*) FILTER (WHERE source_match) AS all_activities
FROM scoped
UNION ALL (
    SELECT 'activity', activity_type, COUNT(*) FILTER (WHERE source_match), NULL
    FROM scoped
    WHERE length(activity_type) BETWEEN 1 AND 160
    GROUP BY activity_type
    ORDER BY (activity_type = $activity) DESC, activity_type ASC
    LIMIT $fetch_limit
)
UNION ALL (
    SELECT 'source', source_name, NULL, NULL
    FROM scoped
    WHERE length(source_name) BETWEEN 1 AND 160
    GROUP BY source_name
    ORDER BY (source_name = $source) DESC, source_name ASC
    LIMIT $fetch_limit
)
"""

_ICU_LOCAL_TIMESTAMP = "timezone(?, timezone('UTC', start_date))"
_FIXED_LOCAL_TIMESTAMP = "start_date + ?::INTERVAL"
_OFFSET_CASE_BRANCH = "WHEN start_date < ? THEN ?::INTERVAL"
_METRIC_UNION_ARM = (
    "SELECT start_date, {value_expr} AS value{metric_col} "
    "FROM records WHERE type = ? AND start_date >= ? AND start_date < ? AND value IS NOT NULL"
)
_ONE_DAY = timedelta(days=1)
_MAX_OFFSET_SPAN = timedelta(days=3661)
_MAX_OFFSET_SEGMENTS = 64
_MAX_COMPARISON_METRICS = 3
# Exact comparisons split each reading into BIGINT whole units and 2^-60 units.
_EXACT_FRACTION_BITS = 60
_EXACT_SCALE_SQL = f"CAST({1 << _EXACT_FRACTION_BITS} AS DOUBLE)"


def _local_timestamp_sql(segment_count: int) -> str:
    """Return the local-timestamp SQL expression for 0 (ICU), 1 (fixed), or N segments."""
    if segment_count == 0:
        return _ICU_LOCAL_TIMESTAMP
    if segment_count == 1:
        return _FIXED_LOCAL_TIMESTAMP
    branches = " ".join(_OFFSET_CASE_BRANCH for _ in range(segment_count - 1))
    return f"start_date + CASE {branches} ELSE ?::INTERVAL END"


@lru_cache(maxsize=64)
def _sql_numeric_buckets(
    segment_count: int,
    metric_kinds: tuple[_NumericRecordKind, ...],
    filter_local_date: bool,
    *,
    include_uniform_value: bool = False,
    scaled: bool = False,
    exact_sides: int = 0,
) -> str:
    """Cache only the closed SQL shape. All dates, offsets and record types are bound."""
    if not 0 <= segment_count <= _MAX_OFFSET_SEGMENTS:
        raise ValueError(f"Unsupported segment count: {segment_count}")
    if not 1 <= len(metric_kinds) <= _MAX_COMPARISON_METRICS:
        raise ValueError(f"Unsupported metric count: {len(metric_kinds)}")
    if any(kind not in _NUMERIC_RECORD_SQL for kind in metric_kinds):
        raise ValueError(f"Unsupported metric kinds: {metric_kinds}")
    if len(metric_kinds) > 1 and (
        len(set(metric_kinds)) != len(metric_kinds)
        or any(kind not in _COMPARISON_NUMERIC_KINDS for kind in metric_kinds)
    ):
        raise ValueError("Multi-metric queries only support distinct steps, resting_hr and hrv")
    if not 0 <= exact_sides <= 2 or (exact_sides > 0 and (include_uniform_value or scaled)):
        raise ValueError("Exact totals take one or two spans and no other option")

    multi = len(metric_kinds) > 1
    metric_prefix = "metric, " if multi else ""
    local_ts = _local_timestamp_sql(segment_count)
    # Keep one bound type/date scan per arm with its own closed unit expression.
    arms = " UNION ALL ".join(
        _METRIC_UNION_ARM.format(
            value_expr=_NUMERIC_RECORD_SQL[kind],
            metric_col=f", {idx} AS metric" if multi else "",
        )
        for idx, kind in enumerate(metric_kinds)
    )
    source = f"({arms})"
    where_clause = ""
    if filter_local_date:
        # Midnight can occur twice or be skipped. Filter local dates before
        # truncating to a week or month, which could otherwise hide extra rows.
        source = f"""(
            SELECT {metric_prefix}{local_ts} AS local_ts, value
            FROM {source}
        )"""
        local_ts = "local_ts"
        where_clause = "\n    WHERE local_ts::DATE BETWEEN ? AND ?"

    stats = "COUNT(value)"
    if include_uniform_value:
        # Return a reading only when all valid finite observations in this day agree.
        stats += ", CASE WHEN MIN(value) = MAX(value) THEN MIN(value) END"

    val = "value * ?" if scaled else "value"

    # Sanitize non-finite values to NULL and drop empty buckets via HAVING so
    # filter pushdown does not re-evaluate unit normalization expressions.
    observations = f"""
WITH observations AS (
    SELECT {metric_prefix}date_trunc(?, {local_ts})::DATE AS bucket,
           CASE WHEN isfinite(value) THEN value END AS value
    FROM {source}{where_clause}
)"""
    if exact_sides:
        # A reading below 2^63 is a BIGINT plus a remainder below one in magnitude. That
        # remainder is exact (Sterbenz) whether the cast rounds or truncates, and 2^60
        # scales it exactly. The reading is exact when the scaled remainder is whole.
        # Integer day and span sums then lose nothing. Each bound span adds the day totals
        # it covers, so a day in two spans counts in both. Every span gets a row for each
        # requested metric, also one without readings.
        spans = ", ".join(f"({side}, ?::DATE, ?::DATE)" for side in range(exact_sides))
        keys, frame = "s.side", f"(VALUES {spans}) AS s(side, lo, hi)"
        on = "d.bucket BETWEEN s.lo AND s.hi"
        if multi:
            keys = "m.metric, s.side"
            frame += f" CROSS JOIN range({len(metric_kinds)}) AS m(metric)"
            on = f"d.metric = m.metric AND {on}"
        return f"""{observations}, parts AS (
    SELECT {metric_prefix}bucket, value, whole, (value - whole) * {_EXACT_SCALE_SQL} AS rem
    FROM (SELECT *, TRY_CAST(value AS BIGINT) AS whole FROM observations)
), daily AS (
    SELECT {metric_prefix}bucket, SUM(whole) AS whole_sum, SUM(CAST(rem AS BIGINT)) AS unit_sum,
           COUNT(value) AS n, COUNT(rem) FILTER (WHERE rem = trunc(rem)) AS exact_n
    FROM parts
    GROUP BY {metric_prefix}bucket
    HAVING COUNT(value) > 0
)
SELECT {keys}, SUM(d.whole_sum), SUM(d.unit_sum), SUM(d.n), SUM(d.exact_n), COUNT(d.n)
FROM {frame} LEFT JOIN daily AS d ON {on}
GROUP BY {keys}
"""
    return f"""{observations}
-- Compensated aggregates reduce floating-point drift across large sample counts.
SELECT {metric_prefix}bucket, CASE WHEN ? = 'sum' THEN FSUM({val}) ELSE FAVG({val}) END, {stats}
FROM observations
GROUP BY {metric_prefix}bucket
HAVING COUNT(value) > 0
ORDER BY {metric_prefix}bucket
"""


# Workout period totals are exact integers of microseconds, micrometres and
# microjoules. Snapping each workout's canonical reading once removes binary noise
# from decimal and mixed-unit inputs (10 s is 1/6 min) but keeps one-second,
# one-metre and one-joule steps; snapping is exact below about 1e15 micro-units
# (31 years, 1e6 km or 1e6 kJ per workout). As with an overflowing unit conversion,
# a reading past BIGINT micro-units is invalid, and the HUGEINT sums cannot overflow.
_US_PER_MIN = 60_000_000
_UM_PER_M = 1_000_000
_UM_PER_KM = 1000 * _UM_PER_M
_UJ_PER_KJ = 1_000_000_000

# (summary label, comparison label, unit, micro-units per unit) in period SQL order.
_PERIOD_METRICS = (
    ("Workouts", "Sessions", "sessions", 1),
    ("Total Distance", "Total Distance", "km", _UM_PER_KM),
    ("Total Duration", "Total Duration", "min", _US_PER_MIN),
    ("Active Energy", "Active Energy", "kJ", _UJ_PER_KJ),
)


def _micros_sql(value: str, micros_per_unit: int) -> str:
    """Return SQL for one valid reading as exact integer micro-units, else NULL."""
    return f"TRY_CAST(ROUND({value} * {micros_per_unit}) AS BIGINT)"


# Aggregate per workout first so invalid components only invalidate that
# workout's metric total, and each workout contributes once to sessions/totals.
# Each total's COUNT reads the same micro-unit column as its SUM, so it counts
# exactly the workouts summed, including recorded zeros.
_SQL_PERIOD_STATS = f"""
SELECT
    COUNT(*) AS sessions,
    SUM(distance_um) AS distance_um,
    SUM(duration_us) AS duration_us,
    SUM(energy_uj) AS energy_uj,
    COUNT(distance_um) AS distance_measured,
    COUNT(duration_us) AS duration_measured,
    COUNT(energy_uj) AS energy_measured
FROM (
    SELECT
        {_micros_sql("dist.distance_m", _UM_PER_M)} AS distance_um,
        {_micros_sql("w.duration_min", _US_PER_MIN)} AS duration_us,
        {_micros_sql("energy.energy_kj", _UJ_PER_KJ)} AS energy_uj
    FROM (
        SELECT id, {_DURATION_MIN_SQL} AS duration_min
        FROM workouts
        WHERE start_date >= ? AND start_date < ?
          AND (? IS NULL OR activity_type = ?)
    ) w
    LEFT JOIN ({_SQL_DISTANCE_BY_WORKOUT}) dist ON dist.workout_id = w.id
    LEFT JOIN ({_SQL_ENERGY_BY_WORKOUT}) energy ON energy.workout_id = w.id
)
"""

_SQL_TRAINING_VOLUME = f"""
SELECT
    w.activity_type, w.start_date, w.duration_min, dist.distance_m, energy.energy_kj
FROM (
    SELECT id, activity_type, start_date, {_DURATION_MIN_SQL} AS duration_min
    FROM workouts
    WHERE start_date >= ? AND start_date < ?
      AND (? IS NULL OR activity_type = ?)
      AND (? IS NULL OR source_name = ?)
) w
LEFT JOIN ({_SQL_DISTANCE_BY_WORKOUT}) dist ON dist.workout_id = w.id
LEFT JOIN ({_SQL_ENERGY_BY_WORKOUT}) energy ON energy.workout_id = w.id
ORDER BY w.start_date, w.id
"""


@dataclass(frozen=True)
class TrainingVolumeMeasured:
    """Count distinct workouts with a normalized reading for each metric.

    Recorded zeros count. Missing values and unsupported units are excluded.
    A count of zero means the corresponding ``0.0`` is an empty sum.
    """

    duration_minutes: int
    distance_meters: int
    energy_kj: int


@dataclass(frozen=True)
class TrainingVolumeBucket:
    """Aggregated training facts for one time bucket."""

    bucket: str
    sessions: int
    duration_minutes: float
    distance_meters: float
    energy_kj: float
    measured: TrainingVolumeMeasured


@dataclass(frozen=True)
class TrainingVolumeActivity:
    """Aggregated training facts for one activity type."""

    activity_type: str
    sessions: int
    duration_minutes: float
    distance_meters: float
    energy_kj: float
    measured: TrainingVolumeMeasured


@dataclass(slots=True)
class _TrainingVolumeAccumulator:
    """Mutable per-group accumulator for :func:`get_training_volume`."""

    sessions: int = 0
    duration_minutes: float = 0.0
    distance_meters: float = 0.0
    energy_kj: float = 0.0
    measured_duration_minutes: int = 0
    measured_distance_meters: int = 0
    measured_energy_kj: int = 0

    def add(
        self,
        duration_minutes: float | None,
        distance_meters: float | None,
        energy_kj: float | None,
    ) -> None:
        self.sessions += 1
        if duration_minutes is not None:
            self.duration_minutes += duration_minutes
            self.measured_duration_minutes += 1
        if distance_meters is not None:
            self.distance_meters += distance_meters
            self.measured_distance_meters += 1
        if energy_kj is not None:
            self.energy_kj += energy_kj
            self.measured_energy_kj += 1

    def to_measured(self) -> TrainingVolumeMeasured:
        return TrainingVolumeMeasured(
            duration_minutes=self.measured_duration_minutes,
            distance_meters=self.measured_distance_meters,
            energy_kj=self.measured_energy_kj,
        )


@dataclass(frozen=True)
class TrainingVolumeResult:
    """Complete training-volume result before API serialization."""

    granularity: Literal["week", "month"]
    totals: TrainingVolumeBucket
    series: tuple[TrainingVolumeBucket, ...]
    by_activity: tuple[TrainingVolumeActivity, ...]


# ---------------------------------------------------------------------------
# Private aliases for backward compat within this module
# ---------------------------------------------------------------------------

_utc_bounds = utc_bounds
_utc_day_start = utc_day_start
_utc_day_end = utc_day_end
_to_local_dt = to_local_dt


# ---------------------------------------------------------------------------
# Public query functions
# ---------------------------------------------------------------------------


def get_last_workout(
    conn: duckdb.DuckDBPyConnection,
    activity_type: str | None = None,
    min_duration_minutes: float | None = None,
    start: date | None = None,
    end: date | None = None,
    tz: str = DEFAULT_TZ,
) -> WorkoutCardData | None:
    """Fetch the most recent workout in an optional activity/date scope.

    Args:
        conn: Open DuckDB connection.
        activity_type: Optional activity type string as stored in the DB.
        min_duration_minutes: Optional lower duration threshold for a qualifying workout.
        start: Optional first local day of the inclusive date window.
        end: Optional last local day of the inclusive date window.
        tz: IANA timezone for converting the UTC start_date to local time.

    Returns:
        A :class:`WorkoutCardData` for the most recent matching workout, or
        ``None`` if no qualifying workout exists.
    """
    utc_start = _utc_day_start(start, tz) if start is not None else None
    utc_end = _utc_day_end(end, tz) if end is not None else None
    row = conn.execute(
        _SQL_LAST_WORKOUT,
        [
            activity_type,
            activity_type,
            min_duration_minutes,
            min_duration_minutes,
            utc_start,
            utc_start,
            utc_end,
            utc_end,
        ],
    ).fetchone()
    if row is None:
        return None

    (
        workout_id,
        act_type,
        start_date_utc,
        duration,
        duration_unit,
        source_name,
        avg_hr_raw,
        max_hr_raw,
        distance_m,
        energy_kj,
        elevation_m,
    ) = row

    local_dt = _to_local_dt(start_date_utc, tz)
    duration_minutes = minutes_from_duration(duration, duration_unit)
    avg_heart_rate = round(avg_hr_raw) if avg_hr_raw is not None else None
    max_heart_rate = round(max_hr_raw) if max_hr_raw is not None else None
    fingerprint = workout_fingerprint(act_type, start_date_utc, duration, source_name)

    return WorkoutCardData(
        activity_type=display_activity_type(act_type),
        date=local_dt,
        duration_minutes=duration_minutes,
        avg_heart_rate=avg_heart_rate,
        max_heart_rate=max_heart_rate,
        distance_meters=distance_m,
        distance_unit="m",
        energy_burned_kj=energy_kj,
        elevation_ascent_meters=elevation_m,
        gps_route=None,
        workout_id=workout_id,
        workout_fingerprint=fingerprint,
    )


def workout_fingerprint(
    activity_type: str, start_date: datetime, duration: float | None, source_name: str
) -> str:
    """Identify a workout by its raw fields, before converting its duration for display."""
    raw = "|".join((activity_type, start_date.isoformat(), str(duration or ""), source_name))
    return hashlib.sha256(raw.encode()).hexdigest()[:16]


def _saved_archive_routes_sql(conn: duckdb.DuckDBPyConnection) -> str | None:
    """Return the validation query for an unshadowed current_schema().archive_routes.

    Tables without a part column predate recorded parts. A part column of any other
    type cannot be validated, so no route in that table is signaled.
    """
    flags = [bool(row[0]) for row in conn.execute(_SQL_ARCHIVE_ROUTES_TABLE_SCOPE).fetchall()]
    if not flags or any(flags):
        return None
    try:
        table = conn.table("archive_routes")
    except duckdb.CatalogException:
        return None
    columns = {
        name.lower(): str(dtype) for name, dtype in zip(table.columns, table.types, strict=True)
    }
    if not (
        columns.get("workout_id") in _ARCHIVE_ROUTE_ID_TYPES
        and columns.get("state") == "VARCHAR"
        and columns.get("coords") == "DOUBLE[2][]"
        and columns.get("elevations_m") == "DOUBLE[]"
    ):
        return None
    parts = columns.get("segment_starts")
    if parts is None:
        return _SQL_SAVED_ARCHIVE_ROUTE_IDS.format(parts="")
    if parts == "INTEGER[]":
        return _SQL_SAVED_ARCHIVE_ROUTE_IDS.format(parts=_SQL_SAVED_ROUTE_PARTS)
    return None


def get_saved_archive_route_workout_ids(
    conn: duckdb.DuckDBPyConnection,
    workout_ids: Sequence[int],
) -> frozenset[int]:
    """Return the subset of ``workout_ids`` with a single valid saved archive route."""
    sql = _saved_archive_routes_sql(conn) if workout_ids else None
    if sql is None:
        return frozenset()
    id_csv = ",".join(str(int(wid)) for wid in dict.fromkeys(workout_ids))
    rows = conn.execute(sql, [id_csv]).fetchall()
    return frozenset(int(row[0]) for row in rows)


def get_workout_collection(
    conn: duckdb.DuckDBPyConnection,
    start: date | None,
    end: date | None,
    activity_type: str | None,
    source: str | None,
    cursor_date: datetime | None,
    cursor_id: int | None,
    limit: int,
    tz: str = DEFAULT_TZ,
) -> list[tuple[Any, ...]]:
    """Return deterministic local workout rows for a cursor-paged library."""
    if (start is None) != (end is None):
        raise ValueError("start and end must both be provided or both be omitted")
    utc_start, utc_end = (
        _utc_bounds(start, end, tz) if start is not None and end is not None else (None, None)
    )
    return conn.execute(
        _SQL_WORKOUT_COLLECTION,
        [
            utc_start,
            utc_start,
            utc_end,
            utc_end,
            activity_type,
            activity_type,
            source,
            source,
            cursor_date,
            cursor_date,
            cursor_id,
            limit,
        ],
    ).fetchall()


def get_recent_workouts(
    conn: duckdb.DuckDBPyConnection,
    activity_type: str | None = None,
    n: int = 5,
    start: date | None = None,
    end: date | None = None,
) -> RecentWorkoutsData | None:
    """Fetch up to ``n`` most recent workouts in descending ``(start_date, id)`` order."""
    if type(n) is not int or not 1 <= n <= 20:
        raise ValueError("n must be an integer between 1 and 20")
    validate_date_pair(start, end)

    rows = get_workout_collection(
        conn, start, end, activity_type, source=None, cursor_date=None, cursor_id=None, limit=n + 1
    )
    if not rows:
        return None

    workouts = [
        RecentWorkoutItem(
            workout_id=wid,
            workout_fingerprint=workout_fingerprint(act, start_utc, dur, src),
            activity_type=display_activity_type(act) if act.strip() else "Workout",
            date=_to_local_dt(start_utc, DEFAULT_TZ),
            duration_minutes=minutes_from_duration(dur, dur_unit),
            distance_meters=dist_m,
            energy_burned_kj=energy_kj,
            avg_heart_rate=round(avg_hr) if avg_hr is not None else None,
        )
        for wid, act, start_utc, dur, dur_unit, src, avg_hr, dist_m, energy_kj in rows[:n]
    ]
    title = (
        "Recent workouts"
        if activity_type is None
        else f"Recent {display_activity_type(activity_type).lower()} workouts"
    )
    return RecentWorkoutsData(
        title=title,
        limit=n,
        has_more=len(rows) > n,
        start_date=start,
        end_date=end,
        workouts=workouts,
    )


def get_workout_filters(
    conn: duckdb.DuckDBPyConnection,
    start: date,
    end: date,
    activity_type: str | None = None,
    source: str | None = None,
    tz: str = DEFAULT_TZ,
) -> WorkoutFilters:
    """Count sessions before paging, even when a name cannot be offered as a filter."""
    utc_start, utc_end = _utc_bounds(start, end, tz)
    rows = conn.execute(
        _SQL_WORKOUT_FILTERS,
        {
            "utc_start": utc_start,
            "utc_end": utc_end,
            "source": source,
            "activity": activity_type,
            # SQL prioritizes the selection. Reserve one more row to detect overflow.
            "fetch_limit": _WORKOUT_FILTER_OPTION_LIMIT + 2,
        },
    ).fetchall()
    total = all_activities = 0
    counts: dict[str, int] = {}
    source_names: list[str] = []
    for kind, name, sessions, source_sessions in rows:
        if kind == "totals":
            total, all_activities = sessions, source_sessions
        elif kind == "activity":
            counts[name] = sessions
        else:
            source_names.append(name)

    def options(names: list[str], selected: str | None) -> list[str]:
        # Restore name order and keep an existing selection beyond the normal cap.
        names.sort()
        return [
            name
            for index, name in enumerate(names)
            if index < _WORKOUT_FILTER_OPTION_LIMIT or name == selected
        ]

    activities = options(list(counts), activity_type)
    sources = options(source_names, source)
    return WorkoutFilters(
        activity_counts={name: counts[name] for name in activities},
        sources=sources,
        total=total,
        all_activities=all_activities,
        truncated=len(activities) < len(counts) or len(sources) < len(source_names),
    )


def get_training_volume(
    conn: duckdb.DuckDBPyConnection,
    start: date,
    end: date,
    granularity: Literal["week", "month"] = "week",
    activity_type: str | None = None,
    source: str | None = None,
    tz: str = DEFAULT_TZ,
) -> TrainingVolumeResult:
    """Aggregate workout volume by time bucket and activity type.

    Duration is normalized to minutes and workout statistics are normalized to
    metres/kilojoules before aggregation.  Each workout contributes once to a
    bucket, while distance and energy are sourced from their per-workout
    aggregate subqueries.

    Count normalized readings before rounding so a recorded zero remains
    distinguishable from an empty sum in every group.
    """
    utc_start, utc_end = _utc_bounds(start, end, tz)
    rows = conn.execute(
        _SQL_TRAINING_VOLUME,
        [utc_start, utc_end, activity_type, activity_type, source, source],
    ).fetchall()

    bucket_values: defaultdict[str, _TrainingVolumeAccumulator] = defaultdict(
        _TrainingVolumeAccumulator
    )
    activity_values: defaultdict[str, _TrainingVolumeAccumulator] = defaultdict(
        _TrainingVolumeAccumulator
    )
    for row in rows:
        act_type, start_date_utc, duration_min, distance_m, energy_kj = row
        local_date = to_local_dt(start_date_utc, tz).date()
        bucket = to_iso_week(local_date) if granularity == "week" else to_iso_month(local_date)
        duration = float(duration_min) if duration_min is not None else None
        distance = float(distance_m) if distance_m is not None else None
        energy = float(energy_kj) if energy_kj is not None else None
        bucket_values[bucket].add(duration, distance, energy)
        activity_values[str(act_type)].add(duration, distance, energy)

    series = tuple(
        TrainingVolumeBucket(
            bucket=label,
            sessions=acc.sessions,
            duration_minutes=round(acc.duration_minutes, 2),
            distance_meters=round(acc.distance_meters, 2),
            energy_kj=round(acc.energy_kj, 2),
            measured=acc.to_measured(),
        )
        for label, acc in sorted(bucket_values.items())
    )
    activities = tuple(
        TrainingVolumeActivity(
            activity_type=label,
            sessions=acc.sessions,
            duration_minutes=round(acc.duration_minutes, 2),
            distance_meters=round(acc.distance_meters, 2),
            energy_kj=round(acc.energy_kj, 2),
            measured=acc.to_measured(),
        )
        for label, acc in sorted(
            activity_values.items(), key=lambda item: (-item[1].sessions, item[0])
        )
    )
    totals = TrainingVolumeBucket(
        bucket="total",
        sessions=sum(item.sessions for item in series),
        duration_minutes=round(sum(item.duration_minutes for item in series), 2),
        distance_meters=round(sum(item.distance_meters for item in series), 2),
        energy_kj=round(sum(item.energy_kj for item in series), 2),
        measured=TrainingVolumeMeasured(
            duration_minutes=sum(item.measured.duration_minutes for item in series),
            distance_meters=sum(item.measured.distance_meters for item in series),
            energy_kj=sum(item.measured.energy_kj for item in series),
        ),
    )
    if not all(
        isfinite(value)
        for group in (totals, *series, *activities)
        for value in (group.duration_minutes, group.distance_meters, group.energy_kj)
    ):
        raise OverflowError("Training volume totals exceed finite numeric range")
    return TrainingVolumeResult(
        granularity=granularity,
        totals=totals,
        series=series,
        by_activity=activities,
    )


def get_top_workouts(
    conn: duckdb.DuckDBPyConnection,
    activity_type: str,
    metric: Literal["distance", "duration", "avg_hr", "energy"],
    n: int = 5,
    start: date | None = None,
    end: date | None = None,
    title: str | None = None,
    tz: str = DEFAULT_TZ,
) -> RankedListData:
    """Fetch the top N workouts of a given type ranked by a chosen metric.

    Args:
        conn: Open DuckDB connection.
        activity_type: Activity type string (e.g. ``"Running"``).
        metric: The ranking metric: ``"distance"``, ``"duration"``,
            ``"avg_hr"``, or ``"energy"``.
        n: Number of top rows to return.
        start: First local day of the filter window (inclusive). ``None``
            leaves the lower bound open.
        end: Last local day of the filter window (inclusive). ``None``
            leaves the upper bound open.
        title: Override the auto-generated chart title.
        tz: IANA timezone for start/end conversion and label formatting.

    Returns:
        A :class:`RankedListData` with up to ``n`` ranked rows.
    """
    if metric not in _SQL_TOP_WORKOUTS:
        raise ValueError(f"Unsupported ranking metric: {metric}")

    utc_start = _utc_day_start(start, tz) if start is not None else None
    utc_end = _utc_day_end(end, tz) if end is not None else None

    rows = conn.execute(
        _SQL_TOP_WORKOUTS[metric],
        [activity_type, utc_start, utc_start, utc_end, utc_end, n],
    ).fetchall()

    ranked_rows: list[RankedListRow] = []
    for row in rows:
        (
            workout_id,
            act_type,
            start_date_utc,
            raw_duration,
            source_name,
            primary_raw,
            secondary_raw,
        ) = row

        local_dt = _to_local_dt(start_date_utc, tz)
        local_date_str = local_dt.strftime("%Y-%m-%d")
        # The label is display-only, so it uses the shared activity vocabulary
        # rather than the raw Apple identifier stored in the database.
        label = f"{display_activity_type(act_type)} — {local_date_str}"

        if metric == "distance":
            primary_val: float = primary_raw / 1000.0
            primary_unit = "km"
            secondary_val: float | None = secondary_raw
            secondary_unit: str | None = "min"
        elif metric == "duration":
            primary_val = primary_raw
            primary_unit = "min"
            secondary_val = secondary_raw / 1000.0 if secondary_raw is not None else None
            secondary_unit = "km"
        elif metric == "avg_hr":
            primary_val = float(round(primary_raw))
            primary_unit = "bpm"
            secondary_val = secondary_raw
            secondary_unit = "min"
        else:  # energy
            primary_val = primary_raw
            primary_unit = "kJ"
            secondary_val = secondary_raw
            secondary_unit = "min"

        ranked_rows.append(
            RankedListRow(
                rank=len(ranked_rows) + 1,
                label=label,
                value=primary_val,
                unit=primary_unit,
                secondary_value=secondary_val,
                secondary_unit=secondary_unit,
                workout_id=workout_id,
                workout_fingerprint=workout_fingerprint(
                    act_type, start_date_utc, raw_duration, source_name
                ),
            )
        )

    auto_title = title or (
        f"Top {n} {display_activity_type(activity_type)} by {metric.replace('_', ' ').title()}"
    )
    return RankedListData(title=auto_title, rows=ranked_rows)


def _midnight_utc_pair(day: date, zone: ZoneInfo) -> tuple[datetime, datetime]:
    """Return ``(fold=0, fold=1)`` naive-UTC instants for local midnight on ``day``."""
    midnight = datetime.combine(day, time.min, zone)
    return (
        midnight.astimezone(UTC).replace(tzinfo=None),
        midnight.replace(fold=1).astimezone(UTC).replace(tzinfo=None),
    )


def _numeric_utc_bounds(start: date, end: date, zone: ZoneInfo) -> tuple[datetime, datetime, bool]:
    """Return ``(utc_start, utc_end, filter_local_date)`` for numeric queries.

    When local midnight on ``start`` or ``end + 1`` differs between ``fold=0``
    and ``fold=1`` (a rollback or forward jump straddling midnight), widens the
    half-open UTC scan to cover both folds so callers filter by local date first.
    """
    start_0, start_1 = _midnight_utc_pair(start, zone)
    end_0, end_1 = _midnight_utc_pair(end + _ONE_DAY, zone)
    return min(start_0, start_1), max(end_0, end_1), (start_0 != start_1 or end_0 != end_1)


def _utc_offset_segments(
    utc_start: datetime, utc_end: datetime, zone: ZoneInfo
) -> list[tuple[datetime, timedelta]] | None:
    """Return piecewise-constant ``(seg_start_utc, offset)`` for ``[utc_start, utc_end)``.

    Probe every UTC day, including the final partial day, and bisect changes to
    timestamp precision. This assumes IANA offsets do not change and return to
    their original value within 24 hours. Use DuckDB ICU for unbounded work.
    """
    if utc_start >= utc_end:
        return []
    if utc_end - utc_start > _MAX_OFFSET_SPAN:
        return None

    # fromutc requires its own tzinfo on the input, whose fields still denote UTC.
    fromutc = zone.fromutc
    prev = utc_start.replace(tzinfo=zone)
    last = (utc_end - timedelta.resolution).replace(tzinfo=zone)
    cur_offset = fromutc(prev).utcoffset()
    if cur_offset is None:
        return None
    segments: list[tuple[datetime, timedelta]] = [(utc_start, cur_offset)]

    while prev < last:
        probe = last if last - prev <= _ONE_DAY else prev + _ONE_DAY
        probe_offset = fromutc(probe).utcoffset()
        if probe_offset is None:
            return None
        if probe_offset != cur_offset:
            lo, hi = prev, probe
            while hi - lo > timedelta.resolution:
                mid = lo + (hi - lo) // 2
                mid_offset = fromutc(mid).utcoffset()
                if mid_offset is None:
                    return None
                if mid_offset == cur_offset:
                    lo = mid
                else:
                    hi = mid
            if fromutc(hi).utcoffset() != probe_offset:
                return None
            segments.append((hi.replace(tzinfo=None), probe_offset))
            if len(segments) > _MAX_OFFSET_SEGMENTS:
                return None
            cur_offset = probe_offset
        prev = probe

    return segments


type _NumericBucket = tuple[date, float, int, *tuple[float | None, ...]]


def _rescale_finite(value: float | None, shift: int) -> float | None:
    if value is None or not isfinite(value):
        return None
    try:
        rescaled = math.ldexp(value, shift)
    except OverflowError:
        return None
    return rescaled if isfinite(rescaled) else None


def _merge_rescaled_buckets(
    raw: Sequence[_NumericBucket],
    scaled: Sequence[_NumericBucket],
    shift: int,
) -> list[_NumericBucket]:
    scaled_by_bucket = {row[0]: row[1] for row in scaled}
    merged: list[_NumericBucket] = []
    for row in raw:
        val = row[1] if isfinite(row[1]) else _rescale_finite(scaled_by_bucket.get(row[0]), shift)
        if val is not None:
            merged.append((row[0], val, *row[2:]))
    return merged


def _numeric_statement(
    apple_types: Sequence[str],
    granularity: Literal["day", "week", "month"],
    start: date,
    end: date,
    tz: str,
    *,
    include_uniform_value: bool = False,
    scaled: bool = False,
    exact_sides: int = 0,
) -> tuple[str, list[object]] | None:
    """Return closed SQL with its leading parameters, or None if no instant is in range.

    Callers append the parameters of the final SELECT: the aggregation and scales, or the
    exact spans.
    """
    zone = ZoneInfo(tz)
    if start > end:
        return None
    utc_start, utc_end, filter_local_date = _numeric_utc_bounds(start, end, zone)
    segments = _utc_offset_segments(utc_start, utc_end, zone)
    params: list[object] = [granularity]
    if segments is None:
        params.append(tz)
    elif not segments:
        return None
    else:
        # Each CASE arm ends at the next segment's first UTC instant.
        for (_, offset), (cutoff, _) in pairwise(segments):
            params.extend((cutoff, offset))
        params.append(segments[-1][1])

    metric_kinds = tuple(
        _NUMERIC_RECORD_KIND_BY_TYPE.get(apple_type, "raw") for apple_type in apple_types
    )
    sql = _sql_numeric_buckets(
        len(segments or ()),
        metric_kinds,
        filter_local_date,
        include_uniform_value=include_uniform_value,
        scaled=scaled,
        exact_sides=exact_sides,
    )
    for apple_type in apple_types:
        params.extend((apple_type, utc_start, utc_end))
    if filter_local_date:
        params.extend((start, end))
    return sql, params


def _numeric_buckets(
    conn: duckdb.DuckDBPyConnection,
    apple_types: Sequence[str],
    granularity: Literal["day", "week", "month"],
    start: date,
    end: date,
    aggregation: Literal["avg", "sum"],
    tz: str,
    *,
    include_uniform_value: bool = False,
    scale_shift: int = 0,
) -> list[list[_NumericBucket]]:
    """Return each bucket, aggregate and count, optionally followed by its shared reading."""
    grouped: list[list[_NumericBucket]] = [[] for _ in apple_types]
    scaled = scale_shift > 0
    statement = _numeric_statement(
        apple_types,
        granularity,
        start,
        end,
        tz,
        include_uniform_value=include_uniform_value,
        scaled=scaled,
    )
    if statement is None:
        return grouped
    sql, params = statement
    params.append(aggregation)
    if scaled:
        scale = math.ldexp(1.0, -scale_shift)
        params.extend((scale, scale))
    rows = conn.execute(sql, params).fetchall()
    if len(apple_types) == 1:
        return [rows]
    for row in rows:
        grouped[row[0]].append(row[1:])
    return grouped


def get_trend(
    conn: duckdb.DuckDBPyConnection,
    metric_id: str,
    granularity: Literal["day", "week", "month"],
    start: date,
    end: date,
    aggregation: Literal["avg", "sum"] | None = None,
    tz: str = DEFAULT_TZ,
) -> TrendChartData:
    """Fetch a time-bucketed trend series for a health metric.

    Args:
        conn: Open DuckDB connection.
        metric_id: Apple Health metric identifier (e.g.
            ``"HKQuantityTypeIdentifierRestingHeartRate"``).
        granularity: Bucket size: ``"day"``, ``"week"``, or ``"month"``.
        start: First local day of the trend window (inclusive).
        end: Last local day of the trend window (inclusive).
        aggregation: How to aggregate values within a bucket. Defaults to the
            value from :data:`~app.db.aggregations.METRIC_AGGREGATION`, or
            ``"avg"`` for unknown metrics.
        tz: IANA timezone for UTC conversion and local-day bucketing.

    Returns:
        A :class:`TrendChartData` with one :class:`TrendPoint` per bucket.
    """
    agg = aggregation or METRIC_AGGREGATION.get(metric_id, "avg")
    (rows,) = _numeric_buckets(conn, [metric_id], granularity, start, end, agg, tz)
    if not all(isfinite(value) for _, value, _ in rows):
        shift = max(count for _, value, count in rows if not isfinite(value)).bit_length() + 2
        (scaled_rows,) = _numeric_buckets(
            conn, [metric_id], granularity, start, end, agg, tz, scale_shift=shift
        )
        rows = _merge_rescaled_buckets(rows, scaled_rows, shift)
    aggregated = {bucket_key(bucket, granularity): float(value) for bucket, value, _ in rows}

    # Fill all buckets, None for missing
    all_buckets = generate_buckets(start, end, granularity)
    series = [TrendPoint(bucket=b, value=aggregated.get(b)) for b in all_buckets]

    label, unit = METRIC_META.get(metric_id, (metric_id, ""))
    chart_title = f"{label} Trend"

    return TrendChartData(
        title=chart_title,
        metric_label=label,
        metric_unit=unit,
        granularity=granularity,
        series=series,
    )


def step_total_from_daily_trend(
    trend: TrendChartData, start: date, end: date
) -> StepTotalData | None:
    """Sum one daily step trend into a period total, or ``None`` when no day has data.

    The series must contain each requested day exactly once in order. A recorded
    zero is an observed day; a missing day adds nothing and is not estimated.
    Raise ``ValueError`` rather than return a partial or manufactured total.
    """
    requested_days = step_total_day_count(start, end)
    steps = METRIC_CATALOG["steps"]
    if trend.granularity != "day" or (trend.metric_label, trend.metric_unit) != (
        steps.label,
        steps.unit,
    ):
        raise ValueError("A step total needs the daily step series")
    if [point.bucket for point in trend.series] != generate_buckets(start, end, "day"):
        raise ValueError("Daily step buckets must cover each requested day once")
    measured: list[float] = []
    for point in trend.series:
        value = point.value
        if value is None:
            continue
        if type(value) is not float or not isfinite(value) or value < 0:
            raise ValueError("Daily step values must be finite and non-negative")
        measured.append(value)
    if not measured:
        return None
    try:
        total = fsum(measured) + 0.0  # + 0.0 turns a negative zero into zero.
    except OverflowError as exc:
        raise ValueError("Step total is not representable") from exc
    if not isfinite(total):
        raise ValueError("Step total is not representable")
    return StepTotalData(
        title="Step total",
        start_date=start,
        end_date=end,
        total_steps=total,
        observed_days=len(measured),
        requested_days=requested_days,
    )


def get_period_summary(
    conn: duckdb.DuckDBPyConnection,
    period_start: date,
    period_end: date,
    title: str | None = None,
    activity_type: str | None = None,
    tz: str = DEFAULT_TZ,
) -> PeriodSummaryData:
    """Build a summary of training metrics for a date range.

    Args:
        conn: Open DuckDB connection.
        period_start: First local day of the period (inclusive).
        period_end: Last local day of the period (inclusive).
        title: Override the auto-generated summary title.
        activity_type: Optional activity type filter.
        tz: IANA timezone for UTC bounds conversion.

    Returns:
        A :class:`PeriodSummaryData` with four metrics: sessions, distance,
        duration, and active energy.
    """
    utc_start, utc_end = _utc_bounds(period_start, period_end, tz)
    totals, measured = _period_stats(conn, utc_start, utc_end, activity_type)
    counts = _measured_sessions(measured, _is_partial(totals, measured))
    # Measured totals are None when no workout in the period has a valid reading.
    metrics = [
        PeriodMetric(
            label=label, value=_from_micros(total, micros), unit=unit, measured_sessions=count
        )
        for (label, _, unit, micros), total, count in zip(
            _PERIOD_METRICS, totals, counts, strict=True
        )
    ]

    return PeriodSummaryData(
        title=title or _period_label(period_start, period_end),
        period_start=period_start,
        period_end=period_end,
        metrics=metrics,
    )


def _period_label(start: date, end: date) -> str:
    """Return the shared human-readable period vocabulary used in comparisons."""
    if start.year == end.year and start.month == end.month:
        return start.strftime("%B %Y")
    return f"{start:%d %b %Y} to {end:%d %b %Y}"


def _period_stats(
    conn: duckdb.DuckDBPyConnection,
    utc_start: datetime,
    utc_end: datetime,
    activity_type: str | None,
) -> tuple[tuple[int | None, ...], tuple[int, ...]]:
    """Fetch exact aggregate training totals for a UTC-bounded period.

    Args:
        conn: Open DuckDB connection.
        utc_start: Start of window (UTC naive, inclusive).
        utc_end: End of window (UTC naive, exclusive).
        activity_type: Filter to a specific activity type when set; otherwise
            aggregates across all activities.

    Returns:
        The session count, then distance, duration and active energy totals as
        integer micrometres, microseconds and microjoules, in
        :data:`_PERIOD_METRICS` order. A total is ``None`` without valid readings.
        Second, the number of workouts summed into each of those three totals.
    """
    row = conn.execute(
        _SQL_PERIOD_STATS, [utc_start, utc_end, activity_type or None, activity_type or None]
    ).fetchone()
    if row is None:
        raise RuntimeError("Period aggregate returned no row")
    split = len(_PERIOD_METRICS)
    return row[:split], row[split:]


def _is_partial(totals: Sequence[int | None], measured: Sequence[int]) -> bool:
    """Return whether a total sums some, but not all, of the period's workouts."""
    sessions = totals[0] or 0
    return any(0 < count < sessions for count in measured)


def _measured_sessions(measured: Sequence[int], show: bool) -> tuple[int | None, ...]:
    """Return per-row measured counts in :data:`_PERIOD_METRICS` order, or none at all.

    Complete answers keep their earlier shape. Once any total is partial, every total
    carries its count so each side of an answer is qualified, even a complete one.
    """
    return (None, *measured) if show else (None,) * len(_PERIOD_METRICS)


def _from_micros(micros: int | None, micros_per_unit: int) -> float | None:
    """Convert exact micro-units to display units with one correctly rounded division."""
    return None if micros is None else micros / micros_per_unit


_UM_PER_MI = 1_609_344 * 1000  # 1 mi is exactly 1,609.344 m.


def miles_from_meters(meters: float) -> float | None:
    """Convert a recorded distance to miles with one correctly rounded division.

    As with period totals, the reading is first snapped to whole micrometres, so a
    decimal reading such as 402.336 m is exactly 0.25 mi, not a binary neighbour.
    A non-finite reading has no conversion.
    """
    if not isfinite(meters):
        return None
    micrometres = meters * _UM_PER_M
    if not isfinite(micrometres):  # Far too large to have fractional micrometres.
        return meters / (_UM_PER_MI / _UM_PER_M)
    return _from_micros(round(micrometres), _UM_PER_MI)


def get_comparison(
    conn: duckdb.DuckDBPyConnection,
    this_start: date,
    this_end: date,
    last_start: date,
    last_end: date,
    this_label: str,
    last_label: str,
    activity_type: str | None = None,
    title: str | None = None,
    tz: str = DEFAULT_TZ,
    metric_ids: Sequence[str] | None = None,
) -> ComparisonData:
    """Compare training metrics between two consecutive periods.

    Args:
        conn: Open DuckDB connection.
        this_start: First local day of the current period (inclusive).
        this_end: Last local day of the current period (inclusive).
        last_start: First local day of the prior period (inclusive).
        last_end: Last local day of the prior period (inclusive).
        this_label: Human-readable label for the current period.
        last_label: Human-readable label for the prior period.
        activity_type: When set, restricts comparison to this activity type.
        title: Override the auto-generated comparison title.
        metric_ids: Supported numeric metrics; omit to retain the workout comparison.
        tz: IANA timezone for UTC bounds conversion.

    Returns:
        A :class:`ComparisonData` with four :class:`ComparisonMetric` rows.
    """
    if metric_ids is not None:
        return _metric_comparison(
            conn, metric_ids, this_start, this_end, last_start, last_end, this_label, last_label, tz
        )
    this_utc_start, this_utc_end = _utc_bounds(this_start, this_end, tz)
    last_utc_start, last_utc_end = _utc_bounds(last_start, last_end, tz)

    this_totals, this_measured = _period_stats(conn, this_utc_start, this_utc_end, activity_type)
    last_totals, last_measured = _period_stats(conn, last_utc_start, last_utc_end, activity_type)
    # A partial total on either side qualifies both sides, including a complete one.
    show = _is_partial(this_totals, this_measured) or _is_partial(last_totals, last_measured)
    this_counts = _measured_sessions(this_measured, show)
    last_counts = _measured_sessions(last_measured, show)
    # Difference and compare exact totals; convert each value once afterwards.
    metrics = [
        ComparisonMetric(
            label=label,
            this_value=_from_micros(this, micros),
            last_value=_from_micros(last, micros),
            delta=_from_micros(None if this is None or last is None else this - last, micros),
            unit=unit,
            direction=compute_direction(this, last),
            this_measured_sessions=this_count,
            last_measured_sessions=last_count,
        )
        for (_, label, unit, micros), this, last, this_count, last_count in zip(
            _PERIOD_METRICS, this_totals, last_totals, this_counts, last_counts, strict=True
        )
    ]

    activity_label = "All Activities" if not activity_type else display_activity_type(activity_type)
    auto_title = title or f"{activity_label}: {this_label} vs {last_label}"

    return ComparisonData(
        title=auto_title,
        this_period_label=this_label,
        last_period_label=last_label,
        metrics=metrics,
    )


def get_fallback(
    question: str,
    text: str | None = None,
    table: list[FallbackTableRow] | None = None,
) -> FallbackData:
    """Build a fallback payload for questions the query layer cannot answer.

    Args:
        question: The original user question.
        text: Optional free-text answer.
        table: Optional key-value table of structured data.

    Returns:
        A :class:`FallbackData` payload.
    """
    return FallbackData(question=question, table=table, text=text)


_MAX_LOCAL_UTC_TS = (
    datetime.max.replace(tzinfo=ZoneInfo(DEFAULT_TZ)).astimezone(UTC).replace(tzinfo=None)
)
_SLEEP_TYPE = METRIC_CATALOG["sleep"].apple_types[0]
_SLEEP_SOURCE = "source_name != 'AutoSleep'"
_SLEEP_INTERVAL = "end_date >= start_date AND end_date <= ?"

_SLEEP_SELECT = f"""
SELECT start_date, end_date, text_value
FROM records
WHERE type = '{_SLEEP_TYPE}'
  AND {_SLEEP_SOURCE}
  AND start_date >= ? AND start_date < ?
"""

_SQL_SLEEP_TREND_ROWS = f"""
SELECT start_date, end_date
FROM ({_SLEEP_SELECT})
WHERE {_SLEEP_INTERVAL}
ORDER BY start_date
"""

_US_PER_HOUR = 3_600_000_000
_SLEEP_STAGE_BY_CODE: dict[int, Literal["core", "deep", "rem"]] = {
    1: "core",
    2: "deep",
    3: "rem",
}

# Stage 0 is asleep without a stage. For each union, a span contributes only the
# time beyond the furthest earlier end. DuckDB's GREATEST ignores a NULL first
# end. ROWS keeps ties separate so even coincident spans count only once.
_SQL_SLEEP_STAGE_SUMMARY = f"""
WITH labeled AS (
    SELECT
        epoch_us(start_date) AS start_us,
        epoch_us(end_date) AS end_us,
        CASE CAST(text_value AS VARCHAR) COLLATE "binary"
            WHEN 'HKCategoryValueSleepAnalysisAsleep' THEN 0
            WHEN 'Asleep' THEN 0
            WHEN 'HKCategoryValueSleepAnalysisAsleepUnspecified' THEN 0
            WHEN 'AsleepUnspecified' THEN 0
            WHEN 'HKCategoryValueSleepAnalysisAsleepCore' THEN 1
            WHEN 'AsleepCore' THEN 1
            WHEN 'HKCategoryValueSleepAnalysisAsleepDeep' THEN 2
            WHEN 'AsleepDeep' THEN 2
            WHEN 'HKCategoryValueSleepAnalysisAsleepREM' THEN 3
            WHEN 'AsleepREM' THEN 3
        END::TINYINT AS stage
    FROM ({_SLEEP_SELECT})
    WHERE {_SLEEP_INTERVAL}
),
spans AS (
    -- Only the longest span at each start can extend that stage's coverage.
    SELECT start_us, MAX(end_us) AS end_us, stage
    FROM labeled
    WHERE stage IS NOT NULL
    GROUP BY start_us, stage
),
contributions AS (
    SELECT
        stage,
        GREATEST(0, end_us - GREATEST(start_us, MAX(end_us) OVER earlier)) AS asleep_us,
        GREATEST(
            0,
            end_us - GREATEST(start_us, MAX(end_us) FILTER (WHERE stage != 0) OVER earlier)
        ) AS staged_us,
        GREATEST(0, end_us - GREATEST(start_us, MAX(end_us) OVER same_stage)) AS own_us
    FROM spans
    WINDOW
        earlier AS (ORDER BY start_us ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),
        same_stage AS (
            PARTITION BY stage ORDER BY start_us ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
        )
)
SELECT stage, SUM(asleep_us), SUM(staged_us), SUM(own_us)
FROM contributions
GROUP BY stage
"""


def _sleep_trend_values_utc(
    rows: Sequence[tuple[datetime, datetime]],
    granularity: Literal["day", "week", "month"],
) -> tuple[dict[str, float], dict[str, int]]:
    """Merge start-ordered intervals in each Singapore start bucket.

    Only bucket selection uses local time. Measuring and merging in UTC keeps
    elapsed durations correct even when the local clock jumps or repeats.
    Also returns how many distinct local dates the merged rows started on.
    """
    merged: defaultdict[str, list[tuple[datetime, datetime]]] = defaultdict(list)
    start_days: defaultdict[str, set[date]] = defaultdict(set)
    day_end = datetime.min
    spans: list[tuple[datetime, datetime]] = []
    for row in rows:
        start_dt, end_dt = row
        if start_dt >= day_end:
            # Skip gaps and retain overnight overlap within the same week or month.
            local_day = to_local_dt(start_dt, DEFAULT_TZ).date()
            day_end = utc_day_end(local_day, DEFAULT_TZ)
            key = bucket_key(local_day, granularity)
            spans = merged[key]
            start_days[key].add(local_day)
        if not spans or start_dt > spans[-1][1]:
            spans.append(row)
        elif end_dt > spans[-1][1]:
            spans[-1] = (spans[-1][0], end_dt)
    values = {
        key: sum((end - start).total_seconds() / 3600 for start, end in items)
        for key, items in merged.items()
    }
    return values, {key: len(days) for key, days in start_days.items()}


def get_sleep_trend(
    conn: duckdb.DuckDBPyConnection,
    start: date,
    end: date,
    granularity: Literal["day", "week", "month"],
) -> TrendChartData:
    """Measure all category-interval coverage using the dashboard start-bucket rules.

    Awake and InBed participate; this is not time asleep. Whole overnight
    intervals stay in their SGT start bucket. SQL deliberately excludes NULL
    sources, the exact AutoSleep source, reversed intervals, and non-finite or
    unrepresentable interval ends. Empty buckets remain null. Measured week and
    month points also count the local dates those same records started on.
    """
    if start > end:
        raise ValueError("sleep period start must not be after its end")
    utc_start, utc_end = utc_bounds(start, end, DEFAULT_TZ)
    rows = conn.execute(_SQL_SLEEP_TREND_ROWS, [utc_start, utc_end, _MAX_LOCAL_UTC_TS]).fetchall()
    labels = generate_buckets(start, end, granularity)
    values, start_days = _sleep_trend_values_utc(rows, granularity)
    if granularity == "day":
        start_days = {}  # A measured day bucket is always its own single start date.
    return TrendChartData(
        title="Sleep interval coverage",
        metric_label="Sleep",
        metric_unit="hours",
        granularity=granularity,
        series=[
            TrendPoint(bucket=b, value=values.get(b), record_start_days=start_days.get(b))
            for b in labels
        ],
    )


@dataclass(frozen=True)
class SleepStagesResult:
    """Measured asleep union and overlap-checked stage breakdown."""

    total_asleep_hours: float | None = None
    stages_hours: dict[str, float] = field(default_factory=dict)
    has_stage_overlap: bool = False


def _hours_2dp(duration_us: int) -> float:
    """Convert exact integer microseconds to hours rounded to two decimal places."""
    return round(duration_us / _US_PER_HOUR, 2)


def get_sleep_stages_summary(
    conn: duckdb.DuckDBPyConnection,
    start: date,
    end: date,
) -> SleepStagesResult:
    """Measure whole-window asleep duration and non-overlapping stage durations.

    Uses the Singapore start-date window without clipping overnight intervals,
    excludes AutoSleep and NULL sources, rejects reversed/non-finite/unrepresentable
    ends in SQL, and accepts only exact Apple Health or short Asleep* labels.
    Same-stage overlaps union once; any positive overlap across different
    recognized stages hides the entire stage breakdown while preserving the
    independent whole-window asleep union.
    """
    if start > end:
        raise ValueError("sleep period start must not be after its end")
    utc_start, utc_end = utc_bounds(start, end, DEFAULT_TZ)
    try:
        rows = conn.execute(
            _SQL_SLEEP_STAGE_SUMMARY,
            [utc_start, utc_end, _MAX_LOCAL_UTC_TS],
        ).fetchall()
    except duckdb.BinderException:
        if "text_value" in conn.table("records").columns:
            raise
        return SleepStagesResult()

    if not rows:
        return SleepStagesResult()

    total_asleep_us = 0
    staged_union_us = 0
    stage_durations_us: dict[int, int] = {}
    for stage_code, asleep_us, staged_us, own_us in rows:
        total_asleep_us += asleep_us
        if stage_code != 0:
            staged_union_us += staged_us
            stage_durations_us[stage_code] = own_us

    # Compare exact unions before rounding. Unstaged sleep must not mask a conflict.
    has_stage_overlap = sum(stage_durations_us.values()) > staged_union_us
    stages_hours = (
        {}
        if has_stage_overlap
        else {
            stage_name: _hours_2dp(stage_durations_us[code])
            for code, stage_name in _SLEEP_STAGE_BY_CODE.items()
            if code in stage_durations_us
        }
    )
    return SleepStagesResult(
        total_asleep_hours=_hours_2dp(total_asleep_us),
        stages_hours=stages_hours,
        has_stage_overlap=has_stage_overlap,
    )


@dataclass(frozen=True)
class _MetricPeriod:
    mean: float | None
    observed_days: int
    constant: float | None

    @property
    def is_mixed(self) -> bool:
        return self.observed_days > 0 and self.constant is None


def _summarize_daily_metric(metric_id: str, daily: Sequence[_NumericBucket]) -> _MetricPeriod:
    if not daily:
        return _MetricPeriod(None, 0, None)
    # Even fsum([48.1] * 13) / 13 is one float above 48.1. Preserve exact
    # constants so an actual change to the adjacent float remains visible.
    by_day = metric_id == "steps"
    if by_day:
        values = (day[1] for day in daily)  # Steps are averaged over observed days.
    else:
        # For observation means a NULL marks a day with different readings.
        values = (day[3] if len(day) == 4 else None for day in daily)
    first = next(values)
    constant = first if first is not None and all(v == first for v in values) else None
    divisor = len(daily) if by_day else sum(day[2] for day in daily)
    try:
        mean = fsum(day[1] for day in daily) / divisor
    except OverflowError:
        mean = float(
            sum((fractions.Fraction(day[1]) for day in daily), fractions.Fraction(0)) / divisor
        )
    # Normalize -0.0 from a lone signed zero reading to +0.0 at aggregate return.
    return _MetricPeriod(
        mean + 0.0,
        len(daily),
        None if constant is None else constant + 0.0,
    )


def _summarize_overflow_period(
    conn: duckdb.DuckDBPyConnection,
    metric_ids: Sequence[str],
    apple_types: Sequence[str],
    grouped: Sequence[Sequence[_NumericBucket]],
    start: date,
    end: date,
    tz: str,
) -> list[_MetricPeriod]:
    """Retry only overflowed metrics with power-of-2 scaling and summarize each."""
    overflow_idxs = [
        idx for idx, daily in enumerate(grouped) if any(not isfinite(day[1]) for day in daily)
    ]
    shift = max(sum(day[2] for day in grouped[idx]) for idx in overflow_idxs).bit_length() + 2
    retried = _numeric_buckets(
        conn,
        [apple_types[idx] for idx in overflow_idxs],
        "day",
        start,
        end,
        "sum",
        tz,
        include_uniform_value=any(metric_ids[idx] != "steps" for idx in overflow_idxs),
        scale_shift=shift,
    )
    scaled_by_idx = dict(zip(overflow_idxs, retried, strict=True))
    results: list[_MetricPeriod] = []
    for idx, (metric_id, daily) in enumerate(zip(metric_ids, grouped, strict=True)):
        scaled_daily = scaled_by_idx.get(idx)
        if scaled_daily is None:
            results.append(_summarize_daily_metric(metric_id, daily))
            continue
        if metric_id == "steps":
            repaired = _merge_rescaled_buckets(daily, scaled_daily, shift)
            results.append(_summarize_daily_metric(metric_id, repaired))
            continue
        period = _summarize_daily_metric(metric_id, scaled_daily)
        mean = _rescale_finite(period.mean, shift)
        if mean is None:
            mean = period.constant
        results.append(
            _MetricPeriod(mean, period.observed_days if mean is not None else 0, period.constant)
        )
    return results


def _metric_period_values(
    conn: duckdb.DuckDBPyConnection,
    metric_ids: Sequence[str],
    start: date,
    end: date,
    tz: str,
) -> list[_MetricPeriod]:
    """Summarize each distinct metric in request order."""
    apple_types = [METRIC_CATALOG[metric_id].apple_types[0] for metric_id in metric_ids]
    grouped = _numeric_buckets(
        conn,
        apple_types,
        "day",
        start,
        end,
        "sum",
        tz,
        include_uniform_value=any(metric_id != "steps" for metric_id in metric_ids),
    )
    if not all(isfinite(day[1]) for daily in grouped for day in daily):
        return _summarize_overflow_period(conn, metric_ids, apple_types, grouped, start, end, tz)
    return [
        _summarize_daily_metric(metric_id, daily)
        for metric_id, daily in zip(metric_ids, grouped, strict=True)
    ]


class UnreliableMeasurementsError(ValueError):
    """Usable readings exist, but their arithmetic cannot support a measured average."""


def get_metric_average(
    conn: duckdb.DuckDBPyConnection,
    metric_id: AverageMetricId,
    start: date,
    end: date,
    tz: str = DEFAULT_TZ,
) -> MetricAverageData | None:
    """Average one metric over an inclusive local period, or return ``None`` without data.

    One daily query reads the counted rows, so a day without one is missing, never 0.
    Steps average daily sums over the days with usable step readings. Resting HR and HRV
    average every reading equally, and a day sum too large to represent is added again at
    a power-of-two scale, as metric comparisons do. A step total too large to represent,
    or a positive mean that would round to 0, raises :class:`UnreliableMeasurementsError`
    rather than return a misleading mean.
    """
    requested_days = metric_average_day_count(start, end)
    steps = metric_id == "steps"
    apple_type = METRIC_CATALOG[metric_id].apple_types[0]
    (rows,) = _numeric_buckets(
        conn, [apple_type], "day", start, end, "sum", tz, include_uniform_value=not steps
    )
    if not rows:
        return None
    if not steps:
        if all(isfinite(row[1]) for row in rows):
            period = _summarize_daily_metric(metric_id, rows)
        else:
            (period,) = _summarize_overflow_period(
                conn, [metric_id], [apple_type], [rows], start, end, tz
            )
        mean = period.constant if period.constant is not None else period.mean
        if mean is None or not isfinite(mean) or (mean == 0 and any(row[1] > 0 for row in rows)):
            raise UnreliableMeasurementsError("readings cannot support an average")
        return MetricAverageData(
            metric_id=metric_id,
            start_date=start,
            end_date=end,
            mean=mean,
            value_basis="observation_mean",
            observed_days=len(rows),
            requested_days=requested_days,
            measurement_count=sum(row[2] for row in rows),
        )
    try:
        total = fsum(row[1] for row in rows) + 0.0
    except OverflowError as exc:
        raise UnreliableMeasurementsError("step total is not representable") from exc
    mean = total / len(rows)
    if not isfinite(total) or (mean == 0 and total > 0):
        raise UnreliableMeasurementsError("step total is not representable")
    return MetricAverageData(
        metric_id="steps",
        start_date=start,
        end_date=end,
        mean=mean,
        value_basis="observed_day_mean",
        observed_days=len(rows),
        requested_days=requested_days,
        total_steps=total,
        zero_days=sum(1 for row in rows if row[1] == 0),
    )


# Exact totals of one metric in one span: whole units, 2^-60 units, readings, readings
# with an exact split, and observed days. The sums are NULL without a counted reading.
type _ExactTotals = tuple[int | None, int | None, int | None, int | None, int]
_NO_EXACT_TOTALS: _ExactTotals = (None, None, None, None, 0)


def _exact_totals(
    conn: duckdb.DuckDBPyConnection,
    apple_types: Sequence[str],
    spans: Sequence[tuple[date, date]],
    tz: str,
) -> dict[tuple[int, int], _ExactTotals]:
    """Return exact day totals by metric and span index from one scan of the spans' union."""
    keys = [(metric, side) for metric in range(len(apple_types)) for side in range(len(spans))]
    start, end = min(lo for lo, _ in spans), max(hi for _, hi in spans)
    statement = _numeric_statement(apple_types, "day", start, end, tz, exact_sides=len(spans))
    if statement is None:  # No instant falls on these local dates.
        return dict.fromkeys(keys, _NO_EXACT_TOTALS)
    sql, params = statement
    params.extend(day for span in spans for day in span)
    rows = conn.execute(sql, params).fetchall()
    if len(rows) != len(keys):
        raise RuntimeError("Exact totals must cover every metric and span")
    totals: dict[tuple[int, int], _ExactTotals] = {}
    for row in rows:
        metric, side = (row[0], row[1]) if len(apple_types) > 1 else (0, row[0])
        whole_sum, unit_sum, readings, exact_readings, days = row[-5:]
        totals[metric, side] = (whole_sum, unit_sum, readings, exact_readings, days)
    # The SQL returns one row for every metric and span, so a missing or duplicate row
    # is a broken contract, never a span without readings.
    if sorted(totals) != keys:
        raise RuntimeError("Exact totals must cover every metric and span")
    return totals


def _exact_period_mean(metric_id: str, totals: _ExactTotals) -> _MetricPeriod | None:
    """Round one period's exact mean once, or return None if a reading has no exact split."""
    whole_sum, unit_sum, readings, exact_readings, days = totals
    if readings != exact_readings:
        return None
    if whole_sum is None or unit_sum is None or readings is None:  # No counted reading.
        return _MetricPeriod(None, 0, None)
    divisor = days if metric_id == "steps" else readings
    total = (whole_sum << _EXACT_FRACTION_BITS) + unit_sum
    # Integer true division rounds once. Without a constant the mean is compared as is.
    return _MetricPeriod(total / (divisor << _EXACT_FRACTION_BITS), days, None)


def _exact_period_values(
    conn: duckdb.DuckDBPyConnection,
    metric_ids: Sequence[str],
    spans: Sequence[tuple[date, date]],
    tz: str,
) -> list[list[_MetricPeriod | None]]:
    """Summarize each span's metrics from one scan, None where a split is missing."""
    apple_types = [METRIC_CATALOG[metric_id].apple_types[0] for metric_id in metric_ids]
    totals = _exact_totals(conn, apple_types, spans, tz)
    return [
        [
            _exact_period_mean(metric_id, totals[metric, side])
            for metric, metric_id in enumerate(metric_ids)
        ]
        for side in range(len(spans))
    ]


def _with_legacy_periods(
    conn: duckdb.DuckDBPyConnection,
    metric_ids: Sequence[str],
    exact: Sequence[_MetricPeriod | None],
    legacy_ids: Sequence[str],
    span: tuple[date, date],
    tz: str,
) -> list[_MetricPeriod]:
    """Use compensated summaries for metrics that lack an exact split on either side."""
    legacy: list[_MetricPeriod] = (
        _metric_period_values(conn, legacy_ids, *span, tz) if legacy_ids else []
    )
    by_id = dict(zip(legacy_ids, legacy, strict=True))
    return [
        period if period is not None and metric_id not in by_id else by_id[metric_id]
        for metric_id, period in zip(metric_ids, exact, strict=True)
    ]


def _metric_comparison(
    conn: duckdb.DuckDBPyConnection,
    metric_ids: Sequence[str],
    this_start: date,
    this_end: date,
    last_start: date,
    last_end: date,
    this_label: str,
    last_label: str,
    tz: str,
) -> ComparisonData:
    if not metric_ids or set(metric_ids) - {"steps", "resting_hr", "hrv"}:
        raise ValueError("Only steps, resting_hr and hrv comparisons are supported")
    if this_start > this_end or last_start > last_end:
        raise ValueError("comparison period start must not be after its end")
    unique_ids = list(dict.fromkeys(metric_ids))
    this_span, last_span = (this_start, this_end), (last_start, last_end)
    this_requested_days = (this_end - this_start).days + 1
    last_requested_days = (last_end - last_start).days + 1
    # Touching or overlapping periods share one scan of their union. Periods with days
    # between them keep a scan each, so those days are never read.
    union_days = (max(this_end, last_end) - min(this_start, last_start)).days + 1
    if union_days <= this_requested_days + last_requested_days:
        this_exact, last_exact = _exact_period_values(conn, unique_ids, (this_span, last_span), tz)
    else:
        (this_exact,) = _exact_period_values(conn, unique_ids, (this_span,), tz)
        (last_exact,) = _exact_period_values(conn, unique_ids, (last_span,), tz)
    # A metric that some side cannot split exactly (an extreme or tiny reading) keeps the
    # compensated summaries on both sides, so their symmetric tie rule still applies.
    legacy_ids = [
        metric_id
        for metric_id, this, last in zip(unique_ids, this_exact, last_exact, strict=True)
        if this is None or last is None
    ]
    current_values = _with_legacy_periods(conn, unique_ids, this_exact, legacy_ids, this_span, tz)
    prior_values = _with_legacy_periods(conn, unique_ids, last_exact, legacy_ids, last_span, tz)
    metrics: list[ComparisonMetric] = []
    for metric_id, this, last in zip(unique_ids, current_values, prior_values, strict=True):
        # Exact periods carry no constant, so their means are compared as they are.
        # Correct compensated summaries on both sides together. Correcting just one could
        # break a tie against a mixed period with the same mean and the same rounding error.
        if this.is_mixed or last.is_mixed:
            current, prior = this.mean, last.mean
        else:
            current, prior = this.constant, last.constant
        definition = METRIC_CATALOG[metric_id]
        raw_delta = compute_delta(current, prior)
        metrics.append(
            ComparisonMetric(
                label="Steps per observed day" if metric_id == "steps" else definition.label,
                this_value=current,
                last_value=prior,
                delta=raw_delta if raw_delta is not None and isfinite(raw_delta) else None,
                unit="steps/day" if metric_id == "steps" else definition.unit,
                direction=compute_direction(current, prior),
                this_observed_days=this.observed_days,
                this_requested_days=this_requested_days,
                last_observed_days=last.observed_days,
                last_requested_days=last_requested_days,
                value_basis="observed_day_mean" if metric_id == "steps" else "observation_mean",
                direction_tone="neutral",
            )
        )
    return ComparisonData(
        title="Measured metric comparison",
        this_period_label=this_label,
        last_period_label=last_label,
        metrics=metrics,
    )


_CHAT_TREND_BY_TYPE = {
    METRIC_CATALOG[key].apple_types[0]: key
    for key in ("steps", "sleep", "resting_hr", "hrv", "active_energy")
}

_CAPABILITIES_NUMERIC_OK_EXPR = f"""CASE type
    WHEN '{_STEPS_TYPE}' THEN isfinite({_NUMERIC_RECORD_SQL["steps"]})
    WHEN '{_RESTING_HR_TYPE}' THEN isfinite({_NUMERIC_RECORD_SQL["resting_hr"]})
    WHEN '{_HRV_TYPE}' THEN isfinite({_NUMERIC_RECORD_SQL["hrv"]})
    WHEN '{_ACTIVE_ENERGY_TYPE}' THEN isfinite({_NUMERIC_RECORD_SQL["active_energy"]})
    ELSE value IS NOT NULL
END"""


# Keep raw row/text counts, scope finite validated numeric counts to the four
# typed numeric record types, and preserve raw numeric counts and coverage rules
# for sleep and all unrelated record types.
def _capabilities_record_health_sql(*, text_values_available: bool, scoped: bool) -> str:
    """Return one-scan record-health SQL for global or UTC-windowed capabilities."""
    text_col = "text_value" if text_values_available else "NULL"
    if scoped:
        return f"""
SELECT type, COUNT(*) AS row_count,
    COUNT(*) FILTER (WHERE {_CAPABILITIES_NUMERIC_OK_EXPR}) AS numeric_count,
    COUNT({text_col}) AS text_count
FROM records
WHERE start_date >= ? AND start_date < ?
GROUP BY type
"""
    sleep_eligible = f"{_SLEEP_SOURCE} AND {_SLEEP_INTERVAL}" if text_values_available else "FALSE"
    return f"""
WITH samples AS (
    SELECT type, {text_col} AS text_value, start_date, end_date, source_name, value,
           {_CAPABILITIES_NUMERIC_OK_EXPR} AS numeric_ok
    FROM records
), dated AS (
    SELECT type, text_value, numeric_ok,
        CASE WHEN start_date >= ? AND start_date < ?
            AND IF(type = '{_SLEEP_TYPE}', {sleep_eligible}, numeric_ok AND isfinite(value))
            THEN start_date END AS usable_start
    FROM samples
)
SELECT type, COUNT(*) AS row_count,
    COUNT(*) FILTER (WHERE numeric_ok) AS numeric_count,
    COUNT(text_value) AS text_count,
    MIN(usable_start) AS first_start, MAX(usable_start) AS last_start
FROM dated
GROUP BY type
"""


_SQL_CAPABILITIES_RECORD_HEALTH = _capabilities_record_health_sql(
    text_values_available=True, scoped=False
)
_SQL_CAPABILITIES_RECORD_HEALTH_LEGACY = _capabilities_record_health_sql(
    text_values_available=False, scoped=False
)
# Shared with dashboard scoped capabilities so global and windowed checks match.
SQL_CAPABILITIES_RECORD_HEALTH_IN_WINDOW = _capabilities_record_health_sql(
    text_values_available=True, scoped=True
)
SQL_CAPABILITIES_RECORD_HEALTH_IN_WINDOW_LEGACY = _capabilities_record_health_sql(
    text_values_available=False, scoped=True
)

_SQL_CAPABILITIES_WORKOUTS = """
SELECT COUNT(*) FROM workouts
"""

# Stored rows stay counted as before; usable days (SQL_ACTIVITY_SUMMARY_DAY_KEY,
# defined with the coverage readings in data_profile) are counted beside them.
_SQL_CAPABILITIES_ACTIVITY_SUMMARIES = f"""
SELECT COUNT(*), COUNT(*) FILTER (WHERE {SQL_ACTIVITY_SUMMARY_DAY_KEY})
FROM activity_summaries
"""
# Shared with dashboard scoped capabilities so global and windowed checks match.
SQL_CAPABILITIES_ACTIVITY_SUMMARIES_IN_WINDOW = (
    _SQL_CAPABILITIES_ACTIVITY_SUMMARIES + "WHERE date_components >= ? AND date_components <= ?\n"
)


@dataclass(frozen=True)
class CapabilitiesGlobal:
    """Process-cached global capability facts for one dataset+schema variant.

    ``counts`` holds stored rows per non-record source. ``usable_counts`` holds
    the rows of each source a metric can read: activity summaries with a valid
    calendar-day key, and every stored workout.
    """

    record_health: dict[str, dict[str, int]]
    counts: dict[str, int]
    metric_coverage: dict[str, dict[str, str]] = field(default_factory=dict)
    usable_counts: dict[str, int] = field(default_factory=dict)


def get_global_capabilities(
    conn: duckdb.DuckDBPyConnection, text_values_available: bool
) -> CapabilitiesGlobal:
    """Count usable values by type without exposing measurements or source identities."""
    record_health: dict[str, dict[str, int]] = {}
    metric_coverage: dict[str, dict[str, str]] = {}
    sql = _SQL_CAPABILITIES_RECORD_HEALTH_LEGACY
    params = [QUERYABLE_UTC_START, QUERYABLE_UTC_END]
    if text_values_available:
        sql = _SQL_CAPABILITIES_RECORD_HEALTH
        params.append(_MAX_LOCAL_UTC_TS)
    rows = conn.execute(sql, params).fetchall()
    for record_type, row_count, numeric_count, text_count, min_start, max_start in rows:
        record_health[record_type] = {
            "rows": row_count,
            "numeric": numeric_count,
            "text": text_count,
        }
        metric_id = _CHAT_TREND_BY_TYPE.get(record_type)
        if metric_id is None or min_start is None or max_start is None:
            continue
        metric_coverage[metric_id] = {
            "start": to_local_dt(min_start, DEFAULT_TZ).date().isoformat(),
            "end": to_local_dt(max_start, DEFAULT_TZ).date().isoformat(),
        }
    workouts = (conn.execute(_SQL_CAPABILITIES_WORKOUTS).fetchone() or [0])[0]
    summary_row = conn.execute(_SQL_CAPABILITIES_ACTIVITY_SUMMARIES).fetchone() or (0, 0)
    summary_rows, summary_days = summary_row
    return CapabilitiesGlobal(
        record_health=record_health,
        counts={"workouts": workouts, "activity_summaries": summary_rows},
        metric_coverage=metric_coverage,
        usable_counts={"workouts": workouts, "activity_summaries": summary_days},
    )
