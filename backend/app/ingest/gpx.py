"""GPX track and route parser.

Extract bounded 2D GeoJSON LineString coordinates and optional aligned elevations and elapsed times.
Separate ``<trk>``/``<trkseg>`` parts keep their own endpoints and are reported, never joined.
Only external companion files use the shared cache. Archive bytes are never cached.
"""

from __future__ import annotations

import io
import re
from array import array
from collections.abc import Iterable, Iterator, Sequence
from dataclasses import dataclass
from datetime import datetime
from functools import lru_cache
from itertools import pairwise
from math import asin, cos, isfinite, radians, sin, sqrt
from pathlib import Path
from typing import Any

import ciso8601
from lxml import etree  # type: ignore[import-untyped]

from app.models.route_contract import EARTH_RADIUS_M, MAX_ROUTE_POINTS
from app.models.templates import GpsRoute

# GPX XML namespace
_NS = "http://www.topografix.com/GPX/1/1"
_GPX_TAG = f"{{{_NS}}}gpx"
_TRKPT_TAG = f"{{{_NS}}}trkpt"
_ELE_TAG = f"{{{_NS}}}ele"
_TIME_TAG = f"{{{_NS}}}time"
# Require a complete, offset-aware GPX dateTime. Preserve precision through
# nanoseconds and allow additional trailing zeros without silently truncating.
_ISO_TIME_RE = re.compile(
    r"[0-9]{4}-[0-9]{2}-[0-9]{2}T"
    r"(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]"
    r"(?:\.([0-9]{1,9})0*)?"
    r"(?:Z|[+-](?:(?:0[0-9]|1[0-3]):[0-5][0-9]|14:00))",
    re.ASCII,
)
_NS_PER_SECOND = 1_000_000_000


class _DenyExternalResolver(etree.Resolver):  # pyright: ignore[reportUntypedBaseClass]
    """Block all external file and network lookups during in-memory XML parsing."""

    def resolve(
        self,
        system_url: str | None,
        public_id: str | None,
        context: object,
    ) -> None:
        """Refuse every external entity or DTD resolution attempt."""
        raise ValueError("External XML resolution is disabled")


@dataclass(frozen=True)
class GpxTrack:
    """Parsed GPX track with bounded 2D coordinates and optional elevations and elapsed times.

    ``segment_starts`` lists the sample index that begins each recorded part after
    the first. The step into such an index was never travelled. ``None`` means one part.
    ``track_distance_m`` is present only when sampling dropped points. It gives the
    cumulative length of the full recorded polyline at each kept sample.
    """

    route: GpsRoute
    elevations_m: list[float] | None = None
    elapsed_s: list[float] | None = None
    segment_starts: tuple[int, ...] | None = None
    track_distance_m: tuple[float, ...] | None = None


def _sample_indices(point_count: int, max_points: int = MAX_ROUTE_POINTS) -> list[int]:
    """Return uniformly spaced indices that preserve the first and last point."""
    if point_count <= max_points:
        return list(range(point_count))
    step = (point_count - 1) / (max_points - 1)
    return [round(index * step) for index in range(max_points)]


def _sample_part_indices(
    point_count: int, part_starts: Sequence[int], max_points: int = MAX_ROUTE_POINTS
) -> tuple[list[int], tuple[int, ...]] | None:
    """Sample each recorded part separately, keeping both endpoints of every part.

    Return the kept indices and the kept position that begins each later part, or
    ``None`` when the parts need more than ``max_points`` endpoints. One part uses
    the plain uniform sampler, so ordinary tracks keep exactly the same samples.
    """
    if not part_starts:
        return _sample_indices(point_count, max_points), ()
    if point_count <= max_points:
        return list(range(point_count)), tuple(part_starts)
    edges = [0, *part_starts, point_count]
    lengths = [end - start for start, end in pairwise(edges)]
    counts = [min(length, 2) for length in lengths]
    budget = max_points - sum(counts)
    if budget < 0:
        return None
    # Share the remaining samples by interior points (largest remainder, earlier part
    # first). Each share stays below its part's spare points because point_count > max_points.
    spares = [length - count for length, count in zip(lengths, counts, strict=True)]
    total_spare = sum(spares)
    quotas = [budget * spare for spare in spares]
    counts = [count + quota // total_spare for count, quota in zip(counts, quotas, strict=True)]
    order = sorted(range(len(lengths)), key=lambda part: (-(quotas[part] % total_spare), part))
    for part in order[: max_points - sum(counts)]:
        counts[part] += 1
    indices: list[int] = []
    kept_starts: list[int] = []
    for start, length, count in zip(edges, lengths, counts, strict=False):
        if indices:
            kept_starts.append(len(indices))
        indices.extend(start + offset for offset in _sample_indices(length, count))
    return indices, tuple(kept_starts)


def _track_distance_m(
    lons: Sequence[float], lats: Sequence[float], indices: Sequence[int], part_starts: Sequence[int]
) -> tuple[float, ...]:
    """Return the cumulative full-polyline metres at each kept index, rounded to 0.1 m.

    Every recorded step counts, with no jitter threshold or deduplication. A step into a
    part start adds nothing, so the value repeats there. The formula is ``haversine_m``.
    """
    breaks = frozenset(part_starts)
    kept = iter(indices[1:])  # indices[0] is always the first point, at 0 m
    next_kept = next(kept, -1)
    distances = [0.0]
    total = 0.0
    lon1, lat1 = radians(lons[0]), radians(lats[0])
    cos1 = cos(lat1)
    for index in range(1, len(lons)):
        lon2, lat2 = radians(lons[index]), radians(lats[index])
        cos2 = cos(lat2)
        if index not in breaks:
            haversine = sin((lat2 - lat1) / 2) ** 2 + cos1 * cos2 * sin((lon2 - lon1) / 2) ** 2
            total += EARTH_RADIUS_M * 2 * asin(sqrt(min(1.0, haversine)))
        if index == next_kept:
            distances.append(round(total, 1))
            next_kept = next(kept, -1)
        lon1, lat1, cos1 = lon2, lat2, cos2
    return tuple(distances)


def _parse_elevation_text(raw_text: str | None) -> float | None:
    """Parse a GPX ``<ele>`` text value into a finite elevation in metres."""
    if raw_text is None:
        return None
    try:
        elevation = float(raw_text)
    except ValueError:
        return None
    return elevation if isfinite(elevation) else None


def _parse_time_text(raw_text: str | None) -> tuple[datetime, int] | None:
    """Parse a strict GPX 1.1 ``<time>`` value into an aware datetime and sub-microsecond ns."""
    if raw_text is None:
        return None
    text = raw_text.strip(" \t\r\n")
    match = _ISO_TIME_RE.fullmatch(text)
    if match is None:
        return None
    try:
        dt = ciso8601.parse_datetime(text)
    except (OverflowError, ValueError):
        return None
    frac_text = match.group(1)
    if frac_text is None or len(frac_text) <= 6:
        return dt, 0
    return dt, int(frac_text[6:9].ljust(3, "0"))


def _elapsed_seconds(origin: tuple[datetime, int], point: tuple[datetime, int]) -> float:
    """Subtract aware times before converting to float, including any extra nanoseconds."""
    delta = point[0] - origin[0]
    seconds = delta.days * 86_400 + delta.seconds
    nanos = delta.microseconds * 1_000 + point[1] - origin[1]
    return (seconds * _NS_PER_SECOND + nanos) / _NS_PER_SECOND


def simplify_route_points(
    coords: list[list[float]], max_points: int = MAX_ROUTE_POINTS
) -> list[list[float]]:
    """Uniformly downsample an ordered route while retaining its endpoints."""
    if len(coords) <= max_points:
        return coords
    return [coords[index] for index in _sample_indices(len(coords), max_points)]


def _extract_gpx_track(trkpts: Iterable[Any]) -> GpxTrack | None:
    """Extract bounded 2D coordinates and optional aligned elevations and elapsed times.

    A recorded part is a run of valid points under one parent element, which in
    GPX 1.1 is one ``<trkseg>``. Parts are never joined, and no time or distance
    heuristic splits a part.
    """
    lons = array("d")
    lats = array("d")
    # The exact sample indices depend on the final number of valid points.
    elevations: array[float] | None = array("d")
    elapsed: array[float] | None = array("d")
    origin: tuple[datetime, int] | None = None
    part_starts = array("q")
    # Holding the current parent keeps its lxml proxy alive, so identity is reliable.
    part_parent: object = None

    for trkpt in trkpts:
        lat_str = trkpt.get("lat")
        lon_str = trkpt.get("lon")
        if lat_str is None or lon_str is None:
            continue
        try:
            lon, lat = float(lon_str), float(lat_str)
        except ValueError:
            continue
        if not (isfinite(lon) and isfinite(lat) and -180 <= lon <= 180 and -90 <= lat <= 90):
            continue
        parent = trkpt.getparent()
        if parent is not part_parent:
            if lons:
                part_starts.append(len(lons))
            part_parent = parent
        lons.append(lon)
        lats.append(lat)

        ele_elem = None
        if elapsed is not None:
            time_elem = None
            duplicate_time = False
            for child in trkpt:
                tag = child.tag
                if tag == _TIME_TAG:
                    if time_elem is not None:
                        duplicate_time = True
                    else:
                        time_elem = child
                elif elevations is not None and ele_elem is None and tag == _ELE_TAG:
                    ele_elem = child

            sample = (
                _parse_time_text(time_elem.text)
                if time_elem is not None and not duplicate_time and len(time_elem) == 0
                else None
            )
            if sample is None:
                elapsed = None
            elif origin is None:
                origin = sample
                elapsed.append(0.0)
            else:
                # Check every valid point, including points that sampling may skip.
                seconds = _elapsed_seconds(origin, sample)
                if not isfinite(seconds) or seconds <= elapsed[-1]:
                    elapsed = None
                else:
                    elapsed.append(seconds)
        elif elevations is not None:
            ele_elem = trkpt.find(_ELE_TAG)

        if elevations is not None:
            elevation = _parse_elevation_text(ele_elem.text if ele_elem is not None else None)
            if elevation is None:
                elevations = None
            else:
                elevations.append(elevation)

    point_count = len(lons)
    if point_count == 0:
        return None

    sampled = _sample_part_indices(point_count, part_starts, MAX_ROUTE_POINTS)
    if sampled is None:
        # Too many parts to keep every part's endpoints: never join or drop parts.
        return None
    indices, kept_starts = sampled
    sampled_coords = [[lons[index], lats[index]] for index in indices]
    sampled_elevations = (
        [elevations[index] for index in indices] if elevations is not None else None
    )
    sampled_elapsed = (
        [elapsed[index] for index in indices] if elapsed is not None and point_count >= 2 else None
    )
    # Only a sampled track needs the full recorded length; otherwise the kept points are it.
    track_distance = (
        _track_distance_m(lons, lats, indices, part_starts) if len(indices) < point_count else None
    )

    return GpxTrack(
        route=GpsRoute(type="LineString", coordinates=sampled_coords),
        elevations_m=sampled_elevations,
        elapsed_s=sampled_elapsed,
        segment_starts=kept_starts or None,
        track_distance_m=track_distance,
    )


def _archive_track_points(data: bytes) -> Iterator[Any]:
    """Stream GPX 1.1 ``<trkpt>`` elements from bytes while pruning finished subtrees."""
    context = etree.iterparse(
        io.BytesIO(data),
        events=("end",),
        resolve_entities=False,
        load_dtd=False,
        no_network=True,
        huge_tree=False,
        collect_ids=False,
        recover=False,
    )
    context.resolvers.add(_DenyExternalResolver())
    # The root and DTD are known by the first end event. Keep reading to EOF
    # so malformed trailing content still invalidates the entire track.
    for index, (_, elem) in enumerate(context):
        if index == 0:
            tree = elem.getroottree()
            if tree.getroot().tag != _GPX_TAG or tree.docinfo.doctype:
                raise ValueError("Invalid GPX 1.1 document")
        if elem.tag == _TRKPT_TAG:
            yield elem
        # Keep direct children (including elevations and timestamps) until their track point ends.
        parent = elem.getparent()
        if parent is not None and parent.tag == _TRKPT_TAG:
            continue
        elem.clear()
        if parent is not None:
            while elem.getprevious() is not None:
                del parent[0]


def parse_gpx_track_bytes(data: bytes) -> GpxTrack | None:
    """Stream an uncached GPX 1.1 member without external resolution or DTDs."""
    if not data:
        return None
    try:
        return _extract_gpx_track(_archive_track_points(data))
    except (etree.LxmlError, TypeError, ValueError):
        return None


@lru_cache(maxsize=128)
def _parse_gpx_track_cached(resolved_path: str, mtime_ns: int, size: int) -> GpxTrack | None:
    """Parse one filesystem version of a GPX track, including negative results."""
    if mtime_ns < 0 or size < 0:
        return None

    try:
        parser = etree.XMLParser(resolve_entities=False, no_network=True)
        tree = etree.parse(resolved_path, parser)
        root = tree.getroot()
    except Exception:
        return None

    return _extract_gpx_track(root.iter(_TRKPT_TAG))


def clear_gpx_route_cache() -> None:
    """Clear the process-local route/track cache for test and lifecycle isolation."""
    _parse_gpx_track_cached.cache_clear()


def parse_gpx_track(
    file_path: str | Path, allowed_root: str | Path | None = None
) -> GpxTrack | None:
    """Parse a GPX file into a bounded 2D route and aligned optional elevations and elapsed times.

    Args:
        file_path: Path to the GPX file. Relative paths are resolved against
            the directory of the original export.xml (the file reference is a
            sibling of the export).
        allowed_root: Optional export directory; paths outside it are refused.

    Returns:
        A :class:`GpxTrack` with bounded 2D route coordinates, aligned
        elevations in metres (present only when every valid track point has a
        finite ``<ele>`` value), and aligned elapsed seconds (present only when
        every valid point has an offset-aware timestamp and at least two
        such points occur in strictly increasing time order), or ``None`` if the file cannot be
        parsed or contains no valid track points.
    """
    try:
        raw_path = str(file_path)
        candidate = Path(raw_path).expanduser()
        if allowed_root is not None and (
            not candidate.is_absolute() or raw_path.startswith("/workout-routes/")
        ):
            candidate = Path(allowed_root).expanduser() / raw_path.lstrip("/")
        path = candidate.resolve()
        if allowed_root is not None:
            root = Path(allowed_root).expanduser().resolve()
            try:
                path.relative_to(root)
            except ValueError:
                return None
        stat = path.stat()
    except (OSError, RuntimeError):
        # Keep missing files negatively cached. A later-created file gets a
        # different (real) stat key and is therefore parsed normally.
        try:
            resolved_path = Path(file_path).expanduser().resolve(strict=False)
        except (OSError, RuntimeError):
            return None
        return _parse_gpx_track_cached(str(resolved_path), -1, -1)

    return _parse_gpx_track_cached(str(path), stat.st_mtime_ns, stat.st_size)


def parse_gpx_route(
    file_path: str | Path, allowed_root: str | Path | None = None
) -> GpsRoute | None:
    """Parse a GPX file and return a 2D GeoJSON LineString of the track.

    Args:
        file_path: Path to the GPX file. Relative paths are resolved against
            the directory of the original export.xml (the file reference is a
            sibling of the export).
        allowed_root: Optional export directory; paths outside it are refused.

    Returns:
        A :class:`GpsRoute` with 2D track coordinates, or ``None`` if the file
        cannot be parsed or contains no track points.
    """
    track = parse_gpx_track(file_path, allowed_root=allowed_root)
    return None if track is None else track.route
