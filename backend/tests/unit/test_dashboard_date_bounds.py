"""Dashboard API tests for calendar date bounds and edge-of-range bucketing."""

from __future__ import annotations

from collections.abc import Generator
from datetime import date
from typing import Any

import duckdb
import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient, Response

from app.api import dashboard
from app.db.schema import SQL_CREATE_TABLES
from tests.dataset_support import fixture_connection

_STEPS = "HKQuantityTypeIdentifierStepCount"
_INSERT_STEP = (
    "INSERT INTO records (id, type, source_name, unit, start_date, end_date, value) "
    "VALUES (?, ?, ?, ?, ?, ?, ?)"
)
_BOUNDS_DETAIL = "Requested date range is outside the supported local calendar bounds."
_REVERSED_DETAIL = "start must not be after end"
_MIN_SUPPORTED_ORDINAL = date(1, 1, 2).toordinal()

_ENDPOINTS: tuple[tuple[str, int], ...] = (
    ("summary", 7),
    ("workouts", 30),
    ("volume", 90),
    ("steps", 30),
    ("heart", 90),
    ("sleep", 30),
    ("sleep/stages", 30),
    ("capabilities", 30),
)
_ENDPOINT_NAMES: tuple[str, ...] = tuple(endpoint for endpoint, _ in _ENDPOINTS)
_TREND_ENDPOINTS: tuple[str, ...] = ("steps", "heart", "sleep")

_UNSUPPORTED_WINDOWS: tuple[tuple[str, str], ...] = (
    ("0001-01-01", "0001-01-07"),
    ("9999-12-25", "9999-12-31"),
    ("0001-01-01", "0001-01-01"),
    ("9999-12-31", "9999-12-31"),
)
_SUPPORTED_EDGE_WINDOWS: tuple[tuple[str, str], ...] = (
    ("0001-01-02", "0001-01-02"),
    ("9999-12-27", "9999-12-30"),
)


async def _get(conn: duckdb.DuckDBPyConnection, endpoint: str, **params: str) -> Response:
    app = FastAPI()
    app.include_router(dashboard.router)

    def get_conn() -> Generator[duckdb.DuckDBPyConnection, None, None]:
        yield from fixture_connection(conn)

    app.dependency_overrides[dashboard._get_conn] = get_conn
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        return await client.get(f"/api/dashboard/{endpoint}", params=params)


def _assert_ok_window(resp: Response, start: str, end: str) -> dict[str, Any]:
    assert resp.status_code == 200
    body: dict[str, Any] = resp.json()
    resource = body["resource"]
    assert (resource["effective_start"], resource["effective_end"]) == (start, end)
    return body


@pytest.fixture
def db() -> Generator[duckdb.DuckDBPyConnection, None, None]:
    with duckdb.connect(":memory:") as conn:
        conn.execute(SQL_CREATE_TABLES)
        for row_id, day in ((1, "2026-06-03"), (2, "9999-12-30")):
            conn.execute(
                _INSERT_STEP,
                [row_id, _STEPS, "Watch", "count", f"{day} 01:00:00", f"{day} 02:00:00", 100.0],
            )
        yield conn


@pytest.mark.parametrize("endpoint", _ENDPOINT_NAMES)
async def test_normal_period_control(db: duckdb.DuckDBPyConnection, endpoint: str) -> None:
    params = {"start": "2026-06-01", "end": "2026-06-07"}
    if endpoint == "steps":
        params["granularity"] = "day"
    body = _assert_ok_window(await _get(db, endpoint, **params), "2026-06-01", "2026-06-07")
    if endpoint == "steps":
        points = {point["bucket"]: point["value"] for point in body["series"]}
        assert points["2026-06-03"] == 100.0


@pytest.mark.parametrize("endpoint", _ENDPOINT_NAMES)
@pytest.mark.parametrize(("start", "end"), _UNSUPPORTED_WINDOWS)
async def test_unsupported_explicit_windows(
    db: duckdb.DuckDBPyConnection, endpoint: str, start: str, end: str
) -> None:
    resp = await _get(db, endpoint, start=start, end=end)
    assert resp.status_code == 422
    assert resp.json()["detail"] == _BOUNDS_DETAIL


@pytest.mark.parametrize("endpoint", _ENDPOINT_NAMES)
async def test_reversed_range_precedence(db: duckdb.DuckDBPyConnection, endpoint: str) -> None:
    resp = await _get(db, endpoint, start="9999-12-31", end="0001-01-01")
    assert resp.status_code == 422
    assert resp.json()["detail"] == _REVERSED_DETAIL


@pytest.mark.parametrize(("endpoint", "default_days"), _ENDPOINTS)
@pytest.mark.parametrize("case", ("exact_min_supported", "exact_min_rejected", "jan_15"))
async def test_implicit_start_respects_endpoint_default_days(
    db: duckdb.DuckDBPyConnection, endpoint: str, default_days: int, case: str
) -> None:
    if case == "exact_min_supported":
        end_date = date.fromordinal(_MIN_SUPPORTED_ORDINAL + default_days - 1)
    elif case == "exact_min_rejected":
        end_date = date.fromordinal(_MIN_SUPPORTED_ORDINAL + default_days - 2)
    else:
        end_date = date(1, 1, 15)

    start_ordinal = end_date.toordinal() - (default_days - 1)
    resp = await _get(db, endpoint, end=end_date.isoformat())

    if start_ordinal >= _MIN_SUPPORTED_ORDINAL:
        expected_start = date.fromordinal(start_ordinal).isoformat()
        _assert_ok_window(resp, expected_start, end_date.isoformat())
    else:
        assert resp.status_code == 422
        assert resp.json()["detail"] == _BOUNDS_DETAIL


@pytest.mark.parametrize("endpoint", _ENDPOINT_NAMES)
@pytest.mark.parametrize(("start", "end"), _SUPPORTED_EDGE_WINDOWS)
async def test_supported_neighbour_windows(
    db: duckdb.DuckDBPyConnection, endpoint: str, start: str, end: str
) -> None:
    _assert_ok_window(await _get(db, endpoint, start=start, end=end), start, end)


@pytest.mark.parametrize("endpoint", _TREND_ENDPOINTS)
@pytest.mark.parametrize("granularity", ("week", "month"))
async def test_max_edge_trend_week_and_month_buckets(
    db: duckdb.DuckDBPyConnection, endpoint: str, granularity: str
) -> None:
    resp = await _get(db, endpoint, start="9999-12-27", end="9999-12-30", granularity=granularity)
    body = _assert_ok_window(resp, "9999-12-27", "9999-12-30")
    series = body["series"]
    expected_bucket = "9999-W52" if granularity == "week" else "9999-12"
    assert [point["bucket"] for point in series] == [expected_bucket]
    if endpoint == "steps":
        assert series[0]["value"] == 100.0


async def test_max_edge_steps_daily_buckets(db: duckdb.DuckDBPyConnection) -> None:
    resp = await _get(db, "steps", start="9999-12-27", end="9999-12-30", granularity="day")
    series = _assert_ok_window(resp, "9999-12-27", "9999-12-30")["series"]
    assert [point["bucket"] for point in series] == [
        "9999-12-27",
        "9999-12-28",
        "9999-12-29",
        "9999-12-30",
    ]
    points = {point["bucket"]: point["value"] for point in series}
    assert points["9999-12-30"] == 100.0


@pytest.mark.parametrize("granularity", ("week", "month"))
async def test_max_edge_volume_buckets(db: duckdb.DuckDBPyConnection, granularity: str) -> None:
    resp = await _get(db, "volume", start="9999-12-27", end="9999-12-30", granularity=granularity)
    _assert_ok_window(resp, "9999-12-27", "9999-12-30")


@pytest.mark.parametrize("endpoint", _TREND_ENDPOINTS)
@pytest.mark.parametrize("granularity", ("week", "month"))
async def test_min_edge_trend_week_and_month_single_bucket(
    db: duckdb.DuckDBPyConnection, endpoint: str, granularity: str
) -> None:
    resp = await _get(db, endpoint, start="0001-01-02", end="0001-01-02", granularity=granularity)
    assert resp.status_code == 200
    assert len(resp.json()["series"]) == 1
