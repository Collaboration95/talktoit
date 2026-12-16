"""Single-thread synthetic benchmark and ZoneInfo parity oracle for numeric queries.

From backend, run `python -m tests.bench.bench_numeric_timezones --rows 20000 --repeats 5`.
Each JSON line reports a warmed median and input rows per second. Rows count the
seeded metric(s), including nulls and out-of-window observations. The Python
oracle reads those rows only outside the timed section.
"""

import argparse
import json
import math
import statistics
import time
from datetime import UTC, date, datetime, timedelta
from fractions import Fraction
from functools import partial
from zoneinfo import ZoneInfo

import duckdb

from app.analytics.metric_catalog import METRIC_CATALOG
from app.db.aggregations import DEFAULT_TZ, METRIC_AGGREGATION
from app.db.queries import get_comparison, get_trend
from app.db.schema import SQL_CREATE_TABLES, rebuild_indexes

STEPS = "HKQuantityTypeIdentifierStepCount"
RESTING_HR = "HKQuantityTypeIdentifierRestingHeartRate"
HRV = "HKQuantityTypeIdentifierHeartRateVariabilitySDNN"
_ROWS_SQL = "SELECT start_date, value FROM records WHERE type = ? AND value IS NOT NULL"
_RANGE_SQL = """INSERT INTO records (id, type, source_name, start_date, end_date, value)
WITH r AS (SELECT ? + i AS id, i, ?::TIMESTAMP + to_microseconds(
    CAST(hash(i + ?) % CAST(? AS UBIGINT) AS BIGINT)) AS ts FROM range(?) t(i))
SELECT id, ?, 'Watch', ts, ts, CASE WHEN i % 29 = 0 THEN NULL
    WHEN date_diff('day', ?::TIMESTAMP, ts) % 17 = 5 THEN 0.0
    ELSE ? + ((i * 37) % 80) * 0.1 + IF(ts >= ?::TIMESTAMP, ?, 0.0) END
FROM r WHERE date_diff('day', ?::TIMESTAMP, ts) % 11 != 3"""
_UNNEST_SQL = """INSERT INTO records (id, type, source_name, start_date, end_date, value)
WITH u AS (SELECT unnest(?::VARCHAR[]) AS t, unnest(?::TIMESTAMP[]) AS ts, unnest(?::DOUBLE[]) AS v)
SELECT ? + row_number() OVER () - 1, t, 'Watch', ts, ts, v FROM u"""
# Case, zone, local start/end/split, UTC transition or midnight, hash salt, sparse cap.
CASES = (
    ("singapore", "Asia/Singapore", "2024-01-01/2024-12-31/2024-07-01", "2024-06-30T16:00", 11, 0),
    ("ny_dst", "America/New_York", "2024-01-01/2024-12-31/2024-07-01", "2024-11-03T06:00", 23, 0),
    ("kathmandu", "Asia/Kathmandu", "1985-10-01/1986-03-31/1986-01-01", "1985-12-31T18:30", 37, 0),
    ("apia_2011", "Pacific/Apia", "2011-11-01/2012-02-29/2012-01-01", "2011-12-30T10:00", 53, 0),
    ("sparse", "America/New_York", "2024-01-01/2024-12-31/2024-07-01", "2024-11-03T06:00", 71, 20),
)


def insert_rows(conn, rows, start_id=1):
    columns = [list(column) for column in zip(*rows, strict=True)]
    conn.execute(_UNNEST_SQL, [*columns, start_id])


def is_close(a, b):
    if a is None or b is None:
        return a is b
    return a == 0.0 if b == 0.0 else math.isclose(a, b, rel_tol=1e-13)


def _local_rows(conn, apple_type, tz, lo, hi):
    # A rollback across midnight can make a single local day non-contiguous in UTC.
    zone = ZoneInfo(tz)
    for ts, val in conn.execute(_ROWS_SQL, [apple_type]).fetchall():
        day = ts.replace(tzinfo=UTC).astimezone(zone).date()
        if lo <= day <= hi:
            yield day, float(val)


def oracle_trend(conn, metric_id, gran, start, end, agg=None, tz=DEFAULT_TZ):
    def label(day):
        if gran == "week":
            year, week, _ = day.isocalendar()
            return f"{year}-W{week:02}"
        return day.isoformat()[:7] if gran == "month" else day.isoformat()

    mode = agg or METRIC_AGGREGATION.get(metric_id, "avg")
    grouped = {label(start + timedelta(days=i)): [] for i in range((end - start).days + 1)}
    for day, val in _local_rows(conn, metric_id, tz, start, end):
        grouped[label(day)].append(val)
    return [
        (key, math.fsum(vals) / (1 if mode == "sum" else len(vals)) if vals else None)
        for key, vals in grouped.items()
    ]


def oracle_comparison(conn, metric_ids, this_start, this_end, last_start, last_end, tz=DEFAULT_TZ):
    out = []
    for metric in dict.fromkeys(metric_ids):
        definition = METRIC_CATALOG[metric]
        label = "Steps per observed day" if metric == "steps" else definition.label
        row: dict[str, object] = {"label": label}
        means: list[float | None] = []
        for side, lo, hi in (("this", this_start, this_end), ("last", last_start, last_end)):
            samples = list(_local_rows(conn, definition.apple_types[0], tz, lo, hi))
            observed = len({day for day, _ in samples})
            divisor = observed if metric == "steps" else len(samples)
            mean = (
                float(sum((Fraction(v) for _, v in samples), Fraction()) / divisor)
                if samples
                else None
            )
            means.append(mean)
            row[f"{side}_value"] = mean
            row[f"{side}_observed_days"] = observed
            row[f"{side}_requested_days"] = (hi - lo).days + 1
        current, previous = means
        delta = None if current is None or previous is None else current - previous
        row["delta"] = delta
        row["direction"] = "flat" if not delta else ("up" if delta > 0 else "down")
        out.append(row)
    return out


def check_trend_parity(actual, expected):
    assert [p.bucket for p in actual.series] == [b for b, _ in expected], "bucket labels differ"
    for pt, (b, want) in zip(actual.series, expected, strict=True):
        assert is_close(pt.value, want), f"{b}: got {pt.value!r}, want {want!r}"


def check_comparison_parity(actual, expected):
    assert len(actual.metrics) == len(expected), "metric count differs"
    for metric, row in zip(actual.metrics, expected, strict=True):
        for field, want in row.items():
            got = getattr(metric, field)
            matches = is_close(got, want) if isinstance(want, float) else got == want
            assert matches, f"{metric.label}.{field}: got {got!r}, want {want!r}"


def _seed_case(conn, start, end, split, pivot, salt, cap, rows):
    lo = datetime.combine(start - timedelta(days=1), datetime.min.time())
    mid = datetime.combine(split, datetime.min.time())
    span_us = (end - start + timedelta(days=3)) // timedelta.resolution
    ns = min(rows, cap) if cap else rows
    nh = max(1, ns // 2)
    conn.execute(_RANGE_SQL, [1, lo, salt, span_us, ns, STEPS, lo, 10.0, mid, 5.0, lo])
    conn.execute(_RANGE_SQL, [ns + 1, lo, salt + 997, span_us, nh, HRV, lo, 42.0, mid, 6.0, lo])
    s_pts = ((-1e-6, 12.5), (0, 0.0), (1800, 14.25), (10800, 18.75))
    h_pts = ((-1800, 48.1), (900, 52.1), (1800, 52.1), (3600, None))
    piv = [(STEPS, pivot + timedelta(seconds=s), v) for s, v in s_pts]
    piv += [(HRV, pivot + timedelta(seconds=s), v) for s, v in h_pts]
    insert_rows(conn, piv, ns + nh + 1)
    rebuild_indexes(conn)
    cnts = dict(conn.execute("SELECT type, COUNT(*) FROM records GROUP BY type").fetchall())
    return int(cnts.get(STEPS, 0)), int(cnts.get(STEPS, 0) + cnts.get(HRV, 0))


def _run_op(case, op, n_in, repeats, fn, oracle_fn, check_fn):
    res, ts = fn(), []
    for _ in range(repeats):
        t0 = time.perf_counter()
        res = fn()
        ts.append((time.perf_counter() - t0) * 1e3)
    med = statistics.median(ts)
    row = {"case": case, "op": op, "rows": n_in, "median_ms": round(med, 3), "ok": True}
    row["rows_per_sec"] = round(n_in / (med / 1e3), 1) if med > 0 else 0.0
    try:
        check_fn(res, oracle_fn())
    except AssertionError as exc:
        row["ok"], row["error"] = False, str(exc)
    print(json.dumps(row))
    return row["ok"]


def main(argv=None):
    ap = argparse.ArgumentParser(description="Numeric timezone benchmark and parity check.")
    ap.add_argument("--rows", type=int, default=20000, help="Step candidates before gaps and edges")
    ap.add_argument("--repeats", type=int, default=5, help="Timed calls after one warmup")
    args = ap.parse_args(argv)
    if args.rows < 1 or args.repeats < 1:
        ap.error("--rows and --repeats must be positive")
    if not __debug__:
        ap.error("Parity checks require Python assertions. Run without -O.")
    ok, mids = True, ["steps", "hrv"]
    for name, tz, dates, piv_s, salt, cap in CASES:
        start, end, split = (date.fromisoformat(x) for x in dates.split("/"))
        pivot, l_end = datetime.fromisoformat(piv_s), split - timedelta(days=1)
        with duckdb.connect(":memory:", config={"threads": 1}) as conn:
            conn.execute(SQL_CREATE_TABLES)
            sn, cn = _seed_case(conn, start, end, split, pivot, salt, cap, args.rows)
            for g in ("day", "week", "month"):
                fn = partial(get_trend, conn, STEPS, g, start, end, tz=tz)
                orf = partial(oracle_trend, conn, STEPS, g, start, end, tz=tz)
                ok &= _run_op(name, f"trend_{g}", sn, args.repeats, fn, orf, check_trend_parity)
            cfn = partial(
                get_comparison, conn, split, end, start, l_end, "T", "L", tz=tz, metric_ids=mids
            )
            cor = partial(oracle_comparison, conn, mids, split, end, start, l_end, tz=tz)
            ok &= _run_op(name, "comparison", cn, args.repeats, cfn, cor, check_comparison_parity)
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
