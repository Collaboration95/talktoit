"""Real headless cache regressions using two synthetic health databases."""

from __future__ import annotations

import io
import json
import shutil
from pathlib import Path
from unittest.mock import AsyncMock, Mock

import duckdb
import pytest
from httpx import ASGITransport, AsyncClient

from app.api.chat import _get_gateway
from app.cli import chat as chat_cli
from app.db.data_profile import DataProfile, get_data_profile
from app.db.dataset_lifecycle import DatasetLifecycle
from app.ingest.coordinator import ingest_v2
from app.llm import cache_keys
from app.llm.local_planner import plan_local_question
from app.llm.provider_gateway import ProviderUnavailableError
from app.main import create_app
from app.models.chat import ChatResponse
from app.state.app_state import AppStateRepository, DatasetVersion

FIXTURE = Path(__file__).resolve().parent.parent / "fixtures" / "sample.xml"
QUESTION = "Show my last run"
# Shared on session stash because test_followup_history.py re-exports
# `databases` directly; built lazily inside function-scoped setup so
# autouse `_isolated_app` is already active and non-DB tests skip ingest.
_SEED_DATABASES = pytest.StashKey[tuple[Path, Path]]()


def _seed_databases(
    request: pytest.FixtureRequest, tmp_path_factory: pytest.TempPathFactory
) -> tuple[Path, Path]:
    cached = request.session.stash.get(_SEED_DATABASES, None)
    if cached is not None:
        return cached

    seed_dir = tmp_path_factory.mktemp("cli-database-identity-seeds")
    managed_seed = seed_dir / "a.duckdb"
    override_seed = seed_dir / "b.duckdb"
    with duckdb.connect(":memory:") as probe:
        supports_block_size = (
            probe.execute(
                "SELECT 1 FROM duckdb_settings() WHERE name = 'default_block_size'"
            ).fetchone()
            is not None
        )
    # Use 16 KiB blocks when supported so these tiny synthetic seeds stay compact
    # across per-test copies, while keeping every copy isolated.
    for path, duration in ((managed_seed, 45.5), (override_seed, 999)):
        with (
            duckdb.connect(str(path), config={"default_block_size": "16384"})
            if supports_block_size
            else duckdb.connect(str(path))
        ) as conn:
            ingest_v2(FIXTURE, conn, n_workers=1)
            conn.execute(
                "UPDATE workouts SET duration = ? WHERE activity_type = 'Running'", [duration]
            )
            conn.execute("CHECKPOINT")
        assert not path.with_name(f"{path.name}.wal").exists()
        path.chmod(0o444)

    seeds = (managed_seed, override_seed)
    request.session.stash[_SEED_DATABASES] = seeds
    return seeds


def _private_copy(source: Path, destination: Path) -> None:
    assert not source.with_name(f"{source.name}.wal").exists()
    shutil.copyfile(source, destination)
    assert not source.samefile(destination)


_MANIFEST_TABLES = (
    "records",
    "record_metadata",
    "hrv_beats",
    "workouts",
    "workout_events",
    "workout_statistics",
    "workout_routes",
    "workout_metadata",
    "activity_summaries",
)


def _scalar(conn: duckdb.DuckDBPyConnection, sql: str) -> int:
    row = conn.execute(sql).fetchone()
    assert row is not None
    return int(row[0])


def _counts(conn: duckdb.DuckDBPyConnection) -> dict[str, int]:
    return {
        name: _scalar(conn, f"SELECT count(*) FROM {name}")  # noqa: S608
        for name in _MANIFEST_TABLES
    }


def _fixture_manifest(
    repo: AppStateRepository, profile: DataProfile, counts: dict[str, int]
) -> DatasetVersion:
    assert profile.first_date is not None and profile.latest_date is not None
    return repo.build_file_manifest(
        FIXTURE,
        parser_version="v2",
        schema_version="1",
        worker_count=1,
        coverage_start=profile.first_date.isoformat(),
        coverage_end=profile.latest_date.isoformat(),
        counts=counts,
    )


@pytest.fixture
def databases(
    request: pytest.FixtureRequest,
    tmp_path: Path,
    tmp_path_factory: pytest.TempPathFactory,
    monkeypatch: pytest.MonkeyPatch,
):
    managed_seed, _override_seed = _seed_databases(request, tmp_path_factory)
    managed = tmp_path / "a.duckdb"
    # Keep B lazy so tests that do not request `override_database` skip the extra
    # DuckDB copy; teardown fails any other test that creates it.
    override = tmp_path / "b.duckdb"
    _private_copy(managed_seed, managed)
    monkeypatch.setenv("TTI_DB_PATH", str(managed))
    monkeypatch.setenv("TTI_APP_STATE_PATH", str(tmp_path / "state.sqlite"))
    repo = AppStateRepository()
    with duckdb.connect(str(managed), read_only=True) as conn:
        profile = get_data_profile(conn)
        counts = _counts(conn)
    active = _fixture_manifest(repo, profile, counts)
    lifecycle = DatasetLifecycle(managed)
    with lifecycle.writer_lock():
        staging = lifecycle.new_staging()
        shutil.copyfile(managed, staging)
        lifecycle.activate(staging, active, FIXTURE.parent, repo)
    gateway = Mock(client=object(), model="stub")
    gateway.complete = AsyncMock(side_effect=ProviderUnavailableError("Synthetic offline provider"))
    monkeypatch.setattr(chat_cli, "_ensure_local_server", Mock())
    monkeypatch.setattr(chat_cli, "get_gateway_for_config", lambda _config: gateway)
    failed_before = request.session.testsfailed
    yield repo, managed, override, active, gateway
    if "override_database" not in request.fixturenames:
        assert not override.exists(), "request override_database before opening B"
    # A failed test keeps everything for inspection. Otherwise release the
    # per-test DuckDB copies now rather than retaining them until session end.
    if request.session.testsfailed == failed_before:
        for path in list(tmp_path.rglob("*.duckdb")):
            path.unlink(missing_ok=True)


@pytest.fixture
def override_database(
    request: pytest.FixtureRequest, tmp_path_factory: pytest.TempPathFactory, databases
) -> Path:
    """Give one test its own writable copy of the unmanaged B database."""
    override = databases[2]
    _private_copy(_seed_databases(request, tmp_path_factory)[1], override)
    return override


def _run(capsys, path=None, question=QUESTION, *options):
    args = ["--question", question, "--json", *options]
    if path is not None:
        args.extend(["--db-path", str(path)])
    assert chat_cli.main(args) == 0
    captured = capsys.readouterr()
    return json.loads(captured.out), captured.err


def _cache_snapshot(repo):
    with repo.session() as conn:
        return [
            tuple(row) for row in conn.execute("SELECT * FROM cache_entries ORDER BY cache_key")
        ]


@pytest.mark.usefixtures("override_database")
@pytest.mark.parametrize("cache_mode", ["default", "fresh"])
@pytest.mark.parametrize("cache_kind", ["exact", "canonical", "empty"])
def test_unmatched_override_never_reads_writes_or_labels_with_a(
    databases, capsys, cache_kind, cache_mode
):
    repo, _managed, override, active, gateway = databases
    first, _ = _run(capsys)
    assert first["data"]["duration_minutes"] == 45.5
    assert first["metadata"]["dataset_version_id"] == active.id
    with repo.session() as conn:
        rows = conn.execute("SELECT cache_key, canonical_plan_json FROM cache_entries").fetchall()
        assert len(rows) == 2  # The real CLI populated both exact and canonical keys.
        if cache_kind == "canonical":
            from app.llm.cache_keys import build_cache_key, generation_identity

            exact = build_cache_key(
                "exact",
                QUESTION,
                generation_identity=generation_identity(repo.get_provider_config()),
            )
            conn.execute("DELETE FROM cache_entries WHERE cache_key = ?", [exact])
        elif cache_kind == "empty":
            conn.execute("DELETE FROM cache_entries")
    before = _cache_snapshot(repo)
    response, _ = _run(capsys, override, QUESTION, "--cache-mode", cache_mode)
    assert response["data"]["duration_minutes"] == 999
    assert response["metadata"]["provenance"] == "deterministic_local"
    for key in ("dataset_version_id", "coverage_start", "coverage_end", "generated_at", "turn_id"):
        assert response["metadata"][key] is None
    assert _cache_snapshot(repo) == before  # Includes hit counts and access times.
    gateway.complete.assert_not_awaited()


@pytest.mark.parametrize("path_kind", ["default", "explicit", "relative", "normalized", "symlink"])
def test_equivalent_managed_paths_keep_shared_exact_and_canonical_cache(
    databases, capsys, monkeypatch, tmp_path, path_kind
):
    repo, managed, _override, active, gateway = databases
    first, _ = _run(capsys)
    if path_kind == "default":
        path = None
    elif path_kind == "relative":
        monkeypatch.chdir(tmp_path)
        path = Path(managed.name)
    elif path_kind == "normalized":
        (tmp_path / "folder").mkdir()
        path = tmp_path / "folder" / ".." / managed.name
    elif path_kind == "symlink":
        path = tmp_path / "alias.duckdb"
        path.symlink_to(managed)
    else:
        path = managed
    exact, _ = _run(capsys, path)
    assert exact["metadata"]["provenance"] == "cached"
    assert exact["data"] == first["data"]
    with repo.session() as conn:
        conn.execute("DELETE FROM cache_entries WHERE hit_count > 0")
    canonical, _ = _run(capsys, path)
    assert canonical["metadata"]["provenance"] == "cached"
    assert canonical["metadata"]["dataset_version_id"] == active.id
    fresh, _ = _run(capsys, path, QUESTION, "--cache-mode", "fresh")
    assert fresh["metadata"]["provenance"] == "deterministic_local"
    gateway.complete.assert_not_awaited()


@pytest.mark.usefixtures("override_database")
@pytest.mark.parametrize("use_override", [False, True])
def test_no_active_manifest_bypasses_cache_and_conversation(databases, capsys, use_override):
    repo, _managed, override, active, gateway = databases
    _run(capsys)
    conversation = repo.create_conversation("A history", active.id)
    with repo.session() as conn:
        conn.execute("DELETE FROM app_state WHERE key = 'active_dataset_id'")
    if not use_override:
        # No authoritative pointer or manifest: model a pre-lifecycle,
        # unassociated DB. A committed pointer would correctly repair SQLite.
        shutil.rmtree(DatasetLifecycle().root)
    before = _cache_snapshot(repo)
    response, hint = _run(
        capsys, override if use_override else None, QUESTION, "--conversation-id", conversation
    )
    assert response["data"]["duration_minutes"] == (999 if use_override else 45.5)
    assert response["metadata"]["dataset_version_id"] is None
    assert response["metadata"]["turn_id"] is None
    assert repo.get_turns(conversation) == []
    assert "conversation" in hint.lower()
    assert _cache_snapshot(repo) == before
    gateway.complete.assert_not_awaited()


@pytest.mark.usefixtures("override_database")
@pytest.mark.parametrize("followup", [False, True])
def test_unmatched_database_does_not_append_or_resolve_a_history(databases, capsys, followup):
    repo, _managed, override, active, gateway = databases
    conversation = repo.create_conversation("A history", active.id)
    parent, _ = _run(capsys, None, QUESTION, "--conversation-id", conversation)
    turns = repo.get_turns(conversation)
    before = _cache_snapshot(repo)
    options = ["--conversation-id", conversation]
    if followup:
        options += ["--parent-turn-id", parent["metadata"]["turn_id"]]
    response, hint = _run(capsys, override, QUESTION, *options)
    assert response["data"]["duration_minutes"] == 999
    assert response["metadata"]["turn_id"] is None
    assert response["metadata"]["dataset_version_id"] is None
    assert repo.get_turns(conversation) == turns
    assert _cache_snapshot(repo) == before
    assert "conversation" in hint.lower()
    assert str(override) not in hint
    gateway.complete.assert_not_awaited()


@pytest.mark.usefixtures("override_database")
def test_contextual_followup_on_b_has_useful_fallback_without_a_context(databases, capsys):
    repo, _managed, override, active, _gateway = databases
    conversation = repo.create_conversation("A history", active.id)
    parent, _ = _run(capsys, None, QUESTION, "--conversation-id", conversation)
    turns = repo.get_turns(conversation)
    before = _cache_snapshot(repo)
    response, hint = _run(
        capsys,
        override,
        "Compare that to prior period",
        "--conversation-id",
        conversation,
        "--parent-turn-id",
        parent["metadata"]["turn_id"],
    )
    assert response["template_id"] == "fallback"
    assert response["narrative"]
    assert "complete question" in hint
    assert response["metadata"]["turn_id"] is None
    assert response["metadata"]["dataset_version_id"] is None
    assert repo.get_turns(conversation) == turns
    assert _cache_snapshot(repo) == before
    assert "SELECT" not in response["narrative"]
    assert str(override) not in hint + response["narrative"]


def test_unresolvable_paths_do_not_prove_shared_identity(tmp_path):
    from app.llm.cache_keys import matches_managed_database

    missing = tmp_path / "missing.duckdb"
    assert not matches_managed_database(missing, missing)
    loop = tmp_path / "loop"
    loop.symlink_to(loop)
    assert not matches_managed_database(loop, loop)


@pytest.mark.usefixtures("override_database")
@pytest.mark.parametrize("kind", ["exact", "canonical"])
def test_pre_fix_mislabeled_cache_entries_are_invalidated(databases, capsys, monkeypatch, kind):
    from app.llm import cache_keys

    repo, _managed, override, active, gateway = databases
    poisoned, _ = _run(capsys, override)
    assert poisoned["data"]["duration_minutes"] == 999
    value = (
        QUESTION
        if kind == "exact"
        else {
            "tool_name": "get_last_workout",
            "arguments": {"activity_type": "Running"},
        }
    )
    with monkeypatch.context() as patch:
        patch.setattr(cache_keys, "CACHE_KEY_VERSION", "chat-cache-v3")
        old_key = cache_keys.build_cache_key(
            kind,
            value,
            generation_identity=cache_keys.generation_identity(repo.get_provider_config()),
        )
    repo.put_cached_response(old_key, active.id, json.dumps(poisoned))
    response, _ = _run(capsys)
    assert response["data"]["duration_minutes"] == 45.5
    assert response["metadata"]["provenance"] == "deterministic_local"
    with repo.session() as conn:
        assert (
            conn.execute(
                "SELECT hit_count FROM cache_entries WHERE cache_key = ?", [old_key]
            ).fetchone()[0]
            == 0
        )
    gateway.complete.assert_not_awaited()


def test_interactive_loop_persists_scoped_turns_and_resolves_followup(
    databases, monkeypatch, capsys
):
    repo, _managed, _override, active, gateway = databases
    ensure_server = chat_cli._ensure_local_server
    assert isinstance(ensure_server, Mock)
    monkeypatch.setattr(
        chat_cli.sys,
        "stdin",
        io.StringIO("Show running volume this week\nCompare that to prior period\n/quit\n"),
    )
    assert chat_cli.main(["--interactive", "--json", "--local"]) == 0
    responses = [json.loads(line) for line in capsys.readouterr().out.splitlines()]
    assert [item["template_id"] for item in responses] == ["period_summary", "comparison"]
    assert all(item["metadata"]["dataset_version_id"] == active.id for item in responses)
    conversations = repo.list_conversations()
    assert len(conversations) == 1
    turns = repo.get_turns(str(conversations[0]["id"]))
    assert [turn["id"] for turn in turns] == [item["metadata"]["turn_id"] for item in responses]
    assert all(turn["state"] == "completed" for turn in turns)
    # A fixed fixture date anchors relative questions, regardless of today's date.
    assert responses[0]["data"]["period_end"] == active.coverage_end
    ensure_server.assert_not_called()
    gateway.complete.assert_not_awaited()


@pytest.mark.usefixtures("override_database")
def test_external_interactive_loop_does_not_create_shared_history(databases, monkeypatch, capsys):
    repo, _managed, override, _active, gateway = databases
    before = _cache_snapshot(repo)
    monkeypatch.setattr(chat_cli.sys, "stdin", io.StringIO(f"{QUESTION}\n{QUESTION}\n"))
    assert chat_cli.main(["--interactive", "--json", "--db-path", str(override)]) == 0
    responses = [json.loads(line) for line in capsys.readouterr().out.splitlines()]
    assert len(responses) == 2
    assert all(item["metadata"]["dataset_version_id"] is None for item in responses)
    assert all(item["metadata"]["turn_id"] is None for item in responses)
    assert repo.list_conversations() == []
    assert _cache_snapshot(repo) == before
    gateway.complete.assert_not_awaited()


def test_local_model_override_is_effective_and_never_persisted(databases, monkeypatch, capsys):
    repo, _managed, _override, _active, gateway = databases
    repo.set_provider_config({"provider": "groq", "mode": "remote_planning"})
    saved = repo.get_provider_config()
    received = []

    def configured_gateway(config):
        received.append(dict(config))
        return gateway

    monkeypatch.setattr(chat_cli, "get_gateway_for_config", configured_gateway)
    assert chat_cli.main(["--question", QUESTION, "--local-model", "installed-model"]) == 0
    capsys.readouterr()
    assert received == []
    assert repo.get_provider_config() == saved
    gateway.complete.assert_not_awaited()

    unresolved = "What did I eat?"
    assert chat_cli.main(["--question", unresolved, "--local-model", "installed-model"]) == 0
    capsys.readouterr()
    assert len(received) == 1
    assert received[0]["provider"] == "local"
    assert received[0]["mode"] == "local_only"
    assert received[0]["model"] == received[0]["litert_model"] == "installed-model"
    assert received[0]["base_url"] == saved["litert_base_url"]
    assert repo.get_provider_config() == saved
    gateway.complete.assert_awaited_once()


def test_interactive_session_resets_context_on_import_change(databases, monkeypatch, capsys):
    import asyncio

    repo, _managed, _override, active, gateway = databases
    conversation = repo.create_conversation("Existing import", active.id)
    session = chat_cli._ChatSession(
        conversation_id=conversation, parent_turn_id="obsolete-turn", dataset_version_id="older-id"
    )
    response = asyncio.run(chat_cli._ask_question(QUESTION, session=session))
    assert session.conversation_id != conversation
    assert session.dataset_version_id == active.id
    assert session.parent_turn_id == response.metadata.turn_id
    assert repo.get_turns(conversation) == []
    assert len(repo.get_turns(session.conversation_id)) == 1
    assert "import changed" in capsys.readouterr().err
    gateway.complete.assert_not_awaited()


def test_interrupted_turn_leaves_no_pending_history(databases, monkeypatch):
    import asyncio

    repo, _managed, _override, _active, _gateway = databases
    before_cache = _cache_snapshot(repo)

    async def cancelled(*_args, **_kwargs):
        raise asyncio.CancelledError

    monkeypatch.setattr(chat_cli.ChatOrchestrator, "answer", cancelled)
    session = chat_cli._ChatSession()
    with pytest.raises(asyncio.CancelledError):
        asyncio.run(chat_cli._ask_question(QUESTION, session=session))
    turns = repo.get_turns(session.conversation_id)
    assert len(turns) == 1
    turn = turns[0]
    assert turn["state"] == "cancelled"
    assert turn["cache_outcome"] == "cancelled"
    assert turn["completed_at"] is not None
    assert turn["response_json"] is None
    assert turn["canonical_plan_json"] is None
    assert turn["error_message"] == "The answer could not be completed."
    assert session.parent_turn_id is None
    assert repo.terminate_turn(str(turn["id"]), state="failed", message="late") is False
    assert _cache_snapshot(repo) == before_cache == []


def test_loop_can_answer_a_complete_question_after_a_fallback(databases, monkeypatch, capsys):
    repo, _managed, _override, _active, gateway = databases
    monkeypatch.setattr(
        chat_cli.sys, "stdin", io.StringIO(f"Top 5 runs by pace\n{QUESTION}\n/quit\n")
    )
    assert chat_cli.main(["--interactive", "--json"]) == 0
    responses = [json.loads(line) for line in capsys.readouterr().out.splitlines()]
    assert [item["template_id"] for item in responses] == ["fallback", "workout_card"]
    conversation = repo.list_conversations()[0]
    assert len(repo.get_turns(conversation["id"])) == 2
    gateway.complete.assert_not_awaited()


async def _ask_channel(channel, gateway, question, **options):
    if channel == "cli":
        return await chat_cli._ask_question(question, **options)
    app = create_app()
    app.dependency_overrides[_get_gateway] = lambda: gateway
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        result = await client.post("/api/chat", json={"question": question, **options})
    assert result.status_code == 200
    return ChatResponse.model_validate(result.json())


@pytest.mark.parametrize("channel", ["http", "cli"])
@pytest.mark.parametrize("kind", ["exact", "canonical", "history"])
@pytest.mark.parametrize(
    ("version", "planner"),
    [
        ("v8", "typed-plan-v2"),
        ("v9", "typed-plan-v4"),
        ("v14", "typed-plan-v6"),
        ("v16", "typed-plan-v7"),
        ("v17", "typed-plan-v8"),
        ("v18", "typed-plan-v8"),
        ("v19", "typed-plan-v9"),
        ("v20", "typed-plan-v9"),
        ("v21", "typed-plan-v9"),
        ("v22", "typed-plan-v9"),
        ("v23", "typed-plan-v9"),
        ("v24", "typed-plan-v9"),
    ],
)
async def test_pre_fix_scoped_answers_cannot_bypass_corrected_planning(
    databases, monkeypatch, channel, kind, version, planner
):
    repo, managed, _override, active, gateway = databases
    question = "Show daily steps from 2026-06-01 to 2026-06-03"
    correct = await chat_cli._ask_question(question, cache_mode="fresh")
    wrong = await chat_cli._ask_question("Show daily steps", cache_mode="fresh")
    assert correct.data != wrong.data
    with duckdb.connect(str(managed), read_only=True) as conn:
        plan = plan_local_question(question, get_data_profile(conn))
    assert plan is not None
    # Older history could contain an incorrect semantic answer recorded against
    # the requested plan. Equal arguments alone cannot establish trust.
    old_plan = {**plan, "snapshot_contract": "leased-generation-v1", "planner_contract": planner}
    turn: str | None = None
    before_turn: dict[str, object] | None = None
    before_cache: list[tuple[object, ...]] = []
    if kind == "history":
        conversation = repo.create_conversation("Synthetic old scope", active.id)
        turn = repo.add_completed_turn(
            conversation,
            question,
            wrong.model_dump_json(),
            "default",
            "cached",
            canonical_plan=old_plan,
        )
        before_turn = repo.get_turn(turn)
        assert before_turn is not None
    else:
        with monkeypatch.context() as patch:
            patch.setattr(cache_keys, "CACHE_KEY_VERSION", f"chat-cache-{version}")
            patch.setattr(cache_keys, "PLANNER_CONTRACT", planner)
            key = cache_keys.build_cache_key(
                kind,
                question if kind == "exact" else plan,
                generation_identity=cache_keys.generation_identity(repo.get_provider_config()),
            )
        repo.put_cached_response(key, active.id, wrong.model_dump_json(), canonical_plan=plan)
        before_cache = _cache_snapshot(repo)
        assert before_cache

    result = await _ask_channel(channel, gateway, question)
    assert result.data == correct.data
    assert result.metadata.provenance == "deterministic_local"
    if kind == "history":
        assert turn is not None and before_turn is not None
        assert repo.get_turn(turn) == before_turn  # Preserve the old transcript unchanged.
    else:
        assert all(row in _cache_snapshot(repo) for row in before_cache)
    gateway.complete.assert_not_awaited()


@pytest.mark.parametrize("origin", ["http", "cli"])
async def test_semantic_answer_reuse_respects_settings_without_leaking_endpoints(databases, origin):
    repo, _managed, _override, active, gateway = databases
    conversation = repo.create_conversation("Scope check", active.id)
    original = repo.set_provider_config(
        {
            "provider": "local",
            "litert_model": "synthetic:first",
            "litert_base_url": "http://127.0.0.1:9021/private-fixture",
        }
    )
    first = await _ask_channel(origin, gateway, QUESTION, conversation_id=conversation)
    assert first.metadata.provenance == "deterministic_local"
    recorded = repo.get_turns(conversation)[0]
    assert "private-fixture" not in recorded["canonical_plan_json"]
    assert "synthetic:first" not in recorded["canonical_plan_json"]
    repo.clear_cache()
    same = await _ask_channel("http", gateway, "Show me my most recent run")
    assert same.metadata.provenance == "semantic_cached"
    repo.clear_cache()
    updated = repo.set_provider_config({"litert_model": "synthetic:second"})
    assert cache_keys.generation_identity(original) != cache_keys.generation_identity(updated)

    changed = await _ask_channel("http", gateway, QUESTION)
    assert changed.metadata.provenance == "deterministic_local"
    assert changed.data == first.data
    assert repo.get_turns(conversation) == [recorded]
    gateway.complete.assert_not_awaited()


@pytest.mark.parametrize("old_history", ["v4", "unbound", "malformed"])
async def test_untrusted_or_damaged_history_is_a_miss_not_a_chat_error(databases, old_history):
    repo, _managed, _override, active, gateway = databases
    conversation = repo.create_conversation("Earlier answers", active.id)
    first = await _ask_channel("http", gateway, QUESTION, conversation_id=conversation)
    row = repo.get_turns(conversation)[0]
    plan = json.loads(row["canonical_plan_json"])
    encoded = row["response_json"]
    if old_history == "v4":
        plan["planner_contract"] = "typed-plan-v4"
    elif old_history == "unbound":
        plan.pop("generation_id", None)
    else:
        encoded = "{truncated"
    with repo.session() as conn:
        conn.execute(
            "UPDATE turns SET canonical_plan_json = ?, response_json = ? WHERE id = ?",
            [json.dumps(plan), encoded, row["id"]],
        )
    before = repo.get_turns(conversation)
    repo.clear_cache()
    result = await _ask_channel("http", gateway, QUESTION)
    assert result.metadata.provenance == "deterministic_local"
    assert result.data == first.data
    assert repo.get_turns(conversation) == before
    gateway.complete.assert_not_awaited()


@pytest.mark.parametrize("channel", ["http", "cli"])
async def test_current_scoped_intents_reuse_exact_and_canonical_answers(databases, channel):
    repo, _managed, _override, _active, gateway = databases
    question = "Show daily steps from 2026-06-01 to 2026-06-03"
    first = await _ask_channel(channel, gateway, question)
    exact = await _ask_channel(channel, gateway, question)
    equivalent = await _ask_channel(
        channel, gateway, "Please show daily steps between 2026-06-01 and 2026-06-03"
    )
    assert first.metadata.provenance == "deterministic_local"
    assert exact.metadata.provenance == equivalent.metadata.provenance == "cached"
    assert first.data == exact.data == equivalent.data
    # Synthetic cache removal exercises history independently of exact/canonical.
    conversation = repo.create_conversation(
        "Synthetic current scope", first.metadata.dataset_version_id
    )
    await _ask_channel(channel, gateway, question, conversation_id=conversation)
    repo.clear_cache()
    if channel == "http":
        semantic = await _ask_channel(channel, gateway, question)
        assert semantic.metadata.provenance == "semantic_cached"
        assert semantic.data == first.data
    gateway.complete.assert_not_awaited()


@pytest.mark.parametrize("channel", ["http", "cli"])
@pytest.mark.parametrize("legacy", [False, True])
async def test_selected_parent_contract_and_scoped_cache_precedence(databases, channel, legacy):
    repo, _managed, _override, active, gateway = databases
    conversation = repo.create_conversation("Synthetic scoped parent", active.id)
    parent = await _ask_channel(
        channel,
        gateway,
        "Show weekly steps from 2026-06-01 to 2026-06-03",
        conversation_id=conversation,
    )
    # Warm the generic 90-day daily plan that must not replace the selected scope.
    await _ask_channel(channel, gateway, "Show daily steps")
    if legacy:
        with repo.session() as store:
            row = repo.get_turn(parent.metadata.turn_id, conn=store)
            plan = json.loads(row["canonical_plan_json"])
            del plan["planner_contract"]
            store.execute(
                "UPDATE turns SET canonical_plan_json = ? WHERE id = ?",
                [json.dumps(plan), parent.metadata.turn_id],
            )
    result = await _ask_channel(
        channel,
        gateway,
        "Show steps daily instead",
        conversation_id=conversation,
        parent_turn_id=parent.metadata.turn_id,
    )
    if legacy:
        assert result.template_id == "fallback"
        assert result.data["reason"] == "clarification_needed"
    else:
        assert result.template_id == "trend_chart"
        assert len(result.data["series"]) == 3
    gateway.complete.assert_not_awaited()


@pytest.mark.parametrize("channel", ["http", "cli"])
@pytest.mark.parametrize(
    "question",
    [
        pytest.param(QUESTION, id="exact"),
        pytest.param("Please show my last run", id="canonical"),
    ],
)
async def test_cached_answers_do_not_borrow_a_turn_id(databases, question, channel):
    repo, _managed, _override, active, gateway = databases
    http_conversation = repo.create_conversation("HTTP origin", active.id)
    warmed = await _ask_channel("http", gateway, QUESTION, conversation_id=http_conversation)
    origin_turn_id = warmed.metadata.turn_id
    assert origin_turn_id is not None
    origin_turns = repo.get_turns(http_conversation)

    cache_identity = cache_keys.generation_identity(repo.get_provider_config())
    exact_key = cache_keys.build_cache_key("exact", question, generation_identity=cache_identity)

    def _assert_rewritten_cache_has_no_turn_id(*forbidden_ids: str) -> None:
        with repo.session() as conn:
            exact_row = conn.execute(
                "SELECT response_json, canonical_plan_json FROM cache_entries WHERE cache_key = ?",
                [exact_key],
            ).fetchone()
            assert exact_row is not None
            canonical_key = cache_keys.build_cache_key(
                "canonical",
                json.loads(exact_row["canonical_plan_json"]),
                generation_identity=cache_identity,
            )
            rows = conn.execute(
                "SELECT response_json FROM cache_entries WHERE cache_key IN (?, ?)",
                [exact_key, canonical_key],
            ).fetchall()
        assert len(rows) == 2
        for row in rows:
            cached_envelope = ChatResponse.model_validate_json(row["response_json"])
            assert cached_envelope.metadata.turn_id is None
            for forbidden in forbidden_ids:
                assert forbidden not in row["response_json"]

    # Previous app versions wrote the originating turn reference into shared cache entries.
    # Seed that on purpose so both the exact and canonical read paths must strip it.
    with repo.session() as conn:
        original = conn.execute("SELECT response_json FROM cache_entries").fetchall()
        assert len(original) == 2
        assert all(origin_turn_id not in row["response_json"] for row in original)
        conn.execute("UPDATE cache_entries SET response_json = ?", [warmed.model_dump_json()])

    independent = await _ask_channel(channel, gateway, question)
    assert independent.data == warmed.data
    assert independent.metadata.provenance == "cached"
    assert independent.metadata.turn_id is None
    assert repo.get_turns(http_conversation) == origin_turns
    _assert_rewritten_cache_has_no_turn_id(origin_turn_id)

    other_conversation = repo.create_conversation("Other conversation", active.id)
    other_turn = await _ask_channel(channel, gateway, question, conversation_id=other_conversation)
    assert other_turn.data == warmed.data
    assert other_turn.metadata.provenance == "cached"
    assert other_turn.metadata.turn_id is not None
    assert other_turn.metadata.turn_id != origin_turn_id
    saved_turns = repo.get_turns(other_conversation)
    assert [turn["id"] for turn in saved_turns] == [other_turn.metadata.turn_id]
    assert (
        ChatResponse.model_validate_json(saved_turns[0]["response_json"]).metadata.turn_id
        == other_turn.metadata.turn_id
    )
    assert repo.get_turns(http_conversation) == origin_turns
    _assert_rewritten_cache_has_no_turn_id(origin_turn_id, other_turn.metadata.turn_id)
    gateway.complete.assert_not_awaited()


_EXACT = {
    "prephase_profile": 0,
    "orchestrator_profile": 0,
    "prephase_plan": 0,
    "orchestrator_plan": 0,
}
_PREPARED = {**_EXACT, "prephase_profile": 1, "prephase_plan": 1}
_SLEEP = {**_PREPARED, "orchestrator_plan": 1}


def _instrument_answer_path(monkeypatch, gateway):
    """Count answer preparation separately from managed dataset recovery."""
    from app.api import chat as chat_api
    from app.llm import litert
    from app.llm import orchestrator as orchestrator_mod

    counters = {
        "prephase_profile": Mock(wraps=get_data_profile),
        "orchestrator_profile": Mock(wraps=orchestrator_mod.get_data_profile),
        "prephase_plan": Mock(wraps=plan_local_question),
        "orchestrator_plan": Mock(wraps=orchestrator_mod.plan_local_question),
    }
    for module in (chat_cli, chat_api):
        monkeypatch.setattr(module, "get_data_profile", counters["prephase_profile"])
        monkeypatch.setattr(module, "plan_local_question", counters["prephase_plan"])
    monkeypatch.setattr(orchestrator_mod, "get_data_profile", counters["orchestrator_profile"])
    monkeypatch.setattr(orchestrator_mod, "plan_local_question", counters["orchestrator_plan"])

    server_probe = Mock(side_effect=AssertionError("local server probe denied"))
    monkeypatch.setattr(chat_cli, "_ensure_local_server", server_probe)
    monkeypatch.setattr(litert, "health", server_probe)
    monkeypatch.setattr(litert, "ensure_running", server_probe)
    monkeypatch.setattr(litert, "status", server_probe)

    provider_call = AsyncMock(side_effect=AssertionError("provider completion denied"))
    gateway.complete = provider_call
    gateway.client = Mock()
    gateway.client.chat.completions.create = provider_call

    def take():
        server_probe.assert_not_called()
        provider_call.assert_not_called()
        assert not gateway.client.mock_calls
        counts = {name: spy.call_count for name, spy in counters.items()}
        for spy in counters.values():
            spy.reset_mock()
        return counts

    return take


async def test_cli_single_pass_counts_and_http_parity(databases, monkeypatch):
    repo, _managed, _override, active, gateway = databases
    take = _instrument_answer_path(monkeypatch, gateway)
    steps_q = "Show daily steps from 2026-06-01 to 2026-06-03"
    sleep_q = "Show daily sleep from 2026-06-01 to 2026-06-10"
    steps = [
        ("miss", QUESTION, "default", _PREPARED, "workout_card", "deterministic_local"),
        ("exact", QUESTION, "default", _EXACT, "workout_card", "cached"),
        ("canonical", "Please show my last run", "default", _PREPARED, "workout_card", "cached"),
        ("fresh_1", QUESTION, "fresh", _PREPARED, "workout_card", "deterministic_local"),
        ("fresh_2", QUESTION, "fresh", _PREPARED, "workout_card", "deterministic_local"),
        ("steps", steps_q, "default", _PREPARED, "trend_chart", "deterministic_local"),
        ("sleep", sleep_q, "default", _SLEEP, "trend_chart", "deterministic_local"),
    ]
    results = {}
    for channel in ("http", "cli"):
        repo.clear_cache()
        by_step = {}
        for name, question, mode, expected, template_id, provenance in steps:
            res = await _ask_channel(channel, gateway, question, cache_mode=mode)
            assert take() == expected, (channel, name)
            assert (res.template_id, res.metadata.provenance) == (template_id, provenance)
            assert (res.metadata.dataset_version_id, res.metadata.turn_id) == (active.id, None)
            by_step[name] = res
        assert by_step["miss"].data["duration_minutes"] == 45.5
        assert len(by_step["steps"].data["series"]) == 3
        assert any(point["value"] is not None for point in by_step["sleep"].data["series"])
        results[channel] = by_step

    for name, *_ in steps:
        assert results["cli"][name] == results["http"][name]


@pytest.mark.usefixtures("override_database")
async def test_cli_single_pass_external_unbound_database(databases, monkeypatch):
    repo, _managed, override, _active, gateway = databases
    take = _instrument_answer_path(monkeypatch, gateway)
    assert (await _ask_channel("http", gateway, QUESTION)).data["duration_minutes"] == 45.5
    assert take() == _PREPARED
    before = _cache_snapshot(repo)
    empty_meta = ("dataset_version_id", "coverage_start", "coverage_end", "generated_at", "turn_id")
    for mode in ("default", "fresh"):
        res = await _ask_channel("cli", gateway, QUESTION, db_path=override, cache_mode=mode)
        assert take() == _PREPARED
        assert (res.template_id, res.data["duration_minutes"]) == ("workout_card", 999)
        assert res.metadata.provenance == "deterministic_local"
        assert all(getattr(res.metadata, field) is None for field in empty_meta)
    assert _cache_snapshot(repo) == before


async def test_cli_single_pass_scoped_followup_and_invalid_parent(databases, monkeypatch):
    repo, _managed, _override, active, gateway = databases
    take = _instrument_answer_path(monkeypatch, gateway)
    q_parent = "Show weekly steps from 2026-06-01 to 2026-06-03"
    q_day = "Show steps daily instead"
    q_sleep = "Show deep sleep daily instead"
    followups, sleep_overrides, cids, pids = {}, {}, {}, {}
    for channel in ("http", "cli"):
        repo.clear_cache()
        cid = repo.create_conversation(f"{channel} scoped", active.id)
        cids[channel] = cid
        parent = await _ask_channel(channel, gateway, q_parent, conversation_id=cid)
        assert take() == _PREPARED
        assert parent.metadata.provenance == "deterministic_local"
        assert parent.metadata.resolved_parent_turn_id is None
        assert "resolved_parent_turn_id" not in parent.model_dump()["metadata"]
        pid = parent.metadata.turn_id
        assert pid
        pids[channel] = pid
        child = await _ask_channel(channel, gateway, q_day, conversation_id=cid, parent_turn_id=pid)
        assert take() == _PREPARED
        assert (child.template_id, len(child.data["series"])) == ("trend_chart", 3)
        assert child.metadata.provenance == "deterministic_local"
        assert child.metadata.resolved_parent_turn_id == pid
        followups[channel] = child
        sleep = await _ask_channel(
            channel, gateway, q_sleep, conversation_id=cid, parent_turn_id=pid, cache_mode="fresh"
        )
        assert take() == _SLEEP
        assert (sleep.template_id, sleep.data["reason"]) == ("fallback", "unsupported")
        assert sleep.metadata.provenance == "fallback" and sleep.metadata.turn_id
        assert sleep.metadata.resolved_parent_turn_id is None
        assert "resolved_parent_turn_id" not in sleep.model_dump()["metadata"]
        sleep_overrides[channel] = sleep

    for pair, excl in (
        (followups, {"metadata": {"turn_id", "resolved_parent_turn_id"}}),
        (sleep_overrides, {"metadata": {"turn_id"}}),
    ):
        cli_res, http_res = pair["cli"], pair["http"]
        assert cli_res.model_dump(exclude=excl) == http_res.model_dump(exclude=excl)
        assert cli_res.metadata.turn_id and cli_res.metadata.turn_id != http_res.metadata.turn_id
    assert followups["cli"].metadata.resolved_parent_turn_id == pids["cli"]
    assert followups["http"].metadata.resolved_parent_turn_id == pids["http"]
    assert (
        followups["cli"].metadata.resolved_parent_turn_id
        != followups["http"].metadata.resolved_parent_turn_id
    )

    invalid = await _ask_channel(
        "cli", gateway, q_day, conversation_id=cids["cli"], parent_turn_id="missing-turn"
    )
    assert take() == _PREPARED
    assert (invalid.template_id, invalid.data["reason"]) == ("fallback", "clarification_needed")
    assert invalid.metadata.provenance == "deterministic_local" and invalid.metadata.turn_id
    assert invalid.metadata.resolved_parent_turn_id is None
    assert "resolved_parent_turn_id" not in invalid.model_dump()["metadata"]


async def test_recent_workouts_http_cli_cache_semantic_and_fallbacks(databases):
    repo, _managed, _override, active, gateway = databases
    base_q = "Show my last 2 workouts"

    http_first = await _ask_channel("http", gateway, base_q)
    assert (http_first.template_id, http_first.metadata.provenance) == (
        "recent_workouts",
        "deterministic_local",
    )
    assert len(http_first.data["workouts"]) == 2 and http_first.data["has_more"] is True
    assert http_first.narrative == "Showing 2 matching workouts, newest first."

    cli_exact = await _ask_channel("cli", gateway, base_q)
    cli_canon = await _ask_channel("cli", gateway, "List my recent 2 workouts")
    cli_fresh = await _ask_channel("cli", gateway, base_q, cache_mode="fresh")
    assert cli_exact.metadata.provenance == cli_canon.metadata.provenance == "cached"
    assert cli_fresh.metadata.provenance == "deterministic_local"
    assert cli_exact.data == cli_canon.data == cli_fresh.data == http_first.data
    assert cli_fresh.model_dump(exclude={"metadata": {"generated_at"}}) == http_first.model_dump(
        exclude={"metadata": {"generated_at"}}
    )

    repo.clear_cache()
    cid = repo.create_conversation("Recent workouts", active.id)
    await _ask_channel("http", gateway, base_q, conversation_id=cid)
    repo.clear_cache()
    sem_hit = await _ask_channel("http", gateway, "List my last 2 workouts")
    assert sem_hit.metadata.provenance == "semantic_cached" and sem_hit.data == http_first.data

    for question, count, dates, narrative in (
        ("Show my last 3 workouts", 3, (None, None), "Showing 3 matching workouts, newest first."),
        ("Show my last 2 runs", 1, (None, None), "Showing 1 matching workout."),
        (
            "Show my last 2 workouts from 2026-06-05 to 2026-06-06",
            2,
            ("2026-06-05", "2026-06-06"),
            "Showing 2 matching workouts from 5 Jun 2026 to 6 Jun 2026, newest first.",
        ),
    ):
        repo.clear_cache()
        res = await _ask_channel("http", gateway, question)
        assert (res.template_id, res.metadata.provenance) == (
            "recent_workouts",
            "deterministic_local",
        )
        assert len(res.data["workouts"]) == count and res.narrative == narrative
        assert (res.data["start_date"], res.data["end_date"]) == dates

    no_match = await _ask_channel(
        "http", gateway, "Show my last 2 workouts from 2026-06-01 to 2026-06-02"
    )
    assert (no_match.template_id, no_match.data["reason"]) == ("fallback", "no_matching_data")
    assert "from 1 Jun 2026 to 2 Jun 2026" in (no_match.data["text"] or "")
    clarify = await _ask_channel("cli", gateway, "Show my last 25 workouts")
    assert (clarify.template_id, clarify.data["reason"]) == ("fallback", "clarification_needed")
    gateway.complete.assert_not_awaited()


def _ask_real(channel, gateway, capsys, question, cid=None, pid=None):
    """Use the HTTP route or the CLI argument parser with the same selected turn."""
    import asyncio

    options = {"conversation_id": cid, "parent_turn_id": pid}
    if channel == "http":
        return asyncio.run(_ask_channel("http", gateway, question, **options))
    cli = []
    for key, value in options.items():
        if value is not None:
            cli.extend(["--" + key.replace("_", "-"), value])
    return ChatResponse.model_validate(_run(capsys, None, question, *cli)[0])


def _stored_plan(repo, turn_id):
    plan = json.loads(repo.get_turn(turn_id)["canonical_plan_json"])
    return plan["tool_name"], plan["arguments"]


@pytest.mark.parametrize("channel", ["http", "cli"])
def test_workout_followup_preserves_the_selected_scope_and_isolates_other_chats(
    databases, monkeypatch, capsys, channel
):
    repo, _managed, _override, active, gateway = databases
    take = _instrument_answer_path(monkeypatch, gateway)
    span = "from 2026-06-05 to 2026-06-08"
    cases = (
        (f"Show my last 2 workouts {span}", "recent_workouts", "Only runs", "Running"),
        (f"Show my training summary {span}", "period_summary", "Only runs", "Running"),
        ("Compare my workouts last week vs this week", "comparison", "Cycling only", "Cycling"),
        (f"Top 2 gym sessions by duration {span}", "ranked_list", "Only runs", "Running"),
    )

    other_parent_id = None
    for parent_q, template, followup_q, activity in cases:
        cid = repo.create_conversation(f"{channel} {template}", active.id)
        parent = _ask_real(channel, gateway, capsys, parent_q, cid)
        assert parent.template_id == template and parent.metadata.turn_id
        parent_tool, parent_args = _stored_plan(repo, parent.metadata.turn_id)
        if template == "recent_workouts":
            assert [w["activity_type"] for w in parent.data["workouts"]] == [
                "Cycling",
                "Traditional Strength Training",
            ]
            other_parent_id = parent.metadata.turn_id

        latest = _ask_real(channel, gateway, capsys, "Show my last workout", cid)
        assert latest.metadata.turn_id and latest.metadata.turn_id != parent.metadata.turn_id
        assert repo.get_turns(cid)[-1]["id"] == latest.metadata.turn_id

        before_cache = _cache_snapshot(repo)
        child = _ask_real(channel, gateway, capsys, followup_q, cid, parent.metadata.turn_id)
        assert child.template_id == template and child.metadata.provenance == "deterministic_local"
        assert _stored_plan(repo, child.metadata.turn_id) == (
            parent_tool,
            {**parent_args, "activity_type": activity},
        )
        if template == "recent_workouts":
            workouts = child.data["workouts"]
            assert not child.data["has_more"]
            assert [(w["activity_type"], w["duration_minutes"]) for w in workouts] == [
                ("Running", 45.5)
            ]
        elif template == "period_summary":
            vals = {m["label"]: m["value"] for m in child.data["metrics"]}
            assert (vals["Workouts"], vals["Total Distance"]) == (1, 8.5)
        elif template == "comparison":
            vals = {m["label"]: (m["this_value"], m["last_value"]) for m in child.data["metrics"]}
            assert child.data["title"].startswith("Cycling:")
            assert (vals["Sessions"], vals["Total Distance"]) == ((0, 1), (None, 45.0))
        else:
            assert [(r["label"], r["value"]) for r in child.data["rows"]] == [
                ("Running — 2026-06-05", 45.5)
            ]
        assert _cache_snapshot(repo) == before_cache

    empty_cid = repo.create_conversation(f"{channel} empty", active.id)
    for cid in (None, empty_cid):
        res = _ask_real(channel, gateway, capsys, "Only runs", cid)
        assert (res.template_id, res.data["reason"]) == ("fallback", "clarification_needed")

    reject_cid = repo.create_conversation(f"{channel} reject", active.id)
    single = _ask_real(channel, gateway, capsys, "Show my last workout", reject_cid)
    metric_cmp = _ask_real(
        channel, gateway, capsys, "Compare steps last week vs this week", reject_cid
    )
    assert (single.template_id, metric_cmp.template_id) == ("workout_card", "comparison")
    for pid in (single.metadata.turn_id, metric_cmp.metadata.turn_id, other_parent_id, "missing"):
        res = _ask_real(channel, gateway, capsys, "Only runs", reject_cid, pid)
        assert (res.template_id, res.data["reason"]) == ("fallback", "clarification_needed")
    take()


def test_workout_followup_implicit_http_and_cli_modes(databases, monkeypatch, capsys):
    repo, _managed, _override, active, gateway = databases
    take = _instrument_answer_path(monkeypatch, gateway)
    recent_q = "Show my last 2 workouts from 2026-06-05 to 2026-06-08"
    summary_q = "Show my training summary from 2026-06-05 to 2026-06-08"

    http_cid = repo.create_conversation("HTTP implicit", active.id)
    http_parent = _ask_real("http", gateway, capsys, recent_q, http_cid)
    tool, args = _stored_plan(repo, http_parent.metadata.turn_id)
    sole = _ask_real("http", gateway, capsys, "Only runs", http_cid)
    assert sole.template_id == "recent_workouts"
    assert [w["activity_type"] for w in sole.data["workouts"]] == ["Running"]
    assert _stored_plan(repo, sole.metadata.turn_id) == (tool, {**args, "activity_type": "Running"})

    _ask_real("http", gateway, capsys, summary_q, http_cid)
    ambig = _ask_real("http", gateway, capsys, "Cycling only", http_cid)
    assert (ambig.template_id, ambig.data["reason"]) == ("fallback", "clarification_needed")
    assert "Which result should I use?" in ambig.narrative

    cli_cid = repo.create_conversation("CLI one-shot", active.id)
    _ask_real("cli", gateway, capsys, recent_q, cli_cid)
    no_parent = _ask_real("cli", gateway, capsys, "Only runs", cli_cid)
    assert (no_parent.template_id, no_parent.data["reason"]) == ("fallback", "clarification_needed")

    monkeypatch.setattr(
        chat_cli.sys, "stdin", io.StringIO(f"{recent_q}\nOnly runs\nCycling only\n/quit\n")
    )
    assert chat_cli.main(["--interactive", "--json"]) == 0
    loop = [ChatResponse.model_validate_json(line) for line in capsys.readouterr().out.splitlines()]
    assert [r.template_id for r in loop] == ["recent_workouts"] * 3
    assert [[w["activity_type"] for w in r.data["workouts"]] for r in loop[1:]] == [
        ["Running"],
        ["Cycling"],
    ]
    take()


@pytest.mark.parametrize("channel", ["http", "cli"])
def test_measurement_trend_compare_previous_period_http_and_cli(
    databases, monkeypatch, capsys, channel
):
    from datetime import date

    from app.presentation import format_date_range

    repo, _managed, _override, active, gateway = databases
    take = _instrument_answer_path(monkeypatch, gateway)
    q_cmp = "Compare to the previous period"
    this_label = format_date_range(date(2026, 6, 8), date(2026, 6, 10))
    last_label = format_date_range(date(2026, 6, 5), date(2026, 6, 7))
    supported = (
        ("steps", "steps", (30800 / 3, 25100 / 3, 1900.0), (3, 3, 3, 3)),
        ("resting HR", "resting_hr", (48.5, 51.0, -2.5), (2, 3, 1, 3)),
        ("HRV", "hrv", (38.9, 48.65, -9.75), (1, 3, 2, 3)),
    )

    for label, metric_id, means, coverage in supported:
        cid = repo.create_conversation(f"{channel} {metric_id}", active.id)
        parent_q = f"Show daily {label} from 2026-06-08 to 2026-06-10"
        parent = _ask_real(channel, gateway, capsys, parent_q, cid)
        assert parent.template_id == "trend_chart"
        assert _stored_plan(repo, parent.metadata.turn_id)[0] == "get_trend"
        child = _ask_real(channel, gateway, capsys, q_cmp, cid, parent.metadata.turn_id)
        assert child.template_id == "comparison"
        assert child.metadata.provenance == "deterministic_local"
        assert _stored_plan(repo, child.metadata.turn_id) == (
            "get_comparison",
            {
                "this_start": "2026-06-08",
                "this_end": "2026-06-10",
                "last_start": "2026-06-05",
                "last_end": "2026-06-07",
                "this_label": this_label,
                "last_label": last_label,
                "metric_ids": [metric_id],
            },
        )
        assert (child.data["this_period_label"], child.data["last_period_label"]) == (
            this_label,
            last_label,
        )
        assert len(child.data["metrics"]) == 1
        row = child.data["metrics"][0]
        assert (row["this_value"], row["last_value"], row["delta"]) == pytest.approx(means)
        assert (
            row["this_observed_days"],
            row["this_requested_days"],
            row["last_observed_days"],
            row["last_requested_days"],
        ) == coverage

    for metric in ("sleep", "active energy"):
        cid = repo.create_conversation(f"{channel} {metric}", active.id)
        parent = _ask_real(
            channel, gateway, capsys, f"Show daily {metric} from 2026-06-08 to 2026-06-10", cid
        )
        assert parent.template_id == "trend_chart"
        child = _ask_real(channel, gateway, capsys, q_cmp, cid, parent.metadata.turn_id)
        assert (child.template_id, child.data["reason"]) == ("fallback", "clarification_needed")
        text = child.data["text"] or ""
        if metric == "sleep":
            assert "can't compare sleep periods" in text
            assert "both date ranges" not in text
        else:
            assert "training summary" in text and "both date ranges" in text
    take()


_SLEEP_META = (
    "Sleep interval coverage",
    "Sleep",
    "hours",
    "Measured sleep interval coverage includes awake and in-bed records. "
    "It does not measure time asleep. Missing periods have no matching records.",
)
_SLEEP_Q = "Show daily sleep from 2026-06-05 to 2026-06-09"


def _cache_hits(repo: AppStateRepository) -> dict[str, int]:
    with repo.session() as conn:
        return {
            str(row["cache_key"]): int(row["hit_count"])
            for row in conn.execute("SELECT cache_key, hit_count FROM cache_entries")
        }


def _trend_meta(res: ChatResponse) -> tuple[str, str, str, str]:
    return (
        res.data["title"],
        res.data["metric_label"],
        res.data["metric_unit"],
        res.narrative,
    )


@pytest.mark.parametrize("channel", ["http", "cli"])
def test_sleep_followup_regroup_chain_and_independent_questions(
    databases, monkeypatch, capsys, channel
):
    repo, _managed, _override, active, gateway = databases
    take = _instrument_answer_path(monkeypatch, gateway)
    gen = cache_keys.generation_identity(repo.get_provider_config())
    cid = repo.create_conversation(f"{channel} sleep chain", active.id)

    def ask(q, p=None, target_cid=cid):
        return _ask_real(channel, gateway, capsys, q, target_cid, p)

    parent = ask(_SLEEP_Q)
    assert parent.data["granularity"] == "day"
    assert parent.metadata.followup_suggestions == ["By week", "By month"]
    assert json.loads(str(repo.get_turn(parent.metadata.turn_id)["response_json"]))["metadata"][
        "followup_suggestions"
    ] == ["By week", "By month"]
    assert [(p["bucket"], p["value"]) for p in parent.data["series"]] == [
        ("2026-06-05", 7.5),
        ("2026-06-06", None),
        ("2026-06-07", None),
        ("2026-06-08", 7.0),
        ("2026-06-09", None),
    ]
    assert _trend_meta(parent) == _SLEEP_META
    newer = ask("Show daily steps from 2026-06-01 to 2026-06-03")
    assert newer.metadata.turn_id and newer.metadata.turn_id != parent.metadata.turn_id

    pid = parent.metadata.turn_id
    for q, gran, series, prov, expected_suggestions in (
        (
            "By week",
            "week",
            [("2026-W23", 7.5), ("2026-W24", 7.0)],
            "deterministic_local",
            ["By day", "By month"],
        ),
        (
            "By month",
            "month",
            [("2026-06", 14.5)],
            "deterministic_local",
            ["By day", "By week"],
        ),
        (
            "By day",
            "day",
            [
                ("2026-06-05", 7.5),
                ("2026-06-06", None),
                ("2026-06-07", None),
                ("2026-06-08", 7.0),
                ("2026-06-09", None),
            ],
            "cached",
            ["By week", "By month"],
        ),
    ):
        before = _cache_snapshot(repo)
        before_hits = _cache_hits(repo)
        res = ask(q, pid)
        assert (res.template_id, res.metadata.provenance) == ("trend_chart", prov)
        assert res.data["granularity"] == gran
        assert res.metadata.dataset_version_id == active.id
        assert res.metadata.followup_suggestions == expected_suggestions
        assert "Compare to previous period" not in res.metadata.followup_suggestions
        stored_meta = json.loads(str(repo.get_turn(res.metadata.turn_id)["response_json"]))[
            "metadata"
        ]
        assert stored_meta["followup_suggestions"] == expected_suggestions
        assert stored_meta["dataset_version_id"] == active.id
        assert stored_meta["turn_id"] == res.metadata.turn_id
        expected_args = {"start_date": "2026-06-05", "end_date": "2026-06-09", "granularity": gran}
        assert _stored_plan(repo, res.metadata.turn_id) == ("get_sleep_trend", expected_args)
        assert _trend_meta(res) == _SLEEP_META
        assert [(p["bucket"], p["value"]) for p in res.data["series"]] == series
        if prov == "deterministic_local":
            assert _cache_snapshot(repo) == before
        else:
            # "By day" reuses the initial turn's canonical cache entry without adding rows.
            canon_key = cache_keys.build_cache_key(
                "canonical",
                {"tool_name": "get_sleep_trend", "arguments": expected_args},
                generation_identity=gen,
            )
            assert _cache_hits(repo) == {**before_hits, canon_key: before_hits[canon_key] + 1}
        pid = res.metadata.turn_id
    if channel == "http":
        ambig = ask("By week")
        assert ambig.template_id == "fallback" and "Which result should I use?" in ambig.narrative

        mixed_cid = repo.create_conversation("http mixed sleep workout", active.id)
        mixed_sleep = ask("Show daily sleep this week", target_cid=mixed_cid)
        assert (mixed_sleep.template_id, mixed_sleep.data["metric_label"]) == (
            "trend_chart",
            "Sleep",
        )
        assert mixed_sleep.data["granularity"] == "day"
        mixed_workout = ask("Show my last workout", target_cid=mixed_cid)
        assert mixed_workout.template_id == "workout_card"
        guided = ask("By week", target_cid=mixed_cid)
        assert (guided.template_id, guided.data["reason"], guided.metadata.provenance) == (
            "fallback",
            "clarification_needed",
            "deterministic_local",
        )
        assert guided.narrative == (
            "Use “Ask about this answer” on “Show daily sleep this week” to apply this change."
        )
        assert "Show my last workout" not in guided.narrative
        assert repo.get_turn(guided.metadata.turn_id)["canonical_plan_json"] is None

        ask("Show daily steps from 2026-06-01 to 2026-06-03", target_cid=mixed_cid)
        two_choices = ask("By week", target_cid=mixed_cid)
        assert two_choices.narrative == (
            "Which result should I use? Choose one: "
            "Show daily sleep this week; Show daily steps from 2026-06-01 to 2026-06-03."
        )
        assert "Show my last workout" not in two_choices.narrative

        none_cid = repo.create_conversation("http no compatible regroup", active.id)
        ask("Show my last workout", target_cid=none_cid)
        ask("Show my training summary from 2026-06-05 to 2026-06-08", target_cid=none_cid)
        no_match = ask("By week", target_cid=none_cid)
        assert (no_match.template_id, no_match.data["reason"]) == (
            "fallback",
            "clarification_needed",
        )
        assert "day, week, or month" in no_match.narrative
        assert "Show my last workout" not in no_match.narrative
        assert "training summary" not in no_match.narrative

    indep = ask("Show weekly sleep from 2026-06-01 to 2026-06-10", pid)
    indep_args = {"start_date": "2026-06-01", "end_date": "2026-06-10", "granularity": "week"}
    assert _stored_plan(repo, indep.metadata.turn_id) == ("get_sleep_trend", indep_args)
    assert indep.data["granularity"] == "week" and _trend_meta(indep) == _SLEEP_META
    steps = ask("Show daily steps from 2026-06-01 to 2026-06-03", pid)
    assert (
        steps.template_id,
        steps.data["metric_label"],
        steps.data["granularity"],
        len(steps.data["series"]),
    ) == ("trend_chart", "Steps", "day", 3)
    take()


@pytest.mark.parametrize("channel", ["http", "cli"])
def test_sleep_followup_rejections_and_selected_guard(databases, monkeypatch, capsys, channel):
    from app.llm.followup_history import UNUSABLE_PARENT_MESSAGE, plan_conversation_followup

    repo, _managed, _override, active, gateway = databases
    take = _instrument_answer_path(monkeypatch, gateway)
    cid = repo.create_conversation(f"{channel} sleep reject", active.id)

    def ask(q, p=None):
        return _ask_real(channel, gateway, capsys, q, cid, p)

    pid = ask(_SLEEP_Q).metadata.turn_id
    before, guarded_turn = _cache_snapshot(repo), None
    sleep_guided = {
        "Compare to the previous period",
        "Compare that to the prior period",
        "Is that normal?",
        "Diagnose this",
    }
    for q, reason in (
        ("Compare to the previous period", "clarification_needed"),
        ("Compare that to the prior period", "clarification_needed"),
        ("Show steps daily instead", "clarification_needed"),
        ("Group that by hour", "clarification_needed"),
        ("By night", "clarification_needed"),
        ("Only runs", "clarification_needed"),
        ("Show deep sleep daily instead", "unsupported"),
        ("Diagnose my sleep", "unsupported"),
        ("Is that normal?", "clarification_needed"),
        ("Diagnose this", "clarification_needed"),
    ):
        res = ask(q, pid)
        assert res.template_id == "fallback" and res.metadata.provenance == "fallback"
        assert res.metadata.followup_suggestions == []
        assert res.data["reason"] == reason
        text = res.data["text"] or ""
        if q in sleep_guided:
            lowered = text.lower()
            assert "measured sleep interval coverage" in lowered and "time asleep" in lowered
            assert "can't compare sleep periods" in text
            assert "both date ranges" not in lowered
            if q == "Is that normal?":
                guarded_turn = res.metadata.turn_id
    assert _cache_snapshot(repo) == before
    gen = cache_keys.generation_identity(repo.get_provider_config())
    bad = {"start_date": "2026-06-09", "end_date": "2026-06-05", "granularity": "day"}
    bad_plan = cache_keys.snapshot_plan(
        {"tool_name": "get_sleep_trend", "arguments": bad}, generation_id=gen
    )
    bad_id = repo.add_completed_turn(cid, "bad", "{}", "default", "deterministic_local", bad_plan)
    for bad_pid in (bad_id, guarded_turn, "missing-turn"):
        for q in ("By week", "Is that normal?", "Compare to the previous period"):
            res = ask(q, bad_pid)
            assert (res.template_id, res.data["reason"], res.metadata.provenance) == (
                "fallback",
                "clarification_needed",
                "deterministic_local",
            )
            assert res.data["text"] == UNUSABLE_PARENT_MESSAGE
            assert repo.get_turn(res.metadata.turn_id)["canonical_plan_json"] is None
    # Unrelated standalone requests are not intercepted by the selected sleep guard.
    standalone_cmp = _ask_real(channel, gateway, capsys, "Compare to the previous period")
    assert (standalone_cmp.template_id, standalone_cmp.data["reason"]) == (
        "fallback",
        "clarification_needed",
    )
    assert "training summary" in (standalone_cmp.data["text"] or "")
    assert "can't compare sleep periods" not in (standalone_cmp.data["text"] or "")
    assert plan_conversation_followup(
        repo,
        cid,
        active.id,
        "Is that normal?",
        parent_turn_id=None,
        local_plan=None,
    ) == (None, None)
    take()


@pytest.mark.parametrize("channel", ["http", "cli"])
def test_summary_title_activity_override(databases, monkeypatch, capsys, channel):
    repo, _managed, _override, active, gateway = databases
    take = _instrument_answer_path(monkeypatch, gateway)
    cid = repo.create_conversation(f"{channel} summary title", active.id)
    gen = cache_keys.generation_identity(repo.get_provider_config())
    for label, start, end, title, expected_title, follow_q, expected_activity, expected_vals in (
        (
            "stale-change",
            "2026-06-01",
            "2026-06-10",
            "Running this month",
            None,
            "Cycling only",
            "Cycling",
            (1, 45.0),
        ),
        (
            "date-change",
            "2026-06-08",
            "2026-06-08",
            "8 Jun 2026",
            "8 Jun 2026",
            "Cycling only",
            "Cycling",
            (1, 45.0),
        ),
        (
            "stale-same",
            "2026-06-01",
            "2026-06-10",
            "Running this month",
            None,
            "Only runs",
            "Running",
            (1, 8.5),
        ),
        (
            "date-same",
            "2026-06-05",
            "2026-06-05",
            "5 Jun 2026",
            "5 Jun 2026",
            "Only runs",
            "Running",
            (1, 8.5),
        ),
    ):
        args = {"start_date": start, "end_date": end, "activity_type": "Running", "title": title}
        plan = cache_keys.snapshot_plan(
            {"tool_name": "get_period_summary", "arguments": args}, generation_id=gen
        )
        pid = repo.add_completed_turn(cid, label, "{}", "default", "deterministic_local", plan)
        before = _cache_snapshot(repo)
        res = _ask_real(channel, gateway, capsys, follow_q, cid, pid)
        assert res.template_id == "period_summary"
        assert res.metadata.provenance == "deterministic_local"
        vals = {m["label"]: m["value"] for m in res.data["metrics"]}
        assert (vals["Workouts"], vals["Total Distance"]) == expected_vals
        tool, saved = _stored_plan(repo, res.metadata.turn_id)
        assert (tool, saved["activity_type"]) == ("get_period_summary", expected_activity)
        assert (saved["start_date"], saved["end_date"]) == (start, end)
        if expected_activity == "Cycling":
            assert "Only rides" not in res.metadata.followup_suggestions
            assert "Only runs" in res.metadata.followup_suggestions
        else:
            assert "Only runs" not in res.metadata.followup_suggestions
            assert "Only rides" in res.metadata.followup_suggestions
        assert res.data["title"] == f"{expected_activity} summary"
        if expected_title is None:
            assert saved.get("title") != "Running this month"
        else:
            assert saved.get("title") == expected_title
        assert _cache_snapshot(repo) == before
    take()


@pytest.mark.parametrize(("warm", "channel"), [("cli", "http"), ("http", "cli")])
async def test_cached_turn_offers_only_local_edits_without_rescanning(
    databases, monkeypatch, warm, channel
):
    repo, _, _, active, gateway = databases
    take = _instrument_answer_path(monkeypatch, gateway)
    question = "Show my last 2 workouts from 2026-06-05 to 2026-06-08"
    standalone = await _ask_channel(warm, gateway, question)
    assert not standalone.metadata.turn_id and not standalone.metadata.followup_suggestions
    assert take() == _PREPARED

    cid = repo.create_conversation("Edit this one", active.id)
    parent = await _ask_channel(channel, gateway, question, conversation_id=cid)
    assert parent.metadata.provenance == "cached"
    assert take() == _EXACT
    expected = ["Only runs", "Only rides", "Only strength workouts"]
    assert parent.metadata.followup_suggestions == expected
    turn = repo.get_turns(cid)[0]
    assert parent.metadata.turn_id == turn["id"]
    assert json.loads(turn["response_json"])["metadata"]["followup_suggestions"] == expected

    for text, activity in zip(
        expected, ("Running", "Cycling", "Traditional Strength Training"), strict=True
    ):
        answer = await _ask_channel(
            channel, gateway, text, conversation_id=cid, parent_turn_id=turn["id"]
        )
        assert answer.template_id == "recent_workouts"
        assert [workout["activity_type"] for workout in answer.data["workouts"]] == [activity]
        assert answer.metadata.followup_suggestions == [item for item in expected if item != text]
        assert take() == _PREPARED


@pytest.mark.parametrize("channel", ["http", "cli"])
async def test_followup_suggestions_reflect_the_local_metric_and_date_scope(
    databases, monkeypatch, channel
):
    repo, _, _, active, gateway = databases
    take = _instrument_answer_path(monkeypatch, gateway)
    cid = repo.create_conversation("Measurements", active.id)
    compare = "Compare to previous period"
    steps = await _ask_channel(
        channel, gateway, "Show daily steps from 2026-06-06 to 2026-06-08", conversation_id=cid
    )
    assert steps.metadata.followup_suggestions == [compare, "By week", "By month"]
    for text in steps.metadata.followup_suggestions:
        child = await _ask_channel(
            channel, gateway, text, conversation_id=cid, parent_turn_id=steps.metadata.turn_id
        )
        if text == compare:
            assert child.template_id == "comparison"
            assert not child.metadata.followup_suggestions
        else:
            assert child.template_id == "trend_chart"
            assert child.data["granularity"] == text.split()[1]
            assert "By day" in child.metadata.followup_suggestions
            assert text not in child.metadata.followup_suggestions

    cases = [
        ("Show daily steps from 2026-06-01 to 2026-06-03", ["By week", "By month"]),
        ("Show my steps on 6 June 2026", [compare]),
        ("Show daily active energy from 2026-06-06 to 2026-06-08", ["By week", "By month"]),
        ("Show daily sleep from 2026-06-05 to 2026-06-09", ["By week", "By month"]),
        ("Show weekly sleep from 2026-06-05 to 2026-06-09", ["By day", "By month"]),
        ("Show monthly sleep from 2026-06-05 to 2026-06-09", ["By day", "By week"]),
        ("Show daily sleep from 2026-06-08 to 2026-06-08", []),
        ("Show my last workout", []),
        (
            "Show my training summary from 2026-06-06 to 2026-06-08",
            [compare, "Only runs", "Only rides"],
        ),
    ]
    for question, suggestions in cases:
        answer = await _ask_channel(channel, gateway, question, conversation_id=cid)
        assert answer.metadata.followup_suggestions == suggestions, (question, answer)
    take()  # No model runtime or completion for any of these edits.


@pytest.mark.parametrize(("warm", "channel"), [("cli", "http"), ("http", "cli")])
async def test_sleep_exact_cache_suggestions_and_overlapping_monday_crossing(
    databases, monkeypatch, warm, channel
):
    repo, managed, _override, _active, gateway = databases
    # Activate a dataset with overlapping non-AutoSleep sleep intervals crossing
    # Sunday->Monday midnight SGT:
    # - 2026-06-07 23:00..2026-06-08 06:00 SGT overlaps 23:30..07:00 SGT -> 8.0h in 2026-06-07/W23
    # - 2026-06-08 06:00..07:30 SGT overlaps existing 00:00..07:00 SGT -> 7.5h in 2026-06-08/W24
    # - AutoSleep interval must remain excluded.
    lifecycle = DatasetLifecycle(managed)
    with lifecycle.writer_lock():
        staging = lifecycle.new_staging()
        shutil.copyfile(managed, staging)
        with duckdb.connect(str(staging)) as conn:
            next_id = _scalar(conn, "SELECT coalesce(max(id), 0) + 1 FROM records")
            conn.executemany(
                "INSERT INTO records (id, type, source_name, start_date, end_date, text_value) "
                "VALUES (?, 'HKCategoryTypeIdentifierSleepAnalysis', ?, ?, ?, ?)",
                [
                    (
                        next_id,
                        "Apple Watch",
                        "2026-06-07 15:00:00",
                        "2026-06-07 22:00:00",
                        "HKCategoryValueSleepAnalysisInBed",
                    ),
                    (
                        next_id + 1,
                        "iPhone",
                        "2026-06-07 15:30:00",
                        "2026-06-07 23:00:00",
                        "HKCategoryValueSleepAnalysisAsleepCore",
                    ),
                    (
                        next_id + 2,
                        "AutoSleep",
                        "2026-06-07 14:00:00",
                        "2026-06-08 00:00:00",
                        "HKCategoryValueSleepAnalysisAsleep",
                    ),
                    (
                        next_id + 3,
                        "Apple Watch",
                        "2026-06-07 22:00:00",
                        "2026-06-07 23:30:00",
                        "HKCategoryValueSleepAnalysisAwake",
                    ),
                ],
            )
            profile = get_data_profile(conn)
            counts = _counts(conn)
        active = _fixture_manifest(repo, profile, counts)
        lifecycle.activate(staging, active, FIXTURE.parent, repo)

    take = _instrument_answer_path(monkeypatch, gateway)
    question = "Show daily sleep from 2026-06-06 to 2026-06-08"
    standalone = await _ask_channel(warm, gateway, question)
    assert not standalone.metadata.turn_id and not standalone.metadata.followup_suggestions
    assert take() == {**_PREPARED, "orchestrator_plan": 1}

    cid = repo.create_conversation("Sleep overlap exact cache", active.id)
    parent = await _ask_channel(channel, gateway, question, conversation_id=cid)
    assert parent.metadata.provenance == "cached"
    assert take() == _EXACT
    assert parent.metadata.followup_suggestions == ["By week", "By month"]
    assert "Compare to previous period" not in parent.metadata.followup_suggestions
    assert _trend_meta(parent) == _SLEEP_META
    expected_daily = [("2026-06-06", None), ("2026-06-07", 8.0), ("2026-06-08", 7.5)]
    assert [(p["bucket"], p["value"]) for p in parent.data["series"]] == expected_daily
    stored_parent = json.loads(str(repo.get_turn(parent.metadata.turn_id)["response_json"]))
    assert stored_parent["metadata"]["followup_suggestions"] == ["By week", "By month"]

    pid = parent.metadata.turn_id
    for follow_q, gran, series, expected_suggestions, prov in (
        (
            "By week",
            "week",
            [("2026-W23", 8.0), ("2026-W24", 7.5)],
            ["By day", "By month"],
            "deterministic_local",
        ),
        # Sunday 23:00..07:00 SGT (W23) and Monday 00:00..07:30 SGT (W24) overlap in UTC,
        # so within the shared 2026-06 month bucket their union is 8.5h (not 15.5h).
        ("By month", "month", [("2026-06", 8.5)], ["By day", "By week"], "deterministic_local"),
        ("By day", "day", expected_daily, ["By week", "By month"], "cached"),
    ):
        child = await _ask_channel(
            channel, gateway, follow_q, conversation_id=cid, parent_turn_id=pid
        )
        assert (child.template_id, child.data["granularity"], child.metadata.provenance) == (
            "trend_chart",
            gran,
            prov,
        )
        assert _trend_meta(child) == _SLEEP_META
        assert [(p["bucket"], p["value"]) for p in child.data["series"]] == series
        assert child.metadata.followup_suggestions == expected_suggestions
        stored_child = json.loads(str(repo.get_turn(child.metadata.turn_id)["response_json"]))
        assert stored_child["metadata"]["followup_suggestions"] == expected_suggestions
        assert take() == _PREPARED
        pid = child.metadata.turn_id

    # Pre-existing cached sleep response with empty followup_suggestions still binds
    # suggestions on exact cache hit without bumping cache keys.
    gen = cache_keys.generation_identity(repo.get_provider_config())
    exact_key = cache_keys.build_cache_key("exact", question, generation_identity=gen)
    with repo.session() as conn:
        raw_entry = conn.execute(
            "SELECT response_json FROM cache_entries "
            "WHERE cache_key = ? AND dataset_version_id = ?",
            [exact_key, active.id],
        ).fetchone()[0]
        legacy_payload = json.loads(raw_entry)
        legacy_payload["metadata"]["followup_suggestions"] = []
        conn.execute(
            "UPDATE cache_entries SET response_json = ? "
            "WHERE cache_key = ? AND dataset_version_id = ?",
            [json.dumps(legacy_payload), exact_key, active.id],
        )
    cid_legacy = repo.create_conversation("Sleep legacy cache", active.id)
    legacy_hit = await _ask_channel(channel, gateway, question, conversation_id=cid_legacy)
    assert legacy_hit.metadata.provenance == "cached"
    assert take() == _EXACT
    assert legacy_hit.metadata.followup_suggestions == ["By week", "By month"]


def _activate_synthetic_records(
    repo: AppStateRepository,
    managed: Path,
    metric_type: str,
    rows: list[tuple[str, str, float]],
):
    lifecycle = DatasetLifecycle(managed)
    with lifecycle.writer_lock():
        staging = lifecycle.new_staging()
        shutil.copyfile(managed, staging)
        with duckdb.connect(str(staging)) as conn:
            conn.execute(
                "DELETE FROM hrv_beats WHERE record_id IN (SELECT id FROM records WHERE type = ?)",
                [metric_type],
            )
            conn.execute(
                "DELETE FROM record_metadata "
                "WHERE record_id IN (SELECT id FROM records WHERE type = ?)",
                [metric_type],
            )
            conn.execute("DELETE FROM records WHERE type = ?", [metric_type])
            next_id = _scalar(conn, "SELECT coalesce(max(id), 0) + 1 FROM records")
            conn.executemany(
                "INSERT INTO records (id, type, source_name, unit, start_date, end_date, value) "
                "VALUES (?, ?, 'Apple Watch', ?, ?, ?, ?)",
                [
                    (next_id + i, metric_type, unit, ts, ts, val)
                    for i, (unit, ts, val) in enumerate(rows)
                ],
            )
            profile = get_data_profile(conn)
            counts = _counts(conn)
        active = _fixture_manifest(repo, profile, counts)
        lifecycle.activate(staging, active, FIXTURE.parent, repo)
    return active, profile


async def _assert_stale_cache_misses_and_v9_followup_survives(
    repo: AppStateRepository,
    active,
    profile,
    gateway,
    monkeypatch,
    *,
    channel: str,
    old_version: str,
    question: str,
    stale: ChatResponse,
    expected_daily: list[tuple[str, float]],
    expected_weekly: list[tuple[str, float]],
) -> None:
    plan = plan_local_question(question, profile)
    assert plan is not None
    cid = repo.create_conversation(f"Legacy {old_version}", active.id)
    with monkeypatch.context() as patch:
        patch.setattr(cache_keys, "CACHE_KEY_VERSION", old_version)
        old_gen = cache_keys.generation_identity(repo.get_provider_config())
        old_exact = cache_keys.build_cache_key("exact", question, generation_identity=old_gen)
        old_canonical = cache_keys.build_cache_key("canonical", plan, generation_identity=old_gen)
        old_saved = cache_keys.snapshot_plan(plan, generation_id=old_gen)
    repo.put_cached_response(old_exact, active.id, stale.model_dump_json(), canonical_plan=plan)
    repo.put_cached_response(old_canonical, active.id, stale.model_dump_json(), canonical_plan=plan)
    old_turn = repo.add_completed_turn(
        cid,
        question,
        stale.model_dump_json(),
        "default",
        "deterministic_local",
        canonical_plan=old_saved,
    )
    before_turn = repo.get_turn(old_turn)

    fresh = await _ask_channel(channel, gateway, question)
    assert fresh.metadata.provenance == "deterministic_local"
    assert [(p["bucket"], p["value"]) for p in fresh.data["series"]] == [
        (bucket, pytest.approx(val, rel=1e-12)) for bucket, val in expected_daily
    ]

    repo.clear_cache()
    after_clear = await _ask_channel(channel, gateway, question)
    assert after_clear.metadata.provenance == "deterministic_local"
    assert [(p["bucket"], p["value"]) for p in after_clear.data["series"]] == [
        (bucket, pytest.approx(val, rel=1e-12)) for bucket, val in expected_daily
    ]

    child = await _ask_channel(
        channel, gateway, "By week", conversation_id=cid, parent_turn_id=old_turn
    )
    assert child.template_id == "trend_chart"
    assert child.data["granularity"] == "week"
    assert child.metadata.provenance == "deterministic_local"
    assert [(p["bucket"], p["value"]) for p in child.data["series"]] == [
        (bucket, pytest.approx(val, rel=1e-12)) for bucket, val in expected_weekly
    ]
    assert repo.get_turn(old_turn) == before_turn
    gateway.complete.assert_not_awaited()


@pytest.mark.parametrize("channel", ["http", "cli"])
async def test_v20_hrv_cache_and_history_miss_while_v9_followup_survives(
    databases, monkeypatch, channel
):
    repo, managed, _override, _active, gateway = databases
    active, profile = _activate_synthetic_records(
        repo,
        managed,
        "HKQuantityTypeIdentifierHeartRateVariabilitySDNN",
        [
            ("ms", "2026-06-07 01:00:00", 30.0),
            ("s", "2026-06-08 01:00:00", 0.05),
            ("ms", "2026-06-08 02:00:00", 40.0),
        ],
    )
    stale = ChatResponse(
        template_id="trend_chart",
        data={
            "title": "HRV SDNN Trend",
            "metric_label": "HRV SDNN",
            "metric_unit": "ms",
            "granularity": "day",
            "series": [
                {"bucket": "2026-06-07", "value": 30.0},
                {"bucket": "2026-06-08", "value": 20.025},
            ],
        },
        narrative="Stale pre-normalization HRV answer.",
    )
    await _assert_stale_cache_misses_and_v9_followup_survives(
        repo,
        active,
        profile,
        gateway,
        monkeypatch,
        channel=channel,
        old_version="chat-cache-v20",
        question="Show daily HRV from 2026-06-07 to 2026-06-08",
        stale=stale,
        expected_daily=[("2026-06-07", 30.0), ("2026-06-08", 45.0)],
        expected_weekly=[("2026-W23", 30.0), ("2026-W24", 45.0)],
    )


@pytest.mark.parametrize("channel", ["http", "cli"])
async def test_v21_energy_symbol_cache_and_history_miss_while_v9_followup_survives(
    databases, monkeypatch, channel
):
    repo, managed, _override, _active, gateway = databases
    active, profile = _activate_synthetic_records(
        repo,
        managed,
        "HKQuantityTypeIdentifierActiveEnergyBurned",
        [
            ("Cal", "2026-06-07 01:00:00", 500.0),
            ("J", "2026-06-08 01:00:00", 4184.0),
        ],
    )
    stale = ChatResponse(
        template_id="trend_chart",
        data={
            "title": "Active Energy Trend",
            "metric_label": "Active Energy",
            "metric_unit": "kJ",
            "granularity": "day",
            "series": [
                {"bucket": "2026-06-07", "value": 2.092},
                {"bucket": "2026-06-08", "value": None},
            ],
        },
        narrative="Stale pre-symbol active energy answer.",
    )
    await _assert_stale_cache_misses_and_v9_followup_survives(
        repo,
        active,
        profile,
        gateway,
        monkeypatch,
        channel=channel,
        old_version="chat-cache-v21",
        question="Show daily active energy from 2026-06-07 to 2026-06-08",
        stale=stale,
        expected_daily=[("2026-06-07", 2092.0), ("2026-06-08", 4.184)],
        expected_weekly=[("2026-W23", 2092.0), ("2026-W24", 4.184)],
    )


@pytest.mark.parametrize("channel", ["http", "cli"])
async def test_v22_answer_semantics_cache_and_history_miss_while_v23_hits_and_parent_isolated(
    databases, monkeypatch, channel
):
    repo, managed, _override, _active, gateway = databases
    active, profile = _activate_synthetic_records(
        repo,
        managed,
        "HKQuantityTypeIdentifierStepCount",
        [
            ("count", "2026-06-07 01:00:00", 5000.0),
            ("count", "2026-06-08 01:00:00", 6500.0),
        ],
    )
    question = "Show daily steps from 2026-06-07 to 2026-06-08"
    plan = plan_local_question(question, profile)
    assert plan is not None
    # Stale v22 answer lacked validated trend start_date/end_date and held an outdated total.
    stale = ChatResponse(
        template_id="trend_chart",
        data={
            "title": "Steps Trend",
            "metric_label": "Steps",
            "metric_unit": "count",
            "granularity": "day",
            "series": [
                {"bucket": "2026-06-07", "value": 999.0},
                {"bucket": "2026-06-08", "value": 999.0},
            ],
        },
        narrative="Stale pre-v23 undated step trend answer.",
    )
    cid = repo.create_conversation("Legacy chat-cache-v22", active.id)
    with monkeypatch.context() as patch:
        patch.setattr(cache_keys, "CACHE_KEY_VERSION", "chat-cache-v22")
        old_gen = cache_keys.generation_identity(repo.get_provider_config())
        old_exact = cache_keys.build_cache_key("exact", question, generation_identity=old_gen)
        old_canonical = cache_keys.build_cache_key("canonical", plan, generation_identity=old_gen)
        old_saved = cache_keys.snapshot_plan(plan, generation_id=old_gen)
    repo.put_cached_response(old_exact, active.id, stale.model_dump_json(), canonical_plan=plan)
    repo.put_cached_response(old_canonical, active.id, stale.model_dump_json(), canonical_plan=plan)
    old_turn = repo.add_completed_turn(
        cid,
        question,
        stale.model_dump_json(),
        "default",
        "deterministic_local",
        canonical_plan=old_saved,
    )
    before_turn = repo.get_turn(old_turn)

    # First ask misses v22 exact/canonical cache and semantic history and computes fresh v23.
    fresh = await _ask_channel(channel, gateway, question)
    assert fresh.metadata.provenance == "deterministic_local"
    assert fresh.metadata.resolved_parent_turn_id is None
    assert (fresh.data["start_date"], fresh.data["end_date"]) == ("2026-06-07", "2026-06-08")
    assert [(p["bucket"], p["value"]) for p in fresh.data["series"]] == [
        ("2026-06-07", 5000.0),
        ("2026-06-08", 6500.0),
    ]

    # Repeated ask hits latest valid v23 cache.
    cached_hit = await _ask_channel(channel, gateway, question)
    assert cached_hit.metadata.provenance == "cached"
    assert cached_hit.metadata.resolved_parent_turn_id is None
    assert (cached_hit.data["start_date"], cached_hit.data["end_date"]) == (
        "2026-06-07",
        "2026-06-08",
    )

    # Clearing exact/canonical cache still misses stale v22 semantic history.
    repo.clear_cache()
    after_clear = await _ask_channel(channel, gateway, question)
    assert after_clear.metadata.provenance == "deterministic_local"
    assert (after_clear.data["start_date"], after_clear.data["end_date"]) == (
        "2026-06-07",
        "2026-06-08",
    )

    # Saved typed-plan-v9 follow-up remains usable, and resolved parent never leaks across requests.
    child = await _ask_channel(
        channel, gateway, "By week", conversation_id=cid, parent_turn_id=old_turn
    )
    assert child.template_id == "trend_chart"
    assert child.data["granularity"] == "week"
    assert (child.data["start_date"], child.data["end_date"]) == ("2026-06-07", "2026-06-08")
    assert child.metadata.provenance == "deterministic_local"
    assert child.metadata.resolved_parent_turn_id == old_turn

    # A standalone request for the same weekly plan never inherits old_turn, even when warming
    # or hitting v23 cache alongside the follow-up.
    standalone_weekly = await _ask_channel(
        channel, gateway, "Show weekly steps from 2026-06-07 to 2026-06-08"
    )
    assert standalone_weekly.template_id == "trend_chart"
    assert standalone_weekly.data["granularity"] == "week"
    assert standalone_weekly.metadata.provenance in {"deterministic_local", "semantic_cached"}
    assert standalone_weekly.metadata.resolved_parent_turn_id is None

    # A follow-up hitting the warmed v23 canonical cache gets its own server-resolved parent,
    # while a subsequent standalone cache hit still has resolved_parent_turn_id=None.
    child_cached = await _ask_channel(
        channel, gateway, "By week", conversation_id=cid, parent_turn_id=old_turn
    )
    assert child_cached.metadata.provenance == "cached"
    assert child_cached.metadata.resolved_parent_turn_id == old_turn

    standalone_weekly_hit = await _ask_channel(
        channel, gateway, "Show weekly steps from 2026-06-07 to 2026-06-08"
    )
    assert standalone_weekly_hit.metadata.provenance == "cached"
    assert standalone_weekly_hit.metadata.resolved_parent_turn_id is None

    # Stale v22 turn stays intact in stored transcript history.
    assert repo.get_turn(old_turn) == before_turn
    gateway.complete.assert_not_awaited()


@pytest.mark.parametrize("channel", ["http", "cli"])
async def test_v23_latest_run_and_scope_migration_to_v24(databases, monkeypatch, channel):
    from app.cli.render import render_response
    from app.llm.followup_history import UNUSABLE_PARENT_MESSAGE

    repo, managed, _override, _active, gateway = databases
    assert cache_keys.CACHE_KEY_VERSION == "chat-cache-v27"
    assert cache_keys.PLANNER_CONTRACT == "typed-plan-v9"

    lifecycle = DatasetLifecycle(managed)
    with lifecycle.writer_lock():
        staging = lifecycle.new_staging()
        shutil.copyfile(managed, staging)
        with duckdb.connect(str(staging)) as conn:
            for table in (
                "workout_events",
                "workout_statistics",
                "workout_routes",
                "workout_metadata",
                "workouts",
            ):
                conn.execute(f"DELETE FROM {table}")  # noqa: S608
            conn.executemany(
                "INSERT INTO workouts (id, activity_type, duration, duration_unit, source_name, "
                "start_date, end_date) VALUES (?, ?, ?, 'min', 'Apple Watch', ?, ?)",
                [
                    (1, "Running", 58.0, "2026-06-05 01:00:00", "2026-06-05 01:58:00"),
                    (2, "Cycling", 90.0, "2026-06-07 01:00:00", "2026-06-07 02:30:00"),
                    (3, "Running", 28.0, "2026-06-09 01:00:00", "2026-06-09 01:28:00"),
                ],
            )
            profile = get_data_profile(conn)
            counts = _counts(conn)
        active = _fixture_manifest(repo, profile, counts)
        lifecycle.activate(staging, active, FIXTURE.parent, repo)

    question = "How long was my last run?"
    long_question = "How long was my last long run?"
    current_plan = plan_local_question(question, profile)
    long_plan = plan_local_question(long_question, profile)
    assert current_plan is not None and long_plan is not None
    assert current_plan == {
        "tool_name": "get_last_workout",
        "arguments": {"activity_type": "Running"},
    }
    assert long_plan == {
        "tool_name": "get_last_workout",
        "arguments": {"activity_type": "Running", "min_duration_minutes": 30},
    }

    stale_card = ChatResponse(
        template_id="workout_card",
        data={
            "activity_type": "Running",
            "date": "2026-06-05T09:00:00+08:00",
            "duration_minutes": 58.0,
            "avg_heart_rate": None,
            "max_heart_rate": None,
            "distance_meters": None,
            "distance_unit": "m",
            "energy_burned_kj": None,
            "elevation_ascent_meters": None,
        },
        narrative="Stale legacy v23 answer with hidden 30-minute threshold.",
    )
    stale_summary = ChatResponse(
        template_id="period_summary",
        data={
            "title": "Training summary",
            "period_start": "2026-06-01",
            "period_end": "2026-06-07",
            "metrics": [{"label": "Workouts", "value": 2, "unit": "sessions"}],
        },
        narrative="Legacy v23 summary.",
    )
    stale_summary.metadata.followup_suggestions = [
        "Only runs",
        "Only rides",
        "Compare to previous period",
    ]
    summary_plan = {
        "tool_name": "get_period_summary",
        "arguments": {"start_date": "2026-06-01", "end_date": "2026-06-07"},
    }

    cid = repo.create_conversation("Legacy chat-cache-v23 runs", active.id)
    stale_scope_cid = repo.create_conversation("Legacy v23 wrong scope", active.id)
    valid_scope_cid = repo.create_conversation("Legacy v23 valid summary", active.id)
    with monkeypatch.context() as patch:
        patch.setattr(cache_keys, "CACHE_KEY_VERSION", "chat-cache-v23")
        old_gen = cache_keys.generation_identity(repo.get_provider_config())
        old_exact = cache_keys.build_cache_key("exact", question, generation_identity=old_gen)
        old_canon_stale = cache_keys.build_cache_key(
            "canonical", long_plan, generation_identity=old_gen
        )
        old_canon_curr = cache_keys.build_cache_key(
            "canonical", current_plan, generation_identity=old_gen
        )
        old_saved_stale = cache_keys.snapshot_plan(long_plan, generation_id=old_gen)
        old_saved_curr = cache_keys.snapshot_plan(current_plan, generation_id=old_gen)
        old_saved_summary = cache_keys.snapshot_plan(summary_plan, generation_id=old_gen)
    repo.put_cached_response(
        old_exact, active.id, stale_card.model_dump_json(), canonical_plan=long_plan
    )
    repo.put_cached_response(
        old_canon_stale, active.id, stale_card.model_dump_json(), canonical_plan=long_plan
    )
    repo.put_cached_response(
        old_canon_curr, active.id, stale_card.model_dump_json(), canonical_plan=current_plan
    )
    stale_run_turn = repo.add_completed_turn(
        cid,
        question,
        stale_card.model_dump_json(),
        "default",
        "deterministic_local",
        canonical_plan=old_saved_stale,
    )
    stale_curr_turn = repo.add_completed_turn(
        cid,
        question,
        stale_card.model_dump_json(),
        "default",
        "deterministic_local",
        canonical_plan=old_saved_curr,
    )
    stale_summary_turn = repo.add_completed_turn(
        stale_scope_cid,
        "Show my strength training volume last week",
        stale_summary.model_dump_json(),
        "default",
        "deterministic_local",
        canonical_plan=old_saved_summary,
    )
    valid_summary_turn = repo.add_completed_turn(
        valid_scope_cid,
        "Show my training summary last week",
        stale_summary.model_dump_json(),
        "default",
        "deterministic_local",
        canonical_plan=old_saved_summary,
    )
    saved_turns = {
        tid: repo.get_turn(tid)
        for tid in (stale_run_turn, stale_curr_turn, stale_summary_turn, valid_summary_turn)
    }

    # 1. v24 cold miss ignores legacy v23 exact, canonical, and semantic history -> real 28-min run.
    fresh_latest = await _ask_channel(channel, gateway, question)
    assert fresh_latest.template_id == "workout_card"
    assert fresh_latest.metadata.provenance == "deterministic_local"
    assert fresh_latest.metadata.resolved_parent_turn_id is None
    assert fresh_latest.data["duration_minutes"] == 28.0
    assert "min_duration_minutes" not in fresh_latest.data

    # 2. Explicit "last long run" returns the 58-min run with active 30-min duration filter cue.
    fresh_long = await _ask_channel(channel, gateway, long_question)
    assert fresh_long.template_id == "workout_card"
    assert fresh_long.metadata.provenance == "deterministic_local"
    assert fresh_long.metadata.resolved_parent_turn_id is None
    assert fresh_long.data["duration_minutes"] == 58.0
    assert fresh_long.data["min_duration_minutes"] == 30.0
    assert "Duration filter · At least 30 min" in render_response(
        fresh_long, question=long_question
    )

    # 3. v24 warm hits retain distinct cache identities and exact filter cues; legacy rows stay put.
    warm_latest = await _ask_channel(channel, gateway, question)
    warm_long = await _ask_channel(channel, gateway, long_question)
    assert warm_latest.metadata.provenance == "cached"
    assert warm_latest.data["duration_minutes"] == 28.0
    assert "min_duration_minutes" not in warm_latest.data
    assert warm_long.metadata.provenance == "cached"
    assert warm_long.data["duration_minutes"] == 58.0
    assert warm_long.data["min_duration_minutes"] == 30.0
    v24_gen = cache_keys.generation_identity(repo.get_provider_config())
    v24_keys = {
        cache_keys.build_cache_key("exact", question, generation_identity=v24_gen),
        cache_keys.build_cache_key("exact", long_question, generation_identity=v24_gen),
        cache_keys.build_cache_key("canonical", current_plan, generation_identity=v24_gen),
        cache_keys.build_cache_key("canonical", long_plan, generation_identity=v24_gen),
    }
    assert len(v24_keys) == 4
    cache_keys_in_db = {row[0] for row in _cache_snapshot(repo)}
    assert {old_exact, old_canon_stale, old_canon_curr} <= cache_keys_in_db
    assert v24_keys <= cache_keys_in_db

    # Clearing cache still misses stale v23 semantic history for the unscoped latest run.
    repo.clear_cache()
    after_clear = await _ask_channel(channel, gateway, question)
    assert after_clear.metadata.provenance == "deterministic_local"
    assert after_clear.data["duration_minutes"] == 28.0
    assert "min_duration_minutes" not in after_clear.data

    # 4. Stale wrong-scope typed-plan-v9 summary inheritance is refused explicitly and implicitly.
    explicit_refused = await _ask_channel(
        channel,
        gateway,
        "Compare to previous period",
        conversation_id=stale_scope_cid,
        parent_turn_id=stale_summary_turn,
    )
    assert explicit_refused.template_id == "fallback"
    assert explicit_refused.data["reason"] == "clarification_needed"
    assert explicit_refused.data["text"] == UNUSABLE_PARENT_MESSAGE
    implicit_refused = await _ask_channel(
        channel, gateway, "Only rides", conversation_id=stale_scope_cid
    )
    assert implicit_refused.template_id == "fallback"
    assert implicit_refused.data["reason"] == "clarification_needed"
    assert implicit_refused.metadata.resolved_parent_turn_id is None
    if channel == "http":
        assert implicit_refused.data["text"] == UNUSABLE_PARENT_MESSAGE
    else:
        session = chat_cli._ChatSession(stale_scope_cid, stale_summary_turn, active.id)
        interactive_refused = await chat_cli._ask_question("Only rides", session=session)
        assert interactive_refused.template_id == "fallback"
        assert interactive_refused.data["reason"] == "clarification_needed"
        assert interactive_refused.data["text"] == UNUSABLE_PARENT_MESSAGE
        assert interactive_refused.metadata.resolved_parent_turn_id is None

    # 5. Old legitimate typed-plan-v9 summary and suggestions still work after the v24 bump.
    saved_valid_resp = ChatResponse.model_validate_json(
        repo.get_turn(valid_summary_turn)["response_json"]
    )
    assert "Only rides" in saved_valid_resp.metadata.followup_suggestions
    edited = await _ask_channel(
        channel,
        gateway,
        "Only rides",
        conversation_id=valid_scope_cid,
        parent_turn_id=valid_summary_turn,
    )
    assert edited.template_id == "period_summary"
    assert edited.data["title"] == "Cycling summary"
    assert edited.metadata.provenance == "deterministic_local"
    assert edited.metadata.resolved_parent_turn_id == valid_summary_turn

    # 6. Original seeded transcript turns stay intact and no provider call occurred.
    assert {tid: repo.get_turn(tid) for tid in saved_turns} == saved_turns
    gateway.complete.assert_not_awaited()


def _seed_v24_entry(
    repo: AppStateRepository,
    active_id: str,
    monkeypatch: pytest.MonkeyPatch,
    *,
    kind: str,
    question: str,
    plan: dict[str, object],
    response: ChatResponse,
    conversation_title: str = "Legacy chat-cache-v24",
) -> tuple[str | None, str | None]:
    """Seed one realistic chat-cache-v24 exact, canonical, or history entry."""
    with monkeypatch.context() as patch:
        patch.setattr(cache_keys, "CACHE_KEY_VERSION", "chat-cache-v24")
        old_gen = cache_keys.generation_identity(repo.get_provider_config())
        old_saved = cache_keys.snapshot_plan(plan, generation_id=old_gen)
        cache_key = (
            None
            if kind == "history"
            else cache_keys.build_cache_key(
                "exact" if kind == "exact" else "canonical",
                question if kind == "exact" else plan,
                generation_identity=old_gen,
            )
        )
    if kind == "history":
        cid = repo.create_conversation(conversation_title, active_id)
        tid = repo.add_completed_turn(
            cid,
            question,
            response.model_dump_json(),
            "default",
            "deterministic_local",
            canonical_plan=old_saved,
        )
        return None, tid
    assert cache_key is not None
    repo.put_cached_response(cache_key, active_id, response.model_dump_json(), canonical_plan=plan)
    return cache_key, None


@pytest.mark.parametrize("channel", ["http", "cli"])
@pytest.mark.parametrize("kind", ["exact", "canonical", "history"])
@pytest.mark.parametrize("case", ["partial_summary", "partial_comparison", "weekly_sleep"])
async def test_v24_stale_typed_rows_cannot_replay_after_v25(
    databases, monkeypatch, channel, kind, case
):
    """v24 partial summaries, comparisons, and weekly sleep miss exact, canonical, and history."""
    from app.cli.render import render_response

    repo, managed, _override, active, gateway = databases
    with duckdb.connect(str(managed), read_only=True) as conn:
        profile = get_data_profile(conn)

    questions = {
        "partial_summary": "Show my training summary for June 2026",
        "partial_comparison": "Compare my workouts last week vs this week",
        "weekly_sleep": "Show weekly sleep from 2026-06-01 to 2026-06-10",
    }
    question = questions[case]
    plan = plan_local_question(question, profile)
    assert plan is not None

    # Build a realistic pre-v25 payload by stripping only the newly added typed counts.
    reference = await _ask_channel(channel, gateway, question, cache_mode="fresh")
    stale_data = json.loads(json.dumps(reference.data))
    if case == "partial_summary":
        for metric in stale_data["metrics"]:
            metric.pop("measured_sessions", None)
        stale_narrative = (
            "1 Jun 2026 to 30 Jun 2026 · You recorded 3 workouts totaling 53.5 km and 226 min."
        )
    elif case == "partial_comparison":
        for metric in stale_data["metrics"]:
            metric.pop("this_measured_sessions", None)
            metric.pop("last_measured_sessions", None)
        stale_narrative = (
            "You recorded 2 sessions (1 Jun 2026 to 7 Jun 2026) and 1 session "
            "(8 Jun 2026 to 10 Jun 2026)."
        )
    else:
        for point in stale_data["series"]:
            point.pop("record_start_days", None)
        stale_narrative = reference.narrative
    assert stale_data != reference.data
    stale = ChatResponse(
        template_id=reference.template_id, data=stale_data, narrative=stale_narrative
    )

    old_key, old_turn = _seed_v24_entry(
        repo, active.id, monkeypatch, kind=kind, question=question, plan=plan, response=stale
    )
    if kind == "history":
        assert old_turn is not None
        before_turn = repo.get_turn(old_turn)
        assert before_turn is not None
    else:
        assert old_key is not None
        before_turn = None
    before_cache = _cache_snapshot(repo)

    result = await _ask_channel(channel, gateway, question)
    assert result.data == reference.data
    assert result.narrative == reference.narrative
    assert result.metadata.provenance == "deterministic_local"
    assert result.metadata.resolved_parent_turn_id is None
    if case == "partial_summary":
        distance = next(m for m in result.data["metrics"] if m["label"] == "Total Distance")
        assert distance["measured_sessions"] == 2
        assert result.narrative.endswith("The 2 with distance data totaled 53.5 km.")
        assert "(2 of 3 workouts)" in render_response(result, question=question)
    elif case == "partial_comparison":
        distance = next(m for m in result.data["metrics"] if m["label"] == "Total Distance")
        assert (distance["this_measured_sessions"], distance["last_measured_sessions"]) == (1, 1)
        assert "1 of 2 and 1 of 1 workouts" in result.narrative
    else:
        assert [p.get("record_start_days") for p in result.data["series"]] == [1, 1]

    if kind == "history":
        assert old_turn is not None and before_turn is not None
        assert repo.get_turn(old_turn) == before_turn
    else:
        assert old_key in {row[0] for row in _cache_snapshot(repo)}
        assert all(row in _cache_snapshot(repo) for row in before_cache)
    gateway.complete.assert_not_awaited()


@pytest.mark.parametrize("channel", ["http", "cli"])
@pytest.mark.parametrize("case", ["miles_unit", "source_refusal", "step_total"])
async def test_v24_planning_and_unit_contracts_miss_stale_exact_cache(
    databases, monkeypatch, channel, case
):
    """v24 exact cache entries for miles, source-scoped workouts, and step totals never replay."""
    from app.cli.render import render_response

    repo, _managed, _override, active, gateway = databases
    if case == "miles_unit":
        question = "How many miles did I ride in June 2026?"
        stale_plan: dict[str, object] = {
            "tool_name": "get_period_summary",
            "arguments": {
                "start_date": "2026-06-01",
                "end_date": "2026-06-30",
                "activity_type": "Cycling",
            },
        }
        stale = await _ask_channel(
            channel, gateway, "How many km did I ride in June 2026?", cache_mode="fresh"
        )
    elif case == "source_refusal":
        question = "How many Strava runs did I do last week?"
        stale_plan = {
            "tool_name": "get_period_summary",
            "arguments": {
                "start_date": "2026-06-01",
                "end_date": "2026-06-07",
                "activity_type": "Running",
            },
        }
        stale = await _ask_channel(channel, gateway, "How many runs last week?", cache_mode="fresh")
    else:
        question = "How many steps did I take from 2026-06-01 to 2026-06-10?"
        stale_plan = {
            "tool_name": "get_trend",
            "arguments": {
                "metric_id": "steps",
                "granularity": "day",
                "start_date": "2026-06-01",
                "end_date": "2026-06-10",
            },
        }
        stale = await _ask_channel(
            channel, gateway, "Show daily steps from 2026-06-01 to 2026-06-10", cache_mode="fresh"
        )

    old_key, _ = _seed_v24_entry(
        repo,
        active.id,
        monkeypatch,
        kind="exact",
        question=question,
        plan=stale_plan,
        response=stale,
    )
    before_cache = _cache_snapshot(repo)

    result = await _ask_channel(channel, gateway, question)
    if case == "miles_unit":
        assert result.template_id == "period_summary"
        assert result.metadata.provenance == "deterministic_local"
        assert result.narrative.endswith("28 mi (45 km) and 120 min.")
        assert "28 mi (45 km)" in render_response(result, question=question)
    elif case == "source_refusal":
        assert result.template_id == "fallback"
        assert result.metadata.provenance == "fallback"
        assert result.data["reason"] == "clarification_needed"
        assert result.data["text"].startswith(
            "Chat can't filter answers by the app or device that recorded your data"
        )
    else:
        assert result.template_id == "step_total"
        assert result.metadata.provenance == "deterministic_local"
        assert (
            result.data["total_steps"],
            result.data["observed_days"],
            result.data["requested_days"],
        ) == (90954.0, 10, 10)

    assert old_key in {row[0] for row in _cache_snapshot(repo)}
    assert all(row in _cache_snapshot(repo) for row in before_cache)
    gateway.complete.assert_not_awaited()


@pytest.mark.parametrize("channel", ["http", "cli"])
async def test_stale_v25_answers_miss_while_current_warms_and_older_parents_stay_editable(
    databases, monkeypatch, channel
):
    """Current answers skip stale v25 entries while v24 and v25 parents stay editable."""
    from app.llm.followup_history import UNUSABLE_PARENT_MESSAGE

    repo, managed, _override, active, gateway = databases
    assert cache_keys.CACHE_KEY_VERSION == "chat-cache-v27"
    assert cache_keys.PLANNER_CONTRACT == "typed-plan-v9"
    june_q = "Show my training summary for June 2026"
    june_alt = "Show training summary for June 2026"

    # 0. Seed v25 exact, canonical, and history answers that hold one week instead of June.
    with duckdb.connect(str(managed), read_only=True) as conn:
        june_plan = plan_local_question(june_q, get_data_profile(conn))
    assert june_plan is not None
    assert june_plan == {
        "tool_name": "get_period_summary",
        "arguments": {"start_date": "2026-06-01", "end_date": "2026-06-30"},
    }
    week_q = "Show my training summary from 2026-06-01 to 2026-06-07"
    week = await _ask_channel(channel, gateway, week_q, cache_mode="fresh")
    assert week.template_id == "period_summary"
    assert week.metadata.provenance == "deterministic_local"
    assert (week.data["period_start"], week.data["period_end"]) == ("2026-06-01", "2026-06-07")
    v25_cid = repo.create_conversation(f"{channel} legacy v25 parent", active.id)
    with monkeypatch.context() as patch:
        patch.setattr(cache_keys, "CACHE_KEY_VERSION", "chat-cache-v25")
        v25_gen = cache_keys.generation_identity(repo.get_provider_config())
        v25_plan = cache_keys.snapshot_plan(june_plan, generation_id=v25_gen)
        v25_exact = cache_keys.build_cache_key("exact", june_q, generation_identity=v25_gen)
        v25_canon = cache_keys.build_cache_key("canonical", june_plan, generation_identity=v25_gen)
    assert v25_plan is not None and v25_plan["generation_id"] == v25_gen
    assert v25_exact != v25_canon
    for key in (v25_exact, v25_canon):
        repo.put_cached_response(key, active.id, week.model_dump_json(), canonical_plan=june_plan)
    v25_tid = repo.add_completed_turn(
        v25_cid, june_q, week.model_dump_json(), "default", "deterministic_local", v25_plan
    )
    stale_cache, v25_turn = _cache_snapshot(repo), repo.get_turn(v25_tid)
    assert stale_cache and {row[0] for row in stale_cache} == {v25_exact, v25_canon}
    assert v25_turn is not None and v25_turn["canonical_plan_json"]
    assert cache_keys.trusted_snapshot_plan(v25_turn["canonical_plan_json"], generation_id=v25_gen)

    # 1. Warm exact, canonical, HTTP semantic, and fresh controls under current version.
    warm_cid = repo.create_conversation(f"{channel} current warm", active.id)
    cold = await _ask_channel(channel, gateway, june_q, conversation_id=warm_cid)
    assert cold.metadata.provenance == "deterministic_local"
    assert (cold.data["period_start"], cold.data["period_end"]) == ("2026-06-01", "2026-06-30")
    assert cold.data != week.data
    live_gen = cache_keys.generation_identity(repo.get_provider_config())
    assert v25_gen != live_gen
    assert not cache_keys.trusted_snapshot_plan(
        v25_turn["canonical_plan_json"], generation_id=live_gen
    )
    after_cold_cache = _cache_snapshot(repo)
    assert all(row in after_cold_cache for row in stale_cache)
    assert (
        next(m for m in cold.data["metrics"] if m["label"] == "Total Distance")["measured_sessions"]
        == 2
    )

    exact_hit = await _ask_channel(channel, gateway, june_q)
    assert exact_hit.metadata.provenance == "cached"
    assert (exact_hit.data, exact_hit.narrative) == (cold.data, cold.narrative)

    canon_hit = await _ask_channel(channel, gateway, june_alt)
    assert canon_hit.metadata.provenance == "cached"
    assert (canon_hit.data, canon_hit.narrative) == (cold.data, cold.narrative)

    fresh_ctrl = await _ask_channel(channel, gateway, june_q, cache_mode="fresh")
    assert fresh_ctrl.metadata.provenance == "deterministic_local"
    assert (fresh_ctrl.data, fresh_ctrl.narrative) == (cold.data, cold.narrative)

    if channel == "http":
        repo.clear_cache()
        sem_hit = await _ask_channel("http", gateway, june_alt)
        assert sem_hit.metadata.provenance == "semantic_cached"
        assert (sem_hit.data, sem_hit.narrative) == (cold.data, cold.narrative)

    # 2. Seed immutable chat-cache-v24 history parents for valid, source, trend, and km edits.
    repo.clear_cache()
    km_resp = await _ask_channel(
        channel, gateway, "How many km did I ride in June 2026?", cache_mode="fresh"
    )
    trend_resp = await _ask_channel(
        channel, gateway, "Show daily steps from 2026-06-01 to 2026-06-10", cache_mode="fresh"
    )
    cid = repo.create_conversation(f"{channel} legacy v24 parents", active.id)
    with monkeypatch.context() as patch:
        patch.setattr(cache_keys, "CACHE_KEY_VERSION", "chat-cache-v24")
        v24_gen = cache_keys.generation_identity(repo.get_provider_config())
        valid_plan = cache_keys.snapshot_plan(
            {
                "tool_name": "get_period_summary",
                "arguments": {"start_date": "2026-06-01", "end_date": "2026-06-30"},
            },
            generation_id=v24_gen,
        )
        source_plan = cache_keys.snapshot_plan(
            {
                "tool_name": "get_period_summary",
                "arguments": {
                    "start_date": "2026-06-01",
                    "end_date": "2026-06-07",
                    "activity_type": "Running",
                },
            },
            generation_id=v24_gen,
        )
        trend_plan = cache_keys.snapshot_plan(
            {
                "tool_name": "get_trend",
                "arguments": {
                    "metric_id": "steps",
                    "granularity": "day",
                    "start_date": "2026-06-01",
                    "end_date": "2026-06-10",
                },
            },
            generation_id=v24_gen,
        )
        km_plan = cache_keys.snapshot_plan(
            {
                "tool_name": "get_period_summary",
                "arguments": {
                    "start_date": "2026-06-01",
                    "end_date": "2026-06-30",
                    "activity_type": "Cycling",
                },
            },
            generation_id=v24_gen,
        )

    valid_tid = repo.add_completed_turn(
        cid, june_q, cold.model_dump_json(), "default", "deterministic_local", valid_plan
    )
    source_tid = repo.add_completed_turn(
        cid,
        "How many Strava runs did I do last week?",
        cold.model_dump_json(),
        "default",
        "deterministic_local",
        source_plan,
    )
    trend_tid = repo.add_completed_turn(
        cid,
        "Show daily steps from 2026-06-01 to 2026-06-10",
        trend_resp.model_dump_json(),
        "default",
        "deterministic_local",
        trend_plan,
    )
    km_tid = repo.add_completed_turn(
        cid,
        "How many km did I ride in June 2026?",
        km_resp.model_dump_json(),
        "default",
        "deterministic_local",
        km_plan,
    )
    saved_turns = {tid: repo.get_turn(tid) for tid in (valid_tid, source_tid, trend_tid, km_tid)}
    assert all(saved is not None for saved in saved_turns.values())

    # Valid v24 summary edit still works and keeps its selected parent ID.
    edited_valid = await _ask_channel(
        channel, gateway, "Only rides", conversation_id=cid, parent_turn_id=valid_tid
    )
    assert edited_valid.template_id == "period_summary"
    assert edited_valid.data["title"] == "Cycling summary"
    assert edited_valid.metadata.provenance == "deterministic_local"
    assert edited_valid.metadata.resolved_parent_turn_id == valid_tid

    # The v25 parent holds one week of data, but edits follow its June plan.
    edited_v25 = await _ask_channel(
        channel, gateway, "Only rides", conversation_id=v25_cid, parent_turn_id=v25_tid
    )
    assert edited_v25.data == edited_valid.data
    assert edited_v25.metadata.resolved_parent_turn_id == v25_tid

    # Old v24 source-scoped parent is refused as unusable.
    edited_source = await _ask_channel(
        channel,
        gateway,
        "Compare to previous period",
        conversation_id=cid,
        parent_turn_id=source_tid,
    )
    assert edited_source.template_id == "fallback"
    assert edited_source.data["reason"] == "clarification_needed"
    assert edited_source.data["text"] == UNUSABLE_PARENT_MESSAGE

    # Old explicitly selected genuine trend remains a trend when regrouped.
    edited_trend = await _ask_channel(
        channel, gateway, "By week", conversation_id=cid, parent_turn_id=trend_tid
    )
    assert edited_trend.template_id == "trend_chart"
    assert edited_trend.data["granularity"] == "week"
    assert edited_trend.metadata.resolved_parent_turn_id == trend_tid

    # Older v24 km parent remains km when edited.
    edited_km = await _ask_channel(
        channel, gateway, "Only runs", conversation_id=cid, parent_turn_id=km_tid
    )
    assert edited_km.template_id == "period_summary"
    assert edited_km.narrative.endswith("8.5 km and 46 min.")
    assert "mi" not in edited_km.narrative.split()
    assert edited_km.metadata.resolved_parent_turn_id == km_tid

    # Seeded v24 and v25 transcript turns stay untouched and no provider call occurred.
    assert {tid: repo.get_turn(tid) for tid in saved_turns} == saved_turns
    assert repo.get_turn(v25_tid) == v25_turn
    gateway.complete.assert_not_awaited()


@pytest.mark.parametrize("channel", ["http", "cli"])
def test_mixed_activity_and_regroup_clarify_then_answer_independent_steps(
    databases, monkeypatch, capsys, channel
):
    repo, _managed, _override, active, gateway = databases
    take = _instrument_answer_path(monkeypatch, gateway)
    # Warm unrelated standalone caches so mixed edits must not borrow them.
    warm_summary = _ask_real(channel, gateway, capsys, "Show my training summary")
    warm_run = _ask_real(channel, gateway, capsys, QUESTION)
    assert (warm_summary.template_id, warm_run.template_id) == ("period_summary", "workout_card")

    cid = repo.create_conversation(f"{channel} mixed clarify", active.id)
    parent = _ask_real(
        channel, gateway, capsys, "Show my training summary from 2026-06-05 to 2026-06-08", cid
    )
    assert parent.template_id == "period_summary" and parent.metadata.turn_id
    pid = parent.metadata.turn_id

    def assert_clarifies(question: str, selected_pid: str, expected_phrase: str) -> None:
        before_cache = _cache_snapshot(repo)
        res = _ask_real(channel, gateway, capsys, question, cid, selected_pid)
        assert (res.template_id, res.data["reason"], res.metadata.provenance) == (
            "fallback",
            "clarification_needed",
            "fallback",
        )
        assert expected_phrase in (res.data["text"] or "")
        assert res.metadata.turn_id and res.metadata.turn_id != selected_pid
        assert _stored_plan(repo, res.metadata.turn_id)[0] == "get_fallback_answer"
        stored_res = ChatResponse.model_validate_json(
            repo.get_turn(res.metadata.turn_id)["response_json"]
        )
        assert stored_res.template_id == "fallback"
        assert _cache_snapshot(repo) == before_cache

    assert_clarifies("Gym only, show my training summary", pid, "one workout type")
    assert_clarifies("Daily, show my last run", pid, "day, week, or month")

    steps = _ask_real(channel, gateway, capsys, "Show daily steps this week", cid)
    assert (
        steps.template_id,
        steps.data["metric_label"],
        steps.data["granularity"],
        steps.metadata.provenance,
        steps.metadata.dataset_version_id,
    ) == ("trend_chart", "Steps", "day", "deterministic_local", active.id)
    assert [point["bucket"] for point in steps.data["series"]] == [
        "2026-06-08",
        "2026-06-09",
        "2026-06-10",
    ]
    assert all(point["value"] is not None for point in steps.data["series"])
    assert steps.metadata.turn_id and steps.metadata.turn_id != pid
    assert _stored_plan(repo, steps.metadata.turn_id) == (
        "get_trend",
        {
            "metric_id": "steps",
            "granularity": "day",
            "start_date": "2026-06-08",
            "end_date": "2026-06-10",
        },
    )
    stored_steps = ChatResponse.model_validate_json(
        repo.get_turn(steps.metadata.turn_id)["response_json"]
    )
    assert (stored_steps.template_id, stored_steps.data["metric_label"]) == ("trend_chart", "Steps")

    # Even with a real regroupable trend parent selected, a mixed regroup must clarify.
    assert_clarifies("Daily, show my last run", steps.metadata.turn_id, "day, week, or month")
    assert len(repo.get_turns(cid)) == 5
    take()
