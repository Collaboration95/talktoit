"""Chat route — POST /api/chat."""

from __future__ import annotations

import asyncio
import json
import logging
import sqlite3
import time
import uuid
from collections.abc import AsyncGenerator, Generator, Mapping
from contextlib import asynccontextmanager
from dataclasses import dataclass
from typing import Any

import duckdb
from fastapi import APIRouter, Depends, HTTPException

from app.api.deps import get_app_state_repository, get_diagnostics_repository
from app.db.async_worker import await_worker, run_db_worker
from app.db.connection import connection_dataset, dataset_snapshot, snapshot_for_connection
from app.db.data_profile import DataProfile, get_data_profile
from app.db.dataset_lifecycle import DatasetBusyError, DatasetRecoveryError
from app.llm.answer_metadata import bind_answer_metadata
from app.llm.cache_keys import (
    build_cache_key,
    generation_identity,
    snapshot_plan,
    trusted_snapshot_plan,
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
from app.llm.followup_history import UNUSABLE_PARENT_MESSAGE, resolve_conversation_followup
from app.llm.followups import followup_clarification
from app.llm.local_planner import plan_local_question
from app.llm.orchestrator import ChatOrchestrator
from app.llm.provider_gateway import (
    ProviderGateway,
    ProviderUnavailableError,
    get_gateway_for_config,
)
from app.llm.semantic_candidates import candidates_enabled, evaluate
from app.models.chat import ChatRequest, ChatResponse, ResponseMetadata
from app.models.errors import ErrorCode, ProblemDetail
from app.state.app_state import AppStateRepository, DatasetVersion
from app.state.diagnostics import (
    DiagnosticsBuffer,
    DiagnosticsRepository,
    safe_record,
    timed_record,
)

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api")


def _get_conn() -> Generator[duckdb.DuckDBPyConnection, None, None]:
    """FastAPI dependency — open a DB connection for the request lifetime.

    Yields:
        An open DuckDB connection that is closed after the request completes.
    """
    try:
        with dataset_snapshot() as snapshot:
            yield snapshot.connection
    except (DatasetBusyError, DatasetRecoveryError) as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


def _problem(
    status_code: int,
    code: ErrorCode,
    message: str,
    request_id: str,
) -> HTTPException:
    """Build one safe error envelope for every failure after validation."""
    detail = ProblemDetail(code=code, message=message, request_id=request_id)
    return HTTPException(status_code=status_code, detail=detail.model_dump(mode="json"))


def _provider_problem() -> HTTPException:
    """Fail closed if the current provider permissions cannot be confirmed."""
    return _problem(
        503,
        "provider_unavailable",
        "Chat settings are temporarily unavailable. Try again or check Settings.",
        f"req_{uuid.uuid4().hex[:12]}",
    )


def _provider_config(
    repository: AppStateRepository = Depends(get_app_state_repository),  # noqa: B008
) -> dict[str, str]:
    """Resolve settings once on a worker, shared by both request dependencies."""
    try:
        return repository.get_provider_config()
    except Exception as exc:
        raise _provider_problem() from exc


def _get_gateway(
    config: dict[str, str] = Depends(_provider_config),  # noqa: B008
) -> ProviderGateway:
    """Use the same settings as the cache, never a previous gateway on failure."""
    try:
        return get_gateway_for_config(config)
    except Exception as exc:
        raise _provider_problem() from exc


def _plan_mode(response: ChatResponse, cached: bool, disambiguated: bool) -> str:
    """Classify how this answer was produced without revealing its content."""
    if cached:
        return "cached"
    if disambiguated:
        return "disambiguation"
    if response.metadata.provenance == "deterministic_local":
        return "local"
    if response.metadata.provenance == "remote_planned":
        return "remote"
    return "fallback"


@dataclass
class _ChatPreparation:
    """Everything one chat request needs, prepared off the event loop.

    All fields are produced by :func:`_prepare_chat` on a worker thread and
    then consumed by the handler (for the one optional provider await) and by
    :func:`_finalize_chat`, still off the loop.
    """

    repository: AppStateRepository
    pending_turn_id: str | None
    active: DatasetVersion | None
    cache_identity: str
    cache_key: str
    canonical_key: str | None
    use_exact_cache: bool
    followup_plan: dict[str, Any] | None
    resolved_parent_turn_id: str | None
    canonical_plan: dict[str, Any] | None
    data_profile: DataProfile | None
    cache_hit: bool
    disambiguated: bool
    response: ChatResponse | None
    replayed_provenance: str | None = None
    committed: bool = False


@dataclass
class _PendingTurnHandle:
    """Worker-to-handler channel for a turn committed during the prephase.

    The prephase runs on a worker thread, so a client cancellation can arrive
    after the pending turn was committed but before the handler sees the
    prepared state. The worker publishes the id here so the cancellation path
    can always terminate the turn it created.
    """

    turn_id: str | None = None


def _prepare_chat(
    request: ChatRequest,
    conn: duckdb.DuckDBPyConnection,
    repository: AppStateRepository,
    diagnostics: DiagnosticsBuffer | DiagnosticsRepository | None = None,
    handle: _PendingTurnHandle | None = None,
    *,
    cache_identity: str | None = None,
) -> _ChatPreparation:
    """Run every blocking local read/write for one request on a worker thread.

    This covers the SQLite app-state writes and reads (pending turn, active
    dataset, follow-up turns, cache lookups), the DuckDB data-profile query,
    the deterministic local planner, and the semantic-candidate check. It is
    invoked through ``asyncio.to_thread`` so a slow aggregate or a locked
    store can never stall the event loop.

    Pending-turn writes commit before profiling, planning or candidate work.
    Cache lookups commit their hit bookkeeping before any further local work;
    follow-up and candidate reads never join a write transaction. The exact
    cache is consulted *before* the DuckDB profile scan so a pure cache hit
    never pays for planning (GH-6); the cached canonical plan preserves the
    follow-up intent that a hit would otherwise have recomputed.

    Args:
        request: The incoming chat request.
        conn: The request-lifetime DuckDB connection (used here only).
        repository: The app-owned app-state repository.
        diagnostics: Request-scoped diagnostics collector, if available.
        handle: Optional channel that publishes the pending turn id as soon as
            it is committed, so a cancelled request can still finish it.
        cache_identity: Identity of the settings used to create the request gateway.

    Returns:
        The prepared state; ``response`` is set when no provider call is
        needed (cache or disambiguation hit), otherwise ``None``.
    """
    pending_turn_id: str | None = None
    data_profile: DataProfile | None = None
    with repository.session() as store:
        if cache_identity is None:
            cache_identity = generation_identity(repository.get_provider_config(conn=store))
        active = connection_dataset(conn, repository)
        if request.conversation_id:
            conversation = repository.get_conversation(request.conversation_id, conn=store)
            if conversation is None or conversation.get("dataset_version_id") != (
                active.id if active else None
            ):
                raise _problem(
                    409,
                    "data_unavailable",
                    "This conversation belongs to a different import. Start a new conversation.",
                    request.request_id or f"req_{uuid.uuid4().hex[:12]}",
                )
            pending_turn_id = repository.create_pending_turn(
                request.conversation_id, request.question, request.cache_mode, conn=store
            )
    # Publish only after the session commits. Cancellation waits for the worker
    # to settle, then uses this handle even if later preparation fails.
    if handle is not None:
        handle.turn_id = pending_turn_id
    cache_key = build_cache_key("exact", request.question, generation_identity=cache_identity)
    is_followup_request = (
        request.parent_turn_id is not None or followup_clarification(request.question) is not None
    )
    use_exact_cache = exact_cache_eligible(request.question, parent_turn_id=request.parent_turn_id)
    cached: str | None = None
    canonical_plan: dict[str, Any] | None = None
    replayed_provenance: str | None = None
    # An exact hit replays this question's own answer; plan-keyed hits are reworded.
    response: ChatResponse | None = None
    if active is not None and request.cache_mode != "fresh" and use_exact_cache:
        entry = repository.get_cached_entry(cache_key, active.id)
        if entry is not None:
            candidate, canonical_plan = entry
            if cacheable_envelope(candidate):
                cached = candidate
                replayed_provenance = stored_provenance(candidate)
    canonical_key: str | None = None
    followup_plan: dict[str, Any] | None = None
    resolved_parent_turn_id: str | None = None
    disambiguation: str | None = None
    if cached is None:
        # ── Cache miss: only this path pays for the profile scan ────────
        data_profile = get_data_profile(conn)
        local_plan = plan_local_question(request.question, data_profile)
        if is_followup_request and request.conversation_id and active is not None:
            followup = resolve_conversation_followup(
                repository,
                request.conversation_id,
                active.id,
                request.question,
                parent_turn_id=request.parent_turn_id,
                local_plan=local_plan,
            )
            followup_plan = followup.plan
            disambiguation = followup.clarification
            resolved_parent_turn_id = followup.resolved_parent_turn_id
        elif request.parent_turn_id is not None:
            disambiguation = UNUSABLE_PARENT_MESSAGE
        if disambiguation is None:
            # An explicitly selected parent answer is stronger context than a
            # generic local parse.  For example, "daily instead" has no
            # metric of its own; letting the local planner win can silently
            # substitute its default metric instead of editing the selected
            # trend.  Only use this precedence when the follow-up resolver
            # recognized the scoped request; otherwise preserve normal local
            # planning for a new question.
            canonical_plan = followup_plan or local_plan
            canonical_key = (
                build_cache_key("canonical", canonical_plan, generation_identity=cache_identity)
                if canonical_plan
                else None
            )
            if active is not None and canonical_key and request.cache_mode != "fresh":
                hit = repository.get_cached_entry(canonical_key, active.id)
                if hit is not None:
                    candidate, cached_plan = hit
                    response = reuse_for_plan(
                        candidate, cached_plan, canonical_plan, data_profile, provenance="cached"
                    )
                    if response is not None:
                        cached, canonical_plan = candidate, cached_plan
    else:
        canonical_key = (
            build_cache_key("canonical", canonical_plan, generation_identity=cache_identity)
            if canonical_plan
            else None
        )
    if cached is not None:
        if response is None:
            response = hydrate_cached_response(cached, provenance="cached")
    else:
        # Stage 2.5: local semantic candidates after exact/canonical miss.
        # Reuse a prior answer only when its stored canonical intent is
        # proven identical; anything weaker stays a miss. Fully local.
        if (
            active is not None
            and request.cache_mode != "fresh"
            and request.parent_turn_id is None
            and disambiguation is None
            and canonical_plan is not None
            and candidates_enabled()
        ):
            response = _semantic_cached_answer(
                repository,
                active,
                request.question,
                canonical_plan,
                generation_id=cache_identity,
                diagnostics=diagnostics,
                profile=data_profile,
            )
            if response is not None:
                cached = response.model_dump_json()  # cache-parity outcomes
        if response is None and disambiguation is not None:
            response = ChatResponse(
                template_id="fallback",
                data={
                    "question": request.question,
                    "table": None,
                    "text": disambiguation,
                    "reason": "clarification_needed",
                },
                narrative=disambiguation,
                metadata=ResponseMetadata(provenance="deterministic_local"),
            )
    return _ChatPreparation(
        repository=repository,
        pending_turn_id=pending_turn_id,
        active=active,
        cache_identity=cache_identity,
        cache_key=cache_key,
        canonical_key=canonical_key,
        use_exact_cache=use_exact_cache,
        followup_plan=followup_plan,
        resolved_parent_turn_id=resolved_parent_turn_id,
        canonical_plan=canonical_plan,
        data_profile=data_profile,
        cache_hit=cached is not None,
        disambiguated=disambiguation is not None,
        response=response,
        replayed_provenance=replayed_provenance,
    )


def _finalize_chat(
    prepared: _ChatPreparation,
    request: ChatRequest,
    response: ChatResponse,
    started_at: float,
    diagnostics: DiagnosticsBuffer | DiagnosticsRepository | None = None,
) -> None:
    """Persist a completed answer off the event loop (worker thread).

    Writes the metadata, cache entries, completed turn, and one diagnostics
    event. All of this is SQLite work, so it joins the prephase on a worker
    thread; diagnostics never break the chat path. The writes share one
    session connection and the diagnostics event joins the request's buffer.

    Args:
        prepared: The prepared state from :func:`_prepare_chat`.
        request: The original request (cache mode and conversation scope).
        response: The completed envelope to serialize and record.
        started_at: Monotonic start time for the diagnostics event.
        diagnostics: Request-scoped diagnostics collector, if available.
    """
    active = prepared.active
    cacheable = (
        active is not None
        and request.cache_mode != "fresh"
        and not prepared.disambiguated
        and prepared.followup_plan is None
        and cacheable_response(response)
    )
    cache_payload = bind_answer_metadata(
        response,
        active=active,
        turn_id=prepared.pending_turn_id,
        resolved_parent_turn_id=prepared.resolved_parent_turn_id,
        plan=prepared.canonical_plan,
        profile=prepared.data_profile,
        cacheable=cacheable,
    )
    turn_payload = response.model_dump_json() if request.conversation_id else None
    with prepared.repository.session() as store:
        if cache_payload is not None and active is not None:
            if prepared.use_exact_cache:
                prepared.repository.put_cached_response(
                    prepared.cache_key,
                    active.id,
                    cache_payload,
                    canonical_plan=prepared.canonical_plan,
                    conn=store,
                )
            if prepared.canonical_key is not None and shares_plan_text(
                response, prepared.replayed_provenance
            ):
                prepared.repository.put_cached_response(
                    prepared.canonical_key,
                    active.id,
                    cache_payload,
                    canonical_plan=prepared.canonical_plan,
                    conn=store,
                )
        if turn_payload is not None:
            if not prepared.pending_turn_id:
                raise RuntimeError("Pending chat turn is missing")
            persisted_plan = (
                None
                if prepared.disambiguated
                else snapshot_plan(prepared.canonical_plan, generation_id=prepared.cache_identity)
            )
            if not prepared.repository.finish_turn(
                prepared.pending_turn_id,
                response_json=turn_payload,
                cache_outcome=response.metadata.provenance,
                canonical_plan=persisted_plan,
                conn=store,
            ):
                raise RuntimeError("Pending chat turn could not be completed")
    prepared.committed = True
    _record_chat_event(
        diagnostics,
        started_at,
        response,
        cached=prepared.cache_hit,
        disambiguated=prepared.disambiguated,
        status="ok",
        cache_mode=request.cache_mode,
    )


@asynccontextmanager
async def _request_diagnostics(
    repository: DiagnosticsRepository,
) -> AsyncGenerator[DiagnosticsBuffer]:
    """Persist the staged events off the loop, without masking the request outcome."""
    buffer = repository.buffer()
    try:
        yield buffer
    finally:
        try:
            await run_db_worker(buffer.flush)
        except Exception:
            # Neither a locked diagnostics store nor its path belongs in the response.
            logger.warning("chat.diagnostics_flush_failed")


@router.post("/chat", response_model=ChatResponse)
async def chat(
    request: ChatRequest,
    conn: duckdb.DuckDBPyConnection = Depends(_get_conn),  # noqa: B008
    gateway: ProviderGateway = Depends(_get_gateway),  # noqa: B008
    provider_config: dict[str, str] = Depends(_provider_config),  # noqa: B008
    repository: AppStateRepository = Depends(get_app_state_repository),  # noqa: B008
    diagnostics_repository: DiagnosticsRepository = Depends(  # noqa: B008
        get_diagnostics_repository
    ),
) -> ChatResponse:
    """Answer a natural-language health question using the LLM tool chain.

    Note:
        Local DuckDB/SQLite work runs on worker threads via ``asyncio.to_thread``
        so a slow aggregate cannot stall the event loop; only the optional
        remote-provider call is awaited on the loop. The whole request shares
        one app-owned repository and one request-scoped diagnostics buffer, so
        a single request opens a small, bounded number of SQLite connections.

    Args:
        request: The incoming chat request with a ``question`` field.
        conn: FastAPI dependency-injected DuckDB connection.
        gateway: App-owned optional remote-provider gateway.
        provider_config: The same request-scoped settings used to resolve the gateway.
        repository: App-owned process-scoped app-state repository.
        diagnostics_repository: App-owned process-scoped diagnostics repository.

    Returns:
        A :class:`ChatResponse` envelope with ``template_id``, ``data``,
        and ``narrative``.

    Raises:
        HTTPException: A stable, privacy-safe problem envelope for runtime failures.
    """
    snapshot = snapshot_for_connection(conn)
    if snapshot is not None and snapshot.dataset is None:
        text = "Import your Apple Health export in Settings, then ask about your measurements."
        return ChatResponse(
            template_id="fallback",
            data={
                "question": request.question,
                "table": None,
                "text": text,
                "reason": "no_matching_data",
            },
            narrative=text,
            metadata=ResponseMetadata(provenance="deterministic_local"),
        )
    prepared: _ChatPreparation | None = None
    pending_handle = _PendingTurnHandle()
    prepare_task: asyncio.Task[_ChatPreparation] | None = None
    request_id = request.request_id or f"req_{uuid.uuid4().hex[:12]}"
    started_at = time.perf_counter()
    cache_identity = generation_identity(provider_config)
    try:
        async with _request_diagnostics(diagnostics_repository) as diagnostics:
            # Shield the off-thread prephase so a cancellation cannot abandon a
            # pending turn the worker is still committing.
            task = asyncio.create_task(
                asyncio.to_thread(
                    _prepare_chat,
                    request,
                    conn,
                    repository,
                    diagnostics,
                    pending_handle,
                    cache_identity=cache_identity,
                )
            )
            prepare_task = task
            prepared_state = await await_worker(task)
            prepared = prepared_state
            response = prepared.response
            if response is None:
                if prepared.data_profile is None:
                    raise RuntimeError("Chat data profile was not prepared")
                orchestrator = ChatOrchestrator(
                    client=gateway.client,
                    conn=conn,
                    model=gateway.model,
                    gateway=gateway,
                    diagnostics_repository=diagnostics,
                )
                # Only this await stays on the loop; the orchestrator offloads its
                # DuckDB profile query and tool dispatch to worker threads.
                response = await orchestrator.answer(
                    request.question,
                    plan_override=prepared.canonical_plan,
                    data_profile=prepared.data_profile,
                    local_plan_checked=True,
                )
                # The model may have resolved a plan only after the prephase.
                # Persist/cache the exact validated plan it actually executed,
                # rather than the prephase's absent guess.
                if (
                    prepared.resolved_parent_turn_id is not None
                    and orchestrator.executed_plan != prepared.followup_plan
                ):
                    prepared.resolved_parent_turn_id = None
                if orchestrator.executed_plan is not None:
                    prepared.canonical_plan = orchestrator.executed_plan
                    prepared.canonical_key = build_cache_key(
                        "canonical",
                        prepared.canonical_plan,
                        generation_identity=cache_identity,
                    )
            # Once the final transaction starts, let it settle before flushing
            # its events or trying to terminate the turn on cancellation.
            await run_db_worker(
                _finalize_chat, prepared, request, response, started_at, diagnostics
            )
            logger.info(
                "chat.completed",
                extra={
                    "payload": {
                        "duration_ms": round((time.perf_counter() - started_at) * 1000),
                        "plan_mode": _plan_mode(
                            response, prepared.cache_hit, prepared.disambiguated
                        ),
                    }
                },
            )
        return response
    except asyncio.CancelledError:
        # A cancellation during finalization is delivered after the worker
        # drains. The saved answer already has a terminal event in this case.
        if prepared is not None and prepared.committed:
            raise

        async def finish_cancelled() -> None:
            await _cancel_pending_turn(prepared, pending_handle, prepare_task, repository)
            await _record_chat_error_async(
                diagnostics_repository, started_at, "cancelled", request.cache_mode
            )

        await await_worker(asyncio.create_task(finish_cancelled()))
        raise
    except HTTPException:
        await _terminate_pending(
            prepared,
            repository,
            pending_handle,
            state="failed",
            message="The answer could not be completed.",
        )
        await _record_chat_error_async(
            diagnostics_repository, started_at, "http", request.cache_mode
        )
        raise
    except ProviderUnavailableError as exc:
        await _terminate_pending(
            prepared,
            repository,
            pending_handle,
            state="failed",
            message="The optional provider is unavailable.",
        )
        await _record_chat_error_async(
            diagnostics_repository, started_at, "provider_unavailable", request.cache_mode
        )
        raise _problem(
            503,
            "provider_unavailable",
            "The optional language provider is unavailable. Try again or use local mode.",
            request_id,
        ) from exc
    except TimeoutError as exc:
        await _terminate_pending(
            prepared, repository, pending_handle, state="failed", message="The request timed out."
        )
        await _record_chat_error_async(
            diagnostics_repository, started_at, "timeout", request.cache_mode
        )
        raise _problem(
            504, "request_timeout", "The request timed out. Please try again.", request_id
        ) from exc
    except duckdb.Error as exc:
        await _terminate_pending(
            prepared,
            repository,
            pending_handle,
            state="failed",
            message="Local health data is unavailable.",
        )
        await _record_chat_error_async(
            diagnostics_repository, started_at, "data_unavailable", request.cache_mode
        )
        raise _problem(
            503,
            "data_unavailable",
            "Local health data is temporarily unavailable.",
            request_id,
        ) from exc
    except Exception as exc:
        await _terminate_pending(
            prepared,
            repository,
            pending_handle,
            state="failed",
            message="The answer could not be completed.",
        )
        await _record_chat_error_async(
            diagnostics_repository, started_at, "internal", request.cache_mode
        )
        raise _problem(
            500,
            "internal_failure",
            "The answer could not be completed. Try again.",
            request_id,
        ) from exc


def _record_semantic_event(
    diagnostics: DiagnosticsBuffer | DiagnosticsRepository | None,
    considered: int,
    outcome: str,
) -> None:
    """Record one privacy-safe semantic-candidate event; never breaks chat."""
    safe_record(
        diagnostics,
        "chat",
        "semantic_candidates",
        duration_ms=0.0,
        status="ok",
        meta={"outcome": outcome, "state": "ok"},
        counts={"candidates_considered": considered},
    )


async def _terminate_pending(
    prepared: _ChatPreparation | None,
    repository: AppStateRepository,
    handle: _PendingTurnHandle,
    *,
    state: str,
    message: str,
) -> None:
    """Finish a pending turn without running a synchronous SQLite write on the loop."""
    turn_id = prepared.pending_turn_id if prepared is not None else handle.turn_id
    if turn_id is None:
        return
    await asyncio.to_thread(
        repository.terminate_turn,
        turn_id,
        state=state,
        message=message,
    )


async def _cancel_pending_turn(
    prepared: _ChatPreparation | None,
    handle: _PendingTurnHandle,
    prepare_task: asyncio.Task[_ChatPreparation] | None,
    repository: AppStateRepository,
) -> None:
    """Terminate the pending turn of a cancelled request, even mid-prephase.

    The prephase runs on a worker thread that is not stopped by cancellation, so
    the request handler waits for it to settle before deciding which turn to
    finish. This is what prevents a cancelled request from leaving a committed
    turn stuck in the pending state.
    """
    if prepared is None and prepare_task is not None:
        try:
            prepared = await asyncio.shield(prepare_task)
        except asyncio.CancelledError:
            prepared = None
        except Exception:
            prepared = None
    turn_id = prepared.pending_turn_id if prepared is not None else handle.turn_id
    if not turn_id:
        return
    await asyncio.to_thread(
        repository.terminate_turn,
        turn_id,
        state="cancelled",
        message="Request cancelled by the client.",
    )


async def _record_chat_error_async(
    diagnostics: DiagnosticsBuffer | DiagnosticsRepository | None,
    started_at: float,
    error_class: str,
    cache_mode: str,
) -> None:
    """Record a failed chat event without a synchronous SQLite write on the loop."""
    await asyncio.to_thread(_record_chat_error, diagnostics, started_at, error_class, cache_mode)


def _semantic_cached_answer(
    repository: AppStateRepository,
    active: DatasetVersion,
    question: str,
    canonical_plan: Mapping[str, object],
    conn: sqlite3.Connection | None = None,
    diagnostics: DiagnosticsBuffer | DiagnosticsRepository | None = None,
    *,
    generation_id: str | None = None,
    profile: DataProfile | None = None,
) -> ChatResponse | None:
    """Return a prior proven-identical answer, or None to keep the miss.

    Fully local: ranks completed turns by question text and reuses one only
    when its stored canonical intent exactly matches the current plan. Candidate
    rows carry no response envelopes; the full envelope is fetched lazily only
    for the single proven-identical turn. That turn answered another question,
    so only its data is reused, worded for the current plan.
    """
    if generation_id is None:
        generation_id = generation_identity(repository.get_provider_config(conn=conn))
    records = [
        row
        for row in repository.semantic_turns(active.id, conn=conn)
        if trusted_snapshot_plan(row.get("canonical_plan_json"), generation_id=generation_id)
    ]
    if not records:
        return None
    arguments = canonical_plan.get("arguments")
    if not isinstance(arguments, Mapping):
        return None
    verdict = evaluate(
        records,
        question,
        (str(canonical_plan.get("tool_name", "")), arguments),
        require_response=False,
    )
    if not verdict.auto_servable or verdict.identical is None:
        return None
    identical_turn = repository.get_turn(verdict.identical.turn_id, conn=conn)
    if not identical_turn:
        return None
    response_json = identical_turn.get("response_json")
    raw_plan = identical_turn.get("canonical_plan_json")
    if not isinstance(response_json, str) or not response_json or not isinstance(raw_plan, str):
        return None
    try:
        stored_plan = json.loads(raw_plan)
    except ValueError:
        return None
    prior = reuse_for_plan(
        response_json, stored_plan, canonical_plan, profile, provenance="semantic_cached"
    )
    if prior is None:
        return None
    _record_semantic_event(diagnostics, verdict.considered, "identical")
    return prior


def _record_chat_error(
    diagnostics: DiagnosticsBuffer | DiagnosticsRepository | None,
    started_at: float,
    error_class: str,
    cache_mode: str,
) -> None:
    """Record a failed chat event; diagnostics never break the chat path."""
    timed_record(
        diagnostics,
        "chat",
        "chat_request",
        started_at,
        status=error_class,
        meta={"plan_mode": "error", "cache_outcome": "error", "cache_mode": cache_mode},
        counts={"cache_hits": 0, "cache_misses": 0, "result_size_bytes": 0},
    )


def _record_chat_event(
    diagnostics: DiagnosticsBuffer | DiagnosticsRepository | None,
    started_at: float,
    response: ChatResponse,
    *,
    cached: bool,
    disambiguated: bool,
    status: str,
    cache_mode: str = "default",
) -> None:
    """Record one privacy-safe chat event with cache outcome and latency."""
    payload = response.model_dump_json()
    timed_record(
        diagnostics,
        "chat",
        "chat_request",
        started_at,
        status=status,
        meta={
            "plan_mode": _plan_mode(response, cached, disambiguated),
            "cache_outcome": response.metadata.provenance,
            "cache_mode": cache_mode,
        },
        counts={
            "cache_hits": 1 if cached else 0,
            "cache_misses": 0 if cached else 1,
            "result_size_bytes": len(payload),
        },
    )
