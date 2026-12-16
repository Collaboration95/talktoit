"""Supported follow-ups resolve exclusively from structured local facts."""

from __future__ import annotations

from datetime import date
from typing import Any

import pytest

from app.db.data_profile import DataProfile
from app.llm.followups import (
    FollowupContext,
    followup_clarification,
    followup_disambiguation,
    is_prior_period_followup,
    is_valid_sleep_trend_args,
    resolve_followup,
)
from app.llm.local_planner import plan_local_question


def test_compare_to_prior_period_resolves_from_one_active_context() -> None:
    result = resolve_followup(
        "Compare that to the prior period",
        [
            FollowupContext(
                "ds_one",
                "get_period_summary",
                {
                    "start_date": "2024-02-01",
                    "end_date": "2024-02-07",
                    "activity_type": "Running",
                },
            )
        ],
        "ds_one",
    )
    assert result == {
        "tool_name": "get_comparison",
        "arguments": {
            "this_start": "2024-02-01",
            "this_end": "2024-02-07",
            "last_start": "2024-01-25",
            "last_end": "2024-01-31",
            "this_label": "1 Feb 2024 to 7 Feb 2024",
            "last_label": "25 Jan 2024 to 31 Jan 2024",
            "activity_type": "Running",
        },
    }
    assert result is not None and "metric_ids" not in result["arguments"]


def test_ambiguous_or_stale_context_never_resolves() -> None:
    context = FollowupContext(
        "ds_old", "get_period_summary", {"start_date": "2024-02-01", "end_date": "2024-02-07"}
    )
    assert resolve_followup("Compare that to prior period", [context], "ds_new") is None
    assert resolve_followup("Compare that to prior period", [context, context], "ds_old") is None


def test_regroup_trend_and_restrict_ranked_workouts_use_structured_arguments() -> None:
    trend = resolve_followup(
        "Group that by week",
        [
            FollowupContext(
                "ds_one",
                "get_trend",
                {
                    "metric_id": "HKQuantityTypeIdentifierStepCount",
                    "granularity": "day",
                    "start_date": "2024-02-01",
                    "end_date": "2024-02-07",
                },
            )
        ],
        "ds_one",
    )
    ranked = resolve_followup(
        "Show only running",
        [
            FollowupContext(
                "ds_one", "get_top_workouts", {"activity_type": "Cycling", "metric": "distance"}
            )
        ],
        "ds_one",
    )
    assert trend == {
        "tool_name": "get_trend",
        "arguments": {
            "metric_id": "HKQuantityTypeIdentifierStepCount",
            "granularity": "week",
            "start_date": "2024-02-01",
            "end_date": "2024-02-07",
        },
    }
    assert ranked is not None
    assert ranked["arguments"]["activity_type"] == "Running"


def test_daily_instead_preserves_the_prior_trend_scope() -> None:
    trend = resolve_followup(
        "Daily instead",
        [
            FollowupContext(
                "ds_one",
                "get_trend",
                {
                    "metric_id": "steps",
                    "granularity": "week",
                    "start_date": "2024-02-01",
                    "end_date": "2024-02-07",
                },
            )
        ],
        "ds_one",
    )
    assert trend == {
        "tool_name": "get_trend",
        "arguments": {
            "metric_id": "steps",
            "granularity": "day",
            "start_date": "2024-02-01",
            "end_date": "2024-02-07",
        },
    }


_TREND = {
    "metric_id": "steps",
    "granularity": "week",
    "start_date": "2026-06-01",
    "end_date": "2026-06-03",
}
_SUMMARY = {"start_date": "2024-02-01", "end_date": "2024-02-07"}
_RANKED = {"activity_type": "Cycling", "metric": "distance", "n": 10}
_BAD_RANGE = {"start_date": "2024-02-10", "end_date": "2024-02-01"}
_OVERFLOW = {"start_date": "0001-01-01", "end_date": "0001-01-07"}


def test_ambiguous_references_return_concise_local_turn_choices() -> None:
    contexts = [
        FollowupContext("ds_one", "get_trend", _TREND, "tr_one", "Show steps"),
        FollowupContext(
            "ds_one",
            "get_trend",
            {**_TREND, "metric_id": "resting_hr"},
            "tr_two",
            "Show resting HR",
        ),
    ]

    assert followup_disambiguation("Group that by week", contexts, "ds_one") == (
        "Which result should I use? Choose one: Show steps; Show resting HR."
    )
    assert followup_disambiguation("Compare that", [], "ds_one") == (
        "I could not find a current-dataset result to use for that follow-up."
    )


def test_non_reference_words_do_not_trigger_followup_disambiguation() -> None:
    """A substring such as ``it`` in ``activity`` is not a pronoun reference."""
    contexts = [
        FollowupContext("ds_one", "get_trend", _TREND, "tr_one", "Show steps"),
        FollowupContext(
            "ds_one",
            "get_trend",
            {**_TREND, "metric_id": "resting_hr"},
            "tr_two",
            "Show resting HR",
        ),
    ]

    assert followup_disambiguation("Show activity by day", contexts, "ds_one") is None


@pytest.mark.parametrize(
    ("question", "metric_id", "expected"),
    [
        ("Group by day", "steps", "day"),
        ("By week", "steps", "week"),
        ("Monthly", "hrv", "month"),
        ("Group that by day", "steps", "day"),
        ("Group that by week", "steps", "week"),
        ("Group that by month", "steps", "month"),
        ("Show it monthly", "steps", "month"),
        ("Weekly instead", "steps", "week"),
        ("Monthly instead", "steps", "month"),
        ("Please show it daily?", "steps", "day"),
        ("Show steps daily instead", "steps", "day"),
        ("Show steps daily instead", "HKQuantityTypeIdentifierStepCount", "day"),
        ("Show step count daily instead", "steps", "day"),
        ("Show heart rate variability daily instead", "hrv", "day"),
        ("Show RHR by day instead", "HKQuantityTypeIdentifierRestingHeartRate", "day"),
        ("Show resting heart-rate daily instead", "resting_hr", "day"),
        ("Show heart-rate variability SDNN daily instead", "hrv", "day"),
        ("Show active energy burned monthly instead", "active_energy", "month"),
    ],
)
def test_trend_regroup_variants_preserve_scope_and_do_not_mutate(
    question: str, metric_id: str, expected: str
) -> None:
    stale = FollowupContext("ds_old", "get_trend", {**_TREND, "metric_id": "hrv"})
    args = {**_TREND, "metric_id": metric_id}
    out = resolve_followup(
        question, [stale, FollowupContext("ds_one", "get_trend", args)], "ds_one"
    )
    assert out == {"tool_name": "get_trend", "arguments": {**args, "granularity": expected}}
    assert args["granularity"] == "week"


@pytest.mark.parametrize(
    ("question", "expected"),
    [
        ("Only running", "Running"),
        ("Running only", "Running"),
        ("Filter that to rides", "Cycling"),
        ("Show only strength workouts", "TraditionalStrengthTraining"),
        ("Show only gym sessions", "TraditionalStrengthTraining"),
        ("Only strength training", "TraditionalStrengthTraining"),
        ("Strength training only", "TraditionalStrengthTraining"),
        ("Only weights", "TraditionalStrengthTraining"),
        ("Only biking", "Cycling"),
    ],
)
def test_ranked_only_variants_use_shared_matcher_without_mutation(
    question: str, expected: str
) -> None:
    args = {**_RANKED, "start_date": "2024-01-01", "end_date": "2024-06-30"}
    out = resolve_followup(
        question, [FollowupContext("ds_one", "get_top_workouts", args)], "ds_one"
    )
    assert out == {
        "tool_name": "get_top_workouts",
        "arguments": {**args, "activity_type": expected},
    }
    assert args["activity_type"] == "Cycling"


@pytest.mark.parametrize(
    ("question", "tool", "args"),
    [
        ("Show steps daily instead", "get_trend", {**_TREND, "metric_id": "hrv"}),
        (
            "Show steps daily instead",
            "get_trend",
            {**_TREND, "metric_id": "HKQuantityTypeIdentifierRestingHeartRate"},
        ),
        ("Show HRV weekly instead", "get_trend", _TREND),
        ("Show steps and HRV daily instead", "get_trend", _TREND),
        ("Show steps last month daily instead", "get_trend", _TREND),
        ("Group that by quarter", "get_trend", _TREND),
        ("Hourly instead", "get_trend", _TREND),
        ("Show HRV by week last week", "get_trend", _TREND),
        ("Group HRV by week last week", "get_trend", _TREND),
        ("Group that by day last month", "get_trend", _TREND),
        ("Show steps daily instead last week", "get_trend", _TREND),
        ("Daily instead for HRV", "get_trend", _TREND),
        ("Compare that to prior period for cycling", "get_period_summary", _SUMMARY),
        ("Compare that to prior period", "get_period_summary", _BAD_RANGE),
        ("Compare that to prior period", "get_period_summary", _OVERFLOW),
        ("Compare that to prior period", "get_period_summary", {**_SUMMARY, "activity_type": 1}),
        ("Daily instead", "get_trend", {**_TREND, **_BAD_RANGE}),
        ("Show only running this year", "get_top_workouts", _RANKED),
        ("Show only weight", "get_top_workouts", _RANKED),
        ("Show only running", "get_top_workouts", {**_RANKED, **_BAD_RANGE}),
        ("Group that by week", "get_period_summary", _SUMMARY),
    ],
)
def test_mixed_unsupported_mismatched_and_invalid_followups_return_none(
    question: str, tool: str, args: dict[str, Any]
) -> None:
    assert resolve_followup(question, [FollowupContext("ds_one", tool, args)], "ds_one") is None


@pytest.mark.parametrize(
    ("question", "expects_prompt"),
    [
        ("Group by day", True),
        ("Show it monthly", True),
        ("Daily instead", True),
        ("Show steps daily instead", True),
        ("Show only running", True),
        ("Show HRV by week last week", False),
        ("Group HRV by week last week", False),
        ("My only run last week", False),
        ("What steps should I take instead of running?", False),
        ("How can I do that safely?", False),
        ("Group that by hour", False),
    ],
)
def test_disambiguation_targets_only_genuine_references(
    question: str, expects_prompt: bool
) -> None:
    contexts = [
        FollowupContext("ds_one", "get_trend", _TREND, "tr_one", "Show steps"),
        FollowupContext(
            "ds_one",
            "get_trend",
            {**_TREND, "metric_id": "resting_hr"},
            "tr_two",
            "Show resting HR",
        ),
    ]
    assert (followup_disambiguation(question, contexts, "ds_one") is not None) is expects_prompt
    if expects_prompt:
        assert followup_disambiguation(question, contexts, None) == (
            "Start with a current-dataset result, then ask the follow-up again."
        )


_RECENT = {"n": 10, "start_date": "2026-06-01", "end_date": "2026-06-10"}
_SLEEP = {"start_date": "2026-06-01", "end_date": "2026-06-07", "granularity": "day"}
_COMPARISON = {
    "this_start": "2026-06-08",
    "this_end": "2026-06-14",
    "last_start": "2026-06-01",
    "last_end": "2026-06-07",
    "this_label": "This week",
    "last_label": "Last week",
}
_MIXED_ONLY = (
    "Cycling only + steps",
    "Cycling only, no gym",
    "Run only but show steps",
    "Running only then compare",
    "Cycling only? and my previous run",
    "Cycling only; then group by month",
    "Cycling only, group by week",
    "Cycling only not running",
    "Cycling only and walking only",
    "Cycling only without runs",
)


def _resolve(question: str, tool: str, args: dict[str, Any]) -> dict[str, Any] | None:
    return resolve_followup(question, [FollowupContext("ds_one", tool, args)], "ds_one")


def test_single_activity_edits_preserve_parent_contract_without_mutation() -> None:
    reversed_cmp = {
        **_COMPARISON,
        "this_start": "2026-05-01",
        "this_end": "2026-05-31",
        "last_start": "2026-06-01",
        "last_end": "2026-06-30",
        "activity_type": "Running",
    }
    cases: list[tuple[str, dict[str, Any], str, str]] = [
        ("get_recent_workouts", {}, "Only runs", "Running"),
        ("get_recent_workouts", {**_RECENT, "activity_type": "Running"}, "Rides only", "Cycling"),
        (
            "get_recent_workouts",
            {"n": 5, "activity_type": None},
            "Gym sessions only",
            "TraditionalStrengthTraining",
        ),
        ("get_period_summary", {**_SUMMARY, "title": "Feb 2024"}, "Cycling only", "Cycling"),
        (
            "get_period_summary",
            {**_SUMMARY, "activity_type": "Cycling"},
            "Keep only strength workouts",
            "TraditionalStrengthTraining",
        ),
        ("get_comparison", {**_COMPARISON, "metric_ids": None}, "Show cycling only", "Cycling"),
        ("get_comparison", reversed_cmp, "Cycling only", "Cycling"),
        ("get_top_workouts", {**_RANKED, "start_date": "2026-01-01"}, "Rides only", "Cycling"),
        ("get_top_workouts", {**_RANKED, "end_date": "2026-06-30"}, "Rides only", "Cycling"),
    ]
    for tool, args, question, expected in cases:
        snapshot = dict(args)
        assert _resolve(question, tool, args) == {
            "tool_name": tool,
            "arguments": {**snapshot, "activity_type": expected},
        }
        assert args == snapshot


def test_single_activity_edits_reject_malformed_and_unsupported_parents() -> None:
    invalid: list[tuple[str, dict[str, Any]]] = [
        ("get_comparison", {**_COMPARISON, "metric_ids": ["steps"]}),
        ("get_comparison", {**_COMPARISON, "metric_ids": []}),
        ("get_last_workout", {"activity_type": "Cycling"}),
        ("workout_detail", {"workout_id": 42}),
        ("get_trend", _TREND),
        ("get_sleep_trend", _SLEEP),
        ("get_recent_workouts", {**_RECENT, "workout_id": 12}),
        ("get_top_workouts", {**_RANKED, "workout_id": 12}),
        ("get_period_summary", {**_SUMMARY, "n": 5}),
        ("get_comparison", {**_COMPARISON, "title": "Custom"}),
        ("get_recent_workouts", {"n": 21}),
        ("get_recent_workouts", {"n": True}),
        ("get_recent_workouts", {"n": "5"}),
        ("get_recent_workouts", {"n": None}),
        ("get_recent_workouts", {"n": 5, "start_date": "2026-06-01"}),
        ("get_recent_workouts", {"n": 5, "start_date": "2026-02-29", "end_date": "2026-03-01"}),
        ("get_recent_workouts", {"n": 5, **_OVERFLOW}),
        ("get_recent_workouts", {"n": 5, "activity_type": "HKWorkoutActivityType"}),
        ("get_top_workouts", {"activity_type": "Cycling", "metric": "pace"}),
        ("get_top_workouts", {"activity_type": "   ", "metric": "distance"}),
        ("get_top_workouts", {**_RANKED, "n": 101}),
        ("get_top_workouts", {**_RANKED, "n": True}),
        ("get_top_workouts", {**_RANKED, **_OVERFLOW}),
        ("get_period_summary", {"start_date": "2026-06-01"}),
        ("get_period_summary", {**_SUMMARY, "title": ""}),
        ("get_period_summary", {**_SUMMARY, "title": "x" * 161}),
        ("get_period_summary", {**_SUMMARY, "activity_type": "---"}),
        ("get_comparison", {**_COMPARISON, "this_start": "2026-06-20"}),
        ("get_comparison", {**_COMPARISON, "last_start": "0001-01-01", "last_end": "0001-01-07"}),
        ("get_comparison", {**_COMPARISON, "this_end": "9999-12-31"}),
        ("get_comparison", {**_COMPARISON, "this_label": "   "}),
        ("get_comparison", {**_COMPARISON, "last_label": 42}),
    ]
    for tool, args in invalid:
        assert _resolve("Only runs", tool, args) is None, (tool, args)


def test_activity_edits_clarify_bare_and_mixed_phrases_without_executing() -> None:
    parents = (
        ("get_recent_workouts", _RECENT),
        ("get_period_summary", _SUMMARY),
        ("get_comparison", _COMPARISON),
        ("get_top_workouts", _RANKED),
    )
    disambig_ctx = [
        FollowupContext("ds_one", t, a, f"tr_{i}", t) for i, (t, a) in enumerate(parents[:2])
    ]
    bare_unsupported = (
        "Swimming only",
        "Walking only",
        "Weight only",
        "Steps only",
        "Runs and rides only",
        "Runs last week only",
        "Outdoor runs only",
        "That run only",
        "Workout 12 only",
        "Workout #42 only",
        "Not cycling only",
        "Cycling only 2026-06-01",
        "Running only last month",
        "Cycling only by week",
        "Filter by running",
        "Limit to runs and rides",
    )
    expected_parts = (
        "Ask about this answer",
        "recent workouts list",
        "ranked list",
        "training summary",
        "workout comparison",
        "one workout type",
    )
    for question in (*bare_unsupported, *_MIXED_ONLY):
        for tool, args in parents:
            assert _resolve(question, tool, args) is None, (question, tool)
        assert followup_disambiguation(question, disambig_ctx, "ds_one") is None, question
        message = followup_clarification(question)
        assert message is not None and all(part in message for part in expected_parts), question
    assert followup_clarification("Only runs") is not None
    assert followup_clarification("Cycling only") is not None


def test_ambiguous_edits_offer_only_compatible_answers_without_auto_selecting() -> None:
    contexts = [
        FollowupContext("ds_one", "get_last_workout", {}, label="Last ride"),
        FollowupContext("ds_one", "get_trend", _TREND, label="Steps"),
    ]
    assert followup_disambiguation("Only runs", contexts, "ds_one") == followup_clarification(
        "Only runs"
    )
    compare = "Compare to the previous period"
    assert resolve_followup(compare, contexts, "ds_one") is None
    prompt = followup_disambiguation(compare, contexts, "ds_one")
    assert prompt and "Steps" in prompt and "Last ride" not in prompt
    summary = FollowupContext("ds_one", "get_period_summary", _SUMMARY, label="Training")
    prompt = followup_disambiguation(compare, [*contexts, summary, summary], "ds_one")
    assert prompt == "Which result should I use? Choose one: Steps; Training."

    sleep = FollowupContext("ds_one", "get_sleep_trend", _SLEEP, label="Show daily sleep this week")
    workout = FollowupContext("ds_one", "get_last_workout", {}, label="Show my last workout")
    mixed = [sleep, workout]
    assert resolve_followup("By week", mixed, "ds_one") is None
    assert followup_disambiguation("By week", mixed, "ds_one") == (
        "Use “Ask about this answer” on “Show daily sleep this week” to apply this change."
    )
    assert followup_disambiguation("By week", [sleep, contexts[1]], "ds_one") == (
        "Which result should I use? Choose one: Show daily sleep this week; Steps."
    )
    assert followup_disambiguation("Show steps daily instead", [sleep, contexts[1]], "ds_one") == (
        "Use “Ask about this answer” on “Steps” to apply this change."
    )
    assert followup_disambiguation("By week", [workout, summary], "ds_one") == (
        followup_clarification("By week")
    )
    overflow_trend = FollowupContext(
        "ds_one",
        "get_trend",
        {
            "metric_id": "steps",
            "granularity": "day",
            "start_date": "9999-12-30",
            "end_date": "9999-12-30",
        },
        label="Year-end steps",
    )
    assert followup_disambiguation("By week", [overflow_trend, workout], "ds_one") == (
        followup_clarification("By week")
    )
    assert followup_disambiguation("Compare that", mixed, "ds_one") == (
        "Which result should I use? Choose one: Show daily sleep this week; Show my last workout."
    )


def test_followup_clarification_ignores_genuine_independent_questions() -> None:
    for question in (
        "What if I train with running only?",
        "Why did my heart rate spike on my run only?",
        "My heart rate spiked on my run only",
        "How does training with running only affect HRV?",
        "Should I do strength training only?",
        "Is this app local only?",
        "Did I record runs in May only?",
        "May I train with cycling only?",
        "Advice on training with running only",
        "Explain the benefits of running only",
        "Compare this week with last week for runs only",
        "My only run last week",
        "Show my last 5 runs",
        "Read-only",
        "Running only twice a week feels hard",
        "Not only in May did I run",
    ):
        assert followup_clarification(question) is None, question


def test_trend_prior_period_and_regroup_support_dispatch_aliases() -> None:
    stale = FollowupContext("ds_old", "get_trend", {**_TREND, "metric_id": "steps"})
    compare_cases = (
        ("steps", "steps", "Compare to the previous period"),
        ("HKQuantityTypeIdentifierStepCount", "steps", "Compare that to the prior period"),
        ("Step Count", "steps", "Compare to the previous period"),
        ("resting_hr", "resting_hr", "Compare it with the previous period"),
        (
            "HKQuantityTypeIdentifierRestingHeartRate",
            "resting_hr",
            "Compare to the previous period",
        ),
        ("Resting HR", "resting_hr", "Compare to the previous period"),
        ("hrv", "hrv", "Compare this vs. previous period?"),
        (
            "HKQuantityTypeIdentifierHeartRateVariabilitySDNN",
            "hrv",
            "Please compare to the previous period.",
        ),
        ("HRV SDNN", "hrv", "Compare to the previous period"),
    )
    for metric_id, canonical, question in compare_cases:
        args = {
            "metric_id": metric_id,
            "granularity": "week",
            "start_date": "2026-06-08",
            "end_date": "2026-06-14",
        }
        snapshot = dict(args)
        out = resolve_followup(
            question, [stale, FollowupContext("ds_one", "get_trend", args)], "ds_one"
        )
        assert out == {
            "tool_name": "get_comparison",
            "arguments": {
                "this_start": "2026-06-08",
                "this_end": "2026-06-14",
                "last_start": "2026-06-01",
                "last_end": "2026-06-07",
                "this_label": "8 Jun 2026 to 14 Jun 2026",
                "last_label": "1 Jun 2026 to 7 Jun 2026",
                "metric_ids": [canonical],
            },
        }
        assert args == snapshot
    for metric_id, question, unit in (
        ("Step Count", "Show steps daily instead", "day"),
        ("Resting HR", "Show RHR by day instead", "day"),
        ("HRV SDNN", "Daily instead", "day"),
        ("Active Energy", "Show active energy monthly instead", "month"),
    ):
        args = {**_TREND, "metric_id": metric_id}
        assert _resolve(question, "get_trend", args) == {
            "tool_name": "get_trend",
            "arguments": {**args, "granularity": unit},
        }


def test_prior_period_comparison_window_boundaries_and_leap_dates() -> None:
    windows = (
        ("2026-06-09", "2026-06-09", "2026-06-08", "2026-06-08", "9 Jun 2026", "8 Jun 2026"),
        ("2024-02-29", "2024-02-29", "2024-02-28", "2024-02-28", "29 Feb 2024", "28 Feb 2024"),
        (
            "2024-03-01",
            "2024-03-03",
            "2024-02-27",
            "2024-02-29",
            "1 Mar 2024 to 3 Mar 2024",
            "27 Feb 2024 to 29 Feb 2024",
        ),
        ("0001-01-03", "0001-01-03", "0001-01-02", "0001-01-02", "3 Jan 1", "2 Jan 1"),
        (
            "9999-12-24",
            "9999-12-30",
            "9999-12-17",
            "9999-12-23",
            "24 Dec 9999 to 30 Dec 9999",
            "17 Dec 9999 to 23 Dec 9999",
        ),
    )
    for start, end, last_start, last_end, this_label, last_label in windows:
        if " to " not in this_label:
            this_label, last_label = (
                f"{this_label} to {this_label}",
                f"{last_label} to {last_label}",
            )
        expected = {
            "this_start": start,
            "this_end": end,
            "last_start": last_start,
            "last_end": last_end,
            "this_label": this_label,
            "last_label": last_label,
        }
        trend = {"metric_id": "steps", "granularity": "day", "start_date": start, "end_date": end}
        summary = {"start_date": start, "end_date": end, "title": "Selected"}
        assert _resolve("Compare to the previous period", "get_trend", trend) == {
            "tool_name": "get_comparison",
            "arguments": {**expected, "metric_ids": ["steps"]},
        }
        assert _resolve("Compare to the previous period", "get_period_summary", summary) == {
            "tool_name": "get_comparison",
            "arguments": expected,
        }


def test_prior_period_and_regroup_reject_unsupported_malformed_and_mixed_requests() -> None:
    arabic_date = "\u0662\u0660\u0662\u0666-\u0660\u0666-\u0660\u0661"
    for tool, args in (
        ("get_trend", {**_TREND, "metric_id": "active_energy"}),
        ("get_trend", {**_TREND, "metric_id": "Active Energy"}),
        ("get_trend", {**_TREND, "metric_id": "HKQuantityTypeIdentifierActiveEnergyBurned"}),
        ("get_trend", {**_TREND, "metric_id": 123}),
        ("get_sleep_trend", _SLEEP),
        ("get_comparison", _COMPARISON),
        ("get_recent_workouts", _RECENT),
        ("get_trend", {**_TREND, "start_date": "0001-01-02", "end_date": "0001-01-02"}),
        ("get_trend", {**_TREND, "start_date": "0001-01-05", "end_date": "0001-01-08"}),
        ("get_trend", {**_TREND, "start_date": "0001-01-03", "end_date": "0001-01-07"}),
        ("get_trend", {**_TREND, "start_date": "2026-02-29", "end_date": "2026-03-01"}),
        ("get_trend", {**_TREND, "start_date": arabic_date}),
        ("get_period_summary", {"start_date": "0001-01-02", "end_date": "0001-01-02"}),
        ("get_period_summary", {"start_date": "9999-12-25", "end_date": "9999-12-31"}),
        ("get_period_summary", {**_SUMMARY, "workout_id": 12}),
        ("get_period_summary", {**_SUMMARY, "title": ""}),
    ):
        assert _resolve("Compare to the previous period", tool, args) is None

    for args in (
        {**_TREND, "workout_id": 12},
        {**_TREND, "activity_type": "Running"},
        {k: v for k, v in _TREND.items() if k != "granularity"},
        {**_TREND, "granularity": "hour"},
        {**_TREND, "metric_id": "sleep"},
        {**_TREND, "metric_id": "distance"},
        {**_TREND, "metric_id": "weight"},
        {**_TREND, "start_date": "0001-01-01", "end_date": "0001-01-07"},
        {**_TREND, "start_date": "9999-12-25", "end_date": "9999-12-31"},
    ):
        assert _resolve("Daily instead", "get_trend", args) is None
        assert _resolve("Compare to the previous period", "get_trend", args) is None

    for question in (
        "Compare to the previous period for steps",
        "Compare to the previous period and HRV",
        "Compare to the previous period by day",
        "Compare to the previous 7 days",
    ):
        assert _resolve(question, "get_trend", _TREND) is None

    parts = (
        "Ask about this answer",
        "training summary",
        "steps",
        "resting HR",
        "HRV",
        "both date ranges",
    )
    for question in (
        "Compare to the previous period",
        "Compare that to the prior period and HRV",
        "Compare to the previous period for cycling",
    ):
        message = followup_clarification(question)
        assert message is not None and all(part in message for part in parts)


@pytest.mark.parametrize(
    ("question", "unit"),
    [
        ("By day", "day"),
        ("By week", "week"),
        ("By month", "month"),
        ("Group that by month", "month"),
        ("Show it daily", "day"),
        ("Weekly instead", "week"),
    ],
)
def test_sleep_trend_regroup_preserves_dates_without_mutation(question: str, unit: str) -> None:
    stale = FollowupContext("ds_old", "get_sleep_trend", {**_SLEEP, "start_date": "2025-01-01"})
    args = dict(_SLEEP)
    out = resolve_followup(
        question, [stale, FollowupContext("ds_one", "get_sleep_trend", args)], "ds_one"
    )
    assert out == {"tool_name": "get_sleep_trend", "arguments": {**_SLEEP, "granularity": unit}}
    assert args == _SLEEP


@pytest.mark.parametrize("tool", ["get_sleep_trend", "get_trend"])
@pytest.mark.parametrize(
    ("start", "end", "question", "unit"),
    [
        ("0001-01-02", "0001-01-08", "By week", "week"),
        ("9999-12-20", "9999-12-26", "By week", "week"),
        ("9999-11-01", "9999-11-30", "By month", "month"),
        ("9999-12-27", "9999-12-30", "By day", "day"),
    ],
)
def test_trend_and_sleep_regroup_allow_exact_safe_bucket_boundaries(
    tool: str, start: str, end: str, question: str, unit: str
) -> None:
    base: dict[str, Any] = {"start_date": start, "end_date": end, "granularity": "day"}
    if tool == "get_trend":
        base["metric_id"] = "steps"
    assert _resolve(question, tool, base) == {
        "tool_name": tool,
        "arguments": {**base, "granularity": unit},
    }


@pytest.mark.parametrize("tool", ["get_sleep_trend", "get_trend"])
@pytest.mark.parametrize(
    ("start", "end", "source_granularity", "question"),
    [
        ("0001-01-01", "0001-01-07", "day", "By day"),
        ("9999-12-25", "9999-12-31", "day", "By day"),
        ("9999-12-30", "9999-12-30", "day", "By week"),
        ("9999-12-20", "9999-12-27", "day", "By week"),
        ("9999-11-15", "9999-12-01", "day", "By month"),
        ("9999-12-01", "9999-12-10", "month", "By day"),
        ("9999-12-20", "9999-12-27", "week", "By day"),
    ],
)
def test_trend_and_sleep_regroup_reject_bucket_overflow_boundaries(
    tool: str, start: str, end: str, source_granularity: str, question: str
) -> None:
    base: dict[str, Any] = {
        "start_date": start,
        "end_date": end,
        "granularity": source_granularity,
    }
    if tool == "get_trend":
        base["metric_id"] = "steps"
    assert _resolve(question, tool, base) is None


@pytest.mark.parametrize(
    ("question", "tool", "args"),
    [
        ("Show steps daily instead", "get_sleep_trend", _SLEEP),
        ("Show HRV weekly instead", "get_sleep_trend", _SLEEP),
        ("Show sleep daily instead", "get_sleep_trend", _SLEEP),
        ("By week last month", "get_sleep_trend", _SLEEP),
        ("Compare to the previous period", "get_sleep_trend", _SLEEP),
        ("Only runs", "get_sleep_trend", _SLEEP),
        ("By week", "get_trend", {**_TREND, "metric_id": "sleep"}),
        (
            "Compare to the previous period",
            "get_trend",
            {
                "metric_id": "steps",
                "granularity": "week",
                "start_date": "9999-12-20",
                "end_date": "9999-12-27",
            },
        ),
        ("By week", "get_period_summary", _SUMMARY),
        ("By week", "get_sleep_trend", {**_SLEEP, "metric_id": "sleep"}),
        ("By week", "get_sleep_trend", {"start_date": "2026-06-01", "end_date": "2026-06-07"}),
        ("By week", "get_sleep_trend", {**_SLEEP, "granularity": "hour"}),
        ("By week", "get_sleep_trend", {**_SLEEP, "start_date": "2026-06-09"}),
        ("By week", "get_sleep_trend", {**_SLEEP, "start_date": "2026-02-29"}),
    ],
)
def test_sleep_and_overflow_parent_rejections(
    question: str, tool: str, args: dict[str, Any]
) -> None:
    assert _resolve(question, tool, args) is None


def test_sleep_trend_context_scoping_and_helpers() -> None:
    stale = FollowupContext("ds_old", "get_sleep_trend", _SLEEP)
    ctx = FollowupContext("ds_one", "get_sleep_trend", _SLEEP)
    assert resolve_followup("By week", [stale], "ds_one") is None
    assert resolve_followup("By week", [ctx, ctx], "ds_one") is None
    assert is_valid_sleep_trend_args(_SLEEP) is True
    assert is_valid_sleep_trend_args({**_SLEEP, "start_date": "2026-06-09"}) is False
    assert is_valid_sleep_trend_args({**_SLEEP, "metric_id": "sleep"}) is False
    assert is_prior_period_followup("Compare to the previous period") is True
    assert is_prior_period_followup("Compare that to the prior period?") is True
    assert is_prior_period_followup("Compare to the previous period for steps") is False
    assert is_prior_period_followup("Compare sleep last week vs this week") is False


@pytest.mark.parametrize(
    "question",
    [
        "By night",
        "By minute",
        "By 3 days",
        "Hourly",
        "Monthly and weekly",
        "Weekly for HRV",
        "Group it by hour",
    ],
)
def test_regroup_fragment_clarifications_keep_unsupported_fragments_local(question: str) -> None:
    contexts = [
        FollowupContext("ds_one", "get_sleep_trend", _SLEEP, "tr_1", "Sleep"),
        FollowupContext("ds_one", "get_trend", _TREND, "tr_2", "Steps"),
    ]
    assert _resolve(question, "get_sleep_trend", _SLEEP) is None
    assert _resolve(question, "get_trend", _TREND) is None
    assert followup_disambiguation(question, contexts, "ds_one") is None
    msg = followup_clarification(question)
    assert msg is not None and "day, week, or month" in msg


@pytest.mark.parametrize(
    "question",
    [
        "Daily steps last week",
        "Weekly HRV this month",
        "Daily and weekly steps",
        "Hourly steps this year",
        "Daily sleep last week",
        "Weekly for sleep",
        "By chance did I run?",
    ],
)
def test_regroup_fragment_clarifications_ignore_standalone_questions(question: str) -> None:
    assert followup_clarification(question) is None


@pytest.mark.parametrize(
    ("start", "end", "title", "activity"),
    [
        ("2026-06-01", "2026-06-17", "Running this month", "Running"),
        ("2026-06-01", "2026-06-17", "All workouts this month", None),
        ("2026-06-01", "2026-06-10", "May 2026", "Running"),
        ("2026-06-01", "2026-06-10", "8 Jun 2026", "Running"),
        ("2026-05-25", "2026-06-05", "June 2026", "Running"),
    ],
)
def test_period_summary_activity_edit_drops_stale_titles(
    start: str, end: str, title: str, activity: str | None
) -> None:
    args: dict[str, Any] = {"start_date": start, "end_date": end, "title": title}
    if activity is not None:
        args["activity_type"] = activity
    snap = dict(args)
    assert _resolve("Cycling only", "get_period_summary", args) == {
        "tool_name": "get_period_summary",
        "arguments": {"start_date": start, "end_date": end, "activity_type": "Cycling"},
    }
    assert args == snap


@pytest.mark.parametrize(
    ("start", "end", "title"),
    [
        ("2026-06-08", "2026-06-08", "8 Jun 2026"),
        ("2026-06-08", "2026-06-08", "2026-06-08"),
        ("2026-06-01", "2026-06-10", "1 Jun 2026 to 10 Jun 2026"),
        ("2026-06-01", "2026-06-10", "2026-06-01 to 2026-06-10"),
        ("2026-06-01", "2026-06-10", "Jun 2026"),
        ("2026-06-01", "2026-06-10", "June 2026"),
        ("2026-06-01", "2026-06-10", None),
        ("2026-05-25", "2026-06-05", "25 May 2026 to 5 Jun 2026"),
    ],
)
def test_period_summary_activity_edit_keeps_matching_date_titles(
    start: str, end: str, title: str | None
) -> None:
    args: dict[str, Any] = {
        "start_date": start,
        "end_date": end,
        "title": title,
        "activity_type": "Running",
    }
    snap = dict(args)
    assert _resolve("Cycling only", "get_period_summary", args) == {
        "tool_name": "get_period_summary",
        "arguments": {**snap, "activity_type": "Cycling"},
    }
    assert args == snap


_PROFILE = DataProfile(
    first_date=date(2025, 12, 17),
    latest_date=date(2026, 6, 17),
    workout_types=("Running", "Cycling", "Traditional Strength Training"),
    metrics=("Resting HR", "Steps"),
)


@pytest.mark.parametrize(
    ("question", "expected_phrase"),
    [
        ("Gym only, show my training summary", "one workout type"),
        ("Strength training only, show my last run", "one workout type"),
        ("Riding only, show my last run", "one workout type"),
        ("Gym only last week", "one workout type"),
        ("Swimming only + steps", "one workout type"),
        ("Cycling only my last run", "one workout type"),
        ("Cycling only with steps", "one workout type"),
        ("Gym only, see my last run", "one workout type"),
        ("Gym only training summary", "one workout type"),
        ("Daily, show my last run", "day, week, or month"),
        ("Monthly, show my training summary", "day, week, or month"),
        ("Daily last week", "day, week, or month"),
        ("Weekly last month", "day, week, or month"),
        ("Daily from 2026-06-01 to 2026-06-07", "day, week, or month"),
        ("Weekly, only runs", "one workout type"),
    ],
)
def test_mixed_activity_and_regroup_fragments_clarify_without_executing(
    question: str, expected_phrase: str
) -> None:
    parents = (
        ("get_period_summary", _SUMMARY),
        ("get_recent_workouts", _RECENT),
        ("get_trend", _TREND),
        ("get_sleep_trend", _SLEEP),
    )
    contexts = [
        FollowupContext("ds_one", tool, args, f"tr_{idx}", tool)
        for idx, (tool, args) in enumerate(parents)
    ]
    for tool, args in parents:
        assert _resolve(question, tool, args) is None, (question, tool)
    assert followup_disambiguation(question, contexts, "ds_one") is None
    message = followup_clarification(question)
    assert message is not None and expected_phrase in message
    assert plan_local_question(question, _PROFILE) == {
        "tool_name": "get_fallback_answer",
        "arguments": {"text": message, "reason": "clarification_needed"},
    }


@pytest.mark.parametrize(
    ("question", "expected_tool"),
    [
        ("Daily steps last week", "get_trend"),
        ("Weekly HRV this month", "get_trend"),
        ("Daily sleep last week", "get_sleep_trend"),
        ("Weekly sleep coverage this month", "get_sleep_trend"),
        ("Show my training summary", "get_period_summary"),
        ("Show my last run", "get_last_workout"),
        ("Running only twice a week feels hard", None),
        ("Running only 3 times a week - is that enough?", None),
        ("Running only, is that enough?", None),
        ("Weekly, I run 3 times", None),
        ("Daily, my HRV changes", None),
    ],
)
def test_independent_questions_and_only_prose_preserve_local_planning(
    question: str, expected_tool: str | None
) -> None:
    assert followup_clarification(question) is None
    plan = plan_local_question(question, _PROFILE)
    assert (plan["tool_name"] if plan is not None else None) == expected_tool


def test_cycling_only_on_weekends_avoids_followup_clarification() -> None:
    assert followup_clarification("Cycling only on weekends?") is None


@pytest.mark.parametrize(
    "question",
    [
        "Running only without music",
        "Running only but my knees hurt",
        "Running only and stretching keeps me healthy",
        "Running only or should I add strength?",
        "Running only, no pain",
        "Running only not enough",
        "Running only then I felt tired",
        "Running only + music",
        "Daily without coffee",
        "Weekly but my schedule changes",
    ],
)
def test_conversational_activity_and_cadence_prose_stay_independent(question: str) -> None:
    parents = (
        ("get_recent_workouts", _RECENT),
        ("get_period_summary", _SUMMARY),
        ("get_comparison", _COMPARISON),
        ("get_top_workouts", _RANKED),
        ("get_trend", _TREND),
        ("get_sleep_trend", _SLEEP),
    )
    contexts = [
        FollowupContext("ds_one", tool, args, f"tr_{idx}", tool)
        for idx, (tool, args) in enumerate(parents)
    ]
    for tool, args in parents:
        assert _resolve(question, tool, args) is None, (question, tool)
    assert followup_disambiguation(question, contexts, "ds_one") is None
    assert followup_clarification(question) is None
    assert plan_local_question(question, _PROFILE) is None


@pytest.mark.parametrize(
    ("question", "expected"),
    [
        ("Only strength training", "TraditionalStrengthTraining"),
        ("Only strength", "TraditionalStrengthTraining"),
        ("Only gym", "TraditionalStrengthTraining"),
        ("Only weights", "TraditionalStrengthTraining"),
        ("Only runs", "Running"),
        ("Only weight workouts", "TraditionalStrengthTraining"),
        ("Only traditional strength training", "TraditionalStrengthTraining"),
        ("Filter that to cycle sessions", "Cycling"),
        ("Filter that to bike rides", "Cycling"),
        ("Only weight", None),
        ("Only cycle", None),
        ("Only swimming", None),
    ],
)
def test_summary_activity_edits_resolve_whole_activity_terms(
    question: str, expected: str | None
) -> None:
    out = _resolve(question, "get_period_summary", _SUMMARY)
    assert out == (
        None
        if expected is None
        else {
            "tool_name": "get_period_summary",
            "arguments": {**_SUMMARY, "activity_type": expected},
        }
    )
