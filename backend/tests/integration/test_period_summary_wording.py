"""Synthetic period summaries preserve absent measurements and measured zero."""

from datetime import date
from unittest.mock import AsyncMock, MagicMock

import duckdb
import pytest

from app.db.data_profile import DataProfile
from app.db.schema import SQL_CREATE_TABLES
from app.llm.answer_facts import deterministic_narrative, narration_facts
from app.llm.orchestrator import ChatOrchestrator
from app.models.chat import ChatResponse


@pytest.mark.parametrize(
    ("workouts", "duration", "distance", "expected"),
    [
        (0, None, None, "No workouts were recorded for the requested period."),
        (1, 0.0, 0.0, "You recorded 1 workout totaling 0 km and 0 min."),
        (1, None, None, "You recorded 1 workout. Distance and duration are unavailable."),
        (1, 0.0, None, "You recorded 1 workout totaling 0 min. Distance is unavailable."),
        (1, None, 0.0, "You recorded 1 workout totaling 0 km. Duration is unavailable."),
    ],
)
async def test_period_summary_wording(workouts, duration, distance, expected):
    with duckdb.connect(":memory:") as conn:
        conn.execute(SQL_CREATE_TABLES)
        if workouts:
            conn.execute(
                "INSERT INTO workouts VALUES "
                "(1, 'Running', ?, 'min', 'Synthetic', NULL, NULL, "
                "'2026-06-10 00:00:00', '2026-06-10 00:00:00', '2026-06-10 00:00:00')",
                [duration],
            )
            if distance is not None:
                conn.execute(
                    "INSERT INTO workout_statistics (workout_id, type, sum, unit) "
                    "VALUES (1, 'HKQuantityTypeIdentifierDistanceWalkingRunning', ?, 'm')",
                    [distance],
                )
        client = MagicMock()
        client.chat.completions.create = AsyncMock(side_effect=AssertionError("No model calls"))
        response = await ChatOrchestrator(client=client, conn=conn).answer(
            "Show running volume this week",
            data_profile=DataProfile(
                first_date=date(2026, 6, 1),
                latest_date=date(2026, 6, 10),
                workout_types=("Running",),
                metrics=(),
            ),
        )

    assert response.template_id == "period_summary"
    assert response.metadata.provenance == "deterministic_local"
    assert response.data["period_start"] == "2026-06-08"
    assert response.data["period_end"] == "2026-06-10"
    values = {item["label"]: item["value"] for item in response.data["metrics"]}
    assert values["Workouts"] == workouts
    assert values["Total Duration"] == duration
    assert values["Total Distance"] == distance
    assert expected in response.narrative
    assert "None" not in response.narrative
    if workouts:
        assert "No workouts" not in response.narrative
    else:
        assert "Try a wider date range" in response.narrative
    assert ChatResponse.model_validate_json(response.model_dump_json()) == response
    client.chat.completions.create.assert_not_awaited()


@pytest.mark.parametrize(
    "metrics",
    [
        [],
        [{"label": "Workouts", "value": None, "unit": "sessions"}],
        [{"label": "Total Distance", "value": 2.0, "unit": "km"}],
    ],
)
def test_missing_summary_does_not_claim_no_workouts(metrics):
    facts = narration_facts("period_summary", {"title": "Training summary", "metrics": metrics})
    narrative = deterministic_narrative("period_summary", facts)
    assert "No workouts" not in narrative
    assert "None" not in narrative
    assert "workout count is unavailable" in narrative


def test_period_summary_uses_measured_totals_without_repeating_a_date_or_mixing_units():
    facts = narration_facts(
        "period_summary",
        {
            "title": "5 Jun 2026",
            "metrics": [
                {"label": "Total Duration", "value": 105.5, "unit": "min"},
                {"label": "Workouts", "value": 2, "unit": "sessions"},
                {"label": "Active Energy", "value": 1200, "unit": "kJ"},
                {"label": "Total Distance", "value": 8.54, "unit": "km"},
            ],
        },
    )
    assert deterministic_narrative("period_summary", facts) == (
        "You recorded 2 workouts totaling 8.5 km and 106 min."
    )
