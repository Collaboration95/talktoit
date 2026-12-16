"""Unit tests for TrendChartData date bounds, provider projection, and CLI partial labels."""

from __future__ import annotations

import time
from collections.abc import Sequence
from datetime import date, datetime, timedelta
from typing import Any

import pytest
from pydantic import ValidationError

from app.cli.render import render_response
from app.llm.answer_facts import deterministic_narrative, narration_facts
from app.llm.provider_projection import narration_projection
from app.models.chat import ChatResponse, ResponseMetadata
from app.models.templates import TrendChartData

_UNSET = object()


def _trend_payload(
    pts: Sequence[tuple[str, float | None]],
    *,
    metric: str = "Steps",
    unit: str = "count",
    granularity: str = "week",
    title: str = "",
    start_date: object = _UNSET,
    end_date: object = _UNSET,
) -> dict[str, Any]:
    data: dict[str, Any] = {
        "title": title or f"{metric} Trend",
        "metric_label": metric,
        "metric_unit": unit,
        "granularity": granularity,
        "series": [{"bucket": bucket, "value": value} for bucket, value in pts],
    }
    if start_date is not _UNSET:
        data["start_date"] = start_date
    if end_date is not _UNSET:
        data["end_date"] = end_date
    return data


def _render_trend(
    data: dict[str, Any],
    *,
    narrative: str = "",
    question: str = "By week",
    metadata: ResponseMetadata | None = None,
) -> str:
    return render_response(
        ChatResponse(
            template_id="trend_chart",
            data=data,
            narrative=narrative,
            metadata=metadata or ResponseMetadata(),
        ),
        question=question,
    )


def test_trend_chart_data_accepts_legacy_null_unordered_and_unpadded_non_chat_series() -> None:
    legacy = _trend_payload([("2026-W23", 25100.0), ("2026-W24", 20700.0)])
    for payload in (
        legacy,
        _trend_payload([("2026-W23", 25100.0)], start_date=None, end_date=None),
        _trend_payload([("999-W01", None)], granularity="week"),
        _trend_payload([("999-01", None)], granularity="month"),
    ):
        parsed = TrendChartData.model_validate(payload)
        assert (parsed.start_date, parsed.end_date) == (None, None)

    envelope = ChatResponse(template_id="trend_chart", data=legacy, narrative="Steady.")
    assert (envelope.data["start_date"], envelope.data["end_date"]) == (None, None)

    unordered = _trend_payload([("2026-W24", 20700.0), ("2026-W23", 25100.0)])
    assert [p.bucket for p in TrendChartData.model_validate(unordered).series] == [
        "2026-W24",
        "2026-W23",
    ]
    rendered = _render_trend(unordered)
    assert rendered.index("Week of 1 Jun 2026") < rendered.index("Week of 8 Jun 2026")


@pytest.mark.parametrize(
    ("granularity", "pts", "start_date", "end_date"),
    [
        ("week", [("2026-W23", 25100.0), ("2026-W24", 20700.0)], "2026-06-05", "2026-06-09"),
        ("week", [("2026-W23", 12100.0)], "2026-06-05", "2026-06-05"),
        ("week", [("2026-W01", 52485.0), ("2026-W02", 16031.0)], "2025-12-30", "2026-01-06"),
        ("week", [("2020-W53", 100.0), ("2021-W01", 200.0)], "2020-12-28", "2021-01-04"),
        ("month", [("2026-05", 30654.0), ("2026-06", 25733.0)], "2026-05-28", "2026-06-03"),
        ("month", [("2024-02", 120000.0)], "2024-02-01", "2024-02-29"),
        ("day", [("2026-06-09", 8900.0)], "2026-06-09", "2026-06-09"),
        ("day", [("0001-01-02", 100.0)], "0001-01-02", "0001-01-02"),
        ("week", [("0001-W01", 100.0)], "0001-01-02", "0001-01-02"),
        ("month", [("0001-01", 100.0)], "0001-01-02", "0001-01-02"),
        ("day", [(f"9999-12-{d}", 100.0) for d in range(27, 31)], "9999-12-27", "9999-12-30"),
        ("week", [("9999-W52", 100.0)], "9999-12-27", "9999-12-30"),
        ("month", [("9999-12", 100.0)], "9999-12-27", "9999-12-30"),
        ("week", [], "2026-06-05", "2026-06-09"),
    ],
)
def test_trend_chart_data_accepts_valid_ordered_date_bounds(
    granularity: str, pts: list[tuple[str, float | None]], start_date: str, end_date: str
) -> None:
    parsed = TrendChartData.model_validate(
        _trend_payload(pts, granularity=granularity, start_date=start_date, end_date=end_date)
    )
    assert (parsed.start_date, parsed.end_date) == (
        date.fromisoformat(start_date),
        date.fromisoformat(end_date),
    )


@pytest.mark.parametrize(
    ("granularity", "pts", "start_date", "end_date"),
    [
        # Incomplete pair & reversed order
        ("week", [("2026-W23", 100.0)], "2026-06-05", _UNSET),
        ("week", [("2026-W23", 100.0)], _UNSET, "2026-06-05"),
        ("week", [("2026-W23", 100.0)], "2026-06-05", None),
        ("week", [("2026-W23", 100.0)], "2026-06-09", "2026-06-05"),
        # Non-strict / non-real dates & unrepresentable Singapore UTC bounds
        ("week", [("2026-W09", 100.0)], "2026-02-29", "2026-03-01"),
        ("week", [("2026-W23", 100.0)], "2026-06-05T00:00:00", "2026-06-05"),
        ("week", [("2026-W23", 100.0)], "2026-6-5", "2026-06-05"),
        ("week", [("2026-W23", 100.0)], "2026-06-0\u0661", "2026-06-05"),
        ("week", [("2026-W23", 100.0)], datetime(2026, 6, 5), "2026-06-05"),
        ("week", [("2026-W23", 100.0)], 1780272000, 1780272000),
        ("week", [("2026-W23", 100.0)], True, "2026-06-05"),
        ("week", [("0001-W01", 100.0)], "0001-01-01", "0001-01-02"),
        ("week", [("9999-W52", 100.0)], "9999-12-30", "9999-12-31"),
        # Outside window, missing, duplicate, unordered, or non-canonical/unpadded buckets
        ("week", [("2026-W22", 100.0), ("2026-W23", 100.0)], "2026-06-05", "2026-06-09"),
        ("day", [("2026-06-10", 100.0)], "2026-06-05", "2026-06-05"),
        ("month", [("2026-04", 100.0), ("2026-05", 100.0)], "2026-05-28", "2026-06-03"),
        ("week", [("2026-W23", 25100.0)], "2026-06-05", "2026-06-09"),
        ("week", [("2026-W23", 100.0), ("2026-W23", 200.0)], "2026-06-05", "2026-06-09"),
        ("day", [("2026-06-06", 200.0), ("2026-06-05", 100.0)], "2026-06-05", "2026-06-06"),
        ("week", [("2026-W24", 200.0), ("2026-W23", 100.0)], "2026-06-05", "2026-06-09"),
        ("month", [("2026-06", 200.0), ("2026-05", 100.0)], "2026-05-28", "2026-06-03"),
        ("week", [("2025-W53", 100.0)], "2025-12-29", "2025-12-31"),
        ("week", [("1-W01", 100.0)], "0001-01-02", "0001-01-02"),
        ("month", [("2026-5", 100.0)], "2026-05-01", "2026-05-05"),
        ("week", [("2026-06-05", 100.0)], "2026-06-05", "2026-06-05"),
    ],
)
def test_trend_chart_data_rejects_invalid_date_bounds(
    granularity: str, pts: list[tuple[str, float | None]], start_date: object, end_date: object
) -> None:
    with pytest.raises(ValidationError):
        TrendChartData.model_validate(
            _trend_payload(pts, granularity=granularity, start_date=start_date, end_date=end_date)
        )


def test_trend_chart_validation_avoids_unbounded_range_expansion() -> None:
    started = time.perf_counter()
    for granularity, sample in (("day", "2026-06-05"), ("week", "2026-W23"), ("month", "2026-06")):
        with pytest.raises(ValidationError):
            TrendChartData.model_validate(
                _trend_payload(
                    [(sample, 100.0)],
                    granularity=granularity,
                    start_date="0001-01-02",
                    end_date="9999-12-30",
                )
            )
    empty = TrendChartData.model_validate(
        _trend_payload([], granularity="day", start_date="0001-01-02", end_date="9999-12-30")
    )
    assert (empty.start_date, empty.end_date) == (date(1, 1, 2), date(9999, 12, 30))
    assert time.perf_counter() - started < 0.2


def _counted(
    granularity: str, pts: list[tuple[str, float | None, object]], *dates: str
) -> dict[str, Any]:
    window = dict(zip(("start_date", "end_date"), dates, strict=True)) if dates else {}
    data = _trend_payload(
        [(b, v) for b, v, _ in pts], metric="Sleep", unit="hours", granularity=granularity, **window
    )
    for point, (_, _, count) in zip(data["series"], pts, strict=True):
        if count is not _UNSET:
            point["record_start_days"] = count
    return data


@pytest.mark.parametrize(
    ("granularity", "pts", "dates"),
    [
        # Partial first and last buckets cap the count at their days in the window.
        ("week", [("2026-W23", 7.5, 3)], ("2026-06-05", "2026-06-07")),
        ("month", [("2026-05", 9.0, 4), ("2026-06", 8.0, 3)], ("2026-05-28", "2026-06-03")),
        ("month", [("2024-02", 9.0, 29)], ("2024-02-01", "2024-02-29")),
        ("week", [("9999-W52", 1.0, 4)], ("9999-12-27", "9999-12-30")),
        ("week", [("2026-W23", 0.0, 7), ("2026-W24", None, _UNSET)], ()),
        ("month", [("2026-01", 1.0, 31)], ()),
    ],
)
def test_record_start_days_accepts_counts_within_each_bucket(
    granularity: str, pts: list[tuple[str, float | None, object]], dates: tuple[str, ...]
) -> None:
    payload = _counted(granularity, pts, *dates)
    envelope = ChatResponse(template_id="trend_chart", data=payload, narrative="")
    assert envelope.data["series"] == payload["series"]


@pytest.mark.parametrize(
    ("granularity", "pts", "dates"),
    [
        ("day", [("2026-06-05", 7.5, 1)], ("2026-06-05", "2026-06-05")),
        ("week", [("2026-W23", None, 1)], ("2026-06-01", "2026-06-07")),
        *[("week", [("2026-W23", 7.5, bad)], ()) for bad in (0, -1, True, "2", 2.0)],
        ("week", [("2026-W23", 7.5, 4)], ("2026-06-05", "2026-06-07")),
        ("month", [("2026-05", 9.0, 5), ("2026-06", 8.0, 3)], ("2026-05-28", "2026-06-03")),
        ("month", [("2026-02", 9.0, 29)], ("2026-02-01", "2026-02-28")),
        ("week", [("2026-W23", 7.5, 8)], ()),
        ("month", [("2026-06", 7.5, 32)], ()),
    ],
)
def test_record_start_days_rejects_impossible_counts(
    granularity: str, pts: list[tuple[str, float | None, object]], dates: tuple[str, ...]
) -> None:
    with pytest.raises(ValidationError):
        TrendChartData.model_validate(_counted(granularity, pts, *dates))


def test_record_start_days_leave_legacy_text_and_facts_unchanged() -> None:
    legacy = _counted("week", [("2026-W23", 7.5, _UNSET)], "2026-06-01", "2026-06-07")
    counted = _counted("week", [("2026-W23", 7.5, 1)], "2026-06-01", "2026-06-07")
    unknown = _counted("week", [("2026-W23", 7.5, None)], "2026-06-01", "2026-06-07")
    # Older answers and explicit nulls stay unknown and keep their exact wire shape and CLI output.
    for payload in (legacy, unknown):
        assert ChatResponse(template_id="trend_chart", data=payload, narrative="").data == legacy
    assert narration_facts("trend_chart", counted) == narration_facts("trend_chart", legacy)
    question = "Show weekly sleep from 1 to 7 June 2026"
    legacy_text = _render_trend(legacy, question=question)
    assert _render_trend(unknown, question=question) == legacy_text
    assert (
        "Some days may have no records." in legacy_text and "Records started on" not in legacy_text
    )
    assert _render_trend(counted, question=question) == (
        "You: Show weekly sleep from 1 to 7 June 2026\nSleep records (total)\n"
        "  1\u20137 Jun 2026   7 h 30 min · Records started on 1 of 7 days.\n"
        "Records are grouped by start date and can include time awake or in bed. This\n"
        "does not measure time asleep."
    )


_SLEEP_CAUTION = "Some days may have no records."
_SLEEP_UNAVAILABLE = "Count of start dates unavailable."
_RAW_PROBE = "3; SELECT * FROM records"
_MAY_JUN = ("2026-05-28", "2026-06-03")


def _raw_trend(data: dict[str, Any], question: str = "Sleep") -> str:
    resp = ChatResponse.model_construct(
        template_id="trend_chart", data=data, narrative="", metadata=ResponseMetadata()
    )
    return render_response(resp, question=question)


def _assert_sleep_cli(
    data: dict[str, Any], *, wants_caution: bool, expected: tuple[str, ...], raw: bool = False
) -> str:
    out = _raw_trend(data) if raw else _render_trend(data, question="Sleep")
    for token in expected:
        assert token in out
    assert (_SLEEP_CAUTION in out) is wants_caution
    assert out.count("does not measure time asleep.") == 1
    assert max(len(line) for line in out.splitlines()) <= 80
    return out


@pytest.mark.parametrize(
    ("granularity", "pts", "dates", "expected"),
    [
        (
            "month",
            [("2026-05", 197.5, 27)],
            ("2026-05-01", "2026-05-31"),
            ("1\u201331 May 2026   197 h 30 min · Records started on 27 of 31 days.",),
        ),
        (
            "month",
            [("2024-02", 180.0, 29)],
            ("2024-02-01", "2024-02-29"),
            ("Records started on 29 of 29 days.",),
        ),
        (
            "week",
            [("2026-W22", 29.5, 4), ("2026-W23", None, _UNSET)],
            _MAY_JUN,
            (
                "28\u201331 May 2026 (partial week)   29 h 30 min"
                " · Records started on 4 of 4 days.",
                "1\u20133 Jun 2026 (partial week)     no data\n",
            ),
        ),
        (
            "week",
            [("2026-W23", 0.0, 1), ("2026-W24", 42.0, 6)],
            ("2026-06-07", "2026-06-14"),
            (
                "7 Jun 2026 (partial week)   0 min · Records started on 1 of 1 day.",
                "8\u201314 Jun 2026               42 h · Records started on 6 of 7 days.",
            ),
        ),
        (
            "week",
            [("2026-W01", 40.0, 6), ("2026-W02", 14.0, 2)],
            ("2025-12-30", "2026-01-06"),
            (
                "30 Dec 2025 to 4 Jan 2026 (partial week)   40 h\n"
                "    Records started on 6 of 6 days.",
                "5\u20136 Jan 2026 (partial week)                14 h\n"
                "    Records started on 2 of 2 days.",
            ),
        ),
    ],
)
def test_cli_sleep_record_start_days_valid_and_wrapping(
    granularity: str,
    pts: list[tuple[str, float | None, object]],
    dates: tuple[str, str],
    expected: tuple[str, ...],
) -> None:
    out = _assert_sleep_cli(
        _counted(granularity, pts, *dates), wants_caution=False, expected=expected
    )
    assert _SLEEP_UNAVAILABLE not in out


def test_cli_sleep_record_start_days_mixed_series_and_wrapping() -> None:
    _assert_sleep_cli(
        _counted("week", [("2026-W22", 29.5, 4), ("2026-W23", 7.5, _UNSET)], *_MAY_JUN),
        wants_caution=True,
        expected=(
            "28\u201331 May 2026 (partial week)   29 h 30 min · Records started on 4 of 4 days.",
            f"1\u20133 Jun 2026 (partial week)     7 h 30 min · {_SLEEP_UNAVAILABLE}",
        ),
    )
    _assert_sleep_cli(
        _counted(
            "week",
            [("2026-W01", 40.0, 6), ("2026-W02", None, _UNSET), ("2026-W03", 0.0, _UNSET)],
            "2025-12-30",
            "2026-01-18",
        ),
        wants_caution=True,
        expected=(
            "30 Dec 2025 to 4 Jan 2026 (partial week)   40 h\n    Records started on 6 of 6 days.",
            "5\u201311 Jan 2026                              no data\n",
            f"12\u201318 Jan 2026                             0 min\n    {_SLEEP_UNAVAILABLE}",
        ),
    )


def test_cli_sleep_record_start_days_omits_unbounded_non_sleep_and_malformed_only() -> None:
    assert _render_trend(_counted("week", [("2026-W23", 7.5, 1)])) == _render_trend(
        _counted("week", [("2026-W23", 7.5, _UNSET)])
    )
    for metric, unit in (("Sleep", "min"), ("Sleep goal", "hours"), ("Steps", "count")):
        data = _trend_payload(
            [("2026-W23", 7.5), ("2026-W24", 8.0)],
            metric=metric,
            unit=unit,
            start_date="2026-06-01",
            end_date="2026-06-14",
        )
        data["series"][0]["record_start_days"] = 3
        out = _render_trend(data, question="Trend")
        assert "Records started on" not in out and _SLEEP_UNAVAILABLE not in out

    legacy = _render_trend(
        _counted("week", [("2026-W23", 7.5, _UNSET)], "2026-06-01", "2026-06-07"), question="Sleep"
    )
    for bad in (_RAW_PROBE, 0, 99, True, 1.5):
        payload = _counted("week", [("2026-W23", 7.5, bad)], "2026-06-01", "2026-06-07")
        assert _raw_trend(payload) == legacy and payload["series"][0]["record_start_days"] == bad
    bad_dates = _counted("week", [("2026-W23", 7.5, _RAW_PROBE)], "2026-06-09", "2026-06-05")
    assert "No answer available. Try a complete question." in _raw_trend(bad_dates)


def test_cli_sleep_record_start_days_soft_retry_keeps_valid_siblings_in_mixed_series() -> None:
    payload = _counted("week", [("2026-W22", 29.5, 4), ("2026-W23", 7.5, _RAW_PROBE)], *_MAY_JUN)
    mixed = _assert_sleep_cli(
        payload,
        wants_caution=True,
        expected=(
            "28\u201331 May 2026 (partial week)   29 h 30 min · Records started on 4 of 4 days.",
            f"1\u20133 Jun 2026 (partial week)     7 h 30 min · {_SLEEP_UNAVAILABLE}",
        ),
        raw=True,
    )
    assert _RAW_PROBE not in mixed
    assert payload["series"][1]["record_start_days"] == _RAW_PROBE


def test_provider_facts_and_projection_unchanged_with_trend_dates() -> None:
    pts = [("2026-W23", 25100.0), ("2026-W24", 20700.0)]
    without_dates = _trend_payload(pts)
    with_dates = _trend_payload(pts, start_date="2026-06-05", end_date="2026-06-09")

    facts_with = narration_facts("trend_chart", with_dates)
    assert facts_with == narration_facts("trend_chart", without_dates)
    assert "start_date" not in facts_with and "end_date" not in facts_with

    proj_with = narration_projection("By week", "get_trend", with_dates, template_id="trend_chart")
    assert proj_with == narration_projection(
        "By week", "get_trend", without_dates, template_id="trend_chart"
    )
    assert "2026-06-05" not in str(proj_with) and "2026-06-09" not in str(proj_with)
    assert (
        deterministic_narrative("trend_chart", facts_with) == "Steps were recorded in all 2 weeks."
    )

    sleep = _trend_payload(
        [("2026-W23", 7.5), ("2026-W24", 7.0)],
        metric="Sleep",
        unit="hours",
        title="Sleep interval coverage",
        start_date="2026-06-05",
        end_date="2026-06-09",
    )
    with pytest.raises(ValueError, match="local"):
        narration_projection(
            "Show weekly sleep from 2026-06-05 to 2026-06-09",
            "get_sleep_trend",
            sleep,
            template_id="trend_chart",
        )


_STEP_NOTE = "Step totals include all sources. Two devices can count the same steps."


def test_cli_labels_partial_weeks_and_sleep_minutes_and_caveat() -> None:
    steps = _render_trend(
        _trend_payload(
            [("2026-W23", 25100.0), ("2026-W24", 20700.0)],
            start_date="2026-06-05",
            end_date="2026-06-09",
        ),
        narrative="Steps were recorded in all 2 weeks.",
    )
    assert steps == (
        "You: By week\nSteps Trend (weekly, 5\u20139 Jun 2026)\n"
        "  5\u20137 Jun 2026   25,100 steps\n  8\u20139 Jun 2026   20,700 steps\n"
        f"{_STEP_NOTE}"
    )

    sleep = _render_trend(
        _trend_payload(
            [("2026-W23", 7.5), ("2026-W24", 7.0)],
            metric="Sleep",
            unit="hours",
            title="Sleep interval coverage",
            start_date="2026-06-05",
            end_date="2026-06-09",
        ),
        question="Show weekly sleep from 2026-06-05 to 2026-06-09",
    )
    for line in (
        "Sleep records (weekly totals, 5\u20139 Jun 2026)",
        "  5\u20137 Jun 2026 (partial week)   7 h 30 min",
        "  8\u20139 Jun 2026 (partial week)   7 h",
        "Records are grouped by start date and can include time awake or in bed.",
        "does not measure time asleep. Some days may have no records.",
    ):
        assert line in sleep
    assert "Week of" not in sleep and "450 min" not in sleep and "420 min" not in sleep


def test_cli_sleep_single_totals_weekly_spans_gaps_and_legacy_dates() -> None:
    def _sleep(
        pts: list[tuple[str, float | None]],
        start: object = _UNSET,
        end: object = _UNSET,
        *,
        granularity: str = "week",
        narrative: str = "",
    ) -> str:
        payload = _trend_payload(
            pts,
            metric="Sleep",
            unit="hours",
            granularity=granularity,
            title="Sleep interval coverage",
            start_date=start,
            end_date=end,
        )
        return _render_trend(payload, narrative=narrative, question="Sleep")

    gaps_note = "Some days may have no records."
    cases = (
        (
            _sleep([("2026-W23", 7.5)], "2026-06-01", "2026-06-07"),
            ("Sleep records (total)\n  1\u20137 Jun 2026   7 h 30 min", gaps_note),
            ("Week of", "partial"),
        ),
        (
            _sleep([("2026-W24", 7.0)], "2026-06-08", "2026-06-10"),
            ("Sleep records (total)\n  8\u201310 Jun 2026 (partial week)   7 h", gaps_note),
            ("Week of",),
        ),
        (
            _sleep([("2026-06-05", 7.5)], "2026-06-05", "2026-06-05", granularity="day"),
            ("Sleep records\n  5 Jun 2026   7 h 30 min", "does not measure time asleep."),
            (gaps_note, "total", "partial"),
        ),
        (
            _sleep([("2026-W23", 7.5)], narrative="Saved legacy prose."),
            ("Sleep records (weekly total)\n  Week of 1 Jun 2026   7 h 30 min", gaps_note),
            ("Saved legacy prose.", "1\u20137 Jun 2026"),
        ),
        (
            _sleep(
                [("2026-06-05", 7.5)],
                "2026-06-05",
                "2026-06-05",
                granularity="day",
                narrative="MEASURED SLEEP INTERVAL COVERAGE.",
            ),
            ("Sleep records\n  5 Jun 2026   7 h 30 min",),
            ("MEASURED SLEEP INTERVAL COVERAGE.", gaps_note, "total", "partial"),
        ),
        (
            _sleep([], "2026-06-01", "2026-06-07", narrative="Custom empty sleep note."),
            (
                "Sleep records (weekly totals, 1\u20137 Jun 2026)",
                "No trend data available. Try a wider date range.",
                gaps_note,
            ),
            ("Custom empty sleep note.",),
        ),
    )
    for rendered, present, absent in cases:
        assert rendered.count("does not measure time asleep.") == 1
        assert all(tok in rendered for tok in present)
        assert all(tok not in rendered for tok in absent)

    may_pts = [
        ("2026-W18", 22.0),
        ("2026-W19", 36.25),
        ("2026-W20", None),
        ("2026-W21", 0.0),
        ("2026-W22", 44.0),
    ]
    may_weekly = _sleep(may_pts, "2026-05-01", "2026-05-31")
    for expected in (
        "Sleep records (weekly totals, 1\u201331 May 2026)",
        "1\u20133 May 2026 (partial week)",
        "22 h",
        "4\u201310 May 2026",
        "36 h 15 min",
        "11\u201317 May 2026",
        "no data",
        "18\u201324 May 2026",
        "0 min",
        "25\u201331 May 2026",
        "44 h",
        "Recorded: 4 of 5 weeks",
        gaps_note,
    ):
        assert expected in may_weekly
    assert "Week of" not in may_weekly


@pytest.mark.parametrize(
    ("granularity", "pts", "start_date", "end_date", "expected_body"),
    [
        ("day", [("2026-06-09", 8900.0)], "2026-06-09", "2026-06-09", "9 Jun 2026   8,900 steps"),
        (
            "week",
            [("2026-W23", 12100.0)],
            "2026-06-05",
            "2026-06-05",
            "Steps Trend (weekly)\n  5 Jun 2026   12,100 steps",
        ),
        (
            "week",
            [("2026-W23", 25100.0)],
            "2026-06-05",
            "2026-06-07",
            "Steps Trend (weekly)\n  5\u20137 Jun 2026   25,100 steps",
        ),
        (
            "month",
            [("2026-06", 45800.0)],
            "2026-06-05",
            "2026-06-09",
            "Steps Trend (monthly)\n  5\u20139 Jun 2026   45,800 steps",
        ),
        (
            "week",
            [("2026-W23", 60154.0)],
            "2026-06-01",
            "2026-06-07",
            "Steps Trend (weekly)\n  Week of 1 Jun 2026   60,154 steps",
        ),
        (
            "month",
            [("2026-06", 240000.0)],
            "2026-06-01",
            "2026-06-30",
            "Steps Trend (monthly)\n  Jun 2026   240,000 steps",
        ),
    ],
)
def test_cli_single_bucket_avoids_redundant_range_clutter(
    granularity: str,
    pts: list[tuple[str, float | None]],
    start_date: str,
    end_date: str,
    expected_body: str,
) -> None:
    rendered = _render_trend(
        _trend_payload(pts, granularity=granularity, start_date=start_date, end_date=end_date),
        narrative="Steps were recorded on 1 day." if granularity == "day" else "",
        question="Q",
    )
    assert rendered == f"You: Q\n{expected_body}\n{_STEP_NOTE}"


@pytest.mark.parametrize(
    ("granularity", "pts", "start_date", "end_date", "expected"),
    [
        (
            "week",
            [("2026-W09", 27266.0), ("2026-W10", 23778.0)],
            "2026-02-26",
            "2026-03-04",
            "Steps Trend (weekly, 26 Feb \u2013 4 Mar 2026)\n"
            "  26 Feb \u2013 1 Mar 2026   27,266 steps\n"
            "  2\u20134 Mar 2026          23,778 steps",
        ),
        (
            "week",
            [("2026-W01", 52485.0), ("2026-W02", 16031.0)],
            "2025-12-30",
            "2026-01-06",
            "Steps Trend (weekly, 30 Dec 2025 to 6 Jan 2026)\n"
            "  30 Dec 2025 to 4 Jan 2026   52,485 steps\n"
            "  5\u20136 Jan 2026                16,031 steps",
        ),
        (
            "month",
            [("2025-12", 31186.0), ("2026-01", 26718.0)],
            "2025-12-28",
            "2026-01-03",
            "Steps Trend (monthly, 28 Dec 2025 to 3 Jan 2026)\n"
            "  28\u201331 Dec 2025   31,186 steps\n"
            "  1\u20133 Jan 2026     26,718 steps",
        ),
        (
            "month",
            [("2024-02", 200000.0)],
            "2024-02-01",
            "2024-02-29",
            "  Feb 2024   200,000 steps",
        ),
        (
            "month",
            [("2024-02", 190000.0)],
            "2024-02-01",
            "2024-02-28",
            "  1\u201328 Feb 2024   190,000 steps",
        ),
        (
            "week",
            [("9999-W52", 100.0)],
            "9999-12-27",
            "9999-12-30",
            "  27\u201330 Dec 9999   100 steps",
        ),
        ("week", [("9999-W52", 100.0)], _UNSET, _UNSET, "  Week of 27 Dec 9999   100 steps"),
        (
            "week",
            [(f"9999-W{w}", None) for w in range(49, 53)],
            "9999-12-06",
            "9999-12-30",
            "  6\u201330 Dec 9999   no data (4 weeks)",
        ),
    ],
)
def test_cli_month_end_leap_year_and_year_boundaries(
    granularity: str,
    pts: list[tuple[str, float | None]],
    start_date: object,
    end_date: object,
    expected: str,
) -> None:
    rendered = _render_trend(
        _trend_payload(pts, granularity=granularity, start_date=start_date, end_date=end_date)
    )
    assert expected in rendered


def test_cli_gaps_truncation_legacy_and_tampered_fallback() -> None:
    interior_gap = _render_trend(
        _trend_payload(
            [
                ("2026-W10", 53.5),
                ("2026-W11", 52.0),
                *((f"2026-W{w}", None) for w in range(12, 16)),
                ("2026-W16", 51.0),
                ("2026-W17", 50.0),
                ("2026-W18", 49.0),
            ],
            metric="Resting HR",
            unit="bpm",
            start_date="2026-03-05",
            end_date="2026-04-28",
        )
    )
    for line in (
        "Resting HR Trend (weekly, 5 Mar \u2013 28 Apr 2026)",
        "  5\u20138 Mar 2026                         54 bpm",
        "  Week of 9 Mar 2026                   52 bpm",
        "  Weeks of 16 Mar 2026 to 6 Apr 2026   no data (4 weeks)",
        "  27\u201328 Apr 2026                       49 bpm",
        "Recorded: 5 of 9 weeks",
    ):
        assert line in interior_gap

    edge_gap = _render_trend(
        _trend_payload(
            [(f"2026-W{w:02d}", None) for w in range(10, 15)],
            metric="Resting HR",
            unit="bpm",
            start_date="2026-03-05",
            end_date="2026-04-02",
        )
    )
    assert "  5 Mar \u2013 2 Apr 2026   no data (5 weeks)" in edge_gap
    assert "Weeks of" not in edge_gap and "Recorded: 0 of 5 weeks" in edge_gap

    month_gap = _render_trend(
        _trend_payload(
            [("2025-12", None), ("2026-01", None), ("2026-02", None), ("2026-03", 52.0)],
            metric="Resting HR",
            unit="bpm",
            granularity="month",
            start_date="2025-12-28",
            end_date="2026-03-10",
        )
    )
    assert "  28 Dec 2025 to 28 Feb 2026   no data (3 months)" in month_gap
    assert "  1\u201310 Mar 2026                52 bpm" in month_gap
    assert "Recorded: 1 of 4 months" in month_gap

    monday_w03 = date.fromisocalendar(2026, 3, 1)
    pts_22 = [
        (
            f"{(d := monday_w03 + timedelta(weeks=i)).isocalendar().year}-"
            f"W{d.isocalendar().week:02d}",
            30000.0 + i * 1000.0,
        )
        for i in range(22)
    ]
    truncated = _render_trend(
        _trend_payload(pts_22, start_date="2026-01-15", end_date="2026-06-09")
    )
    for line in (
        "Steps Trend (weekly, 15 Jan \u2013 9 Jun 2026)",
        "  15\u201318 Jan 2026        30,000 steps",
        "  Week of 19 Jan 2026   31,000 steps",
        "  ... (8 weeks omitted)",
        "  Week of 1 Jun 2026    50,000 steps",
        "  8\u20139 Jun 2026          51,000 steps",
        "Recorded: 22 of 22 weeks",
    ):
        assert line in truncated

    legacy = _render_trend(
        _trend_payload([("2026-W23", 25100.0), ("2026-W24", 20700.0)]),
        metadata=ResponseMetadata(coverage_start="2026-06-05", coverage_end="2026-06-09"),
    )
    assert legacy == (
        "You: By week\nSteps Trend (weekly)\n"
        "  Week of 1 Jun 2026   25,100 steps\n  Week of 8 Jun 2026   20,700 steps\n"
        f"{_STEP_NOTE}"
    )

    empty = _render_trend(
        _trend_payload([], start_date="2026-06-05", end_date="2026-06-09"),
        question="Empty trend",
    )
    assert empty == (
        "You: Empty trend\nSteps Trend (weekly, 5\u20139 Jun 2026)\n"
        "No trend data available. Try a wider date range."
    )

    tampered = ChatResponse(
        template_id="trend_chart",
        data=_trend_payload([("2026-W23", 25100.0), ("2026-W24", 20700.0)]),
        narrative="",
    )
    tampered.data.update({"start_date": "2026-06-09", "end_date": "2026-06-05"})
    fallback_out = render_response(tampered, question="Tampered")
    assert "No answer available. Try a complete question." in fallback_out
    assert "2026-06-09" not in fallback_out and "25,100" not in fallback_out
