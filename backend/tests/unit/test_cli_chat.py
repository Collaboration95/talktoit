"""Unit tests for the headless chat CLI."""

from __future__ import annotations

import json
from contextlib import contextmanager
from datetime import date
from pathlib import Path

import duckdb

from app.cli import chat as chat_cli
from app.db.connection import DatasetSnapshot
from app.db.data_profile import DataProfile
from app.llm.cache_keys import build_cache_key
from app.models.chat import ChatResponse, ResponseMetadata
from app.state.app_state import AppStateRepository


@contextmanager
def _memory_snapshot(*args, **kwargs):
    conn = duckdb.connect(":memory:")
    try:
        yield DatasetSnapshot(conn, None, source_path=Path(":memory:"))
    finally:
        conn.close()


def test_cli_prints_json_output(monkeypatch, capsys) -> None:
    """The CLI should emit a machine-readable envelope when requested."""

    async def _fake_ask_question(
        question: str,
        db_path=None,
        conversation_id=None,
        parent_turn_id=None,
        cache_mode="default",
        **_options,
    ) -> ChatResponse:
        assert question == "Show my last run"
        assert db_path is None
        assert conversation_id is None
        assert parent_turn_id is None
        assert cache_mode == "default"
        return ChatResponse(
            template_id="fallback",
            data={
                "question": question,
                "table": None,
                "text": "No answer available.",
            },
            narrative="Try another question.",
        )

    monkeypatch.setattr(chat_cli, "_ask_question", _fake_ask_question)

    exit_code = chat_cli.main(["--question", "Show my last run", "--json"])

    assert exit_code == 0
    body = json.loads(capsys.readouterr().out)
    assert body["template_id"] == "fallback"
    assert body["data"]["question"] == "Show my last run"
    assert body["narrative"] == "Try another question."


def test_cli_prints_human_readable_output(monkeypatch, capsys) -> None:
    """The default CLI output should stay readable for interactive use."""

    async def _fake_ask_question(
        question: str,
        db_path=None,
        conversation_id=None,
        parent_turn_id=None,
        cache_mode="default",
        **_options,
    ) -> ChatResponse:
        assert question == "Show my last run"
        assert db_path is None
        assert conversation_id is None
        assert parent_turn_id is None
        assert cache_mode == "default"
        return ChatResponse(
            template_id="workout_card",
            data={
                "activity_type": "Running",
                "date": "2026-06-05T07:00:00+08:00",
                "duration_minutes": 45.5,
                "avg_heart_rate": 148,
                "max_heart_rate": 178,
                "distance_meters": 8500.0,
                "distance_unit": "km",
                "energy_burned_kj": 2500.0,
                "elevation_ascent_meters": 45.0,
            },
            narrative="You ran 45.5 minutes on June 5.",
        )

    monkeypatch.setattr(chat_cli, "_ask_question", _fake_ask_question)

    exit_code = chat_cli.main(["--question", "Show my last run"])

    assert exit_code == 0
    output = capsys.readouterr().out
    assert "You: Show my last run" in output
    assert "Data:" not in output
    assert "duration_minutes" not in output
    assert "You ran 45.5 minutes on June 5." in output


def test_cli_passes_local_conversation_id_to_headless_lifecycle(monkeypatch, capsys) -> None:
    """The headless path can append a durable local conversation turn."""

    async def _fake_ask_question(
        question: str,
        db_path=None,
        conversation_id=None,
        parent_turn_id=None,
        cache_mode="default",
        **_options,
    ) -> ChatResponse:
        assert question == "Show my last run"
        assert db_path is None
        assert conversation_id == "cv_local"
        assert parent_turn_id is None
        assert cache_mode == "default"
        return ChatResponse(
            template_id="fallback",
            data={"question": question, "table": None, "text": "No answer available."},
            narrative="Try another question.",
        )

    monkeypatch.setattr(chat_cli, "_ask_question", _fake_ask_question)
    assert chat_cli.main(["--question", "Show my last run", "--conversation-id", "cv_local"]) == 0
    assert "Try another question." in capsys.readouterr().out


def test_cli_passes_fresh_cache_mode(monkeypatch) -> None:
    """The CLI exposes the same cache refresh contract as HTTP chat."""

    async def _fake_ask_question(
        question: str,
        db_path=None,
        conversation_id=None,
        parent_turn_id=None,
        cache_mode="default",
        **_options,
    ) -> ChatResponse:
        assert question == "Show my last run"
        assert db_path is None
        assert conversation_id is None
        assert parent_turn_id is None
        assert cache_mode == "fresh"
        return ChatResponse(
            template_id="fallback",
            data={"question": question, "table": None, "text": "No answer available."},
            narrative="Try another question.",
        )

    monkeypatch.setattr(chat_cli, "_ask_question", _fake_ask_question)
    assert chat_cli.main(["--question", "Show my last run", "--cache-mode", "fresh"]) == 0


def test_cli_passes_scoped_parent_turn_id(monkeypatch) -> None:
    """The headless client can request deterministic follow-up resolution."""

    async def _fake_ask_question(
        question: str,
        db_path=None,
        conversation_id=None,
        parent_turn_id=None,
        cache_mode="default",
        **_options,
    ) -> ChatResponse:
        assert question == "Compare that to prior period"
        assert db_path is None
        assert conversation_id == "cv_local"
        assert parent_turn_id == "tr_parent"
        assert cache_mode == "default"
        return ChatResponse(
            template_id="fallback",
            data={"question": question, "table": None, "text": "No answer available."},
            narrative="Try another question.",
        )

    monkeypatch.setattr(chat_cli, "_ask_question", _fake_ask_question)
    assert (
        chat_cli.main(
            [
                "--question",
                "Compare that to prior period",
                "--conversation-id",
                "cv_local",
                "--parent-turn-id",
                "tr_parent",
            ]
        )
        == 0
    )


def test_cli_migrates_database_before_read_only_open(monkeypatch, tmp_path) -> None:
    """Headless chat repairs a stale schema before opening its read-only DB."""
    import asyncio

    import pytest

    events: list[str] = []
    database = tmp_path / "health.duckdb"
    monkeypatch.setenv("TTI_DB_PATH", str(database))
    monkeypatch.setenv("TTI_APP_STATE_PATH", str(tmp_path / "state.sqlite"))

    def _fake_migrate(db_path=None) -> bool:
        assert db_path == database.resolve()
        events.append("migrate")
        return False

    def _fake_snapshot(db_path=None, *, allow_legacy=False):
        assert db_path == database.resolve()
        events.append(f"snapshot:{allow_legacy}")
        raise RuntimeError("intentional stop after migration")

    monkeypatch.setattr(chat_cli, "migrate", _fake_migrate)
    monkeypatch.setattr(chat_cli, "dataset_snapshot", _fake_snapshot)

    with pytest.raises(RuntimeError, match="intentional stop"):
        asyncio.run(chat_cli._ask_question("Show my last run"))

    assert events == ["migrate", "snapshot:True"]


def test_ensure_local_server_ignores_non_local_provider(monkeypatch, capsys) -> None:
    """Groq mode never touches the LiteRT lifecycle or stderr."""
    from app.llm import litert

    def forbidden(*_args, **_kwargs):
        raise AssertionError("must not touch LiteRT for groq")

    monkeypatch.setattr(litert, "status", forbidden)
    chat_cli._ensure_local_server({"provider": "groq"})
    assert capsys.readouterr().err == ""


def test_ensure_local_server_noop_when_selected_endpoint_is_ready(monkeypatch, capsys) -> None:
    """A ready selected endpoint means silence — no spawn, no hint."""
    from app.llm import litert

    def forbidden(**_kwargs):
        raise AssertionError("must not spawn when already running")

    monkeypatch.setattr(litert, "health", lambda **_kwargs: {"ok": True})
    monkeypatch.setattr(litert, "ensure_running", forbidden)
    chat_cli._ensure_local_server({"provider": "local"})
    assert capsys.readouterr().err == ""


def test_ensure_local_server_hints_when_binary_missing(monkeypatch, capsys) -> None:
    """No binary is a stderr hint, never an exception."""
    from app.llm import litert

    monkeypatch.setattr(litert, "health", lambda **_kwargs: {"ok": False})
    monkeypatch.setattr(
        litert,
        "ensure_running",
        lambda **_kwargs: {"started": False, "running": False, "binary_available": False},
    )
    chat_cli._ensure_local_server({"provider": "local"})
    err = capsys.readouterr().err
    assert "litert-lm is not installed" in err
    assert "Settings" in err


def _activate_dataset(repo: AppStateRepository) -> str:
    """Create a minimal active dataset for CLI cache lifecycle tests."""
    dataset = repo.activate(
        source_bytes=b"",
        source_size_bytes=1,
        parser_version="v2",
        schema_version="1",
        worker_count=1,
        coverage_start="2026-06-01",
        coverage_end="2026-06-30",
        counts={"records": 1},
        content_hash_prefix="cli-cache",
    )
    assert dataset is not None
    return dataset.id


def _fallback_response(question: str) -> ChatResponse:
    """Build a valid degraded response that must not enter the answer cache."""
    return ChatResponse(
        template_id="fallback",
        data={"question": question, "table": None, "text": "Provider unavailable."},
        narrative="Provider unavailable.",
        metadata=ResponseMetadata(provenance="fallback"),
    )


def test_cli_does_not_serve_or_write_degraded_cache_entries(tmp_path, monkeypatch) -> None:
    """A recovered CLI provider must not replay or persist a fallback response."""
    import asyncio

    repo = AppStateRepository(tmp_path / "state.sqlite")
    dataset_id = _activate_dataset(repo)
    question = "Show my last run"
    key = build_cache_key("exact", question)
    repo.put_cached_response(key, dataset_id, _fallback_response(question).model_dump_json())
    profile = DataProfile(
        first_date=date(2026, 6, 1),
        latest_date=date(2026, 6, 30),
        workout_types=("Running",),
        metrics=(),
    )
    calls: list[tuple[str, dict[str, object] | None]] = []

    class _Gateway:
        client = object()
        model = "test"

    class _Orchestrator:
        def __init__(self, **_kwargs) -> None:
            pass

        async def answer(
            self,
            received_question: str,
            *,
            plan_override=None,
            data_profile=None,
            local_plan_checked=False,
        ) -> ChatResponse:
            assert data_profile is profile
            assert local_plan_checked is True
            calls.append((received_question, plan_override))
            return _fallback_response(received_question)

    monkeypatch.setattr(chat_cli, "migrate", lambda _db_path=None: False)
    monkeypatch.setattr(chat_cli, "dataset_snapshot", _memory_snapshot)
    monkeypatch.setattr(chat_cli, "AppStateRepository", lambda: repo)
    monkeypatch.setattr(chat_cli.DatasetLifecycle, "recover", lambda *_args: None)
    monkeypatch.setattr(chat_cli, "get_gateway_for_config", lambda _config: _Gateway())
    monkeypatch.setattr(chat_cli, "ChatOrchestrator", _Orchestrator)
    monkeypatch.setattr(chat_cli, "_ensure_local_server", lambda _config: None)
    monkeypatch.setattr(chat_cli, "get_data_profile", lambda _conn: profile)

    response = asyncio.run(chat_cli._ask_question(question))

    expected_run_plan = {
        "tool_name": "get_last_workout",
        "arguments": {"activity_type": "Running"},
    }
    assert calls == [(question, expected_run_plan)]
    assert response.metadata.provenance == "fallback"
    stored = repo.get_cached_entry(key, dataset_id)
    assert stored is not None
    assert stored[0] == _fallback_response(question).model_dump_json()

    uncached_question = "What did I eat?"
    asyncio.run(chat_cli._ask_question(uncached_question))

    assert calls == [(question, expected_run_plan), (uncached_question, None)]
    assert repo.get_cached_entry(build_cache_key("exact", uncached_question), dataset_id) is None


def test_cli_leaves_shared_gateway_open(tmp_path, monkeypatch) -> None:
    """A CLI request borrows the process-cached gateway instead of closing it."""
    import asyncio

    repo = AppStateRepository(tmp_path / "state.sqlite")
    _activate_dataset(repo)

    class _Gateway:
        client = object()
        model = "test"

        def __init__(self) -> None:
            self.closed = False

        async def aclose(self) -> None:
            self.closed = True

    gateway = _Gateway()

    profile = DataProfile(None, None, (), ())
    answered: list[str] = []

    class _Orchestrator:
        def __init__(self, **_kwargs) -> None:
            pass

        async def answer(
            self,
            question: str,
            *,
            plan_override=None,
            data_profile=None,
            local_plan_checked=False,
        ) -> ChatResponse:
            assert plan_override is None
            assert data_profile is profile
            assert local_plan_checked is True
            answered.append(question)
            return _fallback_response(question)

    monkeypatch.setattr(chat_cli, "migrate", lambda _db_path=None: False)
    monkeypatch.setattr(chat_cli, "dataset_snapshot", _memory_snapshot)
    monkeypatch.setattr(chat_cli, "AppStateRepository", lambda: repo)
    monkeypatch.setattr(chat_cli.DatasetLifecycle, "recover", lambda *_args: None)
    monkeypatch.setattr(chat_cli, "get_gateway_for_config", lambda _config: gateway)
    monkeypatch.setattr(chat_cli, "ChatOrchestrator", _Orchestrator)
    monkeypatch.setattr(chat_cli, "_ensure_local_server", lambda _config: None)
    monkeypatch.setattr(chat_cli, "get_data_profile", lambda _conn: profile)

    asyncio.run(chat_cli._ask_question("What did I eat?"))

    assert answered == ["What did I eat?"]
    assert gateway.closed is False


def test_cli_skips_gateway_for_deterministic_cached_and_denied_hosted(
    tmp_path, monkeypatch
) -> None:
    """CLI defers gateway construction on deterministic, cached, and denied-hosted paths."""
    import asyncio
    from unittest.mock import Mock

    from app.db.schema import SQL_CREATE_TABLES
    from app.llm import client as llm_client

    repo = AppStateRepository(tmp_path / "state.sqlite")
    dataset_id = _activate_dataset(repo)
    repo.set_provider_config({"provider": "groq", "mode": "local_only"})
    profile = DataProfile(
        first_date=date(2026, 6, 1),
        latest_date=date(2026, 6, 30),
        workout_types=("Running",),
        metrics=(),
    )
    forbid_gateway = Mock(side_effect=AssertionError("gateway construction forbidden"))
    forbid_key = Mock(side_effect=AssertionError("hosted key read forbidden"))

    @contextmanager
    def _active_snapshot(*_args, **_kwargs):
        conn = duckdb.connect(":memory:")
        try:
            conn.execute(SQL_CREATE_TABLES)
            conn.execute(
                """
                INSERT INTO workouts (
                    id, activity_type, duration, duration_unit, source_name, start_date, end_date
                )
                VALUES (
                    1, 'Running', 35.0, 'min', 'Watch', '2026-06-30 07:00:00', '2026-06-30 07:35:00'
                )
                """
            )
            yield DatasetSnapshot(
                conn, None, manifest=repo.get_active(), source_path=Path(":memory:")
            )
        finally:
            conn.close()

    monkeypatch.setattr(chat_cli, "migrate", lambda _db_path=None: False)
    monkeypatch.setattr(chat_cli, "dataset_snapshot", _active_snapshot)
    monkeypatch.setattr(chat_cli, "AppStateRepository", lambda: repo)
    monkeypatch.setattr(chat_cli.DatasetLifecycle, "recover", lambda *_args: None)
    monkeypatch.setattr(chat_cli, "get_gateway_for_config", forbid_gateway)
    monkeypatch.setattr(chat_cli, "_ensure_local_server", lambda _config: None)
    monkeypatch.setattr(chat_cli, "get_data_profile", lambda _conn: profile)
    monkeypatch.setattr(llm_client, "_resolve_api_key", forbid_key)

    # 1. Deterministic question returns a real workout_card with no gateway.
    seen_clients: list[object] = []
    real_init = chat_cli.ChatOrchestrator.__init__

    def _spy_init(self, *args, **kwargs):
        seen_clients.append((kwargs.get("client"), kwargs.get("gateway")))
        real_init(self, *args, **kwargs)

    monkeypatch.setattr(chat_cli.ChatOrchestrator, "__init__", _spy_init)
    det = asyncio.run(chat_cli._ask_question("Show my last run"))
    assert det.template_id == "workout_card"
    assert det.data["activity_type"] == "Running"
    assert det.metadata.provenance == "deterministic_local"
    assert det.metadata.dataset_version_id == dataset_id
    assert seen_clients == [(None, None)]

    # 2. Exact cache hit serves the cached workout_card without orchestrator or gateway.
    hit = asyncio.run(chat_cli._ask_question("Show my last run"))
    assert hit.template_id == "workout_card"
    assert hit.metadata.provenance == "cached"
    assert hit.metadata.dataset_version_id == dataset_id
    assert seen_clients == [(None, None)]

    # 3. Denied hosted (local_only) unresolved question skips gateway and key reads.
    denied = asyncio.run(chat_cli._ask_question("What did I eat?", cache_mode="fresh"))
    assert denied.template_id == "fallback"
    assert denied.data["reason"] == "provider_unavailable"
    assert denied.metadata.provenance == "fallback"
    forbid_gateway.assert_not_called()
    forbid_key.assert_not_called()


def test_cold_cli_handles_missing_optional_sdk_safely(tmp_path) -> None:
    """Cold CLI succeeds deterministically and falls back safely when openai is unavailable."""
    import subprocess
    import sys

    from app.ingest.coordinator import ingest_v2

    backend_dir = Path(__file__).resolve().parents[2]
    fixture = backend_dir / "tests" / "fixtures" / "sample.xml"
    db_path = tmp_path / "health.duckdb"
    state_path = tmp_path / "state.sqlite"
    with duckdb.connect(str(db_path)) as conn:
        ingest_v2(fixture, conn, n_workers=1)

    script = (
        "import contextlib, io, json, os, sys\n"
        "_BLOCKED = {\n"
        "    'socket.connect', 'socket.bind', 'socket.getaddrinfo', 'socket.getnameinfo',\n"
        "    'socket.gethostbyname', 'socket.gethostbyaddr', 'socket.sendto', 'socket.sendmsg',\n"
        "    'subprocess.Popen', 'os.posix_spawn', 'os.system', 'os.exec', 'os.fork',\n"
        "}\n"
        "def _guard(event, args):\n"
        "    if event in _BLOCKED:\n"
        "        raise RuntimeError(f'blocked audit event: {event}')\n"
        "    if event == 'open' and isinstance(args[0], (str, bytes, os.PathLike)):\n"
        "        name = os.path.basename(os.fsdecode(args[0]))\n"
        "        if name == '.env' or name.startswith('.env.'):\n"
        "            raise RuntimeError(f'blocked dotenv open: {name}')\n"
        "sys.addaudithook(_guard)\n"
        "sys.modules['openai'] = None\n"
        "from app.llm import client as llm_client\n"
        "llm_client._env_loaded = True\n"
        "from app.cli import chat\n"
        "chat._ensure_local_server = lambda _cfg: None\n"
        "out = []\n"
        "for argv in (\n"
        "    ['--question', 'Show my last run', '--json', '--db-path', sys.argv[1]],\n"
        "    ['--question', 'What did I eat?', '--json', '--local', '--db-path', sys.argv[1]],\n"
        "    ['--question', 'What did I eat?', '--json', '--db-path', sys.argv[1]],\n"
        "):\n"
        "    buf = io.StringIO()\n"
        "    with contextlib.redirect_stdout(buf):\n"
        "        rc = chat.main(argv)\n"
        "    out.append({'rc': rc, 'resp': json.loads(buf.getvalue())})\n"
        "print(json.dumps({\n"
        "    'openai_loaded': sys.modules.get('openai') is not None,\n"
        "    'lxml_loaded': 'lxml' in sys.modules,\n"
        "    'runs': out,\n"
        "}))\n"
    )
    env = {
        "HOME": str(tmp_path),
        "TMPDIR": str(tmp_path),
        "PATH": "/usr/bin:/bin",
        "PYTHONPATH": str(backend_dir),
        "TTI_APP_STATE_PATH": str(state_path),
        "TTI_DB_PATH": str(tmp_path / "managed.duckdb"),
        "TTI_LOCAL_AUTOSTART": "0",
        "TTI_LOCAL_STOP_ON_EXIT": "0",
        "LITERT_BASE_URL": "http://127.0.0.1:9/v1",
        "LITERT_MODEL": "synthetic-local",
        "TTI_PROVIDER": "groq",
        "TTI_PROVIDER_MODE": "remote_planning",
        "LLM_BASE_URL": "https://selected.example/v1",
        "LLM_API_KEY": "synthetic-secret-must-not-leak",
    }
    proc = subprocess.run(  # noqa: S603
        [sys.executable, "-c", script, str(db_path)],
        capture_output=True,
        text=True,
        check=True,
        cwd=tmp_path,
        env=env,
        timeout=25,
    )
    assert "synthetic-secret-must-not-leak" not in proc.stdout + proc.stderr
    assert "Traceback" not in proc.stderr
    payload = json.loads(proc.stdout)
    assert payload["openai_loaded"] is False
    # Workout answers validate stored routes without the GPX XML parser.
    assert payload["lxml_loaded"] is False
    det_run, local_open, hosted_open = payload["runs"]
    assert det_run["rc"] == 0
    assert det_run["resp"]["template_id"] == "workout_card"
    assert det_run["resp"]["metadata"]["provenance"] == "deterministic_local"
    for open_run in (local_open, hosted_open):
        assert open_run["rc"] == 0
        assert open_run["resp"]["template_id"] == "fallback"
        assert open_run["resp"]["data"]["reason"] == "provider_unavailable"
        assert open_run["resp"]["metadata"]["provenance"] == "fallback"
