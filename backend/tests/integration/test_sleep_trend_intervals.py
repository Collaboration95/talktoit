"""Check sleep coverage and record-start dates against a local-date and elapsed-time oracle."""

from __future__ import annotations

import random
from datetime import UTC, date, datetime, timedelta
from zoneinfo import ZoneInfo

import duckdb
import pytest

from app.db.queries import get_sleep_trend
from app.models.templates import TrendChartData

_SG = ZoneInfo("Asia/Singapore")
_SLEEP = "HKCategoryTypeIdentifierSleepAnalysis"
_MAX_END = datetime(9999, 12, 31, 15, 59, 59, 999999)
_BAD_END = _MAX_END + timedelta.resolution
_GRANULARITIES = ("day", "week", "month")


def _row(
    start,
    end,
    source: str | None = "Watch",
    record_type=_SLEEP,
    *,
    label: str | None = "AsleepCore",
):
    return record_type, source, start, end, label


def _june(day, hour, minute=0, second=0, microsecond=0):
    return datetime(2026, 6, day, hour, minute, second, microsecond)


def _label(d: date, granularity: str) -> str:
    if granularity == "day":
        return d.isoformat()
    if granularity == "week":
        year, week, _ = d.isocalendar()
        return f"{year}-W{week:02d}"
    return f"{d:%Y-%m}"


def _oracle(rows, start, end, granularity):
    """Assign local start dates independently, then union elapsed UTC intervals."""
    lower, upper = (
        datetime(d.year, d.month, d.day, tzinfo=_SG).astimezone(UTC).replace(tzinfo=None)
        for d in (start, end + timedelta(days=1))
    )
    buckets: dict[str, list[tuple[datetime, datetime]]] = {}
    start_days: dict[str, set[date]] = {}
    for record_type, source, start_utc, end_utc, _ in rows:
        if record_type != _SLEEP or source in (None, "AutoSleep"):
            continue
        if not (isinstance(start_utc, datetime) and isinstance(end_utc, datetime)):
            continue
        if not (lower <= start_utc < upper and start_utc <= end_utc <= _MAX_END):
            continue
        local_start = start_utc.replace(tzinfo=UTC).astimezone(_SG)
        key = _label(local_start.date(), granularity)
        buckets.setdefault(key, []).append((start_utc, end_utc))
        start_days.setdefault(key, set()).add(local_start.date())
    totals = {}
    for k, spans in buckets.items():
        merged: list[list[datetime]] = []
        for s, e in sorted(spans):
            if not merged or s > merged[-1][1]:
                merged.append([s, e])
            elif e > merged[-1][1]:
                merged[-1][1] = e
        totals[k] = sum((e - s).total_seconds() / 3600 for s, e in merged)
    labels = dict.fromkeys(
        _label(start + timedelta(days=i), granularity) for i in range((end - start).days + 1)
    )
    # Day buckets omit the count: a measured day always started on itself.
    counts = {} if granularity == "day" else {k: len(v) for k, v in start_days.items()}
    return [(k, totals.get(k), counts.get(k)) for k in labels]


def _check(rows, start, end, granularity):
    expected = _oracle(rows, start, end, granularity)
    with duckdb.connect(":memory:", config={"threads": 1}) as conn:
        conn.execute(
            "CREATE TABLE records (type VARCHAR, source_name VARCHAR, "
            "start_date TIMESTAMP, end_date TIMESTAMP, text_value VARCHAR)"
        )
        if rows:
            conn.executemany("INSERT INTO records VALUES (?, ?, ?, ?, ?)", rows)
        result = get_sleep_trend(conn, start, end, granularity)
    actual = [(p.bucket, p.value, p.record_start_days) for p in result.series]
    assert actual == expected
    # The Chat payload keeps each count after date-bounded revalidation.
    wire = {**result.model_dump(mode="json"), "start_date": start, "end_date": end}
    assert TrendChartData.model_validate(wire).series == result.series
    return {bucket: value for bucket, value, _ in actual}


@pytest.mark.parametrize("granularity", _GRANULARITIES)
def test_edges_sources_invalid_ends_and_zero_vs_empty(granularity):
    empty = _check([], date(2026, 6, 1), date(2026, 6, 2), granularity)
    assert set(empty.values()) == {None}
    rows = [
        _row(_june(1, 1), _june(1, 1, 30), "iPhone"),
        _row(_june(1, 1), _june(1, 2), "Apple Watch", label="InBed"),
        _row(_june(1, 1), _june(1, 2), "Oura"),
        _row(_june(1, 1, 15), _june(1, 1, 45), ""),
        _row(_june(1, 2), _june(1, 3, 30), "autosleep", label="Awake"),
        _row(_june(1, 4), _june(1, 5), "AutoSleep "),
        _row(_june(1, 6), _june(1, 12), "AutoSleep"),
        *[_row(s, _june(1, 4)) for s in (None, "-infinity")],
        *[_row(_june(1, 4), e) for e in ("-infinity", _june(1, 3, 59, 59, 999999))],
        _row(_june(2, 2, 0, 0, 1), _june(2, 3), "iPhone"),
        _row(_june(2, 1), _june(2, 2)),
        *[
            _row(_june(3, 1), _june(3, 9), s, t)
            for s, t in (("AutoSleep", _SLEEP), (None, _SLEEP), ("Watch", "HKMindful"))
        ],
        *[_row(_june(3, 2), e) for e in (_june(3, 1, 59, 59, 999999), None, "infinity", _BAD_END)],
        _row(_june(4, 1), _june(4, 1), label=None),
        _row(_june(4, 5), _june(4, 5)),
        _row(_june(4, 1), _june(4, 9), "AutoSleep"),
        _row(_june(5, 10), _MAX_END),
    ]
    values = _check(rows, date(2026, 6, 1), date(2026, 6, 5), granularity)
    if granularity == "day":
        max_hours = (_MAX_END - _june(5, 10)).total_seconds() / 3600
        assert values == {
            "2026-06-01": 3.5,
            "2026-06-02": 1.0 + 3599.999999 / 3600,
            "2026-06-03": None,
            "2026-06-04": 0.0,
            "2026-06-05": max_hours,
        }


def test_precision_sum_and_per_term_division():
    first = [_june(1, 1, i) for i in (2, 0, 1)]
    tiny = [_june(2, 3, i) for i in (4, 2, 0, 3, 1)]
    d3_us = ((900_001, 1_000_000), (500_000, 900_000), (100_000, 500_000))
    rows = [
        *[_row(t, t + timedelta(seconds=1, microseconds=1)) for t in first],
        *[_row(t, t + timedelta.resolution) for t in tiny],
        _row(_june(2, 1), _june(2, 2)),
        *[
            _row(_june(3, 1) + timedelta(microseconds=a), _june(3, 1) + timedelta(microseconds=b))
            for a, b in d3_us
        ],
        _row(_june(4, 15, 59, 59, 999999), _june(4, 16, 0, 0, 1)),
        _row(_june(4, 16), _june(4, 16, 0, 0, 5)),
    ]
    by_day = _check(rows, date(2026, 6, 1), date(2026, 6, 5), "day")
    assert by_day["2026-06-01"] == sum([1.000001 / 3600] * 3) != (3 * 1.000001) / 3600
    terms = [1.0] + [1e-6 / 3600] * 5
    naive = 0.0
    for t in terms:
        naive += t
    assert by_day["2026-06-02"] == sum(terms) != naive
    assert by_day["2026-06-04"] == 2e-6 / 3600
    assert by_day["2026-06-05"] == 5e-6 / 3600


@pytest.mark.parametrize("granularity", _GRANULARITIES)
def test_utc_endpoints_overnight_and_calendar_boundaries(granularity):
    rows = [
        _row(_june(5, 15, 59, 59, 999999), _june(6, 2)),
        _row(_june(5, 16), _june(5, 17)),
        _row(_june(6, 15), _june(6, 23)),
        _row(_june(6, 22), _june(7, 0)),
        _row(_june(7, 15), _june(7, 23)),
        _row(_june(7, 22), _june(8, 0)),
        _row(_june(9, 15, 59, 59, 999999), _june(9, 23, 59, 59, 999999)),
        # If admitted at the exclusive end, this would extend the week and month.
        _row(_june(9, 16), _june(10, 2)),
    ]
    want = {
        "day": {"2026-06-06": 9.0, "2026-06-07": 10.0, "2026-06-08": 2.0, "2026-06-09": 8.0},
        "week": {"2026-W23": 18.0, "2026-W24": 10.0},
        "month": {"2026-06": 27.0},
    }
    assert _check(rows, date(2026, 6, 6), date(2026, 6, 9), granularity) == want[granularity]


@pytest.mark.parametrize("granularity", _GRANULARITIES)
@pytest.mark.parametrize(
    ("start", "end"),
    [
        (date(2026, 6, 29), date(2026, 7, 2)),
        (date(2025, 12, 30), date(2026, 1, 2)),
        (date(2026, 12, 31), date(2027, 1, 4)),
        (date(2026, 12, 31), date(2026, 12, 31)),
    ],
)
def test_partial_calendar_buckets(start, end, granularity):
    # Cover both sides of each requested range, including ISO weeks 53 and 1.
    first = datetime(start.year, start.month, start.day) - timedelta(days=1)
    starts = [first + timedelta(hours=12 * i) for i in range(2 * ((end - start).days + 3))]
    _check([_row(t, t + timedelta(hours=7)) for t in starts], start, end, granularity)


def test_reversed_date_range_raises():
    with (
        duckdb.connect(":memory:") as conn,
        pytest.raises(ValueError, match="start must not be after"),
    ):
        get_sleep_trend(conn, date(2026, 6, 2), date(2026, 6, 1), "day")


@pytest.mark.parametrize("granularity", _GRANULARITIES)
def test_pre_1982_rollback_reordering_and_1981_shift(granularity):
    reordered = [
        _row(datetime(1945, 9, 11, 14), datetime(1945, 9, 11, 14, 40)),
        _row(datetime(1945, 9, 11, 15), datetime(1945, 9, 11, 15, 40)),
    ]
    # At the rollback, the later UTC start appears first in local wall time.
    merged = _check(reordered, date(1945, 9, 11), date(1945, 9, 11), granularity)
    assert list(merged.values()) == [80 / 60]
    rows_45 = [
        _row(datetime(1945, 9, 10, 14, 59, 59, 999999), datetime(1945, 9, 10, 16)),
        _row(datetime(1945, 9, 11, 14, 30), datetime(1945, 9, 11, 15, 30)),
        _row(datetime(1945, 9, 11, 16, 10), datetime(1945, 9, 11, 16, 25)),
        _row(datetime(1945, 9, 11, 16, 30), datetime(1945, 9, 11, 18)),
    ]
    by_45 = _check(rows_45, date(1945, 9, 10), date(1945, 9, 12), granularity)
    if granularity == "day":
        # The local clock moved backwards, but 60 and 15 minutes elapsed.
        assert by_45["1945-09-11"] == 1.25
    rows_81 = [
        _row(datetime(1981, 12, 30, 16, 29, 59, 999999), datetime(1981, 12, 30, 17, 30)),
        _row(datetime(1981, 12, 31, 15), datetime(1981, 12, 31, 17)),
        _row(datetime(1981, 12, 31, 15, 59, 59, 999999), datetime(1981, 12, 31, 16, 30)),
        _row(datetime(1981, 12, 31, 16), datetime(1981, 12, 31, 18)),
    ]
    by_81 = _check(rows_81, date(1981, 12, 30), date(1982, 1, 1), granularity)
    if granularity == "day":
        assert by_81["1981-12-31"] == 2.0
        assert by_81["1982-01-01"] == 2.0


@pytest.mark.parametrize("seed", [11, 29])
@pytest.mark.parametrize("granularity", _GRANULARITIES)
def test_deterministic_shuffled_random(seed, granularity):
    rng = random.Random(seed)  # noqa: S311
    sources = ("Apple Watch", "iPhone", "Oura", "autosleep", "AutoSleep", None)
    pool = [datetime(2026, 5, 23) + timedelta(hours=rng.randrange(25 * 24)) for _ in range(30)]
    rows = []
    for i in range(90):
        s = rng.choice(pool) + timedelta(microseconds=rng.choice((0, 0, 1, 500_000, 999_999)))
        k = i % 9
        if k == 2:
            mid = s + timedelta(minutes=rng.choice((15, 45)))
            rows.append(_row(s, mid, rng.choice(sources)))
            s, e = mid + timedelta(microseconds=rng.choice((0, 0, 1))), mid + timedelta(minutes=30)
        elif k == 3:
            e = rng.choice((None, "infinity", "-infinity", _BAD_END))
        else:
            minutes = rng.choice((-1, 0, 10, 45, 480, 1560))
            e = s + timedelta(minutes=minutes, microseconds=rng.choice((0, 1, 7)))
        rows.append(_row(s, e, rng.choice(sources), "HKStep" if i % 19 == 0 else _SLEEP))
    rng.shuffle(rows)
    _check(rows, date(2026, 5, 25), date(2026, 6, 14), granularity)


def test_record_start_days_are_row_invariant_across_sun_mon_overlap():
    overnight = (_june(7, 15), _june(7, 23))  # Sun 23:00 to Mon 07:00 SGT
    rows = [
        _row(*overnight),
        _row(*overnight, label="Awake"),  # coinciding record
        _row(overnight[0], _june(7, 18), label="InBed"),  # same start, shorter
        _row(_june(7, 22), _june(8, 0)),  # Mon 06:00 SGT, overlaps Sunday's record
        _row(_june(4, 17), _june(4, 19)),  # Fri 01:00 SGT
        _row(_june(9, 16), _june(9, 20), "AutoSleep"),
        _row(_june(10, 16), _june(10, 20), None),
        _row(_june(11, 16), _june(11, 15)),  # reversed
    ]
    want = {
        "day": [(f"2026-06-{d:02d}", v, None) for d, v in ((5, 2.0), (7, 8.0), (8, 2.0))],
        "week": [("2026-W23", 10.0, 2), ("2026-W24", 2.0, 1)],
        "month": [("2026-06", 11.0, 3)],
    }
    shuffled = rows * 2
    random.Random(7).shuffle(shuffled)  # noqa: S311
    start, end = date(2026, 6, 1), date(2026, 6, 14)
    for granularity, expected in want.items():
        measured = [p for p in _oracle(rows, start, end, granularity) if p[1] is not None]
        assert measured == expected
        for variant in (rows, rows[::-1], shuffled):
            _check(variant, start, end, granularity)


def test_record_start_days_separate_measured_zero_from_no_records():
    rows = [_row(_june(2, 1), _june(2, 1)), _row(_june(3, 1), _june(3, 1))]
    with duckdb.connect(":memory:", config={"threads": 1}) as conn:
        conn.execute(
            "CREATE TABLE records (type VARCHAR, source_name VARCHAR, "
            "start_date TIMESTAMP, end_date TIMESTAMP, text_value VARCHAR)"
        )
        conn.executemany("INSERT INTO records VALUES (?, ?, ?, ?, ?)", rows)
        weekly = get_sleep_trend(conn, date(2026, 6, 1), date(2026, 6, 14), "week")
        daily = get_sleep_trend(conn, date(2026, 6, 1), date(2026, 6, 3), "day")
    assert weekly.model_dump(mode="json")["series"] == [
        {"bucket": "2026-W23", "value": 0.0, "record_start_days": 2},
        {"bucket": "2026-W24", "value": None},
    ]
    assert all(set(p) == {"bucket", "value"} for p in daily.model_dump(mode="json")["series"])
