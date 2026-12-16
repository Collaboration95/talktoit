"""Unit tests for the local diagnostics store and its privacy boundary."""

from __future__ import annotations

import json
import sqlite3

import pytest

from app.state.diagnostics import (
    FORBIDDEN_CONTENT_TOKENS,
    FORBIDDEN_META_KEYS,
    DiagnosticsRepository,
    safe_record,
    timed_record,
)


def _repo(tmp_path) -> DiagnosticsRepository:
    repo = DiagnosticsRepository(tmp_path / "diag.sqlite")
    repo.clear()
    return repo


def _section(value: object, key: str) -> dict[str, object]:
    """Narrow one nested section of ``aggregate()``, whose values are typed ``object``."""
    assert isinstance(value, dict)
    section: object = value[key]
    assert isinstance(section, dict)
    return section


def test_default_records_reuse_one_repository_per_state_path(tmp_path, monkeypatch) -> None:
    """Best-effort records must not build (and re-migrate) a repository per event."""
    import app.state.diagnostics as diagnostics_module

    state_path = tmp_path / "state.sqlite"
    monkeypatch.setenv("TTI_APP_STATE_PATH", str(state_path))
    diagnostics_module._DEFAULT_REPOSITORIES.pop(state_path, None)

    repository = diagnostics_module.shared_repository()
    safe_record(None, "panel", "panel:summary")
    safe_record(None, "panel", "panel:workouts")

    # The default path resolves to the same instance, and every record landed in it.
    assert diagnostics_module.shared_repository() is repository
    assert repository.count("panel") == 2


# ---------------------------------------------------------------------------
# Recording, listing, and clearing
# ---------------------------------------------------------------------------


def test_record_recent_and_clear(tmp_path) -> None:
    repo = _repo(tmp_path)
    event_id = repo.record(
        "panel",
        "panel:summary",
        duration_ms=12.5,
        status="success",
        meta={"panel_name": "summary", "state": "success"},
        counts={"rows": 7},
    )
    assert event_id.startswith("de_")

    events = repo.recent()
    assert len(events) == 1
    event = events[0]
    assert event.category == "panel"
    assert event.name == "panel:summary"
    assert event.duration_ms == pytest.approx(12.5)
    assert event.meta == {"panel_name": "summary", "state": "success"}
    assert event.counts == {"rows": 7}

    assert repo.count() == 1
    assert repo.clear() == 1
    assert repo.count() == 0


def test_recent_filters_by_category_and_orders_newest_first(tmp_path) -> None:
    repo = _repo(tmp_path)
    repo.record("query", "get_trend", meta={"query_name": "get_trend", "state": "ok"})
    repo.record("chat", "chat_request", meta={"plan_mode": "local", "cache_outcome": "local"})
    repo.record("query", "get_comparison", meta={"query_name": "get_comparison", "state": "ok"})

    only_query = repo.recent(category="query")
    assert [event.name for event in only_query] == ["get_comparison", "get_trend"]

    limited = repo.recent(limit=1)
    assert len(limited) == 1
    assert limited[0].name == "get_comparison"


def test_count_by_category(tmp_path) -> None:
    repo = _repo(tmp_path)
    repo.record("app", "startup", meta={"app_version": "0.1.0"})
    repo.record("app", "startup", meta={"app_version": "0.1.0"})
    repo.record("panel", "panel:steps", meta={"panel_name": "steps", "state": "empty"})
    assert repo.count("app") == 2
    assert repo.count("panel") == 1
    assert repo.count() == 3
    assert repo.clear() == 3


# ---------------------------------------------------------------------------
# Privacy boundary: metadata is allowlisted per category
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "category",
    ["import", "query", "chat", "planner", "narrator", "panel", "app", "benchmark"],
)
def test_allowed_meta_keys_are_accepted(category: str) -> None:
    allowed_by_category = {
        "import": {"parser_mode": "v2", "worker_count": "4", "schema_version": "1"},
        "query": {"query_name": "get_trend", "state": "ok", "cache_outcome": "uncached"},
        "chat": {"plan_mode": "local", "cache_outcome": "deterministic_local"},
        "planner": {"mode": "local", "model": "local", "error_class": ""},
        "narrator": {"mode": "local", "model": "local", "error_class": ""},
        "panel": {"panel_name": "steps", "state": "success"},
        "app": {"app_version": "0.1.0", "duckdb_version": "1.2", "schema_version": "1"},
        "benchmark": {"benchmark_name": "query", "baseline_ms": "5", "threshold_ms": "20"},
    }
    from app.state.diagnostics import _validate_event

    _validate_event(category, "name", "ok", allowed_by_category[category])


def test_forbidden_meta_keys_are_rejected(tmp_path) -> None:
    repo = _repo(tmp_path)
    for key in list(FORBIDDEN_META_KEYS):
        with pytest.raises(ValueError):
            repo.record(
                "chat",
                "chat_request",
                meta={key: "anything"},  # must be rejected before it is stored
            )


def test_unknown_category_and_bad_fields_are_rejected(tmp_path) -> None:
    repo = _repo(tmp_path)
    with pytest.raises(ValueError):
        repo.record("unknown_category", "x")
    with pytest.raises(ValueError):
        repo.record("chat", "")
    with pytest.raises(ValueError):
        repo.record("chat", "x" * 121)
    with pytest.raises(ValueError):
        repo.record("chat", "x", status="")
    with pytest.raises(ValueError):
        repo.record("chat", "x", meta={"question": "hi"})


# ---------------------------------------------------------------------------
# Aggregation
# ---------------------------------------------------------------------------


def test_aggregate_reports_latency_and_cache_rate(tmp_path) -> None:
    repo = _repo(tmp_path)
    repo.record(
        "chat",
        "run",
        duration_ms=100,
        meta={"plan_mode": "cached", "cache_outcome": "cached"},
        counts={"cache_hits": 1, "cache_misses": 0},
    )
    for _ in range(3):
        repo.record(
            "chat",
            "run",
            duration_ms=200,
            meta={"plan_mode": "local", "cache_outcome": "deterministic_local"},
            counts={"cache_hits": 0, "cache_misses": 1},
        )
    repo.record(
        "panel",
        "steps",
        status="empty",
        duration_ms=50,
        meta={"panel_name": "steps", "state": "empty"},
    )

    agg = repo.aggregate()
    assert agg["total_events"] == 5
    assert agg["cache"] == {"hits": 1, "misses": 3, "hit_rate": 0.25}
    assert agg["cache_outcomes"] == {"cached": 1, "deterministic_local": 3}
    chat_bucket = _section(agg["by_category"], "chat")
    assert chat_bucket["count"] == 4
    assert chat_bucket["mean_duration_ms"] == pytest.approx(175.0)
    assert chat_bucket["p95_duration_ms"] == pytest.approx(200.0)
    assert agg["status_counts"] == {"ok": 4, "empty": 1}


def test_aggregate_empty_has_no_missing_keys(tmp_path) -> None:
    agg = _repo(tmp_path).aggregate()
    assert agg["total_events"] == 0
    assert _section(agg, "cache")["hit_rate"] is None
    assert agg["by_category"] == {}


def test_aggregate_matches_manual_computation(tmp_path) -> None:
    """The SQL aggregation returns the same result as a manual fold over rows."""
    repo = _repo(tmp_path)
    recorded: list[str] = []
    for i in range(6):
        recorded.append(
            repo.record(
                "query",
                "get_trend",
                duration_ms=10.0 * (i % 3),
                meta={"query_name": "get_trend", "state": "ok", "cache_outcome": "uncached"},
            )
        )
    recorded.append(
        repo.record("chat", "run", meta={"plan_mode": "local", "cache_outcome": "local"})
    )

    agg = repo.aggregate()

    assert agg["total_events"] == len(recorded)
    # Durations across the 6 query events: [0, 10, 20, 0, 10, 20] -> mean 10, p95 20.
    query = _section(agg["by_category"], "query")
    chat = _section(agg["by_category"], "chat")
    assert query["count"] == 6
    assert query["mean_duration_ms"] == pytest.approx(10.0)
    assert query["p95_duration_ms"] == pytest.approx(20.0)
    assert chat["count"] == 1
    assert chat["mean_duration_ms"] is None
    assert chat["p95_duration_ms"] is None
    assert agg["status_counts"] == {"ok": 7}


@pytest.mark.parametrize(
    ("count", "expected_p95"),
    [(0, None), (1, 1.0), (2, 2.0), (3, 3.0), (19, 19.0), (20, 19.0), (21, 20.0), (100, 95.0)],
)
def test_aggregate_p95_uses_nearest_rank_matrix(
    tmp_path, count: int, expected_p95: float | None
) -> None:
    repo = _repo(tmp_path)
    with repo.buffer() as buf:
        if count == 0:
            buf.record("chat", "chat_request", duration_ms=None)
        for value in range(count, 0, -1):
            buf.record("chat", "chat_request", duration_ms=float(value))

    assert _section(repo.aggregate()["by_category"], "chat")["p95_duration_ms"] == expected_p95


def test_aggregate_p95_handles_categories_ties_zero_missing_below_mean_and_overflow(
    tmp_path,
) -> None:
    repo = _repo(tmp_path)
    with repo.buffer() as buf:
        for category, durations in {
            "chat": [8.1, 2.7],
            "query": [15.0, 0.0, 15.0, None, 5.0],
            "app": [None, None],
            "panel": [1000.0, *([0.0] * 19)],
            "import": [1e308, 1e308],
        }.items():
            for duration in durations:
                buf.record(category, "op", duration_ms=duration)

    agg = repo.aggregate()
    assert agg["by_category"] == {
        "chat": {"count": 2, "mean_duration_ms": 5.4, "p95_duration_ms": 8.1},
        "query": {"count": 5, "mean_duration_ms": 8.75, "p95_duration_ms": 15.0},
        "app": {"count": 2, "mean_duration_ms": None, "p95_duration_ms": None},
        "panel": {"count": 20, "mean_duration_ms": 50.0, "p95_duration_ms": 0.0},
        "import": {"count": 2, "mean_duration_ms": 1e308, "p95_duration_ms": 1e308},
    }
    json.dumps(agg, allow_nan=False)


def test_aggregate_p95_reflects_pruned_retention(tmp_path) -> None:
    repo = DiagnosticsRepository(tmp_path / "diag.sqlite", max_events=2)
    for duration in (100.0, 8.1, 2.7):
        repo.record("chat", "chat_request", duration_ms=duration)

    assert _section(repo.aggregate()["by_category"], "chat") == {
        "count": 2,
        "mean_duration_ms": 5.4,
        "p95_duration_ms": 8.1,
    }


def test_invalid_durations_normalized_and_insert_many_preserves_valid_precision(tmp_path) -> None:
    repo = _repo(tmp_path)
    repo.record("chat", "chat_request", duration_ms=8.1)
    for bad in (-1.0, float("nan"), float("inf"), float("-inf"), True, "secret-bad"):
        repo.record("chat", "chat_request", duration_ms=bad)  # type: ignore[arg-type]
    with pytest.raises(ValueError):
        repo.record("chat", "chat_request", duration_ms=-1.0, meta={"question": "private"})

    with repo.buffer() as buf:
        buf.record("chat", "chat_request", duration_ms=2.7)
        for bad in (-5.0, float("inf"), False, "buf-bad"):
            buf.record("chat", "chat_request", duration_ms=bad)  # type: ignore[arg-type]

    repo.insert_many(
        [
            {
                "id": event_id,
                "category": category,
                "name": "op",
                "status": "ok",
                "duration_ms": duration,
                "counts_json": "{}",
                "meta_json": "{}",
                "created_at": "2026-08-05T00:00:00+00:00",
            }
            for event_id, category, duration in (
                ("de_batch_precise", "query", 1.2346),
                ("de_batch_inf", "chat", float("inf")),
                ("de_batch_neg", "app", -3.5),
            )
        ]
    )

    bad_raw = [
        ("de_raw_text", "corrupt-token"),
        ("de_raw_blob", b"\xff\xfe"),
        ("de_raw_neg", -9.5),
        ("de_raw_inf", float("inf")),
        ("de_raw_ninf", float("-inf")),
    ]
    with sqlite3.connect(repo.path) as conn:
        conn.executemany(
            "INSERT INTO diagnostics_events VALUES "
            "(?, 'chat', 'op', 'ok', ?, '{}', '{}', '2026-08-05T00:00:02+00:00')",
            bad_raw,
        )

    assert repo.aggregate()["by_category"] == {
        "chat": {"count": 18, "mean_duration_ms": 5.4, "p95_duration_ms": 8.1},
        "app": {"count": 1, "mean_duration_ms": None, "p95_duration_ms": None},
        "query": {"count": 1, "mean_duration_ms": 1.235, "p95_duration_ms": 1.235},
    }

    recent = repo.recent(limit=50)
    serialized = json.dumps([event.public_dict() for event in recent], allow_nan=False)
    for leaked in ("corrupt-token", "secret-bad", "buf-bad"):
        assert leaked not in serialized
    by_id = {event.id: event for event in recent}
    assert by_id["de_batch_precise"].duration_ms == 1.2346
    for bad_id in ("de_batch_inf", "de_batch_neg", *(item[0] for item in bad_raw)):
        assert by_id[bad_id].duration_ms is None


# ---------------------------------------------------------------------------
# Retention policy
# ---------------------------------------------------------------------------


def test_retention_evicts_oldest_beyond_cap(tmp_path) -> None:
    repo = DiagnosticsRepository(tmp_path / "diag.sqlite", max_events=5)
    for i in range(14):
        repo.record(
            "panel",
            f"panel:{i}",
            meta={"panel_name": f"panel{i}", "state": "success"},
        )

    assert repo.count() == 5
    # The five newest are kept; recent() orders newest -> oldest.
    names = [event.name for event in repo.recent()]
    assert names == [f"panel:{i}" for i in range(13, 8, -1)]
    # No evicted event remains.
    assert "panel:0" not in names and "panel:1" not in names


def test_retention_never_evicts_within_cap(tmp_path) -> None:
    repo = DiagnosticsRepository(tmp_path / "diag.sqlite", max_events=50)
    for i in range(30):
        repo.record("query", f"q{i}", meta={"query_name": f"q{i}", "state": "ok"})
    assert repo.count() == 30


def test_retention_cap_must_be_positive(tmp_path) -> None:
    with pytest.raises(ValueError):
        DiagnosticsRepository(tmp_path / "diag.sqlite", max_events=0)


# ---------------------------------------------------------------------------


def test_stored_event_json_contains_no_forbidden_content(tmp_path) -> None:
    repo = _repo(tmp_path)
    repo.record(
        "import",
        "ingest",
        duration_ms=1500,
        status="ok",
        meta={"parser_mode": "v2", "schema_version": "1", "worker_count": "8"},
        counts={"records": 1000, "workouts": 4},
    )
    repo.record(
        "query",
        "get_trend",
        duration_ms=3,
        meta={"query_name": "get_trend", "state": "success", "cache_outcome": "uncached"},
    )
    stored = json.dumps([event.public_dict() for event in repo.recent()])
    lowered = stored.casefold()
    for token in FORBIDDEN_CONTENT_TOKENS:
        assert token.casefold() not in lowered, f"leaked content token: {token}"


def test_safe_and_timed_record_never_raise(tmp_path) -> None:
    import time

    repo = _repo(tmp_path)
    safe_record(repo, "chat", "run")  # normal
    timed_record(repo, "panel", "list", time.perf_counter())
    # A bad call must be swallowed, not raised, on the live product path.
    safe_record(repo, "chat", "run", meta={"question": "hi"})
    safe_record(None, "chat", "run")  # default path must not raise
    assert repo.count() == 2
