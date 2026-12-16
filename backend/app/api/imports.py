"""Local Apple Health import jobs exposed to the web application.

The browser uploads the export to a temporary file owned by the backend.  The
existing CLI importer is then run in an isolated subprocess so the FastAPI
event loop stays responsive and the same staging/activation safety checks are
used for both CLI and in-app imports.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import signal
import subprocess
import sys
import threading
import time
from collections.abc import Callable
from contextlib import ExitStack, suppress
from dataclasses import dataclass, replace
from datetime import UTC, datetime
from pathlib import Path
from typing import BinaryIO, Literal

from fastapi import APIRouter, HTTPException, Query, Request, status
from pydantic import BaseModel, Field

from app.db.async_worker import await_worker, run_db_worker
from app.db.dataset_lifecycle import DatasetBusyError, DatasetLifecycle
from app.state.app_state import AppStateRepository
from app.state.import_artifacts import (
    INVALID_ARCHIVE,
    MAX_IMPORT_BYTES,
    ImportOperation,
    JobRecord,
    cleanup_artifact,
    load_jobs,
    recover_imports,
    safe_report,
)

router = APIRouter(prefix="/api/imports", tags=["imports"])

ImportState = Literal["queued", "running", "succeeded", "failed"]
IMPORT_TIMEOUT_SECONDS = float(os.environ.get("TTI_IMPORT_TIMEOUT_SECONDS", str(60 * 60)))
MAX_RETAINED_JOBS = 100
# Write the first chunk immediately, then amortize thread handoffs. Only
# one batch is in flight, and a larger transport chunk is written alone.
_UPLOAD_BATCH_MAX_CHUNKS = 8
_UPLOAD_BATCH_MAX_BYTES = 2 * 1024 * 1024
_UPLOAD_IO_ERROR = "Could not save the health export. Choose your export to try again."
_FAILED_ERROR = "The import did not finish. Choose your export to try again."
_INTERRUPTED_ERROR = "The import was interrupted. Choose your export to try again."
_CANCELLED_ERROR = "The import was cancelled."

_UPLOAD_OPERATIONS: dict[str, ImportOperation] = {}
_IMPORT_PROCESSES: dict[str, subprocess.Popen[str]] = {}
# Upload paths whose import was cancelled before its subprocess was registered.
# The registration path checks this set so a cancellation cannot race the Popen
# call and leave an orphan importer running.
_CANCELLED_IMPORTS: set[str] = set()
_IMPORT_PROCESS_LOCK = threading.Lock()
_logger = logging.getLogger(__name__)


class _InvalidArchiveError(ValueError):
    """The importer rejected the archive before activation."""


def _now() -> str:
    return datetime.now(UTC).isoformat()


def _discard_operation(
    operation: ImportOperation, path: Path, stack: ExitStack | None = None
) -> bool:
    if stack is not None:
        with suppress(OSError, ValueError, RuntimeError):
            stack.close()
    clean = True
    targets = [operation.upload_path]
    if path == operation.archive_path:
        targets.append(operation.archive_path)
    try:
        for artifact in targets:
            try:
                cleanup_artifact(operation, artifact)
            except (OSError, ValueError, RuntimeError):
                clean = False
    finally:
        try:
            operation.close()
        except OSError:
            clean = False
    return clean


def _close_and_recover(
    operation: ImportOperation | None, terminal: _ImportJob | None
) -> list[JobRecord]:
    if operation is not None:
        try:
            if terminal is not None:
                operation.save_job(terminal.record())
        except (OSError, ValueError, RuntimeError):
            _logger.warning("import.final.persist_failed")
        finally:
            try:
                operation.close()
            except OSError:
                _logger.warning("import.operation.close_failed")
    # Validate the committed pointer before owner-checked cleanup, even if
    # the CLI lost its report or the last metadata write failed.
    return recover_imports(writer_timeout=0)


async def _discard_upload(
    path: Path, *, operation: ImportOperation | None = None, stack: ExitStack | None = None
) -> None:
    """Close both private files if an upload never reaches the job worker."""
    op = _UPLOAD_OPERATIONS.pop(str(path), None) or operation
    if op is None:
        return
    cleaned = False
    try:
        cleaned = await run_db_worker(_discard_operation, op, path, stack)
    finally:
        if not cleaned:
            import_jobs.mark_recovery_needed()


class ImportJob(BaseModel):
    """Safe progress envelope for one local import job."""

    id: str
    filename: str
    state: ImportState
    progress: int = Field(ge=0, le=100)
    report: dict[str, object] | None = None
    error: str | None = None
    created_at: str
    started_at: str | None = None
    completed_at: str | None = None


@dataclass
class _ImportJob:
    """Mutable in-process job state; only safe fields leave this module."""

    id: str
    filename: str
    state: ImportState
    progress: int
    created_at: str
    report: dict[str, object] | None = None
    error: str | None = None
    started_at: str | None = None
    completed_at: str | None = None
    cancelled: bool = False

    def public(self) -> ImportJob:
        """Return the API representation without local paths or subprocess output."""
        return ImportJob(
            id=self.id,
            filename=self.filename,
            state=self.state,
            progress=self.progress,
            report=self.report,
            error=self.error,
            created_at=self.created_at,
            started_at=self.started_at,
            completed_at=self.completed_at,
        )

    def record(self) -> JobRecord:
        return JobRecord(**self.public().model_dump())


def _failed_copy(job: _ImportJob, error: str) -> _ImportJob:
    return replace(job, state="failed", progress=0, error=error, report=None)


class ImportJobManager:
    """Reserve the single local writer before reading any request bytes.

    Only the event loop mutates jobs and admission state while serving. Disk
    workers take snapshots, and the CLI registry lives until the worker exits.
    """

    def __init__(self) -> None:
        """Create an empty process-local job store."""
        self.jobs: dict[str, _ImportJob] = {}
        self._active_job_id: str | None = None
        self._starting = False
        self._needs_recovery = False
        self._epoch = 0  # Local transitions invalidate older in-flight disk reads.
        self._tasks: set[asyncio.Task[None]] = set()
        self._uploads_by_job: dict[str, Path] = {}
        self._refresh_task: asyncio.Task[None] | None = None

    def _has_active_job(self) -> bool:
        return any(job.state in {"queued", "running"} for job in self.jobs.values())

    def mark_recovery_needed(self) -> None:
        """Record that an off-loop cleanup or recovery pass needs retry."""
        self._needs_recovery = True
        self._epoch += 1

    def apply_recovered(self, recovered: list[JobRecord]) -> None:
        """Apply the jobs confirmed by lifecycle recovery, including on startup."""
        self._needs_recovery = False
        self._merge(recovered, confirmed=True)
        self._epoch += 1

    def _trim_jobs(self) -> None:
        if len(self.jobs) <= MAX_RETAINED_JOBS:
            return
        finished = sorted(
            (j for j in self.jobs.values() if j.state in {"succeeded", "failed"}),
            key=lambda j: j.created_at,
        )
        for stale in finished[: len(self.jobs) - MAX_RETAINED_JOBS]:
            self.jobs.pop(stale.id, None)

    def _merge(self, stored_jobs: list[JobRecord], *, confirmed: bool = False) -> None:
        for stored in stored_jobs:
            if stored.id == self._active_job_id:
                continue
            # A provisional failure can still become success after pointer
            # reconciliation. Clients stop polling on the first terminal state.
            existing = self.jobs.get(stored.id)
            if existing is not None and (
                (
                    existing.state in {"queued", "running"}
                    and stored.state in {"succeeded", "failed"}
                    and not confirmed
                )
                or (existing.state == "succeeded" and stored.state != "succeeded")
                or (existing.state == "failed" and stored.state in {"queued", "running"})
                or (existing.state == "running" and stored.state == "queued")
            ):
                continue
            self.jobs[stored.id] = _ImportJob(**stored.model_dump())
        self._trim_jobs()

    def _on_refresh_done(self, task: asyncio.Task[None]) -> None:
        if self._refresh_task is task:
            self._refresh_task = None
        if not task.cancelled():
            task.exception()

    async def refresh(self) -> None:
        """Share one in-flight off-loop refresh across concurrent callers."""
        task = self._refresh_task
        if task is None or task.done():
            task = asyncio.create_task(self._refresh_once())
            self._refresh_task = task
            task.add_done_callback(self._on_refresh_done)
        await asyncio.shield(task)

    async def _refresh_once(self) -> None:
        """Load persisted jobs off-loop, reconciling stale foreign work when idle."""
        # Retry once if a local transition raced the read. Under continuous
        # change, use the newer in-memory state instead of starving the poll.
        for _ in range(2):
            epoch = self._epoch
            try:
                stored = await run_db_worker(load_jobs)
            except (OSError, ValueError, RuntimeError) as exc:
                _logger.warning("import.jobs.load_failed")
                raise HTTPException(503, "Could not read import status. Try again.") from exc
            if epoch != self._epoch:
                continue
            self._merge(stored)
            if self._active_job_id is not None or not (
                self._has_active_job() or self._needs_recovery
            ):
                return
            # A surviving CLI owns its files. Poll without waiting on its
            # writer lock, and retry omitted or still-live jobs on the next read.
            try:
                recovered = await run_db_worker(recover_imports, writer_timeout=0)
            except DatasetBusyError:
                return
            except (OSError, ValueError, RuntimeError):
                self._needs_recovery = True
                _logger.warning("import.recovery.required")
                return
            if epoch == self._epoch:
                self.apply_recovered(recovered)
                return

    async def list(self) -> list[ImportJob]:
        """Return recent jobs, newest first."""
        await self.refresh()
        return [
            job.public()
            for job in sorted(self.jobs.values(), key=lambda j: j.created_at, reverse=True)[:20]
        ]

    async def get(self, job_id: str) -> ImportJob | None:
        """Return one job when it exists."""
        await self.refresh()
        job = self.jobs.get(job_id)
        return job.public() if job else None

    async def _acquire_slot(self) -> None:
        if self._starting or self._active_job_id is not None:
            raise HTTPException(409, "Another health import is already running.")
        self._starting = True
        try:
            await self.refresh()
            if self._active_job_id is not None or self._has_active_job():
                raise HTTPException(409, "Another health import is already running.")
        except BaseException:
            self._starting = False
            raise

    async def submit_upload(
        self, request: Request, filename: str, *, include_routes: bool = False
    ) -> ImportJob:
        """Reserve the import slot, stream the upload, and queue its background job."""
        await self._acquire_slot()
        try:
            upload_path, _size = await _write_upload(request, filename)
        except BaseException:
            self._starting = False
            raise
        return await self._start_reserved(filename, upload_path, include_routes=include_routes)

    async def start(
        self, filename: str, upload_path: Path, *, include_routes: bool = False
    ) -> ImportJob:
        """Reserve the slot and queue an already-uploaded owned export."""
        try:
            await self._acquire_slot()
        except BaseException:
            await _discard_upload(upload_path)
            raise
        return await self._start_reserved(filename, upload_path, include_routes=include_routes)

    async def _start_reserved(
        self, filename: str, upload_path: Path, *, include_routes: bool = False
    ) -> ImportJob:
        operation = _UPLOAD_OPERATIONS.get(str(upload_path))
        if operation is None:
            self._starting = False
            raise ValueError("Import uploads require an owned operation")
        job = _ImportJob(
            id=operation.id, filename=filename, state="queued", progress=0, created_at=_now()
        )
        self._active_job_id = job.id
        self._starting = False
        self._epoch += 1
        try:
            await run_db_worker(operation.save_job, job.record())
        except BaseException as exc:
            await self._finish(job.id, upload_path)
            if isinstance(exc, (OSError, ValueError, RuntimeError)):
                _logger.warning("import.queue.persist_failed")
                raise HTTPException(
                    503, "Could not start the health import. Choose your export to try again."
                ) from exc
            raise
        self.jobs[job.id] = job
        self._trim_jobs()
        self._uploads_by_job[job.id] = upload_path
        self._epoch += 1
        task = asyncio.create_task(self._run(job, upload_path, include_routes=include_routes))
        self._tasks.add(task)
        task.add_done_callback(lambda done: self._on_task_done(done, job, upload_path))
        return job.public()

    def _on_task_done(self, task: asyncio.Task[None], job: _ImportJob, upload_path: Path) -> None:
        self._tasks.discard(task)
        if self._active_job_id != job.id:
            return
        # Drain cleanup if cancelled before _run entered its try/finally block.
        terminal = replace(
            _failed_copy(job, _CANCELLED_ERROR if job.cancelled else _INTERRUPTED_ERROR),
            completed_at=_now(),
        )
        cleanup = asyncio.create_task(self._finish(job.id, upload_path, terminal=terminal))
        self._tasks.add(cleanup)
        cleanup.add_done_callback(self._tasks.discard)

    async def _finish(
        self,
        job_id: str,
        upload_path: Path,
        *,
        worker: asyncio.Task[dict[str, object]] | None = None,
        terminal: _ImportJob | None = None,
    ) -> None:
        async def _finalize() -> None:
            recovered = None
            try:
                if worker is not None:
                    if not worker.done():
                        try:
                            await run_db_worker(_terminate_import_process, upload_path)
                        except Exception:
                            _logger.warning("import.cancel.signal_failed")
                    try:
                        await await_worker(worker)
                    except Exception:
                        _logger.debug("Import worker stopped after interruption")
                self._uploads_by_job.pop(job_id, None)
                op = _UPLOAD_OPERATIONS.pop(str(upload_path), None)
                try:
                    recovered = await run_db_worker(_close_and_recover, op, terminal)
                except DatasetBusyError:
                    pass
                except (OSError, ValueError, RuntimeError):
                    _logger.warning("import.recovery.required")
            finally:
                self._uploads_by_job.pop(job_id, None)
                with _IMPORT_PROCESS_LOCK:
                    _CANCELLED_IMPORTS.discard(str(upload_path))
                # Release and publish in one loop turn. An unconfirmed job
                # stays pollable until storage can prove the outcome.
                self._active_job_id = None
                if recovered is None:
                    self.mark_recovery_needed()
                else:
                    self.apply_recovered(recovered)

        await await_worker(asyncio.create_task(_finalize()))

    async def _run(self, job: _ImportJob, upload_path: Path, *, include_routes: bool) -> None:
        """Observe real transitions; never estimate import phases or percentages."""
        worker: asyncio.Task[dict[str, object]] | None = None
        final = _failed_copy(job, _INTERRUPTED_ERROR)
        try:
            if not job.cancelled:
                started = replace(job, state="running", progress=0, started_at=_now())
                operation = _UPLOAD_OPERATIONS[str(upload_path)]
                await run_db_worker(operation.save_job, started.record())
                job.state = started.state
                job.started_at = started.started_at
                self._epoch += 1
            if job.cancelled:
                final = _failed_copy(job, _CANCELLED_ERROR)
                return
            worker = asyncio.create_task(
                asyncio.to_thread(_run_import, upload_path, include_routes=include_routes)
            )
            report = await asyncio.shield(worker)
        except asyncio.CancelledError:
            final = _failed_copy(job, _CANCELLED_ERROR if job.cancelled else _INTERRUPTED_ERROR)
            job.cancelled = True
        except Exception as error:
            if job.cancelled:
                detail = _CANCELLED_ERROR
            elif isinstance(error, _InvalidArchiveError):
                detail = INVALID_ARCHIVE
            else:
                detail = _FAILED_ERROR
            final = _failed_copy(job, detail)
        else:
            if job.cancelled:
                final = _failed_copy(job, _CANCELLED_ERROR)
            else:
                final = replace(
                    job,
                    state="succeeded",
                    progress=100,
                    report=safe_report(report),
                    error=None,
                )
        finally:
            await self._finish(
                job.id,
                upload_path,
                worker=worker,
                terminal=replace(final, completed_at=_now()),
            )

    async def cancel(self, job_id: str) -> bool:
        """Request cancellation; retain live files and slot until worker exit."""
        job = self.jobs.get(job_id)
        upload_path = self._uploads_by_job.get(job_id)
        if (
            job is None
            or job.state not in {"queued", "running"}
            or upload_path is None
            or self._active_job_id != job_id
        ):
            return False
        job.cancelled = True
        try:
            await run_db_worker(_terminate_import_process, upload_path)
        except OSError:
            _logger.warning("import.cancel.signal_failed")
        finally:
            if job_id not in self._uploads_by_job:
                with _IMPORT_PROCESS_LOCK:
                    _CANCELLED_IMPORTS.discard(str(upload_path))
        return True


def _run_import(upload_path: Path, *, include_routes: bool = False) -> dict[str, object]:
    """Run the canonical V2 CLI importer and parse its safe JSON report."""
    backend_root = Path(__file__).resolve().parents[2]
    command = [sys.executable, "-m", "app.ingest.run", "--report-json", str(upload_path)]
    if include_routes:
        command.append("--include-routes")
    operation = _UPLOAD_OPERATIONS.get(str(upload_path))
    environment = os.environ.copy()
    inherited: tuple[int, ...] = ()
    if operation is not None:
        # The inherited lock spans process launch until the CLI acquires its own handle.
        environment["TTI_IMPORT_OPERATION"] = operation.id
        environment["TTI_IMPORT_OPERATION_FD"] = str(operation.fd)
        inherited = (operation.fd,)
    process = subprocess.Popen(  # noqa: S603
        command,
        cwd=backend_root,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        start_new_session=True,
        env=environment,
        pass_fds=inherited,
    )
    process_key = str(upload_path)
    try:
        with _IMPORT_PROCESS_LOCK:
            cancelled_before_registration = process_key in _CANCELLED_IMPORTS
            _IMPORT_PROCESSES[process_key] = process
        if cancelled_before_registration:
            # A cancellation arrived between job start and Popen registration.
            _signal_process_group(process, signal.SIGKILL)
            process.communicate()
            raise RuntimeError("import subprocess cancelled")
        try:
            stdout, _stderr = process.communicate(timeout=IMPORT_TIMEOUT_SECONDS)
        except subprocess.TimeoutExpired as exc:
            # Kill the whole session: the importer spawns its own workers, and
            # killing only the direct child would leave them running.
            _signal_process_group(process, signal.SIGKILL)
            process.communicate()
            raise RuntimeError("import subprocess timed out") from exc
    finally:
        with _IMPORT_PROCESS_LOCK:
            _IMPORT_PROCESSES.pop(process_key, None)
            _CANCELLED_IMPORTS.discard(process_key)
    if process.returncode == 3 and upload_path.suffix == ".zip":
        raise _InvalidArchiveError
    if process.returncode != 0:
        raise RuntimeError("import subprocess failed")

    for line in reversed(stdout.splitlines()):
        candidate = line.strip()
        if not candidate.startswith("{"):
            continue
        try:
            report = json.loads(candidate)
        except json.JSONDecodeError:
            continue
        if isinstance(report, dict):
            return report
    raise RuntimeError("import report was not produced")


def _terminate_import_process(upload_path: Path) -> None:
    """Terminate the subprocess group associated with an upload, if running.

    The caller records the cancellation first, so a process that registers
    after this returns is killed by the registration path instead.
    """
    process_key = str(upload_path)
    with _IMPORT_PROCESS_LOCK:
        _CANCELLED_IMPORTS.add(process_key)
        process = _IMPORT_PROCESSES.get(process_key)
    if process is None or process.poll() is not None:
        return
    _signal_process_group(process, signal.SIGTERM)
    deadline = time.monotonic() + 2.0
    while time.monotonic() < deadline:
        if process.poll() is not None:
            return
        time.sleep(0.05)
    _signal_process_group(process, signal.SIGKILL)


def _signal_process_group(process: subprocess.Popen[str], sig: signal.Signals) -> None:
    """Signal a process group, falling back to the process on platforms without it."""
    try:
        os.killpg(process.pid, sig)
    except (AttributeError, OSError):
        with suppress(OSError):
            if sig == signal.SIGKILL:
                process.kill()
            else:
                process.terminate()


def _write_chunks(output: BinaryIO, chunks: list[bytes]) -> None:
    """Write every chunk completely; fail closed on short or invalid writes."""
    for item in chunks:
        written = output.write(item)
        if type(written) is not int or written != len(item):
            raise OSError("Incomplete upload write")


async def _upload_io[T, **P](
    event: str, fn: Callable[P, T], *args: P.args, **kwargs: P.kwargs
) -> T:
    try:
        return await run_db_worker(fn, *args, **kwargs)
    except (OSError, ValueError, RuntimeError) as exc:
        _logger.warning(event)
        raise HTTPException(503, _UPLOAD_IO_ERROR) from exc


async def _write_upload(request: Request, filename: str) -> tuple[Path, int]:
    """Stream a single file to an owned allocation. Archive members never become paths."""
    archive = filename.lower().endswith(".zip")
    if not archive and not filename.lower().endswith(".xml"):
        raise HTTPException(422, "Choose an Apple Health .xml or .zip export.")
    stack = ExitStack()
    operation: ImportOperation | None = None
    path: Path | None = None

    # A cancelled await drains the thread but discards its return value.
    # Retain the allocation and the open context for that cleanup path.
    def _open() -> tuple[ImportOperation, Path, BinaryIO]:
        nonlocal operation, path
        created = ImportOperation.create(DatasetLifecycle(), archive=archive)
        target = created.archive_path if archive else created.upload_path
        operation = created
        path = target
        return created, target, stack.enter_context(created.upload_writer(target))

    total = 0
    signature = b""
    first_written = False
    pending: list[bytes] = []
    pending_bytes = 0
    try:
        opened_op, target_path, output = await _upload_io("import.upload.open_failed", _open)
        _UPLOAD_OPERATIONS[str(target_path)] = opened_op

        async def _flush() -> None:
            nonlocal pending, pending_bytes
            chunks = pending
            pending = []
            pending_bytes = 0
            await _upload_io("import.upload.write_failed", _write_chunks, output, chunks)

        async for chunk in request.stream():
            if not chunk:
                continue
            total += len(chunk)
            if total > MAX_IMPORT_BYTES:
                raise HTTPException(
                    status.HTTP_413_CONTENT_TOO_LARGE,
                    "The export is larger than the configured import limit.",
                )
            if archive and len(signature) < 4:
                signature += chunk[: 4 - len(signature)]
                if not b"PK\x03\x04".startswith(signature):
                    raise HTTPException(422, INVALID_ARCHIVE)
            if pending and pending_bytes + len(chunk) > _UPLOAD_BATCH_MAX_BYTES:
                await _flush()
            pending.append(chunk)
            pending_bytes += len(chunk)
            if (
                not first_written
                or len(pending) >= _UPLOAD_BATCH_MAX_CHUNKS
                or pending_bytes >= _UPLOAD_BATCH_MAX_BYTES
            ):
                await _flush()
                first_written = True
        if pending:
            await _flush()
        await _upload_io("import.upload.close_failed", stack.close)
        if total == 0:
            raise HTTPException(422, "The export file is empty.")
        if archive and len(signature) < 4:
            raise HTTPException(422, INVALID_ARCHIVE)
    except BaseException:
        if path is not None:
            await _discard_upload(path, operation=operation, stack=stack)
        else:
            import_jobs.mark_recovery_needed()
        raise
    return target_path, total


@router.post("", response_model=ImportJob, status_code=status.HTTP_202_ACCEPTED)
async def create_import(
    request: Request,
    filename: str = Query(default="export.xml", min_length=1, max_length=255),
    include_routes: bool = Query(default=False),
) -> ImportJob:
    """Queue an XML or ZIP export. Only an explicit ZIP opt-in retains local GPS samples."""
    safe_filename = Path(filename.replace("\\", "/")).name
    if include_routes and not safe_filename.lower().endswith(".zip"):
        raise HTTPException(422, "Include GPS routes requires a ZIP export.")
    if not safe_filename.lower().endswith((".xml", ".zip")):
        raise HTTPException(422, "Choose an Apple Health .xml or .zip export.")
    return await import_jobs.submit_upload(request, safe_filename, include_routes=include_routes)


@router.get("", response_model=list[ImportJob])
async def list_imports() -> list[ImportJob]:
    """Return recent import jobs."""
    return await import_jobs.list()


@router.get("/{job_id}", response_model=ImportJob)
async def get_import(job_id: str) -> ImportJob:
    """Return one import job."""
    job = await import_jobs.get(job_id)
    if job is None:
        raise HTTPException(404, "Import job not found")
    return job


@router.delete("/{job_id}", response_model=ImportJob)
async def cancel_import(job_id: str) -> ImportJob:
    """Cancel a queued or running import job."""
    if not await import_jobs.cancel(job_id):
        raise HTTPException(409, "Import job is not cancellable")
    job = await import_jobs.get(job_id)
    if job is None:
        raise HTTPException(404, "Import job not found")
    return job


def recover_import_jobs(repository: AppStateRepository | None = None) -> None:
    """Startup hook: reconcile under writer lock before serving job list/get."""
    recovered = recover_imports(repository=repository)
    import_jobs.apply_recovered(recovered)


import_jobs = ImportJobManager()
