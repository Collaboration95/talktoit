#!/usr/bin/env bash
# Optional monitored run (`make run-monitor`): serve the built app from FastAPI
# and periodically report the Uvicorn server process's peak RSS in MiB.

set -euo pipefail

CDPATH='' cd -- "$(dirname -- "$0")/.."

printf '[monitor] Reporting Uvicorn peak RSS every 5s.\n'

exec uv run --directory backend python - <<'PY'
import resource
import sys
import threading

import uvicorn

stop = threading.Event()
divisor = 1024 * 1024 if sys.platform == "darwin" else 1024


def report_peak_rss() -> None:
    while not stop.wait(5):
        peak_mib = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / divisor
        print(f"[monitor] Uvicorn peak RSS: {peak_mib:.1f} MiB", flush=True)


monitor = threading.Thread(target=report_peak_rss, name="rss-monitor", daemon=True)
monitor.start()
try:
    uvicorn.run("app.main:app", host="127.0.0.1", port=8000, access_log=False)
finally:
    stop.set()
    monitor.join(timeout=1)
PY
