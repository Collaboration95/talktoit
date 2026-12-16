"""Unit tests for interactive CLI follow-up hints, fallback wording, and SIGINT input."""

from __future__ import annotations

import asyncio
import io
import json
import signal
from collections.abc import Sequence
from types import SimpleNamespace

import pytest

from app.cli import chat as chat_cli
from app.cli.followups import (
    ALLOWED_FOLLOWUP_SUGGESTIONS,
    adapt_interactive_response,
    format_followup_hint,
)
from app.cli.render import render_response
from app.llm.followup_history import UNUSABLE_PARENT_MESSAGE
from app.llm.followups import followup_clarification
from app.models.chat import ChatResponse, ResponseMetadata

_INCOMPAT = "That change didn't apply. Ask the full question with the change included."
_NO_PARENT = "Start with a full question, then try a follow-up shown with the answer."
_RESUMED = (
    "No answer is selected. Ask a full question to start again. To choose a saved\n"
    "answer, use --conversation-id and --parent-turn-id together."
)
_UNSAVED = "Ask a complete question that includes the change you want."
_STD = ["Compare to previous period", "By week", "By month"]
_TREND = {
    "title": "Steps Trend",
    "metric_label": "Steps",
    "metric_unit": "count",
    "granularity": "day",
    "series": [{"bucket": "2026-06-08", "value": 11800.0}],
}


class _StrSub(str):
    pass


class _Stream(io.StringIO):
    def __init__(self, buf: str = "", tty: bool = True, log: list[str] | None = None):
        super().__init__(buf)
        self._tty, self._log = tty, log

    def isatty(self) -> bool:
        return self._tty

    def fileno(self) -> int:
        return 10

    def write(self, s: str) -> int:
        if self._log is not None:
            self._log.append(s)
        return super().write(s)


def _trend(
    suggestions: Sequence[object] | None = None,
    *,
    turn_id: str | None = "tr_1",
    ds: str | None = "ds_1",
) -> ChatResponse:
    meta = ResponseMetadata(
        provenance="deterministic_local", dataset_version_id=ds, turn_id=turn_id
    )
    if suggestions is not None:
        meta.followup_suggestions = suggestions  # type: ignore[assignment]
    return ChatResponse(template_id="trend_chart", data=dict(_TREND), narrative="", metadata=meta)


def _fb(
    q: str,
    text: str,
    *,
    reason: str = "clarification_needed",
    narrative: str = "",
    saved: bool = True,
) -> ChatResponse:
    return ChatResponse(
        template_id="fallback",
        data={"question": q, "table": None, "text": text, "reason": reason},
        narrative=narrative,
        metadata=ResponseMetadata(
            provenance="fallback",
            turn_id="tr_fb" if saved else None,
            dataset_version_id="ds_1" if saved else None,
        ),
    )


def _run_cli(
    mp: pytest.MonkeyPatch,
    argv: list[str],
    text: str = "",
    *,
    tty: tuple[bool, bool, bool] = (True, True, True),
    echo: bool = True,
    rc: int = 0,
) -> tuple[str, str, str]:
    combined: list[str] = []
    sink = combined if all(tty) else None
    out, err = _Stream(tty=tty[1], log=sink), _Stream(tty=tty[2], log=sink)
    mp.setattr(chat_cli.sys, "stdin", _Stream(text, tty=tty[0]))
    mp.setattr(chat_cli.sys, "stdout", out)
    mp.setattr(chat_cli.sys, "stderr", err)
    mp.setattr(
        chat_cli,
        "termios",
        SimpleNamespace(ECHO=8, error=OSError, tcgetattr=lambda _: [0, 0, 0, 8 * echo]),
    )
    mp.setattr(chat_cli.os.path, "sameopenfile", lambda _a, _b: all(tty))
    assert chat_cli.main(argv) == rc
    return out.getvalue(), err.getvalue(), "".join(combined)


@pytest.mark.parametrize(
    ("suggestions", "expected"),
    [
        (["Compare to previous period"], "Follow-up: Compare to previous period"),
        (["By week", "By month"], "Follow-ups: By week · By month"),
        (
            ["Compare to previous period", "Only strength workouts", "Only rides", "By week"],
            "Follow-ups: Compare to previous period · Only strength workouts · Only rides",
        ),
        (
            [
                "By week",
                "By week",
                _StrSub("By month"),
                "Only swimming",
                "\x1b[31mBy month\x1b[0m",
                "SELECT * FROM workouts",
                "By day",
                "Only runs",
                "Only rides",
            ],
            "Follow-ups: By week · By day · Only runs",
        ),
        ([], None),
        (["Invented edit", "\x1b]0;spoof\x07"], None),
    ],
)
def test_format_followup_hint_allowlist_and_bounds(
    suggestions: list[object], expected: str | None
) -> None:
    hint = format_followup_hint(_trend(suggestions))
    assert hint == expected
    if hint is not None:
        assert len(hint) <= 80 and "\n" not in hint and all(ch.isprintable() for ch in hint)


def test_format_followup_hint_requires_saved_non_fallback() -> None:
    assert len(ALLOWED_FOLLOWUP_SUGGESTIONS) == 7
    assert format_followup_hint(_trend(["By week"], turn_id=None)) is None
    assert format_followup_hint(_trend(["By week"], ds=None)) is None
    fb = _fb("By week", "Clarify.")
    fb.metadata.followup_suggestions = ["By week"]
    assert format_followup_hint(fb) is None


@pytest.mark.parametrize("question", ["Compare to previous period", "Swimming only", "By week"])
@pytest.mark.parametrize(
    ("had_parent", "resumed", "saved", "expected"),
    [
        (True, False, True, _INCOMPAT),
        (False, True, True, _RESUMED),
        (False, False, True, _NO_PARENT),
        (False, False, False, _UNSAVED),
        (True, False, False, _UNSAVED),
    ],
)
def test_adapt_interactive_response_contexts(
    question: str, had_parent: bool, resumed: bool, saved: bool, expected: str
) -> None:
    server_text = followup_clarification(question)
    assert server_text is not None
    original = _fb(question, server_text, saved=saved)
    adapted = adapt_interactive_response(
        original, question=question, had_parent=had_parent, resumed_without_parent=resumed
    )
    assert adapted is not original and original.data["text"] == server_text
    rendered = render_response(adapted)
    assert rendered == expected
    assert not any(
        bad in rendered
        for bad in ("Ask about this answer", "No answer available", "Swimming", "SELECT", "_")
    )


@pytest.mark.parametrize(
    ("question", "response"),
    [
        ("By week", _trend(["By week"])),
        ("What did I eat?", _fb("What did I eat?", "Disabled.", reason="provider_unavailable")),
        ("Show my runs", _fb("Show my runs", "No data.", reason="no_matching_data")),
        ("Show my last 25 workouts", _fb("Show my last 25 workouts", "Ask for 1 to 20.")),
        ("Only runs", _fb("Only runs", UNUSABLE_PARENT_MESSAGE, narrative=UNUSABLE_PARENT_MESSAGE)),
        ("Only runs", _fb("Only runs", "Unavailable.", narrative="Unavailable.")),
    ],
)
def test_adapt_interactive_response_preserves_other_responses(
    question: str, response: ChatResponse
) -> None:
    assert adapt_interactive_response(response, question=question, had_parent=True) is response


def test_human_tty_hints_context_switch_no_echo_and_eof(monkeypatch: pytest.MonkeyPatch) -> None:
    saved, clarify, switch_ds = _trend(_STD), followup_clarification("By week"), False
    assert clarify is not None

    async def fake_ask(question: str, **opts) -> ChatResponse:
        session = opts.get("session")
        if question == "Show steps":
            if session is not None:
                session.dataset_version_id, session.parent_turn_id = "ds_1", "tr_1"
            return saved
        if session is not None:
            if switch_ds:
                session.dataset_version_id = "ds_2"
            session.parent_turn_id = None
        return _fb(question, clarify)

    monkeypatch.setattr(chat_cli, "_ask_question", fake_ask)
    out, err, combined = _run_cli(monkeypatch, ["--interactive"], "Show steps\nBy week\nBy week\n")
    assert "Follow-ups:" not in out and err.endswith("You: \n")
    assert err.count("Follow-ups: Compare to previous period · By week · By month\n") == 1
    assert _INCOMPAT in out and _NO_PARENT in out
    assert (
        combined.index("11,800 steps") < combined.index("Follow-ups:") < combined.index(_INCOMPAT)
    )

    switch_ds = True
    sw_out, _, _ = _run_cli(monkeypatch, ["--interactive"], "Show steps\nBy week\n/quit\n")
    assert _NO_PARENT in sw_out and _INCOMPAT not in sw_out

    switch_ds = False
    _, _, no_echo = _run_cli(monkeypatch, ["--interactive"], "Show steps\n/quit\n", echo=False)
    assert "You: Show steps\n" in no_echo and "Follow-ups: Compare to previous period" in no_echo


@pytest.mark.parametrize(
    ("argv", "text", "tty"),
    [
        (["--interactive"], "Show steps\nBy week\n", (False, True, True)),
        (["--interactive"], "Show steps\nBy week\n", (True, False, True)),
        (["--interactive"], "Show steps\nBy week\n", (True, True, False)),
        (["--question", "By week"], "", (True, True, True)),
        (["--question", "Show steps", "--json"], "", (True, True, True)),
        (["--interactive", "--json"], "Show steps\nBy week\n", (True, True, True)),
        (["--interactive", "--json"], "Show steps\nBy week\n", (False, False, True)),
    ],
)
def test_non_human_tty_modes_keep_baseline(
    monkeypatch: pytest.MonkeyPatch, argv: list[str], text: str, tty: tuple[bool, bool, bool]
) -> None:
    saved, clarify = _trend(_STD), followup_clarification("By week")
    assert clarify is not None

    async def fake_ask(question: str, **_opts) -> ChatResponse:
        return saved if question == "Show steps" else _fb(question, clarify)

    monkeypatch.setattr(chat_cli, "_ask_question", fake_ask)
    out, err, _ = _run_cli(monkeypatch, argv, text, tty=tty)
    assert "Follow-up" not in out and "Follow-up" not in err
    if "--json" in argv:
        first = json.loads(out.splitlines()[0] if "--interactive" in argv else out)
        assert first["metadata"]["followup_suggestions"] == _STD
    else:
        assert "Ask about this answer" in out and _INCOMPAT not in out
    if "--interactive" in argv and tty[0]:
        assert err.endswith("You: ")


def test_interruptible_input_and_sigint_formatting(monkeypatch: pytest.MonkeyPatch) -> None:
    def custom(_signum: int, _frame: object) -> None:
        raise AssertionError("custom handler should not run")

    orig = signal.getsignal(signal.SIGINT)
    try:
        signal.signal(signal.SIGINT, custom)
        with chat_cli._interruptible_input():
            assert signal.getsignal(signal.SIGINT) is custom
        assert signal.getsignal(signal.SIGINT) is custom

        async def check_swap() -> tuple[object, object, object]:
            before = signal.getsignal(signal.SIGINT)
            with chat_cli._interruptible_input():
                inside = signal.getsignal(signal.SIGINT)
            return before, inside, signal.getsignal(signal.SIGINT)

        signal.signal(signal.SIGINT, signal.default_int_handler)
        before, inside, after = asyncio.run(check_swap())
        assert chat_cli._is_asyncio_sigint_handler(before)
        assert inside is signal.default_int_handler and after is before
    finally:
        signal.signal(signal.SIGINT, orig)

    monkeypatch.setattr("builtins.input", lambda: (_ for _ in ()).throw(KeyboardInterrupt()))
    for argv, expected in (
        (["--interactive"], "You: \ntti: chat interrupted.\n"),
        (["--interactive", "--json"], "You: tti: chat interrupted.\n"),
    ):
        assert expected in _run_cli(monkeypatch, argv, rc=130)[1]
