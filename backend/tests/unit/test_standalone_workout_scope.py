"""Focused unit and in-memory integration tests for standalone workout scope."""

from __future__ import annotations

import io
import json
from collections.abc import Iterator, Mapping, Sequence
from contextlib import closing, redirect_stdout
from datetime import date, datetime
from typing import Any, Literal
from unittest.mock import AsyncMock, MagicMock

import duckdb
import pytest
from pydantic import ValidationError

from app.cli import chat as chat_cli
from app.cli.render import render_response
from app.db.data_profile import DataProfile
from app.db.schema import reset_schema
from app.llm.answer_facts import narration_facts, ranked_list_body
from app.llm.followups import FollowupContext, resolve_followup
from app.llm.local_presentation import present_local_response
from app.llm.orchestrator import ChatOrchestrator
from app.llm.provider_gateway import ProviderGateway, ProviderUnavailableError
from app.llm.provider_projection import NARRATION_PROJECTION_VERSION, narration_projection
from app.models.chat import ChatResponse
from app.models.templates import RankedListData
from app.presentation import format_date_span


class _RecordingGateway(ProviderGateway):
    def __init__(self, responses: Sequence[str | Exception]) -> None:
        super().__init__(MagicMock(), mode="remote_planning_and_narration", provider="groq")
        self._replies = iter(responses)
        self.calls: list[tuple[str, list[dict[str, Any]]]] = []

    async def complete(
        self, stage: Literal["planning", "narration"], messages: Sequence[Mapping[str, Any]]
    ) -> str:
        self.calls.append((stage, [dict(m) for m in messages]))
        reply = next(self._replies)
        if isinstance(reply, Exception):
            raise reply
        return reply


def _row(
    label: str,
    value: float,
    unit: str,
    *,
    rank: int = 1,
    sec: float | None = None,
    sec_unit: str | None = None,
) -> dict[str, Any]:
    item: dict[str, Any] = {"rank": rank, "label": label, "value": value, "unit": unit}
    if sec_unit is not None:
        item |= {"secondary_value": sec, "secondary_unit": sec_unit}
    return item


@pytest.fixture
def profile() -> DataProfile:
    return DataProfile(
        first_date=date(2026, 6, 1),
        latest_date=date(2026, 6, 10),
        workout_types=("Cycling", "Running", "Traditional Strength Training"),
        metrics=("Steps",),
    )


@pytest.fixture
def conn() -> Iterator[duckdb.DuckDBPyConnection]:
    with closing(duckdb.connect(":memory:")) as db:
        reset_schema(db)
        db.execute(
            """
            INSERT INTO workouts
                (id, activity_type, duration, duration_unit, source_name, start_date, end_date)
            VALUES
                (1, 'Running', 45.5, 'min', 'Watch', '2026-06-05 00:00:00', '2026-06-05 00:45:30'),
                (2, 'TraditionalStrengthTraining', 60.0, 'min', 'Watch',
                 '2026-06-06 01:00:00', '2026-06-06 02:00:00'),
                (3, 'Cycling', 120.0, 'min', 'Watch',
                 '2026-06-08 02:00:00', '2026-06-08 04:00:00');
            INSERT INTO workout_statistics (workout_id, type, sum, average, unit) VALUES
                (1, 'HKQuantityTypeIdentifierDistanceWalkingRunning', 8500.0, NULL, 'm'),
                (1, 'HKQuantityTypeIdentifierActiveEnergyBurned', 2200.0, NULL, 'kJ'),
                (1, 'HKQuantityTypeIdentifierHeartRate', NULL, 154.6, 'count/min'),
                (2, 'HKQuantityTypeIdentifierActiveEnergyBurned', 1100.0, NULL, 'kJ'),
                (2, 'HKQuantityTypeIdentifierHeartRate', NULL, 125.0, 'count/min'),
                (3, 'HKQuantityTypeIdentifierDistanceCycling', 45000.0, NULL, 'm'),
                (3, 'HKQuantityTypeIdentifierActiveEnergyBurned', 3600.0, NULL, 'kJ'),
                (3, 'HKQuantityTypeIdentifierHeartRate', NULL, 138.0, 'count/min');
            INSERT INTO records (id, type, source_name, unit, value, start_date, end_date) VALUES
                (1, 'HKQuantityTypeIdentifierStepCount', 'Watch', 'count', 8000,
                 '2026-06-05 01:00:00', '2026-06-05 02:00:00'),
                (2, 'HKQuantityTypeIdentifierStepCount', 'Watch', 'count', 9500,
                 '2026-06-08 01:00:00', '2026-06-08 02:00:00');
            """
        )
        yield db


def _offline_orch(conn: duckdb.DuckDBPyConnection) -> ChatOrchestrator:
    client = MagicMock()
    client.chat.completions.create = AsyncMock(side_effect=AssertionError("No model calls"))
    return ChatOrchestrator(client=client, conn=conn)


@pytest.mark.parametrize(
    ("start", "end", "expected"),
    [
        (date(2026, 6, 6), date(2026, 6, 8), "6 Jun 2026 to 8 Jun 2026"),
        ("2026-06-06", "2026-06-06", "6 Jun 2026"),
        ("2026-06-06", None, "From 6 Jun 2026"),
        (None, "2026-06-08", "Through 8 Jun 2026"),
        (None, None, ""),
        ("2026-06-08", "2026-06-06", ""),
        ("2026-06-06", "not-a-date", ""),
        ("not-a-date", "2026-06-08", ""),
        ("2026-06-06", "", ""),
        (datetime(2026, 6, 6, 0, 0), None, ""),
        ("2026-06-06", 123, ""),
    ],
)
def test_format_date_span_bounds_and_malformed(start: object, end: object, expected: str) -> None:
    assert format_date_span(start, end) == expected


def test_ranked_list_data_period_bounds_validation_and_omission() -> None:
    row = _row("Cycling — 2026-06-08", 120.0, "min")
    for extra, present in (
        ({}, ()),
        ({"period_start": "2026-06-06"}, ("period_start",)),
        ({"period_end": "2026-06-08"}, ("period_end",)),
        (
            {"period_start": "2026-06-06", "period_end": "2026-06-08"},
            ("period_start", "period_end"),
        ),
    ):
        resp = ChatResponse(
            template_id="ranked_list",
            data={"title": "Rides by duration", "rows": [row], **extra},
            narrative="",
        )
        for key in ("period_start", "period_end"):
            assert (key in resp.data) is (key in present)
        assert ChatResponse.model_validate_json(resp.model_dump_json()) == resp

    for bad in (
        {"period_start": "2026-06-08", "period_end": "2026-06-06"},
        {"period_start": "0001-01-01"},
        {"period_end": "9999-12-31"},
        {"period_start": "2026-6-6"},
        {"period_start": "2026-06-06T00:00:00"},
        {"period_start": "2026-02-29"},
        {"period_start": "2026-06-0\u0661"},
        {"period_start": "2026-06-06\n"},
        {"period_start": datetime(2026, 6, 6, 0, 0)},
        {"period_start": 1780704000},
        {"period_end": True},
        {"period_end": ""},
    ):
        with pytest.raises(ValidationError):
            RankedListData.model_validate({"title": "Rides by duration", "rows": [row], **bad})


@pytest.mark.parametrize(
    ("rows", "expected"),
    [
        (
            [_row("Cycling — 2026-06-08", 120.0, "min", sec=45.0, sec_unit="km")],
            "The ride on 8 Jun 2026 lasted 120 min and covered 45 km.",
        ),
        (
            [
                _row(
                    "Traditional Strength Training — 2026-06-06",
                    60.0,
                    "min",
                    sec=None,
                    sec_unit="km",
                )
            ],
            "Traditional Strength Training on 6 Jun 2026 lasted 60 min.",
        ),
        (
            [_row("Running — 2026-06-05", 0.0, "min", sec=0.0, sec_unit="km")],
            "The run on 5 Jun 2026 lasted 0 min and covered 0 km.",
        ),
        (
            [_row("Running — 2026-06-08", 15.26, "km", sec=82.4, sec_unit="min")],
            "The run on 8 Jun 2026 covered 15.3 km in 82 min.",
        ),
        (
            [_row("Running — 2026-06-08", 155.0, "bpm", sec=45.0, sec_unit="min")],
            "The run on 8 Jun 2026 averaged 155 bpm over 45 min.",
        ),
        (
            [_row("Cycling — 2026-06-08", 3600.0, "kJ", sec=120.0, sec_unit="min")],
            "The ride on 8 Jun 2026 recorded 3,600 kJ in 120 min.",
        ),
        (
            [
                _row("Running — 2026-06-08", 15.26, "km", sec=82.4, sec_unit="min"),
                _row("Running — 2026-06-05", 10.4, "km", rank=2),
            ],
            "The run on 8 Jun 2026 led at 15.3 km (82 min).",
        ),
        (
            [
                _row("Cycling — 2026-06-08", 45.0, "min", sec=20.0, sec_unit="km"),
                _row("Cycling — 2026-06-06", 45.0, "min", rank=2),
            ],
            "Top results tied at 45 min, including the ride on 8 Jun 2026 (20 km).",
        ),
        (
            [
                _row("Cycling — 2026-06-08", 45.4, "min"),
                _row("Cycling — 2026-06-06", 44.6, "min", rank=2),
            ],
            "Multiple results rounded to 45 min, led by the ride on 8 Jun 2026.",
        ),
        (
            [
                _row("Cycling — 2026-06-08", 45.0, "min"),
                _row("Cycling — 2026-06-06", 45.0 - 1e-10, "min", rank=2),
            ],
            "Multiple results rounded to 45 min, led by the ride on 8 Jun 2026.",
        ),
        (
            [
                _row("Running — 2026-06-08", 155.0, "bpm", sec=45.0, sec_unit="min"),
                _row("Running — 2026-06-05", 155.0, "bpm", rank=2),
            ],
            "Multiple results matched 155 bpm, starting with the run on 8 Jun 2026 (45 min).",
        ),
        (
            [_row("Running — 2026-06-05", 8.5, "km", rank=2)],
            "The run on 5 Jun 2026 ranked #2 at 8.5 km.",
        ),
    ],
)
def test_ranked_list_body_phrasing_and_ties(rows: list[dict[str, Any]], expected: str) -> None:
    assert ranked_list_body({"title": "Rides by duration", "rows": rows}) == expected


async def test_followups_and_activity_scope_wording(
    conn: duckdb.DuckDBPyConnection, profile: DataProfile
) -> None:
    orch = _offline_orch(conn)

    ranked_parent = FollowupContext(
        "ds_1",
        "get_top_workouts",
        {
            "activity_type": "Running",
            "metric": "duration",
            "n": 2,
            "start_date": "2026-06-05",
            "end_date": "2026-06-08",
        },
    )
    ranked = await orch.answer(
        "Only rides",
        plan_override=resolve_followup("Only rides", [ranked_parent], "ds_1"),
        data_profile=profile,
    )
    assert ranked.data["title"] == "Rides by duration"
    assert (ranked.data["period_start"], ranked.data["period_end"]) == ("2026-06-05", "2026-06-08")
    assert ranked.narrative == (
        "Rides by duration · 5 Jun 2026 to 8 Jun 2026 · "
        "The ride on 8 Jun 2026 lasted 120 min and covered 45 km."
    )

    strength = await orch.answer(
        "Top strength",
        plan_override={
            "tool_name": "get_top_workouts",
            "arguments": {
                "activity_type": "gym",
                "metric": "duration",
                "n": 3,
                "start_date": "2026-06-06",
            },
        },
        data_profile=profile,
    )
    assert strength.data["title"] == "Traditional Strength Training by duration"
    assert strength.narrative == (
        "Traditional Strength Training by duration · From 6 Jun 2026 · "
        "Traditional Strength Training on 6 Jun 2026 lasted 60 min."
    )

    alias_bike = await orch.answer(
        "Top bike",
        plan_override={
            "tool_name": "get_top_workouts",
            "arguments": {"activity_type": "bike", "metric": "energy", "n": 2},
        },
        data_profile=profile,
    )
    assert alias_bike.data["title"] == "Rides by energy"
    assert "period_start" not in alias_bike.data and "period_end" not in alias_bike.data
    assert alias_bike.narrative == (
        "Rides by energy · The ride on 8 Jun 2026 recorded 3,600 kJ in 120 min."
    )

    summary_parent = FollowupContext(
        "ds_1", "get_period_summary", {"start_date": "2026-06-06", "end_date": "2026-06-08"}
    )
    rides_sum = await orch.answer(
        "Only rides",
        plan_override=resolve_followup("Only rides", [summary_parent], "ds_1"),
        data_profile=profile,
    )
    assert rides_sum.data["title"] == "Cycling summary"
    assert rides_sum.narrative == (
        "6 Jun 2026 to 8 Jun 2026 · Cycling · You recorded 1 workout totaling 45 km and 120 min."
    )
    runs_zero = await orch.answer(
        "Only runs",
        plan_override=resolve_followup("Only runs", [summary_parent], "ds_1"),
        data_profile=profile,
    )
    assert runs_zero.data["title"] == "Running summary"
    assert runs_zero.narrative == (
        "6 Jun 2026 to 8 Jun 2026 · Running · No workouts were recorded for the requested period. "
        "Try a wider date range or another workout type."
    )

    cmp_parent = FollowupContext(
        "ds_1",
        "get_comparison",
        {
            "this_start": "2026-06-08",
            "this_end": "2026-06-10",
            "last_start": "2026-06-01",
            "last_end": "2026-06-07",
            "this_label": "8 Jun 2026 to 10 Jun 2026",
            "last_label": "1 Jun 2026 to 7 Jun 2026",
        },
    )
    cmp_rides = await orch.answer(
        "Only rides",
        plan_override=resolve_followup("Only rides", [cmp_parent], "ds_1"),
        data_profile=profile,
    )
    assert cmp_rides.data["title"] == (
        "Cycling: 8 Jun 2026 to 10 Jun 2026 vs 1 Jun 2026 to 7 Jun 2026"
    )
    assert cmp_rides.narrative == (
        "Cycling · You recorded 1 session (8 Jun 2026 to 10 Jun 2026) "
        "and 0 sessions (1 Jun 2026 to 7 Jun 2026)."
    )

    metric_cmp = await orch.answer(
        "Compare steps from 2026-06-08 to 2026-06-10 vs 2026-06-01 to 2026-06-07",
        data_profile=profile,
    )
    assert metric_cmp.data["title"] == "Measured metric comparison"
    assert " · " not in metric_cmp.narrative


@pytest.mark.parametrize(
    ("args", "expected_title", "expected_prefix"),
    [
        (
            {"start_date": "2026-06-05", "end_date": "2026-06-08"},
            "5 Jun 2026 to 8 Jun 2026",
            "5 Jun 2026 to 8 Jun 2026 · You recorded 3 workouts",
        ),
        (
            {"start_date": "2026-06-01", "end_date": "2026-06-30"},
            "June 2026",
            "1 Jun 2026 to 30 Jun 2026 · You recorded 3 workouts",
        ),
        (
            {"start_date": "2026-06-08", "end_date": "2026-06-08"},
            "8 Jun 2026",
            "8 Jun 2026 · You recorded 1 workout",
        ),
        (
            {"start_date": "2026-06-05", "end_date": "2026-06-08", "title": "Base Block"},
            "Base Block",
            "5 Jun 2026 to 8 Jun 2026 · You recorded 3 workouts",
        ),
        # Genuine custom title ending in "summary" must not guess an activity filter.
        (
            {"start_date": "2026-06-05", "end_date": "2026-06-08", "title": "Spring summary"},
            "Spring summary",
            "5 Jun 2026 to 8 Jun 2026 · You recorded 3 workouts",
        ),
        (
            {
                "start_date": "2026-06-05",
                "end_date": "2026-06-08",
                "title": "https://evil.test/HKWorkoutActivityTypeCycling",
            },
            "5 Jun 2026 to 8 Jun 2026",
            "5 Jun 2026 to 8 Jun 2026 · You recorded 3 workouts",
        ),
        (
            {
                "start_date": "2026-06-05",
                "end_date": "2026-06-08",
                "title": "HKWorkoutActivityTypeRunning",
            },
            "5 Jun 2026 to 8 Jun 2026",
            "5 Jun 2026 to 8 Jun 2026 · You recorded 3 workouts",
        ),
        (
            {
                "start_date": "2026-06-05",
                "end_date": "2026-06-08",
                "title": "HKQuantityTypeIdentifierHeartRate",
            },
            "5 Jun 2026 to 8 Jun 2026",
            "5 Jun 2026 to 8 Jun 2026 · You recorded 3 workouts",
        ),
        (
            {
                "start_date": "2026-06-05",
                "end_date": "2026-06-08",
                "title": "com.apple.health.export",
            },
            "5 Jun 2026 to 8 Jun 2026",
            "5 Jun 2026 to 8 Jun 2026 · You recorded 3 workouts",
        ),
        (
            {
                "start_date": "2026-06-05",
                "end_date": "2026-06-08",
                "activity_type": "HKWorkoutActivityTypeRunning",
            },
            "Running summary",
            "5 Jun 2026 to 8 Jun 2026 · Running · You recorded 1 workout",
        ),
    ],
)
async def test_period_summary_titles_and_custom_preservation(
    conn: duckdb.DuckDBPyConnection,
    profile: DataProfile,
    args: dict[str, Any],
    expected_title: str,
    expected_prefix: str,
) -> None:
    res = await _offline_orch(conn).answer(
        "Summary",
        plan_override={"tool_name": "get_period_summary", "arguments": args},
        data_profile=profile,
    )
    assert res.data["title"] == expected_title
    assert res.narrative.startswith(expected_prefix)
    for forbidden in (
        "evil.test",
        "HKWorkoutActivityType",
        "HKQuantityTypeIdentifier",
        "com.apple.",
    ):
        assert forbidden not in res.data["title"]
        assert forbidden not in res.narrative
    assert "Spring · " not in res.narrative


def test_filtered_summary_missing_narrative(profile: DataProfile) -> None:
    presented, narrative = present_local_response(
        "get_period_summary",
        {"start_date": "2026-06-05", "end_date": "2026-06-08", "activity_type": "Cycling"},
        "period_summary",
        {
            "title": "June 2026",
            "period_start": "2026-06-05",
            "period_end": "2026-06-08",
            "metrics": [],
        },
        profile,
    )
    assert presented["title"] == "Cycling summary"
    assert narrative == (
        "5 Jun 2026 to 8 Jun 2026 · Cycling · "
        "The workout count is unavailable for this period. Try a wider date range."
    )
    hk_presented, hk_narrative = present_local_response(
        "get_period_summary",
        {
            "start_date": "2026-06-05",
            "end_date": "2026-06-08",
            "activity_type": "HKWorkoutActivityTypeRunning",
        },
        "period_summary",
        {
            "title": "June 2026",
            "period_start": "2026-06-05",
            "period_end": "2026-06-08",
            "metrics": [],
        },
        None,
    )
    assert hk_presented["title"] == "Running summary"
    assert hk_narrative.startswith("5 Jun 2026 to 8 Jun 2026 · Running · ")


async def test_untrusted_and_unknown_activities_stay_safe_across_templates(
    conn: duckdb.DuckDBPyConnection, profile: DataProfile
) -> None:
    orch = _offline_orch(conn)

    scoped = await orch.answer(
        "Only rides",
        plan_override={
            "tool_name": "get_top_workouts",
            "arguments": {
                "activity_type": "Cycling",
                "metric": "avg_hr",
                "n": 3,
                "start_date": "2026-06-05",
                "end_date": "2026-06-07",
            },
        },
        data_profile=profile,
    )
    assert scoped.template_id == "fallback" and scoped.data["reason"] == "no_matching_data"
    assert scoped.data["text"] == (
        "No matching cycling workouts with average heart rate data were found "
        "from 5 Jun 2026 to 7 Jun 2026. "
        "Try a wider date range or another metric or workout type."
    )

    for raw_act in (
        "https://evil.test/HKWorkoutActivityTypeSecret",
        "HKWorkoutActivityTypeX",
        "rides",
    ):
        fb = await orch.answer(
            "Top strange",
            plan_override={
                "tool_name": "get_top_workouts",
                "arguments": {
                    "activity_type": raw_act,
                    "metric": "distance",
                    "n": 3,
                    "start_date": "2026-06-05",
                },
            },
            data_profile=profile,
        )
        text = fb.data["text"] or ""
        assert fb.template_id == "fallback" and "from 5 Jun 2026" in text
        assert "evil.test" not in text and "HKWorkoutActivityType" not in text
        assert "cycling" not in text.casefold()

    bad = "https://evil.test/HKWorkoutActivityTypeSecret"
    bad_sum = await orch.answer(
        "Bad summary",
        plan_override={
            "tool_name": "get_period_summary",
            "arguments": {
                "start_date": "2026-06-05",
                "end_date": "2026-06-08",
                "activity_type": bad,
            },
        },
        data_profile=profile,
    )
    assert bad_sum.data["title"] == "Filtered workouts summary"
    assert bad_sum.narrative.startswith("5 Jun 2026 to 8 Jun 2026 · Filtered workouts · ")
    assert "evil.test" not in bad_sum.narrative and "HKWorkoutActivityType" not in bad_sum.narrative

    bad_cmp = await orch.answer(
        "Bad comparison",
        plan_override={
            "tool_name": "get_comparison",
            "arguments": {
                "this_start": "2026-06-08",
                "this_end": "2026-06-08",
                "last_start": "2026-06-05",
                "last_end": "2026-06-05",
                "this_label": "Jun 8",
                "last_label": "Jun 5",
                "activity_type": bad,
            },
        },
        data_profile=profile,
    )
    assert bad_cmp.data["title"] == "Filtered workouts: 8 Jun 2026 vs 5 Jun 2026"
    assert bad_cmp.narrative.startswith("Filtered workouts · ")
    assert "All Activities" not in bad_cmp.data["title"] and "evil.test" not in bad_cmp.narrative


async def test_provider_projection_unchanged_and_local_presentation_applied_after(
    conn: duckdb.DuckDBPyConnection, profile: DataProfile
) -> None:
    ranked_plan = json.dumps(
        {
            "tool_name": "get_top_workouts",
            "arguments": {
                "activity_type": "Cycling",
                "metric": "duration",
                "n": 3,
                "start_date": "2026-06-05",
                "end_date": "2026-06-08",
            },
        }
    )
    gw = _RecordingGateway([ranked_plan, ProviderUnavailableError("offline")])
    res = await ChatOrchestrator(MagicMock(), conn, gateway=gw).answer(
        "Which cycling sessions stood out?", data_profile=profile, local_plan_checked=True
    )
    assert [stage for stage, _ in gw.calls] == ["planning", "narration"]
    narration_payload = json.loads(gw.calls[1][1][-1]["content"].split("\n", 1)[1])
    assert narration_payload == {
        "projection_version": NARRATION_PROJECTION_VERSION,
        "question": "Which cycling sessions stood out?",
        "tool_name": "get_top_workouts",
        "facts": {
            "title": "Top 3 Cycling by Duration",
            "rows": [_row("Cycling — 2026-06-08", 120, "min", sec=45.0, sec_unit="km")],
        },
    }
    assert res.data["title"] == "Rides by duration"
    assert (res.data["period_start"], res.data["period_end"]) == ("2026-06-05", "2026-06-08")
    assert res.narrative == (
        "Rides by duration · 5 Jun 2026 to 8 Jun 2026 · "
        "The ride on 8 Jun 2026 lasted 120 min and covered 45 km."
    )
    # Presentation-only fields (period_start/period_end, local title) add no narration keys.
    assert set(narration_facts("ranked_list", res.data)) == {"title", "rows"}
    projected = narration_projection("q", "get_top_workouts", res.data, template_id="ranked_list")
    projected_facts = projected["facts"]
    assert isinstance(projected_facts, dict) and set(projected_facts) == {"title", "rows"}

    cmp_plan = json.dumps(
        {
            "tool_name": "get_comparison",
            "arguments": {
                "this_start": "2026-06-08",
                "this_end": "2026-06-08",
                "last_start": "2026-06-05",
                "last_end": "2026-06-05",
                "this_label": "Jun 8",
                "last_label": "Jun 5",
                "activity_type": "Cycling",
            },
        }
    )
    gw_cmp = _RecordingGateway([cmp_plan, ProviderUnavailableError("offline")])
    cmp_res = await ChatOrchestrator(MagicMock(), conn, gateway=gw_cmp).answer(
        "Compare my rides across those two days", data_profile=profile, local_plan_checked=True
    )
    cmp_proj = json.loads(gw_cmp.calls[1][1][-1]["content"].split("\n", 1)[1])
    assert cmp_proj["facts"]["title"] == "Cycling: Jun 8 vs Jun 5"
    assert cmp_res.data["title"] == "Cycling: 8 Jun 2026 vs 5 Jun 2026"
    assert cmp_res.narrative == (
        "Cycling · You recorded 1 session (8 Jun 2026) and 0 sessions (5 Jun 2026)."
    )


def test_cli_render_deduplication_legacy_payloads_and_json_roundtrip() -> None:
    ranked = ChatResponse(
        template_id="ranked_list",
        data={
            "title": "Rides by duration",
            "period_start": "2026-06-05",
            "period_end": "2026-06-08",
            "rows": [_row("Cycling — 2026-06-08", 120.0, "min", sec=45.0, sec_unit="km")],
        },
        narrative=(
            "Rides by duration · 5 Jun 2026 to 8 Jun 2026 · "
            "The ride on 8 Jun 2026 lasted 120 min and covered 45 km."
        ),
    )
    plain = render_response(ranked, question="Only rides")
    assert "Rides by duration (5 Jun 2026 to 8 Jun 2026)" in plain
    assert plain.count("Rides by duration") == 1 and "lasted 120 min" not in plain

    custom = ChatResponse(
        template_id="ranked_list",
        data=ranked.data,
        narrative="Rides by duration · 5 Jun 2026 to 8 Jun 2026 · Your longest loop led the week.",
    )
    custom_plain = render_response(custom)
    assert "Your longest loop led the week." in custom_plain
    assert custom_plain.count("Rides by duration") == 1
    assert custom_plain.count("5 Jun 2026 to 8 Jun 2026") == 1

    old_ranked = ChatResponse(
        template_id="ranked_list",
        data={
            "title": "Top 3 Running by Distance",
            "rows": [_row("Running — 2026-06-05", 8.5, "km")],
        },
        narrative="At 8.5 km, Running on 5 Jun 2026 ranked first.",
    )
    old_plain = render_response(old_ranked)
    assert "Running ranked by distance" in old_plain and "ranked first" not in old_plain

    summary_zero = ChatResponse(
        template_id="period_summary",
        data={
            "title": "Cycling summary",
            "period_start": "2026-06-05",
            "period_end": "2026-06-07",
            "metrics": [{"label": "Workouts", "value": 0.0, "unit": "sessions"}],
        },
        narrative=(
            "5 Jun 2026 to 7 Jun 2026 · Cycling · No workouts were recorded for the requested "
            "period. Try a wider date range or another workout type."
        ),
    )
    zero_plain = render_response(summary_zero)
    assert zero_plain.count("5 Jun 2026 to 7 Jun 2026") == 1 and zero_plain.count("Cycling") == 1
    assert "No workouts were recorded" in zero_plain

    cmp_resp = ChatResponse(
        template_id="comparison",
        data={
            "title": "Cycling: 8 Jun 2026 to 10 Jun 2026 vs 1 Jun 2026 to 7 Jun 2026",
            "this_period_label": "8 Jun 2026 to 10 Jun 2026",
            "last_period_label": "1 Jun 2026 to 7 Jun 2026",
            "metrics": [
                {
                    "label": "Sessions",
                    "this_value": 1.0,
                    "last_value": 0.0,
                    "delta": 1.0,
                    "unit": "sessions",
                    "direction": "up",
                }
            ],
        },
        narrative=(
            "Cycling · You recorded 1 session (8 Jun 2026 to 10 Jun 2026) "
            "and 0 sessions (1 Jun 2026 to 7 Jun 2026)."
        ),
    )
    cmp_plain = render_response(cmp_resp)
    assert "Cycling: 8 Jun 2026 to 10 Jun 2026 vs 1 Jun 2026 to 7 Jun 2026" in cmp_plain
    assert "You recorded 1 session" not in cmp_plain

    for resp, has_bounds in ((ranked, True), (old_ranked, False)):
        buf = io.StringIO()
        with redirect_stdout(buf):
            chat_cli._print_response(resp, True, "Q")
        parsed = json.loads(buf.getvalue())
        assert ("period_start" in parsed["data"]) is has_bounds
        assert ("period_end" in parsed["data"]) is has_bounds
