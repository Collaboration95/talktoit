"""Bounded sleep vocabulary and whole-request date consumption regressions."""

from datetime import date

import pytest

from app.db.data_profile import DataProfile
from app.llm.local_planner import is_sleep_question, plan_local_question
from app.llm.provider_projection import narration_projection, planning_projection

_SLEEP_PROFILE = DataProfile(date(2026, 6, 1), date(2026, 7, 1), (), ("Sleep",))

ALIASES = (
    "NREM",
    "non-REM",
    "non REM",
    "nonREM",
    "non-rapid-eye-movement",
    "non rapid eye movement",
    "nonrapid eye movement",
    "nonrapid-eye-movement",
    "rapid eye movement",
    "rapid-eye-movement",
    "REM",
    "stages",
    "categories",
    "asleep",
    "awake",
    "in-bed",
    "deep",
    "core",
    "light",
)


def _expect_fallback(question: str, reason: str, profile: DataProfile = _SLEEP_PROFILE):
    """Prove the local plan is a fallback for ``reason`` before reading its arguments."""
    plan = plan_local_question(question, profile)
    assert plan is not None and plan["tool_name"] == "get_fallback_answer"
    assert plan["arguments"]["reason"] == reason
    return plan["arguments"]


@pytest.mark.parametrize("alias", ALIASES)
@pytest.mark.parametrize("sleep", ["", " sleep"])
def test_known_stage_aliases_share_local_and_projection_boundary(alias, sleep):
    question = f"How much {alias}{sleep} did I get from 2026-06-01 to 2026-06-07"
    profile = DataProfile(first_date=None, latest_date=None, workout_types=(), metrics=())
    assert is_sleep_question(question)
    text = _expect_fallback(question, "unsupported", profile)["text"]
    assert "coverage" in text
    assert "Show daily sleep last week" in text
    with pytest.raises(ValueError, match="remain local"):
        planning_projection(question, "synthetic metadata")
    with pytest.raises(ValueError, match="remain local"):
        narration_projection(question, "get_trend", {"metric_label": "Steps", "series": []})


@pytest.mark.parametrize(
    "fragment",
    [
        "1 June 2026",
        "1\u20137 June 2026",
        "1-7 June 2026",
        "on the 1st of June 2026",
        "1st June 2026",
        "Monday June 2026",
        "on Monday in June 2026",
        "only 1 June 2026",
        "on 2026-06-01 in June 2026",
        "1 from 2026-06-01 to 2026-06-07",
        "Monday last week",
        "7 this month",
        "2025 during June 2026",
        "on June 2026",
        "in June 2026 on Monday",
        "on June 9",
        "on 9 June",
        "on 2026-02-29",
        "on 0001-01-01",
        "on 31 December 9999",
        "on a day in June 2026",
        "on 9 June 2026 morning",
    ],
)
def test_date_fragments_are_never_discarded(fragment):
    _expect_fallback(f"Show daily sleep {fragment}", "clarification_needed")


@pytest.mark.parametrize(
    ("question", "day", "granularity"),
    [
        ("Show daily sleep on 1 June 2026", "2026-06-01", "day"),
        ("Show sleep on 2026-06-01", "2026-06-01", "day"),
        ("Show my daily sleep coverage on 9 June 2026", "2026-06-09", "day"),
        ("Show weekly sleep on 9 June 2026", "2026-06-09", "week"),
        ("Show sleep on 29 February 2024", "2024-02-29", "day"),
    ],
)
def test_single_day_sleep_plans_locally(question, day, granularity):
    assert is_sleep_question(question)
    assert plan_local_question(question, _SLEEP_PROFILE) == {
        "tool_name": "get_sleep_trend",
        "arguments": {"start_date": day, "end_date": day, "granularity": granularity},
    }
    with pytest.raises(ValueError, match="remain local"):
        planning_projection(question, "synthetic metadata")


@pytest.mark.parametrize(
    "question",
    [
        "How much REM sleep did I get on 9 June 2026?",
        "Why did I sleep badly on 9 June 2026?",
        "Diagnose my insomnia on 2026-06-09",
        "Compare my sleep on 9 June 2026 vs 8 June 2026",
    ],
)
def test_single_day_unsupported_sleep_stays_local(question):
    assert is_sleep_question(question)
    assert "coverage" in _expect_fallback(question, "unsupported")["text"]
    with pytest.raises(ValueError, match="remain local"):
        planning_projection(question, "synthetic metadata")


@pytest.mark.parametrize(
    "question",
    [
        "Show my last run",
        "Compare steps from 2026-06-01 to 2026-06-07 vs 2026-05-25 to 2026-05-31",
        "Summarize my training",
        "Remember my longest workout",
        "Show my light run last week",
    ],
)
def test_other_questions_still_allow_provider_projections(question):
    assert not is_sleep_question(question)
    assert planning_projection(question, "synthetic metadata")["question"] == question
    assert (
        narration_projection(question, "get_trend", {"metric_label": "Steps"})["question"]
        == question
    )
