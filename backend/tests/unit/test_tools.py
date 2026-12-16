"""Unit tests for the LLM tool dispatch layer.

Tests run against a real in-memory DuckDB — per ENGINEERING §2.4.
No LLM calls are made.
"""

from __future__ import annotations

from datetime import date
from pathlib import Path
from typing import Any, cast

import duckdb
import pytest
from pydantic import ValidationError

from app.ingest.parser import ingest
from app.llm.tools import (
    REMOTE_TOOL_NAMES,
    dispatch_tool,
    normalize_metric_id,
    render_tool_catalog,
)

FIXTURE = Path(__file__).resolve().parent.parent / "fixtures" / "sample.xml"


@pytest.fixture
def db() -> duckdb.DuckDBPyConnection:
    conn = duckdb.connect(":memory:")
    ingest(str(FIXTURE), conn)
    return conn


def test_dispatch_tool_last_workout(db: duckdb.DuckDBPyConnection) -> None:
    template_id, data = dispatch_tool(
        "get_last_workout",
        {"activity_type": "Running"},
        db,
        "What was my last run?",
    )
    assert template_id == "workout_card"
    assert data["activity_type"] == "Running"
    assert data["duration_minutes"] == pytest.approx(45.5)


def test_dispatch_tool_last_workout_no_match_falls_back(
    db: duckdb.DuckDBPyConnection,
) -> None:
    template_id, data = dispatch_tool(
        "get_last_workout",
        {"activity_type": "Swimming"},
        db,
        "What was my last swim?",
    )
    assert template_id == "fallback"
    assert "question" in data
    assert data.get("reason") == "no_matching_data"
    assert data.get("text") == (
        "No matching workout found. Try a wider date range or another workout type."
    )


@pytest.mark.parametrize(
    ("activity_type", "expected_subject"),
    [
        ("Running", "running workout"),
        ("run", "running workout"),
        ("HKWorkoutActivityTypeRunning", "running workout"),
        ("Cycling", "cycling workout"),
        ("bike", "cycling workout"),
        ("HKWorkoutActivityTypeCycling", "cycling workout"),
        ("TraditionalStrengthTraining", "traditional strength training workout"),
        ("gym", "traditional strength training workout"),
        (
            "HKWorkoutActivityTypeTraditionalStrengthTraining",
            "traditional strength training workout",
        ),
        (None, "workout"),
        ("Swimming", "workout"),
        ("HKWorkoutActivityTypeHandCycling", "workout"),
        ("https://evil.test/HKWorkoutActivityTypeSecret", "workout"),
        ("Strava", "workout"),
    ],
)
def test_dispatch_tool_last_workout_no_match_uses_safe_labels(
    db: duckdb.DuckDBPyConnection, activity_type: str | None, expected_subject: str
) -> None:
    args: dict[str, Any] = {"start_date": "2026-06-01", "end_date": "2026-06-01"}
    if activity_type is not None:
        args["activity_type"] = activity_type
    template_id, data = dispatch_tool("get_last_workout", args, db, "Show my last workout")
    assert (template_id, data["reason"]) == ("fallback", "no_matching_data")
    assert data["text"] == (
        f"No matching {expected_subject} found. Try a wider date range or another workout type."
    )


def test_dispatch_tool_fallback(db: duckdb.DuckDBPyConnection) -> None:
    template_id, data = dispatch_tool(
        "get_fallback_answer",
        {"text": "I don't know"},
        db,
        "An unanswerable question",
    )
    assert template_id == "fallback"
    assert data["question"] == "An unanswerable question"
    assert data["text"] == "I don't know"


def test_dispatch_tool_strips_tool_name_whitespace(db: duckdb.DuckDBPyConnection) -> None:
    template_id, data = dispatch_tool(
        "\tget_top_workouts\n",
        {"activity_type": "Running", "metric": "distance", "n": 5},
        db,
        "some question",
    )
    assert template_id == "ranked_list"
    assert data["rows"][0]["rank"] == 1


def test_dispatch_tool_unknown_tool_raises(db: duckdb.DuckDBPyConnection) -> None:
    with pytest.raises(ValueError, match="Unknown tool"):
        dispatch_tool("nonexistent_tool", {}, db, "some question")


def test_tool_catalog_includes_required_argument_contracts() -> None:
    catalog = render_tool_catalog()

    assert '"name": "get_comparison"' in catalog
    assert '"required"' in catalog
    assert '"this_start"' in catalog


@pytest.mark.parametrize(
    ("alias", "expected"),
    [
        ("Steps", "steps"),
        ("steps", "steps"),
        ("HKQuantityTypeIdentifierStepCount", "HKQuantityTypeIdentifierStepCount"),
        ("RestingHR", "resting_hr"),
    ],
)
def test_normalize_metric_id_accepts_declared_steps_aliases(alias: str, expected: str) -> None:
    assert normalize_metric_id(alias) == expected


def test_dispatch_tool_normalizes_steps_alias(db: duckdb.DuckDBPyConnection) -> None:
    template_id, data = dispatch_tool(
        "get_trend",
        {
            "metric_id": "Steps",
            "granularity": "day",
            "start_date": "2026-06-01",
            "end_date": "2026-06-30",
        },
        db,
        "Plot steps by day for June 2026",
    )
    assert template_id == "trend_chart"
    assert data["metric_label"] == "Steps"


@pytest.mark.parametrize(
    ("tool_name", "args"),
    [
        (
            "get_trend",
            {
                "metric_id": "Steps",
                "granularity": "day",
                "start_date": "2026-06-30",
                "end_date": "2026-06-01",
            },
        ),
        (
            "get_top_workouts",
            {"activity_type": "Running", "metric": "distance", "ignored": "value"},
        ),
    ],
)
def test_dispatch_tool_rejects_invalid_or_extra_arguments_before_query(
    db: duckdb.DuckDBPyConnection, tool_name: str, args: dict[str, str]
) -> None:
    with pytest.raises(ValueError):
        dispatch_tool(tool_name, args, db, "some question")


@pytest.mark.parametrize("value", [float("nan"), float("inf"), float("-inf")])
def test_dispatch_tool_rejects_non_finite_duration_thresholds(
    db: duckdb.DuckDBPyConnection, value: float
) -> None:
    with pytest.raises(ValueError):
        dispatch_tool(
            "get_last_workout",
            {"activity_type": "Running", "min_duration_minutes": value},
            db,
            "Show my last long run",
        )


def test_invalid_recent_workout_arguments_fail_before_database_access() -> None:
    bad_args: tuple[dict[str, object], ...] = (
        *({"activity_type": value} for value in ("!", "   ", "HKWorkoutActivityType", 123)),
        *({"n": value} for value in (0, 21, True, "5", 5.0, None)),
        {"start_date": "2026-06-01"},
        {"end_date": "2026-06-10"},
        {"start_date": "2026-06-10", "end_date": "2026-06-01"},
        {"start_date": "0001-01-01", "end_date": "0001-01-02"},
        {"start_date": "9999-12-30", "end_date": "9999-12-31"},
        {"start_date": date(2026, 6, 1), "end_date": date(2026, 6, 10)},
        {"start_date": 1780272000, "end_date": 1781049600},
        *(
            {"start_date": value, "end_date": "2026-06-10"}
            for value in ("2026-06-01T00:00:00", "2026-6-1", "2026-06-0\u0661", "2026-02-29")
        ),
        {"extra": "field"},
    )
    for args in bad_args:
        with pytest.raises(ValidationError):
            dispatch_tool("get_recent_workouts", args, cast(Any, object()), "Recent workouts")


def test_recent_workouts_match_exact_activity_or_alias(db: duckdb.DuckDBPyConnection) -> None:
    for activity, expected in (
        ("run", "Running"),
        ("gym", "Traditional Strength Training"),
        ("HKWorkoutActivityTypeRunning", "Running"),
    ):
        tid, data = dispatch_tool("get_recent_workouts", {"activity_type": activity}, db, "Recent")
        assert (tid, data["workouts"][0]["activity_type"]) == ("recent_workouts", expected)

    for args, expected_scope in (
        ({"activity_type": "R"}, "No matching workouts found."),
        (
            {
                "activity_type": "HKWorkoutActivityTypeCycling",
                "start_date": "2026-06-01",
                "end_date": "2026-06-02",
            },
            "No matching workouts found from 1 Jun 2026 to 2 Jun 2026.",
        ),
        (
            {
                "activity_type": "HKWorkoutActivityTypeCycling",
                "start_date": "2026-06-05",
                "end_date": "2026-06-05",
            },
            "No matching workouts found on 5 Jun 2026.",
        ),
    ):
        tid, data = dispatch_tool("get_recent_workouts", args, db, "Recent")
        assert (tid, data["reason"]) == ("fallback", "no_matching_data")
        assert expected_scope in (data["text"] or "")
        assert "HKWorkoutActivityType" not in (data["text"] or "")


def _matched_workouts(template_id: str, data: dict[str, Any]) -> int:
    if template_id == "period_summary":
        return int(next(m["value"] for m in data["metrics"] if m["label"] == "Workouts"))
    if template_id == "comparison":
        sessions = next(m for m in data["metrics"] if m["label"] == "Sessions")
        return int(sessions["this_value"] + sessions["last_value"])
    if template_id == "ranked_list":
        return len(data["rows"])
    if template_id == "recent_workouts":
        return len(data["workouts"])
    return int(template_id == "workout_card")


def test_activity_scoped_tools_never_answer_with_a_lookalike_activity(tmp_path: Path) -> None:
    export = tmp_path / "hand-cycling.xml"
    hand_cycling = 'workoutActivityType="HKWorkoutActivityTypeHandCycling"'
    export.write_text(FIXTURE.read_text().replace('workoutActivityType="Cycling"', hand_cycling))
    db = duckdb.connect(":memory:")
    ingest(str(export), db)
    scoped_args: dict[str, dict[str, Any]] = {
        "get_period_summary": {"start_date": "2026-06-01", "end_date": "2026-06-10"},
        "get_last_workout": {},
        "get_top_workouts": {"metric": "duration"},
        "get_recent_workouts": {},
        "get_comparison": {
            "this_start": "2026-06-01",
            "this_end": "2026-06-10",
            "this_label": "June",
            "last_start": "2026-05-01",
            "last_end": "2026-05-31",
            "last_label": "May",
        },
    }
    for tool, args in scoped_args.items():
        for activity in ("Cycling", "bike", "HKWorkoutActivityTypeCycling"):
            tid, data = dispatch_tool(tool, {**args, "activity_type": activity}, db, "Rides")
            assert _matched_workouts(tid, data) == 0, (tool, activity)
            assert "Hand" not in repr(data), (tool, activity)
        tid, data = dispatch_tool(tool, {**args, "activity_type": "Hand Cycling"}, db, "Hand")
        assert _matched_workouts(tid, data) > 0, tool


def test_recent_workout_tool_is_local_only() -> None:
    assert "get_recent_workouts" not in REMOTE_TOOL_NAMES
    assert "get_recent_workouts" not in render_tool_catalog()
    assert "get_sleep_trend" in REMOTE_TOOL_NAMES


def test_get_last_workout_attaches_only_executed_min_duration_after_success(
    db: duckdb.DuckDBPyConnection,
) -> None:
    import math

    from app.llm.answer_facts import narration_facts

    tid_plain, plain = dispatch_tool("get_last_workout", {"activity_type": "Running"}, db, "Run")
    assert tid_plain == "workout_card" and "min_duration_minutes" not in plain

    for raw, expected in ((30, 30.0), (0, 0.0), (-0.0, 0.0), (29.5, 29.5), (0.4, 0.4)):
        args = {"activity_type": "Running", "min_duration_minutes": raw}
        tid, data = dispatch_tool("get_last_workout", args, db, "Show my last long run")
        assert tid == "workout_card" and data["min_duration_minutes"] == expected
        assert math.copysign(1.0, data["min_duration_minutes"]) == 1.0
        assert narration_facts("workout_card", data) == narration_facts("workout_card", plain)

    tid_none, none_data = dispatch_tool(
        "get_last_workout",
        {"activity_type": "Running", "min_duration_minutes": 999},
        db,
        "Show my last long run",
    )
    assert (tid_none, none_data["reason"]) == ("fallback", "no_matching_data")
    assert "min_duration_minutes" not in none_data
