"""Synthetic in-memory integration tests for relative calendar-pair metric comparisons."""

from datetime import date, datetime

import duckdb
import pytest

from app.db.data_profile import DataProfile, get_data_profile
from app.db.schema import SQL_CREATE_TABLES
from app.llm.local_planner import plan_local_question
from app.llm.tools import dispatch_tool
from app.models.templates import ComparisonData, ComparisonMetric
from tests.bench import bench_numeric_timezones as numeric

_BOUNDS = ("this_start", "this_end", "last_start", "last_end")


@pytest.fixture
def db():
    with duckdb.connect(":memory:", config={"threads": 1}) as conn:
        conn.execute(SQL_CREATE_TABLES)
        yield conn


def _run(conn: duckdb.DuckDBPyConnection, question: str, profile: DataProfile):
    plan = plan_local_question(question, profile)
    assert plan is not None and plan["tool_name"] == "get_comparison"
    template, payload = dispatch_tool(plan["tool_name"], plan["arguments"], conn, question)
    assert template == "comparison"
    return plan["arguments"], ComparisonData.model_validate(payload)


def _summary(row: ComparisonMetric):
    first = (row.this_value, row.this_observed_days, row.this_requested_days)
    second = (row.last_value, row.last_observed_days, row.last_requested_days)
    return row.value_basis, first, second, row.delta, row.direction


def _assert_reverse_parity(fwd: ComparisonData, rev: ComparisonData) -> None:
    assert rev.this_period_label == fwd.last_period_label
    assert rev.last_period_label == fwd.this_period_label
    flip = {"up": "down", "down": "up", "flat": "flat"}
    for original, reverse in zip(fwd.metrics, rev.metrics, strict=True):
        assert (reverse.label, reverse.unit) == (original.label, original.unit)
        assert reverse.direction_tone == original.direction_tone == "neutral"
        basis, first, second, delta, direction = _summary(original)
        change = None if delta is None else pytest.approx(-delta)
        assert _summary(reverse) == (basis, second, first, change, flip[direction])


def test_measured_arithmetic_holes_zero_null_side_and_reverse_parity(db) -> None:
    steps = [(8, 0, 0), (15, 0, 1000), (15, 10, 3000), (16, 0, 0), (17, 0, None)]
    rhr = [(10, 0, 50), (10, 10, 70), (15, 0, 60), (15, 10, 60), (15, 20, 60), (17, 0, 80)]
    hrv = [(12, 0, None), (17, 0, 42.5)]
    specs = ((numeric.STEPS, steps), (numeric.RESTING_HR, rhr), (numeric.HRV, hrv))
    rows = [
        (metric, datetime(2026, 6, day, 0, minute), value)
        for metric, samples in specs
        for day, minute, value in samples
    ]
    numeric.insert_rows(db, rows)
    profile = get_data_profile(db)
    assert profile.latest_date == date(2026, 6, 17)

    head = "Compare steps, resting heart rate, and HRV"
    _, fwd = _run(db, f"{head} this week vs last week", profile)
    _, rev = _run(db, f"{head} last week with this week", profile)
    # Steps average two daily sums (4,000 and 0). Resting HR averages four readings.
    assert [_summary(m) for m in fwd.metrics] == [
        ("observed_day_mean", (2000, 2, 3), (0, 1, 7), 2000, "up"),
        ("observation_mean", (65, 2, 3), (60, 1, 7), 5, "up"),
        ("observation_mean", (42.5, 1, 3), (None, 0, 7), None, "flat"),
    ]
    _assert_reverse_parity(fwd, rev)


def test_singapore_midnight_week_and_leap_month_rollover(db) -> None:
    # At 16:00 UTC a new Singapore day begins. The last step anchors both metrics.
    rows = [
        (numeric.STEPS, datetime(2024, 2, 25, 15, 59, 59), 9999),
        (numeric.STEPS, datetime(2024, 2, 25, 16), 3000),
        (numeric.STEPS, datetime(2024, 3, 3, 15, 59, 59), 5000),
        (numeric.STEPS, datetime(2024, 3, 3, 16), 6000),
        (numeric.RESTING_HR, datetime(2024, 1, 31, 15, 59, 59), 99),
        (numeric.RESTING_HR, datetime(2024, 1, 31, 16), 54),
        (numeric.RESTING_HR, datetime(2024, 2, 29, 15, 59, 59), 58),
        (numeric.RESTING_HR, datetime(2024, 2, 29, 16), 52),
    ]
    numeric.insert_rows(db, rows)
    profile = get_data_profile(db)
    assert profile.latest_date == date(2024, 3, 4)

    def _check(label: str, unit: str, bounds: str, expected: tuple[object, ...]) -> None:
        args, fwd = _run(db, f"Compare {label} this {unit} vs last {unit}", profile)
        assert [args[k] for k in _BOUNDS] == bounds.split()
        assert [_summary(m) for m in fwd.metrics] == [expected]
        _, rev = _run(db, f"Compare {label} last {unit} with this {unit}", profile)
        _assert_reverse_parity(fwd, rev)

    weekly = ("observed_day_mean", (6000, 1, 1), (4000, 2, 7), 2000, "up")
    monthly = ("observation_mean", (52, 1, 4), (56, 2, 29), -4, "down")
    _check("steps", "week", "2024-03-04 2024-03-04 2024-02-26 2024-03-03", weekly)
    _check("resting heart rate", "month", "2024-03-01 2024-03-04 2024-02-01 2024-02-29", monthly)
