"""Integration tests for Chat-only trend dates, provenance, persistence, and dashboard parity."""

from __future__ import annotations

import json
from collections.abc import Iterator
from datetime import date
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, MagicMock

import duckdb
import pytest
from httpx import ASGITransport, AsyncClient
from pydantic import ValidationError

from app.api.chat import _get_conn as _get_chat_conn
from app.api.chat import _get_gateway
from app.api.dashboard import _get_conn as _get_dashboard_conn
from app.api.deps import get_app_state_repository
from app.cli.render import render_response
from app.db.connection import DatasetSnapshot, bind_dataset_snapshot
from app.db.queries import get_sleep_trend, get_trend
from app.ingest.coordinator import ingest_v2 as ingest
from app.llm.orchestrator import ChatOrchestrator
from app.llm.provider_gateway import ProviderGateway
from app.llm.tools import dispatch_tool
from app.main import create_app
from app.models.chat import ChatResponse
from app.state.app_state import AppStateRepository

FIXTURE_XML = Path(__file__).resolve().parent.parent / "fixtures" / "sample.xml"
STEPS = "HKQuantityTypeIdentifierStepCount"


@pytest.fixture
def sample_db() -> Iterator[duckdb.DuckDBPyConnection]:
    conn = duckdb.connect(":memory:")
    ingest(str(FIXTURE_XML), conn)
    yield conn
    conn.close()


def _mock_client(*responses: str) -> MagicMock:
    client = MagicMock()
    client.chat.completions.create = AsyncMock(
        side_effect=[
            MagicMock(choices=[MagicMock(message=MagicMock(tool_calls=None, content=text))])
            for text in responses
        ]
    )
    return client


def test_direct_queries_unchanged_and_chat_tools_attach_validated_dates(
    sample_db: duckdb.DuckDBPyConnection,
) -> None:
    # Direct queries match cb2ad4f: no start_date/end_date, reversed get_trend returns empty
    # series without raising, and unpadded ancient weekly buckets are accepted.
    steps = get_trend(sample_db, STEPS, "week", date(2026, 6, 5), date(2026, 6, 9))
    sleep = get_sleep_trend(sample_db, date(2026, 6, 5), date(2026, 6, 9), "week")
    assert (steps.start_date, steps.end_date) == (None, None)
    assert [(p.bucket, p.value) for p in steps.series] == [
        ("2026-W23", 25100.0),
        ("2026-W24", 20700.0),
    ]
    assert (sleep.start_date, sleep.end_date) == (None, None)
    assert [(p.bucket, p.value) for p in sleep.series] == [("2026-W23", 7.5), ("2026-W24", 7.0)]

    reversed_steps = get_trend(sample_db, STEPS, "week", date(2026, 6, 9), date(2026, 6, 5))
    assert (reversed_steps.start_date, reversed_steps.end_date, reversed_steps.series) == (
        None,
        None,
        [],
    )

    for chart in (
        get_trend(sample_db, STEPS, "week", date(999, 1, 1), date(999, 1, 7)),
        get_sleep_trend(sample_db, date(999, 1, 1), date(999, 1, 7), "week"),
    ):
        assert (chart.start_date, chart.end_date) == (None, None)
        assert [p.bucket for p in chart.series] == ["999-W01", "999-W02"]

    # Chat tools attach exact validated bounds for both regular and sleep trends.
    for tool_name, extra, expected in (
        ("get_trend", {"metric_id": "steps"}, [("2026-W23", 25100.0), ("2026-W24", 20700.0)]),
        ("get_sleep_trend", {}, [("2026-W23", 7.5), ("2026-W24", 7.0)]),
    ):
        base = {
            **extra,
            "granularity": "week",
            "start_date": "2026-06-05",
            "end_date": "2026-06-09",
        }
        tid, data = dispatch_tool(tool_name, base, sample_db, "Show weekly trend")
        assert (tid, data["start_date"], data["end_date"]) == (
            "trend_chart",
            "2026-06-05",
            "2026-06-09",
        )
        assert [(p["bucket"], p["value"]) for p in data["series"]] == expected

        for bad_dates in (
            {"start_date": "2026-06-09", "end_date": "2026-06-05"},
            {"start_date": "0999-01-01", "end_date": "0999-01-07"},
        ):
            with pytest.raises(ValidationError):
                dispatch_tool(tool_name, {**base, **bad_dates}, sample_db, "Invalid trend")

    # Padded 4-digit ancient day buckets remain valid in Chat.
    day_tid, day_data = dispatch_tool(
        "get_trend",
        {
            "metric_id": "steps",
            "granularity": "day",
            "start_date": "0001-01-02",
            "end_date": "0001-01-02",
        },
        sample_db,
        "Show steps on 0001-01-02",
    )
    assert (day_tid, day_data["start_date"], day_data["end_date"]) == (
        "trend_chart",
        "0001-01-02",
        "0001-01-02",
    )
    assert day_data["series"] == [{"bucket": "0001-01-02", "value": None}]


@pytest.mark.asyncio
async def test_orchestrator_provenance_plans_privacy_and_ancient_week_fallback(
    sample_db: duckdb.DuckDBPyConnection,
) -> None:
    plan = {
        "tool_name": "get_trend",
        "arguments": {
            "metric_id": "steps",
            "granularity": "week",
            "start_date": "2026-06-05",
            "end_date": "2026-06-09",
        },
    }
    client = _mock_client(json.dumps(plan), "Custom summary mentioning 1 Jan 2020 to 31 Dec 2020.")
    orch = ChatOrchestrator(client, sample_db)
    resp = await orch.answer("Analyze my movement pattern please")

    assert (resp.template_id, resp.metadata.provenance, orch.executed_plan) == (
        "trend_chart",
        "remote_planned",
        plan,
    )
    assert (resp.data["start_date"], resp.data["end_date"]) == ("2026-06-05", "2026-06-09")
    calls = client.chat.completions.create.await_args_list
    assert len(calls) == 2
    narrator_msg = calls[1].kwargs["messages"][1]["content"]
    assert all(
        tok not in narrator_msg
        for tok in ('"start_date"', '"end_date"', "2026-06-05", "2026-06-09")
    )
    assert '"bucket":"2026-W23"' in narrator_msg

    # Local sleep trend keeps deterministic_local provenance and never invokes remote client.
    sleep_client = _mock_client()
    sleep_orch = ChatOrchestrator(sleep_client, sample_db)
    sleep_q = "Show weekly sleep from 2026-06-05 to 2026-06-09"
    sleep_resp = await sleep_orch.answer(sleep_q)
    assert (sleep_resp.template_id, sleep_resp.metadata.provenance) == (
        "trend_chart",
        "deterministic_local",
    )
    assert sleep_orch.executed_plan == {
        "tool_name": "get_sleep_trend",
        "arguments": {"granularity": "week", "start_date": "2026-06-05", "end_date": "2026-06-09"},
    }
    assert (sleep_resp.data["start_date"], sleep_resp.data["end_date"]) == (
        "2026-06-05",
        "2026-06-09",
    )
    sleep_client.chat.completions.create.assert_not_called()
    sleep_cli = render_response(sleep_resp, question=sleep_q)
    for line in (
        "Sleep records (weekly totals, 5\u20139 Jun 2026)",
        "  5\u20137 Jun 2026 (partial week)   7 h 30 min · Records started on 1 of 3 days.",
        "  8\u20139 Jun 2026 (partial week)   7 h · Records started on 1 of 2 days.",
        "Records are grouped by start date and can include time awake or in bed.",
        "does not measure time asleep.",
    ):
        assert line in sleep_cli
    assert "Some days may have no records." not in sleep_cli
    assert "Week of" not in sleep_cli and "450 min" not in sleep_cli and "420 min" not in sleep_cli

    # Unsupported pre-1000 weekly trend falls back safely in ChatOrchestrator.
    ancient_plan = {
        "tool_name": "get_trend",
        "arguments": {
            "metric_id": "steps",
            "granularity": "week",
            "start_date": "0999-01-01",
            "end_date": "0999-01-07",
        },
    }
    ancient_resp = await ChatOrchestrator(_mock_client(json.dumps(ancient_plan)), sample_db).answer(
        "Ancient weekly trend"
    )
    assert (ancient_resp.template_id, ancient_resp.metadata.provenance) == ("fallback", "fallback")


@pytest.mark.asyncio
async def test_provider_narrates_a_trend_only_when_its_rounded_facts_match_the_display(
    sample_db: duckdb.DuckDBPyConnection, monkeypatch: pytest.MonkeyPatch
) -> None:
    plan = {
        "tool_name": "get_trend",
        "arguments": {
            "metric_id": "steps",
            "granularity": "week",
            "start_date": "2026-06-05",
            "end_date": "2026-06-09",
        },
    }
    payload: dict[str, Any] = {
        "title": "Steps Trend",
        "metric_label": "Steps",
        "metric_unit": "count",
        "granularity": "week",
        "series": [{"bucket": "2026-W23", "value": None}, {"bucket": "2026-W24", "value": 8900.0}],
        "start_date": "2026-06-05",
        "end_date": "2026-06-09",
    }
    monkeypatch.setattr(
        "app.llm.orchestrator.dispatch_tool",
        lambda *_: ("trend_chart", json.loads(json.dumps(payload))),
    )
    prose = "You took 0 steps that week."
    # Rounded facts misstate 0.004, 1.005, 2026.4 and 8420.6, while 0.995 and 8420.996 match.
    for first, narrated in (
        (0.004, False),
        (1.005, False),
        (2026.4, False),
        (8420.6, False),
        (0.995, True),
        (8420.996, True),
    ):
        payload["series"][0]["value"] = first
        client = _mock_client(json.dumps(plan), prose)
        remote = await ChatOrchestrator(client, sample_db).answer(
            "Analyze my movement pattern please"
        )
        local = await ChatOrchestrator(None, sample_db).answer("q", plan_override=plan)
        stages = len(client.chat.completions.create.await_args_list)
        assert remote.metadata.provenance == "remote_planned"
        assert remote.data == local.data == payload
        assert (stages, remote.narrative) == ((2, prose) if narrated else (1, local.narrative))

    # Malformed or omitted granularity still projects rounded facts, so the provider path
    # must stop before stage-2 narration even before ChatResponse rejects the payload.
    for extra in ({"granularity": "hour"}, {}):
        malformed: dict[str, Any] = {
            "title": "Resting HR Trend",
            "metric_label": "Resting HR",
            "metric_unit": "bpm",
            "series": [{"bucket": "2026-06-07", "value": 0.3}],
            **extra,
        }
        monkeypatch.setattr(
            "app.llm.orchestrator.dispatch_tool",
            lambda *_, p=malformed: ("trend_chart", json.loads(json.dumps(p))),
        )
        client = _mock_client(json.dumps(plan), "Resting HR was 0 bpm.")
        with pytest.raises(ValidationError):
            await ChatOrchestrator(client, sample_db).answer("Analyze my movement pattern please")
        assert len(client.chat.completions.create.await_args_list) == 1


@pytest.mark.asyncio
async def test_http_regroup_persistence_legacy_turns_and_dashboard_unchanged(
    sample_db: duckdb.DuckDBPyConnection,
    tmp_path: Path,
) -> None:
    repo = AppStateRepository(tmp_path / "state.sqlite")
    active = repo.activate_file(
        FIXTURE_XML,
        parser_version="v2",
        schema_version="1",
        worker_count=1,
        coverage_start="2026-06-01",
        coverage_end="2026-06-10",
        counts={"records": 10},
    )
    app = create_app()
    snapshot = DatasetSnapshot(connection=sample_db, generation=None, manifest=active)

    def _yield_conn():
        with bind_dataset_snapshot(snapshot):
            yield sample_db

    app.dependency_overrides[_get_chat_conn] = _yield_conn
    app.dependency_overrides[_get_dashboard_conn] = _yield_conn
    app.dependency_overrides[get_app_state_repository] = lambda: repo
    app.dependency_overrides[_get_gateway] = lambda: ProviderGateway(None, mode="local_only")

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as http:
        cid = repo.create_conversation("trend-flow", active.id)

        async def _post_chat(question: str, parent_turn_id: str | None = None) -> dict[str, Any]:
            body: dict[str, Any] = {
                "question": question,
                "conversation_id": cid,
                "cache_mode": "fresh",
            }
            if parent_turn_id is not None:
                body["parent_turn_id"] = parent_turn_id
            resp = await http.post("/api/chat", json=body)
            assert resp.status_code == 200, resp.text
            return resp.json()

        t1 = await _post_chat("Show daily steps from 2026-06-05 to 2026-06-09")
        assert (t1["template_id"], t1["metadata"]["provenance"]) == (
            "trend_chart",
            "deterministic_local",
        )
        assert (t1["data"]["start_date"], t1["data"]["end_date"]) == ("2026-06-05", "2026-06-09")

        t2 = await _post_chat("By week", parent_turn_id=str(t1["metadata"]["turn_id"]))
        assert (t2["template_id"], t2["data"]["start_date"], t2["data"]["end_date"]) == (
            "trend_chart",
            "2026-06-05",
            "2026-06-09",
        )
        assert t2["data"]["series"] == [
            {"bucket": "2026-W23", "value": 25100.0},
            {"bucket": "2026-W24", "value": 20700.0},
        ]

        t3 = await _post_chat(
            "Compare to previous period", parent_turn_id=str(t2["metadata"]["turn_id"])
        )
        assert (
            t3["template_id"],
            t3["data"]["this_period_label"],
            t3["data"]["last_period_label"],
        ) == ("comparison", "5 Jun 2026 to 9 Jun 2026", "31 May 2026 to 4 Jun 2026")

        # Persisted turns retain trusted bounds and executed canonical plan across repo reopen.
        http_turns = (await http.get(f"/api/conversations/{cid}/turns")).json()
        reopened_turns = AppStateRepository(tmp_path / "state.sqlite").get_turns(cid)
        for raw_turn in (http_turns[1], reopened_turns[1]):
            saved = ChatResponse.model_validate_json(str(raw_turn["response_json"]))
            assert (saved.data["start_date"], saved.data["end_date"]) == (
                "2026-06-05",
                "2026-06-09",
            )
            plan = json.loads(str(raw_turn["canonical_plan_json"]))
            assert (plan["tool_name"], plan["arguments"]) == (
                "get_trend",
                {
                    "metric_id": "steps",
                    "granularity": "week",
                    "start_date": "2026-06-05",
                    "end_date": "2026-06-09",
                },
            )

        # Legacy saved turn without start_date/end_date stays readable and renders safely in CLI.
        legacy_cid = repo.create_conversation("legacy-saved", active.id)
        legacy_payload = {
            **t2,
            "data": {k: v for k, v in t2["data"].items() if k not in {"start_date", "end_date"}},
            "metadata": {k: v for k, v in t2["metadata"].items() if k != "turn_id"},
        }
        repo.add_completed_turn(
            legacy_cid, "By week", json.dumps(legacy_payload), "default", "deterministic_local"
        )
        legacy_http = (await http.get(f"/api/conversations/{legacy_cid}/turns")).json()[0]
        legacy_reopened = AppStateRepository(tmp_path / "state.sqlite").get_turns(legacy_cid)[0]
        for raw_turn in (legacy_http, legacy_reopened):
            parsed = ChatResponse.model_validate_json(str(raw_turn["response_json"]))
            assert (parsed.data["start_date"], parsed.data["end_date"]) == (None, None)
        rendered_legacy = render_response(
            ChatResponse.model_validate_json(str(legacy_http["response_json"])), question="By week"
        )
        assert "Week of 1 Jun 2026" in rendered_legacy and "Week of 8 Jun 2026" in rendered_legacy

        # Dashboard endpoints keep exact TrendResponse schema, including unpadded ancient weeks.
        for query, expected_buckets in (
            ("start=2026-06-05&end=2026-06-09&granularity=week", ["2026-W23", "2026-W24"]),
            ("start=0999-01-01&end=0999-01-07&granularity=week", ["999-W01", "999-W02"]),
        ):
            for endpoint in ("/api/dashboard/steps", "/api/dashboard/sleep"):
                resp = await http.get(f"{endpoint}?{query}")
                assert resp.status_code == 200, resp.text
                body = resp.json()
                assert "start_date" not in body and "end_date" not in body
                assert [p["bucket"] for p in body["series"]] == expected_buckets
