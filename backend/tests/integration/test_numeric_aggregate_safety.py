"""Real-SQL integration tests for numeric-record aggregate overflow safety."""

from __future__ import annotations

import json
import math
import sys
from collections.abc import Iterator, Sequence
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Any, Literal

import duckdb
import pytest

from app.db.queries import get_comparison, get_trend
from app.db.schema import SQL_CREATE_TABLES
from app.ingest.coordinator import ingest_v2
from app.ingest.parser import ingest as ingest_legacy
from app.models.templates import ComparisonData, ComparisonMetric, TrendChartData

STEPS = "HKQuantityTypeIdentifierStepCount"
RHR = "HKQuantityTypeIdentifierRestingHeartRate"
HRV = "HKQuantityTypeIdentifierHeartRateVariabilitySDNN"
ENERGY = "HKQuantityTypeIdentifierActiveEnergyBurned"
_INS = (
    "INSERT INTO records (id, type, source_name, unit, start_date, end_date, value) "
    "VALUES (?, ?, 'Watch', ?, ?, ?, ?)"
)

type _Reading = tuple[float | None, str | None]
type _Group = tuple[str, date, Sequence[_Reading]]


@pytest.fixture
def db() -> Iterator[duckdb.DuckDBPyConnection]:
    with duckdb.connect(":memory:", config={"threads": 1}) as conn:
        conn.execute(SQL_CREATE_TABLES)
        yield conn


def _put(conn: duckdb.DuckDBPyConnection, *groups: _Group) -> None:
    nid = (conn.execute("SELECT COALESCE(MAX(id), 0) FROM records").fetchone() or (0,))[0] + 1
    params = []
    for kind, day, readings in groups:
        for val, unit in readings:
            ts = datetime(day.year, day.month, day.day, 4) + timedelta(minutes=nid % 600)
            params.append((nid, kind, unit, ts, ts, val))
            nid += 1
    conn.executemany(_INS, params)


def _strict_json(model: TrendChartData | ComparisonData) -> None:
    """Reject NaN/Inf in both Python model dumps (allow_nan=False) and Pydantic wire JSON."""
    raw = model.model_dump(mode="json")
    json.dumps(raw, allow_nan=False)
    parsed: Any = json.loads(
        model.model_dump_json(),
        parse_constant=lambda tok: pytest.fail(f"Non-standard JSON token: {tok!r}"),
    )
    assert parsed == raw


def _trend(
    conn: duckdb.DuckDBPyConnection,
    metric: str,
    granularity: Literal["day", "week", "month"],
    start: date,
    end: date,
    agg: Literal["avg", "sum"] | None = None,
) -> list[float | None]:
    result = get_trend(conn, metric, granularity, start, end, agg)
    _strict_json(result)
    values = [p.value for p in result.series]
    assert all(v is None or math.isfinite(v) for v in values)
    return values


def _compare(
    conn: duckdb.DuckDBPyConnection,
    this_span: tuple[date, date],
    last_span: tuple[date, date],
    metric_ids: Sequence[str],
) -> list[ComparisonMetric]:
    t0, t1 = this_span
    l0, l1 = last_span
    result = get_comparison(conn, t0, t1, l0, l1, "T", "L", metric_ids=metric_ids)
    _strict_json(result)
    for m in result.metrics:
        assert all(v is None or math.isfinite(v) for v in (m.this_value, m.last_value, m.delta))
    return result.metrics


def test_single_day_hrv_and_rhr_averages_recover_when_sum_overflows(
    db: duckdb.DuckDBPyConnection,
) -> None:
    d_uni, d_mix, d_norm = date(2026, 6, 1), date(2026, 6, 2), date(2026, 6, 9)
    _put(
        db,
        # Uniform (2 * 1e308 ms) and nonuniform (1e308 + 1.5e308 -> 1.25e308 ms) overflow sums.
        (HRV, d_uni, [(1e305, "s"), (1e305, "s")]),
        (HRV, d_mix, [(1e305, "s"), (1.5e305, "s")]),
        # Mixed normal day (45 ms + 0.055 s -> 50 ms) forces comparison off constant shortcut.
        (HRV, d_norm, [(45.0, "ms"), (0.055, "s")]),
        (RHR, d_uni, [(1e308, "bpm"), (1e308, "count/min")]),
        (RHR, d_mix, [(1e308, "bpm"), (1.5e308, "bpm")]),
        (RHR, d_norm, [(56.0, "bpm"), (60.0, "bpm")]),
    )

    for metric, expected_normal in ((HRV, 50.0), (RHR, 58.0)):
        assert _trend(db, metric, "day", d_uni, d_mix, "avg") == pytest.approx(
            [1e308, 1.25e308], rel=1e-12
        )
        # Unrepresentable explicit sum must be missing (None), never NaN/Inf, clamp, or 0.0.
        assert _trend(db, metric, "day", d_uni, d_mix, "sum") == [None, None]
        assert _trend(db, metric, "day", d_norm, d_norm, "avg") == pytest.approx(
            [expected_normal], rel=1e-12
        )

    for day, want in ((d_uni, 1e308), (d_mix, 1.25e308)):
        for a, b, cur, prev, delta, direction in (
            ((day, day), (d_norm, d_norm), [want, want], [50.0, 58.0], [want, want], "up"),
            ((d_norm, d_norm), (day, day), [50.0, 58.0], [want, want], [-want, -want], "down"),
        ):
            ms = _compare(db, a, b, ["hrv", "resting_hr"])
            assert [m.this_value for m in ms] == pytest.approx(cur, rel=1e-12)
            assert [m.last_value for m in ms] == pytest.approx(prev, rel=1e-12)
            assert [m.delta for m in ms] == pytest.approx(delta, rel=1e-12)
            assert [m.direction for m in ms] == [direction, direction]
            assert [(m.this_observed_days, m.last_observed_days) for m in ms] == [(1, 1), (1, 1)]


def test_multi_day_period_means_and_scaled_retry_weights_recover(
    db: duckdb.DuckDBPyConnection,
) -> None:
    # Mon 2026-06-01 .. Fri 2026-06-05 all lie in ISO week 2026-W23.
    d1, d2, d3, d4, d5 = (date(2026, 6, i) for i in range(1, 6))
    d_norm = date(2026, 6, 9)
    _put(
        db,
        # Finite single-day totals whose multi-day fsum and weekly FAVG overflow.
        (HRV, d1, [(1e308, "ms")]),
        (HRV, d2, [(1e308, "ms")]),
        (HRV, d3, [(7e307, "ms")]),
        # Same-day SQL scaled retry (2 obs: 1e308 + 1.5e308) + finite day (3 obs: 5e307 * 3)
        # -> observation mean 8e307 (unweighted day mean would be 8.75e307).
        (HRV, d4, [(1e305, "s"), (1.5e305, "s")]),
        (HRV, d5, [(5e307, "ms")] * 3),
        (HRV, d_norm, [(50.0, "ms")]),
        (RHR, d1, [(1e308, "bpm")]),
        (RHR, d2, [(1e308, "bpm")]),
        (RHR, d3, [(7e307, "bpm")]),
        (RHR, d4, [(1e308, "bpm"), (1.5e308, "bpm")]),
        (RHR, d5, [(5e307, "bpm")] * 3),
        (RHR, d_norm, [(60.0, "bpm")]),
    )

    for metric in (HRV, RHR):
        assert _trend(db, metric, "day", d4, d5, "sum") == [None, pytest.approx(1.5e308, rel=1e-12)]

    for span, want, days in (
        ((d1, d2), 1e308, 2),
        ((d1, d3), 9e307, 3),
        ((d4, d5), 8e307, 2),
    ):
        for metric in (HRV, RHR):
            assert _trend(db, metric, "week", span[0], span[1], "avg") == pytest.approx(
                [want], rel=1e-12
            )
        for a, b, cur, prev, delta, direction, obs in (
            (span, (d_norm, d_norm), [want, want], [50.0, 60.0], [want, want], "up", (days, 1)),
            ((d_norm, d_norm), span, [50.0, 60.0], [want, want], [-want, -want], "down", (1, days)),
        ):
            ms = _compare(db, a, b, ["hrv", "resting_hr"])
            assert [m.this_value for m in ms] == pytest.approx(cur, rel=1e-12)
            assert [m.last_value for m in ms] == pytest.approx(prev, rel=1e-12)
            assert [m.delta for m in ms] == pytest.approx(delta, rel=1e-12)
            assert [m.direction for m in ms] == [direction, direction]
            assert [(m.this_observed_days, m.last_observed_days) for m in ms] == [obs, obs]


def test_steps_sum_overflow_dropped_while_valid_days_zero_and_absent_preserved(
    db: duckdb.DuckDBPyConnection,
) -> None:
    d1, d2, d3, d4 = (date(2026, 6, i) for i in range(1, 5))
    d_norm = date(2026, 6, 9)
    _put(
        db,
        (STEPS, d1, [(1e308, "count"), (1e308, "count")]),  # daily SUM overflows
        (STEPS, d2, [(0.0, "count")]),  # genuine zero
        (STEPS, d3, [(100.0, "count")]),  # valid normal day; d4 intentionally absent
        (STEPS, d_norm, [(4200.0, "count")]),
        (HRV, d1, [(1e305, "s"), (1e305, "s")]),
        (HRV, d2, [(1e308, "ms")]),
        (HRV, d_norm, [(50.0, "ms")]),
        (RHR, d1, [(1e308, "bpm"), (1e308, "bpm")]),
        (RHR, d2, [(1e308, "bpm")]),
        (RHR, d_norm, [(58.0, "bpm")]),
    )

    assert _trend(db, STEPS, "day", d1, d4) == [None, 0.0, 100.0, None]
    assert _trend(db, STEPS, "week", d1, d4) == [None]

    # Finite days (0 and 100) still contribute -> mean 50.0, observed_days 2 of 4.
    for a, b, cur, prev, delta, direction, cov in (
        ((d1, d4), (d_norm, d_norm), 50.0, 4200.0, -4150.0, "down", (2, 4, 1, 1)),
        ((d_norm, d_norm), (d1, d4), 4200.0, 50.0, 4150.0, "up", (1, 1, 2, 4)),
    ):
        (st,) = _compare(db, a, b, ["steps"])
        assert (st.this_value, st.last_value, st.delta, st.direction) == (
            pytest.approx(cur, rel=1e-12),
            pytest.approx(prev, rel=1e-12),
            pytest.approx(delta, rel=1e-12),
            direction,
        )
        got_cov = (
            st.this_observed_days,
            st.this_requested_days,
            st.last_observed_days,
            st.last_requested_days,
        )
        assert got_cov == cov

    # All-overflow period: unrepresentable value is None, observed_days is 0, direction is flat.
    for a, b, cur, prev, obs in (
        ((d1, d1), (d_norm, d_norm), None, 4200.0, (0, 1)),
        ((d_norm, d_norm), (d1, d1), 4200.0, None, (1, 0)),
    ):
        (ovf,) = _compare(db, a, b, ["steps"])
        assert (ovf.this_value, ovf.last_value, ovf.delta, ovf.direction) == (
            cur,
            prev,
            None,
            "flat",
        )
        assert (ovf.this_observed_days, ovf.last_observed_days) == obs

    # Multi-metric comparison: Steps drops day 1 (50.0, 2/4 days); HRV/RHR recover 1e308.
    multi = _compare(db, (d1, d4), (d_norm, d_norm), ["steps", "hrv", "resting_hr"])
    assert [m.this_value for m in multi] == pytest.approx([50.0, 1e308, 1e308], rel=1e-12)
    assert [m.this_observed_days for m in multi] == [2, 2, 2]


def test_signed_extremes_leave_out_negative_rows_and_keep_finite_extreme_arithmetic(
    db: duckdb.DuckDBPyConnection,
) -> None:
    d_pos, d_neg, d_cancel, d_zero, d_max = (date(2026, 6, i) for i in range(5, 10))
    big = sys.float_info.max
    _put(
        db,
        (HRV, d_pos, [(1e308, "ms")]),
        (RHR, d_pos, [(1e308, "bpm")]),
        (STEPS, d_pos, [(1e308, "count")]),
        (HRV, d_neg, [(-1e308, "ms")]),
        (RHR, d_neg, [(-1e308, "bpm")]),
        (STEPS, d_neg, [(-1e308, "count")]),
        (HRV, d_cancel, [(1e308, "ms"), (-1e308, "ms")]),
        (STEPS, d_cancel, [(1e308, "count"), (1e308, "count"), (-1e308, "count")]),
        # A measured zero beside a left-out negative (-1e308 ms via seconds, else the largest).
        (HRV, d_zero, [(0.0, "ms"), (-1e305, "s")]),
        (RHR, d_zero, [(0.0, "bpm"), (-big, "bpm")]),
        (STEPS, d_zero, [(0.0, "count"), (-big, "count")]),
        (HRV, d_max, [(big, "ms")]),
        (RHR, d_max, [(big, "bpm")]),
        (STEPS, d_max, [(big, "count")]),
    )

    # A side with only negative rows is missing, never signed: null delta, flat, 0 days.
    for a, b, want_this, want_last, days in (
        ((d_pos, d_pos), (d_neg, d_neg), 1e308, None, (1, 0)),
        ((d_neg, d_neg), (d_pos, d_pos), None, 1e308, (0, 1)),
    ):
        for m in _compare(db, a, b, ["hrv", "resting_hr", "steps"]):
            assert (m.this_value, m.last_value, m.delta, m.direction) == (
                want_this,
                want_last,
                None,
                "flat",
            )
            assert (m.this_observed_days, m.last_observed_days) == days

    # Valid readings are never negative, so the widest delta is the largest finite
    # reading minus a measured zero, and it stays exact rather than overflowing.
    for a, b, want_this, want_last, want_dir in (
        ((d_max, d_max), (d_zero, d_zero), big, 0.0, "up"),
        ((d_zero, d_zero), (d_max, d_max), 0.0, big, "down"),
        ((d_pos, d_pos), (d_zero, d_zero), 1e308, 0.0, "up"),
    ):
        for m in _compare(db, a, b, ["hrv", "resting_hr", "steps"]):
            assert (m.this_value, m.last_value, m.delta, m.direction) == (
                want_this,
                want_last,
                want_this - want_last,
                want_dir,
            )
            assert (m.this_observed_days, m.last_observed_days) == (1, 1)

    # Leaving out the negative row keeps the valid reading instead of a cancelled 0.0.
    assert _trend(db, HRV, "day", d_cancel, d_cancel, "avg") == [1e308]
    assert _trend(db, HRV, "day", d_cancel, d_cancel, "sum") == [1e308]

    # Two valid +1e308 rows: avg recovers 1e308 by scaled retry; the sum is unrepresentable.
    assert _trend(db, STEPS, "day", d_cancel, d_cancel, "avg") == pytest.approx([1e308], rel=1e-12)
    assert _trend(db, STEPS, "day", d_cancel, d_cancel, "sum") == [None]
    for kind in (HRV, RHR, STEPS):
        assert _trend(db, kind, "day", d_zero, d_zero, "sum") == [0.0]


def test_tiny_and_normal_controls_unaffected_forward_and_reversed(
    db: duckdb.DuckDBPyConnection,
) -> None:
    d_tiny, d_sub, d_norm, d_tie1, d_tie2 = (date(2026, 6, i) for i in range(8, 13))
    _put(
        db,
        (HRV, d_tiny, [(1e-300, "ms")]),
        (RHR, d_tiny, [(1e-300, "bpm")]),
        (STEPS, d_tiny, [(1e-300, "count")]),
        (HRV, d_sub, [(1e-308, "ms"), (1e-308, "ms")]),
        (HRV, d_norm, [(45.0, "ms"), (0.055, "s")]),
        (RHR, d_norm, [(58.0, "bpm")]),
        (STEPS, d_norm, [(4200.0, "count")]),
        # Repeated fractional tie (48.1 * 13 vs 48.1 * 1) must stay flat with delta 0.0.
        (HRV, d_tie1, [(48.1, "ms")]),
        (HRV, d_tie2, [(48.1, "ms")] * 13),
    )

    assert _trend(db, HRV, "day", d_tiny, d_sub, "avg") == pytest.approx(
        [1e-300, 1e-308], rel=1e-12
    )
    assert _trend(db, RHR, "day", d_tiny, d_tiny, "avg") == [1e-300]
    assert _trend(db, STEPS, "day", d_tiny, d_tiny, "sum") == [1e-300]

    tiny_vals, norm_vals = [1e-300] * 3, [50.0, 58.0, 4200.0]
    for a, b, cur, prev, direction in (
        ((d_tiny, d_tiny), (d_norm, d_norm), tiny_vals, norm_vals, "down"),
        ((d_norm, d_norm), (d_tiny, d_tiny), norm_vals, tiny_vals, "up"),
    ):
        ms = _compare(db, a, b, ["hrv", "resting_hr", "steps"])
        assert [m.this_value for m in ms] == pytest.approx(cur, rel=1e-12)
        assert [m.last_value for m in ms] == pytest.approx(prev, rel=1e-12)
        assert [m.direction for m in ms] == [direction] * 3

    (tm,) = _compare(db, (d_tie2, d_tie2), (d_tie1, d_tie1), ["hrv"])
    assert (tm.this_value, tm.last_value, tm.delta, tm.direction) == (48.1, 48.1, 0.0, "flat")


def test_xml_missing_and_empty_unit_store_null_while_direct_duckdb_empty_rejected(
    db: duckdb.DuckDBPyConnection, tmp_path: Path
) -> None:
    day = date(2026, 6, 10)
    rows_xml = [
        f'<Record type="{kind}" sourceName="Synthetic"{unit_attr} '
        f'startDate="2026-06-10 {hms} +0800" endDate="2026-06-10 {hms} +0800" value="{val}"/>'
        for kind, v0, v1 in ((HRV, 40, 60), (RHR, 50, 70), (STEPS, 100, 200), (ENERGY, 10, 20))
        for unit_attr, hms, val in (("", "08:00:00", v0), (' unit=""', "08:10:00", v1))
    ]
    xml_path = tmp_path / "units.xml"
    xml_path.write_text(
        '<?xml version="1.0" encoding="UTF-8"?><HealthData locale="en_SG">\n'
        + "\n".join(rows_xml)
        + "\n</HealthData>\n",
        encoding="utf-8",
    )

    for parser in ("v2", "legacy"):
        with duckdb.connect(":memory:", config={"threads": 1}) as conn:
            if parser == "v2":
                ingest_v2(xml_path, conn, n_workers=1)
            else:
                conn.execute(SQL_CREATE_TABLES)
                ingest_legacy(xml_path, conn)
            assert conn.execute("SELECT unit FROM records ORDER BY id").fetchall() == [(None,)] * 8
            assert _trend(conn, HRV, "day", day, day) == pytest.approx([50.0])
            assert _trend(conn, RHR, "day", day, day) == pytest.approx([60.0])
            assert _trend(conn, STEPS, "day", day, day) == pytest.approx([300.0])
            assert _trend(conn, ENERGY, "day", day, day) == [None]

    # Direct DuckDB empty string unit='' stays distinct from SQL NULL and is rejected.
    _put(
        db,
        (HRV, day, [(40.0, "")]),
        (RHR, day, [(50.0, "")]),
        (STEPS, day, [(100.0, "")]),
        (ENERGY, day, [(10.0, "")]),
    )
    assert db.execute("SELECT unit FROM records ORDER BY id").fetchall() == [("",)] * 4
    for metric in (HRV, RHR, STEPS, ENERGY):
        assert _trend(db, metric, "day", day, day) == [None]


def test_v1_and_v2_store_negative_rows_that_trends_leave_out(tmp_path: Path) -> None:
    day = date(2026, 6, 11)
    readings = ((STEPS, "count", 300), (RHR, "count/min", 60), (HRV, "ms", 50))
    rows_xml = [
        f'<Record type="{kind}" sourceName="Synthetic" unit="{unit}" '
        f'startDate="2026-06-11 08:0{i}:00 +0800" endDate="2026-06-11 08:0{i}:00 +0800" '
        f'value="{val}"/>'
        for kind, unit, value in readings
        for i, val in enumerate((value, -value))
    ]
    xml_path = tmp_path / "signed.xml"
    xml_path.write_text(
        '<?xml version="1.0" encoding="UTF-8"?><HealthData locale="en_SG">\n'
        + "\n".join(rows_xml)
        + "\n</HealthData>\n",
        encoding="utf-8",
    )
    stored = sorted((kind, float(v)) for kind, _, value in readings for v in (value, -value))

    for parser in ("v2", "legacy"):
        with duckdb.connect(":memory:", config={"threads": 1}) as conn:
            if parser == "v2":
                ingest_v2(xml_path, conn, n_workers=1)
            else:
                conn.execute(SQL_CREATE_TABLES)
                ingest_legacy(xml_path, conn)
            # Both importers keep every signed row; only reading them leaves negatives out.
            got = conn.execute("SELECT type, value FROM records ORDER BY 1, 2").fetchall()
            assert got == stored
            for kind, _, value in readings:
                assert _trend(conn, kind, "day", day, day) == [float(value)]
