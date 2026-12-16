"""Pydantic models for the /api/chat request and response envelope."""

from __future__ import annotations

from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, model_validator

from app.models.templates import (
    ComparisonData,
    FallbackData,
    MetricAverageData,
    PeriodSummaryData,
    RankedListData,
    RecentWorkoutsData,
    StepTotalData,
    TrendChartData,
    WorkoutCardData,
)

# Maps template_id → Pydantic model used for runtime data validation.
# When a ChatResponse carries template_id="workout_card", data is validated
# against WorkoutCardData before the response is returned to the client.
_TEMPLATE_MODELS: dict[str, type[BaseModel]] = {
    "workout_card": WorkoutCardData,
    "ranked_list": RankedListData,
    "recent_workouts": RecentWorkoutsData,
    "trend_chart": TrendChartData,
    "period_summary": PeriodSummaryData,
    "comparison": ComparisonData,
    "step_total": StepTotalData,
    "metric_average": MetricAverageData,
    "fallback": FallbackData,
}


class ChatRequest(BaseModel):
    """Incoming chat request."""

    question: Annotated[
        str, StringConstraints(strip_whitespace=True, min_length=1, max_length=2_000)
    ]
    request_id: str | None = Field(default=None, min_length=1, max_length=128)
    conversation_id: str | None = Field(default=None, min_length=1, max_length=128)
    parent_turn_id: str | None = Field(default=None, min_length=1, max_length=128)
    cache_mode: Literal["default", "fresh"] = "default"


type FollowupSuggestion = Literal[
    "Compare to previous period",
    "By day",
    "By week",
    "By month",
    "Only runs",
    "Only rides",
    "Only strength workouts",
]


def _is_none(value: object) -> bool:
    """Return whether an optional metadata field is unset."""
    return value is None


class ResponseMetadata(BaseModel):
    """Compatibility-safe provenance placeholder for future persisted state."""

    model_config = ConfigDict(extra="forbid")

    api_version: Literal["v1"] = "v1"
    provenance: Literal[
        "unknown",
        "deterministic_local",
        "remote_planned",
        "fallback",
        "cached",
        "semantic_cached",
    ] = "unknown"
    dataset_version_id: str | None = None
    coverage_start: str | None = None
    coverage_end: str | None = None
    generated_at: str | None = None
    turn_id: str | None = None
    resolved_parent_turn_id: str | None = Field(default=None, exclude_if=_is_none)
    followup_suggestions: list[FollowupSuggestion] = Field(default_factory=list, max_length=3)


class ChatResponse(BaseModel):
    """Chat response envelope — matches SPEC §1.

    The ``data`` field is runtime-validated against the Pydantic model
    corresponding to ``template_id`` (R1-11).
    """

    template_id: str
    data: dict[str, Any]
    narrative: str
    metadata: ResponseMetadata = Field(default_factory=ResponseMetadata)

    @model_validator(mode="after")
    def _validate_data_against_template(self) -> ChatResponse:
        """Validate data against the model for the declared template_id.

        If template_id maps to a known model, data is parsed and re-serialised
        through that model to ensure shape correctness. Unknown template_ids
        pass through (the frontend handles them via the fallback path).
        """
        model = _TEMPLATE_MODELS.get(self.template_id)
        if model is not None:
            # Validate and round-trip through the model to catch shape errors.
            # This re-serialises with the model's defaults and type coercion,
            # ensuring the data dict conforms exactly to the template schema.
            validated = model.model_validate(self.data)
            self.data = validated.model_dump(mode="json")
        return self
