"""Tests for local dataset metadata and friendly workout aliases."""

from __future__ import annotations

from pathlib import Path

import duckdb
import pytest

from app.db.data_profile import display_activity_type, get_data_profile, resolve_activity_type
from app.ingest.parser import ingest

FIXTURE = Path(__file__).resolve().parent.parent / "fixtures" / "sample.xml"


def test_profile_uses_the_latest_local_day_and_only_metadata() -> None:
    conn = duckdb.connect(":memory:")
    ingest(str(FIXTURE), conn)

    profile = get_data_profile(conn)

    assert profile.latest_date is not None
    assert profile.latest_date.isoformat() == "2026-06-10"
    assert "Running" in profile.workout_types
    assert "2026-06-10" in profile.planner_summary()
    conn.close()


def test_activity_aliases_resolve_to_the_stored_apple_health_identifier() -> None:
    conn = duckdb.connect(":memory:")
    ingest(str(FIXTURE), conn)

    assert resolve_activity_type(conn, "run") == "Running"
    assert resolve_activity_type(conn, "gym") == "TraditionalStrengthTraining"
    conn.close()


_HK = "HKWorkoutActivityType"
_FUNCTIONAL, _TRADITIONAL = "FunctionalStrengthTraining", "TraditionalStrengthTraining"
_LOOKALIKES = ("Kickboxing", "TableTennis", "StairClimbing", "CardioDance", "SocialDance")


def _workouts(*stored: str) -> duckdb.DuckDBPyConnection:
    conn = duckdb.connect(":memory:")
    conn.execute("CREATE TABLE workouts (activity_type VARCHAR)")
    for name in stored:
        conn.execute("INSERT INTO workouts VALUES (?)", [name])
    return conn


@pytest.mark.parametrize(
    ("stored", "requested", "expected"),
    [
        # Spaced, cased and HK-prefixed labels and aliases name one whole activity.
        ((f"{_HK}Cycling", f"{_HK}HandCycling", f"{_HK}HandCycling"), "cycling", f"{_HK}Cycling"),
        ((f"{_HK}Cycling", f"{_HK}HandCycling"), "Hand Cycling", f"{_HK}HandCycling"),
        ((f"{_HK}HandCycling",), f"{_HK}HandCycling", f"{_HK}HandCycling"),
        (("Running",), " running ", "Running"),
        (("CardioDance", "MixedCardio"), "Mixed Cardio", "MixedCardio"),
        ((_FUNCTIONAL,), "Functional Strength Training", _FUNCTIONAL),
        # Broad strength terms keep the documented Traditional mapping, never Functional.
        ((_FUNCTIONAL, _FUNCTIONAL, _TRADITIONAL), "gym", _TRADITIONAL),
        ((_FUNCTIONAL, _FUNCTIONAL, _TRADITIONAL), "Strength Training", _TRADITIONAL),
        # A missing activity stays as requested, so exact filters find no workouts.
        ((f"{_HK}HandCycling", "Running"), "Cycling", "Cycling"),
        ((f"{_HK}HandCycling",), "bike", "bike"),
        ((f"{_HK}HandCycling",), f"{_HK}Cycling", f"{_HK}Cycling"),
        ((_FUNCTIONAL,), "strength", "strength"),
        ((_FUNCTIONAL,), _TRADITIONAL, _TRADITIONAL),
        (_LOOKALIKES, "Boxing", "Boxing"),
        (_LOOKALIKES, "Tennis", "Tennis"),
        (_LOOKALIKES, "Climbing", "Climbing"),
        (_LOOKALIKES, "Dance", "Dance"),
        (_LOOKALIKES, "cardio", "cardio"),
        (_LOOKALIKES, "r", "r"),
        (("Running", "Running", "Cycling"), "!!!", "!!!"),
        ((), "Running", "Running"),
    ],
)
def test_activity_resolution_matches_whole_activity_names_only(
    stored: tuple[str, ...], requested: str, expected: str
) -> None:
    conn = _workouts(*stored)

    assert resolve_activity_type(conn, requested) == expected
    conn.close()


def test_every_stored_activity_label_resolves_back_to_itself() -> None:
    stored = (f"{_HK}HandCycling", f"{_HK}Cycling", _FUNCTIONAL, *_LOOKALIKES)
    conn = _workouts(*stored)

    for name in stored:
        assert resolve_activity_type(conn, name, strict=True) == name
        assert resolve_activity_type(conn, display_activity_type(name), strict=True) == name
    with pytest.raises(ValueError, match="activity name"):
        resolve_activity_type(conn, "!!!", strict=True)
    conn.close()
