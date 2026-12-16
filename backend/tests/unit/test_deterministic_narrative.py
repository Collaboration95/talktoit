"""Synthetic unit tests for narration_facts -> deterministic_narrative."""

from __future__ import annotations

import copy
import decimal
import re
import sys
from datetime import date
from typing import Any

import pytest

from app.llm.answer_facts import (
    _number,
    deterministic_narrative,
    narration_facts,
    trend_narration_misstates,
)
from app.presentation import format_date_range

_ADVICE = frozenset(
    "better worse improved worsened healthy unhealthy recovery recovered "
    "stressed should recommend recommended optimal ideal concerning".split()
)
_ISO = ("2026-06-01 to 2026-06-07", "2026-05-25 to 2026-05-31")
_FMT = (
    format_date_range(date(2026, 6, 1), date(2026, 6, 7)),
    format_date_range(date(2026, 5, 25), date(2026, 5, 31)),
)
_MONTHS = {"title": "Comparison", "this_period_label": "June 2026", "last_period_label": "May 2026"}
_DAYS = {
    "title": "Comparison",
    "this_period_label": "2024-01-01",
    "last_period_label": "2024-01-02",
}


def _render(template_id: str, **payload: Any) -> tuple[dict[str, object], str]:
    facts = narration_facts(template_id, payload)
    before = copy.deepcopy(facts)
    text = deterministic_narrative(template_id, facts)
    assert facts == before
    lower = text.casefold()
    assert text and text == text.strip() and text.endswith(".")
    assert "None" not in text and "%" not in text and "percent" not in lower
    assert ";" not in text and ":" not in text
    assert _ADVICE.isdisjoint(re.findall(r"[a-z]+", lower)), text
    return facts, text


def _metric(label: str, unit: str, cur: float | None, prev: float | None, basis: str | None = None):
    delta = None if cur is None or prev is None else cur - prev
    d = "flat" if delta in (None, 0) else ("up" if delta > 0 else "down")
    row: dict[str, Any] = {"label": label, "this_value": cur, "last_value": prev, "delta": delta}
    row |= {"unit": unit, "direction": d}
    if basis is not None:
        cov = {"this_observed_days": 5, "this_requested_days": 7, "last_observed_days": 6}
        row |= {"direction_tone": "neutral", "value_basis": basis, **cov, "last_requested_days": 7}
    return row


def test_workout_card_date_rounding_sentinel_and_zero_vs_missing() -> None:
    w = {"activity_type": "Running", "date": "2026-06-04T23:00:00Z", "duration_minutes": 42.5}
    facts, text = _render("workout_card", **w, distance_meters=10250.0, source_name="SECRET_TOKEN")
    assert "SECRET_TOKEN" not in str(facts) and "SECRET_TOKEN" not in text
    assert "5 Jun 2026" in text and "4 Jun 2026" not in text and "2026-06-04" not in text
    assert "43 min" in text and "10.3 km" in text

    base = {"activity_type": "Running", "date": "2026-06-08T10:00:00+08:00"}
    _, zero = _render("workout_card", **base, duration_minutes=0.0, distance_meters=0.0)
    assert "8 Jun 2026" in zero and "0 min" in zero and ("0.0 km" in zero or "0 km" in zero)
    _, miss = _render("workout_card", **base, duration_minutes=None, distance_meters=None)
    assert "8 Jun 2026" in miss and " min" not in miss and " km" not in miss


def test_ranked_list_measurement_first_true_rank_and_empty() -> None:
    rows = [
        {"rank": i, "label": f"Running — 2026-06-{15 - i:02d}", "value": 16.25 - i, "unit": "km"}
        for i in range(1, 13)
    ]
    _, text = _render("ranked_list", title="Top runs", rows=rows)
    assert text == "At 15.3 km, Running on 14 Jun 2026 ranked first."
    assert "10" not in text and "12" not in text and "2026-06-14" not in text

    second = [{"rank": 2, "label": "Running — 2026-06-05", "value": 8.5, "unit": "km"}]
    _, rank_two = _render("ranked_list", title="Top runs", rows=second)
    assert rank_two == "At 8.5 km, Running on 5 Jun 2026 ranked #2."

    no_rank = deterministic_narrative(
        "ranked_list",
        {"rows": [{"label": "Running — 2026-06-05", "value": 8.5, "unit": "km"}]},
    )
    assert "first" not in no_rank.casefold() and "8.5 km" in no_rank
    assert "no " in _render("ranked_list", title="Top runs", rows=[])[1].casefold()


@pytest.mark.parametrize(
    ("granularity", "unit_word", "fmt"),
    [
        ("day", "days", "2026-06-{:02d}"),
        ("week", "weeks", "2026-W{:02d}"),
        ("month", "months", "2026-{:02d}"),
    ],
)
def test_trend_twelve_periods_middle_missing_zero_reps(granularity, unit_word, fmt) -> None:
    series = [
        {"bucket": fmt.format(i), "value": None if i in (6, 7) else 0.0} for i in range(1, 13)
    ]
    meta = {"title": "Steps", "metric_label": "Steps", "metric_unit": "count"}
    facts, text = _render("trend_chart", **meta, granularity=granularity, series=series)
    reps = facts["representative_points"]
    assert isinstance(reps, list) and len(reps) == 8 and all(p["value"] == 0 for p in reps)
    assert "10 of 12" in text and unit_word in text.casefold() and "bucket" not in text.casefold()


def test_trend_empty_and_all_missing_explicitly_unavailable() -> None:
    meta = {"title": "Steps", "metric_label": "Steps", "metric_unit": "count", "granularity": "day"}
    _, empty = _render("trend_chart", **meta, series=[])
    assert empty == "Steps data was unavailable."

    missing_series = [{"bucket": f"2026-06-0{d}", "value": None} for d in (1, 2, 3)]
    hr_meta = {
        "title": "Resting HR",
        "metric_label": "Resting HR",
        "metric_unit": "bpm",
        "granularity": "day",
    }
    _, all_missing = _render("trend_chart", **hr_meta, series=missing_series)
    assert all_missing == "Resting HR data was unavailable across 3 days."


@pytest.mark.parametrize(
    ("label", "unit", "values", "misstated"),
    [
        ("Resting HR", "bpm", [0.3, 54.0], True),
        ("Resting Heart Rate", "bpm", [0.3], True),
        ("Resting HR", "bpm", [5e-324], True),
        ("Resting HR", "bpm", [0.5, 0.0, -0.0, None, 54.4], False),
        ("Resting HR", "bpm", [-0.3, float("nan"), float("inf"), True, "0.3"], False),
        ("HRV SDNN", "ms", [0.2], True),
        ("HRV (SDNN)", "ms", [0.2], True),
        ("HRV goal", "ms", [0.2], False),
        ("Active Energy", "kJ", [0.4], True),
        # Only the first four and last four valid buckets are narrated, and gaps consume slots.
        ("Resting HR", "bpm", [54.0, 54.0, 54.0, 54.0, 0.3, 54.0, 54.0, 54.0, 54.0], False),
        ("Resting HR", "bpm", [None, None, None, None, 0.3, 54.0, 54.0, 54.0, 54.0], False),
        ("Resting HR", "bpm", [None, None, None, 0.3, 54.0, 54.0, 54.0, 54.0, 54.0], True),
        ("Resting HR", "bpm", [54.0, 54.0, 54.0, 54.0, 54.0, 54.0, 54.0, 54.0, 0.3], True),
        ("Steps", "count", [0.004], True),
        ("Steps", "steps", [0.004], True),
        ("Steps", "step", [1.5], True),
        ("Steps", "Count", [0.004], True),
        ("Steps", "count", [1.005], True),
        ("Steps", "count", [2026.4], True),
        ("Steps", "count", [8420.6], True),
        ("Steps", "count", [0.0, -0.0, 0.995, 1.004, 8420.004, 8420.996, 12100.0, 1e300], False),
        ("Sleep", "hours", [5e-324], True),
        ("Sleep", "hours", [29 / 3600], True),
        ("Sleep interval coverage", "hours", [29 / 3600], True),
        ("Sleep interval coverage goal", "hours", [29 / 3600], False),
        ("Sleep", "hours", [30 / 3600, 90 / 3600, 150 / 3600, 0.25, 0.0, -0.0], False),
        ("Step-ups", "count", [0.004, 1.5], False),
        ("Step-ups", "steps", [0.004, 1.5], False),
        ("Flights climbed", "count", [0.2], False),
        ("Workout HR", "bpm", [0.3], False),
        ("Ground Contact Time", "ms", [0.2], False),
        ("Basal Energy", "kJ", [0.4], False),
        ("Active Energy", "kj", [0.4], False),
        ("Sleep goal", "hours", [29 / 3600], False),
        ("Workout duration", "hours", [0.25, 29 / 3600], False),
        ("Distance", "km", [0.04], False),
    ],
)
def test_trend_narration_misstates_only_a_narrated_rounded_reading(
    label: str, unit: str, values: list[object], misstated: bool
) -> None:
    series = [{"bucket": f"2026-06-{day:02d}", "value": v} for day, v in enumerate(values, 1)]
    payload = {"metric_label": label, "metric_unit": unit, "granularity": "day", "series": series}
    assert trend_narration_misstates("trend_chart", payload) is misstated
    assert trend_narration_misstates("comparison", payload) is False
    assert trend_narration_misstates("trend_chart", {**payload, "granularity": "hour"}) is misstated
    without_granularity = {k: v for k, v in payload.items() if k != "granularity"}
    assert trend_narration_misstates("trend_chart", without_granularity) is misstated


def test_sleep_trend_caveats_and_missing_records() -> None:
    series = [{"bucket": f"2026-06-0{d}", "value": None if d == 2 else 7.2} for d in (1, 2, 3)]
    meta = {"title": "Sleep", "metric_label": "Sleep", "metric_unit": "hours", "granularity": "day"}
    _, text = _render("trend_chart", **meta, series=series)
    lower = text.casefold()
    assert "awake" in lower and ("in-bed" in lower or "in bed" in lower)
    assert "not" in lower and "time asleep" in lower
    assert "missing" in lower and "records" in lower and "bucket" not in lower


@pytest.mark.parametrize(
    ("spec", "raw_dates", "exp_dates", "exp_vals", "words"),
    [
        (
            ("Steps per observed day", "steps/day", 8420.4, 7100.6, "observed_day_mean"),
            _ISO,
            _FMT,
            ("8420", "7101"),
            ("steps averaged", "per observed day"),
        ),
        (
            ("Resting HR", "bpm", 54.4, 58.6, "observation_mean"),
            ("June 2026", "May 2026"),
            ("June 2026", "May 2026"),
            ("54 bpm", "59 bpm"),
            ("resting hr readings averaged", "bpm"),
        ),
    ],
)
def test_comparison_labels_and_dates_once(spec, raw_dates, exp_dates, exp_vals, words) -> None:
    ms = [_metric(*spec), _metric("HRV SDNN", "ms", 45.0, 42.0, "observation_mean")]
    cur_d, prev_d = raw_dates
    p = {"title": "Cmp", "this_period_label": cur_d, "last_period_label": prev_d}
    _, text = _render("comparison", **p, metrics=ms)
    lower, plain = text.casefold(), text.replace(",", "")
    assert text.count(exp_dates[0]) == 1 and text.count(exp_dates[1]) == 1 and "2026-" not in text
    assert text.index(exp_dates[0]) < text.index(exp_dates[1]) and all(w in lower for w in words)
    assert plain.index(exp_vals[0]) < plain.index(exp_vals[1])
    assert spec[4] != "observed_day_mean" or lower.count("observed day") == 1


@pytest.mark.parametrize(
    ("cur", "prev", "expected"),
    [
        (
            0,
            None,
            "The average was 0 steps per observed day (1 Jan 2024), "
            "and step counts were unavailable (2 Jan 2024).",
        ),
        (
            1,
            None,
            "The average was 1 step per observed day (1 Jan 2024), "
            "and step counts were unavailable (2 Jan 2024).",
        ),
        (
            None,
            0,
            "Step counts were unavailable (1 Jan 2024), "
            "and the average was 0 steps per observed day (2 Jan 2024).",
        ),
        (
            None,
            1,
            "Step counts were unavailable (1 Jan 2024), "
            "and the average was 1 step per observed day (2 Jan 2024).",
        ),
        (
            None,
            8593,
            "Step counts were unavailable (1 Jan 2024), "
            "and the average was 8,593 steps per observed day (2 Jan 2024).",
        ),
        (None, None, "Step counts were unavailable for 1 Jan 2024 and 2 Jan 2024."),
    ],
)
def test_comparison_zero_vs_missing_steps_both_orders(cur, prev, expected) -> None:
    metric = _metric("Steps per observed day", "steps/day", cur, prev, "observed_day_mean")
    _, text = _render("comparison", **_DAYS, metrics=[metric])
    assert text == expected


@pytest.mark.parametrize(
    ("steps_pair", "rhr_pair", "hrv_pair", "expected"),
    [
        (
            (0, None),
            (None, 105),
            (50, None),
            "The average was 0 steps per observed day (1 Jan 2024), "
            "and step counts were unavailable (2 Jan 2024).",
        ),
        (
            (None, 0),
            (105, None),
            (None, 50),
            "Step counts were unavailable (1 Jan 2024), "
            "and the average was 0 steps per observed day (2 Jan 2024).",
        ),
    ],
)
def test_comparison_mixed_three_row_zero_missing_scopes_steps_both_orders(
    steps_pair, rhr_pair, hrv_pair, expected
) -> None:
    def _day_row(label: str, unit: str, pair: tuple[float | None, float | None], basis: str):
        cur, prev = pair
        return {
            **_metric(label, unit, cur, prev, basis),
            "this_observed_days": int(cur is not None),
            "this_requested_days": 1,
            "last_observed_days": int(prev is not None),
            "last_requested_days": 1,
        }

    metrics = [
        _day_row("Steps per observed day", "steps/day", steps_pair, "observed_day_mean"),
        _day_row("Resting HR", "bpm", rhr_pair, "observation_mean"),
        _day_row("HRV SDNN", "ms", hrv_pair, "observation_mean"),
    ]
    _, text = _render("comparison", **_DAYS, metrics=metrics)
    assert text == expected
    assert text.count("1 Jan 2024") == 1 and text.count("2 Jan 2024") == 1
    assert text.index("1 Jan 2024") < text.index("2 Jan 2024")
    assert "0 steps per observed day" in text
    assert "step counts were unavailable" in text.casefold()


@pytest.mark.parametrize(
    ("spec", "expected"),
    [
        (
            ("Resting HR", "bpm", 0, None, "observation_mean"),
            "The average Resting HR reading was 0 bpm (June 2026) and unavailable (May 2026).",
        ),
        (
            ("Resting HR", "bpm", None, 0, "observation_mean"),
            "The average Resting HR reading was unavailable (June 2026) and 0 bpm (May 2026).",
        ),
        (
            ("Resting HR", "bpm", None, None, "observation_mean"),
            "Resting HR readings were unavailable for June 2026 and May 2026.",
        ),
        (
            ("Active Energy per observed day", "kJ", 1200, None, "observed_day_mean"),
            "The average Active Energy was 1,200 kJ per observed day (June 2026) "
            "and unavailable (May 2026).",
        ),
        (
            ("Total Distance", "km", 0, None, None),
            "Total Distance was 0 km (June 2026) and unavailable (May 2026).",
        ),
        (
            ("Total Distance", "km", None, 0, None),
            "Total Distance was unavailable (June 2026) and 0 km (May 2026).",
        ),
        (
            ("Total Distance", "km", None, None, None),
            "Total Distance was unavailable for June 2026 and May 2026.",
        ),
    ],
)
def test_comparison_basis_and_other_metric_availability(spec, expected) -> None:
    _, text = _render("comparison", **_MONTHS, metrics=[_metric(*spec)])
    assert text == expected


def test_comparison_chooses_usable_pair_after_unavailable_first_metric() -> None:
    unavailable_steps = _metric(
        "Steps per observed day", "steps/day", None, None, "observed_day_mean"
    )
    resting_hr = _metric("Resting HR", "bpm", 54.0, 58.0, "observation_mean")
    _, text = _render("comparison", **_MONTHS, metrics=[unavailable_steps, resting_hr])
    assert text == "Resting HR readings averaged 54 bpm (June 2026) and 58 bpm (May 2026)."

    one_sided_steps = _metric(
        "Steps per observed day", "steps/day", 8000, None, "observed_day_mean"
    )
    _, text_complete = _render("comparison", **_MONTHS, metrics=[one_sided_steps, resting_hr])
    assert text_complete == "Resting HR readings averaged 54 bpm (June 2026) and 58 bpm (May 2026)."


def test_comparison_sessions_singular_and_unavailable() -> None:
    _, two_sided = _render("comparison", **_MONTHS, metrics=[_metric("Sessions", "sessions", 1, 0)])
    assert two_sided == "You recorded 1 session (June 2026) and 0 sessions (May 2026)."

    _, cur_zero = _render(
        "comparison", **_MONTHS, metrics=[_metric("Sessions", "sessions", 0, None)]
    )
    assert "0 sessions" in cur_zero and "unavailable" in cur_zero
    assert cur_zero.index("0 sessions") < cur_zero.index("unavailable")
    assert "no sessions" not in cur_zero.casefold()

    _, prev_one = _render(
        "comparison", **_MONTHS, metrics=[_metric("Sessions", "sessions", None, 1)]
    )
    assert "unavailable" in prev_one and "1 session" in prev_one and "1 sessions" not in prev_one
    assert prev_one.index("unavailable") < prev_one.index("1 session")

    _, both_missing = _render(
        "comparison", **_MONTHS, metrics=[_metric("Sessions", "sessions", None, None)]
    )
    assert both_missing == "Session counts were unavailable for June 2026 and May 2026."


def test_finite_extreme_rounding_and_narration_safety() -> None:
    prec_before = decimal.getcontext().prec
    max_f, max_int = sys.float_info.max, 17976931348623157 * 10**292

    cases = ((2.5, "ms", 3), (-2.5, "ms", -3), (10.25, "km", 10.3), (-10.25, "km", -10.3))
    for val, unit, want in cases:
        got = _number(val, unit)
        assert got == want and type(got) is type(want)
    for bad in (True, False, None, float("nan"), float("inf"), float("-inf")):
        assert _number(bad, "ms") is None and _number(bad, "km") is None
    for big, want_int in ((1e28, 10**28), (1e308, 10**308), (max_f, max_int)):
        for sign in (1, -1):
            whole = _number(sign * big, "ms")
            assert type(whole) is int and whole == sign * want_int
    for km in (1e27, -1e27, 1e308, -1e308, max_f, -max_f):
        dist = _number(km, "km")
        assert type(dist) is float and dist == km
    assert decimal.getcontext().prec == prec_before

    trend_facts, trend_text = _render(
        "trend_chart",
        title="HRV SDNN",
        metric_label="HRV SDNN",
        metric_unit="ms",
        granularity="day",
        series=[
            {"bucket": "2026-06-01", "value": None},
            {"bucket": "2026-06-02", "value": 1e308},
            {"bucket": "2026-06-03", "value": -1e308},
            {"bucket": "2026-06-04", "value": None},
        ],
    )
    assert (trend_facts["bucket_count"], trend_facts["missing_bucket_count"]) == (4, 2)
    assert trend_text == "HRV SDNN was recorded on 2 of 4 days."

    for sign in (1, -1):
        cur_i, prev_i = sign * 10**308, -sign * 10**308
        m = {**_metric("HRV SDNN", "ms", sign * 1e308, -sign * 1e308, "observation_mean")}
        m["delta"] = None
        comp_facts, comp_text = _render("comparison", **_DAYS, metrics=[m])
        assert comp_facts["metrics"] == [{**m, "this_value": cur_i, "last_value": prev_i}]
        assert comp_text == (
            f"HRV SDNN readings averaged {cur_i:,} ms (1 Jan 2024) and {prev_i:,} ms (2 Jan 2024)."
        )

    km_facts, km_text = _render(
        "comparison", **_MONTHS, metrics=[_metric("Total Distance", "km", 1e27, -1e27)]
    )
    km_rows = km_facts["metrics"]
    assert isinstance(km_rows, list) and isinstance(km_rows[0], dict)
    assert (km_rows[0]["this_value"], km_rows[0]["last_value"]) == (1e27, -1e27)
    assert km_text == (
        f"Total Distance was {int(1e27):,} km (June 2026) and {int(-1e27):,} km (May 2026)."
    )
