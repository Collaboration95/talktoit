"""Cumulative full recorded-polyline distance at kept samples of a sampled GPX track."""

from __future__ import annotations

import math
from itertools import pairwise
from pathlib import Path
from typing import Literal

import pytest

from app.ingest import gpx
from app.ingest.gpx import GpxTrack, parse_gpx_track, parse_gpx_track_bytes
from app.models.route_contract import (
    EARTH_RADIUS_M,
    MAX_ROUTE_POINTS,
    haversine_m,
    normalize_track_distance_m,
)

Mode = Literal["path", "bytes"]
Point = tuple[float, float]  # (lat, lon)


def _doc(parts: list[list[Point]], *, ele_missing_at: int | None = None) -> str:
    body, k = [], 0
    for part in parts:
        points = []
        for lat, lon in part:
            ele = "" if k == ele_missing_at else f"<ele>{k % 9}</ele>"
            points.append(f'<trkpt lat="{lat!r}" lon="{lon!r}">{ele}</trkpt>')
            k += 1
        body.append(f"<trkseg>{''.join(points)}</trkseg>")
    return (
        '<gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1"><trk>'
        + "".join(body)
        + "</trk></gpx>"
    )


def _zigzag(n: int, lat0: float = 1.3, lon0: float = 103.8) -> list[Point]:
    """A winding synthetic path: sampling cuts its corners, so lengths differ."""
    return [(lat0 + i * 2e-5 + (3e-5 if i % 4 < 2 else 0.0), lon0 + i * 3e-5) for i in range(n)]


def _parse(mode: Mode, tmp_path: Path, text: str) -> GpxTrack:
    if mode == "bytes":
        track = parse_gpx_track_bytes(text.encode())
    else:
        path = tmp_path / "route.gpx"
        path.write_text(text, encoding="utf-8")
        gpx.clear_gpx_route_cache()
        track = parse_gpx_track(path, allowed_root=tmp_path)
    assert track is not None
    return track


def _reference_m(a: Point, b: Point) -> float:
    """Independent spherical law-of-haversines on (lat, lon) degrees."""
    p1, p2 = math.radians(a[0]), math.radians(b[0])
    dl = math.radians(b[1] - a[1])
    h = math.sin((p2 - p1) / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * EARTH_RADIUS_M * math.asin(min(1.0, math.sqrt(h)))


def _assert_invariants(track: GpxTrack) -> tuple[float, ...]:
    distances = track.track_distance_m
    assert distances is not None and len(distances) == len(track.route.coordinates)
    assert distances[0] == 0.0 and math.copysign(1.0, distances[0]) == 1.0
    assert all(math.isfinite(d) and b >= a for a, b in pairwise(distances) for d in (a, b))
    for start in track.segment_starts or ():
        assert distances[start] == distances[start - 1]
    assert (
        normalize_track_distance_m(list(distances), track.route.coordinates, track.segment_starts)
        == distances
    )
    return distances


def test_haversine_clamps_antipodal_roundoff_and_wraps_the_antimeridian() -> None:
    first, second = [0.0, 1.6606], [180.0, -1.6606]
    lon1, lat1, lon2, lat2 = map(math.radians, (*first, *second))
    raw = (
        math.sin((lat2 - lat1) / 2) ** 2
        + math.cos(lat1) * math.cos(lat2) * math.sin((lon2 - lon1) / 2) ** 2
    )
    assert raw > 1.0  # rounding past the domain of asin; the clamp keeps it there
    assert haversine_m(first, second) == pytest.approx(math.pi * EARTH_RADIUS_M, rel=1e-12)
    assert haversine_m([179.9999, -33.9], [-179.9999, -33.9]) == pytest.approx(18.45, abs=0.01)
    assert haversine_m([-71.3, -45.0], [-71.3, -45.0]) == 0.0


@pytest.mark.parametrize("mode", ["path", "bytes"])
def test_track_distance_only_for_sampled_routes_and_matches_the_full_polyline(
    mode: Mode, tmp_path: Path
) -> None:
    for unsampled in (2, MAX_ROUTE_POINTS):
        track = _parse(mode, tmp_path, _doc([_zigzag(unsampled)]))
        assert track.track_distance_m is None

    points = _zigzag(MAX_ROUTE_POINTS + 1)
    track = _parse(mode, tmp_path, _doc([points], ele_missing_at=7))
    assert track.elevations_m is None  # measurements never gate the distance
    distances = _assert_invariants(track)
    full = sum(_reference_m(a, b) for a, b in pairwise(points))
    assert distances[-1] == pytest.approx(full, abs=0.05 + 1e-9)

    long = _zigzag(8000)
    sampled = _parse(mode, tmp_path, _doc([long]))
    big = _assert_invariants(sampled)
    full = sum(_reference_m(a, b) for a, b in pairwise(long))
    kept = sum(haversine_m(a, b) for a, b in pairwise(sampled.route.coordinates))
    assert big[-1] == pytest.approx(full, abs=0.05)
    assert kept < full - 100  # sampling cuts corners; the full polyline keeps them


@pytest.mark.parametrize("mode", ["path", "bytes"])
def test_track_distance_rebases_at_part_starts_without_the_gap(mode: Mode, tmp_path: Path) -> None:
    first = _zigzag(300)
    second = _zigzag(300, lat0=first[-1][0], lon0=first[-1][1] + 0.0165)  # about 1.8 km east
    track = _parse(mode, tmp_path, _doc([first, second]))
    assert track.segment_starts == (250,)
    distances = _assert_invariants(track)
    within = sum(_reference_m(a, b) for part in (first, second) for a, b in pairwise(part))
    assert (
        distances[250]
        == distances[249]
        == pytest.approx(sum(_reference_m(a, b) for a, b in pairwise(first)), abs=0.05)
    )
    assert distances[-1] == pytest.approx(within, abs=0.05)
    assert _reference_m(first[-1], second[0]) > 1800


@pytest.mark.parametrize("mode", ["path", "bytes"])
def test_track_distance_counts_every_recorded_step_without_thresholds(
    mode: Mode, tmp_path: Path
) -> None:
    """Outliers count in full, stationary repeats add nothing, tiny steps stay finite."""
    path = _zigzag(600)
    spike = [*path[:300], (path[300][0] + 0.045, path[300][1]), *path[301:]]  # about 5 km off
    stationary = [*path[:300], *[path[299]] * 120, *path[300:]]
    tiny = [(-12.5 + i * 1e-12, -77.0 - i * 1e-12) for i in range(700)]
    for points in (spike, stationary, tiny):
        distances = _assert_invariants(_parse(mode, tmp_path, _doc([points])))
        full = sum(_reference_m(a, b) for a, b in pairwise(points))
        assert distances[-1] == pytest.approx(full, abs=0.05)
    straight = sum(_reference_m(a, b) for a, b in pairwise(path))
    spiked = sum(_reference_m(a, b) for a, b in pairwise(spike))
    assert spiked - straight > 9_000


@pytest.mark.parametrize("mode", ["path", "bytes"])
def test_near_antipodal_steps_still_validate(mode: Mode, tmp_path: Path) -> None:
    """Haversine precision near the antipode must not make valid parser output look short."""
    points = [(0.24, 0.0), (-0.24, 180.0)]
    points += [(-0.240000000001 - i * 1e-5, 180.0) for i in range(998)]
    track = _parse(mode, tmp_path, _doc([points]))
    distances = _assert_invariants(track)
    assert track.route.coordinates[1] != [180.0, -0.24]  # the antipodal point was not kept
    assert distances[1] == pytest.approx(math.pi * EARTH_RADIUS_M, abs=1.0)


def test_normalize_track_distance_m_rejects_inconsistent_values() -> None:
    coords = [[103.8 + i * 1e-4, 1.3] for i in range(MAX_ROUTE_POINTS)]
    steps = [haversine_m(a, b) for a, b in pairwise(coords)]
    good = [0.0]
    for step in steps:
        good.append(round(good[-1] + step, 1))
    assert normalize_track_distance_m(good, coords, None) == tuple(good)
    signed = normalize_track_distance_m([-0.0, *good[1:]], coords, None)
    assert signed is not None and math.copysign(1.0, signed[0]) == 1.0
    flat = [*good[:250], good[249], *(round(v + good[249] - good[250], 1) for v in good[251:])]
    assert normalize_track_distance_m(flat, coords, (250,)) is not None

    bad: tuple[tuple[object, list[list[float]], tuple[int, ...] | None], ...] = (
        (None, coords, None),
        ("0,1", coords, None),
        (good[:-1], coords, None),
        (good[:3], coords[:3], None),
        ([0.0, 1.0], coords[:2], None),
        ([1.0, *good[1:]], coords, None),
        ([*good[:9], good[8] - 1, *good[10:]], coords, None),
        ([*good[:9], float("nan"), *good[10:]], coords, None),
        ([*good[:-1], float("inf")], coords, None),
        ([*good[:9], None, *good[10:]], coords, None),
        ([*good[:9], True, *good[10:]], coords, None),
        ([*good[:9], "9", *good[10:]], coords, None),
        ([*good[:-1], 10**400], coords, None),
        ([0.0] * MAX_ROUTE_POINTS, coords, None),  # every kept step is shorter than its chord
        (good, coords, (250,)),  # a part start must repeat the previous value
        ([*good[:-1], good[-1] + 0.04], coords, None),  # off the 0.1 m grid
        (good, [[103.8]] * MAX_ROUTE_POINTS, None),
        (good, [[0.0, 90.1], *coords[1:]], None),
        (good, [[float("nan"), 1.3], *coords[1:]], None),
        (good, [[*coords[0], 5.0], *coords[1:]], None),
    )
    for raw, points, starts in bad:
        assert normalize_track_distance_m(raw, points, starts) is None, raw
