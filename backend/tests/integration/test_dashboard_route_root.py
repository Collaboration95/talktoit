"""Workout route files resolve against the export root recorded at import time.

Apple exports store route references as root-relative paths such as
/workout-routes/route.gpx. The import records the export directory it read, and
the workout-detail handler must resolve route files inside that directory
instead of assuming an environment variable that normal imports never set.
"""

from __future__ import annotations

import shutil
from collections.abc import AsyncIterator, Callable, Generator
from contextlib import asynccontextmanager
from itertools import pairwise
from math import copysign
from pathlib import Path

import duckdb
import pytest
from httpx import ASGITransport, AsyncClient
from pydantic import ValidationError

from app.api import dashboard
from app.ingest.coordinator import ingest_v2
from app.ingest.gpx import clear_gpx_route_cache
from app.main import create_app
from app.models.dashboard import WorkoutDetail
from app.models.route_contract import MAX_ROUTE_POINTS, haversine_m
from app.state.app_state import AppStateRepository
from tests.dataset_support import fixture_connection

FIXTURES = Path(__file__).resolve().parent.parent / "fixtures"
EXPORT_XML = FIXTURES / "sample.xml"
GPX_FIXTURE = FIXTURES / "route.gpx"

ROUTE_NAMES = ("route_2026-06-05_7.00am.gpx", "route_2026-06-08_6.00pm.gpx")


def _materialize_export(tmp_path: Path) -> Path:
    """Build an export directory containing the XML and its referenced routes."""
    export_dir = tmp_path / "apple_health_export"
    route_dir = export_dir / "workout-routes"
    route_dir.mkdir(parents=True)
    shutil.copy(EXPORT_XML, export_dir / "export.xml")
    for name in ROUTE_NAMES:
        shutil.copy(GPX_FIXTURE, route_dir / name)
    return export_dir


@asynccontextmanager
async def _detail_client(
    export_dir: Path,
    after_ingest: Callable[[duckdb.DuckDBPyConnection, dict[str, int]], None] | None = None,
) -> AsyncIterator[tuple[AsyncClient, dict[str, int]]]:
    """Yield an HTTP client backed by an ingested in-memory DB with recorded export root."""
    app = create_app()
    db = duckdb.connect(":memory:")
    try:
        ingest_v2(str(export_dir / "export.xml"), db)
        ids = dict(db.execute("SELECT activity_type, id FROM workouts").fetchall())
        if after_ingest is not None:
            after_ingest(db, ids)
        AppStateRepository().activate_file(
            export_dir / "export.xml",
            parser_version="v2",
            schema_version="1",
            worker_count=1,
            coverage_start=None,
            coverage_end=None,
            counts={},
            warnings=(),
            export_root=str(export_dir),
        )

        def override() -> Generator[duckdb.DuckDBPyConnection, None, None]:
            yield from fixture_connection(db)

        app.dependency_overrides[dashboard._get_conn] = override
        try:
            async with AsyncClient(
                transport=ASGITransport(app=app), base_url="http://test"
            ) as client:
                yield client, ids
        finally:
            app.dependency_overrides.pop(dashboard._get_conn, None)
    finally:
        db.close()


@pytest.mark.asyncio
async def test_workout_detail_resolves_route_from_recorded_export_root(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A real import root makes the stored route renderable at the HTTP boundary."""
    monkeypatch.setenv("TTI_APP_STATE_PATH", str(tmp_path / "state.sqlite"))
    export_dir = _materialize_export(tmp_path)

    async with _detail_client(export_dir) as (client, _ids):
        response = await client.get("/api/dashboard/workouts/1")
        list_response = await client.get("/api/dashboard/workouts")

    assert response.status_code == 200
    body = response.json()
    assert body["route"]["state"] == "available"
    assert body["gps_route"] is not None
    assert body["gps_route"]["coordinates"] == [
        [103.8198, 1.3521],
        [103.8204, 1.3532],
        [103.8210, 1.3545],
    ]
    assert body["route_elevations_m"] == [10.0, 12.0, 11.5]
    assert body["route_elapsed_s"] == [0.0, 60.0, 120.0]
    assert list_response.status_code == 200
    assert all(
        "route_elapsed_s" not in item and "has_saved_route" not in item
        for item in list_response.json()["workouts"]
    )


def test_resolve_export_root_prefers_the_recorded_import_directory(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The recorded root wins over the environment and database-directory fallbacks."""
    from app.api.dashboard import _resolve_export_root

    monkeypatch.setenv("TTI_APP_STATE_PATH", str(tmp_path / "state.sqlite"))
    monkeypatch.setenv("TTI_EXPORT_PATH", str(tmp_path / "unrelated"))
    export_dir = _materialize_export(tmp_path)
    repo = AppStateRepository()
    repo.activate_file(
        export_dir / "export.xml",
        parser_version="v2",
        schema_version="1",
        worker_count=1,
        coverage_start=None,
        coverage_end=None,
        counts={},
        warnings=(),
        export_root=str(export_dir),
    )

    assert _resolve_export_root(repo) == export_dir.resolve()


@pytest.mark.asyncio
async def test_path_workout_detail_timing_independent_of_elevation_and_resilient(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Path GPX detail exposes valid timing without elevation and ignores malformed timing."""
    clear_gpx_route_cache()
    monkeypatch.setenv("TTI_APP_STATE_PATH", str(tmp_path / "state.sqlite"))
    export_dir = _materialize_export(tmp_path)
    route_dir = export_dir / "workout-routes"
    gpx_head = (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1"><trk><trkseg>'
    )
    (route_dir / ROUTE_NAMES[0]).write_text(
        f"{gpx_head}"
        '<trkpt lat="1.3521" lon="103.8198"><time>2026-06-05T07:00:00Z</time></trkpt>'
        '<trkpt lat="1.3532" lon="103.8204"><time>2026-06-05T07:00:45Z</time></trkpt>'
        '<trkpt lat="1.3545" lon="103.8210"><time>2026-06-05T07:01:30Z</time></trkpt>'
        "</trkseg></trk></gpx>",
        encoding="utf-8",
    )
    (route_dir / ROUTE_NAMES[1]).write_text(
        f"{gpx_head}"
        '<trkpt lat="1.3521" lon="103.8198">'
        "<ele>10.0</ele><time>2026-06-08T18:00:00Z</time></trkpt>"
        '<trkpt lat="1.3532" lon="103.8204">'
        "<ele>12.0</ele><time>2026-06-08T18:01:00Z</time></trkpt>"
        '<trkpt lat="1.3545" lon="103.8210">'
        "<ele>11.5</ele><time>2026-06-08T18:00:30Z</time></trkpt>"
        "</trkseg></trk></gpx>",
        encoding="utf-8",
    )

    async with _detail_client(export_dir) as (client, ids):
        run = (await client.get(f"/api/dashboard/workouts/{ids['Running']}")).json()
        ride = (await client.get(f"/api/dashboard/workouts/{ids['Cycling']}")).json()

    assert run["route"]["state"] == "available"
    assert run["route_elevations_m"] is None
    assert run["route_elapsed_s"] == [0.0, 45.0, 90.0]
    assert set(run["route_summary"]) == {"point_count", "distance_meters", "start", "end", "bounds"}
    assert ride["route"]["state"] == "available"
    assert ride["route_elevations_m"] == [10.0, 12.0, 11.5]
    assert ride["route_elapsed_s"] is None


@pytest.mark.asyncio
async def test_workout_detail_serves_legacy_archive_schema_without_path_fallback(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Older archive_routes tables without elapsed_s work over HTTP with no path fallback."""
    monkeypatch.setenv("TTI_APP_STATE_PATH", str(tmp_path / "state.sqlite"))
    monkeypatch.setattr(
        dashboard,
        "parse_gpx_track",
        lambda *_a, **_kw: pytest.fail("ZIP archive must never fall back to path lookup"),
    )
    export_dir = _materialize_export(tmp_path)

    def _seed_legacy(db: duckdb.DuckDBPyConnection, ids: dict[str, int]) -> None:
        db.execute(
            "CREATE TABLE archive_routes (workout_id INTEGER PRIMARY KEY, "
            "state VARCHAR NOT NULL, coords DOUBLE[2][], elevations_m DOUBLE[])"
        )
        db.execute(
            "INSERT INTO archive_routes VALUES "
            "(?, 'available', [[103.8198, 1.3521], [103.8204, 1.3532]], [10.0, 12.0]), "
            "(?, 'excluded', NULL, NULL)",
            [ids["Running"], ids["Cycling"]],
        )

    async with _detail_client(export_dir, after_ingest=_seed_legacy) as (client, ids):
        run = (await client.get(f"/api/dashboard/workouts/{ids['Running']}")).json()
        ride = (await client.get(f"/api/dashboard/workouts/{ids['Cycling']}")).json()

    assert run["route"]["state"] == "available"
    assert run["gps_route"]["coordinates"] == [[103.8198, 1.3521], [103.8204, 1.3532]]
    assert run["route_elevations_m"] == [10.0, 12.0]
    assert run["route_elapsed_s"] is None
    assert ride["route"]["state"] == "excluded"
    assert ride["gps_route"] is None and ride["route_elevations_m"] is None
    assert ride["route_elapsed_s"] is None


def test_workout_detail_model_normalizes_and_drops_malformed_route_elapsed_s() -> None:
    """WorkoutDetail drops malformed or unaligned timing to None without failing validation."""

    def _payload(n: int = 3, **overrides: object) -> dict[str, object]:
        return {
            "id": 1,
            "fingerprint": "0123456789abcdef",
            "activity_type": "Running",
            "date": "2026-06-05T07:00:00+08:00",
            "duration_minutes": 10.0,
            "avg_heart_rate": 150,
            "max_heart_rate": 170,
            "distance_meters": 2000.0,
            "energy_burned_kj": 500.0,
            "elevation_ascent_meters": 10.0,
            "source_name": "Watch",
            "gps_route": {"type": "LineString", "coordinates": [[103.8, 1.3]] * n},
            "route_elevations_m": [float(i) for i in range(n)],
            "route": {"state": "available", "message": "Route data is available."},
            **overrides,
        }

    ok = WorkoutDetail.model_validate(_payload(2, route_elapsed_s=[-0.0, 1e-6]))
    assert ok.route_elapsed_s is not None
    assert ok.route_elapsed_s == [0.0, 1e-6] and copysign(1.0, ok.route_elapsed_s[0]) == 1.0
    max_seq = [float(i) for i in range(MAX_ROUTE_POINTS)]
    assert (
        WorkoutDetail.model_validate(
            _payload(MAX_ROUTE_POINTS, route_elevations_m=None, route_elapsed_s=max_seq)
        ).route_elapsed_s
        == max_seq
    )

    bad_cases: tuple[tuple[object, int, dict[str, object]], ...] = (
        ([], 3, {}),
        (None, 3, {}),
        ([0, 1], 3, {}),
        ([0, 1, 2, 3], 3, {}),
        ([False, True, 2], 3, {}),
        (["0", "1", "2"], 3, {}),
        ([0, None, 3], 3, {}),
        ({}, 3, {}),
        ([0, 3, 2], 3, {}),
        ([0, 1, 1], 3, {}),
        ([-1, 0, 1], 3, {}),
        ([1, 2, 3], 3, {}),
        ([0, float("nan"), 2], 3, {}),
        ([0, 1, float("inf")], 3, {}),
        ([0, 1, 10**512], 3, {}),
        ([0], 1, {}),
        (list(range(MAX_ROUTE_POINTS + 1)), MAX_ROUTE_POINTS + 1, {}),
        ([0, 1, 2], 3, {"gps_route": None}),
        ([0, 1, 2], 3, {"gps_route": {"coordinates": [[1.0, 2.0, 3.0]] * 3}}),
    )
    for bad_elapsed, n, extra in bad_cases:
        base = _payload(n, **extra)
        ref = WorkoutDetail.model_validate(base).model_dump(exclude={"route_elapsed_s"})
        detail = WorkoutDetail.model_validate({**base, "route_elapsed_s": bad_elapsed})
        assert detail.route_elapsed_s is None
        assert detail.model_dump(exclude={"route_elapsed_s"}) == ref


@pytest.mark.asyncio
async def test_path_workout_detail_reports_parts_and_refuses_unrepresentable_tracks(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Export-directory routes split at <trkseg>; too many parts read as unavailable."""
    clear_gpx_route_cache()
    monkeypatch.setenv("TTI_APP_STATE_PATH", str(tmp_path / "state.sqlite"))
    export_dir = _materialize_export(tmp_path)
    route_dir = export_dir / "workout-routes"
    head = '<gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1"><trk>'
    pair = '<trkpt lat="1.3521" lon="103.8198"/><trkpt lat="1.3532" lon="103.8204"/>'
    (route_dir / ROUTE_NAMES[0]).write_text(
        f"{head}<trkseg>{pair}</trkseg><trkseg>"
        '<trkpt lat="1.3545" lon="103.8372"/></trkseg></trk></gpx>',
        encoding="utf-8",
    )
    (route_dir / ROUTE_NAMES[1]).write_text(
        f"{head}{f'<trkseg>{pair}</trkseg>' * 251}</trk></gpx>", encoding="utf-8"
    )

    async with _detail_client(export_dir) as (client, ids):
        run = (await client.get(f"/api/dashboard/workouts/{ids['Running']}")).json()
        ride = (await client.get(f"/api/dashboard/workouts/{ids['Cycling']}")).json()
        listing = (await client.get("/api/dashboard/workouts")).json()

    assert run["route"]["state"] == "available"
    assert run["route_segment_starts"] == [2]
    assert run["route_summary"]["distance_meters"] == 139.3  # the 1.9 km jump is excluded
    assert ride["route"] == {"state": "invalid", "message": "The saved route could not be read."}
    assert ride["gps_route"] is None and ride["route_summary"] is None
    assert "route_segment_starts" not in ride
    assert all(
        "route_segment_starts" not in item and "has_saved_route" not in item
        for item in listing["workouts"]
    )


@pytest.mark.asyncio
async def test_archive_part_lists_fail_closed_over_http(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A malformed stored part list never becomes a joined route or a list signal."""
    monkeypatch.setenv("TTI_APP_STATE_PATH", str(tmp_path / "state.sqlite"))
    monkeypatch.setattr(
        dashboard,
        "parse_gpx_track",
        lambda *_a, **_kw: pytest.fail("ZIP archive must never fall back to path lookup"),
    )
    export_dir = _materialize_export(tmp_path)

    def _seed(db: duckdb.DuckDBPyConnection, ids: dict[str, int]) -> None:
        db.execute(
            "CREATE TABLE archive_routes (workout_id INTEGER PRIMARY KEY, state VARCHAR NOT NULL, "
            "coords DOUBLE[2][], elevations_m DOUBLE[], elapsed_s DOUBLE[], "
            "segment_starts INTEGER[])"
        )
        coords = [[103.8198, 1.3521], [103.8204, 1.3532], [103.8372, 1.3545]]
        db.executemany(
            "INSERT INTO archive_routes VALUES (?, 'available', ?, NULL, ?, ?)",
            [
                [ids["Running"], coords, [0.0, 30.0, 1560.0], [2]],
                [ids["Cycling"], coords, [0.0, 30.0, 1560.0], None],
            ],
        )

    async with _detail_client(export_dir, after_ingest=_seed) as (client, ids):
        run = (await client.get(f"/api/dashboard/workouts/{ids['Running']}")).json()
        ride = (await client.get(f"/api/dashboard/workouts/{ids['Cycling']}")).json()
        listing = (await client.get("/api/dashboard/workouts")).json()

    assert run["route_segment_starts"] == [2] and run["route_elapsed_s"] == [0.0, 30.0, 1560.0]
    assert run["route_summary"]["distance_meters"] == 139.3
    assert ride["route"]["state"] == "invalid" and ride["gps_route"] is None
    assert "route_segment_starts" not in ride and ride["route_elapsed_s"] is None
    saved = {w["id"] for w in listing["workouts"] if w.get("has_saved_route")}
    assert saved == {ids["Running"]}


def test_workout_detail_model_rejects_part_starts_that_do_not_index_the_route() -> None:
    """Valid part starts serialize; one part is omitted; malformed starts fail validation."""
    payload: dict[str, object] = {
        "id": 1,
        "fingerprint": "0123456789abcdef",
        "activity_type": "Running",
        "date": "2026-06-05T07:00:00+08:00",
        "duration_minutes": 10.0,
        "avg_heart_rate": None,
        "max_heart_rate": None,
        "distance_meters": 2000.0,
        "energy_burned_kj": None,
        "elevation_ascent_meters": None,
        "source_name": "Watch",
        "gps_route": {"type": "LineString", "coordinates": [[103.8, 1.3]] * 3},
        "route": {"state": "available", "message": "Route data is available."},
    }
    plain = WorkoutDetail.model_validate(payload).model_dump(mode="json")
    assert "route_segment_starts" not in plain
    split = WorkoutDetail.model_validate({**payload, "route_segment_starts": (1, 2)})
    assert split.model_dump(mode="json") == {**plain, "route_segment_starts": [1, 2]}
    for one_part in ([], None):
        detail = WorkoutDetail.model_validate({**payload, "route_segment_starts": one_part})
        assert detail.model_dump(mode="json") == plain
    no_route = {**payload, "gps_route": None, "route_segment_starts": [1]}
    assert "route_segment_starts" not in WorkoutDetail.model_validate(no_route).model_dump()
    for bad in ([0], [3], [2, 1], [1, 1], [True], [1.0], ["1"], [None], "1", {"1": 1}):
        with pytest.raises(ValidationError):
            WorkoutDetail.model_validate({**payload, "route_segment_starts": bad})


@pytest.mark.asyncio
async def test_path_workout_detail_reports_full_track_distance_only_when_sampled(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    clear_gpx_route_cache()
    monkeypatch.setenv("TTI_APP_STATE_PATH", str(tmp_path / "state.sqlite"))
    export_dir = _materialize_export(tmp_path)
    points = "".join(
        f'<trkpt lat="{1.35 + i * 1e-4 + (3e-5 if i % 4 < 2 else 0):.6f}" '
        f'lon="{103.8 + i * 1e-4:.6f}"/>'
        for i in range(1200)
    )
    (export_dir / "workout-routes" / ROUTE_NAMES[0]).write_text(
        '<gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1"><trk><trkseg>'
        f"{points}</trkseg></trk></gpx>",
        encoding="utf-8",
    )

    async with _detail_client(export_dir) as (client, ids):
        run = (await client.get(f"/api/dashboard/workouts/{ids['Running']}")).json()
        ride = (await client.get(f"/api/dashboard/workouts/{ids['Cycling']}")).json()

    distances = run["route_track_distance_m"]
    assert len(distances) == MAX_ROUTE_POINTS and distances[0] == 0.0
    assert run["route_summary"]["distance_meters"] == distances[-1]
    assert ride["route"]["state"] == "available" and "route_track_distance_m" not in ride


def test_workout_detail_model_keeps_only_consistent_track_distances() -> None:
    coords = [[103.8 + i * 1e-4, 1.3] for i in range(MAX_ROUTE_POINTS)]
    distances = [0.0]
    for first, second in pairwise(coords):
        distances.append(round(distances[-1] + haversine_m(first, second), 1))
    payload: dict[str, object] = {
        "id": 1,
        "fingerprint": "0123456789abcdef",
        "activity_type": "Running",
        "date": "2026-06-05T07:00:00+08:00",
        "duration_minutes": 10.0,
        "avg_heart_rate": None,
        "max_heart_rate": None,
        "distance_meters": 2000.0,
        "energy_burned_kj": None,
        "elevation_ascent_meters": None,
        "source_name": "Watch",
        "gps_route": {"type": "LineString", "coordinates": coords},
        "route": {"state": "available", "message": "Route data is available."},
    }
    plain = WorkoutDetail.model_validate(payload).model_dump(mode="json")
    assert "route_track_distance_m" not in plain
    kept = WorkoutDetail.model_validate({**payload, "route_track_distance_m": distances})
    assert kept.model_dump(mode="json") == {**plain, "route_track_distance_m": distances}
    for bad in (distances[::-1], distances[:-1], [*distances[:-1], float("nan")], "0"):
        dropped = WorkoutDetail.model_validate({**payload, "route_track_distance_m": bad})
        assert dropped.model_dump(mode="json") == plain
    # A part start must repeat the previous value exactly.
    split = {**payload, "route_segment_starts": [250], "route_track_distance_m": distances}
    assert WorkoutDetail.model_validate(split).route_track_distance_m is None
    # Malformed geometry drops the distances instead of failing the response.
    for bad_coords in ([[103.8]] * MAX_ROUTE_POINTS, [[0.0, 90.1]] * MAX_ROUTE_POINTS):
        odd = {**payload, "gps_route": {"type": "LineString", "coordinates": bad_coords}}
        detail = WorkoutDetail.model_validate({**odd, "route_track_distance_m": distances})
        assert detail.route_track_distance_m is None
