"""Headless chat CLI for the health-data assistant."""

from __future__ import annotations

import argparse
import asyncio
import asyncio.runners
import functools
import logging
import os
import signal
import sys
import threading
from collections.abc import Generator
from contextlib import ExitStack, contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any

try:
    import termios
except ImportError:  # pragma: no cover - non-POSIX platforms
    termios: Any = None

from app.cli.followups import adapt_interactive_response, format_followup_hint
from app.cli.render import render_response, sanitize_text
from app.db.connection import dataset_snapshot, resolve_db_path
from app.db.data_profile import DataProfile, get_data_profile
from app.db.dataset_lifecycle import DatasetBusyError, DatasetLifecycle, DatasetRecoveryError
from app.db.migrate import migrate
from app.llm.answer_metadata import bind_answer_metadata
from app.llm.cache_keys import (
    build_cache_key,
    generation_identity,
    snapshot_plan,
)
from app.llm.cache_policy import (
    cacheable_envelope,
    cacheable_response,
    exact_cache_eligible,
    hydrate_cached_response,
    reuse_for_plan,
    shares_plan_text,
    stored_provenance,
)
from app.llm.client import DEFAULT_MODEL
from app.llm.followup_history import UNUSABLE_PARENT_MESSAGE, resolve_conversation_followup
from app.llm.local_http import LOOPBACK_URL_ERROR
from app.llm.local_planner import plan_local_question
from app.llm.orchestrator import ChatOrchestrator
from app.llm.provider_gateway import (
    ProviderGateway,
    ProviderUnavailableError,
    config_permits_stage,
    get_gateway_for_config,
    local_target,
)
from app.models.chat import ChatRequest, ChatResponse, ResponseMetadata
from app.observability import configure_logging
from app.state.app_state import AppStateRepository


@dataclass
class _ChatSession:
    conversation_id: str | None = None
    parent_turn_id: str | None = None
    dataset_version_id: str | None = None


class _QuestionInputError(ValueError):
    pass


def _parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    """Parse CLI arguments."""
    parser = argparse.ArgumentParser(description="Run a health-data question headlessly.")
    parser.add_argument(
        "--question",
        help="Question to ask. If omitted, read from stdin or prompt interactively.",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        help="Print the response envelope as JSON for automation.",
    )
    parser.add_argument(
        "--interactive",
        action="store_true",
        help="Keep asking questions until /quit or EOF; --json emits one envelope per line.",
    )
    parser.add_argument(
        "--local",
        action="store_true",
        help="Use the local provider for this process, overriding saved remote settings.",
    )
    parser.add_argument(
        "--local-model",
        help="Select an already available local model for this process (implies --local).",
    )
    parser.add_argument(
        "--db-path",
        type=Path,
        help=(
            "Optional DuckDB path override. Defaults to TTI_DB_PATH or backend/data/health.duckdb."
        ),
    )
    parser.add_argument(
        "--verbose",
        action="store_true",
        help="Print planner and connection failures to stderr.",
    )
    parser.add_argument(
        "--conversation-id",
        help="Append the result to an existing local conversation without a web server.",
    )
    parser.add_argument(
        "--parent-turn-id",
        help="Resolve a supported follow-up from one earlier turn in this local conversation.",
    )
    parser.add_argument(
        "--cache-mode",
        choices=("default", "fresh"),
        default="default",
        help="Use fresh to bypass local cached answers while keeping conversation history.",
    )
    args = parser.parse_args(argv)
    if args.local_model is not None:
        args.local_model = args.local_model.strip()
        if not args.local_model:
            parser.error("--local-model requires a non-empty model identifier")
    if args.parent_turn_id and not args.conversation_id:
        parser.error("--parent-turn-id requires --conversation-id")
    return args


def _validate_question(question: str) -> str:
    # Use HTTP's input contract without printing validation errors containing input.
    try:
        return ChatRequest(question=question).question
    except ValueError:
        raise _QuestionInputError("Enter a question between 1 and 2,000 characters.") from None


def _shared_tty_echo() -> bool | None:
    """Return shared terminal ECHO state when stdin/stdout/stderr are one TTY, else None."""
    if termios is None:
        return None
    try:
        if not (sys.stdin.isatty() and sys.stdout.isatty() and sys.stderr.isatty()):
            return None
        in_fd = sys.stdin.fileno()
        out_fd = sys.stdout.fileno()
        err_fd = sys.stderr.fileno()
        if not (os.path.sameopenfile(in_fd, out_fd) and os.path.sameopenfile(in_fd, err_fd)):
            return None
        return bool(termios.tcgetattr(in_fd)[3] & termios.ECHO)
    except (AttributeError, OSError, ValueError, termios.error):
        return None


def _is_human_interactive_tty() -> bool:
    """Return True only when stdin, stdout, and stderr are interactive TTYs."""
    try:
        return bool(sys.stdin.isatty() and sys.stdout.isatty() and sys.stderr.isatty())
    except (AttributeError, OSError, ValueError):
        return False


def _is_asyncio_sigint_handler(handler: object) -> bool:
    """Identify asyncio.run()'s private Runner._on_sigint handler narrowly.

    Under asyncio.run(), SIGINT schedules loop cancellation instead of raising
    KeyboardInterrupt while the main thread is blocked inside input(). Checking
    for Runner._on_sigint lets interactive prompts exit on a single Ctrl-C while
    leaving any custom, ignored, or unrecognized SIGINT handler untouched.
    """
    return (
        isinstance(handler, functools.partial)
        and isinstance(getattr(handler.func, "__self__", None), asyncio.runners.Runner)
        and getattr(handler.func, "__name__", None) == "_on_sigint"
    )


@contextmanager
def _interruptible_input() -> Generator[None]:
    """Restore default SIGINT while blocked in interactive input() under asyncio.run()."""
    if threading.current_thread() is not threading.main_thread():
        yield
        return
    previous = signal.getsignal(signal.SIGINT)
    if not _is_asyncio_sigint_handler(previous):
        yield
        return
    try:
        signal.signal(signal.SIGINT, signal.default_int_handler)
    except ValueError:
        yield
        return
    try:
        yield
    finally:
        signal.signal(signal.SIGINT, previous)


def _read_question(*, human_tty: bool = False) -> str:
    # Prompts belong on stderr so JSON stdout stays machine-readable.
    if sys.stdin.isatty():
        print("You: ", end="", file=sys.stderr, flush=True)
    if not human_tty:
        return input().strip()
    try:
        with _interruptible_input():
            return input().strip()
    except KeyboardInterrupt:
        print(file=sys.stderr, flush=True)
        raise


def _resolve_question(question: str | None) -> str:
    """Return a usable question string from CLI input or stdin."""
    if question is not None:
        return _validate_question(question)

    if not sys.stdin.isatty():
        resolved = sys.stdin.read().strip()
        return _validate_question(resolved)

    while True:
        try:
            resolved = _read_question()
        except EOFError:
            raise _QuestionInputError(
                "No question provided. Use --question or --interactive."
            ) from None
        if resolved:
            return _validate_question(resolved)


def _ensure_local_server(config: dict[str, str]) -> None:
    """Best-effort autostart of the owned LiteRT server for headless runs.

    Mirrors the web lifespan (GH-45): never raises, never installs anything.
    When the server cannot be started, a one-line hint goes to stderr and the
    caller continues on the existing deterministic/fallback path.
    """
    if config.get("provider") != "local":
        return
    try:
        from app.llm import litert
    except Exception:
        return
    try:
        endpoint, model = local_target(config)
        readiness = litert.health(base_url=endpoint, model=model)
        if readiness.get("ok"):
            return
        # Never probe a second time or try to replace a responding server.
        if readiness.get("error") == LOOPBACK_URL_ERROR:
            reason = "the local provider requires a loopback LiteRT endpoint"
        elif readiness.get("status_code"):
            reason = "the local server did not confirm the selected model"
        else:
            result = litert.ensure_running(base_url=endpoint, model=model)
            if result.get("running") or result.get("already_available"):
                return
            if not result.get("binary_available", True):
                reason = "litert-lm is not installed"
            elif result.get("reason") == "autostart disabled":
                reason = "autostart is disabled (TTI_LOCAL_AUTOSTART=0)"
            elif result.get("error"):
                reason = "the local server could not be started"
            else:
                reason = "the local server is not running"
        print(
            f"tti: {reason}; continuing with on-device answers only. "
            "Check your installed model and local server in Settings; "
            "see docs/LOCAL_CHAT_LOOP.md for CLI setup.",
            file=sys.stderr,
        )
    except Exception:
        print(
            "tti: local LLM server unavailable; continuing with on-device answers only.",
            file=sys.stderr,
        )


async def _ask_question(
    question: str,
    db_path: Path | None = None,
    conversation_id: str | None = None,
    parent_turn_id: str | None = None,
    cache_mode: str = "default",
    session: _ChatSession | None = None,
    local: bool = False,
    local_model: str | None = None,
) -> ChatResponse:
    """Run one question through the same local cache and orchestration path as HTTP."""
    managed_path = resolve_db_path().resolve()
    effective_path = resolve_db_path(db_path).resolve()
    repository = AppStateRepository()
    managed_request = effective_path == managed_path
    generation = None
    lifecycle = DatasetLifecycle(managed_path)
    if managed_request:
        # A pre-lifecycle DB with no identity remains an unassociated local
        # query source. Never invent a manifest for it or use shared caches.
        if lifecycle.root.exists() or repository.get_active() is not None:
            generation = lifecycle.recover(repository)
        if generation is not None:
            effective_path = managed_path
    if generation is None and not (managed_request and lifecycle.has_pointer()):
        migrate(effective_path)
    with ExitStack() as snapshot_stack:
        snapshot = snapshot_stack.enter_context(dataset_snapshot(effective_path, allow_legacy=True))
        conn = snapshot.connection
        if snapshot.database_path is None:
            text = "Import your Apple Health export in Settings, then ask about your measurements."
            return ChatResponse(
                template_id="fallback",
                data={
                    "question": question,
                    "table": None,
                    "text": text,
                    "reason": "no_matching_data",
                },
                narrative=text,
                metadata=ResponseMetadata(provenance="deterministic_local"),
            )
        repository.migrate()
        config = repository.get_provider_config()
        if local or local_model is not None:
            # Process-only overrides never rewrite the user's saved provider choice.
            effective_base_url, saved_model = local_target(config)
            effective_model = local_model or saved_model
            config = {
                **config,
                "provider": "local",
                "mode": "local_only",
                "base_url": effective_base_url,
                "model": effective_model,
                "litert_model": effective_model,
            }
        cache_identity = generation_identity(config)
        turn_id: str | None = None
        context_hint: str | None = None
        invalid_parent = False
        try:
            active = snapshot.dataset
            if session is not None:
                if session.dataset_version_id is not None and (
                    active is None or session.dataset_version_id != active.id
                ):
                    session.conversation_id = None
                    session.parent_turn_id = None
                    print("tti: the import changed; starting a new conversation.", file=sys.stderr)
                session.dataset_version_id = active.id if active is not None else None
                if active is not None and session.conversation_id is None:
                    session.conversation_id = repository.create_conversation("CLI chat", active.id)
                conversation_id = session.conversation_id
                parent_turn_id = session.parent_turn_id
            if active is None:
                # An external database has no durable identity here. Do not
                # read or write another dataset's cache or conversation state.
                if conversation_id or parent_turn_id:
                    context_hint = (
                        "Conversation history and follow-ups are unavailable "
                        "for this database. "
                        "Ask a complete question or use the configured imported database "
                        "to continue a conversation."
                    )
                    print(f"tti: {context_hint} Asking independently.", file=sys.stderr)
                conversation_id = None
                parent_turn_id = None
            elif conversation_id:
                # Validate conversation scope and commit the pending turn in a
                # short transaction before profiling, planning, or awaiting the
                # orchestrator so slow work never holds a SQLite writer lock.
                with repository.session() as store:
                    conversation = repository.get_conversation(conversation_id, conn=store)
                    if conversation is None or conversation.get("dataset_version_id") != active.id:
                        if parent_turn_id is not None:
                            # Keep explicit parent selection fail-closed without
                            # querying the invalid conversation or falling back
                            # to an independent or provider-bound request.
                            invalid_parent = True
                            context_hint = UNUSABLE_PARENT_MESSAGE
                        else:
                            context_hint = (
                                "This conversation belongs to a different import. "
                                "Start a new conversation; this question will be "
                                "answered independently."
                            )
                        print(f"tti: {context_hint}", file=sys.stderr)
                        conversation_id = None
                    else:
                        turn_id = repository.create_pending_turn(
                            conversation_id, question, cache_mode, conn=store
                        )
            exact_key = build_cache_key("exact", question, generation_identity=cache_identity)
            use_exact_cache = exact_cache_eligible(question, parent_turn_id=parent_turn_id)
            cached: str | None = None
            canonical_plan: dict[str, object] | None = None
            replayed_provenance: str | None = None
            # An exact hit replays this question's own answer; a canonical hit is reworded.
            reused: ChatResponse | None = None
            if active is not None and cache_mode != "fresh" and use_exact_cache:
                # Own short session so even a rejected entry commits its hit
                # update before profiling or orchestration begins.
                entry = repository.get_cached_entry(exact_key, active.id)
                if entry is not None:
                    candidate, candidate_plan = entry
                    if cacheable_envelope(candidate):
                        cached, canonical_plan = candidate, candidate_plan
                        replayed_provenance = stored_provenance(candidate)
            canonical_key: str | None = None
            followup_plan: dict[str, object] | None = None
            resolved_parent_turn_id: str | None = None
            data_profile: DataProfile | None = None
            if not invalid_parent and cached is None:
                # ── Cache miss: only this path pays for the profile scan ────
                data_profile = get_data_profile(conn)
                local_plan = plan_local_question(question, data_profile)
                if conversation_id and parent_turn_id is not None and active is not None:
                    followup = resolve_conversation_followup(
                        repository,
                        conversation_id,
                        active.id,
                        question,
                        parent_turn_id=parent_turn_id,
                        local_plan=local_plan,
                    )
                    followup_plan = followup.plan
                    context_hint = followup.clarification
                    resolved_parent_turn_id = followup.resolved_parent_turn_id
                    invalid_parent = context_hint is not None
                elif parent_turn_id is not None and active is not None:
                    invalid_parent = True
                    context_hint = UNUSABLE_PARENT_MESSAGE
                if not invalid_parent:
                    canonical_plan = followup_plan or local_plan
                    canonical_key = (
                        build_cache_key(
                            "canonical", canonical_plan, generation_identity=cache_identity
                        )
                        if canonical_plan
                        else None
                    )
                    if active is not None and canonical_key and cache_mode != "fresh":
                        hit = repository.get_cached_entry(canonical_key, active.id)
                        if hit is not None:
                            candidate, candidate_plan = hit
                            reused = reuse_for_plan(
                                candidate,
                                candidate_plan,
                                canonical_plan,
                                data_profile,
                                provenance="cached",
                            )
                            if reused is not None:
                                cached, canonical_plan = candidate, candidate_plan
            elif cached is not None:
                canonical_key = (
                    build_cache_key("canonical", canonical_plan, generation_identity=cache_identity)
                    if canonical_plan
                    else None
                )
            if invalid_parent:
                text = context_hint or "Ask a complete question about the current import."
                response = ChatResponse(
                    template_id="fallback",
                    narrative=text,
                    data={
                        "question": question,
                        "table": None,
                        "text": text,
                        "reason": "clarification_needed",
                    },
                    metadata=ResponseMetadata(provenance="deterministic_local"),
                )
            elif reused is not None:
                response = reused
            elif cached is not None:
                response = hydrate_cached_response(cached, provenance="cached")
            else:
                if data_profile is None:
                    raise RuntimeError("Chat data profile was not prepared")
                # Deterministic questions and supported follow-ups need no model.
                # Avoid server probes/startup and gateway creation on their path.
                gateway: ProviderGateway | None = None
                model = str(config.get("model", DEFAULT_MODEL))
                if canonical_plan is None:
                    _ensure_local_server(config)
                    permitted, model = config_permits_stage(config, "planning")
                    if permitted:
                        try:
                            gateway = get_gateway_for_config(config)
                        except ProviderUnavailableError:
                            gateway = None
                orchestrator = ChatOrchestrator(
                    client=gateway.client if gateway is not None else None,
                    conn=conn,
                    model=gateway.model if gateway is not None else model,
                    gateway=gateway,
                )
                response = await orchestrator.answer(
                    question,
                    plan_override=canonical_plan,
                    data_profile=data_profile,
                    local_plan_checked=True,
                )
                executed_plan = getattr(orchestrator, "executed_plan", None)
                if resolved_parent_turn_id is not None and executed_plan != followup_plan:
                    resolved_parent_turn_id = None
                if isinstance(executed_plan, dict):
                    canonical_plan = executed_plan
                    canonical_key = build_cache_key(
                        "canonical", canonical_plan, generation_identity=cache_identity
                    )
            if context_hint is not None and response.template_id == "fallback":
                response.narrative = context_hint
                response.data["text"] = context_hint
            cacheable = (
                active is not None
                and cache_mode != "fresh"
                and not invalid_parent
                and followup_plan is None
                and cacheable_response(response)
            )
            encoded_cache = bind_answer_metadata(
                response,
                active=active,
                turn_id=turn_id,
                resolved_parent_turn_id=resolved_parent_turn_id,
                plan=canonical_plan,
                profile=data_profile,
                cacheable=cacheable,
            )
            if encoded_cache is not None or turn_id:
                persisted_plan = (
                    None
                    if invalid_parent
                    else snapshot_plan(canonical_plan, generation_id=cache_identity)
                )
                with repository.session() as store:
                    if turn_id and not repository.finish_turn(
                        turn_id,
                        response_json=response.model_dump_json(),
                        cache_outcome=response.metadata.provenance,
                        canonical_plan=persisted_plan,
                        conn=store,
                    ):
                        raise RuntimeError("Pending chat turn could not be completed")
                    if encoded_cache is not None and active is not None:
                        if use_exact_cache:
                            repository.put_cached_response(
                                exact_key,
                                active.id,
                                encoded_cache,
                                canonical_plan=canonical_plan,
                                conn=store,
                            )
                        if canonical_key and shares_plan_text(response, replayed_provenance):
                            repository.put_cached_response(
                                canonical_key,
                                active.id,
                                encoded_cache,
                                canonical_plan=canonical_plan,
                                conn=store,
                            )
            if session is not None:
                session.conversation_id = conversation_id
                session.parent_turn_id = (
                    response.metadata.turn_id if response.template_id != "fallback" else None
                )
            return response
        except (Exception, asyncio.CancelledError, KeyboardInterrupt) as exc:
            if turn_id:
                repository.terminate_turn(
                    turn_id,
                    state=(
                        "cancelled"
                        if isinstance(exc, (asyncio.CancelledError, KeyboardInterrupt))
                        else "failed"
                    ),
                    message="The answer could not be completed.",
                )
            raise


def _print_response(
    response: ChatResponse,
    json_output: bool,
    question: str | None = None,
    *,
    compact_json: bool = False,
) -> None:
    """Print a response in either JSON or human-readable form."""
    if json_output:
        print(response.model_dump_json(indent=None if compact_json else 2), flush=True)
        return

    print(render_response(response, question=question), flush=True)


async def _run_chat(args: argparse.Namespace) -> int:
    session = (
        _ChatSession(conversation_id=args.conversation_id, parent_turn_id=args.parent_turn_id)
        if args.interactive
        else None
    )
    human_tty = args.interactive and not args.json and _is_human_interactive_tty()
    if args.interactive and sys.stdin.isatty():
        print("tti: ask a question; /quit, Ctrl-D or Ctrl-C to leave.", file=sys.stderr)
    initial_question = args.question
    while True:
        prompted = initial_question is None
        if args.interactive and prompted:
            try:
                question = _read_question(human_tty=human_tty)
            except EOFError:
                if human_tty:
                    print(file=sys.stderr, flush=True)
                return 0
            if question.lower() in {"/quit", "/exit"}:
                return 0
            if not question:
                continue
            try:
                question = _validate_question(question)
            except _QuestionInputError as exc:
                print(f"tti: {exc}", file=sys.stderr)
                continue
        else:
            question = _resolve_question(initial_question)
        initial_question = None
        prev_dataset_id = session.dataset_version_id if session is not None else None
        had_parent = session is not None and session.parent_turn_id is not None
        response = await _ask_question(
            question,
            db_path=args.db_path,
            conversation_id=args.conversation_id,
            parent_turn_id=args.parent_turn_id,
            cache_mode=args.cache_mode,
            session=session,
            local=args.local,
            local_model=args.local_model,
        )
        if args.json:
            _print_response(response, True, compact_json=args.interactive)
        else:
            same_dataset = session is not None and (
                prev_dataset_id is None or session.dataset_version_id == prev_dataset_id
            )
            rendered = (
                adapt_interactive_response(
                    response,
                    question=question,
                    had_parent=had_parent and same_dataset,
                    resumed_without_parent=(
                        bool(args.conversation_id)
                        and not args.parent_turn_id
                        and session is not None
                        and session.conversation_id == args.conversation_id
                    ),
                )
                if human_tty
                else response
            )
            shared_echo = _shared_tty_echo() if prompted else None
            if shared_echo is False:
                print(sanitize_text(question), flush=True)
            _print_response(rendered, False, question if shared_echo is None else None)
            if human_tty:
                hint = format_followup_hint(response)
                if hint is not None:
                    print(hint, file=sys.stderr, flush=True)
        if not args.interactive:
            return 0


def main(argv: list[str] | None = None) -> int:
    """Run the CLI and return a shell exit status."""
    args = _parse_args(argv)
    configure_logging(level=logging.INFO if args.verbose else logging.CRITICAL)
    try:
        return asyncio.run(_run_chat(args))
    except KeyboardInterrupt:
        print("tti: chat interrupted.", file=sys.stderr)
        return 130
    except _QuestionInputError as exc:
        print(f"tti: {exc}", file=sys.stderr)
        return 2
    except DatasetBusyError:
        print(
            "tti: the dataset is busy. Wait for the import to finish, then retry.", file=sys.stderr
        )
        return 1
    except DatasetRecoveryError:
        print(
            "tti: Dataset recovery is required to open the import safely. "
            "Check the import in Settings.",
            file=sys.stderr,
        )
        return 1
    except Exception:
        print(
            "tti: chat could not start or the answer failed. Check local setup and retry; "
            "see docs/LOCAL_CHAT_LOOP.md.",
            file=sys.stderr,
        )
        return 1


if __name__ == "__main__":  # pragma: no cover - CLI entrypoint
    raise SystemExit(main())
