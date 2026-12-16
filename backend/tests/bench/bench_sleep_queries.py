"""Single-thread synthetic benchmark and parity check for sleep queries.

Run from repo root:
    backend/.venv/bin/python backend/tests/bench/bench_sleep_queries.py
"""

from __future__ import annotations

import argparse
import gc
import hashlib
import json
import math
import os
import platform
import statistics
import sys
import tempfile
import time
from collections.abc import Callable
from datetime import date, timedelta
from functools import partial
from pathlib import Path
from typing import Any

import duckdb

WINDOW_START, WINDOW_END = date(2024, 1, 1), date(2024, 1, 30)
POPULATED_DAYS, BLOCK_ROWS, REPEATS = 29, 8, 5
SIZES = (512, 22_000, 125_000)
DEFAULT_APP_ROOT = Path(__file__).resolve().parents[2]
_ENV_PREFIXES = ("TTI_", "LITERT_", "LLM_", "GROQ_", "OPENAI_")

# 8-row block in one 120s slot on one Asia/Singapore day:
# Core [0,14]+[6,20]=20s, Asleep [14,30] overlaps Core by 6s (30s combined),
# Deep [36,44]+[40,50]=14s, REM [56,66]+[62,72]=16s, Awake [78,90]=12s.
_TREND_SECONDS, _ASLEEP_SECONDS = 72, 60
_STAGE_SECONDS = {"core": 20, "deep": 14, "rem": 16}
_TREND_SCOPE = "30 daily buckets, empty 2024-01-30, values within 1e-12, full JSON digest"
_STAGES_SCOPE = "total_asleep_hours, stages_hours, stage_data_available"

_SEED_SQL = """
INSERT INTO records(id, type, source_name, start_date, end_date, text_value)
SELECT k * 8 + t.id, 'HKCategoryTypeIdentifierSleepAnalysis', 'SyntheticWatch',
    TIMESTAMP '2023-12-31 16:00:00' + (k % 29) * INTERVAL 1 DAY
        + ((k // 29) * 120 + t.s) * INTERVAL 1 SECOND,
    TIMESTAMP '2023-12-31 16:00:00' + (k % 29) * INTERVAL 1 DAY
        + ((k // 29) * 120 + t.e) * INTERVAL 1 SECOND, t.label
FROM range(?) AS b(k)
CROSS JOIN (VALUES
    (1, 0, 14, 'HKCategoryValueSleepAnalysisAsleepCore'),
    (2, 6, 20, 'HKCategoryValueSleepAnalysisAsleepCore'),
    (3, 14, 30, 'HKCategoryValueSleepAnalysisAsleep'),
    (4, 36, 44, 'HKCategoryValueSleepAnalysisAsleepDeep'),
    (5, 40, 50, 'HKCategoryValueSleepAnalysisAsleepDeep'),
    (6, 56, 66, 'HKCategoryValueSleepAnalysisAsleepREM'),
    (7, 62, 72, 'HKCategoryValueSleepAnalysisAsleepREM'),
    (8, 78, 90, 'HKCategoryValueSleepAnalysisAwake')
) AS t(id, s, e, label)
"""


def _load_app(app_root: Path, tmp_dir: Path) -> tuple[Any, ...]:
    root = app_root.resolve()
    for rel in ("app/db/queries.py", "app/api/dashboard.py"):
        if not (root / rel).is_file():
            raise FileNotFoundError(f"missing required app source: {root / rel}")
    if root != DEFAULT_APP_ROOT:
        sys.path[:] = [p for p in sys.path if Path(p or ".").resolve() != DEFAULT_APP_ROOT]
    if sys.path[:1] != [str(root)]:
        sys.path.insert(0, str(root))

    from app.llm import client

    client._env_loaded = True  # type: ignore[reportPrivateUsage]

    from app.api import dashboard
    from app.db import connection, dashboard_cache, queries, schema
    from app.state import app_state

    fingerprints: dict[str, str] = {}
    for rel, mod in (("app/db/queries.py", queries), ("app/api/dashboard.py", dashboard)):
        mod_file = getattr(mod, "__file__", None)
        if mod_file is None or not (mod_path := Path(mod_file).resolve()).is_relative_to(root):
            raise RuntimeError(f"shadowed import for {rel}: {mod_file} outside {root}")
        fingerprints[rel] = hashlib.sha256(mod_path.read_bytes()).hexdigest()

    if not app_state.default_state_path().resolve().is_relative_to(tmp_dir):
        raise RuntimeError("app state path is not isolated")
    if not connection.resolve_db_path().resolve().is_relative_to(tmp_dir):
        raise RuntimeError("database path is not isolated")
    return queries, dashboard, schema, connection, dashboard_cache, app_state, fingerprints


def _verify_trend(actual: Any, records: int) -> str:
    base_blocks, extra_days = divmod(records // BLOCK_ROWS, POPULATED_DAYS)
    total_days = (WINDOW_END - WINDOW_START).days + 1
    if len(actual.series) != total_days:
        raise ValueError(f"trend buckets differ: got {len(actual.series)}, want {total_days}")
    for day, point in enumerate(actual.series):
        bucket = (WINDOW_START + timedelta(days=day)).isoformat()
        if point.bucket != bucket:
            raise ValueError(f"trend bucket mismatch: got {point.bucket!r}, want {bucket!r}")
        if day >= POPULATED_DAYS:
            if point.value is not None:
                raise ValueError(f"trend {bucket}: got {point.value!r}, want None")
            continue
        want = (base_blocks + (day < extra_days)) * _TREND_SECONDS / 3600
        if point.value is None or not math.isclose(point.value, want, rel_tol=1e-12, abs_tol=1e-12):
            raise ValueError(f"trend {bucket}: got {point.value!r}, want {want!r}")
    return hashlib.sha256(actual.model_dump_json().encode("utf-8")).hexdigest()


def _verify_stages(actual: Any, records: int) -> str:
    blocks = records // BLOCK_ROWS
    expected = {
        "total_asleep_hours": round(blocks * _ASLEEP_SECONDS / 3600, 2),
        "stages_hours": {s: round(blocks * sec / 3600, 2) for s, sec in _STAGE_SECONDS.items()},
        "stage_data_available": True,
    }
    measured = {
        "total_asleep_hours": actual.total_asleep_hours,
        "stages_hours": dict(actual.stages_hours),
        "stage_data_available": actual.stage_data_available,
    }
    if measured != expected:
        raise ValueError(f"stages mismatch for {records} records: {measured!r} != {expected!r}")
    canonical = json.dumps(measured, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def _time_case(
    op: str, records: int, scope: str, fn: Callable[[], Any], verify: Callable[[Any, int], str]
) -> dict[str, Any]:
    warm = fn()
    digest = verify(warm, records)
    del warm

    gc.collect()
    samples_ms: list[float] = []
    for _ in range(REPEATS):
        t0 = time.perf_counter_ns()
        result = fn()
        samples_ms.append((time.perf_counter_ns() - t0) / 1e6)
        if verify(result, records) != digest:
            raise ValueError(f"{op} ({records}) changed output during timed run")
        del result

    return {
        "operation": op,
        "records": records,
        "median_ms": round(statistics.median(samples_ms), 3),
        "samples_ms": samples_ms,
        "output_sha256": digest,
        "parity_scope": scope,
    }


def run_benchmark(op: str = "all", app_root: Path | None = None) -> dict[str, Any]:
    ops = ("trend", "stages") if op == "all" else (op,)
    saved = {k: os.environ.pop(k) for k in tuple(os.environ) if k.startswith(_ENV_PREFIXES)}
    with tempfile.TemporaryDirectory(prefix="tti-sleep-bench-") as tmp_name:
        tmp_dir = Path(tmp_name).resolve()
        isolated = {
            "TTI_APP_STATE_PATH": str(tmp_dir / "state.sqlite"),
            "TTI_DB_PATH": str(tmp_dir / "health.duckdb"),
            "TTI_LOCAL_AUTOSTART": "0",
            "TTI_LOCAL_STOP_ON_EXIT": "0",
        }
        os.environ.update(isolated)
        try:
            queries, dashboard, schema, connection, cache, app_state, fingerprints = _load_app(
                app_root or DEFAULT_APP_ROOT, tmp_dir
            )
            repo = app_state.AppStateRepository() if "stages" in ops else None
            if repo is not None:
                repo.migrate()

            results: list[dict[str, Any]] = []
            for size in SIZES:
                with duckdb.connect(":memory:", config={"threads": 1}) as conn:
                    conn.execute(schema.SQL_CREATE_TABLES)
                    conn.execute(_SEED_SQL, [size // BLOCK_ROWS])
                    schema.rebuild_indexes(conn)
                    row = conn.execute("SELECT COUNT(*) FROM records").fetchone()
                    if row is None or int(row[0]) != size:
                        raise ValueError(f"seeded row count mismatch: got {row}, want {size}")

                    if "trend" in ops:
                        fn = partial(queries.get_sleep_trend, conn, WINDOW_START, WINDOW_END, "day")
                        results.append(
                            _time_case("sleep_trend_day", size, _TREND_SCOPE, fn, _verify_trend)
                        )

                    if "stages" in ops:
                        assert repo is not None
                        manifest = repo.activate(
                            source_bytes=f"synthetic-sleep-{size}".encode(),
                            source_size_bytes=size,
                            parser_version="v2",
                            schema_version="1",
                            worker_count=1,
                            coverage_start=WINDOW_START.isoformat(),
                            coverage_end=WINDOW_END.isoformat(),
                            counts={"records": size},
                        )
                        cache.clear_dashboard_cache()
                        with connection.bind_dataset_snapshot(
                            connection.DatasetSnapshot(conn, None, manifest=manifest)
                        ):
                            fn = partial(
                                dashboard.get_sleep_stages, WINDOW_START, WINDOW_END, conn, repo
                            )
                            results.append(
                                _time_case(
                                    "sleep_stages_warm", size, _STAGES_SCOPE, fn, _verify_stages
                                )
                            )
        finally:
            for key in isolated:
                os.environ.pop(key, None)
            os.environ.update(saved)

    env = {
        "python": sys.version.split()[0],
        "duckdb": duckdb.__version__,
        "threads": 1,
        "system": platform.system(),
        "machine": platform.machine(),
    }
    return {"environment": env, "source_sha256": fingerprints, "results": results}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Synthetic single-thread sleep query benchmark.")
    parser.add_argument("--op", choices=("all", "trend", "stages"), default="all")
    parser.add_argument("--app-root", type=Path, default=None)
    args = parser.parse_args(argv)
    print(json.dumps(run_benchmark(op=args.op, app_root=args.app_root), indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
