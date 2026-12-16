"""Integration regressions for ranked workout links and get_top_workouts SQL edge cases."""

from __future__ import annotations

import re
from collections.abc import AsyncIterator, Iterator, Sequence
from contextlib import closing
from datetime import date
from pathlib import Path
from typing import Literal
from unittest.mock import MagicMock

import duckdb
import pytest
from httpx import ASGITransport, AsyncClient

from app.api.chat import _get_conn as chat_conn
from app.api.chat import _get_gateway
from app.api.dashboard import _get_conn as dash_conn
from app.db.queries import (
    TrainingVolumeBucket,
    TrainingVolumeMeasured,
    get_last_workout,
    get_period_summary,
    get_top_workouts,
    get_training_volume,
)
from app.db.schema import reset_schema
from app.llm.provider_gateway import ProviderGateway
from app.main import create_app
from tests.dataset_support import fixture_connection

Conn = duckdb.DuckDBPyConnection
Metric = Literal["distance", "duration", "avg_hr", "energy"]
StatSample = tuple[float | None, str]
HeartRateSample = StatSample | tuple[float | None, str, float | None]
JUNE = (date(2026, 6, 1), date(2026, 6, 30))
WORKOUTS = "/api/dashboard/workouts"
FIELDS = (
    "duration_minutes",
    "distance_meters",
    "energy_burned_kj",
    "avg_heart_rate",
    "max_heart_rate",
)


@pytest.fixture
def db() -> Iterator[Conn]:
    with closing(duckdb.connect(":memory:")) as conn:
        reset_schema(conn)
        yield conn


@pytest.fixture
async def client(
    db: Conn, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> AsyncIterator[AsyncClient]:
    monkeypatch.setenv("TTI_APP_STATE_PATH", str(tmp_path / "state.sqlite"))
    app = create_app()
    gw = ProviderGateway(MagicMock(), mode="local_only", provider="groq")

    def bound_conn() -> Iterator[Conn]:
        yield from fixture_connection(db)

    app.dependency_overrides[chat_conn] = bound_conn
    app.dependency_overrides[dash_conn] = bound_conn
    app.dependency_overrides[_get_gateway] = lambda: gw
    try:
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as http:
            yield http
    finally:
        app.dependency_overrides.clear()


def _run(
    conn: Conn,
    wid: int,
    dur: float | None = 30.0,
    u: str | None = "min",
    *,
    day: str = "05 00",
    distances: Sequence[StatSample] = (),
    energies: Sequence[StatSample] = (),
    heart_rates: Sequence[HeartRateSample] = (),
) -> None:
    ts, hk = f"2026-06-{day}:00:00", "HKQuantityTypeIdentifier"
    conn.execute(
        "INSERT INTO workouts (id, activity_type, start_date, end_date, duration, duration_unit, "
        "source_name) VALUES (?, 'Running', ?, ?, ?, ?, 'Watch')",
        (wid, ts, ts, dur, u),
    )
    rows = [
        *((wid, f"{hk}DistanceWalkingRunning", v, None, None, unit) for v, unit in distances),
        *((wid, f"{hk}ActiveEnergyBurned", v, None, None, unit) for v, unit in energies),
        *(
            (wid, f"{hk}HeartRate", None, hr[0], hr[2] if len(hr) == 3 else None, hr[1])
            for hr in heart_rates
        ),
    ]
    if rows:
        sql = (
            "INSERT INTO workout_statistics "
            "(workout_id, type, sum, average, maximum, unit) VALUES (?, ?, ?, ?, ?, ?)"
        )
        conn.executemany(sql, rows)


def _rows(conn: Conn, m: Metric, n: int = 5):
    return get_top_workouts(conn, "Running", m, n=n).rows


def _expect(conn: Conn, m: Metric, want: Sequence[tuple[int, float]], n: int = 5) -> None:
    assert [(r.workout_id, r.value) for r in _rows(conn, m, n)] == [
        (wid, pytest.approx(val)) for wid, val in want
    ]


async def test_chat_ranked_links_roundtrip_and_stale_404(db: Conn, client: AsyncClient) -> None:
    """Real /api/chat links resolve via /api/dashboard/workouts with .5 HR parity and 404 stale."""
    for wid, dur, day, dm, ekj, hr in (
        (10, 60, "09 00", 10000, 3100, 154.5),
        (1, 45.5, "05 00", 8500, 2500, 147.5),
    ):
        _run(
            db,
            wid,
            dur,
            day=day,
            distances=[(dm, "m")],
            energies=[(ekj, "kJ")],
            heart_rates=[(hr, "count/min")],
        )
    last_wid, last_fp = 0, ""
    for label in ("distance", "duration", "energy", "heart rate"):
        resp = await client.post("/api/chat", json={"question": f"Top 5 runs by {label}"})
        assert resp.status_code == 200 and resp.json()["template_id"] == "ranked_list"
        rows = resp.json()["data"]["rows"]
        assert [r["workout_id"] for r in rows] == [10, 1]
        for row in rows:
            wid, fp = row["workout_id"], row["workout_fingerprint"]
            assert isinstance(fp, str) and re.fullmatch(r"[0-9a-f]{16}", fp)
            d_resp = await client.get(f"{WORKOUTS}/{wid}", params={"fingerprint": fp})
            det = d_resp.json()
            assert d_resp.status_code == 200 and [det["id"], det["fingerprint"]] == [wid, fp]
            if label == "heart rate":
                assert row["value"] == det["avg_heart_rate"]
            last_wid, last_fp = wid, fp

    stale_fp = ("0" if last_fp[0] != "0" else "1") + last_fp[1:]
    stale = await client.get(f"{WORKOUTS}/{last_wid}", params={"fingerprint": stale_fp})
    assert stale.status_code == 404
    assert stale.json()["detail"] == "Workout link no longer matches this dataset"


async def test_hr_uniqueness_regressions(db: Conn, client: AsyncClient) -> None:
    """Duplicate agreeing HR ranks once; conflicting/null/unsupported HR stay conservative."""
    hr_cases: tuple[tuple[int, float, int, int, list[HeartRateSample]], ...] = (
        (1, 40, 5000, 1500, [(154.6, "count/min", 175.0), (154.6, "bpm", 182.4)]),
        (2, 55, 8000, 2400, [(140, "count/min", 170.0), (172, "bpm", 185.0)]),
        (3, 52, 7500, 2200, [(160, "bpm", None), (None, "bpm", 188.4)]),
        (4, 45, 6000, 1800, [(150.4, "bpm")]),
    )
    for wid, dur, dm, ekj, hrs in hr_cases:
        _run(db, wid, dur, distances=[(dm, "m")], energies=[(ekj, "kJ")], heart_rates=hrs)
    _run(db, 5, 35, heart_rates=[(160, "bpm", 175.0), (199, "Hz", 210.0)])
    # Elevation metadata is another potential many-to-one join on cards and details.
    db.executemany(
        "INSERT INTO workout_metadata (workout_id, key, value) "
        "VALUES (?, 'HKElevationAscended', ?)",
        [(5, "31"), (5, "31.0"), (3, "17"), (3, "24"), (2, "NaN")],
    )

    _expect(db, "avg_hr", [(1, 155), (4, 150)], 2)
    _expect(db, "avg_hr", [(1, 155), (4, 150)])
    _expect(db, "distance", [(2, 8.0), (3, 7.5), (4, 6.0), (1, 5.0)])
    _expect(db, "energy", [(2, 2400), (3, 2200), (4, 1800), (1, 1500)])
    _expect(db, "duration", [(2, 55), (3, 52)], 2)

    want = {
        1: (40.0, 5000.0, 1500.0, 155, 182),
        2: (55.0, 8000.0, 2400.0, None, 185),
        3: (52.0, 7500.0, 2200.0, None, 188),
        4: (45.0, 6000.0, 1800.0, 150, None),
        5: (35.0, None, None, None, 175),
    }
    scope = {"start": "2026-06-01", "end": "2026-06-30"}
    full = (await client.get(WORKOUTS, params={**scope, "limit": 50})).json()
    assert [w["id"] for w in full["workouts"]] == [5, 4, 3, 2, 1] and full["next_cursor"] is None
    paged, cur = [], None
    for expected_ids in ([5, 4], [3, 2], [1]):
        q = {**scope, "limit": 2, **({"cursor": cur} if cur else {})}
        page = (await client.get(WORKOUTS, params=q)).json()
        assert [w["id"] for w in page["workouts"]] == expected_ids
        paged.extend(page["workouts"])
        cur = page["next_cursor"]
    assert cur is None and paged == full["workouts"]
    for w in full["workouts"]:
        row = want[w["id"]]
        det = await client.get(f"{WORKOUTS}/{w['id']}", params={"fingerprint": w["fingerprint"]})
        assert det.status_code == 200 and [w[k] for k in FIELDS[:4]] == pytest.approx(row[:4])
        assert [det.json()[k] for k in FIELDS] == pytest.approx(row)
        assert det.json()["elevation_ascent_meters"] == (31 if w["id"] == 5 else None)

    for card, wid in (
        (get_last_workout(db, "Running"), 5),
        (get_last_workout(db, "Running", min_duration_minutes=50), 3),
        (get_last_workout(db, "Running", min_duration_minutes=53), 2),
    ):
        assert card is not None and card.workout_id == wid
        assert [getattr(card, k) for k in FIELDS] == pytest.approx(want[wid])
        assert card.elevation_ascent_meters == (31 if wid == 5 else None)

    assert get_training_volume(db, *JUNE, "month").totals == TrainingVolumeBucket(
        "total", 5, 227, 26500, 7900, TrainingVolumeMeasured(5, 4, 4)
    )
    assert [m.value for m in get_period_summary(db, *JUNE).metrics] == pytest.approx(
        [5, 26.5, 227.0, 7900.0]
    )


async def test_unit_normalization_and_negative_parts_regressions(
    db: Conn, client: AsyncClient
) -> None:
    """Mixed/padded/unsupported units normalize; negative and overflow parts sanitize per metric."""
    d1, d2 = [(1.5, "km"), (500, "m"), (5, " km "), (-10, "yd")], [(1, "mi"), (-2, " km ")]
    e1 = [(100, "kcal"), (200, "kJ"), (999, " kJ "), (-50, "Wh")]
    _run(db, 1, 1.5, "hr", distances=d1, energies=e1, heart_rates=[(162.4, "bpm")])
    _run(
        db,
        2,
        1800,
        "sec",
        distances=d2,
        energies=[(500000, "cal")],
        heart_rates=[(158.6, "count/min")],
    )
    _run(
        db,
        3,
        999,
        "days",
        distances=[(99999, "yd")],
        energies=[(99999, "Wh")],
        heart_rates=[(199, "Hz", 210.0)],
    )
    _run(db, 4, 20, "min", distances=[(5, "km"), (-1, "km")], energies=[(3000, "kJ"), (-100, "kJ")])
    _run(db, 5, 1e308, "hr", distances=[(1000, "m")], energies=[(1e308, "kJ")] * 2)

    _expect(db, "distance", [(1, 2.0), (2, 1.609344)], 2)
    _expect(db, "duration", [(1, 90), (2, 30)], 2)
    _expect(db, "energy", [(2, 2092), (1, 618.4)], 2)
    _expect(db, "avg_hr", [(1, 162), (2, 159)], 2)

    want = {
        1: (90.0, 2000.0, 618.4, 162, None),
        2: (30.0, 1609.344, 2092.0, 159, None),
        3: (None, None, None, None, None),
        4: (20.0, None, None, None, None),
        5: (None, 1000.0, None, None, None),
    }
    listed = (
        await client.get(WORKOUTS, params={"start": "2026-06-01", "end": "2026-06-30", "limit": 10})
    ).json()["workouts"]
    assert [w["id"] for w in listed] == [5, 4, 3, 2, 1]
    for w in listed:
        row = want[w["id"]]
        det = (await client.get(f"{WORKOUTS}/{w['id']}")).json()
        assert [w[k] for k in FIELDS[:4]] == pytest.approx(row[:4])
        assert [det[k] for k in FIELDS] == pytest.approx(row)

    card = get_last_workout(db, "Running", min_duration_minutes=25)
    assert (
        card is not None and card.workout_id == 2 and card.duration_minutes == pytest.approx(30.0)
    )
    assert get_training_volume(db, *JUNE, "month").totals == TrainingVolumeBucket(
        "total", 5, 140, 4609.34, 2710.4, TrainingVolumeMeasured(3, 3, 2)
    )
    assert [m.value for m in get_period_summary(db, *JUNE).metrics] == pytest.approx(
        [5, 4.609344, 140.0, 2710.4]
    )


async def test_invalid_nonfinite_missing_and_zero_values(db: Conn, client: AsyncClient) -> None:
    """Invalid/non-finite/overflow/missing stats are excluded; zero ranks and counts as measured."""
    for wid, bad in ((1, float("nan")), (2, float("inf")), (3, float("-inf")), (4, -10.0)):
        _run(
            db,
            wid,
            bad,
            day="07 00",
            distances=[(bad, "m")],
            energies=[(bad, "kJ")],
            heart_rates=[(bad, "count/min", bad)],
        )
    big = 1e308
    _run(db, 5, None, None, day="07 00")
    _run(db, 9, big, "hr", day="07 00", distances=[(big, "m")] * 2, energies=[(big, "kJ")] * 2)
    d10, e10 = [(1000, "m"), (float("nan"), "m")], [(500, "kJ"), (float("inf"), "kJ")]
    _run(db, 10, None, "min", day="07 00", distances=d10, energies=e10)
    valid_runs: tuple[tuple[int, float, str, int, int, HeartRateSample], ...] = (
        (6, 25, "05 00", 3000, 900, (140, "count/min")),
        (7, 0, "06 00", 0, 0, (0, "count/min", 0)),
        (8, 40, "05 00", 5000, 1200, (152, "count/min")),
    )
    for wid, dur, day, dm, ekj, hr in valid_runs:
        _run(db, wid, dur, day=day, distances=[(dm, "m")], energies=[(ekj, "kJ")], heart_rates=[hr])

    ranked: tuple[tuple[Metric, int, int], ...] = (
        ("distance", 5, 3),
        ("duration", 40, 25),
        ("energy", 1200, 900),
    )
    for metric, v1, v2 in ranked:
        _expect(db, metric, [(8, v1), (6, v2)], 2)
        _expect(db, metric, [(8, v1), (6, v2), (7, 0)], 5)
    _expect(db, "avg_hr", [(8, 152), (6, 140)], 5)

    d7, d6 = (date(2026, 6, 7), date(2026, 6, 7)), (date(2026, 6, 6), date(2026, 6, 6))
    for span, summary, bucket in (
        (d7, [7, None, None, None], (7, 0, 0, 0, (0, 0, 0))),
        (d6, [1, 0.0, 0.0, 0.0], (1, 0, 0, 0, (1, 1, 1))),
        (JUNE, [10, 8.0, 65.0, 2100.0], (10, 65, 8000, 2100, (3, 3, 3))),
    ):
        assert [m.value for m in get_period_summary(db, *span).metrics] == pytest.approx(summary)
        n, dur, dist, kj, measured = bucket
        assert get_training_volume(db, *span, "month").totals == TrainingVolumeBucket(
            "total", n, dur, dist, kj, TrainingVolumeMeasured(*measured)
        )

    assert get_last_workout(db, "Running", min_duration_minutes=0, start=d7[0], end=d7[1]) is None
    assert get_last_workout(db, "Running", min_duration_minutes=60) is None
    for card, wid, want in (
        (get_last_workout(db, "Running"), 10, (None, None, None, None, None)),
        (get_last_workout(db, "Running", min_duration_minutes=0), 7, (0.0, 0.0, 0.0, None, None)),
        (
            get_last_workout(db, "Running", min_duration_minutes=30),
            8,
            (40.0, 5000.0, 1200.0, 152, None),
        ),
    ):
        assert card is not None and card.workout_id == wid
        assert [getattr(card, k) for k in FIELDS] == pytest.approx(want)
    for wid, want in ((7, (0.0, 0.0, 0.0, None, None)), (9, (None, None, None, None, None))):
        det = (await client.get(f"{WORKOUTS}/{wid}")).json()
        assert [det[k] for k in FIELDS] == pytest.approx(want)


def test_stable_tie_order_conversion_noise_and_null_secondary(db: Conn) -> None:
    """Date/id ties stay deterministic across conversion noise and null secondary metrics."""
    for wid, day in ((101, "05 01"), (102, "04 01"), (103, "04 01")):
        _run(
            db,
            wid,
            30,
            day=day,
            distances=[(5000, "m")],
            energies=[(1000, "kJ")],
            heart_rates=[(150, "bpm")],
        )
    _run(db, 201, None, None, day="04 00", energies=[(100.0, "kcal")])
    _run(db, 202, 20.0, day="05 00", energies=[(418.4, "kJ")])
    metrics: tuple[Metric, ...] = ("distance", "duration", "energy", "avg_hr")
    for m in metrics:
        assert [(r.rank, r.workout_id) for r in _rows(db, m, 3)] == [(1, 101), (2, 103), (3, 102)]
        assert [r.workout_id for r in _rows(db, m, 2)] == [101, 103]
    e_rows, d_rows = _rows(db, "energy"), _rows(db, "duration")
    assert [r.workout_id for r in e_rows] == [101, 103, 102, 202, 201]
    assert [r.workout_id for r in d_rows] == [101, 103, 102, 202]
    assert e_rows[4].secondary_value is None and d_rows[3].secondary_value is None


async def test_nonfinite_hr_retains_rank_and_links_with_sanitized_detail(
    db: Conn, client: AsyncClient
) -> None:
    """Non-finite HR once broke detail links. Each affected field now falls back to null."""
    cases: tuple[tuple[int, float, str, int, int, list[HeartRateSample]], ...] = (
        (1, 60, "09 00", 10000, 3100, [(float("nan"), "count/min", 181.4)]),
        (2, 50, "08 00", 9000, 2700, [(165.4, "count/min", float("inf"))]),
        (3, 40, "07 00", 8000, 2400, [(154.6, "bpm", 178.0)]),
        (4, 30, "06 00", 7000, 2100, []),
    )
    for wid, dur, day, dm, ekj, hrs in cases:
        _run(db, wid, dur, day=day, distances=[(dm, "m")], energies=[(ekj, "kJ")], heart_rates=hrs)

    expected: dict[Metric, list[tuple[int, float, int]]] = {
        "distance": [(1, 10.0, 1), (2, 9.0, 2), (3, 8.0, 3), (4, 7.0, 4)],
        "duration": [(1, 60.0, 1), (2, 50.0, 2), (3, 40.0, 3), (4, 30.0, 4)],
        "energy": [(1, 3100.0, 1), (2, 2700.0, 2), (3, 2400.0, 3), (4, 2100.0, 4)],
        "avg_hr": [(1, 165.0, 2), (2, 155.0, 3)],
    }
    fps: dict[int, str] = {}
    for metric, want in expected.items():
        rows = _rows(db, metric)
        assert [(r.rank, r.value, r.workout_id) for r in rows] == [
            (rank, pytest.approx(val), wid) for rank, val, wid in want
        ]
        for row, (_, _, wid) in zip(rows, want, strict=True):
            fp = row.workout_fingerprint
            assert isinstance(fp, str) and re.fullmatch(r"[0-9a-f]{16}", fp)
            fps[wid] = fp

    details = {
        1: (60.0, 10000.0, 3100.0, None, 181),
        2: (50.0, 9000.0, 2700.0, 165, None),
        3: (40.0, 8000.0, 2400.0, 155, 178),
        4: (30.0, 7000.0, 2100.0, None, None),
    }
    listed = await client.get(WORKOUTS)
    assert listed.status_code == 200
    assert [(w["id"], w["avg_heart_rate"]) for w in listed.json()["workouts"]] == [
        (wid, want[3]) for wid, want in details.items()
    ]
    for wid, want in details.items():
        resp = await client.get(f"{WORKOUTS}/{wid}", params={"fingerprint": fps[wid]})
        assert resp.status_code == 200 and resp.json()["fingerprint"] == fps[wid]
        assert [resp.json()[k] for k in FIELDS] == pytest.approx(want)


def test_duration_whitespace_unit_parity_across_surfaces(db: Conn) -> None:
    """Duration and HR unit trimming matches Python across surfaces and rejects v-affixed units."""
    cases: tuple[tuple[float, str, list[HeartRateSample]], ...] = (
        (0.5, "\tHr\n", [(150, "\tCOUNT/MIN\n", 170), (150, "\xa0BpM\x0b", 178)]),
        (1200, "\x0bSEC\x0c", [(145, "\x0bcount/min\xa0", 165)]),
        (15, "\xa0miN\xa0", [(140, "bpm")]),
        (999, "vmin", [(199, "vbpmv", 210), (199, "vcount/minv", 215)]),
        (600, "\x85S\x85", [(155, "\tcount/min\n", 172), (155, "vbpmv", 220)]),
    )
    for wid, (duration, unit, hrs) in enumerate(cases, start=1):
        _run(db, wid, duration, unit, day=f"{wid + 4:02} 00", heart_rates=hrs)

    latest = get_last_workout(db, "Running")
    assert latest is not None and latest.workout_id == 5
    assert [getattr(latest, k) for k in FIELDS] == pytest.approx([10.0, None, None, None, 172])

    unsupported = get_last_workout(db, "Running", start=date(2026, 6, 8), end=date(2026, 6, 8))
    assert unsupported is not None and unsupported.workout_id == 4
    assert [getattr(unsupported, k) for k in FIELDS] == [None, None, None, None, None]

    filt = get_last_workout(db, "Running", min_duration_minutes=30)
    assert filt is not None and filt.workout_id == 1
    assert [getattr(filt, k) for k in FIELDS] == pytest.approx([30.0, None, None, 150, 178])
    assert get_last_workout(db, "Running", min_duration_minutes=31) is None

    _expect(db, "duration", [(1, 30.0), (2, 20.0), (3, 15.0), (5, 10.0)])
    _expect(db, "avg_hr", [(1, 150), (2, 145), (3, 140)])
    assert get_training_volume(db, *JUNE, "month").totals == TrainingVolumeBucket(
        "total", 5, 75, 0, 0, TrainingVolumeMeasured(4, 0, 0)
    )
    assert [m.value for m in get_period_summary(db, *JUNE).metrics] == pytest.approx(
        [5, None, 75.0, None]
    )


async def test_volume_overflow_returns_422_and_narrower_range_200(
    db: Conn, client: AsyncClient
) -> None:
    """Unrepresentable totals return 422 with guidance. A single day remains available."""
    _run(db, 1, 30, day="05 00", energies=[(1e308, "kJ")])
    _run(db, 2, 30, day="12 00", energies=[(1e308, "kJ")])

    with pytest.raises(OverflowError):
        get_training_volume(db, *JUNE, "month")

    over = await client.get(
        "/api/dashboard/volume", params={"start": "2026-06-01", "end": "2026-06-30"}
    )
    assert over.status_code == 422
    assert "smaller range" in over.json()["detail"].lower()

    narrow = await client.get(
        "/api/dashboard/volume", params={"start": "2026-06-05", "end": "2026-06-05"}
    )
    assert narrow.status_code == 200
    totals = narrow.json()["totals"]
    assert totals["energy_kj"] == pytest.approx(1e308)
    assert totals["measured"]["energy_kj"] == 1


async def test_chat_ranked_word_counts_scopes_and_exact_day_singular(
    db: Conn, client: AsyncClient
) -> None:
    """Word-count, scoped, and exact-day singular ranked phrases return exact ordered rows."""
    # Latest run on Wed 2026-06-17 anchors "last week" to Mon 2026-06-08..Sun 2026-06-14.
    # Duration and distance orders are strictly opposite across all seven synthetic runs.
    for wid, dur, day, dist_m in (
        (1, 90, "07 00", 5000),
        (7, 25, "07 02", 11000),
        (3, 75, "09 00", 6000),
        (4, 65, "10 00", 7000),
        (5, 45, "10 02", 9000),
        (6, 35, "13 00", 10000),
        (2, 15, "17 00", 12000),
    ):
        _run(db, wid, dur, day=day, distances=[(dist_m, "m")])

    cases = (
        ("Top two runs by distance", "km", [(2, 12.0), (7, 11.0)]),
        (
            "Show my longest five runs",
            "min",
            [(1, 90.0), (3, 75.0), (4, 65.0), (5, 45.0), (6, 35.0)],
        ),
        ("Top two runs by distance last week", "km", [(6, 10.0), (5, 9.0)]),
        ("Show my longest two runs last week", "min", [(3, 75.0), (4, 65.0)]),
        ("Show my longest run on 2026-06-10", "min", [(4, 65.0)]),
    )
    for question, unit, want in cases:
        resp = await client.post("/api/chat", json={"question": question})
        assert resp.status_code == 200, question
        body = resp.json()
        assert body["template_id"] == "ranked_list", question
        rows = body["data"]["rows"]
        assert [(r["rank"], r["workout_id"], r["value"], r["unit"]) for r in rows] == [
            (rank, wid, pytest.approx(val), unit) for rank, (wid, val) in enumerate(want, 1)
        ], question
