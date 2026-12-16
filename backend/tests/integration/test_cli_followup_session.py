"""Integration tests for interactive CLI follow-up UX, baseline parity, and real PTY modes."""

from __future__ import annotations

import fcntl
import io
import os
import pty
import select
import shutil
import signal
import subprocess
import sys
import termios
import time
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import duckdb
import pytest

from app.cli import chat as chat_cli
from app.db.data_profile import get_data_profile
from app.db.dataset_lifecycle import DatasetLifecycle
from app.ingest.coordinator import ingest_v2
from app.llm.provider_gateway import ProviderUnavailableError
from app.models.chat import ChatResponse
from app.state.app_state import AppStateRepository

BACKEND_DIR = Path(__file__).resolve().parents[2]
FIXTURE = BACKEND_DIR / "tests" / "fixtures" / "sample.xml"
_STEPS = "Show daily steps from 2026-06-06 to 2026-06-08"
_RECENT = "Show my last 2 workouts from 2026-06-05 to 2026-06-08"
_SUMMARY = "Show my training summary from 2026-06-05 to 2026-06-08"
_INCOMPAT = "That change didn't apply. Ask the full question with the change included."
_NO_PARENT = "Start with a full question, then try a follow-up shown with the answer."
_RESUMED = (
    "No answer is selected. Ask a full question to start again. To choose a saved\n"
    "answer, use --conversation-id and --parent-turn-id together."
)
_UNSAVED = "Ask a complete question that includes the change you want."
_TABLES = (
    "records record_metadata hrv_beats workouts workout_events "
    "workout_statistics workout_routes workout_metadata activity_summaries"
).split()
_SITECUSTOMIZE = (
    "import socket, app.llm.client as _c\n"
    "def _deny(*_a, **_k): raise RuntimeError('Network blocked')\n"
    "socket.getaddrinfo = socket.socket.connect = socket.socket.connect_ex = _deny\n"
    "_c._env_loaded = True; _c._file_defaults = (_c._EMPTY_MAPPING, _c._EMPTY_MAPPING)\n"
)


class _Tty(io.StringIO):
    def __init__(self, buf: str = "", tty: bool = True):
        super().__init__(buf)
        self._tty = tty

    def isatty(self) -> bool:
        return self._tty

    def fileno(self) -> int:
        return 11


@pytest.fixture(scope="module")
def _template_db(tmp_path_factory: pytest.TempPathFactory):
    db = tmp_path_factory.mktemp("tti-cli-followup") / "template.duckdb"
    with duckdb.connect(str(db)) as conn:
        ingest_v2(FIXTURE, conn, n_workers=1)
        profile = get_data_profile(conn)
        counts = {t: conn.execute(f"SELECT count(*) FROM {t}").fetchall()[0][0] for t in _TABLES}  # noqa: S608
    assert profile.first_date is not None and profile.latest_date is not None
    return db, profile.first_date.isoformat(), profile.latest_date.isoformat(), counts


@pytest.fixture
def cli_fixture(_template_db, tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    template_db, start, end, counts = _template_db
    managed, external = tmp_path / "managed.duckdb", tmp_path / "external.duckdb"
    shutil.copyfile(template_db, external)
    monkeypatch.setenv("TTI_DB_PATH", str(managed))
    monkeypatch.setenv("TTI_APP_STATE_PATH", str(tmp_path / "state.sqlite"))
    repo, lifecycle = AppStateRepository(), DatasetLifecycle(managed)
    active = repo.build_file_manifest(
        FIXTURE,
        parser_version="v2",
        schema_version="1",
        worker_count=1,
        coverage_start=start,
        coverage_end=end,
        counts=counts,
    )
    with lifecycle.writer_lock():
        staging = lifecycle.new_staging()
        shutil.copyfile(template_db, staging)
        lifecycle.activate(staging, active, FIXTURE.parent, repo)
    gateway = Mock(
        client=object(),
        model="stub",
        complete=AsyncMock(side_effect=ProviderUnavailableError("Synthetic offline provider")),
    )
    monkeypatch.setattr(chat_cli, "_ensure_local_server", Mock())
    monkeypatch.setattr(chat_cli, "get_gateway_for_config", lambda _cfg: gateway)
    return repo, managed, external, active, gateway


def _run(
    mp: pytest.MonkeyPatch,
    argv: list[str],
    lines: list[str],
    *,
    tty: tuple[bool, bool, bool] = (True, True, True),
    append_quit: bool = True,
) -> tuple[int, str, str]:
    text = "\n".join([*lines, "/quit"] if append_quit else lines) + "\n"
    out, err = _Tty(tty=tty[1]), _Tty(tty=tty[2])
    mp.setattr(chat_cli.sys, "stdin", _Tty(text, tty=tty[0]))
    mp.setattr(chat_cli.sys, "stdout", out)
    mp.setattr(chat_cli.sys, "stderr", err)
    mp.setattr(
        chat_cli,
        "termios",
        SimpleNamespace(ECHO=8, error=OSError, tcgetattr=lambda _: [0, 0, 0, 8]),
    )
    mp.setattr(chat_cli.os.path, "sameopenfile", lambda _a, _b: all(tty))
    return chat_cli.main(argv), out.getvalue(), err.getvalue()


def test_interactive_tty_hints_fallbacks_recovery_and_provider_disabled(
    cli_fixture, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo, _managed, _external, _active, gateway = cli_fixture
    turns = [
        _STEPS,
        "By week",
        _RECENT,
        "By week",
        "Only runs",
        _RECENT,
        "Only runs",
        "Show my last run",
        "What did I eat?",
    ]
    code, out, err = _run(monkeypatch, ["--interactive"], turns)
    assert code == 0 and "Ask about this answer" not in out and "Follow-ups:" not in out
    assert err.count("Follow-ups: Compare to previous period · By week · By month\n") == 1
    assert err.count("Follow-ups: Compare to previous period · By day · By month\n") == 1
    assert err.count("Follow-ups: Only runs · Only rides · Only strength workouts\n") == 2
    assert err.count("Follow-ups: Only rides · Only strength workouts\n") == 1
    assert out.count(_INCOMPAT) == 1 and out.count(_NO_PARENT) == 1
    assert "Recent running workouts (5 Jun 2026 to 8 Jun 2026, SGT)" in out
    assert (
        "The question provider is unavailable or disabled." in out and "--parent-turn-id" not in out
    )
    convs = repo.list_conversations()
    assert len(convs) == 1 and len(repo.get_turns(str(convs[0]["id"]))) == len(turns)
    gateway.complete.assert_awaited_once()


def test_resumed_unselected_explicit_parent_and_external_db(
    cli_fixture, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    repo, _managed, external, active, gateway = cli_fixture
    cid = repo.create_conversation("Ambiguous", active.id)
    for q in (_RECENT, _SUMMARY):
        assert chat_cli.main(["--question", q, "--conversation-id", cid, "--json"]) == 0
    recent_id = str(repo.get_turns(cid)[0]["id"])
    capsys.readouterr()

    reads, orig = [], AppStateRepository.conversation_plan_turns
    monkeypatch.setattr(
        AppStateRepository,
        "conversation_plan_turns",
        lambda self, *a, **k: (reads.append(1), orig(self, *a, **k))[1],
    )

    code, out, err = _run(
        monkeypatch,
        ["--interactive", "--conversation-id", cid],
        ["Only runs", "Compare to previous period"],
    )
    assert code == 0 and not reads and "Follow-up" not in err and out.count(_RESUMED) == 2
    assert recent_id not in out and cid not in out and "Ask about this answer" not in out

    code, sel_out, sel_err = _run(
        monkeypatch,
        ["--interactive", "--conversation-id", cid, "--parent-turn-id", recent_id],
        ["Only runs", "By week"],
    )
    assert code == 0 and len(reads) == 2
    assert "Follow-ups: Only rides · Only strength workouts\n" in sel_err
    assert (
        "Recent running workouts (5 Jun 2026 to 8 Jun 2026, SGT)" in sel_out
        and _INCOMPAT in sel_out
    )

    convs_before = len(repo.list_conversations())
    code, ext_out, ext_err = _run(
        monkeypatch, ["--interactive", "--db-path", str(external)], [_STEPS, "By week"]
    )
    assert code == 0 and len(repo.list_conversations()) == convs_before and _UNSAVED in ext_out
    assert (
        "Follow-up" not in ext_out + ext_err
        and "--parent-turn-id" not in ext_out
        and "shown with the answer" not in ext_out
    )

    code, ext_cid_out, ext_cid_err = _run(
        monkeypatch,
        ["--interactive", "--db-path", str(external), "--conversation-id", cid],
        ["Only runs"],
    )
    assert code == 0 and "Follow-up" not in ext_cid_err
    assert "Conversation history and follow-ups are unavailable for this database." in ext_cid_out
    gateway.complete.assert_not_awaited()


@pytest.mark.parametrize(
    ("json_mode", "tty"),
    [(True, (False, False, False)), (True, (True, False, True)), (False, (False, False, False))],
)
def test_programmatic_modes_preserve_baseline_parent_clearing(
    cli_fixture, monkeypatch: pytest.MonkeyPatch, json_mode: bool, tty: tuple[bool, bool, bool]
) -> None:
    _repo, _managed, _external, _active, gateway = cli_fixture
    argv = ["--interactive", "--json"] if json_mode else ["--interactive"]
    code, out, err = _run(
        monkeypatch,
        argv,
        [_RECENT, "By week", "Only runs", "What did I eat?"],
        tty=tty,
        append_quit=False,
    )
    assert code == 0 and "Follow-up" not in err and (err.endswith("You: ") if tty[0] else err == "")
    if json_mode:
        parsed = [ChatResponse.model_validate_json(line) for line in out.splitlines()]
        assert [r.template_id for r in parsed] == [
            "recent_workouts",
            "fallback",
            "fallback",
            "fallback",
        ]
        assert [r.data["reason"] for r in parsed[1:]] == [
            "clarification_needed",
            "clarification_needed",
            "provider_unavailable",
        ]
        assert all("Ask about this answer" in r.data["text"] for r in parsed[1:3])
    else:
        assert "Follow-up" not in out and _INCOMPAT not in out
        assert "Ask about this answer" in out and "Recent running workouts" not in out
        assert "The question provider is unavailable or disabled." in out
    gateway.complete.assert_awaited_once()


def _read_pty(
    fd: int,
    *,
    marker: bytes | None = None,
    proc: subprocess.Popen[bytes] | None = None,
    timeout: float = 12.0,
) -> bytes:
    buf, deadline = bytearray(), time.monotonic() + timeout
    while time.monotonic() < deadline:
        if select.select([fd], [], [], min(0.15, max(0.05, deadline - time.monotonic())))[0]:
            try:
                chunk = os.read(fd, 4096)
            except OSError:
                break
            if not chunk:
                break
            buf.extend(chunk)
            if marker is not None and marker in buf:
                return bytes(buf)
        elif proc is not None and proc.poll() is not None:
            break
    return bytes(buf)


def test_real_pty_human_session_eof_and_single_sigint(cli_fixture, tmp_path: Path) -> None:
    _repo, managed, _external, _active, _gateway = cli_fixture
    home, boot = tmp_path / "home", tmp_path / "boot"
    home.mkdir()
    boot.mkdir()
    (boot / "sitecustomize.py").write_text(_SITECUSTOMIZE, encoding="utf-8")
    env = {
        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        "HOME": str(home),
        "LANG": "en_US.UTF-8",
        "TERM": "xterm-256color",
        "PYTHONPATH": f"{boot}{os.pathsep}{BACKEND_DIR}",
        "TTI_DB_PATH": str(managed),
        "TTI_APP_STATE_PATH": str(tmp_path / "state.sqlite"),
        "TTI_PROVIDER": "groq",
        "TTI_PROVIDER_MODE": "local_only",
        "TTI_LOCAL_AUTOSTART": "0",
        "LLM_API_KEY": "not-set",
        "PYTHONDONTWRITEBYTECODE": "1",
    }

    def run_pty(turns: list[str], end_action: str) -> tuple[int, str]:
        master_fd, slave_fd = pty.openpty()
        proc: subprocess.Popen[bytes] | None = None
        try:
            attrs = termios.tcgetattr(slave_fd)
            attrs[3] |= termios.ECHO
            termios.tcsetattr(slave_fd, termios.TCSANOW, attrs)

            def setup() -> None:
                os.setsid()
                fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)
                signal.signal(signal.SIGINT, signal.SIG_DFL)

            proc = subprocess.Popen(
                [sys.executable, "-m", "app.cli.chat", "--interactive"],
                stdin=slave_fd,
                stdout=slave_fd,
                stderr=slave_fd,
                env=env,
                cwd=str(tmp_path),
                close_fds=True,
                preexec_fn=setup,
            )
            os.close(slave_fd)
            slave_fd = -1
            buf = bytearray(_read_pty(master_fd, marker=b"You: "))
            for line in turns:
                os.write(master_fd, (line + "\n").encode("utf-8"))
                buf.extend(_read_pty(master_fd, marker=b"You: "))
            if end_action == "eof":
                os.write(master_fd, b"\x04")
            else:
                time.sleep(0.05)
                os.kill(proc.pid, signal.SIGINT)
            buf.extend(_read_pty(master_fd, proc=proc, timeout=8.0))
            proc.wait(timeout=8)
            return proc.returncode, buf.decode("utf-8", errors="replace").replace("\r\n", "\n")
        finally:
            if slave_fd >= 0:
                os.close(slave_fd)
            if proc is not None and proc.poll() is None:
                proc.kill()
                proc.wait(timeout=5)
            os.close(master_fd)

    rc, transcript = run_pty([_RECENT, "By week", "Only runs"], "eof")
    assert rc == 0 and transcript.endswith("\n") and "Ask about this answer" not in transcript
    assert "Follow-ups: Only runs · Only rides · Only strength workouts\n" in transcript
    assert _INCOMPAT in transcript and _NO_PARENT in transcript

    rc_int, int_out = run_pty([_STEPS], "sigint")
    assert rc_int == 130 and "tti: chat interrupted.\n" in int_out
    assert "Follow-ups: Compare to previous period · By week · By month\n" in int_out
