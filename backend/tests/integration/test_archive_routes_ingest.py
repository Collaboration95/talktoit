"""Synthetic ZIP retention through canonical ingestion and read-only reopening."""

import math
import shutil
import zipfile
from datetime import UTC, datetime, timedelta
from pathlib import Path

import duckdb
import pytest

from app.db.queries import get_saved_archive_route_workout_ids
from app.db.schema import SQL_CREATE_TABLES
from app.ingest.archive_routes import ArchiveRoute, read_archive_route, store_archive_routes
from app.ingest.coordinator import ingest_v2
from app.ingest.gpx import MAX_ROUTE_POINTS, GpxTrack, parse_gpx_track, parse_gpx_track_bytes
from app.ingest.parser import ingest as ingest_legacy
from app.models.templates import GpsRoute

_FIXTURES = Path(__file__).resolve().parent.parent / "fixtures"
_ROUTE = _FIXTURES / "route.gpx"
_GPX_START = '<gpx xmlns="http://www.topografix.com/GPX/1/1"><trk><name>Morning Run</name><trkseg>'
_COUNTS = {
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
def _isolate_env(monkeypatch, tmp_path):
    for key in ("TTI_DB_PATH", "TTI_INGEST_SHARDS", "TTI_APP_STATE_PATH"):
        monkeypatch.setenv(key, str(tmp_path / key.lower()))


@pytest.mark.parametrize("mode", ["v2", "legacy"])
def test_zip_preserves_export_rows_and_survives_source_deletion(mode, tmp_path):
    inputs = tmp_path / mode
    inputs.mkdir()
    xml_path = inputs / "export.xml"
    shutil.copy(_FIXTURES / "sample.xml", xml_path)
    zip_path = inputs / "export.zip"
    prefix = "apple_health_export"
    run_ref = "/workout-routes/route_2026-06-05_7.00am.gpx"
    cycle_ref = "/workout-routes/route_2026-06-08_6.00pm.gpx"
    start = datetime(2026, 6, 5, 7, 0, 0, tzinfo=UTC)
    pts = [(round(1 + i * 1e-4, 6), round(103 + i * 1e-4, 6), 10 + i * 0.5) for i in range(600)]
    body = "".join(
        f'<trkpt lat="{la}" lon="{lo}"><ele>{e}</ele>'
        f"<time>{(start + timedelta(seconds=i)).strftime('%Y-%m-%dT%H:%M:%SZ')}</time></trkpt>"
        for i, (la, lo, e) in enumerate(pts)
    )
    large = f'<?xml version="1.0"?>{_GPX_START}{body}</trkseg></trk></gpx>'.encode()
    with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.write(xml_path, f"{prefix}/export.xml")
        zf.writestr(prefix + run_ref, large if mode == "v2" else _ROUTE.read_bytes())
        zf.writestr(prefix + cycle_ref, b"<gpx><broken")

    db_path = str(tmp_path / f"{mode}.duckdb")
    with duckdb.connect(db_path) as conn:
        if mode == "v2":
            ingest_v2(xml_path=xml_path, db=conn, n_workers=1)
        else:
            ingest_legacy(str(xml_path), conn)
        before = {t: conn.table(t).order("ALL").fetchall() for t in _COUNTS}
        assert {table: len(rows) for table, rows in before.items()} == _COUNTS
        assert any(r[1:3] == ("Running", 45.5) for r in before["workouts"])
        ids = dict(conn.execute("SELECT activity_type, id FROM workouts").fetchall())
        assert read_archive_route(conn, ids["Running"]) is None
        seen: list[str] = []
        with zipfile.ZipFile(zip_path) as zf:

            def _reader(ref: str) -> bytes | None:
                seen.append(ref)
                return zf.read(prefix + ref)

            assert store_archive_routes(conn, _reader) == 1
        assert sorted(seen) == sorted([run_ref, cycle_ref])
        assert {t: conn.table(t).order("ALL").fetchall() for t in _COUNTS} == before
        rows = conn.execute("SELECT * FROM archive_routes").fetchall()
        assert all(not isinstance(v, (bytes, bytearray, memoryview)) for r in rows for v in r)
        assert all(
            tag not in str(rows)
            for tag in ("<gpx", "Morning Run", ".gpx", "workout-routes", "2026-06-05", "T07:")
        )

    shutil.rmtree(inputs)
    assert not xml_path.exists() and not zip_path.exists()
    with duckdb.connect(db_path, read_only=True) as ro:
        assert {t: ro.table(t).order("ALL").fetchall() for t in _COUNTS} == before
        run_res = read_archive_route(ro, ids["Running"])
        if mode == "v2":
            assert run_res and run_res.state == "available" and run_res.track
            indices = [round(i * 599 / (MAX_ROUTE_POINTS - 1)) for i in range(MAX_ROUTE_POINTS)]
            assert run_res.track.route.coordinates == [[pts[k][1], pts[k][0]] for k in indices]
            assert run_res.track.elevations_m == [pts[k][2] for k in indices]
            assert run_res.track.elapsed_s == [float(k) for k in indices]
        else:
            assert run_res == ArchiveRoute(parse_gpx_track(_ROUTE), "available")
            assert run_res and run_res.track and run_res.track.elapsed_s == [0.0, 60.0, 120.0]
        assert read_archive_route(ro, ids["Cycling"]) == ArchiveRoute(None, "invalid")
        assert read_archive_route(ro, ids["TraditionalStrengthTraining"]) == ArchiveRoute(
            None, "missing"
        )


def test_archive_routes_empty_and_blank_db_states():
    for with_schema in (False, True):
        with duckdb.connect(":memory:") as conn:
            if with_schema:
                conn.execute(SQL_CREATE_TABLES)
            assert read_archive_route(conn, 1) is None
            assert store_archive_routes(conn, None if with_schema else (lambda _p: None)) == 0
            assert read_archive_route(conn, 1) == ArchiveRoute(None, "missing")


@pytest.mark.parametrize("opt_out", [True, False])
def test_archive_routes_in_memory_resolution_and_opt_out(opt_out):
    gpx = _ROUTE.read_bytes()
    other = f'{_GPX_START}<trkpt lat="9" lon="109"/></trkseg></trk></gpx>'.encode()
    payloads = {"A_OK": gpx, "b_ok": gpx, "a_ok": other, "none": None, "m_none": None}
    calls: list[str] = []

    def _read(ref: str) -> bytes | None:
        calls.append(ref)
        if ref == "err":
            raise ValueError("secret_err")
        return payloads.get(ref, b"<bad")

    refs = {1: (None, "", "  ", "a_bad", "b_ok"), 2: ("dup", "dup"), 3: ("a_ok", "A_OK")}
    refs |= {4: ("err",), 5: ("none",), 6: ("m_none", "n_bad"), 8: ("  ", "\t\u00a0\t")}
    rows = [(workout, path) for workout, paths in refs.items() for path in paths]
    with duckdb.connect(":memory:") as conn:
        conn.execute(SQL_CREATE_TABLES)
        # ZIP member names are case-sensitive even in a case-insensitive database.
        conn.execute("SET default_collation = 'nocase'")
        conn.execute(
            "INSERT INTO workouts (id,activity_type,source_name,start_date,end_date) "
            "SELECT i,'Run','Watch','2026-06-05','2026-06-05' FROM range(1,9) t(i)"
        )
        conn.executemany("INSERT INTO workout_routes (workout_id, file_path) VALUES (?, ?)", rows)
        if opt_out:
            assert store_archive_routes(conn, None) == 0
            got = [read_archive_route(conn, i) for i in (1, 7, 8)]
            assert got == [ArchiveRoute(None, s) for s in ("excluded", "missing", "missing")]
            stored = conn.execute(
                "SELECT state, coords, elevations_m, elapsed_s FROM archive_routes"
            ).fetchall()
            assert stored and all(row == ("excluded", None, None, None) for row in stored)
            return
        assert store_archive_routes(conn, _read) == 2
        assert calls == ["a_bad", "b_ok", "dup", "A_OK", "err", "none", "m_none", "n_bad"]
        expected = ArchiveRoute(parse_gpx_track(_ROUTE), "available")
        assert read_archive_route(conn, 1) == expected == read_archive_route(conn, 3)
        got = [read_archive_route(conn, i) for i in (2, 4, 5, 6, 7)]
        states = ("invalid", "invalid", "missing", "invalid", "missing")
        assert got == [ArchiveRoute(None, s) for s in states]
        assert "secret_err" not in str(conn.execute("SELECT * FROM archive_routes").fetchall())


@pytest.mark.parametrize("opt_out", [False, True])
def test_archive_routes_store_recorded_parts_without_joining(opt_out):
    def track(*segments: str) -> bytes:
        body = "</trkseg><trkseg>".join(segments)
        return f"{_GPX_START}{body}</trkseg></trk></gpx>".encode()

    pair = '<trkpt lat="1" lon="103"/><trkpt lat="1.001" lon="103"/>'
    payloads = {
        "parts": track(pair, '<trkpt lat="1.02" lon="103"/>'),
        "one": track(pair),
        "fragmented": track(*[pair] * 251),
        "broken": b"<gpx><broken",
    }
    with duckdb.connect(":memory:") as conn:
        conn.execute(SQL_CREATE_TABLES)
        conn.execute(
            "INSERT INTO workouts (id,activity_type,source_name,start_date,end_date) "
            "SELECT i,'Run','Watch','2026-06-05','2026-06-05' FROM range(1,5) t(i)"
        )
        conn.executemany(
            "INSERT INTO workout_routes (workout_id, file_path) VALUES (?, ?)",
            list(enumerate(payloads, start=1)),
        )
        saved = store_archive_routes(conn, None if opt_out else payloads.get)
        stored = dict(
            conn.execute("SELECT workout_id, segment_starts FROM archive_routes").fetchall()
        )
        ids = [1, 2, 3, 4]
        if opt_out:
            assert saved == 0 and stored == dict.fromkeys(ids)
            assert {read_archive_route(conn, i) for i in ids} == {ArchiveRoute(None, "excluded")}
            assert get_saved_archive_route_workout_ids(conn, ids) == frozenset()
            return
        # One part is an explicit empty list, so a NULL on an available row is detectably bad.
        assert saved == 2 and stored == {1: [2], 2: [], 3: None, 4: None}
        first, second = read_archive_route(conn, 1), read_archive_route(conn, 2)
        assert first and first.track and first.track.segment_starts == (2,)
        assert first.track.route.coordinates == [[103.0, 1.0], [103.0, 1.001], [103.0, 1.02]]
        assert second and second.track and second.track.segment_starts is None
        assert [read_archive_route(conn, i) for i in (3, 4)] == [ArchiveRoute(None, "invalid")] * 2
        assert get_saved_archive_route_workout_ids(conn, ids) == frozenset({1, 2})


def test_archive_track_distances_round_trip_and_drop_when_inconsistent():
    def track(n: int, *, split: int | None = None) -> bytes:
        points = [
            f'<trkpt lat="{1 + i * 1e-4 + (2e-5 if i % 2 else 0):.6f}" lon="{103 + i * 1e-4:.6f}"/>'
            for i in range(n)
        ]
        if split is not None:
            points.insert(split, "</trkseg><trkseg>")
        return f"{_GPX_START}{''.join(points)}</trkseg></trk></gpx>".encode()

    payloads = {"sampled": track(600, split=300), "small": track(300)}
    with duckdb.connect(":memory:") as conn:
        conn.execute(SQL_CREATE_TABLES)
        conn.execute(
            "INSERT INTO workouts (id,activity_type,source_name,start_date,end_date) "
            "SELECT i,'Run','Watch','2026-06-05','2026-06-05' FROM range(1,3) t(i)"
        )
        conn.executemany(
            "INSERT INTO workout_routes (workout_id, file_path) VALUES (?, ?)",
            list(enumerate(payloads, start=1)),
        )
        assert store_archive_routes(conn, payloads.get) == 2
        expected = parse_gpx_track_bytes(payloads["sampled"])
        assert expected and expected.track_distance_m and expected.segment_starts == (250,)
        assert read_archive_route(conn, 1) == ArchiveRoute(expected, "available")
        small = read_archive_route(conn, 2)
        assert small and small.track and small.track.track_distance_m is None
        stored = conn.execute(
            "SELECT track_distance_m FROM archive_routes ORDER BY workout_id"
        ).fetchall()
        assert stored == [(list(expected.track_distance_m),), (None,)]

        good = list(expected.track_distance_m)
        unchanged = ArchiveRoute(GpxTrack(expected.route, segment_starts=(250,)), "available")
        for bad in (
            good[::-1],
            good[:-1],
            [*good[:-1], float("nan")],
            [*good[:250], 0.0, *good[251:]],
        ):
            conn.execute(
                "UPDATE archive_routes SET track_distance_m = ? WHERE workout_id = 1", [bad]
            )
            # Distances are dropped; the route, its parts and the list signal stay intact.
            assert read_archive_route(conn, 1) == unchanged
            assert get_saved_archive_route_workout_ids(conn, [1]) == frozenset({1})
        conn.execute(
            "UPDATE archive_routes SET track_distance_m = ? WHERE workout_id = 1",
            [[-0.0, *good[1:]]],
        )
        signed = read_archive_route(conn, 1)
        assert signed and signed.track and signed.track.track_distance_m is not None
        assert signed.track.track_distance_m == tuple(good)
        assert math.copysign(1.0, signed.track.track_distance_m[0]) == 1.0

        # Older tables lack the column; a foreign type is never read.
        for ddl in (
            "ALTER TABLE archive_routes DROP COLUMN track_distance_m",
            "ALTER TABLE archive_routes ADD COLUMN track_distance_m VARCHAR",
        ):
            conn.execute(ddl)
            assert read_archive_route(conn, 1) == unchanged


@pytest.mark.parametrize("temporary", [False, True])
def test_staging_never_replaces_an_existing_table(temporary):
    with duckdb.connect(":memory:") as conn:
        conn.execute(
            "CREATE TEMP TABLE archive_routes(value INTEGER)"
            if temporary
            else "CREATE TABLE archive_routes(value INTEGER)"
        )
        conn.execute("INSERT INTO archive_routes VALUES (42)")
        with pytest.raises(duckdb.CatalogException):
            store_archive_routes(conn, None)
        assert conn.execute("SHOW TABLES").fetchall() == [("archive_routes",)]
        assert conn.execute("SELECT * FROM archive_routes").fetchall() == [(42,)]
        if not temporary:
            with pytest.raises(duckdb.BinderException):
                read_archive_route(conn, 1)


def test_multiple_batches_preserve_2d_tracks_and_reject_damaged_rows():
    payload = f'{_GPX_START}<trkpt lon="3" lat="2"/></trkseg></trk></gpx>'.encode()
    with duckdb.connect(":memory:") as conn:
        conn.execute("CREATE TABLE workouts AS SELECT i AS id FROM range(70) t(i)")
        conn.execute(
            "CREATE TABLE workout_routes AS SELECT i AS workout_id, i::VARCHAR AS file_path "
            "FROM range(71) t(i)"
        )
        seen = []

        def reader(ref):
            seen.append(ref)
            return payload

        assert store_archive_routes(conn, reader) == 70
        assert "70" not in seen
        assert read_archive_route(conn, 70) == ArchiveRoute(None, "missing")
        for workout_id in (0, 32, 69):
            result = read_archive_route(conn, workout_id)
            assert result and result.track and result.track.route.coordinates == [[3, 2]]
            assert result.track.elevations_m is None
            assert result.track.elapsed_s is None
        conn.execute("UPDATE archive_routes SET coords = [[181, 1]] WHERE workout_id = 0")
        conn.execute("UPDATE archive_routes SET elevations_m = [1, 2] WHERE workout_id = 1")
        conn.execute("UPDATE archive_routes SET coords = [] WHERE workout_id = 2")
        for workout_id in (0, 1, 2):
            assert read_archive_route(conn, workout_id) == ArchiveRoute(None, "invalid")


def test_archive_routes_legacy_schema_and_view_guard():
    coords = [[103.8, 1.3], [103.9, 1.4]]
    with duckdb.connect(":memory:") as conn:
        conn.execute(
            "CREATE VIEW archive_routes AS SELECT 1 AS workout_id, 'available' AS state, "
            "[[103.8, 1.3], [103.9, 1.4]]::DOUBLE[2][] AS coords, "
            "[10.0, 12.0]::DOUBLE[] AS elevations_m"
        )
        assert read_archive_route(conn, 1) is None
        conn.execute("DROP VIEW archive_routes")
        conn.execute(
            "CREATE TABLE archive_routes (workout_id INTEGER PRIMARY KEY, "
            "state VARCHAR NOT NULL, coords DOUBLE[2][], elevations_m DOUBLE[])"
        )
        conn.execute(
            "INSERT INTO archive_routes VALUES "
            "(1, 'available', [[103.8, 1.3], [103.9, 1.4]], [10.0, 12.0]), "
            "(2, 'available', [[103.8, 1.3], [103.9, 1.4]], NULL), "
            "(3, 'excluded', NULL, NULL), (4, 'invalid', NULL, NULL)"
        )
        assert read_archive_route(conn, 1) == ArchiveRoute(
            GpxTrack(GpsRoute(type="LineString", coordinates=coords), [10.0, 12.0], None),
            "available",
        )
        assert read_archive_route(conn, 2) == ArchiveRoute(
            GpxTrack(GpsRoute(type="LineString", coordinates=coords), None, None),
            "available",
        )
        assert [read_archive_route(conn, i) for i in (3, 4, 99)] == [
            ArchiveRoute(None, s) for s in ("excluded", "invalid", "missing")
        ]


def test_archive_routes_malformed_or_non_numeric_elapsed_preserves_geometry():
    coords3 = [[103.8, 1.3], [103.81, 1.31], [103.82, 1.32]]
    elev3 = [10.0, 12.0, 11.5]
    bad_arrays: tuple[list[float | None], ...] = (
        [],
        [0.0],
        [0.0, 60.0],
        [0.0, 60.0, 120.0, 180.0],
        [1.0, 60.0, 120.0],
        [-1.0, 60.0, 120.0],
        [0.0, 60.0, 60.0],
        [0.0, 60.0, 30.0],
        [0.0, None, 120.0],
        [0.0, float("nan"), 120.0],
        [0.0, float("inf"), 120.0],
        [0.0, float("-inf"), 120.0],
    )
    with duckdb.connect(":memory:") as conn:
        conn.execute(
            "CREATE TABLE archive_routes (workout_id INTEGER PRIMARY KEY, "
            "state VARCHAR NOT NULL, coords DOUBLE[2][], elevations_m DOUBLE[], elapsed_s DOUBLE[])"
        )
        expected = ArchiveRoute(
            GpxTrack(GpsRoute(type="LineString", coordinates=coords3), elev3, None), "available"
        )
        for wid, raw_elapsed in enumerate(bad_arrays, start=1):
            conn.execute(
                "INSERT INTO archive_routes VALUES (?, 'available', "
                "[[103.8, 1.3], [103.81, 1.31], [103.82, 1.32]], [10.0, 12.0, 11.5], ?)",
                [wid, raw_elapsed],
            )
            assert read_archive_route(conn, wid) == expected
        conn.execute(
            "INSERT INTO archive_routes VALUES "
            "(100, 'available', [[103.8, 1.3]], [10.0], [0.0]::DOUBLE[]), "
            "(101, 'available', [[103.8, 1.3], [103.81, 1.31], [103.82, 1.32]], "
            "NULL, [0.0, 30.0, 90.0]::DOUBLE[])"
        )
        assert read_archive_route(conn, 100) == ArchiveRoute(
            GpxTrack(GpsRoute(type="LineString", coordinates=[[103.8, 1.3]]), [10.0], None),
            "available",
        )
        assert read_archive_route(conn, 101) == ArchiveRoute(
            GpxTrack(GpsRoute(type="LineString", coordinates=coords3), None, [0.0, 30.0, 90.0]),
            "available",
        )

    coords2 = [[103.8, 1.3], [103.81, 1.31]]
    expected2 = ArchiveRoute(
        GpxTrack(GpsRoute(type="LineString", coordinates=coords2), [10.0, 12.0], None), "available"
    )
    for ddl, bad_val in (
        ("elapsed_s BOOLEAN[]", [False, True]),
        ("elapsed_s VARCHAR[]", ["0", "60"]),
        ("elapsed_s VARCHAR", "0,60"),
        ("elapsed_s DOUBLE", 0.0),
        # An invalid extension must not trigger Python timedelta overflow on fetch.
        ("elapsed_s INTERVAL[]", ["0 days", "2000000000 days"]),
    ):
        with duckdb.connect(":memory:") as conn:
            conn.execute(
                "CREATE TABLE archive_routes (workout_id INTEGER PRIMARY KEY, "
                f"state VARCHAR NOT NULL, coords DOUBLE[2][], elevations_m DOUBLE[], {ddl})"
            )
            conn.execute(
                "INSERT INTO archive_routes VALUES "
                "(1, 'available', [[103.8, 1.3], [103.81, 1.31]], [10.0, 12.0], ?)",
                [bad_val],
            )
            assert read_archive_route(conn, 1) == expected2
