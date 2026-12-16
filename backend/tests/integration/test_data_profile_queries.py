"""Behavior tests for ``get_data_profile()`` and ``DataProfile.planner_summary()``."""

from __future__ import annotations

import threading
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from datetime import date, datetime, timedelta

import duckdb
import pytest

from app.db.aggregations import DEFAULT_TZ, to_local_dt
from app.db.data_profile import (
    DataProfile,
    analytic_span,
    get_data_profile,
    get_receipt_profile,
    has_noncanonical_summary_key,
)
from app.db.schema import SQL_CREATE_TABLES

MINIMAL_SCHEMA = (
    "CREATE TABLE records (type VARCHAR NOT NULL, start_date TIMESTAMP NOT NULL);"
    "CREATE TABLE workouts (activity_type VARCHAR NOT NULL, start_date TIMESTAMP NOT NULL);"
    "CREATE TABLE activity_summaries (date_components VARCHAR PRIMARY KEY);"
)
INSERT_RECORD = (
    "INSERT INTO records (id, type, source_name, start_date, end_date, value) "
    "VALUES (?, ?, 'Watch', ?, ?, ?)"
)
INSERT_WORKOUT = (
    "INSERT INTO workouts (id, activity_type, source_name, start_date, end_date) "
    "VALUES (?, ?, 'Watch', ?, ?)"
)


def quantity(name):
    return f"HKQuantityTypeIdentifier{name}"


def workout(name):
    return f"HKWorkoutActivityType{name}"


def profile(first, latest, workouts=(), metrics=()):
    return DataProfile(date.fromisoformat(first), date.fromisoformat(latest), workouts, metrics)


@pytest.fixture
def open_db():
    with ExitStack() as stack:

        def factory(records=(), workouts=(), summaries=(), *, schema=SQL_CREATE_TABLES):
            conn = stack.enter_context(duckdb.connect(":memory:", config={"threads": 1}))
            conn.execute(schema)
            for index, row in enumerate(records, 1):
                value = row[2] if len(row) > 2 else 1.0
                conn.execute(INSERT_RECORD, [index, row[0], row[1], row[1], value])
            for index, (kind, start_date) in enumerate(workouts, 1):
                conn.execute(INSERT_WORKOUT, [index, kind, start_date, start_date])
            for day in summaries:
                conn.execute("INSERT INTO activity_summaries (date_components) VALUES (?)", [day])
            return conn

        yield factory


def test_empty_and_independent_coverage_sources(open_db):
    empty = get_data_profile(open_db())
    assert empty == DataProfile(None, None, (), ())
    assert empty.planner_summary() == "No local health data is available yet."

    first, last = "2026-06-01", "2026-06-10"
    unknown = open_db(records=[(quantity("BodyMass"), first)])
    workout_only = open_db(workouts=[(workout("Running"), last)])
    summary_only = open_db(summaries=[first])
    assert get_data_profile(unknown) == profile(first, first)
    assert get_data_profile(workout_only) == profile(last, last, ("Running",))
    assert get_data_profile(summary_only) == profile(first, first)

    mixed = open_db([(quantity("StepCount"), "2026-06-03")], [(workout("Walking"), last)], [first])
    assert get_data_profile(mixed) == profile(first, last, ("Walking",), ("Steps",))
    mixed.execute("UPDATE activity_summaries SET date_components = '2026-06-12'")
    assert get_data_profile(mixed) == profile("2026-06-03", "2026-06-12", ("Walking",), ("Steps",))


def test_singapore_timezone_boundaries(open_db):
    boundaries = (
        ("2026-06-09 15:59:59.999999", "2026-06-09 16:00:00", "2026-06-09", "2026-06-10"),
        ("1981-12-30 16:29:59", "1981-12-30 16:30:00", "1981-12-30", "1981-12-31"),
        ("1981-12-31 15:59:59", "1981-12-31 16:00:00", "1981-12-31", "1982-01-01"),
    )
    for first_utc, latest_utc, expected_first, expected_latest in boundaries:
        conn = open_db([(quantity("StepCount"), first_utc)], [(workout("Running"), latest_utc)])
        assert get_data_profile(conn) == profile(
            expected_first, expected_latest, ("Running",), ("Steps",)
        )


@pytest.mark.parametrize(
    "invalid",
    ["infinity", "-infinity", "0001-12-31 (BC)", "10000-01-01", "0001-01-01", "9999-12-30 16:00"],
)
def test_profile_ignores_unqueryable_bounds_without_losing_metadata(open_db, invalid):
    conn = open_db(
        records=[(quantity("StepCount"), invalid), (quantity("StepCount"), "2026-06-03")],
        workouts=[(workout("Running"), "2026-06-04 16:00")],
        summaries=["2026-06-02"],
    )
    assert get_data_profile(conn) == profile("2026-06-02", "2026-06-05", ("Running",), ("Steps",))


def test_profile_keeps_useful_coverage_when_summaries_are_malformed(open_db):
    conn = open_db(summaries=["unknown", "infinity", "9999-12-31", "0001-01-01"])
    assert get_data_profile(conn) == DataProfile(None, None, (), ())
    conn.execute("INSERT INTO activity_summaries(date_components) VALUES ('2026-06-01')")
    assert get_data_profile(conn) == profile("2026-06-01", "2026-06-01")


def test_metric_order_nulls_unknowns_workout_ties_and_summary(open_db):
    records = [
        (quantity("BodyMass"), "2026-06-01", 70.0),
        ("HKCategoryTypeIdentifierSleepAnalysis", "2026-06-02", None),
        (quantity("HeartRateVariabilitySDNN"), "2026-06-03", 42.0),
        (quantity("DistanceCycling"), "2026-06-04", None),
        (quantity("RestingHeartRate"), "2026-06-05", None),
        (quantity("DistanceWalkingRunning"), "2026-06-06", 5.0),
        (quantity("ActiveEnergyBurned"), "2026-06-07", 300.0),
        (quantity("StepCount"), "2026-06-08", 1000.0),
    ]
    workout_types = (
        [workout("Running")] * 3
        + [workout("TraditionalStrengthTraining")] * 2
        + ["Walking", workout("Yoga"), workout("Cycling")]
    )
    workouts = [(kind, f"2026-06-04 0{hour}:00:00") for hour, kind in enumerate(workout_types, 1)]
    expected_workouts = ("Running", "Traditional Strength Training", "Cycling", "Yoga", "Walking")
    expected_metrics = ("Steps", "Active Energy", "Distance", "Distance", "Resting HR", "HRV SDNN")
    result = get_data_profile(open_db(records, workouts))
    assert result == profile("2026-06-01", "2026-06-08", expected_workouts, expected_metrics)
    assert result.planner_summary() == (
        "Local data coverage: 2026-06-01 to 2026-06-08. Treat 2026-06-08 as today "
        "for relative dates such as today, this week, last week, and last month. "
        "Available workout types: Running, Traditional Strength Training, Cycling, Yoga, "
        "Walking. Available metrics: Steps, Active Energy, Distance, Distance, Resting HR, "
        "HRV SDNN. This is metadata only; individual health records stay local."
    )


def test_metric_identifiers_require_exact_catalog_spelling(open_db):
    conn = open_db(records=[(quantity("StepCount").lower(), "2026-06-01")])
    conn.execute("SET default_collation = 'nocase'")
    assert get_data_profile(conn).metrics == ()
    conn.execute("UPDATE records SET type = ?", [quantity("StepCount")])
    assert get_data_profile(conn).metrics == ("Steps",)


def test_minimal_schema_with_late_known_metrics(open_db):
    conn = open_db(schema=MINIMAL_SCHEMA)
    conn.execute(
        "INSERT INTO records (type, start_date) "
        "SELECT ?, TIMESTAMP '2026-05-01' FROM range(4096) "
        "UNION ALL VALUES (?, TIMESTAMP '2026-05-02'), (?, TIMESTAMP '2026-05-03')",
        [quantity("BodyMass"), quantity("DistanceCycling"), quantity("HeartRateVariabilitySDNN")],
    )
    conn.execute(
        "INSERT INTO workouts (activity_type, start_date) VALUES (?, '2026-05-02')",
        [workout("Running")],
    )
    conn.execute("INSERT INTO activity_summaries (date_components) VALUES ('2026-05-04')")
    expected = profile("2026-05-01", "2026-05-04", ("Running",), ("Distance", "HRV SDNN"))
    assert get_data_profile(conn) == expected


def test_live_connection_mutations_transactions_and_empty_reset(open_db):
    start, end = "2026-06-01", "2026-06-10"
    conn = open_db(
        [(quantity("StepCount"), start), (quantity("RestingHeartRate"), end)],
        [(workout("Running"), start), (workout("Walking"), end)],
    )
    initial_expected = profile(start, end, ("Running", "Walking"), ("Steps", "Resting HR"))
    initial = get_data_profile(conn)
    assert initial == initial_expected

    conn.execute("BEGIN TRANSACTION")
    conn.execute("UPDATE records SET type = ? WHERE id = 2", [quantity("HeartRateVariabilitySDNN")])
    conn.execute("UPDATE workouts SET activity_type = ? WHERE id = 2", [workout("Cycling")])
    assert get_data_profile(conn) == profile(
        start, end, ("Cycling", "Running"), ("Steps", "HRV SDNN")
    )
    assert initial == initial_expected
    conn.execute("ROLLBACK")
    assert get_data_profile(conn) == initial

    conn.execute("UPDATE records SET type = ? WHERE id = 1", [quantity("ActiveEnergyBurned")])
    conn.execute("UPDATE workouts SET activity_type = ? WHERE id = 1", [workout("Swimming")])
    after_commit = profile(start, end, ("Swimming", "Walking"), ("Active Energy", "Resting HR"))
    committed = get_data_profile(conn)
    assert committed == after_commit
    assert initial == initial_expected

    conn.execute(
        "UPDATE workouts SET start_date = ?, end_date = ? WHERE id = 2", ["2026-06-15"] * 2
    )
    after_date = profile(start, "2026-06-15", committed.workout_types, committed.metrics)
    extended = get_data_profile(conn)
    assert extended == after_date
    assert committed == after_commit

    conn.execute("DELETE FROM records; DELETE FROM workouts; DELETE FROM activity_summaries;")
    assert get_data_profile(conn) == DataProfile(None, None, (), ())
    assert extended == after_date


def test_same_connection_table_to_view_swap(open_db):
    start, end = "2026-06-01", "2026-06-05"
    conn = open_db([(quantity("StepCount"), start)], [(workout("Running"), end)])
    before = get_data_profile(conn)
    assert before == profile(start, end, ("Running",), ("Steps",))
    conn.execute("""
        CREATE TEMP VIEW records AS SELECT 'HKQuantityTypeIdentifierHeartRateVariabilitySDNN'
            AS type, TIMESTAMP '2026-06-01' AS start_date;
        CREATE TEMP VIEW workouts AS SELECT 'HKWorkoutActivityTypeCycling'
            AS activity_type, TIMESTAMP '2026-06-05' AS start_date;
    """)
    assert get_data_profile(conn) == profile(start, end, ("Cycling",), ("HRV SDNN",))
    conn.execute("DROP VIEW temp.records; DROP VIEW temp.workouts")
    assert get_data_profile(conn) == before


def test_separate_connections_and_simultaneous_cursor_reads(open_db):
    start, end = "2026-06-01", "2026-06-05"
    first_expected = profile(start, end, ("Running",), ("Steps",))
    conn_first = open_db([(quantity("StepCount"), start)], [(workout("Running"), end)])
    conn_second = open_db([(quantity("RestingHeartRate"), start)], [(workout("Yoga"), end)])
    assert get_data_profile(conn_first) == first_expected
    assert get_data_profile(conn_second) == profile(start, end, ("Yoga",), ("Resting HR",))

    barrier = threading.Barrier(2)

    def read_cursor(cursor):
        with cursor:
            barrier.wait(timeout=5)
            return [get_data_profile(cursor) for _ in range(4)]

    with ThreadPoolExecutor(max_workers=2) as pool:
        futures = [pool.submit(read_cursor, conn_first.cursor()) for _ in range(2)]
        assert [future.result(timeout=10) for future in futures] == [[first_expected] * 4] * 2


def test_local_midnight_keeps_its_calendar_day_in_every_offset_era():
    # Each Asia/Singapore offset is in [0, 24h), so the v1 receipt's UTC reading of
    # an exact day key names that same day. Every transition predates 1990.
    day, days = date(1900, 1, 1), []
    while day < date(1990, 1, 1):
        days.append(day)
        day += timedelta(days=1)
    for day in (date(1, 1, 2), *days, date(9999, 12, 30)):
        midnight = datetime(day.year, day.month, day.day)
        assert to_local_dt(midnight, DEFAULT_TZ).date() == day


@pytest.mark.parametrize(
    "summaries",
    [
        ["0001-01-01", "0001-01-02", "9999-12-30", "9999-12-31"],
        ["0001-01-02"],
        ["9999-12-30"],
        ["1905-05-31", "1905-06-01", "1941-08-31", "1942-02-16", "1945-09-12"],
        ["1981-12-31", "1982-01-01", "2024-02-29"],
    ],
)
def test_exact_day_keys_keep_the_receipt_span(open_db, summaries):
    records = [(quantity("StepCount"), "1981-12-31 16:29:59")]
    for conn in (open_db(summaries=summaries), open_db(records, (), summaries)):
        receipt = get_receipt_profile(conn)
        assert not has_noncanonical_summary_key(conn)
        assert analytic_span(conn) == (receipt.first_date, receipt.latest_date)
        assert get_data_profile(conn) == receipt


_AUG_02 = ("2026-08-02", "2026-08-02")
_JUL_31 = ("2026-07-31", "2026-08-02")


@pytest.mark.parametrize(
    ("summaries", "receipt", "analytic"),
    [
        (["2026-08-09T20:00:00"], ("2026-08-02", "2026-08-10"), _AUG_02),
        (["2026-08-09T20:00:00", "junk"], ("2026-08-02", "2026-08-10"), _AUG_02),
        # A receipt may or may not read "2026-08-01 " or "2026-08-02x"; either way
        # it falls inside these spans, so only the analytic exclusion is exercised.
        (["2026-08-01 ", "2026-08-02x", "2026-07-31"], _JUL_31, _JUL_31),
        (["0001-01-01", "9999-12-31", "2026-08-02x"], _AUG_02, _AUG_02),
    ],
)
def test_other_keys_show_only_exact_days_and_local_instants(open_db, summaries, receipt, analytic):
    conn = open_db([(quantity("StepCount"), "2026-08-02 01:00")], (), summaries)
    assert has_noncanonical_summary_key(conn)
    assert get_receipt_profile(conn) == profile(*receipt, metrics=("Steps",))
    assert get_data_profile(conn) == profile(*analytic, metrics=("Steps",))


def test_only_other_keys_leave_no_analytic_coverage(open_db):
    conn = open_db(summaries=["2026-08-09T20:00:00", "infinity", "unknown"])
    assert get_receipt_profile(conn) == profile("2026-08-10", "2026-08-10")
    assert get_data_profile(conn) == DataProfile(None, None, (), ())


@pytest.mark.parametrize("padded", [" 2026-08-09", "2026-08-09 ", "2026-08-09\n", "2026-8-09"])
def test_padded_or_short_keys_outside_the_span_never_extend_it(open_db, padded):
    conn = open_db([(quantity("StepCount"), "2026-08-02 01:00")], (), [padded])
    assert get_data_profile(conn) == profile(*_AUG_02, metrics=("Steps",))


@pytest.mark.parametrize(
    "invalid",
    ["infinity", "-infinity", "0001-12-31 (BC)", "10000-01-01", "0001-01-01", "9999-12-30 16:00"],
)
def test_analytic_span_ignores_unqueryable_instants(open_db, invalid):
    conn = open_db(
        records=[(quantity("StepCount"), invalid), (quantity("StepCount"), "2026-06-03")],
        workouts=[(workout("Running"), "2026-06-04 16:00")],
        summaries=["2026-06-02", "2026-06-02T23:00"],
    )
    expected = profile("2026-06-02", "2026-06-05", ("Running",), ("Steps",))
    assert get_receipt_profile(conn) == expected
    assert get_data_profile(conn) == expected
