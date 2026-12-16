"""End-to-end Apple Health ZIP imports on disposable data, with real worker handoff."""

from __future__ import annotations

import asyncio
import io
import json
import logging
import math
import sys
from itertools import pairwise
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

import pytest
from httpx import ASGITransport, AsyncClient

from app.api import dashboard, imports
from app.db.connection import dataset_snapshot
from app.db.dataset_lifecycle import DatasetLifecycle
from app.main import create_app
from app.state.app_state import AppStateRepository
from app.state.import_artifacts import INVALID_ARCHIVE, load_jobs, safe_report

FIXTURES = Path(__file__).parents[1] / "fixtures"
RUN = "workout-routes/route_2026-06-05_7.00am.gpx"
RIDE = "workout-routes/route_2026-06-08_6.00pm.gpx"


def _archive(
    *,
    has_xml: bool = True,
    has_ride: bool = True,
    run_gpx: str | bytes | None = None,
    ride_gpx: str | bytes = "<not-a-track/>",
) -> bytes:
    stream = io.BytesIO()
    with ZipFile(stream, "w", compression=ZIP_DEFLATED) as archive:
        if has_xml:
            archive.write(FIXTURES / "sample.xml", "apple_health_export/export.xml")
        if run_gpx is None:
            archive.write(FIXTURES / "route.gpx", "apple_health_export/" + RUN)
        else:
            archive.writestr("apple_health_export/" + RUN, run_gpx)
        if has_ride:
            archive.writestr("apple_health_export/" + RIDE, ride_gpx)
        archive.writestr("apple_health_export/export_cda.xml", "excluded document marker")
        archive.writestr("apple_health_export/electrocardiograms/test.csv", "excluded ECG marker")
    return stream.getvalue()


@pytest.fixture(autouse=True)
def _isolate(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("TTI_DB_PATH", str(tmp_path / "health.duckdb"))
    monkeypatch.setenv("TTI_APP_STATE_PATH", str(tmp_path / "state.sqlite"))
    monkeypatch.setenv("TTI_LOCAL_AUTOSTART", "0")
    monkeypatch.setenv("TTI_PROVIDER_MODE", "local_only")
    monkeypatch.setenv("TTI_INGEST_WORKERS", "1")
    monkeypatch.setattr(imports, "import_jobs", imports.ImportJobManager())


async def _post(client: AsyncClient, payload: bytes, query: str = ""):
    async def chunks():
        # Header bytes can straddle multiple network chunks.
        yield payload[:1]
        yield payload[1:3]
        yield payload[3:]

    started = await client.post("/api/imports?filename=export.ZIP" + query, content=chunks())
    assert started.status_code == 202, started.text
    job_id = started.json()["id"]
    await asyncio.wait_for(asyncio.gather(*imports.import_jobs._tasks), timeout=45)
    response = await client.get(f"/api/imports/{job_id}")
    assert response.status_code == 200
    assert "workout-routes" not in response.text
    assert "apple_health_export" not in response.text
    return response.json()


def _assert_no_staged_files(root: Path):
    for pattern in ("*.zip", "*.xml", "*.gpx", "*.csv", "*.parquet"):
        assert not list(root.rglob(pattern))


@pytest.mark.asyncio
@pytest.mark.parametrize(("include", "has_ride"), [(False, True), (True, True), (True, False)])
async def test_zip_consent_and_route_samples_follow_the_dataset(
    tmp_path, monkeypatch, include, has_ride
):
    def unexpected_path(*_args, **_kwargs):
        pytest.fail("Archive workout references must never trigger external file lookups")

    monkeypatch.setattr(dashboard, "parse_gpx_track", unexpected_path)
    async with AsyncClient(
        transport=ASGITransport(app=create_app()), base_url="http://test"
    ) as client:
        job = await _post(
            client, _archive(has_ride=has_ride), "&include_routes=true" if include else ""
        )
        assert job["state"] == "succeeded", job
        report = job["report"]
        assert report["source_size_bytes"] == (FIXTURES / "sample.xml").stat().st_size
        assert report["archive"] == {"routes_included": include, "routes_saved": int(include)}
        assert report["counts"]["workouts"] == 3
        assert report["counts"]["workout_routes"] == 2
        assert report["counts"]["records"] == 40
        assert report["coverage_start"] == "2026-06-01"
        assert report["coverage_end"] == "2026-06-10"
        assert load_jobs()[0].report == report
        _assert_no_staged_files(tmp_path)
        with dataset_snapshot() as snapshot:
            assert (
                snapshot.dataset is not None and snapshot.dataset.id == report["dataset_version_id"]
            )
            stored_file = snapshot.database_path
            assert stored_file and stored_file.is_file()

    # Close the app and reopen the published generation. The source ZIP is already gone.
    async with AsyncClient(
        transport=ASGITransport(app=create_app()), base_url="http://test"
    ) as client:
        collection = (await client.get("/api/dashboard/workouts")).json()
        assert all(
            not (
                {"gps_route", "route", "route_summary", "route_elevations_m", "route_elapsed_s"}
                & set(workout)
            )
            for workout in collection["workouts"]
        )
        signaled = {w["activity_type"] for w in collection["workouts"] if "has_saved_route" in w}
        assert signaled == ({"Running"} if include else set())
        if include:
            assert all(
                w["has_saved_route"] is True
                for w in collection["workouts"]
                if w["activity_type"] == "Running"
            )
        details = {}
        for workout in collection["workouts"]:
            response = await client.get(
                f"/api/dashboard/workouts/{workout['id']}",
                params={"fingerprint": workout["fingerprint"]},
            )
            assert response.status_code == 200, response.text
            assert "workout-routes" not in response.text
            details[workout["activity_type"]] = response.json()
        run = details["Running"]
        if include:
            assert run["route"]["state"] == "available"
            assert run["route_elevations_m"] == [10.0, 12.0, 11.5]
            assert run["route_elapsed_s"] == [0.0, 60.0, 120.0]
            assert run["gps_route"]["coordinates"][0] == [103.8198, 1.3521]
            assert set(run["route"].keys()) == {"state", "message"}
            assert set(run["route_summary"].keys()) == {
                "point_count",
                "distance_meters",
                "start",
                "end",
                "bounds",
            }
            assert details["Cycling"]["route"]["state"] == ("invalid" if has_ride else "missing")
            assert details["Cycling"]["gps_route"] is None
            assert details["Cycling"]["route_elapsed_s"] is None
        else:
            assert run["route"]["state"] == "excluded"
            assert (
                run["gps_route"] is None
                and run["route_elevations_m"] is None
                and run["route_elapsed_s"] is None
            )
            assert details["Cycling"]["route"]["state"] == "excluded"
            assert details["Cycling"]["route_elapsed_s"] is None
        assert details["TraditionalStrengthTraining"]["route"]["state"] == "missing"
        assert details["TraditionalStrengthTraining"]["route_elapsed_s"] is None
        deleted = await client.request(
            "DELETE", "/api/settings/health", json={"scope": "health", "confirm": True}
        )
        assert deleted.status_code == 200
        assert not stored_file.exists()
        assert AppStateRepository().get_active() is None


@pytest.mark.asyncio
async def test_invalid_zip_and_over_limit_xml_leave_previous_activation_intact(
    tmp_path, monkeypatch
):
    payload = _archive()
    async with AsyncClient(
        transport=ASGITransport(app=create_app()), base_url="http://test"
    ) as client:
        first = await _post(client, payload, "&include_routes=true")
        assert first["state"] == "succeeded"
        for bad in (_archive(has_xml=False), payload[:56]):
            rejected = await _post(client, bad)
            assert (rejected["state"], rejected["error"]) == ("failed", INVALID_ARCHIVE)
        assert (FIXTURES / "sample.xml").stat().st_size > len(payload)
        with monkeypatch.context() as limited:
            limited.setenv("TTI_IMPORT_MAX_BYTES", str(len(payload) + 1))
            rejected = await _post(client, payload)
            assert rejected["state"] == "failed"
            assert rejected["error"] == INVALID_ARCHIVE
        status = (await client.get("/api/status")).json()
        assert status["dataset"]["id"] == first["report"]["dataset_version_id"]
        _assert_no_staged_files(tmp_path)
        after = await _post(client, payload)
        assert after["state"] == "succeeded"
        assert after["report"]["dataset_version_id"] != status["dataset"]["id"]
        assert after["report"]["archive"]["routes_saved"] == 0
        _assert_no_staged_files(tmp_path)


def test_archive_report_drops_untrusted_fields_and_inconsistent_counts():
    valid = {"routes_included": True, "routes_saved": 1}
    assert safe_report({"archive": {**valid, "path": "private"}}) == {"archive": valid}
    for key in ("workouts", "workout_routes"):
        assert safe_report({"archive": valid, "counts": {key: 0}}) == {"counts": {key: 0}}
    for invalid in (
        {"routes_included": False},
        {"routes_saved": True},
        {"routes_saved": -1},
        {"routes_included": "true"},
    ):
        assert safe_report({"archive": {**valid, **invalid}}) == {}


@pytest.mark.asyncio
async def test_zip_stream_failures_discard_both_owned_files(tmp_path, monkeypatch):
    uri = "/api/imports?filename=export.zip"

    async def interrupted():
        yield b"PK\x03\x04"
        raise ConnectionResetError

    monkeypatch.setattr(imports, "MAX_IMPORT_BYTES", 8)
    async with AsyncClient(
        transport=ASGITransport(app=create_app()), base_url="http://test"
    ) as client:
        for body, expected in ((b"", 422), (b"PK\x03", 422), (b"PK\x03\x0412345", 413)):
            assert (await client.post(uri, content=body)).status_code == expected
            _assert_no_staged_files(tmp_path)
        with pytest.raises(ConnectionResetError):
            await client.post(uri, content=interrupted())
        _assert_no_staged_files(tmp_path)
        assert not imports._UPLOAD_OPERATIONS
        assert not load_jobs()


def test_cli_rejects_route_opt_in_for_xml(tmp_path, monkeypatch, capsys):
    from app.ingest import run

    xml = FIXTURES / "sample.xml"
    monkeypatch.setattr(sys, "argv", ["ingest", str(xml), "--include-routes"])
    with pytest.raises(SystemExit) as raised:
        run.main()
    assert raised.value.code == 2
    assert "only for ZIP exports" in capsys.readouterr().err
    assert not DatasetLifecycle().has_pointer()
    _assert_no_staged_files(tmp_path)


def test_zip_dry_run_does_not_extract_or_activate(tmp_path, monkeypatch, capsys):
    from app.ingest import run

    source = tmp_path / "Health export.zip"
    payload = _archive()
    source.write_bytes(payload)
    monkeypatch.setattr(
        run.HealthArchive, "write_xml", lambda *_: pytest.fail("Dry run extracted XML")
    )
    monkeypatch.setattr(
        sys,
        "argv",
        ["ingest", str(source), "--dry-run-report", "--include-routes", "--workers", "2"],
    )
    run.main()
    report = json.loads(capsys.readouterr().out)
    assert report["source_size_bytes"] == (FIXTURES / "sample.xml").stat().st_size
    assert report["resolved_workers"] == 2
    assert report["activation"] == "not_started"
    assert not DatasetLifecycle().has_pointer()
    assert source.read_bytes() == payload
    assert not list(tmp_path.rglob("*.xml"))


@pytest.mark.asyncio
@pytest.mark.parametrize("legacy", [False, True])
async def test_zip_import_route_elapsed_s_non_disclosure_and_resilience(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    capsys: pytest.CaptureFixture[str],
    legacy: bool,
) -> None:
    """Both v2 and legacy ZIP imports persist timing safely with no diagnostics/log disclosure."""
    from app.ingest import run

    monkeypatch.setattr(
        dashboard,
        "parse_gpx_track",
        lambda *_a, **_kw: pytest.fail("Archive workout references must never trigger path lookup"),
    )
    gpx_head = (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1"><trk><trkseg>'
    )
    run_gpx = (
        f"{gpx_head}"
        '<trkpt lat="1.3521" lon="103.8198"><time>2135-06-05T07:00:00Z</time></trkpt>'
        '<trkpt lat="1.3532" lon="103.8204"><time>2135-06-05T07:00:30Z</time></trkpt>'
        '<trkpt lat="1.3545" lon="103.8210"><time>2135-06-05T07:01:15Z</time></trkpt>'
        "</trkseg></trk></gpx>"
    )
    ride_gpx = (
        f"{gpx_head}"
        '<trkpt lat="1.3521" lon="103.8198">'
        "<ele>10.0</ele><time>2135-06-08T18:00:00Z</time></trkpt>"
        '<trkpt lat="1.3532" lon="103.8204">'
        "<ele>12.0</ele><time>2135-06-08T18:01:00Z</time></trkpt>"
        '<trkpt lat="1.3545" lon="103.8210">'
        "<ele>11.5</ele><time>2135-06-08T18:01:00Z</time></trkpt>"
        "</trkseg></trk></gpx>"
    )
    payload = _archive(run_gpx=run_gpx, ride_gpx=ride_gpx)
    caplog.set_level(logging.DEBUG, logger="app")

    if legacy:
        source = tmp_path / "legacy_export.zip"
        source.write_bytes(payload)
        monkeypatch.setattr(sys, "argv", ["ingest", str(source), "--legacy", "--include-routes"])
        # Keep pytest's capture handlers installed across the in-process CLI import.
        monkeypatch.setattr(run, "configure_logging", lambda **_kwargs: None)
        run.main()
        assert any(record.name == "app.ingest.run" for record in caplog.records)
        import_output = capsys.readouterr().out
        source.unlink()
    else:
        async with AsyncClient(
            transport=ASGITransport(app=create_app()), base_url="http://test"
        ) as client:
            job = await _post(client, payload, "&include_routes=true")
            assert job["state"] == "succeeded", job
            assert job["report"]["archive"] == {"routes_included": True, "routes_saved": 2}
            import_output = json.dumps(job)

    with dataset_snapshot() as snapshot:
        rows = snapshot.connection.execute("SELECT * FROM archive_routes").fetchall()
        assert "2135-06-" not in str(rows)

    async with AsyncClient(
        transport=ASGITransport(app=create_app()), base_url="http://test"
    ) as client:
        collection = (await client.get("/api/dashboard/workouts")).json()
        details = {
            w["activity_type"]: (
                await client.get(
                    f"/api/dashboard/workouts/{w['id']}", params={"fingerprint": w["fingerprint"]}
                )
            ).json()
            for w in collection["workouts"]
        }
        diag_events = await client.get("/api/diagnostics/events")
        diag_export = await client.post("/api/diagnostics/export", json={"confirmed": True})

    assert details["Running"]["route"]["state"] == "available"
    assert details["Running"]["route_elevations_m"] is None
    assert details["Running"]["route_elapsed_s"] == [0.0, 30.0, 75.0]
    assert details["Cycling"]["route"]["state"] == "available"
    assert details["Cycling"]["route_elevations_m"] == [10.0, 12.0, 11.5]
    assert details["Cycling"]["route_elapsed_s"] is None

    assert diag_events.status_code == 200 and diag_export.status_code == 200
    assert any(e["name"] == "panel:workout_detail" for e in diag_events.json()["events"])
    assert diag_export.json()["redacted"] is True
    # Only the GPX timestamps use this year. System and workout dates remain legitimate.
    assert "2135-06-" not in json.dumps(details)
    log_payloads = str([getattr(record, "payload", None) for record in caplog.records])
    for surface in (diag_events.text, diag_export.text, import_output, caplog.text, log_payloads):
        for token in ("elapsed_s", "2135-06-", "workout-routes", "[0.0,30.0,75.0]"):
            assert token not in surface.replace(" ", "")


def _haversine_m(a: list[float], b: list[float]) -> float:
    lon1, lat1, lon2, lat2 = map(math.radians, (*a, *b))
    h = (
        math.sin((lat2 - lat1) / 2) ** 2
        + math.cos(lat1) * math.cos(lat2) * math.sin((lon2 - lon1) / 2) ** 2
    )
    return 2 * 6_371_008.8 * math.asin(math.sqrt(h))


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["v2", "legacy", "excluded"])
async def test_zip_import_keeps_recorded_parts_apart_only_in_opted_in_detail(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    capsys: pytest.CaptureFixture[str],
    mode: str,
) -> None:
    """Segment breaks reach only the opted-in workout detail, never lists, logs or diagnostics."""
    from app.ingest import run

    monkeypatch.setattr(
        dashboard,
        "parse_gpx_track",
        lambda *_a, **_kw: pytest.fail("Archive workout references must never trigger path lookup"),
    )
    head = '<gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1"><trk><name>Gap run</name>'
    point = '<trkpt lat="{}" lon="{}"><time>2135-06-05T07:{}Z</time></trkpt>'
    first = [("1.3521", "103.8198", "00:00"), ("1.3532", "103.8204", "00:30")]
    first.append(("1.3545", "103.8210", "01:00"))
    # The second part resumes 25 minutes later, about 1.8 km east of where the first ended.
    second = [("1.3545", "103.8372", "26:00"), ("1.3556", "103.8378", "26:30")]
    run_gpx = (
        f"{head}<trkseg>{''.join(point.format(*p) for p in first)}</trkseg>"
        f"<trkseg>{''.join(point.format(*p) for p in second)}</trkseg></trk></gpx>"
    )
    ride_gpx = f"{head}<trkseg>{''.join(point.format(*p) for p in first)}</trkseg></trk></gpx>"
    payload = _archive(run_gpx=run_gpx, ride_gpx=ride_gpx)
    caplog.set_level(logging.DEBUG, logger="app")

    if mode == "legacy":
        source = tmp_path / "legacy_export.zip"
        source.write_bytes(payload)
        monkeypatch.setattr(sys, "argv", ["ingest", str(source), "--legacy", "--include-routes"])
        monkeypatch.setattr(run, "configure_logging", lambda **_kwargs: None)
        run.main()
        import_output = capsys.readouterr().out
        source.unlink()
    else:
        async with AsyncClient(
            transport=ASGITransport(app=create_app()), base_url="http://test"
        ) as client:
            job = await _post(client, payload, "&include_routes=true" if mode == "v2" else "")
            assert job["state"] == "succeeded", job
            import_output = json.dumps(job)

    with dataset_snapshot() as snapshot:
        assert snapshot.dataset is not None
        dataset_id = snapshot.dataset.id
        stored = snapshot.connection.execute(
            "SELECT state, segment_starts FROM archive_routes ORDER BY workout_id"
        ).fetchall()
    opted_in = mode != "excluded"
    assert stored == (
        [("available", [3]), ("available", [])] if opted_in else [("excluded", None)] * 2
    )

    async with AsyncClient(
        transport=ASGITransport(app=create_app()), base_url="http://test"
    ) as client:
        collection = (await client.get("/api/dashboard/workouts")).json()
        details, pinned = {}, {}
        for w in collection["workouts"]:
            url = f"/api/dashboard/workouts/{w['id']}"
            details[w["activity_type"]] = (
                await client.get(url, params={"fingerprint": w["fingerprint"]})
            ).json()
            pinned[w["activity_type"]] = await client.get(
                url, params={"fingerprint": w["fingerprint"], "dataset": dataset_id}
            )
            other = await client.get(url, params={"dataset": "ds_other_import"})
            assert other.status_code == 404 and "segment_starts" not in other.text
        diag_events = await client.get("/api/diagnostics/events")
        diag_export = await client.post("/api/diagnostics/export", json={"confirmed": True})

    run_detail, ride_detail = details["Running"], details["Cycling"]
    for kind, response in pinned.items():
        # Only per-request resource timing may differ between the pinned and plain links.
        assert response.status_code == 200
        assert {**response.json(), "resource": None} == {**details[kind], "resource": None}
    assert all("segment_starts" not in json.dumps(w) for w in collection["workouts"])
    saved = {w["activity_type"] for w in collection["workouts"] if w.get("has_saved_route")}
    assert saved == ({"Running", "Cycling"} if opted_in else set())
    assert "route_segment_starts" not in ride_detail
    assert "Gap run" not in json.dumps(details) and "2135-06-" not in json.dumps(details)
    if not opted_in:
        assert run_detail["route"]["state"] == "excluded"
        assert run_detail["gps_route"] is None and "route_segment_starts" not in run_detail
    else:
        coords = run_detail["gps_route"]["coordinates"]
        assert len(coords) == 5 and run_detail["route_segment_starts"] == [3]
        assert run_detail["route_elapsed_s"] == [0.0, 30.0, 60.0, 1560.0, 1590.0]
        within = sum(_haversine_m(coords[i - 1], coords[i]) for i in (1, 2, 4))
        assert run_detail["route_summary"]["distance_meters"] == round(within, 1)
        assert _haversine_m(coords[2], coords[3]) > 1700 > within
        assert run_detail["route_summary"]["point_count"] == 5

    assert diag_events.status_code == 200 and diag_export.status_code == 200
    log_payloads = str([getattr(record, "payload", None) for record in caplog.records])
    for surface in (diag_events.text, diag_export.text, import_output, caplog.text, log_payloads):
        for token in ("segment_starts", "2135-06-", "workout-routes", "Gap run"):
            assert token not in surface


def _winding_gpx(n: int) -> str:
    points = "".join(
        f'<trkpt lat="{1.35 + i * 1e-4 + (3e-5 if i % 4 < 2 else 0):.6f}" '
        f'lon="{103.8 + i * 1e-4:.6f}"/>'
        for i in range(n)
    )
    return (
        '<gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1"><trk><trkseg>'
        f"{points}</trkseg></trk></gpx>"
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("include", [True, False])
async def test_zip_import_track_distance_only_for_sampled_opted_in_routes(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture, include: bool
) -> None:
    """Full-track distances reach only a sampled, opted-in detail, and its summary agrees."""
    monkeypatch.setattr(
        dashboard,
        "parse_gpx_track",
        lambda *_a, **_kw: pytest.fail("Archive workout references must never trigger path lookup"),
    )
    payload = _archive(run_gpx=_winding_gpx(1200), ride_gpx=_winding_gpx(3))
    caplog.set_level(logging.DEBUG, logger="app")
    async with AsyncClient(
        transport=ASGITransport(app=create_app()), base_url="http://test"
    ) as client:
        job = await _post(client, payload, "&include_routes=true" if include else "")
        assert job["state"] == "succeeded", job
        collection = (await client.get("/api/dashboard/workouts")).json()
        details = {
            w["activity_type"]: (
                await client.get(
                    f"/api/dashboard/workouts/{w['id']}", params={"fingerprint": w["fingerprint"]}
                )
            ).json()
            for w in collection["workouts"]
        }
        diag_events = await client.get("/api/diagnostics/events")
        diag_export = await client.post("/api/diagnostics/export", json={"confirmed": True})

    run_detail = details["Running"]
    assert "route_track_distance_m" not in details["Cycling"]
    assert all("track_distance" not in json.dumps(w) for w in collection["workouts"])
    if include:
        coords = run_detail["gps_route"]["coordinates"]
        distances = run_detail["route_track_distance_m"]
        assert len(distances) == len(coords) == 500 and distances[0] == 0.0
        assert all(b >= a for a, b in pairwise(distances))
        assert run_detail["route_summary"]["distance_meters"] == distances[-1]
        kept = sum(_haversine_m(a, b) for a, b in pairwise(coords))
        assert distances[-1] > kept + 50  # the full polyline keeps the corners sampling cut
        assert details["Cycling"]["route_summary"]["point_count"] == 3
    else:
        assert run_detail["route"]["state"] == "excluded"
        assert "route_track_distance_m" not in run_detail
    log_payloads = str([getattr(record, "payload", None) for record in caplog.records])
    for surface in (diag_events.text, diag_export.text, json.dumps(job), caplog.text, log_payloads):
        assert "track_distance" not in surface
