"""Unit tests for Pydantic model validators (R1-11)."""

from __future__ import annotations

import json

import pytest
from pydantic import ValidationError

from app.main import create_app
from app.models.chat import ChatResponse, ResponseMetadata


def test_chat_response_validates_workout_card_data() -> None:
    """Valid workout_card data passes validation."""
    response = ChatResponse(
        template_id="workout_card",
        data={
            "activity_type": "Running",
            "date": "2026-06-05T07:00:00+08:00",
            "duration_minutes": 45.5,
            "avg_heart_rate": 148,
            "max_heart_rate": 178,
            "distance_meters": 8500.0,
            "distance_unit": "km",
            "energy_burned_kj": 2500.0,
            "elevation_ascent_meters": 45.0,
        },
        narrative="Test.",
    )
    assert response.template_id == "workout_card"
    assert response.data["activity_type"] == "Running"


def test_chat_response_rejects_mismatched_data() -> None:
    """Data that doesn't match the template_id's schema is rejected."""
    # workout_card requires activity_type, date, etc.
    # Sending trend_chart-shaped data with template_id="workout_card" should fail
    with pytest.raises(ValidationError):
        ChatResponse(
            template_id="workout_card",
            data={
                "title": "Some Trend",
                "metric_label": "Steps",
                "metric_unit": "count",
                "granularity": "day",
                "series": [{"bucket": "2026-01-01", "value": 1000}],
            },
            narrative="Test.",
        )


def test_chat_response_accepts_fallback_data() -> None:
    """Valid fallback data passes."""
    response = ChatResponse(
        template_id="fallback",
        data={
            "question": "What is the meaning of life?",
            "table": None,
            "text": "I don't know.",
        },
        narrative="",
    )
    assert response.template_id == "fallback"
    assert response.data["question"] == "What is the meaning of life?"
    assert "table" in response.data
    assert response.data["table"] is None
    assert "text" in response.data
    assert response.data["text"] == "I don't know."


def test_chat_response_accepts_trend_chart_data() -> None:
    """Valid trend_chart data passes."""
    response = ChatResponse(
        template_id="trend_chart",
        data={
            "title": "RHR Trend",
            "metric_label": "Resting HR",
            "metric_unit": "bpm",
            "granularity": "week",
            "series": [
                {"bucket": "2026-W01", "value": 48},
                {"bucket": "2026-W02", "value": 47},
            ],
        },
        narrative="Steady.",
    )
    assert response.data["granularity"] == "week"
    assert len(response.data["series"]) == 2


def test_chat_response_unknown_template_id_passes_through() -> None:
    """Unknown template_ids should not be rejected (frontend handles fallback)."""
    response = ChatResponse(
        template_id="unknown_future_template",
        data={"any": "shape", "goes": True},
        narrative="",
    )
    assert response.template_id == "unknown_future_template"
    assert response.data["any"] == "shape"


def test_response_metadata_omits_unset_parent_and_roundtrips_resolved_parent() -> None:
    """Non-parent JSON stays stable while resolved parent attribution round-trips."""
    base = ResponseMetadata(provenance="deterministic_local", turn_id="tr_1")
    assert "resolved_parent_turn_id" not in base.model_dump()
    assert "resolved_parent_turn_id" not in json.loads(base.model_dump_json())

    legacy = ResponseMetadata.model_validate_json('{"turn_id":"tr_old"}')
    assert legacy.resolved_parent_turn_id is None
    assert "resolved_parent_turn_id" not in legacy.model_dump()

    explicit_null = ResponseMetadata.model_validate_json(
        '{"turn_id":"tr_old","resolved_parent_turn_id":null}'
    )
    assert explicit_null.resolved_parent_turn_id is None
    assert "resolved_parent_turn_id" not in json.loads(explicit_null.model_dump_json())

    linked = ResponseMetadata(
        provenance="deterministic_local",
        turn_id="tr_2",
        resolved_parent_turn_id="tr_1",
    )
    encoded = linked.model_dump_json()
    assert json.loads(encoded)["resolved_parent_turn_id"] == "tr_1"
    assert ResponseMetadata.model_validate_json(encoded) == linked

    with pytest.raises(ValidationError):
        ResponseMetadata.model_validate_json('{"turn_id":"tr_2","resolved_parent_turn_id":123}')
    with pytest.raises(ValidationError):
        ResponseMetadata.model_validate_json('{"turn_id":"tr_2","parent_turn_id":"tr_1"}')


def test_response_metadata_serialization_schema_and_wire_stability() -> None:
    """Serialization and OpenAPI schemas stay typed while omitting unset parent on the wire."""
    expected_properties = {
        "api_version",
        "provenance",
        "dataset_version_id",
        "coverage_start",
        "coverage_end",
        "generated_at",
        "turn_id",
        "resolved_parent_turn_id",
        "followup_suggestions",
    }

    ser_schema = ChatResponse.model_json_schema(mode="serialization")["$defs"]["ResponseMetadata"]
    openapi_schema = create_app().openapi()["components"]["schemas"]["ResponseMetadata"]
    for schema in (ser_schema, openapi_schema):
        assert schema["type"] == "object"
        assert schema["additionalProperties"] is False
        assert set(schema["properties"]) == expected_properties
        parent_prop = schema["properties"]["resolved_parent_turn_id"]
        assert parent_prop["anyOf"] == [{"type": "string"}, {"type": "null"}]

    non_parent = ChatResponse(
        template_id="fallback",
        data={"question": "q", "table": None, "text": "t"},
        narrative="",
        metadata=ResponseMetadata(provenance="deterministic_local", turn_id="tr_1"),
    )
    non_parent_meta = json.loads(non_parent.model_dump_json())["metadata"]
    assert set(non_parent_meta) == expected_properties - {"resolved_parent_turn_id"}
    assert non_parent_meta["turn_id"] == "tr_1"
    assert non_parent_meta["dataset_version_id"] is None

    linked = ChatResponse(
        template_id="fallback",
        data={"question": "q", "table": None, "text": "t"},
        narrative="",
        metadata=ResponseMetadata(
            provenance="deterministic_local",
            turn_id="tr_2",
            resolved_parent_turn_id="tr_1",
        ),
    )
    linked_meta = json.loads(linked.model_dump_json())["metadata"]
    assert set(linked_meta) == expected_properties
    assert linked_meta["resolved_parent_turn_id"] == "tr_1"


def test_workout_card_min_duration_minutes_wire_contract() -> None:
    """Optional min_duration_minutes omits None, keeps 0 and fractions, and rejects bad types."""
    base: dict[str, object] = {
        "activity_type": "Running",
        "date": "2026-06-05T07:00:00+08:00",
        "duration_minutes": 45.5,
        "avg_heart_rate": 148,
        "max_heart_rate": 178,
        "distance_meters": 8500.0,
        "distance_unit": "km",
        "energy_burned_kj": 2500.0,
        "elevation_ascent_meters": 45.0,
    }
    for payload in (base, {**base, "min_duration_minutes": None}):
        resp = ChatResponse(template_id="workout_card", data=payload, narrative="Run.")
        assert "min_duration_minutes" not in resp.data
        assert "min_duration_minutes" not in json.loads(resp.model_dump_json())["data"]

    for raw, expected in ((0, 0.0), (0.0, 0.0), (-0.0, 0.0), (30, 30.0), (29.5, 29.5), (0.4, 0.4)):
        resp = ChatResponse(
            template_id="workout_card", data={**base, "min_duration_minutes": raw}, narrative="Run."
        )
        assert resp.data["min_duration_minutes"] == expected
        assert json.loads(resp.model_dump_json())["data"]["min_duration_minutes"] == expected

    bad_values = (
        True,
        False,
        "30",
        "0",
        -1,
        -0.1,
        float("nan"),
        float("inf"),
        float("-inf"),
        10**400,
        [],
        {},
    )
    for invalid in bad_values:
        with pytest.raises(ValidationError):
            ChatResponse(
                template_id="workout_card",
                data={**base, "min_duration_minutes": invalid},
                narrative="Run.",
            )
