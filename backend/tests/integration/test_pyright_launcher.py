"""scripts/pyright.sh runs the locked, bundled Pyright without version requests.

The installed pyright-python launcher runs in a subprocess whose name lookups,
connects and child processes are refused and recorded. A regression therefore
fails here instead of reaching PyPI, npm, GitHub or nodeenv. Node never runs:
the launch of the bundled Pyright is recorded and faked.
"""

from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[3]
LAUNCHER = ROOT / "backend" / ".venv" / "bin" / "pyright"
WRAPPER = ROOT / "scripts" / "pyright.sh"
BUNDLED = "/site-packages/pyright/dist/index.js"
GUARD = f"""
import json, os, socket, subprocess

def record(kind, detail):
    with open(os.environ["PROBE_LOG"], "a", encoding="utf-8") as log:
        log.write(json.dumps([kind, detail]) + "\\n")

def refuse_network(*args, **kwargs):
    record("network", repr(args[:2]))
    raise OSError("network refused by the test guard")

def refuse_popen(self, args, *rest, **kwargs):
    record("popen", [str(arg) for arg in args][:3])
    raise OSError("process refused by the test guard")

def run(args, *rest, **kwargs):
    argv = [str(arg) for arg in args]
    record("run", argv)
    if argv[1:2] and argv[1].endswith({BUNDLED!r}):
        return subprocess.CompletedProcess(argv, int(os.environ["PROBE_RC"]), b"", b"")
    raise OSError("process refused by the test guard")

socket.getaddrinfo = socket.create_connection = refuse_network
socket.socket.connect = socket.socket.connect_ex = refuse_network
subprocess.Popen.__init__ = refuse_popen
subprocess.run = run
record("guard", "loaded")
"""
# Overrides that make the launcher fetch another Pyright, Pylance metadata or Node.
HOSTILE = {
    "PYRIGHT_PYTHON_FORCE_VERSION": "latest",
    "PYRIGHT_PYTHON_PYLANCE_VERSION": "2026.12.1",
    "PYRIGHT_PYTHON_USE_BUNDLED_PYRIGHT": "0",
    "PYRIGHT_PYTHON_GLOBAL_NODE": "0",
    "PYRIGHT_PYTHON_NODE_VERSION": "20.19.0",
    "PYRIGHT_PYTHON_IGNORE_WARNINGS": "0",
}

pytestmark = pytest.mark.skipif(not LAUNCHER.exists(), reason="needs the locked backend/.venv")


def _run(tmp_path: Path, argv: list[str], *, node: bool = True, **env: str):
    guard, bin_dir, log = tmp_path / "guard", tmp_path / "bin", tmp_path / "events.jsonl"
    guard.mkdir()
    bin_dir.mkdir()
    # Only the tools the wrapper needs, so a system Node cannot stand in for the fake.
    (bin_dir / "dirname").symlink_to(shutil.which("dirname") or "/usr/bin/dirname")
    (guard / "sitecustomize.py").write_text(GUARD)
    if node:  # Found on PATH but never executed.
        (bin_dir / "node").write_text("#!/bin/sh\nexit 97\n")
        (bin_dir / "node").chmod(0o755)
    log.touch()
    result = subprocess.run(  # noqa: S603 - fixed local launcher, network and processes refused
        argv,
        cwd=ROOT / "backend",
        env={
            "PATH": str(bin_dir),
            "HOME": str(tmp_path),
            "TMPDIR": str(tmp_path),
            "PYTHONPATH": str(guard),
            "PYTHONDONTWRITEBYTECODE": "1",
            "PROBE_LOG": str(log),
            "PROBE_RC": "0",
            **env,
        },
        capture_output=True,
        text=True,
        timeout=60,
    )
    events = [json.loads(line) for line in log.read_text().splitlines()]
    return result, events


def test_launcher_alone_requests_the_latest_version(tmp_path):
    # The upstream behaviour the wrapper exists for, observed without reaching PyPI.
    result, events = _run(tmp_path, [str(LAUNCHER), "--version"])
    assert result.returncode == 0, result.stderr
    assert ["guard", "loaded"] in events
    assert any(kind == "network" and "pypi.org" in detail for kind, detail in events)


@pytest.mark.parametrize(("overrides", "status"), [(HOSTILE, "0"), ({}, "3")])
def test_wrapper_runs_only_the_bundled_pyright(tmp_path, overrides, status):
    bash = shutil.which("bash")
    assert bash is not None
    argv = [bash, str(WRAPPER), "--version"]
    result, events = _run(tmp_path, argv, PROBE_RC=status, **overrides)
    assert result.returncode == int(status), result.stderr
    assert [kind for kind, _ in events] == ["guard", "run"]
    node, script, *args = events[1][1]
    assert node == str(tmp_path / "bin" / "node")
    assert script.startswith(str(LAUNCHER.parents[1])) and script.endswith(BUNDLED)
    assert args == ["--version"]
    for name in HOSTILE:
        ignored = name in overrides and name != "PYRIGHT_PYTHON_IGNORE_WARNINGS"
        assert (name in result.stderr) is ignored


def test_wrapper_without_node_stops_before_the_launcher(tmp_path):
    bash = shutil.which("bash")
    assert bash is not None
    result, events = _run(tmp_path, [bash, str(WRAPPER)], node=False)
    assert result.returncode == 1
    assert "Node 20" in result.stderr
    assert events == []
