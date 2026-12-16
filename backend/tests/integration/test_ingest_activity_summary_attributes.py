"""ActivitySummary attribute contract, using synthetic exports only.

The export DTD (mirrored in ``fixtures/sample.xml``) marks the three ring goals
``#IMPLIED`` and every other summary attribute ``#REQUIRED``. An omitted goal is a
valid export and must not force a legacy fallback or become an invented ``0``; a
missing required value must still fail the canonical count check instead of being
imported. The legacy parser stores the same goal values as V2.
"""

from __future__ import annotations

from datetime import date, timedelta
from itertools import product
from pathlib import Path

import duckdb
import pytest

from app.ingest.compatibility import V2CompatibilityError
from app.ingest.coordinator import ingest_v2, split_boundaries
from app.ingest.parser import ingest as legacy_ingest

pytestmark = pytest.mark.ingest_contract
_SAMPLE = Path(__file__).resolve().parents[1] / "fixtures" / "sample.xml"

_ATTRIBUTES = {
    "dateComponents": "2026-03-01",
    "activeEnergyBurned": "512.5",
    "activeEnergyBurnedGoal": "600",
    "activeEnergyBurnedUnit": "Cal",
    "appleMoveTime": "41",
    "appleMoveTimeGoal": "30",
    "appleExerciseTime": "37",
    "appleExerciseTimeGoal": "30",
    "appleStandHours": "11",
    "appleStandHoursGoal": "12",
}
_GOALS = ("appleMoveTimeGoal", "appleExerciseTimeGoal", "appleStandHoursGoal")


@pytest.fixture(autouse=True)
def _isolate_shards(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    monkeypatch.setenv("TTI_INGEST_SHARDS", str(tmp_path / "shards"))


def _summary(
    date: str,
    *,
    drop: tuple[str, ...] = (),
    unit: str = "Cal",
    goals: str | None = None,
    reverse: bool = False,
    extra: str = "",
) -> str:
    values = {**_ATTRIBUTES, "dateComponents": date, "activeEnergyBurnedUnit": unit}
    if goals is not None:
        values.update(dict.fromkeys(_GOALS, goals))
    pairs = [(name, value) for name, value in values.items() if name not in drop]
    if reverse:
        pairs.reverse()
    return "<ActivitySummary " + " ".join(f'{n}="{v}"' for n, v in pairs) + f"{extra}/>"


def _export(tmp_path: Path, summaries: list[str], root_attributes: str = "") -> Path:
    path = tmp_path / "synthetic-activity-summary.xml"
    path.write_text(
        f'<?xml version="1.0" encoding="UTF-8"?>\n<HealthData{root_attributes}>\n'
        + "\n".join(summaries)
        + "\n</HealthData>\n",
        encoding="utf-8",
    )
    return path


def _ingest(export: Path, workers: int = 1) -> tuple[int, list[tuple[object, ...]]]:
    with duckdb.connect(":memory:") as conn:
        stats = ingest_v2(export, conn, n_workers=workers)
        rows = conn.execute("SELECT * FROM activity_summaries ORDER BY date_components").fetchall()
    return stats["activity_summaries"], rows


def _legacy_rows(export: Path) -> list[tuple[object, ...]]:
    with duckdb.connect(":memory:") as conn:
        legacy_ingest(str(export), conn)
        return conn.execute("SELECT * FROM activity_summaries ORDER BY date_components").fetchall()


def test_legacy_matches_v2_for_absent_and_malformed_goals(tmp_path: Path) -> None:
    export = _export(
        tmp_path,
        [
            _summary("2026-03-01"),
            _summary("2026-03-02", drop=("appleMoveTimeGoal",), unit="cal", reverse=True),
            _summary("2026-03-03", drop=_GOALS),
            _summary("2026-03-04", goals=""),
            _summary("2026-03-05", goals="0"),
            # Present but unreadable goals are unavailable (NULL), never a measured 0.
            _summary("2026-03-06", goals=" "),
            _summary("2026-03-07", goals="abc"),
            _summary("2026-03-08", goals="inf"),
            _summary("2026-03-09", goals="nan"),
        ],
    )

    _count, v2_rows = _ingest(export)
    legacy_rows = _legacy_rows(export)

    assert legacy_rows == v2_rows
    goals = {row[0]: (row[5], row[7], row[9]) for row in legacy_rows}
    assert goals == {
        "2026-03-01": (30.0, 30.0, 12),
        "2026-03-02": (None, 30.0, 12),
        "2026-03-03": (None, None, None),
        "2026-03-04": (None, None, None),
        "2026-03-05": (0.0, 0.0, 0),
        "2026-03-06": (None, None, None),
        "2026-03-07": (None, None, None),
        "2026-03-08": (None, None, None),
        "2026-03-09": (None, None, None),
    }
    assert legacy_rows[1][3] == "cal"


def test_legacy_matches_v2_on_the_sample_fixture() -> None:
    _count, v2_rows = _ingest(_SAMPLE)

    assert _legacy_rows(_SAMPLE) == v2_rows
    assert len(v2_rows) == 5


def test_omitted_or_empty_implied_goals_import_as_null_not_zero(tmp_path: Path) -> None:
    export = _export(
        tmp_path,
        [
            _summary("2026-03-01"),
            _summary("2026-03-02", drop=("appleMoveTimeGoal",), unit="cal", reverse=True),
            _summary("2026-03-03", drop=_GOALS),
            _summary("2026-03-04", goals=""),
            _summary("2026-03-05", goals="0"),
            # Names or values that only contain a goal name do not make it unreadable.
            _summary(
                "2026-03-06", drop=("appleMoveTimeGoal",), extra=' appleMoveTimeGoalUnit="min"'
            ),
            _summary(
                "2026-03-07", drop=("appleExerciseTimeGoal",), extra=' note="appleExerciseTimeGoal"'
            ),
        ],
    )

    count, rows = _ingest(export)

    assert count == len(rows) == 7
    assert rows == [
        ("2026-03-01", 512.5, 600.0, "Cal", 41.0, 30.0, 37.0, 30.0, 11, 12),
        ("2026-03-02", 512.5, 600.0, "cal", 41.0, None, 37.0, 30.0, 11, 12),
        ("2026-03-03", 512.5, 600.0, "Cal", 41.0, None, 37.0, None, 11, None),
        ("2026-03-04", 512.5, 600.0, "Cal", 41.0, None, 37.0, None, 11, None),
        ("2026-03-05", 512.5, 600.0, "Cal", 41.0, 0.0, 37.0, 0.0, 11, 0),
        ("2026-03-06", 512.5, 600.0, "Cal", 41.0, None, 37.0, 30.0, 11, 12),
        ("2026-03-07", 512.5, 600.0, "Cal", 41.0, 30.0, 37.0, None, 11, 12),
    ]


@pytest.mark.parametrize(
    ("summary", "root_attributes"),
    [
        pytest.param(_summary("2026-03-02", unit=""), "", id="empty-required-unit"),
        pytest.param(
            _summary("2026-03-02", drop=("activeEnergyBurnedUnit",)), "", id="omitted-unit"
        ),
        pytest.param(
            _summary("2026-03-02", drop=("appleMoveTime",)), "", id="omitted-required-reading"
        ),
        pytest.param(_summary("2026-03-02", drop=("dateComponents",)), "", id="omitted-date"),
        pytest.param(
            _summary("2026-03-02", drop=("appleMoveTimeGoal",), extra=' x:appleMoveTimeGoal="30"'),
            ' xmlns:x="urn:synthetic"',
            id="prefixed-goal",
        ),
    ],
)
def test_missing_required_or_unreadable_goal_still_fails_the_count_gate(
    tmp_path: Path, summary: str, root_attributes: str
) -> None:
    export = _export(tmp_path, [_summary("2026-03-01"), summary], root_attributes)

    with pytest.raises(V2CompatibilityError, match="activity_summaries count 1 did not match"):
        _ingest(export)


def test_single_quoted_goals_import_with_known_values_in_both_importers(tmp_path: Path) -> None:
    export = _export(
        tmp_path,
        [
            _summary("2026-03-01", drop=("appleMoveTimeGoal",), extra=" appleMoveTimeGoal='30'"),
            _summary(
                "2026-03-02",
                drop=_GOALS,
                extra=" appleMoveTimeGoal='0' appleExerciseTimeGoal='' appleStandHoursGoal='12'",
            ),
            _summary(
                "2026-03-03",
                drop=("appleMoveTimeGoal", "appleStandHoursGoal"),
                extra=" appleMoveTimeGoal='abc' appleStandHoursGoal='0'",
            ),
            _summary(
                "2026-03-04",
                drop=("appleMoveTimeGoal",),
                extra=" note='appleMoveTimeGoal=\"45\"'",
            ),
        ],
    )
    expected = [
        ("2026-03-01", 512.5, 600.0, "Cal", 41.0, 30.0, 37.0, 30.0, 11, 12),
        ("2026-03-02", 512.5, 600.0, "Cal", 41.0, 0.0, 37.0, None, 11, 12),
        ("2026-03-03", 512.5, 600.0, "Cal", 41.0, None, 37.0, 30.0, 11, 0),
        ("2026-03-04", 512.5, 600.0, "Cal", 41.0, None, 37.0, 30.0, 11, 12),
    ]

    for workers in (1, 3):
        count, v2_rows = _ingest(export, workers=workers)
        assert count == len(v2_rows) == 4
        assert v2_rows == expected
    assert _legacy_rows(export) == expected


def test_reported_four_row_export_keeps_valid_goal_row_and_rejects_bad_units(
    tmp_path: Path,
) -> None:
    export = _export(
        tmp_path,
        [
            _summary("2026-03-01"),
            _summary("2026-03-02", unit=""),
            _summary("2026-03-03", drop=("appleMoveTimeGoal",)),
            _summary("2026-03-04", drop=("activeEnergyBurnedUnit",)),
        ],
    )

    with pytest.raises(V2CompatibilityError, match="count 2 did not match parsed count 4"):
        _ingest(export)


def test_implied_goal_rows_match_across_one_and_two_workers(tmp_path: Path) -> None:
    summaries = [
        _summary(
            f"2026-04-{day:02d}",
            drop=(_GOALS[day % 3],) if day % 2 else (),
            unit="cal" if day % 4 == 0 else "Cal",
            reverse=day % 5 == 0,
        )
        for day in range(1, 25)
    ]
    export = _export(tmp_path, summaries)
    data = export.read_bytes()
    second_range = data[split_boundaries(data, 2)[1][0] :]
    assert second_range.count(b"<ActivitySummary") >= 8

    one_count, one = _ingest(export, workers=1)
    two_count, two = _ingest(export, workers=2)

    assert one_count == two_count == len(one) == 24
    assert two == one
    assert sum(None in row for row in one) == 12


# Stored column of each ring value, and the stored (DOUBLE, INTEGER) value of each text.
_VALUE_COLUMNS = {
    "activeEnergyBurned": 1,
    "activeEnergyBurnedGoal": 2,
    "appleMoveTime": 4,
    "appleMoveTimeGoal": 5,
    "appleExerciseTime": 6,
    "appleExerciseTimeGoal": 7,
    "appleStandHours": 8,
    "appleStandHoursGoal": 9,
}
_VALUE_CASES: dict[str, tuple[float | None, int | None]] = {
    "abc": (None, None),
    " ": (None, None),
    "nan": (None, None),
    "1e309": (None, None),
    "-5": (None, None),
    "1e-400": (None, None),
    "2147483648": (2147483648.0, None),
    "-0": (0.0, 0),
    "0.4": (0.4, None),
    "1.2e1": (12.0, 12),
}
_VALID_ROW = ("", 512.5, 600.0, "Cal", 41.0, 30.0, 37.0, 30.0, 11, 12)


def test_unreadable_values_are_null_in_their_own_field_across_workers_and_legacy(
    tmp_path: Path,
) -> None:
    """One bad ring value never becomes 0, aborts the import or disturbs its row's peers."""
    summaries: list[str] = []
    expected: list[tuple[object, ...]] = []
    for n, (field, (raw, stored)) in enumerate(product(_VALUE_COLUMNS, _VALUE_CASES.items())):
        day = (date(2026, 5, 1) + timedelta(days=n)).isoformat()
        row = [day, *_VALID_ROW[1:]]
        row[_VALUE_COLUMNS[field]] = stored[1] if "Stand" in field else stored[0]
        expected.append(tuple(row))
        unrelated = ' note="NaN" appleMoveTimeGoalUnit="-1"' if n % 3 == 0 else ""
        summaries.append(
            _summary(day, drop=(field,), extra=f' {field}="{raw}"{unrelated}', reverse=n % 2 == 1)
        )
    export = _export(tmp_path, summaries)
    data = export.read_bytes()
    assert data[split_boundaries(data, 2)[1][0] :].count(b"<ActivitySummary") >= 20

    for workers in (1, 2):
        count, rows = _ingest(export, workers=workers)
        assert count == len(rows) == len(expected) == 80
        assert rows == expected
    assert _legacy_rows(export) == expected


def test_legacy_stores_an_omitted_required_reading_as_null_not_zero(tmp_path: Path) -> None:
    export = _export(
        tmp_path,
        [_summary("2026-03-01"), _summary("2026-03-02", drop=("appleMoveTime", "appleStandHours"))],
    )

    with pytest.raises(V2CompatibilityError, match="activity_summaries count 1 did not match"):
        _ingest(export)
    assert _legacy_rows(export) == [
        ("2026-03-01", 512.5, 600.0, "Cal", 41.0, 30.0, 37.0, 30.0, 11, 12),
        ("2026-03-02", 512.5, 600.0, "Cal", None, 30.0, 37.0, 30.0, None, 12),
    ]
