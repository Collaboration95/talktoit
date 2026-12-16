"""Local one-period averages: contract, measurement, tool, wording and plain text."""

from __future__ import annotations

import json
import math
from collections.abc import Sequence
from datetime import date, datetime, timedelta
from typing import Any

import duckdb
import pytest
from pydantic import ValidationError

from app.analytics.metric_catalog import METRIC_CATALOG
from app.analytics.registry import QUERY_REGISTRY, execute_metric_average
from app.cli.render import render_response
from app.db.data_profile import DataProfile
from app.db.queries import UnreliableMeasurementsError, get_metric_average
from app.db.schema import SQL_CREATE_TABLES
from app.llm.answer_facts import metric_average_narrative
from app.llm.answer_metadata import bind_answer_metadata
from app.llm.cache_policy import reuse_for_plan, serialize_for_cache
from app.llm.provider_projection import narration_projection
from app.llm.semantic_candidates import plan_fingerprint
from app.llm.tools import (
    REMOTE_TOOL_NAMES,
    TOOL_NAMES,
    TOOL_SCHEMAS,
    dispatch_tool,
    render_tool_catalog,
    validate_strict_tool_args,
)
from app.models.chat import ChatResponse, ResponseMetadata
from app.models.templates import MetricAverageData
from app.presentation import format_whole_measure
from app.state.app_state import (
    DatasetVersion,
    _response_matches,
)

NOTE = "Step totals include all sources. Two devices can count the same steps."
PROFILE = DataProfile(date(2026, 3, 9), date(2026, 6, 10), ("Running",), ("steps",))
STEPS = {
    "metric_id": "steps",
    "start_date": "2026-06-01",
    "end_date": "2026-06-07",
    "mean": 6000.0,
    "value_basis": "observed_day_mean",
    "observed_days": 5,
    "requested_days": 7,
    "total_steps": 30000.0,
    "zero_days": 1,
}
HRV = {
    "metric_id": "hrv",
    "start_date": "2026-05-16",
    "end_date": "2026-06-14",
    "mean": 50.0,
    "value_basis": "observation_mean",
    "observed_days": 2,
    "requested_days": 30,
    "measurement_count": 4,
}
WEEK = {"start_date": "2026-06-01", "end_date": "2026-06-07"}

# A hand-checkable import. Steps, 1-7 June, are 5,000 + 3,000 from two sources, a recorded 0,
# a "km" row and a NaN that are not usable, 7,000 with a spaced capital unit, 9,000 and
# 6,000, so 30,000 over 5 of 7 days. HRV, 16 May-14 June, is 40, 40 and 40 ms on one day and
# 80 ms on another, so 50 ms from 4 readings on 2 days. A 999 "furlongs" row is not usable.
# Resting HR, 1-7 May, is 60, 62 and 61 in three unit spellings. A "Hz" row is not usable.
FIXTURE: list[tuple[str, str, str | None, float]] = [
    ("steps", "2026-06-01T00:00:00", "count", 5000.0),
    ("steps", "2026-06-01T23:59:59", None, 3000.0),
    ("steps", "2026-06-02T07:00:00", "count", 0.0),
    ("steps", "2026-06-03T08:00:00", "km", 99.0),
    ("steps", "2026-06-04T09:00:00", " COUNT ", 7000.0),
    ("steps", "2026-06-05T10:00:00", "count", 9000.0),
    ("steps", "2026-06-06T11:00:00", "count", 6000.0),
    ("steps", "2026-06-07T12:00:00", "count", float("nan")),
    ("steps", "2026-06-08T00:00:00", "count", 9999.0),
    ("hrv", "2026-05-20T06:00:00", "ms", 40.0),
    ("hrv", "2026-05-20T07:00:00", "ms", 40.0),
    ("hrv", "2026-05-20T08:00:00", " ms ", 40.0),
    ("hrv", "2026-05-21T06:00:00", "ms", 80.0),
    ("hrv", "2026-05-22T06:00:00", "furlongs", 999.0),
    ("resting_hr", "2026-05-01T06:00:00", "count/min", 60.0),
    ("resting_hr", "2026-05-02T06:00:00", "bpm", 62.0),
    ("resting_hr", "2026-05-03T06:00:00", " BPM ", 61.0),
    ("resting_hr", "2026-05-04T06:00:00", "Hz", 1.0),
]
# Two step records on 2 April whose day sum is too large to represent, so April has no average.
OVERFLOW = [("steps", f"2026-04-02T0{hour}:00:00", "count", 1e308) for hour in (8, 9)]


def _db(rows: Sequence[tuple[str, str, str | None, float]]) -> duckdb.DuckDBPyConnection:
    conn = duckdb.connect(":memory:")
    conn.execute(SQL_CREATE_TABLES)
    for idx, (metric_id, local_start, unit, value) in enumerate(rows, 1):
        utc = datetime.fromisoformat(local_start) - timedelta(hours=8)
        conn.execute(
            "INSERT INTO records (id, type, source_name, unit, start_date, end_date, value) "
            "VALUES (?, ?, ?, ?, ?, ?, ?)",
            [idx, METRIC_CATALOG[metric_id].apple_types[0], f"s{idx % 2}", unit, utc, utc, value],
        )
    return conn


class _CountingConnection:
    def __init__(self, conn: duckdb.DuckDBPyConnection) -> None:
        self.conn, self.calls = conn, 0

    def execute(self, *args: Any) -> duckdb.DuckDBPyConnection:
        self.calls += 1
        return self.conn.execute(*args)


def _average(conn: Any, metric_id: str, start: str, end: str) -> MetricAverageData | None:
    values = {"metric_id": metric_id, "start": date.fromisoformat(start)}
    return execute_metric_average(conn, {**values, "end": date.fromisoformat(end)})


# --- Contract -----------------------------------------------------------------------------


@pytest.mark.parametrize("payload", [STEPS, HRV])
def test_payloads_round_trip_with_inapplicable_fields_absent(payload: dict[str, Any]) -> None:
    response = ChatResponse(template_id="metric_average", data=payload, narrative="")
    assert response.data == payload
    assert json.loads(response.model_dump_json())["data"] == payload


@pytest.mark.parametrize(
    "change",
    [
        {"zero_days": None},
        {"measurement_count": None},
        {"measurement_count": 5},
        {"extra": 1},
        {"observed_days": 5.0},
        {"mean": True},
        {"mean": "6000"},
        {"mean": float("nan")},
        {"mean": float("inf")},
        {"mean": -6000.0},
        {"mean": -0.0, "total_steps": -0.0, "zero_days": 5},
        {"mean": 6000.5},
        {"mean": 0.0},
        {"total_steps": -30000.0},
        {"zero_days": 5},
        {"zero_days": 6},
        {"zero_days": -1},
        {"observed_days": 8},
        {"observed_days": 0},
        {"requested_days": 6},
        {"end_date": "2026-06-01", "requested_days": 1},
        {"end_date": "2027-06-02", "requested_days": 367},
        {"value_basis": "observation_mean"},
        {"metric_id": "hrv"},
    ],
)
def test_step_payloads_reject_inconsistent_or_unsafe_fields(change: dict[str, Any]) -> None:
    with pytest.raises(ValidationError):
        ChatResponse(template_id="metric_average", data={**STEPS, **change}, narrative="")


@pytest.mark.parametrize(
    "change",
    [
        {"total_steps": 200.0},
        {"zero_days": 0},
        {"measurement_count": 1},
        {"measurement_count": 2**53},
        {"value_basis": "observed_day_mean"},
        {"metric_id": "steps"},
        {"mean": -0.0},
    ],
)
def test_reading_payloads_reject_step_fields_and_unsafe_counts(change: dict[str, Any]) -> None:
    with pytest.raises(ValidationError):
        ChatResponse(template_id="metric_average", data={**HRV, **change}, narrative="")


@pytest.mark.parametrize(
    ("payload", "field"),
    [(HRV, "measurement_count"), (STEPS, "total_steps"), (STEPS, "zero_days")],
)
def test_each_basis_requires_its_own_counts(payload: dict[str, Any], field: str) -> None:
    with pytest.raises(ValidationError):
        MetricAverageData.model_validate({k: v for k, v in payload.items() if k != field})


def test_step_mean_matches_the_same_final_division_and_zero_rules() -> None:
    thirds = {**STEPS, "total_steps": 10000.0, "zero_days": 0, "observed_days": 3}
    exact = 10000.0 / 3
    assert MetricAverageData.model_validate({**thirds, "mean": exact}).mean == exact
    for near in (math.nextafter(exact, 0), math.nextafter(exact, math.inf)):
        with pytest.raises(ValidationError):  # One unit in the last place away.
            MetricAverageData.model_validate({**thirds, "mean": near})
    zero = {**STEPS, "mean": 0.0, "total_steps": 0.0, "zero_days": 5}
    assert MetricAverageData.model_validate(zero).zero_days == 5
    with pytest.raises(ValidationError):  # A positive total that divides to 0.
        MetricAverageData.model_validate({**thirds, "mean": 0.0, "total_steps": 5e-324})


@pytest.mark.parametrize(
    ("value", "unit", "text"),
    [
        (8593.428571428572, "steps", "8,593 steps"),
        (0.5, "steps", "1 step"),
        (0.4999, "steps", "<1 step"),
        (5e-324, "ms", "<1 ms"),
        (0.0, "steps", "0 steps"),
        (-0.0, "bpm", "0 bpm"),
        (61.5, "bpm", "62 bpm"),
        (1e20, "steps", "100,000,000,000,000,000,000 steps"),
    ],
)
def test_means_round_half_up_and_never_show_a_positive_as_zero(
    value: float, unit: str, text: str
) -> None:
    assert format_whole_measure(value, unit) == text


@pytest.mark.parametrize("value", [True, -1, -0.4, float("inf"), float("nan"), "1"])
def test_whole_measure_format_rejects_values_that_are_not_measurements(value: Any) -> None:
    with pytest.raises(ValueError):
        format_whole_measure(value, "ms")


# --- Measurement --------------------------------------------------------------------------


def test_hand_checked_fixture_gives_the_documented_payloads_in_one_query_each() -> None:
    counted = _CountingConnection(_db(FIXTURE))
    steps = _average(counted, "steps", "2026-06-01", "2026-06-07")
    assert counted.calls == 1 and steps is not None
    assert steps.model_dump(mode="json") == STEPS
    hrv = _average(counted, "hrv", "2026-05-16", "2026-06-14")
    assert counted.calls == 2 and hrv is not None
    assert hrv.model_dump(mode="json") == HRV
    rhr = _average(counted, "resting_hr", "2026-05-01", "2026-05-07")
    assert rhr is not None and rhr.model_dump(mode="json") == {
        **HRV,
        "metric_id": "resting_hr",
        "start_date": "2026-05-01",
        "end_date": "2026-05-07",
        "mean": 61.0,
        "observed_days": 3,
        "requested_days": 7,
        "measurement_count": 3,
    }
    assert QUERY_REGISTRY["metric_average"].input_fields == ("metric_id", "start", "end")


def test_identical_readings_keep_their_exact_value_and_seconds_convert_to_ms() -> None:
    rows = [("hrv", f"2026-05-{day:02d}T06:00:00", "ms", 48.1) for day in range(1, 14)]
    average = _average(_db(rows), "hrv", "2026-05-01", "2026-05-31")
    assert average is not None and average.mean == 48.1 and average.measurement_count == 13
    seconds = [
        ("hrv", "2026-05-01T06:00:00", " Sec ", 0.05),
        ("hrv", "2026-05-02T06:00:00", "s", 0.07),
    ]
    average = _average(_db(seconds), "hrv", "2026-05-01", "2026-05-31")
    assert average is not None and average.mean == 60.0 and average.observed_days == 2


@pytest.mark.parametrize(
    ("metric_id", "rows"),
    [
        # Step sums that cannot be represented, and a positive mean that divides to 0.
        ("steps", [("2026-06-01T08:00:00", 1e308), ("2026-06-01T09:00:00", 1e308)]),
        ("steps", [("2026-06-01T08:00:00", 1e308), ("2026-06-02T08:00:00", 1e308)]),
        ("steps", [("2026-06-01T08:00:00", 5e-324), ("2026-06-02T08:00:00", 0.0)]),
        ("hrv", [("2026-06-01T08:00:00", 5e-324), ("2026-06-02T08:00:00", 0.0)]),
    ],
)
def test_readings_that_cannot_support_an_average_are_refused(
    metric_id: str, rows: list[tuple[str, float]]
) -> None:
    unit = {"steps": "count", "hrv": "ms"}[metric_id]
    conn = _db([(metric_id, when, unit, value) for when, value in rows])
    with pytest.raises(UnreliableMeasurementsError):
        _average(conn, metric_id, "2026-06-01", "2026-06-07")


@pytest.mark.parametrize(("metric_id", "unit"), [("hrv", "ms"), ("resting_hr", "bpm")])
def test_heart_readings_too_large_to_add_in_one_day_are_added_again_at_scale(
    metric_id: str, unit: str
) -> None:
    same_day = [(metric_id, f"2026-06-01T0{hour}:00:00", unit, 1e308) for hour in (8, 9)]
    two_days = [(metric_id, f"2026-06-0{day}T08:00:00", unit, 1e308) for day in (1, 2)]
    # Only a period with an overflowing day sum is read a second time, at a smaller scale.
    for rows, days, calls in ((same_day, 1, 2), (two_days, 2, 1)):
        counted = _CountingConnection(_db(rows))
        average = _average(counted, metric_id, "2026-06-01", "2026-06-07")
        assert average is not None and counted.calls == calls
        assert (average.mean, average.observed_days, average.measurement_count) == (1e308, days, 2)


def test_negative_rows_follow_the_shared_nonnegative_policy() -> None:
    # Counted rows leave out negative values, as in every other numeric answer.
    conn = _db(
        [
            ("steps", "2026-06-01T08:00:00", "count", 5000.0),
            ("steps", "2026-06-01T09:00:00", "count", -5000.0),
            ("steps", "2026-06-02T08:00:00", "count", -200.0),
            ("steps", "2026-06-03T08:00:00", "count", 0.0),
            ("hrv", "2026-06-01T08:00:00", "ms", 50.0),
            ("hrv", "2026-06-02T08:00:00", "ms", -10.0),
            ("resting_hr", "2026-06-01T08:00:00", "bpm", -60.0),
            ("resting_hr", "2026-06-01T09:00:00", "bpm", 120.0),
        ]
    )
    # The mixed day is a 5,000-step day, the negative-only day is missing and 0 stays 0.
    steps = _average(conn, "steps", "2026-06-01", "2026-06-07")
    assert steps is not None and steps.model_dump(mode="json") == {
        **STEPS,
        "mean": 2500.0,
        "observed_days": 2,
        "total_steps": 5000.0,
        "zero_days": 1,
    }
    hrv = _average(conn, "hrv", "2026-06-01", "2026-06-07")
    assert hrv is not None and (hrv.mean, hrv.observed_days, hrv.measurement_count) == (50, 1, 1)
    rhr = _average(conn, "resting_hr", "2026-06-01", "2026-06-07")
    assert rhr is not None and (rhr.mean, rhr.observed_days, rhr.measurement_count) == (120, 1, 1)
    only_negative = _db([("hrv", "2026-06-02T08:00:00", "ms", -10.0)])
    assert _average(only_negative, "hrv", "2026-06-01", "2026-06-07") is None


def test_true_zeros_tiny_positives_and_missing_periods_stay_distinct() -> None:
    zeros = _db([("resting_hr", f"2026-06-0{day}T06:00:00", "bpm", 0.0) for day in (1, 2)])
    zero = _average(zeros, "resting_hr", "2026-06-01", "2026-06-07")
    assert zero is not None and (zero.mean, zero.measurement_count) == (0.0, 2)
    assert "· 0 bpm." in metric_average_narrative(zero.model_dump(mode="json"))
    tinies = _db([("hrv", f"2026-06-0{day}T06:00:00", "ms", 5e-324) for day in (1, 2)])
    tiny = _average(tinies, "hrv", "2026-06-01", "2026-06-07")
    assert tiny is not None and tiny.mean == 5e-324
    assert "· <1 ms." in metric_average_narrative(tiny.model_dump(mode="json"))
    tiny_steps = _db([("steps", "2026-06-01T08:00:00", "count", 0.004)] * 2)
    steps = _average(tiny_steps, "steps", "2026-06-01", "2026-06-02")
    assert steps is not None and steps.mean == 0.008 and steps.zero_days == 0
    shown = metric_average_narrative(steps.model_dump(mode="json"))
    assert "<1 step per day with usable readings" in shown
    assert _average(_db(FIXTURE), "steps", "2025-06-01", "2025-06-07") is None
    unusable = _db([("hrv", "2026-06-01T08:00:00", "furlongs", 50.0)])
    assert _average(unusable, "hrv", "2026-06-01", "2026-06-07") is None
    day = date(2026, 6, 1)
    with pytest.raises(ValueError, match="an average covers 2 to 366 days"):
        get_metric_average(_db([]), "hrv", day, day)
    # Registry and tool inputs name an average too, never a step total.
    one_day = {"metric_id": "hrv", "start_date": "2026-06-01", "end_date": "2026-06-01"}
    with pytest.raises(ValidationError, match="an average covers"):
        execute_metric_average(_db([]), {"metric_id": "hrv", "start": day, "end": day})
    with pytest.raises(ValidationError, match="an average covers"):
        dispatch_tool("get_metric_average", one_day, _db([]), "q")


# --- Tool, privacy and wording ------------------------------------------------------------


def test_tool_is_local_only_and_dated_empty_or_unreliable_periods_are_fallbacks() -> None:
    assert "get_metric_average" in TOOL_NAMES and "get_metric_average" not in REMOTE_TOOL_NAMES
    assert "get_metric_average" not in {s["function"]["name"] for s in TOOL_SCHEMAS}
    assert "get_metric_average" not in render_tool_catalog()
    for tool, template in (("get_metric_average", None), ("get_trend", "metric_average")):
        with pytest.raises(ValueError, match="remain local"):
            narration_projection("Average HRV?", tool, HRV, template_id=template)
    conn = _db([*FIXTURE, *OVERFLOW])
    found = dispatch_tool("get_metric_average", {"metric_id": "steps", **WEEK}, conn, "q")
    assert found == ("metric_average", STEPS)
    args = {"metric_id": "steps", "start_date": "2025-05-01", "end_date": "2025-05-31"}
    template_id, empty = dispatch_tool("get_metric_average", args, conn, "q")
    assert (template_id, empty["reason"], empty["text"]) == (
        "fallback",
        "no_matching_data",
        "No usable step readings to show for 1 May 2025 to 31 May 2025, so there is no "
        "average. Try another date range or check your import in Settings.",
    )
    args = {"metric_id": "steps", "start_date": "2026-04-01", "end_date": "2026-04-30"}
    template_id, refused = dispatch_tool("get_metric_average", args, conn, "q")
    assert (template_id, refused["reason"], refused["text"]) == (
        "fallback",
        "unavailable",
        "No average is shown for 1 Apr 2026 to 30 Apr 2026 because the usable step readings "
        "can't be averaged reliably. Try another date range.",
    )


@pytest.mark.parametrize(
    "args",
    [
        {"metric_id": "steps", "start_date": "2026-06-01"},
        {"metric_id": "steps", "start_date": "2026-06-01", "end_date": "2026-06-01"},
        {"metric_id": "steps", "start_date": "2025-06-01", "end_date": "2026-06-02"},
        {"metric_id": "steps", "start_date": "2026-06-07", "end_date": "2026-06-01"},
        {"metric_id": "steps", "start_date": "2026-06-01", "end_date": 20260607},
        {"metric_id": "active_energy", **WEEK},
        {"metric_id": "HRV", **WEEK},
        {"metric_id": True, **WEEK},
        {"metric_id": "hrv", **WEEK, "granularity": "day"},
        {"metric_id": "hrv", "start_date": "0001-01-01", "end_date": "0001-01-02"},
    ],
)
def test_tool_arguments_are_strict(args: dict[str, Any]) -> None:
    assert validate_strict_tool_args("get_metric_average", args) is None
    with pytest.raises(ValidationError):
        dispatch_tool("get_metric_average", args, duckdb.connect(":memory:"), "q")


def test_narratives_state_the_period_basis_coverage_and_method_once() -> None:
    assert metric_average_narrative(STEPS) == (
        "Average daily steps · 1 Jun 2026 to 7 Jun 2026 · 6,000 steps per day with usable "
        "readings. 30,000 steps over 5 of 7 days, including 1 day recorded as 0 steps. "
        "Days without usable step readings are excluded."
    )
    full = {**STEPS, "observed_days": 7, "mean": 30000.0 / 7, "zero_days": 0}
    assert metric_average_narrative(full).endswith(
        "· 4,286 steps per day with usable readings. 30,000 steps over all 7 days."
    )
    # Only the true zero-day count describes an all-zero period, never as "all" days.
    zeros = {**STEPS, "mean": 0.0, "total_steps": 0.0, "zero_days": 5}
    assert metric_average_narrative(zeros).endswith(
        "· 0 steps per day with usable readings. 5 of 7 days were recorded as 0 steps. "
        "Days without usable step readings are excluded."
    )
    one_zero = {**zeros, "observed_days": 1, "requested_days": 2, "zero_days": 1}
    assert metric_average_narrative({**one_zero, "end_date": "2026-06-02"}).endswith(
        "· 0 steps per day with usable readings. 1 of 2 days was recorded as 0 steps. "
        "Days without usable step readings are excluded."
    )
    assert metric_average_narrative(HRV) == (
        "Average HRV (SDNN) · 16 May 2026 to 14 Jun 2026 · 50 ms. "
        "4 readings on 2 of 30 days. Each reading counts equally."
    )
    one = {**HRV, "metric_id": "resting_hr", "observed_days": 1, "measurement_count": 1}
    assert metric_average_narrative(one) == (
        "Average resting heart rate · 16 May 2026 to 14 Jun 2026 · 50 bpm. "
        "1 reading on 1 of 30 days. Each reading counts equally."
    )
    assert NOTE not in metric_average_narrative(STEPS)


def test_plain_text_shows_one_answer_with_compact_dates_and_the_step_note_once() -> None:
    response = ChatResponse(
        template_id="metric_average",
        data=STEPS,
        narrative=metric_average_narrative(STEPS),
        metadata=ResponseMetadata(provenance="deterministic_local"),
    )
    question = "Average daily steps from 2026-06-01 to 2026-06-07"
    assert render_response(response, question=question).splitlines() == [
        f"You: {question}",
        "Average daily steps · 1\u20137 Jun 2026",
        "  Average              6,000 steps per day with usable readings",
        "  Total                30,000 steps",
        "  Days with readings   5 of 7 (1 recorded as 0 steps)",
        "Days without usable step readings are excluded.",
        NOTE,
    ]
    hrv = ChatResponse(template_id="metric_average", data=HRV, narrative="")
    assert render_response(hrv).splitlines() == [
        "Average HRV (SDNN) · 16 May \u2013 14 Jun 2026",
        "  Average    50 ms",
        "  Readings   4 on 2 of 30 days",
        "Each reading counts equally.",
    ]
    rhr = {**HRV, "metric_id": "resting_hr"}
    text = render_response(ChatResponse(template_id="metric_average", data=rhr, narrative="x"))
    assert text.splitlines()[:2] == ["x", "Average resting heart rate · 16 May \u2013 14 Jun 2026"]
    broken = ChatResponse.model_construct(
        template_id="metric_average", data={**STEPS, "zero_days": "1"}, narrative="Fallback."
    )
    assert render_response(broken) == "Fallback."


# --- Reuse and search ---------------------------------------------------------------------

_ACTIVE = DatasetVersion(
    "ds", "prefix", 1, "v2", "1", 1, "2026-03-09", "2026-06-10", {}, (), "now", "now", "active"
)


def test_averages_offer_no_edits_and_reuse_needs_the_same_metric_and_dates() -> None:
    answer = ChatResponse(template_id="metric_average", data=HRV, narrative="")
    args = {k: HRV[k] for k in ("metric_id", "start_date", "end_date")}
    plan = {"tool_name": "get_metric_average", "arguments": args}
    bind_answer_metadata(
        answer, active=_ACTIVE, turn_id="tr", plan=plan, profile=PROFILE, cacheable=False
    )
    assert answer.metadata.followup_suggestions == []
    same = plan_fingerprint("get_metric_average", args)
    assert same == plan_fingerprint("get_metric_average", {**args, "ignored": 1})
    for change in ({"metric_id": "resting_hr"}, {"start_date": "2026-05-17"}, {"end_date": "x"}):
        assert same != plan_fingerprint("get_metric_average", {**args, **change})


def test_cached_averages_revalidate_and_rebuild_the_local_sentence() -> None:
    args = {k: STEPS[k] for k in ("metric_id", "start_date", "end_date")}
    plan = {"tool_name": "get_metric_average", "arguments": args}
    stored = ChatResponse(
        template_id="metric_average",
        data=STEPS,
        narrative="Prose stored with another question.",
        metadata=ResponseMetadata(provenance="deterministic_local"),
    )
    raw = serialize_for_cache(stored)
    reused = reuse_for_plan(raw, plan, plan, None, provenance="semantic_cached")
    assert reused is not None and reused.data == STEPS
    assert reused.narrative == metric_average_narrative(STEPS)
    assert reused.metadata.provenance == "semantic_cached"
    other = {"tool_name": "get_metric_average", "arguments": {**args, "metric_id": "hrv"}}
    assert reuse_for_plan(raw, other, plan, None, provenance="cached") is None
    tampered = raw.replace('"zero_days":1', '"zero_days":5')
    assert tampered != raw
    assert reuse_for_plan(tampered, plan, plan, None, provenance="semantic_cached") is None


def test_saved_averages_are_searchable_by_their_shown_facts_only() -> None:
    raw = ChatResponse(
        template_id="metric_average", data=STEPS, narrative=metric_average_narrative(STEPS)
    ).model_dump_json()
    for needle in ("6000", "30000", "2026-06-07", "average daily steps", "recorded as 0"):
        assert _response_matches(raw, needle)
    for needle in ("observed_day_mean", "zero_days"):
        assert not _response_matches(raw, needle)
