"""Focused regressions for write reduction and durability in recover_imports."""

import fcntl
import json
import os

import duckdb

from app.db.dataset_lifecycle import _TABLES, DatasetLifecycle
from app.db.schema import reset_schema
from app.state.app_state import AppStateRepository
from app.state.import_artifacts import ImportOperation, JobRecord, recover_imports


def _store(root):
    return DatasetLifecycle(root / "health.duckdb"), AppStateRepository(root / "state.sqlite")


def _operation(lifecycle, state, *, index=0, close=True, report=None, generation=None):
    op = ImportOperation.create(lifecycle)
    if generation is not None:
        op.set_generation(generation)
    if state is not None:
        ts = f"2026-10-22T00:{index // 60:02d}:{index % 60:02d}+00:00"
        op.save_job(
            JobRecord(
                id=op.id,
                filename="export.xml",
                state=state,
                progress=100 if state == "succeeded" else 0,
                report=report,
                error="The import was cancelled." if state == "failed" else None,
                created_at=ts,
                started_at=ts if state == "running" else None,
                completed_at=ts if state in {"succeeded", "failed"} else None,
            )
        )
    if close:
        op.close()
    return op


def _spy_writes(monkeypatch):
    writes = []
    original = ImportOperation.write_record

    def tracked(self, record):
        writes.append(self.id)
        return original(self, record)

    monkeypatch.setattr(ImportOperation, "write_record", tracked)
    return writes


def _meta(op):
    return op.record_path.stat().st_ino, op.record_path.read_bytes()


def test_repeated_recovery_skips_unchanged_history_and_preserves_files(monkeypatch, tmp_path):
    lifecycle, repo = _store(tmp_path)
    report = {"mode": "v2", "counts": {"records": 5}}
    ops = [
        _operation(lifecycle, None, index=0),
        _operation(lifecycle, "succeeded", index=1, report=report),
        _operation(lifecycle, "failed", index=2),
        _operation(lifecycle, "running", index=3),
    ]
    _, succeeded, failed, interrupted = ops
    interrupted.upload_path.write_text("<HealthData/>")
    succeeded.upload_path.rename(succeeded.directory / "upload.original")
    succeeded.upload_path.write_text("foreign")
    store = lifecycle.root / "imports"
    (store / "README.txt").write_text("keep")
    (store / "not-an-operation").mkdir()

    writes = _spy_writes(monkeypatch)
    first = recover_imports(lifecycle, repo)
    assert sorted(writes) == sorted(op.id for op in ops)
    assert [job.id for job in first] == [interrupted.id, failed.id, succeeded.id]
    assert first[0].state == "failed"
    assert first[1].error == "The import was cancelled."
    assert first[2].report == report
    assert not interrupted.upload_path.exists()

    snapshots = {op.id: _meta(op) for op in ops}
    for _ in range(2):
        writes.clear()
        assert recover_imports(lifecycle, repo) == first
        assert writes == []
        assert all(_meta(op) == snapshots[op.id] for op in ops)
        assert not list(store.glob("*/record.*.tmp"))

    changed = _operation(lifecycle, "running", index=4)
    writes.clear()
    updated = recover_imports(lifecycle, repo)
    assert writes == [changed.id]
    assert (updated[0].id, updated[0].state) == (changed.id, "failed")
    assert all(_meta(op) == snapshots[op.id] for op in ops)
    assert not changed.upload_path.exists()
    assert succeeded.upload_path.read_text() == "foreign"
    assert (store / "README.txt").read_text() == "keep"
    assert (store / "not-an-operation").is_dir()


def test_recovery_caps_at_newest_100_and_skips_live_operation(monkeypatch, tmp_path):
    lifecycle, repo = _store(tmp_path)
    closed = [_operation(lifecycle, "succeeded", index=i) for i in range(101)]
    recover_imports(lifecycle, repo)
    live = _operation(lifecycle, "running", index=101, close=False)
    live.upload_path.write_text("<HealthData/>")
    before = (_meta(live), _meta(closed[-1]))
    try:
        writes = _spy_writes(monkeypatch)
        jobs = recover_imports(lifecycle, repo)
        assert writes == []
        assert len(jobs) == 100
        assert (jobs[0].id, jobs[0].state, jobs[0].progress) == (live.id, "running", 0)
        assert [job.id for job in jobs[1:]] == [op.id for op in reversed(closed[-99:])]
        assert live.upload_path.exists() and (_meta(live), _meta(closed[-1])) == before
    finally:
        live.close()


def test_late_confirmed_generation_updates_closed_provisional_failure_once(monkeypatch, tmp_path):
    lifecycle, repo = _store(tmp_path)
    export = tmp_path / "export.xml"
    export.write_text("<HealthData/>")
    with lifecycle.writer_lock():
        staging = lifecycle.new_staging()
        with duckdb.connect(str(staging)) as conn:
            reset_schema(conn)
        dataset = repo.build_file_manifest(
            export,
            parser_version="v2",
            schema_version="1",
            worker_count=1,
            coverage_start=None,
            coverage_end=None,
            counts=dict.fromkeys(_TABLES, 0),
        )
    op = _operation(lifecycle, "running", generation=dataset.id)
    assert recover_imports(lifecycle, repo)[0].state == "failed"
    assert json.loads(op.record_path.read_text())["closed"] is True

    with lifecycle.writer_lock():
        lifecycle.activate(staging, dataset, export.parent, repo)
    writes = _spy_writes(monkeypatch)
    promoted = recover_imports(lifecycle, repo)
    assert writes == [op.id]
    assert len(promoted) == 1
    assert (promoted[0].state, promoted[0].progress, promoted[0].error) == ("succeeded", 100, None)
    assert promoted[0].report == {"dataset_version_id": dataset.id}
    snapshot = _meta(op)
    writes.clear()
    assert recover_imports(lifecycle, repo) == promoted
    assert writes == []
    assert _meta(op) == snapshot


def test_change_before_exclusive_lock_is_preserved_without_rewrite(monkeypatch, tmp_path):
    lifecycle, repo = _store(tmp_path)
    op = _operation(lifecycle, "running", close=False)
    op.upload_path.write_text("<HealthData/>")
    lock_stat = op.lock_path.stat()
    committed = None
    orig_flock, orig_write = fcntl.flock, ImportOperation.write_record

    def finish_before_lock(fd, flags):
        nonlocal committed
        if (
            committed is None
            and flags == (fcntl.LOCK_EX | fcntl.LOCK_NB)
            and os.path.samestat(os.fstat(fd), lock_stat)
        ):
            rec = op.read_record()
            assert rec.job is not None
            rec.job.state = "succeeded"
            rec.job.progress = 100
            rec.job.completed_at = rec.job.created_at
            rec.closed = True
            orig_write(op, rec)
            committed = _meta(op)
            op.close()
        return orig_flock(fd, flags)

    try:
        writes = _spy_writes(monkeypatch)
        monkeypatch.setattr(fcntl, "flock", finish_before_lock)
        jobs = recover_imports(lifecycle, repo)
        assert committed is not None
        assert writes == []
        assert len(jobs) == 1
        assert (jobs[0].state, jobs[0].progress) == ("succeeded", 100)
        assert _meta(op) == committed and not op.upload_path.exists()
    finally:
        op.close()


def test_post_rename_dir_sync_failure_retries_sync_before_cleanup(monkeypatch, tmp_path):
    lifecycle, repo = _store(tmp_path)
    op = _operation(lifecycle, "running", close=False)
    op.upload_path.write_text("<HealthData/>")
    staging = op.new_directory("staging", lifecycle.root / "staging")
    (staging / "health.duckdb").write_bytes(b"partial")
    op.close()
    dir_stat = op.directory.stat()
    orig_fsync = os.fsync
    sync_attempts = 0

    def faulty_fsync(fd):
        nonlocal sync_attempts
        if os.path.samestat(os.fstat(fd), dir_stat):
            sync_attempts += 1
            if sync_attempts <= 2:
                raise OSError("directory fsync failed")
        return orig_fsync(fd)

    writes = _spy_writes(monkeypatch)
    monkeypatch.setattr(os, "fsync", faulty_fsync)
    # The rename is visible, but the original job must still be pollable.
    initial = recover_imports(lifecycle, repo)
    persisted = json.loads(op.record_path.read_text())
    assert writes == [op.id]
    assert sync_attempts == 1
    assert [(job.state, job.error) for job in initial] == [("running", None)]
    assert (persisted["closed"], persisted["job"]["state"]) == (True, "failed")
    assert op.upload_path.exists() and staging.exists()

    # A second failed directory sync must withhold cleanup even for a closed record.
    committed = _meta(op)
    writes.clear()
    assert recover_imports(lifecycle, repo) == []
    assert writes == []
    assert sync_attempts == 2
    assert _meta(op) == committed
    assert op.upload_path.exists() and staging.exists()

    recovered = recover_imports(lifecycle, repo)
    assert writes == []
    assert sync_attempts >= 3
    assert _meta(op) == committed
    assert [(job.id, job.state) for job in recovered] == [(op.id, "failed")]
    assert not op.upload_path.exists() and not staging.exists()
