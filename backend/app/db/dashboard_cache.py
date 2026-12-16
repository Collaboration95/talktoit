"""Dataset-scoped cache for dashboard request context.

A dashboard mount fires one HTTP request per panel, and every panel needs the
same two facts: the data profile (coverage dates, workout types, metrics) and
the active dataset manifest. Both are pure functions of the active dataset, so
recomputing them per panel is pure redundancy (see GH issues #52 and #53).

The cache is keyed by ``DatasetVersion.id``, which ``activate()`` mints fresh
on every import — a new import is therefore a cache miss by construction, and
deactivation (``active is None``) bypasses the cache entirely. Entries are
immutable, so sharing them across request threads is safe; the dict itself is
guarded by a lock and bounded to a handful of recent datasets. The global
(nonscoped) capabilities payload rides in the same invalidation story so the
two caches can never diverge. So does each generation's analytical coverage
span, which dataset snapshots show in place of the manifest's v1 receipt.
"""

from __future__ import annotations

import threading
from collections import OrderedDict
from dataclasses import dataclass, replace
from typing import TYPE_CHECKING

from app.db.connection import connection_dataset
from app.db.data_profile import (
    DataProfile,
    analytic_span,
    get_data_profile,
    has_noncanonical_summary_key,
)
from app.db.queries import CapabilitiesGlobal, get_global_capabilities
from app.state.app_state import AppStateRepository, DatasetVersion

if TYPE_CHECKING:
    import duckdb


@dataclass(frozen=True)
class DashboardContext:
    """Pre-resolved per-request facts shared by all dashboard panels."""

    profile: DataProfile
    active: DatasetVersion | None


_CACHE_MAX_ENTRIES = 4
_cache: OrderedDict[str, DataProfile] = OrderedDict()
_cap_cache: OrderedDict[tuple[str, bool], CapabilitiesGlobal] = OrderedDict()
_SpanKey = tuple[str, str | None, str | None, str | None]
_span_cache: OrderedDict[_SpanKey, tuple[str | None, str | None]] = OrderedDict()
# One lock per dataset so concurrent cold panels collapse to a single profile
# scan instead of each paying for the same expensive query.
_scan_locks: dict[str, threading.Lock] = {}
_SCAN_LOCK_MAX_ENTRIES = 16
_cache_lock = threading.Lock()


def _scan_lock(dataset_id: str) -> threading.Lock:
    """Return the single-flight scan lock for one dataset (bounded, never held)."""
    with _cache_lock:
        lock = _scan_locks.get(dataset_id)
        if lock is None:
            lock = threading.Lock()
            _scan_locks[dataset_id] = lock
            while len(_scan_locks) > _SCAN_LOCK_MAX_ENTRIES:
                for candidate_id, candidate in list(_scan_locks.items()):
                    if candidate_id == dataset_id or candidate.locked():
                        continue
                    _scan_locks.pop(candidate_id, None)
                    break
                else:
                    break
        return lock


def resolve_dashboard_context(
    conn: duckdb.DuckDBPyConnection, repo: AppStateRepository | None = None
) -> DashboardContext:
    """Return the cached context for the active dataset, computing on miss.

    Request-scoped and CLI-safe: takes an explicit connection and repository
    instead of depending on FastAPI request state. A ``None`` repository (or
    the raw ``Depends`` marker seen by direct unit-test callers, which bypass
    FastAPI injection) falls back to the default path.
    """
    repository = repo if isinstance(repo, AppStateRepository) else AppStateRepository()
    active = connection_dataset(conn, repository)
    if active is None:
        return DashboardContext(profile=get_data_profile(conn), active=None)
    with _cache_lock:
        hit = _cache.get(active.id)
        if hit is not None:
            _cache.move_to_end(active.id)
    if hit is not None:
        return DashboardContext(profile=hit, active=active)

    # Cold miss: only the first thread scans; the others wait and reuse it.
    with _scan_lock(active.id):
        with _cache_lock:
            hit = _cache.get(active.id)
            if hit is not None:
                _cache.move_to_end(active.id)
        if hit is None:
            fresh = get_data_profile(conn)
            with _cache_lock:
                _cache[active.id] = fresh
                _cache.move_to_end(active.id)
                while len(_cache) > _CACHE_MAX_ENTRIES:
                    _cache.popitem(last=False)
            hit = fresh
    return DashboardContext(profile=hit, active=active)


def clear_dashboard_cache() -> None:
    """Drop all cached entries (tests and explicit invalidation)."""
    with _cache_lock:
        _cache.clear()
        _cap_cache.clear()
        _span_cache.clear()
        _scan_locks.clear()


def _copy_capabilities_global(value: CapabilitiesGlobal) -> CapabilitiesGlobal:
    """Copy both mapping levels under the lock. All leaves are strings or integers."""
    return CapabilitiesGlobal(
        record_health={kind: counts.copy() for kind, counts in value.record_health.items()},
        counts=value.counts.copy(),
        metric_coverage={key: span.copy() for key, span in value.metric_coverage.items()},
        usable_counts=value.usable_counts.copy(),
    )


def get_cached_capabilities_global(
    dataset_id: str | None, text_values_available: bool
) -> CapabilitiesGlobal | None:
    """Return the cached global capabilities for this dataset+schema, if any."""
    if dataset_id is None:
        return None
    with _cache_lock:
        key = (dataset_id, text_values_available)
        value = _cap_cache.get(key)
        if value is not None:
            _cap_cache.move_to_end(key)
            return _copy_capabilities_global(value)
        return None


def put_cached_capabilities_global(
    dataset_id: str | None, text_values_available: bool, value: CapabilitiesGlobal
) -> None:
    """Store a freshly computed global capabilities payload."""
    if dataset_id is None:
        return
    with _cache_lock:
        _cap_cache[(dataset_id, text_values_available)] = _copy_capabilities_global(value)
        _cap_cache.move_to_end((dataset_id, text_values_available))
        while len(_cap_cache) > _CACHE_MAX_ENTRIES * 2:
            _cap_cache.popitem(last=False)


def resolve_global_capabilities(
    conn: duckdb.DuckDBPyConnection, dataset_id: str | None, text_values_available: bool
) -> CapabilitiesGlobal:
    """Share one availability scan across chat starters, Settings and dashboard views."""
    if dataset_id is None:
        return get_global_capabilities(conn, text_values_available)
    cached = get_cached_capabilities_global(dataset_id, text_values_available)
    if cached is not None:
        return cached
    # Coalesce cold reads without holding the cache lock during a DuckDB query.
    with _scan_lock("capabilities:" + dataset_id):
        cached = get_cached_capabilities_global(dataset_id, text_values_available)
        if cached is None:
            cached = get_global_capabilities(conn, text_values_available)
            put_cached_capabilities_global(dataset_id, text_values_available, cached)
        return cached


def _cached_span(key: _SpanKey) -> tuple[str | None, str | None] | None:
    with _cache_lock:
        span = _span_cache.get(key)
        if span is not None:
            _span_cache.move_to_end(key)
        return span


def analytic_dataset(conn: duckdb.DuckDBPyConnection, dataset: DatasetVersion) -> DatasetVersion:
    """Return a leased generation's dataset showing its analytical coverage.

    The manifest and its SQLite projection keep the v1 receipt dates. The span is
    derived from the leased database once per generation and equals the receipt
    unless a summary key is not an exact day. Its key holds the manifest fields
    that name the generation, so another generation never reuses it.
    """
    key = (dataset.id, dataset.activated_at, dataset.coverage_start, dataset.coverage_end)
    span = _cached_span(key)
    if span is None:
        with _scan_lock("span:" + dataset.id):
            span = _cached_span(key)
            if span is None:
                span = (dataset.coverage_start, dataset.coverage_end)
                if has_noncanonical_summary_key(conn):
                    first, latest = analytic_span(conn)
                    span = (
                        first.isoformat() if first else None,
                        latest.isoformat() if latest else None,
                    )
                with _cache_lock:
                    _span_cache[key] = span
                    _span_cache.move_to_end(key)
                    while len(_span_cache) > _CACHE_MAX_ENTRIES:
                        _span_cache.popitem(last=False)
    if span == (dataset.coverage_start, dataset.coverage_end):
        return dataset
    return replace(dataset, coverage_start=span[0], coverage_end=span[1])
