"""Adversarial integration tests for typed numeric record unit validation."""

from __future__ import annotations

import math
from collections.abc import Iterator, Sequence
from datetime import date, datetime, timedelta
from typing import Literal

import duckdb
import pytest

from app.analytics.registry import execute_step_total
from app.api.dashboard import get_capabilities, get_heart, get_steps
from app.db.aggregations import Granularity
from app.db.queries import get_comparison, get_global_capabilities, get_trend
from app.db.schema import SQL_CREATE_TABLES
from app.llm.tools import dispatch_tool
from app.state.app_state import AppStateRepository
from tests.unit.test_dashboard_legacy_schema import _SQL_LEGACY_SCHEMA

STEPS = "HKQuantityTypeIdentifierStepCount"
RHR = "HKQuantityTypeIdentifierRestingHeartRate"
HRV = "HKQuantityTypeIdentifierHeartRateVariabilitySDNN"
ENERGY = "HKQuantityTypeIdentifierActiveEnergyBurned"
SLEEP = "HKCategoryTypeIdentifierSleepAnalysis"
DIST = "HKQuantityTypeIdentifierDistanceWalkingRunning"
_INS = (
    "INSERT INTO records (id, type, source_name, unit, start_date, end_date, value) "
    "VALUES (?, ?, 'Watch', ?, ?, ?, ?)"
)
type _Reading = tuple[float | None, str | None]
type _Group = tuple[str, date | datetime | str, Sequence[_Reading]]
type _Aggregation = Literal["avg", "sum"]
_GRANULARITIES: tuple[Granularity, ...] = ("day", "week", "month")


@pytest.fixture
def db(request: pytest.FixtureRequest) -> Iterator[duckdb.DuckDBPyConnection]:
    with duckdb.connect(":memory:", config={"threads": 1}) as conn:
        conn.execute(getattr(request, "param", SQL_CREATE_TABLES))
        yield conn


def _put(conn: duckdb.DuckDBPyConnection, *groups: _Group) -> None:
    nid = (conn.execute("SELECT COALESCE(MAX(id), 0) FROM records").fetchone() or (0,))[0] + 1
    params = []
    for kind, when, readings in groups:
        for val, unit in readings:
            ts = when
            if type(when) is date:
                ts = datetime(when.year, when.month, when.day, 4) + timedelta(minutes=nid % 600)
            params.append((nid, kind, unit, ts, ts, val))
            nid += 1
    conn.executemany(_INS, params)


def _states(
    conn: duckdb.DuckDBPyConnection, start: date | None = None, end: date | None = None
) -> dict[str, tuple[bool, str]]:
    resp = get_capabilities(start=start, end=end, conn=conn, repo=AppStateRepository())
    return {item.name: (item.present, item.state) for item in resp.capabilities}


@pytest.mark.parametrize(
    ("metric", "unit", "valid_u", "sec_u", "bad_u", "zero_u", "want"),
    [
        (
            STEPS,
            "count",
            ("count", "COUNT", "\u00a0Count\u2009", "\t\u3000cOuNt\n", None),
            (),
            ("", "\t\u00a0\u2003", "co unt", "c\u00a0ount", "bpm", "count/min", "ms", "kcal"),
            "\u00a0COUNT\u00a0",
            (150.0, 30.0, 25.0),
        ),
        (
            RHR,
            "bpm",
            ("count/min", "COUNT/MIN", "\u00a0Count/Min\u2009", "bpm", "\t\u3000BPM\n", None),
            (),
            ("", " \u00a0\t", "count / min", "b pm", "count", "ms", "kJ"),
            " Bpm ",
            (210.0, 35.0, 30.0),
        ),
        (
            HRV,
            "ms",
            ("ms", "MS", "\u00a0millisecond\u2009", "\tMILLISECONDS\n", None),
            ("s", "\u00a0S\u00a0", "sec", "\u3000SEC\t", "Second", "  SECONDS\u2003"),
            ("", " \u00a0 ", "m s", "milli second", "se c", "\u017f", "min", "bpm", "kcal"),
            "seconds",
            (660.0, 60.0, 55.0),
        ),
    ],
    ids=["steps", "resting_hr", "hrv"],
)
def test_typed_metric_trends_units_overflow_and_rejections(
    db: duckdb.DuckDBPyConnection,
    metric: str,
    unit: str,
    valid_u: tuple[str | None, ...],
    sec_u: tuple[str, ...],
    bad_u: tuple[str, ...],
    zero_u: str,
    want: tuple[float, float, float],
) -> None:
    d1, d2, d3 = date(2026, 7, 6), date(2026, 7, 7), date(2026, 7, 8)
    valid: list[_Reading] = [(10.0 * (i + 1), u) for i, u in enumerate(valid_u)]
    valid.extend((0.01 * (len(valid_u) + i + 1), u) for i, u in enumerate(sec_u))
    ovf: list[_Reading] = [(1e306, "s"), (-1e306, "seconds"), (1e308, "sec")] if sec_u else []
    c, (d1_sum, d1_avg, wk_avg) = valid_u[0], want
    d1_nonfin: list[_Reading] = [(None, c), (math.nan, c), (math.inf, None), (-math.inf, c), *ovf]
    d2_rows = [(0.0, zero_u), (500.0, bad_u[-1]), (0.0, ""), (math.nan, None), *ovf[:1]]
    d3_rows = [*[(0.0, u) for u in bad_u], (None, c), (math.inf, c), *ovf[:1]]
    _put(
        db,
        (metric, d1, [*valid, *[(999.0, u) for u in bad_u], *d1_nonfin]),
        (metric, d2, d2_rows),
        (metric, d3, d3_rows),
    )
    daily_sum = get_trend(db, metric, "day", d1, d3, "sum")
    assert daily_sum.metric_unit == unit
    assert [p.value for p in daily_sum.series] == [pytest.approx(d1_sum, rel=1e-12), 0.0, None]
    d_avg = [p.value for p in get_trend(db, metric, "day", d1, d3, "avg").series]
    assert d_avg == [pytest.approx(d1_avg, rel=1e-12), 0.0, None]
    weekly: tuple[tuple[_Aggregation, float], ...] = (("sum", d1_sum), ("avg", wk_avg))
    for agg, exp in weekly:
        vals = [p.value for p in get_trend(db, metric, "week", d1, d3, agg).series]
        assert vals == pytest.approx([exp], rel=1e-12)
    repo = AppStateRepository()
    if metric == STEPS:
        assert [p.value for p in get_steps("day", d1, d3, db, repo).series] == [150.0, 0.0, None]
    elif metric == RHR:
        assert [p.value for p in get_heart("day", d1, d3, db, repo).series] == [35.0, 0.0, None]


def test_comparison_weighting_order_invalid_period_and_precision(
    db: duckdb.DuckDBPyConnection,
) -> None:
    d1, d2, d3, d4, d5, d6, d7 = (date(2026, 7, i) for i in range(1, 8))
    # Unequal daily counts separate observation_mean (HRV/RHR) from observed_day_mean (steps).
    _put(
        db,
        (HRV, d1, [(0.04, "s"), (1e306, "s"), (0.0, "m s")]),
        (HRV, d2, [(0.08, " SEC "), (80.0, "milliseconds"), (80.0, None), (100.0, "")]),
        (HRV, d4, [(0.05, "\u00a0second\u2009"), (0.05, "SECONDS"), (50.0, "\tMillisecond\n")]),
        (HRV, d5, [(90.0, "MS"), (50.0, "min"), (-math.inf, "ms")]),
        (RHR, d1, [(60.0, "count/min"), (60.0, " BPM "), (60.0, None), (120.0, "count / min")]),
        (RHR, d2, [(80.0, "\u00a0Count/Min\u2003"), (math.nan, "bpm")]),
        (RHR, d4, [(52.0, "bpm")]),
        (RHR, d5, [(64.0, "COUNT/MIN"), (68.0, None), (68.0, "\tBPM\n"), (math.inf, "bpm")]),
        (STEPS, d1, [(1000.0, "count"), (500.0, None), (9999.0, "co unt"), (math.nan, "count")]),
        (STEPS, d2, [(0.0, " COUNT "), (0.0, "")]),
        (STEPS, d4, [(2000.0, "\u00a0count\u2009"), (1000.0, "Count")]),
        (STEPS, d5, [(1000.0, None), (math.inf, "count")]),
        (HRV, d3, [(1e306, "seconds"), (0.0, "\u00a0"), (None, "ms")]),
        (RHR, d3, [(50.0, "ms")]),
        (STEPS, d3, [(5000.0, "kcal"), (None, "count")]),
        *[(k, d6, [(1.0, u)]) for k, u in ((HRV, "us"), (RHR, "   "), (STEPS, "\t\u00a0"))],
    )
    comp = get_comparison(db, d4, d7, d1, d3, "T", "L", metric_ids=["hrv", "resting_hr", "steps"])
    assert [(m.label, m.unit, m.value_basis, m.direction) for m in comp.metrics] == [
        ("HRV SDNN", "ms", "observation_mean", "down"),
        ("Resting HR", "bpm", "observation_mean", "down"),
        ("Steps per observed day", "steps/day", "observed_day_mean", "up"),
    ]
    assert [m.this_value for m in comp.metrics] == pytest.approx([60.0, 63.0, 2000.0], rel=1e-12)
    assert [m.last_value for m in comp.metrics] == pytest.approx([70.0, 65.0, 750.0], rel=1e-12)
    assert [m.delta for m in comp.metrics] == pytest.approx([-10.0, -2.0, 1250.0], rel=1e-12)
    assert [(m.this_observed_days, m.this_requested_days) for m in comp.metrics] == [(2, 4)] * 3
    assert [(m.last_observed_days, m.last_requested_days) for m in comp.metrics] == [(2, 3)] * 3

    bad = get_comparison(db, d4, d5, d3, d3, "V", "B", metric_ids=["resting_hr", "steps", "hrv"])
    assert [m.label for m in bad.metrics] == ["Resting HR", "Steps per observed day", "HRV SDNN"]
    assert [m.this_value for m in bad.metrics] == pytest.approx([63.0, 2000.0, 60.0], rel=1e-12)
    bad_last = [(m.last_value, m.delta, m.direction, m.last_observed_days) for m in bad.metrics]
    assert bad_last == [(None, None, "flat", 0)] * 3

    p1, p2 = date(2026, 8, 1), date(2026, 8, 2)
    junk = [(99.0, "m s"), (0.0, ""), (math.nan, "ms"), (1e306, "s")]
    _put(db, (HRV, p1, [(48.1, None)]), (HRV, p2, [(48.1, "ms")] * 13), (HRV, p2, junk))
    (pr,) = get_comparison(db, p2, p2, p1, p1, "T", "L", metric_ids=["hrv"]).metrics
    assert (pr.this_value, pr.last_value, pr.delta, pr.direction) == (48.1, 48.1, 0.0, "flat")


def test_midnight_fold_validates_units_in_trends_and_comparisons(
    db: duckdb.DuckDBPyConnection,
) -> None:
    tz, oct31, nov1 = "America/St_Johns", date(2009, 10, 31), date(2009, 11, 1)
    oa, na, ob, nb = (
        datetime.fromisoformat(f"2009-11-01T{t}")
        for t in ("02:29:59.999999", "02:30:00", "02:31:00", "03:30:00")
    )
    fold = [
        (HRV, [(oa, 0.04, "s"), (ob, 60.0, "ms"), (ob, 1e306, "s"), (ob, 999.0, "m s")]),
        (HRV, [(na, 0.07, "sec"), (nb, 90.0, None), (nb, 0.0, "")]),
        (RHR, [(oa, 54.0, "bpm"), (ob, 58.0, "count/min"), (ob, 100.0, "count / min")]),
        (RHR, [(na, 60.0, None), (nb, 0.0, "junk")]),
        (STEPS, [(oa, 300.0, "count"), (ob, 200.0, None), (ob, 900.0, "kcal")]),
        (STEPS, [(na, 400.0, " COUNT "), (nb, 800.0, "co unt")]),
    ]
    _put(db, *[(k, ts, [(v, u)]) for k, items in fold for ts, v, u in items])
    for kind, w_oct, w_nov in ((HRV, 50.0, 80.0), (RHR, 56.0, 60.0), (STEPS, 500.0, 400.0)):
        o_v = [p.value for p in get_trend(db, kind, "day", oct31, oct31, tz=tz).series]
        n_v = [p.value for p in get_trend(db, kind, "day", nov1, nov1, tz=tz).series]
        assert o_v == pytest.approx([w_oct], rel=1e-12) and n_v == pytest.approx([w_nov], rel=1e-12)
    comp = get_comparison(
        db, nov1, nov1, oct31, oct31, "N", "O", tz=tz, metric_ids=["hrv", "steps", "resting_hr"]
    )
    assert [m.this_value for m in comp.metrics] == pytest.approx([80.0, 400.0, 60.0], rel=1e-12)
    assert [m.last_value for m in comp.metrics] == pytest.approx([50.0, 500.0, 56.0], rel=1e-12)
    assert [m.direction for m in comp.metrics] == ["up", "down", "up"]


@pytest.mark.parametrize(
    ("db", "text_ok"),
    [(SQL_CREATE_TABLES, True), (_SQL_LEGACY_SCHEMA, False)],
    indirect=["db"],
    ids=["modern", "legacy"],
)
def test_capabilities_states_and_first_last_dates_across_schemas(
    db: duckdb.DuckDBPyConnection, text_ok: bool
) -> None:
    inv, empty = date(2026, 1, 8), date(2026, 1, 1)
    _put(
        db,
        (STEPS, "2026-01-08 04:00:00", [(0.0, "bpm"), (500.0, "")]),
        (STEPS, "2026-01-15 04:00:00", [(math.nan, "count"), (100.0, "co unt")]),
        (RHR, "2026-01-08 04:00:00", [(55.0, "count"), (0.0, "\u00a0")]),
        (RHR, "2026-02-10 04:00:00", [(math.inf, "count/min")]),
        (HRV, "2026-01-08 04:00:00", [(1e306, "s"), (0.0, "m s")]),
        (HRV, "2026-03-20 04:00:00", [(0.0, ""), (None, "ms")]),
        (ENERGY, "2026-01-08 04:00:00", [(1e308, "kcal")]),
        (SLEEP, "2026-01-08 04:00:00", [(None, None)]),
        (DIST, "2026-01-08 04:00:00", [(5.0, "km"), (math.nan, "km")]),
    )
    sleep_cov = {"sleep": {"start": "2026-01-08", "end": "2026-01-08"}} if text_ok else {}
    bad = get_global_capabilities(db, text_values_available=text_ok)
    assert bad.metric_coverage == sleep_cov
    assert [bad.record_health[k]["numeric"] for k in (STEPS, RHR, HRV, ENERGY)] == [0, 0, 0, 0]
    assert bad.record_health[ENERGY] == {"rows": 1, "numeric": 0, "text": 0}
    assert bad.record_health[SLEEP] == {"rows": 1, "numeric": 0, "text": 0}
    assert bad.record_health[DIST] == {"rows": 2, "numeric": 2, "text": 0}
    for s, e in ((None, None), (inv, inv), (empty, empty)):
        st = _states(db, s, e)
        assert [st[n] for n in ("steps", "resting_hr", "hrv", "active_energy", "sleep")] == [
            (False, "malformed")
        ] * 5

    # Exact SGT midnight boundaries (15:59:59.999999Z vs 16:00:00Z).
    _put(
        db,
        (STEPS, "2026-01-09 15:59:59.999999", [(0.0, None)]),
        (STEPS, "2026-01-11 16:00:00.000000", [(50.0, "\u00a0COUNT\u2009")]),
        (RHR, "2026-02-04 16:00:00.000000", [(54.0, "BPM")]),
        (RHR, "2026-02-07 15:59:59.999999", [(0.0, None)]),
        (HRV, "2026-03-14 16:00:00.000001", [(0.045, "\u00a0seconds\u2003")]),
        (HRV, "2026-03-16 15:59:59.999999", [(0.0, "sec")]),
        (ENERGY, "2026-03-17 16:00:00.000000", [(10.0, "kcal")]),
        (ENERGY, "2026-03-19 15:59:59.999999", [(0.0, "kJ")]),
    )
    caps = get_global_capabilities(db, text_values_available=text_ok)
    spans = (
        (STEPS, "steps", "2026-01-09", "2026-01-12", 6),
        (RHR, "resting_hr", "2026-02-05", "2026-02-07", 5),
        (HRV, "hrv", "2026-03-15", "2026-03-16", 6),
        (ENERGY, "active_energy", "2026-03-18", "2026-03-19", 3),
    )
    assert caps.metric_coverage == {
        **sleep_cov,
        **{k: {"start": lo, "end": hi} for _, k, lo, hi, _ in spans},
    }
    for kind, _key, lo_s, hi_s, raw_n in spans:
        assert caps.record_health[kind] == {"rows": raw_n, "numeric": 2, "text": 0}
        lo = date.fromisoformat(lo_s) - timedelta(days=2)
        hi = date.fromisoformat(hi_s) + timedelta(days=2)
        days = [p.bucket for p in get_trend(db, kind, "day", lo, hi).series if p.value is not None]
        assert [days[0], days[-1]] == [lo_s, hi_s]
    for st, want in (
        (_states(db), (True, "available")),
        (_states(db, inv, inv), (False, "out_of_range")),
        (_states(db, inv, date(2026, 3, 20)), (True, "available")),
    ):
        assert [st[n] for n in ("steps", "resting_hr", "hrv", "active_energy")] == [want] * 4
    assert caps.record_health[DIST] == {"rows": 2, "numeric": 2, "text": 0}
    c_start, c_end = date(2026, 1, 9), date(2026, 3, 16)
    comp = get_comparison(
        db, c_start, c_end, inv, inv, "V", "I", metric_ids=["hrv", "steps", "resting_hr"]
    )
    assert [m.this_value for m in comp.metrics] == pytest.approx([22.5, 25.0, 27.0], rel=1e-12)
    assert [(m.last_value, m.last_observed_days) for m in comp.metrics] == [(None, 0)] * 3


def test_energy_isolation_from_typed_numeric_metrics(db: duckdb.DuckDBPyConnection) -> None:
    day = date(2026, 7, 6)
    _put(
        db,
        (ENERGY, day, [(10.0, "kcal"), (5.0, "kJ")]),
        (ENERGY, day, [(1e308, "kcal"), *((99.0, u) for u in (None, "count", "bpm", "ms", "s"))]),
        (STEPS, day, [(500.0, None), (100.0, "kcal"), (100.0, "kJ")]),
        (RHR, day, [(56.0, None), (100.0, "kcal"), (100.0, "cal")]),
        (HRV, day, [(50.0, None), (100.0, "kJ"), (100.0, "cal")]),
    )
    for kind, want in ((ENERGY, 46.84), (STEPS, 500.0), (RHR, 56.0), (HRV, 50.0)):
        vals = [p.value for p in get_trend(db, kind, "day", day, day).series]
        assert vals == pytest.approx([want], rel=1e-12)
    health = get_global_capabilities(db, text_values_available=True).record_health
    assert (health[ENERGY]["rows"], health[ENERGY]["numeric"]) == (8, 2)
    assert [(health[k]["rows"], health[k]["numeric"]) for k in (STEPS, RHR, HRV)] == [(3, 1)] * 3

    db.execute(
        "DELETE FROM records WHERE type = ? AND value < 1e300 AND unit IN ('kcal', 'kJ')",
        [ENERGY],
    )
    st = _states(db, day, day)
    assert st["active_energy"] == (False, "malformed")
    assert [st[n] for n in ("steps", "resting_hr", "hrv")] == [(True, "available")] * 3


@pytest.mark.parametrize(
    ("db", "text_ok"),
    [(SQL_CREATE_TABLES, True), (_SQL_LEGACY_SCHEMA, False)],
    indirect=["db"],
    ids=["modern", "legacy"],
)
def test_negative_readings_are_left_out_of_every_view_without_becoming_zero(
    db: duckdb.DuckDBPyConnection, text_ok: bool
) -> None:
    # SGT days: a and b fall in ISO week 2026-W27; m, z and s fall in 2026-W28.
    a, b, m, z, s = (date(2026, 7, d) for d in (1, 2, 6, 7, 8))
    kinds, ids = (STEPS, RHR, HRV), ["steps", "resting_hr", "hrv"]
    negative_only = {
        STEPS: [(-5000.0, "count"), (-0.004, None)],
        RHR: [(-55.0, " BPM "), (-1e-300, None)],
        HRV: [(-40.0, "MS"), (-0.04, "\u00a0seconds")],
    }
    _put(db, *[(k, d, rows) for d in (a, b) for k, rows in negative_only.items()])
    caps = get_global_capabilities(db, text_values_available=text_ok)
    assert [caps.record_health[k]["numeric"] for k in kinds] == [0, 0, 0]
    assert caps.metric_coverage == {}
    assert [_states(db)[n] for n in ids] == [(False, "malformed")] * 3
    assert execute_step_total(db, {"start": a, "end": b}) is None

    _put(
        db,
        (STEPS, m, [(5000.0, "count"), (-5000.0, "count")]),
        (RHR, m, [(60.0, "bpm"), (-60.0, "count/min")]),
        (HRV, m, [(50.0, "ms"), (-0.05, "s")]),
        # Recorded zeros, including negative zero, are observed zeros.
        (STEPS, z, [(0.0, "count"), (-0.0, None)]),
        (RHR, z, [(-0.0, "bpm")]),
        (HRV, z, [(0.0, "ms"), (-0.0, "s")]),
        # Subnormal and tiny readings keep full precision beside their negatives.
        (STEPS, s, [(5e-324, "count"), (-5e-324, "count")]),
        (RHR, s, [(1e-300, "bpm"), (-1e-300, "bpm")]),
        (HRV, s, [(5e-324, "ms"), (5e-324, "ms"), (-5e-324, "ms")]),
    )
    # Exact equality throughout: pytest.approx would accept 0.0 for a subnormal.
    by_metric: tuple[tuple[str, _Aggregation, list[float], list[float | None]], ...] = (
        (STEPS, "sum", [5000.0, 0.0, 5e-324], [None, 5000.0]),
        (RHR, "avg", [60.0, 0.0, 1e-300], [None, 20.0]),
        (HRV, "avg", [50.0, 0.0, 5e-324], [None, 10.0]),
    )
    for kind, agg, days, weeks in by_metric:
        got = [[p.value for p in get_trend(db, kind, g, a, s, agg).series] for g in _GRANULARITIES]
        assert got == [[None, None, None, None, None, *days], weeks, weeks[1:]]
    total = execute_step_total(db, {"start": a, "end": s})
    assert total is not None
    assert (total.total_steps, total.observed_days, total.requested_days) == (5000.0, 3, 8)
    if text_ok:  # The dashboard endpoints read the same rows.
        repo = AppStateRepository()
        assert [p.value for p in get_steps("day", m, s, db, repo).series] == [5000.0, 0.0, 5e-324]
        assert [p.value for p in get_heart("day", m, s, db, repo).series] == [60.0, 0.0, 1e-300]

    for this, last, sign, direction in (((m, m), (z, z), 1, "up"), ((z, z), (m, m), -1, "down")):
        metrics = get_comparison(db, *this, *last, "T", "L", metric_ids=ids).metrics
        assert [c.delta for c in metrics] == [sign * 5000.0, sign * 60.0, sign * 50.0]
        seen = {(c.direction, c.this_observed_days, c.last_observed_days) for c in metrics}
        assert seen == {(direction, 1, 1)}
    fwd = get_comparison(db, m, s, a, b, "T", "L", metric_ids=ids).metrics
    rev = get_comparison(db, a, b, m, s, "T", "L", metric_ids=ids).metrics
    means = pytest.approx([5000.0 / 3, 20.0, 10.0], rel=1e-12)
    assert [c.this_value for c in fwd] == means
    assert [c.last_value for c in rev] == means
    assert [(c.last_value, c.delta, c.direction) for c in fwd] == [(None, None, "flat")] * 3
    assert [(c.this_value, c.delta, c.direction) for c in rev] == [(None, None, "flat")] * 3
    assert [(c.this_observed_days, c.last_observed_days) for c in fwd] == [(3, 0)] * 3
    assert [(c.this_observed_days, c.last_observed_days) for c in rev] == [(0, 3)] * 3

    caps = get_global_capabilities(db, text_values_available=text_ok)
    health = [(caps.record_health[k]["rows"], caps.record_health[k]["numeric"]) for k in kinds]
    assert health == [(10, 4), (9, 3), (11, 5)]
    assert caps.metric_coverage == {n: {"start": "2026-07-06", "end": "2026-07-08"} for n in ids}
    # Windows read the same rule: the mixed day m is available, the negative-only days are not.
    assert [_states(db, m, m)[n] for n in ids] == [(True, "available")] * 3
    assert [_states(db, a, b)[n] for n in ids] == [(False, "out_of_range")] * 3
    # Stored rows keep all 18 negative readings; negative zero is not below zero.
    assert db.execute("SELECT COUNT(*) FROM records WHERE value < 0").fetchone() == (18,)


def test_lone_negative_zero_normalizes_to_positive_zero_in_trends_and_comparisons(
    db: duckdb.DuckDBPyConnection,
) -> None:
    d_mz, d_pz, d_nm, d_alt = (date(2026, 7, d) for d in (13, 14, 15, 16))
    ids = ["steps", "resting_hr", "hrv"]
    _put(
        db,
        (STEPS, d_mz, [(-0.0, "count")]),
        (RHR, d_mz, [(-0.0, "bpm")]),
        (HRV, d_mz, [(-0.0, "ms")]),
        (STEPS, d_alt, [(-0.0, None)]),
        (RHR, d_alt, [(-0.0, None)]),
        (HRV, d_alt, [(-0.0, "s")]),
        (STEPS, d_pz, [(0.0, "count")]),
        (RHR, d_pz, [(0.0, "bpm")]),
        (HRV, d_pz, [(0.0, "ms")]),
        (STEPS, d_nm, [(5000.0, "count")]),
        (RHR, d_nm, [(60.0, "bpm")]),
        (HRV, d_nm, [(50.0, "ms")]),
    )
    negative_zero_days: tuple[tuple[str, date, _Aggregation], ...] = (
        (STEPS, d_mz, "sum"),
        (RHR, d_mz, "avg"),
        (HRV, d_mz, "avg"),
        (HRV, d_alt, "avg"),
    )
    for kind, day, agg in negative_zero_days:
        trend = get_trend(db, kind, "day", day, day, agg)
        value = trend.series[0].value
        assert value is not None
        assert value == 0.0 and math.copysign(1.0, value) == 1.0
        assert "-0.0" not in trend.model_dump_json()

    for a, b in (
        ((d_mz, d_mz), (d_nm, d_nm)),
        ((d_nm, d_nm), (d_mz, d_mz)),
        ((d_mz, d_mz), (d_pz, d_pz)),
        ((d_pz, d_pz), (d_mz, d_mz)),
        ((d_mz, d_mz), (d_mz, d_mz)),
        ((d_alt, d_alt), (d_pz, d_pz)),
    ):
        comp = get_comparison(db, *a, *b, "T", "L", metric_ids=ids)
        assert "-0.0" not in comp.model_dump_json()
        for item in comp.metrics:
            for field in (item.this_value, item.last_value, item.delta):
                if field is not None and field == 0.0:
                    assert math.copysign(1.0, field) == 1.0


def test_step_total_empty_wording_stays_neutral_for_excluded_and_missing_days(
    db: duckdb.DuckDBPyConnection,
) -> None:
    _put(
        db,
        (STEPS, date(2026, 8, 1), [(-50.0, "count")]),
        (STEPS, date(2026, 8, 2), [(200.0, "km")]),
        (STEPS, date(2026, 8, 4), [(0.0, "count")]),
    )
    for start_s, end_s, span_text in (
        ("2026-08-01", "2026-08-02", "1 Aug 2026 to 2 Aug 2026"),
        ("2026-08-01", "2026-08-03", "1 Aug 2026 to 3 Aug 2026"),
        ("2026-08-02", "2026-08-03", "2 Aug 2026 to 3 Aug 2026"),
    ):
        tpl, payload = dispatch_tool(
            "get_step_total",
            {"start_date": start_s, "end_date": end_s},
            db,
            f"How many steps from {start_s} to {end_s}?",
        )
        assert (tpl, payload["reason"]) == ("fallback", "no_matching_data")
        assert payload["text"] == (
            f"No step readings to show for {span_text}. "
            "Try another date range or check your import in Settings."
        )
        assert "recorded" not in payload["text"].lower()
    for start_s, end_s, req_days in (
        ("2026-08-03", "2026-08-04", 2),
        ("2026-08-01", "2026-08-04", 4),
    ):
        tpl, payload = dispatch_tool(
            "get_step_total",
            {"start_date": start_s, "end_date": end_s},
            db,
            f"How many steps from {start_s} to {end_s}?",
        )
        assert tpl == "step_total"
        assert (
            payload["total_steps"],
            payload["observed_days"],
            payload["requested_days"],
        ) == (0.0, 1, req_days)
