"""Managed paths can be new, but every existing component must be local."""

from pathlib import Path

import pytest

from app.db.dataset_lifecycle import DatasetLifecycle, DatasetRecoveryError


def test_safe_accepts_pending_paths_and_rejects_lexical_escape(tmp_path: Path) -> None:
    lifecycle = DatasetLifecycle(tmp_path / "new" / "health.duckdb")
    root = lifecycle.root
    pending = root / "staging" / "a..b" / "health.duckdb"
    assert lifecycle._safe(root) == root
    assert lifecycle._safe(pending) == pending
    assert not root.exists()

    for path in (
        Path("active.json"),
        root.parent,
        root.with_name(root.name + ".sibling") / "active.json",
        root / ".." / "outside.json",
        root / "generations" / ".." / "active.json",
    ):
        with pytest.raises(DatasetRecoveryError):
            lifecycle._safe(path)


@pytest.mark.parametrize(
    "component", [".", "generations", "generations/ds_1", "generations/ds_1/manifest.json"]
)
@pytest.mark.parametrize("dangling", [False, True])
def test_safe_rechecks_each_component_after_replacement(
    tmp_path: Path, component: str, dangling: bool
) -> None:
    lifecycle = DatasetLifecycle(tmp_path / "health.duckdb")
    manifest = lifecycle.root / "generations" / "ds_1" / "manifest.json"
    manifest.parent.mkdir(parents=True)
    manifest.write_text("{}")
    assert lifecycle._safe(manifest) == manifest

    link = lifecycle.root / component
    original = link.rename(tmp_path / "original")
    link.symlink_to(
        tmp_path / "missing" if dangling else original, target_is_directory=original.is_dir()
    )
    with pytest.raises(DatasetRecoveryError):
        lifecycle._safe(manifest)
