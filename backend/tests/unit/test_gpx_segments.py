"""Recorded GPX parts: explicit <trk>/<trkseg> boundaries survive bounded sampling."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from itertools import pairwise
from pathlib import Path
from typing import Literal

import pytest

from app.ingest import gpx
from app.ingest.gpx import (
    GpxTrack,
    _sample_indices,
    _sample_part_indices,
    parse_gpx_track,
    parse_gpx_track_bytes,
)
from app.models.route_contract import MAX_ROUTE_POINTS, validate_segment_starts

_START = datetime(2026, 6, 5, 7, 0, 0, tzinfo=UTC)
Mode = Literal["path", "bytes"]


def _pt(i: int, *, second: int | None = None, ele: bool = True, lat: str | None = None) -> str:
    """One synthetic point; the latitude can be overridden to make it invalid."""
    stamp = (_START + timedelta(seconds=i if second is None else second)).strftime(
        "%Y-%m-%dT%H:%M:%SZ"
    )
    ele_xml = f"<ele>{10 + i % 7}</ele>" if ele else ""
    return (
        f'<trkpt lat="{lat if lat is not None else f"{1.3 + i * 1e-4:.6f}"}" '
        f'lon="{103.8 + i * 1e-4:.6f}">{ele_xml}<time>{stamp}</time></trkpt>'
    )


def _seg(points: list[str]) -> str:
    return f"<trkseg>{''.join(points)}</trkseg>"


def _doc(*tracks: str) -> str:
    return (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<gpx version="1.1" creator="test" xmlns="http://www.topografix.com/GPX/1/1">'
        + "".join(f"<trk>{body}</trk>" for body in tracks)
        + "</gpx>"
    )


def _parts_doc(lengths: list[int]) -> str:
    """One track whose segments hold consecutive synthetic points of the given lengths."""
    body, i = [], 0
    for length in lengths:
        body.append(_seg([_pt(k) for k in range(i, i + length)]))
        i += length
    return _doc("".join(body))


def _parse(mode: Mode, tmp_path: Path, text: str) -> GpxTrack | None:
    if mode == "bytes":
        return parse_gpx_track_bytes(text.encode())
    path = tmp_path / "route.gpx"
    path.write_text(text, encoding="utf-8")
    gpx.clear_gpx_route_cache()
    return parse_gpx_track(path, allowed_root=tmp_path)


@pytest.mark.parametrize("mode", ["path", "bytes"])
def test_new_track_or_segment_starts_a_part_in_both_parse_paths(mode: Mode, tmp_path: Path) -> None:
    text = _doc(_seg([_pt(0), _pt(1), _pt(2)]) + _seg([_pt(3), _pt(4)]), _seg([_pt(5), _pt(6)]))
    track = _parse(mode, tmp_path, text)

    assert track is not None
    assert len(track.route.coordinates) == 7
    assert track.segment_starts == (3, 5)
    assert track.elevations_m is not None and len(track.elevations_m) == 7
    assert track.elapsed_s == [float(i) for i in range(7)]
    single = _parse(mode, tmp_path, _doc(_seg([_pt(i) for i in range(4)])))
    assert single is not None and single.segment_starts is None


@pytest.mark.parametrize("mode", ["path", "bytes"])
def test_parts_follow_valid_points_only(mode: Mode, tmp_path: Path) -> None:
    """Invalid points never create or remove a break; empty segments vanish."""
    bad = _pt(99, lat="91")
    text = _doc(
        _seg([_pt(0), _pt(1), bad]) + _seg([bad, _pt(2), _pt(3)]) + _seg([]) + _seg([bad]),
        "<name>second</name>" + _seg([_pt(4)]),
    )
    track = _parse(mode, tmp_path, text)
    assert track is not None and len(track.route.coordinates) == 5
    assert track.segment_starts == (2, 4)  # the last part is a single recorded point

    same = _parse(mode, tmp_path, _doc(_seg([_pt(0), bad, bad, _pt(1), _pt(2)])))
    assert same is not None and same.segment_starts is None

    # Points outside a segment form their own parts; consecutive points must share a parent.
    stray = _parse(mode, tmp_path, _doc(_pt(0) + _seg([_pt(1), _pt(2)]) + _pt(3)))
    assert stray is not None and stray.segment_starts == (1, 3)


def test_single_part_sampling_is_unchanged() -> None:
    for n in (1, 2, 499, 500, 501, 777, 3000, 8000, 100_003):
        assert _sample_part_indices(n, ()) == (_sample_indices(n), ())


def test_multi_part_sampling_keeps_every_endpoint_and_shares_the_rest() -> None:
    assert _sample_part_indices(7, (3, 5)) == (list(range(7)), (3, 5))
    layouts = [[5000, 2, 2998], [1500, 1500], [1, 600, 1], [2] * 248 + [7], [3] * 250]
    # Deterministic pseudo-random layouts: 2-40 parts of 1-900 points each.
    layouts += [[(j * 7919 + k * 104_729) % 900 + 1 for k in range(2 + j % 39)] for j in range(200)]
    for lengths in layouts:
        n = sum(lengths)
        starts = [sum(lengths[:j]) for j in range(1, len(lengths))]
        result = _sample_part_indices(n, starts)
        assert result is not None, lengths
        indices, kept_starts = result
        assert len(indices) == min(n, MAX_ROUTE_POINTS)
        assert all(a < b for a, b in pairwise(indices))
        assert len(kept_starts) == len(starts)
        assert [indices[k] for k in kept_starts] == starts
        assert [indices[k - 1] for k in kept_starts] == [s - 1 for s in starts]
        assert indices[0] == 0 and indices[-1] == n - 1
        if n > MAX_ROUTE_POINTS:
            # Each part's spare samples are within one of its exact proportional share.
            bounds = [0, *kept_starts, len(indices)]
            counts = [b - a for a, b in pairwise(bounds)]
            base = [min(length, 2) for length in lengths]
            budget = MAX_ROUTE_POINTS - sum(base)
            spare = n - sum(base)
            for count, b, length in zip(counts, base, lengths, strict=True):
                assert abs(count - b - budget * (length - b) / spare) < 1
    indices, kept_starts = _sample_part_indices(8000, (5000, 5002)) or ([], ())
    assert kept_starts == (311, 313) and indices[311:313] == [5000, 5001]


@pytest.mark.parametrize("mode", ["path", "bytes"])
def test_too_many_parts_never_join_or_drop(mode: Mode, tmp_path: Path) -> None:
    """Parts needing more than 500 endpoints are unrepresentable, so no route is produced."""
    assert _sample_part_indices(502, list(range(2, 502, 2))) is None
    assert _parse(mode, tmp_path, _parts_doc([2] * 251)) is None

    edge = _parse(mode, tmp_path, _parts_doc([3] * 250))
    assert edge is not None and len(edge.route.coordinates) == MAX_ROUTE_POINTS
    assert edge.segment_starts == tuple(range(2, 500, 2))
    small = _parse(mode, tmp_path, _parts_doc([1] * 500))
    assert small is not None and small.segment_starts == tuple(range(1, 500))


@pytest.mark.parametrize("mode", ["path", "bytes"])
def test_measurements_stay_aligned_and_all_or_nothing_across_parts(
    mode: Mode, tmp_path: Path
) -> None:
    part_two = [_pt(i, second=i + 1500) for i in range(300, 600)]
    gap = _parse(mode, tmp_path, _doc(_seg([_pt(i) for i in range(300)]) + _seg(part_two)))
    assert gap is not None and gap.segment_starts == (250,)
    assert gap.elapsed_s is not None and gap.elevations_m is not None
    assert len(gap.elapsed_s) == len(gap.elevations_m) == MAX_ROUTE_POINTS
    # The recorded gap is kept as measured time between the parts' endpoints.
    assert gap.elapsed_s[249] == 299.0 and gap.elapsed_s[250] == 1800.0

    no_ele = [_pt(i, ele=i != 303) for i in range(300, 600)]
    missing = _parse(mode, tmp_path, _doc(_seg([_pt(i) for i in range(300)]) + _seg(no_ele)))
    assert missing is not None and missing.elevations_m is None
    assert missing.segment_starts == (250,) and missing.elapsed_s is not None

    earlier = [_pt(i, second=i - 300) for i in range(300, 400)]
    rewound = _parse(mode, tmp_path, _doc(_seg([_pt(i) for i in range(300)]) + _seg(earlier)))
    assert rewound is not None and rewound.elapsed_s is None
    assert rewound.segment_starts == (300,) and rewound.elevations_m is not None


def test_validate_segment_starts_accepts_only_strict_in_range_integers() -> None:
    assert validate_segment_starts([], 5) is None
    assert validate_segment_starts((), 1) is None
    assert validate_segment_starts([1, 2, 4], 5) == (1, 2, 4)
    assert validate_segment_starts((499,), MAX_ROUTE_POINTS) == (499,)
    bad: tuple[tuple[object, int], ...] = (
        (None, 5),
        ("1", 5),
        ({1}, 5),
        ([0], 5),
        ([5], 5),
        ([-1], 5),
        ([2, 2], 5),
        ([3, 2], 5),
        ([True], 5),
        ([1.0], 5),
        (["1"], 5),
        ([None], 5),
        ([1, None], 5),
        ([1], 1),
        ([], 0),
        ([], MAX_ROUTE_POINTS + 1),
    )
    for raw, count in bad:
        with pytest.raises(ValueError):
            validate_segment_starts(raw, count)
