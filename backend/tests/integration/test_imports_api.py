"""Contract tests for the local in-app import manager."""

from __future__ import annotations

import asyncio
import subprocess
import sys
import threading
from collections.abc import Iterator
from pathlib import Path

import pytest
from httpx import ASGITransport, AsyncClient

from app.api import imports
from app.main import create_app


@pytest.fixture(autouse=True)
def reset_import_jobs() -> Iterator[None]:
    """Keep the process-local job manager isolated between tests."""
    imports.import_jobs.jobs.clear()
    imports.import_jobs._active_job_id = None
    yield
    imports.import_jobs.jobs.clear()
    imports.import_jobs._active_job_id = None


@pytest.mark.asyncio
async def test_import_rejects_invalid_file_types_before_queuing(monkeypatch, tmp_path) -> None:
    """Reject unrelated files and route requests without a ZIP."""
    monkeypatch.setenv("TTI_DB_PATH", str(tmp_path / "health.duckdb"))
    monkeypatch.setenv("TTI_APP_STATE_PATH", str(tmp_path / "state.sqlite"))
    async with AsyncClient(
        transport=ASGITransport(app=create_app()), base_url="http://test"
    ) as client:
        response = await client.post("/api/imports?filename=health.zip", content=b"not an export")
        assert response.status_code == 422
        assert "Health ZIP" in response.json()["detail"]
        for request in ("filename=export.html", "filename=export.xml&include_routes=true"):
            response = await client.post(f"/api/imports?{request}", content=b"irrelevant")
            assert response.status_code == 422
    assert not list(tmp_path.rglob("upload.*"))
    assert not imports.import_jobs.jobs


@pytest.mark.asyncio
async def test_import_job_reports_safe_completion(monkeypatch, tmp_path) -> None:
    """An uploaded export returns a pollable report without local paths."""
    monkeypatch.setenv("TTI_DB_PATH", str(tmp_path / "health.duckdb"))

    def fake_import(path, *, include_routes):
        assert include_routes is False
        assert path.exists()
        return {
            "mode": "v2",
            "source_size_bytes": path.stat().st_size,
            "resolved_workers": 1,
            "dataset_version_id": "ds_test",
            "coverage_start": "2026-01-01",
            "coverage_end": "2026-01-02",
            "counts": {"records": 1},
            "timing_seconds": {"total_time_seconds": 0.01},
            "warnings": [],
        }

    monkeypatch.setattr(imports, "_run_import", fake_import)
    async with AsyncClient(
        transport=ASGITransport(app=create_app()), base_url="http://test"
    ) as client:
        created = await client.post("/api/imports?filename=export.xml", content=b"<HealthData />")
        assert created.status_code == 202
        job_id = created.json()["id"]

        job = None
        for _ in range(20):
            job = (await client.get(f"/api/imports/{job_id}")).json()
            if job["state"] in {"succeeded", "failed"}:
                break
            await asyncio.sleep(0.01)

    await asyncio.gather(*list(imports.import_jobs._tasks))
    assert job is not None
    assert job["state"] == "succeeded"
    assert job["progress"] == 100
    assert job["report"]["dataset_version_id"] == "ds_test"
    assert "/" not in str(job["report"])


@pytest.mark.asyncio
@pytest.mark.parametrize("archive", [False, True])
async def test_cancelled_import_keeps_live_upload_until_worker_exit(
    monkeypatch, tmp_path, archive
) -> None:
    """A cancelled import stops the worker, clears the slot, and drops the upload."""
    monkeypatch.setenv("TTI_DB_PATH", str(tmp_path / "health.duckdb"))
    monkeypatch.setenv("TTI_APP_STATE_PATH", str(tmp_path / "state.sqlite"))
    endpoint = "/api/imports?filename=export.zip&include_routes=true" if archive else "/api/imports"
    body_bytes = b"PK\x03\x04test" if archive else b"<HealthData />"
    entered = threading.Event()
    release = threading.Event()
    seen: list[Path] = []

    def blocking_import(path: Path, *, include_routes: bool) -> dict[str, object]:
        assert include_routes == archive
        seen.append(path)
        entered.set()
        assert release.wait(timeout=10)
        return {"mode": "v2", "counts": {}, "warnings": []}

    monkeypatch.setattr(imports, "_run_import", blocking_import)
    async with AsyncClient(
        transport=ASGITransport(app=create_app()), base_url="http://test"
    ) as client:
        created = await client.post(endpoint, content=body_bytes)
        job_id = created.json()["id"]
        assert await asyncio.to_thread(entered.wait, 10), "import worker never started"
        upload_path = seen[0]
        assert upload_path.read_bytes() == body_bytes
        live_files = set(tmp_path.rglob("upload.*"))
        assert len(live_files) == (2 if archive else 1)

        cancelled = await client.delete(f"/api/imports/{job_id}")
        assert cancelled.status_code == 200
        body = cancelled.json()
        assert body["state"] == "running"
        assert body["progress"] == 0
        assert upload_path.exists()
        # A cancellation request cannot erase files still in use or release
        # the slot before the importer has actually stopped.
        next_job = await client.post(endpoint, content=body_bytes)
        assert next_job.status_code == 409
        assert set(tmp_path.rglob("upload.*")) == live_files
        release.set()
        await asyncio.gather(*list(imports.import_jobs._tasks))
        job = (await client.get(f"/api/imports/{job_id}")).json()
        assert job["state"] == "failed"
        assert job["error"] == "The import was cancelled."
        assert not list(tmp_path.rglob("upload.*"))
        next_job = await client.post(endpoint, content=body_bytes)
        assert next_job.status_code == 202
        await asyncio.gather(*list(imports.import_jobs._tasks))
        assert not list(tmp_path.rglob("upload.*"))


def test_cancellation_racing_registration_kills_the_importer(monkeypatch, tmp_path) -> None:
    """A cancel that lands before Popen registration still stops the process."""
    upload = tmp_path / "export.xml"
    upload.write_text("<HealthData/>")
    imports._CANCELLED_IMPORTS.add(str(upload))
    real_popen = subprocess.Popen
    started: list[subprocess.Popen[str]] = []

    def _fake_popen(command: list[str], **kwargs: object) -> subprocess.Popen[str]:
        del command
        process = real_popen(
            [sys.executable, "-c", "import time; time.sleep(30)"],
            **kwargs,  # type: ignore[arg-type]
        )
        started.append(process)
        return process

    monkeypatch.setattr(imports.subprocess, "Popen", _fake_popen)

    with pytest.raises(RuntimeError, match="cancelled"):
        imports._run_import(upload)

    assert started and started[0].returncode is not None
    assert str(upload) not in imports._CANCELLED_IMPORTS


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "payload",
    [
        b"<HealthData/>",
        (
            b'<HealthData xmlns:x="urn:example:synthetic">'
            b'<Record type="HKQuantityTypeIdentifierStepCount" sourceName="Watch" '
            b'unit="count" startDate="2024-01-01 08:00:00 +0000" '
            b'endDate="2024-01-01 08:05:00 +0000" value="100"/>'
            b'<x:Record type="HKQuantityTypeIdentifierStepCount" sourceName="Watch" '
            b'unit="count" startDate="2024-01-01 08:00:00 +0000" '
            b'endDate="2024-01-01 08:05:00 +0000" value="50"/>'
            b"</HealthData>"
        ),
        (
            b"<HealthData>"
            b'<Record type="HKQuantityTypeIdentifierStepCount" sourceName="Watch" '
            b'unit="count" startDate="2024-01-01 08:00:00 +0000" '
            b'endDate="2024-01-01 08:05:00 +0000" value="100"/>'
            b"<SyntheticBroken></HealthData>"
        ),
    ],
    ids=["empty-health-data", "namespaced-health-row", "malformed-after-root"],
)
async def test_http_import_preserves_active_dataset_on_unimportable_xml(
    monkeypatch, tmp_path, payload
) -> None:
    """Empty, namespaced, and broken XML uploads fail safely without replacing active data."""
    from app.db.dataset_lifecycle import DatasetLifecycle
    from app.ingest import run as ingest_run

    db_path = tmp_path / "health.duckdb"
    state_path = tmp_path / "state.sqlite"
    monkeypatch.setenv("TTI_DB_PATH", str(db_path))
    monkeypatch.setenv("TTI_APP_STATE_PATH", str(state_path))
    monkeypatch.setenv("TTI_INGEST_FALLBACK_LEGACY", "1")
    monkeypatch.setenv("TTI_INGEST_WORKERS", "1")

    seed = tmp_path / "seed.xml"
    seed.write_text(
        "<HealthData>"
        '<Record type="HKQuantityTypeIdentifierStepCount" sourceName="Watch" '
        'unit="count" startDate="2024-01-01 08:00:00 +0000" '
        'endDate="2024-01-01 08:05:00 +0000" value="100"/>'
        "</HealthData>"
    )
    monkeypatch.setattr(sys, "argv", ["ingest", str(seed)])
    ingest_run.main()

    previous = DatasetLifecycle(db_path).active()
    assert previous is not None
    previous_bytes = previous.database_path.read_bytes()

    async with AsyncClient(
        transport=ASGITransport(app=create_app()), base_url="http://test"
    ) as client:
        created = await client.post("/api/imports?filename=private-upload.xml", content=payload)
        assert created.status_code == 202
        job_id = created.json()["id"]

        job: dict[str, object] = {}
        for _ in range(200):
            job = (await client.get(f"/api/imports/{job_id}")).json()
            if job["state"] in {"succeeded", "failed"}:
                break
            await asyncio.sleep(0.05)

        await asyncio.gather(*list(imports.import_jobs._tasks))
        status_body = (await client.get("/api/status")).json()

    assert job["state"] == "failed"
    assert job["error"] == imports._FAILED_ERROR
    assert job["report"] is None
    error_text = str(job["error"])
    for private in ("urn:", "SyntheticBroken", "x:", "private-upload", str(tmp_path)):
        assert private not in error_text
    assert status_body["readiness"] == "ready"
    assert status_body["dataset"]["id"] == previous.dataset.id
    assert DatasetLifecycle(db_path).active() == previous
    assert previous.database_path.read_bytes() == previous_bytes
    assert not list(tmp_path.rglob("upload.*"))
