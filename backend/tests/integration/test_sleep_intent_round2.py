"""Official-import HTTP/CLI, hosted mock boundary and durable v7 replay oracles."""

import json
from unittest.mock import AsyncMock, MagicMock

import pytest
from httpx import ASGITransport, AsyncClient

from app.api import chat as chat_api
from app.api.chat import _get_gateway
from app.cli import chat as cli
from app.db.connection import dataset_snapshot
from app.llm import cache_keys, provider_gateway
from app.llm import client as llm_client
from app.llm.provider_gateway import ProviderUnavailableError
from app.llm.provider_projection import narration_projection, planning_projection
from app.llm.tools import dispatch_tool
from app.main import create_app
from app.models.chat import ChatResponse
from app.state.app_state import AppStateRepository
from tests.integration.test_dataset_crash_recovery import _child


def _import_app(tmp_path, monkeypatch, *, sleep, steps=(), workouts=()):
    for key, value in {
        "TTI_DB_PATH": tmp_path / "health.duckdb",
        "TTI_APP_STATE_PATH": tmp_path / "state.sqlite",
        "TTI_INGEST_SHARDS": tmp_path / "shards",
    }.items():
        monkeypatch.setenv(key, str(value))
    monkeypatch.delenv("TTI_DISABLE_SEMANTIC_CANDIDATES", raising=False)
    export = tmp_path / "export.xml"
    rows = [
        '<Record type="HKCategoryTypeIdentifierSleepAnalysis" sourceName="Synthetic" '
        f'startDate="{start}:00 +0800" endDate="{end}:00 +0800" '
        f'value="HKCategoryValueSleepAnalysis{label}"/>'
        for start, end, label in sleep
    ]
    rows.extend(
        '<Record type="HKQuantityTypeIdentifierStepCount" sourceName="Synthetic" unit="count" '
        f'startDate="{ts}:00 +0800" endDate="{ts}:00 +0800" value="{val}"/>'
        for ts, val in steps
    )
    rows.extend(
        f'<Workout workoutActivityType="Running" duration="{dur}" durationUnit="min" '
        f'sourceName="Synthetic" startDate="{start}:00 +0800" endDate="{end}:00 +0800"/>'
        for start, end, dur in workouts
    )
    export.write_text('<HealthData locale="en_SG">' + "".join(rows) + "</HealthData>")
    _child(tmp_path, "import", export)
    repo = AppStateRepository()
    active = repo.get_active()
    assert active is not None and active.counts["records"] == len(sleep) + len(steps)
    assert active.counts.get("workouts", 0) == len(workouts)
    config = repo.set_provider_config(
        {
            "provider": "groq",
            "mode": "remote_planning_and_narration",
        }
    )
    assert config["provider"] == "groq" and config["mode"] == "remote_planning_and_narration"
    gateway = MagicMock(client=MagicMock(), model="synthetic-hosted-collector")
    gateway.complete = AsyncMock(side_effect=ProviderUnavailableError("mock collector only"))
    gateway.client.chat.completions.create = AsyncMock(
        side_effect=AssertionError("transport denied")
    )

    def _deny_real_provider(*_args, **_kwargs):
        raise AssertionError("real hosted client/gateway denied")

    monkeypatch.setenv("LLM_API_KEY", "synthetic-hosted-collector-key")
    monkeypatch.setattr(llm_client, "make_client", _deny_real_provider)
    monkeypatch.setattr(provider_gateway, "make_client", _deny_real_provider)
    monkeypatch.setattr(provider_gateway, "get_gateway_for_config", _deny_real_provider)
    monkeypatch.setattr(chat_api, "get_gateway_for_config", _deny_real_provider)
    monkeypatch.setattr(cli, "_ensure_local_server", lambda _: None)
    monkeypatch.setattr(cli, "get_gateway_for_config", lambda _: gateway)
    app = create_app()
    app.dependency_overrides[_get_gateway] = lambda: gateway
    yield app, repo, active, gateway
    app.dependency_overrides.clear()


@pytest.fixture
def imported(tmp_path, monkeypatch):
    yield from _import_app(
        tmp_path,
        monkeypatch,
        sleep=[
            ("2026-06-01 21:30", "2026-06-02 00:30", "InBed"),
            ("2026-06-01 22:00", "2026-06-01 23:00", "AsleepCore"),
            ("2026-06-01 23:00", "2026-06-01 23:30", "AsleepREM"),
            ("2026-06-15 22:00", "2026-06-16 00:00", "Asleep"),
            ("2026-07-01 22:00", "2026-07-02 02:00", "Asleep"),
        ],
    )


@pytest.fixture
def imported_single_day(tmp_path, monkeypatch):
    yield from _import_app(
        tmp_path,
        monkeypatch,
        steps=[
            ("2026-06-08 23:59", 5000),
            ("2026-06-09 00:00", 4000),
            ("2026-06-09 23:59", 4900),
            ("2026-06-10 00:00", 12000),
        ],
        sleep=[
            ("2026-06-08 23:59", "2026-06-09 01:59", "Asleep"),
            ("2026-06-09 22:00", "2026-06-10 01:00", "InBed"),
        ],
        workouts=[
            ("2026-06-08 23:59", "2026-06-09 00:49", "50.0"),
            ("2026-06-09 00:00", "2026-06-09 00:30", "30.0"),
            ("2026-06-09 23:59", "2026-06-10 00:44", "45.0"),
            ("2026-06-10 00:00", "2026-06-10 01:00", "60.0"),
        ],
    )


async def ask_both(app, question, *, coverage=("2026-06-01", "2026-07-01"), **kwargs):
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        result = await client.post("/api/chat", json={"question": question, **kwargs})
    assert result.status_code == 200
    http = ChatResponse.model_validate(result.json())
    headless = await cli._ask_question(question, **kwargs)
    assert http.template_id == headless.template_id
    assert http.data == headless.data
    assert http.narrative == headless.narrative
    assert http.metadata.dataset_version_id == headless.metadata.dataset_version_id
    assert http.metadata.coverage_start == headless.metadata.coverage_start == coverage[0]
    assert http.metadata.coverage_end == headless.metadata.coverage_end == coverage[1]
    return http, headless


def assert_no_provider_calls(gateway):
    assert [call.args[0] for call in gateway.complete.call_args_list] == []
    gateway.complete.assert_not_called()
    gateway.client.chat.completions.create.assert_not_called()


async def test_hosted_collector_is_live_for_unrecognized_non_sleep_question(imported):
    app, _repo, _active, gateway = imported
    for response in await ask_both(app, "Explain my training patterns", cache_mode="fresh"):
        assert response.template_id == "fallback"
        assert response.data["reason"] == "provider_unavailable"
    assert [call.args[0] for call in gateway.complete.call_args_list] == ["planning", "planning"]
    gateway.client.chat.completions.create.assert_not_called()


@pytest.mark.parametrize(
    "alias",
    [
        "NREM",
        "non-REM",
        "nonrapid-eye-movement",
        "rapid eye movement",
        "rapid-eye-movement",
        "REM",
        "stages",
        "categories",
    ],
)
@pytest.mark.parametrize("sleep", ["", " sleep"])
async def test_stage_requests_never_reach_hosted_planning_or_narration(imported, alias, sleep):
    app, _repo, _active, gateway = imported
    question = f"Show {alias}{sleep} in June 2026"
    for response in await ask_both(app, question, cache_mode="fresh"):
        assert response.template_id == "fallback"
        assert response.data["reason"] == "unsupported"
        assert response.data["question"] == question
        assert "coverage" in response.data["text"]
        assert "Show daily sleep last week" in response.data["text"]
    assert_no_provider_calls(gateway)
    with pytest.raises(ValueError, match="remain local"):
        planning_projection(question, "synthetic metadata")
    with pytest.raises(ValueError, match="remain local"):
        narration_projection(question, "get_trend", {"metric_label": "Steps"})


@pytest.mark.parametrize(
    "fragment",
    [
        "1\u20137 June 2026",
        "1st June 2026",
        "Monday June 2026",
        "on 2026-06-01 in June 2026",
        "1 from 2026-06-01 to 2026-06-07",
    ],
)
async def test_unsupported_leading_date_fragment_clarifies_after_official_import(
    imported, fragment
):
    app, _repo, _active, gateway = imported
    for response in await ask_both(app, f"Show daily sleep {fragment}", cache_mode="fresh"):
        assert response.template_id == "fallback"
        assert response.data["reason"] == "clarification_needed"
        assert "date range" in response.data["text"]
    assert_no_provider_calls(gateway)


async def test_supported_week_month_and_stage_oracles_retain_their_scope(imported):
    app, _repo, _active, gateway = imported
    for clause, expected in [
        ("on 1 June 2026", [("2026-06-01", 3)]),
        ("from 2026-06-01 to 2026-06-07", [("2026-06-01", 3)]),
        ("from 1\u20137 June 2026", [("2026-06-01", 3)]),
        ("in June 2026", [("2026-06-01", 3), ("2026-06-15", 2)]),
    ]:
        for response in await ask_both(app, f"Show daily sleep {clause}", cache_mode="fresh"):
            assert response.template_id == "trend_chart"
            assert [
                (p["bucket"], p["value"]) for p in response.data["series"] if p["value"] is not None
            ] == expected
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        result = await client.get("/api/dashboard/sleep/stages?start=2026-06-01&end=2026-06-07")
    assert result.status_code == 200
    assert result.json()["total_asleep_hours"] == 1.5
    assert result.json()["stages_hours"] == {"core": 1, "rem": 0.5}
    assert_no_provider_calls(gateway)


@pytest.mark.parametrize("cache_path", ["exact", "canonical", "semantic"])
@pytest.mark.parametrize(
    "question,reason",
    [
        ("Show daily sleep on 1 June 2026", None),
        ("Show daily sleep 1\u20137 June 2026", "clarification_needed"),
        ("Show NREM sleep in June 2026", "unsupported"),
        ("Show rapid eye movement in June 2026", "unsupported"),
    ],
)
async def test_persisted_v7_wrong_scope_or_stage_cannot_replay(
    imported, monkeypatch, cache_path, question, reason
):
    app, repo, active, gateway = imported
    old_plan = {
        "tool_name": "get_sleep_trend",
        "arguments": {
            "start_date": "2026-06-01",
            "end_date": "2026-06-30",
            "granularity": "day",
        },
    }
    with dataset_snapshot() as snapshot:
        template, data = dispatch_tool(
            "get_sleep_trend", old_plan["arguments"], snapshot.connection, question
        )
    encoded = ChatResponse(
        template_id=template, data=data, narrative="Old wrong measurement"
    ).model_dump_json()
    identity = cache_keys.generation_identity(repo.get_provider_config())
    old_turn_id: str | None = None
    if cache_path == "semantic":
        conversation = repo.create_conversation("Retained v7 history", active.id)
        old_turn_id = repo.add_completed_turn(
            conversation, question, encoded, "default", "miss", cache_keys.snapshot_plan(old_plan)
        )
    else:
        with monkeypatch.context() as legacy:
            legacy.setattr(cache_keys, "CACHE_KEY_VERSION", "chat-cache-v7")
            key = cache_keys.build_cache_key(
                cache_path,
                question if cache_path == "exact" else old_plan,
                generation_identity=identity,
            )
        repo.put_cached_response(key, active.id, encoded, canonical_plan=old_plan)
        assert AppStateRepository().get_cached_response(key, active.id) == encoded
        current_key = cache_keys.build_cache_key(
            cache_path,
            question if cache_path == "exact" else old_plan,
            generation_identity=identity,
        )
        assert current_key != key
        assert AppStateRepository().get_cached_response(current_key, active.id) is None
    restarted = create_app()
    restarted.dependency_overrides[_get_gateway] = app.dependency_overrides[_get_gateway]
    http, headless = await ask_both(restarted, question)
    for response in (http, headless):
        assert response.metadata.dataset_version_id == active.id
        if reason is None:
            assert response.template_id == "trend_chart"
            assert response.data["granularity"] == "day"
            assert response.data["series"] == [{"bucket": "2026-06-01", "value": 3}]
            assert "coverage" in response.narrative.lower()
        else:
            assert response.template_id == "fallback"
            assert response.data["reason"] == reason
            assert response.metadata.provenance not in {"cached", "semantic_cached"}
    if reason is None:
        assert http.metadata.provenance == "deterministic_local"
        assert headless.metadata.provenance == "cached"
    if cache_path == "semantic":
        assert old_turn_id is not None
        old_turn = AppStateRepository().get_turn(old_turn_id)
        assert old_turn is not None and old_turn["response_json"] == encoded
        assert json.loads(encoded)["template_id"] == "trend_chart"
    assert_no_provider_calls(gateway)


async def test_single_day_midnight_scope_and_warm_replay(imported_single_day):
    app, _repo, _active, gateway = imported_single_day
    coverage = ("2026-06-08", "2026-06-10")

    async def ask_day(question: str, alternate: str) -> ChatResponse:
        http, headless = await ask_both(app, question, coverage=coverage)
        assert http.metadata.provenance == "deterministic_local"
        assert headless.metadata.provenance == "cached"
        for replay in await ask_both(app, alternate, coverage=coverage):
            assert replay.metadata.provenance == "cached"
            assert replay.data == http.data
        for fresh in await ask_both(app, question, coverage=coverage, cache_mode="fresh"):
            assert fresh.metadata.provenance == "deterministic_local"
            assert fresh.data == http.data
        return http

    steps = await ask_day("Show my daily steps on 9 June 2026", "Show my steps on 2026-06-09")
    assert steps.template_id == "trend_chart" and steps.data["granularity"] == "day"
    assert steps.data["series"] == [{"bucket": "2026-06-09", "value": 8900}]
    previous = await ask_day("Show steps on 8 June 2026", "Show steps on 2026-06-08")
    assert previous.data["series"] == [{"bucket": "2026-06-08", "value": 5000}]

    sleep = await ask_day("Show my daily sleep coverage on 9 June 2026", "Show sleep on 2026-06-09")
    assert sleep.template_id == "trend_chart" and sleep.data["granularity"] == "day"
    assert sleep.data["series"] == [{"bucket": "2026-06-09", "value": 3}]
    assert "coverage" in sleep.narrative.lower()

    last_run = await ask_day("Show my last run on 2026-06-09", "Show my last run on 9 June 2026")
    assert last_run.template_id == "workout_card" and last_run.data["activity_type"] == "Running"
    assert last_run.data["date"] == "2026-06-09T23:59:00+08:00"
    assert last_run.data["duration_minutes"] == 45

    workouts = await ask_day(
        "How many workouts on 9 June 2026?", "How many workouts on 2026-06-09?"
    )
    assert workouts.template_id == "period_summary"
    assert workouts.data["title"] == "9 Jun 2026"
    assert workouts.narrative.startswith("9 Jun 2026")
    assert workouts.data["period_start"] == workouts.data["period_end"] == "2026-06-09"
    summary = {item["label"]: item["value"] for item in workouts.data["metrics"]}
    assert summary["Workouts"] == 2 and summary["Total Duration"] == 75

    top_runs = await ask_day("Top 3 runs on 9 June 2026", "Top 3 runs on 2026-06-09")
    assert top_runs.template_id == "ranked_list"
    assert [row["value"] for row in top_runs.data["rows"]] == [45, 30]
    assert all("2026-06-09" in row["label"] for row in top_runs.data["rows"])

    for question, reason in [
        ("Show my last run on 2026-06-05", "no_matching_data"),
        ("Show my daily steps on 0001-01-01", "clarification_needed"),
        ("Why did I sleep badly on 9 June 2026?", "unsupported"),
    ]:
        for response in await ask_both(app, question, coverage=coverage, cache_mode="fresh"):
            assert response.template_id == "fallback"
            assert response.data["reason"] == reason
    assert_no_provider_calls(gateway)
