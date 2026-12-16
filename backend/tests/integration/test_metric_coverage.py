"""Regression tests for per-metric SGT coverage bounds and capabilities cache."""

from __future__ import annotations

from datetime import date, timedelta
from unittest.mock import Mock

import duckdb
import pytest

from app.analytics.metric_catalog import METRIC_CATALOG
from app.db.dashboard_cache import resolve_global_capabilities
from app.db.queries import get_global_capabilities, get_sleep_trend, get_trend
from app.db.schema import SQL_CREATE_TABLES
from tests.unit.test_dashboard_legacy_schema import _legacy_conn

APPLE_TYPE = {key: m.apple_types[0] for key, m in METRIC_CATALOG.items() if m.apple_types}


@pytest.fixture
def db():
    with duckdb.connect(":memory:") as conn:
        # Exercise missing source names and timestamps in older imports.
        conn.execute(SQL_CREATE_TABLES.replace("NOT NULL", ""))
        yield conn


def _put(conn, numeric=(), sleep=(), start_id: int = 1) -> None:
    rows = [
        (APPLE_TYPE[key], "Watch", unit, stamp, stamp, value, None)
        for key, stamp, value, unit in numeric
    ] + [
        (APPLE_TYPE["sleep"], source, None, start, end, None, label)
        for start, end, label, source in sleep
    ]
    conn.executemany(
        "INSERT INTO records "
        "(id, type, source_name, unit, start_date, end_date, value, text_value) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        [(i, *row) for i, row in enumerate(rows, start_id)],
    )


def _daily_trend(conn, key, start, end):
    if key == "sleep":
        return get_sleep_trend(conn, start, end, "day").series
    return get_trend(conn, APPLE_TYPE[key], "day", start, end).series


def test_independent_ranges_match_first_and_last_populated_local_days(db) -> None:
    _put(
        db,
        [
            ("steps", "2026-01-08 04:00:00", 50.0, "other"),
            ("steps", "2026-01-09 15:59:59.999999", 0.0, "other"),
            ("steps", "2026-01-09 15:59:59.999999", 0.0, "count"),
            ("steps", "2026-01-11 16:00:00.000000", 250.0, None),
            ("resting_hr", "2026-02-04 16:00:00.000000", 0.0, None),
            ("resting_hr", "2026-02-07 15:59:59.999999", 52.0, "count/min"),
            ("hrv", "2026-03-14 16:00:00.000001", 0.0, "ms"),
            ("active_energy", "2026-04-01 15:59:59.999999", 1000.0, "cal"),
            ("active_energy", "2026-04-02 01:00:00", 0.0, "kcal"),
            ("active_energy", "2026-04-03 01:00:00", 12.0, "Kilojoules"),
            ("active_energy", "2026-04-03 16:00:00.000000", 50.0, "Kilocalories"),
            ("distance", "2025-12-01 00:00:00", 5.0, "km"),
        ],
        [
            ("2026-05-09 15:30:00", "2026-05-09 23:00:00", "InBed", "Watch"),
            ("2026-05-10 01:00:00", "2026-05-10 01:15:00", "Awake", "Watch"),
            ("2026-05-11 16:00:00.000000", "2026-05-11 16:00:00.000000", "AsleepCore", "Watch"),
        ],
    )
    expected = {
        "steps": {"start": "2026-01-09", "end": "2026-01-12"},
        "resting_hr": {"start": "2026-02-05", "end": "2026-02-07"},
        "hrv": {"start": "2026-03-15", "end": "2026-03-15"},
        "active_energy": {"start": "2026-04-01", "end": "2026-04-04"},
        "sleep": {"start": "2026-05-09", "end": "2026-05-12"},
    }
    caps = get_global_capabilities(db, True)
    assert caps.metric_coverage == expected
    assert caps.record_health[APPLE_TYPE["steps"]] == {"rows": 4, "numeric": 2, "text": 0}
    for key, bounds in expected.items():
        start = date.fromisoformat(bounds["start"]) - timedelta(days=2)
        end = date.fromisoformat(bounds["end"]) + timedelta(days=2)
        days = [p.bucket for p in _daily_trend(db, key, start, end) if p.value is not None]
        assert [days[0], days[-1]] == [bounds["start"], bounds["end"]], key


def test_unusable_rows_never_supply_or_extend_coverage(db) -> None:
    assert get_global_capabilities(db, True).metric_coverage == {}
    invalid_dates = (None, "-infinity", "infinity", "0001-01-01", "9999-12-30 16:00", "10000-01-01")
    _put(
        db,
        [
            *[("steps", "2025-11-01", v, "count") for v in ("NaN", "inf", "-inf", None)],
            *[("steps", ts, 10.0, "count") for ts in invalid_dates],
            *[("active_energy", "2026-11-01", 50, unit) for unit in ("junk", "", None)],
            ("active_energy", "2025-11-01", 1e308, "kcal"),
        ],
        [
            ("2025-11-05 15:00", "2025-11-05 23:00", "Asleep", "AutoSleep"),
            ("2026-11-05 15:00", "2026-11-05 23:00", "AsleepCore", None),
            ("2025-11-06 10:00", "2025-11-06 09:00", "AsleepCore", "Watch"),
            ("-infinity", "2025-11-07", "Awake", "Watch"),
            ("2026-11-07", "infinity", "Awake", "Watch"),
            (None, "2026-11-08", "Awake", "Watch"),
            ("2026-11-09", None, "Awake", "Watch"),
        ],
    )
    assert get_global_capabilities(db, True).metric_coverage == {}
    _put(db, [("steps", "2026-06-01", 0, "count")], start_id=100)
    assert get_global_capabilities(db, True).metric_coverage == {
        "steps": {"start": "2026-06-01", "end": "2026-06-01"}
    }


def test_malformed_rows_do_not_erase_valid_values_in_the_same_bucket(db) -> None:
    day = date(2025, 12, 15)
    _put(
        db,
        [
            ("steps", day, 17, "count"),
            ("steps", day, "NaN", "count"),
            ("hrv", day, 42, "ms"),
            ("hrv", day, "-inf", "ms"),
            ("resting_hr", day, 0, "count/min"),
            ("resting_hr", day, "inf", "count/min"),
            ("active_energy", day, 92, "kJ"),
            ("active_energy", day, 1e308, "kcal"),
        ],
        [
            ("2025-12-15 01:00", "2025-12-15 01:30", "InBed", "Watch"),
            ("2025-12-15 05:00", "2025-12-15 03:00", "Awake", "Watch"),
            ("2025-12-15 06:00", "9999-12-31 16:00", "Awake", "Watch"),
        ],
    )
    expected = {"steps": 17, "hrv": 42, "resting_hr": 0, "active_energy": 92, "sleep": 0.5}
    assert get_global_capabilities(db, True).metric_coverage == {
        key: {"start": day.isoformat(), "end": day.isoformat()} for key in expected
    }
    for key, value in expected.items():
        assert _daily_trend(db, key, day, day)[0].value == value, key


def test_legacy_schema_without_text_values_only_reports_numeric_bounds() -> None:
    with _legacy_conn() as legacy:
        caps = get_global_capabilities(legacy, text_values_available=False)
        assert caps.metric_coverage == {"steps": {"start": "2026-06-01", "end": "2026-06-01"}}
        assert caps.record_health[APPLE_TYPE["sleep"]]["text"] == 0


def test_one_records_scan_then_isolated_cache_hits_without_sql(db) -> None:
    _put(db, [("steps", "2026-06-01", 1000, "count")])
    spy = Mock(wraps=db)
    facts = resolve_global_capabilities(spy, "sample", True)
    assert spy.execute.call_count == 3
    statements = [call.args[0].lower() for call in spy.execute.call_args_list]
    assert sum(sql.count("from records") for sql in statements) == 1
    spy.reset_mock()
    # Exercise both the original result and the copy returned by a warm hit.
    for _ in range(2):
        facts.metric_coverage["steps"]["start"] = "1900-01-01"
        facts.metric_coverage["extra"] = {}
        facts = resolve_global_capabilities(spy, "sample", True)
        assert facts.metric_coverage == {"steps": {"start": "2026-06-01", "end": "2026-06-01"}}
    spy.execute.assert_not_called()
