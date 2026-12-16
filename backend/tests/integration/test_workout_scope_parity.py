"""Synthetic workout totals agree across summary, comparisons, paging and volume."""

from datetime import date

import duckdb
import pytest

from app.db.queries import (
    TrainingVolumeActivity,
    TrainingVolumeBucket,
    TrainingVolumeMeasured,
    get_comparison,
    get_period_summary,
    get_training_volume,
    get_workout_collection,
)
from app.db.schema import SQL_CREATE_TABLES

MAY = date(2026, 5, 1), date(2026, 5, 31)
JUNE = date(2026, 6, 1), date(2026, 6, 30)


@pytest.fixture
def db():
    with duckdb.connect(":memory:") as conn:
        conn.execute(SQL_CREATE_TABLES)
        # UTC-naive times. Workouts 2 and 3 tie just before the Singapore
        # month boundary. Workout 2 has no statistics. Workout 6 is in July.
        conn.execute(
            """INSERT INTO workouts
                (id, activity_type, duration, duration_unit, source_name, start_date, end_date)
            SELECT id, activity, duration, unit, source, stamp::TIMESTAMP, stamp::TIMESTAMP
            FROM (VALUES
                (1, 'Running', 30, 'min', 'Watch', '2026-05-01 01:00:00'),
                (2, 'Running', 15, 'min', 'Watch', '2026-05-31 15:59:59'),
                (3, 'Cycling', 1, 'hr', 'Phone', '2026-05-31 15:59:59'),
                (4, 'Running', 2400, 's', 'Watch', '2026-05-31 16:00:00'),
                (5, 'Cycling', 2, 'epochs', 'Watch', '2026-06-15 01:00:00'),
                (6, 'Running', 99, 'min', 'Watch', '2026-06-30 16:00:00')
            ) AS t(id, activity, duration, unit, source, stamp)"""
        )
        conn.execute(
            """INSERT INTO workout_statistics (workout_id, type, sum, unit)
            SELECT id, 'HKQuantityTypeIdentifier' || kind, amount, unit
            FROM (VALUES
                (1, 'DistanceWalkingRunning', 2, 'km'),
                (1, 'DistanceWalkingRunning', 500, 'm'),
                (1, 'DistanceWalkingRunning', 99, 'furlong'),
                (1, 'ActiveEnergyBurned', 100, 'kcal'),
                (1, 'ActiveEnergyBurned', 200, 'kJ'),
                (1, 'BasalEnergyBurned', 300, 'kJ'),
                (3, 'DistanceCycling', 20, 'km'),
                (3, 'ActiveEnergyBurned', 1500, 'kJ'),
                (4, 'DistanceWalkingRunning', 6000, 'm'),
                (4, 'ActiveEnergyBurned', 1200, 'kJ'),
                (5, 'DistanceCycling', 15, 'km'),
                (5, 'ActiveEnergyBurned', 800, 'kJ'),
                (6, 'DistanceWalkingRunning', 99, 'km')
            ) AS t(id, kind, amount, unit)"""
        )
        yield conn


@pytest.mark.parametrize(
    ("activity", "june", "may"),
    [
        (None, (2, 21, 40, 2000), (3, 22.5, 105, 2118.4)),
        ("Running", (1, 6, 40, 1200), (2, 2.5, 45, 618.4)),
        ("Cycling", (1, 15, None, 800), (1, 20, 60, 1500)),
        ("Swimming", (0, None, None, None), (0, None, None, None)),
    ],
)
def test_period_totals_count_sessions_once(db, activity, june, may):
    # Metric order: session count, kilometres, minutes and active kilojoules.
    for window, expected in [(JUNE, june), (MAY, may)]:
        summary = get_period_summary(db, *window, activity_type=activity)
        assert [m.value for m in summary.metrics] == pytest.approx(expected)

    comparison = get_comparison(db, *JUNE, *MAY, "June", "May", activity_type=activity)
    assert [m.this_value for m in comparison.metrics] == pytest.approx(june)
    assert [m.last_value for m in comparison.metrics] == pytest.approx(may)


def test_pagination_splits_ties_and_agrees_with_scoped_volume(db):
    first = get_workout_collection(db, *MAY, None, None, None, None, 1)
    assert [row[0] for row in first] == [3]
    rest = get_workout_collection(db, *MAY, None, None, first[0][2], first[0][0], 2)
    filtered = get_workout_collection(db, *MAY, "Running", "Watch", None, None, 2)
    assert rest == filtered
    assert [row[0] for row in rest] == [2, 1]
    assert rest[0][7:] == (None, None)
    assert rest[1][7:] == pytest.approx((2500, 618.4))
    volume = get_training_volume(db, *MAY, "month", "Running", "Watch")
    assert volume.totals == TrainingVolumeBucket(
        "total", 2, 45, 2500, 618.4, TrainingVolumeMeasured(2, 1, 1)
    )


def test_training_volume_series_ties_and_timezone_boundaries(db):
    # Asia/Singapore: workout 4 is in June/W23, workout 6 is in July (excluded).
    monthly = get_training_volume(db, date(2026, 5, 1), date(2026, 6, 30), "month")
    expected_totals = TrainingVolumeBucket(
        "total", 5, 145, 43500, 4118.4, TrainingVolumeMeasured(4, 4, 4)
    )
    expected_activities = (
        TrainingVolumeActivity("Running", 3, 85, 8500, 1818.4, TrainingVolumeMeasured(3, 2, 2)),
        TrainingVolumeActivity("Cycling", 2, 60, 35000, 2300, TrainingVolumeMeasured(1, 2, 2)),
    )
    assert monthly.totals == expected_totals
    assert monthly.series == (
        TrainingVolumeBucket("2026-05", 3, 105, 22500, 2118.4, TrainingVolumeMeasured(3, 2, 2)),
        TrainingVolumeBucket("2026-06", 2, 40, 21000, 2000, TrainingVolumeMeasured(1, 2, 2)),
    )
    assert monthly.by_activity == expected_activities

    weekly = get_training_volume(db, date(2026, 5, 1), date(2026, 6, 30), "week")
    assert weekly.totals == expected_totals
    assert weekly.by_activity == expected_activities
    assert weekly.series == (
        TrainingVolumeBucket("2026-W18", 1, 30, 2500, 618.4, TrainingVolumeMeasured(1, 1, 1)),
        TrainingVolumeBucket("2026-W22", 2, 75, 20000, 1500, TrainingVolumeMeasured(2, 1, 1)),
        TrainingVolumeBucket("2026-W23", 1, 40, 6000, 1200, TrainingVolumeMeasured(1, 1, 1)),
        TrainingVolumeBucket("2026-W25", 1, 0, 15000, 800, TrainingVolumeMeasured(0, 1, 1)),
    )

    # UTC shifts workout 4 into May and brings workout 6 into June (1-session tie breaks A-Z).
    assert get_training_volume(db, *MAY, "month", tz="UTC").totals == TrainingVolumeBucket(
        "total", 4, 145, 28500, 3318.4, TrainingVolumeMeasured(4, 3, 3)
    )
    june_utc = get_training_volume(db, *JUNE, "month", tz="UTC")
    assert june_utc.totals == TrainingVolumeBucket(
        "total", 2, 99, 114000, 800, TrainingVolumeMeasured(1, 2, 1)
    )
    assert june_utc.by_activity == (
        TrainingVolumeActivity("Cycling", 1, 0, 15000, 800, TrainingVolumeMeasured(0, 1, 1)),
        TrainingVolumeActivity("Running", 1, 99, 99000, 0, TrainingVolumeMeasured(1, 1, 0)),
    )


def test_training_volume_rounds_buckets_before_totals_while_counting_measured(db):
    db.execute(
        """INSERT INTO workouts
            (id, activity_type, duration, duration_unit, source_name, start_date, end_date)
        VALUES
            (101, 'Yoga', 0.004, 'min', 'Watch', '2026-07-10 01:00:00', '2026-07-10 01:00:00'),
            (102, 'Yoga', 0.004, 'min', 'Watch', '2026-08-10 01:00:00', '2026-08-10 01:00:00')"""
    )
    result = get_training_volume(
        db, date(2026, 7, 1), date(2026, 8, 31), "month", activity_type="Yoga"
    )
    assert result.series == (
        TrainingVolumeBucket("2026-07", 1, 0, 0, 0, TrainingVolumeMeasured(1, 0, 0)),
        TrainingVolumeBucket("2026-08", 1, 0, 0, 0, TrainingVolumeMeasured(1, 0, 0)),
    )
    assert result.totals == TrainingVolumeBucket(
        "total", 2, 0, 0, 0, TrainingVolumeMeasured(2, 0, 0)
    )
    assert result.by_activity == (
        TrainingVolumeActivity("Yoga", 2, 0.01, 0, 0, TrainingVolumeMeasured(2, 0, 0)),
    )
