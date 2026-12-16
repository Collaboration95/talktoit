"""Model-written prose stays with its own question across caches, history and edits.

A synthetic provider plans an unknown proper noun into an all-running plan and
narrates it. Only an exact repeat of that question may replay the prose; any
answer reused by plan (canonical cache, history, follow-up) uses local wording.
"""

from __future__ import annotations

import json
from unittest.mock import AsyncMock

import duckdb
import pytest

from app.db.data_profile import get_data_profile
from app.llm import cache_keys
from app.llm.local_planner import plan_local_question
from app.models.chat import ChatResponse
from tests.integration import test_cli_database_identity as cli_id

databases = cli_id.databases

SOURCE_Q = "Show my last Zephyrline run"
PLAIN_Q = cli_id.QUESTION  # "Show my last run"
OTHER_Q = "Please show my last run"
REMOTE_PLAN = {"tool_name": "get_last_workout", "arguments": {"activity_type": "Running"}}
PROSE = "Your last Zephyrline run covered 8.5 km in 46 minutes."


def _scripted_provider(gateway, plan=REMOTE_PLAN, prose=PROSE) -> list[str]:
    """Answer planning with a valid plan and narrate the unknown source."""
    stages: list[str] = []

    async def complete(stage, _messages):
        stages.append(stage)
        return json.dumps(plan) if stage == "planning" else prose

    gateway.complete = AsyncMock(side_effect=complete)
    return stages


def _canonical_row(repo) -> str | None:
    key = cache_keys.build_cache_key(
        "canonical",
        REMOTE_PLAN,
        generation_identity=cache_keys.generation_identity(repo.get_provider_config()),
    )
    with repo.session() as conn:
        row = conn.execute(
            "SELECT response_json FROM cache_entries WHERE cache_key = ?", [key]
        ).fetchone()
    return None if row is None else str(row["response_json"])


@pytest.mark.parametrize("channel", ["http", "cli"])
async def test_provider_prose_is_replayed_only_for_its_own_question(databases, channel):
    _repo, _managed, _override, _active, gateway = databases
    stages = _scripted_provider(gateway)

    async def ask(question: str, **options):
        return await cli_id._ask_channel(channel, gateway, question, **options)

    local = await ask(PLAIN_Q, cache_mode="fresh")  # reference only; writes no cache
    assert (
        local.metadata.provenance == "deterministic_local" and "Zephyrline" not in local.narrative
    )

    source = await ask(SOURCE_Q)
    assert (source.metadata.provenance, source.narrative) == ("remote_planned", PROSE)
    assert source.data == local.data
    assert stages == ["planning", "narration"]  # cold: one plan and one narration

    reused = [await ask(question) for question in (PLAIN_Q, OTHER_Q, PLAIN_Q)]
    assert [r.metadata.provenance for r in reused] == ["deterministic_local", "cached", "cached"]
    for answer in reused:
        assert (answer.data, answer.narrative) == (local.data, local.narrative)

    repeat = await ask(SOURCE_Q)  # a legitimate exact repeat keeps its own prose
    assert (repeat.metadata.provenance, repeat.narrative) == ("cached", PROSE)
    assert stages == ["planning", "narration"]  # warm: no further provider calls

    fresh = await ask(SOURCE_Q, cache_mode="fresh")  # fresh bypasses reads and writes
    assert (fresh.metadata.provenance, fresh.narrative) == ("remote_planned", PROSE)
    assert stages == ["planning", "narration"] * 2
    unseen = await ask("Show me my most recent run")  # a new wording reads the canonical slot
    assert (unseen.metadata.provenance, unseen.narrative) == ("cached", local.narrative)


@pytest.mark.parametrize("channel", ["http", "cli"])
async def test_remote_answers_never_replace_the_local_canonical_entry(databases, channel):
    repo, _managed, _override, _active, gateway = databases
    stages = _scripted_provider(gateway)

    async def ask(question: str):
        return await cli_id._ask_channel(channel, gateway, question)

    plain = await ask(PLAIN_Q)
    clean = _canonical_row(repo)
    assert plain.metadata.provenance == "deterministic_local" and clean is not None

    assert (await ask(SOURCE_Q)).narrative == PROSE  # fresh remote answer
    assert (await ask(SOURCE_Q)).narrative == PROSE  # replay of a remote_planned row
    assert (await ask(SOURCE_Q)).narrative == PROSE  # replay of a row re-saved as cached
    assert _canonical_row(repo) == clean
    assert stages == ["planning", "narration"]

    other = await ask(OTHER_Q)
    assert (other.metadata.provenance, other.narrative) == ("cached", plain.narrative)
    assert "Zephyrline" not in (_canonical_row(repo) or "")


@pytest.mark.parametrize("channel", ["http", "cli"])
async def test_saved_prose_entries_are_reworded_for_plan_reuse_and_followups(databases, channel):
    """Canonical rows poisoned before this fix and selected-answer requests reuse data only."""
    repo, _managed, _override, active, gateway = databases
    stages = _scripted_provider(gateway)

    async def ask(question: str, **options):
        return await cli_id._ask_channel(channel, gateway, question, **options)

    local = await ask(PLAIN_Q, cache_mode="fresh")
    cid = repo.create_conversation("Synthetic source", active.id)
    source = await ask(SOURCE_Q, conversation_id=cid)
    assert source.narrative == PROSE
    saved = repo.get_turns(cid)
    # Simulate a canonical row written by the earlier, unguarded write path.
    poisoned = source.model_dump_json(exclude={"metadata": {"turn_id"}})
    key = cache_keys.build_cache_key(
        "canonical",
        REMOTE_PLAN,
        generation_identity=cache_keys.generation_identity(repo.get_provider_config()),
    )
    repo.put_cached_response(key, active.id, poisoned, canonical_plan=REMOTE_PLAN)

    canonical = await ask(OTHER_Q)
    assert (canonical.metadata.provenance, canonical.narrative) == ("cached", local.narrative)

    repo.put_cached_response(key, active.id, poisoned, canonical_plan=REMOTE_PLAN)
    # A selected-answer request skips the exact cache and reads the canonical slot.
    edited = await ask(PLAIN_Q, conversation_id=cid, parent_turn_id=source.metadata.turn_id)
    assert edited.metadata.provenance == "cached"
    assert edited.data == local.data and edited.narrative == local.narrative
    stored = ChatResponse.model_validate_json(repo.get_turns(cid)[-1]["response_json"])
    assert stored.narrative == local.narrative
    assert repo.get_turns(cid)[0] == saved[0]  # the source transcript is untouched
    assert ChatResponse.model_validate_json(saved[0]["response_json"]).narrative == PROSE
    assert stages == ["planning", "narration"]


async def test_history_prose_turn_is_reused_with_local_wording(databases):
    """The only saved turn is provider-narrated, so a history hit must be reworded."""
    repo, managed, _override, active, gateway = databases
    dated_q = "Show my last run from 2026-06-01 to 2026-06-30"
    with duckdb.connect(str(managed), read_only=True) as conn:
        plan = plan_local_question(dated_q, get_data_profile(conn))
    assert plan is not None and plan["tool_name"] == "get_last_workout"
    stages = _scripted_provider(gateway, plan=plan)
    local = await cli_id._ask_channel("http", gateway, dated_q, cache_mode="fresh")
    cid = repo.create_conversation("Synthetic history", active.id)
    source = await cli_id._ask_channel(
        "http",
        gateway,
        "Show my last Zephyrline run from 2026-06-01 to 2026-06-30",
        conversation_id=cid,
    )
    assert (source.metadata.provenance, source.narrative) == ("remote_planned", PROSE)
    saved = repo.get_turns(cid)
    assert len(saved) == 1
    repo.clear_cache()  # only the provider-narrated turn remains

    history = await cli_id._ask_channel("http", gateway, dated_q)
    assert history.metadata.provenance == "semantic_cached"
    assert (history.data, history.narrative) == (local.data, local.narrative)
    assert repo.get_turns(cid) == saved
    assert stages == ["planning", "narration"]


async def test_history_reuse_never_carries_a_provider_title(databases):
    """Semantic matching ignores titles and labels, so reuse needs the whole plan to match."""
    repo, _managed, _override, active, gateway = databases
    summary_q = "Show my training summary from 2026-06-05 to 2026-06-08"
    titled = {
        "tool_name": "get_period_summary",
        "arguments": {"start_date": "2026-06-05", "end_date": "2026-06-08", "title": "Zephyrline"},
    }
    stages = _scripted_provider(gateway, plan=titled, prose="Your Zephyrline block was busy.")
    local = await cli_id._ask_channel("http", gateway, summary_q, cache_mode="fresh")
    cid = repo.create_conversation("Synthetic titled source", active.id)
    source = await cli_id._ask_channel(
        "http",
        gateway,
        "Show my Zephyrline block from 2026-06-05 to 2026-06-08",
        conversation_id=cid,
    )
    # June 5-8 includes strength without distance, so partial totals skip provider narration.
    assert source.metadata.provenance == "remote_planned" and stages == ["planning"]
    assert source.data["title"] == "Zephyrline"  # a provider-chosen title, outside the prose
    repo.clear_cache()

    plain = await cli_id._ask_channel("http", gateway, summary_q)
    assert plain.metadata.provenance == "deterministic_local"
    assert (plain.data, plain.narrative) == (local.data, local.narrative)
    assert "Zephyrline" not in plain.model_dump_json()
    assert stages == ["planning"]


def test_unproven_plan_reuse_is_a_miss():
    from app.llm.cache_policy import reuse_for_plan, shares_plan_text, stored_provenance

    stored = ChatResponse.model_validate(
        {
            "template_id": "workout_card",
            "data": {
                "activity_type": "Running",
                "date": "2026-06-01T00:00:00+00:00",
                "duration_minutes": 30.0,
                "avg_heart_rate": None,
                "max_heart_rate": None,
                "distance_meters": 8500.0,
                "distance_unit": "m",
                "energy_burned_kj": None,
                "elevation_ascent_meters": None,
            },
            "narrative": PROSE,
            "metadata": {"provenance": "remote_planned", "turn_id": "tr_source"},
        }
    )
    raw = stored.model_dump_json()
    lowercase = {"tool_name": "get_last_workout", "arguments": {"activity_type": "running"}}
    other_tool = {"tool_name": "get_recent_workouts", "arguments": {"activity_type": "Running"}}
    for plan, stored_plan, payload in (
        (REMOTE_PLAN, lowercase, raw),  # semantic matching would casefold this to equal
        (other_tool, other_tool, raw),  # the plan cannot produce this template
        (REMOTE_PLAN, None, raw),  # no stored plan to compare
        (REMOTE_PLAN, REMOTE_PLAN, "{truncated"),
        (REMOTE_PLAN, REMOTE_PLAN, raw.replace("workout_card", "step_total")),  # tool mismatch
        (REMOTE_PLAN, REMOTE_PLAN, raw.replace("workout_card", "unregistered_card")),
    ):
        assert reuse_for_plan(payload, stored_plan, plan, None, provenance="cached") is None
    reused = reuse_for_plan(
        raw, {**REMOTE_PLAN, "generation_id": "g"}, REMOTE_PLAN, None, provenance="semantic_cached"
    )
    assert reused is not None and "Zephyrline" not in reused.narrative
    assert (reused.metadata.provenance, reused.metadata.turn_id) == ("semantic_cached", None)
    assert stored_provenance(raw) == "remote_planned" and stored_provenance("[]") == "unknown"
    unlabelled = stored_provenance('{"template_id": "workout_card", "narrative": "x"}')
    assert unlabelled == "unknown" and not shares_plan_text(reused, unlabelled)
    assert not shares_plan_text(reused, "remote_planned")
    assert not shares_plan_text(reused, "cached")  # an earlier replay hides the text's origin
    assert shares_plan_text(reused, "deterministic_local") and shares_plan_text(reused, None)
    assert not shares_plan_text(stored, None)


@pytest.mark.parametrize(
    ("question", "template_id"),
    [
        (PLAIN_Q, "workout_card"),
        ("How many miles was my last run?", "workout_card"),
        ("Show daily steps from 2026-06-01 to 2026-06-03", "trend_chart"),
        ("How many steps did I take from 2026-06-01 to 2026-06-03?", "step_total"),
        ("Show daily sleep from 2026-06-01 to 2026-06-10", "trend_chart"),
        ("Show my training summary from 2026-06-05 to 2026-06-08", "period_summary"),
        ("How many miles did I ride in June 2026?", "period_summary"),
        ("Show my last 2 workouts", "recent_workouts"),
        ("Show my longest five runs", "ranked_list"),
        ("Top two runs by distance", "ranked_list"),
        ("Compare my running this month vs last month", "comparison"),
        ("Compare my steps this week with last week", "comparison"),
    ],
)
async def test_plan_wording_matches_a_fresh_local_answer(databases, question, template_id):
    """Rewording reused data reproduces exactly what the local path would say."""
    from app.llm.local_presentation import plan_narrative

    _repo, managed, _override, _active, gateway = databases
    fresh = await cli_id._ask_channel("cli", gateway, question, cache_mode="fresh")
    assert (fresh.template_id, fresh.metadata.provenance) == (template_id, "deterministic_local")
    with duckdb.connect(str(managed), read_only=True) as conn:
        profile = get_data_profile(conn)
    plan = plan_local_question(question, profile)
    assert plan is not None
    stored = ChatResponse.model_validate_json(fresh.model_dump_json())
    assert plan_narrative(plan, stored.template_id, stored.data, profile) == fresh.narrative
    gateway.complete.assert_not_awaited()


@pytest.mark.parametrize("channel", ["http", "cli"])
async def test_step_total_plan_reuse_preserves_text_coverage_and_parent(databases, channel):
    """Step totals register in RESULT_NARRATIVES and reuse data/coverage across wordings."""
    from app.llm.answer_facts import step_total_narrative

    repo, _managed, _override, active, gateway = databases
    cid = repo.create_conversation("Synthetic step total reuse", active.id)

    async def ask(question: str, **options):
        return await cli_id._ask_channel(channel, gateway, question, **options)

    first = await ask(
        "How many steps did I take from 2026-06-01 to 2026-06-03?", conversation_id=cid
    )
    assert (first.template_id, first.metadata.provenance) == ("step_total", "deterministic_local")
    assert first.narrative == step_total_narrative(first.data)
    assert first.data["start_date"] == "2026-06-01" and first.data["end_date"] == "2026-06-03"
    assert first.data["requested_days"] == 3 and first.data["observed_days"] > 0
    saved_parent = repo.get_turns(cid)[0]

    reworded = await ask("Show my total steps from 2026-06-01 to 2026-06-03")
    assert (reworded.template_id, reworded.metadata.provenance) == ("step_total", "cached")
    assert (reworded.data, reworded.narrative) == (first.data, first.narrative)

    parent_scoped = await ask(
        "Total step count from 2026-06-01 to 2026-06-03",
        conversation_id=cid,
        parent_turn_id=first.metadata.turn_id,
    )
    assert (parent_scoped.template_id, parent_scoped.metadata.provenance) == (
        "step_total",
        "cached",
    )
    assert (parent_scoped.data, parent_scoped.narrative) == (first.data, first.narrative)
    assert repo.get_turns(cid)[0] == saved_parent

    if channel == "http":
        repo.clear_cache()
        history = await ask("What were my total steps from 2026-06-01 to 2026-06-03?")
        assert (history.template_id, history.metadata.provenance) == (
            "step_total",
            "semantic_cached",
        )
        assert (history.data, history.narrative) == (first.data, first.narrative)
        assert repo.get_turns(cid)[0] == saved_parent
    gateway.complete.assert_not_awaited()
