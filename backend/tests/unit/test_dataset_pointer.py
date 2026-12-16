"""Active-pointer reads distinguish absence from unsafe or damaged data."""

import os
from io import BytesIO
from pathlib import Path
from unittest.mock import patch

import pytest

from app.db import dataset_lifecycle
from app.db.dataset_lifecycle import DatasetLifecycle, DatasetRecoveryError

_TOMBSTONE = b'{"format_version":1,"generation_id":null,"manifest_sha256":null}'


def test_pointer_reopens_after_atomic_replacement_and_bounds_each_read(tmp_path: Path) -> None:
    lifecycle = DatasetLifecycle(tmp_path / "health.duckdb")
    assert lifecycle._pointer() is None
    lifecycle.root.mkdir()
    assert lifecycle._pointer() is None

    active = lifecycle.root / "active.json"
    limit = dataset_lifecycle._MAX_JSON_BYTES
    active.write_bytes(_TOMBSTONE.ljust(limit))
    pointer = lifecycle._pointer()
    assert pointer is not None and pointer.generation_id is None

    staged = lifecycle.root / "pending"
    staged.write_bytes(_TOMBSTONE.ljust(limit + 1))
    staged.replace(active)
    with pytest.raises(DatasetRecoveryError):
        lifecycle._pointer()
    active.unlink()
    assert lifecycle._pointer() is None


@pytest.mark.parametrize("root_link", [False, True])
@pytest.mark.parametrize("dangling", [False, True])
def test_pointer_refuses_links_even_when_target_is_missing(
    tmp_path: Path, root_link: bool, dangling: bool
) -> None:
    lifecycle = DatasetLifecycle(tmp_path / "health.duckdb")
    lifecycle.root.mkdir()
    active = lifecycle.root / "active.json"
    active.write_bytes(_TOMBSTONE)
    entry = lifecycle.root if root_link else active
    original = entry.rename(tmp_path / "original")
    entry.symlink_to(tmp_path / "missing" if dangling else original, target_is_directory=root_link)
    with pytest.raises(DatasetRecoveryError):
        lifecycle._pointer()


@pytest.mark.parametrize("kind", ["directory", "fifo"])
def test_pointer_requires_a_regular_file(tmp_path: Path, kind: str) -> None:
    lifecycle = DatasetLifecycle(tmp_path / "health.duckdb")
    lifecycle.root.mkdir()
    active = lifecycle.root / "active.json"
    if kind == "directory":
        active.mkdir()
    else:
        os.mkfifo(active)
    with pytest.raises(DatasetRecoveryError):
        lifecycle._pointer()


def test_pointer_read_error_is_private_and_releases_both_handles(tmp_path: Path) -> None:
    class UnreadablePointer(BytesIO):
        def read(self, size: int | None = -1, /) -> bytes:
            raise FileNotFoundError("private path")

    lifecycle = DatasetLifecycle(tmp_path / "health.duckdb")
    lifecycle.root.mkdir()
    stream = UnreadablePointer()
    with (
        patch.object(dataset_lifecycle, "_open_regular_at", return_value=stream) as opened,
        pytest.raises(DatasetRecoveryError) as error,
    ):
        lifecycle._pointer()
    assert "private path" not in str(error.value)
    assert stream.closed
    with pytest.raises(OSError):
        os.fstat(opened.call_args.args[0])
