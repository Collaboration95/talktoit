"""Dashboard API routes — non-chat health data panels."""

from __future__ import annotations

import os
import time
from collections.abc import Generator, Sequence
from datetime import UTC, date, datetime, timedelta
from itertools import pairwise
from pathlib import Path as FilePath
from typing import Annotated, Literal

import duckdb
from fastapi import APIRouter, Depends, HTTPException, Path, Query

from app.analytics.metric_catalog import METRIC_CATALOG
from app.analytics.registry import (
    execute_activity_summary,
    execute_metric_trend,
    execute_workout_collection,
)
from app.api.deps import get_app_state_repository
from app.db.aggregations import (
    DEFAULT_TZ,
    minutes_from_duration,
    to_local_dt,
    utc_bounds,
)
from app.db.async_worker import db_worker_endpoint
from app.db.connection import dataset_snapshot, resolve_db_path, snapshot_for_connection
from app.db.dashboard_cache import (
    DashboardContext,
    resolve_dashboard_context,
    resolve_global_capabilities,
)
from app.db.data_profile import DataProfile
from app.db.dataset_lifecycle import DatasetBusyError, DatasetRecoveryError
from app.db.queries import (
    SQL_CAPABILITIES_ACTIVITY_SUMMARIES_IN_WINDOW,
    SQL_CAPABILITIES_RECORD_HEALTH_IN_WINDOW,
    SQL_CAPABILITIES_RECORD_HEALTH_IN_WINDOW_LEGACY,
    SQL_WORKOUT_DETAIL,
    get_saved_archive_route_workout_ids,
    get_sleep_stages_summary,
    get_sleep_trend,
    get_training_volume,
    get_workout_filters,
    workout_fingerprint,
)
from app.db.queries import (
    TrainingVolumeMeasured as QueryTrainingVolumeMeasured,
)
from app.ingest.archive_routes import ArchiveRoute, read_archive_route
from app.ingest.gpx import parse_gpx_track
from app.models.dashboard import (
    ActivityRingDay,
    ActivitySummaryResponse,
    CapabilitiesResponse,
    CapabilityFlag,
    DashboardResource,
    KeyValuePair,
    RouteBounds,
    SleepStagesResponse,
    TrainingVolumeActivity,
    TrainingVolumeBucket,
    TrainingVolumeMeasured,
    TrainingVolumeResponse,
    TrainingVolumeTotals,
    TrendPoint,
    TrendResponse,
    WorkoutDetail,
    WorkoutRouteState,
    WorkoutRouteSummary,
    WorkoutsResponse,
    WorkoutSummary,
)
from app.models.route_contract import haversine_m
from app.models.templates import validate_date_pair
from app.state.app_state import AppStateRepository
from app.state.diagnostics import safe_record

router = APIRouter(prefix="/api/dashboard")

# ---------------------------------------------------------------------------
# SQL constants (no f-strings in execute calls — avoids S608)
# ---------------------------------------------------------------------------

_SQL_CAPABILITIES_WORKOUTS_IN_WINDOW = """
SELECT COUNT(*) FROM workouts
WHERE start_date >= ? AND start_date < ?
"""

_SQL_WORKOUT_METADATA = """
SELECT key, value
FROM workout_metadata
WHERE workout_id = ?
"""

_SQL_WORKOUT_ROUTE_PATH = """
SELECT file_path
FROM workout_routes
WHERE workout_id = ?
LIMIT 1
"""

_OUTSIDE_CALENDAR_DETAIL = "Requested date range is outside the supported local calendar bounds."

# ---------------------------------------------------------------------------
# Dependency
# ---------------------------------------------------------------------------


def _get_conn() -> Generator[duckdb.DuckDBPyConnection, None, None]:
    """FastAPI dependency — open a DB connection for the request lifetime."""
    try:
        with dataset_snapshot() as snapshot:
            yield snapshot.connection
    except (DatasetBusyError, DatasetRecoveryError) as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _resolve_window(
    profile: DataProfile,
    start: date | None,
    end: date | None,
    days: int,
) -> tuple[date, date]:
    """Resolve a date range against the last day present in local data.

    An Apple Health export is a snapshot, so using the computer clock creates
    empty future buckets after an export becomes stale. Explicit dates still
    take precedence for API consumers and tests. A window reaching a day
    without representable local bounds is rejected, never clamped, including
    a default start before the first calendar day.
    """
    end_date = end or profile.latest_date
    end_date = end_date or date.today()
    try:
        start_date = start or end_date - timedelta(days=days - 1)
    except OverflowError as exc:
        raise HTTPException(status_code=422, detail=_OUTSIDE_CALENDAR_DETAIL) from exc
    if start_date > end_date:
        raise HTTPException(status_code=422, detail="start must not be after end")
    try:
        validate_date_pair(start_date, end_date)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=_OUTSIDE_CALENDAR_DETAIL) from exc
    return start_date, end_date


def _resolve_export_root(repo: AppStateRepository | None) -> FilePath:
    """Return the directory a stored workout route path is resolved against.

    The import records the export directory it was read from; that value is the
    only accurate root for Apple's root-relative route references. The
    environment variable and the database directory remain as fallbacks for
    databases imported before the root was recorded.
    """
    if repo is not None:
        recorded = repo.get_export_root()
        if recorded is not None:
            return recorded.expanduser().resolve()
    configured = os.environ.get("TTI_EXPORT_PATH")
    root = FilePath(configured) if configured else resolve_db_path().parent
    return root.expanduser().resolve()


def _workout_track(conn: duckdb.DuckDBPyConnection, workout_id: int) -> ArchiveRoute:
    """Resolve samples against the leased import. ZIP references never become paths."""
    archived = read_archive_route(conn, workout_id)
    if archived is not None:
        return archived
    row = conn.execute(_SQL_WORKOUT_ROUTE_PATH, [workout_id]).fetchone()
    if not row or not row[0]:
        return ArchiveRoute(track=None, state="missing")
    snapshot = snapshot_for_connection(conn)
    root = snapshot.export_root if snapshot else None
    track = parse_gpx_track(row[0], allowed_root=root) if root is not None else None
    return ArchiveRoute(track=track, state="available" if track is not None else "invalid")


_ROUTE_MESSAGES = {
    "missing": "No route is available for this workout.",
    "invalid": "The saved route could not be read.",
    "excluded": "GPS routes were excluded from this import.",
    "available": "Route data is available.",
}


def _route_summary(
    route: object,
    segment_starts: Sequence[int] | None = None,
    track_distance_m: Sequence[float] | None = None,
) -> WorkoutRouteSummary | None:
    """Derive local route facts without exposing the source file path.

    The distance sums steps within each recorded part. A step into a part start was
    never travelled, so it adds nothing. A sampled route reports the length of its
    full recorded polyline instead, the last of its cumulative track distances.
    """
    coordinates = getattr(route, "coordinates", None)
    if not isinstance(coordinates, list) or not coordinates:
        return None
    points = [point for point in coordinates if isinstance(point, list) and len(point) >= 2]
    breaks = frozenset(segment_starts or ())
    if not points or (breaks and len(points) != len(coordinates)):
        return None

    total = (
        track_distance_m[-1]
        if track_distance_m and len(track_distance_m) == len(points)
        else sum(
            haversine_m(previous, current)
            for index, (previous, current) in enumerate(pairwise(points), start=1)
            if index not in breaks
        )
    )
    longitudes = [float(point[0]) for point in points]
    latitudes = [float(point[1]) for point in points]
    return WorkoutRouteSummary(
        point_count=len(points),
        distance_meters=round(total, 1),
        start=[float(value) for value in points[0][:2]],
        end=[float(value) for value in points[-1][:2]],
        bounds=RouteBounds(
            min_longitude=min(longitudes),
            min_latitude=min(latitudes),
            max_longitude=max(longitudes),
            max_latitude=max(latitudes),
        ),
    )


def _resource_metadata(
    context: DashboardContext,
    start_date: date | None,
    end_date: date | None,
    started_at: float,
    has_data: bool,
    panel: str,
) -> DashboardResource:
    """Build safe panel metadata without exposing local health observations."""
    active = context.active
    state = "success" if has_data else "empty"
    duration_ms = round((time.perf_counter() - started_at) * 1000)
    safe_record(
        None,
        "panel",
        f"panel:{panel}",
        duration_ms=duration_ms,
        status=state,
        meta={"panel_name": panel, "state": state},
    )
    return DashboardResource(
        state=state,
        dataset_version_id=active.id if active else None,
        effective_start=start_date.isoformat() if start_date else None,
        effective_end=end_date.isoformat() if end_date else None,
        coverage_start=context.profile.first_date.isoformat()
        if context.profile.first_date
        else None,
        coverage_end=context.profile.latest_date.isoformat()
        if context.profile.latest_date
        else None,
        generated_at=datetime.now(UTC).isoformat(),
        duration_ms=duration_ms,
    )


# ---------------------------------------------------------------------------
# Endpoints
# ---------------------------------------------------------------------------


@db_worker_endpoint(router.get("/summary", response_model=ActivitySummaryResponse))
def get_summary(
    start: date | None = None,
    end: date | None = None,
    conn: duckdb.DuckDBPyConnection = Depends(_get_conn),  # noqa: B008
    repo: AppStateRepository | None = Depends(get_app_state_repository),  # noqa: B008
) -> ActivitySummaryResponse:
    """Return activity ring data for a date range (default: last 7 days)."""
    started_at = time.perf_counter()
    context = resolve_dashboard_context(conn, repo)
    start_date, end_date = _resolve_window(context.profile, start, end, days=7)

    rows = execute_activity_summary(conn, {"start": start_date, "end": end_date})

    days = [
        ActivityRingDay(
            date=row[0],
            energy_kj=row[1],
            energy_goal_kj=row[2],
            exercise_min=row[3],
            exercise_goal_min=row[4],
            stand_hours=row[5],
            stand_goal_hours=row[6],
        )
        for row in rows
    ]
    return ActivitySummaryResponse(
        days=days,
        resource=_resource_metadata(
            context, start_date, end_date, started_at, bool(days), "summary"
        ),
    )


@db_worker_endpoint(router.get("/workouts", response_model=WorkoutsResponse))
def get_workouts(
    start: date | None = None,
    end: date | None = None,
    activity_type_filter: Annotated[
        str | None, Query(alias="activity_type", min_length=1, max_length=160)
    ] = None,
    source: Annotated[str | None, Query(min_length=1, max_length=160)] = None,
    cursor: str | None = Query(default=None, max_length=80),
    limit: int = Query(default=50, ge=1, le=100),
    conn: duckdb.DuckDBPyConnection = Depends(_get_conn),  # noqa: B008
    repo: AppStateRepository | None = Depends(get_app_state_repository),  # noqa: B008
) -> WorkoutsResponse:
    """Return workouts for a date range (default: latest 30 local-data days)."""
    started_at = time.perf_counter()
    context = resolve_dashboard_context(conn, repo)
    start_date, end_date = _resolve_window(context.profile, start, end, days=30)

    try:
        rows = execute_workout_collection(
            conn,
            {
                "start": start_date,
                "end": end_date,
                "activity_type": activity_type_filter,
                "source": source,
                "cursor": cursor,
                "limit": limit,
            },
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc

    page_rows = rows[:limit]
    saved_route_ids = (
        get_saved_archive_route_workout_ids(conn, [row[0] for row in page_rows])
        if page_rows
        else frozenset()
    )

    workouts = []
    for row in page_rows:
        (
            workout_id,
            activity_type,
            start_date_utc,
            duration,
            duration_unit,
            source_name,
            avg_hr,
            distance_m,
            energy_kj,
        ) = row
        local_dt = to_local_dt(start_date_utc, DEFAULT_TZ)
        avg_hr_int = round(avg_hr) if avg_hr is not None else None
        workouts.append(
            WorkoutSummary(
                id=workout_id,
                activity_type=activity_type,
                date=local_dt.isoformat(),
                duration_minutes=minutes_from_duration(duration, duration_unit),
                avg_heart_rate=avg_hr_int,
                distance_meters=distance_m,
                energy_burned_kj=energy_kj,
                source_name=source_name,
                fingerprint=workout_fingerprint(
                    activity_type, start_date_utc, duration, source_name
                ),
                has_saved_route=True if workout_id in saved_route_ids else None,
            )
        )
    next_cursor = None
    if len(rows) > limit:
        last = rows[limit - 1]
        next_cursor = f"{last[2].isoformat()}|{last[0]}"
    return WorkoutsResponse(
        workouts=workouts,
        next_cursor=next_cursor,
        effective_start=start_date.isoformat(),
        effective_end=end_date.isoformat(),
        filters=(
            get_workout_filters(conn, start_date, end_date, activity_type_filter, source)
            if cursor is None
            else None
        ),
        resource=_resource_metadata(
            context, start_date, end_date, started_at, bool(workouts), "workouts"
        ),
    )


def _volume_measured(measured: QueryTrainingVolumeMeasured) -> TrainingVolumeMeasured:
    """Convert frozen query measurement counts into the dashboard API model."""
    return TrainingVolumeMeasured(
        duration_minutes=measured.duration_minutes,
        distance_meters=measured.distance_meters,
        energy_kj=measured.energy_kj,
    )


@db_worker_endpoint(router.get("/volume", response_model=TrainingVolumeResponse))
def get_volume(
    granularity: Literal["week", "month"] = Query(default="week"),
    start: date | None = None,
    end: date | None = None,
    activity_type: Annotated[str | None, Query(min_length=1, max_length=160)] = None,
    source: Annotated[str | None, Query(min_length=1, max_length=160)] = None,
    conn: duckdb.DuckDBPyConnection = Depends(_get_conn),  # noqa: B008
    repo: AppStateRepository | None = Depends(get_app_state_repository),  # noqa: B008
) -> TrainingVolumeResponse:
    """Return scoped training volume with weekly/monthly and activity breakdowns.

    Each `measured` count includes distinct workouts with a normalized
    reading, including recorded zeros. A count of zero means the corresponding
    `0.0` is an empty sum.
    """
    started_at = time.perf_counter()
    context = resolve_dashboard_context(conn, repo)
    start_date, end_date = _resolve_window(context.profile, start, end, days=90)
    try:
        result = get_training_volume(
            conn,
            start_date,
            end_date,
            granularity=granularity,
            activity_type=activity_type,
            source=source,
        )
    except OverflowError as exc:
        raise HTTPException(
            status_code=422,
            detail="Training volume totals are too large. Choose a smaller range.",
        ) from exc
    return TrainingVolumeResponse(
        granularity=result.granularity,
        totals=TrainingVolumeTotals(
            sessions=result.totals.sessions,
            duration_minutes=result.totals.duration_minutes,
            distance_meters=result.totals.distance_meters,
            energy_kj=result.totals.energy_kj,
            measured=_volume_measured(result.totals.measured),
        ),
        series=[
            TrainingVolumeBucket(
                bucket=item.bucket,
                sessions=item.sessions,
                duration_minutes=item.duration_minutes,
                distance_meters=item.distance_meters,
                energy_kj=item.energy_kj,
                measured=_volume_measured(item.measured),
            )
            for item in result.series
        ],
        by_activity=[
            TrainingVolumeActivity(
                activity_type=item.activity_type,
                sessions=item.sessions,
                duration_minutes=item.duration_minutes,
                distance_meters=item.distance_meters,
                energy_kj=item.energy_kj,
                measured=_volume_measured(item.measured),
            )
            for item in result.by_activity
        ],
        resource=_resource_metadata(
            context, start_date, end_date, started_at, bool(result.series), "volume"
        ),
    )


@db_worker_endpoint(router.get("/steps", response_model=TrendResponse))
def get_steps(
    granularity: str = Query(default="day", pattern="^(day|week|month)$"),
    start: date | None = None,
    end: date | None = None,
    conn: duckdb.DuckDBPyConnection = Depends(_get_conn),  # noqa: B008
    repo: AppStateRepository | None = Depends(get_app_state_repository),  # noqa: B008
) -> TrendResponse:
    """Return daily step count trend (default: latest 30 local-data days)."""
    started_at = time.perf_counter()
    context = resolve_dashboard_context(conn, repo)
    start_date, end_date = _resolve_window(context.profile, start, end, days=30)
    response = _build_trend(
        conn, "HKQuantityTypeIdentifierStepCount", granularity, start_date, end_date, "sum"
    )
    response.resource = _resource_metadata(
        context,
        start_date,
        end_date,
        started_at,
        any(point.value is not None for point in response.series),
        "steps",
    )
    return response


@db_worker_endpoint(router.get("/heart", response_model=TrendResponse))
def get_heart(
    granularity: str = Query(default="week", pattern="^(day|week|month)$"),
    start: date | None = None,
    end: date | None = None,
    conn: duckdb.DuckDBPyConnection = Depends(_get_conn),  # noqa: B008
    repo: AppStateRepository | None = Depends(get_app_state_repository),  # noqa: B008
) -> TrendResponse:
    """Return weekly resting HR trend (default: latest 90 local-data days)."""
    started_at = time.perf_counter()
    context = resolve_dashboard_context(conn, repo)
    start_date, end_date = _resolve_window(context.profile, start, end, days=90)
    response = _build_trend(
        conn, "HKQuantityTypeIdentifierRestingHeartRate", granularity, start_date, end_date, "avg"
    )
    response.resource = _resource_metadata(
        context,
        start_date,
        end_date,
        started_at,
        any(point.value is not None for point in response.series),
        "heart",
    )
    return response


@db_worker_endpoint(router.get("/sleep", response_model=TrendResponse))
def get_sleep(
    granularity: str = Query(default="day", pattern="^(day|week|month)$"),
    start: date | None = None,
    end: date | None = None,
    conn: duckdb.DuckDBPyConnection = Depends(_get_conn),  # noqa: B008
    repo: AppStateRepository | None = Depends(get_app_state_repository),  # noqa: B008
) -> TrendResponse:
    """Return measured sleep interval coverage (default: latest 30 local-data days)."""
    started_at = time.perf_counter()
    context = resolve_dashboard_context(conn, repo)
    start_date, end_date = _resolve_window(context.profile, start, end, days=30)

    chart = get_sleep_trend(conn, start_date, end_date, granularity)  # type: ignore[arg-type]
    series = [TrendPoint(bucket=p.bucket, value=p.value) for p in chart.series]

    return TrendResponse(
        metric_label="Sleep",
        metric_unit="hours",
        granularity=granularity,
        series=series,
        resource=_resource_metadata(
            context,
            start_date,
            end_date,
            started_at,
            any(p.value is not None for p in series),
            "sleep",
        ),
    )


@db_worker_endpoint(router.get("/sleep/stages", response_model=SleepStagesResponse))
def get_sleep_stages(
    start: date | None = None,
    end: date | None = None,
    conn: duckdb.DuckDBPyConnection = Depends(_get_conn),  # noqa: B008
    repo: AppStateRepository | None = Depends(get_app_state_repository),  # noqa: B008
) -> SleepStagesResponse:
    """Return local measured sleep stage durations without summing overlaps."""
    started_at = time.perf_counter()
    context = resolve_dashboard_context(conn, repo)
    try:
        start_date, end_date = _resolve_window(context.profile, start, end, days=30)
        result = get_sleep_stages_summary(conn, start_date, end_date)
    except OverflowError as exc:
        raise HTTPException(status_code=422, detail=_OUTSIDE_CALENDAR_DETAIL) from exc
    total = result.total_asleep_hours
    if result.has_stage_overlap:
        message = "Different sleep stages overlap, so a reliable breakdown is not available."
    elif total is None:
        message = "Sleep stage labels are not available for this period."
    elif not result.stages_hours:
        message = "Sleep was recorded, but stage labels are not available for this period."
    else:
        message = "Sleep without a stage counts toward the total. Overlapping records count once."
    return SleepStagesResponse(
        total_asleep_hours=0.0 if total is None else total,
        stages_hours=result.stages_hours,
        stage_data_available=bool(result.stages_hours),
        message=message,
        resource=_resource_metadata(
            context, start_date, end_date, started_at, total is not None, "sleep_stages"
        ),
    )


def _has_record_text_column(conn: duckdb.DuckDBPyConnection) -> bool:
    """Return whether the live ``records`` relation exposes ``text_value``."""
    try:
        return "text_value" in conn.table("records").columns
    except duckdb.Error:
        return False


@db_worker_endpoint(router.get("/capabilities", response_model=CapabilitiesResponse))
def get_capabilities(
    start: date | None = None,
    end: date | None = None,
    conn: duckdb.DuckDBPyConnection = Depends(_get_conn),  # noqa: B008
    repo: AppStateRepository | None = Depends(get_app_state_repository),  # noqa: B008
) -> CapabilitiesResponse:
    """Return catalog availability, including the requested dashboard range."""
    started_at = time.perf_counter()
    context = resolve_dashboard_context(conn, repo)
    text_values_available = _has_record_text_column(conn)
    dataset_id = context.active.id if context.active else None
    capabilities_global = resolve_global_capabilities(conn, dataset_id, text_values_available)
    record_health = capabilities_global.record_health
    counts = capabilities_global.counts
    usable_counts = capabilities_global.usable_counts
    present_types = set(record_health.keys())
    resource_start: date | None = None
    resource_end: date | None = None

    if start is not None or end is not None:
        start_date, end_date = _resolve_window(context.profile, start, end, days=30)
        resource_start, resource_end = start_date, end_date
        utc_start, utc_end = utc_bounds(start_date, end_date, DEFAULT_TZ)
        scoped_record_health = {
            row[0]: {"rows": row[1], "numeric": row[2], "text": row[3]}
            for row in conn.execute(
                SQL_CAPABILITIES_RECORD_HEALTH_IN_WINDOW
                if text_values_available
                else SQL_CAPABILITIES_RECORD_HEALTH_IN_WINDOW_LEGACY,
                [utc_start, utc_end],
            ).fetchall()
        }
        scoped_record_types = set(scoped_record_health.keys())
        scoped_workouts = (
            conn.execute(_SQL_CAPABILITIES_WORKOUTS_IN_WINDOW, [utc_start, utc_end]).fetchone()
            or [0]
        )[0]
        summary_rows, summary_days = conn.execute(
            SQL_CAPABILITIES_ACTIVITY_SUMMARIES_IN_WINDOW,
            [start_date.isoformat(), end_date.isoformat()],
        ).fetchone() or (0, 0)
        scoped_counts = {"workouts": scoped_workouts, "activity_summaries": summary_rows}
        scoped_usable_counts = {"workouts": scoped_workouts, "activity_summaries": summary_days}
    else:
        scoped_record_types = present_types
        scoped_record_health = record_health
        scoped_counts = counts
        scoped_usable_counts = usable_counts

    def availability(
        metric_id: str,
    ) -> tuple[
        bool, Literal["available", "unavailable", "out_of_range", "malformed", "unsupported"]
    ]:
        metric = METRIC_CATALOG[metric_id]
        if metric.availability_source == "records":
            matching_types = set(metric.apple_types).intersection(present_types)
            globally_present = bool(matching_types)
            scoped_present = bool(set(metric.apple_types).intersection(scoped_record_types))
            required_value = "text" if metric.value_kind == "category" else "numeric"
            globally_valid = any(record_health[item][required_value] > 0 for item in matching_types)
            scoped_valid = any(
                scoped_record_health[item][required_value] > 0
                for item in set(metric.apple_types).intersection(scoped_record_types)
            )
        else:
            source = metric.availability_source
            globally_present = counts[source] > 0
            scoped_present = scoped_counts[source] > 0
            globally_valid = usable_counts[source] > 0
            scoped_valid = scoped_usable_counts[source] > 0
        if not globally_present:
            return False, "unavailable"
        if not globally_valid:
            return False, "malformed"
        if not scoped_present or not scoped_valid:
            return False, "out_of_range"
        return True, "available"

    capabilities = [
        CapabilityFlag(name=metric.id, present=present, state=state)
        for metric in METRIC_CATALOG.values()
        for present, state in [availability(metric.id)]
    ]
    return CapabilitiesResponse(
        capabilities=capabilities,
        resource=_resource_metadata(
            context,
            resource_start,
            resource_end,
            started_at,
            any(item.present for item in capabilities),
            "capabilities",
        ),
    )


# ---------------------------------------------------------------------------
# Internal helpers
# ---------------------------------------------------------------------------


def _build_trend(
    conn: duckdb.DuckDBPyConnection,
    metric_id: str,
    granularity: str,
    start_date: date,
    end_date: date,
    agg: str,
) -> TrendResponse:
    chart = execute_metric_trend(
        conn,
        {
            "metric_id": metric_id,
            "granularity": granularity,
            "start": start_date,
            "end": end_date,
            "aggregation": agg,
        },
    )
    return TrendResponse(
        metric_label=chart.metric_label,
        metric_unit=chart.metric_unit,
        granularity=chart.granularity,
        series=[TrendPoint(bucket=point.bucket, value=point.value) for point in chart.series],
    )


# ---------------------------------------------------------------------------
# Workout detail (R1-01)
# ---------------------------------------------------------------------------


@db_worker_endpoint(router.get("/workouts/{workout_id}", response_model=WorkoutDetail))
def get_workout_detail(
    workout_id: int = Path(ge=1),
    fingerprint: str | None = Query(default=None, pattern="^[a-f0-9]{16}$"),
    dataset: str | None = Query(default=None, pattern="^ds_[A-Za-z0-9_]{1,64}$"),
    conn: duckdb.DuckDBPyConnection = Depends(_get_conn),  # noqa: B008
    repo: AppStateRepository | None = Depends(get_app_state_repository),  # noqa: B008
) -> WorkoutDetail:
    """Return full detail for a single workout, including GPS and metadata.

    Identical exports re-imported later reuse workout IDs and fingerprints, so
    a link may also name the import it was created from. That pin is checked
    against this request's leased snapshot before any workout or route is read.
    """
    started_at = time.perf_counter()
    if dataset is not None:
        # Compare the bound identity first: a refusal never pays for a profile scan.
        snapshot = snapshot_for_connection(conn)
        leased = snapshot.dataset if snapshot is not None else None
        if leased is None or leased.id != dataset:
            raise HTTPException(status_code=404, detail="Workout link is from a different import")
    context = resolve_dashboard_context(conn, repo)
    row = conn.execute(SQL_WORKOUT_DETAIL, [workout_id]).fetchone()
    if row is None:
        raise HTTPException(status_code=404, detail="Workout not found")

    (
        wid,
        activity_type,
        start_date_utc,
        duration,
        duration_unit,
        source_name,
        avg_hr_raw,
        max_hr_raw,
        distance_m,
        energy_kj,
        elevation_m,
    ) = row

    local_dt = to_local_dt(start_date_utc, DEFAULT_TZ)
    canonical_fingerprint = workout_fingerprint(
        activity_type, start_date_utc, duration, source_name
    )
    if fingerprint is not None and fingerprint != canonical_fingerprint:
        raise HTTPException(status_code=404, detail="Workout link no longer matches this dataset")
    duration_minutes = minutes_from_duration(duration, duration_unit)
    avg_heart_rate = round(avg_hr_raw) if avg_hr_raw is not None else None
    max_heart_rate = round(max_hr_raw) if max_hr_raw is not None else None

    # Fetch metadata
    meta_rows = conn.execute(_SQL_WORKOUT_METADATA, [workout_id]).fetchall()
    metadata = [KeyValuePair(key=m[0], value=m[1]) for m in meta_rows]

    result = _workout_track(conn, workout_id)
    route = WorkoutRouteState(state=result.state, message=_ROUTE_MESSAGES[result.state])
    gps_route = result.track.route if result.track else None
    route_elevations_m = result.track.elevations_m if result.track else None
    route_elapsed_s = result.track.elapsed_s if result.track else None
    segment_starts = result.track.segment_starts if result.track else None
    route_segment_starts = list(segment_starts) if segment_starts else None
    track_distance = result.track.track_distance_m if result.track else None
    route_track_distance_m = list(track_distance) if track_distance else None

    detail = WorkoutDetail(
        id=wid,
        fingerprint=canonical_fingerprint,
        activity_type=activity_type,
        date=local_dt.isoformat(),
        duration_minutes=duration_minutes,
        avg_heart_rate=avg_heart_rate,
        max_heart_rate=max_heart_rate,
        distance_meters=distance_m,
        distance_unit="m",
        energy_burned_kj=energy_kj,
        elevation_ascent_meters=elevation_m,
        source_name=source_name,
        gps_route=gps_route,
        route_elevations_m=route_elevations_m,
        route_elapsed_s=route_elapsed_s,
        route_segment_starts=route_segment_starts,
        route_track_distance_m=route_track_distance_m,
        metadata=metadata,
        route=route,
        resource=_resource_metadata(context, None, None, started_at, True, "workout_detail"),
    )
    if gps_route is None:
        return detail
    # Summarize exactly the parts and distances the validated response serves.
    summary = _route_summary(gps_route, detail.route_segment_starts, detail.route_track_distance_m)
    return detail.model_copy(update={"route_summary": summary})
