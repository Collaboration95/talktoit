"""WorkoutRoute children in synthetic exports only.

The export DTD declares ``Workout (..., WorkoutRoute*, MetadataEntry*)`` and
``WorkoutRoute (MetadataEntry*, FileReference?)``. A MetadataEntry inside a route
describes that route, and the schema has no column for it, so neither parser
stores it as workout metadata, at any worker count.
"""

from __future__ import annotations

import sys
import zipfile
from pathlib import Path
from typing import Any

import duckdb
import pytest
from httpx import ASGITransport, AsyncClient

from app.db.queries import get_last_workout
from app.ingest import coordinator
from app.ingest import run as ingest_run
from app.ingest.coordinator import ingest_v2
from app.ingest.parser import ingest as legacy_ingest
from app.main import create_app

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
_ROUTE = f'<WorkoutRoute sourceName="Synthetic Watch" startDate="{_T0}" endDate="{_T1}">'
_FILE = '<FileReference path="/workout-routes/synthetic.gpx"/>'
_ROUTE_ROW = ("Synthetic Watch", "/workout-routes/synthetic.gpx")
_LABEL = '<MetadataEntry key="SyntheticRouteLabel" value="Synthetic Loop"/>'
_TZ = '<MetadataEntry key="HKTimeZone" value="Etc/UTC"/>'
_ELEVATION = '<MetadataEntry key="HKElevationAscended" value="45"/>'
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


def _export(tmp_path: Path, children: str) -> Path:
    """One workout between two step records, so several ranges can exist."""
    path = tmp_path / "synthetic-route-metadata.xml"
    path.write_text(
        '<?xml version="1.0" encoding="UTF-8"?>\n<HealthData locale="en_US">\n'
        f' <ExportDate value="{_T0}"/>\n <Record {_STEPS}/>\n'
        f" <Workout {_WALK}>{children}</Workout>\n <Record {_STEPS}/>\n</HealthData>\n",
        encoding="utf-8",
    )
    return path


def _ingest(export: Path, workers: int | None) -> tuple[Rows, float | None]:
    """Stored rows and the workout card's elevation; ``workers=None`` is legacy."""
    with duckdb.connect(":memory:") as conn:
        if workers is None:
            legacy_ingest(export, conn)
        else:
            ingest_v2(export, conn, n_workers=workers)
        card = get_last_workout(conn)
        assert card is not None
        rows = {table: conn.table(table).order("ALL").fetchall() for table in _TABLES}
        return rows, card.elevation_ascent_meters


@pytest.mark.parametrize(
    ("children", "metadata", "elevation"),
    [
        pytest.param(
            f"{_TZ}{_ROUTE}{_LABEL}{_FILE}</WorkoutRoute>",
            [("HKTimeZone", "Etc/UTC")],
            None,
            id="route-label",
        ),
        pytest.param(
            f"{_ROUTE}{_ELEVATION}{_FILE}</WorkoutRoute>{_ELEVATION}",
            [("HKElevationAscended", "45")],
            45.0,
            id="identical-key-direct-after-route",
        ),
        pytest.param(
            f"{_ELEVATION}{_ROUTE}"
            '<MetadataEntry key="HKElevationAscended" value="99"/>'
            f"{_FILE}</WorkoutRoute>",
            [("HKElevationAscended", "45")],
            45.0,
            id="route-elevation-differs",
        ),
        pytest.param(
            f'{_ROUTE}<MetadataEntry key="HKElevationAscended" value="77"/>{_FILE}</WorkoutRoute>',
            [],
            None,
            id="route-elevation-only",
        ),
        pytest.param(
            f"{_TZ}{_TZ}{_ROUTE}{_TZ}{_FILE}</WorkoutRoute>",
            [("HKTimeZone", "Etc/UTC"), ("HKTimeZone", "Etc/UTC")],
            None,
            id="direct-duplicates-kept",
        ),
        pytest.param(
            f"{_ROUTE}<!-- {_TZ} --><?synthetic-note {_TZ}?><![CDATA[{_TZ}]]>{_LABEL}{_FILE}"
            f"</WorkoutRoute><!-- </WorkoutRoute> -->{_ELEVATION}<?note </WorkoutRoute>?>",
            [("HKElevationAscended", "45")],
            45.0,
            id="markup-in-and-after-route",
        ),
        pytest.param(
            f"<WorkoutRoute sourceName='Synthetic Watch' startDate='{_T0}' endDate='{_T1}' >"
            "<MetadataEntry key='SyntheticRouteLabel' value='a > b /> c'/>"
            "<FileReference path='/workout-routes/synthetic.gpx'/></WorkoutRoute >"
            "<MetadataEntry key='HKTimeZone' value='x > y />'/>",
            [("HKTimeZone", "x > y />")],
            None,
            id="single-quotes-with-delimiters",
        ),
    ],
)
def test_route_metadata_never_becomes_workout_metadata(
    tmp_path: Path, children: str, metadata: list[tuple[str, str]], elevation: float | None
) -> None:
    export = _export(tmp_path, children)
    legacy, legacy_elevation = _ingest(export, None)

    assert _ingest(export, 1) == (legacy, legacy_elevation)
    assert _ingest(export, 3) == (legacy, legacy_elevation)
    assert legacy["workout_metadata"] == [(1, key, value) for key, value in metadata]
    assert [(row[1], row[5]) for row in legacy["workout_routes"]] == [_ROUTE_ROW]
    assert legacy_elevation == elevation


@pytest.mark.parametrize(
    "route",
    [
        pytest.param(_ROUTE.replace(">", "/>"), id="self-closing"),
        pytest.param(f"{_ROUTE}</WorkoutRoute>", id="empty"),
        pytest.param(f"{_ROUTE}{_LABEL}</WorkoutRoute>", id="metadata-only"),
    ],
)
def test_route_without_file_reference_keeps_each_parser_contract(
    tmp_path: Path, route: str
) -> None:
    """FileReference is optional, so legacy keeps the route as a row without a path.

    V2 stores only routes that reference a file. Workout metadata matches either way.
    """
    export = _export(tmp_path, f"{route}{_TZ}")
    legacy, _ = _ingest(export, None)
    v2, _ = _ingest(export, 1)

    assert _ingest(export, 3)[0] == v2
    assert [(row[1], row[5]) for row in legacy["workout_routes"]] == [("Synthetic Watch", None)]
    assert v2["workout_routes"] == []
    assert legacy["workout_metadata"] == v2["workout_metadata"] == [(1, "HKTimeZone", "Etc/UTC")]
    for table in _TABLES:
        if table != "workout_routes":
            assert v2[table] == legacy[table]


@pytest.mark.asyncio
async def test_zip_gps_off_workout_detail_keeps_direct_metadata_and_elevation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """ZIP import with GPS off keeps direct metadata and elevation, excluding route metadata."""
    monkeypatch.setenv("TTI_DB_PATH", str(tmp_path / "health.duckdb"))
    monkeypatch.setenv("TTI_APP_STATE_PATH", str(tmp_path / "state.sqlite"))

    route_path_entry = '<MetadataEntry key="SyntheticRoutePath" value="/synthetic/route-note.gpx"/>'
    route_elev_entry = '<MetadataEntry key="HKElevationAscended" value="99"/>'
    export = _export(
        tmp_path,
        f"{_TZ}{_ELEVATION}{_ROUTE}{_LABEL}{route_path_entry}{route_elev_entry}{_FILE}</WorkoutRoute>",
    )
    gpx_fixture = Path(__file__).resolve().parent.parent / "fixtures" / "route.gpx"
    zip_path = tmp_path / "synthetic-export.zip"
    with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.write(export, "apple_health_export/export.xml")
        zf.write(gpx_fixture, "apple_health_export/workout-routes/synthetic.gpx")

    monkeypatch.setattr(sys, "argv", ["ingest", str(zip_path), "--workers", "1"])
    ingest_run.main()

    async with AsyncClient(
        transport=ASGITransport(app=create_app()), base_url="http://test"
    ) as client:
        response = await client.get("/api/dashboard/workouts/1")

    assert response.status_code == 200
    body = response.json()
    assert body["route"]["state"] == "excluded"
    assert body["gps_route"] is None
    assert body["elevation_ascent_meters"] == 45.0
    assert sorted((item["key"], item["value"]) for item in body["metadata"]) == [
        ("HKElevationAscended", "45"),
        ("HKTimeZone", "Etc/UTC"),
    ]
    for route_only in (
        "SyntheticRouteLabel",
        "Synthetic Loop",
        "SyntheticRoutePath",
        "/synthetic/route-note.gpx",
    ):
        assert route_only not in response.text
