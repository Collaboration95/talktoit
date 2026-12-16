"""Exercise the actual isolation hooks in a child with hostile inherited settings."""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path


def test_worker_ignores_external_paths_and_cleans_up_between_tests(tmp_path: Path) -> None:
    # Load the project's conftest as an explicit plugin for this tiny standalone
    # suite. Never pass inherited app variables to the subprocess.
    decoy = tmp_path / "do-not-use"
    env = {
        "PATH": os.environ["PATH"],
        "HOME": str(tmp_path),
        "PYTHONPATH": str(Path(__file__).resolve().parents[2]),
        "PYTEST_DISABLE_PLUGIN_AUTOLOAD": "1",
        "TTI_DB_PATH": str(decoy / "health.duckdb"),
        "TTI_APP_STATE_PATH": str(decoy / "state.sqlite"),
        "TTI_INGEST_SHARDS": str(decoy / "shards"),
        "TTI_LOCAL_AUTOSTART": "1",
        "TTI_LOCAL_STOP_ON_EXIT": "1",
        "TTI_IMPORT_TIMEOUT_SECONDS": "invalid-at-module-import",
        "LLM_API_KEY": "synthetic",
    }
    (tmp_path / "test_session.py").write_text(
        """
import os
from pathlib import Path

import pytest

from app.api.imports import IMPORT_TIMEOUT_SECONDS
from app.db.connection import resolve_db_path
from app.llm import client
from app.state.app_state import default_state_path
from app.state.diagnostics import DiagnosticsRepository

collected = default_state_path().parent
assert collected.name.startswith('tti-pytest-session-')
assert resolve_db_path().parent == collected
assert client._env_loaded
assert os.environ['TTI_LOCAL_AUTOSTART'] == os.environ['TTI_LOCAL_STOP_ON_EXIT'] == '0'
assert 'LLM_API_KEY' not in os.environ
assert 'TTI_INGEST_SHARDS' not in os.environ

@pytest.mark.parametrize('case', [1, 2])
def test_isolated(case):
    current = default_state_path().parent
    assert current != collected and current == resolve_db_path().parent
    assert not default_state_path().exists()
    DiagnosticsRepository().record('panel', 'panel:steps', status='success')
    assert default_state_path().is_file()
    Path(str(case)).write_text(str(current))
    Path('session').write_text(str(collected))
"""
    )
    result = subprocess.run(
        [sys.executable, "-m", "pytest", "-q", "-p", "tests.conftest", "test_session.py"],
        cwd=tmp_path,
        env=env,
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    assert not decoy.exists()
    roots = {Path((tmp_path / name).read_text()) for name in ("session", "1", "2")}
    assert len(roots) == 3
    assert all(not root.exists() for root in roots)
