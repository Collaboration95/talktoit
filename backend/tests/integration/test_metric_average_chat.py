"""Averages over HTTP and the CLI share one local answer, reworded reuse and source refusals."""

from __future__ import annotations

import pytest

from app.llm.local_planner import SOURCE_CLARIFICATION
from app.models.templates import MetricAverageData
from tests.integration import test_cli_database_identity as cli_id

databases = cli_id.databases

FIRST = "How many steps did I take on average from 2026-06-01 to 2026-06-07?"
REWORDED = "Average daily steps from 2026-06-01 to 2026-06-07"
EXPECTED_WEEK = {
    "metric_id": "steps",
    "start_date": "2026-06-01",
    "end_date": "2026-06-07",
    "mean": 60154.0 / 7,
    "value_basis": "observed_day_mean",
    "observed_days": 7,
    "requested_days": 7,
    "total_steps": 60154.0,
    "zero_days": 0,
}
SOURCE_VARIANTS = (
    "Average steps from my Apple Watch last week",
    "What is the average daily steps from my Apple Watch last week?",
    "My watch daily average steps last week",
)


async def test_a_fresh_average_is_reused_for_a_rewording_with_local_wording(databases):
    repo, _managed, _override, active, gateway = databases
    cid = repo.create_conversation("Synthetic averages", active.id)
    first = await cli_id._ask_channel(
        "http", gateway, FIRST, conversation_id=cid, cache_mode="fresh"
    )
    assert first.template_id == "metric_average"
    assert first.metadata.provenance == "deterministic_local"
    validated = MetricAverageData.model_validate(first.data)
    assert validated.model_dump(mode="json") == EXPECTED_WEEK
    assert validated.mean == 8593.42857142857
    # A fresh answer writes no cache, so only its saved plan lets a rewording reuse it.
    reused = await cli_id._ask_channel("http", gateway, REWORDED)
    assert reused.metadata.provenance == "semantic_cached"
    assert MetricAverageData.model_validate(reused.data).model_dump(mode="json") == EXPECTED_WEEK
    # The CLI has no semantic reuse, so it measures again and says the same.
    local = await cli_id._ask_channel("cli", gateway, REWORDED, cache_mode="fresh")
    assert local.metadata.provenance == "deterministic_local"
    assert reused.data == local.data == first.data == EXPECTED_WEEK
    assert reused.narrative == local.narrative == first.narrative
    gateway.complete.assert_not_awaited()


async def test_default_average_writes_and_replays_exact_cached_answer(databases):
    *_rest, gateway = databases
    first = await cli_id._ask_channel("http", gateway, FIRST)
    assert first.template_id == "metric_average"
    assert first.metadata.provenance == "deterministic_local"
    assert MetricAverageData.model_validate(first.data).model_dump(mode="json") == EXPECTED_WEEK
    exact = await cli_id._ask_channel("http", gateway, FIRST)
    assert exact.template_id == "metric_average"
    assert exact.metadata.provenance == "cached"
    assert MetricAverageData.model_validate(exact.data).model_dump(mode="json") == EXPECTED_WEEK
    assert exact.data == first.data == EXPECTED_WEEK
    assert exact.narrative == first.narrative
    gateway.complete.assert_not_awaited()


@pytest.mark.parametrize("channel", ["http", "cli"])
@pytest.mark.parametrize("question", SOURCE_VARIANTS)
async def test_a_source_scoped_average_is_refused_on_every_ask(databases, channel, question):
    *_rest, gateway = databases
    for _ in range(2):
        reply = await cli_id._ask_channel(channel, gateway, question)
        assert reply.template_id == "fallback"
        assert reply.model_dump(mode="json")["data"]["text"] == SOURCE_CLARIFICATION
    gateway.complete.assert_not_awaited()
