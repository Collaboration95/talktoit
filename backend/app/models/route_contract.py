"""Pure GPS route sampling contracts shared by GPX parsing, storage, queries and API models.

Standard library only: chat answers and API models validate stored routes without
loading the XML parser.
"""

from __future__ import annotations

from collections.abc import Sequence
from math import asin, cos, isfinite, radians, sin, sqrt

MAX_ROUTE_POINTS = 500
# Mean Earth radius shared by every route distance (and the frontend projection).
EARTH_RADIUS_M = 6_371_008.8
# Track distances are rounded to 0.1 m, so a kept step may look up to 0.1 m short.
_TRACK_ROUNDING_SLACK_M = 0.1 + 1e-6
# Near antipodal points the haversine loses about half its digits (asin near 1), up to
# a few decimetres at half the Earth's circumference. Allow a length-proportional margin.
_HAVERSINE_RELATIVE_SLACK = 1e-7


def haversine_m(first: Sequence[float], second: Sequence[float]) -> float:
    """Return great-circle metres between two [longitude, latitude] points.

    Rounding can push the haversine just above 1 for antipodal points. It is clamped.
    """
    lon1, lat1 = radians(float(first[0])), radians(float(first[1]))
    lon2, lat2 = radians(float(second[0])), radians(float(second[1]))
    haversine = sin((lat2 - lat1) / 2) ** 2 + cos(lat1) * cos(lat2) * sin((lon2 - lon1) / 2) ** 2
    return EARTH_RADIUS_M * 2 * asin(sqrt(min(1.0, haversine)))


def normalize_track_distance_m(
    raw_distances: object,
    coordinates: Sequence[Sequence[float]],
    segment_starts: Sequence[int] | None,
) -> tuple[float, ...] | None:
    """Return consistent cumulative track metres for a sampled route, or drop them.

    Values lie on the 0.1 m grid, start at zero and never decrease. They repeat the
    previous value at a part start. Each kept step is at least its straight
    great-circle chord, less rounding. Only a sampled route (exactly
    ``MAX_ROUTE_POINTS`` finite 2D samples) has them.
    """
    count = len(coordinates)
    if (
        not isinstance(raw_distances, list | tuple)
        or count != MAX_ROUTE_POINTS
        or len(raw_distances) != count
        or not all(
            isinstance(point, list | tuple)
            and len(point) == 2
            and isfinite(point[0])
            and isfinite(point[1])
            and -180 <= point[0] <= 180
            and -90 <= point[1] <= 90
            for point in coordinates
        )
    ):
        return None
    breaks = frozenset(segment_starts or ())
    values: list[float] = []
    for index, item in enumerate(raw_distances):
        if type(item) not in (int, float):
            return None
        try:
            value = float(item) + 0.0  # Adding zero turns -0.0 into 0.0.
        except OverflowError:
            return None
        if not isfinite(value) or round(value, 1) != value:
            return None
        if not values:
            if value != 0:
                return None
        elif index in breaks:
            if value != values[-1]:
                return None
        elif value < values[-1]:
            return None
        else:
            chord = haversine_m(coordinates[index - 1], coordinates[index])
            slack = _TRACK_ROUNDING_SLACK_M + _HAVERSINE_RELATIVE_SLACK * chord
            if value - values[-1] < chord - slack:
                return None
        values.append(value)
    return tuple(values)


def validate_segment_starts(raw_starts: object, point_count: int) -> tuple[int, ...] | None:
    """Return validated part starts, or ``None`` for an empty list (one part).

    Raise ``ValueError`` for anything else. Callers must not treat a malformed list
    as permission to join parts.
    """
    if not isinstance(raw_starts, list | tuple) or not 1 <= point_count <= MAX_ROUTE_POINTS:
        raise ValueError("Malformed route segment starts")
    previous = 0
    for item in raw_starts:
        # Never coerce booleans, floats or strings into sample indices.
        if type(item) is not int or not previous < item < point_count:
            raise ValueError("Malformed route segment starts")
        previous = item
    return tuple(raw_starts) or None


def normalize_elapsed_s(raw_elapsed: object, point_count: int) -> list[float] | None:
    """Return complete, aligned relative seconds or drop only the timing."""
    if (
        not isinstance(raw_elapsed, list | tuple)
        or not 2 <= point_count <= MAX_ROUTE_POINTS
        or len(raw_elapsed) != point_count
    ):
        return None
    values: list[float] = []
    for item in raw_elapsed:
        # Never coerce booleans or strings into measurements.
        if type(item) not in (int, float):
            return None
        try:
            seconds = float(item)
        except OverflowError:
            return None
        if not isfinite(seconds) or (values and seconds <= values[-1]):
            return None
        values.append(seconds)
    if values[0] != 0:
        return None
    values[0] = 0.0
    return values
