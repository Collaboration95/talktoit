"""Workout period totals and changes are exact across decimal and mixed-unit inputs."""

from __future__ import annotations

from collections.abc import Iterator
from datetime import date

import duckdb
import pytest

from app.db.queries import get_comparison, get_period_summary
from app.db.schema import SQL_CREATE_TABLES

THIS, LAST = date(2026, 6, 10), date(2026, 6, 9)
DIST = "HKQuantityTypeIdentifierDistanceWalkingRunning"
ENERGY = "HKQuantityTypeIdentifierActiveEnergyBurned"

type Stat = tuple[str, float, str]
type Workout = tuple[float, str, list[Stat]]


@pytest.fixture
def conn() -> Iterator[duckdb.DuckDBPyConnection]:
    connection = duckdb.connect(":memory:")
    connection.execute(SQL_CREATE_TABLES)
    yield connection
    connection.close()


def _insert(conn: duckdb.DuckDBPyConnection, day: date, workouts: list[Workout]) -> None:
    first_id = conn.execute("SELECT COALESCE(MAX(id), 0) + 1 FROM workouts").fetchone()
    assert first_id is not None
    for offset, (duration, unit, stats) in enumerate(workouts):
        workout_id = first_id[0] + offset
        start = f"{day} {offset // 60:02d}:{offset % 60:02d}:00"
        conn.execute(
            "INSERT INTO workouts VALUES (?, 'Running', ?, ?, 'Watch', NULL, NULL, ?, ?, ?)",
            [workout_id, duration, unit, start, start, start],
        )
        for stat in stats:
            conn.execute(
                "INSERT INTO workout_statistics (workout_id, type, sum, unit) VALUES (?, ?, ?, ?)",
                [workout_id, *stat],
            )


def _change(
    conn: duckdb.DuckDBPyConnection, this: list[Workout], last: list[Workout], label: str
) -> tuple[float | None, float | None, float | None, str]:
    _insert(conn, THIS, this)
    _insert(conn, LAST, last)
    result = get_comparison(conn, THIS, THIS, LAST, LAST, "this", "last", tz="UTC")
    metric = next(metric for metric in result.metrics if metric.label == label)
    return metric.this_value, metric.last_value, metric.delta, metric.direction


@pytest.mark.parametrize(
    ("this", "last", "label", "expected"),
    [
        # Exact 50 m is a half-step of the 0.1 km display, so it must not be 0.04999...
        ([(1, "min", [(DIST, 2550, "m")])], [(1, "min", [(DIST, 2.5, "km")])], "Total Distance",
         (2.55, 2.5, 0.05, "up")),
        ([(1, "min", [(DIST, 2.5, "km")])], [(1, "min", [(DIST, 2000, "m"), (DIST, 0.55, "km")])],
         "Total Distance", (2.5, 2.55, -0.05, "down")),
        ([(1, "min", [(DIST, 1, "mi")])], [(1, "min", [(DIST, 1609.344, "m")])], "Total Distance",
         (1.609344, 1.609344, 0.0, "flat")),
        ([(10, "sec", [])] * 6, [(1, "min", [])], "Total Duration", (1.0, 1.0, 0.0, "flat")),
        ([(10 / 60, "min", [])] * 6, [(1, "min", [])], "Total Duration", (1.0, 1.0, 0.0, "flat")),
        ([(1.4, "min", [])], [(0.4, "min", []), (60, "sec", [])], "Total Duration",
         (1.4, 1.4, 0.0, "flat")),
        ([(0.1, "min", []), (0.2, "min", []), (60, "sec", [])], [(1.3, "min", [])],
         "Total Duration", (1.3, 1.3, 0.0, "flat")),
        ([(0.1, "min", []), (0.2, "min", []), (1.0, "min", [])], [(1.3, "min", [])],
         "Total Duration", (1.3, 1.3, 0.0, "flat")),
        ([(2.3, "min", [])], [(1.8, "min", [])], "Total Duration", (2.3, 1.8, 0.5, "up")),
        ([(2.3, "min", [])], [(1.3, "min", []), (30, "sec", [])], "Total Duration",
         (2.3, 1.8, 0.5, "up")),
        # One-unit changes survive in both directions beside added zero readings.
        ([(61, "sec", [])], [(1, "min", []), (0, "sec", [])], "Total Duration",
         (61 / 60, 1.0, 1 / 60, "up")),
        ([(59, "sec", [])], [(1, "min", [])], "Total Duration",
         (59 / 60, 1.0, -1 / 60, "down")),
        ([(1, "min", [(DIST, 2501, "m")])], [(1, "min", [(DIST, 2.5, "km")])],
         "Total Distance", (2.501, 2.5, 0.001, "up")),
        ([(1, "min", [(DIST, 2.5, "km")])], [(1, "min", [(DIST, 2501, "m")]), (0, "sec", [])],
         "Total Distance", (2.5, 2.501, -0.001, "down")),
        ([(1, "min", [(ENERGY, 1, "kJ"), (ENERGY, 1, "J")])], [(1, "min", [(ENERGY, 1, "kJ")])],
         "Active Energy", (1.001, 1.0, 0.001, "up")),
        ([(1, "min", [(ENERGY, 1, "kJ")])], [(1, "min", [(ENERGY, 1, "kJ"), (ENERGY, 1, "J")])],
         "Active Energy", (1.0, 1.001, -0.001, "down")),
        ([(1, "min", [(ENERGY, 4.184, "kJ"), (ENERGY, 1, "cal")])],
         [(1, "min", [(ENERGY, 1, "Cal")])],
         "Active Energy", (4.188184, 4.184, 0.004184, "up")),
        ([(1, "min", [(ENERGY, 1, "Cal")])],
         [(1, "min", [(ENERGY, 4.184, "kJ"), (ENERGY, 1, "cal"), (ENERGY, 0, "cal")])],
         "Active Energy", (4.184, 4.188184, -0.004184, "down")),
        ([(1, "min", [(ENERGY, 1000, "cal")])], [(1, "min", [(ENERGY, 4184, "J")])],
         "Active Energy", (4.184, 4.184, 0.0, "flat")),
    ],
)  # fmt: skip
def test_workout_changes_difference_exact_totals(
    conn: duckdb.DuckDBPyConnection,
    this: list[Workout],
    last: list[Workout],
    label: str,
    expected: tuple[float, float, float, str],
) -> None:
    # Exact float equality: the shortest repr is what UI, copy and CLI round.
    assert _change(conn, this, last, label) == expected


def test_period_summary_matches_comparison_and_keeps_missing_and_zero(
    conn: duckdb.DuckDBPyConnection,
) -> None:
    zero_energy: list[Workout] = [(10, "sec", [(ENERGY, 0, "cal")])] * 6
    _insert(conn, THIS, [*zero_energy, (-5, "min", [])])
    _insert(
        conn,
        LAST,
        [(1e300, "min", [(DIST, -1, "m")]), (1e307, "hr", []), (1, "min", [(ENERGY, 1e300, "kJ")])],
    )

    summary = get_period_summary(conn, THIS, THIS, tz="UTC")
    comparison = get_comparison(conn, THIS, THIS, LAST, LAST, "this", "last", tz="UTC")

    assert [metric.value for metric in summary.metrics] == [7.0, None, 1.0, 0.0]
    assert [metric.this_value for metric in comparison.metrics] == [7.0, None, 1.0, 0.0]
    # Negative readings and readings past the micro-unit range are excluded, like
    # an hour value whose minute conversion overflows.
    assert [(m.last_value, m.delta, m.direction) for m in comparison.metrics] == [
        (3.0, 4.0, "up"),
        (None, None, "flat"),
        (1.0, 0.0, "flat"),
        (None, None, "flat"),
    ]


def test_standalone_and_mixed_overflow_preserve_valid_readings_only(
    conn: duckdb.DuckDBPyConnection,
) -> None:
    # Standalone overflowing workouts produce unavailable (None) totals rather than 0.
    _insert(
        conn,
        LAST,
        [
            (1e307, "min", [(DIST, 1e307, "km"), (ENERGY, 1e307, "Cal")]),
            (1e307, "hr", [(DIST, 1e307, "mi"), (ENERGY, 1e307, "kcal")]),
        ],
    )
    # Mixed valid + overflowing workouts keep valid distance, duration and energy.
    _insert(
        conn,
        THIS,
        [
            (1e307, "min", [(DIST, 1e307, "km"), (ENERGY, 1e307, "kJ")]),
            (15, "min", [(DIST, 2550, "m"), (ENERGY, 100, "Cal")]),
        ],
    )

    last_summary = get_period_summary(conn, LAST, LAST, tz="UTC")
    assert [m.value for m in last_summary.metrics] == [2.0, None, None, None]

    comparison = get_comparison(conn, THIS, THIS, LAST, LAST, "this", "last", tz="UTC")
    assert [(m.this_value, m.last_value, m.delta, m.direction) for m in comparison.metrics] == [
        (2.0, 2.0, 0.0, "flat"),
        (2.55, None, None, "flat"),
        (15.0, None, None, "flat"),
        (418.4, None, None, "flat"),
    ]


def test_workout_period_bounds_scope_dst_fall_back_day(
    conn: duckdb.DuckDBPyConnection,
) -> None:
    # America/New_York falls back on 2026-11-01 (02:00 EDT -> 01:00 EST; 25-hour local day).
    # Stored workout timestamps are naive UTC.
    rows = [
        # 2026-10-31 23:30 EDT = 2026-11-01 03:30 UTC (belongs to Oct 31, not Nov 1)
        (1, 10.0, "min", "2026-11-01 03:30:00", 1000.0),
        # 2026-11-01 01:30 EDT = 2026-11-01 05:30 UTC (first 01:30 on Nov 1)
        (2, 20.0, "min", "2026-11-01 05:30:00", 2000.0),
        # 2026-11-01 01:30 EST = 2026-11-01 06:30 UTC (repeated 01:30 on Nov 1)
        (3, 30.0, "sec", "2026-11-01 06:30:00", 550.0),
        # 2026-11-01 23:30 EST = 2026-11-02 04:30 UTC (last hour of 25-hour Nov 1)
        (4, 150.0, "sec", "2026-11-02 04:30:00", 1000.0),
        # 2026-11-02 00:30 EST = 2026-11-02 05:30 UTC (belongs to Nov 2, not Nov 1)
        (5, 5.0, "min", "2026-11-02 05:30:00", 500.0),
    ]
    for workout_id, dur, unit, utc_ts, dist_m in rows:
        conn.execute(
            "INSERT INTO workouts VALUES (?, 'Running', ?, ?, 'Watch', NULL, NULL, ?, ?, ?)",
            [workout_id, dur, unit, utc_ts, utc_ts, utc_ts],
        )
        conn.execute(
            "INSERT INTO workout_statistics (workout_id, type, sum, unit) VALUES (?, ?, ?, 'm')",
            [workout_id, DIST, dist_m],
        )

    fall_back_day = date(2026, 11, 1)
    prior_day = date(2026, 10, 31)
    summary = get_period_summary(conn, fall_back_day, fall_back_day, tz="America/New_York")
    assert [m.value for m in summary.metrics] == [3.0, 3.55, 23.0, None]

    comparison = get_comparison(
        conn,
        fall_back_day,
        fall_back_day,
        prior_day,
        prior_day,
        "Nov 1",
        "Oct 31",
        tz="America/New_York",
    )
    assert [(m.this_value, m.last_value, m.delta, m.direction) for m in comparison.metrics] == [
        (3.0, 1.0, 2.0, "up"),
        (3.55, 1.0, 2.55, "up"),
        (23.0, 10.0, 13.0, "up"),
        (None, None, None, "flat"),
    ]
