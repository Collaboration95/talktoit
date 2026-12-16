"""Pydantic models for dashboard API responses."""

from __future__ import annotations

import math
from typing import Literal

from pydantic import BaseModel, Field, ValidationInfo, field_validator

from app.models.route_contract import (
    normalize_elapsed_s,
    normalize_track_distance_m,
    validate_segment_starts,
)
from app.models.templates import GpsRoute


def _finite_non_negative_float(value: float | None) -> float | None:
    """Keep finite non-negative readings (normalizing -0.0); map malformed values to None."""
    if value is None or not math.isfinite(value) or value < 0:
        return None
    return 0.0 if value == 0.0 else value


def _non_negative_int(value: int | None) -> int | None:
    """Keep non-negative integer readings; map negative values to None."""
    if value is None or value < 0:
        return None
    return value


class ActivityRingDay(BaseModel):
    """One day of activity ring data."""

    date: str  # YYYY-MM-DD
    energy_kj: float | None
    energy_goal_kj: float | None
    exercise_min: float | None
    exercise_goal_min: float | None
    stand_hours: int | None
    stand_goal_hours: int | None

    @field_validator(
        "energy_kj",
        "energy_goal_kj",
        "exercise_min",
        "exercise_goal_min",
        mode="after",
    )
    @classmethod
    def _sanitize_float_fields(cls, value: float | None) -> float | None:
        return _finite_non_negative_float(value)

    @field_validator("stand_hours", "stand_goal_hours", mode="after")
    @classmethod
    def _sanitize_int_fields(cls, value: int | None) -> int | None:
        return _non_negative_int(value)


class DashboardResource(BaseModel):
    """Lifecycle and data-scope metadata for one independently loaded panel."""

    state: Literal["success", "empty", "unavailable", "stale", "error"]
    dataset_version_id: str | None
    effective_start: str | None
    effective_end: str | None
    coverage_start: str | None
    coverage_end: str | None
    generated_at: str
    duration_ms: int


class DashboardResponse(BaseModel):
    """Version marker shared by dashboard response envelopes."""

    api_version: Literal["v1"] = "v1"
    resource: DashboardResource | None = None


class ActivitySummaryResponse(DashboardResponse):
    """Response for GET /api/dashboard/summary."""

    days: list[ActivityRingDay]


class WorkoutSummary(BaseModel):
    """One workout row in the workout list."""

    id: int
    activity_type: str
    date: str  # ISO-8601 local datetime string
    duration_minutes: float | None
    avg_heart_rate: int | None
    distance_meters: float | None
    energy_burned_kj: float | None
    source_name: str
    fingerprint: str
    has_saved_route: Literal[True] | None = Field(
        default=None, exclude_if=lambda value: value is None
    )


class WorkoutFilters(BaseModel):
    """First-page choices for the date window, with counts across all pages.

    Activity counts and all_activities honor only the selected source. The total
    honors both filters. Both totals include sessions beyond the option limits.
    """

    activity_counts: dict[str, int]
    sources: list[str]
    total: int = Field(ge=0)
    all_activities: int = Field(ge=0)
    truncated: bool


class WorkoutsResponse(DashboardResponse):
    """Response for GET /api/dashboard/workouts."""

    workouts: list[WorkoutSummary]
    next_cursor: str | None = None
    effective_start: str | None = None
    effective_end: str | None = None
    filters: WorkoutFilters | None = Field(default=None, exclude_if=lambda value: value is None)


class TrendPoint(BaseModel):
    """One (bucket, value) trend point."""

    bucket: str
    value: float | None


class TrendResponse(DashboardResponse):
    """Response for trend endpoints (steps, heart, sleep)."""

    metric_label: str
    metric_unit: str
    granularity: str
    series: list[TrendPoint]


class TrainingVolumeMeasured(BaseModel):
    """Number of distinct workouts contributing to each metric.

    Recorded zeros count. Missing readings and unsupported units are excluded.
    A zero count means the corresponding 0.0 aggregate is an empty sum.
    """

    duration_minutes: int = Field(ge=0)
    distance_meters: int = Field(ge=0)
    energy_kj: int = Field(ge=0)


class TrainingVolumeTotals(BaseModel):
    """Aggregate training facts for the selected dashboard scope."""

    sessions: int
    duration_minutes: float
    distance_meters: float
    energy_kj: float
    measured: TrainingVolumeMeasured


class TrainingVolumeBucket(BaseModel):
    """One weekly or monthly training-volume bucket."""

    bucket: str
    sessions: int
    duration_minutes: float
    distance_meters: float
    energy_kj: float
    measured: TrainingVolumeMeasured


class TrainingVolumeActivity(BaseModel):
    """Training volume grouped by activity type."""

    activity_type: str
    sessions: int
    duration_minutes: float
    distance_meters: float
    energy_kj: float
    measured: TrainingVolumeMeasured


class TrainingVolumeResponse(DashboardResponse):
    """Response for the richer training-volume dashboard panel."""

    granularity: Literal["week", "month"]
    totals: TrainingVolumeTotals
    series: list[TrainingVolumeBucket]
    by_activity: list[TrainingVolumeActivity]


class SleepStagesResponse(DashboardResponse):
    """Measured, overlap-safe sleep duration and available stage durations."""

    total_asleep_hours: float
    stages_hours: dict[str, float]
    stage_data_available: bool
    message: str


class CapabilityFlag(BaseModel):
    """One data-source capability flag."""

    name: str
    present: bool
    state: Literal["available", "unavailable", "out_of_range", "malformed", "unsupported"]


class CapabilitiesResponse(DashboardResponse):
    """Response for GET /api/dashboard/capabilities."""

    capabilities: list[CapabilityFlag]


# ---------------------------------------------------------------------------
# Workout detail (R1-01)
# ---------------------------------------------------------------------------


class KeyValuePair(BaseModel):
    """A metadata key-value pair from workout_metadata."""

    key: str
    value: str


class WorkoutRouteState(BaseModel):
    """Safe route availability state; never includes an on-disk path."""

    state: Literal["available", "missing", "invalid", "excluded"]
    message: str


class RouteBounds(BaseModel):
    """Latitude/longitude bounds for a locally parsed route."""

    min_longitude: float
    min_latitude: float
    max_longitude: float
    max_latitude: float


class WorkoutRouteSummary(BaseModel):
    """Privacy-safe derived facts for exploring a workout route."""

    point_count: int
    distance_meters: float
    start: list[float]
    end: list[float]
    bounds: RouteBounds


class WorkoutDetail(DashboardResponse):
    """Full detail for a single workout (R1-01)."""

    id: int
    fingerprint: str
    activity_type: str
    date: str  # ISO-8601 local timezone
    duration_minutes: float | None
    avg_heart_rate: int | None
    max_heart_rate: int | None
    distance_meters: float | None
    distance_unit: str = "km"
    energy_burned_kj: float | None
    elevation_ascent_meters: float | None
    source_name: str
    gps_route: GpsRoute | None = None
    route_elevations_m: list[float] | None = None
    route_elapsed_s: list[float] | None = None
    # Sample indices that begin each later recorded part; omitted for one part.
    route_segment_starts: list[int] | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    # Cumulative full recorded-polyline metres at each sample; only for sampled routes.
    route_track_distance_m: list[float] | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    metadata: list[KeyValuePair] = Field(default_factory=list)
    route: WorkoutRouteState
    route_summary: WorkoutRouteSummary | None = None

    @field_validator("route_elapsed_s", mode="before")
    @classmethod
    def _normalize_route_elapsed_s(cls, value: object, info: ValidationInfo) -> list[float] | None:
        """Discard timing that does not align with the 2D route."""
        gps_route = info.data.get("gps_route")
        if value is None or not isinstance(gps_route, GpsRoute):
            return None
        coords = gps_route.coordinates
        if not all(len(point) == 2 for point in coords):
            return None
        return normalize_elapsed_s(value, len(coords))

    @field_validator("route_segment_starts", mode="before")
    @classmethod
    def _validate_route_segment_starts(
        cls, value: object, info: ValidationInfo
    ) -> list[int] | None:
        """Reject part starts that do not index the route, instead of joining its parts."""
        gps_route = info.data.get("gps_route")
        if value is None or not isinstance(gps_route, GpsRoute):
            return None
        starts = validate_segment_starts(value, len(gps_route.coordinates))
        return None if starts is None else list(starts)

    @field_validator("route_track_distance_m", mode="before")
    @classmethod
    def _normalize_route_track_distance_m(
        cls, value: object, info: ValidationInfo
    ) -> list[float] | None:
        """Drop track distances that are inconsistent with the sampled route and its parts."""
        gps_route = info.data.get("gps_route")
        if value is None or not isinstance(gps_route, GpsRoute):
            return None
        distances = normalize_track_distance_m(
            value, gps_route.coordinates, info.data.get("route_segment_starts")
        )
        return None if distances is None else list(distances)
