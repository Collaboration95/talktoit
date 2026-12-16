"""Unit tests for the bytescan module."""

import math
import tempfile
from datetime import datetime
from pathlib import Path

import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from app.ingest.bytescan import (
    _TOP_RE,
    _parse_hrv_time,
    _parse_int,
    _parse_timestamp,
    _parse_timestamp_to_datetime,
    parse_byte_range,
    parse_summary_count,
    parse_summary_quantity,
)


@pytest.mark.parametrize(
    ("raw", "quantity", "count"),
    [
        # Missing, empty and non-numeric values are unavailable, never 0.
        (None, None, None),
        ("", None, None),
        (" ", None, None),
        ("abc", None, None),
        ("12abc", None, None),
        ("1,5", None, None),
        ("0x10", None, None),
        ("_1", None, None),  # Decimal-only spelling; float() never read it
        # Non-finite, overflowed, underflowed and negative values.
        ("nan", None, None),
        ("-inf", None, None),
        ("1e309", None, None),
        ("1e-400", None, None),
        ("-5", None, None),
        ("-1e-400", None, None),
        # Genuine zeros, including negative zero.
        ("0", 0.0, 0),
        ("-0", 0.0, 0),
        ("+0.0", 0.0, 0),
        # A positive sub-unit or fractional reading is not a whole stand hour.
        ("0.4", 0.4, None),
        ("12.5", 12.5, None),
        # Accepted whole-number spellings.
        (" 12 ", 12.0, 12),
        ("012", 12.0, 12),
        ("1_2", 12.0, 12),
        ("12.0", 12.0, 12),
        ("1.2e1", 12.0, 12),
        ("١٢", 12.0, 12),
        # INTEGER bounds: the largest value is kept, beyond it is unavailable.
        ("2147483647", 2147483647.0, 2147483647),
        ("2147483648", 2147483648.0, None),
        ("99999999999999999999", 1e20, None),
        ("1e100", 1e100, None),
    ],
)
def test_summary_values_keep_true_zero_and_reject_unreadable_text(
    raw: str | None, quantity: float | None, count: int | None
) -> None:
    """Both parsers share these conversions; unreadable values never become 0."""
    parsed = parse_summary_quantity(raw)
    assert parsed == quantity
    if parsed == 0.0:
        assert str(parsed) == "0.0"  # negative zero is normalized
    assert parse_summary_count(raw) == count


def test_hrv_clock_time_and_malformed_integer_are_tolerant() -> None:
    """Real Apple clock values parse and malformed numeric attributes do not abort."""
    assert _parse_hrv_time("4:53:04.58 PM") == 16 * 3600 + 53 * 60 + 4.58
    assert _parse_hrv_time("3.05") == 3.05
    assert _parse_hrv_time("not-a-time") is None
    assert _parse_int("not-an-int") is None


def test_bytescan_sample_fixture() -> None:
    """Test bytescan on the sample.xml fixture."""
    xml_path = Path(__file__).parent.parent / "fixtures" / "sample.xml"

    with tempfile.TemporaryDirectory() as tmpdir:
        result = parse_byte_range(
            xml_path=str(xml_path),
            start_byte=0,
            end_byte=xml_path.stat().st_size,
            worker_idx=0,
            shard_dir=tmpdir,
        )

    # Verify row counts match expected values
    assert result.records_count == 40
    assert result.record_metadata_count == 7
    assert result.hrv_beats_count == 7
    assert result.workouts_count == 3
    assert result.workout_events_count == 6
    assert result.workout_statistics_count == 8
    assert result.workout_routes_count == 2
    assert result.workout_metadata_count == 12
    assert result.activity_summaries_count == 5


def test_bytescan_empty_range() -> None:
    """Test bytescan with an empty byte range."""
    xml_path = Path(__file__).parent.parent / "fixtures" / "sample.xml"

    with tempfile.TemporaryDirectory() as tmpdir:
        result = parse_byte_range(
            xml_path=str(xml_path),
            start_byte=0,
            end_byte=0,  # Empty range
            worker_idx=0,
            shard_dir=tmpdir,
        )

    # All counts should be zero
    assert result.records_count == 0
    assert result.record_metadata_count == 0
    assert result.hrv_beats_count == 0
    assert result.workouts_count == 0
    assert result.workout_events_count == 0
    assert result.workout_statistics_count == 0
    assert result.workout_routes_count == 0
    assert result.workout_metadata_count == 0
    assert result.activity_summaries_count == 0


def test_bytescan_partial_range() -> None:
    """Test bytescan on a partial byte range (first 10KB)."""
    xml_path = Path(__file__).parent.parent / "fixtures" / "sample.xml"

    with tempfile.TemporaryDirectory() as tmpdir:
        result = parse_byte_range(
            xml_path=str(xml_path),
            start_byte=0,
            end_byte=10000,  # First 10KB
            worker_idx=0,
            shard_dir=tmpdir,
        )

    # Should find some records in the first 10KB
    assert result.records_count > 0
    # But not all of them
    assert result.records_count < 40


def test_bytescan_preserves_reordered_escaped_record_attributes(tmp_path: Path) -> None:
    """The V2 parser accepts valid records without relying on attribute order."""
    export = tmp_path / "reordered.xml"
    export.write_text(
        """<?xml version=\"1.0\" encoding=\"UTF-8\"?>
<HealthData>
  <Record value=\"123\" endDate=\"2026-06-05 08:00:00 +0800\"
      sourceName=\"Watch &amp; Co\" unit=\"count\"
      type=\"HKQuantityTypeIdentifierStepCount\"
      startDate=\"2026-06-05 07:00:00 +0800\" />
</HealthData>
""",
        encoding="utf-8",
    )

    result = parse_byte_range(
        xml_path=str(export),
        start_byte=0,
        end_byte=export.stat().st_size,
        worker_idx=0,
        shard_dir=str(tmp_path / "shards"),
    )

    records_path = next(
        path for path in result.parquet_files if Path(path).name.startswith("records-")
    )
    row = pq.read_table(records_path).to_pylist()[0]
    assert row["type"] == "HKQuantityTypeIdentifierStepCount"
    assert row["source_name"] == "Watch & Co"
    assert row["value"] == 123.0


def test_bytescan_keeps_each_record_value_spelling_in_one_column(tmp_path: Path) -> None:
    """A number fills value; other non-empty text, even whitespace only, fills text_value."""
    attrs = (
        'type="t" sourceName="s" '
        'startDate="2026-01-03 08:00:00 +0800" endDate="2026-01-03 08:01:00 +0800"'
    )
    spellings = [
        ('value="012"', 12.0, None),
        ('value="00"', 0.0, None),
        ('value=" 42 "', 42.0, None),
        ('value="1_2"', 12.0, None),
        ('value="١٢"', 12.0, None),
        ('value="&#49;"', 1.0, None),
        ("value='7'", 7.0, None),
        ('value="nan"', "nan", None),
        ('value="-inf"', -math.inf, None),
        ('value="007_id"', None, "007_id"),
        ("", None, None),
        ('value=""', None, None),
        ('value="   "', None, "   "),
        ('value="&lt;5 &amp; up"', None, "<5 & up"),
        ('value="Café ☕"', None, "Café ☕"),
        ('value="a/>b"', None, "a/>b"),
        ('value="007_id"', None, "007_id"),
    ]
    n = len(spellings)
    rows = [f"<Record {attrs} {value}/>" for value, _, _ in spellings]
    rows += [
        f'<Record {attrs} value="Asleep">\n  <MetadataEntry key="k" value="9"/>\n</Record>',
        f'<Record {attrs} value="3"></Record>',
        f'<Correlation type="c"><Record {attrs} value="99"/></Correlation>',
        '<Record type="t" startDate="2026-01-03 08:00:00 +0800" value="5"/>',
        f'<Record {attrs} value="8"/>',
    ]
    export = tmp_path / "values.xml"
    export.write_text("<HealthData>\n" + "\n".join(rows) + "\n</HealthData>\n", encoding="utf-8")
    result = parse_byte_range(str(export), 0, export.stat().st_size, 0, str(tmp_path / "shards"))
    shards = {
        Path(path).name.split("-")[0]: pq.read_table(path).to_pylist()
        for path in result.parquet_files
    }

    def cell(value: float | None) -> float | str | None:
        return "nan" if value is not None and math.isnan(value) else value

    records = shards["records"]
    assert [(cell(r["value"]), r["text_value"]) for r in records] == [
        *((value, text) for _, value, text in spellings),
        (None, "Asleep"),
        (3.0, None),
        (8.0, None),
    ]
    # The Correlation's member is not a row; the row missing required attributes
    # is skipped but still uses its id, so the count check can reject the import.
    assert [r["local_id"] for r in records] == [*range(1, n + 3), n + 4]
    assert result.records_count == n + 4
    assert [(m["parent_local_id"], m["key"], m["value"]) for m in shards["record_metadata"]] == [
        (n + 1, "k", "9")
    ]


def test_bytescan_parses_mixed_apple_and_iso_timestamps_into_parquet(tmp_path: Path) -> None:
    """The same export can contain Apple offsets, ISO zones and UTF-8 names."""
    export = tmp_path / "mixed.xml"
    export.write_text(
        """<HealthData>
  <Record type="HKQuantityTypeIdentifierStepCount" sourceName="試験 ⌚️ &amp; Café"
      creationDate="2026-01-03T00:10:00.789Z" startDate="2026-01-03T08:00:00+08:00"
      endDate="2026-01-03 08:01:00 +0800" value="12"/>
  <Workout workoutActivityType="Running" sourceName="時計"
      startDate="2026-01-02T23:00:00-03:30" endDate="2026-01-03 11:00:00.5 +08:00">
    <WorkoutEvent type="Lap" date="2026-01-02T23:15:00.250-0330"/>
  </Workout>
</HealthData>""",
        encoding="utf-8",
    )
    result = parse_byte_range(str(export), 0, export.stat().st_size, 0, str(tmp_path / "shards"))

    def read_shard(prefix: str) -> pa.Table:
        path = next(p for p in result.parquet_files if Path(p).name.startswith(prefix))
        return pq.read_table(path)

    records = read_shard("records-")
    assert records.schema.field("start_date").type == pa.timestamp("us")
    (record,) = records.to_pylist()
    assert record["source_name"] == "試験 ⌚️ & Café"
    assert record["creation_date"] == datetime(2026, 1, 3, 0, 10, 0, 789000)
    assert record["start_date"] == datetime(2026, 1, 3, 0, 0)
    assert record["end_date"] == datetime(2026, 1, 3, 0, 1)

    (workout,) = read_shard("workouts-").to_pylist()
    assert workout["source_name"] == "時計"
    assert workout["creation_date"] is None
    assert workout["start_date"] == datetime(2026, 1, 3, 2, 30)
    assert workout["end_date"] == datetime(2026, 1, 3, 3, 0, 0, 500000)
    (event,) = read_shard("workout_events-").to_pylist()
    assert event["date"] == datetime(2026, 1, 3, 2, 45, 0, 250000)


def test_timestamp_helpers_require_an_explicit_zone() -> None:
    """Never infer a missing zone from the importer's local time."""
    for raw in (None, "", "   ", "2026-01-03T08:00:00", "2026-01-03 08:00:00"):
        assert _parse_timestamp_to_datetime(raw) is None
        assert _parse_timestamp(raw) is None

    for raw in ("2026-01-03T00:00:00Z", "2026-01-03 08:00:00 +0800", "2026-01-03 00:00:00 Z"):
        assert _parse_timestamp(raw) == "2026-01-03T00:00:00+00:00"


@pytest.mark.parametrize(
    "raw", ["2026-01-03T08:00:00+25:00", "2026-01-03 08:00:00 +0860", "2026-01 -03T08:00:00Z"]
)
def test_timestamp_helpers_reject_malformed_dates_and_offsets(raw: str) -> None:
    with pytest.raises(ValueError):
        _parse_timestamp_to_datetime(raw)


def test_top_re_captures_quoted_delimiters_adjacent_forms_and_bounds() -> None:
    """Start-tag scanning preserves quoted /, >, /> and stops cleanly at bounds."""
    first_body = 'unit="count/min" sourceName="試験 ⌚️" note="a>b/>c" alt=\'x/y>z/>w\''.encode()
    second_body = "unit='count/min' sourceName='Café 時計' note=\"left/>right\"".encode()
    child = b'<MetadataEntry key="k" value="1>0"/>'
    first = b"<Record " + first_body + b"/>"
    second = b"<Record " + second_body + b">" + child + b"</Record>"
    payload = b"<HealthData>" + first + second + b'<Record unit="count/min"/>' + b"</HealthData>"
    start, end = len(b"<HealthData>"), len(b"<HealthData>") + len(first) + len(second)

    matches = list(_TOP_RE.finditer(payload, start, end))
    assert [(m.span(), m.group("tag"), m.group("body"), m.group("tail")) for m in matches] == [
        ((start, start + len(first)), b"Record", first_body, None),
        ((start + len(first), end), b"Record", second_body, child),
    ]
    # Cutting right between `/` and `>` leaves an incomplete fragment with no match.
    assert list(_TOP_RE.finditer(payload, start, start + len(first) - 1)) == []


@pytest.mark.parametrize(
    "correlation",
    [
        b'<Correlation type="c" device="a>b/>c"><MetadataEntry key="k" value="1"/>'
        b'<Record type="m"><MetadataEntry key="k" value="2"/></Record><Record type="m"/>'
        b"</Correlation>",
        b"<Correlation\ttype='c' note='x/>y'>\r\n<Record type='m'/>\r\n</Correlation \n>",
        b'<Correlation type="c"/>',
        b'<Correlation type="c"></Correlation>',
    ],
)
def test_top_re_skips_a_correlation_with_its_member_records(correlation: bytes) -> None:
    """A Correlation is one skipped token, so its member Records are never scanned."""
    record = b'<Record type="t"/>'
    payload = b"<HealthData>" + record + correlation + record + b"</HealthData>"

    tokens = [(match.group(0), match.group("tag")) for match in _TOP_RE.finditer(payload)]
    assert tokens == [(record, b"Record"), (correlation, None), (record, b"Record")]
