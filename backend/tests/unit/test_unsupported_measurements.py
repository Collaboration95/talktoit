"""Local unsupported handling for five unretrievable personal measurements."""

from __future__ import annotations

from contextlib import closing
from datetime import date
from pathlib import Path
from typing import Any

import duckdb
import pytest
from httpx import ASGITransport, AsyncClient

from app.api.chat import _get_conn, _get_gateway
from app.cli.render import render_response
from app.db.connection import DatasetSnapshot, bind_dataset_snapshot
from app.db.data_profile import DataProfile
from app.db.schema import SQL_CREATE_TABLES
from app.llm.local_planner import plan_local_question
from app.llm.orchestrator import ChatOrchestrator
from app.llm.provider_gateway import ProviderUnavailableError
from app.main import create_app
from app.state.app_state import AppStateRepository

_UNSUPPORTED_CASES: tuple[tuple[str, str], ...] = (
    ("How much water did I log per day during the last week of May?", "water intake"),
    ("How much water did I log per day during the last week of May 2026?", "water intake"),
    ("How much water did I log per day during the first week of January?", "water intake"),
    ("What was my average body weight in April compared to May?", "body weight"),
    ("What was my average body weight in April 2026 compared to May 2026?", "body weight"),
    ("What was my blood oxygen in May?", "blood oxygen"),
    ("What was my blood oxygen in May 2026?", "blood oxygen"),
    ("What was my SpO2 on May 19?", "blood oxygen"),
    ("What was my SpO2 on 2026-05-19?", "blood oxygen"),
    ("What was my average blood oxygen saturation in December?", "blood oxygen"),
    ("What was my VO2 max in May?", "VO2 max"),
    ("What was my VO2 max in May 2026?", "VO2 max"),
    ("Show my VO2 max over the last 30 days", "VO2 max"),
    ("Show my VO2 max", "VO2 max"),
    ("What is my VO2 max in May 2026?", "VO2 max"),
    ("My VO2 max last month", "VO2 max"),
    ("Show blood pressure over the last 7 days", "blood pressure"),
    ("What was my blood pressure in May?", "blood pressure"),
    ("What was my blood pressure in May 2026?", "blood pressure"),
    ("What was my blood pressure from 2026-05-01 to 2026-05-31?", "blood pressure"),
)


def _msg(label: str) -> str:
    return f"Chat can't show {label}. You can check Apple Health for any entries."


def _plan(tool: str, **arguments: Any) -> dict[str, Any]:
    return {"tool_name": tool, "arguments": arguments}


def _profile(latest: date | None = date(2026, 6, 10)) -> DataProfile:
    first = date(2026, 3, 9) if latest is not None else None
    types = ("Running", "Cycling", "Traditional Strength Training")
    return DataProfile(first, latest, types, ("Steps", "Resting HR", "HRV SDNN"))


class _SentinelGateway:
    """Inert fake gateway recording remote dispatches without I/O."""

    client = None
    model = "sentinel-model"

    def __init__(self) -> None:
        self.calls: list[str] = []

    async def complete(self, stage: str, _messages: list[dict[str, Any]]) -> str:
        self.calls.append(stage)
        raise ProviderUnavailableError("sentinel gateway blocks all provider calls")


@pytest.mark.parametrize(("question", "label"), _UNSUPPORTED_CASES)
def test_unsupported_measurements_matrix(question: str, label: str) -> None:
    expected = _plan("get_fallback_answer", text=_msg(label), reason="unsupported")
    assert plan_local_question(question, _profile()) == expected


def test_unsupported_measurements_without_anchor_date() -> None:
    empty = _profile(None)
    for idx in (0, 3, 7, 12, 19):
        question, label = _UNSUPPORTED_CASES[idx]
        expected = _plan("get_fallback_answer", text=_msg(label), reason="unsupported")
        assert plan_local_question(question, empty) == expected


def test_open_controls_and_exclusions_keep_exact_none_plan() -> None:
    profile = _profile()
    for term in ("weight", "BP", "oxygen", "pressure", "water"):
        assert plan_local_question(f"What was my {term} in May 2026?", profile) is None
    for act in ("open water swimming", "water polo", "water fitness", "bodyweight training"):
        assert plan_local_question(f"Show my {act} in May 2026", profile) is None
    for question in (
        "Show my hydration in May 2026",
        "What is VO2 max?",
        "What is my VO2 max?",
        "What's my VO2 max?",
        "Is my VO2 max normal?",
        "Show VO2 max",
        "Why did my blood pressure increase in May 2026?",
        "Should I track my water intake?",
        "Don't show my blood pressure in May 2026",
        "Show my last workout and blood pressure",
        "Show my blood pressure and heart rate in May 2026",
        "Show my Apple Watch blood oxygen in May 2026",
        "Show my bodyweight workouts last month",
        "Show my body weight volume last month",
        "What was my resting heart rate in May 2026?",
    ):
        assert plan_local_question(question, profile) is None, question


def test_supported_specialized_and_invalid_date_boundaries() -> None:
    profile = _profile()
    may = {"start_date": "2026-05-01", "end_date": "2026-05-31"}
    assert plan_local_question("Show my daily steps in May 2026", profile) == _plan(
        "get_trend", metric_id="steps", granularity="day", **may
    )
    assert plan_local_question("Show my active energy in May 2026", profile) == _plan(
        "get_trend", metric_id="active_energy", granularity="week", **may
    )
    assert plan_local_question("How many weights sessions did I do in May 2026?", profile) == _plan(
        "get_period_summary", activity_type="TraditionalStrengthTraining", **may
    )
    for question, snippet in (
        ("Show my daily steps in May", "Include the year with the month, for example, May 2026."),
        ("Show my weight lifting sessions in May 2026", "strength training volume in May 2026"),
        ("Show my blood oxygen data from my Apple Watch", "filter answers by the app or device"),
        ("Show steps and blood pressure this year", "supported trend metric"),
        ("Compare steps and blood pressure this month vs last month", "resting HR, or HRV"),
        ("Show my blood pressure during sleep last week", "sleep"),
        ("Show my weight over the last 7 days", "Ask for one trend"),
        ("Show my blood pressure from Strava in May 2026", "Give one date range"),
        ("What was my SpO2 on February 30?", "Give one date range"),
        ("Show blood pressure over the last 0 days", "Give one date range"),
        ("What was my blood pressure from 2026-05-31 to 2026-05-01?", "Give one date range"),
    ):
        plan = plan_local_question(question, profile)
        assert plan is not None and plan["tool_name"] == "get_fallback_answer", question
        assert plan["arguments"]["reason"] == "clarification_needed", question
        assert snippet.casefold() in plan["arguments"]["text"].casefold(), question


async def test_orchestrator_zero_dispatch_cli_render_and_eligible_controls() -> None:
    gw = _SentinelGateway()
    with closing(duckdb.connect(":memory:")) as conn:
        conn.execute(SQL_CREATE_TABLES)
        orch = ChatOrchestrator(client=None, conn=conn, gateway=gw)  # type: ignore[arg-type]
        for question, label in (_UNSUPPORTED_CASES[0], _UNSUPPORTED_CASES[13]):
            res = await orch.answer(question, data_profile=_profile())
            text = _msg(label)
            assert res.template_id == "fallback" and res.data["reason"] == "unsupported"
            assert res.data["text"] == text and res.narrative == ""
            assert res.metadata.provenance == "fallback"
            assert len(text) < 240 and "HKQuantityTypeIdentifier" not in text
            assert text in render_response(res, question=question)
        assert gw.calls == []
        for eligible in ("What is my VO2 max?", "What was my resting heart rate in May 2026?"):
            res = await orch.answer(eligible, data_profile=_profile())
            assert res.template_id == "fallback" and res.data["reason"] == "provider_unavailable"
        assert gw.calls == ["planning", "planning"]


async def test_http_chat_unsupported_and_no_active_dataset_precedence(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setenv("TTI_APP_STATE_PATH", str(tmp_path / "state.sqlite"))
    gw, app = _SentinelGateway(), create_app()
    manifest: list[Any] = [None]
    q0, q3 = _UNSUPPORTED_CASES[0][0], _UNSUPPORTED_CASES[3][0]
    with closing(duckdb.connect(":memory:")) as conn:
        conn.execute(SQL_CREATE_TABLES)

        def _override_conn():
            snap = DatasetSnapshot(conn, None, manifest=manifest[0], root=None)
            with bind_dataset_snapshot(snap):
                yield conn

        app.dependency_overrides[_get_conn] = _override_conn
        app.dependency_overrides[_get_gateway] = lambda: gw  # type: ignore[return-value]
        try:
            transport = ASGITransport(app=app)
            async with AsyncClient(transport=transport, base_url="http://test") as client:
                no_data = await client.post("/api/chat", json={"question": q0})
                assert no_data.status_code == 200
                assert no_data.json()["data"]["reason"] == "no_matching_data"
                manifest[0] = AppStateRepository().activate(
                    source_bytes=b"",
                    source_size_bytes=1,
                    parser_version="v2",
                    schema_version="1",
                    worker_count=1,
                    coverage_start="2026-03-09",
                    coverage_end="2026-06-10",
                    counts={"records": 1},
                    content_hash_prefix="unsupported-http",
                )
                res = await client.post("/api/chat", json={"question": q3})
        finally:
            app.dependency_overrides.clear()
        body = res.json()
        assert res.status_code == 200 and body["template_id"] == "fallback"
        assert body["data"]["reason"] == "unsupported"
        assert body["data"]["text"] == _msg("body weight") and body["narrative"] == ""
        assert body["metadata"]["provenance"] == "fallback" and gw.calls == []
