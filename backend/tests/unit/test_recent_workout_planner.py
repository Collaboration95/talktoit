"""Unit tests for deterministic local chronological workout planning and dispatch."""

from __future__ import annotations

import json
from contextlib import closing
from datetime import date
from typing import Any
from unittest.mock import AsyncMock, MagicMock

import duckdb
import pytest

from app.db.data_profile import DataProfile
from app.db.schema import reset_schema
from app.llm import tools
from app.llm.answer_facts import narration_facts, recent_workouts_narrative
from app.llm.local_planner import plan_local_question
from app.llm.orchestrator import ChatOrchestrator
from app.llm.provider_gateway import ProviderGateway
from app.llm.provider_projection import narration_projection

_TOOL, _STR = "get_recent_workouts", "TraditionalStrengthTraining"
_MO, _MAY = ("2026-06-01", "2026-06-17"), ("2026-05-01", "2026-05-31")
_D30, _WK = ("2026-05-19", "2026-06-17"), ("2026-06-08", "2026-06-14")
_D1 = ("2026-06-17", "2026-06-17")


def _profile(latest: date | None = date(2026, 6, 17)) -> DataProfile:
    types = ("Running", "Cycling", "Traditional Strength Training")
    first = date(2025, 12, 17) if latest else None
    return DataProfile(first, latest, types, ("Resting HR", "Steps", "Sleep"))


def _plan(tool: str, span: tuple[str, str] | None = None, **args: Any) -> dict[str, Any]:
    if span is not None:
        args["start_date"], args["end_date"] = span
    return {"tool_name": tool, "arguments": args}


def _recent(
    n: int = 5, act: str | None = None, span: tuple[str, str] | None = None
) -> dict[str, Any]:
    return _plan(_TOOL, span, n=n, **({"activity_type": act} if act else {}))


def _clarify(q: str, prof: DataProfile | None = None, needle: str = "") -> None:
    plan = plan_local_question(q, prof or _profile())
    assert plan is not None and plan["tool_name"] == "get_fallback_answer"
    assert plan["arguments"]["reason"] == "clarification_needed"
    assert needle in plan["arguments"]["text"]


def _synthetic_db() -> duckdb.DuckDBPyConnection:
    conn = duckdb.connect(":memory:")
    reset_schema(conn)
    rows = [
        (101, "Running", 35.0, "min", "Synthetic Watch", "2026-06-17 01:00:00"),
        (102, "Cycling", 50.0, "min", "Synthetic Watch", "2026-06-15 01:00:00"),
        (103, _STR, 45.0, "min", "Synthetic Watch", "2026-06-10 01:00:00"),
        (104, "Running", 40.0, "min", "Synthetic Watch", "2026-05-25 01:00:00"),
    ]
    sql = (
        "INSERT INTO workouts (id, activity_type, duration, duration_unit, source_name, "
        "start_date, end_date) VALUES (?, ?, ?, ?, ?, ?, ?)"
    )
    conn.executemany(sql, [(*r, r[5]) for r in rows])
    return conn


@pytest.mark.parametrize(
    ("q", "expected"),
    [
        ("Show my last 5 workouts", _recent(5)),
        ("Show my most recent workouts", _recent(5)),
        ("Show my last five runs", _recent(5, "Running")),
        ("Show my recent gym sessions", _recent(5, _STR)),
        ("Show my last 1 workout", _recent(1)),
        ("Show my last 1 workouts", _recent(1)),
        ("List my 1 most recent ride", _recent(1, "Cycling")),
        ("Show my last 20 workouts", _recent(20)),
        ("List the 10 most recent strength training sessions", _recent(10, _STR)),
        ("Could you please list my 4 latest bike rides?", _recent(4, "Cycling")),
        ("What were my last 2 running sessions?", _recent(2, "Running")),
        ("List my 3 most recent rides this month", _recent(3, "Cycling", _MO)),
        ("Show my last 5 runs in the last 30 days", _recent(5, "Running", _D30)),
        ("Show my last 5 runs from 2026-06-01 to 2026-06-17", _recent(5, "Running", _MO)),
        ("Show my last 5 runs in May 2026", _recent(5, "Running", _MAY)),
        ("Show my last 5 workouts last week", _recent(5, span=_WK)),
        ("Show my last 5 workouts over the last 1 day", _recent(5, span=_D1)),
    ],
)
def test_planner_recognizes_chronological_lists(q: str, expected: dict[str, Any]) -> None:
    assert plan_local_question(q, _profile()) == expected


def test_word_counts_and_date_anchors_with_and_without_data() -> None:
    for idx, w in enumerate("one two three four five six seven eight nine ten".split(), 1):
        noun = "workout" if idx == 1 else "workouts"
        assert plan_local_question(f"Show my last {w} {noun}", _profile()) == _recent(idx)
    p21, empty = _profile(date(2021, 3, 12)), _profile(None)
    exp21 = _recent(3, "Cycling", ("2021-03-01", "2021-03-12"))
    assert plan_local_question("List my 3 most recent rides this month", p21) == exp21
    assert plan_local_question("Show my last 5 workouts", empty) == _recent(5)
    q_exp = "Show my last 5 runs from 2026-06-01 to 2026-06-17"
    assert plan_local_question(q_exp, empty) == _recent(5, "Running", _MO)
    for q in ("5 runs this month", "5 runs in the last 30 days", "25 runs"):
        _clarify(f"Show my last {q}", empty)


def test_unsupported_list_constraints_clarify_locally() -> None:
    for bad in ("0", "21", "-5", "+5", "05", "2.5", "\u0665", "zero", "eleven", "few", "3 to 5"):
        _clarify(f"Show my last {bad} workouts")
        _clarify(f"List my {bad} most recent rides")
    for suffix in (
        "over 5k",
        "daily",
        "volume",
        "and rides",
        "by fastest pace",
        "this month and last month",
        "from 2026-06-07 to 2026-06-01",
        "from 2026-06-01",
        "last 30 days",
        "in the last 0 days",
        "in the last 367 days",
        "from 0001-01-01 to 0001-01-07",
        "from 9999-12-01 to 9999-12-31",
    ):
        _clarify(f"Show my last 5 runs {suffix}")
    for q in (
        "Show my last five run",
        "List my eleven most recent workout",
        "Show my last zero run",
        "Show my recent run and ride sessions",
        "Which of my last five runs was fastest?",
        "Show the longest of my last five runs",
        "Show my last 5 run",
        "List my -3 most recent run",
        "Show my last5 workouts",
        "Show my last 5runs",
        "Show my last5 runs by distance",
        "List my 5most recent rides",
        "Show my last 5 long runs",
        "Show my last 5 workouts from Apple Watch",
        "Show my last 5 swims",
        "Show my recent yoga sessions",
        "Show my recent running and cycling",
        "Show my last 5 longest runs",
        "Top 5 most recent runs",
        "Show my 5 most recent runs by distance",
        "Show my last 1 longest run",
        "Compare my last 5 runs this month vs last month",
    ):
        _clarify(q)


def test_old_grammar_singular_latest_counts_rankings_and_prose_preserved() -> None:
    p, d3, d7 = _profile(), ("2026-06-15", "2026-06-17"), ("2026-06-11", "2026-06-17")
    ytd = ("2026-01-01", "2026-06-17")
    assert plan_local_question("Show my last workout", p) == _plan("get_last_workout")
    assert plan_local_question("Show my most recent workout", p) == _plan("get_last_workout")
    # Pace and a second workout cannot be answered by one workout card.
    pace_plan = plan_local_question("What was my 5k pace in my last run?", p)
    assert pace_plan is not None and pace_plan["tool_name"] == "get_fallback_answer"
    assert pace_plan["arguments"]["reason"] == "unsupported"
    assert "Show my last run" in pace_plan["arguments"]["text"]
    _clarify("Show my last workout and my last run", p, needle="one workout at a time")
    _clarify("Show my 10k time from my last run", p, needle="date range")
    assert plan_local_question("When was last run?", p) == _plan(
        "get_last_workout", activity_type="Running"
    )
    assert plan_local_question("How many recent runs?", p) == _plan(
        "get_period_summary", d7, activity_type="Running"
    )
    exp_long = _plan("get_last_workout", activity_type="Running", min_duration_minutes=30)
    assert plan_local_question("Show me my last long run", p) == exp_long
    exp_d3 = _plan("get_last_workout", d3, activity_type="Running")
    assert plan_local_question("Show my last run in the past 3 days", p) == exp_d3
    assert plan_local_question("How many workouts did I do in the last 7 days?", p) == _plan(
        "get_period_summary", d7
    )
    exp_top = _plan("get_top_workouts", ytd, activity_type="Running", metric="duration", n=5)
    assert plan_local_question("Top 5 longest runs this year", p) == exp_top
    for q in (
        "Show my most recent workout over 5k",
        "Show my last workout and blood pressure",
        "What is my most recent workout?",
        "What should I eat?",
    ):
        assert plan_local_question(q, p) is None
    for q in (
        "Show my training volume last 7",
        "Show my last run past 21 nights",
        "Top 5 longest runs last 7",
    ):
        _clarify(q, p, needle="date range")


def test_workout_rows_and_activity_names_stay_out_of_narration() -> None:
    with closing(_synthetic_db()) as conn:
        args = {"activity_type": "Running", "start_date": _MO[0], "end_date": _MO[1]}
        tid, data = tools.dispatch_tool(_TOOL, args, conn, "last 5 runs")
        assert tid == "recent_workouts" and [w["workout_id"] for w in data["workouts"]] == [101]
        assert narration_facts("recent_workouts", data) == {}
        for tool, tmpl in ((_TOOL, None), ("get_last_workout", "recent_workouts")):
            with pytest.raises(ValueError, match="remain local"):
                narration_projection("Show my last 5 runs", tool, data, template_id=tmpl)
        text, fp = recent_workouts_narrative(data), data["workouts"][0]["workout_fingerprint"]
        assert text == "Showing 1 matching workout from 1 Jun 2026 to 17 Jun 2026."
        assert all(s not in text for s in ("Running", "101", fp, "Synthetic Watch", "2026-06-17"))


async def test_orchestrator_no_provider_and_strict_remote_prompt() -> None:
    assert _TOOL in tools.TOOL_NAMES and _TOOL not in tools.REMOTE_TOOL_NAMES
    assert tools.TOOL_TEMPLATE_IDS[_TOOL] == "recent_workouts"
    assert all(s["function"]["name"] != _TOOL for s in tools.TOOL_SCHEMAS)
    assert _TOOL not in tools.render_tool_catalog()

    client = MagicMock()
    client.chat.completions.create = AsyncMock(side_effect=AssertionError("provider forbidden"))
    with closing(_synthetic_db()) as conn:
        orch = ChatOrchestrator(client=client, conn=conn)
        res = await orch.answer("Show my last 5 workouts")
        assert res.template_id == "recent_workouts" and len(res.data["workouts"]) == 4
        assert res.metadata.provenance == "deterministic_local"
        scoped = await orch.answer("List my 3 most recent rides this month")
        assert scoped.template_id == "recent_workouts" and len(scoped.data["workouts"]) == 1
        assert (await orch.answer("Show my last 5 rides in May 2026")).data[
            "reason"
        ] == "no_matching_data"
        assert (await orch.answer("Show my last 25 runs")).data["reason"] == "clarification_needed"
        client.chat.completions.create.assert_not_called()

        gw = MagicMock(spec=ProviderGateway)
        gw.complete = AsyncMock(return_value=json.dumps(_recent(5)))
        remote = ChatOrchestrator(client=MagicMock(), conn=conn, gateway=gw)
        resp = await remote.answer("Tell me about my training rhythm")
        assert resp.template_id == "fallback" and resp.data["reason"] == "clarification_needed"
        assert remote.executed_plan is None
        gw.complete.assert_awaited_once()
        stage, messages = gw.complete.await_args.args
        assert stage == "planning" and _TOOL not in messages[0]["content"]
