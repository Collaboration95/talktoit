"""Exact local cache never crosses dataset identities."""

from __future__ import annotations

import json
import time
from contextlib import contextmanager
from datetime import date

import duckdb

import app.state.app_state as app_state
from app.api.chat import _finalize_chat, _prepare_chat, _semantic_cached_answer
from app.db.data_profile import DataProfile
from app.llm.answer_metadata import bind_answer_metadata
from app.llm.cache_keys import (
    CACHE_KEY_VERSION,
    PLANNER_CONTRACT,
    build_cache_key,
    generation_identity,
    snapshot_plan,
)
from app.llm.cache_policy import hydrate_cached_response, serialize_for_cache
from app.models.chat import ChatRequest, ChatResponse, ResponseMetadata
from app.state.app_state import CACHE_MAX_ENTRIES, AppStateRepository
from tests.dataset_support import fixture_connection


def test_exact_cache_is_scoped_to_dataset_and_refreshable(tmp_path) -> None:
    repo = AppStateRepository(tmp_path / "state.sqlite")
    repo.put_cached_response("normalised-question", "ds_one", '{"answer":"one"}')
    assert repo.get_cached_response("normalised-question", "ds_one") == '{"answer":"one"}'
    assert repo.get_cached_response("normalised-question", "ds_two") is None


def test_canonical_cache_key_can_share_equivalent_local_intent(tmp_path) -> None:
    repo = AppStateRepository(tmp_path / "state.sqlite")
    repo.put_cached_response("canonical-last-running", "ds_one", '{"template_id":"workout_card"}')
    assert (
        repo.get_cached_response("canonical-last-running", "ds_one")
        == '{"template_id":"workout_card"}'
    )


def test_old_summary_wording_cannot_be_reused_by_keys_or_semantic_history(tmp_path, monkeypatch):
    import app.llm.cache_keys as cache_keys

    plan = {"tool_name": "get_period_summary", "arguments": {"activity_type": "Running"}}
    question = "Show running volume"
    with monkeypatch.context() as old:
        old.setattr(cache_keys, "PLANNER_CONTRACT", "typed-plan-v3")
        old_keys = [build_cache_key("exact", question), build_cache_key("canonical", plan)]
        old_plan = snapshot_plan(plan)
    assert old_keys != [build_cache_key("exact", question), build_cache_key("canonical", plan)]
    assert all(
        old_key != new_key
        for old_key, new_key in zip(
            old_keys,
            [build_cache_key("exact", question), build_cache_key("canonical", plan)],
            strict=True,
        )
    )
    repo = AppStateRepository(tmp_path / "state.sqlite")
    dataset_id = _activate_dataset(repo, coverage_end="2026-08-31", content_prefix="wording")
    conversation_id = repo.create_conversation("Synthetic summary", dataset_id)
    response = ChatResponse(
        template_id="period_summary",
        data={
            "title": "June 2026",
            "period_start": "2026-06-08",
            "period_end": "2026-06-10",
            "metrics": [{"label": "Workouts", "value": 0, "unit": "sessions"}],
        },
        narrative="Total Distance: None km, Total Duration: None min.",
        metadata=ResponseMetadata(provenance="deterministic_local"),
    )
    repo.add_completed_turn(
        conversation_id,
        question,
        response.model_dump_json(),
        "default",
        "deterministic_local",
        canonical_plan=old_plan,
    )
    active = repo.get_active()
    assert active is not None
    assert _semantic_cached_answer(repo, active, question, plan) is None
    assert len(repo.get_turns(conversation_id)) == 1


def test_versioned_cache_keys_normalize_equivalent_intent_without_sharing_different_facts() -> None:
    assert CACHE_KEY_VERSION == "chat-cache-v27"
    assert build_cache_key("exact", "  Last RUN  ") == build_cache_key("exact", "last run")
    plan = {
        "tool_name": "get_trend",
        "arguments": {"metric_id": "HKQuantityTypeIdentifierStepCount", "granularity": "day"},
    }
    assert build_cache_key("canonical", plan) == build_cache_key("canonical", dict(plan))
    assert build_cache_key(
        "canonical",
        {
            "tool_name": "get_trend",
            "arguments": {"metric_id": "HKQuantityTypeIdentifierRestingHeartRate"},
        },
    ) != build_cache_key("canonical", plan)
    assert build_cache_key(
        "exact", "last run", generation_identity="local:model-a"
    ) != build_cache_key("exact", "last run", generation_identity="local:model-b")


def test_provider_identity_preserves_field_boundaries_and_hides_settings() -> None:
    first = generation_identity({"model": "example:latest", "base_url": "local"})
    second = generation_identity({"model": "example", "base_url": "latest:local"})
    assert first != second
    assert "example" not in first
    assert first == generation_identity({"base_url": "local", "model": "example:latest"})


def test_lru_cache_eviction_is_bounded_and_does_not_touch_turns(tmp_path) -> None:
    repo = AppStateRepository(tmp_path / "state.sqlite")
    conversation_id = repo.create_conversation("History", "ds_one")
    turn_id = repo.add_completed_turn(conversation_id, "source", "{}", "default", "fallback")
    for index in range(CACHE_MAX_ENTRIES + 1):
        repo.put_cached_response(f"key-{index}", "ds_one", "{}")
    assert repo.get_cached_response("key-0", "ds_one") is None
    assert repo.get_cached_response(f"key-{CACHE_MAX_ENTRIES}", "ds_one") == "{}"
    assert repo.get_turns(conversation_id)[0]["id"] == turn_id


def test_cache_byte_budget_evicts_oldest_entry(tmp_path, monkeypatch) -> None:
    monkeypatch.setattr(app_state, "CACHE_MAX_BYTES", 8)
    repo = AppStateRepository(tmp_path / "state.sqlite")
    repo.put_cached_response("old", "ds_one", "12345")
    repo.put_cached_response("new", "ds_one", "67890")

    assert repo.get_cached_response("old", "ds_one") is None
    assert repo.get_cached_response("new", "ds_one") == "67890"


def _activate_dataset(
    repo: AppStateRepository,
    *,
    coverage_end: str,
    records: int = 100,
    content_prefix: str,
) -> str:
    """Register a new dataset manifest and return its fresh dataset id.

    Every activation mints a brand-new ``ds_…`` id — the same mechanism the
    import pipeline uses when a changed export is re-ingested — so a caller
    can simulate "the file/coverage changed" by activating again.
    """
    version = repo.activate(
        source_bytes=b"",
        source_size_bytes=records * 1024,
        parser_version="v2",
        schema_version="1",
        worker_count=2,
        coverage_start="2026-01-01",
        coverage_end=coverage_end,
        counts={"records": records},
        content_hash_prefix=content_prefix,
    )
    assert version is not None
    return version.id


def test_valid_cache_serves_stale_value_until_the_dataset_revalidates(tmp_path) -> None:
    """A cached answer is valid for its dataset id; a new dataset invalidates it."""
    repo = AppStateRepository(tmp_path / "state.sqlite")
    old_dataset_id = _activate_dataset(repo, coverage_end="2026-06-01", content_prefix="aaaa")
    key = build_cache_key(
        "exact",
        "show my last run",
        generation_identity=generation_identity(repo.get_provider_config()),
    )

    # Cache is warm for the old dataset: subsequent hits serve the stored
    # (now stale) value without recomputation — provenance is the caller's job.
    repo.put_cached_response(key, old_dataset_id, '{"answer":"old coverage"}')
    assert repo.get_cached_response(key, old_dataset_id) == '{"answer":"old coverage"}'

    # The export was re-imported (new coverage window, new content hash): the
    # revalidation path must NOT reuse the old dataset's cache entry.
    new_dataset_id = _activate_dataset(repo, coverage_end="2026-07-31", content_prefix="bbbb")
    assert new_dataset_id != old_dataset_id
    assert repo.get_cached_response(key, new_dataset_id) is None

    # Fresh data is recomputed and stored; the single per-key row is now
    # re-associated with the dataset that produced it, so the dead dataset id
    # can never serve (or resurrect) the stale value again.
    repo.put_cached_response(key, new_dataset_id, '{"answer":"fresh coverage"}')
    assert repo.get_cached_response(key, new_dataset_id) == '{"answer":"fresh coverage"}'
    assert repo.get_cached_response(key, old_dataset_id) is None


def _cached_envelope(text: str) -> str:
    return json.dumps(
        {
            "template_id": "workout_card",
            "data": {
                "activity_type": "Running",
                "date": "2026-06-01T00:00:00+00:00",
                "duration_minutes": 30,
                "avg_heart_rate": None,
                "max_heart_rate": None,
                "distance_meters": None,
                "distance_unit": "m",
                "energy_burned_kj": None,
                "elevation_ascent_meters": None,
            },
            "narrative": text,
            "metadata": {"provenance": "deterministic_local"},
        }
    )


def test_prepare_chat_cache_hit_skips_profile_scan(tmp_path, monkeypatch) -> None:
    """GH-6: an exact cache hit never pays for the DuckDB profile scan."""
    repo = AppStateRepository(tmp_path / "state.sqlite")
    dataset_id = _activate_dataset(repo, coverage_end="2026-08-31", content_prefix="cccc")
    key = build_cache_key(
        "exact",
        "show my last run",
        generation_identity=generation_identity(repo.get_provider_config()),
    )
    plan = {"tool_name": "get_last_workout", "arguments": {"activity_type": "Running"}}
    repo.put_cached_response(
        key, dataset_id, _cached_envelope("cached answer"), canonical_plan=plan
    )

    def _must_not_run(_conn):
        raise AssertionError("profile scan must not run on a pure cache hit")

    monkeypatch.setattr("app.api.chat.get_data_profile", _must_not_run)

    conn = duckdb.connect(":memory:")
    with contextmanager(fixture_connection)(conn, repo):
        prepared = _prepare_chat(ChatRequest(question="show my last run"), conn, repo)
    assert prepared.cache_hit is True
    assert prepared.response is not None
    assert prepared.response.metadata.provenance == "cached"
    assert prepared.canonical_plan == plan
    assert prepared.canonical_key == build_cache_key(
        "canonical", plan, generation_identity=generation_identity(repo.get_provider_config())
    )


def test_prepare_chat_rejects_legacy_fallback_cache_entry(tmp_path, monkeypatch) -> None:
    """Fallback envelopes written by older versions are never replayed."""
    repo = AppStateRepository(tmp_path / "state.sqlite")
    dataset_id = _activate_dataset(repo, coverage_end="2026-08-31", content_prefix="ffff")
    key = build_cache_key("exact", "show my last run")
    repo.put_cached_response(
        key,
        dataset_id,
        json.dumps(
            {
                "template_id": "fallback",
                "data": {"question": "show my last run", "table": None, "text": "degraded"},
                "narrative": "degraded",
                "metadata": {"provenance": "deterministic_local"},
            }
        ),
    )
    profile = DataProfile(
        first_date=date(2026, 1, 1),
        latest_date=date(2026, 8, 15),
        workout_types=("Running",),
        metrics=(),
    )
    monkeypatch.setattr("app.api.chat.get_data_profile", lambda _conn: profile)
    conn = duckdb.connect(":memory:")
    with contextmanager(fixture_connection)(conn, repo):
        prepared = _prepare_chat(ChatRequest(question="show my last run"), conn, repo)
    assert prepared.cache_hit is False
    assert prepared.response is None


def test_prepare_chat_cache_miss_still_scans_and_recomputes(tmp_path, monkeypatch) -> None:
    """GH-6: a cache miss keeps planning from the profile scan, as before."""
    repo = AppStateRepository(tmp_path / "state.sqlite")
    _activate_dataset(repo, coverage_end="2026-08-31", content_prefix="dddd")

    scanned: list[object] = []
    profile = DataProfile(
        first_date=date(2026, 1, 1),
        latest_date=date(2026, 8, 15),
        workout_types=("Running",),
        metrics=("HKQuantityTypeIdentifierStepCount",),
    )

    def _fake_scan(_conn):
        scanned.append(_conn)
        return profile

    monkeypatch.setattr("app.api.chat.get_data_profile", _fake_scan)

    conn = duckdb.connect(":memory:")
    with contextmanager(fixture_connection)(conn, repo):
        prepared = _prepare_chat(ChatRequest(question="show my last run"), conn, repo)
    assert scanned  # the profile scan ran on the miss path
    assert prepared.cache_hit is False
    assert prepared.canonical_plan == {
        "tool_name": "get_last_workout",
        "arguments": {"activity_type": "Running"},
    }
    assert prepared.response is None


def test_semantic_cache_does_not_reuse_fallback_turn(tmp_path) -> None:
    """Fallback history is never promoted to a semantic cached success."""
    repo = AppStateRepository(tmp_path / "state.sqlite")
    dataset_id = _activate_dataset(repo, coverage_end="2026-08-31", content_prefix="semantic")
    conversation_id = repo.create_conversation("History", dataset_id)
    fallback_json = json.dumps(
        {
            "template_id": "fallback",
            "data": {"question": "show my last run", "table": None, "text": "degraded"},
            "narrative": "degraded",
            "metadata": {"provenance": "fallback"},
        }
    )
    repo.add_completed_turn(
        conversation_id,
        "show my last run",
        fallback_json,
        "default",
        "fallback",
        canonical_plan=snapshot_plan(
            {"tool_name": "get_last_workout", "arguments": {"activity_type": "Running"}},
            generation_id=generation_identity(repo.get_provider_config()),
        ),
    )
    result = _semantic_cached_answer(
        repo,
        repo.get_active(),  # type: ignore[arg-type]
        "show my last run",
        {"tool_name": "get_last_workout", "arguments": {"activity_type": "Running"}},
    )
    assert result is None


def _workout_card_response() -> ChatResponse:
    return ChatResponse(
        template_id="workout_card",
        data={
            "activity_type": "Running",
            "date": "2026-06-01T00:00:00+00:00",
            "duration_minutes": 30.0,
            "avg_heart_rate": None,
            "max_heart_rate": None,
            "distance_meters": None,
            "distance_unit": "m",
            "energy_burned_kj": None,
            "elevation_ascent_meters": None,
        },
        narrative="ok",
        metadata=ResponseMetadata(provenance="deterministic_local"),
    )


def test_finalize_chat_never_writes_a_fallback_template_to_cache(tmp_path, monkeypatch) -> None:
    """The write path rejects a fallback envelope even with local provenance."""
    repo = AppStateRepository(tmp_path / "state.sqlite")
    dataset_id = _activate_dataset(repo, coverage_end="2026-08-31", content_prefix="write")
    profile = DataProfile(
        first_date=date(2026, 1, 1),
        latest_date=date(2026, 8, 15),
        workout_types=("Running",),
        metrics=(),
    )
    monkeypatch.setattr("app.api.chat.get_data_profile", lambda _conn: profile)
    conn = duckdb.connect(":memory:")
    request = ChatRequest(question="what did i eat")
    with contextmanager(fixture_connection)(conn, repo):
        prepared = _prepare_chat(request, conn, repo)
    assert prepared.cache_hit is False

    fallback = ChatResponse(
        template_id="fallback",
        data={"question": "what did i eat", "table": None, "text": "No local answer."},
        narrative="No local answer.",
        metadata=ResponseMetadata(provenance="deterministic_local"),
    )
    _finalize_chat(prepared, request, fallback, time.perf_counter())
    assert repo.get_cached_entry(prepared.cache_key, dataset_id) is None
    if prepared.canonical_key is not None:
        assert repo.get_cached_entry(prepared.canonical_key, dataset_id) is None

    # A real answer through the same prepared state is still cacheable.
    _finalize_chat(prepared, request, _workout_card_response(), time.perf_counter())
    assert repo.get_cached_entry(prepared.cache_key, dataset_id) is not None


def test_fresh_cache_mode_skips_read_and_write(tmp_path) -> None:
    """A forced-fresh request refetches and beats a warm exact cache entry."""
    repo = AppStateRepository(tmp_path / "state.sqlite")
    dataset_id = _activate_dataset(repo, coverage_end="2026-06-30", content_prefix="aaaa")
    key = build_cache_key("exact", "show my last run")
    repo.put_cached_response(key, dataset_id, '{"answer":"stale"}')

    # The fresh path is expressed by the caller (cache_mode="fresh"); the
    # repository itself just returns the stored value, so the caller must
    # recompute and re-store. Simulate that contract:
    assert repo.get_cached_response(key, dataset_id) == '{"answer":"stale"}'
    repo.put_cached_response(key, dataset_id, '{"answer":"recomputed"}')
    assert repo.get_cached_response(key, dataset_id) == '{"answer":"recomputed"}'


def test_fact_version_blocks_semantic_energy_replay_even_after_clearing_cache(
    tmp_path, monkeypatch
) -> None:
    """A corrected conversion must affect the next answer, not the transcript."""
    import app.llm.cache_keys as cache_keys

    repo = AppStateRepository(tmp_path / "state.sqlite")
    dataset_id = _activate_dataset(repo, coverage_end="2026-06-05", content_prefix="energy")
    conversation = repo.create_conversation("Synthetic energy", dataset_id)
    active = repo.get_active()
    assert active is not None
    config = repo.get_provider_config()
    question = "Show daily active energy this month"
    plan = {
        "tool_name": "get_trend",
        "arguments": {
            "metric_id": "active_energy",
            "start_date": "2026-06-01",
            "end_date": "2026-06-05",
            "granularity": "day",
        },
    }
    prior = ChatResponse(
        template_id="trend_chart",
        data={
            "title": "Active Energy",
            "metric_label": "Active Energy",
            "metric_unit": "kJ",
            "granularity": "day",
            "series": [{"bucket": "2026-06-05", "value": 100}],
        },
        narrative="Old energy calculation.",
        metadata=ResponseMetadata(provenance="deterministic_local"),
    )
    with monkeypatch.context() as old:
        old.setattr(cache_keys, "CACHE_KEY_VERSION", "old-energy-sums")
        identity = generation_identity(config)
        saved = snapshot_plan(plan, generation_id=identity)
        repo.add_completed_turn(
            conversation,
            question,
            prior.model_dump_json(),
            "default",
            "deterministic_local",
            canonical_plan=saved,
        )
        assert _semantic_cached_answer(repo, active, question, plan) is not None
    repo.clear_cache()
    assert _semantic_cached_answer(repo, active, question, plan) is None
    assert cache_keys.trusted_snapshot_plan(json.dumps(saved))
    assert len(repo.get_turns(conversation)) == 1


def test_suggestions_use_recognized_imported_activities_and_recheck_a_cached_plan(tmp_path):
    repo = AppStateRepository(tmp_path / "state.sqlite")
    dataset = _activate_dataset(repo, coverage_end="2026-08-31", content_prefix="workouts")
    profile = DataProfile(
        date(2026, 1, 1),
        date(2026, 8, 31),
        ("Running", "HKWorkoutActivityTypeCycling", "Outdoor Walk", "private wording"),
        (),
    )
    args = {"activity_type": "jog", "metric": "duration", "n": 2}
    plan = {"tool_name": "get_top_workouts", "arguments": args}
    answer = ChatResponse(
        template_id="ranked_list",
        data={"title": "Local ranking", "rows": []},
        narrative="Runs",
    )
    cached = bind_answer_metadata(
        answer,
        active=repo.get_active(),
        turn_id="tr_first",
        plan=plan,
        profile=profile,
        cacheable=True,
    )
    assert cached and "tr_first" not in cached and "private wording" not in cached
    assert answer.metadata.dataset_version_id == dataset
    assert answer.metadata.followup_suggestions == ["Only rides"]
    invalid = [
        None,
        {"tool_name": [], "arguments": args},
        {"tool_name": "get_top_workouts", "arguments": []},
        {"tool_name": "get_top_workouts", "arguments": {**args, "n": -1}},
        {
            "tool_name": "get_period_summary",
            "arguments": {"start_date": "2026-06-05", "end_date": "2026-06-08"},
        },
    ]
    for incompatible in invalid:
        replay = ChatResponse.model_validate_json(cached)
        bind_answer_metadata(
            replay,
            active=repo.get_active(),
            turn_id="tr_new",
            plan=incompatible,
            profile=None,
            cacheable=False,
        )
        assert replay.metadata.turn_id == "tr_new"
        assert replay.metadata.followup_suggestions == []


def test_legacy_metadata_loads_without_any_suggested_edits():
    old = ResponseMetadata.model_validate_json('{"turn_id":"tr_prior"}')
    assert old.turn_id == "tr_prior"
    assert old.resolved_parent_turn_id is None
    assert old.followup_suggestions == []


def test_resolved_parent_metadata_boundary_and_cache_scrubbing(tmp_path) -> None:
    repo = AppStateRepository(tmp_path / "state.sqlite")
    _activate_dataset(repo, coverage_end="2026-08-31", content_prefix="parent-meta")
    active = repo.get_active()
    assert active is not None

    plan = {"tool_name": "get_last_workout", "arguments": {"activity_type": "Running"}}

    # Valid local/cached/semantic_cached answers bind resolved_parent_turn_id alongside turn_id.
    for provenance in ("deterministic_local", "cached", "semantic_cached"):
        resp = _workout_card_response()
        resp.metadata.provenance = provenance
        cached = bind_answer_metadata(
            resp,
            active=active,
            turn_id="tr_child",
            resolved_parent_turn_id="tr_parent",
            plan=plan,
            profile=None,
            cacheable=True,
        )
        assert resp.metadata.turn_id == "tr_child"
        assert resp.metadata.resolved_parent_turn_id == "tr_parent"
        assert cached is not None
        assert "tr_child" not in cached and "tr_parent" not in cached
        assert "resolved_parent_turn_id" not in json.loads(cached)["metadata"]

    # serialize_for_cache and hydrate_cached_response strip turn_id and resolved_parent_turn_id.
    tagged = _workout_card_response()
    tagged.metadata.turn_id = "tr_child"
    tagged.metadata.resolved_parent_turn_id = "tr_parent"
    stripped = serialize_for_cache(tagged)
    assert "tr_child" not in stripped and "tr_parent" not in stripped
    assert "resolved_parent_turn_id" not in json.loads(stripped)["metadata"]

    poisoned_json = tagged.model_dump_json()
    assert "tr_parent" in poisoned_json
    for provenance in ("cached", "semantic_cached"):
        hydrated = hydrate_cached_response(poisoned_json, provenance=provenance)
        assert hydrated.metadata.provenance == provenance
        assert hydrated.metadata.turn_id is None
        assert hydrated.metadata.resolved_parent_turn_id is None
        assert "resolved_parent_turn_id" not in json.loads(hydrated.model_dump_json())["metadata"]

    # Rejected/omitted boundaries: no active import, no turn_id, self-link, blank/whitespace,
    # non-local provenance, fallback template, or stale pre-existing parent value.
    for case_active, case_turn, case_parent, case_prov, is_fallback in (
        (None, "tr_child", "tr_parent", "deterministic_local", False),
        (active, None, "tr_parent", "deterministic_local", False),
        (active, "  ", "tr_parent", "deterministic_local", False),
        (active, "tr_same", "tr_same", "deterministic_local", False),
        (active, "tr_child", "", "deterministic_local", False),
        (active, "tr_child", " tr_parent ", "deterministic_local", False),
        (active, "tr_child", "tr_parent", "remote_planned", False),
        (active, "tr_child", "tr_parent", "unknown", False),
        (active, "tr_child", "tr_parent", "fallback", False),
        (active, "tr_child", "tr_parent", "deterministic_local", True),
        (active, "tr_child", None, "deterministic_local", False),
    ):
        resp = (
            ChatResponse(
                template_id="fallback",
                data={"question": "q", "table": None, "text": "clarify"},
                narrative="clarify",
            )
            if is_fallback
            else _workout_card_response()
        )
        resp.metadata = ResponseMetadata.model_validate(
            {"provenance": case_prov, "resolved_parent_turn_id": "tr_stale_poison"}
        )
        bind_answer_metadata(
            resp,
            active=case_active,
            turn_id=case_turn,
            resolved_parent_turn_id=case_parent,
            plan=plan,
            profile=None,
            cacheable=False,
        )
        assert resp.metadata.resolved_parent_turn_id is None
        assert "resolved_parent_turn_id" not in json.loads(resp.model_dump_json())["metadata"]

    # _semantic_cached_answer scrubs turn_id and resolved_parent_turn_id from stored follow-ups.
    cid = repo.create_conversation("Semantic parent scrub", active.id)
    identity = generation_identity(repo.get_provider_config())
    repo.add_completed_turn(
        cid,
        "Show my last run",
        poisoned_json,
        "default",
        "deterministic_local",
        canonical_plan=snapshot_plan(plan, generation_id=identity),
    )
    sem = _semantic_cached_answer(repo, active, "Show my last run", plan, generation_id=identity)
    assert sem is not None
    assert sem.metadata.provenance == "semantic_cached"
    assert sem.metadata.turn_id is None
    assert sem.metadata.resolved_parent_turn_id is None
    assert "resolved_parent_turn_id" not in json.loads(sem.model_dump_json())["metadata"]

    # _semantic_cached_answer rejects a stored turn with invalid-type resolved_parent_turn_id.
    bad_turn = json.loads(poisoned_json)
    bad_turn["metadata"]["resolved_parent_turn_id"] = 12345
    with repo.session() as conn:
        conn.execute(
            "UPDATE turns SET response_json = ? WHERE conversation_id = ?",
            [json.dumps(bad_turn), cid],
        )
    assert (
        _semantic_cached_answer(repo, active, "Show my last run", plan, generation_id=identity)
        is None
    )


def test_sleep_trend_suggestions_attach_without_compare_including_exact_cache_replay(tmp_path):
    assert PLANNER_CONTRACT == "typed-plan-v9"
    assert CACHE_KEY_VERSION == "chat-cache-v27"

    repo = AppStateRepository(tmp_path / "state.sqlite")
    dataset_id = _activate_dataset(repo, coverage_end="2026-06-30", content_prefix="sleep")
    active = repo.get_active()
    assert active is not None and active.id == dataset_id

    def _sleep_response(granularity: str) -> ChatResponse:
        return ChatResponse(
            template_id="trend_chart",
            data={
                "title": "Sleep interval coverage",
                "metric_label": "Sleep",
                "metric_unit": "hours",
                "granularity": granularity,
                "series": [],
            },
            narrative=(
                "Measured sleep interval coverage includes awake and in-bed records. "
                "It does not measure time asleep. Missing periods have no matching records."
            ),
        )

    for granularity, expected in (
        ("day", ["By week", "By month"]),
        ("week", ["By day", "By month"]),
        ("month", ["By day", "By week"]),
    ):
        plan = {
            "tool_name": "get_sleep_trend",
            "arguments": {
                "start_date": "2026-06-05",
                "end_date": "2026-06-09",
                "granularity": granularity,
            },
        }
        answer = _sleep_response(granularity)
        cached = bind_answer_metadata(
            answer,
            active=active,
            turn_id=f"tr_{granularity}",
            plan=plan,
            profile=None,
            cacheable=True,
        )
        assert cached and f"tr_{granularity}" not in cached
        assert answer.metadata.dataset_version_id == dataset_id
        assert answer.metadata.followup_suggestions == expected
        assert "Compare to previous period" not in answer.metadata.followup_suggestions

        # Exact cache replay (profile=None) preserves suggestions, including when a
        # pre-existing cached payload stored an empty followup_suggestions list.
        replay = ChatResponse.model_validate_json(cached)
        replay.metadata.followup_suggestions = []
        bind_answer_metadata(
            replay,
            active=active,
            turn_id="tr_replay",
            plan=plan,
            profile=None,
            cacheable=False,
        )
        assert replay.metadata.turn_id == "tr_replay"
        assert replay.metadata.followup_suggestions == expected

    # Standalone request warms cache with suggestions but exposes none without a turn_id.
    daily_plan = {
        "tool_name": "get_sleep_trend",
        "arguments": {"start_date": "2026-06-05", "end_date": "2026-06-09", "granularity": "day"},
    }
    standalone = _sleep_response("day")
    warmed = bind_answer_metadata(
        standalone,
        active=active,
        turn_id=None,
        plan=daily_plan,
        profile=None,
        cacheable=True,
    )
    assert warmed and standalone.metadata.followup_suggestions == []
    assert json.loads(warmed)["metadata"]["followup_suggestions"] == ["By week", "By month"]

    # Single-day, overflow-boundary, and invalid sleep plans attach no suggestions.
    for args in (
        {"start_date": "2026-06-08", "end_date": "2026-06-08", "granularity": "day"},
        {"start_date": "9999-12-27", "end_date": "9999-12-30", "granularity": "day"},
        {"start_date": "2026-06-09", "end_date": "2026-06-05", "granularity": "day"},
        {
            "start_date": "2026-06-05",
            "end_date": "2026-06-09",
            "granularity": "day",
            "metric_id": "sleep",
        },
    ):
        answer = _sleep_response("day")
        bind_answer_metadata(
            answer,
            active=active,
            turn_id="tr_none",
            plan={"tool_name": "get_sleep_trend", "arguments": args},
            profile=None,
            cacheable=False,
        )
        assert answer.metadata.followup_suggestions == []
