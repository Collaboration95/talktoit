"""Durable local transcript contracts."""

from __future__ import annotations

import json

from app.state.app_state import AppStateRepository


def test_conversation_turns_survive_repository_reopen_in_order(tmp_path) -> None:
    path = tmp_path / "state.sqlite"
    repo = AppStateRepository(path)
    conversation_id = repo.create_conversation("Runs", "ds_fixture")
    repo.add_completed_turn(
        conversation_id,
        "first",
        '{"template_id":"fallback"}',
        "default",
        "deterministic_local",
        {"tool_name": "get_last_workout"},
    )
    repo.add_completed_turn(
        conversation_id, "second", '{"template_id":"fallback"}', "fresh", "fallback"
    )

    restored = AppStateRepository(path)
    assert [turn["question"] for turn in restored.get_turns(conversation_id)] == ["first", "second"]
    assert (
        restored.get_turns(conversation_id)[0]["canonical_plan_json"]
        == '{"tool_name": "get_last_workout"}'
    )
    assert restored.list_conversations()[0]["id"] == conversation_id


def test_rename_and_delete_touch_only_selected_conversation(tmp_path) -> None:
    repo = AppStateRepository(tmp_path / "state.sqlite")
    selected = repo.create_conversation("Before", "ds_fixture")
    other = repo.create_conversation("Other", "ds_fixture")
    repo.add_completed_turn(selected, "question", "{}", "default", "fallback")

    assert repo.rename_conversation(selected, "After")
    assert repo.delete_conversation(selected)
    assert repo.get_turns(selected) == []
    assert repo.list_conversations()[0]["id"] == other


def test_archive_hides_only_selected_conversation_and_preserves_turns(tmp_path) -> None:
    repo = AppStateRepository(tmp_path / "state.sqlite3")
    archived = repo.create_conversation("Archive me", "ds_fixture")
    visible = repo.create_conversation("Keep me", "ds_fixture")
    repo.add_completed_turn(archived, "question", "{}", "default", "fallback")

    assert repo.archive_conversation(archived)
    assert [conversation["id"] for conversation in repo.list_conversations()] == [visible]
    assert len(repo.get_turns(archived)) == 1


def test_local_conversation_search_includes_question_and_result(tmp_path) -> None:
    repo = AppStateRepository(tmp_path / "state.sqlite3")
    conversation_id = repo.create_conversation("Generic", "ds_fixture")
    repo.add_completed_turn(
        conversation_id,
        "Show recent runs",
        '{"text":"A useful local result"}',
        "default",
        "fallback",
        canonical_plan={"intent": "ranked_workouts"},
    )

    assert repo.list_conversations("recent runs")[0]["id"] == conversation_id
    assert repo.list_conversations("useful local")[0]["id"] == conversation_id
    assert repo.list_conversations("ranked_workouts") == []


def test_pending_turn_becomes_completed_or_visible_terminal_state(tmp_path) -> None:
    repo = AppStateRepository(tmp_path / "state.sqlite")
    conversation_id = repo.create_conversation("Runs", "ds_fixture")
    completed = repo.create_pending_turn(conversation_id, "first", "default")
    failed = repo.create_pending_turn(conversation_id, "second", "fresh")
    cancelled = repo.create_pending_turn(conversation_id, "third", "default")

    assert repo.finish_turn(
        completed,
        response_json='{"template_id":"fallback"}',
        cache_outcome="deterministic_local",
        canonical_plan={"tool_name": "get_last_workout"},
    )
    assert repo.terminate_turn(failed, state="failed", message="Could not answer")
    assert repo.terminate_turn(cancelled, state="cancelled", message="Client cancelled")

    turns = repo.get_turns(conversation_id)
    assert [turn["state"] for turn in turns] == ["completed", "failed", "cancelled"]
    assert turns[0]["response_json"] == '{"template_id":"fallback"}'
    assert turns[1]["error_message"] == "Could not answer"
    assert turns[2]["cache_mode"] == "default"


def test_scoped_turn_lookup_never_returns_another_conversation_turn(tmp_path) -> None:
    repo = AppStateRepository(tmp_path / "state.sqlite")
    first = repo.create_conversation("First", "ds_fixture")
    second = repo.create_conversation("Second", "ds_fixture")
    turn_id = repo.create_pending_turn(first, "first question", "default")

    assert repo.get_conversation_turn(first, turn_id) is not None
    assert repo.get_conversation_turn(second, turn_id) is None


def test_restore_preserves_transcript_and_history_order_after_reopen(monkeypatch, tmp_path) -> None:
    ticks = iter(f"2026-01-{day:02d}T00:00:00+00:00" for day in range(1, 20))
    monkeypatch.setattr("app.state.app_state._now", lambda: next(ticks))
    path = tmp_path / "state.sqlite"
    repo = AppStateRepository(path)
    target = repo.create_conversation("Old archived", "ds_alpha")
    repo.add_completed_turn(
        target, "First q", '{"template_id":"fallback"}', "default", "deterministic_local"
    )
    repo.create_pending_turn(target, "Second q", "fresh")
    assert repo.archive_conversation(target)
    other_archived = repo.create_conversation("Other archived", "ds_beta")
    assert repo.archive_conversation(other_archived)
    newer_active = repo.create_conversation("Newer active", "ds_gamma")

    before_target = repo.get_conversation(target)
    before_other = repo.get_conversation(other_archived)
    before_newer = repo.get_conversation(newer_active)
    before_turns = repo.get_turns(target)
    assert before_target is not None
    assert before_target["created_at"] != before_target["updated_at"]
    assert [turn["state"] for turn in before_turns] == ["completed", "pending"]

    reopened = AppStateRepository(path)
    assert reopened.list_conversations() == [before_newer]
    assert reopened.list_conversations(archived=True) == [before_other, before_target]
    assert reopened.restore_conversation(target)

    after = AppStateRepository(path)
    restored_target = {**before_target, "archived": 0}
    assert after.list_conversations() == [before_newer, restored_target]
    assert after.list_conversations(archived=True) == [before_other]
    assert after.get_turns(target) == before_turns
    assert after.restore_conversation(target)
    assert after.get_conversation(target) == restored_target
    assert not after.restore_conversation("cv_missing")


def _envelope(template_id: str, narrative: str, data: dict[str, object], **extra: object) -> str:
    return json.dumps({"template_id": template_id, "narrative": narrative, "data": data, **extra})


def test_search_literals_escapes_unicode_archive_and_corrupt_answers(tmp_path) -> None:
    repo = AppStateRepository(tmp_path / "state.sqlite")
    active = repo.create_conversation("Café 50% Plan", "ds_fixture")
    archived = repo.create_conversation("Archive Notes", "ds_fixture")
    decoy = repo.create_conversation("Cafe 500 Plan", "ds_fixture")
    corrupt = repo.create_conversation("Corrupt Thread", "ds_fixture")
    fallback = {"question": "Q", "text": None, "table": None}
    for cid, question, narrative in [
        (active, r"Track zone_2 hills\tempo Übung", 'Résumé "sprint" 75% hr_zone dir\\sub'),
        (archived, "Archived q", "Café archived 50%"),
        (decoy, "Track zoneX2 hillsXtempo Ubung", "Resume sprint 750 hrXzone dirXsub"),
    ]:
        repo.add_completed_turn(
            cid, question, _envelope("fallback", narrative, fallback), "default", "fallback"
        )
    assert repo.archive_conversation(archived)
    repo.add_completed_turn(corrupt, "Malformed answer turn", "{not-json", "default", "fallback")
    repo.create_pending_turn(corrupt, "Pending null turn", "default")

    terms = ("  CAFÉ  ", "50%", "  ZONE_2 ", r"HILLS\TEMPO", "übung")
    for term in (*terms, "RÉSUMÉ", '"sprint"', "75%", "hr_zone", r"dir\sub"):
        assert [r["id"] for r in repo.list_conversations(term)] == [active], term
    for term in ["Archive Notes", "Archived q", "  CAFÉ  ", "50%"]:
        assert [r["id"] for r in repo.list_conversations(term, archived=True)] == [archived], term
    assert repo.list_conversations("archived 50%") == []
    assert repo.list_conversations("not-json") == []
    # SQLite LIKE previously truncated at NUL and rejected oversized patterns.
    assert repo.list_conversations("\x00") == []
    assert repo.list_conversations("x" * 50_001) == []
    assert repo.list_conversations(r"\u00e9") == []
    assert [r["id"] for r in repo.list_conversations("Malformed answer")] == [corrupt]
    assert [r["id"] for r in repo.list_conversations("Pending null")] == [corrupt]


def test_search_envelope_visible_fields_and_hidden_exclusions(tmp_path) -> None:
    repo = AppStateRepository(tmp_path / "state.sqlite")
    cid = repo.create_conversation("Envelopes", "ds_hidden_conv")
    card_data = {
        "activity_type": "Trail Running",
        "duration_minutes": 42.5,
        "workout_id": 987654,
        "workout_fingerprint": "a1b2c3d4e5f60718",
        "gps_route": {"type": "LineString", "coordinates": [[103.8198, 1.3521]]},
        "extra_blob": {"nested": "opaque_nested_token"},
        "rows": [{"label": "not_a_card_field"}],
    }
    meta = {
        "api_version": "v1",
        "provenance": "deterministic_local",
        "dataset_version_id": "ds_meta_secret",
        "turn_id": "tr_meta_secret",
    }
    repo.add_completed_turn(
        cid,
        "Q1",
        _envelope("workout_card", "Strong coastal jog.", card_data, metadata=meta),
        "default",
        "deterministic_local",
        canonical_plan={"tool_name": "get_last_workout", "secret": "plan_only_token"},
    )
    for template_id, data, terms in [
        (
            "period_summary",
            {"metrics": [{"label": "Active days", "value": 17}]},
            ("Active days", "17"),
        ),
        ("trend_chart", {"metric_label": "Step count"}, ("Step count",)),
        (
            "ranked_list",
            {"title": "Fastest runs", "rows": [{"label": "East Coast 10K"}]},
            ("Fastest runs", "East Coast 10K"),
        ),
        (
            "comparison",
            {"metrics": [{"label": "Resting heart rate", "value_basis": "observed_day_mean"}]},
            ("Resting heart rate",),
        ),
        (
            "fallback",
            {
                "text": "Try weekly distance",
                "table": [{"key": "Window", "value": "Autumn"}],
                "reason": "no_matching_data",
            },
            ("Try weekly distance", "Window", "Autumn"),
        ),
        (
            "recent_workouts",
            {"workouts": [{"activity_type": "Swimming", "workout_id": 332211}]},
            ("Swimming",),
        ),
    ]:
        repo.add_completed_turn(
            cid, "Question", _envelope(template_id, "", data), "default", "deterministic_local"
        )
        for term in terms:
            assert [r["id"] for r in repo.list_conversations(term)] == [cid], term

    for term in ("Strong coastal jog", "Trail Running", "42.5"):
        assert [r["id"] for r in repo.list_conversations(term)] == [cid], term
    repo.add_completed_turn(
        cid,
        "Unknown answer",
        _envelope("unknown", "", {"title": "future_data"}),
        "default",
        "fallback",
    )
    hidden = (
        "not_a_card_field future_data "
        "template_id duration_minutes activity_type workout_fingerprint get_last_workout "
        "plan_only_token ds_hidden_conv ds_meta_secret tr_meta_secret 987654 332211 workout_card "
        "ranked_list deterministic_local no_matching_data observed_day_mean LineString "
        "103.8198 1.3521 a1b2c3d4e5f60718 opaque_nested_token"
    ).split()
    for term in hidden:
        assert repo.list_conversations(term) == [], term


def test_search_keeps_number_spelling_independent_of_escaped_text(tmp_path) -> None:
    repo = AppStateRepository(tmp_path / "state.sqlite")
    for title in ("Steps", r"St\u0065ps"):
        cid = repo.create_conversation(title, None)
        raw = (
            '{"template_id":"trend_chart","data":{"title":"'
            + title
            + '","series":[{"value":9.72e-6}]}}'
        )
        repo.add_completed_turn(cid, "Readings", raw, "default", "deterministic_local")
    assert len(repo.list_conversations("9.72e-6")) == 2
    assert repo.list_conversations("9.72e-06") == []
