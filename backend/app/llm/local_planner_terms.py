"""Shared vocabulary for local trend questions and edits to selected answers."""

import re

TREND_METRICS = (
    ("HKQuantityTypeIdentifierRestingHeartRate", r"resting heart[- ]rate|resting hr|rhr"),
    ("steps", r"step count|steps"),
    ("hrv", r"heart[- ]rate variability(?: sdnn)?|hrv(?: sdnn)?"),
    ("active_energy", r"active energy(?: burned)?"),
)
TREND_METRIC_PATTERN = "|".join(pattern for _, pattern in TREND_METRICS)
GRANULARITIES = {"daily": "day", "weekly": "week", "monthly": "month"}


def normalize_request(question: str) -> str:
    """Keep words, scopes and numeric separators intact when trimming a polite request."""
    text = re.sub(r"[\u2010-\u2014]", "-", question.casefold())
    text = re.sub(r"\s+", " ", text).strip().rstrip(".?! ")
    text = re.sub(r"^(?:please,? )?(?:(?:can|could) you |may i )?(?:please,? )?", "", text)
    return re.sub(r",? please$", "", text).strip()
