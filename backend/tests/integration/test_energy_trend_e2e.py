"""End-to-end active energy conversion: V2 ingest -> dispatch_tool -> capabilities."""

from datetime import date

import duckdb
import pytest

from app.api.dashboard import get_capabilities
from app.db.queries import (
    get_global_capabilities,
    get_last_workout,
    get_period_summary,
    get_recent_workouts,
    get_top_workouts,
    get_training_volume,
)
from app.ingest.coordinator import ingest_v2
from app.ingest.parser import ingest as ingest_legacy
from app.llm.tools import dispatch_tool
from app.state.app_state import AppStateRepository

ENERGY = "HKQuantityTypeIdentifierActiveEnergyBurned"
STEPS = "HKQuantityTypeIdentifierStepCount"
RUNNING = "HKWorkoutActivityTypeRunning"


def _rec(ts, value, unit, kind=ENERGY):
    attr = f' unit="{unit}"' if unit is not None else ""
    return (
        f'<Record type="{kind}" sourceName="Watch"{attr} '
        f'startDate="{ts}:00 +0800" endDate="{ts}:00 +0800" value="{value}"/>'
    )


def _check_caps(conn, energy_health, active_state):
    for avail in (True, False):
        h = get_global_capabilities(conn, text_values_available=avail).record_health
        assert h[ENERGY] == energy_health and h[STEPS] == {"rows": 1, "numeric": 1, "text": 0}
    caps = {
        c.name: (c.present, c.state)
        for c in get_capabilities(conn=conn, repo=AppStateRepository()).capabilities
    }
    assert caps["active_energy"] == active_state and caps["steps"] == (True, "available")


def test_v2_ingest_energy_trend_workout_parity_and_capabilities(tmp_path, monkeypatch):
    monkeypatch.setenv("TTI_DB_PATH", str(tmp_path / "health.duckdb"))
    monkeypatch.setenv("TTI_APP_STATE_PATH", str(tmp_path / "state.sqlite"))
    monkeypatch.setenv("TTI_INGEST_SHARDS", str(tmp_path / "shards"))
    day1 = [("08:00", "100", "kcal"), ("08:05", "1000", "cal"), ("08:10", "20", "kJ")]
    day1 += [("08:15", "99", "junk"), ("08:20", "50", None)]
    more = [("06", "10", "kilocalories"), ("07", "99", "junk"), ("08", "0", "kcal")]
    stats_xml = "".join(
        f'<WorkoutStatistics type="{ENERGY}" sum="{v}"' + (f' unit="{u}"/>' if u else "/>")
        for _, v, u in day1
    )
    body = [
        *(_rec(f"2026-06-05 {t}", v, u) for t, v, u in day1),
        *(_rec(f"2026-06-{d} 08:00", v, u) for d, v, u in more),
        _rec("2026-06-05 09:00", "5000", "count", STEPS),
        '<Workout workoutActivityType="HKWorkoutActivityTypeRunning" duration="30" '
        'durationUnit="min" sourceName="Watch" startDate="2026-06-05 07:00:00 +0800" '
        f'endDate="2026-06-05 07:30:00 +0800">{stats_xml}</Workout>',
    ]
    xml = tmp_path / "export.xml"
    xml.write_text(
        '<?xml version="1.0"?><HealthData locale="en_SG">' + "".join(body) + "</HealthData>",
        encoding="utf-8",
    )
    with duckdb.connect(":memory:") as conn:
        stats = ingest_v2(xml, conn, n_workers=1)
        assert (stats["records"], stats["workouts"]) == (9, 1)
        raw_q = "SELECT value, unit FROM records WHERE type=? AND start_date<? ORDER BY start_date"
        raw = [(100.0, "kcal"), (1000.0, "cal"), (20.0, "kJ"), (99.0, "junk"), (50.0, None)]
        assert conn.execute(raw_q, [ENERGY, "2026-06-05 16:00:00"]).fetchall() == raw

        args = {"granularity": "day", "start_date": "2026-06-05", "end_date": "2026-06-08"}
        for metric_id in ("active_energy", ENERGY):
            tpl, data = dispatch_tool("get_trend", {**args, "metric_id": metric_id}, conn, "energy")
            vals = [p["value"] for p in data["series"]]
            assert tpl == "trend_chart" and data["metric_unit"] == "kJ"
            assert vals[:2] == pytest.approx([442.584, 41.84], rel=1e-12)
            assert vals[2:] == [None, 0.0]

        tpl, summary = dispatch_tool(
            "get_period_summary", {"start_date": "2026-06-05", "end_date": "2026-06-05"}, conn, "s"
        )
        energy = next(m for m in summary["metrics"] if m["label"] == "Active Energy")
        assert tpl == "period_summary" and energy["unit"] == "kJ"
        assert energy["value"] == pytest.approx(442.584, rel=1e-12)
        assert conn.execute(raw_q, [ENERGY, "2026-06-05 16:00:00"]).fetchall() == raw
        _check_caps(conn, {"rows": 8, "numeric": 5, "text": 0}, (True, "available"))

        conn.execute(
            "DELETE FROM records WHERE type=? AND unit IN ('kcal','cal','kJ','kilocalories')",
            [ENERGY],
        )
        tpl, bad = dispatch_tool(
            "get_trend", {**args, "metric_id": "active_energy", "end_date": "2026-06-05"}, conn, "e"
        )
        assert tpl == "trend_chart" and bad["series"] == [{"bucket": "2026-06-05", "value": None}]
        _check_caps(conn, {"rows": 3, "numeric": 0, "text": 0}, (False, "malformed"))


@pytest.mark.parametrize("mode", ["v2", "legacy"])
def test_exact_energy_symbols_ingest_parity_and_queries(mode, tmp_path, monkeypatch):
    monkeypatch.setenv("TTI_DB_PATH", str(tmp_path / "health.duckdb"))
    monkeypatch.setenv("TTI_APP_STATE_PATH", str(tmp_path / "state.sqlite"))
    monkeypatch.setenv("TTI_INGEST_SHARDS", str(tmp_path / "shards"))
    mixed = [
        ("100", "kcal"),
        ("1000", "cal"),
        ("500", "CAL"),
        ("20", "kJ"),
        ("500", " Cal "),
        ("99", "btu"),
        ("50", None),
    ]
    recs = [
        ("05 08:00", "500", "Cal"),
        ("06 08:00", "500", " Cal "),
        ("06 08:05", "500", "\u00a0Cal\u00a0"),
        ("07 08:00", "500", "Cal"),
        *((f"07 08:{i:02d}", v, u) for i, (v, u) in enumerate(mixed, start=5)),
        ("08 08:00", "0", "Cal"),
        ("09 08:00", "4184", "J"),
        ("09 08:05", "50", " kJ "),
        ("09 08:10", "999", "j"),
        ("09 08:15", "999", " J "),
    ]
    workouts = [
        ("05", "30", [("500", "Cal")]),
        ("06", "45", [*mixed, ("999", " kJ ")]),
        ("07", "20", [("0", "Cal")]),
        ("08", "25", [("80", "btu"), ("30", None)]),
        ("09", "15", [("4184", "J"), ("999", "j"), ("999", " J ")]),
    ]
    wkt_xml = [
        f'<Workout workoutActivityType="{RUNNING}" duration="{dur}" durationUnit="min" '
        f'sourceName="Watch" startDate="2026-06-{day} 07:00:00 +0800" '
        f'endDate="2026-06-{day} 07:{dur}:00 +0800">'
        + "".join(
            f'<WorkoutStatistics type="{ENERGY}" sum="{v}"' + (f' unit="{u}"/>' if u else "/>")
            for v, u in stats
        )
        + "</Workout>"
        for day, dur, stats in workouts
    ]
    xml = tmp_path / "export.xml"
    xml.write_text(
        '<?xml version="1.0"?><HealthData locale="en_US">'
        + "".join(
            [
                *(_rec(f"2026-06-{ts}", v, u) for ts, v, u in recs),
                _rec("2026-06-05 09:00", "5000", "count", STEPS),
                *wkt_xml,
            ]
        )
        + "</HealthData>",
        encoding="utf-8",
    )

    with duckdb.connect(":memory:") as conn:
        ingest_v2(xml, conn, n_workers=1) if mode == "v2" else ingest_legacy(xml, conn)
        units = conn.execute("SELECT unit FROM records WHERE type=? ORDER BY id", [ENERGY])
        assert [r[0] for r in units.fetchall()] == [u for _, _, u in recs]
        w_units = conn.execute(
            "SELECT unit FROM workout_statistics WHERE type=? ORDER BY workout_id, rowid",
            [ENERGY],
        )
        want_w_units = [u for _, _, stats in workouts for _, u in stats]
        assert [r[0] for r in w_units.fetchall()] == want_w_units

        args = {
            "metric_id": "active_energy",
            "granularity": "day",
            "start_date": "2026-06-05",
            "end_date": "2026-06-09",
        }
        tpl, trend = dispatch_tool("get_trend", args, conn, "energy")
        vals = [p["value"] for p in trend["series"]]
        assert tpl == "trend_chart" and trend["metric_unit"] == "kJ"
        assert (vals[0], vals[2], vals[3], vals[4]) == pytest.approx(
            (2092.0, 2536.676, 0.0, 4.184), rel=1e-12
        )
        assert vals[1] is None
        _check_caps(conn, {"rows": 16, "numeric": 8, "text": 0}, (True, "available"))

        # Workout 1 (500 Cal = 2092 kJ) outranks workout 2 (444.676 kJ) and workout 5 (4184 J).
        ranked = get_top_workouts(conn, RUNNING, "energy", n=5)
        assert [(r.workout_id, r.value) for r in ranked.rows] == [
            (1, pytest.approx(2092.0, rel=1e-12)),
            (2, pytest.approx(444.676, rel=1e-12)),
            (5, pytest.approx(4.184, rel=1e-12)),
            (3, pytest.approx(0.0, rel=1e-12)),
        ]
        card = get_last_workout(conn, RUNNING, start=date(2026, 6, 5), end=date(2026, 6, 5))
        assert card is not None and card.energy_burned_kj == pytest.approx(2092.0, rel=1e-12)
        j_card = get_last_workout(conn, RUNNING, start=date(2026, 6, 9), end=date(2026, 6, 9))
        assert j_card is not None and j_card.energy_burned_kj == pytest.approx(4.184, rel=1e-12)
        recent = get_recent_workouts(conn, RUNNING, n=5)
        assert recent is not None
        assert [(w.workout_id, w.energy_burned_kj) for w in recent.workouts] == [
            (5, pytest.approx(4.184, rel=1e-12)),
            (4, None),
            (3, pytest.approx(0.0, rel=1e-12)),
            (2, pytest.approx(444.676, rel=1e-12)),
            (1, pytest.approx(2092.0, rel=1e-12)),
        ]
        summary = get_period_summary(conn, date(2026, 6, 5), date(2026, 6, 9))
        energy = next(m for m in summary.metrics if m.label == "Active Energy")
        assert energy.value == pytest.approx(2540.86, rel=1e-12)
        vol = get_training_volume(conn, date(2026, 6, 5), date(2026, 6, 9), "month")
        assert vol.totals.energy_kj == pytest.approx(2540.86, rel=1e-12)
        assert vol.totals.measured.energy_kj == 4
