"""Run hand-checked sample.xml questions through the offline CLI and HTTP paths.

June 10 is the last Singapore date. The two weeks have 60,154 and 30,800 steps
over seven and three days. HRV is observed on June 5, 7 and 10 only. The two
Watch sleep intervals cover 7.5 and 7 hours, excluding the AutoSleep overlap.
Each case checks selected answer fields and every tool argument except display text.
"""

from __future__ import annotations

import json
from collections.abc import Iterator
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, Mock

import duckdb
import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient

from app.api.chat import _get_gateway  # pyright: ignore[reportPrivateUsage]
from app.cli import chat as chat_cli
from app.db.dataset_lifecycle import DatasetLifecycle
from app.ingest.coordinator import ingest_v2
from app.llm import client as llm_client
from app.llm import litert
from app.main import create_app
from app.models.chat import ChatResponse
from app.state.app_state import AppStateRepository, DatasetVersion

FIXTURES = Path(__file__).resolve().parent.parent / "fixtures"
CORPUS_PATH = FIXTURES / "question-corpus-v1.json"
COVERAGE = ("2026-06-01", "2026-06-10")

type CorpusEnv = tuple[AppStateRepository, DatasetVersion, FastAPI, Mock, AsyncMock]
_RAW: dict[str, Any] = json.loads(CORPUS_PATH.read_text(encoding="utf-8"))
_CASES: dict[str, dict[str, Any]] = {c["id"]: c for c in _RAW["cases"]}
_PARAMS = [
    pytest.param(c, q, id=c["id"] if len(c["questions"]) == 1 else f"{c['id']}:q{i}")
    for c in _CASES.values()
    for i, q in enumerate(c["questions"], 1)
]


def _assert_match(actual: Any, expected: Any, path: str) -> None:
    """Check selected fields while keeping every list position and missing value."""
    msg = f"{path}: expected {expected!r}, got {actual!r}"
    if expected is None:
        assert actual is None, msg
    elif isinstance(expected, dict):
        assert isinstance(actual, dict), msg
        for k, v in expected.items():
            assert k in actual, f"{path}: missing key {k!r}"
            _assert_match(actual[k], v, f"{path}.{k}")
    elif isinstance(expected, list):
        assert isinstance(actual, list) and len(actual) == len(expected), msg
        for i, (got, want) in enumerate(zip(actual, expected, strict=True)):
            _assert_match(got, want, f"{path}[{i}]")
    elif isinstance(expected, float):
        assert type(actual) in (int, float) and actual == pytest.approx(expected, abs=1e-6), msg
    elif type(expected) is int:
        assert type(actual) in (int, float) and actual == expected, msg
    else:
        assert type(actual) is type(expected) and actual == expected, msg


@pytest.fixture(scope="module")
def corpus_env(tmp_path_factory: pytest.TempPathFactory) -> Iterator[CorpusEnv]:
    root = tmp_path_factory.mktemp("question_corpus")
    db_path, sample_xml = root / "health.duckdb", FIXTURES / "sample.xml"
    no_probe = Mock(side_effect=AssertionError("Local server probe forbidden"))
    no_llm = AsyncMock(side_effect=AssertionError("LLM call forbidden"))
    gateway = Mock(model="offline-corpus", complete=no_llm)
    gateway.client.chat.completions.create = no_llm

    with pytest.MonkeyPatch.context() as mp:
        mp.setenv("TTI_DB_PATH", str(db_path))
        mp.setenv("TTI_INGEST_SHARDS", str(root / "shards"))
        mp.setenv("TTI_APP_STATE_PATH", str(root / "app_state.sqlite"))
        mp.setenv("TTI_LOCAL_AUTOSTART", "0")
        mp.setenv("TTI_PROVIDER", "local")
        mp.setenv("TTI_PROVIDER_MODE", "local_only")
        mp.setattr(llm_client, "_env_loaded", True)
        mp.setattr(chat_cli, "_ensure_local_server", no_probe)
        for name in ("health", "ensure_running", "status", "start", "stop"):
            mp.setattr(litert, name, no_probe)
        mp.setattr(chat_cli, "get_gateway_for_config", Mock(return_value=gateway))

        repo, lifecycle = AppStateRepository(), DatasetLifecycle(db_path)
        with lifecycle.writer_lock():
            staging = lifecycle.new_staging()
            with duckdb.connect(str(staging)) as conn:
                stats = ingest_v2(sample_xml, conn, n_workers=1)
            assert (stats["records"], stats["workouts"]) == (40, 3)
            active = repo.build_file_manifest(
                sample_xml,
                parser_version="v2",
                schema_version="1",
                worker_count=1,
                coverage_start=COVERAGE[0],
                coverage_end=COVERAGE[1],
                counts={k: v for k, v in stats.items() if isinstance(v, int)},
            )
            lifecycle.activate(staging, active, FIXTURES, repo)

        app = create_app()
        app.dependency_overrides[_get_gateway] = lambda: gateway
        yield repo, active, app, no_probe, no_llm


async def _ask(
    channel: str, http: AsyncClient, q: str, cid: str, parent_turn_id: str | None = None
) -> ChatResponse:
    if channel == "cli":
        return await chat_cli._ask_question(  # pyright: ignore[reportPrivateUsage]
            q, conversation_id=cid, parent_turn_id=parent_turn_id, cache_mode="fresh"
        )
    body = {"question": q, "conversation_id": cid, "cache_mode": "fresh"}
    if parent_turn_id is not None:
        body["parent_turn_id"] = parent_turn_id
    res = await http.post("/api/chat", json=body)
    assert res.status_code == 200, res.text
    return ChatResponse.model_validate(res.json())


def test_corpus_manifest() -> None:
    assert type(_RAW["version"]) is int and _RAW["version"] == 1
    assert _CASES and len(_CASES) == len(_RAW["cases"]), "Missing or duplicate case IDs"
    for cid, case in _CASES.items():
        assert isinstance(cid, str) and cid.strip()
        qs, data = case["questions"], case["data"]
        assert isinstance(qs, list) and qs and all(isinstance(q, str) and q.strip() for q in qs)
        assert len(set(qs)) == len(qs), f"{cid}: duplicate question"
        assert isinstance(data, dict) and data and isinstance(case["args"], dict), cid
        if case["template"] == "fallback":
            reason = data["reason"]
            assert reason in {"no_matching_data", "unsupported", "clarification_needed"}, cid
        parent = case.get("parent")
        if parent is not None:
            assert parent in _CASES and parent != cid and not _CASES[parent].get("parent"), cid


def _normalize_turn_identity(
    resp: ChatResponse, *, expected_parent_turn_id: str | None
) -> dict[str, Any]:
    """Normalize conversation-local turn IDs only after explicit semantic checks."""
    dumped = resp.model_dump()
    meta = dumped["metadata"]
    assert meta["turn_id"] == resp.metadata.turn_id
    meta["turn_id"] = "<turn_id>"
    if expected_parent_turn_id is not None:
        assert meta["resolved_parent_turn_id"] == expected_parent_turn_id
        meta["resolved_parent_turn_id"] = "<parent_turn_id>"
    else:
        assert "resolved_parent_turn_id" not in meta
    return dumped


@pytest.mark.parametrize(("case", "question"), _PARAMS)
async def test_corpus_question(corpus_env: CorpusEnv, case: dict[str, Any], question: str) -> None:
    repo, active, app, probe, llm = corpus_env
    probe.reset_mock()
    llm.reset_mock()
    responses: dict[str, ChatResponse] = {}
    expected_parents: dict[str, str | None] = {}
    cids: dict[str, str] = {}
    parent = _CASES[case["parent"]] if case.get("parent") else None
    fallback = case["template"] == "fallback"
    allowed = {"deterministic_local", "fallback"} if fallback else {"deterministic_local"}

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as http:
        for channel in ("cli", "http"):
            label = f"{channel}:{case['id']}"
            cid = repo.create_conversation(label, active.id)
            cids[channel] = cid
            parent_turn_id: str | None = None
            latest_turn_id: str | None = None
            if parent is not None:
                # Make the selected answer different from the most recent one.
                selected = await _ask(channel, http, parent["questions"][0], cid)
                assert selected.template_id == parent["template"]
                assert selected.metadata.resolved_parent_turn_id is None, label
                assert "resolved_parent_turn_id" not in selected.model_dump()["metadata"], label
                latest = await _ask(channel, http, "Show my last run", cid)
                assert latest.template_id == "workout_card"
                assert latest.metadata.resolved_parent_turn_id is None, label
                assert "resolved_parent_turn_id" not in latest.model_dump()["metadata"], label
                parent_turn_id = selected.metadata.turn_id
                latest_turn_id = latest.metadata.turn_id
                assert parent_turn_id and latest_turn_id not in (None, parent_turn_id)

            expected_parent_turn_id = (
                parent_turn_id if parent is not None and not fallback else None
            )
            expected_parents[channel] = expected_parent_turn_id

            resp = await _ask(channel, http, question, cid, parent_turn_id)
            probe.assert_not_called()
            llm.assert_not_called()
            meta = resp.metadata
            assert resp.template_id == case["template"], label
            assert meta.provenance in allowed, label
            assert (meta.dataset_version_id, meta.coverage_start, meta.coverage_end) == (
                active.id,
                *COVERAGE,
            ), label
            assert meta.turn_id is not None, label
            if expected_parent_turn_id is not None:
                assert meta.resolved_parent_turn_id == expected_parent_turn_id, label
                assert meta.resolved_parent_turn_id != meta.turn_id, label
                assert meta.resolved_parent_turn_id != latest_turn_id, label
                parent_turn = repo.get_turn(expected_parent_turn_id)
                assert parent_turn is not None and parent_turn["conversation_id"] == cid, label
                assert (
                    resp.model_dump()["metadata"].get("resolved_parent_turn_id")
                    == expected_parent_turn_id
                ), label
            else:
                assert meta.resolved_parent_turn_id is None, label
                assert "resolved_parent_turn_id" not in resp.model_dump()["metadata"], label
            if fallback:
                assert resp.data["question"] == question
                assert (resp.data.get("text") or resp.narrative).strip(), label
            else:
                assert resp.narrative.strip(), label
            _assert_match(resp.data, case["data"], f"{label}.data")

            turn = repo.get_turn(meta.turn_id)
            assert turn is not None and turn["state"] == "completed"
            assert turn["conversation_id"] == cid and turn["cache_outcome"] == meta.provenance
            raw_response = turn["response_json"]
            assert isinstance(raw_response, str), label
            stored_meta = json.loads(raw_response)["metadata"]
            if expected_parent_turn_id is not None:
                assert stored_meta.get("resolved_parent_turn_id") == expected_parent_turn_id, label
            else:
                assert "resolved_parent_turn_id" not in stored_meta, label
            raw = turn["canonical_plan_json"]
            assert isinstance(raw, str), label
            plan = json.loads(raw)
            assert plan["tool_name"] == case["tool"], label
            # An accidental activity filter can leave a one-workout answer unchanged.
            scope = {
                k: v
                for k, v in plan["arguments"].items()
                if k not in {"text", "title", "this_label", "last_label"}
            }
            assert scope == case["args"], label
            responses[channel] = resp

    cli, http_r = responses["cli"], responses["http"]
    assert cli.metadata.turn_id != http_r.metadata.turn_id
    assert cids["cli"] != cids["http"]
    if expected_parents["cli"] is not None:
        assert cli.metadata.resolved_parent_turn_id == expected_parents["cli"]
        assert http_r.metadata.resolved_parent_turn_id == expected_parents["http"]
        assert cli.metadata.resolved_parent_turn_id != http_r.metadata.resolved_parent_turn_id
        assert cli.metadata.resolved_parent_turn_id not in {
            cli.metadata.turn_id,
            http_r.metadata.turn_id,
        }
        assert http_r.metadata.resolved_parent_turn_id not in {
            cli.metadata.turn_id,
            http_r.metadata.turn_id,
        }
    else:
        assert cli.metadata.resolved_parent_turn_id is None
        assert http_r.metadata.resolved_parent_turn_id is None
    assert _normalize_turn_identity(
        cli, expected_parent_turn_id=expected_parents["cli"]
    ) == _normalize_turn_identity(http_r, expected_parent_turn_id=expected_parents["http"])
