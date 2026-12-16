"""Embedded archive GPX route persistence and indexed workout lookup."""

from __future__ import annotations

import json
from collections.abc import Callable
from dataclasses import dataclass
from itertools import groupby
from math import isfinite
from operator import itemgetter
from typing import Literal

import duckdb

from app.ingest.gpx import GpxTrack, parse_gpx_track_bytes
from app.models.route_contract import (
    MAX_ROUTE_POINTS,
    normalize_elapsed_s,
    normalize_track_distance_m,
    validate_segment_starts,
)
from app.models.templates import GpsRoute

ArchiveRouteState = Literal["available", "missing", "invalid", "excluded"]

_BATCH_SIZE = 32
_NON_AVAILABLE = ("missing", "invalid", "excluded")
_SQL_CREATE = (
    "CREATE TABLE archive_routes (workout_id INTEGER PRIMARY KEY, "
    "state VARCHAR NOT NULL CHECK (state IN ('available', 'missing', 'invalid', 'excluded')), "
    "coords DOUBLE[2][], elevations_m DOUBLE[], elapsed_s DOUBLE[], segment_starts INTEGER[], "
    "track_distance_m DOUBLE[])"
)
_SQL_REFS = (
    "FROM workout_routes wr INNER JOIN workouts w ON w.id = wr.workout_id "
    r"WHERE regexp_matches(wr.file_path, '[^\s\p{Z}]')"
)
_INSERT_PREFIX = (
    "INSERT INTO archive_routes (workout_id, state, coords, elevations_m, elapsed_s, "
    "segment_starts, track_distance_m) "
)
# Passing nested Python floats individually is expensive in DuckDB. The parameters
# carry only sampled numbers as text, which DuckDB casts to native numeric arrays.
_SQL_INSERT = (
    f"{_INSERT_PREFIX}SELECT unnest(?::INTEGER[]), unnest(?::VARCHAR[]), "
    "unnest(?::VARCHAR[])::DOUBLE[2][], unnest(?::VARCHAR[])::DOUBLE[], "
    "unnest(?::VARCHAR[])::DOUBLE[], unnest(?::VARCHAR[])::INTEGER[], "
    "unnest(?::VARCHAR[])::DOUBLE[]"
)
_SQL_HAS_ARCHIVE = (
    "SELECT 1 FROM duckdb_tables() WHERE database_name = current_database() "
    "AND schema_name = current_schema() AND lower(table_name) = 'archive_routes' LIMIT 1"
)
_SQL_SELECT = (
    "SELECT state, coords, elevations_m, {elapsed}, {segments}, {distances} "
    "FROM archive_routes WHERE workout_id = ?"
)
_SQL_ELAPSED = "CASE WHEN state = 'available' AND len(elapsed_s) = len(coords) THEN elapsed_s END"
_SQL_TRACK_DISTANCE = (
    "CASE WHEN state = 'available' AND len(track_distance_m) = len(coords) "
    "THEN track_distance_m END"
)
_SEGMENT_TYPE = "INTEGER[]"


@dataclass(frozen=True)
class ArchiveRoute:
    """Stored archive route resolution state and optional bounded GPX track."""

    track: GpxTrack | None
    state: ArchiveRouteState


def store_archive_routes(
    conn: duckdb.DuckDBPyConnection, read_gpx: Callable[[str], bytes | None] | None
) -> int:
    """Run once after ZIP ingestion commits, returning the number of workouts saved.

    Keep the first valid distinct reference in lexical order, without joining tracks.
    A missing reader excludes referenced workouts without opening any GPX members.
    """
    # A temporary table can shadow a newly created permanent table during INSERT.
    tables = {name.casefold() for (name,) in conn.execute("SHOW TABLES").fetchall()}
    if "archive_routes" in tables:
        raise duckdb.CatalogException("archive_routes already exists in staging")
    conn.execute(_SQL_CREATE)
    if not {"workouts", "workout_routes"} <= tables:
        return 0
    if read_gpx is None:
        conn.execute(
            f"{_INSERT_PREFIX}"
            f"SELECT DISTINCT wr.workout_id, 'excluded', NULL, NULL, NULL, NULL, NULL {_SQL_REFS}"
        )
        return 0
    saved = 0
    batch: list[tuple[int, ArchiveRouteState, *tuple[str | None, ...]]] = []
    # A separate cursor keeps the ordered read open across batch writes.
    with conn.cursor() as cursor:
        cursor.execute(
            'SELECT DISTINCT wr.workout_id, wr.file_path COLLATE "binary" '
            f"{_SQL_REFS} ORDER BY 1, 2"
        )
        for workout_id, group in groupby(iter(cursor.fetchone, None), key=itemgetter(0)):
            state: ArchiveRouteState = "missing"
            track: GpxTrack | None = None
            for _, ref in group:
                try:
                    raw = read_gpx(str(ref))
                except ValueError:
                    state = "invalid"
                    continue
                if raw is None:
                    continue
                track = parse_gpx_track_bytes(raw)
                del raw
                if track is not None:
                    state = "available"
                    saved += 1
                    break
                state = "invalid"
            coords = json.dumps(track.route.coordinates, allow_nan=False) if track else None
            elevations = track.elevations_m if track else None
            profile = json.dumps(elevations, allow_nan=False) if elevations is not None else None
            valid_elapsed = (
                normalize_elapsed_s(track.elapsed_s, len(track.route.coordinates))
                if track
                else None
            )
            elapsed = (
                json.dumps(valid_elapsed, allow_nan=False) if valid_elapsed is not None else None
            )
            # An available row always records its parts: [] is one part, NULL is unknown.
            parts = json.dumps(list(track.segment_starts or ())) if track else None
            lengths = track.track_distance_m if track else None
            distances = json.dumps(list(lengths), allow_nan=False) if lengths else None
            batch.append((int(workout_id), state, coords, profile, elapsed, parts, distances))
            if len(batch) >= _BATCH_SIZE:
                conn.execute(_SQL_INSERT, [list(c) for c in zip(*batch, strict=True)])
                batch.clear()
    if batch:
        conn.execute(_SQL_INSERT, [list(c) for c in zip(*batch, strict=True)])
    return saved


def read_archive_route(conn: duckdb.DuckDBPyConnection, workout_id: int) -> ArchiveRoute | None:
    """Read a ZIP route, returning None only for databases without the archive table."""
    if conn.execute(_SQL_HAS_ARCHIVE).fetchone() is None:
        return None
    # A foreign column type can fail during DuckDB's conversion to Python,
    # before a malformed timing value could be discarded by the validator.
    table = conn.table("archive_routes")
    columns = {
        name.lower(): str(dtype) for name, dtype in zip(table.columns, table.types, strict=True)
    }
    # Tables created before parts were recorded have no segment column and read as one
    # part. A present column of any other type is never read and fails closed below.
    segment_type = columns.get("segment_starts")
    sql = _SQL_SELECT.format(
        elapsed=_SQL_ELAPSED if columns.get("elapsed_s") == "DOUBLE[]" else "NULL",
        segments="segment_starts" if segment_type == _SEGMENT_TYPE else "NULL",
        # Older tables have no track distances; a foreign type is never converted.
        distances=_SQL_TRACK_DISTANCE if columns.get("track_distance_m") == "DOUBLE[]" else "NULL",
    )
    row = conn.execute(sql, [workout_id]).fetchone()
    if row is None:
        return ArchiveRoute(None, "missing")
    state, raw_coords, raw_elev, raw_elapsed, raw_starts, raw_distances = row
    if state != "available":
        return ArchiveRoute(None, state if state in _NON_AVAILABLE else "invalid")
    try:
        if not raw_coords or len(raw_coords) > MAX_ROUTE_POINTS:
            return ArchiveRoute(None, "invalid")
        coords = [[float(lon), float(lat)] for lon, lat in raw_coords]
        if raw_elev is not None and len(raw_elev) != len(coords):
            return ArchiveRoute(None, "invalid")
        elev = None if raw_elev is None else [float(v) for v in raw_elev]
    except (TypeError, ValueError):
        return ArchiveRoute(None, "invalid")
    if not all(
        isfinite(x) and isfinite(y) and -180 <= x <= 180 and -90 <= y <= 90 for x, y in coords
    ) or (elev is not None and not all(isfinite(v) for v in elev)):
        return ArchiveRoute(None, "invalid")
    starts: tuple[int, ...] | None = None
    if segment_type is not None:
        try:
            # NULL, NULL items, a foreign type or a bad order never joins parts.
            starts = validate_segment_starts(
                raw_starts if segment_type == _SEGMENT_TYPE else None, len(coords)
            )
        except ValueError:
            return ArchiveRoute(None, "invalid")
    elapsed = normalize_elapsed_s(raw_elapsed, len(coords))
    # Inconsistent distances are dropped; the geometry and its parts stay valid.
    distances = normalize_track_distance_m(raw_distances, coords, starts)
    track = GpxTrack(
        GpsRoute(type="LineString", coordinates=coords),
        elev,
        elapsed_s=elapsed,
        segment_starts=starts,
        track_distance_m=distances,
    )
    return ArchiveRoute(track, "available")
