"""Unit tests for the GPX parser (R1-01)."""

from __future__ import annotations

from dataclasses import is_dataclass
from pathlib import Path

import pytest

from app.ingest.gpx import (
    MAX_ROUTE_POINTS,
    GpxTrack,
    parse_gpx_route,
    parse_gpx_track,
    simplify_route_points,
)

FIXTURE = Path(__file__).resolve().parent.parent / "fixtures" / "route.gpx"


def _write_gpx(path: Path, trkpt_xml: str) -> Path:
    path.write_text(
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<gpx version="1.1" creator="test" xmlns="http://www.topografix.com/GPX/1/1">'
        f"<trk><trkseg>{trkpt_xml}</trkseg></trk></gpx>",
        encoding="utf-8",
    )
    return path


def test_parse_valid_gpx() -> None:
    """Parsing a valid GPX file returns a GeoJSON LineString."""
    result = parse_gpx_route(str(FIXTURE))
    assert result is not None
    assert result.type == "LineString"
    assert len(result.coordinates) == 3
    # GPX: lon="103.8198" lat="1.3521" → GeoJSON: [lon, lat] = [103.8198, 1.3521]
    assert result.coordinates[0] == [103.8198, 1.3521]
    assert result.coordinates[1] == [103.8204, 1.3532]
    assert result.coordinates[2] == [103.8210, 1.3545]
    assert all(len(coord) == 2 for coord in result.coordinates)


def test_parse_gpx_track_fixture_returns_2d_route_and_aligned_elevations() -> None:
    """Existing GPX fixture yields 2D coordinates, finite elevations, and elapsed seconds."""
    track = parse_gpx_track(FIXTURE)
    assert track is not None
    assert isinstance(track, GpxTrack)
    assert is_dataclass(track)
    assert track.route == parse_gpx_route(FIXTURE)
    assert all(len(coord) == 2 for coord in track.route.coordinates)
    assert track.elevations_m == [10.0, 12.0, 11.5]
    assert track.elapsed_s == [0.0, 60.0, 120.0]


def test_parse_nonexistent_file() -> None:
    """A nonexistent GPX file returns None."""
    assert parse_gpx_route("/nonexistent/path.gpx") is None
    assert parse_gpx_track("/nonexistent/path.gpx") is None


def test_route_simplification_preserves_order_and_endpoints() -> None:
    """Large local routes stay ordered and bounded without losing endpoints."""
    points = [[float(index), 1.0] for index in range(1001)]
    simplified = simplify_route_points(points, max_points=10)
    assert len(simplified) == 10
    assert simplified[0] == points[0]
    assert simplified[-1] == points[-1]
    assert [point[0] for point in simplified] == sorted(point[0] for point in simplified)


def test_parse_empty_gpx(tmp_path: Path) -> None:
    """A GPX file with no track points returns None."""
    empty_gpx = _write_gpx(tmp_path / "empty.gpx", "")
    assert parse_gpx_route(empty_gpx) is None
    assert parse_gpx_track(empty_gpx) is None


def test_parse_gpx_track_preserves_negative_zero_and_whitespace_elevations(tmp_path: Path) -> None:
    """Valid finite elevations (including negative and zero) parse cleanly while route stays 2D."""
    gpx_file = _write_gpx(
        tmp_path / "elevations.gpx",
        '<trkpt lat="1.1" lon="103.1"><ele> -12.5 </ele></trkpt>'
        '<trkpt lat="1.2" lon="103.2"><ele>0</ele></trkpt>'
        '<trkpt lat="1.3" lon="103.3"><ele>145.25</ele></trkpt>',
    )
    track = parse_gpx_track(gpx_file)
    assert track is not None
    assert track.route.coordinates == [[103.1, 1.1], [103.2, 1.2], [103.3, 1.3]]
    assert all(len(coord) == 2 for coord in track.route.coordinates)
    assert track.elevations_m == [-12.5, 0.0, 145.25]
    assert parse_gpx_route(gpx_file) == track.route


def test_parse_gpx_track_without_elevations_returns_none_elevations(tmp_path: Path) -> None:
    """A GPX track with no <ele> elements keeps its 2D route and sets elevations_m to None."""
    gpx_file = _write_gpx(
        tmp_path / "no_ele.gpx",
        '<trkpt lat="1.1" lon="103.1"></trkpt><trkpt lat="1.2" lon="103.2"></trkpt>',
    )
    track = parse_gpx_track(gpx_file)
    assert track is not None
    assert track.route.coordinates == [[103.1, 1.1], [103.2, 1.2]]
    assert track.elevations_m is None


def test_parse_gpx_track_sparse_elevations_never_interpolates(tmp_path: Path) -> None:
    """Missing <ele> on even one valid point returns elevations_m=None rather than interpolating."""
    gpx_file = _write_gpx(
        tmp_path / "sparse.gpx",
        '<trkpt lat="1.1" lon="103.1"><ele>10.0</ele></trkpt>'
        '<trkpt lat="1.2" lon="103.2"></trkpt>'
        '<trkpt lat="1.3" lon="103.3"><ele>30.0</ele></trkpt>',
    )
    track = parse_gpx_track(gpx_file)
    assert track is not None
    assert track.route.coordinates == [[103.1, 1.1], [103.2, 1.2], [103.3, 1.3]]
    assert track.elevations_m is None


def test_parse_gpx_track_sparse_elevation_on_unsampled_point_returns_none(tmp_path: Path) -> None:
    """A missing <ele> on a valid unsampled point in a >500 point track still yields None."""
    point_count = 600
    step = (point_count - 1) / (MAX_ROUTE_POINTS - 1)
    sampled_indices = {round(i * step) for i in range(MAX_ROUTE_POINTS)}
    unsampled_index = next(i for i in range(point_count) if i not in sampled_indices)

    points_xml = "".join(
        f'<trkpt lat="{1.0 + i * 0.0001:.6f}" lon="{103.0 + i * 0.0001:.6f}">'
        + ("" if i == unsampled_index else f"<ele>{10.0 + i * 0.5}</ele>")
        + "</trkpt>"
        for i in range(point_count)
    )
    gpx_file = _write_gpx(tmp_path / "sparse_large.gpx", points_xml)
    track = parse_gpx_track(gpx_file)
    assert track is not None
    assert len(track.route.coordinates) == MAX_ROUTE_POINTS
    assert track.elevations_m is None


@pytest.mark.parametrize(
    "bad_ele",
    ["", "   ", "not-a-number", "NaN", "nan", "inf", "-inf", "Infinity"],
)
def test_parse_gpx_track_invalid_elevation_values_return_none_elevations(
    tmp_path: Path, bad_ele: str
) -> None:
    """Empty, non-numeric, or non-finite <ele> values clear elevations_m while keeping route."""
    gpx_file = _write_gpx(
        tmp_path / "bad_ele.gpx",
        '<trkpt lat="1.1" lon="103.1"><ele>10.0</ele></trkpt>'
        f'<trkpt lat="1.2" lon="103.2"><ele>{bad_ele}</ele></trkpt>',
    )
    track = parse_gpx_track(gpx_file)
    assert track is not None
    assert track.route.coordinates == [[103.1, 1.1], [103.2, 1.2]]
    assert track.elevations_m is None


def test_parse_gpx_track_ignores_invalid_trkpt_coordinates(tmp_path: Path) -> None:
    """Invalid coordinate points are skipped and do not poison valid points' elevations."""
    gpx_file = _write_gpx(
        tmp_path / "mixed_points.gpx",
        '<trkpt lat="bad" lon="103.0"></trkpt>'
        '<trkpt lat="95.0" lon="103.0"><ele>NaN</ele></trkpt>'
        '<trkpt lat="1.1" lon="103.1"><ele>15.0</ele></trkpt>'
        '<trkpt lat="1.2" lon="inf"><ele>20.0</ele></trkpt>'
        '<trkpt lat="1.3"><ele>25.0</ele></trkpt>'
        '<trkpt lat="1.4" lon="103.4"><ele>35.0</ele></trkpt>',
    )
    track = parse_gpx_track(gpx_file)
    assert track is not None
    assert track.route.coordinates == [[103.1, 1.1], [103.4, 1.4]]
    assert track.elevations_m == [15.0, 35.0]

    only_invalid = _write_gpx(
        tmp_path / "only_invalid.gpx",
        '<trkpt lat="91.0" lon="103.0"><ele>10.0</ele></trkpt>'
        '<trkpt lat="1.0" lon="181.0"><ele>11.0</ele></trkpt>',
    )
    assert parse_gpx_track(only_invalid) is None
    assert parse_gpx_route(only_invalid) is None


def test_parse_gpx_track_over_500_points_preserves_endpoints_and_index_parity(
    tmp_path: Path,
) -> None:
    """Tracks with >500 points downsample route and elevations using identical indices."""
    point_count = 1234
    expected_coords = [
        [round(103.0 + i * 0.0001, 6), round(1.0 + i * 0.0001, 6)] for i in range(point_count)
    ]
    expected_elevations = [10.0 + i * 0.25 for i in range(point_count)]

    points_xml = "".join(
        f'<trkpt lat="{expected_coords[i][1]}" lon="{expected_coords[i][0]}">'
        f"<ele>{expected_elevations[i]}</ele></trkpt>"
        for i in range(point_count)
    )
    gpx_file = _write_gpx(tmp_path / "large.gpx", points_xml)

    track = parse_gpx_track(gpx_file)
    route = parse_gpx_route(gpx_file)
    assert track is not None
    assert route == track.route
    assert len(track.route.coordinates) == MAX_ROUTE_POINTS
    assert track.elevations_m is not None
    assert len(track.elevations_m) == MAX_ROUTE_POINTS
    assert all(len(coord) == 2 for coord in track.route.coordinates)

    # Exact endpoint preservation
    assert track.route.coordinates[0] == expected_coords[0]
    assert track.elevations_m[0] == expected_elevations[0]
    assert track.route.coordinates[-1] == expected_coords[-1]
    assert track.elevations_m[-1] == expected_elevations[-1]

    # Exact index parity across all 500 sampled points
    step = (point_count - 1) / (MAX_ROUTE_POINTS - 1)
    for sampled_pos in range(MAX_ROUTE_POINTS):
        source_index = round(sampled_pos * step)
        assert track.route.coordinates[sampled_pos] == expected_coords[source_index]
        assert track.elevations_m[sampled_pos] == expected_elevations[source_index]


def test_parse_gpx_track_malformed_xml_returns_none(tmp_path: Path) -> None:
    """Malformed XML files return None for both route and track parsers."""
    malformed = tmp_path / "malformed.gpx"
    malformed.write_text("<gpx><trk><trkseg><trkpt", encoding="utf-8")
    assert parse_gpx_track(malformed) is None
    assert parse_gpx_route(malformed) is None


def test_parse_root_relative_route_under_allowed_export_root(tmp_path: Path) -> None:
    """Apple's /workout-routes references resolve inside the export root only."""
    import shutil

    export_root = tmp_path / "export"
    route_dir = export_root / "workout-routes"
    route_dir.mkdir(parents=True)
    shutil.copy(FIXTURE, route_dir / "route.gpx")

    outside_file = tmp_path / "outside.gpx"
    shutil.copy(FIXTURE, outside_file)
    escaping_symlink = route_dir / "escape.gpx"
    escaping_symlink.symlink_to(outside_file)

    assert parse_gpx_route("/workout-routes/route.gpx", allowed_root=export_root) is not None
    track = parse_gpx_track("/workout-routes/route.gpx", allowed_root=export_root)
    assert track is not None
    assert track.elevations_m == [10.0, 12.0, 11.5]
    assert track.elapsed_s == [0.0, 60.0, 120.0]

    for unsafe_path in (
        "/etc/hosts",
        str(outside_file),
        "/workout-routes/../../outside.gpx",
        "/workout-routes/escape.gpx",
    ):
        assert parse_gpx_route(unsafe_path, allowed_root=export_root) is None
        assert parse_gpx_track(unsafe_path, allowed_root=export_root) is None
