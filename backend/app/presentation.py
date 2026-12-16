"""Shared readable local date labels for deterministic answers and plans."""

import math
from datetime import date, datetime
from decimal import ROUND_HALF_UP, Context, Decimal
from typing import NamedTuple
from zoneinfo import ZoneInfo

_MONTHS = ("Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec")
_HUNDREDTH = Decimal("0.01")


def format_date(value: date | datetime | str) -> str:
    """Format a local calendar day, converting aware timestamps to Singapore time."""
    if isinstance(value, str):
        value = datetime.fromisoformat(value) if "T" in value else date.fromisoformat(value)
    if isinstance(value, datetime) and value.tzinfo is not None:
        value = value.astimezone(ZoneInfo("Asia/Singapore"))
    return f"{value.day} {_MONTHS[value.month - 1]} {value.year}"


def format_date_range(start: date, end: date) -> str:
    """Format both inclusive bounds without losing year information."""
    return f"{format_date(start)} to {format_date(end)}"


def _iso_day(text: str) -> date | None:
    try:
        return date.fromisoformat(text) if len(text) == 10 and text[4] == text[7] == "-" else None
    except ValueError:
        return None


def parse_iso_day(value: object) -> date | None:
    """Parse a strict local calendar date from a ``date`` or ``YYYY-MM-DD`` string."""
    if type(value) is date:
        return value
    if isinstance(value, str):
        return _iso_day(value)
    return None


def format_date_span(start: object, end: object) -> str:
    """Format an optional inclusive local date window without losing year information."""
    start_day = parse_iso_day(start)
    end_day = parse_iso_day(end)
    if (start is not None and start_day is None) or (end is not None and end_day is None):
        return ""
    if start_day is not None and end_day is not None:
        if start_day > end_day:
            return ""
        return (
            format_date(start_day)
            if start_day == end_day
            else format_date_range(start_day, end_day)
        )
    if start_day is not None:
        return f"From {format_date(start_day)}"
    if end_day is not None:
        return f"Through {format_date(end_day)}"
    return ""


def format_value(value: int | float, unit: str = "") -> str:
    """Format a pre-rounded number with thousands grouping and optional unit."""
    num = f"{int(value):,}" if isinstance(value, int) or value.is_integer() else f"{value:,}"
    unit = unit[:-1] if value == 1 and unit in {"sessions", "hours"} else unit
    return f"{num} {unit}" if unit else num


def format_step_total(value: object) -> str:
    """Format a measured step total for display, such as ``300,868 steps`` or ``1.01 steps``.

    Rounds half-up to two decimals from the shortest round-trip decimal form, so
    1.005 shows as 1.01 here and in the web client. Trailing zeros are dropped, a
    positive total below 0.01 shows as ``<0.01 steps`` and negative zero as zero.
    """
    if isinstance(value, bool) or not isinstance(value, int | float):
        raise ValueError("step total must be numeric")
    if isinstance(value, float) and not math.isfinite(value):
        raise ValueError("step total must be finite")
    exact = Decimal(repr(value)) if isinstance(value, float) else Decimal(value)
    if exact < 0:
        raise ValueError("step total must not be negative")
    if exact == 0:
        return "0 steps"
    if exact < _HUNDREDTH:
        return "<0.01 steps"
    context = Context(prec=max(28, exact.adjusted() + 4))
    rounded = exact.quantize(_HUNDREDTH, rounding=ROUND_HALF_UP, context=context)
    text = f"{rounded:,f}".rstrip("0").rstrip(".")
    return f"{text} {'step' if text == '1' else 'steps'}"


def format_whole_measure(value: object, unit: str) -> str:
    """Format a measured mean in whole units, such as ``6,000 steps``, ``52 bpm`` or ``<1 ms``.

    Rounds half-up from the shortest round-trip decimal form. A positive value that
    rounds to 0 shows as ``<1`` so it never reads as a recorded zero.
    """
    if isinstance(value, bool) or not isinstance(value, int | float):
        raise ValueError("measurement must be numeric")
    if isinstance(value, float) and not math.isfinite(value):
        raise ValueError("measurement must be finite")
    exact = Decimal(repr(value)) if isinstance(value, float) else Decimal(value)
    if exact < 0:
        raise ValueError("measurement must not be negative")
    context = Context(prec=max(28, exact.adjusted() + 4))
    rounded = exact.quantize(Decimal(1), rounding=ROUND_HALF_UP, context=context)
    text = "<1" if exact and not rounded else f"{rounded.copy_abs():,f}"  # -0.0 shows as 0
    if unit == "steps" and text in {"1", "<1"}:
        unit = "step"
    return f"{text} {unit}"


class AverageWords(NamedTuple):
    """How replies, clarifications and suggested questions name one averaged metric."""

    heading: str  # Also the suggested request, as in “Average daily steps last month”
    daily: str  # The daily trend metric, as in “Show daily HRV last month”
    data: str  # The usable readings a day needs to count
    unit: str


AVERAGE_WORDS = {
    "steps": AverageWords("Average daily steps", "steps", "step readings", "steps"),
    "resting_hr": AverageWords(
        "Average resting heart rate", "resting heart rate", "resting heart rate readings", "bpm"
    ),
    "hrv": AverageWords("Average HRV (SDNN)", "HRV", "HRV (SDNN) readings", "ms"),
}


def format_duration_filter(minutes: int | float) -> str:
    """Format the applied minimum-duration cue for plain text summaries."""
    if isinstance(minutes, bool):
        raise ValueError("minute value must be numeric")
    dec = Decimal(str(minutes))
    if not dec.is_finite() or dec < 0:
        raise ValueError("minute value must be finite and non-negative")
    return f"Duration filter · At least {format((dec + 0).normalize(), ',f')} min"


def format_label(label: str) -> str:
    """Format ISO dates in ranked or period labels and collapse identical range bounds."""
    prefix, sep, suffix = label.rpartition(" — ")
    if sep and prefix.strip() and (day := _iso_day(suffix)):
        return f"{prefix.strip()} on {format_date(day)}"
    left, sep, right = label.partition(" to ")
    if sep and " to " not in right:
        if (start := _iso_day(left)) and (end := _iso_day(right)):
            return format_date(start) if start == end else format_date_range(start, end)
        return left if left and left == right else label
    return format_date(day) if (day := _iso_day(label)) else label
