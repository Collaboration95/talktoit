"""A request limited to one app or device is clarified locally, never answered for all."""

from __future__ import annotations

from datetime import date

import pytest

from app.db.data_profile import DataProfile
from app.llm.cache_policy import exact_cache_eligible
from app.llm.local_planner import SOURCE_CLARIFICATION, names_data_source, plan_local_question

_SOURCE = "Chat can't filter answers by the app or device that recorded your data"


def _profile() -> DataProfile:
    types = ("Running", "Cycling", "Traditional Strength Training")
    return DataProfile(date(2026, 3, 9), date(2026, 6, 10), types, ("Steps",))


@pytest.mark.parametrize(
    "question",
    [
        # Previously sent to an optional provider, whose tools drop the source.
        "Show my Strava runs",
        "Show my last Strava run",
        "What was my last Strava run?",
        "And my last Garmin ride?",
        "Show my latest iPhone workout",
        "How many Strava runs did I do last month?",
        "How many runs did I record with Strava last month?",
        "How many steps did my iPhone count last week?",
        "Total iPhone steps last week",
        "Which runs came from Strava?",
        "Did my Apple Watch record my run?",
        "Has my iPhone tracked my steps last week?",
        "Last Strava run",
        "Show my Strava morning runs",
        "What's the longest Strava run I did?",
        # Previously asked to fix a date that the user never gave.
        "Show my last run on Strava",
        "Show my last run from my Garmin",
        "Show my last run on Apple Watch",
        "Show my last workout on my iPhone",
        "How many runs did I do on Strava last month?",
        "Show my running volume from Strava last month",
        "Top 3 longest runs on Strava",
        "Show my last 3 runs from Strava",
        "Show my activity from Strava last week",
        "How many steps did I take on May 19, 2026 from my iPhone?",
        # Previously asked for a metric or a year, and still unanswerable once given.
        "Show my iPhone steps last week",
        "Show my Strava runs in May",
        # Previously unrecognized: a leading period, an overlap or comparison of sources,
        # a restriction, a grouping, or a device without a product name.
        "In May, were there days where both my Apple Watch and iPhone recorded steps?",
        "Were there days in May 2026 where both Apple Watch and iPhone recorded steps?",
        "Which days in May 2026 had steps from both my Apple Watch and iPhone?",
        "Between 2026-05-01 and 2026-05-31, which device recorded more steps?",
        "Apple Watch-only daily steps in May 2026",
        "Just iPhone steps in May 2026",
        "Filter daily steps to Apple Watch in May 2026",
        "Restrict my May 2026 steps to Apple Watch",
        "How many steps did my phone record in May 2026?",
        "Show daily steps by device",
        "Show my daily average for May using only Apple Watch records.",
        "Keep that Watch-only filter and check 2026-06-01 to 2026-06-10.",
        "In June 2026, what was my resting heart rate from my Garmin?",
        "Limit my active energy to iPhone for May 2026",
        "How much active energy did my watch record in May 2026?",
        "Show my weekly distance by source in May 2026",
        "In May 2026 show only Apple Watch steps",
        "Yesterday, did my phone count my steps?",
        "Watch-only HRV last month",
        "Restrict my resting heart rate last month to my watch",
        "Break down my active energy last week by device",
        # Previously unrecognized: an exclusion, a device without "my", a period without a
        # comma, an unnamed device that holds the data, or a selected answer's source.
        "Show my workouts from my watch in May 2026",
        "Show that from my phone",
        "Only runs from my watch",
        "Don't include iPhone workouts in May 2026",
        "Ignore Apple Watch workouts in May 2026",
        "Exclude phone from my May 2026 workouts",
        "Filter my May 2026 workouts to watch",
        "Show my May 2026 workouts without watch",
        "In May 2026 show my Apple Watch workouts",
        "Between 2026-05-01 and 2026-05-31 which device recorded more workouts?",
        "Which device has the most steps in May 2026?",
        "Can I see only my Apple Watch steps in May 2026?",
        "From my Apple Watch",
        "From Strava",
        "Don't count workouts from my phone in May 2026",
        "Show my May 2026 workouts except for my phone",
        "Show only watch workouts in May 2026",
        "Show my watch workouts in May 2026",
        "Can I filter my May 2026 steps to my watch?",
        # Explicit plural per-device comparison and grouping.
        "Compare my runs across devices",
        "Compare my workouts across devices",
        "Break down my steps across devices",
        "Split my steps across sources",
        "Group my runs across devices",
    ],
)
def test_source_scoped_requests_clarify_locally(question: str) -> None:
    plan = plan_local_question(question, _profile())

    assert plan is not None
    assert plan["tool_name"] == "get_fallback_answer"
    assert plan["arguments"]["reason"] == "clarification_needed"
    text = plan["arguments"]["text"]
    assert text.startswith(_SOURCE)
    # The answer never repeats the app or device.
    assert not any(name in text for name in ("Strava", "Garmin", "iPhone", "Apple Watch"))


def test_source_clarification_is_short_and_plain() -> None:
    # Sleep answers leave out some sources, so the copy claims nothing about which are kept.
    assert len(SOURCE_CLARIFICATION) <= 180
    assert not any(mark in SOURCE_CLARIFICATION for mark in (":", ";", "every source"))


@pytest.mark.parametrize(
    "question",
    [
        # Advice and product questions name a source without limiting the user's data.
        "Is Strava better than Garmin for running?",
        "Should I run with my Apple Watch?",
        "How do I connect Garmin to Apple Health?",
        "Which is more accurate for runs, Strava or Apple Watch?",
        "My Apple Watch says I ran 5 km, is that right?",
        "Is my iPhone step count accurate?",
        "What is active energy on Apple Watch?",
        "What is the latest Apple Watch?",
        "What's the safest heart rate on my Apple Watch?",
        "My Apple Watch heart rate seems high during runs, is that normal?",
        "How does Apple Health avoid double-counting steps between Apple Watch and iPhone?",
        "Should I wear my Apple Watch or carry my iPhone for accurate steps?",
        "Is Garmin or Strava better for tracking runs?",
        "What is resting heart rate on Apple Watch?",
        "Which device is more accurate for steps?",
        "Which device has more accurate steps?",
        "How does Apple Health count steps without an Apple Watch?",
        # No source name: wording outside the local grammar keeps its route.
        "In May 2026, how many steps did I take?",
        "Show my last morning ride",
        "Show my last bike ride",
        "Show my lst run",
        "Show my last swim",
        "Show my last Zephyrline run",
    ],
)
def test_other_unanswered_wording_keeps_its_route(question: str) -> None:
    assert plan_local_question(question, _profile()) is None


@pytest.mark.parametrize(
    ("question", "needle"),
    [
        # Specialized clarifications already explain the unsupported detail.
        ("Show my last run with Strava", "I can't answer that workout question"),
        ("How many Strava running workouts did I do last month?", "only runs, rides or strength"),
        ("How many miles was my last Strava ride?", "I can total km or miles"),
        ("How many steps did I take from my iPhone last week?", "sources, devices"),
        ("How many steps did I take last week from my iPhone?", "sources, devices"),
        ("Compare Apple Watch steps this week vs last week", "resting HR"),
        ("Compare my steps across devices", "resting HR"),
        ("What device recorded my last run?", "I can't answer that workout question"),
        # Sleep and clinical wording stays with the sleep planner.
        ("Did my Apple Watch detect sleep apnea?", "Show daily sleep"),
        # Without a source, an unparsed date clause still asks for its date.
        ("Show my 10k time from my last run", "date range"),
        ("Show my last run on Monday", "date range"),
    ],
)
def test_specialized_answers_stay(question: str, needle: str) -> None:
    plan = plan_local_question(question, _profile())

    assert plan is not None
    assert needle in plan["arguments"]["text"]
    assert not plan["arguments"]["text"].startswith(_SOURCE)


@pytest.mark.parametrize(
    ("question", "tool_name"),
    [
        ("Show my last run", "get_last_workout"),
        ("Show my last run on May 19, 2026", "get_last_workout"),
        ("Show my last run from 2026-05-01 to 2026-05-31", "get_last_workout"),
        ("How long was my last run?", "get_last_workout"),
        ("Show my daily steps last week", "get_trend"),
        ("Show my weekly steps in May 2026", "get_trend"),
        ("How many steps did I take in May 2026?", "get_step_total"),
    ],
)
def test_supported_requests_are_unchanged(question: str, tool_name: str) -> None:
    plan = plan_local_question(question, _profile())

    assert plan is not None
    assert plan["tool_name"] == tool_name


def test_source_recognition_needs_a_data_request() -> None:
    assert names_data_source("Show my steps from my iPhone")
    assert names_data_source("Show my last run recorded by my Apple Watch")
    assert not names_data_source("Show my iPhone settings")
    assert not names_data_source("Can I import runs from Strava?")
    assert not names_data_source("What heart rate zones does Garmin use for runs?")
    assert not names_data_source("Show my Strava or Garmin settings for runs")
    # A device word alone neither limits nor groups the data.
    assert not names_data_source("Show my steps from all my devices")
    assert not names_data_source("Show my total steps across every device in May 2026")
    assert not names_data_source("Show my steps across all devices")
    assert not names_data_source("Which Apple Watch should I buy for running?")
    assert not names_data_source("Only runs")
    assert not names_data_source("Filter my runs to watch progress")
    # Questions about how a device or Apple Health works ask for no records.
    assert not names_data_source("How does Apple Health count steps without an Apple Watch?")
    assert not names_data_source("Can I track runs without my phone?")
    assert not names_data_source("Does Apple Health deduplicate steps by device?")
    assert not names_data_source("How does Apple Health compare steps across devices?")
    assert not names_data_source("Which device is more accurate for steps?")
    assert not names_data_source("Which device has more accurate steps?")
    assert not names_data_source("Which devices are compatible with Apple Health for heart rate?")
    assert not names_data_source("My phone tracks steps automatically; how do I turn that off?")
    assert not names_data_source("Resting heart rate on Apple Watch: what does it mean?")
    assert not names_data_source("Heart rate on Apple Watch: how accurate is it?")
    assert not names_data_source("How do I get my Garmin workouts into Apple Health?")
    assert not names_data_source("Is there a way to see sleep stages without an Apple Watch?")
    assert not names_data_source("Which devices record heart rate for Apple Health?")
    assert not names_data_source("My watch only counts steps during workouts; how do I fix that?")
    assert not names_data_source("Tell me how Apple Health deduplicates steps by device")
    assert not names_data_source("My phone stopped counting steps yesterday")
    # A follow-up limits or groups the selected answer without naming a measure.
    assert names_data_source("Show that by device")
    assert names_data_source("Did my Apple Watch record that?")
    assert names_data_source("Only from my phone")
    assert names_data_source("Exclude iPhone from that")
    assert names_data_source("Split it by source")
    # Explicit plural per-device comparisons and groupings are recognized.
    assert names_data_source("Compare my steps across devices")
    assert names_data_source("Compare my steps between devices")
    assert names_data_source("Compare my runs across devices")
    assert names_data_source("Break down my steps across devices")
    # Its existing specialized clarification stays, so it never reaches the planner.
    assert names_data_source("What device recorded my last run?")


def test_exact_cache_eligibility_excludes_source_scoped_and_followup_requests() -> None:
    assert exact_cache_eligible("Show my daily steps last week")
    assert exact_cache_eligible("How many steps did I take in May 2026?")
    assert exact_cache_eligible("Show my steps from all my devices")
    assert not exact_cache_eligible("Show my daily steps last week", parent_turn_id="turn_1")
    assert not exact_cache_eligible("Only runs")
    assert not exact_cache_eligible("By week")
    assert not exact_cache_eligible("Compare my steps across devices")
    assert not exact_cache_eligible("Compare my runs across devices")
    assert not exact_cache_eligible("In May 2026 show only Apple Watch steps")
    assert not exact_cache_eligible("What device recorded my last run?")
