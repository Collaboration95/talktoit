"""Conversation API contracts use only local app-state data."""

from __future__ import annotations

import json
from types import SimpleNamespace

import pytest
from httpx import ASGITransport, AsyncClient

from app.api import conversations
from app.db.dataset_lifecycle import DatasetBusyError, DatasetRecoveryError
from app.main import create_app
from app.state.app_state import AppStateRepository


@pytest.mark.asyncio
async def test_conversation_lifecycle_through_api(monkeypatch, tmp_path) -> None:
    state_path = tmp_path / "state.sqlite"
    monkeypatch.setenv("TTI_APP_STATE_PATH", str(state_path))
    async with AsyncClient(
        transport=ASGITransport(app=create_app()), base_url="http://test"
    ) as client:
        created = await client.post("/api/conversations", json={"title": "Runs"})
        assert created.status_code == 200
        conversation_id = created.json()["id"]
        assert (await client.get("/api/conversations")).json()[0]["title"] == "Runs"

        repository = AppStateRepository()
        repository.add_completed_turn(
            conversation_id,
            "Show my last run",
            '{"template_id":"workout_card"}',
            "default",
            "deterministic_local",
        )
        turns = await client.get(f"/api/conversations/{conversation_id}/turns")
        assert turns.status_code == 200
        assert turns.json()[0]["question"] == "Show my last run"

        invalid = await client.patch(
            f"/api/conversations/{conversation_id}", json={"title": " \t "}
        )
        assert invalid.status_code == 422
        assert (await client.get("/api/conversations")).json()[0]["title"] == "Runs"
        assert (
            await client.patch(f"/api/conversations/{conversation_id}", json={"title": " Running "})
        ).json() == {"ok": True}
        assert (await client.get("/api/conversations")).json()[0]["title"] == "Running"
        assert (await client.delete(f"/api/conversations/{conversation_id}")).json() == {"ok": True}
        assert (await client.get("/api/conversations")).json() == []


@pytest.mark.asyncio
async def test_scoped_turn_get_and_cancel_through_api(monkeypatch, tmp_path) -> None:
    monkeypatch.setenv("TTI_APP_STATE_PATH", str(tmp_path / "state.sqlite"))
    async with AsyncClient(
        transport=ASGITransport(app=create_app()), base_url="http://test"
    ) as client:
        first = (await client.post("/api/conversations", json={"title": "First"})).json()["id"]
        second = (await client.post("/api/conversations", json={"title": "Second"})).json()["id"]
        turn_id = AppStateRepository().create_pending_turn(first, "Slow question", "default")

        turn = await client.get(f"/api/conversations/{first}/turns/{turn_id}")
        assert turn.status_code == 200
        assert turn.json()["state"] == "pending"
        assert (
            await client.post(f"/api/conversations/{second}/turns/{turn_id}/cancel")
        ).status_code == 404
        cancelled = await client.post(f"/api/conversations/{first}/turns/{turn_id}/cancel")
        assert cancelled.json() == {"ok": True}
        fetched = await client.get(f"/api/conversations/{first}/turns/{turn_id}")
        assert fetched.json()["state"] == "cancelled"
        assert (
            await client.post(f"/api/conversations/{first}/turns/{turn_id}/cancel")
        ).status_code == 409


def test_followup_parent_cannot_cross_conversation_scope(monkeypatch, tmp_path) -> None:
    """Follow-up resolution must not read a parent turn from another conversation."""
    monkeypatch.setenv("TTI_APP_STATE_PATH", str(tmp_path / "state.sqlite"))
    repo = AppStateRepository()
    first = repo.create_conversation("First", "ds_fixture")
    second = repo.create_conversation("Second", "ds_fixture")
    parent_id = repo.add_completed_turn(
        first,
        "Show my training summary",
        '{"template_id":"period_summary"}',
        "default",
        "deterministic_local",
        canonical_plan={
            "tool_name": "get_period_summary",
            "arguments": {"start_date": "2024-01-01", "end_date": "2024-01-07"},
        },
    )

    assert repo.get_conversation_turn(second, parent_id) is None


@pytest.mark.asyncio
async def test_archive_filter_search_and_restore_through_api(monkeypatch, tmp_path) -> None:
    state_path = tmp_path / "state.sqlite"
    monkeypatch.setenv("TTI_APP_STATE_PATH", str(state_path))
    async with AsyncClient(
        transport=ASGITransport(app=create_app()), base_url="http://test"
    ) as client:

        async def list_ids(**params: str) -> list[str]:
            res = await client.get("/api/conversations", params=params)
            assert res.status_code == 200
            return [row["id"] for row in res.json()]

        active, target, other = [
            (await client.post("/api/conversations", json={"title": title})).json()["id"]
            for title in ("Tempo active", "Tempo archived", "Sleep notes")
        ]
        repo = AppStateRepository(state_path)
        repo.add_completed_turn(
            active, "Cadence active", '{"text":"Summary active"}', "default", "fallback"
        )
        repo.add_completed_turn(
            target, "Cadence archived", '{"text":"Summary archived"}', "default", "fallback"
        )
        for cid in (target, other):
            res = await client.post(f"/api/conversations/{cid}/archive")
            assert res.status_code == 200 and res.json() == {"ok": True}

        default_res = await client.get("/api/conversations")
        false_res = await client.get("/api/conversations", params={"archived": "false"})
        assert default_res.status_code == false_res.status_code == 200
        assert default_res.json() == false_res.json()
        assert [row["id"] for row in default_res.json()] == [active]
        assert set(await list_ids(archived="true")) == {target, other}
        assert await list_ids(search="Tempo") == [active]
        for term in ("Tempo", "Cadence", "Summary"):
            assert await list_ids(archived="false", search=term) == [active]
            assert await list_ids(archived="true", search=term) == [target]
        assert await list_ids(archived="false", search="Summary archived") == []
        assert await list_ids(archived="true", search="Summary active") == []
        bad = await client.get("/api/conversations", params={"archived": "invalid"})
        assert bad.status_code == 422

        miss_archive = await client.post("/api/conversations/cv_missing/archive")
        miss_restore = await client.post("/api/conversations/cv_missing/restore")
        assert miss_archive.status_code == miss_restore.status_code == 404
        assert miss_restore.json() == miss_archive.json() == {"detail": "Conversation not found"}

        for _ in range(2):
            restored = await client.post(f"/api/conversations/{target}/restore")
            assert restored.status_code == 200 and restored.json() == {"ok": True}
        assert set(await list_ids()) == {active, target}
        assert await list_ids(archived="true") == [other]
        turns = await client.get(f"/api/conversations/{target}/turns")
        assert turns.status_code == 200
        assert [turn["question"] for turn in turns.json()] == ["Cadence archived"]


@pytest.mark.asyncio
async def test_search_returns_only_metadata_and_distinguishes_user_text_from_keys(
    monkeypatch, tmp_path
) -> None:
    monkeypatch.setenv("TTI_APP_STATE_PATH", str(tmp_path / "state.sqlite"))
    repo = AppStateRepository()
    active = repo.create_conversation("Explaining template_id", "ds_active")
    archived = repo.create_conversation("Past notes", "ds_previous")
    response = json.dumps(
        {
            "template_id": "workout_card",
            "narrative": "Coastal 50% café tempo",
            "data": {"gps_route": {"coordinates": [[103.8198, 1.3521]]}},
            "metadata": {"turn_id": "tr_private"},
        }
    )
    for cid, question in [(active, "Why does ranked_workouts appear?"), (archived, "Old run")]:
        repo.add_completed_turn(
            cid, question, response, "default", "deterministic_local", {"intent": "ranked_workouts"}
        )
    assert repo.archive_conversation(archived)

    async with AsyncClient(
        transport=ASGITransport(app=create_app()), base_url="http://test"
    ) as client:
        for term in ("  CAFÉ  ", "template_id", "ranked_workouts"):
            result = await client.get("/api/conversations", params={"search": term})
            assert result.status_code == 200
            assert result.json() == [repo.get_conversation(active)]
        for term in ("50%", "template_id", "ranked_workouts", "103.8198", "tr_private"):
            result = await client.get(
                "/api/conversations", params={"archived": "true", "search": term}
            )
            assert result.status_code == 200
            assert result.json() == ([repo.get_conversation(archived)] if term == "50%" else [])


class _HeldSnapshot:
    """A dataset lease that records whether it is still held."""

    def __init__(self, dataset_id: str | None) -> None:
        self.dataset = SimpleNamespace(id=dataset_id) if dataset_id else None
        self.held = False

    def __enter__(self) -> _HeldSnapshot:
        self.held = True
        return self

    def __exit__(self, *_: object) -> None:
        self.held = False


def _client() -> AsyncClient:
    return AsyncClient(transport=ASGITransport(app=create_app()), base_url="http://test")


@pytest.mark.asyncio
async def test_guarded_create_checks_the_import_held_for_its_insert(monkeypatch) -> None:
    async with _client() as client:
        # No import is active in the isolated store: a guard cannot match, a plain create can.
        none = await client.post("/api/conversations", json={"expected_dataset_version_id": "ds_a"})
        assert none.status_code == 409
        assert (await client.post("/api/conversations", json={})).status_code == 200

        snapshot = _HeldSnapshot("ds_a")
        inserts: list[tuple[str, str | None, bool]] = []
        insert = AppStateRepository.create_conversation

        def record(repo: AppStateRepository, title: str, dataset_id: str | None) -> str:
            inserts.append((title, dataset_id, snapshot.held))
            return insert(repo, title, dataset_id)

        monkeypatch.setattr(conversations, "dataset_snapshot", lambda: snapshot)
        monkeypatch.setattr(AppStateRepository, "create_conversation", record)
        for body in (
            {"title": "Guarded", "expected_dataset_version_id": "ds_a"},
            {"title": "Legacy"},
            {"title": "Null guard", "expected_dataset_version_id": None},
        ):
            assert (await client.post("/api/conversations", json=body)).status_code == 200
        assert inserts == [(t, "ds_a", True) for t in ("Guarded", "Legacy", "Null guard")]

        for active in ("ds_b", None):
            snapshot.dataset = SimpleNamespace(id=active) if active else None
            stale = await client.post(
                "/api/conversations", json={"title": "Stale", "expected_dataset_version_id": "ds_a"}
            )
            assert stale.status_code == 409
            detail = stale.json()["detail"]
            assert (detail["api_version"], detail["code"]) == ("v1", "data_unavailable")
            assert detail["request_id"].startswith("req_")
            assert not any(token in stale.text for token in ("ds_a", "ds_b", "Stale"))
        for bad in ("", "x" * 129, 7):
            invalid = await client.post(
                "/api/conversations", json={"title": "Bad", "expected_dataset_version_id": bad}
            )
            assert invalid.status_code == 422
        assert len(inserts) == 3


@pytest.mark.asyncio
@pytest.mark.parametrize("error", [DatasetBusyError(), DatasetRecoveryError()])
async def test_guarded_create_reports_unreadable_data_as_a_plain_conflict(
    monkeypatch, error: Exception
) -> None:
    def unavailable() -> None:
        raise error

    monkeypatch.setattr(conversations, "dataset_snapshot", unavailable)
    async with _client() as client:
        guarded = await client.post(
            "/api/conversations", json={"title": "Busy", "expected_dataset_version_id": "ds_a"}
        )
        # A busy or recovering store is retryable, never the scope loss code.
        assert (guarded.status_code, guarded.json()) == (409, {"detail": str(error)})
        with pytest.raises(type(error)):
            await client.post("/api/conversations", json={"title": "Legacy"})
