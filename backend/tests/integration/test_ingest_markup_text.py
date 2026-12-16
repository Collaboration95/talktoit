"""Comments and value text that look like markup, in synthetic exports only.

Both parsers must store what an XML parser reports for each health row: text
inside an attribute value or a comment is never an attribute or a child row,
and comments between children are not data.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import duckdb
import pytest

from app.ingest import coordinator
from app.ingest.coordinator import ingest_v2
from app.ingest.parser import ingest as legacy_ingest

pytestmark = pytest.mark.ingest_contract

_T0 = "2026-06-01 08:00:00 +0000"
_T1 = "2026-06-01 08:30:00 +0000"
_STEPS = (
    f'type="HKQuantityTypeIdentifierStepCount" sourceName="Synthetic Phone" unit="count" '
    f'startDate="{_T0}" endDate="{_T1}" value="120"'
)
_WALK = (
    'workoutActivityType="HKWorkoutActivityTypeWalking" duration="30" durationUnit="min" '
    f'sourceName="Synthetic Watch" startDate="{_T0}" endDate="{_T1}"'
)
_EVENT = (
    f'<WorkoutEvent type="HKWorkoutEventTypePause" date="{_T0}" duration="1" durationUnit="min"/>'
)
_STAT = (
    f'<WorkoutStatistics type="HKQuantityTypeIdentifierActiveEnergyBurned" startDate="{_T0}" '
    f'endDate="{_T1}" sum="95" unit="kcal"/>'
)
_TABLES = (
    "records",
    "record_metadata",
    "hrv_beats",
    "workouts",
    "workout_events",
    "workout_statistics",
    "workout_routes",
    "workout_metadata",
    "activity_summaries",
)
Rows = dict[str, list[tuple[Any, ...]]]


@pytest.fixture(autouse=True)
def _serial_shards(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    # Ranges still split and reconcile as with a pool, but run in this process.
    monkeypatch.setenv("TTI_INGEST_SHARDS", str(tmp_path / "shards"))
    monkeypatch.setattr(coordinator, "_multiprocessing_available", lambda: False)


def _export(tmp_path: Path, rows: str) -> Path:
    """Wrap rows between two ordinary step records so several ranges can exist."""
    path = tmp_path / "synthetic-markup.xml"
    path.write_text(
        '<?xml version="1.0" encoding="UTF-8"?>\n<HealthData locale="en_US">\n'
        f' <ExportDate value="{_T0}"/>\n <Record {_STEPS}/>\n {rows}\n <Record {_STEPS}/>\n'
        "</HealthData>\n",
        encoding="utf-8",
    )
    return path


def _rows(conn: duckdb.DuckDBPyConnection) -> Rows:
    return {table: conn.table(table).order("ALL").fetchall() for table in _TABLES}


def _legacy(export: Path) -> Rows:
    with duckdb.connect(":memory:") as conn:
        legacy_ingest(export, conn)
        return _rows(conn)


def _v2(export: Path, workers: int) -> Rows:
    with duckdb.connect(":memory:") as conn:
        ingest_v2(export, conn, n_workers=workers)
        return _rows(conn)


def _assert_parity(export: Path) -> Rows:
    """Legacy and V2 at one and three workers store identical rows and parent links."""
    legacy = _legacy(export)
    assert _v2(export, 1) == legacy
    assert _v2(export, 3) == legacy
    return legacy


@pytest.mark.parametrize(
    "between",
    [
        pytest.param("<!-- synthetic lap note -->", id="comment"),
        pytest.param("<?synthetic-note keep?>", id="processing-instruction"),
    ],
)
def test_markup_between_workout_children_is_not_data(tmp_path: Path, between: str) -> None:
    export = _export(
        tmp_path,
        f'<Workout {_WALK}>{between}<MetadataEntry key="HKIndoorWorkout" value="0"/>'
        f"{between}{_EVENT}{between}{_STAT}{between}</Workout>",
    )

    rows = _assert_parity(export)

    assert [row[1] for row in rows["workouts"]] == ["HKWorkoutActivityTypeWalking"]
    assert rows["workout_metadata"] == [(1, "HKIndoorWorkout", "0")]
    assert [row[:2] for row in rows["workout_events"]] == [(1, "HKWorkoutEventTypePause")]
    assert [(row[0], row[7]) for row in rows["workout_statistics"]] == [(1, 95.0)]


_SUMMARY = (
    'activeEnergyBurned="410" activeEnergyBurnedGoal="500" activeEnergyBurnedUnit="kcal" '
    'appleMoveTime="5" appleExerciseTime="32" appleExerciseTimeGoal="30" '
    'appleStandHours="11" appleStandHoursGoal="12"'
)


def test_text_in_single_quoted_values_is_never_an_attribute(tmp_path: Path) -> None:
    """Single-quoted values are read whole; key-like text in them changes nothing."""
    steps = f'type="HKQuantityTypeIdentifierStepCount" startDate="{_T0}" endDate="{_T1}"'
    note = 'set unit="kg" value="99" &amp; device="x" > done'
    export = _export(
        tmp_path,
        "\n ".join(
            [
                # Real attributes after a value with key-like text stay as written.
                f'<Record {steps} sourceName=\'Coach "Pro" sourceName="Fake" value="999"\' '
                'unit="count" value="120"/>',
                # Optional attributes; a single-quoted "0" is a measured zero.
                f"<Record {steps} sourceName=\"Synthetic Phone\" unit='count' value='0' "
                "device='&lt;&lt;HKDevice: 0x0&gt;, name:Synthetic Watch&gt;'/>",
                f'<Record {steps} sourceName="Synthetic Phone" unit="count" value="7">'
                f"<MetadataEntry key=\"HKUserNote\" value='{note}'/></Record>",
                f'<Workout {_WALK}><WorkoutEvent type="HKWorkoutEventTypePause" date="{_T0}" '
                'duration="1" durationUnit="min" note=\'duration="9"\'/></Workout>',
                # Text in a value cannot invent an omitted goal; a quoted goal is read.
                f'<ActivitySummary dateComponents="2026-06-01" {_SUMMARY} '
                "note='appleMoveTimeGoal=\"45\"'/>",
                f'<ActivitySummary dateComponents="2026-06-02" {_SUMMARY} '
                "appleMoveTimeGoal='30'/>",
                f'<ActivitySummary dateComponents="2026-06-03" {_SUMMARY} '
                "appleMoveTimeGoal='0'/>",
            ]
        ),
    )

    rows = _assert_parity(export)

    assert [(r[2], r[4], r[5], r[9]) for r in rows["records"][1:4]] == [
        ('Coach "Pro" sourceName="Fake" value="999"', None, "count", 120.0),
        ("Synthetic Phone", "Synthetic Watch", "count", 0.0),
        ("Synthetic Phone", None, "count", 7.0),
    ]
    assert rows["record_metadata"] == [
        (4, "HKUserNote", 'set unit="kg" value="99" & device="x" > done')
    ]
    assert [row[:2] + row[3:] for row in rows["workout_events"]] == [
        (1, "HKWorkoutEventTypePause", 1.0, "min")
    ]
    assert [(row[0], row[5]) for row in rows["activity_summaries"]] == [
        ("2026-06-01", None),
        ("2026-06-02", 30.0),
        ("2026-06-03", 0.0),
    ]


def test_markup_in_comments_and_cdata_inside_rows_is_not_data(tmp_path: Path) -> None:
    """Commented-out children are not rows; a commented closing tag ends nothing."""
    meta = '<MetadataEntry key="HKWasUserEntered" value="1"/>'
    beat = '<InstantaneousBeatsPerMinute bpm="{}" time="6:00:01.25 AM"/>'
    hrv = (
        'type="HKQuantityTypeIdentifierHeartRateVariabilitySDNN" sourceName="Synthetic Watch" '
        f'unit="ms" startDate="{_T0}" endDate="{_T1}" value="48.5"'
    )
    route = f'<WorkoutRoute sourceName="Synthetic Watch" startDate="{_T0}" endDate="{_T1}">'
    export = _export(
        tmp_path,
        "\n ".join(
            [
                f"<Record {_STEPS}><!-- {meta} --><![CDATA[{meta}]]></Record>",
                f"<Record {_STEPS}><!-- </Record> -->{meta}</Record>",
                f"<Record {hrv}><HeartRateVariabilityMetadataList><!-- {beat.format(99)} -->"
                f"{beat.format(61)}</HeartRateVariabilityMetadataList></Record>",
                f'<Workout {_WALK}><!-- {_EVENT} <MetadataEntry key="HKIndoorWorkout" value="1"/>'
                f" </Workout> -->{_STAT}{route}"
                '<!-- <FileReference path="/workout-routes/old.gpx"/> -->'
                '<FileReference path="/workout-routes/route.gpx"/></WorkoutRoute></Workout>',
                # A closing tag in a comment does not end the Correlation early,
                # so its member stays out instead of becoming a top-level row.
                '<Correlation type="HKCorrelationTypeIdentifierFood" '
                f'sourceName="Synthetic Food Log" startDate="{_T0}" endDate="{_T1}">'
                f"<!-- </Correlation> --><Record {hrv}/></Correlation>",
            ]
        ),
    )

    rows = _assert_parity(export)

    assert len(rows["records"]) == 5
    assert rows["record_metadata"] == [(3, "HKWasUserEntered", "1")]
    assert [beat[:2] for beat in rows["hrv_beats"]] == [(4, 61)]
    assert rows["workout_events"] == rows["workout_metadata"] == []
    assert [(row[0], row[7]) for row in rows["workout_statistics"]] == [(1, 95.0)]
    assert [(row[0], row[5]) for row in rows["workout_routes"]] == [
        (1, "/workout-routes/route.gpx")
    ]
