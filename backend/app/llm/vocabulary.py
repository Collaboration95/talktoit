"""Shared vocabulary and conservative matching for workout language."""

from __future__ import annotations

import re

_WORKOUT_WORDS = re.compile(
    r"\b(run(?:s|ning)?|jog(?:s|ging)?|ride(?:s|r)?|cycling|bike(?:s)?|workout(?:s)?|session(?:s)?)\b"
)
_ACTIVITY_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("Running", re.compile(r"\b(?:run|runs|running|jog|jogs|jogging)\b")),
    ("Cycling", re.compile(r"\b(?:bike|bikes|biking|cycle|cycles|cycling|ride|rides|riding)\b")),
    (
        "TraditionalStrengthTraining",
        re.compile(r"\b(?:gym|weight(?:s|lifting)?|strength)\b"),
    ),
)
# Complete activity names for callers whose own grammar isolates the term. "cycle" and
# "weight" also name health measurements, so they need a following workout word.
_TERM_ACTIVITIES: tuple[tuple[str, str], ...] = (
    ("Running", r"runs?|running|jogs?|jogging"),
    ("Cycling", r"bike rides?|bikes?|biking|cycling|rides?|riding|cycles? (?:workouts?|sessions?)"),
    (
        "TraditionalStrengthTraining",
        r"gym|weights|weightlifting|weight (?:training|workouts?|sessions?)"
        r"|(?:traditional )?strength(?: training)?",
    ),
)
ACTIVITY_TERM_PATTERN = "(?:" + "|".join(pattern for _, pattern in _TERM_ACTIVITIES) + ")"
_TERM_SUFFIX = r"(?: (?:workouts?|sessions?))?"
# Common apps and devices that record Apple Health data. No tool filters, groups or compares
# answers by recording source (and sleep answers exclude some sources), so callers use these
# names only to recognize a source-scoped request. Keep the list to names with no everyday
# English meaning; device models and variants are not listed.
DATA_SOURCE_PATTERN = r"(?:apple watch(?:es)?|iphones?|strava|garmin)"


def activity_type_for_term(term: str) -> str | None:
    """Resolve one whole activity term, optionally followed by workouts or sessions.

    Unlike ``activity_type_from_question``, this never inspects surrounding prose.
    Callers must first isolate the term with their own grammar.
    """
    text = re.sub(r"\s+", " ", term.casefold()).strip()
    return next(
        (
            name
            for name, pattern in _TERM_ACTIVITIES
            if re.fullmatch(f"(?:{pattern}){_TERM_SUFFIX}", text)
        ),
        None,
    )


def activity_type_from_question(question: str) -> str | None:
    """Return an activity only when its phrase is a whole-word workout term."""
    lower = question.casefold()
    if not _WORKOUT_WORDS.search(lower):
        return None
    words = re.findall(r"[a-z0-9]+", lower)
    allowed_context = {
        "my",
        "last",
        "latest",
        "most",
        "recent",
        "long",
        "longest",
        "top",
        "the",
        "a",
        "an",
        "which",
        "show",
        "me",
        "only",
        "this",
        "that",
        "highest",
        "by",
        "5",
        "one",
        "workout",
        "workouts",
        "session",
        "sessions",
        "ride",
        "rides",
        "run",
        "runs",
    }
    for activity, pattern in _ACTIVITY_PATTERNS:
        match = pattern.search(lower)
        if match is None:
            continue
        index = len(re.findall(r"[a-z0-9]+", lower[: match.start()]))
        previous = words[index - 1] if index > 0 else ""
        following = words[index + 1] if index + 1 < len(words) else ""
        if previous in allowed_context or following in allowed_context:
            return activity
    return None


def contains_word(question: str, word: str) -> bool:
    """Match a complete vocabulary word, avoiding substring false positives."""
    return re.search(rf"\b{re.escape(word)}\b", question.casefold()) is not None
