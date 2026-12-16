"""A plan must keep the one workout type a data request names."""

from __future__ import annotations

from typing import Any

import pytest

from app.llm.local_planner import plan_drops_requested_activity, requested_workout_activity

_MAY = {"start_date": "2026-05-01", "end_date": "2026-05-31"}


@pytest.mark.parametrize(
    ("question", "activity"),
    [
        ("Show my last swim", "swimming"),
        ("How did my swimming go last month?", "swimming"),
        ("Show my last 2 swims", "swimming"),
        ("Show my last walk", "walking"),
        ("Show my yoga sessions", "yoga"),
        ("Show my last bike ride", "cycling"),
        ("Show my last morning ride", "cycling"),
        ("Which of my rides was the longest?", "cycling"),
        ("Show my last jog", "running"),
        ("Show my running heart rate trend", "running"),
        ("Show my gym sessions", "traditionalstrengthtraining"),
        ("How many swims did I do last month?", "swimming"),
        ("How much swimming did I do last week?", "swimming"),
        ("List all hikes this year", "hiking"),
        ("Last swim", "swimming"),
        ("Show my last open-water swim", "swimming"),
        ("Show my last walking workout", "walking"),
    ],
)
def test_one_named_workout_type_is_requested(question: str, activity: str) -> None:
    assert requested_workout_activity(question) == activity


@pytest.mark.parametrize(
    "question",
    [
        # Several workout types, or none.
        "How did my runs and rides go?",
        "What was my most recent workout?",
        "Tell me about my latest training",
        # Advice and clinical wording about a sport is not a data request.
        "Is swimming good for my resting heart rate?",
        "What does running do to my heart rate?",
        "Should I swim more?",
        "What is my safe running heart rate?",
        "My knee hurts after the last run, is that normal?",
        # A verb is not a workout type: this asks for steps.
        "How many steps did I walk last week?",
        # Walking alone also means everyday walking.
        "How much walking did I do last week?",
        "Show my walking distance last week",
    ],
)
def test_other_wording_requests_no_workout_type(question: str) -> None:
    assert requested_workout_activity(question) is None


@pytest.mark.parametrize(
    ("question", "tool_name", "arguments"),
    [
        ("Show my last swim", "get_last_workout", {}),
        ("Show my last swim", "get_last_workout", {"activity_type": "Running"}),
        ("Show my last jog", "get_last_workout", {"activity_type": "Jogging"}),
        ("Show my last swim", "get_last_workout", {"activity_type": "OpenWaterSwimming"}),
        ("How did my swimming go last month?", "get_period_summary", _MAY),
        (
            "Show my running heart rate trend",
            "get_trend",
            {"metric_id": "resting_hr", "granularity": "week", **_MAY},
        ),
        (
            "Show my bike rides compared with last month",
            "get_comparison",
            {"metric_ids": ["steps"]},
        ),
    ],
)
def test_plans_that_drop_the_workout_type_are_found(
    question: str, tool_name: str, arguments: dict[str, Any]
) -> None:
    assert plan_drops_requested_activity(question, tool_name, arguments)


@pytest.mark.parametrize(
    ("question", "tool_name", "arguments"),
    [
        # The same activity, however it is spelled, keeps the request.
        ("Show my last swim", "get_last_workout", {"activity_type": "Swimming"}),
        ("Show my last swim", "get_last_workout", {"activity_type": "swimming"}),
        (
            "Show my last swim",
            "get_last_workout",
            {"activity_type": "HKWorkoutActivityTypeSwimming"},
        ),
        ("Show my last bike ride", "get_last_workout", {"activity_type": "bike"}),
        ("Show my last morning ride", "get_last_workout", {"activity_type": "Cycling"}),
        # A more specific type the request names in full.
        (
            "Show my last functional strength training",
            "get_last_workout",
            {"activity_type": "FunctionalStrengthTraining"},
        ),
        ("Show my last hand cycling workout", "get_last_workout", {"activity_type": "HandCycling"}),
        (
            "How did my swimming go last month?",
            "get_period_summary",
            {**_MAY, "activity_type": "Swimming"},
        ),
        # A fallback answer never shows other workouts.
        ("Show my last swim", "get_fallback_answer", {"text": "No swims."}),
        # Requests without one workout type keep any plan.
        ("How did my runs and rides go?", "get_period_summary", _MAY),
        ("Is swimming good for my resting heart rate?", "get_trend", {"metric_id": "resting_hr"}),
        ("How many steps did I walk last week?", "get_trend", {"metric_id": "steps"}),
    ],
)
def test_plans_that_keep_the_request_are_allowed(
    question: str, tool_name: str, arguments: dict[str, Any]
) -> None:
    assert not plan_drops_requested_activity(question, tool_name, arguments)
