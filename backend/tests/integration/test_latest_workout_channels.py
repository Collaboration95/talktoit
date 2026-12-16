"""One value of the latest workout is a workout card on HTTP and CLI, fresh and cached."""

from __future__ import annotations

from pathlib import Path
from unittest.mock import AsyncMock, Mock

import duckdb
import pytest

from app.cli import chat as chat_cli
from app.db.dataset_lifecycle import DatasetLifecycle
from app.db.schema import SQL_CREATE_TABLES
from app.state.app_state import AppStateRepository
from tests.integration.test_cli_database_identity import _ask_channel

_TABLES = (
    "records record_metadata hrv_beats workouts workout_events "
    "workout_statistics workout_routes workout_metadata activity_summaries"
).split()
# A 58-minute run, then a 28-minute run: only "long run" may skip the shorter one.
_WORKOUTS = [
    (1, "Running", 58.0, "2026-05-17 01:00:00"),
    (2, "Running", 28.0, "2026-05-18 01:00:00"),
    (3, "HKWorkoutActivityTypeCycling", 90.0, "2026-05-20 01:00:00"),
]
_SPAN = "from 2026-05-15 to 2026-05-20"


@pytest.fixture
def gateway(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Mock:
    db_path = tmp_path / "managed.duckdb"
    monkeypatch.setenv("TTI_DB_PATH", str(db_path))
    monkeypatch.setenv("TTI_APP_STATE_PATH", str(tmp_path / "state.sqlite"))
    source = tmp_path / "synthetic.txt"
    source.write_text("Synthetic runs and one ride, 17 to 20 May 2026.")
    repo, lifecycle = AppStateRepository(), DatasetLifecycle(db_path)
    with lifecycle.writer_lock():
        staging = lifecycle.new_staging()
        with duckdb.connect(str(staging)) as conn:
            conn.execute(SQL_CREATE_TABLES)
            conn.executemany(
                "INSERT INTO workouts(id, activity_type, duration, duration_unit, source_name, "
                "start_date, end_date) VALUES (?, ?, ?, 'min', 'synthetic-only', ?, ?)",
                [(*row, row[3]) for row in _WORKOUTS],
            )
        dataset = repo.build_file_manifest(
            source,
            parser_version="synthetic",
            schema_version="1",
            worker_count=1,
            coverage_start="2026-05-17",
            coverage_end="2026-05-20",
            counts=dict.fromkeys(_TABLES, 0) | {"workouts": len(_WORKOUTS)},
        )
        lifecycle.activate(staging, dataset, tmp_path, repo)

    deny = AsyncMock(side_effect=AssertionError("provider call denied"))
    client = Mock()
    client.chat.completions.create = deny
    monkeypatch.setattr(chat_cli, "_ensure_local_server", Mock(side_effect=AssertionError))
    stub = Mock(client=client, model="denied", complete=deny)
    monkeypatch.setattr(chat_cli, "get_gateway_for_config", lambda _config: stub)
    return stub


@pytest.mark.parametrize("channel", ["http", "cli"])
@pytest.mark.parametrize(
    ("question", "template", "expected"),
    [
        (f"How many minutes was my last run {_SPAN}?", "workout_card", ("Running", 28.0)),
        (f"How long was my last run {_SPAN}?", "workout_card", ("Running", 28.0)),
        (f"How long was my last long run {_SPAN}?", "workout_card", ("Running", 58.0)),
        ("How many km was my last ride in May 2026?", "workout_card", ("Cycling", 90.0)),
        ("And my latest ride?", "workout_card", ("Cycling", 90.0)),
        ("How many calories did my last run burn?", "fallback", "kilojoules (kJ)"),
        ("How many runs did I do in May 2026?", "period_summary", None),
    ],
)
async def test_latest_workout_values_stay_local_fresh_and_cached(
    gateway: Mock, channel: str, question: str, template: str, expected: object
) -> None:
    fresh = await _ask_channel(channel, gateway, question)
    cached = await _ask_channel(channel, gateway, question)
    assert fresh.template_id == template
    if template == "workout_card":
        assert (fresh.data["activity_type"], fresh.data["duration_minutes"]) == expected
    elif template == "fallback":
        assert fresh.data["reason"] == "clarification_needed"
        assert str(expected) in fresh.data["text"]
    if template != "fallback":
        assert fresh.metadata.provenance == "deterministic_local"
        assert cached.metadata.provenance == "cached" and cached.data == fresh.data
    gateway.complete.assert_not_awaited()


@pytest.mark.parametrize("channel", ["http", "cli"])
@pytest.mark.parametrize(
    ("question", "reason", "expected_text"),
    [
        (
            "Show my last ride on 2026-05-18",
            "no_matching_data",
            "No matching cycling workout found. Try a wider date range or another workout type.",
        ),
        (
            "What was the weather like during my last run?",
            "unsupported",
            "I can't answer that workout question. Try “Show my last run” for a summary.",
        ),
        (
            "Show my last run and my last ride",
            "clarification_needed",
            (
                "I can show your latest run, ride, session or workout (date, duration, distance, "
                "heart rate, energy and elevation when recorded). Ask about one workout at a time. "
                "Try “How long was my last run?” or “Show my last ride last month”."
            ),
        ),
    ],
)
async def test_latest_workout_fallbacks_stay_safe_across_channels(
    gateway: Mock, channel: str, question: str, reason: str, expected_text: str
) -> None:
    from app.cli.render import render_response

    response = await _ask_channel(channel, gateway, question)
    assert (response.template_id, response.data["reason"]) == ("fallback", reason)
    assert response.data["text"] == expected_text
    assert response.narrative == ""
    assert response.metadata.followup_suggestions == []
    rendered = render_response(response, question=question)
    assert expected_text in " ".join(rendered.split()) and "..." not in rendered
    gateway.complete.assert_not_awaited()
