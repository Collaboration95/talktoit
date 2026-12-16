"""Focused CLI presentation tests for plain-text and JSON output in app.cli.chat."""

from __future__ import annotations

import io
import re
from contextlib import redirect_stdout
from datetime import date, timedelta

import pytest

from app.cli import chat as chat_cli
from app.llm.answer_facts import deterministic_narrative, narration_facts
from app.models.chat import ChatResponse, ResponseMetadata

_WORKOUT: dict[str, object] = {
    "activity_type": "Running",
    "date": "2026-06-04T23:15:00Z",
    "duration_minutes": 45.6,
    "avg_heart_rate": 148,
    "max_heart_rate": 178,
    "distance_meters": 8540.0,
    "distance_unit": "m",
    "energy_burned_kj": 2510.4,
    "elevation_ascent_meters": 45.2,
    "gps_route": {"type": "LineString", "coordinates": [[103.8198, 1.3521]]},
    "workout_id": 98765,
    "workout_fingerprint": "0123456789abcdef",
}


def _trend(pts, metric="Steps", unit="count", gran="day", title="") -> dict[str, object]:
    return {
        "title": title or f"{metric} Trend",
        "metric_label": metric,
        "metric_unit": unit,
        "granularity": gran,
        "series": [{"bucket": b, "value": v} for b, v in pts],
    }


def _plain(tid, data=None, narrative="", question="Q") -> str:
    if not isinstance(tid, ChatResponse):
        tid = ChatResponse(template_id=tid, data=data or {}, narrative=narrative)
    buf = io.StringIO()
    with redirect_stdout(buf):
        chat_cli._print_response(tid, False, question)
    return buf.getvalue()


def _line(output: str, token: str) -> str:
    return next(line for line in output.splitlines() if token in line)


_STEP_NOTE = "Step totals include all sources. Two devices can count the same steps."


def test_daily_steps_and_shuffled_gaps_vs_zero() -> None:
    q = "How many steps did I take on 9 June 2026?"
    prose = "Steps were recorded on 1 day."
    steps = _plain("trend_chart", _trend([("2026-06-09", 8900.0)]), prose, q)
    assert f"You: {q}" in steps and "9 Jun 2026" in steps and "8,900 steps" in steps
    assert prose not in steps and "2026-06-09" not in steps
    assert "8900.0" not in steps and "8,900 count" not in steps
    assert steps.count(_STEP_NOTE) == 1 and steps.strip().endswith(_STEP_NOTE)

    pts = [("2026-06-09", 2105.2), ("2026-06-07", 0.0)]
    pts += [("2026-06-08", None), ("2026-06-06", 1840.6)]
    out = _plain("trend_chart", _trend(pts, "Active Energy", "kJ"))
    days = ("6 Jun 2026", "7 Jun 2026", "8 Jun 2026", "9 Jun 2026")
    assert [out.index(d) for d in days] == sorted(out.index(d) for d in days)
    assert "1,841 kJ" in out and "2,105 kJ" in out and "kcal" not in out.casefold()
    assert "1840.6" not in out and "2105.2" not in out and "2026-06-" not in out
    zero = _line(out, "7 Jun 2026").replace("7 Jun 2026", "", 1)
    gap = _line(out, "8 Jun 2026").replace("8 Jun 2026", "", 1)
    assert "0 kJ" in zero and gap.strip() and gap.strip() != zero.strip()
    assert re.search(r"\b0\b", gap) is None and "None" not in gap and "null" not in gap.casefold()
    assert _STEP_NOTE not in out


def test_week_and_month_trends_format_and_sort_buckets() -> None:
    w = _trend([("2026-W24", 55.4), ("2026-W23", 53.6)], "HR", "bpm", "week")
    week = _plain("trend_chart", w)
    assert week.index("1 Jun 2026") < week.index("8 Jun 2026")
    assert "54 bpm" in week and "55 bpm" in week and "2026-W" not in week
    assert _STEP_NOTE not in week
    m = _trend([("2026-06", 240000.0), ("2026-05", 210000.0)], gran="month")
    month = _plain("trend_chart", m)
    assert month.index("May 2026") < month.index("Jun 2026")
    assert "210,000 steps" in month and "240,000 steps" in month and "2026-0" not in month
    assert "count" not in month.replace(_STEP_NOTE, "").casefold()
    assert month.count(_STEP_NOTE) == 1 and month.strip().endswith(_STEP_NOTE)


def test_sleep_trend_whole_minutes_gap_vs_zero_and_caveats_if_narrative_blank() -> None:
    pts = [("2026-06-07", 7.254), ("2026-06-08", None), ("2026-06-09", 0.0)]
    out = _plain("trend_chart", _trend(pts, "Sleep", "hours", title="Sleep interval coverage"))
    low = out.casefold()
    assert "7 h 15 min" in _line(out, "7 Jun 2026") and "7.25" not in out and "435.2" not in out
    gap = _line(out, "8 Jun 2026").replace("8 Jun 2026", "", 1)
    zero = _line(out, "9 Jun 2026").replace("9 Jun 2026", "", 1)
    assert "0 min" in zero and gap.strip() != zero.strip() and re.search(r"\b0\b", gap) is None
    assert "awake" in low and ("in-bed" in low or "in bed" in low)
    assert "not" in low and "time asleep" in low and "no records" in low
    assert _STEP_NOTE not in out


@pytest.mark.parametrize(
    ("metric", "unit", "value", "expected"),
    [
        ("Steps", "count", 0.0, "0 steps"),
        ("Steps", "count", -0.0, "0 steps"),
        ("Steps", "count", 5e-324, "<0.01 steps"),
        ("Steps", "count", 0.004, "<0.01 steps"),
        ("Steps", "steps", 0.004, "<0.01 steps"),
        ("Steps", "step", 1.5, "1.5 steps"),
        ("Steps", "Count", 0.004, "<0.01 steps"),
        ("Steps", "count", 0.3, "0.3 steps"),
        ("Steps", "count", 0.995, "1 step"),
        ("Steps", "count", 1.005, "1.01 steps"),
        ("Steps", "count", 999.995, "1,000 steps"),
        ("Steps", "count", 2026.4, "2,026.4 steps"),
        ("Steps", "count", 8420.6, "8,420.6 steps"),
        ("Steps", "count", 8420.996, "8,421 steps"),
        ("Steps", "count", 1e15, "1,000,000,000,000,000 steps"),
        ("Steps", "count", -3.2, "-3 steps"),
        ("Resting HR", "bpm", 0.0, "0 bpm"),
        ("Resting HR", "bpm", -0.0, "0 bpm"),
        ("Resting HR", "bpm", 5e-324, "<1 bpm"),
        ("Resting HR", "bpm", 0.3, "<1 bpm"),
        ("Resting HR", "bpm", 0.49999999999999994, "<1 bpm"),
        ("Resting HR", "bpm", 0.5, "1 bpm"),
        ("Resting HR", "bpm", -0.3, "0 bpm"),
        ("HRV SDNN", "ms", 0.2, "<1 ms"),
        ("HRV (SDNN)", "ms", 0.2, "<1 ms"),
        ("Active Energy", "kJ", 0.4, "<1 kJ"),
        ("Active Energy", "kJ", 999.5, "1,000 kJ"),
        ("Sleep", "hours", 0.0, "0 min"),
        ("Sleep", "hours", -0.0, "0 min"),
        ("Sleep", "hours", 5e-324, "<1 min"),
        ("Sleep", "hours", 0.004, "<1 min"),
        ("Sleep", "hours", 29 / 3600, "<1 min"),
        ("Sleep interval coverage", "hours", 29 / 3600, "<1 min"),
        ("Sleep", "hours", 30 / 3600, "1 min"),
        ("Sleep", "hours", 89 / 3600, "1 min"),
        ("Sleep", "hours", 90 / 3600, "2 min"),
        ("Sleep", "hours", 149 / 3600, "2 min"),
        ("Sleep", "hours", 150 / 3600, "3 min"),
        ("Sleep", "hours", 7.254, "7 h 15 min"),
        ("Sleep", "hours", 1e15, "1,000,000,000,000,000 h"),
        ("Step-ups", "count", 0.004, "0 count"),
        ("Flights climbed", "count", 0.2, "0 count"),
        ("Workout HR", "bpm", 0.3, "0 bpm"),
        ("Ground Contact Time", "ms", 0.2, "0 ms"),
        ("Basal Energy", "kJ", 0.4, "0 kJ"),
        ("Active Energy", "kj", 0.4, "0 kj"),
        ("Sleep goal", "hours", 29 / 3600, "0 min"),
    ],
)
def test_trend_rows_keep_positive_zero_and_missing_readings_apart(
    metric: str, unit: str, value: float, expected: str
) -> None:
    pts = [("2026-06-07", value), ("2026-06-08", None)]
    out = _plain("trend_chart", _trend(pts, metric, unit))
    assert _line(out, "7 Jun 2026").replace("7 Jun 2026", "", 1).strip() == expected
    assert _line(out, "8 Jun 2026").replace("8 Jun 2026", "", 1).strip() == "no data"
    assert out.count(_STEP_NOTE) == int(metric == "Steps")
    assert out.count("does not measure time asleep") == int(metric == "Sleep")


def test_misstated_trend_prose_is_hidden_while_the_answer_keeps_it() -> None:
    old = "Your resting HR was 0 bpm on 7 Jun 2026."
    data = _trend([("2026-06-07", 0.3), ("2026-06-08", 54.4)], "Resting HR", "bpm")
    response = ChatResponse(template_id="trend_chart", data=data, narrative=old)
    out = _plain(response)
    assert old not in out and _line(out, "7 Jun 2026").endswith("<1 bpm") and "54 bpm" in out
    assert response.narrative == old and response.data["series"][0]["value"] == 0.3

    kept = "Resting HR stayed near 54 bpm."
    unaffected = _trend([("2026-06-07", 0.5), ("2026-06-08", 54.4)], "Resting HR", "bpm")
    assert kept in _plain("trend_chart", unaffected, kept)

    mid = [(f"2026-06-{day:02d}", 0.3 if day == 5 else 54.0) for day in range(1, 10)]
    assert kept in _plain("trend_chart", _trend(mid, "Resting HR", "bpm"), kept)

    other = _trend([("2026-06-07", 0.3), ("2026-06-08", 120.0)], "Workout HR", "bpm")
    assert "Cooldown reading." in _plain("trend_chart", other, "Cooldown reading.")

    day = _plain("trend_chart", _trend([("2026-06-07", 0.004)]), "You took 0 steps.")
    assert "You took 0 steps." not in day and _line(day, "7 Jun 2026").endswith("<0.01 steps")
    assert day.count(_STEP_NOTE) == 1

    year_like = _plain("trend_chart", _trend([("2026-06-07", 2026.4)]), "You took 2026 steps.")
    assert "You took 2026 steps." not in year_like
    assert _line(year_like, "7 Jun 2026").endswith("2,026.4 steps")


def test_sparse_366_day_trend_shows_middle_day_gaps_and_bounded_lines() -> None:
    d0 = date(2024, 1, 1)
    pts = [((d0 + timedelta(days=i)).isoformat(), 9123.0 if i == 183 else None) for i in range(366)]
    out = _plain("trend_chart", _trend(pts), question="Show daily steps in 2024")
    assert len(out.splitlines()) <= 35 and "2 Jul 2024" in out and "9,123 steps" in out
    assert re.search(r"no data|missing|gap|omitted|1 of 366|1/366|365", out, re.I)
    assert "2024-07-02" not in out and "9123.0" not in out


def test_dense_trend_marks_omissions_between_first_and_last_readings() -> None:
    days = [(f"2026-06-{i:02d}", 8000 + i) for i in range(1, 31)]
    answer = _plain("trend_chart", _trend(days))
    assert answer.index("8,001 steps") < answer.index("omitted") < answer.index("8,030 steps")
    assert "30 of 30 days" in answer and len(answer.splitlines()) < 25


def test_missing_trend_keeps_the_requested_dates() -> None:
    points = [(f"2026-06-0{i}", None) for i in range(1, 8)]
    answer = _plain("trend_chart", _trend(points))
    assert "1 Jun 2026" in answer and "7 Jun 2026" in answer
    assert "no data" in answer.casefold() and "0 steps" not in answer


def test_single_day_summary_date_once_totals_and_no_redundant_prose() -> None:
    specs = [("Workouts", 2.0, "sessions"), ("Total Distance", 12.54, "km")]
    specs += [("Total Duration", 74.6, "min"), ("Active Energy", 2149.7, "kJ")]
    data = {"title": "9 Jun 2026", "period_start": "2026-06-09", "period_end": "2026-06-09"}
    data |= {"metrics": [{"label": k, "value": v, "unit": u} for k, v, u in specs]}
    prose = deterministic_narrative("period_summary", narration_facts("period_summary", data))
    out = _plain("period_summary", data, narrative=prose)
    assert out.count("9 Jun 2026") == 1 and "9 Jun 2026 to 9 Jun 2026" not in out
    assert "2 sessions" in out and "12.5 km" in out and "75 min" in out and "2,150 kJ" in out
    assert "You recorded 2 workouts" not in out and "kcal" not in out.casefold()
    assert "2026-06-09" not in out and "12.54" not in out and "74.6" not in out

    part_m = [{"label": "Workouts", "value": 1.0, "unit": "sessions"}]
    part_m += [{"label": "Total Distance", "value": None, "unit": "km"}]
    part_d = {"title": "Summary", "period_start": "2026-06-08", "period_end": "2026-06-08"}
    part = _plain("period_summary", {**part_d, "metrics": part_m})
    assert part.count("8 Jun 2026") == 1 and "1 session" in part and "1 sessions" not in part
    assert "0 km" not in part and "None" not in part


def test_period_summary_scoped_narrative_avoids_repeated_period() -> None:
    z_data = {"title": "9 Jun 2026", "period_start": "2026-06-09", "period_end": "2026-06-09"}
    z_data |= {"metrics": [{"label": "Workouts", "value": 0.0, "unit": "sessions"}]}
    z_prose = (
        "9 Jun 2026 · No workouts were recorded for the requested period. "
        "Try a wider date range or another workout type."
    )
    zero = _plain("period_summary", z_data, narrative=z_prose)
    assert zero.count("9 Jun 2026") == 1 and "9 Jun 2026 to 9 Jun 2026" not in zero
    assert "0 sessions" in zero and "No workouts were recorded" in zero
    assert "Try a wider date range" in zero and "2026-06-09" not in zero
    assert not any(line.lstrip().startswith("·") for line in zero.splitlines())

    r_data = {"title": "Workout Summary", "period_start": "2026-06-01", "period_end": "2026-06-07"}
    r_metrics = [
        {"label": "Workouts", "value": 3.0, "unit": "sessions"},
        {"label": "Total Distance", "value": 24.54, "unit": "km"},
    ]
    r_data |= {"metrics": r_metrics}
    c_prose = "1 Jun 2026 to 7 Jun 2026 · Mostly easy aerobic runs across the week."
    custom = _plain("period_summary", r_data, narrative=c_prose)
    assert custom.count("1 Jun 2026 to 7 Jun 2026") == 1
    assert custom.count("1 Jun 2026") == 1 and custom.count("7 Jun 2026") == 1
    assert "Mostly easy aerobic runs across the week." in custom
    assert "3 sessions" in custom and "24.5 km" in custom
    assert "2026-06-" not in custom and "24.54" not in custom
    assert not any(line.lstrip().startswith("·") for line in custom.splitlines())


def test_recent_workouts_typed_rows_historical_sgt() -> None:
    w1 = {"workout_id": 98765, "workout_fingerprint": "0123456789abcdef"}
    w1 |= {"activity_type": "Running", "date": "2026-06-05T07:15:00+08:00"}
    w1 |= {"duration_minutes": 45.6, "distance_meters": 8540.0}
    w1 |= {"energy_burned_kj": 2510.4, "avg_heart_rate": 148}
    w2 = {"workout_id": 98764, "workout_fingerprint": "fedcba9876543210"}
    w2 |= {"activity_type": "Cycling", "date": "1981-06-02T00:15:00+08:00"}
    w2 |= {"duration_minutes": 30.4, "distance_meters": 12360.0}
    w2 |= {"energy_burned_kj": None, "avg_heart_rate": None}
    data = {"title": "Recent Workouts", "limit": 2, "has_more": True}
    data |= {"start_date": "1981-06-01", "end_date": "2026-06-05", "workouts": [w1, w2]}
    prose = "Showing 2 matching workouts from 1 Jun 1981 to 5 Jun 2026, newest first."
    out = _plain("recent_workouts", data, narrative=prose, question="Show my recent workouts")
    assert "You: Show my recent workouts" in out
    leaks = (
        "98765 98764 0123456789abcdef fedcba9876543210 workout_id workout_fingerprint "
        "2026-06- 1981-06- 45.6 8540 2510.4 30.4 12360 00:15 None { [ Data:"
    ).split()
    assert all(tok not in out for tok in (*leaks, "2 Jun 1981")) and "null" not in out.casefold()

    r1, r2 = _line(out, "Running"), _line(out, "Cycling")
    assert out.index(r1) < out.index(r2)
    assert "5 Jun 2026" in r1 and re.search(r"\b0?7:15\b", r1) and "46 min" in r1 and "8.5 km" in r1
    assert "1 Jun 1981" in r2 and "23:45" in r2 and "30 min" in r2 and "12.4 km" in r2
    assert "148 bpm" in out and "2,510 kJ" in out and "kcal" not in out.casefold()
    assert "kJ" not in r2 and "bpm" not in r2
    assert re.search(r"\b(?:more|additional|older|earlier|narrow\w*|higher limit)\b", out, re.I)


def test_workout_card_sgt_rounding_and_privacy() -> None:
    out = _plain("workout_card", _WORKOUT)
    assert "Running" in out and "5 Jun 2026" in out and "4 Jun 2026" not in out
    assert re.search(r"\b0?7:15\b", out) and "23:15" not in out and "11:15" not in out
    assert "46 min" in out and "8.5 km" in out and "148 bpm" in out and "178 bpm" in out
    assert "2,510 kJ" in out and "45 m" in out and "kcal" not in out.casefold()
    raw = "45.6 8540 2510.4 45.2 2026-06- 103.8198 1.3521 LineString coordinates"
    ids = "98765 0123456789abcdef workout_id workout_fingerprint"
    assert all(tok not in out for tok in f"{raw} {ids}".split())
    assert "Duration filter" not in out


def test_workout_card_duration_filter_plain_and_invalid_fallback() -> None:
    assert _plain("workout_card", {**_WORKOUT, "min_duration_minutes": None}) == _plain(
        "workout_card", _WORKOUT
    )
    narrative = deterministic_narrative("workout_card", narration_facts("workout_card", _WORKOUT))
    out_30 = _plain(
        "workout_card",
        {**_WORKOUT, "min_duration_minutes": 30},
        narrative=narrative,
        question="Show my last long run",
    )
    lines = out_30.splitlines()
    assert lines[:3] == [
        "You: Show my last long run",
        "Running — 5 Jun 2026, 07:15 SGT",
        "Duration filter · At least 30 min",
    ]
    assert lines[3].lstrip().startswith("Duration") and narrative not in out_30

    for threshold, expected in (
        (0, "0 min"),
        (-0.0, "0 min"),
        (29.5, "29.5 min"),
        (0.4, "0.4 min"),
        (1250.25, "1,250.25 min"),
        (0.00001, "0.00001 min"),
    ):
        assert f"Duration filter · At least {expected}" in _plain(
            "workout_card", {**_WORKOUT, "min_duration_minutes": threshold}
        )

    for bad in (True, "30", -1, float("nan"), 1e16):
        resp = ChatResponse.model_construct(
            template_id="workout_card",
            data={**_WORKOUT, "min_duration_minutes": bad},
            narrative="",
            metadata=ResponseMetadata(),
        )
        fallback = _plain(resp)
        assert "No answer available" in fallback and "Duration filter" not in fallback
        assert "Running —" not in fallback


def test_ranked_list_order_ids_and_bounded_rows() -> None:
    r1 = {"rank": 1, "label": "Running — 2026-06-09", "value": 15.26, "unit": "km"}
    r1 |= {"secondary_value": 82.4, "secondary_unit": "min", "workout_id": 42019}
    r1["workout_fingerprint"] = "0123456789abcdef"
    r2 = {"rank": 2, "label": "Running — 2026-06-05", "value": 10.4, "unit": "km"}
    r2 |= {"secondary_value": 54.6, "secondary_unit": "min"}
    r3 = {"rank": 3, "label": "Running — 2026-06-02", "value": 6.44, "unit": "km"}
    out = _plain("ranked_list", {"title": "Top 3 Running by Distance", "rows": [r1, r2, r3]})
    assert "Running ranked by distance" in out
    assert "15.3 km" in _line(out, "82 min") and "9 Jun 2026" in _line(out, "82 min")
    assert "10.4 km" in _line(out, "55 min") and "5 Jun 2026" in _line(out, "55 min")
    assert "2 Jun 2026" in _line(out, "6.4 km")
    assert out.index("15.3 km") < out.index("10.4 km") < out.index("6.4 km")
    assert all(tok not in out for tok in ("2026-06-", "15.26", "42019", "0123456789abcdef", "None"))
    rows = [{"rank": r, "label": f"R{r}", "value": 40 - r / 2, "unit": "km"} for r in range(1, 31)]
    long_out = _plain("ranked_list", {"title": "Top 30 Runs", "rows": rows})
    assert len(long_out.splitlines()) < 30 and "39.5 km" in long_out
    assert "R30" not in long_out and "25 km" not in long_out


def test_comparison_sides_coverage_delta_and_missing_vs_zero() -> None:
    m1 = {"label": "Steps per observed day", "this_value": 8420.4, "last_value": 7100.6}
    m1 |= {"delta": 1319.8, "value_basis": "observed_day_mean"}
    m1 |= {"unit": "steps/day", "direction": "up", "this_observed_days": 5}
    m1 |= {"this_requested_days": 7, "last_observed_days": 6, "last_requested_days": 7}
    m2 = {"label": "Active Energy", "this_value": 0.0, "last_value": 1200.4, "delta": -1200.4}
    m2 |= {"unit": "kJ", "direction": "down"}
    m3 = {"label": "Resting HR", "this_value": 54.4, "last_value": None, "delta": None}
    m3 |= {"unit": "bpm", "direction": "flat", "this_observed_days": 4, "this_requested_days": 7}
    m3 |= {"last_observed_days": 0, "last_requested_days": 7}
    m3["value_basis"] = "observation_mean"
    hdr = {"title": "Measured metric comparison", "this_period_label": "June 2026"}
    hdr["last_period_label"] = "May 2026"
    out = _plain("comparison", {**hdr, "metrics": [m1, m2, m3]})
    assert "June 2026" in out and "May 2026" in out
    assert "Steps per observed day" in out and "reading avg" in out
    assert "before rounding" in out and "no comparison" in _line(out, "54 bpm")
    assert "8,420" in out and "7,101" in out and "+1,320" in out
    assert "0 kJ" in out and "1,200 kJ" in out and "-1,200 kJ" in out
    assert "54 bpm" in out and "0 bpm" not in out
    assert all(tok in out for tok in ("5/7", "6/7", "4/7", "0/7"))
    assert "None" not in out and "null" not in out.casefold() and "%" not in out
    assert all(raw not in out for raw in ("8420.4", "7100.6", "1319.8", "1200.4", "54.4"))
    assert out.count(_STEP_NOTE) == 1 and out.index("Note:") < out.index(_STEP_NOTE)
    assert out.strip().endswith(_STEP_NOTE)


def test_comparison_measured_averages_below_one_and_saved_prose() -> None:
    hrv = {"label": "HRV SDNN", "this_value": 0.4, "last_value": -0.0, "delta": 0.4}
    hrv |= {"unit": "ms", "direction": "up", "value_basis": "observation_mean"}
    steps = {"label": "Steps per observed day", "this_value": 0.3, "last_value": None}
    steps |= {"delta": None, "unit": "steps/day", "direction": "flat"}
    steps["value_basis"] = "observed_day_mean"
    dist = {"label": "Distance", "this_value": 0.04, "last_value": 0.0, "delta": 0.04}
    dist |= {"unit": "km", "direction": "up"}
    hdr = {"title": "Measured metric comparison", "this_period_label": "June 2026"}
    hdr |= {"last_period_label": "May 2026"}
    stale = "HRV SDNN readings averaged 0 ms (June 2026) and 0 ms (May 2026)."
    out = _plain("comparison", {**hdr, "metrics": [hrv, steps, dist]}, narrative=stale)
    assert re.search(r"<1 ms\s+vs 0 ms\s+Up <1 ms", _line(out, "HRV SDNN"))
    assert re.search(r"<1\s+vs no data\s+no comparison", _line(out, "Steps per observed day"))
    assert re.search(r"0 km\s+vs 0 km\s+Up <0\.1 km", _line(out, "Distance"))
    assert "-0" not in out and stale not in out

    ordinary = "HRV stayed steady across both months."
    whole = {**hrv, "this_value": 48.1, "last_value": 48.1, "delta": 0.0, "direction": "flat"}
    zero = {**hrv, "this_value": 0.0, "last_value": 0.0, "delta": 0.0, "direction": "flat"}
    assert ordinary in _plain("comparison", {**hdr, "metrics": [whole]}, narrative=ordinary)
    assert ordinary in _plain("comparison", {**hdr, "metrics": [zero]}, narrative=ordinary)


def test_terminal_controls_stay_inert() -> None:
    w = {**_WORKOUT, "activity_type": "Run\u200bning\ufeff\x1b[2J\x1b]0;spoof-title\x07"}
    q = "Show\x1b[31m my\r\x07 last run\x1b]8;;https://evil.test\x07"
    out = _plain("workout_card", w, "Safe \x9b31mworkout\x1b[0m summary\r\x08\x00.", q)
    bad = [ch for ch in out if (ord(ch) < 32 and ch not in "\n\t") or 0x7F <= ord(ch) <= 0x9F]
    assert not bad and "Running" in out and "46 min" in out and "Safe" in out and "summary" in out
    assert "spoof-title" not in out and "evil.test" not in out
    assert all(ch.isprintable() or ch == "\n" for ch in out)


def test_unrepresentable_local_day_and_huge_rank_fail_safely() -> None:
    card = {**_WORKOUT, "date": "9999-12-31T20:00:00Z"}
    row = {"rank": 10**500, "label": "Redacted", "value": 99.0, "unit": "km"}
    for answer in (
        _plain("workout_card", card),
        _plain("ranked_list", {"title": "Results", "rows": [row]}),
    ):
        assert "Try a complete question" in answer and "Redacted" not in answer


def test_long_untrusted_labels_are_bounded() -> None:
    r1 = {"rank": 1, "label": "LongRun " + "x" * 400, "value": 12.4, "unit": "km"}
    r2 = {"rank": 2, "label": "Short — 2026-06-08", "value": 5.0, "unit": "km"}
    out = _plain("ranked_list", {"title": "Top " + "T" * 400, "rows": [r1, r2]})
    assert "T" * 200 not in out and "x" * 200 not in out
    assert max(len(line) for line in out.splitlines()) <= 240
    assert "12.4 km" in out and "5 km" in out


def test_invalid_bucket_file_path_never_printed() -> None:
    paths = [("/Users/alice/private/export.xml", "export.xml"), (r"C:\Users\alice\a.db", "a.db")]
    for bad, leak in paths:
        out = _plain("trend_chart", _trend([(bad, 8000.0)]), question="Show my steps")
        assert "You: Show my steps" in out and len(out.splitlines()) >= 2
        assert bad not in out and leak not in out and "alice" not in out


def test_unknown_template_and_extra_fields_never_leak() -> None:
    u_data = {"secret": "TOP_SECRET", "debug": "SELECT * FROM workouts", "fp": "abcdef0123456789"}
    u_data |= {"gps_route": {"coordinates": [[103.8198, 1.3521]]}}
    unknown = _plain("unknown_future_template", u_data, "New template summary.", "Show custom")
    assert "You: Show custom" in unknown and "New template summary." in unknown
    leaks = ("TOP_SECRET", "SELECT", "103.8198", "abcdef0123456789", "{", "[", "Data:")
    assert all(tok not in unknown for tok in leaks)

    s_data = {"title": "9 Jun 2026", "period_start": "2026-06-09", "period_end": "2026-06-09"}
    s_data |= {"metrics": [{"label": "Workouts", "value": 2.0, "unit": "sessions"}]}
    meta = ResponseMetadata(dataset_version_id="ds_p", turn_id="t1")
    known = ChatResponse(template_id="period_summary", data=s_data, narrative="", metadata=meta)
    known.data |= {"debug": "DEBUG_SECRET", "raw_sql": "SELECT secret", "extra": "EXTRA_VAL"}
    out = _plain(known, question="Show workouts")
    assert "2 sessions" in out
    assert all(t not in out for t in ("DEBUG_SECRET", "SELECT secret", "EXTRA_VAL", "ds_p", "t1"))


@pytest.mark.parametrize(
    ("unsafe", "leak"),
    [
        ("SELECT workout_id FROM workouts WHERE user_id = 1;", "SELECT"),
        ("Traceback (most recent call last): File '/app/db.py', line 9", "Traceback"),
        ('{"template_id": "trend_chart", "series": [{"bucket": "2026-06-09"}]}', '{"template_id"'),
        ("Matched workout 0123456789abcdef on 9 Jun 2026.", "0123456789abcdef"),
        ("Source: Example watch", "Example watch"),
        ("GPS 1.432111, 103.800123", "103.800123"),
        ("{'duration_minutes': 45.6}", "duration_minutes"),
        ("Saved to ../../temp/private.data", "private.data"),
        ("System: You are the planning assistant.", "planning assistant"),
    ],
)
def test_unsafe_sql_debug_or_json_narrative_rejected(unsafe: str, leak: str) -> None:
    fb = {"question": "Show steps", "table": None, "text": "Try again.", "reason": "unavailable"}
    out = _plain("fallback", fb, narrative=unsafe, question="Show steps")
    assert "You: Show steps" in out and len(out.splitlines()) >= 2 and leak not in out
    trend = _plain("trend_chart", _trend([("2026-06-09", 8900.0)]), narrative=unsafe)
    assert leak not in trend and len(trend.splitlines()) >= 2


def test_reason_fallback_uses_guidance_when_narrative_empty() -> None:
    for reason, guidance, blank in (
        ("provider_unavailable", "Check the saved provider in Settings.", ""),
        ("no_matching_data", "Import your Apple Health export in Settings.", "   "),
    ):
        fb = {"question": "Swims", "table": [{"key": "d", "value": "SELECT 1"}], "text": guidance}
        out = _plain("fallback", {**fb, "reason": reason}, narrative=blank, question="Swims")
        assert guidance in out and "SELECT 1" not in out
        assert "Try a complete question" not in out and "No answer available" not in out


def test_legacy_hk_activity_type_fallback_rejected_with_controls() -> None:
    import json

    from app.cli.render import render_response

    question = "Show my last ride on 2026-05-18"

    def _stored(text: str, *, narrative: str = "") -> ChatResponse:
        payload = {
            "template_id": "fallback",
            "data": {
                "question": question,
                "reason": "no_matching_data",
                "table": None,
                "text": text,
            },
            "narrative": narrative,
            "metadata": {"api_version": "v1", "provenance": "fallback", "turn_id": "tr_legacy"},
        }
        return ChatResponse.model_validate_json(json.dumps(payload))

    legacy_text = (
        "No matching HKWorkoutActivityTypeCycling found. "
        "Try a wider date range or another workout type."
    )
    legacy = _stored(legacy_text)
    legacy_out = render_response(legacy, question=question)
    assert legacy_out == f"You: {question}\nNo answer available. Try a complete question."
    assert "HKWorkoutActivityTypeCycling" not in legacy_out
    assert legacy.data["text"] == legacy_text

    safe_text = "No matching cycling workout found. Try a wider date range or another workout type."
    safe_out = render_response(_stored(safe_text), question=question)
    assert safe_out.startswith(f"You: {question}\n")
    assert safe_text in " ".join(safe_out.split())
    assert "No answer available" not in safe_out

    for unsafe_text, leak in (
        ("No matching HKQuantityTypeIdentifierStepCount found.", "HKQuantityTypeIdentifier"),
        ("SELECT workout_id FROM workouts WHERE id = 1;", "SELECT"),
    ):
        blocked = render_response(_stored(unsafe_text), question=question)
        assert blocked == f"You: {question}\nNo answer available. Try a complete question."
        assert leak not in blocked


def test_plain_and_json_modes_exact(capsys) -> None:
    meta = ResponseMetadata(provenance="deterministic_local", dataset_version_id="ds_1")
    resp = ChatResponse(template_id="workout_card", data=_WORKOUT, narrative="", metadata=meta)
    chat_cli._print_response(resp, False, "Show my last run")
    p = capsys.readouterr()
    assert p.err == "" and "You: Show my last run" in p.out and "8.5 km" in p.out
    assert "103.8198" not in p.out and "workout_id" not in p.out
    for compact, indent in ((False, 2), (True, None)):
        chat_cli._print_response(resp, True, "Show my last run", compact_json=compact)
        c = capsys.readouterr()
        assert c.out == resp.model_dump_json(indent=indent) + "\n" and c.err == ""
        assert not compact or "\n" not in c.out[:-1]


def _cmp_row(**m: object) -> dict[str, object]:
    row = {"label": "Steps", "this_value": None, "last_value": None, "delta": None}
    row |= {"unit": "steps/day", "direction": "flat", **m}
    return {
        "title": "Step Training: Jun vs May",
        "this_period_label": "Jun 2026",
        "last_period_label": "May 2026",
        "metrics": [row],
    }


@pytest.mark.parametrize(
    ("tid", "payload", "expected"),
    [
        ("trend_chart", _trend([("2026-06-09", 0.0)], "Steps", "count"), True),
        ("trend_chart", _trend([("2026-06-09", 4200.0)], "Steps", "steps"), True),
        ("trend_chart", _trend([("2026-W23", 25100.0)], "Steps", "count", "week"), True),
        ("trend_chart", _trend([], "Steps", "count"), False),
        ("trend_chart", _trend([("2026-06-09", None)], "Steps", "count"), False),
        ("trend_chart", _trend([("2026-06-09", 55.0)], "Resting HR", "bpm", title="Steps"), False),
        ("trend_chart", _trend([("2026-06-09", 12.0)], "Floors climbed", "count"), False),
        ("trend_chart", _trend([("2026-06-09", 55.0)], "Steps", "bpm"), False),
        ("fallback", {"question": "Steps?", "table": None, "text": "No steps found."}, False),
        (
            "comparison",
            _cmp_row(label="Steps per observed day", this_value=0.0, this_observed_days=2),
            True,
        ),
        ("comparison", _cmp_row(this_value=0.0), True),
        (
            "comparison",
            _cmp_row(label="Steps per observed day", this_value=0.0, this_observed_days=0),
            False,
        ),
        ("comparison", _cmp_row(this_value=5000.0, value_basis="observation_mean"), False),
        ("comparison", _cmp_row(this_value=5000.0, unit="count"), False),
        ("comparison", _cmp_row(label="Sessions", this_value=4.0, unit="sessions"), False),
    ],
)
def test_cli_step_note_guards(tid: str, payload: dict[str, object], expected: bool) -> None:
    out = _plain(tid, payload)
    if expected:
        assert out.count(_STEP_NOTE) == 1 and out.strip().endswith(_STEP_NOTE)
    else:
        assert _STEP_NOTE not in out
