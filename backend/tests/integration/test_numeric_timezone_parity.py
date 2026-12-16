"""Timezone, transition, comparison, and precision parity tests for numeric queries."""

import math
from datetime import date, datetime, timedelta

import duckdb
import pytest

from app.db.aggregations import utc_bounds
from app.db.queries import get_comparison, get_trend
from app.db.schema import SQL_CREATE_TABLES
from tests.bench import bench_numeric_timezones as numeric
from tests.numeric_support import QueryCounter

TREND_CASES = [
    ("ny_std", "America/New_York", "2024-03-01/2024-11-15", "2024-03-10T07:00,2024-11-03T06:00"),
    ("ny_edt", "America/New_York", "2024-06-01/2025-06-01", "2024-11-03T05:30,2025-03-09T07:00"),
    ("kathmandu", "Asia/Kathmandu", "1985-12-29/1986-01-05", "1985-12-31T18:30,1986-01-01T18:15"),
    ("sg_1982", "Asia/Singapore", "1981-12-29/1982-01-05", "1981-12-31T16:00,1981-12-31T16:30"),
    ("apia_2011", "Pacific/Apia", "2011-12-28/2012-01-03", "2011-12-30T10:00,2011-12-31T10:00"),
    ("st_johns", "America/St_Johns", "2009-10-30/2009-11-03", "2009-11-01T02:30,2009-11-01T03:30"),
]
COMP_CASES = [
    ("kathmandu", "Asia/Kathmandu", "1985-12-28/1986-01-01/1986-01-04", "1985-12-31T18:30"),
    ("sg_1982", "Asia/Singapore", "1981-12-28/1982-01-01/1982-01-04", "1981-12-31T16:00"),
    ("apia_2011", "Pacific/Apia", "2011-12-24/2011-12-29/2012-01-02", "2011-12-30T10:00"),
]
# The local date alternates Oct 31, Nov 1, Oct 31, Nov 1 at this rollback.
# Distinct powers of two make every lost or misassigned instant visible.
_ST_JOHNS_TIMES = "02:29:59.999999 02:30:00 02:30:59.999999 02:31:00 03:29:59.999999 03:30:00"
_ST_JOHNS_SIX = [
    (numeric.STEPS, datetime.fromisoformat(f"2009-11-01T{t}"), float(1 << i))
    for i, t in enumerate(_ST_JOHNS_TIMES.split())
]


@pytest.fixture
def db():
    conn = duckdb.connect(":memory:", config={"threads": 1})
    conn.execute(SQL_CREATE_TABLES)
    yield conn
    conn.close()


@pytest.mark.parametrize(("name", "tz", "span", "pivs"), TREND_CASES)
@pytest.mark.parametrize("gran", ["day", "week", "month"])
@pytest.mark.parametrize("agg", ["sum", "avg"])
def test_trend_timezone_transitions_match_oracle(db, name, tz, span, pivs, gran, agg):
    start, end = (date.fromisoformat(x) for x in span.split("/"))
    m = numeric.STEPS if agg == "sum" else numeric.RESTING_HR
    lo, hi = utc_bounds(start, end, tz)
    edges = ((lo, -1e-6, 9999.0), (lo, 0, 0.0), (hi, -1e-6, 4.25), (hi, 0, 8888.0))
    rows = [(m, t + timedelta(seconds=s), v) for t, s, v in edges] + [
        (numeric.HRV, lo + timedelta(hours=2), 500.0)
    ]
    offs = ((-1e-6, 0.125), (0, 0.25), (0, 0.75), (1020, None), (18000, 2.1))
    for i, p_s in enumerate(pivs.split(",")):
        p, base = datetime.fromisoformat(p_s), 10.0 * (i + 1)
        rows += [(m, p + timedelta(seconds=s), None if v is None else base + v) for s, v in offs]
    numeric.insert_rows(db, list(reversed(rows)))
    actual = get_trend(db, m, gran, start, end, agg, tz)
    numeric.check_trend_parity(actual, numeric.oracle_trend(db, m, gran, start, end, agg, tz))
    if name == "apia_2011" and gran == "day":
        by_day = {pt.bucket: pt.value for pt in actual.series}
        assert by_day["2011-12-30"] is None
        assert by_day["2011-12-29"] is not None and by_day["2011-12-31"] is not None


def test_comparison_weights_coverage_and_dst_transitions(db):
    tz = "America/New_York"

    def at(day, mins):
        return utc_bounds(date.fromisoformat(day), date.fromisoformat(day), tz)[0] + timedelta(
            minutes=mins
        )

    day_steps = {
        "2024-03-08": ((480, 1000.0),),
        "2024-03-10": ((60, 1500.0), (360, 1500.0)),
        "2024-03-11": ((300, None),),
        "2024-11-01": ((540, 0.0),),
        "2024-11-03": ((90, 4000.0), (150, 3000.0)),
        "2024-11-04": ((360, 2000.0),),
    }
    hr_pts = (("2024-03-08", 420, 80.0), ("2024-11-03", 540, 75.0))
    rows = [(numeric.STEPS, at(d, mn), v) for d, pts in day_steps.items() for mn, v in pts] + [
        *[(numeric.RESTING_HR, at(d, mn), v) for d, mn, v in hr_pts],
        *[(numeric.RESTING_HR, at("2024-03-10", h * 60), 60.0) for h in (6, 10, 14)],
        *[(numeric.RESTING_HR, at("2024-11-01", h * 60), 50.0) for h in (1, 2, 3, 4)],
        *[(numeric.HRV, at("2024-03-10", i), 48.1) for i in range(150)],
        *[(numeric.HRV, at("2024-11-03", i), 48.1) for i in range(450)],
    ]
    numeric.insert_rows(db, list(reversed(rows)))
    mids = ["steps", "resting_hr", "hrv"]
    d = (
        date.fromisoformat("2024-11-01"),
        date.fromisoformat("2024-11-04"),
        date.fromisoformat("2024-03-08"),
        date.fromisoformat("2024-03-11"),
    )
    actual = get_comparison(db, *d, "Nov", "Mar", tz=tz, metric_ids=mids)
    numeric.check_comparison_parity(actual, numeric.oracle_comparison(db, mids, *d, tz=tz))
    assert [m.direction for m in actual.metrics] == ["up", "down", "flat"]


@pytest.mark.parametrize(("name", "tz", "span", "piv_s"), COMP_CASES)
def test_comparison_historical_and_dateline_zones(db, name, tz, span, piv_s):
    l0, t0, t1 = (date.fromisoformat(x) for x in span.split("/"))
    l1, p = t0 - timedelta(days=1), datetime.fromisoformat(piv_s)
    groups = (
        (numeric.STEPS, ((-86400, 400.0), (-1e-6, 450.0), (0, 0.0), (86400, 600.0))),
        (numeric.RESTING_HR, ((-1, 58.0), (1800, 62.5), (7200, 62.5))),
        (numeric.HRV, ((-3600, 42.25), (1e-6, 44.25), (10800, None))),
    )
    rows = [(m, p + timedelta(seconds=s), v) for m, pts in groups for s, v in pts]
    numeric.insert_rows(db, list(reversed(rows)))
    mids = ["steps", "resting_hr", "hrv"]
    actual = get_comparison(db, t0, t1, l0, l1, f"{name}-c", f"{name}-p", tz=tz, metric_ids=mids)
    numeric.check_comparison_parity(
        actual, numeric.oracle_comparison(db, mids, t0, t1, l0, l1, tz=tz)
    )


@pytest.mark.parametrize("gran", ["day", "week", "month"])
@pytest.mark.parametrize(("day_iso", "want"), [("2009-10-31", 25.0), ("2009-11-01", 38.0)])
def test_regression_st_johns_fold_single_day_trends(db, gran, day_iso, want):
    tz, day = "America/St_Johns", date.fromisoformat(day_iso)
    numeric.insert_rows(db, list(reversed(_ST_JOHNS_SIX)))
    actual = get_trend(db, numeric.STEPS, gran, day, day, "sum", tz)
    numeric.check_trend_parity(
        actual, numeric.oracle_trend(db, numeric.STEPS, gran, day, day, "sum", tz)
    )
    assert [pt.value for pt in actual.series] == [want]


def test_regression_st_johns_fold_single_day_comparison(db):
    tz, oct31, nov1, mids = (
        "America/St_Johns",
        date.fromisoformat("2009-10-31"),
        date.fromisoformat("2009-11-01"),
        ["steps"],
    )
    numeric.insert_rows(db, list(reversed(_ST_JOHNS_SIX)))
    actual = get_comparison(db, oct31, oct31, nov1, nov1, "Oct31", "Nov1", tz=tz, metric_ids=mids)
    numeric.check_comparison_parity(
        actual, numeric.oracle_comparison(db, mids, oct31, oct31, nov1, nov1, tz)
    )
    m = actual.metrics[0]
    assert (m.this_value, m.last_value) == (25.0, 38.0)
    assert (m.this_observed_days, m.this_requested_days, m.last_observed_days) == (1, 1, 1)
    assert m.last_requested_days == 1


def test_regression_ny_dst_hrv_default_avg_precision(db):
    day, tz = date.fromisoformat("2024-11-03"), "America/New_York"
    sql = """INSERT INTO records (id, type, source_name, start_date, end_date, value)
    SELECT i, ?, 'Watch', ts, ts, 48.1 FROM (
        SELECT i, TIMESTAMP '2024-11-03 04:00:00' + (i * 8) * INTERVAL '1 second' AS ts
        FROM range(10000) t(i))"""
    db.execute(sql, [numeric.HRV])
    actual = get_trend(db, numeric.HRV, "day", day, day, tz=tz)
    numeric.check_trend_parity(
        actual, numeric.oracle_trend(db, numeric.HRV, "day", day, day, tz=tz)
    )
    val = actual.series[0].value
    assert val is not None and math.isclose(val, 48.1, rel_tol=1e-13, abs_tol=0.0)


def test_comparison_batching_order_dedup_missing_and_zero(db):
    tz = "America/New_York"
    t0, t1, l0, l1 = (
        date.fromisoformat("2024-06-05"),
        date.fromisoformat("2024-06-08"),
        date.fromisoformat("2024-06-01"),
        date.fromisoformat("2024-06-04"),
    )
    samples = [
        (numeric.HRV, "2024-06-05", (50.0, 50.0, 80.0)),
        (numeric.HRV, "2024-06-06", (None,)),
        (numeric.STEPS, "2024-06-05", (0.0, 0.0)),
        (numeric.RESTING_HR, "2024-06-07", (60.0, 64.0)),
        (numeric.HRV, "2024-06-01", (40.0, 40.0, 40.0)),
        (numeric.HRV, "2024-06-02", (80.0,)),
        (numeric.STEPS, "2024-06-01", (None,)),
        (numeric.RESTING_HR, "2024-06-03", (70.0, 74.0)),
        (numeric.STEPS, "2024-05-31", (999.0,)),
    ]
    rows = [
        (m, datetime.fromisoformat(f"{d}T14:00:00") + timedelta(hours=i), v)
        for m, d, vals in samples
        for i, v in enumerate(vals)
    ]
    numeric.insert_rows(db, list(reversed(rows)))
    mids = ["hrv", "steps", "hrv", "resting_hr"]
    counted = QueryCounter(db)
    actual = get_comparison(counted.conn, t0, t1, l0, l1, "This", "Last", tz=tz, metric_ids=mids)
    numeric.check_comparison_parity(
        actual, numeric.oracle_comparison(db, mids, t0, t1, l0, l1, tz=tz)
    )
    assert [m.label for m in actual.metrics] == ["HRV SDNN", "Steps per observed day", "Resting HR"]
    steps = actual.metrics[1]
    assert (steps.this_value, steps.last_value, steps.delta) == (0.0, None, None)
    assert (steps.this_observed_days, steps.last_observed_days) == (1, 0)
    assert counted.executes == 1  # Touching periods share one scan.
    assert counted.rows_fetched == 6  # One totals row per requested metric and period.


def test_regression_toronto_1919_forward_midnight_gap(db):
    tz, d0, d1 = (
        "America/Toronto",
        date.fromisoformat("1919-03-30"),
        date.fromisoformat("1919-03-31"),
    )
    # The local clock skipped from 23:29:59.999999 to 00:30 the following day.
    times = ("04:00:00", "04:29:59.999999", "04:30:00", "05:00:00")
    rows = [
        (numeric.STEPS, datetime.fromisoformat(f"1919-03-31T{t}"), float(1 << i))
        for i, t in enumerate(times)
    ]
    numeric.insert_rows(db, list(reversed(rows)))
    for day, want in ((d0, 3.0), (d1, 12.0)):
        trend = get_trend(db, numeric.STEPS, "day", day, day, "sum", tz)
        numeric.check_trend_parity(
            trend, numeric.oracle_trend(db, numeric.STEPS, "day", day, day, "sum", tz)
        )
        assert [pt.value for pt in trend.series] == [want]
    comp = get_comparison(db, d1, d1, d0, d0, "Mar31", "Mar30", tz=tz, metric_ids=["steps"])
    numeric.check_comparison_parity(
        comp, numeric.oracle_comparison(db, ["steps"], d1, d1, d0, d0, tz=tz)
    )
    m = comp.metrics[0]
    assert (m.this_value, m.last_value) == (12.0, 3.0)
    assert (m.this_observed_days, m.last_observed_days) == (1, 1)


def test_regression_st_johns_over_10y_fallback_upper_bound(db):
    tz, start, end = (
        "America/St_Johns",
        date.fromisoformat("1999-10-01"),
        date.fromisoformat("2009-10-31"),
    )
    numeric.insert_rows(db, list(reversed(_ST_JOHNS_SIX)))
    actual = get_trend(db, numeric.STEPS, "day", start, end, "sum", tz)
    numeric.check_trend_parity(
        actual, numeric.oracle_trend(db, numeric.STEPS, "day", start, end, "sum", tz)
    )
    non_null = [(pt.bucket, pt.value) for pt in actual.series if pt.value is not None]
    assert non_null == [("2009-10-31", 25.0)]


def test_regression_comparison_oracle_exact_mean_and_neighboring_float(db):
    tz = "America/New_York"
    l0, l1 = date.fromisoformat("2024-06-01"), date.fromisoformat("2024-06-02")
    t0, t1 = date.fromisoformat("2024-06-15"), date.fromisoformat("2024-06-27")
    base = 48.1
    up_1ulp = math.nextafter(base, math.inf)
    last_start_utc, _ = utc_bounds(l0, l1, tz)
    this_start_utc, _ = utc_bounds(t0, t1, tz)
    rows = [
        # UTC boundary sentinels immediately before each local window must be excluded.
        (numeric.HRV, last_start_utc - timedelta(microseconds=1), 999.0),
        (numeric.STEPS, this_start_utc - timedelta(microseconds=1), 999.0),
        # 13 * 48.1 vs (48.0, 48.2): exact means are both 48.1 (flat, delta 0.0),
        # while twice-rounded math.fsum / 13 jumps up by 1 ULP.
        *[(numeric.HRV, this_start_utc + timedelta(minutes=i), base) for i in range(13)],
        (numeric.HRV, last_start_utc, 48.0),
        (numeric.HRV, last_start_utc + timedelta(days=1), 48.2),
        (numeric.HRV, this_start_utc + timedelta(hours=1), None),
        # Observed-day denominator control: 13 days of 48.1 vs 2 days (48.0, 48.2).
        *[(numeric.STEPS, this_start_utc + timedelta(days=i), base) for i in range(13)],
        (numeric.STEPS, last_start_utc, 48.0),
        (numeric.STEPS, last_start_utc + timedelta(days=1), 48.2),
        # Neighboring float control: 13 * 48.1 vs nextafter(48.1, +inf) is down by 1 ULP.
        *[(numeric.RESTING_HR, this_start_utc + timedelta(minutes=i), base) for i in range(13)],
        (numeric.RESTING_HR, last_start_utc + timedelta(minutes=5), up_1ulp),
    ]
    numeric.insert_rows(db, list(reversed(rows)))
    mids = ["hrv", "steps", "resting_hr"]
    actual = get_comparison(db, t0, t1, l0, l1, "This", "Last", tz=tz, metric_ids=mids)
    expected = numeric.oracle_comparison(db, mids, t0, t1, l0, l1, tz=tz)
    numeric.check_comparison_parity(actual, expected)
    hrv, steps, resting_hr = actual.metrics
    assert (hrv.this_value, hrv.last_value, hrv.delta, hrv.direction) == (base, base, 0.0, "flat")
    assert (hrv.this_observed_days, hrv.last_observed_days) == (1, 2)
    assert (steps.this_value, steps.last_value, steps.delta, steps.direction) == (
        base,
        base,
        0.0,
        "flat",
    )
    assert (steps.this_observed_days, steps.last_observed_days) == (13, 2)
    assert (
        resting_hr.this_value,
        resting_hr.last_value,
        resting_hr.delta,
        resting_hr.direction,
    ) == (base, up_1ulp, base - up_1ulp, "down")
    assert (resting_hr.this_observed_days, resting_hr.last_observed_days) == (1, 1)
