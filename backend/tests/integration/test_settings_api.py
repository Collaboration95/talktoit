"""Settings API contracts: introspection, scoped clears, and health deletion."""

from __future__ import annotations

import json
from pathlib import Path

import duckdb
import pytest
from httpx import ASGITransport, AsyncClient

from app.db.connection import resolve_db_path
from app.db.dashboard_cache import get_cached_capabilities_global, put_cached_capabilities_global
from app.db.queries import CapabilitiesGlobal
from app.ingest.coordinator import ingest_v2 as ingest
from app.main import create_app
from app.state.app_state import AppStateRepository
from app.state.diagnostics import DiagnosticsRepository

FIXTURE = Path(__file__).resolve().parent.parent / "fixtures" / "sample.xml"
SAMPLE_COVERAGE = {
    "steps": {"start": "2026-06-01", "end": "2026-06-10"},
    "resting_hr": {"start": "2026-06-01", "end": "2026-06-10"},
    "active_energy": {"start": "2026-06-01", "end": "2026-06-10"},
    "hrv": {"start": "2026-06-05", "end": "2026-06-10"},
    "sleep": {"start": "2026-06-05", "end": "2026-06-08"},
}


def _client(monkeypatch, tmp_path) -> AsyncClient:
    monkeypatch.setenv("TTI_APP_STATE_PATH", str(tmp_path / "state.sqlite"))
    monkeypatch.setenv("TTI_DB_PATH", str(tmp_path / "health.duckdb"))
    return AsyncClient(transport=ASGITransport(app=create_app()), base_url="http://test")


def _activate_sample_dataset(monkeypatch, tmp_path, fixture: Path = FIXTURE) -> None:
    from tests.integration.test_dataset_crash_recovery import _child

    monkeypatch.setenv("TTI_APP_STATE_PATH", str(tmp_path / "state.sqlite"))
    monkeypatch.setenv("TTI_DB_PATH", str(tmp_path / "health.duckdb"))
    _child(tmp_path, "import", fixture)


async def test_settings_reports_provider_mode_and_storage(monkeypatch, tmp_path) -> None:
    async with _client(monkeypatch, tmp_path) as client:
        settings = (await client.get("/api/settings")).json()
    assert settings["provider"]["mode"] == "local_only"
    assert settings["provider"]["egress_categories"] == []
    assert "app_state_bytes" in settings["storage"]
    assert settings["storage"]["cache"] == {"entries": 0, "bytes": 0}
    assert settings["storage"]["conversations"] == 0
    assert settings["quality"]["vocabulary"] == [
        "available",
        "unavailable",
        "out_of_range",
        "unsupported",
        "malformed",
    ]


async def test_settings_lists_metric_availability_from_import(monkeypatch, tmp_path) -> None:
    _activate_sample_dataset(monkeypatch, tmp_path)
    async with _client(monkeypatch, tmp_path) as client:
        settings = (await client.get("/api/settings")).json()
    assert settings["dataset"] is not None
    states = settings["quality"]["metric_states"]
    assert "steps" in states
    assert states["steps"] in {"available", "out_of_range"}


async def test_scoped_clear_operations_are_independent(monkeypatch, tmp_path) -> None:
    monkeypatch.setenv("TTI_APP_STATE_PATH", str(tmp_path / "state.sqlite"))
    repo = AppStateRepository()
    diagnostics = DiagnosticsRepository()
    repo.put_cached_response("k", "ds", json.dumps({"a": 1}))
    repo.create_conversation("Runs", "ds")
    diagnostics.record(
        "panel", "panel:steps", status="empty", meta={"panel_name": "steps", "state": "empty"}
    )

    async with _client(monkeypatch, tmp_path) as client:
        cleared_cache = await client.request(
            "DELETE",
            "/api/settings/cache",
            json={"confirm": True, "scope": "cache"},
        )
        assert cleared_cache.status_code == 200
        assert cleared_cache.json()["cleared"] == 1
        assert repo.cache_usage() == {"entries": 0, "bytes": 0}

        wrong = await client.request(
            "DELETE",
            "/api/settings/cache",
            json={"confirm": True, "scope": "wrong"},
        )
        assert wrong.status_code == 422

    assert repo.count_conversations() == 1  # history untouched by cache clear
    assert diagnostics.count() == 1  # diagnostics untouched

    async with AsyncClient(
        transport=ASGITransport(app=create_app()), base_url="http://test"
    ) as client:
        cleared_history = await client.request(
            "DELETE",
            "/api/settings/history",
            json={"confirm": True, "scope": "history"},
        )
        assert cleared_history.json()["deleted"] == 1

    assert repo.count_conversations() == 0


async def test_refuses_delete_without_confirmation(monkeypatch, tmp_path) -> None:
    async with _client(monkeypatch, tmp_path) as client:
        refused = await client.request(
            "DELETE",
            "/api/settings/health",
            json={"confirm": False, "scope": "health"},
        )
        assert refused.status_code == 422


async def test_delete_health_data_requires_health_scope_and_deactivates(
    monkeypatch, tmp_path
) -> None:
    monkeypatch.setenv("TTI_APP_STATE_PATH", str(tmp_path / "state.sqlite"))
    monkeypatch.setenv("TTI_DB_PATH", str(tmp_path / "health.duckdb"))
    repo = AppStateRepository()
    path = tmp_path / "health.duckdb"
    conn = duckdb.connect(str(path))
    ingest(str(FIXTURE), conn)
    conn.close()
    repo.activate(
        source_bytes=b"",
        source_size_bytes=0,
        parser_version="v2",
        schema_version="1",
        worker_count=2,
        coverage_start="2026-01-01",
        coverage_end="2026-01-31",
        counts={"records": 1},
    )

    async with AsyncClient(
        transport=ASGITransport(app=create_app()), base_url="http://test"
    ) as client:
        # Wrong scope must not delete health data.
        wrong = await client.request(
            "DELETE",
            "/api/settings/health",
            json={"confirm": True, "scope": "cache"},
        )
        assert wrong.status_code == 422
        assert resolve_db_path().exists()

        deleted = await client.request(
            "DELETE",
            "/api/settings/health",
            json={"confirm": True, "scope": "health"},
        )
        assert deleted.status_code == 200
        assert deleted.json()["deleted"] == 1
    assert not resolve_db_path().exists()
    assert repo.get_active() is None


async def test_delete_health_with_missing_file_still_clears_the_active_dataset(
    monkeypatch, tmp_path
) -> None:
    """An already-absent database must not leave a dangling active manifest."""
    monkeypatch.setenv("TTI_APP_STATE_PATH", str(tmp_path / "state.sqlite"))
    monkeypatch.setenv("TTI_DB_PATH", str(tmp_path / "health.duckdb"))
    repo = AppStateRepository()
    repo.activate(
        source_bytes=b"",
        source_size_bytes=0,
        parser_version="v2",
        schema_version="1",
        worker_count=1,
        coverage_start="2026-01-01",
        coverage_end="2026-01-31",
        counts={"records": 1},
    )
    assert not resolve_db_path().exists()

    async with _client(monkeypatch, tmp_path) as client:
        response = await client.request(
            "DELETE",
            "/api/settings/health",
            json={"confirm": True, "scope": "health"},
        )

    assert response.status_code == 200
    assert response.json()["deleted"] == 0
    assert repo.get_active() is None


async def test_delete_health_reports_a_clear_conflict_when_removal_fails(
    monkeypatch, tmp_path
) -> None:
    """A filesystem failure is a safe 409 after durable deactivation."""
    monkeypatch.setenv("TTI_APP_STATE_PATH", str(tmp_path / "state.sqlite"))
    monkeypatch.setenv("TTI_DB_PATH", str(tmp_path / "health.duckdb"))
    repo = AppStateRepository()
    (tmp_path / "health.duckdb").write_bytes(b"local-database")
    repo.activate(
        source_bytes=b"",
        source_size_bytes=0,
        parser_version="v2",
        schema_version="1",
        worker_count=1,
        coverage_start="2026-01-01",
        coverage_end="2026-01-31",
        counts={"records": 1},
    )
    synthetic_id = "synthetic-conflict-dataset"
    seeded = CapabilitiesGlobal(
        record_health={},
        counts={"records": 1},
        metric_coverage={"steps": {"start": "2026-01-01", "end": "2026-01-31"}},
        usable_counts={"records": 1},
    )
    put_cached_capabilities_global(synthetic_id, True, seeded)
    put_cached_capabilities_global(synthetic_id, False, seeded)
    assert get_cached_capabilities_global(synthetic_id, True) is not None
    assert get_cached_capabilities_global(synthetic_id, False) is not None

    from pathlib import Path

    real_unlink = Path.unlink

    def _failing_delete(path, *args, **kwargs):
        if path == tmp_path / "health.duckdb":
            raise OSError("read-only file system")
        return real_unlink(path, *args, **kwargs)

    monkeypatch.setattr(Path, "unlink", _failing_delete)

    async with _client(monkeypatch, tmp_path) as client:
        response = await client.request(
            "DELETE",
            "/api/settings/health",
            json={"confirm": True, "scope": "health"},
        )

    assert response.status_code == 409
    assert "could not be removed" in response.json()["detail"]
    assert repo.get_active() is None
    assert get_cached_capabilities_global(synthetic_id, True) is None
    assert get_cached_capabilities_global(synthetic_id, False) is None


async def test_delete_health_clears_cached_capabilities_only_on_confirmed_delete(
    monkeypatch, tmp_path
) -> None:
    """Confirmed health deletion clears cached global capabilities without touching app state."""
    _activate_sample_dataset(monkeypatch, tmp_path)
    repo = AppStateRepository()
    active = repo.get_active()
    assert active is not None
    dataset_id = active.id
    repo.put_cached_response("k", dataset_id, json.dumps({"a": 1}))
    repo.create_conversation("Runs", dataset_id)

    async with _client(monkeypatch, tmp_path) as client:
        settings_response = await client.get("/api/settings?view=chat")
        assert settings_response.status_code == 200
        payload = settings_response.json()
        assert payload["dataset"]["id"] == dataset_id
        assert payload["quality"]["metric_coverage"] == SAMPLE_COVERAGE

        cached = get_cached_capabilities_global(dataset_id, True)
        assert cached is not None
        assert cached.metric_coverage == SAMPLE_COVERAGE
        put_cached_capabilities_global(dataset_id, False, cached)
        assert get_cached_capabilities_global(dataset_id, False) is not None

        wrong_scope = await client.request(
            "DELETE",
            "/api/settings/health",
            json={"confirm": True, "scope": "cache"},
        )
        assert wrong_scope.status_code == 422
        assert get_cached_capabilities_global(dataset_id, True) is not None
        assert get_cached_capabilities_global(dataset_id, False) is not None

        unconfirmed = await client.request(
            "DELETE",
            "/api/settings/health",
            json={"confirm": False, "scope": "health"},
        )
        assert unconfirmed.status_code == 422
        assert get_cached_capabilities_global(dataset_id, True) is not None
        assert get_cached_capabilities_global(dataset_id, False) is not None

        deleted = await client.request(
            "DELETE",
            "/api/settings/health",
            json={"confirm": True, "scope": "health"},
        )
        assert deleted.status_code == 200
        assert deleted.json() == {"deleted": 1, "scope": "health"}

    assert get_cached_capabilities_global(dataset_id, True) is None
    assert get_cached_capabilities_global(dataset_id, False) is None
    assert repo.get_active() is None
    assert repo.count_conversations() == 1
    assert repo.cache_usage()["entries"] == 1


async def test_chat_view_only_reports_needed_fields_without_probing_a_model(monkeypatch, tmp_path):
    from app.api import settings

    _activate_sample_dataset(monkeypatch, tmp_path)
    repo = AppStateRepository()
    snapshots = 0
    real_snapshot = settings.dataset_snapshot

    def counted_snapshot(*args, **kwargs):
        nonlocal snapshots
        snapshots += 1
        return real_snapshot(*args, **kwargs)

    def forbidden(*_args, **_kwargs):
        raise AssertionError("chat startup must skip readiness, storage and SQLite dataset checks")

    monkeypatch.setattr(settings, "dataset_snapshot", counted_snapshot)
    monkeypatch.setattr(settings, "_local_readiness", forbidden)
    monkeypatch.setattr(AppStateRepository, "get_active", forbidden)
    monkeypatch.setattr(AppStateRepository, "cache_usage", forbidden)
    monkeypatch.setattr(AppStateRepository, "count_conversations", forbidden)
    monkeypatch.setattr(AppStateRepository, "saved_view_count", forbidden)
    monkeypatch.setattr(DiagnosticsRepository, "count", forbidden)
    async with _client(monkeypatch, tmp_path) as client:
        status = (await client.get("/api/status")).json()
        active_id = status["dataset"]["id"]
        assert isinstance(active_id, str) and active_id

        with monkeypatch.context() as patch:
            patch.setenv("TTI_PROVIDER", "groq")
            patch.setenv("LLM_BASE_URL", "https://user:decoy-secret@legacy.example/v1")
            blocked = await client.get("/api/settings?view=chat")
        assert blocked.status_code == 200
        assert blocked.json()["dataset"]["id"] == active_id
        assert blocked.json()["provider"] == {
            "provider": "groq",
            "mode": "local_only",
            "hosted_endpoint_blocked": True,
        }
        assert "decoy-secret" not in blocked.text and "legacy.example" not in blocked.text

        repo.set_provider_config(
            {"provider": "local", "mode": "remote_planning", "model": "synthetic-test-model"}
        )
        snapshots = 0
        response = await client.get("/api/settings?view=chat")
        assert response.status_code == 200
        assert snapshots == 1
        chat = response.json()
        assert set(chat) == {"dataset", "provider", "quality"}
        assert chat["provider"] == {"provider": "local", "mode": "remote_planning"}
        assert chat["dataset"] == {
            "id": active_id,
            "coverage_start": "2026-06-01",
            "coverage_end": "2026-06-10",
            "counts": {"workouts": 3},
        }
        assert status["dataset"]["content_hash_prefix"] not in response.text
        assert str(tmp_path) not in response.text
        assert set(chat["quality"]) == {"metric_states", "metric_coverage"}
        assert chat["quality"]["metric_states"]["steps"] == "available"
        assert chat["quality"]["metric_coverage"] == SAMPLE_COVERAGE
        repo.set_provider_config({"provider": "groq", "mode": "local_only"})
        updated = (await client.get("/api/settings?view=chat")).json()
        assert updated["dataset"] == chat["dataset"]
        assert updated["provider"] == {"provider": "groq", "mode": "local_only"}
        assert updated["quality"] == chat["quality"]
        assert (await client.get("/api/settings?view=unknown")).status_code == 422


async def test_chat_settings_with_no_import_skip_all_capability_queries(monkeypatch, tmp_path):
    from app.api import settings

    def forbidden(*_args, **_kwargs):
        raise AssertionError("no active import to scan")

    monkeypatch.setattr(settings, "resolve_global_capabilities", forbidden)
    async with _client(monkeypatch, tmp_path) as client:
        assert (await client.get("/api/status")).json() == {
            "readiness": "no_active_import",
            "dataset": None,
        }
        response = await client.get("/api/settings?view=chat")
        assert response.status_code == 200
        chat = response.json()
        assert chat["dataset"] is None
        assert set(chat["quality"]["metric_states"].values()) == {"unavailable"}
        assert chat["quality"]["metric_coverage"] == {}


async def test_settings_and_dashboard_share_one_scan_per_activation(monkeypatch, tmp_path):
    import app.db.dashboard_cache as cache

    _activate_sample_dataset(monkeypatch, tmp_path)
    dst_xml = tmp_path / "dst.xml"
    dst_xml.write_text(
        "<HealthData>"
        '<Record type="HKQuantityTypeIdentifierStepCount" sourceName="iPhone" unit="count" '
        'startDate="2024-03-10 11:59:59 -0400" endDate="2024-03-10 11:59:59 -0400" value="500"/>'
        '<Record type="HKQuantityTypeIdentifierStepCount" sourceName="iPhone" unit="count" '
        'startDate="2024-11-03 11:00:00 -0500" endDate="2024-11-03 11:00:00 -0500" value="0"/>'
        '<Record type="HKCategoryTypeIdentifierSleepAnalysis" sourceName="AutoSleep" '
        'startDate="2024-11-03 01:00:00 -0400" endDate="2024-11-03 01:00:00 -0500" '
        'value="HKCategoryValueSleepAnalysisAwake"/>'
        '<Record type="HKQuantityTypeIdentifierActiveEnergyBurned" sourceName="Watch" '
        'startDate="0001-01-01 00:00:00 +0000" endDate="0001-01-01 00:01:00 +0000" '
        'unit="kcal" value="25"/>'
        '<Record type="HKQuantityTypeIdentifierActiveEnergyBurned" sourceName="Watch" '
        'startDate="2024-11-03 10:00:00 -0500" endDate="2024-11-03 10:01:00 -0500" '
        'unit="kcal" value="1e308"/>'
        "</HealthData>",
        encoding="utf-8",
    )
    dst_cov = {"steps": {"start": "2024-03-10", "end": "2024-11-04"}}
    scans = 0
    seen_ids: set[str] = set()
    scan = cache.get_global_capabilities

    def counting(*args, **kwargs):
        nonlocal scans
        scans += 1
        return scan(*args, **kwargs)

    monkeypatch.setattr(cache, "get_global_capabilities", counting)
    monkeypatch.setenv("TTI_PROVIDER", "groq")
    monkeypatch.setenv("TTI_PROVIDER_MODE", "local_only")
    async with _client(monkeypatch, tmp_path) as client:
        for expected_scans in (1, 2):
            if expected_scans == 2:
                _activate_sample_dataset(monkeypatch, tmp_path, dst_xml)
            status_id = (await client.get("/api/status")).json()["dataset"]["id"]
            chat = (await client.get("/api/settings?view=chat")).json()
            full = (await client.get("/api/settings")).json()
            dashboard = (await client.get("/api/dashboard/capabilities")).json()
            flags = {entry["name"]: entry["state"] for entry in dashboard["capabilities"]}
            assert chat["dataset"]["id"] == full["dataset"]["id"] == status_id
            seen_ids.add(status_id)
            assert full["quality"]["metric_states"] == chat["quality"]["metric_states"]
            assert "metric_coverage" not in full["quality"]
            assert chat["quality"]["metric_coverage"] == (
                SAMPLE_COVERAGE if expected_scans == 1 else dst_cov
            )
            if expected_scans == 2:
                # AutoSleep and valid-but-undated energy stay available without a coverage span.
                assert chat["quality"]["metric_states"]["sleep"] == "available"
                assert chat["quality"]["metric_states"]["active_energy"] == "available"
            assert flags["steps"] == chat["quality"]["metric_states"]["steps"]
            assert "storage" in full
            assert scans == expected_scans
        assert len(seen_ids) == 2


async def test_overflow_only_active_energy_import_is_malformed_without_coverage(
    monkeypatch, tmp_path
) -> None:
    from app.db.connection import dataset_snapshot
    from app.db.queries import get_global_capabilities

    energy_type = "HKQuantityTypeIdentifierActiveEnergyBurned"
    overflow_record = (
        f'<Record type="{energy_type}" sourceName="Watch" '
        'startDate="2024-11-03 10:00:00 -0500" endDate="2024-11-03 10:01:00 -0500" '
        'unit="kcal" value="1e308"/>'
    )
    finite_record = (
        f'<Record type="{energy_type}" sourceName="Watch" '
        'startDate="2024-11-05 09:00:00 +0800" endDate="2024-11-05 09:01:00 +0800" '
        'unit="kcal" value="25"/>'
    )
    overflow_only_xml = tmp_path / "overflow_only.xml"
    overflow_only_xml.write_text(f"<HealthData>{overflow_record}</HealthData>", encoding="utf-8")
    mixed_xml = tmp_path / "overflow_mixed.xml"
    mixed_xml.write_text(
        f"<HealthData>{overflow_record}{finite_record}</HealthData>", encoding="utf-8"
    )

    monkeypatch.setenv("TTI_PROVIDER", "groq")
    monkeypatch.setenv("TTI_PROVIDER_MODE", "local_only")
    async with _client(monkeypatch, tmp_path) as client:
        _activate_sample_dataset(monkeypatch, tmp_path, overflow_only_xml)
        with dataset_snapshot() as snap:
            facts = get_global_capabilities(snap.connection, True)
        assert facts.record_health[energy_type] == {"rows": 1, "numeric": 0, "text": 0}
        assert facts.metric_coverage == {}

        chat = (await client.get("/api/settings?view=chat")).json()
        full = (await client.get("/api/settings")).json()
        dashboard = (await client.get("/api/dashboard/capabilities")).json()
        flags = {entry["name"]: entry["state"] for entry in dashboard["capabilities"]}
        assert chat["quality"]["metric_states"]["active_energy"] == "malformed"
        assert full["quality"]["metric_states"]["active_energy"] == "malformed"
        assert flags["active_energy"] == "malformed"
        assert chat["quality"]["metric_coverage"] == {}

        _activate_sample_dataset(monkeypatch, tmp_path, mixed_xml)
        with dataset_snapshot() as snap:
            mixed_facts = get_global_capabilities(snap.connection, True)
        assert mixed_facts.record_health[energy_type] == {"rows": 2, "numeric": 1, "text": 0}
        assert mixed_facts.metric_coverage == {
            "active_energy": {"start": "2024-11-05", "end": "2024-11-05"}
        }

        mixed_chat = (await client.get("/api/settings?view=chat")).json()
        mixed_full = (await client.get("/api/settings")).json()
        mixed_dashboard = (await client.get("/api/dashboard/capabilities")).json()
        mixed_flags = {entry["name"]: entry["state"] for entry in mixed_dashboard["capabilities"]}
        assert mixed_chat["quality"]["metric_states"]["active_energy"] == "available"
        assert mixed_full["quality"]["metric_states"]["active_energy"] == "available"
        assert mixed_flags["active_energy"] == "available"
        assert mixed_chat["quality"]["metric_coverage"] == {
            "active_energy": {"start": "2024-11-05", "end": "2024-11-05"}
        }


# Lexically, 2026-08-02..2026-08-04 holds "2026-08-02T00:00:00" and "2026-08-03x".
_RING_JUNK_KEYS = (
    "2026-08-05T20:00:00",
    "2026-08-03x",
    "2026-08-02T00:00:00",
    "2026-08-01 ",
    "2026-08-00",
)
_RING_WINDOWS = ("", "?start=2026-08-02&end=2026-08-04", "?start=2026-08-05&end=2026-08-05")


def _ring_export(tmp_path: Path, keys: tuple[str, ...]) -> Path:
    """Write one synthetic step day and DTD-complete rings with zero and omitted goals."""
    steps = (
        '<Record type="HKQuantityTypeIdentifierStepCount" sourceName="Synthetic" unit="count" '
        'startDate="2026-08-02 09:00:00 +0800" endDate="2026-08-02 09:05:00 +0800" value="10"/>'
    )
    summaries = "".join(
        f'<ActivitySummary dateComponents="{key}" activeEnergyBurned="0" '
        'activeEnergyBurnedGoal="0" activeEnergyBurnedUnit="kJ" appleMoveTime="0" '
        'appleExerciseTime="0" appleStandHours="0" appleStandHoursGoal="0"/>'
        for key in keys
    )
    export = tmp_path / "rings.xml"
    export.write_text(f"<HealthData>{steps}{summaries}</HealthData>", encoding="utf-8")
    return export


@pytest.mark.parametrize(
    ("valid_keys", "junk_keys", "states"),
    [
        (
            ("2026-07-30", "2026-08-01", "2026-08-05"),
            _RING_JUNK_KEYS,
            ("available", "available", "out_of_range", "available"),
        ),
        ((), _RING_JUNK_KEYS, ("malformed",) * 4),
        ((), (), ("out_of_range", "unavailable", "unavailable", "unavailable")),
    ],
    ids=["mixed", "invalid-only", "none"],
)
async def test_activity_rings_read_only_exact_calendar_day_keys_after_import(
    monkeypatch, tmp_path, valid_keys, junk_keys, states
) -> None:
    """Settings, then dashboard capabilities in each of _RING_WINDOWS, share one day-key rule."""
    from app.db.connection import dataset_snapshot
    from app.db.queries import get_global_capabilities

    monkeypatch.setenv("TTI_PROVIDER", "groq")
    monkeypatch.setenv("TTI_PROVIDER_MODE", "local_only")
    _activate_sample_dataset(monkeypatch, tmp_path, _ring_export(tmp_path, valid_keys + junk_keys))
    stored = len(valid_keys) + len(junk_keys)
    with dataset_snapshot() as snap:
        assert snap.dataset is not None
        assert snap.dataset.counts["activity_summaries"] == stored
        facts = get_global_capabilities(snap.connection, True)
    assert facts.counts["activity_summaries"] == stored
    assert facts.usable_counts["activity_summaries"] == len(valid_keys)

    async with _client(monkeypatch, tmp_path) as client:
        summary = (
            await client.get("/api/dashboard/summary?start=2026-07-30&end=2026-08-05")
        ).json()
        chat = (await client.get("/api/settings?view=chat")).json()
        full = (await client.get("/api/settings")).json()
        dashboards = [
            {
                flag["name"]: flag["state"]
                for flag in (await client.get(f"/api/dashboard/capabilities{query}")).json()[
                    "capabilities"
                ]
            }
            for query in _RING_WINDOWS
        ]

    assert [day["date"] for day in summary["days"]] == sorted(valid_keys, reverse=True)
    assert summary["resource"]["state"] == ("success" if valid_keys else "empty")
    for day in summary["days"]:
        assert (day["energy_kj"], day["exercise_min"], day["stand_hours"]) == (0.0, 0.0, 0)
        assert (day["energy_goal_kj"], day["exercise_goal_min"], day["stand_goal_hours"]) == (
            0.0,
            None,
            0,
        )
    metric_states = chat["quality"]["metric_states"]
    assert full["quality"]["metric_states"] == metric_states
    assert (metric_states["activity_rings"], *(d["activity_rings"] for d in dashboards)) == states
    assert (metric_states["steps"], *(d["steps"] for d in dashboards)) == (
        "available",
        "available",
        "available",
        "out_of_range",
    )
    assert (metric_states["workouts"], dashboards[0]["workouts"]) == ("out_of_range", "unavailable")
