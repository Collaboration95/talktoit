"""Focused tests for ImportOperation.write_record temp lifetime and safety."""

from __future__ import annotations

import os
import stat
import uuid
from unittest.mock import Mock

import pytest

from app.db.dataset_lifecycle import DatasetLifecycle
from app.state.import_artifacts import ImportOperation, JobRecord

_FIXED = uuid.UUID("11111111111111111111111111111111")


@pytest.fixture
def op(tmp_path):
    operation = ImportOperation.create(DatasetLifecycle(tmp_path / "health.duckdb"))
    try:
        yield operation
    finally:
        operation.close()


def _rec(op: ImportOperation, name: str = "export.xml"):
    rec = op.read_record()
    rec.job = JobRecord(
        id=op.id, filename=name, state="queued", progress=0, created_at=rec.created_at
    )
    return rec


def _pin(mp, op):
    mp.setattr(uuid, "uuid4", lambda: _FIXED)
    return op.directory / f"record.{_FIXED.hex}.tmp"


@pytest.mark.parametrize("swap_dir", [False, True])
def test_write_record_order_short_writes_and_held_dir_fsync(op, monkeypatch, tmp_path, swap_dir):
    rec = _rec(op, "daily.xml")
    dir_st = op.directory.stat()
    moved = tmp_path / "moved"
    events = []
    real_write, real_fsync, real_replace = os.write, os.fsync, os.replace

    def spy_fsync(fd):
        st = os.fstat(fd)
        if stat.S_ISDIR(st.st_mode):
            assert os.path.samestat(st, dir_st)
            events.append("dir")
        else:
            events.append("file")
        return real_fsync(fd)

    def spy_replace(src, dst, **kw):
        events.append("replace")
        real_replace(src, dst, **kw)
        if swap_dir:
            op.directory.rename(moved)
            op.directory.mkdir(mode=0o700)

    with monkeypatch.context() as mp:
        mp.setattr(os, "write", lambda fd, data: real_write(fd, data[:17]))
        mp.setattr(os, "fsync", spy_fsync)
        mp.setattr(os, "replace", spy_replace)
        op.write_record(rec)
    target = moved if swap_dir else op.directory
    assert events == ["file", "replace", "dir"]
    assert (target / "record.json").read_bytes() == rec.model_dump_json().encode()
    assert (target / "record.json").stat().st_mode & 0o777 == 0o600
    assert not list(target.glob("*.tmp"))
    if swap_dir:
        assert not list(op.directory.iterdir())


def test_failed_serialization_creates_no_temp_and_preserves_record(op, monkeypatch):
    before, rec = op.record_path.read_bytes(), _rec(op)
    monkeypatch.setattr(type(rec), "model_dump_json", Mock(side_effect=ValueError("serialize")))
    with pytest.raises(ValueError, match="serialize"):
        op.write_record(rec)
    assert not list(op.directory.glob("*.tmp"))
    assert op.record_path.read_bytes() == before


@pytest.mark.parametrize("stage", ["write", "fsync", "replace"])
@pytest.mark.parametrize("fail_unlink", [False, True])
def test_pre_rename_error_cleans_owned_temp_and_allows_retry(op, monkeypatch, stage, fail_unlink):
    before, rec = op.record_path.read_bytes(), _rec(op)

    def fail_stage(*_args, **_kwargs):
        assert len(list(op.directory.glob("*.tmp"))) == 1
        raise OSError(f"{stage} failed")

    with monkeypatch.context() as mp:
        mp.setattr(os, stage, fail_stage)
        if fail_unlink:
            mp.setattr(os, "unlink", Mock(side_effect=PermissionError("unlink failed")))
        with pytest.raises(OSError, match=f"{stage} failed"):
            op.write_record(rec)
    assert op.record_path.read_bytes() == before
    leftovers = list(op.directory.glob("*.tmp"))
    assert len(leftovers) == (1 if fail_unlink else 0)
    op.write_record(rec)
    assert op.read_record() == rec
    assert list(op.directory.glob("*.tmp")) == leftovers


@pytest.mark.parametrize("case", ["dir_fsync_file", "dir_fsync_link", "replace_error_link"])
def test_post_rename_failure_preserves_record_and_occupant(op, monkeypatch, case):
    rec, real_fsync, real_replace = _rec(op, f"{case}.xml"), os.fsync, os.replace
    with monkeypatch.context() as mp:
        occ = _pin(mp, op)

        def hook(*args, **kw):
            if case == "replace_error_link":
                real_replace(*args, **kw)
            elif not stat.S_ISDIR(os.fstat(args[0]).st_mode):
                return real_fsync(*args, **kw)
            assert not occ.exists()
            if case == "dir_fsync_file":
                occ.write_bytes(b"new")
            else:
                os.link(op.record_path, occ)
            raise OSError("post-rename")

        mp.setattr(os, "replace" if case == "replace_error_link" else "fsync", hook)
        with pytest.raises(OSError, match="post-rename"):
            op.write_record(rec)
    expected = b"new" if case == "dir_fsync_file" else rec.model_dump_json().encode()
    assert op.read_record() == rec and occ.read_bytes() == expected
    retried = _rec(op, "retried.xml")
    op.write_record(retried)
    assert op.read_record() == retried and occ.read_bytes() == expected


@pytest.mark.parametrize("fail_fsync", [False, True])
@pytest.mark.parametrize("kind", ["regular", "unlinked", "symlink", "dangling", "hardlink"])
def test_switched_or_linked_temp_aborts_safely(op, monkeypatch, tmp_path, kind, fail_fsync):
    before, rec, real_fsync = op.record_path.read_bytes(), _rec(op), os.fsync
    aside, sentinel = op.directory / "aside", tmp_path / "sentinel"
    sentinel.write_text("keep")
    with monkeypatch.context() as mp:
        tmp = _pin(mp, op)

        def mutate(fd):
            if stat.S_ISDIR(os.fstat(fd).st_mode):
                return real_fsync(fd)
            if kind == "hardlink":
                os.link(tmp, aside)
            else:
                if kind == "unlinked":
                    tmp.unlink()
                else:
                    tmp.rename(aside)
                if kind in {"regular", "unlinked"}:
                    tmp.write_bytes(b"foreign")
                else:
                    tmp.symlink_to(sentinel if kind == "symlink" else tmp_path / "missing")
            if fail_fsync:
                raise OSError("fsync failed")
            return real_fsync(fd)

        mp.setattr(os, "fsync", mutate)
        with pytest.raises(OSError if fail_fsync else ValueError):
            op.write_record(rec)
    st = tmp.lstat()
    if kind in {"regular", "unlinked"}:
        assert stat.S_ISREG(st.st_mode) and tmp.read_bytes() == b"foreign"
    elif kind == "hardlink":
        assert os.path.samestat(st, aside.lstat())
    else:
        assert stat.S_ISLNK(st.st_mode)
    assert sentinel.read_text() == "keep"
    if kind != "unlinked":
        assert aside.exists()
    assert op.record_path.read_bytes() == before


@pytest.mark.parametrize("kind", ["regular", "symlink"])
def test_colliding_temp_is_never_overwritten_or_removed(op, monkeypatch, tmp_path, kind):
    before, rec, sentinel = op.record_path.read_bytes(), _rec(op), tmp_path / "sentinel"
    sentinel.write_text("keep")
    with monkeypatch.context() as mp:
        col = _pin(mp, op)
        if kind == "regular":
            col.write_bytes(b"old")
        else:
            col.symlink_to(sentinel)
        before_st = col.lstat()
        with pytest.raises(FileExistsError):
            op.write_record(rec)
    after = col.lstat()
    assert os.path.samestat(after, before_st)
    assert sentinel.read_text() == "keep"
    if kind == "regular":
        assert col.read_bytes() == b"old"
    else:
        assert stat.S_ISLNK(after.st_mode)
    assert op.record_path.read_bytes() == before


@pytest.mark.parametrize(("mode", "exc"), [("replaced_dir", ValueError), ("symlink_dir", OSError)])
def test_changed_or_symlinked_operation_directory_fails_closed(op, mode, exc):
    rec, orig = _rec(op), op.directory.with_name(f"{op.id}.orig")
    op.directory.rename(orig)
    if mode == "replaced_dir":
        op.directory.mkdir(mode=0o700)
    else:
        op.directory.symlink_to(orig)
    with pytest.raises(exc):
        op.write_record(rec)
    assert not list(orig.glob("*.tmp"))
    if mode == "replaced_dir":
        assert not list(op.directory.iterdir())
