"""Dashboard workout list saved-route signal tests (synthetic in-memory data only)."""

from __future__ import annotations

from collections.abc import Generator
from datetime import date
from pathlib import Path

import duckdb
import pytest
from httpx import ASGITransport, AsyncClient
from pydantic import ValidationError

from app.analytics.registry import execute_recent_workouts, execute_workout_collection
from app.api import dashboard
from app.db.queries import (
    get_recent_workouts,
    get_saved_archive_route_workout_ids,
    get_workout_collection,
)
from app.db.schema import SQL_CREATE_TABLES
from app.ingest.archive_routes import ArchiveRoute, read_archive_route
from app.ingest.gpx import MAX_ROUTE_POINTS
from app.main import create_app
from app.models.dashboard import WorkoutSummary
from tests.dataset_support import fixture_connection

_CREATE_ARCHIVE_ROUTES_SQL = (
    "CREATE TABLE archive_routes ("
    "workout_id INTEGER, state VARCHAR, coords DOUBLE[2][], "
    "elevations_m DOUBLE[], elapsed_s DOUBLE[])"
)
_LEGACY_4COL_ROUTE_SETUP = (
    "CREATE TABLE archive_routes ("
    "workout_id INTEGER PRIMARY KEY, state VARCHAR NOT NULL, "
    "coords DOUBLE[2][], elevations_m DOUBLE[]); "
    "INSERT INTO archive_routes VALUES (1, 'available', [[103.8, 1.3]], NULL)"
)
_SELECT_ROUTE_ROW = (
    "SELECT 1 AS workout_id, 'available' AS state, "
    "[[103.8, 1.3]]::DOUBLE[2][] AS coords, NULL::DOUBLE[] AS elevations_m"
)


def _client_for_db(db: duckdb.DuckDBPyConnection) -> AsyncClient:
    app = create_app()

    def _override() -> Generator[duckdb.DuckDBPyConnection, None, None]:
        yield from fixture_connection(db)

    app.dependency_overrides[dashboard._get_conn] = _override
    return AsyncClient(transport=ASGITransport(app=app), base_url="http://test")


def test_workout_summary_omits_signal_unless_positive() -> None:
    base = {
        "id": 1,
        "activity_type": "Running",
        "date": "2026-06-05T07:00:00+08:00",
        "duration_minutes": 45.5,
        "avg_heart_rate": None,
        "distance_meters": 8500.0,
        "energy_burned_kj": None,
        "source_name": "Apple Watch",
        "fingerprint": "0123456789abcdef",
    }
    absent = WorkoutSummary(**base).model_dump()
    assert "has_saved_route" not in absent
    assert absent["avg_heart_rate"] is None and absent["energy_burned_kj"] is None

    present = WorkoutSummary(**base, has_saved_route=True).model_dump()
    assert present["has_saved_route"] is True
    assert {k: v for k, v in present.items() if k != "has_saved_route"} == absent

    with pytest.raises(ValidationError):
        WorkoutSummary(**base, has_saved_route=False)  # type: ignore[arg-type]


def test_batch_route_ids_match_read_archive_route_and_reject_malformed_and_duplicates() -> None:
    """Batch SQL validation matches read_archive_route on mixed NULLs, NaN/inf, and duplicates."""
    with duckdb.connect(":memory:") as conn:
        conn.execute("SET default_collation = 'nocase'")
        conn.execute(_CREATE_ARCHIVE_ROUTES_SQL)
        conn.execute(
            """
            INSERT INTO archive_routes VALUES
            (1, 'available', [[103.8, 1.3], [103.9, 1.4]], [10.0, 12.0], [0.0, 60.0]),
            (2, 'available', [[103.8, 1.3], [103.9, 1.4]], NULL, NULL),
            (3, 'available', [[103.8, 1.3]], [-3.5], NULL),
            (4, 'available', [[-180.0, -90.0], [180.0, 90.0]], [0.0, 8848.0], NULL),
            (5, 'available', [], NULL, NULL),
            (6, 'available', NULL, NULL, NULL),
            (7, 'available', [[181.0, 1.3]], NULL, NULL),
            (8, 'available', [[103.8, 'nan'::DOUBLE]], NULL, NULL),
            (9, 'available', [[103.8, '-nan'::DOUBLE]], NULL, NULL),
            (10, 'available', [['inf'::DOUBLE, 1.3]], NULL, NULL),
            (11, 'available', [['-inf'::DOUBLE, 1.3]], NULL, NULL),
            (12, 'available', [[103.8, 1.3], NULL], NULL, NULL),
            (13, 'available', [[103.8, 1.3], [NULL, 1.4]], NULL, NULL),
            (14, 'available', [[103.8, 1.3], [103.9, NULL]], NULL, NULL),
            (15, 'available', [[103.8, 1.3], [103.9, 1.4]], [10.0, NULL], NULL),
            (16, 'available', [[103.8, 1.3], [103.9, 1.4]], [NULL, 12.0], NULL),
            (17, 'available', [[103.8, 1.3], [103.9, 1.4]], [10.0], NULL),
            (18, 'available', [[103.8, 1.3]], [10.0, 12.0], NULL),
            (19, 'available', [[103.8, 1.3], [103.9, 1.4]], [10.0, 'inf'::DOUBLE], NULL),
            (20, 'available', [[103.8, 1.3], [103.9, 1.4]], [10.0, '-inf'::DOUBLE], NULL),
            (21, 'available', [[103.8, 1.3], [103.9, 1.4]], [10.0, 'nan'::DOUBLE], NULL),
            (22, 'available', [[103.8, 1.3], [103.9, 1.4]], [10.0, '-nan'::DOUBLE], NULL),
            (23, 'available',
             list_transform(range(?), x -> [103.8, 1.3]::DOUBLE[2]), NULL, NULL),
            (24, 'AVAILABLE', [[103.8, 1.3]], NULL, NULL),
            (25, 'excluded', NULL, NULL, NULL),
            (26, 'invalid', NULL, NULL, NULL),
            (27, 'missing', NULL, NULL, NULL),
            (28, 'pending', [[103.8, 1.3]], NULL, NULL),
            (29, NULL, [[103.8, 1.3]], NULL, NULL),
            (30, 'available', [[103.8, 1.3]], NULL, NULL),
            (30, 'available', [[103.9, 1.4]], NULL, NULL),
            (31, 'available', [[103.8, 1.3]], NULL, NULL),
            (31, 'invalid', NULL, NULL, NULL)
            """,
            [MAX_ROUTE_POINTS + 1],
        )

        assert get_saved_archive_route_workout_ids(conn, []) == frozenset()
        assert get_saved_archive_route_workout_ids(conn, [2, 5]) == frozenset({2})

        all_ids = list(range(1, 32))
        signaled = get_saved_archive_route_workout_ids(conn, all_ids)
        assert signaled == frozenset({1, 2, 3, 4})
        for wid in range(1, 30):
            detail = read_archive_route(conn, wid)
            expected = detail is not None and detail.state == "available"
            assert (wid in signaled) is expected, f"mismatch for workout_id={wid}"
        assert 30 not in signaled and 31 not in signaled


@pytest.mark.parametrize(
    ("setup_sql", "expected"),
    [
        ("", frozenset()),
        (_LEGACY_4COL_ROUTE_SETUP, frozenset({1})),
        (
            "CREATE TABLE archive_routes (workout_id INTEGER PRIMARY KEY, "
            "state VARCHAR NOT NULL, coords DOUBLE[2][], elevations_m DOUBLE[], "
            "elapsed_s INTERVAL[]); "
            "INSERT INTO archive_routes VALUES "
            "(1, 'available', [[103.8, 1.3]], [10.0], ['0 days'])",
            frozenset({1}),
        ),
        (f"CREATE VIEW archive_routes AS {_SELECT_ROUTE_ROW}", frozenset()),
        (f"CREATE TEMP TABLE archive_routes AS {_SELECT_ROUTE_ROW}", frozenset()),
        (
            f"{_LEGACY_4COL_ROUTE_SETUP}; CREATE TEMP TABLE archive_routes AS {_SELECT_ROUTE_ROW}",
            frozenset(),
        ),
        (
            f"{_LEGACY_4COL_ROUTE_SETUP}; CREATE TEMP VIEW archive_routes AS {_SELECT_ROUTE_ROW}",
            frozenset(),
        ),
        (
            f"CREATE SCHEMA other; CREATE TABLE other.archive_routes AS {_SELECT_ROUTE_ROW}",
            frozenset(),
        ),
        ("CREATE TABLE archive_routes (workout_id INTEGER, state VARCHAR)", frozenset()),
        (
            "CREATE TABLE archive_routes "
            "(workout_id INTEGER, state VARCHAR, coords VARCHAR, elevations_m DOUBLE[])",
            frozenset(),
        ),
    ],
)
def test_archive_routes_schema_and_shadow_guard(setup_sql: str, expected: frozenset[int]) -> None:
    """Older 4-col and foreign elapsed_s schemas work; views, shadows, and bad schemas stay safe."""
    with duckdb.connect(":memory:") as conn:
        if setup_sql:
            conn.execute(setup_sql)
        assert get_saved_archive_route_workout_ids(conn, [1, 2]) == expected


def test_saved_route_parts_match_read_archive_route_and_fail_closed() -> None:
    """A part list signals a route only when the detail read would draw its parts unjoined."""
    three = [[103.8, 1.3], [103.9, 1.4], [104.0, 1.5]]
    rows: dict[int, tuple[list[list[float]], list[int | None] | None]] = {
        1: (three, []),
        2: (three, [1]),
        3: (three, [1, 2]),
        4: (three, None),
        5: (three, [0]),
        6: (three, [3]),
        7: (three, [2, 1]),
        8: (three, [1, 1]),
        9: (three, [None]),
        10: (three, [1, None]),
        11: (three, [-1]),
        12: ([[103.8, 1.3]], []),
        13: ([[103.8, 1.3]], [1]),
    }
    with duckdb.connect(":memory:") as conn:
        conn.execute("SET default_collation = 'nocase'")
        conn.execute("SET default_order = 'DESC'")
        conn.execute(f"{_CREATE_ARCHIVE_ROUTES_SQL[:-1]}, segment_starts INTEGER[])")
        conn.executemany(
            "INSERT INTO archive_routes VALUES (?, 'available', ?, NULL, NULL, ?)",
            [[wid, coords, starts] for wid, (coords, starts) in rows.items()],
        )
        conn.execute("INSERT INTO archive_routes VALUES (14, 'excluded', NULL, NULL, NULL, NULL)")

        signaled = get_saved_archive_route_workout_ids(conn, list(range(1, 15)))
        assert signaled == frozenset({1, 2, 3, 12})
        for wid in range(1, 15):
            detail = read_archive_route(conn, wid)
            assert (wid in signaled) is (detail is not None and detail.state == "available"), wid
        parts = {wid: read_archive_route(conn, wid) for wid in (1, 2, 3, 14)}
        assert [p.track.segment_starts if p and p.track else None for p in parts.values()] == [
            None,
            (1,),
            (1, 2),
            None,
        ]
        assert parts[14] is not None and parts[14].state == "excluded"


@pytest.mark.parametrize(
    ("column", "value"),
    [
        ("VARCHAR", "[1]"),
        ("VARCHAR[]", ["1"]),
        ("BIGINT[]", [1]),
        ("DOUBLE[]", [1.0]),
        ("BOOLEAN[]", [True]),
        ("INTEGER[][]", [[1]]),
        ("INTEGER", 1),
    ],
)
def test_foreign_part_column_types_fail_closed(column: str, value: object) -> None:
    """A part column that is not INTEGER[] can never be read as permission to join."""
    with duckdb.connect(":memory:") as conn:
        conn.execute(f"{_CREATE_ARCHIVE_ROUTES_SQL[:-1]}, segment_starts {column})")
        conn.executemany(
            "INSERT INTO archive_routes VALUES (?, ?, ?, NULL, NULL, ?)",
            [
                [1, "available", [[103.8, 1.3], [103.9, 1.4]], value],
                [2, "available", [[103.8, 1.3]], None],
                [3, "excluded", None, None],
            ],
        )
        assert get_saved_archive_route_workout_ids(conn, [1, 2, 3]) == frozenset()
        assert [read_archive_route(conn, wid) for wid in (1, 2, 3)] == [
            ArchiveRoute(None, "invalid"),
            ArchiveRoute(None, "invalid"),
            ArchiveRoute(None, "excluded"),
        ]


@pytest.mark.asyncio
async def test_get_workouts_scopes_lookup_to_page_skips_empty_and_keeps_shared_contracts(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """API lookup runs only on page rows (no lookahead, skips empty); shared callers unchanged."""
    monkeypatch.setenv("TTI_APP_STATE_PATH", str(tmp_path / "state.sqlite"))

    looked_up_batches: list[list[int]] = []
    real_lookup = dashboard.get_saved_archive_route_workout_ids

    def _spy_lookup(conn: duckdb.DuckDBPyConnection, workout_ids: list[int]) -> frozenset[int]:
        looked_up_batches.append(list(workout_ids))
        return real_lookup(conn, workout_ids)

    monkeypatch.setattr(dashboard, "get_saved_archive_route_workout_ids", _spy_lookup)

    with duckdb.connect(":memory:") as conn:
        conn.execute(SQL_CREATE_TABLES)
        conn.execute(
            """
            INSERT INTO workouts
                (id, activity_type, duration, duration_unit, source_name, start_date, end_date)
            VALUES
                (1, 'Running', 30, 'min', 'Watch', '2026-06-05 01:00:00', '2026-06-05 01:30:00'),
                (2, 'Running', 40, 'min', 'Watch', '2026-06-06 01:00:00', '2026-06-06 01:40:00'),
                (3, 'Cycling', 50, 'min', 'Phone', '2026-06-06 01:00:00', '2026-06-06 01:50:00'),
                (4, 'Running', 20, 'min', 'Phone', '2026-06-06 01:00:00', '2026-06-06 01:20:00')
            """
        )
        conn.execute(_CREATE_ARCHIVE_ROUTES_SQL)
        conn.execute(
            """
            INSERT INTO archive_routes VALUES
                (1, 'available', [[103.8, 1.3]], NULL, NULL),
                (2, 'invalid', NULL, NULL, NULL),
                (3, 'available', [[103.8, 1.3], [103.9, 1.4]], [10.0, 12.0], [0.0, 60.0]),
                (4, 'available', [[103.8, 1.3]], NULL, NULL),
                (4, 'available', [[103.8, 1.3]], NULL, NULL)
            """
        )

        # Shared callers remain strictly 9-tuple and chat recent_workouts is untouched.
        base_rows = get_workout_collection(
            conn, date(2026, 6, 1), date(2026, 6, 10), None, None, None, None, 10
        )
        assert [len(r) for r in base_rows] == [9, 9, 9, 9]
        assert (
            execute_workout_collection(
                conn, {"start": date(2026, 6, 1), "end": date(2026, 6, 10), "limit": 10}
            )
            == base_rows
        )
        recent = get_recent_workouts(conn, n=4)
        assert recent is not None and [w.workout_id for w in recent.workouts] == [4, 3, 2, 1]
        assert "has_saved_route" not in recent.model_dump()["workouts"][0]
        assert execute_recent_workouts(conn, {"n": 4}) == recent
        assert looked_up_batches == []

        async with _client_for_db(conn) as client:
            base_params: dict[str, str | int] = {
                "start": "2026-06-01",
                "end": "2026-06-10",
                "limit": 2,
            }
            page1 = (await client.get("/api/dashboard/workouts", params=base_params)).json()
            assert page1["next_cursor"] is not None
            page2 = (
                await client.get(
                    "/api/dashboard/workouts",
                    params={**base_params, "cursor": page1["next_cursor"]},
                )
            ).json()
            assert page2["next_cursor"] is None

            seen = [*page1["workouts"], *page2["workouts"]]
            assert [w["id"] for w in seen] == [4, 3, 2, 1]
            assert [w["id"] for w in seen if "has_saved_route" in w] == [3, 1]
            assert all(w["has_saved_route"] is True for w in seen if "has_saved_route" in w)
            # Lookahead row (id=2 on page 1) was never included in page 1's batch lookup.
            assert looked_up_batches == [[4, 3], [2, 1]]

            filtered = (
                await client.get(
                    "/api/dashboard/workouts",
                    params={
                        "start": "2026-06-01",
                        "end": "2026-06-10",
                        "activity_type": "Running",
                        "source": "Watch",
                    },
                )
            ).json()["workouts"]
            assert [w["id"] for w in filtered] == [2, 1]
            assert "has_saved_route" not in filtered[0]
            assert filtered[1]["has_saved_route"] is True
            assert looked_up_batches[-1] == [2, 1]

            calls_before_empty = len(looked_up_batches)
            empty = (
                await client.get(
                    "/api/dashboard/workouts",
                    params={"start": "2026-07-01", "end": "2026-07-02"},
                )
            ).json()
            assert empty["workouts"] == []
            assert empty["next_cursor"] is None
            assert empty["resource"]["state"] == "empty"
            assert len(looked_up_batches) == calls_before_empty
