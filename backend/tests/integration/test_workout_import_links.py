"""Workout links pinned to an import cannot open a re-import's look-alike workout."""

from __future__ import annotations

from collections.abc import AsyncIterator, Generator
from pathlib import Path

import duckdb
import pytest
import pytest_asyncio
from httpx import ASGITransport, AsyncClient

from app.api import dashboard
from app.db.connection import DatasetSnapshot, bind_dataset_snapshot
from app.ingest.archive_routes import store_archive_routes
from app.ingest.coordinator import ingest_v2
from app.main import app
from app.state.app_state import DatasetVersion

FIXTURES = Path(__file__).resolve().parents[1] / "fixtures"
FIRST = "ds_" + "a" * 32
SECOND = "ds_" + "b" * 32


def _version(dataset_id: str) -> DatasetVersion:
    return DatasetVersion(
        id=dataset_id,
        content_hash_prefix="synthetic",
        source_size_bytes=0,
        parser_version="test",
        schema_version="test",
        worker_count=1,
        coverage_start=None,
        coverage_end=None,
        counts={},
        warnings=(),
        imported_at="2026-06-10T00:00:00+00:00",
        activated_at="2026-06-10T00:00:00+00:00",
        status="active",
    )


def _import(gpx: bytes | None) -> duckdb.DuckDBPyConnection:
    """The same synthetic XML; only the optional GPS archive differs (None = no consent)."""
    conn = duckdb.connect(":memory:")
    ingest_v2(str(FIXTURES / "sample.xml"), conn, n_workers=1)
    store_archive_routes(conn, None if gpx is None else lambda _path: gpx)
    return conn


@pytest_asyncio.fixture
async def imports() -> AsyncIterator[tuple[AsyncClient, dict[str, DatasetSnapshot]]]:
    first = _import((FIXTURES / "route.gpx").read_bytes())
    second = _import(None)
    active = {"snapshot": DatasetSnapshot(first, None, manifest=_version(FIRST))}

    def override() -> Generator[duckdb.DuckDBPyConnection, None, None]:
        snapshot = active["snapshot"]
        with bind_dataset_snapshot(snapshot):
            yield snapshot.connection

    active["replacement"] = DatasetSnapshot(second, None, manifest=_version(SECOND))
    app.dependency_overrides[dashboard._get_conn] = override
    try:
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            yield client, active
    finally:
        app.dependency_overrides.pop(dashboard._get_conn, None)
        first.close()
        second.close()


@pytest.mark.asyncio
async def test_pinned_link_rejects_identical_reimport_before_reading_route(
    imports: tuple[AsyncClient, dict[str, DatasetSnapshot]], monkeypatch: pytest.MonkeyPatch
) -> None:
    client, active = imports
    opened = (await client.get("/api/dashboard/workouts/1")).json()
    assert opened["route"]["state"] == "available"
    assert opened["resource"]["dataset_version_id"] == FIRST
    fingerprint = opened["fingerprint"]

    active["snapshot"] = active["replacement"]
    # An unpinned link cannot tell the imports apart: same ID, same fingerprint.
    legacy = await client.get(f"/api/dashboard/workouts/1?fingerprint={fingerprint}")
    assert legacy.status_code == 200
    assert legacy.json()["fingerprint"] == fingerprint
    assert legacy.json()["route"]["state"] == "excluded"
    assert legacy.json()["resource"]["dataset_version_id"] == SECOND

    reads: list[int] = []
    real_track = dashboard._workout_track
    monkeypatch.setattr(
        dashboard, "_workout_track", lambda conn, wid: reads.append(wid) or real_track(conn, wid)
    )
    profiles: list[object] = []
    real_context = dashboard.resolve_dashboard_context
    monkeypatch.setattr(
        dashboard,
        "resolve_dashboard_context",
        lambda conn, repo: profiles.append(conn) or real_context(conn, repo),
    )
    stale = await client.get(f"/api/dashboard/workouts/1?fingerprint={fingerprint}&dataset={FIRST}")
    assert stale.status_code == 404
    assert stale.json() == {"detail": "Workout link is from a different import"}
    assert reads == []
    assert profiles == []

    current = await client.get(
        f"/api/dashboard/workouts/1?fingerprint={fingerprint}&dataset={SECOND}"
    )
    assert current.status_code == 200
    assert current.json()["resource"]["dataset_version_id"] == SECOND
    assert reads == [1]


@pytest.mark.asyncio
async def test_pin_requires_an_active_import_and_a_safe_token(
    imports: tuple[AsyncClient, dict[str, DatasetSnapshot]],
) -> None:
    client, active = imports
    active["snapshot"] = DatasetSnapshot(active["snapshot"].connection, None)
    unbound = await client.get(f"/api/dashboard/workouts/1?dataset={FIRST}")
    assert unbound.status_code == 404
    assert unbound.json()["detail"] == "Workout link is from a different import"
    for unsafe in ("1", "ds_", "ds_a/b", "ds_" + "a" * 65):
        assert (await client.get(f"/api/dashboard/workouts/1?dataset={unsafe}")).status_code == 422
