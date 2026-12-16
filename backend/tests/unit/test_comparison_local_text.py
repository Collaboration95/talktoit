"""Measured comparisons keep provider prose only when rounded facts match the table."""

from __future__ import annotations

from typing import Any

import pytest

from app.llm.answer_facts import comparison_needs_local_text
from app.llm.local_presentation import local_answer_text


def _row(this: float | None, last: float | None, unit: str = "ms", **extra: Any) -> dict[str, Any]:
    delta = None if this is None or last is None else this - last
    row = {"label": "HRV SDNN", "this_value": this, "last_value": last, "delta": delta}
    return {**row, "unit": unit, "direction": "flat", "value_basis": "observation_mean", **extra}


def _cmp(*rows: dict[str, Any]) -> dict[str, Any]:
    periods = {"this_period_label": "This", "last_period_label": "Last"}
    return {"title": "Measured metric comparison", **periods, "metrics": list(rows)}


@pytest.mark.parametrize(
    ("this", "last", "local"),
    [
        (60.51, 60.49, True),  # sides 61 and 60 but change rounds to 0
        (59.45, 60.5, True),  # sides 59 and 61 but change rounds to -1
        (60.49, 59.51, True),  # sides 60 and 60 but change rounds to 1
        (60.03, 60.01, True),  # positive nonzero change rounds to 0
        (60.01, 60.03, True),  # negative nonzero change rounds to 0
        (48.1, None, True),  # prior side missing
        (None, 48.1, True),  # current side missing
        (None, None, True),  # both sides missing
        (0.4, 0.4, True),  # positive average tie rounds to 0
        (0.4, 0.0, True),  # positive average vs zero
        (0.5, 0.5, False),  # 0.5 rounds to 1
        (-0.0, 0.0, False),  # negative zero is an exact tie
        (60.0, 58.0, False),
        (58.4, 60.4, False),
        (60.5, 60.0, False),  # change of 0.5 rounds to 1, matching the table
    ],
)
def test_measured_rows_need_local_text_only_when_rounding_misstates_them(
    this: float | None, last: float | None, local: bool
) -> None:
    assert comparison_needs_local_text("comparison", _cmp(_row(this, last))) is local


def test_missing_delta_unhashable_basis_workout_rows_and_other_templates() -> None:
    assert comparison_needs_local_text("comparison", _cmp(_row(60.0, 58.0, delta=None)))
    unhashable = _row(0.4, 0.4, value_basis=["observation_mean"])
    assert not comparison_needs_local_text("comparison", _cmp(unhashable))
    km = {"label": "Total Distance", "this_value": 0.04, "last_value": None, "delta": None}
    assert not comparison_needs_local_text("comparison", _cmp({**km, "unit": "km"}))
    assert not comparison_needs_local_text("period_summary", _cmp(_row(60.51, 60.49)))


def test_local_text_explains_subunit_average_without_claiming_zero() -> None:
    hrv = _row(48.1, None)
    steps = _row(0.4, None, "steps/day", label="Steps per observed day")
    steps["value_basis"] = "observed_day_mean"
    args = {"metric_ids": ["steps", "hrv"]}
    _, text = local_answer_text("get_comparison", args, "comparison", _cmp(steps, hrv), None)
    assert text == "A positive average that rounds to zero is shown as less than 1."
    _, whole = local_answer_text("get_comparison", args, "comparison", _cmp(hrv), None)
    assert whole == "The average HRV SDNN reading was 48 ms (This) and unavailable (Last)."
