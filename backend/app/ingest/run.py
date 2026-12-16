"""Import a local Apple Health export.xml or export.zip with optional route samples.

Wired to ``make ingest EXPORT_PATH=...`` in the root Makefile.

Environment variables:
    TTI_INGEST_WORKERS: Number of parallel workers (default: auto-detect)
    TTI_INGEST_SHARDS: Custom shard directory (default: temp directory)
    TTI_INGEST_ROWGROUP: Parquet row group size (default: 100000)
    TTI_INGEST_COMPRESSION: Parquet compression codec (default: snappy)
    TTI_INGEST_PARITY: Run parity check against legacy parser (default: 0)
    TTI_IMPORT_MAX_BYTES: Limit for each ZIP and its uncompressed XML (default: 2 GiB)
"""

from __future__ import annotations

import argparse
import json
import logging
import os
import sys
import time
from collections.abc import Generator
from contextlib import contextmanager
from pathlib import Path

from app.db.connection import connect, resolve_db_path
from app.db.data_profile import DataProfile, analytic_profile, get_receipt_profile
from app.db.dataset_lifecycle import DatasetLifecycle
from app.db.migrate import migrate
from app.ingest.compatibility import require_supported_rows
from app.ingest.coordinator import resolve_worker_count
from app.ingest.health_archive import HealthArchive, HealthArchiveError
from app.observability import configure_logging
from app.state.app_state import AppStateRepository
from app.state.diagnostics import safe_record
from app.state.import_artifacts import (
    INVALID_ARCHIVE,
    MAX_IMPORT_BYTES,
    ImportOperation,
    cleanup_artifact,
    current_operation,
    recover_imports,
)


@contextmanager
def _advisory_import_lock(target_path: Path) -> Generator[None, None, None]:
    """Serialize import, recovery and future deletion on one stable POSIX lock."""
    with DatasetLifecycle(target_path).writer_lock():
        yield


def _new_owned_staging(lifecycle: DatasetLifecycle) -> Path:
    operation = current_operation()
    if operation is None:
        raise RuntimeError("Import ownership is required")
    directory = operation.new_directory("staging", lifecycle.root / "staging")
    # Preserve the core protocol's synchronous fault seam after ownership is durable.
    lifecycle._boundary("staging_created")  # pyright: ignore[reportPrivateUsage]
    return directory / "health.duckdb"


def _cleanup_staging(path: Path) -> None:
    operation = current_operation()
    if operation is not None:
        cleanup_artifact(operation, path.parent)


def _read_data_profile(target_path: Path) -> tuple[DataProfile, DataProfile]:
    """Read the receipt the manifest records and the analytical profile reports show."""
    profile_conn = connect(target_path, read_only=True)
    try:
        receipt = get_receipt_profile(profile_conn)
        return receipt, analytic_profile(profile_conn, receipt)
    finally:
        profile_conn.close()


_active_import_lock: object | None = None


def _release_import_lock(exc_info: tuple[object, object, object]) -> None:
    """Release the process-wide import lock exactly once."""
    global _active_import_lock
    lock = _active_import_lock
    _active_import_lock = None
    if lock is not None:
        lock.__exit__(*exc_info)  # type: ignore[attr-defined]


def main() -> None:
    """Parse CLI args and run ingestion with guaranteed lock cleanup."""
    operation = None
    try:
        operation_id = os.environ.get("TTI_IMPORT_OPERATION")
        if operation_id:
            operation = ImportOperation.attach(DatasetLifecycle(), operation_id)
            inherited_fd = int(os.environ["TTI_IMPORT_OPERATION_FD"])
            inherited = os.fstat(inherited_fd)
            identity = operation.read_record().lock
            if (inherited.st_dev, inherited.st_ino) != (identity.device, identity.inode):
                raise ValueError("Import handoff ownership changed")
        else:
            operation = ImportOperation.create(DatasetLifecycle())
        with operation.current():
            _main_impl()
    finally:
        _release_import_lock(sys.exc_info())
        if operation is not None:
            operation.close()
            # Backend-owned operations retain their inherited lock until exit;
            # the API parent reconciles them after communicate() returns.
            if not os.environ.get("TTI_IMPORT_OPERATION"):
                recover_imports(repository=AppStateRepository())


def _main_impl() -> None:
    """Parse CLI args and run ingestion."""
    configure_logging(level=logging.INFO)

    parser = argparse.ArgumentParser(
        prog="python -m app.ingest.run",
        description="Import an Apple Health export into the local DuckDB database.",
    )
    parser.add_argument("export_path", type=Path, help="Apple Health export.xml or export.zip")
    parser.add_argument(
        "--include-routes",
        action="store_true",
        help="Keep sampled GPS coordinates and elevations in the local database (ZIP only)",
    )
    parser.add_argument("--legacy", action="store_true", help="Use the original lxml parser")
    parser.add_argument("--dry-run-report", action="store_true", help="Print a validation report")
    parser.add_argument(
        "--report-json", action="store_true", help="Print a completed-import report"
    )
    parser.add_argument(
        "--workers", type=int, default=None, help="Number of V2 workers (default: auto)"
    )
    args = parser.parse_args()
    source: Path = args.export_path
    if not source.is_file():
        parser.error("Choose an existing Apple Health export file.")
    if source.suffix.lower() != ".zip":
        if args.include_routes:
            parser.error("--include-routes is only for ZIP exports.")
        _ingest_export(source, args)
        return

    operation = current_operation()
    if operation is None:
        raise RuntimeError("Import ownership is required")
    try:
        with HealthArchive(source, max_bytes=MAX_IMPORT_BYTES) as archive:
            if not args.dry_run_report:
                with operation.upload_writer(operation.upload_path) as output:
                    archive.write_xml(output)
            _ingest_export(operation.upload_path, args, archive=archive)
    except HealthArchiveError:
        # Leave member names and any underlying exception out of user-facing output.
        parser.exit(3, f"{INVALID_ARCHIVE}\n")


def _ingest_export(
    xml_path: Path, args: argparse.Namespace, *, archive: HealthArchive | None = None
) -> None:
    """Run the same staged ingestion for a standalone XML or a private ZIP member."""
    legacy_mode = bool(args.legacy)
    dry_run_report = bool(args.dry_run_report)
    report_json = bool(args.report_json)
    workers_override = args.workers
    xml_bytes = archive.xml_size if archive is not None else xml_path.stat().st_size
    resolved_workers = 1 if legacy_mode else resolve_worker_count(xml_bytes, workers_override)
    started_at = time.perf_counter()

    if dry_run_report:
        print(
            json.dumps(
                {
                    "mode": "legacy-v1" if legacy_mode else "v2",
                    "source_size_bytes": xml_bytes,
                    "resolved_workers": resolved_workers,
                    "activation": "not_started",
                    "quality_checks": [
                        {"name": "schema", "status": "pending"},
                        {"name": "reconciliation", "status": "pending"},
                        {"name": "canonical-counts", "status": "pending"},
                        {"name": "typed-category-capture", "status": "pending"},
                        {"name": "child-relation-integrity", "status": "pending"},
                        {"name": "staged-activation", "status": "pending"},
                        {"name": "manifest", "status": "pending"},
                    ],
                },
                sort_keys=True,
            )
        )
        return

    # Display configuration
    logger = logging.getLogger(__name__)
    logger.info("ingest.config")
    logger.info(
        "ingest.config.mode",
        extra={"payload": {"mode": "legacy" if legacy_mode else "v2"}},
    )
    if not legacy_mode:
        logger.info("ingest.config.workers", extra={"payload": {"workers": resolved_workers}})
        logger.info(
            "ingest.config.options",
            extra={
                "payload": {
                    "shards": os.environ.get("TTI_INGEST_SHARDS", "temp"),
                    "row_group": os.environ.get("TTI_INGEST_ROWGROUP", "100000"),
                    "compression": os.environ.get("TTI_INGEST_COMPRESSION", "snappy"),
                }
            },
        )

    target_path = resolve_db_path()
    target_path.parent.mkdir(parents=True, exist_ok=True)
    import_lock = _advisory_import_lock(target_path)
    import_lock.__enter__()
    global _active_import_lock
    _active_import_lock = import_lock
    lifecycle = DatasetLifecycle(target_path)
    repository = AppStateRepository()
    # Explicit re-import can replace an unpaired legacy installation, but it
    # never modifies or deletes that unproven original. Startup adoption is strict.
    lifecycle.recover_locked(repository, adopt_legacy=False)
    staging_path = _new_owned_staging(lifecycle)
    db = connect(staging_path)
    parser_version = "legacy-v1" if legacy_mode else "v2"
    manifest_warnings: tuple[str, ...] = ()
    archive_report: dict[str, object] = {}
    try:
        if legacy_mode:
            # Use the original lxml-based parser
            from app.ingest.parser import ingest

            logger.info("Starting legacy ingestion...")
            result = ingest(str(xml_path), db)
            print("\n" + result.summary())
            stats = {
                name: getattr(result, name)
                for name in (
                    "records",
                    "record_metadata",
                    "hrv_beats",
                    "workouts",
                    "workout_events",
                    "workout_statistics",
                    "workout_routes",
                    "workout_metadata",
                    "activity_summaries",
                )
            }
        else:
            # Use the new V2 parallel byte-scan parser
            from app.ingest.compatibility import V2CompatibilityError
            from app.ingest.coordinator import ingest_v2

            logger.info("Starting V2 parallel ingestion...")
            try:
                stats = ingest_v2(xml_path=xml_path, db=db, n_workers=resolved_workers)
            except V2CompatibilityError as error:
                if os.environ.get("TTI_INGEST_FALLBACK_LEGACY", "0") != "1":
                    raise
                logger.warning("V2 compatibility gate failed; retrying legacy in fresh staging")
                db.close()
                _cleanup_staging(staging_path)
                staging_path = _new_owned_staging(lifecycle)
                db = connect(staging_path)
                from app.ingest.parser import ingest

                result = ingest(str(xml_path), db)
                stats = {
                    name: getattr(result, name)
                    for name in (
                        "records",
                        "record_metadata",
                        "hrv_beats",
                        "workouts",
                        "workout_events",
                        "workout_statistics",
                        "workout_routes",
                        "workout_metadata",
                        "activity_summaries",
                    )
                }
                parser_version = "legacy-v1-fallback"
                manifest_warnings = (f"v2 compatibility fallback: {error}",)

            # Print summary in a format similar to legacy parser
            print(f"\nIngestion Summary ({parser_version}):")
            print(f"  Records: {stats['records']:,}")
            print(f"  Record metadata: {stats['record_metadata']:,}")
            print(f"  HRV beats: {stats['hrv_beats']:,}")
            print(f"  Workouts: {stats['workouts']:,}")
            print(f"  Workout events: {stats['workout_events']:,}")
            print(f"  Workout statistics: {stats['workout_statistics']:,}")
            print(f"  Workout routes: {stats['workout_routes']:,}")
            print(f"  Workout metadata: {stats['workout_metadata']:,}")
            print(f"  Activity summaries: {stats['activity_summaries']:,}")
            if parser_version == "v2":
                print("\nTiming:")
                print(f"  Parse phase: {stats['parse_time_seconds']:.2f}s")
                print(f"  Load phase: {stats['load_time_seconds']:.2f}s")
                print(f"  Total: {stats['total_time_seconds']:.2f}s")
        # Every mode, before anything is published: an import with no supported
        # rows must never replace the active dataset.
        require_supported_rows(stats)
        if archive is not None:
            from app.ingest.archive_routes import store_archive_routes

            # Even opt-out generations have an archive marker, so a ZIP reference
            # can never cause a later lookup on the local filesystem.
            saved = store_archive_routes(db, archive.read_gpx if args.include_routes else None)
            archive_report = {"routes_included": bool(args.include_routes), "routes_saved": saved}
            if args.include_routes:
                print(f"  Workouts with saved GPS samples: {saved:,}")
            else:
                print("  GPS routes excluded. Use --include-routes to save local route samples.")
    except Exception:
        safe_record(
            None,
            "import",
            "ingest",
            duration_ms=round((time.perf_counter() - started_at) * 1000, 3),
            status="error",
            meta={
                "parser_mode": parser_version,
                "schema_version": "1",
                "worker_count": str(resolved_workers),
            },
        )
        raise
    finally:
        try:
            db.close()
        except Exception:
            # A failed close must not strand a fully built staging database.
            _cleanup_staging(staging_path)
            raise

    # Migrate only the private copy; published generations remain immutable.
    migrate(staging_path)
    # The manifest records the v1 receipt; the report shows what every surface shows.
    profile, analytic = _read_data_profile(staging_path)
    manifest = repository.build_file_manifest(
        xml_path,
        parser_version=parser_version,
        schema_version="1",
        worker_count=resolved_workers,
        coverage_start=profile.first_date.isoformat() if profile.first_date else None,
        coverage_end=profile.latest_date.isoformat() if profile.latest_date else None,
        counts={key: int(value) for key, value in stats.items() if isinstance(value, int)},
        warnings=manifest_warnings,
    )
    operation = current_operation()
    if operation is not None:
        operation.set_generation(manifest.id)
    lifecycle.activate(staging_path, manifest, xml_path.resolve().parent, repository)
    safe_record(
        None,
        "import",
        "ingest",
        duration_ms=round((time.perf_counter() - started_at) * 1000, 3),
        status="ok",
        meta={
            "parser_mode": parser_version,
            "schema_version": "1",
            "worker_count": str(resolved_workers),
        },
        counts={key: int(value) for key, value in stats.items() if isinstance(value, int)},
    )
    if report_json:
        timing = {
            name: round(float(stats[name]), 6)
            for name in ("parse_time_seconds", "load_time_seconds", "total_time_seconds")
            if name in stats
        }
        print(
            json.dumps(
                {
                    "mode": parser_version,
                    "source_size_bytes": xml_bytes,
                    **({"archive": archive_report} if archive is not None else {}),
                    "resolved_workers": resolved_workers,
                    "dataset_version_id": manifest.id,
                    "coverage_start": analytic.first_date.isoformat()
                    if analytic.first_date
                    else None,
                    "coverage_end": analytic.latest_date.isoformat()
                    if analytic.latest_date
                    else None,
                    "counts": manifest.counts,
                    "timing_seconds": timing,
                    "warnings": list(manifest.warnings),
                },
                sort_keys=True,
            )
        )


if __name__ == "__main__":
    main()
