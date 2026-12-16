"""Unit tests for GPX relative elapsed timing extraction (path and bytes)."""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import fields
from datetime import UTC, datetime, timedelta
from math import isfinite
from pathlib import Path
from typing import Literal

import pytest

from app.ingest import gpx
from app.ingest.gpx import (
    MAX_ROUTE_POINTS,
    GpxTrack,
    parse_gpx_route,
    parse_gpx_track,
    parse_gpx_track_bytes,
)
from app.models.templates import GpsRoute

_NS = "http://www.topografix.com/GPX/1/1"
_MODES = ("path", "bytes")


def _gpx_doc(body_xml: str, *, raw_trk: bool = False) -> str:
    inner = body_xml if raw_trk else f"<trk><trkseg>{body_xml}</trkseg></trk>"
    return (
        '<?xml version="1.0" encoding="UTF-8"?>'
        f'<gpx version="1.1" creator="test" xmlns="{_NS}">{inner}</gpx>'
    )


def _timed_points(stamps: Sequence[str | None], *, with_ele: bool = True) -> str:
    parts: list[str] = []
    for i, stamp in enumerate(stamps):
        ele_xml = f"<ele>{10.0 + i}</ele>" if with_ele else ""
        time_xml = "" if stamp is None else f"<time>{stamp}</time>"
        parts.append(
            f'<trkpt lat="{1.0 + i * 0.0001:.6f}" lon="{103.0 + i * 0.0001:.6f}">'
            f"{ele_xml}{time_xml}</trkpt>"
        )
    return "".join(parts)


def _parse_via(
    mode: Literal["path", "bytes"],
    tmp_path: Path,
    xml_text: str,
    name: str = "track.gpx",
) -> GpxTrack | None:
    if mode == "bytes":
        return parse_gpx_track_bytes(xml_text.encode("utf-8"))
    path = tmp_path / name
    path.write_text(xml_text, encoding="utf-8")
    return parse_gpx_track(path, allowed_root=tmp_path)


def test_gpx_track_elapsed_s_contract_and_uncached_bytes() -> None:
    """GpxTrack exposes elapsed_s as optional third field; bytes parsing never uses file cache."""
    track_fields = fields(GpxTrack)
    assert [field.name for field in track_fields] == [
        "route",
        "elevations_m",
        "elapsed_s",
        "segment_starts",
        "track_distance_m",
    ]
    assert all(field.default is None for field in track_fields[2:])

    route = GpsRoute(type="LineString", coordinates=[[103.0, 1.0], [103.1, 1.1]])
    assert GpxTrack(route, [10.0, 12.0]).elapsed_s is None
    assert GpxTrack(route, [10.0, 12.0]).segment_starts is None
    assert GpxTrack(route, [10.0, 12.0]).track_distance_m is None

    gpx.clear_gpx_route_cache()
    info_before = gpx._parse_gpx_track_cached.cache_info()
    payload = _gpx_doc(
        _timed_points(["2026-06-05T07:00:00Z", "2026-06-05T07:00:10Z"], with_ele=False)
    ).encode("utf-8")
    first = parse_gpx_track_bytes(payload)
    second = parse_gpx_track_bytes(payload)
    assert first is not None and first == second
    assert first.elapsed_s == [0.0, 10.0]
    assert gpx._parse_gpx_track_cached.cache_info() == info_before


@pytest.mark.parametrize("mode", _MODES)
@pytest.mark.parametrize(
    ("stamps", "expected"),
    [
        # Mixed offsets, XML whitespace, and sub-microsecond nanoseconds
        (
            [
                " 2026-06-05T07:00:00Z ",
                "\n  2026-06-05T09:00:00.5+02:00\n",
                "2026-06-05T01:30:01.25-05:30",
                "2026-06-05T07:00:02.000000-00:00",
                "2026-06-05T07:00:02.000000100+00:00",
                "2026-06-05T07:00:02.000000200Z",
            ],
            [0.0, 0.5, 1.25, 2.0, 2.0000001, 2.0000002],
        ),
        # Exact decimal / microsecond / nanosecond rollovers (no float drift)
        (["2026-06-05T07:00:00.900000Z", "2026-06-05T07:00:01.000000Z"], [0.0, 0.1]),
        (["2026-06-05T07:00:00.3Z", "2026-06-05T07:00:00.4Z"], [0.0, 0.1]),
        (["2026-06-05T07:00:00.999999Z", "2026-06-05T07:00:01.000000Z"], [0.0, 1e-6]),
        (["2026-06-05T07:00:00.999999999Z", "2026-06-05T07:00:01.000000000Z"], [0.0, 1e-9]),
        (["2026-06-05T07:00:00.000000900Z", "2026-06-05T07:00:00.000001000Z"], [0.0, 1e-7]),
        # Leap years, midnight offset jump, GPX +-14:00 bounds, and date extrema
        (["2024-02-29T23:59:58Z", "2024-03-01T00:00:02Z"], [0.0, 4.0]),
        (["2000-02-29T23:59:58Z", "2000-03-01T00:00:02Z"], [0.0, 4.0]),
        (["2024-01-01T00:00:00Z", "2023-12-31T23:59:59-00:01"], [0.0, 59.0]),
        (["2026-06-05T07:00:00+14:00", "2026-06-05T07:00:00-14:00"], [0.0, 100800.0]),
        (["0001-01-01T00:00:00+14:00", "0001-01-01T00:00:01+14:00"], [0.0, 1.0]),
        (["0001-01-01T00:00:00+14:00", "0001-01-01T00:00:00+13:00"], [0.0, 3600.0]),
        (["9999-12-31T23:59:58-14:00", "9999-12-31T23:59:59-14:00"], [0.0, 1.0]),
        (["9999-12-31T23:59:59-13:00", "9999-12-31T23:59:59-14:00"], [0.0, 3600.0]),
        (["0001-01-01T00:00:00+14:00", "9999-12-31T23:59:59-14:00"], [0.0, 315537998399.0]),
        (
            ["0001-01-01T00:00:00.999999999+14:00", "0001-01-01T00:00:01.000000000+14:00"],
            [0.0, 1e-9],
        ),
        # Bounded fractional parsing with long trailing zeros
        ([f"2026-06-05T07:00:00.{'0' * 5000}Z", "2026-06-05T07:00:00.25Z"], [0.0, 0.25]),
    ],
)
def test_valid_timestamps_precision_offsets_and_extrema(
    mode: Literal["path", "bytes"],
    tmp_path: Path,
    stamps: list[str],
    expected: list[float],
) -> None:
    """Valid GPX timestamps produce exact relative elapsed_s without float drift."""
    track = _parse_via(mode, tmp_path, _gpx_doc(_timed_points(stamps)))
    assert track is not None and track.elapsed_s is not None
    assert len(track.route.coordinates) == len(stamps)
    assert all(len(coord) == 2 for coord in track.route.coordinates)
    assert track.elevations_m == [10.0 + i for i in range(len(stamps))]
    assert track.elapsed_s == expected
    assert all(isfinite(value) for value in track.elapsed_s)


@pytest.mark.parametrize("mode", _MODES)
def test_prefixed_extensions_missing_ele_skipped_coords_and_single_point(
    mode: Literal["path", "bytes"], tmp_path: Path
) -> None:
    """Nested extension times, missing elevations, and skipped bad coords behave consistently."""
    prefixed_xml = (
        f'<g:gpx version="1.1" xmlns:g="{_NS}" xmlns:ext="http://example.com/ext">'
        "<g:trk><g:trkseg>"
        '<g:trkpt lat="95" lon="103"><g:time>not-a-time</g:time></g:trkpt>'
        '<g:trkpt lat="1.1" lon="103.1"><g:ele>5.0</g:ele>'
        "<g:time>2026-06-05T07:00:00Z</g:time>"
        "<g:extensions><g:time>2026-06-05T00:00:00Z</g:time></g:extensions></g:trkpt>"
        '<g:trkpt lat="nan" lon="103.2"><g:time>2026-06-05T06:00:00Z</g:time></g:trkpt>'
        '<g:trkpt lat="1.2" lon="103.2"><g:ele>6.0</g:ele>'
        "<g:extensions><ext:time>bad</ext:time></g:extensions>"
        "<g:time>2026-06-05T07:00:15Z</g:time></g:trkpt>"
        "</g:trkseg></g:trk></g:gpx>"
    )
    track = _parse_via(mode, tmp_path, prefixed_xml, name="prefixed.gpx")
    assert track is not None
    assert track.route.coordinates == [[103.1, 1.1], [103.2, 1.2]]
    assert track.elevations_m == [5.0, 6.0]
    assert track.elapsed_s == [0.0, 15.0]

    # Missing/NaN elevations leave valid elapsed_s intact
    no_ele = _parse_via(
        mode,
        tmp_path,
        _gpx_doc(
            '<trkpt lat="1.1" lon="103.1"><ele>NaN</ele><time>2026-06-05T07:00:00Z</time></trkpt>'
            '<trkpt lat="1.2" lon="103.2"><time>2026-06-05T07:00:45Z</time></trkpt>'
        ),
        name="no_ele.gpx",
    )
    assert no_ele is not None and no_ele.elevations_m is None and no_ele.elapsed_s == [0.0, 45.0]

    # Single valid point drops elapsed_s only
    single = _parse_via(
        mode,
        tmp_path,
        _gpx_doc(
            '<trkpt lat="91" lon="103"><ele>5</ele><time>2026-06-05T07:00:00Z</time></trkpt>'
            '<trkpt lat="1.1" lon="103.1"><ele>10.5</ele><time>2026-06-05T07:01:00Z</time></trkpt>'
        ),
        name="single.gpx",
    )
    assert single is not None
    assert single.route.coordinates == [[103.1, 1.1]]
    assert single.elevations_m == [10.5]
    assert single.elapsed_s is None


@pytest.mark.parametrize("mode", _MODES)
@pytest.mark.parametrize(
    "bad_time",
    [
        "",
        "   ",
        "not-a-timestamp",
        "2026-06-05T07:00:00",
        "2026-06-05T07:00:00.123",
        "2026-06-05t07:00:00Z",
        "2026-06-05T07:00:00z",
        "2026-06-05 07:00:00Z",
        "2026-06-05_07:00:00Z",
        "2026-06-05T07:00:00 Z",
        "\u00a02026-06-05T07:00:00Z",
        "2026-06-05T07:00:00Z\u00a0",
        "20260605T070000Z",
        "2026-06-05T070000Z",
        "2026-06-05",
        "2026-06-05T07Z",
        "2026-06-05T07:00Z",
        "2026-6-5T07:00:00Z",
        "2026-W23-5T07:00:00Z",
        "2026-156T07:00:00Z",
        "2026-06-05T07:00:00,5Z",
        "2026-06-05T07:00:00.1234567891Z",
        "2026-06-05T07:00:00.Z",
        "2026-06-05T07:00:00.+02:00",
        "2026-06-05T07:00:00.123\uff11\uff12\uff13Z",
        "2026-06-05T07:00:00+0200",
        "2026-06-05T07:00:00+02",
        "2026-06-05T07:00:00+02:00:00",
        "2026-06-05T07:00:00UTC",
        "2026-06-05T07:00:00Z+02:00",
        "2026-06-05T07:00:00+14:01",
        "2026-06-05T07:00:00-14:01",
        "2026-06-05T07:00:00+15:00",
        "2026-06-05T07:00:00-15:00",
        "2026-06-05T07:00:00+23:59",
        "2026-06-05T07:00:00-23:59",
        "2026-06-05T07:00:00+24:00",
        "2026-06-05T07:00:00+00:60",
        "2026-06-05T07:00:00-01:60",
        "0000-01-01T00:00:00Z",
        "2026-00-05T07:00:00Z",
        "2026-13-05T07:00:00Z",
        "2026-04-31T07:00:00Z",
        "2025-02-29T07:00:00Z",
        "1900-02-29T07:00:00Z",
        "2026-06-05T24:00:00Z",
        "2026-06-05T07:60:00Z",
        "2026-06-05T07:00:60Z",
        "+2026-06-05T07:00:00Z",
        "-2026-06-05T07:00:00Z",
        "10000-06-05T07:00:00Z",
        "٢٠٢٦-06-05T07:00:00Z",
        "2026-06-05T07:00:00Z extra",
        "2026-06-05T07:00:00Z\nextra",
    ],
)
def test_invalid_or_out_of_range_timestamps_drop_only_elapsed_s(
    mode: Literal["path", "bytes"], tmp_path: Path, bad_time: str
) -> None:
    """Malformed, loose, naive, or out-of-bounds GPX timestamps drop only elapsed_s."""
    track = _parse_via(mode, tmp_path, _gpx_doc(_timed_points(["1800-01-01T00:00:00Z", bad_time])))
    assert track is not None
    assert track.elevations_m == [10.0, 11.0]
    assert track.elapsed_s is None


@pytest.mark.parametrize("mode", _MODES)
@pytest.mark.parametrize(
    "bad_second_inner",
    [
        "<ele>11.0</ele><time/>",
        "<ele>11.0</ele><extensions><time>2026-06-05T07:01:00Z</time></extensions>",
        '<ele>11.0</ele><time xmlns="">2026-06-05T07:01:00Z</time>',
        "<time>2026-06-05T07:01:00Z</time><time>2026-06-05T07:02:00Z</time><ele>11.0</ele>",
        "<ele>11.0</ele><time>2026-06-05T07:01:00Z</time><time>2026-06-05T07:01:00Z</time>",
        "<ele>11.0</ele><time>2026-06-05T07:01:00Z<extra/></time>",
        "<ele>11.0</ele><time>2026-06-05T07:01:00Z<!-- c --></time>",
        "<ele>11.0</ele><time>2026-06-05T07:01:00Z<?pi?></time>",
    ],
)
def test_structural_time_violations_drop_only_elapsed_s(
    mode: Literal["path", "bytes"], tmp_path: Path, bad_second_inner: str
) -> None:
    """Missing, duplicate, nested, wrong-namespace, or mixed-content <time> drops elapsed_s."""
    xml = _gpx_doc(
        '<trkpt lat="1.1" lon="103.1"><ele>10.0</ele><time>2026-06-05T07:00:00Z</time></trkpt>'
        f'<trkpt lat="1.2" lon="103.2">{bad_second_inner}</trkpt>'
    )
    track = _parse_via(mode, tmp_path, xml)
    assert track is not None
    assert track.route.coordinates == [[103.1, 1.1], [103.2, 1.2]]
    assert track.elevations_m == [10.0, 11.0]
    assert track.elapsed_s is None


@pytest.mark.parametrize("mode", _MODES)
@pytest.mark.parametrize(
    "stamps",
    [
        ["2026-06-05T07:00:00Z", "2026-06-05T07:00:00Z", "2026-06-05T07:00:05Z"],
        ["2026-06-05T07:00:00Z", "2026-06-05T09:00:00+02:00", "2026-06-05T07:00:05Z"],
        ["2026-06-05T07:00:10Z", "2026-06-05T07:00:09Z", "2026-06-05T07:00:20Z"],
        ["2026-06-05T07:00:00-05:00", "2026-06-05T08:00:00Z", "2026-06-05T13:00:00Z"],
        ["0001-01-01T00:00:00+13:00", "0001-01-01T00:00:00+14:00", "0001-01-01T00:01:00+13:00"],
        ["2026-06-05T07:00:00.000000999Z", "2026-06-05T07:00:00.000000998Z"],
        ["2026-06-05T07:00:00.0000000001Z", "2026-06-05T07:00:00.0000000002Z"],
        [
            "2026-06-05T07:00:00Z",
            "2036-06-05T07:00:00.000000000Z",
            "2036-06-05T07:00:00.000000001Z",
        ],
    ],
)
def test_nonmonotonic_or_precision_collapsed_timestamps_drop_only_elapsed_s(
    mode: Literal["path", "bytes"], tmp_path: Path, stamps: list[str]
) -> None:
    """Equal, backward, sub-nanosecond, or float64-collapsed steps drop elapsed_s only."""
    track = _parse_via(mode, tmp_path, _gpx_doc(_timed_points(stamps)))
    assert track is not None
    assert track.elevations_m == [10.0 + i for i in range(len(stamps))]
    assert track.elapsed_s is None


@pytest.mark.parametrize("mode", _MODES)
@pytest.mark.parametrize("point_count", [2, MAX_ROUTE_POINTS, 601])
def test_sampling_preserves_endpoints_and_exact_index_alignment(
    mode: Literal["path", "bytes"], tmp_path: Path, point_count: int
) -> None:
    """Boundary and downsampled tracks align coords, elevations, and elapsed_s identically."""
    base = datetime(2026, 6, 5, 7, 0, 0, tzinfo=UTC)
    stamps = [
        (base + timedelta(milliseconds=1250 * i)).strftime("%Y-%m-%dT%H:%M:%S.%fZ")
        for i in range(point_count)
    ]
    xml = _gpx_doc(_timed_points(stamps))
    name = f"aligned_{point_count}.gpx"
    track = _parse_via(mode, tmp_path, xml, name=name)
    assert track is not None

    step = (point_count - 1) / (MAX_ROUTE_POINTS - 1)
    indices = (
        list(range(point_count))
        if point_count <= MAX_ROUTE_POINTS
        else [round(i * step) for i in range(MAX_ROUTE_POINTS)]
    )
    assert track.route.coordinates == [
        [round(103.0 + idx * 0.0001, 6), round(1.0 + idx * 0.0001, 6)] for idx in indices
    ]
    assert track.elevations_m == [10.0 + idx for idx in indices]
    assert track.elapsed_s == [idx * 1.25 for idx in indices]
    if mode == "path":
        assert parse_gpx_route(tmp_path / name, allowed_root=tmp_path) == track.route


@pytest.mark.parametrize("mode", _MODES)
@pytest.mark.parametrize("defect", ["missing", "malformed", "equal", "backward", "duplicate"])
def test_unsampled_point_timing_defect_invalidates_elapsed_s_only(
    mode: Literal["path", "bytes"],
    tmp_path: Path,
    defect: Literal["missing", "malformed", "equal", "backward", "duplicate"],
) -> None:
    """Any timing defect on an unsampled point in a >500-point track drops elapsed_s only."""
    point_count = 600
    step = (point_count - 1) / (MAX_ROUTE_POINTS - 1)
    sampled = {round(i * step) for i in range(MAX_ROUTE_POINTS)}
    bad_idx = next(i for i in range(point_count) if i not in sampled)
    base = datetime(2026, 6, 5, 7, 0, 0, tzinfo=UTC)

    def _time_xml(i: int) -> str:
        normal = (base + timedelta(seconds=i * 2)).strftime("%Y-%m-%dT%H:%M:%SZ")
        if i != bad_idx:
            return f"<time>{normal}</time>"
        if defect == "missing":
            return ""
        if defect == "malformed":
            return "<time>2026-06-05T07:05:00+14:01</time>"
        if defect == "equal":
            prev = (base + timedelta(seconds=(i - 1) * 2)).strftime("%Y-%m-%dT%H:%M:%SZ")
            return f"<time>{prev}</time>"
        if defect == "backward":
            earlier = (base + timedelta(seconds=(i - 1) * 2 - 1)).strftime("%Y-%m-%dT%H:%M:%SZ")
            return f"<time>{earlier}</time>"
        return f"<time>{normal}</time><time>{normal}</time>"

    body = "".join(
        f'<trkpt lat="{1.0 + i * 0.0001:.6f}" lon="{103.0 + i * 0.0001:.6f}">'
        f"<ele>{10.0 + i}</ele>{_time_xml(i)}</trkpt>"
        for i in range(point_count)
    )
    track = _parse_via(mode, tmp_path, _gpx_doc(body), name=f"unsampled_{defect}.gpx")
    assert track is not None
    assert len(track.route.coordinates) == MAX_ROUTE_POINTS
    assert track.elevations_m is not None and len(track.elevations_m) == MAX_ROUTE_POINTS
    assert track.elapsed_s is None


@pytest.mark.parametrize("mode", _MODES)
def test_absent_times_and_cross_segment_duplicate_drop_elapsed_s(
    mode: Literal["path", "bytes"], tmp_path: Path
) -> None:
    """Untimed tracks and cross-segment duplicate timestamps return elapsed_s=None."""
    untimed = _parse_via(mode, tmp_path, _gpx_doc(_timed_points([None] * 600)), name="untimed.gpx")
    assert untimed is not None
    assert len(untimed.route.coordinates) == MAX_ROUTE_POINTS
    assert untimed.elevations_m is not None and len(untimed.elevations_m) == MAX_ROUTE_POINTS
    assert untimed.elapsed_s is None

    two_segs = _gpx_doc(
        '<trk><trkseg><trkpt lat="1.1" lon="103.1"><ele>1</ele>'
        "<time>2026-06-05T07:00:00Z</time></trkpt></trkseg>"
        '<trkseg><trkpt lat="1.2" lon="103.2"><ele>2</ele>'
        "<time>2026-06-05T07:00:00Z</time></trkpt></trkseg></trk>",
        raw_trk=True,
    )
    dup_seg = _parse_via(mode, tmp_path, two_segs, name="dup_seg.gpx")
    assert dup_seg is not None and dup_seg.elevations_m == [1.0, 2.0] and dup_seg.elapsed_s is None
