"""Workout filter choices and counts cover the date window before paging."""

import duckdb
import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient

from app.api import dashboard
from app.db.schema import SQL_CREATE_TABLES
from app.state.app_state import AppStateRepository

WINDOW = {"start": "2026-06-01", "end": "2026-06-30"}
NULL_FIELDS = ("duration_minutes", "avg_heart_rate", "distance_meters", "energy_burned_kj")
ACT_100 = [f"Act_{i:03d}" for i in range(100)]
SRC_100 = [f"Src_{i:03d}" for i in range(100)]


def _facets(counts, sources, total, all_act=None, truncated=False):
    return {
        "activity_counts": counts,
        "sources": sources,
        "total": total,
        "all_activities": total if all_act is None else all_act,
        "truncated": truncated,
    }


def _insert(conn, *rows):
    sql = (
        "INSERT INTO workouts (id, activity_type, source_name, start_date, end_date) "
        "VALUES (?, ?, ?, ?::TIMESTAMP, ?::TIMESTAMP)"
    )
    for wid, act, src, *rest in rows:
        ts = rest[0] if rest else "2026-06-05 01:00:00"
        conn.execute(sql, [wid, act, src, ts, ts])


async def _get(client, **params):
    resp = await client.get("/api/dashboard/workouts", params=params)
    assert resp.status_code == 200
    body = resp.json()
    assert body["api_version"] == "v1"
    return body


@pytest.fixture
def db():
    with duckdb.connect(":memory:") as conn:
        conn.execute(SQL_CREATE_TABLES)
        yield conn


@pytest.fixture
async def client(db, tmp_path, monkeypatch):
    state_path = tmp_path / "app_state.sqlite"
    monkeypatch.setenv("TTI_APP_STATE_PATH", str(state_path))
    app = FastAPI()
    app.include_router(dashboard.router)
    app.state.app_state_repository = AppStateRepository(state_path)
    app.dependency_overrides[dashboard._get_conn] = lambda: db
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as http:
        yield http


async def test_first_page_includes_choices_hidden_beyond_a_cursor_tie(client, db, monkeypatch):
    _insert(db, (1, "Rowing", "Watch", "2026-06-01 01:00:00"))
    _insert(db, (2, "Rowing", "Garmin", "2026-06-02 01:00:00"))
    # The default page ends at id 3, tied with id 2. Multiple readings still count once.
    db.execute(
        """INSERT INTO workouts (id, activity_type, source_name, start_date, end_date)
           SELECT i, 'Running', 'Watch', '2026-06-02 01:00:00', '2026-06-02 01:30:00'
           FROM range(3, 53) AS t(i)"""
    )
    db.execute(
        """INSERT INTO workout_statistics (workout_id, type, sum, unit)
           VALUES (52, 'HKQuantityTypeIdentifierDistanceWalkingRunning', 200, 'm'),
                  (52, 'HKQuantityTypeIdentifierDistanceWalkingRunning', 300, 'm')"""
    )
    p1 = await _get(client, **WINDOW)
    ws = p1["workouts"]
    assert [w["id"] for w in ws] == list(range(52, 2, -1))
    assert {(w["activity_type"], w["source_name"]) for w in ws} == {("Running", "Watch")}
    assert p1["next_cursor"] is not None and p1["resource"]["dataset_version_id"] is None
    assert ws[0]["distance_meters"] == 500
    assert all(ws[1][field] is None for field in NULL_FIELDS)
    assert p1["filters"] == _facets({"Rowing": 2, "Running": 50}, ["Garmin", "Watch"], 52)
    assert list(p1["filters"]["activity_counts"]) == ["Rowing", "Running"]

    monkeypatch.setattr(
        dashboard, "get_workout_filters", lambda *a, **kw: pytest.fail("page 2 computed filters")
    )
    p2 = await _get(client, **WINDOW, cursor=p1["next_cursor"])
    assert "filters" not in p2 and [w["id"] for w in p2["workouts"]] == [2, 1]
    assert p2["next_cursor"] is None
    assert p2["resource"]["dataset_version_id"] is None
    assert all(p2["workouts"][0][field] is None for field in NULL_FIELDS)


async def test_empty_default_date_window_and_singapore_boundaries(client, db):
    empty = _facets({}, [], 0)
    for params in ({}, WINDOW):
        body = await _get(client, **params)
        assert body["workouts"] == [] and body["next_cursor"] is None
        assert body["resource"]["state"] == "empty" and body["filters"] == empty

    _insert(db, (1, "Old", "OldS", "2026-05-31 15:59:59"), (2, "S30", "S0", "2026-05-31 16:00:00"))
    _insert(db, (3, "D1", "S1", "2026-06-01 15:59:59"), (4, "D2a", "S2", "2026-06-01 16:00:00"))
    _insert(db, (5, "D2b", "S3", "2026-06-02 15:59:59"), (6, "D3", "S4", "2026-06-03 15:59:59"))
    _insert(db, (7, "After", "S5", "2026-06-03 16:00:00"), (8, "End", "S6", "2026-06-30 01:00:00"))
    assert (await _get(client, start="2026-04-01", end="2026-04-30"))["filters"] == empty

    default = await _get(client)
    df = default["filters"]
    assert (default["effective_start"], default["effective_end"]) == ("2026-06-01", "2026-06-30")
    assert [w["id"] for w in default["workouts"]] == list(range(8, 1, -1))
    assert "Old" not in df["activity_counts"] and "OldS" not in df["sources"]
    assert (df["total"], df["all_activities"]) == (7, 7)

    two = await _get(client, start="2026-06-02", end="2026-06-03")
    assert [w["id"] for w in two["workouts"]] == [6, 5, 4]
    assert two["filters"] == _facets({"D2a": 1, "D2b": 1, "D3": 1}, ["S2", "S3", "S4"], 3)
    one = await _get(client, start="2026-06-02", end="2026-06-02")
    assert [w["id"] for w in one["workouts"]] == [5, 4]
    assert one["filters"] == _facets({"D2a": 1, "D2b": 1}, ["S2", "S3"], 2)


async def test_narrowing_clearing_missing_and_source_zero_counts(client, db):
    _insert(db, (1, "Running", "Watch"), (2, "Running", "Watch"), (3, "Cycling", "Watch"))
    _insert(db, (4, "Running", "Phone"), (5, "Swimming", "Phone"))
    _insert(db, (6, "Rowing", "Garmin", "2026-05-15 01:00:00"))
    all_c = {"Cycling": 1, "Running": 3, "Swimming": 1}
    watch_c = {"Cycling": 1, "Running": 2, "Swimming": 0}
    zero_c, srcs = dict.fromkeys(all_c, 0), ["Phone", "Watch"]

    by_act = await _get(client, **WINDOW, activity_type="Running", limit=2)
    assert [w["id"] for w in by_act["workouts"]] == [4, 2]
    assert by_act["filters"] == _facets(all_c, srcs, 3, 5)
    p2 = await _get(client, **WINDOW, activity_type="Running", cursor=by_act["next_cursor"])
    assert "filters" not in p2 and [w["id"] for w in p2["workouts"]] == [1]

    for extra, ids, counts, total, all_act in (
        ({"source": "Watch", "limit": 2}, [3, 2], watch_c, 3, 3),
        ({"source": "Watch", "activity_type": "Running"}, [2, 1], watch_c, 2, 3),
        ({"source": "Watch", "activity_type": "Swimming"}, [], watch_c, 0, 3),
        ({"activity_type": "Rowing"}, [], all_c, 0, 5),
        ({"source": "Garmin"}, [], zero_c, 0, 0),
        ({"activity_type": "NoAct", "source": "NoSrc"}, [], zero_c, 0, 0),
        ({"source": "Watch", "limit": 2}, [3, 2], watch_c, 3, 3),
        ({"limit": 2}, [5, 4], all_c, 5, 5),
    ):
        body = await _get(client, **WINDOW, **extra)
        assert [w["id"] for w in body["workouts"]] == ids
        assert body["resource"]["state"] == ("success" if ids else "empty")
        assert body["filters"] == _facets(counts, srcs, total, all_act)


@pytest.mark.parametrize(
    ("extra", "ids", "c_tuple", "total", "all_act"),
    [
        ({}, [4, 3, 2, 1], (1, 2, 1), 4, 4),
        ({"activity_type": "Running"}, [3, 1], (1, 2, 1), 2, 4),
        ({"activity_type": "running"}, [2], (1, 2, 1), 1, 4),
        ({"source": "Watch"}, [2, 1], (0, 1, 1), 2, 2),
        ({"source": "watch"}, [3], (0, 1, 0), 1, 1),
        ({"source": "watch", "activity_type": "running"}, [], (0, 1, 0), 0, 1),
    ],
)
async def test_mixed_case_and_sorted_order(client, db, extra, ids, c_tuple, total, all_act):
    _insert(db, (1, "Running", "Watch"), (2, "running", "Watch"))
    _insert(db, (3, "Running", "watch"), (4, "Cycling", "garmin"))
    body = await _get(client, **WINDOW, **extra)
    counts = dict(zip(("Cycling", "Running", "running"), c_tuple, strict=True))
    assert [w["id"] for w in body["workouts"]] == ids
    assert body["filters"] == _facets(counts, ["Watch", "garmin", "watch"], total, all_act)
    assert list(body["filters"]["activity_counts"]) == ["Cycling", "Running", "running"]


@pytest.mark.parametrize(
    "bad",
    [{"activity_type": ""}, {"activity_type": "a" * 161}, {"source": ""}, {"source": "s" * 161}],
)
async def test_invalid_query_lengths_return_422(client, bad):
    resp = await client.get("/api/dashboard/workouts", params={**WINDOW, **bad})
    assert resp.status_code == 422


async def test_boundary_lengths_and_invalid_stored_names(client, db):
    act_160, src_160 = "泳" * 160, "表" * 160
    _insert(db, (1, "", "Watch"), (2, "a" * 161, "Garmin"), (3, "Running", ""))
    _insert(db, (4, "Cycling", "s" * 161), (5, "A", "S"), (6, act_160, src_160))
    srcs = ["Garmin", "S", "Watch", src_160]
    base_c = {"A": 1, "Cycling": 1, "Running": 1, act_160: 1}
    zero_c = dict.fromkeys(base_c, 0)

    for extra, ids, counts, total, all_act in (
        ({}, [6, 5, 4, 3, 2, 1], base_c, 6, 6),
        ({"activity_type": "A", "source": "S"}, [5], {**zero_c, "A": 1}, 1, 1),
        ({"activity_type": act_160, "source": src_160}, [6], {**zero_c, act_160: 1}, 1, 1),
        ({"source": "Watch"}, [1], zero_c, 1, 1),
        ({"activity_type": "Running"}, [3], base_c, 1, 6),
    ):
        body = await _get(client, **WINDOW, **extra)
        assert [w["id"] for w in body["workouts"]] == ids
        assert body["filters"] == _facets(counts, srcs, total, all_act)
        assert list(body["filters"]["activity_counts"]) == sorted(base_c)


async def test_cardinality_caps_truncation_and_out_of_cap_selection(client, db):
    db.execute(
        "INSERT INTO workouts (id, activity_type, source_name, start_date, end_date) "
        "SELECT i + 1, printf('Act_%03d', i), printf('Src_%03d', i), "
        "TIMESTAMP '2026-06-01 01:00:00' + i * INTERVAL 1 MINUTE, "
        "TIMESTAMP '2026-06-01 01:00:00' + i * INTERVAL 1 MINUTE FROM range(100) AS t(i)"
    )
    _insert(db, (101, "", "Src_000"), (102, "Act_000", "x" * 161), (103, "a" * 161, ""))
    assert (await _get(client, **WINDOW, limit=10))["filters"] == _facets(
        {f"Act_{i:03d}": (2 if i == 0 else 1) for i in range(100)}, SRC_100, 103
    )

    async def check(params, total, all_activities, *, activity=None, source=None, truncated=True):
        filters = (await _get(client, **WINDOW, **params))["filters"]
        assert list(filters["activity_counts"]) == ([*ACT_100, activity] if activity else ACT_100)
        assert filters["sources"] == ([*SRC_100, source] if source else SRC_100)
        assert filters["total"] == total
        assert filters["all_activities"] == all_activities
        assert filters["truncated"] is truncated
        if activity:
            assert filters["activity_counts"][activity] == total
        return filters

    # Restoring the only omitted activity means the list is complete, even with a zero count.
    a100, s100 = "Act_100", "Src_100"
    _insert(db, (104, a100, "Src_000"))
    await check({"limit": 5}, 104, 104)
    await check({"activity_type": a100}, 1, 104, activity=a100, truncated=False)
    await check({"activity_type": "Act_050"}, 1, 104)
    await check({"activity_type": "Act_999"}, 0, 104)
    await check({"source": "Src_001", "activity_type": a100}, 0, 1, activity=a100, truncated=False)

    # Now each category has one extra option. Selecting just one leaves the other truncated.
    _insert(db, (105, a100, s100))
    await check({"activity_type": a100}, 2, 105, activity=a100)
    by_source = await check({"source": s100}, 1, 1, source=s100)
    assert set(by_source["activity_counts"].values()) == {0}
    await check(
        {"source": s100, "activity_type": a100}, 1, 1, activity=a100, source=s100, truncated=False
    )
    await check({"source": "Src_050"}, 1, 1)
    await check({"source": "Src_999"}, 0, 0)

    # Selections far beyond any lookahead must survive without displacing the first 100.
    db.execute(
        """INSERT INTO workouts (id, activity_type, source_name, start_date, end_date)
           SELECT i + 5, printf('Act_%03d', i), printf('Src_%03d', i), '2026-06-05', '2026-06-05'
           FROM range(101, 500) AS t(i)"""
    )
    await check({"activity_type": "Act_499"}, 1, 504, activity="Act_499")
    await check({"source": "Src_000", "activity_type": "Act_499"}, 0, 3, activity="Act_499")
    await check({"source": "Src_499", "activity_type": a100}, 0, 1, activity=a100, source="Src_499")
    await check(
        {"source": "Src_499", "activity_type": "Act_499"},
        1,
        1,
        activity="Act_499",
        source="Src_499",
    )
