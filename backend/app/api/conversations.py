"""Local conversation-history endpoints."""

# FastAPI dependency defaults are intentional for route injection.
# ruff: noqa: B008

import uuid

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from app.api.deps import get_app_state_repository
from app.db.connection import dataset_snapshot
from app.db.dataset_lifecycle import DatasetBusyError, DatasetRecoveryError
from app.models.errors import ProblemDetail
from app.state.app_state import AppStateRepository

router = APIRouter(prefix="/api/conversations")


class ConversationCreate(BaseModel):
    """Input for a local conversation.

    ``expected_dataset_version_id`` is an optional precondition: when present, the
    conversation is created only if that import is still active.
    """

    title: str = Field(default="New conversation", max_length=160)
    expected_dataset_version_id: str | None = Field(default=None, min_length=1, max_length=128)


class ConversationRename(BaseModel):
    """Validated local conversation title."""

    title: str = Field(min_length=1, max_length=160, pattern=r"\S")


@router.post("")
def create_conversation(
    body: ConversationCreate, repo: AppStateRepository = Depends(get_app_state_repository)
) -> dict[str, str]:
    """Create a local dataset-scoped conversation, optionally only for an expected import."""
    expected = body.expected_dataset_version_id
    try:
        with dataset_snapshot() as snapshot:
            active_id = snapshot.dataset.id if snapshot.dataset else None
            # Compare and insert under the same snapshot, so the import cannot change in between.
            if expected is not None and active_id != expected:
                detail = ProblemDetail(
                    code="data_unavailable",
                    message="The active import changed. Review your question and try again.",
                    request_id=f"req_{uuid.uuid4().hex[:12]}",
                )
                raise HTTPException(status_code=409, detail=detail.model_dump(mode="json"))
            return {"id": repo.create_conversation(body.title, active_id)}
    except (DatasetBusyError, DatasetRecoveryError) as exc:
        if expected is None:
            raise
        # A guarded request reports busy data as a plain retryable conflict, never as scope loss.
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@router.get("")
def list_conversations(
    search: str = "",
    repo: AppStateRepository = Depends(get_app_state_repository),
    *,
    archived: bool = False,
) -> list[dict[str, object]]:
    """List active conversations, or only archived ones when archived=true.

    Search performs a trimmed, literal, case-insensitive substring match against
    local conversation titles, turn questions, and user-facing stored answer fields.
    """
    return repo.list_conversations(search, archived=archived)


@router.get("/{conversation_id}/turns")
def get_turns(
    conversation_id: str, repo: AppStateRepository = Depends(get_app_state_repository)
) -> list[dict[str, object]]:
    """Read a conversation's immutable local transcript."""
    return repo.get_turns(conversation_id)


@router.get("/{conversation_id}/turns/{turn_id}")
def get_turn(
    conversation_id: str, turn_id: str, repo: AppStateRepository = Depends(get_app_state_repository)
) -> dict[str, object]:
    """Read one scoped local turn, including a pending or terminal state."""
    turn = repo.get_conversation_turn(conversation_id, turn_id)
    if turn is None:
        raise HTTPException(status_code=404, detail="Turn not found")
    return turn


@router.post("/{conversation_id}/turns/{turn_id}/cancel")
def cancel_turn(
    conversation_id: str, turn_id: str, repo: AppStateRepository = Depends(get_app_state_repository)
) -> dict[str, bool]:
    """Mark only a scoped pending turn as cancelled and retryable."""
    repository = repo
    if repository.get_conversation_turn(conversation_id, turn_id) is None:
        raise HTTPException(status_code=404, detail="Turn not found")
    if not repository.terminate_turn(
        turn_id, state="cancelled", message="Request cancelled by the client."
    ):
        raise HTTPException(status_code=409, detail="Turn is no longer pending")
    return {"ok": True}


@router.patch("/{conversation_id}")
def rename_conversation(
    conversation_id: str,
    body: ConversationRename,
    repo: AppStateRepository = Depends(get_app_state_repository),
) -> dict[str, bool]:
    """Rename one conversation without affecting health data."""
    if not repo.rename_conversation(conversation_id, body.title):
        raise HTTPException(status_code=404, detail="Conversation not found")
    return {"ok": True}


@router.post("/{conversation_id}/archive")
def archive_conversation(
    conversation_id: str, repo: AppStateRepository = Depends(get_app_state_repository)
) -> dict[str, bool]:
    """Archive one local transcript without deleting its turns."""
    if not repo.archive_conversation(conversation_id):
        raise HTTPException(status_code=404, detail="Conversation not found")
    return {"ok": True}


@router.post("/{conversation_id}/restore")
def restore_conversation(
    conversation_id: str, repo: AppStateRepository = Depends(get_app_state_repository)
) -> dict[str, bool]:
    """Restore one archived local conversation while preserving its transcript and timestamps."""
    if not repo.restore_conversation(conversation_id):
        raise HTTPException(status_code=404, detail="Conversation not found")
    return {"ok": True}


@router.delete("/{conversation_id}")
def delete_conversation(
    conversation_id: str, repo: AppStateRepository = Depends(get_app_state_repository)
) -> dict[str, bool]:
    """Delete only a selected local conversation after client confirmation."""
    if not repo.delete_conversation(conversation_id):
        raise HTTPException(status_code=404, detail="Conversation not found")
    return {"ok": True}
