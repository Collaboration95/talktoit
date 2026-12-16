"""Partial workout totals say how many workouts they sum, on every local channel.

Synthetic workouts only. A total counts exactly the readings summed into it, so a
recorded zero counts and a missing, invalid or overflowing reading does not.
"""

from __future__ import annotations

import copy
import json
import math
from collections.abc import Iterator, Mapping, Sequence
from datetime import date, datetime, timedelta
from typing import Any, Literal
from unittest.mock import MagicMock

import duckdb
import pytest
from pydantic import ValidationError

from app.cli.render import render_response
from app.db.queries import get_comparison, get_period_summary, get_training_volume
from app.db.schema import SQL_CREATE_TABLES
from app.llm.answer_facts import narration_facts
from app.llm.cache_policy import hydrate_cached_response, reuse_for_plan, serialize_for_cache
from app.llm.local_presentation import present_local_response
from app.llm.orchestrator import ChatOrchestrator
from app.llm.provider_gateway import ProviderGateway
from app.llm.provider_projection import narration_projection
from app.models.chat import ChatResponse
from app.models.templates import ComparisonData, PeriodSummaryData
from tests.integration import test_cli_database_identity as cli_id

databases = cli_id.databases

DAY = date(2026, 5, 4)
LAST = date(2026, 4, 27)
DIST = "HKQuantityTypeIdentifierDistanceWalkingRunning"
ENERGY = "HKQuantityTypeIdentifierActiveEnergyBurned"

Stat = tuple[str, float, str | None]
Workout = tuple[str, float, str, list[Stat]]
RUN: Workout = ("Running", 30.0, "min", [(DIST, 5.0, "km"), (ENERGY, 900.0, "kJ")])
LIFT: Workout = ("TraditionalStrengthTraining", 50.0, "min", [(ENERGY, 600.0, "kJ")])


@pytest.fixture
def conn() -> Iterator[duckdb.DuckDBPyConnection]:
    connection = duckdb.connect(":memory:")
    connection.execute(SQL_CREATE_TABLES)
    yield connection
    connection.close()


def _add(conn: duckdb.DuckDBPyConnection, day: date, workouts: Sequence[Workout]) -> None:
    row = conn.execute("SELECT COALESCE(MAX(id), 0) + 1 FROM workouts").fetchone()
    assert row is not None
    for offset, (activity, duration, unit, stats) in enumerate(workouts):
        workout_id = row[0] + offset
        # 01:00 UTC stays on the same local day in Singapore.
        start = datetime.combine(day, datetime.min.time()) + timedelta(hours=1, minutes=offset)
        conn.execute(
            "INSERT INTO workouts VALUES (?, ?, ?, ?, 'Synthetic', NULL, NULL, ?, ?, ?)",
            [workout_id, activity, duration, unit, start, start, start],
        )
        for stat in stats:
            conn.execute(
                "INSERT INTO workout_statistics (workout_id, type, sum, unit) VALUES (?, ?, ?, ?)",
                [workout_id, *stat],
            )


def _counts(data: Mapping[str, Any], *keys: str) -> dict[str, tuple[object, ...]]:
    return {m["label"]: tuple(m.get(key) for key in keys) for m in data["metrics"]}


# One control per reading state: (activity, duration, duration unit, statistics).
CONTROLS: list[Workout] = [
    ("Running", 30.0, "min", [(DIST, 5.0, "km"), (ENERGY, 1000.0, "kJ")]),  # all valid
    ("Running", 0.0, "min", [(DIST, 0.0, "km"), (ENERGY, 0.0, "kJ")]),  # recorded zeros
    ("Running", 30.0, "min", []),  # no statistics
    ("Running", 30.0, "min", [(DIST, 2.0, "furlong"), (ENERGY, 100.0, "kcal")]),  # unknown unit
    # A valid statistic beside an unknown-unit sibling; unknown duration unit.
    (
        "Running",
        30.0,
        "fortnight",
        [(DIST, 2.0, "km"), (DIST, 1.0, "furlong"), (ENERGY, 500.0, "kJ")],
    ),
    ("Running", -5.0, "min", [(DIST, -1.0, "km"), (ENERGY, math.inf, "kJ")]),  # negative, inf
    # Finite readings past BIGINT micro-units, and NaN.
    ("Running", 2e11, "min", [(DIST, 1e14, "km"), (ENERGY, math.nan, "kJ")]),
    ("Running", 45.0, "min", [(DIST, 3.0, "km"), (ENERGY, 50.0, None)]),  # missing unit
]


def test_counts_are_exactly_the_readings_each_total_sums(conn: duckdb.DuckDBPyConnection) -> None:
    _add(conn, DAY, CONTROLS)
    data = get_period_summary(conn, DAY, DAY).model_dump(mode="json")

    # Totals keep their earlier exact values; each count is the number of summed readings.
    assert _counts(data, "value", "measured_sessions") == {
        "Workouts": (8.0, None),
        "Total Distance": (10.0, 4),
        "Total Duration": (135.0, 5),
        "Active Energy": (1918.4, 4),
    }
    # The dashboard still counts readings before the exact micro-unit cast, so the
    # overflowing duration and distance count there but are not summed here.
    measured = get_training_volume(conn, DAY, DAY).totals.measured
    assert (measured.duration_minutes, measured.distance_meters) == (6, 5)


@pytest.mark.parametrize(
    ("workouts", "values"),
    [
        pytest.param([RUN, RUN], [2.0, 10.0, 60.0, 1800.0], id="complete"),
        pytest.param(
            [("Running", 0.0, "min", [(DIST, 0.0, "km"), (ENERGY, 0.0, "kJ")])],
            [1.0, 0.0, 0.0, 0.0],
            id="measured-zero",
        ),
        pytest.param([LIFT, LIFT], [2.0, None, 100.0, 1200.0], id="missing-everywhere"),
        pytest.param([], [0.0, None, None, None], id="empty"),
    ],
)
def test_complete_zero_missing_and_empty_answers_keep_their_earlier_shape(
    conn: duckdb.DuckDBPyConnection, workouts: list[Workout], values: list[float | None]
) -> None:
    _add(conn, DAY, workouts)
    data = get_period_summary(conn, DAY, DAY).model_dump(mode="json")
    assert [m["value"] for m in data["metrics"]] == values
    assert all(set(m) == {"label", "value", "unit"} for m in data["metrics"])


def test_comparison_counts_both_sides_and_keeps_its_deltas(
    conn: duckdb.DuckDBPyConnection,
) -> None:
    _add(conn, DAY, [RUN, RUN, LIFT])
    _add(conn, LAST, [RUN, RUN])
    data = get_comparison(conn, DAY, DAY, LAST, LAST, "this", "last").model_dump(mode="json")
    keys = ("this_value", "last_value", "delta", "this_measured_sessions", "last_measured_sessions")
    # The complete prior side is counted too, so both sides can be qualified.
    assert _counts(data, *keys) == {
        "Sessions": (3.0, 2.0, 1.0, None, None),
        "Total Distance": (10.0, 10.0, 0.0, 2, 2),
        "Total Duration": (110.0, 60.0, 50.0, 3, 2),
        "Active Energy": (2400.0, 1800.0, 600.0, 3, 2),
    }


def test_comparison_without_partial_totals_is_unchanged(conn: duckdb.DuckDBPyConnection) -> None:
    _add(conn, DAY, [LIFT])
    _add(conn, LAST, [RUN])
    data = get_comparison(conn, DAY, DAY, LAST, LAST, "this", "last").model_dump(mode="json")
    distance = next(m for m in data["metrics"] if m["label"] == "Total Distance")
    # A missing endpoint still has no change, and no side is partial.
    assert (distance["this_value"], distance["last_value"], distance["delta"]) == (None, 5.0, None)
    assert not any("measured_sessions" in key for m in data["metrics"] for key in m)


SUMMARY: dict[str, Any] = {
    "title": "May 2026",
    "period_start": "2026-05-01",
    "period_end": "2026-05-31",
    "metrics": [
        {"label": "Workouts", "value": 16.0, "unit": "sessions"},
        {"label": "Total Distance", "value": 176.9, "unit": "km", "measured_sessions": 11},
        {"label": "Total Duration", "value": 886.0, "unit": "min", "measured_sessions": 16},
        {"label": "Active Energy", "value": 34810.0, "unit": "kJ", "measured_sessions": 16},
    ],
}


def _compared(
    label: str, unit: str, this: float, last: float, counts: tuple[int, int] | None = None
) -> dict[str, Any]:
    row: dict[str, Any] = {
        "label": label,
        "this_value": this,
        "last_value": last,
        "delta": this - last,
        "unit": unit,
        "direction": "up" if this > last else "flat",
    }
    if counts is not None:
        row |= {"this_measured_sessions": counts[0], "last_measured_sessions": counts[1]}
    return row


COMPARISON: dict[str, Any] = {
    "title": "All Activities: May vs April",
    "this_period_label": "May 2026",
    "last_period_label": "April 2026",
    "metrics": [
        _compared("Sessions", "sessions", 3.0, 2.0),
        _compared("Total Distance", "km", 10.0, 10.0, (2, 2)),
        _compared("Total Duration", "min", 110.0, 60.0, (3, 2)),
        _compared("Active Energy", "kJ", 2400.0, 1800.0, (3, 2)),
    ],
}


def _without_counts(payload: dict[str, Any]) -> dict[str, Any]:
    legacy = copy.deepcopy(payload)
    for metric in legacy["metrics"]:
        for key in ("measured_sessions", "this_measured_sessions", "last_measured_sessions"):
            metric.pop(key, None)
    return legacy


@pytest.mark.parametrize(
    ("mutate", "message"),
    [
        (lambda m: m[1].update(measured_sessions=True), "valid integer"),
        (lambda m: m[1].update(measured_sessions=11.0), "valid integer"),
        (lambda m: m[1].update(measured_sessions=-1), "greater than or equal"),
        (lambda m: m[1].update(measured_sessions=17), "must not exceed"),
        (lambda m: m[1].update(measured_sessions=0), "missing exactly when"),
        (lambda m: m[1].update(value=None), "missing exactly when"),
        (lambda m: m[2].pop("measured_sessions"), "every workout total"),
        (lambda m: m[0].update(measured_sessions=16), "one sessions row"),
        (lambda m: m[0].update(value=16.5), "whole sessions count"),
    ],
)
def test_summary_counts_are_validated(mutate: Any, message: str) -> None:
    payload = copy.deepcopy(SUMMARY)
    mutate(payload["metrics"])
    with pytest.raises(ValidationError, match=message):
        PeriodSummaryData.model_validate(payload)


@pytest.mark.parametrize(
    ("mutate", "message"),
    [
        (lambda m: m[1].pop("last_measured_sessions"), "need both periods"),
        (lambda m: m[1].update(last_measured_sessions=False), "valid integer"),
        (lambda m: m[1].update(this_measured_sessions=4), "must not exceed"),
        (lambda m: m[2].update(this_observed_days=1, this_requested_days=1), "workout totals"),
        (lambda m: m[2].update(this_requested_days=7), "workout totals"),
        (
            lambda m: m[1].update(last_value=None, last_measured_sessions=0, delta=10.0),
            "comparison delta",
        ),
        (lambda m: m[0].update(this_measured_sessions=3), "beside one sessions row"),
        (
            lambda m: (
                m[0].update(this_measured_sessions=3, last_measured_sessions=2),
                [m[3].pop(key) for key in ("this_measured_sessions", "last_measured_sessions")],
            ),
            "beside one sessions row",
        ),
    ],
)
def test_comparison_counts_are_validated(mutate: Any, message: str) -> None:
    payload = copy.deepcopy(COMPARISON)
    mutate(payload["metrics"])
    with pytest.raises(ValidationError, match=message):
        ComparisonData.model_validate(payload)


@pytest.mark.parametrize("payload", [SUMMARY, COMPARISON])
def test_counts_round_trip_and_legacy_answers_stay_unknown(payload: dict[str, Any]) -> None:
    template = "period_summary" if "period_start" in payload else "comparison"
    response = ChatResponse(template_id=template, data=payload, narrative="")
    assert ChatResponse.model_validate_json(response.model_dump_json()).data == response.data
    legacy = ChatResponse(template_id=template, data=_without_counts(payload), narrative="")
    assert "measured_sessions" not in legacy.model_dump_json()
    # Narration and provider facts never carry the counts.
    assert narration_facts(template, payload) == narration_facts(template, legacy.data)
    projection = narration_projection("q", f"get_{template}", payload, template_id=template)
    assert "measured" not in json.dumps(projection)


SUMMARY_ARGS = {"start_date": "2026-05-01", "end_date": "2026-05-31"}


def _summary_with(rows: Sequence[tuple[float | None, int]], sessions: float) -> dict[str, Any]:
    payload = copy.deepcopy(SUMMARY)
    payload["metrics"][0]["value"] = sessions
    for metric, (value, count) in zip(payload["metrics"][1:], rows, strict=True):
        metric |= {"value": value, "measured_sessions": count}
    return payload


def _summary_text(payload: dict[str, Any], **args: Any) -> str:
    _, text = present_local_response(
        "get_period_summary", SUMMARY_ARGS | args, "period_summary", payload, None
    )
    return text.removeprefix("1 May 2026 to 31 May 2026 · ")


@pytest.mark.parametrize(
    ("payload", "args", "expected"),
    [
        pytest.param(
            SUMMARY,
            {},
            "You recorded 16 workouts totaling 886 min. "
            "The 11 with distance data totaled 176.9 km.",
            id="observed-may",
        ),
        pytest.param(
            SUMMARY,
            {"distance_unit": "mi"},
            "You recorded 16 workouts totaling 886 min. "
            "The 11 with distance data totaled 109.9 mi (176.9 km).",
            id="observed-may-miles",
        ),
        pytest.param(
            _summary_with([(12.0, 4), (90.0, 3), (1000.0, 4)], 4.0),
            {},
            "You recorded 4 workouts totaling 12 km. The 3 with duration data totaled 90 min.",
            id="duration-only",
        ),
        pytest.param(
            _summary_with([(5.0, 1), (90.0, 3), (None, 0)], 4.0),
            {},
            "You recorded 4 workouts. 1 workout had distance data (5 km). "
            "The 3 with duration data totaled 90 min.",
            id="both-partial",
        ),
        pytest.param(
            _summary_with([(0.0, 1), (45.0, 1), (100.0, 3)], 3.0),
            {},
            "You recorded 3 workouts. 1 workout had distance data (0 km). "
            "1 workout had duration data (45 min).",
            id="singular-zero-and-duration",
        ),
        pytest.param(
            _summary_with([(5.0, 2), (None, 0), (100.0, 3)], 3.0),
            {},
            "You recorded 3 workouts. The 2 with distance data totaled 5 km. "
            "Duration is unavailable.",
            id="duration-missing",
        ),
        # Energy is not in the sentence, so only its row and field are qualified.
        pytest.param(
            _summary_with([(12.0, 4), (120.0, 4), (1000.0, 3)], 4.0),
            {},
            "You recorded 4 workouts totaling 12 km and 120 min.",
            id="energy-only",
        ),
        # Earlier answers have no counts: unknown stays unknown.
        pytest.param(
            _without_counts(SUMMARY),
            {},
            "You recorded 16 workouts totaling 176.9 km and 886 min.",
            id="legacy",
        ),
    ],
)
def test_summary_lead_states_only_what_was_measured(
    payload: dict[str, Any], args: dict[str, Any], expected: str
) -> None:
    assert _summary_text(payload, **args) == expected


def test_comparison_note_qualifies_both_sides_once() -> None:
    args = {
        "this_start": "2026-05-04",
        "this_end": "2026-05-04",
        "last_start": "2026-04-27",
        "last_end": "2026-04-27",
    }
    _, text = present_local_response("get_comparison", args, "comparison", COMPARISON, None)
    # Only distance is partial; the complete prior side is qualified beside it.
    assert text == (
        "You recorded 3 sessions (4 May 2026) and 2 sessions (27 Apr 2026). "
        "Distance was recorded for 2 of 3 and 2 of 2 workouts."
    )
    response = ChatResponse(template_id="comparison", data=COMPARISON, narrative=text)
    plan = {"tool_name": "get_comparison", "arguments": args}
    reused = reuse_for_plan(serialize_for_cache(response), plan, plan, None, provenance="cached")
    assert reused is not None and (reused.data, reused.narrative) == (response.data, text)
    rendered = render_response(response)
    # The table carries coverage, so the CLI hides the identical local sentence.
    assert "Distance was recorded" not in rendered
    assert rendered.count("(2/3 vs 2/2 workouts)") == 1
    assert "Note: Workouts = with data/total." in rendered


class _FakeProvider(ProviderGateway):
    """A real gateway with a synthetic completion: a fixed plan, then misleading prose."""

    def __init__(self, plan: dict[str, Any]) -> None:
        super().__init__(MagicMock(), mode="remote_planning_and_narration", provider="groq")
        self.plan = plan
        self.calls: list[tuple[str, str]] = []

    async def complete(
        self, stage: Literal["planning", "narration"], messages: Sequence[Mapping[str, Any]]
    ) -> str:
        self.calls.append((stage, str(messages[-1]["content"])))
        if stage == "planning":
            return json.dumps(self.plan)
        return "You covered 10 km across all 3 workouts."


@pytest.mark.parametrize("activity", [None, "Running"])
async def test_provider_plans_never_narrate_a_partial_total(
    conn: duckdb.DuckDBPyConnection, activity: str | None
) -> None:
    _add(conn, DAY, [RUN, RUN, LIFT])
    args: dict[str, Any] = {"start_date": "2026-05-04", "end_date": "2026-05-04"}
    if activity:
        args["activity_type"] = activity
    plan = {"tool_name": "get_period_summary", "arguments": args}
    provider = _FakeProvider(plan)
    remote = await ChatOrchestrator(None, conn, gateway=provider).answer(
        "How did training go?", local_plan_checked=True
    )
    local = await ChatOrchestrator(None, conn).answer("q", plan_override=plan)
    assert remote.metadata.provenance == "remote_planned"
    assert all("measured" not in content for _, content in provider.calls)
    if activity is None:
        # Partial: no narration call, and the same qualified local text as a local plan.
        assert [stage for stage, _ in provider.calls] == ["planning"]
        assert remote.narrative == local.narrative
        assert remote.narrative.endswith(
            "You recorded 3 workouts totaling 110 min. The 2 with distance data totaled 10 km."
        )
    else:
        # Complete answers keep optional narration unchanged.
        assert [stage for stage, _ in provider.calls] == ["planning", "narration"]
        assert remote.narrative == "You covered 10 km across all 3 workouts."
    assert remote.data == local.data


async def test_cached_and_cli_replays_keep_one_qualification(
    conn: duckdb.DuckDBPyConnection,
) -> None:
    _add(conn, DAY, [RUN, RUN, LIFT])
    plan = {
        "tool_name": "get_period_summary",
        "arguments": {"start_date": "2026-05-04", "end_date": "2026-05-04"},
    }
    fresh = await ChatOrchestrator(None, conn).answer("q", plan_override=plan)
    cached = hydrate_cached_response(serialize_for_cache(fresh))
    assert (cached.data, cached.narrative) == (fresh.data, fresh.narrative)
    # Canonical and semantic reuse rebuilds the partial sentence from cached typed data.
    reused = reuse_for_plan(serialize_for_cache(fresh), plan, plan, None, provenance="cached")
    assert reused is not None and (reused.data, reused.narrative) == (fresh.data, fresh.narrative)
    semantic = reuse_for_plan(
        serialize_for_cache(fresh), plan, plan, None, provenance="semantic_cached"
    )
    assert semantic is not None and (semantic.data, semantic.narrative) == (
        fresh.data,
        fresh.narrative,
    )
    rendered = render_response(cached, question="q")
    assert rendered == render_response(fresh, question="q")
    assert rendered.count("(2 of 3 workouts)") == 1
    assert "with distance data" not in rendered

    # A stored answer from before the counts replays as it was, with no coverage claim.
    legacy = ChatResponse(
        template_id="period_summary", data=_without_counts(fresh.data), narrative="Old text."
    )
    assert "workouts)" not in render_response(legacy)


@pytest.mark.parametrize(
    ("question", "sentence", "row_note"),
    [
        ("How many km did I run in May 2026?", "1 workout had distance data (5 km).", 1),
        # The shown miles sentence already qualifies distance, so its row does not repeat it.
        (
            "How many miles did I run in May 2026?",
            "1 workout had distance data (3.1 mi (5 km)).",
            0,
        ),
    ],
)
async def test_km_and_miles_answers_qualify_partial_runs_once_fresh_and_cached(
    conn: duckdb.DuckDBPyConnection, question: str, sentence: str, row_note: int
) -> None:
    _add(conn, DAY, [RUN, ("Running", 25.0, "min", [(ENERGY, 700.0, "kJ")])])
    orchestrator = ChatOrchestrator(None, conn)
    fresh = await orchestrator.answer(question)
    assert orchestrator.executed_plan is not None
    assert fresh.metadata.provenance == "deterministic_local"
    assert fresh.narrative.endswith(f"You recorded 2 workouts totaling 55 min. {sentence}")
    cached = hydrate_cached_response(serialize_for_cache(fresh))
    assert (cached.data, cached.narrative) == (fresh.data, fresh.narrative)
    reused = reuse_for_plan(
        serialize_for_cache(fresh),
        orchestrator.executed_plan,
        orchestrator.executed_plan,
        None,
        provenance="cached",
    )
    assert reused is not None and (reused.data, reused.narrative) == (fresh.data, fresh.narrative)
    rendered = render_response(cached, question=question)
    assert rendered == render_response(fresh, question=question)
    assert rendered.count("(1 of 2 workouts)") == row_note
    assert rendered.count("had distance data") == 1 - row_note


JUNE = "Show my training summary for June 2026"


@pytest.mark.parametrize("channel", ["http", "cli"])
async def test_sample_june_partial_summary_is_qualified_fresh_and_cached(
    databases: Any, monkeypatch: pytest.MonkeyPatch, channel: str
) -> None:
    *_, gateway = databases
    take = cli_id._instrument_answer_path(monkeypatch, gateway)
    # sample.xml's June has a run and a ride with distance, and strength without.
    fresh = await cli_id._ask_channel(channel, gateway, JUNE)
    assert fresh.metadata.provenance == "deterministic_local"
    assert fresh.narrative.endswith("The 2 with distance data totaled 53.5 km.")
    assert _counts(fresh.data, "measured_sessions")["Total Distance"] == (2,)
    again = await cli_id._ask_channel(channel, gateway, JUNE)
    assert again.metadata.provenance == "cached"
    assert (again.data, again.narrative) == (fresh.data, fresh.narrative)
    rendered = render_response(again, question=JUNE)
    assert rendered.count("(2 of 3 workouts)") == 1
    assert "with distance data" not in rendered
    take()
