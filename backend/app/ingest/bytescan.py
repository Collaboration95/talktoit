"""Parallel byte-scan worker for Apple Health XML ingestion.

This module implements the core regex-based XML parser that operates on raw bytes
via mmap, bypassing lxml's tree model entirely. Each worker processes a byte range
and produces Parquet shards for later DuckDB COPY ingestion.

Architecture:
- mmap the XML file (read-only, shared across workers)
- Each worker scans its byte range with regex finditer
- Extract attributes via named capture groups
- Build PyArrow record batches
- Flush to Parquet shards when batch size reached

Performance: ~150k records/sec single-threaded vs ~1.1k with lxml.iterparse.
"""

from __future__ import annotations

import html
import logging
import math
import mmap
import re
from datetime import UTC, datetime
from decimal import Decimal
from pathlib import Path
from typing import TYPE_CHECKING, Any, NamedTuple

import ciso8601
import pyarrow as pa
import pyarrow.parquet as pq

if TYPE_CHECKING:
    pass

logger = logging.getLogger(__name__)

# ============================================================================
# Timestamp parsing
# ============================================================================


def _parse_timestamp(raw: str | None) -> str | None:
    """Return a UTC ISO-8601 string when the source supplies a time zone."""
    dt_utc_naive = _parse_timestamp_to_datetime(raw)
    if dt_utc_naive is None:
        return None
    return dt_utc_naive.replace(tzinfo=UTC).isoformat()


def _parse_timestamp_to_datetime(raw: str | None) -> datetime | None:
    """Parse a zoned Apple Health or ISO-8601 timestamp as naive UTC for Arrow."""
    if not raw:
        return None
    text = raw.strip()
    if not text:
        return None
    # ciso8601 accepts both timestamp forms once Apple's space before the
    # zone is gone. Limit the search to the longest suffix (" +HH:MM") so
    # a space inside a malformed calendar date can't be silently removed.
    space_idx = text.rfind(" ", -7)
    if space_idx != -1 and text[space_idx + 1] in "+-Zz":
        text = f"{text[:space_idx]}{text[space_idx + 1 :]}"
    dt = ciso8601.parse_datetime(text)
    if dt.tzinfo is None:
        return None
    # Return naive datetime for DuckDB TIMESTAMP (which is timezone-naive).
    return dt.astimezone(UTC).replace(tzinfo=None)


def _parse_float(raw: str | None) -> float | None:
    """Parse a string to float, returning None for empty/missing/non-numeric values.

    Category-type records have a string ``value`` (e.g.
    ``"HKCategoryValueSleepAnalysisAsleepCore"``) which cannot be parsed as
    float. We return None for any non-numeric value.
    """
    if raw is None or raw.strip() == "":
        return None
    try:
        return float(raw)
    except ValueError:
        return None


def _parse_int(raw: str | None) -> int | None:
    """Parse a string to int, returning None for empty/missing values."""
    if raw is None or raw.strip() == "":
        return None
    try:
        return int(raw)
    except (TypeError, ValueError):
        return None


_CLOCK_TIME_RE = re.compile(
    r"^(?P<hour>\d{1,2}):(?P<minute>\d{2}):(?P<second>\d{2})(?:\.(?P<fraction>\d+))?\s*(?P<ampm>[AP]M)$",
    re.IGNORECASE,
)


def _parse_hrv_time(raw: str | None) -> float | None:
    """Parse Apple HRV beat times as seconds after midnight.

    Apple exports use a clock value such as ``4:53:04.58 PM`` while older
    fixtures and third-party exporters sometimes emit a numeric offset.
    Supporting both keeps the byte scanner compatible with both forms.
    """
    if raw is None or not raw.strip():
        return None
    try:
        return float(raw)
    except ValueError:
        pass
    match = _CLOCK_TIME_RE.match(raw.strip())
    if match is None:
        return None
    hour = int(match.group("hour"))
    minute = int(match.group("minute"))
    second = int(match.group("second"))
    if hour < 1 or hour > 12 or minute > 59 or second > 59:
        return None
    if match.group("ampm").casefold() == "pm" and hour != 12:
        hour += 12
    elif match.group("ampm").casefold() == "am" and hour == 12:
        hour = 0
    fraction = match.group("fraction") or ""
    fractional_seconds = float(f"0.{fraction}") if fraction else 0.0
    return hour * 3600.0 + minute * 60.0 + second + fractional_seconds


# ============================================================================
# Device extraction (reused from parser.py)
# ============================================================================

_DEVICE_RE = re.compile(r"name:([^,>]+)")


def _extract_device(raw: str | None) -> str | None:
    """Extract a human-readable device name from the Apple Health device blob.

    The raw string looks like:
    ``<<HKDevice: 0x0>, name:Apple Watch, hw:Watch6,9, os:10.0>``
    We return ``"Apple Watch"`` or None.
    """
    if not raw:
        return None
    match = _DEVICE_RE.search(raw)
    return match.group(1).strip() if match else raw


# ============================================================================
# Top-level element dispatch regex
# ============================================================================

# Single regex that matches all three top-level element kinds:
# 1. Self-closing elements: <Tag ... />
# 2. Elements with children: <Tag ...>children</Tag>
#
# The regex uses an optional group to handle both forms:
# - `/>` for self-closing
# - `>children</Tag>` for elements with children
#
# Groups:
# - tag: tag name (Record|Workout|ActivitySummary)
# - body: attributes (everything between tag name and closing)
# - tail: children content (only for parent-with-children form, None for self-closing)
#
# Consume runs between quotes and delimiters without backtracking. Quoted
# values can contain > or />. Outside quotes, /(?!>) leaves the closing />
# intact for the self-closing branch.
#
# A Correlation (blood pressure, food) is consumed whole and skipped, like a
# comment. Only HealthData children are health rows: the coordinator's
# coverage count excludes its member Records, which the export also lists at
# top level. Correlations do not nest, so the first closing tag ends one.
#
# Element content is consumed in runs up to the next '<'. A comment, CDATA
# section or processing instruction in it is consumed whole, so a closing tag
# written inside one cannot end its row or Correlation early.
_TOP_RE = re.compile(
    rb"""
    <!--.*?-->
    |<!\[CDATA\[.*?\]\]>
    |<\?.*?\?>
    |<Correlation(?=[\s/>])(?:[^>/"']++|"[^"]*"|'[^']*'|/(?!>))*+
      (?:
          />
          |
          >(?:[^<]++|<!--.*?-->|<!\[CDATA\[.*?\]\]>|<\?.*?\?>|<(?!/Correlation\s*>))*+
          </Correlation\s*>
      )
    |
    <(?P<tag>Record|Workout|ActivitySummary)\b\s+
      (?P<body>(?:[^>/"']++|"[^"]*"|'[^']*'|/(?!>))*+)
      (?:
          />
          |
          >(?P<tail>(?:[^<]++|<!--.*?-->|<!\[CDATA\[.*?\]\]>|<\?.*?\?>|<(?!/(?P=tag)\s*>))*+)
          </(?P=tag)\s*>
      )
    """,
    re.DOTALL | re.VERBOSE,
)

# Comments, CDATA sections and processing instructions inside a row hold no
# child elements, though their text may look like one.
_NON_ELEMENT_MARKUP_RE = re.compile(rb"<!--.*?-->|<!\[CDATA\[.*?\]\]>|<\?.*?\?>", re.DOTALL)


def _element_content(tail: bytes) -> bytes:
    """Return a row's content without markup that cannot contain child elements."""
    if b"<!" in tail or b"<?" in tail:
        return _NON_ELEMENT_MARKUP_RE.sub(b"", tail)
    return tail


# ============================================================================
# Attribute extraction regex (per-element kind)
# ============================================================================

# Top-level attributes are intentionally parsed independently of their input
# order. Apple exports normally use a stable order, but a V2 byte scan must not
# silently drop valid observations when a producer reorders attributes.
#
# Every XML name (any non-ASCII byte is a UTF-8 name character) and both quote
# styles match, so each value in a well-formed tag is consumed whole: text in a
# value, such as unit="kg" in a single-quoted note, is never read as an attribute.
_ATTRIBUTE_RE = re.compile(
    rb"""([A-Za-z_:\x80-\xff][A-Za-z0-9._:\x80-\xff-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')"""
)

# ============================================================================
# Child element extraction regex
# ============================================================================

# A start-tag body: a run of quoted values or non-delimiter characters. Quoted
# values are consumed whole so a '>' inside a value cannot end the tag early.
_TAG_BODY = rb"""(?:"[^"]*"|'[^']*'|[^>"'])*"""

# Child elements are matched by their start tag only; attributes are then read
# by name, so a producer may declare them in any order. Matching the tag body
# first (rather than a fixed attribute sequence) keeps reordered or partial
# MetadataEntry / HRV / WorkoutEvent / WorkoutRoute / WorkoutStatistics
# elements from being silently dropped.
_METADATA_RE = re.compile(rb"<MetadataEntry\b(?P<body>" + _TAG_BODY + rb")\s*/?>")

_HRV_BEAT_RE = re.compile(rb"<InstantaneousBeatsPerMinute\b(?P<body>" + _TAG_BODY + rb")\s*/?>")

_WORKOUT_EVENT_RE = re.compile(rb"<WorkoutEvent\b(?P<body>" + _TAG_BODY + rb")\s*/?>")

_WORKOUT_STAT_ELEMENT_RE = re.compile(rb"<WorkoutStatistics\b(?P<body>" + _TAG_BODY + rb")\s*/?>")

_WORKOUT_ROUTE_RE = re.compile(
    rb"<WorkoutRoute\b(?P<body>" + _TAG_BODY + rb")\s*>"
    rb"(?:(?!<WorkoutRoute\b).)*?<FileReference\b(?P<file_body>" + _TAG_BODY + rb")\s*/?>",
    re.DOTALL,
)

# A whole WorkoutRoute element, self-closing or not. The export DTD declares
# WorkoutRoute (MetadataEntry*, FileReference?): a MetadataEntry inside a route
# describes that route, not its workout, and no column stores route metadata.
# Routes do not nest, so the first closing tag ends one. Row content arrives
# without comments, CDATA or PIs; outside quotes, /(?!>) leaves a closing />.
_WORKOUT_ROUTE_ELEMENT_RE = re.compile(
    rb"""<WorkoutRoute(?=[\s/>])(?:[^>/"']++|"[^"]*"|'[^']*'|/(?!>))*+"""
    rb"""(?:/>|>.*?</WorkoutRoute\s*>)""",
    re.DOTALL,
)


def _workout_direct_content(content: bytes) -> bytes:
    """Return a Workout's content without its WorkoutRoute elements."""
    if b"<WorkoutRoute" in content:
        return _WORKOUT_ROUTE_ELEMENT_RE.sub(b"", content)
    return content


# ============================================================================
# XML entity decoding
# ============================================================================


def _decode_xml_entities(text: str) -> str:
    """Decode XML entities in attribute values.

    Apple Health exports use standard XML entities: &amp; &lt; &gt; &quot; &apos;
    Also handles numeric entities like &#10; &#13;
    """
    return html.unescape(text)


def _decode_bytes_to_str(b: bytes) -> str:
    """Decode bytes to string and unescape XML entities."""
    text = b.decode("utf-8")
    # Every entity starts with "&"; without one, unescaping returns text unchanged.
    return _decode_xml_entities(text) if "&" in text else text


class _AttributeMatch(dict[str, bytes]):
    """Small ``re.Match``-compatible view over order-independent attributes."""

    def group(self, name: str) -> bytes:
        """Return one raw attribute value, or empty bytes when it was omitted."""
        return self.get(name, b"")


def _parse_attributes(raw: bytes) -> _AttributeMatch:
    """Extract quoted XML attributes without imposing an export-specific order."""
    # The quote style that did not match yields b"", so ``or`` picks the value.
    return _AttributeMatch(
        {
            name.decode("utf-8"): double or single
            for name, double, single in _ATTRIBUTE_RE.findall(raw)
        }
    )


# ActivitySummary attributes follow the export DTD (mirrored in the sample test
# fixture): the date, each ring reading and the energy goal and unit are #REQUIRED,
# while the three ring goals below are #IMPLIED. A row missing (or leaving empty)
# any required value is skipped, so the canonical count check rejects the import
# instead of storing an invented value.
_SUMMARY_REQUIRED_ATTRIBUTES = (
    "dateComponents",
    "activeEnergyBurned",
    "activeEnergyBurnedGoal",
    "activeEnergyBurnedUnit",
    "appleMoveTime",
    "appleExerciseTime",
    "appleStandHours",
)
_SUMMARY_IMPLIED_GOALS = ("appleMoveTimeGoal", "appleExerciseTimeGoal", "appleStandHoursGoal")
_SUMMARY_IMPLIED_GOAL_SET = frozenset(_SUMMARY_IMPLIED_GOALS)

# Every attribute name in a start tag, whichever quote style its value uses.
# Each match consumes its quoted value, so text inside a value is never a name.
_ANY_QUOTED_ATTRIBUTE_NAME_RE = re.compile(rb"""([A-Za-z_][\w.:-]*)\s*=\s*(?:"[^"]*"|'[^']*')""")


def _summary_goal_unreadable(attrs: _AttributeMatch, raw: bytes) -> bool:
    """Whether an #IMPLIED goal is in the tag but not in a form this scan reads.

    A goal counts as omitted only when no attribute of that name is in the tag.
    If one is present but was not parsed (a prefixed name), the row
    stays skipped so the count check fails, rather than storing a real goal as
    NULL. Other attributes whose name or value merely contains a goal name do
    not count.
    """
    if attrs.keys() >= _SUMMARY_IMPLIED_GOAL_SET:
        return False
    missing = [name for name in _SUMMARY_IMPLIED_GOALS if name not in attrs]
    names = {
        match.group(1).decode("ascii").rpartition(":")[2]
        for match in _ANY_QUOTED_ATTRIBUTE_NAME_RE.finditer(raw)
    }
    return any(name in names for name in missing)


# Stand hours are stored in INTEGER (Arrow int32) columns.
_SUMMARY_INT_MAX = 2**31 - 1


def _summary_number(raw: str | None) -> tuple[float, Decimal] | None:
    """Return a finite, non-negative ActivitySummary value as (double, exact value).

    ``float`` still decides which spellings are read. ``Decimal`` keeps the
    written value exactly, so callers can reject what a column cannot hold
    instead of rounding it into a different reading.
    """
    if raw is None:
        return None
    try:
        number = float(raw)
        exact = Decimal(raw)
    except (ValueError, ArithmeticError):
        return None
    if not exact.is_finite() or exact < 0:
        return None
    return number, exact


def parse_summary_quantity(raw: str | None) -> float | None:
    """Return an ActivitySummary DOUBLE reading or goal, or None if unavailable.

    Shared by the V2 scan and the legacy parser. Omitted, empty, non-numeric,
    non-finite and negative values are unavailable, as is a value a DOUBLE
    cannot hold: overflow to infinity, or a non-zero value that rounds to 0.
    None of them becomes a measured 0. ``-0`` is a true zero.
    """
    parsed = _summary_number(raw)
    if parsed is None:
        return None
    number, exact = parsed
    if math.isinf(number) or (number == 0.0) != exact.is_zero():
        return None
    return number + 0.0


def parse_summary_count(raw: str | None) -> int | None:
    """Return an ActivitySummary stand-hour reading or goal, or None if unavailable.

    Whole numbers such as ``"12"``, ``"12.0"`` and ``"1.2e1"`` are read exactly.
    A fraction is never rounded, and a value beyond the INTEGER column is
    unavailable rather than failing the whole import.
    """
    parsed = _summary_number(raw)
    if parsed is None:
        return None
    exact = parsed[1]
    if exact > _SUMMARY_INT_MAX or exact != exact.to_integral_value():
        return None
    return int(exact)


# V2 ring readings and goals by column; the legacy parser calls the same readers.
_SUMMARY_VALUE_COLUMNS = (
    ("active_energy_burned", "activeEnergyBurned", parse_summary_quantity),
    ("active_energy_burned_goal", "activeEnergyBurnedGoal", parse_summary_quantity),
    ("apple_move_time", "appleMoveTime", parse_summary_quantity),
    ("apple_move_time_goal", "appleMoveTimeGoal", parse_summary_quantity),
    ("apple_exercise_time", "appleExerciseTime", parse_summary_quantity),
    ("apple_exercise_time_goal", "appleExerciseTimeGoal", parse_summary_quantity),
    ("apple_stand_hours", "appleStandHours", parse_summary_count),
    ("apple_stand_hours_goal", "appleStandHoursGoal", parse_summary_count),
)


# ============================================================================
# Record batch schemas (mirror schema.py exactly)
# ============================================================================

# Records schema (with worker_idx and local_id for parallel reconciliation)
RECORDS_SCHEMA = pa.schema(
    [
        ("worker_idx", pa.int32()),
        ("local_id", pa.int32()),
        ("type", pa.string()),
        ("source_name", pa.string()),
        ("source_version", pa.string()),
        ("device", pa.string()),
        ("unit", pa.string()),
        ("creation_date", pa.timestamp("us")),
        ("start_date", pa.timestamp("us")),
        ("end_date", pa.timestamp("us")),
        ("value", pa.float64()),
        ("text_value", pa.string()),
    ]
)

# Record metadata schema (with worker_idx and parent_local_id for reconciliation)
RECORD_METADATA_SCHEMA = pa.schema(
    [
        ("worker_idx", pa.int32()),
        ("parent_local_id", pa.int32()),
        ("key", pa.string()),
        ("value", pa.string()),
    ]
)

# HRV beats schema
HRV_BEATS_SCHEMA = pa.schema(
    [
        ("worker_idx", pa.int32()),
        ("parent_local_id", pa.int32()),
        ("bpm", pa.int32()),
        ("time_offset", pa.float64()),
    ]
)

# Workouts schema
WORKOUTS_SCHEMA = pa.schema(
    [
        ("worker_idx", pa.int32()),
        ("local_id", pa.int32()),
        ("activity_type", pa.string()),
        ("duration", pa.float64()),
        ("duration_unit", pa.string()),
        ("source_name", pa.string()),
        ("source_version", pa.string()),
        ("device", pa.string()),
        ("creation_date", pa.timestamp("us")),
        ("start_date", pa.timestamp("us")),
        ("end_date", pa.timestamp("us")),
    ]
)

# Workout events schema
WORKOUT_EVENTS_SCHEMA = pa.schema(
    [
        ("worker_idx", pa.int32()),
        ("parent_local_id", pa.int32()),
        ("type", pa.string()),
        ("date", pa.timestamp("us")),
        ("duration", pa.float64()),
        ("duration_unit", pa.string()),
    ]
)

# Workout statistics schema
WORKOUT_STATISTICS_SCHEMA = pa.schema(
    [
        ("worker_idx", pa.int32()),
        ("parent_local_id", pa.int32()),
        ("type", pa.string()),
        ("start_date", pa.timestamp("us")),
        ("end_date", pa.timestamp("us")),
        ("average", pa.float64()),
        ("minimum", pa.float64()),
        ("maximum", pa.float64()),
        ("sum", pa.float64()),
        ("unit", pa.string()),
    ]
)

# Workout routes schema
WORKOUT_ROUTES_SCHEMA = pa.schema(
    [
        ("worker_idx", pa.int32()),
        ("parent_local_id", pa.int32()),
        ("source_name", pa.string()),
        ("creation_date", pa.timestamp("us")),
        ("start_date", pa.timestamp("us")),
        ("end_date", pa.timestamp("us")),
        ("file_path", pa.string()),
    ]
)

# Workout metadata schema
WORKOUT_METADATA_SCHEMA = pa.schema(
    [
        ("worker_idx", pa.int32()),
        ("parent_local_id", pa.int32()),
        ("key", pa.string()),
        ("value", pa.string()),
    ]
)

# Activity summaries schema
ACTIVITY_SUMMARIES_SCHEMA = pa.schema(
    [
        ("date_components", pa.string()),
        ("active_energy_burned", pa.float64()),
        ("active_energy_burned_goal", pa.float64()),
        ("active_energy_burned_unit", pa.string()),
        ("apple_move_time", pa.float64()),
        ("apple_move_time_goal", pa.float64()),
        ("apple_exercise_time", pa.float64()),
        ("apple_exercise_time_goal", pa.float64()),
        ("apple_stand_hours", pa.int32()),
        ("apple_stand_hours_goal", pa.int32()),
    ]
)


# ============================================================================
# Worker result structure
# ============================================================================


class WorkerResult(NamedTuple):
    """Result from a single worker's byte-scan."""

    worker_idx: int
    records_count: int
    record_metadata_count: int
    hrv_beats_count: int
    hrv_beats_unparsed_count: int
    workouts_count: int
    workout_events_count: int
    workout_statistics_count: int
    workout_routes_count: int
    workout_metadata_count: int
    activity_summaries_count: int
    parquet_files: list[str]


# ============================================================================
# Worker parse function (single-threaded, to be called by multiprocessing)
# ============================================================================


def parse_byte_range(
    xml_path: str,
    start_byte: int,
    end_byte: int,
    worker_idx: int,
    shard_dir: str,
    row_group_size: int = 65536,
    compression: str = "snappy",
) -> WorkerResult:
    """Parse a byte range of the XML file and produce Parquet shards.

    This is the core worker function that will be called by the coordinator's
    multiprocessing pool. Each worker processes its assigned byte range and
    writes Parquet files for later DuckDB COPY ingestion.

    Args:
        xml_path: Path to the XML file
        start_byte: Starting byte offset (inclusive)
        end_byte: Ending byte offset (exclusive)
        worker_idx: Worker index (0-based)
        shard_dir: Directory to write Parquet shards
        row_group_size: Parquet row group size
        compression: Parquet compression codec

    Returns:
        WorkerResult with counts and parquet file paths
    """
    shard_path = Path(shard_dir)
    shard_path.mkdir(parents=True, exist_ok=True)

    # Initialize batch accumulators
    records_batch: list[dict[str, Any]] = []
    record_metadata_batch: list[dict[str, Any]] = []
    hrv_beats_batch: list[dict[str, Any]] = []
    workouts_batch: list[dict[str, Any]] = []
    workout_events_batch: list[dict[str, Any]] = []
    workout_statistics_batch: list[dict[str, Any]] = []
    workout_routes_batch: list[dict[str, Any]] = []
    workout_metadata_batch: list[dict[str, Any]] = []
    activity_summaries_batch: list[dict[str, Any]] = []

    # Counters
    record_id = 0
    workout_id = 0
    records_count = 0
    record_metadata_count = 0
    hrv_beats_count = 0
    hrv_beats_unparsed_count = 0
    workouts_count = 0
    workout_events_count = 0
    workout_statistics_count = 0
    workout_routes_count = 0
    workout_metadata_count = 0
    activity_summaries_count = 0

    parquet_files = []

    # Helper to flush batches to Parquet
    def flush_records() -> None:
        nonlocal records_batch
        if records_batch:
            table = pa.Table.from_pylist(records_batch, schema=RECORDS_SCHEMA)
            path = shard_path / f"records-{worker_idx:04d}-{len(parquet_files):04d}.parquet"
            pq.write_table(
                table,
                str(path),
                compression=compression,
                row_group_size=row_group_size,
            )
            parquet_files.append(str(path))
            records_batch = []

    def flush_record_metadata() -> None:
        nonlocal record_metadata_batch
        if record_metadata_batch:
            table = pa.Table.from_pylist(record_metadata_batch, schema=RECORD_METADATA_SCHEMA)
            path = shard_path / f"record_metadata-{worker_idx:04d}-{len(parquet_files):04d}.parquet"
            pq.write_table(
                table,
                str(path),
                compression=compression,
                row_group_size=row_group_size,
            )
            parquet_files.append(str(path))
            record_metadata_batch = []

    def flush_hrv_beats() -> None:
        nonlocal hrv_beats_batch
        if hrv_beats_batch:
            table = pa.Table.from_pylist(hrv_beats_batch, schema=HRV_BEATS_SCHEMA)
            path = shard_path / f"hrv_beats-{worker_idx:04d}-{len(parquet_files):04d}.parquet"
            pq.write_table(
                table,
                str(path),
                compression=compression,
                row_group_size=row_group_size,
            )
            parquet_files.append(str(path))
            hrv_beats_batch = []

    def flush_workouts() -> None:
        nonlocal workouts_batch
        if workouts_batch:
            table = pa.Table.from_pylist(workouts_batch, schema=WORKOUTS_SCHEMA)
            path = shard_path / f"workouts-{worker_idx:04d}-{len(parquet_files):04d}.parquet"
            pq.write_table(
                table,
                str(path),
                compression=compression,
                row_group_size=row_group_size,
            )
            parquet_files.append(str(path))
            workouts_batch = []

    def flush_workout_events() -> None:
        nonlocal workout_events_batch
        if workout_events_batch:
            table = pa.Table.from_pylist(workout_events_batch, schema=WORKOUT_EVENTS_SCHEMA)
            path = shard_path / f"workout_events-{worker_idx:04d}-{len(parquet_files):04d}.parquet"
            pq.write_table(
                table,
                str(path),
                compression=compression,
                row_group_size=row_group_size,
            )
            parquet_files.append(str(path))
            workout_events_batch = []

    def flush_workout_statistics() -> None:
        nonlocal workout_statistics_batch
        if workout_statistics_batch:
            table = pa.Table.from_pylist(workout_statistics_batch, schema=WORKOUT_STATISTICS_SCHEMA)
            path = (
                shard_path / f"workout_statistics-{worker_idx:04d}-{len(parquet_files):04d}.parquet"
            )
            pq.write_table(
                table,
                str(path),
                compression=compression,
                row_group_size=row_group_size,
            )
            parquet_files.append(str(path))
            workout_statistics_batch = []

    def flush_workout_routes() -> None:
        nonlocal workout_routes_batch
        if workout_routes_batch:
            table = pa.Table.from_pylist(workout_routes_batch, schema=WORKOUT_ROUTES_SCHEMA)
            path = shard_path / f"workout_routes-{worker_idx:04d}-{len(parquet_files):04d}.parquet"
            pq.write_table(
                table,
                str(path),
                compression=compression,
                row_group_size=row_group_size,
            )
            parquet_files.append(str(path))
            workout_routes_batch = []

    def flush_workout_metadata() -> None:
        nonlocal workout_metadata_batch
        if workout_metadata_batch:
            table = pa.Table.from_pylist(workout_metadata_batch, schema=WORKOUT_METADATA_SCHEMA)
            path = (
                shard_path / f"workout_metadata-{worker_idx:04d}-{len(parquet_files):04d}.parquet"
            )
            pq.write_table(
                table,
                str(path),
                compression=compression,
                row_group_size=row_group_size,
            )
            parquet_files.append(str(path))
            workout_metadata_batch = []

    def flush_activity_summaries() -> None:
        nonlocal activity_summaries_batch
        if activity_summaries_batch:
            table = pa.Table.from_pylist(activity_summaries_batch, schema=ACTIVITY_SUMMARIES_SCHEMA)
            path = (
                shard_path / f"activity_summaries-{worker_idx:04d}-{len(parquet_files):04d}.parquet"
            )
            pq.write_table(
                table,
                str(path),
                compression=compression,
                row_group_size=row_group_size,
            )
            parquet_files.append(str(path))
            activity_summaries_batch = []

    # Open file and mmap
    with open(xml_path, "rb") as f:
        with mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ) as mm:
            # Scan the mapped buffer with exclusive absolute bounds instead
            # of allocating a bytes copy of the entire assigned range.
            for match in _TOP_RE.finditer(mm, start_byte, end_byte):
                if match.group("tag") is None:
                    continue
                # Extract tag name and attributes
                tag = match.group("tag").decode("utf-8")
                attrs_bytes = match.group("body")
                children_bytes = _element_content(match.group("tail") or b"")

                if tag == "Record":
                    record_id += 1
                    records_count += 1

                    # Extract attributes
                    attr_match = _parse_attributes(attrs_bytes)
                    if not all(
                        attr_match.group(name)
                        for name in ("type", "sourceName", "startDate", "endDate")
                    ):
                        continue

                    # Build record dict
                    record: dict[str, Any] = {
                        "worker_idx": worker_idx,
                        "local_id": record_id,
                        "type": _decode_bytes_to_str(attr_match.group("type")),
                        "source_name": _decode_bytes_to_str(attr_match.group("sourceName")),
                        "source_version": (
                            _decode_bytes_to_str(attr_match.group("sourceVersion"))
                            if attr_match.group("sourceVersion")
                            else None
                        ),
                        # An omitted or empty device yields "", stored as NULL.
                        "device": _extract_device(_decode_bytes_to_str(attr_match.group("device"))),
                        "unit": (
                            _decode_bytes_to_str(attr_match.group("unit"))
                            if attr_match.group("unit")
                            else None
                        ),
                        "creation_date": _parse_timestamp_to_datetime(
                            _decode_bytes_to_str(attr_match.group("creationDate"))
                            if attr_match.group("creationDate")
                            else None
                        ),
                        "start_date": _parse_timestamp_to_datetime(
                            _decode_bytes_to_str(attr_match.group("startDate"))
                        ),
                        "end_date": _parse_timestamp_to_datetime(
                            _decode_bytes_to_str(attr_match.group("endDate"))
                        ),
                    }
                    # Decode and parse a non-empty value once. A number is value;
                    # any other text, even whitespace only, is kept as text_value.
                    raw_value = attr_match.group("value")
                    value_text = _decode_bytes_to_str(raw_value) if raw_value else None
                    value = _parse_float(value_text)
                    record["value"] = value
                    record["text_value"] = value_text if value is None else None
                    records_batch.append(record)

                    # A row with no content (self-closing) has no children to scan.
                    if children_bytes:
                        # Extract MetadataEntry children in any attribute order.
                        for meta_match in _METADATA_RE.finditer(children_bytes):
                            meta_attrs = _parse_attributes(meta_match.group("body"))
                            if "key" not in meta_attrs or "value" not in meta_attrs:
                                continue
                            record_metadata_count += 1
                            record_metadata_batch.append(
                                {
                                    "worker_idx": worker_idx,
                                    "parent_local_id": record_id,
                                    "key": _decode_bytes_to_str(meta_attrs.group("key")),
                                    "value": _decode_bytes_to_str(meta_attrs.group("value")),
                                }
                            )

                        # Extract HRV beats. Apple uses a clock-format time value;
                        # numeric offsets remain supported for older exports.
                        for hrv_match in _HRV_BEAT_RE.finditer(children_bytes):
                            hrv_attrs = _parse_attributes(hrv_match.group("body"))
                            bpm = _parse_int(_decode_bytes_to_str(hrv_attrs.group("bpm")))
                            time_str = _decode_bytes_to_str(hrv_attrs.group("time"))
                            time_offset = _parse_hrv_time(time_str)
                            if bpm is not None and time_offset is not None:
                                hrv_beats_count += 1
                                hrv_beats_batch.append(
                                    {
                                        "worker_idx": worker_idx,
                                        "parent_local_id": record_id,
                                        "bpm": bpm,
                                        "time_offset": time_offset,
                                    }
                                )
                            elif time_offset is None:
                                hrv_beats_unparsed_count += 1

                    # Flush if batches are full
                    if len(records_batch) >= row_group_size:
                        flush_records()
                    if len(record_metadata_batch) >= row_group_size:
                        flush_record_metadata()
                    if len(hrv_beats_batch) >= row_group_size:
                        flush_hrv_beats()

                elif tag == "Workout":
                    workout_id += 1
                    workouts_count += 1

                    # Extract attributes
                    attr_match = _parse_attributes(attrs_bytes)
                    if not all(
                        attr_match.group(name)
                        for name in ("workoutActivityType", "sourceName", "startDate", "endDate")
                    ):
                        continue

                    # Build workout dict
                    workout = {
                        "worker_idx": worker_idx,
                        "local_id": workout_id,
                        "activity_type": _decode_bytes_to_str(
                            attr_match.group("workoutActivityType")
                        ),
                        "duration": (
                            _parse_float(_decode_bytes_to_str(attr_match.group("duration")))
                            if attr_match.group("duration")
                            else None
                        ),
                        "duration_unit": (
                            _decode_bytes_to_str(attr_match.group("durationUnit"))
                            if attr_match.group("durationUnit")
                            else None
                        ),
                        "source_name": _decode_bytes_to_str(attr_match.group("sourceName")),
                        "source_version": (
                            _decode_bytes_to_str(attr_match.group("sourceVersion"))
                            if attr_match.group("sourceVersion")
                            else None
                        ),
                        "device": _extract_device(_decode_bytes_to_str(attr_match.group("device"))),
                        "creation_date": _parse_timestamp_to_datetime(
                            _decode_bytes_to_str(attr_match.group("creationDate"))
                            if attr_match.group("creationDate")
                            else None
                        ),
                        "start_date": _parse_timestamp_to_datetime(
                            _decode_bytes_to_str(attr_match.group("startDate"))
                        ),
                        "end_date": _parse_timestamp_to_datetime(
                            _decode_bytes_to_str(attr_match.group("endDate"))
                        ),
                    }
                    workouts_batch.append(workout)

                    # Extract WorkoutEvent children in any attribute order.
                    for event_match in _WORKOUT_EVENT_RE.finditer(children_bytes):
                        event_attrs = _parse_attributes(event_match.group("body"))
                        if "type" not in event_attrs:
                            continue
                        workout_events_count += 1
                        workout_events_batch.append(
                            {
                                "worker_idx": worker_idx,
                                "parent_local_id": workout_id,
                                "type": _decode_bytes_to_str(event_attrs.group("type")),
                                "date": _parse_timestamp_to_datetime(
                                    _decode_bytes_to_str(event_attrs.group("date")) or None
                                ),
                                "duration": _parse_float(
                                    _decode_bytes_to_str(event_attrs.group("duration"))
                                ),
                                "duration_unit": (
                                    _decode_bytes_to_str(event_attrs.group("durationUnit"))
                                    if event_attrs.group("durationUnit")
                                    else None
                                ),
                            }
                        )

                    # Extract WorkoutStatistics children in any attribute order.
                    for elem_match in _WORKOUT_STAT_ELEMENT_RE.finditer(children_bytes):
                        stat_attrs = _parse_attributes(elem_match.group("body"))
                        workout_statistics_count += 1
                        workout_statistics_batch.append(
                            {
                                "worker_idx": worker_idx,
                                "parent_local_id": workout_id,
                                "type": _decode_bytes_to_str(stat_attrs.group("type")),
                                "start_date": _parse_timestamp_to_datetime(
                                    _decode_bytes_to_str(stat_attrs.group("startDate")) or None
                                ),
                                "end_date": _parse_timestamp_to_datetime(
                                    _decode_bytes_to_str(stat_attrs.group("endDate")) or None
                                ),
                                "average": _parse_float(
                                    _decode_bytes_to_str(stat_attrs.group("average"))
                                ),
                                "minimum": _parse_float(
                                    _decode_bytes_to_str(stat_attrs.group("minimum"))
                                ),
                                "maximum": _parse_float(
                                    _decode_bytes_to_str(stat_attrs.group("maximum"))
                                ),
                                "sum": _parse_float(_decode_bytes_to_str(stat_attrs.group("sum"))),
                                "unit": (
                                    _decode_bytes_to_str(stat_attrs.group("unit"))
                                    if stat_attrs.group("unit")
                                    else None
                                ),
                            }
                        )

                    # Extract WorkoutRoute children in any attribute order.
                    for route_match in _WORKOUT_ROUTE_RE.finditer(children_bytes):
                        route_attrs = _parse_attributes(route_match.group("body"))
                        file_attrs = _parse_attributes(route_match.group("file_body"))
                        if "path" not in file_attrs:
                            continue
                        workout_routes_count += 1
                        workout_routes_batch.append(
                            {
                                "worker_idx": worker_idx,
                                "parent_local_id": workout_id,
                                "source_name": (
                                    _decode_bytes_to_str(route_attrs.group("sourceName"))
                                    if route_attrs.group("sourceName")
                                    else None
                                ),
                                "creation_date": _parse_timestamp_to_datetime(
                                    _decode_bytes_to_str(route_attrs.group("creationDate")) or None
                                ),
                                "start_date": _parse_timestamp_to_datetime(
                                    _decode_bytes_to_str(route_attrs.group("startDate")) or None
                                ),
                                "end_date": _parse_timestamp_to_datetime(
                                    _decode_bytes_to_str(route_attrs.group("endDate")) or None
                                ),
                                "file_path": _decode_bytes_to_str(file_attrs.group("path")),
                            }
                        )

                    # Extract the workout's own MetadataEntry children in any
                    # attribute order. Entries inside a WorkoutRoute are skipped.
                    for meta_match in _METADATA_RE.finditer(
                        _workout_direct_content(children_bytes)
                    ):
                        meta_attrs = _parse_attributes(meta_match.group("body"))
                        if "key" not in meta_attrs or "value" not in meta_attrs:
                            continue
                        workout_metadata_count += 1
                        workout_metadata_batch.append(
                            {
                                "worker_idx": worker_idx,
                                "parent_local_id": workout_id,
                                "key": _decode_bytes_to_str(meta_attrs.group("key")),
                                "value": _decode_bytes_to_str(meta_attrs.group("value")),
                            }
                        )

                    # Flush if batches are full
                    if len(workouts_batch) >= row_group_size:
                        flush_workouts()
                    if len(workout_events_batch) >= row_group_size:
                        flush_workout_events()
                    if len(workout_statistics_batch) >= row_group_size:
                        flush_workout_statistics()
                    if len(workout_routes_batch) >= row_group_size:
                        flush_workout_routes()
                    if len(workout_metadata_batch) >= row_group_size:
                        flush_workout_metadata()

                elif tag == "ActivitySummary":
                    activity_summaries_count += 1

                    # Extract attributes
                    attr_match = _parse_attributes(attrs_bytes)
                    if not all(
                        attr_match.group(name) for name in _SUMMARY_REQUIRED_ATTRIBUTES
                    ) or _summary_goal_unreadable(attr_match, attrs_bytes):
                        continue

                    # Build summary dict. An unreadable value is stored as NULL
                    # for that field only; the row and its other fields are kept.
                    summary: dict[str, Any] = {
                        "date_components": _decode_bytes_to_str(attr_match.group("dateComponents")),
                        "active_energy_burned_unit": _decode_bytes_to_str(
                            attr_match.group("activeEnergyBurnedUnit")
                        ),
                    }
                    for column, name, parse_value in _SUMMARY_VALUE_COLUMNS:
                        summary[column] = parse_value(_decode_bytes_to_str(attr_match.group(name)))
                    activity_summaries_batch.append(summary)

                    # Flush if batch is full
                    if len(activity_summaries_batch) >= row_group_size:
                        flush_activity_summaries()

    # Final flush of any remaining batches
    flush_records()
    flush_record_metadata()
    flush_hrv_beats()
    flush_workouts()
    flush_workout_events()
    flush_workout_statistics()
    flush_workout_routes()
    flush_workout_metadata()
    flush_activity_summaries()

    return WorkerResult(
        worker_idx=worker_idx,
        records_count=records_count,
        record_metadata_count=record_metadata_count,
        hrv_beats_count=hrv_beats_count,
        hrv_beats_unparsed_count=hrv_beats_unparsed_count,
        workouts_count=workouts_count,
        workout_events_count=workout_events_count,
        workout_statistics_count=workout_statistics_count,
        workout_routes_count=workout_routes_count,
        workout_metadata_count=workout_metadata_count,
        activity_summaries_count=activity_summaries_count,
        parquet_files=parquet_files,
    )
