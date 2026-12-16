"""Precision and weighting regressions for numeric period comparisons."""

from __future__ import annotations

import math
import sys
from datetime import UTC, date, datetime, timedelta
from fractions import Fraction
from zoneinfo import ZoneInfo

import duckdb
import pytest

from app.db.queries import _exact_totals, _sql_numeric_buckets, get_comparison
from app.db.schema import SQL_CREATE_TABLES
from app.llm.tools import dispatch_tool
from app.models.templates import ComparisonData
from tests.bench import bench_numeric_timezones as numeric
from tests.numeric_support import FetchAllTransform, QueryCounter

BASE = 48.1
UP_1ULP = math.nextafter(BASE, math.inf)
DOWN_1ULP = math.nextafter(BASE, -math.inf)
UP_2ULP = math.nextafter(UP_1ULP, math.inf)
DOWN_2ULP = math.nextafter(DOWN_1ULP, -math.inf)
TINY = math.ldexp(1.0, -70)  # A positive reading with bits below the 2^-60 split.
LARGEST = sys.float_info.max
THIRTEEN = dict.fromkeys(range(1, 14), (BASE,))
# 48.0 + 48.2 is exactly 2 * BASE, while the sum of 13 BASE readings rounds up.
PAIR = {14: (48.0, 48.2)}


@pytest.fixture
def db():
    conn = duckdb.connect(":memory:", config={"threads": 1})
    conn.execute(SQL_CREATE_TABLES)
    yield conn
    conn.close()


def _day(day_num: int) -> date:
    return date(2024, 6, day_num)


def _seed(conn, by_metric):
    # Midnight UTC falls at 08:00 on the same Singapore day.
    rows = [
        (metric, datetime(2024, 6, day) + timedelta(minutes=idx), value)
        for metric, days in by_metric.items()
        for day, values in days.items()
        for idx, value in enumerate(values)
    ]
    numeric.insert_rows(conn, rows)


def _compare(conn, current, previous, metric_ids):
    return get_comparison(
        conn,
        _day(current[0]),
        _day(current[1]),
        _day(previous[0]),
        _day(previous[1]),
        "This",
        "Last",
        metric_ids=metric_ids,
    ).metrics


def _assert_metric(m, summary, coverage=None, basis=None):
    assert (m.this_value, m.last_value, m.delta, m.direction) == summary
    if coverage is not None:
        got = (
            m.this_observed_days,
            m.this_requested_days,
            m.last_observed_days,
            m.last_requested_days,
        )
        assert got == coverage
    if basis is not None:
        assert m.value_basis == basis


@pytest.mark.parametrize("via_tool", [False, True], ids=["get_comparison", "dispatch_tool"])
def test_identical_hrv_readings_with_unequal_counts(db, via_tool):
    _seed(db, {numeric.HRV: {1: (BASE,), 2: (BASE,) * 13}})
    if via_tool:
        args = {
            "this_start": "2024-06-02",
            "this_end": "2024-06-02",
            "last_start": "2024-06-01",
            "last_end": "2024-06-01",
            "this_label": "This",
            "last_label": "Last",
            "metric_ids": ["hrv"],
        }
        template_id, payload = dispatch_tool("get_comparison", args, db, "Compare my HRV")
        assert template_id == "comparison"
        (m,) = ComparisonData.model_validate(payload).metrics
    else:
        (m,) = _compare(db, (2, 2), (1, 1), ["hrv"])
    _assert_metric(m, (BASE, BASE, 0.0, "flat"), (1, 1, 1, 1), "observation_mean")


def test_constant_hrv_with_uneven_days_and_null_only_day(db):
    _seed(db, {numeric.HRV: {1: (BASE,), 2: (None,), 3: (BASE,) * 5, 4: (BASE,) * 8, 5: (None,)}})
    (m,) = _compare(db, (3, 5), (1, 2), ["hrv"])
    _assert_metric(m, (BASE, BASE, 0.0, "flat"), (2, 3, 1, 2), "observation_mean")


@pytest.mark.parametrize(
    ("this_vals", "last_vals", "want_this", "want_last", "want_dir"),
    [
        ((UP_1ULP,) * 3, (BASE,), UP_1ULP, BASE, "up"),  # 3*UP/3 previously collapsed to BASE
        ((BASE,) * 13, (UP_1ULP,), BASE, UP_1ULP, "down"),  # 13*BASE/13 previously jumped to UP
        ((UP_1ULP,) * 5, (BASE,) * 2, UP_1ULP, BASE, "up"),
        ((DOWN_1ULP,) * 5, (BASE,) * 2, DOWN_1ULP, BASE, "down"),
    ],
    ids=["hidden_up_3_vs_1", "hidden_down_13_vs_1", "signal_up_5_vs_2", "signal_down_5_vs_2"],
)
def test_genuine_one_ulp_signals(db, this_vals, last_vals, want_this, want_last, want_dir):
    _seed(db, {numeric.HRV: {1: last_vals, 2: this_vals}})
    (m,) = _compare(db, (2, 2), (1, 1), ["hrv"])
    _assert_metric(m, (want_this, want_last, want_this - want_last, want_dir))
    assert m.delta != 0.0


@pytest.mark.parametrize("reverse", [False, True])
def test_mixed_and_constant_periods_with_equal_means_stay_tied(db, reverse):
    # Both sums round identically. Correcting only the constant period would
    # invent a change despite the symmetric pair in the other period.
    mixed = (BASE,) * 11 + (BASE - 1, BASE + 1)
    first, second = (mixed, (BASE,) * 13)
    if reverse:
        first, second = second, first
    _seed(db, {numeric.HRV: {1: first, 2: second}})
    (metric,) = _compare(db, (2, 2), (1, 1), ["hrv"])
    assert metric.this_value == metric.last_value
    assert (metric.delta, metric.direction) == (0.0, "flat")


@pytest.mark.parametrize(("adjacent", "direction"), [(UP_1ULP, "up"), (DOWN_1ULP, "down")])
def test_mixed_readings_can_have_an_adjacent_mean(db, adjacent, direction):
    # The midpoint of these readings is exactly one float away from BASE.
    far = math.nextafter(adjacent, math.inf if direction == "up" else -math.inf)
    _seed(db, {numeric.RESTING_HR: {1: (BASE,), 2: (BASE, far)}})
    (metric,) = _compare(db, (2, 2), (1, 1), ["resting_hr"])
    _assert_metric(metric, (adjacent, BASE, adjacent - BASE, direction))


def test_steps_identical_fractional_daily_totals_across_different_day_counts(db):
    days = {1: (100.1,), 3: (100.1,), 4: (50.05, 50.05), 5: (100.1, 0.0), 6: (None,)}
    _seed(db, {numeric.STEPS: days})
    (m,) = _compare(db, (3, 6), (1, 2), ["steps"])
    _assert_metric(m, (100.1, 100.1, 0.0, "flat"), (3, 4, 1, 2), "observed_day_mean")


def test_nulls_zeros_and_missing_period(db):
    hrv_days = {1: (None,), 3: (None, None)}
    rhr_days = {1: (0.0,), 3: (0.0, 0.0), 4: (0.0,)}
    _seed(db, {numeric.HRV: hrv_days, numeric.RESTING_HR: rhr_days, numeric.STEPS: {3: (1200.0,)}})
    hrv, rhr, steps = _compare(db, (3, 4), (1, 2), ["hrv", "resting_hr", "steps"])
    _assert_metric(hrv, (None, None, None, "flat"), (0, 2, 0, 2))
    _assert_metric(rhr, (0.0, 0.0, 0.0, "flat"), (2, 2, 1, 2))
    _assert_metric(steps, (1200.0, None, None, "flat"), (1, 2, 0, 2))


def test_heterogeneous_weighted_means_and_coverage(db):
    steps_days = {
        1: (1250.0, 1250.0),
        2: (0.0,),
        3: (5000.0,),
        5: (1000.5, 999.5),
        6: (4000.0,),
        7: (None,),
    }
    rhr_days = {1: (60.0, 62.0), 2: (62.0, 64.0), 5: (60.0,), 6: (64.0, 66.0, 70.0), 7: (None,)}
    hrv_days = {1: (50.0,), 2: (70.0, 70.0, 70.0), 5: (50.0, 50.0, 50.0), 6: (70.0,), 8: (None,)}
    _seed(db, {numeric.STEPS: steps_days, numeric.RESTING_HR: rhr_days, numeric.HRV: hrv_days})
    steps, rhr, hrv = _compare(db, (5, 8), (1, 3), ["steps", "resting_hr", "hrv"])
    _assert_metric(steps, (3000.0, 2500.0, 500.0, "up"), (2, 4, 3, 3), "observed_day_mean")
    _assert_metric(rhr, (65.0, 62.0, 3.0, "up"), (2, 4, 2, 3), "observation_mean")
    _assert_metric(hrv, (55.0, 65.0, -10.0, "down"), (2, 4, 2, 3), "observation_mean")


def _exact_mean(metric, days):
    # Independent oracle, the exact mean of the stored doubles rounded once.
    readings = [Fraction(v) for values in days.values() for v in values]
    divisor = sum(1 for values in days.values() if values) if metric == "steps" else len(readings)
    return float(sum(readings, Fraction(0)) / divisor)


@pytest.mark.parametrize("reverse", [False, True], ids=["forward", "reversed"])
@pytest.mark.parametrize(
    ("metric", "this_days", "last_days", "want"),
    [
        ("hrv", PAIR, THIRTEEN, (BASE, BASE, "flat")),
        ("hrv", PAIR, {**THIRTEEN, 12: (BASE - 1, BASE + 1), 13: ()}, (BASE, BASE, "flat")),
        ("hrv", {14: (BASE, UP_2ULP)}, THIRTEEN, (UP_1ULP, BASE, "up")),
        ("hrv", {14: (BASE, DOWN_2ULP)}, THIRTEEN, (DOWN_1ULP, BASE, "down")),
        ("steps", {14: (48.0,), 15: (48.2,)}, THIRTEEN, (BASE, BASE, "flat")),
    ],
    ids=["p1_mixed_vs_constant", "p2_mixed_vs_mixed", "p3_up", "p3_down", "p4_steps_days"],
)
def test_exact_means_tie_equal_means_and_keep_adjacent_floats(
    db, metric, this_days, last_days, want, reverse
):
    _seed(db, {numeric.STEPS if metric == "steps" else numeric.HRV: {**last_days, **this_days}})
    current, previous = (14, 15), (1, 13)
    want_this, want_last, direction = want
    if reverse:
        current, previous, this_days, last_days = previous, current, last_days, this_days
        want_this, want_last = want_last, want_this
        direction = {"up": "down", "down": "up"}.get(direction, direction)
    oracle = (_exact_mean(metric, this_days), _exact_mean(metric, last_days))
    assert (want_this, want_last) == oracle
    (m,) = _compare(db, current, previous, [metric])
    _assert_metric(m, (want_this, want_last, want_this - want_last, direction))
    assert (m.delta != 0.0) is (direction != "flat")


def test_fractional_and_converted_readings_match_the_exact_oracle(db):
    # Seconds become ms by one product. 0.05 s and 0.0625 s convert alike in binary or decimal.
    readings = {
        "hrv": {
            1: ((37.1234, "ms"), (0.05, "s")),
            2: ((48.1, None),) * 3,
            3: ((61.75, "ms"), (0.0, None)),
            4: ((0.3, "ms"), (0.0625, "s")),
        },
        "steps": {
            1: ((1234.0, "count"), (0.5, None)),
            2: ((0.0, None),),
            3: ((77.7, "count"), (12.0, None)),
            4: ((3.0, None),),
        },
        "resting_hr": {1: ((58.0, "bpm"),), 3: ((61.0, "count/min"), (60.5, "bpm"))},
    }
    kinds = {"hrv": numeric.HRV, "steps": numeric.STEPS, "resting_hr": numeric.RESTING_HR}
    rows = [
        (kinds[metric], unit, datetime(2024, 6, day) + timedelta(minutes=idx), value)
        for metric, days in readings.items()
        for day, values in days.items()
        for idx, (value, unit) in enumerate(values)
    ]
    db.executemany(
        "INSERT INTO records (id, type, source_name, unit, start_date, end_date, value) "
        "VALUES (?, ?, 'Watch', ?, ?, ?, ?)",
        [(i, kind, unit, ts, ts, value) for i, (kind, unit, ts, value) in enumerate(rows, 1)],
    )
    counted = QueryCounter(db)
    result = get_comparison(
        counted.conn, _day(3), _day(4), _day(1), _day(2), "This", "Last", metric_ids=list(readings)
    )
    # Touching periods share one query, returning a totals row per metric and period.
    assert (counted.executes, counted.rows_fetched) == (1, 6)
    for m, (metric, days) in zip(result.metrics, readings.items(), strict=True):
        ms = {d: tuple(v * 1000.0 if u == "s" else v for v, u in vals) for d, vals in days.items()}
        this = _exact_mean(metric, {d: v for d, v in ms.items() if d >= 3})
        last = _exact_mean(metric, {d: v for d, v in ms.items() if d < 3})
        direction = "up" if this > last else "down" if this < last else "flat"
        _assert_metric(m, (this, last, this - last, direction))


def _split(db, kinds, first, last):
    totals = _exact_totals(db, kinds, [(_day(first), _day(last))], "Asia/Singapore")
    return [totals[metric, 0] for metric in range(len(kinds))]


def test_split_sums_match_fraction_and_count_only_exact_readings(db):
    # 48.6, 0.75 and 2.5 can leave negative or tied remainders after a rounding cast.
    good = (0.0, -0.0, BASE, 48.6, 0.75, 2.5, math.ldexp(1.0, -8), 2.0**63 - 1024)
    bad = (TINY, 5e-324, 3 * math.ldexp(1.0, -62), 2.0**63)
    _seed(db, {numeric.HRV: {1: good, 2: good[:3], 3: (*bad, BASE)}, numeric.STEPS: {3: (5.0,)}})
    ((whole, units, readings, exact, days),) = _split(db, [numeric.HRV], 1, 2)
    assert whole is not None and units is not None
    assert (whole << 60) + units == sum(map(Fraction, good + good[:3])) * 2**60
    assert (readings, exact, days) == (len(good) + 3, len(good) + 3, 2)
    empty = (None, None, None, None, 0)
    hrv, steps, rhr = _split(db, [numeric.HRV, numeric.STEPS, numeric.RESTING_HR], 3, 3)
    assert (hrv[2:], steps[2:], rhr) == ((len(bad) + 1, 1, 1), (1, 1, 1), empty)
    assert _split(db, [numeric.RESTING_HR], 1, 3) == [empty]


@pytest.mark.parametrize(
    ("this_vals", "last_vals", "want"),
    [
        ((-0.0,), (0.0, 0.0), (0.0, 0.0, 0.0, "flat")),
        ((TINY,), (0.0,), (TINY, 0.0, TINY, "up")),
        ((TINY, 3 * TINY), (2 * TINY,), (2 * TINY, 2 * TINY, 0.0, "flat")),
        ((5e-324, 5e-324), (5e-324,), (5e-324, 5e-324, 0.0, "flat")),
        ((2.0**63, 2.0**64), (1.5 * 2.0**63,), (1.5 * 2.0**63, 1.5 * 2.0**63, 0.0, "flat")),
        ((LARGEST,), (BASE, 0.0), (LARGEST, BASE / 2, LARGEST, "up")),
    ],
    ids=["signed_zero", "tiny_vs_zero", "tiny_mixed", "subnormal", "from_2_63", "largest"],
)
def test_zero_subnormal_and_extreme_readings(db, this_vals, last_vals, want):
    # Apart from the signed zero, at least one period has no exact split, so both
    # periods keep the floating-point rule.
    _seed(db, {numeric.HRV: {1: last_vals, 2: this_vals}})
    (m,) = _compare(db, (2, 2), (1, 1), ["hrv"])
    _assert_metric(m, want)
    assert m.this_value is not None and math.copysign(1.0, m.this_value) == 1.0


@pytest.mark.parametrize("reverse", [False, True])
def test_periods_without_exact_splits_keep_the_symmetric_tie(db, reverse):
    # Readings of 2^63 or more have no exact split, so both periods keep the float rule.
    big, step = BASE * 2.0**60, 2.0**60
    first, second = (big,) * 11 + (big - step, big + step), (big,) * 13
    if reverse:
        first, second = second, first
    _seed(db, {numeric.HRV: {1: first, 2: second}})
    (m,) = _compare(db, (2, 2), (1, 1), ["hrv"])
    assert (m.this_value, m.delta, m.direction) == (m.last_value, 0.0, "flat")


def test_only_a_metric_without_exact_splits_reruns_both_periods(db):
    # HRV splits exactly in both periods. A step reading of 2^63 has no split, so only
    # steps reruns the compensated summaries, once per period.
    steps = {1: (10.0,), 14: (2.0**63,), 15: (5.0,)}
    _seed(db, {numeric.HRV: {**THIRTEEN, **PAIR}, numeric.STEPS: steps})
    counted = QueryCounter(db)
    hrv, steps_metric = get_comparison(
        counted.conn,
        _day(14),
        _day(15),
        _day(1),
        _day(13),
        "This",
        "Last",
        metric_ids=["hrv", "steps"],
    ).metrics
    _assert_metric(hrv, (BASE, BASE, 0.0, "flat"), (1, 2, 13, 13))
    _assert_metric(steps_metric, (2.0**62, 10.0, 2.0**62 - 10.0, "up"), (2, 2, 1, 13))
    # One shared query of two totals rows per period, then the rerun's three steps day rows.
    assert (counted.executes, counted.rows_fetched) == (3, 7)


def test_observed_days_skip_missing_null_and_overflowed_days(db):
    # Day 2 holds only a NULL, day 4 is missing and day 5 overflows a compensated sum.
    days = {1: (5.0, None), 2: (None,), 3: (0.0,), 5: (1e308, 1e308), 6: (7.0,)}
    _seed(db, {numeric.STEPS: days})
    (exact,) = _compare(db, (1, 4), (6, 7), ["steps"])
    _assert_metric(exact, (2.5, 7.0, -4.5, "down"), (2, 4, 1, 2))
    # 1e308 has no exact split, so both periods rerun and the overflowed day is left out.
    (rerun,) = _compare(db, (1, 4), (5, 7), ["steps"])
    _assert_metric(rerun, (2.5, 7.0, -4.5, "down"), (2, 4, 1, 3))


# Distinct day sums, zero step readings, days without HRV or steps, and early resting HR.
LAYOUT = {
    "hrv": {d: (40.0 + 0.3 * d, 50.1 - 0.7 * d) for d in range(1, 26) if d % 6},
    "steps": {d: (100.0 * d, 0.5 * (d % 3)) for d in range(1, 26) if d % 5 != 2},
    "resting_hr": {d: (60.0 + d % 4,) for d in range(1, 11, 2)},
}


@pytest.mark.parametrize(
    ("this", "last", "executes"),
    [
        ((8, 14), (1, 7), 1),
        ((1, 7), (8, 14), 1),
        ((5, 14), (1, 4), 1),
        ((3, 9), (5, 12), 1),
        ((4, 9), (4, 9), 1),
        ((26, 28), (20, 25), 1),
        ((20, 23), (1, 3), 2),
        ((11, 12), (14, 16), 2),
    ],
    ids=["touching", "reversed", "unequal", "overlap", "same", "no_rows", "far_apart", "gap"],
)
def test_period_layouts_match_the_exact_oracle(db, this, last, executes):
    kinds = {"hrv": numeric.HRV, "steps": numeric.STEPS, "resting_hr": numeric.RESTING_HR}
    _seed(db, {kinds[metric]: days for metric, days in LAYOUT.items()})
    counted = QueryCounter(db)
    result = get_comparison(
        counted.conn,
        _day(this[0]),
        _day(this[1]),
        _day(last[0]),
        _day(last[1]),
        "This",
        "Last",
        metric_ids=list(LAYOUT),
    )
    # Touching or overlapping periods share one scan. Periods with days between keep two.
    assert (counted.executes, counted.rows_fetched) == (executes, 6)
    for m, (metric, days) in zip(result.metrics, LAYOUT.items(), strict=True):
        sides = [{d: v for d, v in days.items() if lo <= d <= hi} for lo, hi in (this, last)]
        now, then = (_exact_mean(metric, side) if side else None for side in sides)
        delta = None if now is None or then is None else now - then
        direction = "flat" if not delta else "up" if delta > 0 else "down"
        coverage = (len(sides[0]), this[1] - this[0] + 1, len(sides[1]), last[1] - last[0] + 1)
        _assert_metric(m, (now, then, delta, direction), coverage)


def test_touching_periods_split_by_local_day_across_a_dst_change(db):
    # New York skips from 02:00 to 03:00 on 10 March. Late evening readings fall on the next
    # UTC day, and the first and last readings fall just outside the two periods.
    tz = "America/New_York"
    local = [
        (datetime(2024, 3, 7, 23, 59), 5000.0),
        (datetime(2024, 3, 8, 12), 10.0),
        (datetime(2024, 3, 9, 23, 30), 100.0),
        (datetime(2024, 3, 10, 0, 30), 200.0),
        (datetime(2024, 3, 10, 3, 30), 50.0),
        (datetime(2024, 3, 11, 23, 59), 7.0),
        (datetime(2024, 3, 12, 0, 1), 1000.0),
    ]
    zone = ZoneInfo(tz)
    numeric.insert_rows(
        db,
        [
            (numeric.STEPS, t.replace(tzinfo=zone).astimezone(UTC).replace(tzinfo=None), v)
            for t, v in local
        ],
    )
    this, last = (date(2024, 3, 10), date(2024, 3, 11)), (date(2024, 3, 8), date(2024, 3, 9))
    counted = QueryCounter(db)
    (steps,) = get_comparison(
        counted.conn, *this, *last, "This", "Last", tz=tz, metric_ids=["steps"]
    ).metrics
    _assert_metric(steps, (128.5, 55.0, 73.5, "up"), (2, 2, 2, 2), "observed_day_mean")
    assert (counted.executes, counted.rows_fetched) == (1, 2)


@pytest.mark.parametrize(
    ("exact_sides", "include_uniform_value", "scaled"),
    [
        (-1, False, False),
        (3, False, False),
        (1, False, True),
        (2, True, False),
    ],
)
def test_exact_sql_takes_one_or_two_spans_and_no_other_option(
    exact_sides: int,
    include_uniform_value: bool,
    scaled: bool,
):
    with pytest.raises(ValueError, match="Exact totals"):
        _sql_numeric_buckets(
            0,
            ("steps",),
            False,
            exact_sides=exact_sides,
            include_uniform_value=include_uniform_value,
            scaled=scaled,
        )


@pytest.mark.parametrize(
    "corrupt",
    [
        lambda rows: rows[1:],
        lambda rows: [*rows, rows[0]],
        lambda rows: [rows[0], rows[0]],
    ],
    ids=["dropped_row", "extra_duplicate_row", "replaced_duplicate_row"],
)
def test_exact_totals_reject_missing_or_duplicate_metric_span(
    db,
    corrupt: FetchAllTransform,
):
    counted = QueryCounter(db, on_fetchall=corrupt)
    with pytest.raises(RuntimeError, match="every metric and span"):
        _exact_totals(counted.conn, [numeric.HRV, numeric.STEPS], [(_day(1), _day(2))], "UTC")


def test_a_skipped_local_day_keeps_its_row_and_reads_no_other_date(db):
    # Samoa skipped 30 December 2011, so its scan widens over 29 December (UTC-10). A
    # reading at noon on 29 December must stay out, and the empty day still gets a row.
    numeric.insert_rows(db, [(numeric.STEPS, datetime(2011, 12, 29, 22), 5.0)])
    day = date(2011, 12, 30)
    counted = QueryCounter(db)
    totals = _exact_totals(counted.conn, [numeric.STEPS], [(day, day)], "Pacific/Apia")
    assert totals == {(0, 0): (None, None, None, None, 0)}
    assert (counted.executes, counted.rows_fetched) == (1, 1)
