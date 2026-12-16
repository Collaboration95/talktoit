"""Deterministic synthetic prior history (2026-03-09..2026-05-31) for demo --history."""

from __future__ import annotations

import xml.etree.ElementTree as ET
from datetime import date, datetime, timedelta
from typing import NamedTuple

HISTORY_START, HISTORY_END, TZ = date(2026, 3, 9), date(2026, 5, 31), "+0800"
ZERO_STEP_DAY = date(2026, 5, 19)  # True recorded zero on a rest day.
GAP_DAYS = frozenset(
    date(2026, m, d) for m, d in ((3, 18), (4, 7), (4, 22), (5, 5), (5, 20))
)
EXTRA_SLEEP_GAP_DAYS = frozenset(
    date(2026, m, d) for m, d in ((3, 14), (3, 27), (4, 12), (4, 28), (5, 10), (5, 26))
)
_WEEKLY_RHR = (53, 52, 54, 55, 53, 51, 52, 54, 51, 50, 52, 50)
_WEEKLY_HRV = (46.0, 49.5, 44.0, 42.5, 48.0, 53.5, 50.5, 45.5, 52.0, 56.0, 49.0, 54.5)
_Q, _SLEEP_CAT = "HKQuantityTypeIdentifier", "HKCategoryTypeIdentifierSleepAnalysis"
_SLEEP_VAL = "HKCategoryValueSleepAnalysis"
_RUN, _CYC, _STR = "Running", "Cycling", "TraditionalStrengthTraining"
_AW, _ST = "Apple Watch", "Strava"
# Matches sample.xml ActivitySummary goals without inventing new targets.
_RING_GOALS = {
    "activeEnergyBurnedGoal": "2500",
    "activeEnergyBurnedUnit": "kJ",
    "appleMoveTimeGoal": "60",
    "appleExerciseTimeGoal": "30",
    "appleStandHoursGoal": "12",
}


class HistoryRoute(NamedTuple):
    """Synthetic GPX route spec paired with an earlier top-ranked run."""

    filename: str
    distance_m: int
    gain_m: int
    phase: float


class _Session(NamedTuple):
    activity: str
    source: str
    duration_min: float
    distance_m: int | None
    elevation_m: int | None
    route_phase: float | None = None


# 12 Monday-anchored weeks (W11..W22), 3 base sessions/week = 36 workouts:
# (run_wd, run_src, run_min, run_m, str_wd, str_min, cyc_wd, cyc_src, cyc_min, cyc_m)
_WEEK_SCHEDULE = (
    (1, _AW, 31.0, 5600, 3, 45.0, 5, _ST, 70.0, 24500),  # W11 Mar 9
    (0, _ST, 34.0, 6200, 4, 50.0, 6, _AW, 65.0, 22000),  # W12 Mar 16
    (1, _AW, 36.0, 6600, 3, 48.0, 5, _ST, 80.0, 28500),  # W13 Mar 23
    (1, _ST, 29.0, 5300, 3, 55.0, 5, _ST, 90.0, 32500),  # W14 Mar 30
    (0, _AW, 37.5, 7000, 3, 50.0, 5, _AW, 75.0, 26500),  # W15 Apr 6
    (1, _ST, 38.5, 7200, 3, 52.0, 4, _ST, 60.0, 21500),  # W16 Apr 13
    (1, _AW, 30.0, 5500, 3, 45.0, 5, _ST, 85.0, 30500),  # W17 Apr 20
    (0, _ST, 35.0, 6500, 4, 55.0, 2, _AW, 70.0, 25000),  # W18 Apr 27
    (2, _ST, 39.0, 7400, 4, 50.0, 5, _ST, 95.0, 35000),  # W19 May 4
    (1, _AW, 36.5, 6800, 3, 58.0, 4, _AW, 65.0, 23500),  # W20 May 11
    (0, _AW, 28.0, 5100, 3, 50.0, 5, _ST, 105.0, 38500),  # W21 May 18
    (0, _ST, 40.5, 7600, 2, 55.0, 4, _AW, 75.0, 27500),  # W22 May 25
)
# 5 Sunday long runs (+36 base +3 June = 44 total). June 5 (45.5m, 8.5km) stays #4.
_LONG_RUNS: tuple[tuple[int, int, str, float, int, int, float | None], ...] = (
    (3, 29, _AW, 51.0, 9400, 110, None),
    (4, 19, _AW, 63.5, 10200, 165, 1.35),  # Duration #1 (hilly route)
    (5, 3, _AW, 43.0, 8000, 60, None),
    (5, 17, _ST, 58.0, 11400, 75, 2.85),  # Distance #1 (flat route)
    (5, 31, _AW, 33.0, 6100, 42, None),
)


def _build_sessions() -> dict[date, _Session]:
    out: dict[date, _Session] = {}
    for wk, (rw, rs, rmin, rm, sw, smin, cw, cs, cmin, cm) in enumerate(_WEEK_SCHEDULE):
        mon = HISTORY_START + timedelta(days=wk * 7)
        out[mon + timedelta(days=rw)] = _Session(_RUN, rs, rmin, rm, round(rm * 0.007))
        out[mon + timedelta(days=sw)] = _Session(_STR, _AW, smin, None, None)
        out[mon + timedelta(days=cw)] = _Session(_CYC, cs, cmin, cm, round(cm * 0.0073))
    for m, d, src, dur, dist_m, elev_m, phase in _LONG_RUNS:
        out[date(2026, m, d)] = _Session(_RUN, src, dur, dist_m, elev_m, phase)
    return out


_SESSIONS = _build_sessions()


def _ts(moment: datetime) -> str:
    return f"{moment:%Y-%m-%d %H:%M:%S} {TZ}"


def _workout_start(day: date, activity: str) -> datetime:
    # Sleep ends by 07:45 and resting HR is at 08:15; morning sessions start >= 09:00.
    hour, minute = (9, 0) if activity == _RUN else (18, 0)
    if activity == _CYC and day.weekday() >= 5:
        hour, minute = 9, 30
    return datetime(day.year, day.month, day.day, hour, minute)


def _route_filename(start: datetime) -> str:
    ampm = "am" if start.hour < 12 else "pm"
    clock = f"{start.hour % 12 or 12}.{start.minute:02d}{ampm}"
    return f"route_{start:%Y-%m-%d}_{clock}.gpx"


def history_routes() -> tuple[HistoryRoute, ...]:
    """Return synthetic GPX specs paired with earlier top-ranked runs."""
    return tuple(
        HistoryRoute(
            _route_filename(_workout_start(day, s.activity)),
            s.distance_m or 0,
            s.elevation_m or 0,
            s.route_phase,
        )
        for day, s in sorted(_SESSIONS.items())
        if s.route_phase is not None
    )


def _rec(
    name: str, src: str, s0: str, s1: str, val: object, unit: str | None = None
) -> ET.Element:
    rtype = name if name.startswith("HK") else f"{_Q}{name}"
    attrs = {"type": rtype, "sourceName": src, "creationDate": s1}
    attrs |= {"startDate": s0, "endDate": s1, "value": str(val)}
    if unit is not None:
        attrs["unit"] = unit
    return ET.Element("Record", attrs)


def _stat(w: ET.Element, name: str, s0: str, s1: str, unit: str, **v: int) -> None:
    base = {"type": f"{_Q}{name}", "startDate": s0, "endDate": s1, "unit": unit}
    ET.SubElement(w, "WorkoutStatistics", base | {k: str(x) for k, x in v.items()})


def _workout_el(day: date, s: _Session) -> tuple[ET.Element, ET.Element, int]:
    dur, dist_m = s.duration_min, s.distance_m or 0
    if s.activity == _RUN:
        kj, avg_hr = round(dist_m * 0.30), 140 + min(16, round((dist_m - 5000) / 400))
        lo, hi = avg_hr - 65, avg_hr + 26
    elif s.activity == _CYC:
        kj, avg_hr = round(dur * 32.5), 132 + round((dur - 60) * 0.18)
        lo, hi = avg_hr - 48, avg_hr + 31
    else:
        kj, avg_hr = round(dur * 30.0), 117 + round((dur - 45) * 0.5)
        lo, hi = avg_hr - 48, avg_hr + 33

    start = _workout_start(day, s.activity)
    end = start + timedelta(minutes=dur)
    s0, s1 = _ts(start), _ts(end)
    w = ET.Element("Workout", workoutActivityType=s.activity, sourceName=s.source)
    w.attrib |= {"duration": f"{dur:.1f}", "durationUnit": "min"}
    w.attrib |= {"creationDate": s1, "startDate": s0, "endDate": s1}
    if s.elevation_m is not None:
        ET.SubElement(
            w, "MetadataEntry", key="HKElevationAscended", value=str(s.elevation_m)
        )
    _stat(w, "ActiveEnergyBurned", s0, s1, "kJ", sum=kj)
    _stat(w, "HeartRate", s0, s1, "count/min", average=avg_hr, minimum=lo, maximum=hi)
    if s.distance_m is not None:
        dtype = "DistanceCycling" if s.activity == _CYC else "DistanceWalkingRunning"
        _stat(w, dtype, s0, s1, "m", sum=s.distance_m)
    if s.route_phase is not None:
        rc = _ts(end + timedelta(seconds=1))
        r_el = ET.SubElement(w, "WorkoutRoute", sourceName=s.source, creationDate=rc)
        r_el.attrib |= {"startDate": s0, "endDate": s1}
        path = f"/workout-routes/{_route_filename(start)}"
        ET.SubElement(r_el, "FileReference", path=path)
    mid = _ts(start + timedelta(minutes=dur / 2))
    return w, _rec("HeartRate", _AW, mid, mid, avg_hr, "count/min"), kj


def build_history_xml() -> str:
    """Generate deterministic XML elements for 2026-03-09..2026-05-31 (+0800)."""
    records: list[ET.Element] = []
    workouts: list[ET.Element] = []
    summaries: list[ET.Element] = []
    add = records.append

    for i in range((HISTORY_END - HISTORY_START).days + 1):
        day = HISTORY_START + timedelta(days=i)
        if day in GAP_DAYS:
            continue
        ds, wk, wd = day.isoformat(), i // 7, day.weekday()
        d0, d1 = f"{ds} 00:00:00 {TZ}", f"{ds} 23:59:59 {TZ}"
        session, workout_kj = _SESSIONS.get(day), 0
        if session is not None:
            w_el, hr_rec, workout_kj = _workout_el(day, session)
            workouts.append(w_el)
            add(hr_rec)

        if day == ZERO_STEP_DAY:
            add(_rec("StepCount", "iPhone", d0, d1, 0, "count"))
        else:
            base = 5800 + wd * 420 + (wk % 4) * 350 + (day.day % 5) * 190
            if session is not None and session.activity == _RUN and session.distance_m:
                steps = base + round(session.distance_m * 1.12)
                dist_km = round(session.distance_m / 1000.0 + base * 0.00072, 2)
                dist_src, non_run = _AW, base
            else:
                steps = base + (1400 if session is not None else 0)
                dist_km, dist_src, non_run = round(steps * 0.00072, 2), "iPhone", steps
            kj = 1480 + round(non_run * 0.08) + workout_kj
            ex = round(session.duration_min) + 10 if session else 14 + (i % 11)
            stand = 9 + ((i + (2 if session else 0)) % 6)
            add(_rec("StepCount", "iPhone", d0, d1, steps, "count"))
            add(_rec("ActiveEnergyBurned", _AW, d0, d1, kj, "kJ"))
            add(
                _rec("DistanceWalkingRunning", dist_src, d0, d1, f"{dist_km:.2f}", "km")
            )
            ring = ET.Element("ActivitySummary", {"dateComponents": ds, **_RING_GOALS})
            ring.attrib |= {
                "activeEnergyBurned": str(kj),
                "appleStandHours": str(stand),
            }
            ring.attrib |= {
                "appleMoveTime": str(min(120, ex + 22)),
                "appleExerciseTime": str(ex),
            }
            summaries.append(ring)

        if day == HISTORY_START or wd not in (3, 6):
            rhr = _WEEKLY_RHR[wk] + (-1, 0, 1, 0, -1, 1, 0)[(i + wk) % 7]
            ts = f"{ds} 08:15:00 {TZ}"
            add(_rec("RestingHeartRate", _AW, ts, ts, rhr, "count/min"))

        if day == HISTORY_START or wd in (0, 2, 4, 6):
            hrv = f"{_WEEKLY_HRV[wk] + (-2.1, 1.4, -0.8, 2.3, 0.5)[i % 5]:.1f}"
            h0, h1 = f"{ds} 02:55:00 {TZ}", f"{ds} 03:00:00 {TZ}"
            add(_rec("HeartRateVariabilitySDNN", _AW, h0, h1, hrv, "ms"))

        if day not in EXTRA_SLEEP_GAP_DAYS:
            segs = [
                ("AsleepCore", 75 if i % 3 == 0 else 90),
                ("AsleepDeep", (75, 90, 90, 105)[(wk + wd) % 4]),
                ("AsleepCore", 90 if wd < 5 else 105),
                *([] if i % 2 or day == ZERO_STEP_DAY else [("Awake", 15)]),
                ("AsleepREM", (75, 90, 105, 90)[(wk * 2 + wd) % 4]),
                ("AsleepCore", 60 if i % 4 == 1 else 75),
            ]
            cursor = datetime(day.year, day.month, day.day)
            for stage, mins in segs:
                end_t = cursor + timedelta(minutes=mins)
                add(
                    _rec(
                        _SLEEP_CAT, _AW, _ts(cursor), _ts(end_t), f"{_SLEEP_VAL}{stage}"
                    )
                )
                cursor = end_t

    elems = (*records, *workouts, *summaries)
    return "\n".join(f"  {ET.tostring(el, encoding='unicode')}" for el in elems) + "\n"


def append_history_xml(base_xml: str) -> str:
    """Append prior synthetic history immediately before ``</HealthData>``."""
    index = base_xml.rfind("</HealthData>")
    if index == -1:
        raise ValueError("Synthetic export template is missing </HealthData>")
    return f"{base_xml[:index]}\n{build_history_xml()}{base_xml[index:]}"
