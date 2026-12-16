"""End-to-end ActivitySummary ingestion (V2 1/2 workers & legacy) -> dashboard reading contract.

Verifies synthetic XML carrying mixed energy units (Cal/cal/CAL/J/kcal/kJ/unknown),
omitted/empty vs explicit-zero DTD-#IMPLIED ring goals, and matching active-energy
records and workouts produces identical table counts, normalized kJ readings, and
HTTP dashboard summary payloads across V2 (1 & 2 workers) and legacy ingestion.
"""

from __future__ import annotations

from collections.abc import Generator
from datetime import date
from pathlib import Path
from typing import Any

import duckdb
import pytest
from httpx import ASGITransport, AsyncClient

from app.api.dashboard import _get_conn
from app.db import queries
from app.db.dashboard_cache import clear_dashboard_cache
from app.ingest.coordinator import ingest_v2, split_boundaries
from app.ingest.parser import ingest as ingest_legacy
from app.main import app

ENERGY = "HKQuantityTypeIdentifierActiveEnergyBurned"
RUNNING = "HKWorkoutActivityTypeRunning"

# (date, energy, goal, unit, move_goal, ex_goal, stand_goal,
#  expected_energy_kj, expected_goal_kj, extra, reverse)
_CORE_DAYS: list[
    tuple[
        str,
        str,
        str,
        str,
        str | None,
        str | None,
        str | None,
        float | None,
        float | None,
        str,
        bool,
    ]
] = [
    ("2026-08-01", "500", "600", "Cal", None, "0", "12", 2092.0, 2510.4, "", False),
    (
        "2026-08-02",
        "100",
        "2000",
        "cal",
        None,
        None,
        None,
        0.4184,
        8.368,
        ' appleMoveTimeGoalUnit="min"',
        True,
    ),
    ("2026-08-03", "1000", "2000", "CAL", "", "", "", 4.184, 8.368, "", False),
    ("2026-08-04", "4184", "8368", "J", "0", "0", "0", 4.184, 8.368, "", True),
    ("2026-08-05", "0", "500", "kcal", "30", "30", "12", 0.0, 2092.0, "", False),
    ("2026-08-06", "2100", "2500", "kJ", "30", "30", "12", 2100.0, 2500.0, "", False),
    ("2026-08-07", "300", "500", "BTU", None, "0", None, None, None, "", False),
    ("2026-08-08", "4184", "8368", "j", "30", None, "12", None, None, "", False),
    ("2026-08-09", "500", "600", " Cal ", "30", "30", None, None, None, "", False),
]


def _summary_xml(
    day: str,
    energy: str,
    goal: str,
    unit: str,
    move_goal: str | None,
    ex_goal: str | None,
    stand_goal: str | None,
    *,
    extra: str = "",
    reverse: bool = False,
) -> str:
    pairs: list[tuple[str, str]] = [
        ("dateComponents", day),
        ("activeEnergyBurned", energy),
        ("activeEnergyBurnedGoal", goal),
        ("activeEnergyBurnedUnit", unit),
        ("appleMoveTime", "40"),
        ("appleExerciseTime", "25"),
        ("appleStandHours", "10"),
    ]
    for name, val in (
        ("appleMoveTimeGoal", move_goal),
        ("appleExerciseTimeGoal", ex_goal),
        ("appleStandHoursGoal", stand_goal),
    ):
        if val is not None:
            pairs.append((name, val))
    if reverse:
        pairs.reverse()
    return "<ActivitySummary " + " ".join(f'{k}="{v}"' for k, v in pairs) + f"{extra}/>"


def _build_synthetic_export(tmp_path: Path) -> Path:
    elements: list[str] = []
    for day, energy, goal, unit, mg, eg, sg, _, _, extra, rev in _CORE_DAYS:
        elements.append(
            f'<Record type="{ENERGY}" sourceName="Watch" unit="{unit}" '
            f'startDate="{day} 08:00:00 +0800" endDate="{day} 08:05:00 +0800" value="{energy}"/>'
        )
        elements.append(
            f'<Workout workoutActivityType="{RUNNING}" duration="30" durationUnit="min" '
            f'sourceName="Watch" startDate="{day} 07:00:00 +0800" endDate="{day} 07:30:00 +0800">'
            f'<WorkoutStatistics type="{ENERGY}" sum="{energy}" unit="{unit}"/></Workout>'
        )
        elements.append(_summary_xml(day, energy, goal, unit, mg, eg, sg, extra=extra, reverse=rev))

    # Sparse extra ActivitySummary rows so 2-worker boundary splitting spans summaries.
    for d in range(10, 26):
        day = f"2026-08-{d:02d}"
        elements.append(
            _summary_xml(
                day,
                "250",
                "500",
                "Cal" if d % 2 == 0 else "kJ",
                None if d % 2 == 0 else "30",
                None if d % 3 == 0 else "30",
                None if d % 4 == 0 else "12",
                reverse=d % 5 == 0,
            )
        )

    export = tmp_path / "synthetic-rings-e2e.xml"
    export.write_text(
        '<?xml version="1.0" encoding="UTF-8"?>\n<HealthData locale="en_SG">\n'
        + "\n".join(elements)
        + "\n</HealthData>\n",
        encoding="utf-8",
    )
    return export


def _ingest_mode(export: Path, mode: str, conn: duckdb.DuckDBPyConnection) -> tuple[int, int, int]:
    if mode == "v2-1":
        stats = ingest_v2(export, conn, n_workers=1)
        return stats["activity_summaries"], stats["records"], stats["workouts"]
    if mode == "v2-2":
        stats = ingest_v2(export, conn, n_workers=2)
        return stats["activity_summaries"], stats["records"], stats["workouts"]
    res = ingest_legacy(str(export), conn)
    return res.activity_summaries, res.records, res.workouts


async def _fetch_dashboard(
    conn: duckdb.DuckDBPyConnection,
) -> tuple[dict[str, Any], dict[str, Any]]:
    def override() -> Generator[duckdb.DuckDBPyConnection, None, None]:
        yield conn

    clear_dashboard_cache()
    app.dependency_overrides[_get_conn] = override
    try:
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            summary = await client.get(
                "/api/dashboard/summary", params={"start": "2026-08-01", "end": "2026-08-25"}
            )
            caps = await client.get(
                "/api/dashboard/capabilities", params={"start": "2026-08-07", "end": "2026-08-07"}
            )
    finally:
        app.dependency_overrides.pop(_get_conn, None)
        clear_dashboard_cache()
    assert summary.status_code == 200
    assert caps.status_code == 200
    return summary.json(), caps.json()


@pytest.mark.asyncio
async def test_synthetic_xml_rings_energy_and_goals_match_across_v2_legacy_and_dashboard(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """V2 (1 & 2 workers) and legacy ingest match on DB rows, dashboard kJ, and record/workout."""
    export = _build_synthetic_export(tmp_path)
    raw = export.read_bytes()
    second_chunk = raw[split_boundaries(raw, 2)[1][0] :]
    assert second_chunk.count(b"<ActivitySummary") >= 6

    snapshots: dict[str, tuple[list[tuple[object, ...]], list[dict[str, Any]]]] = {}
    for mode in ("v2-1", "v2-2", "legacy"):
        monkeypatch.setenv("TTI_INGEST_SHARDS", str(tmp_path / f"shards-{mode}"))
        with duckdb.connect(":memory:") as conn:
            counts = _ingest_mode(export, mode, conn)
            assert counts == (25, 9, 9)

            db_rows = conn.execute(
                "SELECT * FROM activity_summaries ORDER BY date_components"
            ).fetchall()
            assert len(db_rows) == 25

            summary_body, caps_body = await _fetch_dashboard(conn)
            assert summary_body["api_version"] == "v1"
            assert summary_body["resource"]["state"] == "success"
            days = summary_body["days"]
            assert len(days) == 25
            by_date = {d["date"]: d for d in days}

            # Verify capabilities stay available even when energy unit is unsupported (BTU).
            rings_cap = next(c for c in caps_body["capabilities"] if c["name"] == "activity_rings")
            assert rings_cap == {"name": "activity_rings", "present": True, "state": "available"}

            # Verify exact kJ conversion and record/workout measurement parity on all core days.
            trend = queries.get_trend(
                conn, ENERGY, "day", date(2026, 8, 1), date(2026, 8, 9), aggregation="sum"
            )
            trend_by_day = {pt.bucket: pt.value for pt in trend.series}
            workouts = queries.get_recent_workouts(
                conn, n=20, start=date(2026, 8, 1), end=date(2026, 8, 9)
            )
            assert workouts is not None
            workout_by_day = {
                w.date.date().isoformat(): w.energy_burned_kj for w in workouts.workouts
            }

            for day, _, _, _, _, eg, sg, exp_e, exp_g, _, _ in _CORE_DAYS:
                row = by_date[day]
                assert row["energy_kj"] == (None if exp_e is None else pytest.approx(exp_e))
                assert row["energy_goal_kj"] == (None if exp_g is None else pytest.approx(exp_g))
                assert row["energy_kj"] == (
                    None if trend_by_day[day] is None else pytest.approx(trend_by_day[day])
                )
                assert row["energy_kj"] == (
                    None if workout_by_day[day] is None else pytest.approx(workout_by_day[day])
                )
                expected_ex_goal = None if eg in (None, "") else float(eg)
                expected_st_goal = None if sg in (None, "") else int(sg)
                assert row["exercise_min"] == 25.0
                assert row["exercise_goal_min"] == expected_ex_goal
                assert row["stand_hours"] == 10
                assert row["stand_goal_hours"] == expected_st_goal

            # Explicitly distinguish true zero vs missing goal in stored DB rows too.
            db_by_date = {r[0]: r for r in db_rows}
            assert db_by_date["2026-08-01"][5:10] == (None, 25.0, 0.0, 10, 12)
            assert db_by_date["2026-08-02"][5:10] == (None, 25.0, None, 10, None)
            assert db_by_date["2026-08-03"][5:10] == (None, 25.0, None, 10, None)
            assert db_by_date["2026-08-04"][5:10] == (0.0, 25.0, 0.0, 10, 0)

            snapshots[mode] = (db_rows, days)

    assert snapshots["v2-2"] == snapshots["v2-1"]
    assert snapshots["legacy"] == snapshots["v2-1"]


@pytest.mark.asyncio
async def test_ingested_malformed_summary_values_serialize_as_null_over_http(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Malformed ring values from V2 (1 & 2 workers) or legacy are null, never 0, over HTTP."""
    import json

    export = tmp_path / "synthetic-malformed-rings.xml"
    export.write_text(
        '<?xml version="1.0" encoding="UTF-8"?>\n<HealthData locale="en_SG">\n'
        '<ActivitySummary dateComponents="2026-08-01" activeEnergyBurned="500" '
        'activeEnergyBurnedGoal="600" activeEnergyBurnedUnit="Cal" appleMoveTime="40" '
        'appleMoveTimeGoal="60" appleExerciseTime="25" appleExerciseTimeGoal="nan" '
        'appleStandHours="10" appleStandHoursGoal="12"/>\n'
        '<ActivitySummary dateComponents="2026-08-02" activeEnergyBurned="500" '
        'activeEnergyBurnedGoal="600" activeEnergyBurnedUnit="Cal" appleMoveTime="40" '
        'appleMoveTimeGoal="60" appleExerciseTime="1e309" appleExerciseTimeGoal="-inf" '
        'appleStandHours="-1" appleStandHoursGoal="-12"/>\n'
        '<ActivitySummary dateComponents="2026-08-03" activeEnergyBurned="0" '
        'activeEnergyBurnedGoal="500" activeEnergyBurnedUnit="kJ" appleMoveTime="0" '
        'appleMoveTimeGoal="0" appleExerciseTime="0" appleExerciseTimeGoal="0" '
        'appleStandHours="0" appleStandHoursGoal="0"/>\n'
        '<ActivitySummary dateComponents="2026-08-04" activeEnergyBurned="abc" '
        'activeEnergyBurnedGoal="600" activeEnergyBurnedUnit="Cal" appleMoveTime="40" '
        'appleExerciseTime="12abc" appleExerciseTimeGoal=" " '
        'appleStandHours="12.5" appleStandHoursGoal="2147483648"/>\n'
        "</HealthData>\n",
        encoding="utf-8",
    )

    payloads: dict[str, list[dict[str, Any]]] = {}
    for mode in ("v2-1", "v2-2", "legacy"):
        monkeypatch.setenv("TTI_INGEST_SHARDS", str(tmp_path / f"malformed-shards-{mode}"))
        with duckdb.connect(":memory:") as conn:
            assert _ingest_mode(export, mode, conn) == (4, 0, 0)
            summary_body, _ = await _fetch_dashboard(conn)
            raw = json.dumps(summary_body, allow_nan=False)
            assert "-0.0" not in raw
            payloads[mode] = summary_body["days"]

    assert payloads["v2-2"] == payloads["v2-1"]
    assert payloads["legacy"] == payloads["v2-1"]
    by_date = {d["date"]: d for d in payloads["v2-1"]}
    assert by_date["2026-08-04"] == {
        "date": "2026-08-04",
        "energy_kj": None,
        "energy_goal_kj": pytest.approx(2510.4),
        "exercise_min": None,
        "exercise_goal_min": None,
        "stand_hours": None,
        "stand_goal_hours": None,
    }
    assert by_date["2026-08-01"] == {
        "date": "2026-08-01",
        "energy_kj": pytest.approx(2092.0),
        "energy_goal_kj": pytest.approx(2510.4),
        "exercise_min": 25.0,
        "exercise_goal_min": None,
        "stand_hours": 10,
        "stand_goal_hours": 12,
    }
    assert by_date["2026-08-02"] == {
        "date": "2026-08-02",
        "energy_kj": pytest.approx(2092.0),
        "energy_goal_kj": pytest.approx(2510.4),
        "exercise_min": None,
        "exercise_goal_min": None,
        "stand_hours": None,
        "stand_goal_hours": None,
    }
    assert by_date["2026-08-03"] == {
        "date": "2026-08-03",
        "energy_kj": 0.0,
        "energy_goal_kj": 500.0,
        "exercise_min": 0.0,
        "exercise_goal_min": 0.0,
        "stand_hours": 0,
        "stand_goal_hours": 0,
    }
