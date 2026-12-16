"""Integration tests for CLI turn transactions, cache boundaries, and diagnostics."""

from __future__ import annotations

import json
import sqlite3
from contextlib import closing
from pathlib import Path
from unittest.mock import AsyncMock, Mock

import duckdb
import pytest

from app.cli import chat as chat_cli
from app.db.dataset_lifecycle import DatasetLifecycle
from app.db.schema import SQL_CREATE_TABLES
from app.llm.orchestrator import ChatOrchestrator
from app.models.chat import ChatResponse
from app.state.app_state import AppStateRepository
from app.state.diagnostics import (
    FORBIDDEN_CONTENT_TOKENS,
    FORBIDDEN_META_KEYS,
    DiagnosticsRepository,
)

_Q_RUN = "Show my last run"
_Q_PARAPHRASE = "Please show my last run"
_Q_FALLBACK = "Top 5 runs by pace"
_DURATION = 37
_TABLES = (
    "records record_metadata hrv_beats workouts workout_events "
    "workout_statistics workout_routes workout_metadata activity_summaries"
).split()


@pytest.fixture
def cli_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    db_path, state_path = tmp_path / "managed.duckdb", tmp_path / "state.sqlite"
    monkeypatch.setenv("TTI_DB_PATH", str(db_path))
    monkeypatch.setenv("TTI_APP_STATE_PATH", str(state_path))
    source = tmp_path / "synthetic.txt"
    source.write_text("Synthetic running workout. 2026-06-05 00:00 UTC. Duration 37 minutes.")

    repo = AppStateRepository()
    lifecycle = DatasetLifecycle(db_path)
    with lifecycle.writer_lock():
        staging = lifecycle.new_staging()
        with duckdb.connect(str(staging)) as conn:
            conn.execute(SQL_CREATE_TABLES)
            conn.execute(
                "INSERT INTO workouts(id, activity_type, duration, duration_unit, source_name, "
                "start_date, end_date) VALUES (1, 'Running', ?, 'min', 'synthetic-only', "
                "'2026-06-05 00:00:00', '2026-06-05 00:37:00')",
                [_DURATION],
            )
        dataset = repo.build_file_manifest(
            source,
            parser_version="synthetic",
            schema_version="1",
            worker_count=1,
            coverage_start="2026-06-05",
            coverage_end="2026-06-05",
            counts=dict.fromkeys(_TABLES, 0) | {"workouts": 1},
        )
        lifecycle.activate(staging, dataset, tmp_path, repo)

    def deny(*_args, **_kwargs):
        pytest.fail("provider dispatch and local server probes are denied")

    client = Mock()
    client.chat.completions.create = AsyncMock(side_effect=deny)
    gateway = Mock(client=client, model="denied-local", complete=AsyncMock(side_effect=deny))
    monkeypatch.setattr(chat_cli, "_ensure_local_server", deny)
    monkeypatch.setattr(chat_cli, "get_gateway_for_config", lambda _cfg: gateway)
    return repo, DiagnosticsRepository(state_path), state_path, dataset


def _run(capsys: pytest.CaptureFixture[str], question: str, cid: str, *extra: str):
    code = chat_cli.main(
        ["--local", "--json", "--question", question, "--conversation-id", cid, *extra]
    )
    cap = capsys.readouterr()
    return code, cap.out, cap.err


def _probe_unlocked_pending(state_path: Path, cid: str) -> tuple[str, int]:
    with closing(sqlite3.connect(state_path, timeout=0.0, isolation_level=None)) as conn:
        conn.execute("PRAGMA busy_timeout = 0")
        conn.execute("BEGIN IMMEDIATE")
        try:
            rows = conn.execute(
                "SELECT id, state FROM turns WHERE conversation_id = ? ORDER BY ordinal", (cid,)
            ).fetchall()
            hits = conn.execute("SELECT COALESCE(SUM(hit_count), 0) FROM cache_entries").fetchone()
            assert rows and rows[-1][1] == "pending"
            return str(rows[-1][0]), int(hits[0])
        finally:
            conn.execute("ROLLBACK")


def test_conversation_cache_paths_and_privacy_safe_diagnostics(cli_env, capsys, monkeypatch):
    repo, diagnostics, _state_path, dataset = cli_env
    cid = repo.create_conversation("CLI turns", dataset.id)
    real_profile = chat_cli.get_data_profile
    cases = [
        ("miss", _Q_RUN, False, "workout_card", "deterministic_local", 2, "get_last_workout"),
        ("exact", _Q_RUN, False, "workout_card", "cached", 2, None),
        ("canonical", _Q_PARAPHRASE, False, "workout_card", "cached", 3, None),
        ("fresh", _Q_RUN, True, "workout_card", "deterministic_local", 3, "get_last_workout"),
        ("fallback", _Q_FALLBACK, False, "fallback", "fallback", 3, "get_fallback_answer"),
    ]
    turn_ids: list[str] = []
    seen = 0

    for label, question, fresh, template, provenance, entries, tool in cases:
        monkeypatch.setattr(
            chat_cli,
            "get_data_profile",
            (lambda _c: pytest.fail("exact hit must skip profile"))
            if label == "exact"
            else real_profile,
        )
        code, out, err = _run(capsys, question, cid, *(("--cache-mode", "fresh") if fresh else ()))
        assert (code, err) == (0, "")

        resp = ChatResponse.model_validate_json(out)
        assert (resp.template_id, resp.metadata.provenance) == (template, provenance)
        assert resp.metadata.dataset_version_id == dataset.id and resp.metadata.turn_id is not None
        if template == "workout_card":
            assert resp.data["duration_minutes"] == _DURATION
        turn_ids.append(resp.metadata.turn_id)

        turn = repo.get_turn(resp.metadata.turn_id)
        assert turn is not None and turn["state"] == "completed"
        assert turn["cache_mode"] == ("fresh" if fresh else "default")
        assert turn["cache_outcome"] == provenance and repo.cache_usage()["entries"] == entries

        events = list(reversed(diagnostics.recent(limit=100)))
        pq = [
            (e.category, e.name, e.status)
            for e in events[seen:]
            if e.category in ("planner", "query")
        ]
        seen = len(events)
        assert pq == ([("planner", "local_plan", "ok"), ("query", tool, "ok")] if tool else [])

    turns = repo.get_turns(cid)
    assert [t["id"] for t in turns] == turn_ids and len(set(turn_ids)) == len(cases)
    assert [t["ordinal"] for t in turns] == [1, 2, 3, 4, 5]

    all_events = diagnostics.recent(limit=100)
    assert sum(e.category in {"planner", "query"} for e in all_events) == 6
    private = (*FORBIDDEN_CONTENT_TOKENS, _Q_RUN, _Q_PARAPHRASE, _Q_FALLBACK, "synthetic-only")
    private = (*private, cid, dataset.id, *turn_ids)
    for event in all_events:
        assert FORBIDDEN_META_KEYS.isdisjoint(event.meta)
        payload = json.dumps(event.public_dict())
        assert all(token not in payload for token in private)


@pytest.mark.parametrize("rejected_cache", [False, True])
def test_sqlite_unlocked_with_pending_visible(cli_env, capsys, monkeypatch, rejected_cache: bool):
    repo, _diagnostics, state_path, dataset = cli_env
    cid = repo.create_conversation("Write scope", dataset.id)
    if rejected_cache:
        assert _run(capsys, _Q_RUN, cid)[0::2] == (0, "")
        with repo.session() as conn:
            sql = "UPDATE cache_entries SET response_json = 'invalid', hit_count = 0"
            assert conn.execute(sql).rowcount == 2

    seen: dict[str, tuple[str, int]] = {}
    real_profile, real_answer = chat_cli.get_data_profile, ChatOrchestrator.answer

    def observed_profile(conn):
        seen["profile"] = _probe_unlocked_pending(state_path, cid)
        return real_profile(conn)

    async def observed_answer(self, *args, **kwargs):
        seen["answer"] = _probe_unlocked_pending(state_path, cid)
        return await real_answer(self, *args, **kwargs)

    monkeypatch.setattr(chat_cli, "get_data_profile", observed_profile)
    monkeypatch.setattr(ChatOrchestrator, "answer", observed_answer)

    code, out, err = _run(capsys, _Q_RUN, cid)
    assert (code, err) == (0, "")
    resp = ChatResponse.model_validate_json(out)
    assert (resp.template_id, resp.data["duration_minutes"]) == ("workout_card", _DURATION)
    assert seen["profile"][0] == seen["answer"][0] == resp.metadata.turn_id
    assert (seen["profile"][1], seen["answer"][1]) == ((1, 2) if rejected_cache else (0, 0))
    turn = repo.get_turn(str(resp.metadata.turn_id))
    assert turn is not None and turn["state"] == "completed"


def test_preparation_failure_terminates_turn_safely_without_cache(cli_env, capsys, monkeypatch):
    repo, _diagnostics, _state_path, dataset = cli_env
    cid = repo.create_conversation("Prep failure", dataset.id)
    monkeypatch.setattr(
        chat_cli, "get_data_profile", Mock(side_effect=RuntimeError("private-db-internals"))
    )

    code, out, err = _run(capsys, _Q_RUN, cid)
    assert (code, out) == (1, "") and err.strip() and "private-db-internals" not in err
    turns = repo.get_turns(cid)
    assert len(turns) == 1 and turns[0]["state"] == "failed" and turns[0]["response_json"] is None
    assert turns[0]["error_message"] == "The answer could not be completed."
    assert repo.terminate_turn(str(turns[0]["id"]), state="cancelled", message="late") is False
    assert repo.cache_usage()["entries"] == 0


def test_concurrent_cancellation_preserves_cancelled(cli_env, capsys, monkeypatch):
    repo, _diagnostics, state_path, dataset = cli_env
    cid = repo.create_conversation("Concurrent cancel", dataset.id)
    real_answer = ChatOrchestrator.answer

    async def cancel_before_return(self, *args, **kwargs):
        response = await real_answer(self, *args, **kwargs)
        other = AppStateRepository(state_path)
        turns = other.get_turns(cid)
        assert len(turns) == 1 and turns[0]["state"] == "pending"
        assert other.terminate_turn(str(turns[0]["id"]), state="cancelled", message="Cancelled.")
        return response

    monkeypatch.setattr(ChatOrchestrator, "answer", cancel_before_return)
    code, out, err = _run(capsys, _Q_RUN, cid)
    assert (code, out) == (1, "") and err.strip()
    turns = repo.get_turns(cid)
    assert len(turns) == 1 and turns[0]["state"] == "cancelled"
    assert turns[0]["cache_outcome"] == "cancelled" and turns[0]["response_json"] is None
    assert turns[0]["error_message"] == "Cancelled." and repo.cache_usage()["entries"] == 0
