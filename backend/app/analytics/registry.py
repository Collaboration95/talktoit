"""Typed registry for local analytics exposed by chat and dashboard adapters."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import date, datetime
from typing import TYPE_CHECKING, Literal, cast

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from app.analytics.metric_catalog import METRIC_CATALOG
from app.db.data_profile import SQL_ACTIVITY_SUMMARY_DAY_KEY
from app.db.queries import energy_to_kj_sql
from app.models.templates import (
    AverageMetricId,
    ComparisonData,
    MetricAverageData,
    PeriodSummaryData,
    RankedListData,
    RecentWorkoutsData,
    StepTotalData,
    StrictIsoDate,
    TrendChartData,
    WorkoutCardData,
    metric_average_day_count,
    step_total_day_count,
    validate_date_pair,
)

if TYPE_CHECKING:
    import duckdb

_ACTIVITY_SUMMARY_ENERGY_KJ_SQL = energy_to_kj_sql(
    unit="active_energy_burned_unit", value="active_energy_burned"
)
_ACTIVITY_SUMMARY_ENERGY_GOAL_KJ_SQL = energy_to_kj_sql(
    unit="active_energy_burned_unit", value="active_energy_burned_goal"
)


def _non_negative_finite_sql(column: str, *, normalize_zero: bool = True) -> str:
    """Return a closed SQL expression keeping finite non-negative readings."""
    result = f"{column} + 0.0" if normalize_zero else column
    return f"CASE WHEN isfinite({column}) AND {column} >= 0 THEN {result} END"


# Unit-conversion fragments are closed module-level constants; date bounds
# remain bound parameters in execute() calls.
_SQL_ACTIVITY_SUMMARY = f"""
SELECT
    date_components,
    CASE WHEN isfinite(raw_energy) AND raw_energy >= 0 AND isfinite(energy_kj) AND energy_kj >= 0
        THEN energy_kj + 0.0 END,
    CASE WHEN isfinite(raw_energy_goal) AND raw_energy_goal >= 0
              AND isfinite(energy_goal_kj) AND energy_goal_kj >= 0
        THEN energy_goal_kj + 0.0 END,
    {_non_negative_finite_sql("apple_exercise_time")},
    {_non_negative_finite_sql("apple_exercise_time_goal")},
    {_non_negative_finite_sql("apple_stand_hours", normalize_zero=False)},
    {_non_negative_finite_sql("apple_stand_hours_goal", normalize_zero=False)}
FROM (
    SELECT
        date_components,
        active_energy_burned AS raw_energy,
        active_energy_burned_goal AS raw_energy_goal,
        {_ACTIVITY_SUMMARY_ENERGY_KJ_SQL} AS energy_kj,
        {_ACTIVITY_SUMMARY_ENERGY_GOAL_KJ_SQL} AS energy_goal_kj,
        apple_exercise_time,
        apple_exercise_time_goal,
        apple_stand_hours,
        apple_stand_hours_goal
    FROM activity_summaries
    WHERE date_components >= ? AND date_components <= ? AND {SQL_ACTIVITY_SUMMARY_DAY_KEY}
)
ORDER BY date_components DESC
"""  # noqa: S608

type ActivitySummaryRow = tuple[
    str,
    float | None,
    float | None,
    float | None,
    float | None,
    int | None,
    int | None,
]

type WorkoutCollectionRow = tuple[
    int,
    str,
    datetime,
    float | None,
    str | None,
    str,
    float | None,
    float | None,
    float | None,
]


class WorkoutCollectionInput(BaseModel):
    """Validated input for the paged local workout collection."""

    start: date | None = None
    end: date | None = None
    activity_type: str | None = Field(default=None, min_length=1, max_length=160)
    source: str | None = Field(default=None, min_length=1, max_length=160)
    cursor: str | None = None
    limit: int = Field(default=50, ge=1, le=100)


class WorkoutDetailInput(BaseModel):
    """Validated dataset-local workout detail reference."""

    workout_id: int = Field(ge=1)
    fingerprint: str | None = Field(default=None, pattern="^[a-f0-9]{16}$")


class LatestWorkoutInput(BaseModel):
    """Validated local latest-workout request after activity-name resolution."""

    activity_type: str | None = Field(default=None, min_length=1, max_length=160)
    min_duration_minutes: float | None = Field(default=None, ge=0)
    start: date | None = None
    end: date | None = None


class RankedWorkoutsInput(BaseModel):
    """Validated local ranked-workout request after activity-name resolution."""

    activity_type: str = Field(min_length=1, max_length=160)
    metric: Literal["distance", "duration", "avg_hr", "energy"]
    n: int = Field(default=5, ge=1, le=100)
    start: date | None = None
    end: date | None = None


class RecentWorkoutsInput(BaseModel):
    """Validated local chronological recent-workouts request after activity resolution."""

    model_config = ConfigDict(extra="forbid", strict=True)

    activity_type: str | None = Field(default=None, max_length=160, pattern=r"\S")
    n: int = Field(default=5, ge=1, le=20)
    start: StrictIsoDate | None = None
    end: StrictIsoDate | None = None

    @model_validator(mode="after")
    def ordered_date_pair(self) -> RecentWorkoutsInput:
        """Require both inclusive local date bounds or neither."""
        validate_date_pair(self.start, self.end)
        return self


class PeriodSummaryInput(BaseModel):
    """Validated training-summary period and display title."""

    start: date
    end: date
    title: str | None = Field(default=None, max_length=160)
    activity_type: str | None = Field(default=None, min_length=1, max_length=160)


class ComparisonInput(BaseModel):
    """Validated pair of local periods and their user-visible labels."""

    this_start: date
    this_end: date
    last_start: date
    last_end: date
    this_label: str = Field(min_length=1, max_length=160)
    last_label: str = Field(min_length=1, max_length=160)
    activity_type: str | None = Field(default=None, min_length=1, max_length=160)

    metric_ids: list[Literal["steps", "resting_hr", "hrv"]] | None = Field(
        default=None, min_length=1
    )

    @model_validator(mode="after")
    def ordered_dates(self) -> ComparisonInput:
        """Require two ordered periods and a consistent metric scope."""
        if self.this_start > self.this_end or self.last_start > self.last_end:
            raise ValueError("comparison period start must not be after its end")
        if self.metric_ids is not None and self.activity_type is not None:
            raise ValueError("metric comparisons do not accept workout filters")
        return self


class SleepTrendInput(BaseModel):
    """Validated category-interval coverage, distinct from numeric trends."""

    start: date
    end: date
    granularity: Literal["day", "week", "month"]

    @model_validator(mode="after")
    def ordered_dates(self) -> SleepTrendInput:
        """Reject inverted inclusive local periods."""
        if self.start > self.end:
            raise ValueError("sleep period start must not be after its end")
        return self


class MetricTrendInput(BaseModel):
    """Validated catalog metric trend request."""

    metric_id: str
    start: date
    end: date
    granularity: Literal["day", "week", "month"]
    aggregation: Literal["sum", "avg"] | None = None

    @field_validator("metric_id")
    @classmethod
    def supported_metric(cls, value: str) -> str:
        """Reject metrics the registry does not declare as trend-queryable."""
        if value not in _TREND_METRIC_IDS:
            raise ValueError(f"Unsupported metric: {value}")
        return value


class StepTotalInput(BaseModel):
    """Validated inclusive local period of 2 to 366 days for one step total."""

    model_config = ConfigDict(extra="forbid", strict=True)

    start: StrictIsoDate
    end: StrictIsoDate

    @model_validator(mode="after")
    def bounded_period(self) -> StepTotalInput:
        """Require an ordered, queryable period within the supported day count."""
        step_total_day_count(self.start, self.end)
        return self


class MetricAverageInput(StepTotalInput):
    """Validated metric for one average over the same kind of period as a step total."""

    metric_id: AverageMetricId

    @model_validator(mode="after")
    def bounded_period(self) -> MetricAverageInput:
        """Require an ordered, queryable period of 2 to 366 days for the average."""
        metric_average_day_count(self.start, self.end)
        return self


class ActivitySummaryInput(BaseModel):
    """Validated local activity-ring period."""

    start: date | None = None
    end: date | None = None


@dataclass(frozen=True)
class QueryDefinition:
    """Public contract and safety declarations for one local analytical query."""

    name: str
    version: str
    timezone: str
    unit: str
    dependencies: tuple[str, ...]
    empty_state: str
    success_state: str
    error_state: str
    input_fields: tuple[str, ...]
    metric_ids: tuple[str, ...]
    source_policy: str
    overlap_policy: str
    privacy_projection: Literal["none", "compact_facts"]
    input_model: type[BaseModel]


QUERY_REGISTRY: dict[str, QueryDefinition] = {
    "workout_collection": QueryDefinition(
        "workout_collection",
        "v1",
        "Asia/Singapore",
        "mixed",
        ("workouts", "workout_statistics"),
        "empty_list",
        "success",
        "unavailable",
        ("start", "end", "activity_type", "source", "cursor", "limit"),
        ("workouts",),
        "Workout rows remain distinct local activity events.",
        "No record-interval aggregation applies to workout rows.",
        "none",
        WorkoutCollectionInput,
    ),
    "workout_detail": QueryDefinition(
        "workout_detail",
        "v1",
        "Asia/Singapore",
        "mixed",
        ("workouts", "workout_statistics", "workout_routes"),
        "not_found",
        "success",
        "not_found",
        ("workout_id", "fingerprint"),
        ("workouts",),
        "Workout detail is sourced only from the dataset-local workout and route tables.",
        "Route points preserve their recorded order after local validation.",
        "none",
        WorkoutDetailInput,
    ),
    "latest_workout": QueryDefinition(
        "latest_workout",
        "v1",
        "Asia/Singapore",
        "mixed",
        ("workouts", "workout_statistics"),
        "not_found",
        "success",
        "unavailable",
        ("activity_type", "min_duration_minutes", "start", "end"),
        ("workouts",),
        "One latest local workout is selected after validated activity resolution.",
        "No record-interval aggregation applies to one workout event.",
        "compact_facts",
        LatestWorkoutInput,
    ),
    "ranked_workouts": QueryDefinition(
        "ranked_workouts",
        "v1",
        "Asia/Singapore",
        "mixed",
        ("workouts", "workout_statistics"),
        "empty_list",
        "success",
        "unavailable",
        ("activity_type", "metric", "n", "start", "end"),
        ("workouts",),
        "Rankings use only selected local workout statistics.",
        "Each workout contributes once to a ranked local list.",
        "compact_facts",
        RankedWorkoutsInput,
    ),
    "recent_workouts": QueryDefinition(
        "recent_workouts",
        "v1",
        "Asia/Singapore",
        "mixed",
        ("workouts", "workout_statistics"),
        "not_found",
        "success",
        "unavailable",
        ("activity_type", "n", "start", "end"),
        ("workouts",),
        "Recent workouts are selected from distinct local workout rows after activity resolution.",
        "Each workout contributes once in descending (start_date, id) order.",
        "none",
        RecentWorkoutsInput,
    ),
    "period_summary": QueryDefinition(
        "period_summary",
        "v1",
        "Asia/Singapore",
        "mixed",
        ("workouts", "workout_statistics"),
        "zero_summary",
        "success",
        "unavailable",
        ("start", "end", "title", "activity_type"),
        ("workouts",),
        "Workout statistics are normalized from the selected local workout rows.",
        "Each workout contributes once to a period summary.",
        "compact_facts",
        PeriodSummaryInput,
    ),
    "comparison": QueryDefinition(
        "comparison",
        "v2",
        "Asia/Singapore",
        "mixed",
        ("workouts", "workout_statistics", "records"),
        "zero_comparison",
        "success",
        "unavailable",
        (
            "this_start",
            "this_end",
            "last_start",
            "last_end",
            "this_label",
            "last_label",
            "activity_type",
            "metric_ids",
        ),
        ("workouts", "steps", "resting_hr", "hrv"),
        "Workout scope or all imported numeric metric sources in each explicit period.",
        "Steps average observed daily sums; resting HR and HRV average observations.",
        "compact_facts",
        ComparisonInput,
    ),
    "sleep_trend": QueryDefinition(
        "sleep_trend",
        "v1",
        "Asia/Singapore",
        "hours",
        ("records",),
        "missing_buckets",
        "success",
        "unavailable",
        ("start", "end", "granularity"),
        ("sleep",),
        "Exclude exact AutoSleep and NULL sources; include all category labels.",
        "Union full intervals within each local start bucket, including overnight intervals.",
        "none",
        SleepTrendInput,
    ),
    "metric_trend": QueryDefinition(
        "metric_trend",
        "v1",
        "Asia/Singapore",
        "metric_specific",
        ("records",),
        "missing_buckets",
        "success",
        "unsupported_metric",
        ("metric_id", "start", "end", "granularity"),
        ("steps", "active_energy", "resting_hr", "hrv"),
        "Metric-specific source values are projected from local records only.",
        "Catalog aggregation defines sum versus average per metric.",
        "compact_facts",
        MetricTrendInput,
    ),
    "step_total": QueryDefinition(
        "step_total",
        "v1",
        "Asia/Singapore",
        "count",
        ("records",),
        "no_matching_data",
        "success",
        "unavailable",
        ("start", "end"),
        ("steps",),
        "Counted step rows from every imported source are summed as recorded by local start day.",
        "Sums the daily metric_trend step series once; days without records are not estimated.",
        "none",
        StepTotalInput,
    ),
    "metric_average": QueryDefinition(
        "metric_average",
        "v1",
        "Asia/Singapore",
        "metric_specific",
        ("records",),
        "no_matching_data",
        "success",
        "unavailable",
        ("metric_id", "start", "end"),
        ("steps", "resting_hr", "hrv"),
        "Readings in supported units from every imported source, by local start day.",
        "Steps average daily sums, and resting HR and HRV average readings. "
        "A day without a usable reading is missing, never 0.",
        "none",
        MetricAverageInput,
    ),
    "activity_summary": QueryDefinition(
        "activity_summary",
        "v1",
        "Asia/Singapore",
        "mixed",
        ("activity_summaries",),
        "empty_list",
        "success",
        "unavailable",
        ("start", "end"),
        ("activity_rings",),
        "Daily activity summaries remain local and source-aware.",
        "One declared activity summary is used per local day.",
        "none",
        ActivitySummaryInput,
    ),
}


# A metric trend is a single-record-type series, so only the catalog metrics the
# registry declares for metric_trend (and their Apple record types) are
# queryable. A multi-type catalog key such as "distance" would report one record
# type under a broader label, so it is rejected instead of mislabelled.
_TREND_METRIC_IDS: frozenset[str] = frozenset(QUERY_REGISTRY["metric_trend"].metric_ids).union(
    apple_type
    for metric_id in QUERY_REGISTRY["metric_trend"].metric_ids
    for apple_type in METRIC_CATALOG[metric_id].apple_types
)


def get_query_definition(name: str) -> QueryDefinition:
    """Return a declared registry entry or reject unsupported analytical names."""
    try:
        return QUERY_REGISTRY[name]
    except KeyError as exc:
        raise ValueError(f"Unsupported analytics query: {name}") from exc


def validate_query_catalogue() -> None:
    """Reject incomplete query declarations before adapters expose them."""
    for name, definition in QUERY_REGISTRY.items():
        if not definition.input_fields:
            raise ValueError(f"Query {name} must declare input fields")
        if not definition.success_state or not definition.empty_state or not definition.error_state:
            raise ValueError(f"Query {name} must declare success, empty, and error states")
        if not definition.source_policy or not definition.overlap_policy:
            raise ValueError(f"Query {name} must declare source and overlap policy")
        unknown_metrics = set(definition.metric_ids).difference(METRIC_CATALOG)
        if unknown_metrics:
            raise ValueError(f"Query {name} declares unknown metrics: {sorted(unknown_metrics)}")


def execute_metric_trend(conn: object, values: dict[str, object]) -> TrendChartData:
    """Validate and execute the registry-owned local metric trend query."""
    from app.db import queries

    args = MetricTrendInput.model_validate(values)
    metric_id = args.metric_id
    if metric_id in METRIC_CATALOG:
        definition = METRIC_CATALOG[metric_id]
        if len(definition.apple_types) != 1:
            # A trend series is one record type; a multi-type catalog key would
            # silently report only the first under a broader label.
            raise ValueError(f"Metric {metric_id} is not a single-record-type trend")
        metric_id = definition.apple_types[0]
    return queries.get_trend(
        conn,  # type: ignore[arg-type]
        metric_id,
        args.granularity,
        args.start,
        args.end,
        aggregation=args.aggregation,
    )


def execute_step_total(conn: object, values: dict[str, object]) -> StepTotalData | None:
    """Total one period's daily step trend, or return ``None`` when no day has data."""
    from app.db import queries

    args = StepTotalInput.model_validate(values)
    daily = execute_metric_trend(
        conn, {"metric_id": "steps", "granularity": "day", "start": args.start, "end": args.end}
    )
    return queries.step_total_from_daily_trend(daily, args.start, args.end)


def execute_metric_average(
    conn: duckdb.DuckDBPyConnection, values: dict[str, object]
) -> MetricAverageData | None:
    """Average one metric over one period, or return ``None`` when no day has usable data."""
    from app.db import queries

    args = MetricAverageInput.model_validate(values)
    return queries.get_metric_average(
        conn,
        args.metric_id,
        args.start,
        args.end,
    )


def execute_period_summary(conn: object, values: dict[str, object]) -> PeriodSummaryData:
    """Validate and execute the registry-owned training period summary."""
    from app.db import queries

    args = PeriodSummaryInput.model_validate(values)
    return queries.get_period_summary(  # type: ignore[arg-type]
        conn,  # type: ignore[arg-type]
        args.start,
        args.end,
        title=args.title,
        activity_type=args.activity_type,
    )


def execute_comparison(conn: object, values: dict[str, object]) -> ComparisonData:
    """Validate and execute one registry-owned local period comparison."""
    from app.db import queries

    args = ComparisonInput.model_validate(values)
    return queries.get_comparison(
        conn,  # type: ignore[arg-type]
        args.this_start,
        args.this_end,
        args.last_start,
        args.last_end,
        args.this_label,
        args.last_label,
        activity_type=args.activity_type,
        metric_ids=args.metric_ids,
    )


def execute_latest_workout(conn: object, values: dict[str, object]) -> WorkoutCardData | None:
    """Validate and execute one local latest-workout fact query."""
    from app.db import queries

    args = LatestWorkoutInput.model_validate(values)
    return queries.get_last_workout(
        conn,  # type: ignore[arg-type]
        args.activity_type,
        args.min_duration_minutes,
        start=args.start,
        end=args.end,
    )


def execute_ranked_workouts(conn: object, values: dict[str, object]) -> RankedListData:
    """Validate and execute one local ranked-workout fact query."""
    from app.db import queries

    args = RankedWorkoutsInput.model_validate(values)
    return queries.get_top_workouts(
        conn,  # type: ignore[arg-type]
        args.activity_type,
        args.metric,
        n=args.n,
        start=args.start,
        end=args.end,
    )


def execute_recent_workouts(conn: object, values: dict[str, object]) -> RecentWorkoutsData | None:
    """Validate and execute one local chronological recent-workouts query."""
    from app.db import queries

    args = RecentWorkoutsInput.model_validate(values)
    return queries.get_recent_workouts(
        conn,  # type: ignore[arg-type]
        activity_type=args.activity_type,
        n=args.n,
        start=args.start,
        end=args.end,
    )


def execute_activity_summary(conn: object, values: dict[str, object]) -> list[ActivitySummaryRow]:
    """Validate and execute the registry-owned activity-ring fact query."""
    args = ActivitySummaryInput.model_validate(values)
    if args.start is None or args.end is None:
        raise ValueError("Activity summary execution requires an absolute start and end date")
    rows = conn.execute(  # type: ignore[union-attr]
        _SQL_ACTIVITY_SUMMARY, [args.start.isoformat(), args.end.isoformat()]
    ).fetchall()
    return cast(list[ActivitySummaryRow], rows)


def execute_workout_collection(
    conn: object, values: dict[str, object]
) -> list[WorkoutCollectionRow]:
    """Validate and execute the registry-owned cursor-paged workout collection."""
    from app.db import queries

    args = WorkoutCollectionInput.model_validate(values)
    if args.start is None or args.end is None:
        raise ValueError("Workout collection execution requires an absolute start and end date")
    cursor_date: datetime | None = None
    cursor_id: int | None = None
    if args.cursor is not None:
        try:
            date_text, id_text = args.cursor.rsplit("|", maxsplit=1)
            cursor_date = datetime.fromisoformat(date_text)
            cursor_id = int(id_text)
        except (TypeError, ValueError) as exc:
            raise ValueError("Invalid workout cursor") from exc
    rows = queries.get_workout_collection(
        conn,  # type: ignore[arg-type]
        args.start,
        args.end,
        args.activity_type,
        args.source,
        cursor_date,
        cursor_id,
        args.limit + 1,
    )
    return cast(list[WorkoutCollectionRow], rows)


def execute_sleep_trend(conn: object, values: dict[str, object]) -> TrendChartData:
    """Validate and execute the local-only sleep interval coverage query."""
    from app.db import queries

    args = SleepTrendInput.model_validate(values)
    return queries.get_sleep_trend(conn, args.start, args.end, args.granularity)  # type: ignore[arg-type]
