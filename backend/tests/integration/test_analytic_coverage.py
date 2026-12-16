"""Official imports keep v1 coverage receipts while every surface shows exact days."""

from __future__ import annotations

import hashlib
import json
from datetime import date
from pathlib import Path

import duckdb
import pytest
from httpx import ASGITransport, AsyncClient

import app.db.dashboard_cache as dashboard_cache
from app.cli import chat as chat_cli
from app.db.dashboard_cache import clear_dashboard_cache
from app.db.dataset_lifecycle import DatasetLifecycle, DatasetRecoveryError
from app.llm.orchestrator import ChatOrchestrator
from app.llm.provider_gateway import ProviderUnavailableError
from app.main import create_app
from app.state.app_state import AppStateRepository
from tests.integration.test_dataset_crash_recovery import _child

# 2026-08-02 and 2026-08-09 are Sundays. The v1 receipt reads the ring key
# "2026-08-09T20:00:00" as UTC, which is Monday 2026-08-10 in Singapore.
_STEPS = (("2026-08-02", 100), ("2026-08-03", 200), ("2026-08-09", 300))
_STEP = (
    '<Record type="HKQuantityTypeIdentifierStepCount" sourceName="Synthetic" unit="count" '
    'startDate="{0} 09:00:00 +0800" endDate="{0} 09:05:00 +0800" value="{1}"/>'
)
_RING = (
    '<ActivitySummary dateComponents="{}" activeEnergyBurned="0" activeEnergyBurnedGoal="0" '
    'activeEnergyBurnedUnit="kJ" appleMoveTime="0" appleExerciseTime="0" appleStandHours="0"/>'
)
_LAST_WEEK = "How many steps did I log last week?"
_THIS_WEEK = "Show daily steps this week"
_UNKNOWN = "What should I eat?"
_MISSING_ANCHOR = "Import data to use the latest recorded day, or give an explicit date range."
_NO_IMPORT = "Import your Apple Health export in Settings, then ask about your measurements."
_RECOVERY = "Dataset recovery is required. Your local data has been preserved."


def _import(tmp_path: Path, monkeypatch, rings, steps=_STEPS, name="export") -> dict[str, object]:
    _environment(tmp_path, monkeypatch)
    export = tmp_path / name / "export.xml"
    export.parent.mkdir()
    body = "".join(_STEP.format(*step) for step in steps) + "".join(map(_RING.format, rings))
    export.write_text(f"<HealthData>{body}</HealthData>", encoding="utf-8")
    stdout = _child(tmp_path, "import", export).stdout
    return json.loads(next(line for line in reversed(stdout.splitlines()) if line[:1] == "{"))


def _environment(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("TTI_DB_PATH", str(tmp_path / "health.duckdb"))
    monkeypatch.setenv("TTI_APP_STATE_PATH", str(tmp_path / "state.sqlite"))
    monkeypatch.setenv("TTI_PROVIDER", "groq")
    monkeypatch.setenv("TTI_PROVIDER_MODE", "local_only")


def _inert_provider(monkeypatch) -> list[str]:
    """Replace the only route to any provider with a recorder; nothing is ever sent."""
    calls: list[str] = []

    async def record(_self, stage, _messages):
        calls.append(stage)
        raise ProviderUnavailableError("inert test provider")

    monkeypatch.setattr(ChatOrchestrator, "_complete_provider", record)
    monkeypatch.setattr(chat_cli, "_ensure_local_server", lambda _config: None)
    return calls


def _client() -> AsyncClient:
    return AsyncClient(transport=ASGITransport(app=create_app()), base_url="http://test")


def _files(lifecycle: DatasetLifecycle) -> dict[str, str]:
    active = lifecycle.active()
    assert active is not None
    paths = (lifecycle.root / "active.json", active.database_path.parent / "manifest.json")
    return {
        path.name: hashlib.sha256(path.read_bytes()).hexdigest()
        for path in (*paths, active.database_path)
    }


def _span(payload) -> tuple[object, object]:
    if not isinstance(payload, dict):
        payload = payload.public_dict()
    return payload["coverage_start"], payload["coverage_end"]


async def _surfaces(monkeypatch) -> dict:
    calls = _inert_provider(monkeypatch)
    async with _client() as c:
        settings = (await c.get("/api/settings")).json()
        views = {
            "status": (await c.get("/api/status")).json()["dataset"],
            "settings": settings["dataset"],
            "quality": settings["quality"],
            "chat_settings": (await c.get("/api/settings?view=chat")).json()["dataset"],
            "dashboard": (await c.get("/api/dashboard/summary")).json(),
        }
        cid = (await c.post("/api/conversations", json={"title": "coverage"})).json()["id"]
        for name, question in (("last_week", _LAST_WEEK), ("this_week", _THIS_WEEK)):
            body = {"question": question, "conversation_id": cid}
            views[name] = (await c.post("/api/chat", json=body)).json()
        views["history"] = (await c.get(f"/api/conversations/{cid}/turns")).json()
    for name, question in (("cli", _LAST_WEEK), ("cli_this_week", _THIS_WEEK)):
        answer = await chat_cli._ask_question(question, cache_mode="fresh")
        views[name] = answer.model_dump(mode="json")
    assert calls == [], "a recognised question reached the provider"
    return views


def _stored(history: list[dict]) -> list[tuple[str, dict]]:
    return [(turn["question"], json.loads(turn["response_json"])["data"]) for turn in history]


@pytest.mark.parametrize(
    ("rings", "receipt", "shown"),
    [
        (("2026-08-09T20:00:00",), ("2026-08-02", "2026-08-10"), ("2026-08-02", "2026-08-09")),
        (
            ("2026-08-01", "2026-08-09T20:00:00", "2026-08-03x", "2026-08-01 "),
            ("2026-08-01", "2026-08-10"),
            ("2026-08-01", "2026-08-09"),
        ),
        (("2026-08-01", "2026-08-09"), ("2026-08-01", "2026-08-09"), ("2026-08-01", "2026-08-09")),
    ],
    ids=["timestamp", "mixed", "exact"],
)
async def test_surfaces_show_exact_days_while_the_receipt_stays_v1(
    tmp_path, monkeypatch, rings, receipt, shown
):
    report = _import(tmp_path, monkeypatch, rings)
    lifecycle, repo = DatasetLifecycle(), AppStateRepository()
    before = _files(lifecycle)
    active = lifecycle.active()
    assert active is not None and _span(active.dataset) == receipt
    assert _span(repo.get_active()) == receipt
    assert _span(report) == shown

    views = await _surfaces(monkeypatch)
    for name in ("status", "settings", "quality", "chat_settings"):
        assert _span(views[name]) == shown, name
    resource = views["dashboard"]["resource"]
    assert (*_span(resource), resource["effective_end"]) == (*shown, "2026-08-09")
    last_week, this_week = views["last_week"], views["this_week"]
    assert last_week["data"]["start_date"] == "2026-07-27"
    assert (last_week["data"]["end_date"], last_week["data"]["total_steps"]) == ("2026-08-02", 100)
    assert (this_week["data"]["start_date"], this_week["data"]["end_date"]) == (
        "2026-08-03",
        "2026-08-09",
    )
    assert sum(point["value"] or 0 for point in this_week["data"]["series"]) == 500
    assert views["cli"]["data"] == last_week["data"]
    assert views["cli_this_week"]["data"] == this_week["data"]
    for answer in (last_week, this_week, views["cli"], views["cli_this_week"]):
        assert _span(answer["metadata"]) == shown
    assert _stored(views["history"]) == [
        (_LAST_WEEK, last_week["data"]),
        (_THIS_WEEK, this_week["data"]),
    ]

    # Restart twice: recovery re-verifies the v1 receipt and changes nothing.
    for mode in ("recover", "startup"):
        _child(tmp_path, mode)
    clear_dashboard_cache()
    assert _files(lifecycle) == before
    assert _span(repo.get_active()) == receipt
    again = await _surfaces(monkeypatch)
    for name in ("status", "settings", "quality", "chat_settings"):
        assert again[name] == views[name], name
    assert again["last_week"]["data"] == last_week["data"]


@pytest.mark.parametrize(
    ("rings", "receipt"),
    [
        (("2026-08-09T20:00:00",), ("2026-08-10", "2026-08-10")),
        (("unknown", "2026-13-45"), (None, None)),
        # A valid day outside the queryable range: every key is canonical, no dates.
        (("0001-01-01",), (None, None)),
    ],
    ids=["castable-key", "non-castable-keys", "unqueryable-exact-key"],
)
async def test_undated_imports_ask_for_dates_and_never_reach_a_provider(
    tmp_path, monkeypatch, rings, receipt
):
    report = _import(tmp_path, monkeypatch, rings, steps=())
    active = DatasetLifecycle().active()
    assert active is not None
    assert _span(active.dataset) == receipt
    assert _span(report) == (None, None)

    views = await _surfaces(monkeypatch)
    for name in ("status", "settings", "quality", "chat_settings"):
        assert _span(views[name]) == (None, None), name
    # The dashboard's default window is a clock placeholder that claims no data.
    resource = views["dashboard"]["resource"]
    assert (views["dashboard"]["days"], resource["state"]) == ([], "empty")
    assert _span(resource) == (None, None)
    clock = date.today().isoformat()
    answers = ("last_week", "this_week", "cli", "cli_this_week")
    for answer in (views[name] for name in answers):
        assert answer["data"]["reason"] == "clarification_needed"
        assert answer["data"]["text"].startswith(_MISSING_ANCHOR)
        assert clock not in json.dumps(answer["data"])
        assert _span(answer["metadata"]) == (None, None)
        assert answer["metadata"]["followup_suggestions"] == []
    assert views["cli"]["data"] == views["last_week"]["data"]
    assert views["cli_this_week"]["data"] == views["this_week"]["data"]
    assert _stored(views["history"]) == [
        (_LAST_WEEK, views["last_week"]["data"]),
        (_THIS_WEEK, views["this_week"]["data"]),
    ]

    # Positive control: an unrecognised question does reach the inert recorder.
    calls = _inert_provider(monkeypatch)
    async with _client() as c:
        control = (await c.post("/api/chat", json={"question": _UNKNOWN})).json()
    assert (calls, control["template_id"]) == (["planning"], "fallback")
    await chat_cli._ask_question(_UNKNOWN, cache_mode="fresh")
    assert calls == ["planning", "planning"]


async def test_no_active_import_keeps_its_own_guidance(tmp_path, monkeypatch):
    _environment(tmp_path, monkeypatch)
    # An empty export is refused, so it never becomes an import without dates.
    export = tmp_path / "export" / "export.xml"
    export.parent.mkdir()
    export.write_text("<HealthData></HealthData>", encoding="utf-8")
    _child(tmp_path, "import", export, expected=1)
    calls = _inert_provider(monkeypatch)
    async with _client() as c:
        status = (await c.get("/api/status")).json()
        answers = [
            (await c.post("/api/chat", json={"question": question})).json()
            for question in (_LAST_WEEK, _THIS_WEEK)
        ]
    for question in (_LAST_WEEK, _THIS_WEEK):
        answers.append((await chat_cli._ask_question(question)).model_dump(mode="json"))
    assert status == {"readiness": "no_active_import", "dataset": None}
    for answer in answers:
        data = answer["data"]
        assert (data["reason"], data["text"]) == ("no_matching_data", _NO_IMPORT)
    assert calls == []


async def test_projection_cache_follows_generations_and_never_keeps_a_failure(
    tmp_path, monkeypatch
):
    _import(tmp_path, monkeypatch, ("2026-08-09T20:00:00",))
    lifecycle = DatasetLifecycle()
    first = lifecycle.active()
    assert first is not None
    before = _files(lifecycle)
    healthy = dashboard_cache.has_noncanonical_summary_key

    def broken(_conn):
        raise duckdb.Error("synthetic projection failure")

    clear_dashboard_cache()
    async with _client() as c:
        monkeypatch.setattr(dashboard_cache, "has_noncanonical_summary_key", broken)
        failed = await c.get("/api/status")
        monkeypatch.setattr(dashboard_cache, "has_noncanonical_summary_key", healthy)
        recovered = await c.get("/api/status")
    assert (failed.status_code, failed.json()["detail"]) == (409, _RECOVERY)
    assert _span(recovered.json()["dataset"]) == ("2026-08-02", "2026-08-09")
    # A failed projection neither retires nor changes the generation.
    assert _files(lifecycle) == before and first.database_path.is_file()
    assert lifecycle.active() == first

    # Same v1 receipt, other days: a new generation never reuses the old projection.
    _import(tmp_path, monkeypatch, ("2026-08-10",), name="second")
    second = lifecycle.active()
    assert second is not None and second.dataset.id != first.dataset.id
    assert _span(second.dataset) == _span(first.dataset) == ("2026-08-02", "2026-08-10")
    async with _client() as c:
        status = (await c.get("/api/status")).json()["dataset"]
    assert (status["id"], _span(status)) == (second.dataset.id, ("2026-08-02", "2026-08-10"))


def test_recovery_refuses_a_manifest_resealed_with_analytic_dates(tmp_path, monkeypatch):
    _import(tmp_path, monkeypatch, ("2026-08-09T20:00:00",))
    lifecycle, repo = DatasetLifecycle(), AppStateRepository()
    active = lifecycle.active()
    assert active is not None
    pointer_path = lifecycle.root / "active.json"
    manifest_path = active.database_path.parent / "manifest.json"
    manifest = json.loads(manifest_path.read_bytes())
    manifest["dataset"]["coverage_end"] = "2026-08-09"
    manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
    pointer = json.loads(pointer_path.read_bytes())
    pointer["manifest_sha256"] = hashlib.sha256(manifest_path.read_bytes()).hexdigest()
    pointer_path.write_text(json.dumps(pointer), encoding="utf-8")
    database = active.database_path.read_bytes()

    with pytest.raises(DatasetRecoveryError):
        lifecycle.recover(repo)
    assert active.database_path.read_bytes() == database
    assert json.loads(pointer_path.read_bytes()) == pointer
    assert _span(repo.get_active()) == ("2026-08-02", "2026-08-10")
