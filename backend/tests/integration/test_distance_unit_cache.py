"""Miles and km answers stay separate across HTTP, CLI, caches, history and edits."""

from __future__ import annotations

import json

import pytest

from app.cli.render import render_response
from app.llm import cache_keys
from tests.integration import test_cli_database_identity as cli_id

databases = cli_id.databases

MILES_Q = "How many miles did I ride in June 2026?"
KM_Q = "How many km did I ride in June 2026?"
# sample.xml has one 45 km, 120-minute ride and one 8.5 km, 45.5-minute run in June 2026.
MILES = "· Cycling · You recorded 1 workout totaling 28 mi (45 km) and 120 min."
KM = "· Cycling · You recorded 1 workout totaling 45 km and 120 min."
RUN_MILES = "You recorded 1 workout totaling 5.3 mi (8.5 km) and 46 min."
RUN_KM = "You recorded 1 workout totaling 8.5 km and 46 min."


@pytest.mark.parametrize("channel", ["http", "cli"])
@pytest.mark.parametrize("first", [MILES_Q, KM_Q])
async def test_miles_and_km_never_share_exact_or_canonical_answers(
    databases, monkeypatch, channel, first
):
    _repo, _managed, _override, _active, gateway = databases
    take = cli_id._instrument_answer_path(monkeypatch, gateway)

    async def ask(question: str):
        return await cli_id._ask_channel(channel, gateway, question)

    answers = {}
    for question in (first, KM_Q if first == MILES_Q else MILES_Q):
        answers[question] = await ask(question)
        assert answers[question].metadata.provenance == "deterministic_local"
    assert answers[MILES_Q].narrative.endswith(MILES)
    assert answers[KM_Q].narrative.endswith(KM)
    # The payload is the same recorded summary; only the local sentence differs.
    assert answers[MILES_Q].data == answers[KM_Q].data
    assert "28 mi (45 km)" in render_response(answers[MILES_Q], question=MILES_Q)

    for question, other in (
        (MILES_Q, "How many miles have I biked in June 2026?"),
        (KM_Q, "How many kilometers did I ride in June 2026?"),
    ):
        for wording in (question, other):  # exact, then canonical reuse within one unit
            again = await ask(wording)
            assert again.metadata.provenance == "cached"
            assert again.narrative == answers[question].narrative
    take()


async def test_semantic_history_reuses_only_the_same_unit(databases, monkeypatch):
    repo, _managed, _override, active, gateway = databases
    take = cli_id._instrument_answer_path(monkeypatch, gateway)
    conversation = repo.create_conversation("Miles", active.id)
    miles = await cli_id._ask_channel("http", gateway, MILES_Q, conversation_id=conversation)
    repo.clear_cache()  # Only history remains, so any reuse is a semantic candidate.

    km = await cli_id._ask_channel("http", gateway, KM_Q)
    assert km.metadata.provenance == "deterministic_local"
    assert "mi" not in km.narrative.split()

    repo.clear_cache()
    same_unit = await cli_id._ask_channel("http", gateway, MILES_Q.rstrip("?"))
    assert same_unit.metadata.provenance == "semantic_cached"
    assert same_unit.narrative == miles.narrative
    take()


@pytest.mark.parametrize("channel", ["http", "cli"])
async def test_edits_keep_the_unit_and_saved_km_turns_replay_unchanged(
    databases, monkeypatch, channel
):
    repo, _managed, _override, active, gateway = databases
    take = cli_id._instrument_answer_path(monkeypatch, gateway)

    async def ask(question: str, cid: str, parent: str | None):
        return await cli_id._ask_channel(
            channel, gateway, question, conversation_id=cid, parent_turn_id=parent
        )

    cid = repo.create_conversation("Miles parent", active.id)
    parent = await ask(MILES_Q, cid, None)
    runs = await ask("Only runs", cid, parent.metadata.turn_id)
    assert runs.narrative.endswith(RUN_MILES)
    saved = json.loads(repo.get_turn(runs.metadata.turn_id)["canonical_plan_json"])
    assert saved["arguments"]["distance_unit"] == "mi"
    # A comparison has no display unit; it is labelled in its recorded km.
    prior = await ask("Compare to the previous period", cid, parent.metadata.turn_id)
    assert prior.template_id == "comparison" and "mi" not in prior.narrative.split()

    # A turn saved before miles were honoured keeps its km scope when edited.
    legacy_cid = repo.create_conversation("Saved km answer", active.id)
    km = await cli_id._ask_channel(channel, gateway, KM_Q)
    legacy_plan = {
        "tool_name": "get_period_summary",
        "arguments": {
            "start_date": "2026-06-01",
            "end_date": "2026-06-30",
            "activity_type": "Cycling",
        },
    }
    legacy_id = repo.add_completed_turn(
        legacy_cid,
        MILES_Q,
        km.model_dump_json(exclude={"metadata": {"turn_id"}}),
        "default",
        "deterministic_local",
        cache_keys.snapshot_plan(legacy_plan),
    )
    before = repo.get_turns(legacy_cid)
    legacy_runs = await ask("Only runs", legacy_cid, legacy_id)
    assert legacy_runs.narrative.endswith(RUN_KM)
    assert repo.get_turns(legacy_cid)[0] == before[0]
    take()
