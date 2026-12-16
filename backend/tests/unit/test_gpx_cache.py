"""Tests for the bounded, file-versioned GPX track/route cache."""

from __future__ import annotations

from pathlib import Path

from app.ingest import gpx

FIXTURE = Path(__file__).resolve().parents[1] / "fixtures" / "route.gpx"


def test_gpx_route_cache_reuses_a_file_version(monkeypatch) -> None:
    gpx.clear_gpx_route_cache()
    calls = 0
    original_parse = gpx.etree.parse

    def parse(path: str, *args, **kwargs):
        nonlocal calls
        calls += 1
        return original_parse(path, *args, **kwargs)

    monkeypatch.setattr(gpx.etree, "parse", parse)

    first = gpx.parse_gpx_route(FIXTURE)
    second = gpx.parse_gpx_route(FIXTURE)

    assert first == second
    assert first is not None
    assert calls == 1


def test_gpx_track_and_route_share_single_cached_parse(monkeypatch) -> None:
    gpx.clear_gpx_route_cache()
    calls = 0
    original_parse = gpx.etree.parse

    def parse(path: str, *args, **kwargs):
        nonlocal calls
        calls += 1
        return original_parse(path, *args, **kwargs)

    monkeypatch.setattr(gpx.etree, "parse", parse)

    route = gpx.parse_gpx_route(FIXTURE)
    track = gpx.parse_gpx_track(FIXTURE)

    assert route is not None
    assert track is not None
    assert track.route == route
    assert track.elevations_m == [10.0, 12.0, 11.5]
    assert track.elapsed_s == [0.0, 60.0, 120.0]
    assert calls == 1

    gpx.clear_gpx_route_cache()
    calls = 0

    track_first = gpx.parse_gpx_track(FIXTURE)
    route_second = gpx.parse_gpx_route(FIXTURE)

    assert track_first is not None
    assert route_second == track_first.route
    assert calls == 1


def test_gpx_route_cache_negatively_caches_missing_and_invalid_routes(
    tmp_path: Path, monkeypatch
) -> None:
    gpx.clear_gpx_route_cache()
    calls = 0
    original_parse = gpx.etree.parse

    def parse(path: str, *args, **kwargs):
        nonlocal calls
        calls += 1
        return original_parse(path, *args, **kwargs)

    monkeypatch.setattr(gpx.etree, "parse", parse)

    missing = tmp_path / "missing.gpx"
    assert gpx.parse_gpx_route(missing) is None
    assert gpx.parse_gpx_route(missing) is None
    assert gpx.parse_gpx_track(missing) is None
    assert calls == 0

    invalid = tmp_path / "invalid.gpx"
    invalid.write_text("not xml", encoding="utf-8")
    assert gpx.parse_gpx_route(invalid) is None
    assert gpx.parse_gpx_route(invalid) is None
    assert gpx.parse_gpx_track(invalid) is None
    assert calls == 1


def test_gpx_track_cache_invalidates_on_file_update_and_clear(tmp_path: Path, monkeypatch) -> None:
    gpx.clear_gpx_route_cache()
    calls = 0
    original_parse = gpx.etree.parse

    def parse(path: str, *args, **kwargs):
        nonlocal calls
        calls += 1
        return original_parse(path, *args, **kwargs)

    monkeypatch.setattr(gpx.etree, "parse", parse)

    gpx_file = tmp_path / "dynamic.gpx"
    gpx_file.write_text(
        '<?xml version="1.0"?><gpx xmlns="http://www.topografix.com/GPX/1/1">'
        '<trk><trkseg><trkpt lat="1.0" lon="103.0"></trkpt></trkseg></trk></gpx>',
        encoding="utf-8",
    )

    first = gpx.parse_gpx_track(gpx_file)
    assert first is not None
    assert first.elevations_m is None
    assert first.elapsed_s is None
    assert calls == 1

    gpx_file.write_text(
        '<?xml version="1.0"?><gpx xmlns="http://www.topografix.com/GPX/1/1">'
        '<trk><trkseg><trkpt lat="1.0" lon="103.0"><ele>42.5</ele>'
        "<time>2026-06-05T07:00:00Z</time></trkpt>"
        '<trkpt lat="1.1" lon="103.1"><ele>45.0</ele>'
        "<time>2026-06-05T07:00:30Z</time></trkpt></trkseg></trk></gpx>",
        encoding="utf-8",
    )

    second = gpx.parse_gpx_track(gpx_file)
    assert second is not None
    assert second.elevations_m == [42.5, 45.0]
    assert second.elapsed_s == [0.0, 30.0]
    assert calls == 2

    gpx.clear_gpx_route_cache()
    third = gpx.parse_gpx_track(gpx_file)
    assert third == second
    assert third is not None
    assert third.elapsed_s == [0.0, 30.0]
    assert calls == 3
