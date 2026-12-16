"""Pydantic models for all SPEC v1 template data payloads.

Each model corresponds to a ``template_id`` in ``docs/SPEC.md``.
Field names, types, units, and optional-field semantics mirror the spec exactly.
"""

from __future__ import annotations

import math
import re
from calendar import monthrange
from datetime import date, datetime, timedelta, timezone
from itertools import pairwise
from typing import Annotated, Any, Literal
from zoneinfo import ZoneInfo

from pydantic import (
    BaseModel,
    BeforeValidator,
    ConfigDict,
    Field,
    SerializerFunctionWrapHandler,
    StrictFloat,
    StrictInt,
    model_serializer,
    model_validator,
)

_ISO_DATE_RE = re.compile(r"\d{4}-\d{2}-\d{2}")
_ISO_SGT_DATETIME_RE = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?\+08:00")
_SGT_OFFSET = timedelta(hours=8)
_SINGAPORE = ZoneInfo("Asia/Singapore")


def _parse_strict_date(value: object) -> date:
    if type(value) is date:
        return value
    if isinstance(value, str) and _ISO_DATE_RE.fullmatch(value):
        return date.fromisoformat(value)
    raise ValueError("date must be a date or YYYY-MM-DD string")


def _parse_sgt_datetime(value: object) -> datetime:
    # A historical Singapore timestamp can have a different offset. Keep its
    # instant on the fixed +08:00 wire and use its local day for range checks.
    if isinstance(value, datetime) and value.tzinfo == _SINGAPORE:
        return value.astimezone(timezone(_SGT_OFFSET))
    if isinstance(value, str) and _ISO_SGT_DATETIME_RE.fullmatch(value):
        parsed = datetime.fromisoformat(value)
    elif isinstance(value, datetime):
        parsed = value
    else:
        raise ValueError("date must be an ISO datetime with +08:00 offset")
    if parsed.tzinfo is None or parsed.utcoffset() != _SGT_OFFSET:
        raise ValueError("date must use +08:00 offset")
    return parsed


def validate_date_pair(start: date | None, end: date | None) -> None:
    """Require a complete, ordered window with representable Singapore UTC bounds."""
    if (start is None) != (end is None):
        raise ValueError("start and end must both be provided or both be omitted")
    if start is not None and end is not None and start > end:
        raise ValueError("start must not be after end")
    if start == date.min or end == date.max:
        raise ValueError("date range cannot be converted to UTC bounds")


StrictIsoDate = Annotated[date, BeforeValidator(_parse_strict_date)]
StrictSgtDatetime = Annotated[datetime, BeforeValidator(_parse_sgt_datetime)]


class GpsRoute(BaseModel):
    """GeoJSON LineString GPS track for a workout."""

    type: Literal["LineString"] = "LineString"
    coordinates: list[list[float]]


def _is_none(value: object) -> bool:
    """Return whether an optional template field is unset."""
    return value is None


class WorkoutCardData(BaseModel):
    """Data payload for the ``workout_card`` template (SPEC §2.1)."""

    activity_type: str
    date: datetime
    duration_minutes: float | None
    avg_heart_rate: int | None
    max_heart_rate: int | None
    distance_meters: float | None
    distance_unit: Literal["km", "m"]
    energy_burned_kj: float | None
    elevation_ascent_meters: float | None
    gps_route: GpsRoute | None = None  # absent when None (SPEC §2.1 optional semantics)
    workout_id: int | None = None
    workout_fingerprint: str | None = None
    min_duration_minutes: StrictFloat | None = Field(
        default=None,
        ge=0,
        allow_inf_nan=False,
        exclude_if=_is_none,
    )


class RankedListRow(BaseModel):
    """One row in a ranked list."""

    rank: int
    label: str
    value: float
    unit: str
    secondary_value: float | None = None
    secondary_unit: str | None = None
    workout_id: int | None = None
    workout_fingerprint: str | None = Field(default=None, pattern="^[a-f0-9]{16}$")


class RankedListData(BaseModel):
    """Data payload for the ``ranked_list`` template (SPEC §2.2)."""

    title: str
    rows: list[RankedListRow]
    period_start: StrictIsoDate | None = None
    period_end: StrictIsoDate | None = None

    @model_validator(mode="after")
    def _validate_period_bounds(self) -> RankedListData:
        if (
            self.period_start is not None
            and self.period_end is not None
            and self.period_start > self.period_end
        ):
            raise ValueError("period_start must not be after period_end")
        if self.period_start == date.min or self.period_end == date.max:
            raise ValueError("date range cannot be converted to UTC bounds")
        return self

    @model_serializer(mode="wrap")
    def _serialize(self, handler: SerializerFunctionWrapHandler) -> dict[str, Any]:
        data = handler(self)
        if isinstance(data, dict):
            for key in ("period_start", "period_end"):
                if data.get(key) is None:
                    data.pop(key, None)
        return data


class TrendPoint(BaseModel):
    """One (bucket, value) point in a trend series.

    ``record_start_days`` counts the distinct local dates within the bucket and
    window on which an included record started. It is not nights, time asleep or
    calendar coverage, and is absent when not computed (older answers included).
    """

    bucket: str
    value: float | None
    record_start_days: StrictInt | None = Field(default=None, ge=1, exclude_if=_is_none)


def _bucket_window_days(
    granularity: Literal["week", "month"], start: date, end: date, offset: int
) -> int:
    """Count the days of the offset-th week or month bucket inside ``[start, end]``."""
    if granularity == "week":
        first = start.toordinal() - start.weekday() + 7 * offset
        last = first + 6
    else:
        year, month0 = divmod(start.year * 12 + start.month - 1 + offset, 12)
        first = date(year, month0 + 1, 1).toordinal()
        last = first + monthrange(year, month0 + 1)[1] - 1
    return min(last, end.toordinal()) - max(first, start.toordinal()) + 1


class TrendChartData(BaseModel):
    """Data payload for the ``trend_chart`` template (SPEC §2.3)."""

    title: str
    metric_label: str
    metric_unit: str
    granularity: Literal["day", "week", "month"]
    series: list[TrendPoint]
    start_date: StrictIsoDate | None = None
    end_date: StrictIsoDate | None = None

    @model_validator(mode="after")
    def _validate_date_bounds(self) -> TrendChartData:
        validate_date_pair(self.start_date, self.end_date)
        start, end = self.start_date, self.end_date
        if start is None or end is None or not self.series:
            return self
        if self.granularity == "day":
            expected_count = (end - start).days + 1
            anchor = start
        elif self.granularity == "week":
            anchor = start - timedelta(days=start.weekday())
            last_monday = end - timedelta(days=end.weekday())
            expected_count = ((last_monday - anchor).days // 7) + 1
        else:
            anchor = start
            expected_count = (end.year - start.year) * 12 + (end.month - start.month) + 1
        if len(self.series) != expected_count:
            raise ValueError("series buckets must cover the exact [start_date, end_date] window")
        start_ym = start.year * 12 + (start.month - 1)
        for offset, point in enumerate(self.series):
            if self.granularity == "day":
                expected = (anchor + timedelta(days=offset)).isoformat()
            elif self.granularity == "week":
                iso_year, iso_week, _ = (anchor + timedelta(days=7 * offset)).isocalendar()
                expected = f"{iso_year:04d}-W{iso_week:02d}"
            else:
                year, month0 = divmod(start_ym + offset, 12)
                expected = f"{year:04d}-{month0 + 1:02d}"
            if point.bucket != expected:
                raise ValueError(
                    "series buckets must match [start_date, end_date] in chronological order"
                )
        return self

    @model_validator(mode="after")
    def _validate_record_start_days(self) -> TrendChartData:
        for offset, point in enumerate(self.series):
            days = point.record_start_days
            if days is None:
                continue
            if self.granularity == "day" or point.value is None:
                raise ValueError("record_start_days needs a measured week or month bucket")
            if self.start_date is None or self.end_date is None:
                limit = 7 if self.granularity == "week" else 31
            else:
                start, end = self.start_date, self.end_date
                limit = _bucket_window_days(self.granularity, start, end, offset)
            if days > limit:
                raise ValueError("record_start_days exceeds the days in its bucket")
        return self


MeasuredSessions = Annotated[StrictInt | None, Field(ge=0, exclude_if=_is_none)]


def _session_total(value: float | None) -> int:
    """Return a sessions row value as the whole-workout denominator of measured counts."""
    if value is None or not math.isfinite(value) or value < 0 or not value.is_integer():
        raise ValueError("measured sessions need a whole sessions count")
    return int(value)


def _check_measured(measured: int, sessions: int, value: float | None) -> None:
    """Require a count of the workouts summed into a total, so zero means no total."""
    if measured > sessions:
        raise ValueError("measured sessions must not exceed sessions")
    if (measured == 0) != (value is None):
        raise ValueError("a total is missing exactly when no session was measured")


class PeriodMetric(BaseModel):
    """One labelled metric in a period summary.

    ``measured_sessions`` counts the workouts summed into a workout total. It is
    set on every total, never the sessions row, when some total covers only part
    of the workouts. Absent means unknown, as in answers made before the count.
    """

    label: str
    value: float | None
    unit: str
    measured_sessions: MeasuredSessions = None


class PeriodSummaryData(BaseModel):
    """Data payload for the ``period_summary`` template (SPEC §2.4)."""

    title: str
    period_start: date
    period_end: date
    metrics: list[PeriodMetric]

    @model_validator(mode="after")
    def _validate_measured_sessions(self) -> PeriodSummaryData:
        counted = [
            (m.measured_sessions, m.value) for m in self.metrics if m.measured_sessions is not None
        ]
        if not counted:
            return self
        sessions = [m for m in self.metrics if m.unit == "sessions"]
        if len(sessions) != 1 or sessions[0].measured_sessions is not None:
            raise ValueError("measured sessions need one sessions row without a count")
        if len(counted) != len(self.metrics) - 1:
            raise ValueError("every workout total needs measured sessions")
        total = _session_total(sessions[0].value)
        for measured, value in counted:
            _check_measured(measured, total, value)
        return self


class ComparisonMetric(BaseModel):
    """One row in a period-vs-period comparison."""

    label: str
    this_value: float | None
    last_value: float | None
    delta: float | None
    unit: str
    direction: Literal["up", "down", "flat"]
    this_observed_days: int | None = Field(default=None, ge=0)
    this_requested_days: int | None = Field(default=None, ge=1)
    last_observed_days: int | None = Field(default=None, ge=0)
    last_requested_days: int | None = Field(default=None, ge=1)
    value_basis: Literal["observed_day_mean", "observation_mean"] | None = None
    direction_tone: Literal["neutral"] | None = None
    # Workout totals only: workouts summed into each side, as on PeriodMetric.
    this_measured_sessions: MeasuredSessions = None
    last_measured_sessions: MeasuredSessions = None


class ComparisonData(BaseModel):
    """Data payload for the ``comparison`` template (SPEC §2.5)."""

    title: str
    this_period_label: str
    last_period_label: str
    metrics: list[ComparisonMetric]

    @model_validator(mode="after")
    def _validate_measured_sessions(self) -> ComparisonData:
        counted = [
            m
            for m in self.metrics
            if m.this_measured_sessions is not None or m.last_measured_sessions is not None
        ]
        if not counted:
            return self
        sessions = [m for m in self.metrics if m.unit == "sessions"]
        if (
            len(sessions) != 1
            or any(m is sessions[0] for m in counted)
            or len(counted) != len(self.metrics) - 1
        ):
            raise ValueError("every workout total needs measured sessions beside one sessions row")
        this_total = _session_total(sessions[0].this_value)
        last_total = _session_total(sessions[0].last_value)
        for metric in [*sessions, *counted]:
            if (
                metric.value_basis is not None
                or metric.this_observed_days is not None
                or metric.this_requested_days is not None
                or metric.last_observed_days is not None
                or metric.last_requested_days is not None
            ):
                raise ValueError("measured sessions describe workout totals only")
        for metric in counted:
            if metric.this_measured_sessions is None or metric.last_measured_sessions is None:
                raise ValueError("measured sessions need both periods")
            _check_measured(metric.this_measured_sessions, this_total, metric.this_value)
            _check_measured(metric.last_measured_sessions, last_total, metric.last_value)
            if (
                metric.this_value is None or metric.last_value is None
            ) and metric.delta is not None:
                raise ValueError("missing period value cannot carry a comparison delta")
        return self


MIN_STEP_TOTAL_DAYS = 2
MAX_STEP_TOTAL_DAYS = 366


def _period_day_count(start: date, end: date, answer: str) -> int:
    """Return the inclusive day count of a 2 to 366 day period, or raise naming the answer."""
    validate_date_pair(start, end)
    days = (end - start).days + 1
    if not MIN_STEP_TOTAL_DAYS <= days <= MAX_STEP_TOTAL_DAYS:
        raise ValueError(f"{answer} covers 2 to 366 days")
    return days


def step_total_day_count(start: date, end: date) -> int:
    """Return the inclusive day count of a step-total period, or raise if unsupported."""
    return _period_day_count(start, end, "a step total")


class StepTotalData(BaseModel):
    """Data payload for the additive v1 ``step_total`` template.

    ``total_steps`` is the unrounded sum of every recorded day's steps.
    ``observed_days`` counts days with step data, including a recorded zero.
    """

    model_config = ConfigDict(extra="forbid", strict=True)

    title: Literal["Step total"]
    start_date: StrictIsoDate
    end_date: StrictIsoDate
    total_steps: float = Field(ge=0, allow_inf_nan=False)
    observed_days: int = Field(ge=1, le=MAX_STEP_TOTAL_DAYS)
    requested_days: int = Field(ge=MIN_STEP_TOTAL_DAYS, le=MAX_STEP_TOTAL_DAYS)

    @model_validator(mode="after")
    def _validate_invariants(self) -> StepTotalData:
        if step_total_day_count(self.start_date, self.end_date) != self.requested_days:
            raise ValueError("requested_days must equal the inclusive date range")
        if self.observed_days > self.requested_days:
            raise ValueError("observed_days must not exceed requested_days")
        return self


type AverageMetricId = Literal["steps", "resting_hr", "hrv"]
# Counts stay exact in JavaScript clients.
_MAX_SAFE_COUNT = 2**53 - 1


def metric_average_day_count(start: date, end: date) -> int:
    """Return the inclusive day count of an average's period, or raise if unsupported."""
    return _period_day_count(start, end, "an average")


def _present(value: object) -> object:
    """Reject an explicit null. A field that does not apply to the metric is omitted."""
    if value is None:
        raise ValueError("omit a field that does not apply instead of sending null")
    return value


class MetricAverageData(BaseModel):
    """Data payload for the additive v1 ``metric_average`` template.

    ``mean`` is unrounded. Steps average daily sums over ``observed_days``,
    so ``mean`` is exactly ``total_steps / observed_days``, and ``zero_days`` counts
    observed days whose sum is 0. Resting HR and HRV average every reading equally
    over ``measurement_count``. Fields for the other basis are absent, never null.
    """

    model_config = ConfigDict(extra="forbid", strict=True)

    metric_id: AverageMetricId
    start_date: StrictIsoDate
    end_date: StrictIsoDate
    mean: float = Field(ge=0, allow_inf_nan=False)
    value_basis: Literal["observed_day_mean", "observation_mean"]
    observed_days: int = Field(ge=1, le=MAX_STEP_TOTAL_DAYS)
    requested_days: int = Field(ge=MIN_STEP_TOTAL_DAYS, le=MAX_STEP_TOTAL_DAYS)
    total_steps: Annotated[float | None, BeforeValidator(_present)] = Field(
        default=None, ge=0, allow_inf_nan=False, exclude_if=_is_none
    )
    zero_days: Annotated[int | None, BeforeValidator(_present)] = Field(
        default=None, ge=0, exclude_if=_is_none
    )
    measurement_count: Annotated[int | None, BeforeValidator(_present)] = Field(
        default=None, ge=1, le=_MAX_SAFE_COUNT, exclude_if=_is_none
    )

    @model_validator(mode="after")
    def _validate_invariants(self) -> MetricAverageData:
        if metric_average_day_count(self.start_date, self.end_date) != self.requested_days:
            raise ValueError("requested_days must equal the inclusive date range")
        if self.observed_days > self.requested_days:
            raise ValueError("observed_days must not exceed requested_days")
        if math.copysign(1.0, self.mean) < 0:
            raise ValueError("mean must not be negative zero")
        if self.metric_id == "steps":
            self._validate_steps()
        elif (
            self.value_basis != "observation_mean"
            or self.total_steps is not None
            or self.zero_days is not None
            or self.measurement_count is None
            or self.measurement_count < self.observed_days
        ):
            raise ValueError("a reading average needs measurement_count and no step fields")
        return self

    def _validate_steps(self) -> None:
        total, zero_days = self.total_steps, self.zero_days
        if (
            self.value_basis != "observed_day_mean"
            or total is None
            or zero_days is None
            or self.measurement_count is not None
        ):
            raise ValueError("a step average needs total_steps and zero_days only")
        if math.copysign(1.0, total) < 0 or zero_days > self.observed_days:
            raise ValueError("step counts are inconsistent")
        # The same final division as the producer, so a client can check it exactly.
        if self.mean != total / self.observed_days or (self.mean == 0) != (total == 0):
            raise ValueError("mean must equal total_steps / observed_days")
        if (zero_days == self.observed_days) != (total == 0):
            raise ValueError("only an all-zero period has every observed day at 0 steps")


class FallbackTableRow(BaseModel):
    """One key-value row in a fallback table."""

    key: str
    value: str


FallbackReason = Literal[
    "unsupported", "no_matching_data", "clarification_needed", "provider_unavailable", "unavailable"
]


class FallbackData(BaseModel):
    """Data payload for the ``fallback`` template (SPEC §2.6)."""

    question: str
    table: list[FallbackTableRow] | None
    text: str | None

    reason: FallbackReason | None = None


class RecentWorkoutItem(BaseModel):
    """One chronological workout row in a ``recent_workouts`` payload."""

    model_config = ConfigDict(extra="forbid", strict=True)

    workout_id: int = Field(ge=1)
    workout_fingerprint: str = Field(pattern="^[a-f0-9]{16}$")
    activity_type: str = Field(pattern=r"\S")
    date: StrictSgtDatetime
    duration_minutes: float | None = Field(ge=0, allow_inf_nan=False)
    distance_meters: float | None = Field(ge=0, allow_inf_nan=False)
    energy_burned_kj: float | None = Field(ge=0, allow_inf_nan=False)
    avg_heart_rate: int | None = Field(ge=0)


class RecentWorkoutsData(BaseModel):
    """Data payload for the additive v1 ``recent_workouts`` template."""

    model_config = ConfigDict(extra="forbid", strict=True)

    title: str = Field(pattern=r"\S")
    limit: int = Field(ge=1, le=20)
    has_more: bool
    start_date: StrictIsoDate | None
    end_date: StrictIsoDate | None
    workouts: list[RecentWorkoutItem] = Field(min_length=1)

    @model_validator(mode="after")
    def _validate_invariants(self) -> RecentWorkoutsData:
        validate_date_pair(self.start_date, self.end_date)
        if self.start_date is not None and self.end_date is not None:
            days = (w.date.astimezone(_SINGAPORE).date() for w in self.workouts)
            if any(not self.start_date <= day <= self.end_date for day in days):
                raise ValueError("workout date must fall within [start_date, end_date]")
        if len(self.workouts) > self.limit:
            raise ValueError("workouts length must not exceed limit")
        if self.has_more and len(self.workouts) < self.limit:
            raise ValueError("has_more cannot be true when fewer than limit workouts are returned")
        if len({w.workout_id for w in self.workouts}) != len(self.workouts):
            raise ValueError("workout_id values must be unique")
        if any(
            (a.date, a.workout_id) <= (b.date, b.workout_id) for a, b in pairwise(self.workouts)
        ):
            raise ValueError("workouts must be sorted descending by (date, workout_id)")
        return self
