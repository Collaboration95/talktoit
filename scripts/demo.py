"""Serve the synthetic workout fixture with isolated storage and inference disabled."""

import argparse
import math
import os
import signal
import socket
import subprocess
import sys
import zipfile
from contextlib import chdir
from datetime import UTC, datetime, timedelta
from itertools import accumulate, pairwise
from pathlib import Path
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parents[1]
HARNESS = ROOT / "scripts/browser-acceptance"
INDEX = ROOT / "frontend/dist/index.html"
_ZIP_TIMESTAMP = (2026, 6, 10, 0, 0, 0)
DEMO_BANNER = (
    '<div class="tti-demo-banner">'
    '<span class="tti-demo-summary">'
    "Synthetic demo · Changes are temporary."
    "</span> "
    '<span class="tti-demo-detail">'
    "Imports and model controls are disabled."
    "</span>"
    "</div>"
)


def _zip_text(archive: zipfile.ZipFile, name: str, text: str) -> None:
    info = zipfile.ZipInfo(name, date_time=_ZIP_TIMESTAMP)
    info.compress_type = zipfile.ZIP_DEFLATED
    archive.writestr(info, text.encode("utf-8"))


def route(
    distance: int, gain: int, phase: float, *, clock: tuple[datetime, int] | None = None
) -> str:
    """Generate a closed, hilly track scaled to the fixture's distance and ascent."""
    points: list[tuple[float, float, float]] = []
    for i in range(241):
        u = math.tau * i / 240
        radius = (
            1
            + 0.34 * math.cos(2 * u - 0.5)
            + 0.24 * math.sin(3 * u + phase)
            - 0.14 * math.cos(4 * u + 1.1)
            + 0.09 * math.sin(5 * u - 0.7)
            + 0.05 * math.cos(7 * u + 0.3)
        )
        x = 1.25 * radius * math.cos(u) + 0.18 * math.sin(2 * u + 0.6)
        y = 0.88 * radius * math.sin(u) - 0.14 * math.cos(3 * u - 0.4)
        z = math.sin(u + phase) + 0.38 * math.sin(3 * u - 0.8) + 0.12 * math.cos(5 * u)
        points.append((x, y, z))
    length = sum(math.dist(a[:2], b[:2]) for a, b in pairwise(points))
    ascent = sum(max(0, b[2] - a[2]) for a, b in pairwise(points))
    lowest = min(z for _, _, z in points)
    degrees = distance / length / (math.pi * 6371008.8 / 180)
    # The synthetic run takes longer uphill and pauses for two minutes.
    # The ride intentionally has no timestamps so the demo covers both tours.
    pause_at, pause_s = 109, 120
    costs = list(
        accumulate(
            (
                math.dist(a[:2], b[:2]) * distance / length
                + 8 * max(0, b[2] - a[2]) * gain / ascent
                for a, b in pairwise(points)
            ),
            initial=0.0,
        )
    )
    track: list[str] = []
    for index, (x, y, z) in enumerate(points):
        lat = 1.35 + y * degrees
        lon = 103.82 + x * degrees / math.cos(math.radians(1.35))
        height = 12 + (z - lowest) * gain / ascent
        point = f'<trkpt lat="{lat:.7f}" lon="{lon:.7f}"><ele>{height:.2f}</ele>'
        if clock is None:
            track.append(f"{point}</trkpt>")
            continue
        start, duration = clock
        elapsed = round((duration - pause_s) * costs[index] / costs[-1])
        if index > pause_at:
            elapsed += pause_s
        for offset in range(0, pause_s + 1, 10) if index == pause_at else (0,):
            moment = start + timedelta(seconds=elapsed + offset)
            track.append(f"{point}<time>{moment.isoformat()}</time></trkpt>")
    return (
        '<gpx version="1.1" creator="tti-demo" xmlns="http://www.topografix.com/GPX/1/1">'
        "<trk><trkseg>" + "".join(track) + "</trkseg></trk></gpx>"
    )


def prepare(directory: Path, *, history: bool = False) -> None:
    """Use the same isolation hooks as the synthetic browser suite, including for import."""
    sample_xml = ROOT / "backend/tests/fixtures/sample.xml"
    run_clock = (datetime(2026, 6, 4, 23, tzinfo=UTC), 45 * 60 + 30)
    june_tracks = (
        ("route_2026-06-05_7.00am.gpx", route(8500, 45, 0.4, clock=run_clock)),
        ("route_2026-06-08_6.00pm.gpx", route(45000, 320, 2.2)),
    )
    if history:
        from demo_history import append_history_xml, history_routes

        export = directory / "export.zip"
        with zipfile.ZipFile(export, "w", compression=zipfile.ZIP_DEFLATED) as archive:
            _zip_text(
                archive,
                "export.xml",
                append_history_xml(sample_xml.read_text(encoding="utf-8")),
            )
            for name, gpx in june_tracks:
                _zip_text(archive, f"workout-routes/{name}", gpx)
            for spec in history_routes():
                _zip_text(
                    archive,
                    f"workout-routes/{spec.filename}",
                    route(spec.distance_m, spec.gain_m, spec.phase, clock=None),
                )
        ingest_args = [str(export), "--include-routes"]
    else:
        export = directory / "export.xml"
        routes = directory / "workout-routes"
        routes.mkdir()
        for name, gpx in june_tracks:
            (routes / name).write_text(gpx, encoding="utf-8")
        export.write_bytes(sample_xml.read_bytes())
        ingest_args = [str(export)]
    env = {
        k: os.environ[k]
        for k in ("PATH", "TMPDIR", "LANG", "SYSTEMROOT")
        if k in os.environ
    }
    os.environ.clear()
    os.environ.update(
        env,
        PYTHONPATH=os.pathsep.join([str(HARNESS), str(ROOT / "backend")]),
        HOME=str(directory),
        TTI_ACCEPTANCE_PRIVATE=str(directory),
        TTI_DB_PATH=str(directory / "health.duckdb"),
        TTI_APP_STATE_PATH=str(directory / "state.sqlite"),
        TTI_LOCAL_AUTOSTART="0",
        TTI_LOCAL_STOP_ON_EXIT="0",
        TTI_PROVIDER="groq",
        TTI_PROVIDER_MODE="local_only",
        TTI_INGEST_WORKERS="1",
    )
    sys.path[:0] = [str(HARNESS), str(ROOT / "backend")]
    from safety import install

    install()
    result = subprocess.run(  # noqa: S603 - fixed interpreter, module and synthetic path
        [sys.executable, "-m", "app.ingest.run", *ingest_args], capture_output=True
    )
    if result.returncode:
        raise SystemExit(
            "Could not import the synthetic export. Run make doctor and check the installation."
        )


def serve() -> None:
    """Bind the production application exclusively to an OS-assigned loopback port."""
    import uvicorn
    from fastapi import Request, Response
    from fastapi.responses import HTMLResponse, JSONResponse
    from starlette.middleware.base import RequestResponseEndpoint

    from app.main import app

    index = INDEX.read_text().replace("<body>", "<body>" + DEMO_BANNER)

    @app.middleware("http")
    async def demo_controls(
        request: Request, call_next: RequestResponseEndpoint
    ) -> Response:
        path = request.url.path
        if request.method == "GET" and path == "/":
            return HTMLResponse(index)
        if request.method != "GET" and path.startswith(
            ("/api/settings", "/api/imports")
        ):
            return JSONResponse(
                {"detail": "This action is disabled in the synthetic demo."}, 403
            )
        return await call_next(request)

    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
        config = uvicorn.Config(
            app, host="127.0.0.1", port=port, loop="asyncio", access_log=False
        )

        class DemoServer(uvicorn.Server):
            async def startup(self, sockets: list[socket.socket] | None = None) -> None:
                await super().startup(sockets=sockets)
                if self.started:
                    print(
                        f"Open http://127.0.0.1:{port} · Ctrl-C stops the demo.",
                        flush=True,
                    )

        DemoServer(config).run(sockets=[listener])


def main(argv: list[str] | None = None) -> None:
    """Run a single throwaway demo session."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--history",
        action="store_true",
        help="Append synthetic prior history (2026-03-09..2026-05-31) before June 1-10.",
    )
    args = parser.parse_args(argv)
    if not INDEX.is_file():
        raise SystemExit("Run make demo to build the frontend first.")

    def stop(*_args: object) -> None:
        raise KeyboardInterrupt

    signal.signal(signal.SIGTERM, stop)
    try:
        with TemporaryDirectory(prefix="tti-demo-") as temp, chdir(temp):
            prepare(Path.cwd(), history=args.history)
            serve()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
