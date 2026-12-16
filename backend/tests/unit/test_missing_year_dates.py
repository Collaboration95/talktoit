"""A named month or day without a year asks for the year and never assumes one."""

from __future__ import annotations

from datetime import date

import pytest

from app.db.data_profile import DataProfile
from app.llm.local_planner import plan_local_question

_MONTH = "Include the year with the month, for example, May 2026."
_DAY = "Include the year with the day and month, for example, May 19, 2026."


def _profile(
    first: date | None = date(2026, 3, 9), latest: date | None = date(2026, 6, 10)
) -> DataProfile:
    return DataProfile(first, latest, ("Running", "Cycling"), ("Steps",))


def _text(question: str, profile: DataProfile | None = None) -> str:
    plan = plan_local_question(question, profile or _profile())
    assert plan is not None and plan["tool_name"] == "get_fallback_answer"
    assert plan["arguments"]["reason"] == "clarification_needed"
    return plan["arguments"]["text"]


@pytest.mark.parametrize(
    ("question", "retry", "text"),
    [
        ("Show my daily steps in May", "Show my daily steps in May 2026", _MONTH),
        ("Show my daily sleep coverage in May", "Show my daily sleep in May 2026", _MONTH),
        ("How many runs did I do in May?", "How many runs did I do in May 2026?", _MONTH),
        ("Top 3 longest runs for May", "Top 3 longest runs for May 2026", _MONTH),
        ("Show my last 3 runs during May", "Show my last 3 runs during May 2026", _MONTH),
        ("May I see my daily steps in May?", "Show my daily steps in May 2026", _MONTH),
        (
            "How many steps did I take on May 19?",
            "How many steps did I take on May 19, 2026?",
            _DAY,
        ),
        ("Show my daily steps on 19 May", "Show my daily steps on 19 May 2026", _DAY),
        ("Show my daily sleep on May 19th", "Show my daily sleep on May 19th, 2026", _DAY),
        ("Show my last run on May 19", "Show my last run on May 19, 2026", _DAY),
        (
            "How many workouts did I do on May 19?",
            "How many workouts did I do on May 19, 2026?",
            _DAY,
        ),
    ],
)
def test_missing_year_names_the_year_and_the_example_answers(
    question: str, retry: str, text: str
) -> None:
    assert _text(question) == text
    retried = plan_local_question(retry, _profile())
    assert retried is not None and retried["tool_name"] != "get_fallback_answer"


@pytest.mark.parametrize(
    ("question", "profile", "text"),
    [
        # The example stays inside the data: never after its latest day or before its first.
        ("Show my daily steps in December", _profile(), "Include the year with the month."),
        ("Show my daily steps in January", _profile(), "Include the year with the month."),
        ("Show my daily steps on June 15", _profile(), "Include the year with the day and month."),
        (
            "Show my daily steps in March",
            _profile(),
            "Include the year with the month, for example, March 2026.",
        ),
        # Without an import or a leap year in the data, no year is offered.
        (
            "Show my daily steps on May 19",
            _profile(None, None),
            "Include the year with the day and month.",
        ),
        (
            "Show my daily steps on February 29",
            _profile(),
            "Include the year with the day and month.",
        ),
        # Older years in the data can supply the example.
        (
            "Show my daily steps on February 29",
            _profile(date(2023, 7, 1)),
            "Include the year with the day and month, for example, February 29, 2024.",
        ),
        (
            "Show my weekly steps in December",
            _profile(date(2023, 7, 1)),
            "Include the year with the month, for example, December 2025.",
        ),
        # Calendar edges: only years that four digits and the date bounds can query.
        (
            "Show my daily steps in May",
            _profile(date(999, 1, 1), date(999, 12, 31)),
            "Include the year with the month.",
        ),
        (
            "Show my daily steps in December",
            _profile(date(9999, 1, 1), date(9999, 12, 31)),
            "Include the year with the month.",
        ),
    ],
)
def test_example_year_comes_only_from_the_data(
    question: str, profile: DataProfile, text: str
) -> None:
    assert _text(question, profile) == text


@pytest.mark.parametrize(
    "question",
    [
        # Days that no year has, malformed ordinals and unsupported spellings.
        "Show my daily steps on May 32",
        "Show my daily steps on February 30",
        "Show my daily steps on May 3th",
        "Show my daily steps on the 19th of May",
        "Show my daily steps on 5/6",
        "Show my daily steps in Sept",
        # A year would not make these one supported date clause.
        "Show my daily steps in May over the last week",
        "Show my daily steps on May 19 last week",
        "Show my daily steps in May and June",
        "Show my daily steps from May 10-12",
        "Show my daily steps in may i think",
    ],
)
def test_other_unsupported_dates_keep_their_clarification(question: str) -> None:
    assert "Include the year" not in _text(question)


@pytest.mark.parametrize(
    ("question", "expected"),
    [
        # "May" as a word, or a relative "last May", is not a month without a year.
        ("May I see my daily steps last week?", "get_trend"),
        ("Show my last 3 runs, may I?", "get_fallback_answer"),
        ("I may have walked less, show my daily steps last week", None),
        ("What were my steps last May?", None),
        ("How many steps did I take in May 2026?", "get_step_total"),
    ],
)
def test_other_may_wording_keeps_its_route(question: str, expected: str | None) -> None:
    plan = plan_local_question(question, _profile())
    assert (plan and plan["tool_name"]) == expected
    assert plan is None or "Include the year" not in plan["arguments"].get("text", "")
