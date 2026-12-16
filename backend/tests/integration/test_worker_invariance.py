"""Verify row counts, values and parent links across V2 worker counts."""

import re
from datetime import UTC, datetime, timedelta, timezone
from itertools import cycle, pairwise
from pathlib import Path

import duckdb
import pytest

from app.ingest.coordinator import ingest_v2, split_boundaries

SAMPLE = Path(__file__).resolve().parents[1] / "fixtures" / "sample.xml"
EXPECTED_COUNTS = {
    "records": 40,
    "record_metadata": 7,
    "hrv_beats": 7,
    "workouts": 3,
    "workout_events": 6,
    "workout_statistics": 8,
    "workout_routes": 2,
    "workout_metadata": 12,
    "activity_summaries": 5,
}


@pytest.fixture(autouse=True)
def isolate_shards(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    monkeypatch.setenv("TTI_INGEST_SHARDS", str(tmp_path / "shards"))


def _ingest_rows(export: Path, workers: int):
    with duckdb.connect(":memory:") as conn:
        counts = ingest_v2(str(export), conn, n_workers=workers)
        rows = {table: conn.table(table).order("ALL").fetchall() for table in EXPECTED_COUNTS}
        for table, count in EXPECTED_COUNTS.items():
            assert counts[table] == len(rows[table]) == count, table
        return rows


@pytest.fixture(scope="module")
def reference_rows(tmp_path_factory: pytest.TempPathFactory):
    with pytest.MonkeyPatch.context() as patch:
        patch.setenv("TTI_INGEST_SHARDS", str(tmp_path_factory.mktemp("reference-shards")))
        return _ingest_rows(SAMPLE, 1)


def test_single_worker_known_values(reference_rows):
    workouts = {row[1]: row for row in reference_rows["workouts"]}
    assert workouts.keys() == {"Running", "Cycling", "TraditionalStrengthTraining"}
    assert workouts["Running"][2:4] == (45.5, "min")
    assert workouts["Running"][8] == datetime(2026, 6, 4, 23)


@pytest.mark.parametrize("n_workers", [2, 4, 6, 8])
def test_data_consistency_across_worker_counts(reference_rows, n_workers: int):
    """Compare every field, including IDs, foreign keys, units and UTC timestamps."""
    assert _ingest_rows(SAMPLE, n_workers) == reference_rows


@pytest.mark.parametrize("n_workers", [1, 2, 4, 6, 8])
def test_boundaries_are_contiguous_and_start_on_top_level_tags(n_workers: int):
    """Worker ranges cover the file without splitting a top-level element."""
    data = SAMPLE.read_bytes()
    ranges = split_boundaries(data, n_workers)

    assert ranges[0][0] == 0
    assert ranges[-1][1] == len(data)
    assert all(previous[1] == current[0] for previous, current in pairwise(ranges))
    for start, _ in ranges[1:]:
        assert data.startswith((b"<Record", b"<Workout", b"<ActivitySummary"), start)


def test_mixed_zoned_records_and_workout_children_survive_reconciliation(
    reference_rows, tmp_path: Path
) -> None:
    """The same instants in Apple and ISO notation should produce identical rows and IDs."""
    source = SAMPLE.read_text(encoding="utf-8")
    zones = cycle([UTC, timezone(-timedelta(hours=3, minutes=30)), None])

    def iso_or_apple(match: re.Match[str]) -> str:
        zone = next(zones)
        if zone is None:
            return match[0]
        instant = datetime.strptime(match[0], "%Y-%m-%d %H:%M:%S %z")
        return instant.astimezone(zone).isoformat().replace("+00:00", "Z")

    mixed = tmp_path / "mixed.xml"
    xml = re.sub(r"\d{4}-\d\d-\d\d \d\d:\d\d:\d\d [+-]\d{4}", iso_or_apple, source)
    assert 'Z"' in xml and '-03:30"' in xml and ' +0800"' in xml
    mixed.write_text(xml, encoding="utf-8")

    assert _ingest_rows(mixed, 1) == reference_rows
    assert _ingest_rows(mixed, 4) == reference_rows
