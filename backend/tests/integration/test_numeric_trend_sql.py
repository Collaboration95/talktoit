"""Numeric trends match the frozen pre-SQL Python oracle, not a SQL replica."""

from datetime import UTC, date, datetime, timedelta
from typing import Literal
from zoneinfo import ZoneInfo

import duckdb
import pytest

from app.db.aggregations import (
    METRIC_AGGREGATION,
    METRIC_META,
    bucket_key,
    generate_buckets,
    utc_bounds,
)
from app.db.queries import energy_to_kj_sql, get_comparison, get_trend
from app.db.schema import SQL_CREATE_TABLES
from app.models.templates import TrendChartData, TrendPoint
from tests.numeric_support import QueryCounter

STEPS = "HKQuantityTypeIdentifierStepCount"
HR = "HKQuantityTypeIdentifierRestingHeartRate"
ENERGY = "HKQuantityTypeIdentifierActiveEnergyBurned"


def python_oracle(db, metric_id, granularity, start, end, aggregation=None, tz="Asia/Singapore"):
    # Frozen algorithm from 4c451b1, queries.py::get_trend. Keep observation
    # transfer, Python zoneinfo conversion and ordered accumulation independent.
    rows = db.execute(
        """SELECT start_date, value FROM records
        WHERE type = ? AND start_date >= ? AND start_date < ? AND value IS NOT NULL
        ORDER BY start_date""",
        [metric_id, *utc_bounds(start, end, tz)],
    ).fetchall()
    bucket_values = {}
    for start_date_utc, value in rows:
        local_dt = start_date_utc.replace(tzinfo=UTC).astimezone(ZoneInfo(tz))
        key = bucket_key(local_dt.date(), granularity)
        bucket_values.setdefault(key, []).append(float(value))
    agg = aggregation or METRIC_AGGREGATION.get(metric_id, "avg")
    aggregated = {}
    for key, vals in bucket_values.items():
        aggregated[key] = sum(vals) if agg == "sum" else sum(vals) / len(vals)
    label, unit = METRIC_META.get(metric_id, (metric_id, ""))
    return TrendChartData(
        title=f"{label} Trend",
        metric_label=label,
        metric_unit=unit,
        granularity=granularity,
        series=[
            TrendPoint(bucket=b, value=aggregated.get(b))
            for b in generate_buckets(start, end, granularity)
        ],
    )


@pytest.fixture
def db():
    conn = duckdb.connect(":memory:")
    conn.execute(SQL_CREATE_TABLES)
    yield conn
    conn.close()


WINDOWS = [
    ("Asia/Singapore", "2020-12-30", "2021-01-06"),  # ISO week year != calendar year
    ("Asia/Singapore", "2024-02-27", "2024-03-03"),  # leap/month boundary
    ("America/New_York", "2024-03-09", "2024-03-12"),  # DST gap
    ("America/New_York", "2024-11-02", "2024-11-05"),  # DST fold
    ("Asia/Kathmandu", "2024-06-01", "2024-06-05"),  # fractional offset
    ("Australia/Lord_Howe", "2024-10-05", "2024-10-08"),  # half-hour DST
]


@pytest.mark.parametrize(("tz", "first", "last"), WINDOWS)
@pytest.mark.parametrize("granularity", ["day", "week", "month"])
@pytest.mark.parametrize("aggregation", [None, "sum", "avg"])
@pytest.mark.parametrize("metric_id", [STEPS, HR, ENERGY, "unknown_metric"])
def test_trend_matches_python_oracle(db, tz, first, last, granularity, aggregation, metric_id):
    start, end = date.fromisoformat(first), date.fromisoformat(last)
    lo, hi = utc_bounds(start, end, tz)
    # Exact half-open edges, subsecond precision, repeated and nonuniform
    # observations, genuine zeros, null-only days and entirely absent days.
    samples = [
        (lo - timedelta(microseconds=1), 999999, "count"),
        (lo, 0, "count"),
        (lo + timedelta(minutes=90), 0, "count"),
        (lo + timedelta(days=1, hours=6), 1.25, "kcal"),
        (lo + timedelta(days=1, hours=6, minutes=30), 2.5, "kJ"),
        (lo + timedelta(days=1, hours=7), 9.125, "other"),
        (hi - timedelta(microseconds=1), 3.75, "ms"),
        (hi, 999999, "count"),
        (lo + timedelta(days=2, hours=12), None, "count"),
    ]
    # Include both repeated 01:30 instants in the NY fold, both sides of the
    # spring gap, and the half-hour change on Lord Howe. Zoneinfo is the oracle.
    samples.extend(
        (lo + timedelta(hours=hour, minutes=30), 0.1 * hour, "count")
        for hour in (24, 25, 26, 27, 28)
    )
    # Reverse insert order makes order-independent SQL grouping face the same
    # chronological Python oracle; known metrics use canonical units for the
    # frozen oracle, then incompatible mixed-unit rows are added before get_trend.
    canonical = {STEPS: "count", HR: "count/min", ENERGY: "kJ"}.get(metric_id)
    db.executemany(
        """INSERT INTO records (id, type, source_name, start_date, end_date, value, unit)
        VALUES (?, ?, 'Watch', ?, ?, ?, ?)""",
        [
            (i, metric_id, ts, ts, value, canonical or unit)
            for i, (ts, value, unit) in enumerate(reversed(samples))
        ],
    )
    expected = python_oracle(db, metric_id, granularity, start, end, aggregation, tz)
    if metric_id in (STEPS, HR):
        db.executemany(
            """INSERT INTO records (id, type, source_name, start_date, end_date, value, unit)
            VALUES (?, ?, 'Watch', ?, ?, ?, ?)""",
            [
                (i, metric_id, ts, ts, value, unit)
                for i, (ts, value, unit) in enumerate(reversed(samples), start=len(samples))
                if unit != canonical
            ],
        )
    actual = get_trend(db, metric_id, granularity, start, end, aggregation, tz)
    assert actual.model_dump(exclude={"series"}) == expected.model_dump(exclude={"series"})
    assert [p.bucket for p in actual.series] == [p.bucket for p in expected.series]
    for found, wanted in zip(actual.series, expected.series, strict=True):
        assert found.value == (
            pytest.approx(wanted.value, rel=1e-13) if wanted.value is not None else None
        )
    if granularity == "day":
        assert actual.series[0].value == 0
        assert any(p.value is None for p in actual.series)


@pytest.mark.parametrize("granularity", ["day", "week", "month"])
def test_empty_trend_preserves_null_buckets_and_metadata(db, granularity):
    start, end = date(2024, 1, 29), date(2024, 2, 4)
    assert get_trend(db, STEPS, granularity, start, end) == python_oracle(
        db, STEPS, granularity, start, end
    )


@pytest.mark.parametrize(
    ("tz", "first", "last"),
    [
        ("UTC", "2024-06-01", "2024-06-03"),
        ("America/St_Johns", "2024-06-01", "2024-06-03"),  # negative fractional offset
        ("America/New_York", "2024-01-01", "2024-12-31"),  # both endpoints in standard time
        ("America/New_York", "2010-01-01", "2024-12-31"),  # long-window fallback
    ],
)
def test_trend_respects_summer_midnight_inside_window(db, tz, first, last):
    start, end = date.fromisoformat(first), date.fromisoformat(last)
    midnight = utc_bounds(date(2024, 6, 2), date(2024, 6, 2), tz)[0]
    before = midnight - timedelta(microseconds=1)
    db.executemany(
        """INSERT INTO records (id, type, source_name, start_date, end_date, value)
        VALUES (?, ?, 'Watch', ?, ?, ?)""",
        [(1, STEPS, before, before, 3), (2, STEPS, midnight, midnight, 7)],
    )
    actual = get_trend(db, STEPS, "day", start, end, tz=tz)
    assert {p.bucket: p.value for p in actual.series if p.value is not None} == {
        "2024-06-01": 3,
        "2024-06-02": 7,
    }


def test_comparison_of_identical_fractional_readings_stays_flat(db):
    # Ordinary floating-point accumulation can introduce a false delta when
    # the two periods contain different numbers of identical observations.
    db.execute(
        """INSERT INTO records (id, type, source_name, start_date, end_date, value)
        SELECT i, 'HKQuantityTypeIdentifierHeartRateVariabilitySDNN', 'Watch', stamp, stamp, 48.1
        FROM (
            SELECT i, TIMESTAMP '2024-01-01' + IF(i < 300, 0, 1) * INTERVAL '1 day' AS stamp
            FROM range(900) t(i)
        )"""
    )
    earlier, later = date(2024, 1, 1), date(2024, 1, 2)
    result = get_comparison(
        db, later, later, earlier, earlier, "Later", "Earlier", metric_ids=["hrv"]
    )
    metric = result.metrics[0]
    assert metric.this_value == metric.last_value == 48.1
    assert metric.direction == "flat" and metric.delta == 0


def test_trend_and_comparison_transfer_only_bucket_rows(db):
    db.execute(
        """INSERT INTO records (id, type, source_name, start_date, end_date, value)
        SELECT i, ?, 'Watch', TIMESTAMP '2023-12-31 16:00:00' + i * INTERVAL '1 minute',
        TIMESTAMP '2023-12-31 16:00:00' + i * INTERVAL '1 minute', 1 FROM range(10000) t(i)""",
        [STEPS],
    )

    counted = QueryCounter(db)
    result = get_trend(counted.conn, STEPS, "week", date(2024, 1, 1), date(2024, 1, 7))
    assert [p.value for p in result.series] == [10000]
    assert counted.rows_fetched == 1

    counted = QueryCounter(db)
    comparison = get_comparison(
        counted.conn,
        date(2024, 1, 4),
        date(2024, 1, 7),
        date(2024, 1, 1),
        date(2024, 1, 3),
        "Later",
        "Earlier",
        metric_ids=["steps"],
    )
    steps = comparison.metrics[0]
    assert (steps.this_observed_days, steps.last_observed_days) == (4, 3)
    assert (steps.this_value, steps.last_value) == ((10000 - 3 * 1440) / 4, 1440)
    assert (steps.delta, steps.direction) == (-20.0, "down")
    assert counted.rows_fetched == 2  # One exact totals row per period.


def _insert_energy(db, rows):
    db.executemany(
        """INSERT INTO records (id, type, source_name, start_date, end_date, value, unit)
        VALUES (?, ?, 'Watch', ?, ?, ?, ?)""",
        [(i, ENERGY, ts, ts, val, unit) for i, (ts, val, unit) in enumerate(rows, start=1)],
    )


def test_energy_trend_converts_mixed_units_aliases_zero_and_invalid(db):
    # Mon 2024-06-03..Sat 2024-06-08 (2024-W23 / 2024-06): mixed units, aliases, 0, invalid, empty.
    start, end = date(2024, 6, 3), date(2024, 6, 8)
    base = utc_bounds(start, start, "Asia/Singapore")[0] + timedelta(hours=8)
    by_day = [
        (0, [(100, "kcal"), (1000, "cal"), (20, "kJ"), (99, "junk"), (50, None), (None, "kcal")]),
        (1, [(2, "KCAL"), (3, "Kilocalorie"), (5, "kilocalories"), (500, "CAL")]),
        (1, [(10, "kj"), (25, "Kilojoule"), (35, "KILOJOULES"), (77, "")]),
        (2, [(0, "kJ"), (100, "kJ")]),
        (3, [(0, "kcal"), (99, "junk")]),
        (4, [(99, "btu"), (50, None), (0, ""), (None, "kcal")]),
    ]
    flat = [(d, v, u) for d, items in by_day for v, u in items]
    _insert_energy(
        db, [(base + timedelta(days=d, minutes=i), v, u) for i, (d, v, u) in enumerate(flat)]
    )
    counted = QueryCounter(db)
    daily_sum = get_trend(counted.conn, ENERGY, "day", start, end)
    assert daily_sum.metric_unit == "kJ" and counted.rows_fetched == 4
    for series, expected in (
        (daily_sum.series, [442.584, 113.932, 100.0]),
        (get_trend(db, ENERGY, "day", start, end, "avg").series, [147.528, 16.276, 50.0]),
    ):
        vals = [p.value for p in series]
        assert vals[:3] == pytest.approx(expected, rel=1e-12) and vals[3:] == [0.0, None, None]
    granularities: tuple[Literal["week", "month"], ...] = ("week", "month")
    aggregations: tuple[tuple[Literal["sum", "avg"], float], ...] = (
        ("sum", 656.516),
        ("avg", 656.516 / 13),
    )
    for gran in granularities:
        for agg, want in aggregations:
            vals = [p.value for p in get_trend(db, ENERGY, gran, start, end, agg).series]
            assert vals == pytest.approx([want], rel=1e-12)
    empty, bad_day = QueryCounter(db), date(2024, 6, 7)
    assert [p.value for p in get_trend(empty.conn, ENERGY, "day", bad_day, bad_day).series] == [
        None
    ]
    assert empty.rows_fetched == 0


@pytest.mark.parametrize(
    ("first", "last", "want_sum", "want_avg"),
    [
        ("2009-10-31", "2009-10-31", 438.4, 219.2),
        ("1998-01-01", "2009-10-31", 438.4, 219.2),  # >10y ICU fallback + fold
        ("2009-11-01", "2009-11-01", 46.024, 23.012),
    ],
)
def test_energy_trend_st_johns_midnight_fold(db, first, last, want_sum, want_avg):
    start, end = date.fromisoformat(first), date.fromisoformat(last)
    # 02:29:59.999999Z & 02:31:00Z -> Oct 31; 02:30:00Z & 03:30:00Z -> Nov 1 (both in 2009-W44).
    samples = [("02:29:59.999999", 100, "kcal"), ("02:30:00", 1000, "cal"), ("02:31:00", 20, "kJ")]
    samples += [("02:31:00", 99, "junk"), ("03:30:00", 10, "kcal"), ("03:30:00", 50, None)]
    _insert_energy(db, [(datetime.fromisoformat(f"2009-11-01T{t}"), v, u) for t, v, u in samples])
    cases: tuple[tuple[Literal["day", "week"], Literal["sum", "avg"], str, float], ...] = (
        ("day", "sum", last, want_sum),
        ("day", "avg", last, want_avg),
        ("week", "sum", "2009-W44", want_sum),
    )
    for gran, agg, bucket, want in cases:
        trend = get_trend(db, ENERGY, gran, start, end, agg, tz="America/St_Johns")
        observed = {p.bucket: p.value for p in trend.series if p.value is not None}
        assert observed == {bucket: pytest.approx(want, rel=1e-12)}


@pytest.mark.parametrize(
    ("unit", "raw_value", "expected_kj"),
    [
        ("Cal", 500.0, 2092.0),
        ("Cal", 0.0, 0.0),
        ("Cal", None, None),
        ("cal", 1000.0, 4.184),
        ("CAL", 500.0, 2.092),
        ("cAl", 500.0, 2.092),
        (" Cal ", 500.0, None),
        ("\tCal\n", 500.0, None),
        ("\u00a0Cal\u00a0", 500.0, None),
        (" cal ", 500.0, None),
        (" kJ ", 999.0, None),
        ("J", 4184.0, 4.184),
        ("J", 0.0, 0.0),
        ("J", None, None),
        ("j", 4184.0, None),
        (" J ", 4184.0, None),
        ("\tJ\n", 4184.0, None),
        ("\u00a0J\u00a0", 4184.0, None),
        ("joule", 4184.0, None),
        ("joules", 4184.0, None),
    ],
)
def test_energy_to_kj_sql_matches_exact_symbols_and_baseline_whitespace(
    db, unit, raw_value, expected_kj
):
    sql = f"SELECT {energy_to_kj_sql('u', 'v')} FROM (SELECT ?::VARCHAR AS u, ?::DOUBLE AS v)"  # noqa: S608
    row = db.execute(sql, [unit, raw_value]).fetchone()
    assert row is not None
    got = row[0]
    if expected_kj is None:
        assert got is None
    else:
        assert got == pytest.approx(expected_kj, rel=1e-12)
