"""HTTP contracts for every current dashboard route.

These tests deliberately call the ASGI app with a real synthetic DuckDB
fixture, making the public dashboard boundary verifiable without a server.
"""

from __future__ import annotations

from collections.abc import AsyncIterator, Iterator
from datetime import date
from pathlib import Path

import duckdb
import pytest
import pytest_asyncio
from httpx import ASGITransport, AsyncClient

from app.db import queries
from app.ingest.coordinator import ingest_v2 as ingest
from app.main import app

FIXTURE = Path(__file__).resolve().parent.parent / "fixtures" / "sample.xml"


@pytest.fixture
def db() -> duckdb.DuckDBPyConnection:
    conn = duckdb.connect(":memory:")
    ingest(str(FIXTURE), conn)
    return conn


@pytest_asyncio.fixture
async def client(db: duckdb.DuckDBPyConnection) -> AsyncIterator[AsyncClient]:
    from app.api.dashboard import _get_conn

    def override() -> Iterator[duckdb.DuckDBPyConnection]:
        yield db

    app.dependency_overrides[_get_conn] = override
    try:
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as result:
            yield result
    finally:
        app.dependency_overrides.pop(_get_conn, None)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "path",
    [
        "/api/dashboard/summary",
        "/api/dashboard/workouts",
        "/api/dashboard/volume",
        "/api/dashboard/steps",
        "/api/dashboard/heart",
        "/api/dashboard/sleep",
        "/api/dashboard/capabilities",
    ],
)
async def test_dashboard_routes_return_versioned_success_envelopes(
    client: AsyncClient, path: str
) -> None:
    response = await client.get(path)
    assert response.status_code == 200
    body = response.json()
    assert body["api_version"] == "v1"
    resource = body["resource"]
    assert resource["state"] in {"success", "empty"}
    assert resource["coverage_start"] is not None
    assert resource["coverage_end"] is not None
    assert resource["generated_at"]
    assert resource["duration_ms"] >= 0


@pytest.mark.asyncio
async def test_workout_detail_contract_includes_normalized_distance_and_route_state(
    client: AsyncClient,
) -> None:
    response = await client.get("/api/dashboard/workouts/1")
    assert response.status_code == 200
    body = response.json()
    assert body["distance_meters"] == pytest.approx(8_500)
    assert body["route"] == {"state": "invalid", "message": "The saved route could not be read."}
    assert body["resource"]["state"] == "success"


def _assert_volume_entry(
    entry: dict[str, object],
    expected: tuple[int, float, float, float],
    measured: tuple[int, int, int],
) -> None:
    keys = ("duration_minutes", "distance_meters", "energy_kj")
    sessions, *sums = expected
    assert entry["sessions"] == sessions
    assert [entry[k] for k in keys] == pytest.approx(sums)
    counts = entry["measured"]
    assert counts == dict(zip(keys, measured, strict=True))
    assert isinstance(counts, dict) and all(type(v) is int for v in counts.values())


@pytest.mark.asyncio
async def test_training_volume_returns_scope_totals_and_breakdowns(client: AsyncClient) -> None:
    response = await client.get(
        "/api/dashboard/volume", params={"start": "2026-06-01", "end": "2026-06-10"}
    )
    assert response.status_code == 200
    body = response.json()
    assert body["granularity"] == "week"
    _assert_volume_entry(body["totals"], (3, 225.5, 53500, 8100), (3, 2, 3))
    assert [item["bucket"] for item in body["series"]] == ["2026-W23", "2026-W24"]
    _assert_volume_entry(body["series"][0], (2, 105.5, 8500, 4300), (2, 1, 2))
    _assert_volume_entry(body["series"][1], (1, 120, 45000, 3800), (1, 1, 1))
    assert [item["activity_type"] for item in body["by_activity"]] == [
        "Cycling",
        "Running",
        "TraditionalStrengthTraining",
    ]
    _assert_volume_entry(body["by_activity"][0], (1, 120, 45000, 3800), (1, 1, 1))
    _assert_volume_entry(body["by_activity"][1], (1, 45.5, 8500, 2500), (1, 1, 1))
    _assert_volume_entry(body["by_activity"][2], (1, 60, 0, 1800), (1, 0, 1))


@pytest.mark.asyncio
async def test_training_volume_measured_edges_and_filters(
    client: AsyncClient, db: duckdb.DuckDBPyConnection
) -> None:
    db.execute(
        """INSERT INTO workouts
            (id, activity_type, duration, duration_unit, source_name, start_date, end_date)
        SELECT id, activity, duration, unit, 'Synthetic', stamp::TIMESTAMP, stamp::TIMESTAMP
        FROM (VALUES
            (101, 'Missing', NULL, NULL, '2026-06-01 01:00:00'),
            (102, 'Zeros', 0.0, 'min', '2026-06-02 01:00:00'),
            (103, 'Mixed', 20.0, 'epochs', '2026-06-08 01:00:00'),
            (104, 'Mixed', NULL, 'min', '2026-06-09 01:00:00')
        ) AS t(id, activity, duration, unit, stamp)"""
    )
    db.execute(
        """INSERT INTO workout_statistics (workout_id, type, sum, unit)
        SELECT id, 'HKQuantityTypeIdentifier' || kind, amount, unit
        FROM (VALUES
            (101, 'DistanceWalkingRunning', NULL, 'm'), (101, 'ActiveEnergyBurned', 50, 'erg'),
            (102, 'DistanceWalkingRunning', 0, 'm'), (102, 'DistanceCycling', 0, 'km'),
            (102, 'ActiveEnergyBurned', 0, 'kJ'), (102, 'ActiveEnergyBurned', 0, 'kcal'),
            (103, 'DistanceWalkingRunning', 2, 'km'), (103, 'DistanceWalkingRunning', 500, 'm'),
            (103, 'ActiveEnergyBurned', 100, 'kcal'), (103, 'ActiveEnergyBurned', 81.6, 'kJ'),
            (104, 'DistanceWalkingRunning', 10, 'furlong'), (104, 'ActiveEnergyBurned', 250, 'kJ')
        ) AS t(id, kind, amount, unit)"""
    )

    base = {"start": "2026-06-01", "end": "2026-06-10", "source": "Synthetic"}
    resp = await client.get("/api/dashboard/volume", params=base)
    assert resp.status_code == 200
    body = resp.json()
    _assert_volume_entry(body["totals"], (4, 0, 2500, 750), (1, 2, 3))
    assert [item["bucket"] for item in body["series"]] == ["2026-W23", "2026-W24"]
    _assert_volume_entry(body["series"][0], (2, 0, 0, 0), (1, 1, 1))
    _assert_volume_entry(body["series"][1], (2, 0, 2500, 750), (0, 1, 2))
    assert [item["activity_type"] for item in body["by_activity"]] == ["Mixed", "Missing", "Zeros"]
    _assert_volume_entry(body["by_activity"][0], (2, 0, 2500, 750), (0, 1, 2))
    _assert_volume_entry(body["by_activity"][1], (1, 0, 0, 0), (0, 0, 0))
    _assert_volume_entry(body["by_activity"][2], (1, 0, 0, 0), (1, 1, 1))

    # A workout with no usable measurements still belongs to a nonempty scope.
    for activity, count in (("Missing", 0), ("Zeros", 1)):
        response = await client.get(
            "/api/dashboard/volume",
            params={**base, "activity_type": activity, "granularity": "month"},
        )
        assert response.status_code == 200
        monthly = response.json()
        assert monthly["resource"]["state"] == "success"
        assert monthly["granularity"] == "month"
        _assert_volume_entry(monthly["totals"], (1, 0, 0, 0), (count, count, count))
        assert monthly["series"] == [{"bucket": "2026-06", **monthly["totals"]}]
        assert monthly["by_activity"] == [{"activity_type": activity, **monthly["totals"]}]

    scoped_resp = await client.get(
        "/api/dashboard/volume",
        params={**base, "start": "2026-06-08", "end": "2026-06-08", "activity_type": "Mixed"},
    )
    assert scoped_resp.status_code == 200
    scoped = scoped_resp.json()
    _assert_volume_entry(scoped["totals"], (1, 0, 2500, 500), (0, 1, 1))
    assert [item["bucket"] for item in scoped["series"]] == ["2026-W24"]
    assert [item["activity_type"] for item in scoped["by_activity"]] == ["Mixed"]

    empty_resp = await client.get(
        "/api/dashboard/volume", params={**base, "activity_type": "Swimming"}
    )
    assert empty_resp.status_code == 200
    empty = empty_resp.json()
    assert empty["resource"]["state"] == "empty"
    _assert_volume_entry(empty["totals"], (0, 0, 0, 0), (0, 0, 0))
    assert empty["series"] == [] and empty["by_activity"] == []


def test_route_summary_is_local_and_ordered() -> None:
    from app.api.dashboard import _route_summary
    from app.models.templates import GpsRoute

    summary = _route_summary(GpsRoute(coordinates=[[103.8, 1.3], [103.81, 1.31], [103.82, 1.3]]))
    assert summary is not None
    assert summary.point_count == 3
    assert summary.start == [103.8, 1.3]
    assert summary.end == [103.82, 1.3]
    assert summary.distance_meters > 0
    assert summary.bounds.min_longitude == pytest.approx(103.8)


@pytest.mark.asyncio
async def test_dashboard_steps_adapts_the_same_fact_snapshot_as_chat_query(
    client: AsyncClient, db: duckdb.DuckDBPyConnection
) -> None:
    """Chat and dashboard trends share the normalized local analytics path."""
    response = await client.get("/api/dashboard/steps?start=2026-06-01&end=2026-06-10")
    expected = queries.get_trend(
        db,
        "HKQuantityTypeIdentifierStepCount",
        "day",
        date(2026, 6, 1),
        date(2026, 6, 10),
        aggregation="sum",
    )
    assert response.status_code == 200
    assert response.json()["series"] == [point.model_dump() for point in expected.series]


@pytest.mark.asyncio
async def test_workout_detail_not_found_and_invalid_id_are_safe(client: AsyncClient) -> None:
    not_found = await client.get("/api/dashboard/workouts/99999")
    invalid = await client.get("/api/dashboard/workouts/0")
    assert not_found.status_code == 404
    assert not_found.json()["detail"] == "Workout not found"
    assert invalid.status_code == 422


@pytest.mark.asyncio
async def test_workout_detail_rejects_a_stale_dataset_fingerprint(client: AsyncClient) -> None:
    """A deep link cannot silently resolve to a rebuilt local workout ID."""
    detail = await client.get("/api/dashboard/workouts/1")
    assert detail.status_code == 200
    fingerprint = detail.json()["fingerprint"]
    matched = await client.get(f"/api/dashboard/workouts/1?fingerprint={fingerprint}")
    stale = await client.get("/api/dashboard/workouts/1?fingerprint=0000000000000000")
    assert matched.status_code == 200
    assert stale.status_code == 404
    assert stale.json()["detail"] == "Workout link no longer matches this dataset"


@pytest.mark.asyncio
async def test_dashboard_summary_normalizes_mixed_energy_units_and_scope(
    client: AsyncClient, db: duckdb.DuckDBPyConnection
) -> None:
    """GET /api/dashboard/summary converts mixed energy units to kJ across days and scopes."""
    db.executemany(
        "INSERT INTO activity_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [
            ("2026-07-01", 500.0, 600.0, "Cal", 45.0, 60.0, 25.0, 30.0, 10, 12),
            ("2026-07-02", 2100.0, 2500.0, "kJ", 40.0, 60.0, 30.0, 30.0, 12, 12),
            ("2026-07-03", 100.0, 2000.0, "cal", 20.0, None, 15.0, None, 8, None),
            ("2026-07-04", 4184.0, None, "J", 35.0, 0.0, 20.0, 0.0, 9, 0),
            ("2026-07-05", 300.0, 500.0, "BTU", 25.0, 60.0, 18.0, 30.0, 7, 12),
        ],
    )

    resp = await client.get(
        "/api/dashboard/summary", params={"start": "2026-07-01", "end": "2026-07-05"}
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["api_version"] == "v1"
    assert body["resource"]["state"] == "success"
    assert [day["date"] for day in body["days"]] == [f"2026-07-0{d}" for d in range(5, 0, -1)]
    by_date = {day["date"]: day for day in body["days"]}

    expected_energy = {
        "2026-07-01": (2092.0, 2510.4),
        "2026-07-02": (2100.0, 2500.0),
        "2026-07-03": (0.4184, 8.368),
        "2026-07-04": (4.184, None),
        "2026-07-05": (None, None),
    }
    for day, (energy, goal) in expected_energy.items():
        assert by_date[day]["energy_kj"] == (None if energy is None else pytest.approx(energy))
        assert by_date[day]["energy_goal_kj"] == (None if goal is None else pytest.approx(goal))
    assert (
        by_date["2026-07-03"]["exercise_goal_min"],
        by_date["2026-07-03"]["stand_goal_hours"],
    ) == (None, None)
    assert (
        by_date["2026-07-04"]["exercise_goal_min"],
        by_date["2026-07-04"]["stand_goal_hours"],
    ) == (0.0, 0)
    btu_day = by_date["2026-07-05"]
    assert (btu_day["exercise_min"], btu_day["stand_hours"]) == (18.0, 7)

    empty = await client.get(
        "/api/dashboard/summary", params={"start": "2025-01-01", "end": "2025-01-07"}
    )
    assert empty.status_code == 200
    assert empty.json()["days"] == []
    assert empty.json()["resource"]["state"] == "empty"

    for day_range, expected_state, expected_present in [
        ({"start": "2025-01-01", "end": "2025-01-07"}, "out_of_range", False),
        ({"start": "2026-07-05", "end": "2026-07-05"}, "available", True),
    ]:
        caps = await client.get("/api/dashboard/capabilities", params=day_range)
        rings = next(c for c in caps.json()["capabilities"] if c["name"] == "activity_rings")
        assert rings == {
            "name": "activity_rings",
            "present": expected_present,
            "state": expected_state,
        }


@pytest.mark.asyncio
async def test_dashboard_summary_sanitizes_malformed_non_energy_rows_over_http(
    client: AsyncClient, db: duckdb.DuckDBPyConnection
) -> None:
    """Malformed non-energy readings become null over HTTP while valid peers and zeros stay."""
    import json

    db.executemany(
        "INSERT INTO activity_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [
            ("2026-07-10", 500.0, 600.0, "Cal", 40.0, 60.0, 25.0, float("nan"), 10, 12),
            ("2026-07-11", 500.0, 600.0, "Cal", 40.0, 60.0, float("1e309"), float("-inf"), -1, 12),
            ("2026-07-12", 500.0, 600.0, "Cal", 40.0, 60.0, -5.0, 30.0, 8, -12),
            ("2026-07-13", 0.0, 500.0, "kJ", 0.0, 0.0, -0.0, 0.0, 0, 0),
        ],
    )

    resp = await client.get(
        "/api/dashboard/summary", params={"start": "2026-07-10", "end": "2026-07-13"}
    )
    assert resp.status_code == 200
    assert "-0.0" not in resp.text

    def _reject_constant(token: str) -> None:
        raise AssertionError(f"Non-finite JSON token: {token}")

    body = json.loads(resp.text, parse_constant=_reject_constant)
    by_date = {day["date"]: day for day in body["days"]}

    assert by_date["2026-07-10"] == {
        "date": "2026-07-10",
        "energy_kj": pytest.approx(2092.0),
        "energy_goal_kj": pytest.approx(2510.4),
        "exercise_min": 25.0,
        "exercise_goal_min": None,
        "stand_hours": 10,
        "stand_goal_hours": 12,
    }
    assert by_date["2026-07-11"] == {
        "date": "2026-07-11",
        "energy_kj": pytest.approx(2092.0),
        "energy_goal_kj": pytest.approx(2510.4),
        "exercise_min": None,
        "exercise_goal_min": None,
        "stand_hours": None,
        "stand_goal_hours": 12,
    }
    assert by_date["2026-07-12"] == {
        "date": "2026-07-12",
        "energy_kj": pytest.approx(2092.0),
        "energy_goal_kj": pytest.approx(2510.4),
        "exercise_min": None,
        "exercise_goal_min": 30.0,
        "stand_hours": 8,
        "stand_goal_hours": None,
    }
    assert by_date["2026-07-13"] == {
        "date": "2026-07-13",
        "energy_kj": 0.0,
        "energy_goal_kj": 500.0,
        "exercise_min": 0.0,
        "exercise_goal_min": 0.0,
        "stand_hours": 0,
        "stand_goal_hours": 0,
    }


@pytest.mark.asyncio
async def test_dashboard_summary_normal_api_path_sanitizes_activated_dataset(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Real dataset_snapshot() API path (no DB override) serves finite honest summary JSON."""
    from app.db.dashboard_cache import clear_dashboard_cache
    from app.db.dataset_lifecycle import DatasetLifecycle
    from app.db.schema import SQL_CREATE_TABLES
    from app.state.app_state import AppStateRepository

    db_path = tmp_path / "health.duckdb"
    state_path = tmp_path / "app_state.sqlite"
    export_root = tmp_path / "export"
    export_root.mkdir()
    export_file = export_root / "export.xml"
    export_file.write_text("<HealthData/>", encoding="utf-8")

    monkeypatch.setenv("TTI_DB_PATH", str(db_path))
    monkeypatch.setenv("TTI_APP_STATE_PATH", str(state_path))
    clear_dashboard_cache()

    repo = AppStateRepository(state_path)
    repo.migrate()
    lifecycle = DatasetLifecycle(db_path)
    with lifecycle.writer_lock():
        staging = lifecycle.new_staging()
        with duckdb.connect(str(staging)) as staging_conn:
            staging_conn.execute(SQL_CREATE_TABLES)
            staging_conn.execute(
                "INSERT INTO activity_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                ["2026-07-20", 500.0, 600.0, "Cal", 40.0, 60.0, 20.0, float("inf"), 9, -2],
            )
        counts = {
            "records": 0,
            "record_metadata": 0,
            "hrv_beats": 0,
            "workouts": 0,
            "workout_events": 0,
            "workout_statistics": 0,
            "workout_routes": 0,
            "workout_metadata": 0,
            "activity_summaries": 1,
        }
        dataset = repo.build_file_manifest(
            export_file,
            parser_version="v2",
            schema_version="1",
            worker_count=1,
            coverage_start="2026-07-20",
            coverage_end="2026-07-20",
            counts=counts,
        )
        lifecycle.activate(staging, dataset, export_root, repo)

    try:
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as http:
            resp = await http.get(
                "/api/dashboard/summary", params={"start": "2026-07-20", "end": "2026-07-20"}
            )
    finally:
        clear_dashboard_cache()

    assert resp.status_code == 200
    body = resp.json()
    assert body["resource"]["dataset_version_id"] is not None
    assert body["days"] == [
        {
            "date": "2026-07-20",
            "energy_kj": pytest.approx(2092.0),
            "energy_goal_kj": pytest.approx(2510.4),
            "exercise_min": 20.0,
            "exercise_goal_min": None,
            "stand_hours": 9,
            "stand_goal_hours": None,
        }
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "path,params",
    [
        ("/api/dashboard/summary", {"start": "not-a-date"}),
        ("/api/dashboard/workouts", {"end": "not-a-date"}),
        ("/api/dashboard/steps", {"granularity": "hour"}),
        ("/api/dashboard/heart", {"start": "2026-06-10", "end": "2026-06-01"}),
    ],
)
async def test_dashboard_bad_input_is_rejected(
    client: AsyncClient, path: str, params: dict[str, str]
) -> None:
    response = await client.get(path, params=params)
    assert response.status_code == 422
