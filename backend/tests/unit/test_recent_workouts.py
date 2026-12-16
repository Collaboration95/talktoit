"""Unit tests for the additive v1 recent_workouts query, registry, and model contract."""

from __future__ import annotations

from collections.abc import Callable
from datetime import UTC, date, datetime, timedelta, timezone
from typing import Any

import duckdb
import pytest
from pydantic import ValidationError

from app.analytics.registry import (
    QUERY_REGISTRY,
    execute_recent_workouts,
    execute_workout_collection,
    get_query_definition,
    validate_query_catalogue,
)
from app.db.queries import (
    get_last_workout,
    get_recent_workouts,
    get_workout_collection,
    workout_fingerprint,
)
from app.db.schema import SQL_CREATE_TABLES
from app.models.chat import ChatResponse
from app.models.templates import RecentWorkoutsData

_RUN = "HKWorkoutActivityTypeRunning"
_CYCLE = "HKWorkoutActivityTypeCycling"
_STRENGTH = "HKWorkoutActivityTypeTraditionalStrengthTraining"
_LONG_RAW = "HKWorkoutActivityType" + "UltraTrailSession" * 12
_LONG_FRIENDLY = ("Ultra Trail Session" * 12).replace("SessionUltra", "Session Ultra")


class _CountingConn:
    def __init__(self, conn: duckdb.DuckDBPyConnection) -> None:
        self._conn, self.count = conn, 0

    def execute(self, sql: str, params: list[Any] | None = None) -> duckdb.DuckDBPyConnection:
        self.count += 1
        return self._conn.execute(sql) if params is None else self._conn.execute(sql, params)


@pytest.fixture
def workout_db() -> Any:
    with duckdb.connect(":memory:") as conn:
        conn.execute(SQL_CREATE_TABLES)
        workouts = [
            (1, _RUN, 30.0, "min", "Watch", "2026-05-01 01:00:00"),
            (2, _RUN, 15.0, "min", "Watch", "2026-05-31 15:59:59"),
            (3, _CYCLE, 1.0, "hr", "Phone", "2026-05-31 15:59:59"),
            (4, _RUN, 2400.0, "s", "Watch", "2026-05-31 16:00:00"),
            (5, _STRENGTH, 2.0, "epochs", "Watch", "2026-06-15 01:00:00"),
            (6, _RUN, None, None, "Strava", "2026-06-30 15:59:59"),
            (7, _RUN, -5.0, "min", "Watch", "2026-06-30 16:00:00"),
            (8, _LONG_RAW, 20.0, "min", "Watch", "2026-06-20 01:00:00"),
        ]
        conn.executemany(
            "INSERT INTO workouts "
            "(id, activity_type, duration, duration_unit, source_name, start_date, end_date) "
            "VALUES (?, ?, ?, ?, ?, ?::TIMESTAMP, ?::TIMESTAMP)",
            [(*row, row[5]) for row in workouts],
        )
        stats = [
            (1, "DistanceWalkingRunning", None, 2.0, "km"),
            (1, "DistanceWalkingRunning", None, 500.0, "m"),
            (1, "DistanceWalkingRunning", None, 1.0, "mi"),
            (1, "DistanceWalkingRunning", None, 99.0, "furlong"),
            (1, "ActiveEnergyBurned", None, 100.0, "kcal"),
            (1, "ActiveEnergyBurned", None, 200.0, "kJ"),
            (1, "ActiveEnergyBurned", None, 1000.0, "cal"),
            (1, "BasalEnergyBurned", None, 300.0, "kJ"),
            (1, "HeartRate", 148.6, None, "count/min"),
            (3, "DistanceCycling", None, 20.0, "km"),
            (3, "ActiveEnergyBurned", None, 1500.0, "kJ"),
            (3, "HeartRate", 132.4, None, "bpm"),
            (4, "DistanceWalkingRunning", None, 6000.0, "m"),
            (4, "ActiveEnergyBurned", None, 1200.0, "kJ"),
            (4, "HeartRate", 150.0, None, "count/min"),
            (4, "HeartRate", 155.0, None, "count/min"),
            (5, "ActiveEnergyBurned", None, 0.0, "kJ"),
            (5, "HeartRate", 120.0, None, "invalid/unit"),
            (6, "DistanceWalkingRunning", None, -100.0, "m"),
            (6, "HeartRate", 0.4, None, "bpm"),
        ]
        conn.executemany(
            "INSERT INTO workout_statistics (workout_id, type, average, sum, unit) "
            "VALUES (?, 'HKQuantityTypeIdentifier' || ?, ?, ?, ?)",
            stats,
        )
        conn.execute("INSERT INTO workout_metadata VALUES (1, 'HKElevationAscended', '120')")
        conn.execute(
            "INSERT INTO workout_routes (workout_id, source_name, file_path) "
            "VALUES (1, 'Watch', '/tmp/route.gpx')"
        )
        yield conn


def _item(wid: int, fp: str, **overrides: Any) -> dict[str, Any]:
    return {
        "workout_id": wid,
        "workout_fingerprint": fp,
        "activity_type": "Running",
        "date": "2026-05-31T23:59:59+08:00",
        "duration_minutes": 45.0,
        "distance_meters": 8500.0,
        "energy_burned_kj": 2100.5,
        "avg_heart_rate": 152,
        **overrides,
    }


def _envelope(**overrides: Any) -> dict[str, Any]:
    nulls = dict.fromkeys(("duration_minutes", "distance_meters", "energy_burned_kj"), None)
    return {
        "title": "Recent running workouts",
        "limit": 2,
        "has_more": True,
        "start_date": "2026-05-01",
        "end_date": "2026-05-31",
        "workouts": [
            _item(3, "0123456789abcdef"),
            _item(2, "fedcba9876543210", **nulls, avg_heart_rate=0),
        ],
        **overrides,
    }


def test_registry_single_sql_and_sgt_boundaries(workout_db: duckdb.DuckDBPyConnection) -> None:
    validate_query_catalogue()
    defn = get_query_definition("recent_workouts")
    assert defn is QUERY_REGISTRY["recent_workouts"]
    assert (defn.version, defn.timezone, defn.privacy_projection) == (
        "v1",
        "Asia/Singapore",
        "none",
    )
    assert defn.dependencies == ("workouts", "workout_statistics")
    assert defn.input_fields == ("activity_type", "n", "start", "end")

    traced = _CountingConn(workout_db)
    unbounded = execute_recent_workouts(traced, {})
    assert traced.count == 1 and unbounded is not None
    assert (unbounded.title, unbounded.limit, unbounded.has_more) == ("Recent workouts", 5, True)
    assert (unbounded.start_date, unbounded.end_date) == (None, None)
    assert [w.workout_id for w in unbounded.workouts] == [7, 6, 8, 5, 4]

    windows: tuple[tuple[dict[str, object], list[int], bool, str], ...] = (
        (
            {"start": date(2026, 5, 1), "end": date(2026, 5, 31)},
            [3, 2, 1],
            False,
            "2026-05-31T23:59:59+08:00",
        ),
        ({"start": "2026-06-01", "end": "2026-06-01"}, [4], False, "2026-06-01T00:00:00+08:00"),
        (
            {"start": "2026-06-01", "end": "2026-06-30", "n": 10},
            [6, 8, 5, 4],
            False,
            "2026-06-30T23:59:59+08:00",
        ),
    )
    for args, ids, has_more, first_iso in windows:
        res = execute_recent_workouts(workout_db, args)
        assert res is not None and res.has_more is has_more
        assert [w.workout_id for w in res.workouts] == ids
        assert res.workouts[0].date.isoformat() == first_iso


def test_historical_local_day_round_trips_with_fixed_wire_offset(
    workout_db: duckdb.DuckDBPyConnection,
) -> None:
    # A legacy row without an activity name, at 23:45 Singapore time (+07:30 then).
    workout_db.execute(
        "INSERT INTO workouts (id, activity_type, source_name, start_date, end_date) "
        "VALUES (9, '', 'Synthetic', '1981-06-01 16:15', '1981-06-01 16:30')"
    )
    day = date(1981, 6, 1)
    result = get_recent_workouts(workout_db, start=day, end=day)
    assert result is not None
    payload = result.model_dump(mode="json")
    assert payload["workouts"][0]["activity_type"] == "Workout"
    assert payload["workouts"][0]["date"] == "1981-06-02T00:15:00+08:00"
    assert RecentWorkoutsData.model_validate(payload) == result


def test_stats_long_friendly_name_hr_zero_parity_and_wire_shape(
    workout_db: duckdb.DuckDBPyConnection,
) -> None:
    result = execute_recent_workouts(workout_db, {"n": 8})
    assert result is not None and not result.has_more and len(_LONG_FRIENDLY) > 160
    by_id = {w.workout_id: w for w in result.workouts}
    expected = {
        1: ("Running", 30.0, 2500.0 + 1609.344, 418.4 + 200.0 + 4.184, 149),
        2: ("Running", 15.0, None, None, None),
        3: ("Cycling", 60.0, 20000.0, 1500.0, 132),
        4: ("Running", 40.0, 6000.0, 1200.0, None),
        5: ("Traditional Strength Training", None, None, 0.0, None),
        6: ("Running", None, None, None, 0),
        7: ("Running", None, None, None, None),
        8: (_LONG_FRIENDLY, 20.0, None, None, None),
    }
    for wid, (act, dur, dist, kj, hr) in expected.items():
        w = by_id[wid]
        assert (w.activity_type, w.avg_heart_rate) == (act, hr)
        assert (w.duration_minutes, w.distance_meters, w.energy_burned_kj) == pytest.approx(
            (dur, dist, kj)
        )

    assert by_id[3].workout_fingerprint == workout_fingerprint(
        _CYCLE, datetime(2026, 5, 31, 15, 59, 59), 1.0, "Phone"
    )
    latest_cycle = get_last_workout(workout_db, activity_type=_CYCLE)
    latest_j30 = get_last_workout(workout_db, start=date(2026, 6, 30), end=date(2026, 6, 30))
    assert latest_cycle is not None and latest_j30 is not None
    assert (by_id[3].activity_type, by_id[3].workout_fingerprint) == (
        latest_cycle.activity_type,
        latest_cycle.workout_fingerprint,
    )
    assert by_id[6].avg_heart_rate == latest_j30.avg_heart_rate == 0

    dumped = result.model_dump(mode="json")
    assert set(dumped) == {"title", "limit", "has_more", "start_date", "end_date", "workouts"}
    keys = set(_item(1, "0" * 16))
    assert all(set(i) == keys and i["date"].endswith("+08:00") for i in dumped["workouts"])


def test_n_plus_one_titles_empty_and_dashboard_compat(
    workout_db: duckdb.DuckDBPyConnection,
) -> None:
    for args, title, limit, has_more, ids in (
        ({"activity_type": _RUN, "n": 5}, "Recent running workouts", 5, False, [7, 6, 4, 2, 1]),
        ({"activity_type": _RUN, "n": 4}, "Recent running workouts", 4, True, [7, 6, 4, 2]),
        (
            {"activity_type": _STRENGTH, "n": 20},
            "Recent traditional strength training workouts",
            20,
            False,
            [5],
        ),
    ):
        res = execute_recent_workouts(workout_db, args)
        assert res is not None and (res.title, res.limit, res.has_more) == (title, limit, has_more)
        assert [w.workout_id for w in res.workouts] == ids

    assert (
        execute_recent_workouts(workout_db, {"activity_type": "HKWorkoutActivityTypeSwimming"})
        is None
    )
    assert execute_recent_workouts(workout_db, {"start": "2025-01-01", "end": "2025-01-31"}) is None
    with duckdb.connect(":memory:") as empty:
        empty.execute(SQL_CREATE_TABLES)
        assert execute_recent_workouts(empty, {}) is None

    may_rows = get_workout_collection(
        workout_db, date(2026, 5, 1), date(2026, 5, 31), None, None, None, None, 10
    )
    all_rows = get_workout_collection(workout_db, None, None, None, None, None, None, 3)
    assert [r[0] for r in may_rows] == [3, 2, 1] and [r[0] for r in all_rows] == [7, 6, 8]
    with pytest.raises(ValueError, match="both be provided"):
        get_workout_collection(workout_db, date(2026, 5, 1), None, None, None, None, None, 3)
    with pytest.raises(ValueError, match="absolute start and end"):
        execute_workout_collection(workout_db, {})


def test_input_and_direct_db_guards(workout_db: duckdb.DuckDBPyConnection) -> None:
    bad_inputs: list[dict[str, object]] = [
        *({"n": v} for v in (0, 21, True, 5.0, "5", None)),
        *({"activity_type": v} for v in ("", "   ", 42)),
        {"start": "2026-05-01"},
        {"end": "2026-05-31"},
        {"start": "2026-06-01", "end": "2026-05-01"},
        {"start": "2026-02-30", "end": "2026-03-01"},
        {"start": "2026-W01-1", "end": "2026-05-31"},
        {"start": datetime(2026, 5, 1), "end": date(2026, 5, 31)},
        {"start": 1700000000, "end": 1700086400},
        {"unexpected": "field"},
    ]
    for bad in bad_inputs:
        with pytest.raises(ValidationError):
            execute_recent_workouts(workout_db, bad)

    invalid_calls: tuple[Callable[[], object], ...] = (
        lambda: get_recent_workouts(workout_db, n=True),
        lambda: get_recent_workouts(workout_db, n=0),
        lambda: get_recent_workouts(workout_db, n=21),
        lambda: get_recent_workouts(workout_db, start=date(2026, 5, 1), end=None),
        lambda: get_recent_workouts(workout_db, start=date(2026, 6, 1), end=date(2026, 5, 1)),
    )
    for call in invalid_calls:
        with pytest.raises(ValueError):
            call()


def test_chat_response_and_model_contract() -> None:
    valid = _envelope(title=f"Recent {_LONG_FRIENDLY * 2} workouts")
    valid["workouts"][0]["activity_type"] = _LONG_FRIENDLY
    resp = ChatResponse(template_id="recent_workouts", data=valid, narrative="Recent runs.")
    assert resp.template_id == "recent_workouts" and resp.data == valid

    for key in ("has_more", "start_date", "end_date"):
        bad = _envelope()
        bad.pop(key)
        with pytest.raises(ValidationError):
            ChatResponse(template_id="recent_workouts", data=bad, narrative="x")

    for patch in (
        {"provider": "local"},
        {"workouts": []},
        {"limit": 1},
        {"limit": 5, "has_more": True},
        {"limit": 21},
        {"limit": True},
        {"has_more": 1},
        {"title": "   "},
        {"start_date": "2026-05-01", "end_date": None},
        {"start_date": "2026-06-01", "end_date": "2026-05-01"},
        {"start_date": "2026-05-01", "end_date": "2026-05-30"},
        {"start_date": "2026-05-01T00:00:00", "end_date": "2026-05-31"},
    ):
        with pytest.raises(ValidationError):
            ChatResponse(template_id="recent_workouts", data=_envelope(**patch), narrative="x")

    bad_dates: tuple[object, ...] = (
        "2026-05-31T23:59:59",
        "2026-05-31T15:59:59Z",
        "2026-05-31T15:59:59+00:00",
        "2026-05-31T23:59:59+0800",
        1780243199,
        datetime(2026, 5, 31, 15, 59, 59, tzinfo=UTC),
        datetime(2026, 5, 31, 23, 59, 59, tzinfo=timezone(timedelta(hours=7))),
    )
    item_patches: list[dict[str, Any]] = [
        {"source_name": "Watch"},
        {"gps_route": {"type": "LineString", "coordinates": []}},
        {"elevation_ascent_meters": 10.0},
        {"activity_type": "   "},
        {"distance_meters": -0.1},
        {"energy_burned_kj": float("inf")},
        *({"workout_id": v} for v in (0, True)),
        *({"workout_fingerprint": v} for v in ("0123456789ABCDEF", "short")),
        *({"date": v} for v in bad_dates),
        *({"duration_minutes": v} for v in (-1.0, float("nan"), True)),
        *({"avg_heart_rate": v} for v in (-1, 152.5, True)),
    ]
    for patch in item_patches:
        bad = _envelope()
        bad["workouts"][0].update(patch)
        with pytest.raises(ValidationError):
            RecentWorkoutsData.model_validate(bad)

    missing_hr, bad_order, dup_id = _envelope(), _envelope(), _envelope()
    missing_hr["workouts"][0].pop("avg_heart_rate")
    bad_order["workouts"].reverse()
    dup_id["workouts"][1].update({"workout_id": 3, "date": "2026-05-30T10:00:00+08:00"})
    for bad in (missing_hr, bad_order, dup_id):
        with pytest.raises(ValidationError):
            RecentWorkoutsData.model_validate(bad)
