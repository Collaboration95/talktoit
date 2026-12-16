"""Settings and data-lifecycle controls for the local health workspace.

Settings are read-only introspection (active dataset, provider mode, storage,
quality). Destructive actions are separate, explicitly scoped endpoints that
each require confirmation; none delete health data under a vague "clear" label.
"""

from __future__ import annotations

import asyncio

# FastAPI dependency defaults are intentional for route injection.
# ruff: noqa: B008
import logging
import threading
from collections.abc import Mapping
from typing import Literal

import duckdb
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, ModelWrapValidatorHandler, ValidationError, model_validator

from app.analytics.metric_catalog import METRIC_CATALOG
from app.api.deps import get_app_state_repository, get_diagnostics_repository
from app.db.async_worker import db_worker_endpoint, run_db_worker
from app.db.connection import (
    DatasetSnapshot,
    dataset_snapshot,
    delete_health_database,
)
from app.db.dashboard_cache import clear_dashboard_cache, resolve_global_capabilities
from app.db.dataset_lifecycle import DatasetBusyError, DatasetRecoveryError
from app.db.migrate import table_has_column
from app.llm.client import GROQ_API_KEY_ERROR, hosted_missing_api_key
from app.llm.hosted_http import HOSTED_URL_ERROR, safe_hosted_url
from app.llm.local_http import LOOPBACK_URL_ERROR
from app.llm.provider_gateway import is_loopback_url, local_target
from app.state.app_state import AppStateRepository
from app.state.diagnostics import DiagnosticsRepository

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api")

ProviderMode = Literal["local_only", "remote_planning", "remote_planning_and_narration"]
ProviderType = Literal["local", "groq"]

_EGRESS_CATEGORIES: dict[str, tuple[str, ...]] = {
    "local_only": (),
    "remote_planning": ("question text and coverage, metric and activity metadata (planning)",),
    "remote_planning_and_narration": (
        "question text and coverage, metric and activity metadata (planning)",
        (
            "question text and compact rounded measurements: "
            "duration, heart rate, distance, energy (narration)"
        ),
    ),
}

# set_provider_config reads, updates and rereads via separate SQLite connections.
# Serialize that sequence in the worker so simultaneous saves cannot interleave.
_PROVIDER_CONFIG_WRITE_LOCK = threading.Lock()


class ScopedClearRequest(BaseModel):
    """Explicit confirmation that one named scope may be cleared."""

    confirm: Literal[True] = True
    scope: Literal["cache", "history", "diagnostics", "health"]


_PROVIDER_PAYLOAD_ERROR = "Choose a provider ('local' or 'groq') and enter valid settings."


class ProviderUpdateRequest(BaseModel):
    """Persisted provider selection for the next chat request.

    ``provider`` chooses the execution target; ``mode`` gates Groq egress as
    before (ignored for the local provider). ``model`` and ``base_url`` are
    optional overrides — when omitted the env default for the chosen provider
    is used. Per-provider fields let the UI keep both sets while switching.
    """

    provider: ProviderType
    mode: ProviderMode | None = None
    model: str | None = None
    base_url: str | None = None
    groq_model: str | None = None
    groq_base_url: str | None = None
    litert_model: str | None = None
    litert_base_url: str | None = None

    @model_validator(mode="wrap")
    @classmethod
    def _reject_without_echoing_payload(
        cls,
        data: object,
        handler: ModelWrapValidatorHandler[ProviderUpdateRequest],
    ) -> ProviderUpdateRequest:
        """Raise an actionable non-reflecting 422 before FastAPI echoes bad inputs."""
        try:
            return handler(data)
        except ValidationError as exc:
            fields = {err["loc"][0] for err in exc.errors(include_input=False) if err["loc"]}
            provider = data.get("provider") if isinstance(data, Mapping) else None
            if "groq_base_url" in fields or ("base_url" in fields and provider == "groq"):
                detail = HOSTED_URL_ERROR
            elif "litert_base_url" in fields or ("base_url" in fields and provider == "local"):
                detail = LOOPBACK_URL_ERROR
            else:
                detail = _PROVIDER_PAYLOAD_ERROR
            raise HTTPException(status_code=422, detail=detail) from None


def _egress_categories(mode: ProviderMode) -> list[str]:
    return list(_EGRESS_CATEGORIES.get(mode, ()))


def _egress_for_config(config: dict[str, str]) -> list[str]:
    """Return egress categories for a provider config (local = no egress)."""
    if config.get("provider") == "local":
        return []
    return _egress_categories(config.get("mode", "local_only"))  # type: ignore[arg-type]


def _metric_quality(
    snapshot: DatasetSnapshot,
) -> tuple[dict[str, str], dict[str, dict[str, str]]]:
    """Read availability and local trend dates from the same dataset snapshot."""
    if snapshot.dataset is None:
        return dict.fromkeys(METRIC_CATALOG, "unavailable"), {}
    conn = snapshot.connection
    try:
        facts = resolve_global_capabilities(
            conn, snapshot.dataset.id, table_has_column(conn, "records", "text_value")
        )
    except duckdb.Error:
        return dict.fromkeys(METRIC_CATALOG, "unavailable"), {}
    states: dict[str, str] = {}
    for metric_id, definition in METRIC_CATALOG.items():
        if definition.availability_source == "records":
            values = [
                facts.record_health[k] for k in definition.apple_types if k in facts.record_health
            ]
            kind = "text" if definition.value_kind == "category" else "numeric"
            if any(value[kind] > 0 for value in values):
                states[metric_id] = "available"
            else:
                states[metric_id] = "malformed" if values else "out_of_range"
        else:
            source = definition.availability_source
            if facts.usable_counts[source] > 0:
                states[metric_id] = "available"
            else:
                states[metric_id] = "malformed" if facts.counts[source] else "out_of_range"
    return states, facts.metric_coverage


def _safe_local_endpoint(url: str) -> str:
    """Never echo a rejected URL from a legacy setting or environment override."""
    return url if is_loopback_url(url) else ""


def _active_groq_missing_api_key(config: Mapping[str, str]) -> bool:
    """Return True iff the active saved config enables remote Groq calls without a usable key."""
    if config.get("provider") != "groq":
        return False
    if config.get("mode") not in ("remote_planning", "remote_planning_and_narration"):
        return False
    base_url = safe_hosted_url(config.get("base_url", ""))
    if not base_url:
        return False
    return hosted_missing_api_key(base_url)


def _public_provider_fields(config: dict[str, str]) -> dict[str, object]:
    """Return provider fields for API responses with invalid endpoints masked."""
    provider = config.get("provider", "local")
    base_url = config.get("base_url", "")
    fields: dict[str, object] = {
        "provider": provider,
        "mode": config.get("mode", "local_only"),
        "model": config.get("model"),
        "base_url": (
            _safe_local_endpoint(base_url) if provider == "local" else safe_hosted_url(base_url)
        ),
        "groq_model": config.get("groq_model"),
        "groq_base_url": safe_hosted_url(config.get("groq_base_url", "")),
        "litert_model": config.get("litert_model"),
        "litert_base_url": _safe_local_endpoint(config.get("litert_base_url", "")),
        "egress_categories": _egress_for_config(config),
    }
    if _active_groq_missing_api_key(config):
        fields["hosted_api_key_missing"] = True
    return fields


def _local_readiness(config: dict[str, str]) -> dict[str, object]:
    """Project the same bounded, local-only readiness for both Settings endpoints."""
    from app.llm.litert import health, status

    # Chat uses the effective saved fields, including environment defaults.
    base_url = _safe_local_endpoint(config.get("base_url", ""))
    model = config.get("model", "")
    local_status: dict[str, object] = {"running": False, "ownership": "none"}
    local_health: dict[str, object] = {
        "ok": False,
        "endpoint_reachable": False,
        "model_available": False,
    }
    if not base_url:
        local_health["error"] = LOOPBACK_URL_ERROR
    else:
        try:
            raw_status = status(base_url=base_url, model=model)
            # Keep compatible keys without returning private filesystem paths.
            local_status.update(
                {
                    key: raw_status[key]
                    for key in (
                        "running",
                        "ownership",
                        "pid",
                        "binary_available",
                    )
                    if key in raw_status
                }
            )
            raw_health = health(timeout_seconds=1.0, base_url=base_url, model=model)
            local_health.update(
                {
                    key: raw_health[key]
                    for key in (
                        "ok",
                        "endpoint_reachable",
                        "model_available",
                        "latency_ms",
                        "status_code",
                    )
                    if key in raw_health
                }
            )
            if not local_health["ok"]:
                local_health["error"] = (
                    "Selected model is unavailable"
                    if local_health["endpoint_reachable"]
                    else "Local endpoint is unavailable; check the server and retry"
                )
        except Exception:
            local_health["error"] = "Local readiness could not be checked; retry"
    local_status.update(
        {
            "base_url": base_url,
            "model": model,
            "endpoint_reachable": bool(local_health["endpoint_reachable"]),
            "model_available": bool(local_health["model_available"]),
            "available": bool(local_health["ok"]),
        }
    )
    if local_health["endpoint_reachable"] and not local_status.get("running"):
        local_status["ownership"] = "external"
    return {
        "provider": "local",
        "model": model,
        "base_url": base_url,
        "status": local_status,
        "health": local_health,
    }


def _build_settings_payload(
    repo: AppStateRepository, diagnostics: DiagnosticsRepository
) -> dict[str, object]:
    """Return introspective settings and storage state; no health values."""
    with dataset_snapshot() as snapshot:
        return _settings_for_snapshot(repo, diagnostics, snapshot)


def _settings_for_snapshot(
    repo: AppStateRepository,
    diagnostics: DiagnosticsRepository,
    snapshot: DatasetSnapshot,
) -> dict[str, object]:
    """Read every health-related Settings field from the same leased tuple."""
    active = snapshot.dataset
    config = repo.get_provider_config()
    local = _local_readiness(config) if config.get("provider") == "local" else None
    litert_status = local["status"] if local else {}
    litert_health = local["health"] if local else None
    storage_path = repo.path
    app_state_bytes = storage_path.stat().st_size if storage_path.exists() else 0
    cache = repo.cache_usage()
    metric_states, _ = _metric_quality(snapshot)
    return {
        "dataset": active.public_dict() if active else None,
        "provider": {
            **_public_provider_fields(config),
            "litert_status": litert_status,
            "litert_health": litert_health,
        },
        "storage": {
            "app_state_bytes": app_state_bytes,
            "health_db_bytes": snapshot.database_path.stat().st_size
            if snapshot.database_path
            else None,
            "cache": cache,
            "conversations": repo.count_conversations(),
            "saved_views": repo.saved_view_count(),
            "diagnostics_events": diagnostics.count(),
        },
        "quality": {
            "active": active is not None,
            "parser_version": active.parser_version if active else None,
            "schema_version": active.schema_version if active else None,
            "coverage_start": active.coverage_start if active else None,
            "coverage_end": active.coverage_end if active else None,
            "warnings": list(active.warnings) if active else [],
            "metric_states": metric_states,
            "vocabulary": ["available", "unavailable", "out_of_range", "unsupported", "malformed"],
        },
    }


def _chat_provider_fields(config: Mapping[str, str]) -> dict[str, object]:
    """Return minimal chat-startup provider fields without leaking endpoints."""
    provider = config["provider"]
    fields: dict[str, object] = {"provider": provider, "mode": config["mode"]}
    if provider == "groq" and not safe_hosted_url(config.get("base_url", "")):
        fields["hosted_endpoint_blocked"] = True
    return fields


def _build_chat_settings(repo: AppStateRepository) -> dict[str, object]:
    """Only the first-screen facts, without any model probes or storage inventory."""
    config = repo.get_provider_config()
    with dataset_snapshot() as snapshot:
        active = snapshot.dataset
        metric_states, metric_coverage = _metric_quality(snapshot)
        return {
            "dataset": (
                {
                    "id": active.id,
                    "coverage_start": active.coverage_start,
                    "coverage_end": active.coverage_end,
                    "counts": {"workouts": active.counts.get("workouts", 0)},
                }
                if active
                else None
            ),
            "provider": _chat_provider_fields(config),
            "quality": {
                "metric_states": metric_states,
                "metric_coverage": {
                    key: span
                    for key, span in metric_coverage.items()
                    if metric_states[key] == "available"
                },
            },
        }


@router.get("/settings")
async def get_settings(
    view: Literal["full", "chat"] = "full",
    repo: AppStateRepository = Depends(get_app_state_repository),
    diagnostics: DiagnosticsRepository = Depends(get_diagnostics_repository),
) -> dict[str, object]:
    """Return settings or the lightweight chat projection, off the event loop."""
    try:
        if view == "chat":
            return await asyncio.to_thread(_build_chat_settings, repo)
        return await asyncio.to_thread(_build_settings_payload, repo, diagnostics)
    except (DatasetBusyError, DatasetRecoveryError) as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@db_worker_endpoint(router.put("/settings/provider"))
def update_provider(
    payload: ProviderUpdateRequest, repo: AppStateRepository = Depends(get_app_state_repository)
) -> dict[str, object]:
    """Persist a provider selection; takes effect on the next chat request.

    The chosen provider is stored in the app-state DB so it survives process
    restarts. Env vars remain the first-run default when no persisted row
    exists. Switching is live — no restart is required; the next chat request
    reads the persisted config and uses the matching gateway/client.
    """
    updates: dict[str, object] = {"provider": payload.provider}
    if payload.mode is not None:
        updates["mode"] = payload.mode
    if payload.model is not None:
        updates["model"] = payload.model.strip()
    if payload.base_url is not None:
        if payload.provider == "local":
            base_url = payload.base_url.strip()
            if base_url and not is_loopback_url(base_url):
                raise HTTPException(status_code=422, detail=LOOPBACK_URL_ERROR)
            updates["base_url"] = base_url
        else:
            updates["base_url"] = payload.base_url
    if payload.groq_model is not None:
        updates["groq_model"] = payload.groq_model.strip()
    if payload.groq_base_url is not None:
        updates["groq_base_url"] = payload.groq_base_url
    if payload.litert_model is not None:
        updates["litert_model"] = payload.litert_model.strip()
    if payload.litert_base_url is not None:
        litert_base_url = payload.litert_base_url.strip()
        if litert_base_url and not is_loopback_url(litert_base_url):
            raise HTTPException(status_code=422, detail=LOOPBACK_URL_ERROR)
        updates["litert_base_url"] = litert_base_url
    try:
        with _PROVIDER_CONFIG_WRITE_LOCK:
            config = repo.set_provider_config(updates)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    try:
        from app.llm.provider_gateway import get_gateway_for_config

        get_gateway_for_config(config)
    except Exception:
        logger.debug("update_provider: gateway warmup failed", exc_info=True)
    return _public_provider_fields(config)


@router.get("/settings/llm/health")
def llm_health(
    repo: AppStateRepository = Depends(get_app_state_repository),
) -> dict[str, object]:
    """Return the health of the currently selected LLM provider.

    For the local provider this probes ``GET {base_url}/models``; for Groq
    it reports the configured model/base_url without a network probe so the
    endpoint itself never triggers external egress.
    """
    config = repo.get_provider_config()
    if config.get("provider") == "local":
        return _local_readiness(config)
    base_url = safe_hosted_url(config.get("base_url", ""))
    missing_api_key = _active_groq_missing_api_key(config)
    payload: dict[str, object] = {
        "provider": "groq",
        "model": config.get("model") or config.get("groq_model"),
        "base_url": base_url,
        "mode": config.get("mode"),
        "egress_categories": _egress_for_config(config),
        "ok": bool(base_url) and not missing_api_key,
    }
    if not base_url:
        payload["error"] = HOSTED_URL_ERROR
    elif missing_api_key:
        payload["error"] = GROQ_API_KEY_ERROR
    return payload


@router.post("/settings/llm/start")
async def llm_start(
    repo: AppStateRepository = Depends(get_app_state_repository),
) -> dict[str, object]:
    """Start the local LiteRT server (pid-owned, detached)."""
    config = await asyncio.to_thread(repo.get_provider_config)
    target_base_url, target_model = local_target(config)
    if not is_loopback_url(target_base_url):
        raise HTTPException(status_code=422, detail=LOOPBACK_URL_ERROR)
    try:
        from app.llm.litert import start as litert_start
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"LiteRT not available: {exc}") from exc
    result = await asyncio.to_thread(
        litert_start,
        base_url=target_base_url,
        model=target_model,
    )
    if result.get("error") and not result.get("running"):
        raise HTTPException(status_code=500, detail=str(result.get("error")))
    return result


@router.post("/settings/llm/stop")
async def llm_stop() -> dict[str, object]:
    """Stop the locally owned LiteRT server (only the pid we spawned)."""
    try:
        from app.llm.litert import stop as litert_stop
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"LiteRT not available: {exc}") from exc
    return await asyncio.to_thread(litert_stop)


@router.delete("/settings/cache")
async def clear_response_cache(
    payload: ScopedClearRequest, repo: AppStateRepository = Depends(get_app_state_repository)
) -> dict[str, object]:
    """Delete the local response cache (history, views, health remain)."""
    if payload.scope != "cache":
        raise HTTPException(status_code=422, detail="Scope mismatch for cache clear.")
    deleted = await run_db_worker(repo.clear_cache)
    return {"cleared": deleted, "scope": "cache"}


@router.delete("/settings/history")
async def delete_conversation_history(
    payload: ScopedClearRequest, repo: AppStateRepository = Depends(get_app_state_repository)
) -> dict[str, object]:
    """Delete all local conversation history (cache and health remain)."""
    if payload.scope != "history":
        raise HTTPException(status_code=422, detail="Scope mismatch for history clear.")
    deleted = await run_db_worker(repo.delete_all_conversations)
    return {"deleted": deleted, "scope": "history"}


@router.delete("/settings/diagnostics")
async def clear_diagnostics_events(
    payload: ScopedClearRequest,
    diagnostics: DiagnosticsRepository = Depends(get_diagnostics_repository),
) -> dict[str, object]:
    """Clear local diagnostics events only (cache, history, health remain)."""
    if payload.scope != "diagnostics":
        raise HTTPException(status_code=422, detail="Scope mismatch for diagnostics clear.")
    deleted = await run_db_worker(diagnostics.clear)
    return {"cleared": deleted, "scope": "diagnostics"}


@router.delete("/settings/health")
async def delete_imported_health_data(
    payload: ScopedClearRequest, repo: AppStateRepository = Depends(get_app_state_repository)
) -> dict[str, object]:
    """Delete the imported health database and deactivate the active dataset.

    Explicit health scope plus confirmation only; nothing else is touched.
    """
    if payload.scope != "health":
        raise HTTPException(status_code=422, detail="Scope mismatch for health clear.")
    try:
        deleted = await asyncio.to_thread(_delete_health_and_deactivate, repo)
    except (RuntimeError, OSError) as exc:
        message = (
            str(exc)
            if isinstance(exc, (DatasetBusyError, DatasetRecoveryError))
            else ("Health data could not be removed. Retry health deletion.")
        )
        raise HTTPException(status_code=409, detail=message) from exc
    return {"deleted": deleted, "scope": "health"}


def _delete_health_and_deactivate(repo: AppStateRepository) -> int:
    """Remove the health database and clear the manifest that describes it.

    Deletion and deactivation are one step so the status endpoint can never
    advertise an active dataset whose data is gone: the manifest is cleared
    whenever no health database remains, including when the file was already
    absent. Filesystem failures are normalized to a runtime error the endpoint
    reports as a conflict rather than an internal failure.
    """
    try:
        return delete_health_database(repo)
    finally:
        # Clear even on conflict or caller cancellation: deactivation can precede
        # a cleanup/busy error, and a still-live dataset harmlessly rewarms.
        clear_dashboard_cache()
