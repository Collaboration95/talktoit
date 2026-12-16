"""LLM tool definitions and implementations.

Each tool validates its arguments and returns a local template payload.
Optional narration receives only explicitly projected facts.
"""

from __future__ import annotations

import json
from datetime import date
from typing import TYPE_CHECKING, Any, Literal

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StrictInt,
    StrictStr,
    ValidationError,
    field_validator,
    model_validator,
)

from app.analytics.metric_catalog import METRIC_CATALOG
from app.analytics.registry import (
    execute_comparison,
    execute_latest_workout,
    execute_metric_average,
    execute_metric_trend,
    execute_period_summary,
    execute_ranked_workouts,
    execute_recent_workouts,
    execute_sleep_trend,
    execute_step_total,
)
from app.db import queries
from app.db.data_profile import normalise_activity_type, resolve_activity_type
from app.llm.answer_facts import (
    metric_average_empty_text,
    metric_average_unreliable_text,
    recent_workouts_scope,
    step_total_empty_text,
)
from app.llm.local_presentation import resolve_display_activity
from app.models.templates import (
    AverageMetricId,
    FallbackData,
    FallbackReason,
    StrictIsoDate,
    TrendChartData,
    metric_average_day_count,
    step_total_day_count,
    validate_date_pair,
)


class _StrictToolInput(BaseModel):
    """Base wire contract for model-supplied tool arguments."""

    model_config = ConfigDict(extra="forbid")


def _validate_date_range(start_date: date | None, end_date: date | None) -> None:
    """Reject reversed local date windows before a query is dispatched."""
    if start_date is not None and end_date is not None and start_date > end_date:
        raise ValueError("start_date must not be after end_date")


# Display units the local planner adds when a question asks for miles. They change only
# the local narrative; payloads keep their recorded units. The provider catalog never
# offers them, and a provider plan that names one is rejected.
LOCAL_ONLY_ARGUMENTS = frozenset({"distance_unit"})


class _LastWorkoutToolInput(_StrictToolInput):
    activity_type: str | None = Field(default=None, min_length=1, max_length=160)
    min_duration_minutes: float | None = Field(default=None, ge=0, allow_inf_nan=False)
    start_date: date | None = None
    end_date: date | None = None
    distance_unit: Literal["mi"] | None = None

    @model_validator(mode="after")
    def ordered_dates(self) -> _LastWorkoutToolInput:
        _validate_date_range(self.start_date, self.end_date)
        return self


class _TopWorkoutsToolInput(_StrictToolInput):
    activity_type: str = Field(min_length=1, max_length=160)
    metric: Literal["distance", "duration", "avg_hr", "energy"]
    n: int = Field(default=5, ge=1, le=100)
    start_date: date | None = None
    end_date: date | None = None

    @model_validator(mode="after")
    def ordered_dates(self) -> _TopWorkoutsToolInput:
        _validate_date_range(self.start_date, self.end_date)
        return self


class _RecentWorkoutsToolInput(_StrictToolInput):
    """Strict local-only dispatch contract for chronological workout lists."""

    activity_type: StrictStr | None = Field(default=None, min_length=1, max_length=160)
    n: StrictInt = Field(default=5, ge=1, le=20)
    start_date: StrictIsoDate | None = None
    end_date: StrictIsoDate | None = None

    @field_validator("activity_type")
    @classmethod
    def valid_activity_type(cls, value: str | None) -> str | None:
        if value is not None and not normalise_activity_type(value):
            raise ValueError("activity_type must contain an activity name")
        return value

    @field_validator("start_date", "end_date", mode="before")
    @classmethod
    def require_date_string(cls, value: object) -> object:
        if value is not None and not isinstance(value, str):
            raise ValueError("date must be an exact ISO date YYYY-MM-DD")
        return value

    @model_validator(mode="after")
    def bounded_ordered_dates(self) -> _RecentWorkoutsToolInput:
        validate_date_pair(self.start_date, self.end_date)
        return self


class _StepTotalToolInput(_StrictToolInput):
    """Strict local-only contract for one inclusive step-total period of 2 to 366 days."""

    start_date: StrictIsoDate
    end_date: StrictIsoDate

    @field_validator("start_date", "end_date", mode="before")
    @classmethod
    def require_date_string(cls, value: object) -> object:
        if not isinstance(value, str):
            raise ValueError("date must be an exact ISO date YYYY-MM-DD")
        return value

    @model_validator(mode="after")
    def bounded_period(self) -> _StepTotalToolInput:
        step_total_day_count(self.start_date, self.end_date)
        return self


class _MetricAverageToolInput(_StepTotalToolInput):
    """Strict local-only contract for one metric's average over a step-total period."""

    metric_id: AverageMetricId

    @model_validator(mode="after")
    def bounded_period(self) -> _MetricAverageToolInput:
        metric_average_day_count(self.start_date, self.end_date)
        return self


class _TrendToolInput(_StrictToolInput):
    metric_id: str = Field(min_length=1, max_length=160)
    granularity: Literal["day", "week", "month"]
    start_date: date
    end_date: date

    @model_validator(mode="after")
    def ordered_dates(self) -> _TrendToolInput:
        _validate_date_range(self.start_date, self.end_date)
        return self


class _SleepTrendToolInput(_StrictToolInput):
    start_date: date
    end_date: date
    granularity: Literal["day", "week", "month"]

    @model_validator(mode="after")
    def ordered_dates(self) -> _SleepTrendToolInput:
        _validate_date_range(self.start_date, self.end_date)
        return self


class _PeriodSummaryToolInput(_StrictToolInput):
    start_date: date
    end_date: date
    title: str | None = Field(default=None, max_length=160)
    activity_type: str | None = Field(default=None, min_length=1, max_length=160)
    distance_unit: Literal["mi"] | None = None

    @model_validator(mode="after")
    def ordered_dates(self) -> _PeriodSummaryToolInput:
        _validate_date_range(self.start_date, self.end_date)
        return self


class _ComparisonToolInput(_StrictToolInput):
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
    def ordered_dates(self) -> _ComparisonToolInput:
        if self.this_start > self.this_end or self.last_start > self.last_end:
            raise ValueError("comparison period start must not be after its end")
        return self


class _FallbackToolInput(_StrictToolInput):
    """Validated, bounded fallback text returned by a provider."""

    text: str = Field(default="", max_length=500)
    reason: FallbackReason | None = None


if TYPE_CHECKING:
    import duckdb

# ---------------------------------------------------------------------------
# Tool JSON-schema definitions (sent to the LLM)
# ---------------------------------------------------------------------------

TOOL_SCHEMAS: list[dict[str, Any]] = [
    {
        "type": "function",
        "function": {
            "name": "get_last_workout",
            "description": "Get the most recent workout, optionally scoped by activity and date",
            "parameters": {
                "type": "object",
                "properties": {
                    "activity_type": {
                        "type": "string",
                        "description": (
                            "Workout type e.g. Running, Cycling, TraditionalStrengthTraining"
                        ),
                    },
                    "min_duration_minutes": {
                        "type": "number",
                        "description": "Optional minimum duration for a qualifying workout",
                    },
                    "start_date": {"type": "string", "description": "ISO date YYYY-MM-DD"},
                    "end_date": {"type": "string", "description": "ISO date YYYY-MM-DD"},
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "get_top_workouts",
            "description": "Get the top N workouts of a type ranked by a metric",
            "parameters": {
                "type": "object",
                "properties": {
                    "activity_type": {"type": "string"},
                    "metric": {
                        "type": "string",
                        "enum": ["distance", "duration", "avg_hr", "energy"],
                    },
                    "n": {"type": "integer", "default": 5},
                    "start_date": {
                        "type": "string",
                        "description": "ISO date YYYY-MM-DD, optional",
                    },
                    "end_date": {
                        "type": "string",
                        "description": "ISO date YYYY-MM-DD, optional",
                    },
                },
                "required": ["activity_type", "metric"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "get_trend",
            "description": "Get a time-bucketed trend series for a health metric",
            "parameters": {
                "type": "object",
                "properties": {
                    "metric_id": {
                        "type": "string",
                        "description": (
                            "Apple Health metric identifier, e.g. "
                            "HKQuantityTypeIdentifierRestingHeartRate"
                        ),
                    },
                    "granularity": {
                        "type": "string",
                        "enum": ["day", "week", "month"],
                    },
                    "start_date": {
                        "type": "string",
                        "description": "ISO date YYYY-MM-DD (inclusive)",
                    },
                    "end_date": {
                        "type": "string",
                        "description": "ISO date YYYY-MM-DD (inclusive)",
                    },
                },
                "required": ["metric_id", "granularity", "start_date", "end_date"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "get_period_summary",
            "description": "Get a summary of training metrics for a date range",
            "parameters": {
                "type": "object",
                "properties": {
                    "start_date": {
                        "type": "string",
                        "description": "ISO date YYYY-MM-DD (inclusive)",
                    },
                    "end_date": {
                        "type": "string",
                        "description": "ISO date YYYY-MM-DD (inclusive)",
                    },
                    "title": {
                        "type": "string",
                        "description": "Optional override title for the summary",
                    },
                    "activity_type": {"type": "string"},
                },
                "required": ["start_date", "end_date"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "get_comparison",
            "description": "Compare training metrics between two consecutive periods",
            "parameters": {
                "type": "object",
                "properties": {
                    "metric_ids": {
                        "type": "array",
                        "minItems": 1,
                        "items": {"type": "string", "enum": ["steps", "resting_hr", "hrv"]},
                    },
                    "this_start": {
                        "type": "string",
                        "description": "ISO date YYYY-MM-DD — start of current period",
                    },
                    "this_end": {
                        "type": "string",
                        "description": "ISO date YYYY-MM-DD — end of current period",
                    },
                    "last_start": {
                        "type": "string",
                        "description": "ISO date YYYY-MM-DD — start of prior period",
                    },
                    "last_end": {
                        "type": "string",
                        "description": "ISO date YYYY-MM-DD — end of prior period",
                    },
                    "this_label": {
                        "type": "string",
                        "description": "Human-readable label for the current period",
                    },
                    "last_label": {
                        "type": "string",
                        "description": "Human-readable label for the prior period",
                    },
                    "activity_type": {
                        "type": "string",
                        "description": "Optional activity type filter",
                    },
                },
                "required": [
                    "this_start",
                    "this_end",
                    "last_start",
                    "last_end",
                    "this_label",
                    "last_label",
                ],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "get_fallback_answer",
            "description": "Use when no other tool fits the question",
            "parameters": {
                "type": "object",
                "properties": {
                    "text": {
                        "type": "string",
                        "description": "Your best text answer to the question",
                    }
                },
                "required": ["text"],
            },
        },
    },
]

# Maps tool name → SPEC template_id
TOOL_TEMPLATE_IDS: dict[str, str] = {
    "get_last_workout": "workout_card",
    "get_top_workouts": "ranked_list",
    "get_recent_workouts": "recent_workouts",
    "get_trend": "trend_chart",
    "get_sleep_trend": "trend_chart",
    "get_period_summary": "period_summary",
    "get_comparison": "comparison",
    "get_step_total": "step_total",
    "get_metric_average": "metric_average",
    "get_fallback_answer": "fallback",
}

# Stable tool-name ordering for local validation; remote planning excludes
# local-only tools while preserving pre-existing allowlisted tools.
TOOL_NAMES: tuple[str, ...] = tuple(TOOL_TEMPLATE_IDS)
LOCAL_ONLY_TOOL_NAMES = frozenset({"get_recent_workouts", "get_step_total", "get_metric_average"})
REMOTE_TOOL_NAMES: tuple[str, ...] = tuple(
    name for name in TOOL_NAMES if name not in LOCAL_ONLY_TOOL_NAMES
)

# ---------------------------------------------------------------------------
# Individual tool implementations
# ---------------------------------------------------------------------------


def _tool_get_last_workout(
    args: dict[str, Any],
    conn: duckdb.DuckDBPyConnection,
    question: str,
) -> tuple[str, dict[str, Any]]:
    """Dispatch the get_last_workout tool.

    Args:
        args: Parsed tool-call arguments from the LLM.
        conn: Open DuckDB connection.
        question: The original user question (used for fallback).

    Returns:
        Tuple of (template_id, data_dict).
    """
    args = _LastWorkoutToolInput.model_validate(args).model_dump(mode="json")
    requested_type = args.get("activity_type")
    activity_type = resolve_activity_type(conn, requested_type) if requested_type else None
    raw_min_duration = args.get("min_duration_minutes")
    min_duration = float(raw_min_duration) if raw_min_duration is not None else None
    result = execute_latest_workout(
        conn,
        {
            "activity_type": activity_type,
            "min_duration_minutes": min_duration,
            "start": date.fromisoformat(args["start_date"]) if args.get("start_date") else None,
            "end": date.fromisoformat(args["end_date"]) if args.get("end_date") else None,
        },
    )
    if result is None:
        activity_label = resolve_display_activity(activity_type, None)
        subject = f"{activity_label.lower()} workout" if activity_label else "workout"
        fallback = FallbackData(
            question=question,
            table=None,
            text=f"No matching {subject} found. Try a wider date range or another workout type.",
            reason="no_matching_data",
        )
        return ("fallback", fallback.model_dump(mode="json"))
    if min_duration is not None:
        result = result.model_copy(update={"min_duration_minutes": min_duration + 0.0})
    return ("workout_card", result.model_dump(mode="json"))


def _tool_get_top_workouts(
    args: dict[str, Any],
    conn: duckdb.DuckDBPyConnection,
) -> tuple[str, dict[str, Any]]:
    """Dispatch the get_top_workouts tool.

    Args:
        args: Parsed tool-call arguments from the LLM.
        conn: Open DuckDB connection.

    Returns:
        Tuple of (template_id, data_dict).
    """
    args = _TopWorkoutsToolInput.model_validate(args).model_dump(mode="json")
    activity_type: str = resolve_activity_type(conn, args["activity_type"])
    metric: Literal["distance", "duration", "avg_hr", "energy"] = args["metric"]
    n: int = args.get("n", 5)
    start: date | None = date.fromisoformat(args["start_date"]) if args.get("start_date") else None
    end: date | None = date.fromisoformat(args["end_date"]) if args.get("end_date") else None
    result = execute_ranked_workouts(
        conn, {"activity_type": activity_type, "metric": metric, "n": n, "start": start, "end": end}
    )
    return ("ranked_list", result.model_dump(mode="json"))


def _tool_get_recent_workouts(
    args: dict[str, Any],
    conn: duckdb.DuckDBPyConnection,
    question: str,
) -> tuple[str, dict[str, Any]]:
    """Dispatch the local-only get_recent_workouts tool."""
    parsed = _RecentWorkoutsToolInput.model_validate(args)
    activity_type = (
        resolve_activity_type(conn, parsed.activity_type, strict=True)
        if parsed.activity_type is not None
        else None
    )
    result = execute_recent_workouts(
        conn,
        {
            "activity_type": activity_type,
            "n": parsed.n,
            "start": parsed.start_date,
            "end": parsed.end_date,
        },
    )
    if result is None:
        scope = recent_workouts_scope(parsed.start_date, parsed.end_date)
        fallback = FallbackData(
            question=question,
            table=None,
            text=(
                f"No matching workouts found{scope}. "
                "Try a wider date range or another workout type."
            ),
            reason="no_matching_data",
        )
        return ("fallback", fallback.model_dump(mode="json"))
    return ("recent_workouts", result.model_dump(mode="json"))


def _with_trend_dates(result: TrendChartData, start: date, end: date) -> TrendChartData:
    """Validate and attach executed local date bounds to a Chat trend payload."""
    return TrendChartData(
        title=result.title,
        metric_label=result.metric_label,
        metric_unit=result.metric_unit,
        granularity=result.granularity,
        series=result.series,
        start_date=start,
        end_date=end,
    )


def _tool_get_trend(
    args: dict[str, Any],
    conn: duckdb.DuckDBPyConnection,
) -> tuple[str, dict[str, Any]]:
    """Dispatch the get_trend tool.

    Args:
        args: Parsed tool-call arguments from the LLM.
        conn: Open DuckDB connection.

    Returns:
        Tuple of (template_id, data_dict).
    """
    parsed = _TrendToolInput.model_validate(args)
    metric_id = normalize_metric_id(parsed.metric_id)
    result = execute_metric_trend(
        conn,
        {
            "metric_id": metric_id,
            "granularity": parsed.granularity,
            "start": parsed.start_date,
            "end": parsed.end_date,
        },
    )
    bounded = _with_trend_dates(result, parsed.start_date, parsed.end_date)
    return ("trend_chart", bounded.model_dump(mode="json"))


def _tool_get_sleep_trend(
    args: dict[str, Any],
    conn: duckdb.DuckDBPyConnection,
) -> tuple[str, dict[str, Any]]:
    """Dispatch the get_sleep_trend tool."""
    parsed = _SleepTrendToolInput.model_validate(args)
    result = execute_sleep_trend(
        conn,
        {"start": parsed.start_date, "end": parsed.end_date, "granularity": parsed.granularity},
    )
    bounded = _with_trend_dates(result, parsed.start_date, parsed.end_date)
    return ("trend_chart", bounded.model_dump(mode="json"))


def _tool_get_step_total(
    args: dict[str, Any],
    conn: duckdb.DuckDBPyConnection,
    question: str,
) -> tuple[str, dict[str, Any]]:
    """Dispatch the local-only get_step_total tool."""
    parsed = _StepTotalToolInput.model_validate(args)
    result = execute_step_total(conn, {"start": parsed.start_date, "end": parsed.end_date})
    if result is None:
        fallback = FallbackData(
            question=question,
            table=None,
            text=step_total_empty_text(parsed.start_date, parsed.end_date),
            reason="no_matching_data",
        )
        return ("fallback", fallback.model_dump(mode="json"))
    return ("step_total", result.model_dump(mode="json"))


def _tool_get_metric_average(
    args: dict[str, Any],
    conn: duckdb.DuckDBPyConnection,
    question: str,
) -> tuple[str, dict[str, Any]]:
    """Dispatch the local-only get_metric_average tool."""
    parsed = _MetricAverageToolInput.model_validate(args)
    metric_id, start, end = parsed.metric_id, parsed.start_date, parsed.end_date
    try:
        result = execute_metric_average(conn, {"metric_id": metric_id, "start": start, "end": end})
    except queries.UnreliableMeasurementsError:
        text = metric_average_unreliable_text(metric_id, start, end)
        fallback = FallbackData(question=question, table=None, text=text, reason="unavailable")
        return ("fallback", fallback.model_dump(mode="json"))
    if result is None:
        text = metric_average_empty_text(metric_id, start, end)
        fallback = FallbackData(question=question, table=None, text=text, reason="no_matching_data")
        return ("fallback", fallback.model_dump(mode="json"))
    return ("metric_average", result.model_dump(mode="json"))


def _tool_get_period_summary(
    args: dict[str, Any],
    conn: duckdb.DuckDBPyConnection,
) -> tuple[str, dict[str, Any]]:
    """Dispatch the get_period_summary tool.

    Args:
        args: Parsed tool-call arguments from the LLM.
        conn: Open DuckDB connection.

    Returns:
        Tuple of (template_id, data_dict).
    """
    args = _PeriodSummaryToolInput.model_validate(args).model_dump(mode="json")
    start = date.fromisoformat(args["start_date"])
    end = date.fromisoformat(args["end_date"])
    title: str | None = args.get("title")
    requested_type = args.get("activity_type")
    activity_type = resolve_activity_type(conn, requested_type) if requested_type else None
    result = execute_period_summary(
        conn, {"start": start, "end": end, "title": title, "activity_type": activity_type}
    )
    return ("period_summary", result.model_dump(mode="json"))


def _tool_get_comparison(
    args: dict[str, Any],
    conn: duckdb.DuckDBPyConnection,
) -> tuple[str, dict[str, Any]]:
    """Dispatch the get_comparison tool.

    Args:
        args: Parsed tool-call arguments from the LLM.
        conn: Open DuckDB connection.

    Returns:
        Tuple of (template_id, data_dict).
    """
    args = _ComparisonToolInput.model_validate(args).model_dump(mode="json")
    this_start = date.fromisoformat(args["this_start"])
    this_end = date.fromisoformat(args["this_end"])
    last_start = date.fromisoformat(args["last_start"])
    last_end = date.fromisoformat(args["last_end"])
    this_label: str = args["this_label"]
    last_label: str = args["last_label"]
    requested_type: str | None = args.get("activity_type")
    activity_type = (
        resolve_activity_type(conn, requested_type) if requested_type is not None else None
    )
    result = execute_comparison(
        conn,
        {
            "this_start": this_start,
            "this_end": this_end,
            "last_start": last_start,
            "last_end": last_end,
            "this_label": this_label,
            "last_label": last_label,
            "activity_type": activity_type,
            "metric_ids": args.get("metric_ids"),
        },
    )
    return ("comparison", result.model_dump(mode="json"))


def _tool_get_fallback_answer(
    args: dict[str, Any],
    question: str,
) -> tuple[str, dict[str, Any]]:
    """Dispatch the get_fallback_answer tool.

    Args:
        args: Parsed tool-call arguments from the LLM.
        question: The original user question.

    Returns:
        Tuple of (template_id, data_dict).
    """
    parsed = _FallbackToolInput.model_validate(args)
    result = queries.get_fallback(question, text=parsed.text.strip())
    result.reason = parsed.reason
    return ("fallback", result.model_dump(mode="json"))


_STRICT_TOOL_INPUTS: dict[str, type[_StrictToolInput]] = {
    "get_top_workouts": _TopWorkoutsToolInput,
    "get_recent_workouts": _RecentWorkoutsToolInput,
    "get_trend": _TrendToolInput,
    "get_sleep_trend": _SleepTrendToolInput,
    "get_period_summary": _PeriodSummaryToolInput,
    "get_comparison": _ComparisonToolInput,
    "get_step_total": _StepTotalToolInput,
    "get_metric_average": _MetricAverageToolInput,
}


def validate_strict_tool_args(tool_name: str, args: dict[str, Any]) -> dict[str, Any] | None:
    """Strictly validate arguments for an allowlisted tool without coercion."""
    schema = _STRICT_TOOL_INPUTS.get(tool_name)
    if schema is None:
        return None
    try:
        parsed = schema.model_validate_json(json.dumps(args, allow_nan=False), strict=True)
    except (TypeError, ValueError, ValidationError):
        return None
    return parsed.model_dump()


def normalize_tool_name(tool_name: str) -> str:
    """Canonicalize a tool name returned by the model.

    The regression that triggered this work used a leading tab before a valid
    tool name. Stripping surrounding whitespace keeps benign formatting noise
    from breaking dispatch.
    """
    return tool_name.strip()


def normalize_metric_id(metric_id: str) -> str:
    """Normalize only declared catalog aliases, preserving unknown values for rejection."""
    candidate = metric_id.strip()
    folded = candidate.casefold()
    declared_aliases = {
        "activeenergy": "active_energy",
        "active energy": "active_energy",
        "restinghr": "resting_hr",
        "resting heart rate": "resting_hr",
        "resting_heart_rate": "resting_hr",
        "stepcount": "steps",
        "step count": "steps",
    }
    if folded in declared_aliases:
        return declared_aliases[folded]
    for key, definition in METRIC_CATALOG.items():
        if folded in {key.casefold(), definition.label.casefold()}:
            return key
        if len(definition.apple_types) == 1 and folded == definition.apple_types[0].casefold():
            return definition.apple_types[0]
    return candidate


def render_tool_catalog() -> str:
    """Render full function contracts so a text-only planner can supply arguments."""
    functions = [schema["function"] for schema in TOOL_SCHEMAS]
    return json.dumps(functions, indent=2)


# ---------------------------------------------------------------------------
# Unified dispatcher
# ---------------------------------------------------------------------------


def dispatch_tool(
    tool_name: str,
    args: dict[str, Any],
    conn: duckdb.DuckDBPyConnection,
    question: str,
) -> tuple[str, dict[str, Any]]:
    """Dispatch a tool call to the appropriate query function.

    Args:
        tool_name: The name of the tool as returned by the LLM.
        args: Parsed JSON arguments from the tool call.
        conn: Open DuckDB connection.
        question: The original user question (used for fallback payloads).

    Returns:
        Tuple of (template_id, data_dict) for the local client. Never send a
        complete template payload to a provider.

    Raises:
        ValueError: When ``tool_name`` is not a recognised tool.
    """
    tool_name = normalize_tool_name(tool_name)
    if tool_name == "get_last_workout":
        return _tool_get_last_workout(args, conn, question)
    if tool_name == "get_top_workouts":
        return _tool_get_top_workouts(args, conn)
    if tool_name == "get_recent_workouts":
        return _tool_get_recent_workouts(args, conn, question)
    if tool_name == "get_sleep_trend":
        return _tool_get_sleep_trend(args, conn)
    if tool_name == "get_trend":
        return _tool_get_trend(args, conn)
    if tool_name == "get_period_summary":
        return _tool_get_period_summary(args, conn)
    if tool_name == "get_comparison":
        return _tool_get_comparison(args, conn)
    if tool_name == "get_step_total":
        return _tool_get_step_total(args, conn, question)
    if tool_name == "get_metric_average":
        return _tool_get_metric_average(args, conn, question)
    if tool_name == "get_fallback_answer":
        return _tool_get_fallback_answer(args, question)
    msg = f"Unknown tool: {tool_name!r}"
    raise ValueError(msg)
