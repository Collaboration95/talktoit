"""Supervise isolated production browser acceptance on macOS or Ubuntu.

Run with the locked backend Python 3.12 environment, after building frontend.
Only screenshots and the sanitized receipt survive the TemporaryDirectory.
"""

from __future__ import annotations

import argparse
import http.client
import json
import os
import platform
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import NamedTuple, NotRequired, TypedDict, cast
from urllib.parse import urlsplit
from zipfile import ZIP_DEFLATED, ZipFile

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
DEFAULT_BROWSER = "chromium"
SUPPORTED_BROWSERS = ("chromium", "webkit")


class RunArgs(NamedTuple):
    """Validated CLI arguments for browser acceptance."""

    artifacts: Path
    browser: str


class Receipt(TypedDict):
    """Sanitized acceptance output, including a failure before both phases run."""

    head: str
    platform: str
    python: str
    node: str
    criteria: dict[str, bool]
    exits: dict[str, int | None]
    browser: NotRequired[dict[str, str]]
    failure: NotRequired[str]
    error_type: NotRequired[str]
    failure_criterion: NotRequired[str]
    exit: NotRequired[int]


def check(value: object, criterion: str) -> None:
    """Raise only a public, fixed criterion identifier."""
    if not value:
        raise RuntimeError(criterion)


def _process_rows(columns: str) -> list[str]:
    """Use the system process table, even when PATH contains project tools."""
    ps = shutil.which("ps", path=os.defpath)
    if not ps:
        raise RuntimeError("ps-required")
    return subprocess.check_output(  # noqa: S603 - system ps and fixed column lists
        [ps, "-axo", columns], text=True
    ).splitlines()


def descendants(root: int) -> set[int]:
    """Observe only PID relationships; never read another process environment."""
    relationships = [
        tuple(map(int, row.split())) for row in _process_rows("pid=,ppid=,pgid=")
    ]
    owned = {root}
    while True:
        expanded = owned | {pid for pid, parent, _ in relationships if parent in owned}
        if expanded == owned:
            break
        owned = expanded
    return {group for pid, _, group in relationships if pid in owned}


def _live_groups() -> set[int]:
    """Return groups with a live member, excluding exited processes awaiting reaping."""
    return {
        int(group)
        for group, status in (line.split() for line in _process_rows("pgid=,stat="))
        if not status.startswith("Z")
    }


def _signal_group(group: int, sig: signal.Signals) -> None:
    try:
        os.killpg(group, sig)
    except ProcessLookupError:
        pass
    except PermissionError:
        # macOS can report EPERM if the last process exited before killpg
        # but hasn't been reaped. Never suppress a denial for a live member.
        if group in _live_groups():
            raise


def stop(
    process: subprocess.Popen[bytes] | subprocess.Popen[str],
    private: Path,
    *,
    hard: bool = False,
) -> None:
    """Stop owned sessions, including importer sessions detached by the real API."""
    groups = {process.pid} | descendants(process.pid)
    if isinstance(process.args, list) and process.args[-1:] == [
        str(HERE / "service.py")
    ]:
        ledger = private / "process-groups"
        if ledger.exists():
            active: set[int] = set()
            for line in ledger.read_text().splitlines():
                pid = int(line)
                if pid > 0:
                    active.add(pid)
                else:
                    active.discard(-pid)
            groups |= active
    check(os.getpgrp() not in groups and min(groups) > 1, "process-ownership")
    for group in groups:
        _signal_group(group, signal.SIGKILL if hard else signal.SIGTERM)
    try:
        process.wait(timeout=5)
    except subprocess.TimeoutExpired:
        pass
    # Always reap remaining descendants before deleting their temporary files.
    for group in groups:
        _signal_group(group, signal.SIGKILL)
    process.wait(timeout=5)
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        if not groups & _live_groups():
            return
        time.sleep(0.05)
    raise RuntimeError("owned-processes-remain")


def ready(process: subprocess.Popen[bytes], base: str) -> None:
    """Probe only the loopback listener, without using proxies or following redirects."""
    address = urlsplit(base)
    if (
        address.scheme != "http"
        or address.hostname != "127.0.0.1"
        or address.port is None
    ):
        raise ValueError("loopback-listener-required")
    deadline = time.monotonic() + 40
    while time.monotonic() < deadline:
        check(process.poll() is None, "backend-start-exit")
        connection = http.client.HTTPConnection("127.0.0.1", address.port, timeout=1)
        try:
            connection.request("GET", "/health")
            with connection.getresponse() as response:
                if response.status == 200:
                    return
        except (http.client.HTTPException, OSError):
            pass
        finally:
            connection.close()
        time.sleep(0.1)
    raise RuntimeError("backend-readiness-timeout")


def route_parts_gpx() -> str:
    """Return a synthetic ride track with two recorded parts, over open ocean.

    Each part has 401 points 3 s apart: 550 m one way, a right-angle bend, then
    550 m the other way while rising 10 m. Part 2 starts 25 min later, 2 km east
    of where part 1 ends and 50 m higher. The 802 points exceed the 500-point
    route limit, so import samples each part. browser.mjs checks these figures.
    """
    degree = 1 / 111_195.08  # one metre of great-circle arc, in degrees
    parts: list[str] = []
    for east, north, east_first, height, offset in (
        (0, 0, True, 10, 0),
        (2550, 550, False, 60, 2700),
    ):
        points: list[str] = []
        for index in range(401):
            ahead, turned = min(index, 200) * 2.75, max(index - 200, 0) * 2.75
            x, y = (ahead, turned) if east_first else (turned, ahead)
            second = offset + 3 * index
            points.append(
                f'<trkpt lat="{0.01 + (north + y) * degree:.7f}" '
                f'lon="{0.01 + (east + x) * degree:.7f}">'
                f"<ele>{height + index / 40:.3f}</ele><time>2026-06-08T"
                f"{10 + second // 3600:02d}:{second // 60 % 60:02d}:{second % 60:02d}Z"
                "</time></trkpt>"
            )
        parts.append(f"<trkseg>{''.join(points)}</trkseg>")
    return (
        '<?xml version="1.0" encoding="UTF-8"?><gpx version="1.1" '
        'creator="tti-acceptance" xmlns="http://www.topografix.com/GPX/1/1">'
        f"<trk>{''.join(parts)}</trk></gpx>"
    )


def validate_browser(value: str) -> str:
    """Return a supported Playwright engine name or fail closed."""
    if value not in SUPPORTED_BROWSERS:
        raise ValueError("unsupported-browser-engine")
    return value


def parse_args(argv: list[str] | None = None) -> RunArgs:
    """Parse and validate CLI arguments before starting any work."""
    parser = argparse.ArgumentParser(allow_abbrev=False)
    parser.add_argument("--artifacts", type=Path, required=True)
    parser.add_argument(
        "--browser",
        action="append",
        choices=SUPPORTED_BROWSERS,
    )
    raw = parser.parse_args(argv)
    artifacts = Path(raw.artifacts)
    browsers: list[str] | None = raw.browser
    if not browsers:
        browser = DEFAULT_BROWSER
    elif len(browsers) > 1:
        parser.error("argument --browser: may only be specified once")
    else:
        browser = validate_browser(browsers[0])
    return RunArgs(artifacts=artifacts, browser=browser)


def browser_command(
    node_path: str,
    phase: str,
    base: str,
    private: Path,
    artifacts: Path,
    python_path: str,
    browser_engine: str = DEFAULT_BROWSER,
) -> list[str]:
    """Build the Node browser-phase argv with a single validated engine."""
    engine = validate_browser(browser_engine)
    return [
        node_path,
        str(HERE / "browser.mjs"),
        phase,
        base,
        str(private),
        str(artifacts),
        python_path,
        "--browser",
        engine,
    ]


def validate_browser_runtime(
    runtime: object,
    browser_engine: str,
    expected: dict[str, str] | None = None,
) -> dict[str, str]:
    """Verify the launched Playwright engine receipt matches the selected engine."""
    engine = validate_browser(browser_engine)
    if not isinstance(runtime, dict):
        raise RuntimeError("browser-engine-mismatch")
    runtime_dict = cast(dict[object, object], runtime)
    if set(runtime_dict) != {"playwright", engine}:
        raise RuntimeError("browser-engine-mismatch")
    playwright_version = runtime_dict.get("playwright")
    engine_version = runtime_dict.get(engine)
    if (
        not isinstance(playwright_version, str)
        or not playwright_version
        or not isinstance(engine_version, str)
        or not engine_version
    ):
        raise RuntimeError("browser-engine-mismatch")
    validated = {"playwright": playwright_version, engine: engine_version}
    if expected is not None and validated != expected:
        raise RuntimeError("browser-engine-mismatch")
    return validated


def clear_browser_runtime(private: Path) -> Path:
    """Remove any prior phase runtime file before starting a browser phase."""
    runtime = private / "browser-runtime.json"
    runtime.unlink(missing_ok=True)
    return runtime


def verify_phase_browser_runtime(
    runtime: Path,
    browser_engine: str,
    *,
    exit_code: int | None,
    expected: dict[str, str] | None = None,
) -> dict[str, str] | None:
    """Verify the runtime file produced by a completed browser phase."""
    if runtime.exists():
        raw_runtime: object = json.loads(runtime.read_text())
        return validate_browser_runtime(
            raw_runtime,
            browser_engine,
            expected=expected,
        )
    if exit_code == 0:
        raise RuntimeError("browser-runtime-missing")
    return None


def main() -> int:
    """Generate synthetic inputs, run browser phases, hard-restart, and clean up."""
    args = parse_args()

    def interrupted(_signal: int, _frame: object) -> None:
        raise KeyboardInterrupt

    signal.signal(signal.SIGTERM, interrupted)
    artifacts = args.artifacts.resolve()
    artifacts.mkdir(parents=True, exist_ok=True)
    check(not any(artifacts.iterdir()), "artifacts-must-be-empty")
    git = shutil.which("git")
    node_path = shutil.which("node")
    if not git or not node_path:
        raise RuntimeError("git-and-node-required")
    receipt: Receipt = {
        "head": subprocess.check_output(  # noqa: S603 - resolved git with fixed argv
            [git, "rev-parse", "HEAD"], cwd=ROOT, text=True
        ).strip(),
        "platform": platform.system(),
        "python": platform.python_version(),
        "node": subprocess.check_output([node_path, "--version"], text=True).strip(),  # noqa: S603 - resolved Node with fixed argv
        "criteria": {},
        "exits": {},
    }
    server = None
    node = None
    stage = "runtime"
    exit_code = 1
    with tempfile.TemporaryDirectory(prefix="tti-browser-acceptance-") as temporary:
        private = Path(temporary).resolve()
        try:
            check(sys.version_info[:2] == (3, 12), "python-3-12-required")
            check(receipt["node"].startswith("v20."), "node-20-required")
            check(
                (ROOT / "frontend/dist/index.html").is_file(),
                "production-build-required",
            )
            check(
                subprocess.run(  # noqa: S603 - resolved git with fixed argv
                    [
                        git,
                        "diff",
                        "--quiet",
                        "HEAD",
                        "--",
                        "backend/app",
                        "frontend/src",
                    ],
                    cwd=ROOT,
                ).returncode
                == 0,
                "committed-product-source-required",
            )
            with socket.socket() as listener:
                listener.bind(("127.0.0.1", 0))
                port = listener.getsockname()[1]
            base = f"http://127.0.0.1:{port}"
            # Allowlist runtime variables: never pass inherited provider keys, proxy
            # credentials, user data paths, PYTHONPATH, or model configuration.
            env = {
                key: os.environ[key]
                for key in ("PATH", "TMPDIR", "LANG", "SYSTEMROOT")
                if key in os.environ
            }
            env.update(
                {
                    "PYTHONPATH": os.pathsep.join([str(HERE), str(ROOT / "backend")]),
                    "HOME": str(private),
                    "TTI_ACCEPTANCE_PRIVATE": str(private),
                    "TTI_ACCEPTANCE_PORT": str(port),
                    "TTI_DB_PATH": str(private / "health.duckdb"),
                    "TTI_APP_STATE_PATH": str(private / "state.sqlite"),
                    "TTI_LOCAL_AUTOSTART": "0",
                    "TTI_LOCAL_STOP_ON_EXIT": "0",
                    "TTI_PROVIDER": "groq",
                    "TTI_PROVIDER_MODE": "local_only",
                    "TTI_INGEST_WORKERS": "2",
                    "PYTEST_XDIST_AUTO_NUM_WORKERS": "2",
                    "OMP_NUM_THREADS": "2",
                    "OPENBLAS_NUM_THREADS": "2",
                }
            )
            # Use the repository generator; never ingest an external path.
            sys.path.insert(0, str(ROOT / "backend"))
            from app.bench.corpus import CASES, CorpusSpec, write_corpus

            stage = "generate-corpus"
            write_corpus(private / "lifecycle.xml", CASES["representative"])
            write_corpus(
                private / "zero.xml", CorpusSpec("small", records=4, workouts=1, days=2)
            )
            # Copy XML alone, deliberately without the committed companion GPX.
            (private / "sample.xml").write_bytes(
                (ROOT / "backend/tests/fixtures/sample.xml").read_bytes()
            )
            # A separate upload covers the same run with a measured synthetic track.
            with ZipFile(
                private / "private-name.zip", "w", compression=ZIP_DEFLATED
            ) as archive:
                archive.write(private / "sample.xml", "apple_health_export/export.xml")
                archive.write(
                    ROOT / "backend/tests/fixtures/route.gpx",
                    "apple_health_export/workout-routes/route_2026-06-05_7.00am.gpx",
                )
                # The XML's ride references this member. It is generated in memory,
                # so no companion file sits beside the copied XML.
                archive.writestr(
                    "apple_health_export/workout-routes/route_2026-06-08_6.00pm.gpx",
                    route_parts_gpx(),
                )

            def start() -> subprocess.Popen[bytes]:
                nonlocal server
                server = subprocess.Popen(  # noqa: S603 - own interpreter and service script
                    [sys.executable, str(HERE / "service.py")],
                    cwd=private,
                    env=env,
                    stdout=server_log,
                    stderr=subprocess.STDOUT,
                    start_new_session=True,
                )
                ready(server, base)
                return server

            with (private / "server.log").open("w") as server_log:
                stage = "start-backend"
                server = start()
                verified_browser_phases: set[str] = set()
                for phase in ("journey", "recovery"):
                    stage = phase
                    runtime = clear_browser_runtime(private)
                    node = subprocess.Popen(  # noqa: S603 - resolved Node with own script and no shell
                        browser_command(
                            node_path,
                            phase,
                            base,
                            private,
                            artifacts,
                            sys.executable,
                            args.browser,
                        ),
                        cwd=ROOT,
                        env={
                            **env,
                            **{
                                key: os.environ[key]
                                for key in ("HOME", "PLAYWRIGHT_BROWSERS_PATH")
                                if key in os.environ
                            },
                        },
                        stdout=subprocess.PIPE,
                        stderr=subprocess.STDOUT,
                        text=True,
                        start_new_session=True,
                    )
                    output, _ = node.communicate(timeout=240)
                    # Browser stdout contains only fixed criterion IDs and booleans.
                    print(output, end="", flush=True)
                    receipt["exits"][phase] = node.returncode
                    phase_receipt = private / f"{phase}.json"
                    if phase_receipt.exists():
                        receipt["criteria"].update(
                            json.loads(phase_receipt.read_text())
                        )
                    stop(node, private)
                    node = None
                    verified_runtime = verify_phase_browser_runtime(
                        runtime,
                        args.browser,
                        exit_code=receipt["exits"][phase],
                        expected=receipt.get("browser"),
                    )
                    if verified_runtime is not None:
                        receipt["browser"] = verified_runtime
                        verified_browser_phases.add(phase)
                    # Accumulated layout failures must not prevent the crash /
                    # durable recovery evidence. Missing handoff means a fatal
                    # prerequisite failed and dependent recovery cannot proceed.
                    if phase == "journey":
                        check(
                            (private / "handoff.json").exists(),
                            "journey-prerequisite-failed",
                        )
                    if phase == "journey":
                        stage = "hard-stop"
                        # Kill the actual backend and detached official importer, as
                        # a process-tree crash; no graceful shutdown/job mutation.
                        stop(server, private, hard=True)
                        receipt["exits"]["hard_stop"] = server.returncode
                        check(server.returncode == -signal.SIGKILL, "backend-hard-stop")
                        server = None
                        server = start()
                check((private / "safety-installed").exists(), "safety-installed")
                events = (
                    (private / "denials").read_text().splitlines()
                    if (private / "denials").exists()
                    else []
                )
                for kind in ("tcp", "dns", "private_file"):
                    receipt["criteria"][f"no-{kind}-attempts"] = kind not in events
                # Only explicit open-ended fallback planning can reach the shim;
                # it is rejected before any client/provider execution.
                check(
                    set(events) <= {"provider"}, "no-network-or-private-file-attempts"
                )
                receipt["criteria"]["provider-execution-denied"] = True
                exit_code = (
                    0
                    if all(receipt["criteria"].values())
                    and verified_browser_phases == {"journey", "recovery"}
                    and all(
                        receipt["exits"][phase] == 0
                        for phase in ("journey", "recovery")
                    )
                    else 1
                )
        except BaseException as error:
            receipt["failure"] = stage
            receipt["error_type"] = type(error).__name__
            if str(error).replace("-", "").isalpha():
                receipt["failure_criterion"] = str(error)
            print(
                json.dumps({"failed": stage, "error_type": type(error).__name__}),
                flush=True,
            )
        finally:
            for process in (node, server):
                if process is not None:
                    stop(process, private)
            receipt["criteria"]["owned-process-cleanup"] = True
            receipt["exit"] = exit_code
            (artifacts / "receipt.json").write_text(
                json.dumps(receipt, indent=2) + "\n"
            )
    print(
        json.dumps(
            {"exit": exit_code, "temporary_storage_removed": not private.exists()}
        )
    )
    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
