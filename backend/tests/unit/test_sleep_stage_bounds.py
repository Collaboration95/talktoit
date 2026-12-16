"""Public sleep-stage API tests for malformed starts, collation, and bounds."""

from unittest.mock import Mock

import duckdb
import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient

from app.api import dashboard
from app.db.schema import SQL_CREATE_TABLES
from app.state.app_state import AppStateRepository
from tests.dataset_support import fixture_connection

_DAY = "2026-06-01"
_SLEEP = "HKCategoryTypeIdentifierSleepAnalysis"
_INSERT = (
    "INSERT INTO records(id,type,source_name,start_date,end_date,text_value) VALUES(?,?,?,?,?,?)"
)
_BAD_STARTS = (
    "infinity",
    "-infinity",
    "0001-12-31 (BC)",
    "10000-01-01",
    "0001-01-01",
    "9999-12-31",
)


async def _get(conn, **params):
    app = FastAPI()
    app.include_router(dashboard.router)

    def get_conn():
        yield from fixture_connection(conn)

    app.dependency_overrides[dashboard._get_conn] = get_conn
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        return await client.get("/api/dashboard/sleep/stages", params=params)


def _assert_core(resp):
    assert resp.status_code == 200
    body = resp.json()
    assert (body["total_asleep_hours"], body["stages_hours"]) == (1.0, {"core": 1.0})
    return body["resource"]


@pytest.fixture
def stage_db():
    with duckdb.connect(":memory:") as conn:
        conn.execute(SQL_CREATE_TABLES)
        conn.execute(
            _INSERT, [1, _SLEEP, "Watch", f"{_DAY} 00:00:00", f"{_DAY} 01:00:00", "AsleepCore"]
        )
        yield conn


@pytest.mark.parametrize("bad_start", _BAD_STARTS)
async def test_malformed_starts_keep_stages_bounds_and_snapshot(stage_db, bad_start):
    dataset = AppStateRepository().activate(
        source_bytes=b"synthetic",
        source_size_bytes=9,
        parser_version="v2",
        schema_version="1",
        worker_count=1,
        coverage_start=_DAY,
        coverage_end=_DAY,
        counts={"records": 2},
    )
    stage_db.execute(_INSERT, [2, _SLEEP, "Watch", bad_start, bad_start, "AsleepDeep"])
    for params in ({"start": _DAY, "end": _DAY}, {}):
        resource = _assert_core(await _get(stage_db, **params))
        assert (resource["coverage_start"], resource["coverage_end"]) == (_DAY, _DAY)
        assert resource["dataset_version_id"] == dataset.id


async def test_malformed_fallback_uses_global_anchor_from_other_tables(stage_db):
    stage_db.execute(_INSERT, [2, _SLEEP, "Watch", "infinity", "infinity", "AsleepDeep"])
    stage_db.execute(
        "INSERT INTO workouts(id,activity_type,source_name,start_date,end_date) "
        "VALUES(1,'Run','Watch','2026-05-20','2026-05-20');"
        "INSERT INTO activity_summaries(date_components) VALUES('2026-06-20'),('9999-12-31')"
    )
    resource = _assert_core(await _get(stage_db))
    assert (resource["coverage_start"], resource["coverage_end"]) == ("2026-05-20", "2026-06-20")
    assert resource["effective_end"] == "2026-06-20"


@pytest.mark.parametrize("mode", ["column", "default"])
async def test_nocase_collation_keeps_case_sensitive_labels(mode):
    with duckdb.connect(":memory:") as conn:
        if mode == "default":
            conn.execute("SET default_collation='nocase'")
        col = "VARCHAR COLLATE NOCASE" if mode == "column" else "VARCHAR"
        conn.execute(SQL_CREATE_TABLES.replace("text_value    VARCHAR", f"text_value {col}"))
        for i, lbl in ((1, "AsleepCore"), (2, "asleeprem")):
            conn.execute(_INSERT, [i, _SLEEP, "Watch", f"{_DAY} 00:00:00", f"{_DAY} 01:00:00", lbl])
        _assert_core(await _get(conn))


async def test_invalid_calendar_requests_return_422(stage_db):
    for params in (
        {"start": "0001-01-01", "end": _DAY},
        {"start": _DAY, "end": "9999-12-31"},
        {"end": "0001-01-08"},
        {"end": "0001-01-30"},
    ):
        assert (await _get(stage_db, **params)).status_code == 422


async def test_healthy_path_propagates_unrelated_type_error(stage_db, monkeypatch):
    monkeypatch.setattr(dashboard, "resolve_dashboard_context", Mock(side_effect=TypeError("boom")))
    with pytest.raises(TypeError, match="boom"):
        await _get(stage_db)
