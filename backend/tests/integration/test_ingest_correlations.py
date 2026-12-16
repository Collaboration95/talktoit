"""Only HealthData children are health rows, including in exports with Correlations.

Apple's DTD lets a Correlation (blood pressure, food) wrap Record rows that the
export also lists at top level. Both parsers import each top-level row once,
keep identical source rows, and leave Correlation members and containers out.
"""

from __future__ import annotations

import sys
from datetime import date
from pathlib import Path
from typing import Any

import duckdb
import pytest

from app.db.data_profile import get_data_profile
from app.db.dataset_lifecycle import DatasetLifecycle
from app.ingest import coordinator, run
from app.ingest.bytescan import parse_byte_range
from app.ingest.compatibility import (
    NO_SUPPORTED_ROWS,
    UnsupportedExportError,
    V2CompatibilityError,
)
from app.ingest.coordinator import ingest_v2, split_boundaries
from app.ingest.parser import ingest as legacy_ingest
from app.ingest.reconcile import load_shards_into_duckdb
from app.state.app_state import AppStateRepository

pytestmark = pytest.mark.ingest_contract

FIXTURES = Path(__file__).resolve().parents[1] / "fixtures"
CORRELATIONS = FIXTURES / "sample_correlations.xml"
# Top-level rows only: 4 member Records duplicated at top level and 2 members
# of a Correlation without top-level copies are not imported.
EXPECTED_COUNTS = {
    "records": 9,
    "record_metadata": 1,
    "hrv_beats": 2,
    "workouts": 1,
    "workout_events": 1,
    "workout_statistics": 1,
    "workout_routes": 0,
    "workout_metadata": 1,
    "activity_summaries": 1,
}
Rows = dict[str, list[tuple[Any, ...]]]


def _rows(conn: duckdb.DuckDBPyConnection) -> Rows:
    return {table: conn.table(table).order("ALL").fetchall() for table in EXPECTED_COUNTS}


@pytest.fixture(autouse=True)
def serial_workers(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    # Ranges still split and reconcile as with a pool, but run in this process.
    monkeypatch.setenv("TTI_INGEST_SHARDS", str(tmp_path / "shards"))
    monkeypatch.setattr(coordinator, "_multiprocessing_available", lambda: False)


@pytest.fixture(scope="module")
def legacy_rows() -> Rows:
    with duckdb.connect(":memory:") as conn:
        legacy_ingest(CORRELATIONS, conn)
        assert get_data_profile(conn).latest_date == date(2026, 6, 4)
        return _rows(conn)


def test_correlation_members_are_neither_duplicated_nor_imported(legacy_rows: Rows) -> None:
    """Known values: top-level rows once each, identical source rows kept, members skipped."""
    values: dict[str, list[float | str]] = {}
    for row in legacy_rows["records"]:
        values.setdefault(row[1].rpartition("Identifier")[2], []).append(row[9] or row[10])
    assert values == {
        "StepCount": [120.0, 120.0, 200.0],
        "BloodPressureSystolic": [118.0],
        "BloodPressureDiastolic": [76.0],
        "DietaryEnergyConsumed": [350.0],
        "DietaryProtein": [12.0],
        "HeartRateVariabilitySDNN": [48.5],
        "SleepAnalysis": ["HKCategoryValueSleepAnalysisAsleepCore"],
    }
    assert legacy_rows["record_metadata"] == [(5, "HKFoodType", "Synthetic oats")]
    assert [beat[:2] for beat in legacy_rows["hrv_beats"]] == [(7, 61), (7, 63)]
    assert [len(legacy_rows[table]) for table in EXPECTED_COUNTS] == list(EXPECTED_COUNTS.values())


@pytest.mark.parametrize("workers", [1, 2, 3, 5, 8])
def test_v2_matches_legacy_rows_for_every_worker_count(legacy_rows: Rows, workers: int) -> None:
    """V2 skips member Records, so its coverage check passes and its rows match legacy."""
    with duckdb.connect(":memory:") as conn:
        stats = ingest_v2(CORRELATIONS, conn, n_workers=workers)
        assert get_data_profile(conn).latest_date == date(2026, 6, 4)
        assert _rows(conn) == legacy_rows
    assert {name: stats[name] for name in EXPECTED_COUNTS} == EXPECTED_COUNTS


def test_every_range_layout_reconciles_to_the_same_rows(legacy_rows: Rows, tmp_path: Path) -> None:
    """Cuts land only on top-level rows; any layout of them yields the same rows and IDs."""
    data = CORRELATIONS.read_bytes()
    finest = split_boundaries(data, len(data))
    cuts = [start for start, _ in finest[1:]]
    assert len(cuts) == 11
    assert all(data.startswith((b"<Record", b"<Workout", b"<ActivitySummary"), at) for at in cuts)
    layouts = [finest, *([(0, at), (at, len(data))] for at in cuts)]
    layouts += [split_boundaries(data, workers) for workers in range(2, 9)]

    for index, layout in enumerate(layouts):
        shards = tmp_path / f"layout-{index}"
        results = [
            parse_byte_range(str(CORRELATIONS), start, end, worker, str(shards))
            for worker, (start, end) in enumerate(layout)
        ]
        assert sum(result.records_count for result in results) == EXPECTED_COUNTS["records"]
        with duckdb.connect(":memory:") as conn:
            load_shards_into_duckdb(conn, shards)
            assert _rows(conn) == legacy_rows, layout


@pytest.fixture
def stores(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    target = tmp_path / "health.duckdb"
    monkeypatch.setenv("TTI_DB_PATH", str(target))
    monkeypatch.setenv("TTI_APP_STATE_PATH", str(tmp_path / "state.sqlite"))
    return target


def _import(monkeypatch: pytest.MonkeyPatch, export: Path, mode: str) -> None:
    """Run the ingest CLI as ``--legacy``, or as V2 with the legacy fallback on or off."""
    monkeypatch.setenv("TTI_INGEST_FALLBACK_LEGACY", "1" if mode == "v2-fallback" else "0")
    legacy = ["--legacy"] if mode == "legacy" else []
    monkeypatch.setattr(sys, "argv", ["ingest", *legacy, str(export)])
    run.main()


@pytest.mark.parametrize(
    ("mode", "parser_version"),
    [("v2", "v2"), ("v2-fallback", "v2"), ("legacy", "legacy-v1")],
)
def test_cli_activates_top_level_rows_over_an_existing_dataset(
    stores: Path, monkeypatch: pytest.MonkeyPatch, mode: str, parser_version: str
) -> None:
    """V2 needs no fallback; every mode stores the same counts and latest date."""
    _import(monkeypatch, FIXTURES / "sample.xml", "v2")
    previous = DatasetLifecycle(stores).active()

    _import(monkeypatch, CORRELATIONS, mode)

    active = AppStateRepository().get_active()
    assert active is not None and DatasetLifecycle(stores).active() != previous
    assert (active.parser_version, list(active.warnings)) == (parser_version, [])
    assert {name: active.counts[name] for name in EXPECTED_COUNTS} == EXPECTED_COUNTS
    assert active.coverage_end == "2026-06-04"


@pytest.mark.parametrize("mode", ["v2", "v2-fallback", "legacy"])
def test_export_cut_inside_a_correlation_never_replaces_the_active_dataset(
    stores: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, mode: str
) -> None:
    """Skipping Correlations does not skip the syntax check of what they contain."""
    _import(monkeypatch, FIXTURES / "sample.xml", "v2")
    previous = DatasetLifecycle(stores).active()
    assert previous is not None
    database = previous.database_path.read_bytes()
    source = CORRELATIONS.read_text(encoding="utf-8")
    truncated = tmp_path / "truncated.xml"
    truncated.write_text(source[: source.index("</Correlation>")], encoding="utf-8")

    error = V2CompatibilityError if mode == "v2" else UnsupportedExportError
    with pytest.raises(error, match=r"malformed XML export$") as caught:
        _import(monkeypatch, truncated, mode)

    assert str(tmp_path) not in str(caught.value)
    assert DatasetLifecycle(stores).active() == previous
    assert AppStateRepository().get_active() == previous.dataset
    assert previous.database_path.read_bytes() == database
    assert not list((DatasetLifecycle(stores).root / "staging").glob("*/health.duckdb"))


@pytest.mark.parametrize("mode", ["v2", "v2-fallback", "legacy"])
def test_nested_only_correlation_export_is_rejected_without_replacing_active_dataset(
    stores: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, mode: str
) -> None:
    """An export with only nested Correlation members has no supported top-level rows."""
    _import(monkeypatch, FIXTURES / "sample.xml", "v2")
    previous = DatasetLifecycle(stores).active()
    assert previous is not None
    database = previous.database_path.read_bytes()
    nested_only = tmp_path / "nested-only.xml"
    nested_only.write_text(
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<HealthData locale="en_US">\n'
        ' <Correlation type="HKCorrelationTypeIdentifierBloodPressure" '
        'sourceName="Synthetic Cuff" '
        'startDate="2026-06-05 07:00:00 +0000" endDate="2026-06-05 07:00:00 +0000">\n'
        '  <MetadataEntry key="HKWasUserEntered" value="1"/>\n'
        '  <Record type="HKQuantityTypeIdentifierBloodPressureSystolic" '
        'sourceName="Synthetic Cuff" unit="mmHg" '
        'startDate="2026-06-05 07:00:00 +0000" endDate="2026-06-05 07:00:00 +0000" value="122"/>\n'
        " </Correlation>\n"
        "</HealthData>\n",
        encoding="utf-8",
    )

    if mode == "v2":
        with pytest.raises(V2CompatibilityError, match="no canonical rows") as caught:
            _import(monkeypatch, nested_only, mode)
    else:
        with pytest.raises(UnsupportedExportError, match=NO_SUPPORTED_ROWS) as caught:
            _import(monkeypatch, nested_only, mode)

    assert str(tmp_path) not in str(caught.value)
    assert DatasetLifecycle(stores).active() == previous
    assert AppStateRepository().get_active() == previous.dataset
    assert previous.database_path.read_bytes() == database
    assert not list((DatasetLifecycle(stores).root / "staging").glob("*/health.duckdb"))
