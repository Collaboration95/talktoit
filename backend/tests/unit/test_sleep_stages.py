"""Sleep stages must be typed and overlap-safe."""

from __future__ import annotations

from collections.abc import Sequence
from datetime import date, datetime, timedelta

import duckdb
import pytest

from app.api.dashboard import get_sleep, get_sleep_stages
from app.db.schema import SQL_CREATE_TABLES

_SLEEP = "HKCategoryTypeIdentifierSleepAnalysis"
_DAY = date(2026, 6, 1)
_OVER_MAX = datetime(9999, 12, 31, 15, 59, 59, 999999) + timedelta.resolution
_SQL_INS = (
    "INSERT INTO records (id,type,source_name,start_date,end_date,text_value) VALUES (?,?,?,?,?,?)"
)
_SQL_INS_OMIT = "INSERT INTO records (id,type,source_name,start_date,end_date) VALUES (?,?,?,?,?)"


def _t(h: int, m: int = 0, s: int = 0, us: int = 0) -> datetime:
    return datetime(2026, 6, 1, h, m, s, us)


def _check(
    rows: Sequence[tuple[object, ...]],
    total: float,
    stages: dict[str, float],
    *,
    day: date = _DAY,
    state: str = "success",
    overlap: bool = False,
    nullable: bool = False,
) -> None:
    with duckdb.connect(":memory:", config={"threads": 1}) as conn:
        conn.execute(SQL_CREATE_TABLES.replace(" NOT NULL", "") if nullable else SQL_CREATE_TABLES)
        for i, row in enumerate(rows, 1):
            if len(row) == 2:
                conn.execute(_SQL_INS_OMIT, [i, _SLEEP, "Watch", *row])
                continue
            source = row[3] if len(row) > 3 else "Watch"
            kind = row[4] if len(row) > 4 else _SLEEP
            conn.execute(_SQL_INS, [i, kind, source, *row[:3]])
        resp = get_sleep_stages(start=day, end=day, conn=conn)
    assert (resp.total_asleep_hours, resp.stages_hours) == (total, stages)
    assert resp.stage_data_available is bool(stages)
    assert resp.resource is not None and resp.resource.state == state
    assert not overlap or "overlap" in resp.message.lower()


def test_sleep_interval_union_does_not_double_count_overlaps() -> None:
    _check(
        [(_t(22), _t(23), "AsleepCore"), (_t(22, 30), _t(22) + timedelta(hours=2), "AsleepCore")],
        2.0,
        {"core": 2.0},
        day=_DAY + timedelta(days=1),
    )


def test_sleep_stages_report_union_of_measured_asleep_intervals() -> None:
    """Stage observations retain a non-zero total without double-counting overlap."""
    conn = duckdb.connect(":memory:")
    conn.execute(SQL_CREATE_TABLES)
    conn.execute(
        """INSERT INTO records VALUES
        (1, 'HKCategoryTypeIdentifierSleepAnalysis', 'Watch', NULL, NULL, NULL,
         NULL, '2024-01-01 22:00:00', '2024-01-01 23:00:00', NULL,
         'HKCategoryValueSleepAnalysisAsleepCore'),
        (2, 'HKCategoryTypeIdentifierSleepAnalysis', 'Watch', NULL, NULL, NULL,
         NULL, '2024-01-01 23:00:00', '2024-01-02 01:00:00', NULL,
         'HKCategoryValueSleepAnalysisAsleepREM')"""
    )

    response = get_sleep_stages(
        start=datetime(2024, 1, 1).date(), end=datetime(2024, 1, 2).date(), conn=conn
    )

    assert response.total_asleep_hours == 3.0
    assert response.stages_hours == {"core": 1.0, "rem": 2.0}
    assert response.stage_data_available


def test_sleep_stages_hide_an_overlapping_stage_partition() -> None:
    """Conflicting source stage intervals never overstate total measured asleep time."""
    conn = duckdb.connect(":memory:")
    conn.execute(SQL_CREATE_TABLES)
    conn.execute(
        """INSERT INTO records VALUES
        (1, 'HKCategoryTypeIdentifierSleepAnalysis', 'Watch', NULL, NULL, NULL,
         NULL, '2024-01-01 22:00:00', '2024-01-02 00:00:00', NULL,
         'HKCategoryValueSleepAnalysisAsleepCore'),
        (2, 'HKCategoryTypeIdentifierSleepAnalysis', 'Watch', NULL, NULL, NULL,
         NULL, '2024-01-01 23:00:00', '2024-01-02 01:00:00', NULL,
         'HKCategoryValueSleepAnalysisAsleepREM')"""
    )

    response = get_sleep_stages(
        start=datetime(2024, 1, 1).date(), end=datetime(2024, 1, 2).date(), conn=conn
    )

    assert response.total_asleep_hours == 3.0
    assert response.stages_hours == {}
    assert not response.stage_data_available


def test_sleep_panels_use_the_same_source_policy() -> None:
    """AutoSleep duplicates are excluded consistently from both panels."""
    conn = duckdb.connect(":memory:")
    conn.execute(SQL_CREATE_TABLES)
    conn.execute(
        """INSERT INTO records VALUES
        (1, 'HKCategoryTypeIdentifierSleepAnalysis', 'Watch', NULL, NULL, NULL,
         NULL, '2024-01-01 22:00:00', '2024-01-02 01:00:00', NULL,
         'HKCategoryValueSleepAnalysisAsleepCore'),
        (2, 'HKCategoryTypeIdentifierSleepAnalysis', 'AutoSleep', NULL, NULL, NULL,
         NULL, '2024-01-01 22:00:00', '2024-01-02 03:00:00', NULL,
         'HKCategoryValueSleepAnalysisAsleep')"""
    )
    sleep = get_sleep(
        granularity="day",
        start=datetime(2024, 1, 1).date(),
        end=datetime(2024, 1, 2).date(),
        conn=conn,
    )
    stages = get_sleep_stages(
        start=datetime(2024, 1, 1).date(), end=datetime(2024, 1, 2).date(), conn=conn
    )
    assert stages.total_asleep_hours in [point.value for point in sleep.series]


def test_sleep_trend_includes_awake_and_in_bed_intervals_but_stages_do_not() -> None:
    """The legacy sleep trend is elapsed category coverage, not asleep-only time."""
    conn = duckdb.connect(":memory:")
    conn.execute(SQL_CREATE_TABLES)
    conn.execute(
        """INSERT INTO records VALUES
        (1, 'HKCategoryTypeIdentifierSleepAnalysis', 'Watch', NULL, NULL, NULL,
         NULL, '2024-01-01 13:30:00', '2024-01-01 16:00:00', NULL,
         'HKCategoryValueSleepAnalysisInBed'),
        (2, 'HKCategoryTypeIdentifierSleepAnalysis', 'Watch', NULL, NULL, NULL,
         NULL, '2024-01-01 14:00:00', '2024-01-01 15:00:00', NULL,
         'HKCategoryValueSleepAnalysisAsleepCore'),
        (3, 'HKCategoryTypeIdentifierSleepAnalysis', 'Watch', NULL, NULL, NULL,
         NULL, '2024-01-01 15:00:00', '2024-01-01 15:30:00', NULL,
         'HKCategoryValueSleepAnalysisAwake')"""
    )

    trend = get_sleep(
        granularity="day",
        start=datetime(2024, 1, 1).date(),
        end=datetime(2024, 1, 2).date(),
        conn=conn,
    )
    stages = get_sleep_stages(
        start=datetime(2024, 1, 1).date(), end=datetime(2024, 1, 2).date(), conn=conn
    )

    assert trend.series[0].value == 2.5
    assert stages.total_asleep_hours == 1.0
    assert stages.stages_hours == {"core": 1.0}


@pytest.mark.parametrize("prefix", ["HKCategoryValueSleepAnalysis", ""], ids=["full", "short"])
def test_sleep_stages_accept_exact_full_and_short_asleep_labels(prefix: str) -> None:
    names = ("Asleep", "AsleepUnspecified", "AsleepCore", "AsleepDeep", "AsleepREM")
    rows = [(_t(h), _t(h + 1), f"{prefix}{name}") for h, name in enumerate(names, 1)]
    _check(rows, 5.0, {"core": 1.0, "deep": 1.0, "rem": 1.0})


def test_sleep_stages_generic_zero_partial_and_nested_zero() -> None:
    _check((), 0.0, {}, state="empty")
    generic = [
        f"{p}{s}"
        for p in ("HKCategoryValueSleepAnalysis", "")
        for s in ("Asleep", "AsleepUnspecified")
    ]
    _check([(_t(h), _t(h + 1), lbl) for h, lbl in enumerate(generic, 1)], 4.0, {})
    _check([(_t(2), _t(2), "Asleep")], 0.0, {})
    _check([(_t(2), _t(2), "AsleepCore")], 0.0, {"core": 0.0})
    nested_zero = [(_t(1), _t(3), "AsleepCore"), (_t(2), _t(2), "AsleepDeep")]
    _check(nested_zero, 2.0, {"core": 2.0, "deep": 0.0})
    _check([(_t(1), _t(2, 30), "AsleepDeep")], 1.5, {"deep": 1.5})
    _check([(_t(1), _t(2), "Asleep"), (_t(2), _t(3), "AsleepCore")], 2.0, {"core": 1.0})


def test_same_stage_duplicates_nesting_and_gaps() -> None:
    same_stage = [
        (_t(1), _t(2), "AsleepCore"),
        (_t(1), _t(3), "AsleepCore"),
        (_t(1), _t(3), "AsleepCore"),
        (_t(1, 30), _t(2, 30), "AsleepCore"),
        (_t(2, 30), _t(3, 30), "AsleepCore"),
        (_t(3, 30), _t(4, 30), "AsleepDeep"),
        (_t(5), _t(6), "AsleepREM"),
    ]
    _check(same_stage, 4.5, {"core": 2.5, "deep": 1.0, "rem": 1.0})


def test_touching_stages_can_round_above_their_combined_time() -> None:
    touching_20s = [
        (_t(14, 0, 0), _t(14, 0, 20), "AsleepCore"),
        (_t(14, 0, 20), _t(14, 0, 40), "AsleepREM"),
    ]
    _check(touching_20s, 0.01, {"core": 0.01, "rem": 0.01})


def test_sleep_stages_preserve_exact_source_and_type_selection() -> None:
    sources = [
        (_t(1), _t(2), "AsleepCore", "autosleep"),
        (_t(2), _t(3), "AsleepDeep", "AutoSleep "),
        (_t(1), _t(4), "AsleepREM", "AutoSleep"),
        (_t(1), _t(4), "AsleepREM", "Watch", "HKCategoryTypeIdentifierMindfulSession"),
    ]
    _check(sources, 2.0, {"core": 1.0, "deep": 1.0})
    _check([(_t(1), _t(4), "AsleepCore", "AutoSleep")], 0.0, {}, state="empty")


def test_sleep_stages_reject_cross_stage_overlaps() -> None:
    coincident = [
        (_t(1), _t(9), "Asleep"),
        (_t(1), _t(3), "AsleepCore"),
        (_t(1), _t(1, us=1), "AsleepDeep"),
    ]
    _check(coincident, 8.0, {}, overlap=True)
    disjoint = [
        (_t(1), _t(9), "Asleep"),
        (_t(14), _t(16), "AsleepCore"),
        (_t(15), _t(17), "AsleepREM"),
    ]
    enveloping = [
        (_t(14), _t(22), "Asleep"),
        (_t(14), _t(16), "AsleepCore"),
        (_t(15), _t(17), "AsleepDeep"),
    ]
    micro = [(_t(14), _t(15, 0, 0, 1), "AsleepCore"), (_t(15), _t(16), "AsleepREM")]
    hidden = [
        (_t(1), _t(5), "AsleepCore"),
        (_t(2), _t(3), "AsleepCore"),
        (_t(4), _t(6), "AsleepREM"),
        (_t(6), _t(8), "Asleep"),
    ]
    for rows, total in ((disjoint, 11.0), (enveloping, 8.0), (micro, 2.0), (hidden, 7.0)):
        _check(rows, total, {}, overlap=True)


def test_sleep_stages_exclude_malformed_and_omitted_labels() -> None:
    junk = [
        "NotAsleep",
        "FakeAsleepREM",
        "AsleepXCore",
        "AsleepExtra",
        "AsleepCoreExtra",
        "xHKCategoryValueSleepAnalysisAsleepDeep",
        "HKCategoryValueSleepAnalysisAsleepFoo",
        " AsleepCore",
        "HKCategoryValueSleepAnalysisAsleepCore ",
        "InBed",
        "Awake",
        "",
        None,
    ]
    rows = [(_t(1, i * 2), _t(1, i * 2 + 1), lbl) for i, lbl in enumerate(junk)]
    _check([*rows, (_t(2), _t(3))], 0.0, {}, state="empty")
    mixed = [(_t(1), _t(2), "AsleepCore"), *rows, (_t(5), _t(6), None), (_t(6), _t(7))]
    _check(mixed, 1.0, {"core": 1.0})


def test_sleep_stages_exclude_null_fields_in_legacy_records() -> None:
    nulls = [
        (None, _t(2), "AsleepREM"),
        (_t(1), None, "AsleepDeep"),
        (_t(1), _t(2), "AsleepREM", None),
    ]
    _check(nulls, 0.0, {}, state="empty", nullable=True)
    _check([*nulls, (_t(1), _t(2), "AsleepCore")], 1.0, {"core": 1.0}, nullable=True)


@pytest.mark.parametrize(
    "bad_end",
    [_t(1, 59, 59, 999999), "-infinity", "infinity", _OVER_MAX, "10000-01-01 00:00:00"],
    ids=["reversed", "neg-infinity", "pos-infinity", "beyond-sgt-max", "year-10000"],
)
def test_sleep_stages_reject_malformed_ends(bad_end: object) -> None:
    _check([(_t(2), bad_end, "AsleepCore")], 0.0, {}, state="empty")
    _check([(_t(1), _t(2), "AsleepCore"), (_t(2), bad_end, "AsleepREM")], 1.0, {"core": 1.0})


def test_sleep_stages_singapore_bounds_and_utc_offset_history() -> None:
    sgt_rows = [
        ("2026-05-31 15:59:59.999999", _t(2), "AsleepDeep"),
        ("2026-05-31 16:00:00", "2026-05-31 17:00:00", "AsleepCore"),
        (_t(15), _t(23), "AsleepREM"),
        (_t(16), _t(20), "AsleepDeep"),
    ]
    _check(sgt_rows, 9.0, {"core": 1.0, "rem": 8.0})
    shift_1981 = [
        ("1981-12-30 16:29:59.999999", "1981-12-30 17:30:00", "AsleepDeep"),
        ("1981-12-31 15:00:00", "1981-12-31 18:00:00", "AsleepCore"),
        ("1981-12-31 16:00:00", "1981-12-31 19:00:00", "AsleepREM"),
    ]
    _check(shift_1981, 3.0, {"core": 3.0}, day=date(1981, 12, 31))
    row_1945 = [("1945-09-11 14:30:00", "1945-09-11 16:30:00", "AsleepREM")]
    _check(row_1945, 2.0, {"rem": 2.0}, day=date(1945, 9, 11))
