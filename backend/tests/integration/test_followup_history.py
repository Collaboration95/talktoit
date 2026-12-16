"""Integration tests for follow-up history, cache isolation, and fail-closed parents."""

from __future__ import annotations

import asyncio
import json
import shutil
from unittest.mock import Mock

import duckdb
import pytest
from httpx import ASGITransport, AsyncClient

from app.api.chat import _get_gateway
from app.cli import chat as chat_cli
from app.db.dataset_lifecycle import DatasetLifecycle
from app.llm import cache_keys
from app.llm.followup_history import SKIPPED_REQUEST_MESSAGE, UNUSABLE_PARENT_MESSAGE
from app.main import create_app
from app.state.app_state import AppStateRepository
from tests.integration import test_cli_database_identity as cli_id

databases = cli_id.databases
override_database = cli_id.override_database
RECENT_Q = "Show my last 2 workouts from 2026-06-05 to 2026-06-08"
SUMMARY_Q = "Show my training summary from 2026-06-05 to 2026-06-08"
EMPTY_RUNS_Q = "Show my recent runs on 8 June 2026"


def _clarifies(res) -> bool:
    return res.template_id == "fallback" and res.data["reason"] == "clarification_needed"


def _runs(res) -> list[str]:
    return [w["activity_type"] for w in res.data["workouts"]]


def _asker(channel, gateway, take):
    async def ask(question, expected=cli_id._PREPARED, **opts):
        res = await cli_id._ask_channel(channel, gateway, question, **opts)
        assert take() == expected
        return res

    return ask


def _add_legacy_fallback(repo: AppStateRepository, cid: str, question: str) -> str:
    body = json.dumps({"template_id": "fallback", "data": {"reason": "clarification_needed"}})
    plan = {"tool_name": "get_fallback_answer", "arguments": {"text": "Clarify."}}
    return repo.add_completed_turn(
        cid, question, body, "default", "deterministic_local", cache_keys.snapshot_plan(plan)
    )


@pytest.mark.parametrize("channel", ["http", "cli"])
async def test_edit_cache_isolation_and_canonical_reuse(databases, monkeypatch, channel):
    repo, _managed, _override, active, gateway = databases
    ask = _asker(channel, gateway, cli_id._instrument_answer_path(monkeypatch, gateway))

    ride = await ask("Show my last ride", cache_mode="fresh")
    assert ride.data["activity_type"] == "Cycling"
    identity = cache_keys.generation_identity(repo.get_provider_config())
    seeded_key = cache_keys.build_cache_key("exact", "Only runs", generation_identity=identity)
    ride_json = ride.model_dump_json(exclude={"metadata": {"turn_id"}})
    ride_plan = {"tool_name": "get_last_workout", "arguments": {"activity_type": "Cycling"}}
    repo.put_cached_response(seeded_key, active.id, ride_json, canonical_plan=ride_plan)
    for cid in (None, repo.create_conversation(f"{channel} empty", active.id)):
        assert _clarifies(await ask("Only runs", conversation_id=cid))

    first_run = await ask("Show my last run")
    exact_run = await ask("Show my last run", cli_id._EXACT)
    assert exact_run.metadata.provenance == "cached" and exact_run.data == first_run.data

    cid = repo.create_conversation(f"{channel} single", active.id)
    parent = await ask(RECENT_Q, conversation_id=cid)
    implicit = await ask("Only runs", conversation_id=cid)
    if channel == "http":
        assert implicit.metadata.provenance == "deterministic_local"
        assert _runs(implicit) == ["Running"]
    else:
        assert _clarifies(implicit)

    await ask("Show my last 2 runs from 2026-06-05 to 2026-06-08")
    if channel == "http":
        cid_c = repo.create_conversation("http canonical", active.id)
        cached_p = await ask(RECENT_Q, cli_id._EXACT, conversation_id=cid_c)
        assert cached_p.metadata.provenance == "cached"
        reused = await ask("Only runs", conversation_id=cid_c)
        assert reused.metadata.provenance == "cached" and _runs(reused) == ["Running"]

    explicit = await ask("Only runs", conversation_id=cid, parent_turn_id=parent.metadata.turn_id)
    assert explicit.metadata.provenance == "cached" and _runs(explicit) == ["Running"]
    with repo.session() as conn:
        row = conn.execute("SELECT hit_count FROM cache_entries WHERE cache_key = ?", [seeded_key])
        assert int(row.fetchone()[0]) == 0


@pytest.mark.parametrize("channel", ["http", "cli"])
async def test_invalid_and_fallback_parents_fail_closed_without_phantom_plan(
    databases, monkeypatch, channel
):
    repo, _managed, _override, active, gateway = databases
    ask = _asker(channel, gateway, cli_id._instrument_answer_path(monkeypatch, gateway))
    deny = Mock(side_effect=AssertionError("get_conversation_turn must not be called"))
    monkeypatch.setattr(AppStateRepository, "get_conversation_turn", deny)

    cid = repo.create_conversation(f"{channel} invalid", active.id)
    other_cid = repo.create_conversation(f"{channel} other", active.id)
    fb = await ask(EMPTY_RUNS_Q, conversation_id=cid)
    assert fb.data["reason"] == "no_matching_data"
    fb_plan = json.loads(str(repo.get_turn(fb.metadata.turn_id)["canonical_plan_json"]))
    assert fb_plan["tool_name"] == "get_recent_workouts"
    assert repo.conversation_plan_turns(cid, active.id) == []
    for pid in (fb.metadata.turn_id, None):
        assert _clarifies(await ask("Cycling only", conversation_id=cid, parent_turn_id=pid))

    stale = await ask("Show weekly steps from 2026-06-01 to 2026-06-03", conversation_id=cid)
    stale_id = stale.metadata.turn_id
    stale_plan = json.loads(str(repo.get_turn(stale_id)["canonical_plan_json"]))
    stale_plan["planner_contract"] = "typed-plan-v4"
    with repo.session() as conn:
        conn.execute(
            "UPDATE turns SET canonical_plan_json = ? WHERE id = ?",
            [json.dumps(stale_plan), stale_id],
        )
    other_id = (await ask(RECENT_Q, conversation_id=other_cid)).metadata.turn_id
    pending_id = repo.create_pending_turn(cid, RECENT_Q, "default")
    legacy_id = _add_legacy_fallback(repo, cid, "Top 5 runs by pace")
    bad_pids = [fb.metadata.turn_id, pending_id, stale_id, other_id, "tr_missing", legacy_id]
    for state in ("cancelled", "failed"):
        tid = repo.create_pending_turn(cid, RECENT_Q, "default")
        assert repo.terminate_turn(tid, state=state, message=state)
        bad_pids.append(tid)
    for tcid, pid in [*((cid, p) for p in bad_pids), (None, other_id)]:
        rejected = await ask("Show daily steps this week", conversation_id=tcid, parent_turn_id=pid)
        assert _clarifies(rejected)
        if tcid is not None:
            rid = rejected.metadata.turn_id
            assert repo.get_turn(rid)["canonical_plan_json"] is None
            reused = await ask("Compare to prior period", conversation_id=tcid, parent_turn_id=rid)
            assert _clarifies(reused)
            assert repo.get_turn(reused.metadata.turn_id)["canonical_plan_json"] is None


async def test_ambiguity_projection_independent_skip_and_cli_session(databases, monkeypatch):
    repo, _managed, _override, active, gateway = databases
    take = cli_id._instrument_answer_path(monkeypatch, gateway)
    http_ask, cli_ask = _asker("http", gateway, take), _asker("cli", gateway, take)

    cid = repo.create_conversation("History semantics", active.id)
    parent = await http_ask(RECENT_Q, conversation_id=cid)
    await http_ask(EMPTY_RUNS_Q, conversation_id=cid)
    repo.create_pending_turn(cid, "Still running", "default")
    pid = parent.metadata.turn_id
    rows = repo.conversation_plan_turns(cid, active.id)
    assert [r["id"] for r in rows] == [pid]
    assert set(rows[0]) == {"id", "question", "canonical_plan_json"}
    assert repo.conversation_plan_turns(cid, active.id, parent_turn_id=pid) == rows
    assert repo.conversation_plan_turns(cid, "ds_other") == []

    calls: list[str | None] = []
    orig = AppStateRepository.conversation_plan_turns

    def record_plan_read(self, *args, **kwargs):
        calls.append(kwargs.get("parent_turn_id"))
        return orig(self, *args, **kwargs)

    monkeypatch.setattr(AppStateRepository, "conversation_plan_turns", record_plan_read)
    for parent_arg, expected_calls in ((None, []), (pid, [pid, pid])):
        calls.clear()
        opts = {"conversation_id": cid, "parent_turn_id": parent_arg, "cache_mode": "fresh"}
        for ask_ch in (http_ask, cli_ask):
            assert (await ask_ch("Show my last run", **opts)).data["activity_type"] == "Running"
        assert calls == expected_calls

    for q in (SUMMARY_Q, "Top 5 runs by pace"):
        await http_ask(q, conversation_id=cid)
    assert repo.terminate_turn(
        repo.create_pending_turn(cid, "Cancelled", "default"), state="cancelled", message="No."
    )
    _add_legacy_fallback(repo, cid, "Legacy clarification question")
    expected = f"Which result should I use? Choose one: {RECENT_Q}; {SUMMARY_Q}."
    for follow_q in ("Cycling only", "Only runs"):
        ambig = await http_ask(follow_q, conversation_id=cid)
        assert _clarifies(ambig) and ambig.narrative == expected
        assert repo.get_turn(ambig.metadata.turn_id)["canonical_plan_json"] is None

    session = chat_cli._ChatSession()
    first = await cli_ask(EMPTY_RUNS_Q, session=session)
    assert first.template_id == "fallback" and session.parent_turn_id is None
    assert _clarifies(await cli_ask("Cycling only", session=session))
    cached = await cli_ask(RECENT_Q, cli_id._EXACT, session=session)
    assert session.parent_turn_id == cached.metadata.turn_id
    indep = await cli_ask("Show my last run", session=session, cache_mode="fresh")
    assert indep.data["activity_type"] == "Running"


def test_cli_stale_conversation_explicit_parent_fails_closed(databases, monkeypatch, capsys):
    repo, managed, _override, prior_active, gateway = databases
    take = cli_id._instrument_answer_path(monkeypatch, gateway)

    prior_cid = repo.create_conversation("Prior import", prior_active.id)
    prior_sleep, err = cli_id._run(
        capsys,
        None,
        "Show daily sleep from 2026-06-05 to 2026-06-09",
        "--conversation-id",
        prior_cid,
    )
    assert err == "" and prior_sleep["template_id"] == "trend_chart"
    prior_sleep_id = prior_sleep["metadata"]["turn_id"]
    assert prior_sleep_id
    prior_turns = repo.get_turns(prior_cid)
    assert take() == cli_id._SLEEP

    # Activate a distinct successor dataset so prior_cid belongs to a prior import.
    lifecycle = DatasetLifecycle(managed)
    with lifecycle.writer_lock():
        staging = lifecycle.new_staging()
        shutil.copyfile(managed, staging)
        with duckdb.connect(str(staging)) as conn:
            conn.execute("UPDATE workouts SET duration = 52.0 WHERE activity_type = 'Running'")
        new_active = repo.build_file_manifest(
            cli_id.FIXTURE,
            parser_version="v2-reimport",
            schema_version="1",
            worker_count=1,
            coverage_start=prior_active.coverage_start,
            coverage_end=prior_active.coverage_end,
            counts=prior_active.counts,
        )
        lifecycle.activate(staging, new_active, cli_id.FIXTURE.parent, repo)
    assert new_active.id != prior_active.id

    deny_turn = Mock(side_effect=AssertionError("get_conversation_turn must not be called"))
    monkeypatch.setattr(AppStateRepository, "get_conversation_turn", deny_turn)
    orig_plan_turns = AppStateRepository.conversation_plan_turns
    stale_cids = (prior_cid, "conv_missing")

    def guard_plan_turns(self, conversation_id, *args, **kwargs):
        if conversation_id in stale_cids:
            raise AssertionError(f"invalid conversation scope queried: {conversation_id}")
        return orig_plan_turns(self, conversation_id, *args, **kwargs)

    monkeypatch.setattr(AppStateRepository, "conversation_plan_turns", guard_plan_turns)

    def assert_rejected(res, *, turn_id_expected: bool):
        assert res["template_id"] == "fallback"
        assert res["data"]["reason"] == "clarification_needed"
        assert res["data"]["text"] == res["narrative"] == UNUSABLE_PARENT_MESSAGE
        assert res["metadata"]["provenance"] == "deterministic_local"
        assert res["metadata"]["dataset_version_id"] == new_active.id
        assert (res["metadata"]["turn_id"] is not None) is turn_id_expected
        assert "sleep" not in res["narrative"].lower()

    # 1. Explicit stale/missing conversation + uncached vague query must not probe provider/server.
    before_cache = cli_id._cache_snapshot(repo)
    before_convs = repo.list_conversations()
    for bad_cid in stale_cids:
        res, err = cli_id._run(
            capsys,
            None,
            "Is that normal?",
            "--conversation-id",
            bad_cid,
            "--parent-turn-id",
            prior_sleep_id,
        )
        assert_rejected(res, turn_id_expected=False)
        assert UNUSABLE_PARENT_MESSAGE in err and "answered independently" not in err
        assert take() == cli_id._EXACT
        assert cli_id._cache_snapshot(repo) == before_cache
        assert repo.get_turns(prior_cid) == prior_turns
        assert repo.get_turns("conv_missing") == []
        assert repo.list_conversations() == before_convs

    # 2. Warm exact/canonical cache on the new dataset and seed exact entries for vague/edit asks.
    warm_steps, err = cli_id._run(capsys, None, "Show daily steps this week")
    assert err == "" and warm_steps["template_id"] == "trend_chart"
    assert take() == cli_id._PREPARED
    warm_run, err = cli_id._run(capsys, None, "Show my last run")
    assert err == "" and warm_run["data"]["duration_minutes"] == 52.0
    assert take() == cli_id._PREPARED
    identity = cache_keys.generation_identity(repo.get_provider_config())
    run_plan = {"tool_name": "get_last_workout", "arguments": {"activity_type": "Running"}}
    run_payload = json.dumps(warm_run)
    for seeded_q in ("Is that normal?", "Only runs"):
        seeded_key = cache_keys.build_cache_key("exact", seeded_q, generation_identity=identity)
        repo.put_cached_response(seeded_key, new_active.id, run_payload, canonical_plan=run_plan)

    # 3. With warm/seeded cache, explicit stale/missing scopes still fail closed without cache hits.
    before_cache = cli_id._cache_snapshot(repo)
    for bad_cid in stale_cids:
        for question, extra in (
            ("Is that normal?", ()),
            ("Show daily steps this week", ()),
            ("Show daily steps this week", ("--cache-mode", "fresh")),
            ("Only runs", ()),
        ):
            res, err = cli_id._run(
                capsys,
                None,
                question,
                "--conversation-id",
                bad_cid,
                "--parent-turn-id",
                prior_sleep_id,
                *extra,
            )
            assert_rejected(res, turn_id_expected=False)
            assert UNUSABLE_PARENT_MESSAGE in err and "answered independently" not in err
            assert take() == cli_id._EXACT
            assert cli_id._cache_snapshot(repo) == before_cache
            assert repo.get_turns(prior_cid) == prior_turns
            assert repo.get_turns("conv_missing") == []

    # 4. Omitted parent on stale/missing conversation keeps warn + independent answer on new import.
    for bad_cid in stale_cids:
        run_res, err = cli_id._run(
            capsys, None, "Show my last run", "--conversation-id", bad_cid, "--cache-mode", "fresh"
        )
        assert run_res["template_id"] == "workout_card"
        assert run_res["data"]["duration_minutes"] == 52.0
        assert run_res["metadata"]["dataset_version_id"] == new_active.id
        assert run_res["metadata"]["turn_id"] is None
        assert "different import" in err and "answered independently" in err
        assert take() == cli_id._PREPARED

        steps_res, err = cli_id._run(
            capsys, None, "Show daily steps this week", "--conversation-id", bad_cid
        )
        assert steps_res["template_id"] == "trend_chart"
        assert steps_res["metadata"]["dataset_version_id"] == new_active.id
        assert steps_res["metadata"]["turn_id"] is None
        assert "different import" in err and "answered independently" in err
        assert take() == cli_id._EXACT
        assert repo.get_turns(prior_cid) == prior_turns
        assert repo.get_turns("conv_missing") == []

    # 5. Wrong parent ID in an active conversation fails closed without leaking prior data or cache.
    active_cid = repo.create_conversation("Active import", new_active.id)
    other_active_cid = repo.create_conversation("Other active", new_active.id)
    other_turn, err = cli_id._run(
        capsys, None, "Show my last run", "--conversation-id", other_active_cid
    )
    assert err == "" and other_turn["metadata"]["turn_id"]
    assert take() == cli_id._EXACT
    before_cache = cli_id._cache_snapshot(repo)
    for wrong_pid in (prior_sleep_id, other_turn["metadata"]["turn_id"], "tr_missing"):
        for question in ("Is that normal?", "Show daily steps this week", "Only runs"):
            res, err = cli_id._run(
                capsys,
                None,
                question,
                "--conversation-id",
                active_cid,
                "--parent-turn-id",
                wrong_pid,
            )
            assert err == ""
            assert_rejected(res, turn_id_expected=True)
            assert repo.get_turn(res["metadata"]["turn_id"])["canonical_plan_json"] is None
            assert take() == cli_id._PREPARED
            assert cli_id._cache_snapshot(repo) == before_cache

    # 6. HTTP missing/stale conversations remain scoped 409 with or without parent_turn_id.
    app = create_app()
    app.dependency_overrides[_get_gateway] = lambda: gateway
    before_cache = cli_id._cache_snapshot(repo)

    async def assert_http_409() -> None:
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            for bad_cid in stale_cids:
                for pid in (None, prior_sleep_id):
                    payload = {"question": "Is that normal?", "conversation_id": bad_cid}
                    if pid is not None:
                        payload["parent_turn_id"] = pid
                    http_res = await client.post("/api/chat", json=payload)
                    assert http_res.status_code == 409
                    assert http_res.json()["detail"]["code"] == "data_unavailable"
                    assert take() == cli_id._EXACT

    asyncio.run(assert_http_409())
    assert cli_id._cache_snapshot(repo) == before_cache
    assert repo.get_turns(prior_cid) == prior_turns


def _assert_no_resolved_parent(response_or_dict: object) -> None:
    if isinstance(response_or_dict, dict):
        meta = response_or_dict["metadata"]
        assert "resolved_parent_turn_id" not in meta
        return
    meta = json.loads(response_or_dict.model_dump_json())["metadata"]  # type: ignore[union-attr]
    assert response_or_dict.metadata.resolved_parent_turn_id is None  # type: ignore[union-attr]
    assert "resolved_parent_turn_id" not in meta


@pytest.mark.usefixtures("override_database")
@pytest.mark.parametrize("channel", ["http", "cli"])
async def test_resolved_parent_turn_id_http_cli_parity_reopen_and_negatives(
    databases, monkeypatch, capsys, channel
):
    """Server-resolved parent attribution binds only for successful local follow-up edits."""
    repo, _managed, override, active, gateway = databases
    take = cli_id._instrument_answer_path(monkeypatch, gateway)
    ask = _asker(channel, gateway, take)

    assert repo.schema_version() == 9

    # 1. Explicit follow-up edit, chained follow-up edit, and independent prompt with valid parent.
    cid = repo.create_conversation(f"{channel} parent link", active.id)
    summary = await ask(SUMMARY_Q, conversation_id=cid)
    _assert_no_resolved_parent(summary)
    summary_id = summary.metadata.turn_id
    assert summary_id

    runs_only = await ask("Only runs", conversation_id=cid, parent_turn_id=summary_id)
    assert runs_only.template_id == "period_summary"
    assert runs_only.metadata.provenance == "deterministic_local"
    assert runs_only.metadata.resolved_parent_turn_id == summary_id
    assert (
        json.loads(runs_only.model_dump_json())["metadata"]["resolved_parent_turn_id"] == summary_id
    )
    runs_only_id = runs_only.metadata.turn_id
    assert runs_only_id and runs_only_id != summary_id

    chained = await ask(
        "Compare to previous period", conversation_id=cid, parent_turn_id=runs_only_id
    )
    assert chained.template_id == "comparison"
    assert chained.metadata.resolved_parent_turn_id == runs_only_id

    # Independent prompt sent while a valid parent_turn_id is selected must NOT emit parent link.
    independent = await ask("Show my last run", conversation_id=cid, parent_turn_id=summary_id)
    assert independent.template_id == "workout_card"
    _assert_no_resolved_parent(independent)

    # Empty follow-up edit (no matching workouts) returns fallback and must NOT emit parent link.
    recent_empty = await ask(
        "Show my last 2 workouts from 2026-06-05 to 2026-06-05", conversation_id=cid
    )
    assert recent_empty.template_id == "recent_workouts"
    no_rides = await ask(
        "Only rides", conversation_id=cid, parent_turn_id=recent_empty.metadata.turn_id
    )
    assert no_rides.template_id == "fallback" and no_rides.data["reason"] == "no_matching_data"
    _assert_no_resolved_parent(no_rides)

    # Tool dispatch exception during a follow-up edit returns fallback and must NOT emit parent.
    from app.llm.orchestrator import ChatOrchestrator

    orig_dispatch = ChatOrchestrator._dispatch_tool
    monkeypatch.setattr(
        ChatOrchestrator,
        "_dispatch_tool",
        Mock(side_effect=RuntimeError("synthetic query failure")),
    )
    failed_edit = await ask(
        "Only rides",
        conversation_id=cid,
        parent_turn_id=summary_id,
        cache_mode="fresh",
    )
    assert failed_edit.template_id == "fallback" and failed_edit.metadata.provenance == "fallback"
    _assert_no_resolved_parent(failed_edit)
    monkeypatch.setattr(ChatOrchestrator, "_dispatch_tool", orig_dispatch)

    # Sleep guidance fallback and invalid/cross-conversation parent never emit parent link.
    sleep_parent = await ask(
        "Show daily sleep from 2026-06-05 to 2026-06-09", cli_id._SLEEP, conversation_id=cid
    )
    sleep_id = sleep_parent.metadata.turn_id
    assert sleep_id
    _assert_no_resolved_parent(sleep_parent)
    sleep_guided = await ask("Is that normal?", conversation_id=cid, parent_turn_id=sleep_id)
    assert sleep_guided.template_id == "fallback"
    _assert_no_resolved_parent(sleep_guided)

    # Sleep regroup IS a real local follow-up edit and emits sleep_id.
    sleep_weekly = await ask("By week", conversation_id=cid, parent_turn_id=sleep_id)
    assert sleep_weekly.template_id == "trend_chart"
    assert sleep_weekly.metadata.resolved_parent_turn_id == sleep_id

    # Cross-conversation explicit parent fails closed without emitting parent link.
    other_cid = repo.create_conversation(f"{channel} other", active.id)
    cross_rejected = await ask("Only runs", conversation_id=other_cid, parent_turn_id=summary_id)
    assert _clarifies(cross_rejected)
    _assert_no_resolved_parent(cross_rejected)

    # Standalone & unbound external DB requests never emit resolved_parent_turn_id.
    standalone = await ask("Show my last run")
    _assert_no_resolved_parent(standalone)
    if channel == "cli":
        cli_args = chat_cli._parse_args(
            [
                "--question",
                "Only runs",
                "--json",
                "--conversation-id",
                cid,
                "--parent-turn-id",
                summary_id,
            ]
        )
        assert await chat_cli._run_chat(cli_args) == 0
        captured = capsys.readouterr()
        assert captured.err == ""
        cli_json = json.loads(captured.out)
        assert cli_json["metadata"]["resolved_parent_turn_id"] == summary_id
        assert take() == cli_id._PREPARED

        ext_args = chat_cli._parse_args(
            [
                "--question",
                "Only runs",
                "--json",
                "--db-path",
                str(override),
                "--conversation-id",
                cid,
                "--parent-turn-id",
                summary_id,
            ]
        )
        assert await chat_cli._run_chat(ext_args) == 0
        ext_json = json.loads(capsys.readouterr().out)
        _assert_no_resolved_parent(ext_json)
        assert take() == cli_id._PREPARED

        # Interactive CLI session binds follow-up edits and omits independent prompts.
        session = chat_cli._ChatSession()
        s_parent = await ask(RECENT_Q, conversation_id=None, session=session)
        _assert_no_resolved_parent(s_parent)
        s_child = await ask("Only runs", conversation_id=None, session=session)
        assert s_child.metadata.resolved_parent_turn_id == s_parent.metadata.turn_id
        s_indep = await ask("Show my last run", conversation_id=None, session=session)
        _assert_no_resolved_parent(s_indep)

    # Legacy stored turn without resolved_parent_turn_id remains readable alongside new turns.
    legacy_raw = json.dumps(
        {
            "template_id": "workout_card",
            "data": standalone.data,
            "narrative": standalone.narrative,
            "metadata": {
                "api_version": "v1",
                "provenance": "deterministic_local",
                "dataset_version_id": active.id,
                "turn_id": "tr_legacy_turn",
            },
        }
    )
    repo.add_completed_turn(cid, "Legacy run", legacy_raw, "default", "deterministic_local")

    # Reopen stored turns over HTTP /api/conversations/{cid}/turns and verify exact persistence.
    app = create_app()
    app.dependency_overrides[_get_gateway] = lambda: gateway
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        reopened = await client.get(f"/api/conversations/{cid}/turns")
    assert reopened.status_code == 200
    by_id = {row["id"]: json.loads(row["response_json"]) for row in reopened.json()}
    assert "resolved_parent_turn_id" not in by_id[summary_id]["metadata"]
    assert by_id[runs_only_id]["metadata"]["resolved_parent_turn_id"] == summary_id
    assert by_id[chained.metadata.turn_id]["metadata"]["resolved_parent_turn_id"] == runs_only_id
    assert "resolved_parent_turn_id" not in by_id[independent.metadata.turn_id]["metadata"]
    assert "resolved_parent_turn_id" not in by_id[no_rides.metadata.turn_id]["metadata"]
    assert "resolved_parent_turn_id" not in by_id[failed_edit.metadata.turn_id]["metadata"]
    assert "resolved_parent_turn_id" not in by_id[sleep_guided.metadata.turn_id]["metadata"]
    assert by_id[sleep_weekly.metadata.turn_id]["metadata"]["resolved_parent_turn_id"] == sleep_id

    # Missing/unidentifiable turn id or mismatched executed_plan must omit resolved_parent_turn_id.
    orig_plan_turns = AppStateRepository.conversation_plan_turns

    def blank_id_turns(self, *args, **kwargs):
        return [{**row, "id": "  "} for row in orig_plan_turns(self, *args, **kwargs)]

    monkeypatch.setattr(AppStateRepository, "conversation_plan_turns", blank_id_turns)
    if channel == "http":
        unidentified_cid = repo.create_conversation("Unidentified", active.id)
        p_turn = await ask(RECENT_Q, conversation_id=unidentified_cid)
        assert p_turn.metadata.turn_id
        unid_edit = await ask("Only runs", conversation_id=unidentified_cid)
        assert unid_edit.template_id == "recent_workouts"
        _assert_no_resolved_parent(unid_edit)
    monkeypatch.setattr(AppStateRepository, "conversation_plan_turns", orig_plan_turns)

    orig_answer = ChatOrchestrator.answer

    async def drifted_answer(self, question, **kwargs):
        res = await orig_answer(self, question, **kwargs)
        self.executed_plan = {"tool_name": "get_last_workout", "arguments": {}}
        return res

    monkeypatch.setattr(ChatOrchestrator, "answer", drifted_answer)
    drifted = await ask(
        "Only runs", conversation_id=cid, parent_turn_id=summary_id, cache_mode="fresh"
    )
    assert drifted.template_id == "period_summary"
    _assert_no_resolved_parent(drifted)
    monkeypatch.setattr(ChatOrchestrator, "answer", orig_answer)


@pytest.mark.parametrize("channel", ["http", "cli"])
async def test_resolved_parent_cache_isolation_and_poisoned_entries(
    databases, monkeypatch, channel
):
    """Exact, canonical, and poisoned cache entries never leak or retain parent attribution."""
    repo, _managed, _override, active, gateway = databases
    take = cli_id._instrument_answer_path(monkeypatch, gateway)
    ask = _asker(channel, gateway, take)
    identity = cache_keys.generation_identity(repo.get_provider_config())

    # Warm exact and canonical cache for "Show my last 2 runs from 2026-06-05 to 2026-06-08".
    runs_q = "Show my last 2 runs from 2026-06-05 to 2026-06-08"
    warmed = await ask(runs_q)
    _assert_no_resolved_parent(warmed)
    exact_key = cache_keys.build_cache_key("exact", runs_q, generation_identity=identity)
    runs_plan = {
        "tool_name": "get_recent_workouts",
        "arguments": {
            "n": 2,
            "activity_type": "Running",
            "start_date": "2026-06-05",
            "end_date": "2026-06-08",
        },
    }
    canon_key = cache_keys.build_cache_key("canonical", runs_plan, generation_identity=identity)

    # Poison BOTH exact and canonical cache rows with fake turn_id and resolved_parent_turn_id.
    poisoned_payload = json.loads(warmed.model_dump_json())
    poisoned_payload["metadata"]["turn_id"] = "tr_poison_turn"
    poisoned_payload["metadata"]["resolved_parent_turn_id"] = "tr_poison_parent"
    poisoned_json = json.dumps(poisoned_payload)
    with repo.session() as conn:
        conn.execute(
            "UPDATE cache_entries SET response_json = ? WHERE cache_key IN (?, ?)",
            [poisoned_json, exact_key, canon_key],
        )

    # 1. Exact cache hit on independent request scrubs poisoned IDs and rewrites cache cleanly.
    exact_hit = await ask(runs_q, cli_id._EXACT)
    assert exact_hit.metadata.provenance == "cached"
    assert exact_hit.metadata.turn_id is None
    _assert_no_resolved_parent(exact_hit)
    with repo.session() as conn:
        for row in conn.execute(
            "SELECT response_json FROM cache_entries WHERE cache_key IN (?, ?)",
            [exact_key, canon_key],
        ).fetchall():
            assert "tr_poison_turn" not in row["response_json"]
            assert "tr_poison_parent" not in row["response_json"]
            assert "resolved_parent_turn_id" not in json.loads(row["response_json"])["metadata"]

    # 2. Re-poison canonical cache and hit via a follow-up edit: bind REAL parent, never poison.
    with repo.session() as conn:
        conn.execute(
            "UPDATE cache_entries SET response_json = ? WHERE cache_key = ?",
            [poisoned_json, canon_key],
        )
    cid = repo.create_conversation(f"{channel} poisoned canon", active.id)
    parent = await ask(RECENT_Q, conversation_id=cid)
    parent_id = parent.metadata.turn_id
    assert parent_id
    edit_hit = await ask("Only runs", conversation_id=cid, parent_turn_id=parent_id)
    assert edit_hit.metadata.provenance == "cached" and _runs(edit_hit) == ["Running"]
    assert edit_hit.metadata.resolved_parent_turn_id == parent_id
    assert "tr_poison_parent" not in edit_hit.model_dump_json()

    # 3. Canonical cache hit on a differently worded independent request scrubs and rewrites cache.
    canon_indep = await ask("List my last 2 runs from 2026-06-05 to 2026-06-08")
    assert canon_indep.metadata.provenance == "cached"
    _assert_no_resolved_parent(canon_indep)
    with repo.session() as conn:
        row = conn.execute(
            "SELECT response_json FROM cache_entries WHERE cache_key = ?", [canon_key]
        ).fetchone()
        assert "tr_poison_parent" not in row["response_json"]
        assert "resolved_parent_turn_id" not in json.loads(row["response_json"])["metadata"]

    # 4. Poisoned non-string resolved_parent_turn_id in exact cache is rejected and overwritten.
    bad_type = json.loads(warmed.model_dump_json())
    bad_type["metadata"]["resolved_parent_turn_id"] = 12345
    with repo.session() as conn:
        conn.execute(
            "UPDATE cache_entries SET response_json = ? WHERE cache_key = ?",
            [json.dumps(bad_type), exact_key],
        )
    repaired = await ask(runs_q)
    assert repaired.metadata.provenance == "cached"  # fell through exact to clean canonical
    _assert_no_resolved_parent(repaired)
    with repo.session() as conn:
        row = conn.execute(
            "SELECT response_json FROM cache_entries WHERE cache_key = ?", [exact_key]
        ).fetchone()
        assert "12345" not in row["response_json"]
        assert "resolved_parent_turn_id" not in json.loads(row["response_json"])["metadata"]

    # 5. Poisoned non-string resolved_parent_turn_id in canonical cache is rejected on follow-up
    #    edit (falls through to local execution with real parent) and repaired on independent ask.
    with repo.session() as conn:
        conn.execute(
            "UPDATE cache_entries SET response_json = ? WHERE cache_key = ?",
            [json.dumps(bad_type), canon_key],
        )
    edit_miss = await ask("Only runs", conversation_id=cid, parent_turn_id=parent_id)
    assert edit_miss.metadata.provenance == "deterministic_local"
    assert _runs(edit_miss) == ["Running"]
    assert edit_miss.metadata.resolved_parent_turn_id == parent_id
    assert "12345" not in edit_miss.model_dump_json()

    repaired_canon = await ask("Show me my last 2 runs from 2026-06-05 to 2026-06-08")
    assert _runs(repaired_canon) == ["Running"]
    _assert_no_resolved_parent(repaired_canon)
    with repo.session() as conn:
        row = conn.execute(
            "SELECT response_json FROM cache_entries WHERE cache_key = ?", [canon_key]
        ).fetchone()
        assert "12345" not in row["response_json"]
        assert "resolved_parent_turn_id" not in json.loads(row["response_json"])["metadata"]


async def test_resolved_parent_semantic_cache_same_and_cross_context_isolation(
    databases, monkeypatch
):
    """Semantic cache never leaks another turn's parent ID and binds only local resolved parents."""
    repo, _managed, _override, active, gateway = databases
    take = cli_id._instrument_answer_path(monkeypatch, gateway)
    http_ask = _asker("http", gateway, take)

    # Conversation A: Turn A1 (parent) -> Turn A2 (implicit follow-up "Only runs" -> parent A1).
    cid_a = repo.create_conversation("Conv A", active.id)
    a1 = await http_ask(RECENT_Q, conversation_id=cid_a)
    a1_id = a1.metadata.turn_id
    assert a1_id
    _assert_no_resolved_parent(a1)

    a2 = await http_ask("Only runs", conversation_id=cid_a)
    assert a2.metadata.provenance == "deterministic_local" and _runs(a2) == ["Running"]
    assert a2.metadata.resolved_parent_turn_id == a1_id
    assert repo.cache_usage()["entries"] >= 1
    with repo.session() as conn:
        for row in conn.execute("SELECT response_json FROM cache_entries").fetchall():
            assert a1_id not in row["response_json"]
            assert a2.metadata.turn_id not in row["response_json"]

    # Ambiguous follow-up in Conv A (now 2 completed plans) must clarify without parent attribution.
    ambig = await http_ask("Cycling only", conversation_id=cid_a)
    assert _clarifies(ambig)
    _assert_no_resolved_parent(ambig)

    # Clear exact/canonical cache so semantic cache serves from Conv A's stored follow-up Turn A2.
    repo.clear_cache()

    # 1. Cross-conversation implicit follow-up in Conv B hits semantic cache on A2:
    #    must scrub A1/A2 and bind Conv B's OWN resolved parent B1.
    cid_b = repo.create_conversation("Conv B", active.id)
    b1 = await http_ask(RECENT_Q, conversation_id=cid_b)
    b1_id = b1.metadata.turn_id
    assert b1_id and b1_id != a1_id
    repo.clear_cache()

    b2 = await http_ask("Only runs", conversation_id=cid_b)
    assert b2.metadata.provenance == "semantic_cached" and _runs(b2) == ["Running"]
    assert b2.metadata.resolved_parent_turn_id == b1_id
    assert b2.metadata.resolved_parent_turn_id != a1_id
    assert a1_id not in b2.model_dump_json()

    # 2. Independent prompts (standalone, cross-conversation Conv C, same-conversation Conv A)
    #    hitting semantic cache on a stored follow-up turn must NEVER inherit A1 or B1.
    repo.clear_cache()
    cid_c = repo.create_conversation("Conv C", active.id)
    for target_cid, q in (
        (None, "Show my last 2 runs from 2026-06-05 to 2026-06-08"),
        (cid_c, "List my last 2 runs from 2026-06-05 to 2026-06-08"),
        (cid_a, "Show me my last 2 runs from 2026-06-05 to 2026-06-08"),
    ):
        repo.clear_cache()
        res = await http_ask(q, conversation_id=target_cid)
        assert res.metadata.provenance == "semantic_cached" and _runs(res) == ["Running"]
        _assert_no_resolved_parent(res)
        assert a1_id not in res.model_dump_json() and b1_id not in res.model_dump_json()
        with repo.session() as conn:
            for row in conn.execute("SELECT response_json FROM cache_entries").fetchall():
                assert a1_id not in row["response_json"]
                assert b1_id not in row["response_json"]
                assert "resolved_parent_turn_id" not in json.loads(row["response_json"])["metadata"]


_WEEK = "from 2026-06-01 to 2026-06-07"
# Totals for 1 to 7 June saved under chat-cache-v23 and typed-plan-v9, exactly as the
# planner then stored them. A provider plan that kept its question's source and workout
# type, and the "Only runs" plan, keep their own scope.
_OUTDATED_TOTALS = {
    "unfiltered swimming": ("Show my swimming training volume last week", None),
    "dropped strength": ("Show my strength training volume last week", None),
    "second activity dropped": ("How many runs and rides last week?", "Cycling"),
    "latest run as a total": ("How many minutes was my last run last week?", "Running"),
    "provider dropped source": ("How many Strava runs did I do last week?", "Running"),
    "provider dropped swimming": ("How did my swimming go in the first week of June?", None),
}
_CURRENT_TOTALS = {
    "all workouts": ("Show my training summary last week", None),
    "runs": ("How many runs last week?", "Running"),
    "provider swimming": ("How did my swimming go in the first week of June?", "Swimming"),
    "chained only runs": ("Only runs", "Running"),
}


def _add_v23_total(repo, cid, question, activity, body, outcome="deterministic_local") -> str:
    args = {"start_date": "2026-06-01", "end_date": "2026-06-07"}
    if activity is not None:
        args["activity_type"] = activity
    plan = cache_keys.snapshot_plan({"tool_name": "get_period_summary", "arguments": args})
    return repo.add_completed_turn(cid, question, body, "default", outcome, plan)


def _plan_of(repo, res) -> tuple[str, str | None] | None:
    raw = repo.get_turn(res.metadata.turn_id)["canonical_plan_json"]
    if raw is None:
        return None
    plan = json.loads(raw)
    return plan["tool_name"], plan["arguments"].get("activity_type")


@pytest.mark.parametrize("channel", ["http", "cli"])
async def test_selected_totals_with_an_outdated_scope_are_never_edited(
    databases, monkeypatch, channel
):
    repo, _managed, _override, active, gateway = databases
    take = cli_id._instrument_answer_path(monkeypatch, gateway)
    ask, cli_ask = _asker(channel, gateway, take), _asker("cli", gateway, take)
    body = (await ask(f"Show my training summary {_WEEK}", cache_mode="fresh")).model_dump_json()
    cid = repo.create_conversation(f"{channel} saved totals", active.id)
    totals = {**_OUTDATED_TOTALS, **_CURRENT_TOTALS}
    turns = {name: _add_v23_total(repo, cid, q, a, body) for name, (q, a) in totals.items()}
    hrv = await ask("Show daily HRV from 2026-06-01 to 2026-06-10", conversation_id=cid)
    saved = {tid: repo.get_turn(tid) for tid in turns.values()}
    repo.set_provider_config({"provider": "local", "litert_model": "synthetic:other"})

    for name, tid in turns.items():
        activity = totals[name][1]
        for edit, expected in (
            ("Compare to previous period", ("get_comparison", activity)),
            ("Only rides", ("get_period_summary", "Cycling")),
        ):
            res = await ask(edit, conversation_id=cid, parent_turn_id=tid)
            if name in _OUTDATED_TOTALS:
                assert _clarifies(res) and res.data["text"] == UNUSABLE_PARENT_MESSAGE, name
                assert _plan_of(repo, res) is None
            else:
                assert _plan_of(repo, res) == expected, name
    weekly = await ask("By week", conversation_id=cid, parent_turn_id=hrv.metadata.turn_id)
    assert weekly.template_id == "trend_chart" and weekly.data["granularity"] == "week"
    session = chat_cli._ChatSession(cid, turns["unfiltered swimming"], active.id)
    interactive = await cli_ask("Compare to previous period", session=session)
    assert interactive.data["text"] == UNUSABLE_PARENT_MESSAGE
    assert {tid: repo.get_turn(tid) for tid in turns.values()} == saved


@pytest.mark.parametrize("outdated_last", [True, False])
async def test_unselected_edit_never_moves_past_an_outdated_total(
    databases, monkeypatch, outdated_last
):
    repo, _managed, _override, active, gateway = databases
    ask = _asker("http", gateway, cli_id._instrument_answer_path(monkeypatch, gateway))
    body = (await ask(f"Show my training summary {_WEEK}", cache_mode="fresh")).model_dump_json()
    runs_q, swim_q = _CURRENT_TOTALS["runs"][0], _OUTDATED_TOTALS["unfiltered swimming"][0]
    pair = [(runs_q, "Running"), (swim_q, None)]
    cid, only_outdated = (repo.create_conversation(t, active.id) for t in ("pair", "outdated"))
    for question, activity in pair if outdated_last else pair[::-1]:
        _add_v23_total(repo, cid, question, activity, body)
    _add_v23_total(repo, only_outdated, swim_q, None, body)

    for edit in ("Compare to previous period", "Only rides"):
        res = await ask(edit, conversation_id=cid)
        assert _clarifies(res) and _plan_of(repo, res) is None
        guidance = f"Use “Ask about this answer” on “{runs_q}” to apply this change."
        assert res.data["text"] == guidance
        res = await ask(edit, conversation_id=only_outdated)
        assert res.data["text"] == UNUSABLE_PARENT_MESSAGE and _plan_of(repo, res) is None
    fresh = await ask(runs_q, conversation_id=only_outdated, cache_mode="fresh")
    assert _plan_of(repo, fresh) == ("get_period_summary", "Running")


async def test_cache_version_bump_alone_still_trusts_an_outdated_parent(databases, monkeypatch):
    repo, _managed, _override, active, gateway = databases
    ask = _asker("http", gateway, cli_id._instrument_answer_path(monkeypatch, gateway))
    question = _OUTDATED_TOTALS["latest run as a total"][0]
    # Before 0623549 this question was answered with last week's runs.
    total = await ask("How many runs last week?", cache_mode="fresh")
    cid = repo.create_conversation("v23 latest run", active.id)
    tid = _add_v23_total(repo, cid, question, "Running", total.model_dump_json())
    config = repo.get_provider_config()
    with monkeypatch.context() as patch:
        patch.setattr(cache_keys, "CACHE_KEY_VERSION", "chat-cache-v23")
        key = cache_keys.build_cache_key(
            "exact", question, generation_identity=cache_keys.generation_identity(config)
        )
    stale_plan = json.loads(repo.get_turn(tid)["canonical_plan_json"])
    repo.put_cached_response(key, active.id, total.model_dump_json(), canonical_plan=stale_plan)

    # The live identity drops the saved v23 exact answer, but history parents ignore it.
    assert cache_keys.CACHE_KEY_VERSION == "chat-cache-v27"
    card = await ask(question)
    assert card.template_id == "workout_card" and card.metadata.provenance == "deterministic_local"
    assert cache_keys.trusted_snapshot_plan(repo.get_turn(tid)["canonical_plan_json"])
    edit = await ask("Compare to previous period", conversation_id=cid, parent_turn_id=tid)
    assert edit.data["text"] == UNUSABLE_PARENT_MESSAGE


async def test_unselected_edit_never_skips_a_later_failed_question(databases, monkeypatch):
    repo, _managed, _override, active, gateway = databases
    ask = _asker("http", gateway, cli_id._instrument_answer_path(monkeypatch, gateway))
    total_q = "How many steps did I take in June 2026?"
    missing_q = "How many steps did I take on May 20, 2026?"
    cid = repo.create_conversation("Skipped question", active.id)
    total = await ask(total_q, conversation_id=cid)
    missing = await ask(missing_q, conversation_id=cid)
    assert total.template_id == "step_total" and missing.data["reason"] == "no_matching_data"
    saved = repo.get_turns(cid)
    rows = repo.conversation_plan_turns(cid, active.id, include_failed=True)
    assert [row["cache_outcome"] for row in rows] == ["deterministic_local", "fallback"]
    assert set(rows[0]) == {"id", "question", "canonical_plan_json", "cache_outcome"}
    reads, orig = [], AppStateRepository.conversation_plan_turns

    def record_read(self, *args, **kwargs):
        reads.append(kwargs.get("include_failed"))
        return orig(self, *args, **kwargs)

    monkeypatch.setattr(AppStateRepository, "conversation_plan_turns", record_read)
    # Repeating the edit asks again; the refusals never become parents.
    for edit in ("By week", "By week", "Compare to previous period"):
        res = await ask(edit, conversation_id=cid)
        assert _clarifies(res) and res.data["text"] == SKIPPED_REQUEST_MESSAGE
        assert res.metadata.resolved_parent_turn_id is None
        assert repo.get_turn(res.metadata.turn_id)["canonical_plan_json"] is None
    assert reads == [True, True, True]
    assert repo.get_turns(cid)[: len(saved)] == saved
    weekly = await ask("By week", conversation_id=cid, parent_turn_id=total.metadata.turn_id)
    assert weekly.data["granularity"] == "week" and reads[-1] is False
    assert weekly.metadata.resolved_parent_turn_id == total.metadata.turn_id

    # A failed question before the answer, or a failed edit after it, is not skipped.
    one_run = "Show my last 2 workouts from 2026-06-05 to 2026-06-05"
    sequences = ((missing_q, total_q, "By week", 1), (one_run, "Only rides", "Only runs", 0))
    asked = []
    for first, second, edit, parent in sequences:
        cid = repo.create_conversation(f"Not skipped: {edit}", active.id)
        asked = [await ask(q, conversation_id=cid, cache_mode="fresh") for q in (first, second)]
        res = await ask(edit, conversation_id=cid)
        assert not _clarifies(res)
        assert res.metadata.resolved_parent_turn_id == asked[parent].metadata.turn_id
    # The failed edit was a real lookup that saved its plan, not a clarification.
    assert len(asked) == 2
    assert asked[1].data["reason"] == "no_matching_data"
    failed_turn_id = asked[1].metadata.turn_id
    assert failed_turn_id is not None
    failed_turn = repo.get_turn(failed_turn_id)
    assert failed_turn is not None
    failed_plan = failed_turn["canonical_plan_json"]
    assert failed_plan is not None
    assert json.loads(failed_plan)["tool_name"] == "get_recent_workouts"


@pytest.mark.parametrize(
    ("first_q", "source_q", "eligible_compare"),
    [
        (
            "How many steps did I take in June 2026?",
            "How many steps did my iPhone count last week?",
            False,
        ),
        (
            "Show daily steps from 2026-06-01 to 2026-06-10",
            "How many steps did my Apple Watch record in June 2026?",
            True,
        ),
        (
            "How many steps did I take in June 2026?",
            "Show only iPhone steps last week",
            False,
        ),
        (
            "How many steps did I take in June 2026?",
            "Filter to Apple Watch steps in May 2026",
            False,
        ),
        (
            "How many steps did I take in June 2026?",
            "Show my iPhone steps last week instead",
            False,
        ),
        (
            "How many steps did I take in June 2026?",
            "How many steps did my iPhone count this weekend?",
            False,
        ),
        (
            "Show daily steps from 2026-06-01 to 2026-06-10",
            "Show steps that my iPhone counted last week",
            True,
        ),
    ],
)
async def test_unselected_edit_never_skips_a_later_refused_source_request(
    databases, monkeypatch, first_q, source_q, eligible_compare
):
    repo, _managed, _override, active, gateway = databases
    take = cli_id._instrument_answer_path(monkeypatch, gateway)
    ask, cli_ask = _asker("http", gateway, take), _asker("cli", gateway, take)

    cid = repo.create_conversation(f"Source skip: {first_q}", active.id)
    first = await ask(first_q, conversation_id=cid)
    refused = await ask(source_q, conversation_id=cid)
    assert first.template_id in {"step_total", "trend_chart"}
    assert _clarifies(refused) and refused.metadata.provenance == "fallback"
    refused_turn = repo.get_turn(refused.metadata.turn_id)
    assert cache_keys.trusted_snapshot_plan(refused_turn["canonical_plan_json"])
    assert json.loads(refused_turn["canonical_plan_json"])["tool_name"] == "get_fallback_answer"

    cache_before = cli_id._cache_snapshot(repo)
    reads, orig = [], AppStateRepository.conversation_plan_turns
    cache_ops: list[str] = []
    orig_get_cache = AppStateRepository.get_cached_entry
    orig_put_cache = AppStateRepository.put_cached_response
    orig_semantic = AppStateRepository.semantic_turns

    def record_read(self, *args, **kwargs):
        reads.append((kwargs.get("parent_turn_id"), kwargs.get("include_failed")))
        return orig(self, *args, **kwargs)

    def record_get_cache(self, *args, **kwargs):
        cache_ops.append("get")
        return orig_get_cache(self, *args, **kwargs)

    def record_put_cache(self, *args, **kwargs):
        cache_ops.append("put")
        return orig_put_cache(self, *args, **kwargs)

    def record_semantic(self, *args, **kwargs):
        cache_ops.append("semantic")
        return orig_semantic(self, *args, **kwargs)

    monkeypatch.setattr(AppStateRepository, "conversation_plan_turns", record_read)
    monkeypatch.setattr(AppStateRepository, "get_cached_entry", record_get_cache)
    monkeypatch.setattr(AppStateRepository, "put_cached_response", record_put_cache)
    monkeypatch.setattr(AppStateRepository, "semantic_turns", record_semantic)

    # Active history: unselected edits and repeats ask to choose without cache or parent writes.
    for edit in ("By day", "By week", "By week", "Compare to previous period"):
        res = await ask(edit, conversation_id=cid)
        assert _clarifies(res) and res.data["text"] == SKIPPED_REQUEST_MESSAGE
        assert res.metadata.resolved_parent_turn_id is None
        assert repo.get_turn(res.metadata.turn_id)["canonical_plan_json"] is None
    assert reads == [(None, True)] * 4
    assert cache_ops == []
    assert cli_id._cache_snapshot(repo) == cache_before

    # Reopen stored conversation in a fresh app instance on the same import.
    reopened_app = create_app()
    reopened_app.dependency_overrides[_get_gateway] = lambda: gateway
    async with AsyncClient(
        transport=ASGITransport(app=reopened_app), base_url="http://test"
    ) as client:
        turns_res = await client.get(f"/api/conversations/{cid}/turns")
        assert turns_res.status_code == 200 and len(turns_res.json()) == 6
        for reopened_edit in ("By week", "Compare to previous period"):
            again = await client.post(
                "/api/chat", json={"question": reopened_edit, "conversation_id": cid}
            )
            assert again.status_code == 200
            body = again.json()
            assert body["template_id"] == "fallback"
            assert body["data"]["text"] == SKIPPED_REQUEST_MESSAGE
            assert body["data"]["table"] is None
            assert "resolved_parent_turn_id" not in body["metadata"]
            assert take() == cli_id._PREPARED
    assert cache_ops == []
    assert cli_id._cache_snapshot(repo) == cache_before

    # Explicit selection of t0 still groups/compares t0's exact scope with include_failed=False.
    monkeypatch.setattr(AppStateRepository, "get_cached_entry", orig_get_cache)
    monkeypatch.setattr(AppStateRepository, "put_cached_response", orig_put_cache)
    monkeypatch.setattr(AppStateRepository, "semantic_turns", orig_semantic)
    pid = first.metadata.turn_id
    explicit = await ask("By week", conversation_id=cid, parent_turn_id=pid)
    assert explicit.template_id == "trend_chart" and explicit.data["granularity"] == "week"
    assert explicit.metadata.resolved_parent_turn_id == pid
    assert reads[-1] == (pid, False)
    if eligible_compare:
        compared = await ask("Compare to previous period", conversation_id=cid, parent_turn_id=pid)
        assert compared.template_id == "comparison"
        assert compared.metadata.resolved_parent_turn_id == pid

    # Selecting the refused source turn stays unusable.
    refused_sel = await ask("By week", conversation_id=cid, parent_turn_id=refused.metadata.turn_id)
    assert _clarifies(refused_sel) and refused_sel.data["text"] == UNUSABLE_PARENT_MESSAGE
    assert refused_sel.metadata.resolved_parent_turn_id is None

    # CLI keeps no implicit inference and explicit selection intact.
    cli_implicit = await cli_ask("By week", conversation_id=cid)
    assert _clarifies(cli_implicit) and cli_implicit.metadata.resolved_parent_turn_id is None
    cli_explicit = await cli_ask("By week", conversation_id=cid, parent_turn_id=pid)
    assert cli_explicit.template_id == "trend_chart"
    assert cli_explicit.metadata.resolved_parent_turn_id == pid


async def test_source_filter_edits_offpath_and_earlier_refusals_keep_valid_edits(
    databases, monkeypatch
):
    repo, _managed, _override, active, gateway = databases
    ask = _asker("http", gateway, cli_id._instrument_answer_path(monkeypatch, gateway))
    steps_q = "How many steps did I take in June 2026?"

    # 1. Earlier source refusal then later success: later answer is edited normally.
    cid_earlier = repo.create_conversation("Earlier source refusal", active.id)
    await ask("How many steps did my iPhone count last week?", conversation_id=cid_earlier)
    later = await ask(steps_q, conversation_id=cid_earlier)
    edited = await ask("By week", conversation_id=cid_earlier)
    assert edited.template_id == "trend_chart"
    assert edited.metadata.resolved_parent_turn_id == later.metadata.turn_id

    # 2. Reference-only source filters and yearless standalone stay local and do not block.
    for benign in (
        "From Strava",
        "Only from my phone",
        "Show that from my phone",
        "Exclude iPhone from that",
        "Only runs from my watch",
        "Show only Apple Watch steps",
        "Filter that to Apple Watch steps in May 2026",
        "How many steps did I take in June?",
    ):
        cid = repo.create_conversation(f"Benign: {benign}", active.id)
        base = await ask(steps_q, cli_id._EXACT, conversation_id=cid)
        await ask(benign, conversation_id=cid)
        res = await ask("By week", conversation_id=cid)
        assert res.template_id == "trend_chart", benign
        assert res.metadata.resolved_parent_turn_id == base.metadata.turn_id

    # 3. Off-path advice/commentary (even with a trusted fallback plan) and untrusted/legacy rows
    #    never block a valid historical edit.
    trusted_fallback = cache_keys.snapshot_plan(
        {"tool_name": "get_fallback_answer", "arguments": {"text": "Clarify."}}
    )
    raw_fallback = {"tool_name": "get_fallback_answer", "arguments": {"text": "Clarify."}}
    for label, question, plan in (
        ("advice", "Is my iPhone step count accurate?", trusted_fallback),
        ("thanks", "Thanks", trusted_fallback),
        ("no_plan", "How many steps did my iPhone count last week?", None),
        ("legacy", "How many steps did my iPhone count last week?", raw_fallback),
    ):
        cid = repo.create_conversation(f"Non-blocking: {label}", active.id)
        base = await ask(steps_q, cli_id._EXACT, conversation_id=cid)
        repo.add_completed_turn(
            cid,
            question,
            json.dumps({"template_id": "fallback", "data": {"reason": "clarification_needed"}}),
            "default",
            "fallback",
            plan,
        )
        res = await ask("By week", conversation_id=cid)
        assert res.template_id == "trend_chart", label
        assert res.metadata.resolved_parent_turn_id == base.metadata.turn_id

    # 4. Direct asks remain unchanged after a source refusal.
    cid_direct = repo.create_conversation("Direct after refusal", active.id)
    await ask(steps_q, cli_id._EXACT, conversation_id=cid_direct)
    await ask("How many steps did my iPhone count last week?", conversation_id=cid_direct)
    direct = await ask("Show my last run", conversation_id=cid_direct)
    assert direct.template_id == "workout_card" and direct.metadata.resolved_parent_turn_id is None
