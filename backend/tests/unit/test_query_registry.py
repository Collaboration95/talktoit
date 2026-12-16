"""Every shared analytics query needs complete contract declarations."""

from __future__ import annotations

import duckdb
import pytest
from pydantic import ValidationError

from app.analytics.registry import (
    QUERY_REGISTRY,
    MetricTrendInput,
    execute_activity_summary,
    execute_comparison,
    execute_period_summary,
    get_query_definition,
    validate_query_catalogue,
)
from app.db.queries import get_global_capabilities
from app.db.schema import SQL_CREATE_TABLES


def test_registry_entries_declare_version_timezone_units_and_dependencies() -> None:
    assert QUERY_REGISTRY
    for definition in QUERY_REGISTRY.values():
        assert definition.version.startswith("v")
        assert definition.timezone == "Asia/Singapore"
        assert definition.unit
        assert definition.dependencies
        assert definition.empty_state
        assert definition.success_state
        assert definition.error_state
        assert definition.input_fields
        assert definition.metric_ids
        assert definition.source_policy
        assert definition.overlap_policy


def test_unknown_registry_query_is_rejected() -> None:
    with pytest.raises(ValueError, match="Unsupported analytics query"):
        get_query_definition("arbitrary_sql")


def test_registry_catalogue_rejects_no_undeclared_metrics() -> None:
    validate_query_catalogue()


def test_every_registry_entry_has_a_validated_input_contract() -> None:
    for definition in QUERY_REGISTRY.values():
        with pytest.raises(ValidationError):
            definition.input_model.model_validate([])


def test_unknown_metric_id_is_rejected_before_query_execution() -> None:
    with pytest.raises(ValidationError, match="Unsupported metric"):
        MetricTrendInput.model_validate(
            {
                "metric_id": "HKQuantityTypeIdentifierTypo",
                "start": "2024-01-01",
                "end": "2024-01-02",
                "granularity": "day",
            }
        )


def test_trend_rejects_metrics_the_registry_does_not_declare() -> None:
    """Multi-type and non-numeric catalog metrics are refused, not mislabelled."""
    for metric_id in ("distance", "sleep", "activity_rings", "workouts"):
        with pytest.raises(ValidationError, match="Unsupported metric"):
            MetricTrendInput.model_validate(
                {
                    "metric_id": metric_id,
                    "start": "2024-01-01",
                    "end": "2024-01-02",
                    "granularity": "day",
                }
            )


def test_catalog_metric_alias_maps_to_apple_record_type() -> None:
    conn = duckdb.connect(":memory:")
    conn.execute(SQL_CREATE_TABLES)
    conn.execute(
        """INSERT INTO records (id, type, source_name, start_date, end_date, value)
        VALUES (1, 'HKQuantityTypeIdentifierStepCount', 'Watch',
                TIMESTAMP '2024-01-01 00:00:00', TIMESTAMP '2024-01-01 01:00:00', 42)"""
    )
    from app.analytics.registry import execute_metric_trend

    result = execute_metric_trend(
        conn,
        {"metric_id": "steps", "start": "2024-01-01", "end": "2024-01-01", "granularity": "day"},
    )
    assert result.series[0].value == 42


def test_activity_summary_executor_validates_absolute_scope_and_returns_facts() -> None:
    """The dashboard adapter uses the registry's validated ring-summary facts."""
    conn = duckdb.connect(":memory:")
    conn.execute(SQL_CREATE_TABLES)
    conn.execute(
        """INSERT INTO activity_summaries VALUES
        ('2024-01-02', 100.0, 200.0, 'kJ', NULL, NULL, 30.0, 60.0, 8, 12)"""
    )

    assert execute_activity_summary(conn, {"start": "2024-01-01", "end": "2024-01-03"}) == [
        ("2024-01-02", 100.0, 200.0, 30.0, 60.0, 8, 12)
    ]
    with pytest.raises(ValueError, match="absolute start and end"):
        execute_activity_summary(conn, {})


_VALID_DAY_KEYS = ("9999-12-31", "2026-08-05", "2026-08-01", "2024-02-29", "0001-01-01")
_INVALID_DAY_KEYS = (
    *("2026-08-05T20:00:00", "2026-08-03x", "2026-08-02T00:00:00", "2026-08-01 ", "2026-08-00"),
    *(" 2026-08-04", "2026-08-04\n", "2026-02-29", "2026-04-31", "2026-13-01", "0000-01-01"),
    *("2026-8-4", "+2026-08-04", "-001-01-01", "12026-08-04", "2026/08/04", "20260804", ""),
    *("2026-08-04 00:00:00", "2026-08-04Z", "2026-08-04+08:00", "abc"),
    "\uff12\uff10\uff12\uff16-08-04",  # full-width digits
)


def test_activity_summary_reads_only_exact_calendar_day_keys() -> None:
    """Rows keep their stored keys; only real ASCII YYYY-MM-DD days are read as ring days."""
    conn = duckdb.connect(":memory:")
    conn.execute(SQL_CREATE_TABLES)
    conn.executemany(
        "INSERT INTO activity_summaries VALUES (?, 0, NULL, 'kJ', NULL, NULL, 0, NULL, 0, NULL)",
        [[key] for key in (*_VALID_DAY_KEYS, *_INVALID_DAY_KEYS)],
    )

    def days(start: str, end: str) -> list[str]:
        return [row[0] for row in execute_activity_summary(conn, {"start": start, "end": end})]

    assert days("0001-01-01", "9999-12-31") == list(_VALID_DAY_KEYS)
    assert days("2026-07-30", "2026-08-05") == ["2026-08-05", "2026-08-01"]
    assert days("2026-08-02", "2026-08-04") == []
    assert execute_activity_summary(conn, {"start": "2026-08-01", "end": "2026-08-01"}) == [
        ("2026-08-01", 0.0, None, 0.0, None, 0, None)
    ]
    facts = get_global_capabilities(conn, text_values_available=True)
    stored = len(_VALID_DAY_KEYS) + len(_INVALID_DAY_KEYS)
    assert facts.counts == {"workouts": 0, "activity_summaries": stored}
    assert facts.usable_counts == {"workouts": 0, "activity_summaries": len(_VALID_DAY_KEYS)}


@pytest.mark.parametrize(
    ("raw_energy", "raw_goal", "unit", "expected_energy", "expected_goal"),
    [
        (500.0, 600.0, "Cal", 2092.0, 2510.4),
        (500.0, 600.0, "kcal", 2092.0, 2510.4),
        (2100.0, 2500.0, "kJ", 2100.0, 2500.0),
        (4184.0, 8368.0, "J", 4.184, 8.368),
        (100.0, 2000.0, "cal", 0.4184, 8.368),
        (1000.0, 2000.0, "CAL", 4.184, 8.368),
        (-0.0, 0.0, "kJ", 0.0, 0.0),
        (500.0, 600.0, None, None, None),
        (0.0, 0.0, "", None, None),
        (0.0, 500.0, "BTU", None, None),
        (4184.0, 8368.0, "j", None, None),
        (500.0, 600.0, " Cal ", None, None),
        (500.0, None, "kcal", 2092.0, None),
        (None, 600.0, "kcal", None, 2510.4),
        (-1e-322, 600.0, "cal", None, 2.5104),
        (500.0, -600.0, "kcal", 2092.0, None),
        (float("nan"), 600.0, "kcal", None, 2510.4),
        (500.0, float("inf"), "kcal", 2092.0, None),
        (1e308, 600.0, "kcal", None, 2510.4),
        (500.0, 1e308, "kcal", 2092.0, None),
    ],
)
def test_activity_summary_normalizes_energy_units_and_guards_invalid_values(
    raw_energy: float | None,
    raw_goal: float | None,
    unit: str | None,
    expected_energy: float | None,
    expected_goal: float | None,
) -> None:
    """Energy and goal convert independently to kJ; invalid/unsupported readings become None."""
    conn = duckdb.connect(":memory:")
    conn.execute(SQL_CREATE_TABLES)
    conn.execute(
        "INSERT INTO activity_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        ["2024-01-02", raw_energy, raw_goal, unit, 45.0, 60.0, 25.0, 30.0, 10, 12],
    )

    rows = execute_activity_summary(conn, {"start": "2024-01-02", "end": "2024-01-02"})
    assert len(rows) == 1
    day, energy_kj, energy_goal_kj, ex, ex_goal, stand, stand_goal = rows[0]
    assert day == "2024-01-02"
    assert energy_kj == (None if expected_energy is None else pytest.approx(expected_energy))
    assert energy_goal_kj == (None if expected_goal is None else pytest.approx(expected_goal))
    if expected_energy == 0.0:
        assert energy_kj == 0.0 and str(energy_kj) == "0.0"
    assert (ex, ex_goal, stand, stand_goal) == (25.0, 30.0, 10, 12)


@pytest.mark.parametrize(
    ("raw_ex", "raw_ex_goal", "raw_stand", "raw_stand_goal", "expected"),
    [
        (25.0, float("nan"), 10, 12, (25.0, None, 10, 12)),
        (25.0, float("inf"), 10, 12, (25.0, None, 10, 12)),
        (25.0, float("-inf"), 10, 12, (25.0, None, 10, 12)),
        (float("1e309"), 30.0, 10, 12, (None, 30.0, 10, 12)),
        (-1e-322, -30.0, -1, -12, (None, None, None, None)),
        (-0.0, -0.0, 0, 0, (0.0, 0.0, 0, 0)),
        (0.0, None, 0, None, (0.0, None, 0, None)),
    ],
)
def test_activity_summary_guards_malformed_non_energy_readings_independently(
    raw_ex: float | None,
    raw_ex_goal: float | None,
    raw_stand: int | None,
    raw_stand_goal: int | None,
    expected: tuple[float | None, float | None, int | None, int | None],
) -> None:
    """Malformed exercise/stand fields become None without hiding valid peers."""
    conn = duckdb.connect(":memory:")
    conn.execute(SQL_CREATE_TABLES)
    conn.execute(
        "INSERT INTO activity_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [
            "2024-01-02",
            500.0,
            600.0,
            "Cal",
            45.0,
            60.0,
            raw_ex,
            raw_ex_goal,
            raw_stand,
            raw_stand_goal,
        ],
    )

    rows = execute_activity_summary(conn, {"start": "2024-01-02", "end": "2024-01-02"})
    assert len(rows) == 1
    day, energy_kj, energy_goal_kj, ex, ex_goal, stand, stand_goal = rows[0]
    assert day == "2024-01-02"
    assert energy_kj == pytest.approx(2092.0)
    assert energy_goal_kj == pytest.approx(2510.4)
    assert (ex, ex_goal, stand, stand_goal) == expected
    if expected[0] == 0.0:
        assert str(ex) == "0.0"
    if expected[1] == 0.0:
        assert str(ex_goal) == "0.0"


def test_activity_ring_day_model_sanitizes_malformed_values_for_strict_json() -> None:
    """ActivityRingDay guarantees finite non-negative readings even outside SQL execution."""
    import json

    from app.models.dashboard import ActivityRingDay

    day = ActivityRingDay(
        date="2024-01-02",
        energy_kj=float("nan"),
        energy_goal_kj=-0.0,
        exercise_min=-5.0,
        exercise_goal_min=float("inf"),
        stand_hours=-1,
        stand_goal_hours=0,
    )
    assert day.energy_kj is None
    assert day.energy_goal_kj == 0.0 and str(day.energy_goal_kj) == "0.0"
    assert day.exercise_min is None
    assert day.exercise_goal_min is None
    assert day.stand_hours is None
    assert day.stand_goal_hours == 0
    encoded = json.dumps(day.model_dump(), allow_nan=False)
    assert "-0.0" not in encoded


def test_period_summary_executor_validates_and_returns_template_facts() -> None:
    conn = duckdb.connect(":memory:")
    conn.execute(SQL_CREATE_TABLES)
    result = execute_period_summary(
        conn, {"start": "2024-01-01", "end": "2024-01-07", "title": "Week"}
    )
    assert result.title == "Week"
    with pytest.raises(ValidationError):
        execute_period_summary(conn, {"start": "not-a-date", "end": "2024-01-07"})


def test_comparison_executor_validates_two_periods_and_returns_template_facts() -> None:
    conn = duckdb.connect(":memory:")
    conn.execute(SQL_CREATE_TABLES)
    result = execute_comparison(
        conn,
        {
            "this_start": "2024-01-08",
            "this_end": "2024-01-14",
            "last_start": "2024-01-01",
            "last_end": "2024-01-07",
            "this_label": "This week",
            "last_label": "Last week",
        },
    )
    assert result.this_period_label == "This week"
    with pytest.raises(ValidationError):
        execute_comparison(conn, {"this_start": "2024-01-08"})
