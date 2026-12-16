"""Archive GPX validation and sampling, using only in-memory data."""

import pytest

from app.ingest.gpx import MAX_ROUTE_POINTS, parse_gpx_track_bytes

_NS = "http://www.topografix.com/GPX/1/1"
_HEADER = f'<gpx xmlns="{_NS}"><trk><trkseg>'
_END = "</trkseg></trk></gpx>"
_POINT = '<trkpt lat="1" lon="2"/>'


def test_prefixed_gpx_preserves_elevation_with_following_metadata():
    payload = (
        f'<g:gpx xmlns:g="{_NS}"><g:trk><g:trkseg>'
        '<g:trkpt lat="1" lon="2"><g:ele>-3.5</g:ele><g:time>ignored</g:time></g:trkpt>'
        "</g:trkseg></g:trk></g:gpx>"
    )
    track = parse_gpx_track_bytes(payload.encode())
    assert track and track.route.coordinates == [[2, 1]]
    assert track.elevations_m == [-3.5]
    assert track.elapsed_s is None


@pytest.mark.parametrize(
    "payload",
    [
        b"",
        b"<gpx><broken",
        f"{_HEADER}{_POINT}{_END}<broken".encode(),
        f"{_HEADER}{_END}".encode(),
        f'<trk xmlns="{_NS}"><trkseg>{_POINT}</trkseg></trk>'.encode(),
        f"<gpx><trk><trkseg>{_POINT}{_END}".encode(),
        f'<gpx xmlns="http://www.topografix.com/GPX/1/0"><trk><trkseg>{_POINT}{_END}'.encode(),
        f'{_HEADER}<trkpt xmlns="" lat="1" lon="2"/>{_END}'.encode(),
        f"<!DOCTYPE gpx>{_HEADER}{_POINT}{_END}".encode("utf-16"),
        f'<!DOCTYPE gpx [<!ENTITY v "1">]>{_HEADER}<trkpt lat="&v;" lon="2"/>{_END}'.encode(),
        f'<!DOCTYPE gpx [<!ENTITY x SYSTEM "file:///no">]>{_HEADER}<name>&x;</name>{_POINT}{_END}'.encode(),
    ],
)
def test_unsafe_or_invalid_gpx_bytes_are_rejected(payload):
    assert parse_gpx_track_bytes(payload) is None


def test_skip_invalid_coordinates_and_never_fill_missing_elevations():
    mixed = (
        '<trkpt lat="-90" lon="-180"><ele>-1.5</ele></trkpt><trkpt lat="91" lon="1"><ele>NaN</ele>'
        '</trkpt><trkpt lat="nan" lon="1"/><trkpt lat="1" lon="181"/><trkpt lat="1"/>'
        '<trkpt lat="90" lon="180"><ele>12.5</ele></trkpt>'
    )
    track = parse_gpx_track_bytes(f"{_HEADER}{mixed}{_END}".encode())
    assert track and track.route.coordinates == [[-180, -90], [180, 90]]
    assert track.elevations_m == [-1.5, 12.5]
    assert parse_gpx_track_bytes(f'{_HEADER}<trkpt lat="91" lon="0"/>{_END}'.encode()) is None
    p1 = '<trkpt lat="1" lon="2"><ele>10</ele></trkpt>'
    for ele in ("", "<ele></ele>", "<ele>NaN</ele>", "<ele>inf</ele>", "<ele>bad</ele>"):
        res = parse_gpx_track_bytes(
            f'{_HEADER}{p1}<trkpt lat="3" lon="4">{ele}</trkpt>{_END}'.encode()
        )
        assert res and res.elevations_m is None and res.route.coordinates == [[2, 1], [4, 3]]


def test_missing_elevation_on_unsampled_point_invalidates_whole_profile():
    sampled = {round(i * 599 / (MAX_ROUTE_POINTS - 1)) for i in range(MAX_ROUTE_POINTS)}
    missing_index = next(i for i in range(600) if i not in sampled)
    points = "".join(
        f'<trkpt lat="{1 + i * 1e-4:.6f}" lon="{103 + i * 1e-4:.6f}">'
        f"{'' if i == missing_index else f'<ele>{10 + i}</ele>'}</trkpt>"
        for i in range(600)
    )
    large = parse_gpx_track_bytes(f"{_HEADER}{points}{_END}".encode())
    assert large and len(large.route.coordinates) == MAX_ROUTE_POINTS and large.elevations_m is None
