"""Resilience, event-loop responsiveness, and failure-cleanup regressions for local imports."""

from __future__ import annotations

import asyncio
import threading
from contextlib import asynccontextmanager, contextmanager
from datetime import UTC, datetime
from pathlib import Path

import pytest
from httpx import ASGITransport, AsyncClient, Response
from starlette.requests import ClientDisconnect

from app.api import imports
from app.db.dataset_lifecycle import DatasetLifecycle
from app.main import create_app
from app.state.import_artifacts import ImportOperation, JobRecord, load_jobs, recover_imports

_TIMEOUT = 5.0
_SENTINEL = "secret-disk-sentinel-9812"
_FIXTURE_XML = Path(__file__).resolve().parents[1] / "fixtures" / "sample_reordered_children.xml"


def _ok_worker(path: Path, *, include_routes: bool = False) -> dict[str, object]:
    return {"mode": "v2", "source_size_bytes": path.stat().st_size, "counts": {"records": 1}}


def _payload(archive: bool, count: int = 16) -> tuple[str, list[bytes]]:
    if archive:
        chunks = [b"PK\x03\x04" + b"a" * 28, *(f"z-{i}".encode() for i in range(1, count))]
        return "/api/imports?filename=export.zip&include_routes=true", chunks
    mid = [f"<R i='{i}'/>".encode() for i in range(1, count - 1)]
    return "/api/imports?filename=export.xml", [b"<HealthData>", *mid, b"</HealthData>"]


async def _stream(chunks: list[bytes], counter: list[int] | None = None):
    for chunk in chunks:
        if counter is not None:
            counter[0] += 1
        yield chunk


class _Barrier:
    """Thread-to-event-loop barrier with watchdog timeout (no sleep timings)."""

    def __init__(self) -> None:
        self.loop = asyncio.get_running_loop()
        self._tid = threading.get_ident()
        self.entered = asyncio.Event()
        self.release = threading.Event()
        self.exited = threading.Event()
        self.ran_on_loop = False
        self.released = False
        self._tripped = False

    def block_once(self) -> None:
        if self._tripped:
            return
        self._tripped = True
        self.loop.call_soon_threadsafe(self.entered.set)
        try:
            self.ran_on_loop = threading.get_ident() == self._tid
            self.released = False if self.ran_on_loop else self.release.wait(_TIMEOUT)
        finally:
            self.exited.set()

    async def yield_turn(self) -> None:
        done = asyncio.Event()
        self.loop.call_soon(done.set)
        await asyncio.wait_for(done.wait(), _TIMEOUT)

    async def wait_entered(self, timeout: float = _TIMEOUT) -> None:
        await asyncio.wait_for(self.entered.wait(), timeout)
        assert not self.ran_on_loop

    async def wait_exited(self, timeout: float = _TIMEOUT) -> None:
        assert await asyncio.to_thread(self.exited.wait, timeout)
        assert self.released

    @asynccontextmanager
    async def hold(self, coro):
        task = asyncio.create_task(coro)
        try:
            await self.wait_entered()
            assert not task.done()
            yield task
        finally:
            self.release.set()
            await asyncio.wait_for(asyncio.gather(task, return_exceptions=True), _TIMEOUT)


def _patch_writer(monkeypatch, on_write):
    orig = ImportOperation.upload_writer
    files: list[Path] = []
    closed = threading.Event()
    errs: list[BaseException] = []

    @contextmanager
    def wrapped(self, path):
        if path == self.archive_path:
            files.extend([self.upload_path, self.archive_path])
        else:
            files.append(path)
        with orig(self, path) as out:
            write_count = 0

            class _Proxy:
                __getattr__ = out.__getattribute__

                def write(self, data):
                    nonlocal write_count
                    write_count += 1
                    on_write(write_count)
                    try:
                        return out.write(data)
                    except BaseException as exc:
                        errs.append(exc)
                        raise

            try:
                yield _Proxy()
            finally:
                closed.set()

    monkeypatch.setattr(ImportOperation, "upload_writer", wrapped)
    return files, closed, errs


@pytest.fixture
async def client(monkeypatch, tmp_path):
    """Isolate synthetic paths, fresh manager, registries, and async HTTP client."""
    monkeypatch.setenv("TTI_DB_PATH", str(tmp_path / "health.duckdb"))
    monkeypatch.setenv("TTI_APP_STATE_PATH", str(tmp_path / "state.sqlite"))
    monkeypatch.setenv("TTI_LOCAL_AUTOSTART", "0")
    manager = imports.ImportJobManager()
    monkeypatch.setattr(imports, "import_jobs", manager)
    monkeypatch.setattr(imports, "_UPLOAD_OPERATIONS", {})
    monkeypatch.setattr(imports, "_IMPORT_PROCESSES", {})
    monkeypatch.setattr(imports, "_CANCELLED_IMPORTS", set())
    try:
        async with AsyncClient(transport=ASGITransport(app=create_app()), base_url="http://t") as c:
            yield c
    finally:
        pending = [task for task in list(manager._tasks) if not task.done()]
        if pending:
            for task in pending:
                task.cancel()
            await asyncio.wait(pending, timeout=_TIMEOUT)


async def _drain(timeout: float = _TIMEOUT) -> list[BaseException]:
    errs: list[BaseException] = []
    while tasks := list(imports.import_jobs._tasks):
        res = await asyncio.wait_for(asyncio.gather(*tasks, return_exceptions=True), timeout)
        errs.extend(item for item in res if isinstance(item, BaseException))
    return errs


def _assert_safe_text(tmp_path: Path, text: str) -> None:
    assert all(tok not in text for tok in (_SENTINEL, str(tmp_path), "ENOSPC", "fsync"))


def _assert_clean(tmp_path: Path, text: str = "") -> None:
    _assert_safe_text(tmp_path, text)
    assert not list(tmp_path.rglob("upload.*"))
    assert not any(job.state in {"queued", "running"} for job in load_jobs())


def _assert_terminal_consistency(job_id: str, live_body: dict[str, object]) -> None:
    stored = {job.id: job for job in load_jobs()}
    assert job_id in stored
    disk_job = stored[job_id]
    assert disk_job.state == live_body["state"]
    assert disk_job.progress == live_body["progress"]
    assert disk_job.error == live_body["error"]
    assert disk_job.report == live_body["report"]


async def _assert_failed_job(client: AsyncClient, tmp_path: Path, job_id: str) -> None:
    resp = await client.get(f"/api/imports/{job_id}")
    assert resp.status_code == 200
    body = resp.json()
    assert body["state"] == "failed"
    assert body["progress"] == 0
    assert body["error"] is not None
    _assert_clean(tmp_path, resp.text)
    _assert_terminal_consistency(job_id, body)


async def _assert_retry(client: AsyncClient, tmp_path: Path) -> None:
    retry = await client.post("/api/imports?filename=retry.xml", content=b"<HealthData />")
    assert retry.status_code == 202
    assert not await _drain()
    retry_id = retry.json()["id"]
    resp = await client.get(f"/api/imports/{retry_id}")
    assert resp.status_code == 200
    body = resp.json()
    assert body["state"] == "succeeded"
    _assert_clean(tmp_path, resp.text)
    _assert_terminal_consistency(retry_id, body)


@pytest.mark.parametrize("after_rename", [False, True], ids=["pre_write", "post_rename"])
async def test_committed_generation_wins_after_error_and_final_save_failure(
    monkeypatch, tmp_path, client, after_rename
):
    monkeypatch.setenv("TTI_INGEST_WORKERS", "1")
    real_run = imports._run_import
    orig_save = ImportOperation.save_job
    orig_write = ImportOperation.write_record
    orig_recover = imports.recover_imports
    barrier = _Barrier()
    faults: set[str] = set()
    block_closed_writes = True

    def run_then_fail(path, *, include_routes=False):
        real_run(path, include_routes=include_routes)
        faults.add("run")
        raise RuntimeError(f"post-commit {_SENTINEL} {path}")

    def fail_final(self, job):
        if job.state in {"succeeded", "failed"}:
            faults.add("final")
            if after_rename:
                orig_save(self, job)
            raise OSError(f"ENOSPC fsync {_SENTINEL} {tmp_path}/final.json")
        orig_save(self, job)

    def fail_closed_write(self, record):
        if block_closed_writes and record.closed:
            faults.add("closed")
            raise OSError(f"ENOSPC fsync {_SENTINEL} {tmp_path}/closed.json")
        orig_write(self, record)

    def held_recover(*args, **kwargs):
        barrier.block_once()
        return orig_recover(*args, **kwargs)

    monkeypatch.setattr(imports, "_run_import", run_then_fail)
    monkeypatch.setattr(ImportOperation, "save_job", fail_final)
    monkeypatch.setattr(ImportOperation, "write_record", fail_closed_write)
    monkeypatch.setattr(imports, "recover_imports", held_recover)

    async def assert_running(job_id: str) -> None:
        detail = await client.get(f"/api/imports/{job_id}")
        listed = await client.get("/api/imports")
        assert detail.status_code == 200
        assert listed.status_code == 200
        _assert_safe_text(tmp_path, detail.text + listed.text)
        body = detail.json()
        item = next((j for j in listed.json() if j["id"] == job_id), None)
        assert item is not None
        assert body["state"] == "running" and body["progress"] == 0
        assert body["report"] is None and body["error"] is None and body["completed_at"] is None
        assert item == body
        assert list(tmp_path.rglob("upload.*"))

    try:
        res = await client.post(
            "/api/imports?filename=export.xml", content=_FIXTURE_XML.read_bytes()
        )
        assert res.status_code == 202
        job_id = res.json()["id"]
        await barrier.wait_entered(30.0)
        await assert_running(job_id)
    finally:
        barrier.release.set()

    await barrier.wait_exited()
    assert not await _drain(timeout=30.0)
    assert faults == {"run", "final", "closed"}

    active = DatasetLifecycle().active()
    assert active is not None and active.dataset.id.startswith("ds_")
    await assert_running(job_id)
    if after_rename:
        monkeypatch.setattr(imports, "import_jobs", imports.ImportJobManager())
        await asyncio.to_thread(imports.recover_import_jobs)
        await assert_running(job_id)

    block_closed_writes = False
    restored: dict[str, object] | None = None
    for fresh in (False, True):
        if fresh:
            monkeypatch.setattr(imports, "import_jobs", imports.ImportJobManager())
            await asyncio.to_thread(imports.recover_import_jobs)
        resp = await client.get(f"/api/imports/{job_id}")
        assert resp.status_code == 200
        _assert_clean(tmp_path, resp.text)
        body = resp.json()
        assert body["state"] == "succeeded"
        assert body["progress"] == 100
        assert body["error"] is None
        assert body["report"]["dataset_version_id"] == active.dataset.id
        _assert_terminal_consistency(job_id, body)
        if restored is None:
            restored = body
        else:
            assert body == restored
    status_resp = await client.get("/api/status")
    assert status_resp.status_code == 200
    status = status_resp.json()
    assert status["readiness"] == "ready"
    assert status["dataset"]["id"] == active.dataset.id
    assert not list((DatasetLifecycle().root / "staging").glob("*"))


@pytest.mark.parametrize(
    ("stage", "after", "fail_final"),
    [
        ("queued", False, False),
        ("queued", True, False),
        ("running", False, False),
        ("running", True, True),
        ("succeeded", False, False),
        ("failed", True, False),
    ],
)
async def test_save_job_failures_clean_up_and_allow_retry(
    monkeypatch, tmp_path, client, stage, after, fail_final
):
    calls = 0
    orig_save = ImportOperation.save_job
    first_id: str | None = None
    seen: set[str] = set()

    def fake_worker(path, *, include_routes=False):
        nonlocal calls
        calls += 1
        if calls == 1 and stage == "failed":
            seen.add("worker")
            raise RuntimeError(f"worker failure {_SENTINEL}")
        return _ok_worker(path, include_routes=include_routes)

    def faulty_save(self, job):
        nonlocal first_id
        if first_id is None and job.state == "queued":
            first_id = job.id
        if job.id == first_id and "stage" not in seen and job.state == stage:
            seen.add("stage")
            if after:
                orig_save(self, job)
            raise OSError(f"ENOSPC fsync {_SENTINEL} {tmp_path}/{stage}.json")
        if job.id == first_id and fail_final and job.state in {"succeeded", "failed"}:
            seen.add("final")
            raise OSError(f"ENOSPC fsync {_SENTINEL} {tmp_path}/final.json")
        orig_save(self, job)

    monkeypatch.setattr(imports, "_run_import", fake_worker)
    monkeypatch.setattr(ImportOperation, "save_job", faulty_save)
    resp = await client.post("/api/imports?filename=export.xml", content=b"<HealthData />")
    assert not await _drain()
    expected = {"stage"} | ({"final"} if fail_final else set())
    if stage == "failed":
        expected.add("worker")
    assert seen == expected

    if stage == "queued":
        assert resp.status_code == 503
        assert calls == 0
        _assert_clean(tmp_path, resp.text)
        listed = await client.get("/api/imports")
        assert listed.status_code == 200
        listed_jobs = listed.json()
        assert not any(j["state"] in {"queued", "running"} for j in listed_jobs)
        if after:
            assert first_id is not None
            matched = next((j for j in listed_jobs if j["id"] == first_id), None)
            assert matched is not None
            assert matched["state"] == "failed"
            _assert_terminal_consistency(first_id, matched)
    else:
        assert resp.status_code == 202
        assert calls == (0 if stage == "running" else 1)
        # The stub never commits a dataset. A lost success report alone
        # cannot establish successful activation.
        await _assert_failed_job(client, tmp_path, resp.json()["id"])
    await _assert_retry(client, tmp_path)


@pytest.mark.parametrize("archive", [False, True], ids=["xml", "zip"])
@pytest.mark.parametrize("cancel", [False, True], ids=["complete", "double_cancel"])
async def test_upload_disk_stall_bounds_reads_and_survives_double_cancel(
    monkeypatch, tmp_path, client, archive, cancel
):
    endpoint, chunks = _payload(archive)
    seen: list[tuple[bool, bytes]] = []
    barrier = _Barrier()
    yielded = [0]

    def record_worker(path: Path, *, include_routes: bool = False) -> dict[str, object]:
        seen.append((include_routes, path.read_bytes()))
        return _ok_worker(path, include_routes=include_routes)

    def block_write(_write_index: int) -> None:
        barrier.block_once()

    monkeypatch.setattr(imports, "_run_import", record_worker)
    files, closed, errs = _patch_writer(monkeypatch, block_write)
    resp: Response | None = None
    async with barrier.hold(client.post(endpoint, content=_stream(chunks, yielded))) as task:
        if cancel:
            for _ in range(2):
                task.cancel()
                await barrier.yield_turn()
        for _ in range(2):
            health = await client.get("/health")
            assert health.status_code == 200
        assert yielded[0] <= 3
        assert not task.done()
        if cancel:
            assert not barrier.exited.is_set()
            assert not closed.is_set()
            assert files
            assert all(p.exists() for p in files)
            await asyncio.wait_for(asyncio.to_thread(recover_imports), _TIMEOUT)
            assert all(p.exists() for p in files)
        barrier.release.set()
        if cancel:
            with pytest.raises(asyncio.CancelledError):
                await asyncio.wait_for(task, _TIMEOUT)
        else:
            resp = await asyncio.wait_for(task, _TIMEOUT)

    await barrier.wait_exited()
    assert await asyncio.to_thread(closed.wait, _TIMEOUT)
    assert not errs
    if cancel:
        await _assert_retry(client, tmp_path)
    else:
        assert resp is not None and resp.status_code == 202
        job_id = resp.json()["id"]
        assert not await _drain()
        assert seen == [(archive, b"".join(chunks))]
        detail = await client.get(f"/api/imports/{job_id}")
        assert detail.status_code == 200
        body = detail.json()
        assert body["state"] == "succeeded"
        _assert_clean(tmp_path, detail.text)
        _assert_terminal_consistency(job_id, body)


@pytest.mark.parametrize("archive", [False, True], ids=["xml", "zip"])
async def test_upload_write_error_and_disconnect_clean_up(monkeypatch, tmp_path, client, archive):
    endpoint, chunks = _payload(archive, count=4)
    monkeypatch.setattr(imports, "_run_import", _ok_worker)
    write_error_injected = False

    async def disconnecting():
        yield chunks[0]
        raise ClientDisconnect()

    def fail_second_write(write_index: int) -> None:
        nonlocal write_error_injected
        if write_index == 2:
            write_error_injected = True
            raise OSError(f"ENOSPC {_SENTINEL} {tmp_path}/u")

    with pytest.raises(ClientDisconnect):
        await client.post(endpoint, content=disconnecting())
    _assert_clean(tmp_path)

    _patch_writer(monkeypatch, fail_second_write)
    resp = await client.post(endpoint, content=_stream(chunks))
    assert write_error_injected
    assert resp.status_code == 503
    _assert_clean(tmp_path, resp.text)
    await _assert_retry(client, tmp_path)


@pytest.mark.parametrize("endpoint", ["list", "get"])
async def test_blocked_load_jobs_on_list_or_get(monkeypatch, client, endpoint):
    monkeypatch.setattr(imports, "_run_import", _ok_worker)
    seed = await client.post("/api/imports?filename=s.xml", content=b"<HealthData />")
    assert seed.status_code == 202
    job_id = seed.json()["id"]
    assert not await _drain()

    barrier = _Barrier()
    orig_load_jobs = imports.load_jobs
    loads: list[int] = []

    def blocked_load_jobs(*args, **kwargs):
        loads.append(1)
        barrier.block_once()
        return orig_load_jobs(*args, **kwargs)

    monkeypatch.setattr(imports, "load_jobs", blocked_load_jobs)
    detail = f"/api/imports/{job_id}"
    target = "/api/imports" if endpoint == "list" else detail
    burst = ["/api/imports", detail, "/api/imports", detail]
    waiters: list[asyncio.Task[Response]] = []
    async with barrier.hold(client.get(target)) as req:
        try:
            waiters = [asyncio.create_task(client.get(path)) for path in burst]
            await barrier.yield_turn()
            await barrier.yield_turn()
            waiters[0].cancel()
            await barrier.yield_turn()
            assert (await client.get("/health")).status_code == 200
            assert (await client.get("/api/status")).status_code == 200
            assert len(loads) == 1
            assert not req.done() and not any(task.done() for task in waiters[1:])
            barrier.release.set()
            with pytest.raises(asyncio.CancelledError):
                await asyncio.wait_for(waiters[0], _TIMEOUT)
            responses = await asyncio.wait_for(asyncio.gather(req, *waiters[1:]), _TIMEOUT)
        finally:
            barrier.release.set()
            if waiters:
                await asyncio.wait_for(asyncio.gather(*waiters, return_exceptions=True), _TIMEOUT)

    assert barrier.released
    assert not await _drain()
    assert len(loads) == 1
    for path, resp in zip([target, *burst[1:]], responses, strict=True):
        assert resp.status_code == 200
        items = resp.json() if path == "/api/imports" else [resp.json()]
        matched = next((item for item in items if item["id"] == job_id), None)
        assert matched is not None
        assert matched["state"] == "succeeded"
        _assert_terminal_consistency(job_id, matched)


async def test_held_worker_contention_double_cancel_and_retry(monkeypatch, tmp_path, client):
    barrier = _Barrier()
    signalled = asyncio.Event()
    active = 0
    max_active = 0

    def held_worker(path, *, include_routes=False):
        nonlocal active, max_active
        active += 1
        max_active = max(max_active, active)
        try:
            barrier.block_once()
            return _ok_worker(path, include_routes=include_routes)
        finally:
            active -= 1

    def fail_terminate(_upload_path: Path) -> None:
        barrier.loop.call_soon_threadsafe(signalled.set)
        raise OSError(f"signal failed {_SENTINEL}")

    monkeypatch.setattr(imports, "_run_import", held_worker)
    monkeypatch.setattr(imports, "_terminate_import_process", fail_terminate)
    try:
        url = "/api/imports?filename=export.zip&include_routes=true"
        created = await client.post(url, content=b"PK\x03\x04hold")
        assert created.status_code == 202
        job_id = created.json()["id"]
        await barrier.wait_entered()
        live = set(tmp_path.rglob("upload.*"))
        assert len(live) == 2

        async def check():
            posts = [client.post("/api/imports", content=b"<HealthData />") for _ in range(3)]
            got = await asyncio.wait_for(
                asyncio.gather(
                    *posts,
                    client.get("/api/imports"),
                    client.get(f"/api/imports/{job_id}"),
                    client.get("/health"),
                ),
                _TIMEOUT,
            )
            assert [r.status_code for r in got[:3]] == [409, 409, 409]
            assert any(j["id"] == job_id and j["state"] == "running" for j in got[3].json())
            assert got[4].json()["state"] == "running"
            assert got[5].status_code == 200
            assert set(tmp_path.rglob("upload.*")) == live
            assert imports.import_jobs._active_job_id == job_id
            (op,) = imports._UPLOAD_OPERATIONS.values()
            assert op.id == job_id and op.fd >= 0

        await check()
        run_task = next(iter(imports.import_jobs._tasks))
        for first in (True, False):
            run_task.cancel()
            if first:
                await asyncio.wait_for(signalled.wait(), _TIMEOUT)
            await barrier.yield_turn()
            assert (await client.get("/health")).status_code == 200
        await check()
        assert not barrier.exited.is_set()
        assert not run_task.done()
    finally:
        barrier.release.set()

    await barrier.wait_exited()
    drain_errors = await _drain()
    assert not [err for err in drain_errors if not isinstance(err, asyncio.CancelledError)]
    assert max_active == 1
    assert imports.import_jobs._active_job_id is None
    assert not imports._UPLOAD_OPERATIONS
    await _assert_failed_job(client, tmp_path, job_id)
    await _assert_retry(client, tmp_path)


async def test_restart_live_operation_reconciles_after_owner_closes(monkeypatch, tmp_path, client):
    monkeypatch.setattr(imports, "_run_import", _ok_worker)
    lifecycle = DatasetLifecycle()
    operation = ImportOperation.create(lifecycle)
    try:
        with operation.upload_writer(operation.upload_path) as out:
            out.write(b"<HealthData />")
        now = datetime.now(UTC).isoformat()
        operation.save_job(
            JobRecord(
                id=operation.id,
                filename="export.xml",
                state="running",
                progress=0,
                created_at=now,
                started_at=now,
            )
        )
        await asyncio.to_thread(imports.recover_import_jobs)

        with lifecycle.writer_lock():
            get_resp, list_resp, post_resp = await asyncio.wait_for(
                asyncio.gather(
                    client.get(f"/api/imports/{operation.id}"),
                    client.get("/api/imports"),
                    client.post("/api/imports?filename=blocked.xml", content=b"<HealthData />"),
                ),
                _TIMEOUT,
            )
            assert operation.upload_path.exists()

        assert get_resp.status_code == 200
        assert get_resp.json()["state"] == "running"
        assert list_resp.status_code == 200
        assert any(
            item["id"] == operation.id and item["state"] == "running" for item in list_resp.json()
        )
        assert post_resp.status_code == 409
        assert operation.upload_path.exists()
    finally:
        operation.close()

    await _assert_failed_job(client, tmp_path, operation.id)
    assert not operation.upload_path.exists()
    await _assert_retry(client, tmp_path)


@pytest.mark.parametrize("outcome", ["failed", "succeeded"])
async def test_first_poll_while_another_owner_is_finalizing(client, outcome):
    """A new reader may first encounter the job after a provisional terminal save."""
    lifecycle = DatasetLifecycle()
    op = ImportOperation.create(lifecycle)
    now = datetime.now(UTC).isoformat()
    try:
        op.save_job(
            JobRecord(
                id=op.id,
                filename="export.xml",
                state=outcome,
                progress=100 if outcome == "succeeded" else 0,
                created_at=now,
                started_at=now,
                completed_at=now,
            )
        )
        # The API process started before this operation existed. It has no local
        # running state to protect it against the worker's tentative final result.
        with lifecycle.writer_lock():
            job = (await client.get(f"/api/imports/{op.id}")).json()
            assert job["state"] == "running"
            assert job["progress"] == 0
            assert job["completed_at"] is None
            assert (await client.get("/api/imports")).json() == [job]
            assert (await client.post("/api/imports", content=b"<HealthData/>")).status_code == 409
    finally:
        op.close()
    final = (await client.get(f"/api/imports/{op.id}")).json()
    assert final["state"] == outcome
    assert final["completed_at"] == now


@pytest.mark.parametrize("fail_on_queued", [False, True], ids=["during_run", "queued_after_rename"])
async def test_temporary_write_record_outage_recovers_and_allows_retry(
    monkeypatch, tmp_path, client, fail_on_queued
):
    worker_calls = 0

    def counting_worker(path, *, include_routes=False):
        nonlocal worker_calls
        worker_calls += 1
        return _ok_worker(path, include_routes=include_routes)

    monkeypatch.setattr(imports, "_run_import", counting_worker)
    orig_write = ImportOperation.write_record
    fail_writes = False
    first_id: str | None = None
    faults: set[str] = set()

    def faulty_write(self, record):
        nonlocal fail_writes, first_id
        if fail_writes:
            faults.add("recovery" if record.closed else "save")
            raise OSError(f"ENOSPC fsync {_SENTINEL} {tmp_path}/record.json")
        orig_write(self, record)
        if first_id is None and record.job is not None and record.job.state == "queued":
            first_id = record.job.id
            fail_writes = True
            if fail_on_queued:
                faults.add("queued")
                raise OSError(f"ENOSPC fsync {_SENTINEL} {tmp_path}/queued.json")

    monkeypatch.setattr(ImportOperation, "write_record", faulty_write)
    created = await client.post("/api/imports?filename=export.xml", content=b"<HealthData />")
    assert not await _drain()
    assert first_id is not None

    if fail_on_queued:
        assert created.status_code == 503
        _assert_safe_text(tmp_path, created.text)
        assert worker_calls == 0
        assert {"queued", "recovery"} <= faults
        assert list(tmp_path.rglob("upload.*"))
        assert any(j.id == first_id and j.state == "queued" for j in load_jobs())
        fail_writes = False
        await _assert_retry(client, tmp_path)
    else:
        assert created.status_code == 202
        assert created.json()["id"] == first_id
        assert {"save", "recovery"} <= faults
        during_outage = await client.get(f"/api/imports/{first_id}")
        assert during_outage.status_code == 200
        assert during_outage.json()["state"] == "queued"
        _assert_safe_text(tmp_path, during_outage.text)
        fail_writes = False

    await _assert_failed_job(client, tmp_path, first_id)
    if not fail_on_queued:
        await _assert_retry(client, tmp_path)
