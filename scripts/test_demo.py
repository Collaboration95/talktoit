"""Smoke the temporary demo process, optional history fixture, and restrictions."""

# ruff: noqa: S101 - pytest assertions
import json
import os
import re
import signal
import statistics
import subprocess
import sys
import time
import xml.etree.ElementTree as ET
from collections.abc import Generator
from contextlib import contextmanager
from datetime import date, datetime
from itertools import pairwise
from pathlib import Path
from typing import Any
from urllib.error import HTTPError
from urllib.parse import quote
from urllib.request import OpenerDirector, ProxyHandler, Request, build_opener

import pytest

from demo import DEMO_BANNER
from demo_history import GAP_DAYS, ZERO_STEP_DAY, append_history_xml, history_routes

ROOT = Path(__file__).resolve().parents[1]
SAMPLE_XML = ROOT / "backend/tests/fixtures/sample.xml"


def _ts(value: str) -> datetime:
    return datetime.strptime(value, "%Y-%m-%d %H:%M:%S %z")


class _DemoClient:
    """Minimal loopback HTTP helper for a running demo server."""

    def __init__(self, url: str, temporary: Path) -> None:
        self.url = url
        self.temporary = temporary
        self.opener: OpenerDirector = build_opener(ProxyHandler({}))

    def fetch(
        self, path: str, method: str = "GET", payload: dict[str, Any] | None = None
    ) -> dict[str, Any]:
        req = Request(  # noqa: S310 - URL matched against loopback HTTP only
            self.url + path,
            method=method,
            data=json.dumps(payload).encode() if payload is not None else None,
            headers={"Content-Type": "application/json"},
        )
        with self.opener.open(req, timeout=10) as res:
            return json.load(res)

    def ask(
        self,
        question: str,
        *,
        conversation_id: str | None = None,
        parent_turn_id: str | None = None,
    ) -> dict[str, Any]:
        body: dict[str, Any] = {"question": question}
        if conversation_id is not None:
            body["conversation_id"] = conversation_id
        if parent_turn_id is not None:
            body["parent_turn_id"] = parent_turn_id
        return self.fetch("/api/chat", "POST", body)

    def denials(self) -> list[str]:
        return [f.read_text() for f in self.temporary.glob("tti-demo-*/denials")]


@contextmanager
def _run_demo(tmp_path: Path, *args: str) -> Generator[_DemoClient]:
    """Launch demo.py in an isolated temp dir and verify SIGINT cleanup on exit."""
    demo = Path(__file__).resolve().with_name("demo.py")
    temporary = tmp_path / "temp"
    temporary.mkdir()
    env = dict(
        os.environ,
        TMPDIR=str(temporary),
        TTI_DB_PATH=str(tmp_path / "unused.duckdb"),
        TTI_APP_STATE_PATH=str(tmp_path / "unused.sqlite"),
        TTI_LOCAL_AUTOSTART="1",
        TTI_PROVIDER_MODE="remote_planning_and_narration",
    )
    log = tmp_path / "demo.log"
    with log.open("w") as out:
        proc = subprocess.Popen(  # noqa: S603 - fixed local script
            [sys.executable, str(demo), *args],
            env=env,
            stdout=out,
            stderr=subprocess.STDOUT,
        )
    try:
        deadline = time.monotonic() + 30
        while not (
            match := re.search(r"Open (http://127\.0\.0\.1:\d+)", log.read_text())
        ):
            assert proc.poll() is None and time.monotonic() < deadline, log.read_text()
            time.sleep(0.05)
        client = _DemoClient(match.group(1), temporary)
        with client.opener.open(client.url, timeout=5) as res:
            body = res.read().decode("utf-8")
            assert f"<body>{DEMO_BANNER}" in body
        yield client
        assert [p.name for p in temporary.glob("tti-demo-*/safety-installed")] == [
            "safety-installed"
        ]
        proc.send_signal(signal.SIGINT)
        assert proc.wait(timeout=15) == 0, log.read_text()
        output = log.read_text()
        assert str(temporary) not in output
        assert str(ROOT) not in output
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=5)
    assert not list(temporary.glob("tti-demo-*"))
    assert not list(tmp_path.glob("unused.*"))


def _assert_route(
    detail: dict[str, Any], distance: int, ascent: int, *, timed: bool
) -> None:
    assert detail["route"]["state"] == "available"
    assert detail["route_summary"]["distance_meters"] == pytest.approx(
        distance, rel=0.001
    )
    coords, heights = detail["gps_route"]["coordinates"], detail["route_elevations_m"]
    elapsed = detail["route_elapsed_s"]
    assert len(heights) == len(coords)
    assert coords[0] == coords[-1] and heights[0] == heights[-1]
    assert sum(max(0, b - a) for a, b in pairwise(heights)) == pytest.approx(
        ascent, abs=0.1
    )
    if timed:
        assert len(elapsed) == len(coords) == 253
        assert (elapsed[0], elapsed[-1]) == (0, 45 * 60 + 30)
        assert all(a < b for a, b in pairwise(elapsed))
        pauses = [
            elapsed[i + 1] - elapsed[i]
            for i, (a, b) in enumerate(pairwise(coords))
            if a == b
        ]
        assert pauses == [10] * 12
    else:
        assert len(coords) == 241 and elapsed is None


def _assert_blocked_writes(client: _DemoClient) -> None:
    for path, method in (
        ("/api/imports", "POST"),
        ("/api/settings/provider", "PUT"),
        ("/api/settings/llm/start", "POST"),
    ):
        with pytest.raises(HTTPError) as denied:
            client.fetch(path, method)
        assert denied.value.code == 403


def test_demo_banner_static_contract() -> None:
    """Demo banner stays static, fully visible, and safe with exact settings text."""
    expected_html = (
        '<div class="tti-demo-banner">'
        '<span class="tti-demo-summary">'
        "Synthetic demo · Changes are temporary."
        "</span> "
        '<span class="tti-demo-detail">'
        "Imports and model controls are disabled."
        "</span>"
        "</div>"
    )
    assert DEMO_BANNER == expected_html
    visible_text = " ".join(re.sub(r"<[^>]+>", "", DEMO_BANNER).split())
    assert visible_text == (
        "Synthetic demo · Changes are temporary. "
        "Imports and model controls are disabled."
    )


def test_history_xml_chronology_and_preservation() -> None:
    """Generated history has clean chronology, no overlaps, and exact June bytes."""
    sample = SAMPLE_XML.read_text(encoding="utf-8")
    combined = append_history_xml(sample)
    assert combined == append_history_xml(sample)
    cut = sample.rfind("</HealthData>")
    assert combined.startswith(sample[:cut]) and combined.endswith(sample[cut:])

    root = ET.fromstring(combined)  # noqa: S314 - static local synthetic fixture
    june = date(2026, 6, 1)
    records = [
        e for e in root.findall("Record") if _ts(e.attrib["endDate"]).date() < june
    ]
    workouts = [
        e for e in root.findall("Workout") if _ts(e.attrib["startDate"]).date() < june
    ]
    rings = {
        date.fromisoformat(e.attrib["dateComponents"]): int(
            e.attrib["activeEnergyBurned"]
        )
        for e in root.findall("ActivitySummary")
        if date.fromisoformat(e.attrib["dateComponents"]) < june
    }

    for el in (*records, *workouts):
        for attr in ("creationDate", "startDate", "endDate"):
            assert el.attrib[attr].endswith(" +0800")
        assert _ts(el.attrib["creationDate"]) >= _ts(el.attrib["endDate"])
        for wr in el.findall("WorkoutRoute"):
            assert _ts(wr.attrib["creationDate"]) >= _ts(wr.attrib["endDate"])

    sleep_by_day: dict[date, list[tuple[datetime, datetime]]] = {}
    rhr_by_day: dict[date, list[datetime]] = {}
    hr_by_day: dict[date, list[datetime]] = {}
    energy_by_day: dict[date, int] = {}
    for el in records:
        t, s0, s1 = (
            el.attrib["type"],
            _ts(el.attrib["startDate"]),
            _ts(el.attrib["endDate"]),
        )
        if t == "HKCategoryTypeIdentifierSleepAnalysis":
            sleep_by_day.setdefault(s0.date(), []).append((s0, s1))
        elif t == "HKQuantityTypeIdentifierRestingHeartRate":
            rhr_by_day.setdefault(s0.date(), []).append(s0)
        elif t == "HKQuantityTypeIdentifierHeartRate":
            hr_by_day.setdefault(s0.date(), []).append(s0)
        elif t == "HKQuantityTypeIdentifierActiveEnergyBurned":
            energy_by_day[s0.date()] = int(el.attrib["value"])

    for d, segs in sleep_by_day.items():
        segs.sort()
        assert all(a[1] == b[0] for a, b in pairwise(segs))
        assert all(
            (rt - segs[-1][1]).total_seconds() >= 1800 for rt in rhr_by_day.get(d, [])
        )
        assert all(not (segs[0][0] <= ht <= segs[-1][1]) for ht in hr_by_day.get(d, []))

    for w in workouts:
        ws, we = _ts(w.attrib["startDate"]), _ts(w.attrib["endDate"])
        assert (we - ws).total_seconds() == pytest.approx(
            float(w.attrib["duration"]) * 60
        )
        if segs := sleep_by_day.get(ws.date()):
            assert (ws - max(e for _, e in segs)).total_seconds() >= 3600
        assert all(not (ws <= rt <= we) for rt in rhr_by_day.get(ws.date(), []))

    assert len(rings) == 78 and ZERO_STEP_DAY not in rings and energy_by_day == rings
    assert [r.filename for r in history_routes()] == [
        "route_2026-04-19_9.00am.gpx",
        "route_2026-05-17_9.00am.gpx",
    ]


def test_isolated_demo(tmp_path: Path) -> None:
    """Exercise the default synthetic demo, both June routes, and safety controls."""
    with _run_demo(tmp_path) as client:
        ds = client.fetch("/api/status")["dataset"]
        assert "source_path" not in ds
        assert str(client.temporary) not in json.dumps(ds)
        assert str(ROOT) not in json.dumps(ds)
        assert ds["counts"]["workouts"] == 3
        assert (ds["coverage_start"], ds["coverage_end"]) == (
            "2026-06-01",
            "2026-06-10",
        )
        assert client.fetch("/api/settings")["provider"]["egress_categories"] == []
        ids = {
            w["activity_type"]: w["id"]
            for w in client.fetch("/api/dashboard/workouts")["workouts"]
        }
        _assert_route(
            client.fetch(f"/api/dashboard/workouts/{ids['Running']}"),
            8500,
            45,
            timed=True,
        )
        _assert_route(
            client.fetch(f"/api/dashboard/workouts/{ids['Cycling']}"),
            45000,
            320,
            timed=False,
        )
        for question, template in (
            ("Show my last run", "workout_card"),
            ("Write a haiku about clouds", "fallback"),
        ):
            reply = client.ask(question)
            assert reply["template_id"] == template
            assert "route_elevations_m" not in json.dumps(reply)
            assert "route_elapsed_s" not in json.dumps(reply)
            assert client.denials() == (
                ["provider\n"] if template == "fallback" else []
            )
        _assert_blocked_writes(client)


def test_isolated_demo_history(tmp_path: Path) -> None:
    """Exercise --history: 14 weeks, gaps vs zero, routes, rankings, and comparisons."""
    with _run_demo(tmp_path, "--history") as client:
        ds = client.fetch("/api/status")["dataset"]
        assert "source_path" not in ds
        assert str(client.temporary) not in json.dumps(ds)
        assert str(ROOT) not in json.dumps(ds)
        assert ds["counts"]["workouts"] == 44
        assert (ds["coverage_start"], ds["coverage_end"]) == (
            "2026-03-09",
            "2026-06-10",
        )
        assert client.fetch("/api/settings")["provider"]["egress_categories"] == []
        cov = client.fetch("/api/settings?view=chat")["quality"]["metric_coverage"]
        full_span = {"start": "2026-03-09", "end": "2026-06-10"}
        assert cov == {
            "active_energy": full_span,
            "hrv": full_span,
            "resting_hr": full_span,
            "sleep": {"start": "2026-03-09", "end": "2026-06-08"},
            "steps": full_span,
        }

        qs = "?start=2026-03-09&end=2026-06-10"
        all_vol = client.fetch(f"/api/dashboard/volume{qs}&granularity=week")
        assert len(all_vol["series"]) == 14
        assert all_vol["totals"]["sessions"] == 44
        assert all_vol["totals"]["duration_minutes"] == pytest.approx(2437.0)
        assert all_vol["totals"]["distance_meters"] == pytest.approx(510900.0)
        assert all_vol["totals"]["energy_kj"] == pytest.approx(93447.0)
        aw = client.fetch(f"/api/dashboard/volume{qs}&source={quote('Apple Watch')}")
        st = client.fetch(f"/api/dashboard/volume{qs}&source={quote('Strava')}")
        assert (aw["totals"]["sessions"], st["totals"]["sessions"]) == (29, 15)

        steps = {
            p["bucket"]: p["value"]
            for p in client.fetch(f"/api/dashboard/steps{qs}&granularity=day")["series"]
        }
        assert len(GAP_DAYS) == 5 and all(
            steps[d.isoformat()] is None for d in GAP_DAYS
        )
        assert steps[ZERO_STEP_DAY.isoformat()] == 0.0
        obs_steps = [v for v in steps.values() if v is not None]
        assert len(obs_steps) == 89 and sum(obs_steps) == pytest.approx(886642.0)
        assert statistics.median(obs_steps) == 9230
        week_steps = {
            p["bucket"]: p["value"]
            for p in client.fetch(
                "/api/dashboard/steps?start=2026-05-19&end=2026-05-25&granularity=day"
            )["series"]
        }
        assert len(week_steps) == 7
        assert week_steps["2026-05-19"] == 0.0 and week_steps["2026-05-20"] is None
        week_obs = [v for v in week_steps.values() if v is not None]
        assert len(week_obs) == 6 and sum(week_obs) == pytest.approx(53622.0)
        assert week_obs.count(0.0) == 1
        avg = client.ask("Average daily steps from 19 May 2026 to 25 May 2026")
        assert avg["template_id"] == "metric_average"
        assert avg["data"] == {
            "metric_id": "steps",
            "start_date": "2026-05-19",
            "end_date": "2026-05-25",
            "mean": 8937.0,
            "value_basis": "observed_day_mean",
            "observed_days": 6,
            "requested_days": 7,
            "total_steps": 53622.0,
            "zero_days": 1,
        }

        sleep = client.fetch(f"/api/dashboard/sleep{qs}&granularity=day")["series"]
        stages = client.fetch(f"/api/dashboard/sleep/stages{qs}")
        obs_sleep = [p["value"] for p in sleep if p["value"] is not None]
        assert len(obs_sleep) == 75 and sum(obs_sleep) == pytest.approx(548.0)
        assert stages["stage_data_available"] and set(stages["stages_hours"]) == {
            "core",
            "deep",
            "rem",
        }
        assert stages["total_asleep_hours"] == pytest.approx(539.25)
        assert sum(stages["stages_hours"].values()) == pytest.approx(539.25, abs=0.02)

        assert [p.name for p in client.temporary.glob("tti-demo-*/export.zip")] == [
            "export.zip"
        ]
        assert list(client.temporary.rglob("*.gpx")) == []
        assert list(client.temporary.rglob("export.xml")) == []
        by_key = {
            (w["date"][:10], w["activity_type"]): w["id"]
            for w in client.fetch(f"/api/dashboard/workouts{qs}&limit=50")["workouts"]
        }
        for key, dist, gain, timed in (
            (("2026-06-05", "Running"), 8500, 45, True),
            (("2026-06-08", "Cycling"), 45000, 320, False),
            (("2026-04-19", "Running"), 10200, 165, False),
            (("2026-05-17", "Running"), 11400, 75, False),
        ):
            _assert_route(
                client.fetch(f"/api/dashboard/workouts/{by_key[key]}"),
                dist,
                gain,
                timed=timed,
            )
        for key in (
            ("2026-03-29", "Running"),
            ("2026-06-06", "TraditionalStrengthTraining"),
        ):
            no_route = client.fetch(f"/api/dashboard/workouts/{by_key[key]}")
            assert no_route["route"]["state"] == "missing"
            assert no_route["gps_route"] is None

        for question, activity, day, dist, dur in (
            ("Show my last run", "Running", "2026-06-05", 8500.0, 45.5),
            ("Show my last workout", "Cycling", "2026-06-08", 45000.0, 120.0),
        ):
            reply = client.ask(question)
            assert reply["template_id"] == "workout_card"
            data = reply["data"]
            assert data["activity_type"] == activity and data["date"].startswith(day)
            assert (data["distance_meters"], data["duration_minutes"]) == (dist, dur)
            assert data["gps_route"] is None
            raw = json.dumps(reply)
            assert "route_elevations_m" not in raw and "route_elapsed_s" not in raw

        for key, phrase, title in (
            ("steps", "steps", "Steps Trend"),
            ("sleep", "sleep coverage", "Sleep interval coverage"),
            ("resting_hr", "resting heart rate", "Resting HR Trend"),
            ("hrv", "HRV", "HRV SDNN Trend"),
            ("active_energy", "active energy", "Active Energy Trend"),
        ):
            span = cov[key]
            reply = client.ask(
                f"Show my weekly {phrase} from {span['start']} to {span['end']}"
            )
            assert reply["template_id"] == "trend_chart"
            assert reply["data"]["title"] == title
            pts = reply["data"]["series"]
            assert len(pts) == 14 and sum(p["value"] is not None for p in pts) == 14

        dur_rank = client.ask("Top 5 longest runs")["data"]["rows"]
        dist_rank = client.ask("Top 5 runs by distance")["data"]["rows"]
        assert [r["value"] for r in dur_rank] == [63.5, 58.0, 51.0, 45.5, 43.0]
        assert [r["value"] for r in dist_rank] == [11.4, 10.2, 9.4, 8.5, 8.0]
        assert ("2026-04-19" in dur_rank[0]["label"]) and (
            "2026-05-17" in dist_rank[0]["label"]
        )
        assert ("2026-06-05" in dur_rank[3]["label"]) and (
            "2026-06-05" in dist_rank[3]["label"]
        )

        conv_id = client.fetch("/api/conversations", "POST", {})["id"]
        may: dict[str, Any] = {}
        for question, expected in (
            ("Show my training summary this year", 44),
            ("Show my training summary in March 2026", 11),
            ("Show my training summary in April 2026", 14),
            ("Show my training summary in May 2026", 16),
            ("Show my training summary in June 2026", 3),
        ):
            reply = client.ask(
                question, conversation_id=conv_id if "May 2026" in question else None
            )
            assert reply["template_id"] == "period_summary"
            metrics = {m["label"]: m["value"] for m in reply["data"]["metrics"]}
            assert metrics["Workouts"] == expected
            if "May 2026" in question:
                may = reply
        assert "Compare to previous period" in may["metadata"]["followup_suggestions"]
        cmp_prev = client.ask(
            "Compare to previous period",
            conversation_id=conv_id,
            parent_turn_id=may["metadata"]["turn_id"],
        )
        cmp_month = client.ask("Compare my training this month vs last month")
        for reply, sessions in ((cmp_prev, (16, 15)), (cmp_month, (3, 16))):
            assert reply["template_id"] == "comparison"
            rows = {
                m["label"]: (m["this_value"], m["last_value"])
                for m in reply["data"]["metrics"]
            }
            assert len(rows) == 4 and rows["Sessions"] == sessions
            assert all((a or 0) > 0 and (b or 0) > 0 for a, b in rows.values())

        assert client.denials() == []
        assert client.ask("Write a haiku about clouds")["template_id"] == "fallback"
        assert client.denials() == ["provider\n"]
        _assert_blocked_writes(client)
