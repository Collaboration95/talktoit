"""Durable local app state, kept separate from rebuildable health tables.

SQLite is used because this store has small, serialized writes and independent
migrations.  It contains manifests and chat metadata only; raw Apple Health
rows continue to live exclusively in DuckDB.
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import sqlite3
import threading
import uuid
from collections.abc import Generator, Mapping
from contextlib import contextmanager
from dataclasses import asdict, dataclass
from datetime import UTC, datetime
from pathlib import Path

from app.llm.hosted_http import HOSTED_URL_ERROR, safe_hosted_url
from app.llm.semantic_candidates import normalize_question

CACHE_MAX_ENTRIES = 200
CACHE_MAX_BYTES = 5 * 1024 * 1024
_PROCESS_MIGRATION_LOCK = threading.RLock()

# The latest PRAGMA user_version applied by ``AppStateRepository.migrate``.
# Bump alongside the last migration step; startup telemetry and contract tests
# derive from this constant so the value cannot drift from the migrations.
APP_STATE_SCHEMA_VERSION = 9

# Milliseconds a writer waits for a busy lock before raising
# ``sqlite3.OperationalError: database is locked``. The dashboard threadpool and
# chat requests share one app-state file, so a bounded wait is required.
SQLITE_BUSY_TIMEOUT_MS = 5000

# ---------------------------------------------------------------------------
# Provider config defaults (GH-42): persisted runtime provider selection
# ---------------------------------------------------------------------------

DEFAULT_GROQ_BASE_URL = "https://api.groq.com/openai/v1"
DEFAULT_LITERT_BASE_URL = "http://127.0.0.1:9379/v1"
DEFAULT_LITERT_MODEL = "gemma4-e2b"
DEFAULT_GROQ_MODEL = "llama-3.3-70b-versatile"

_PROVIDER_TYPES = frozenset({"local", "groq"})
_PROVIDER_MODES = frozenset({"local_only", "remote_planning", "remote_planning_and_narration"})
_PROVIDER_CONFIG_KEYS = frozenset(
    {
        "provider",
        "mode",
        "model",
        "base_url",
        "groq_model",
        "groq_base_url",
        "litert_model",
        "litert_base_url",
    }
)


def _validated_hosted_update(value: object) -> str:
    """Validate an incoming hosted URL without trimming edge control chars first."""
    if not isinstance(value, str):
        raise ValueError(HOSTED_URL_ERROR)
    if not value.strip(" "):
        return ""
    cleaned = safe_hosted_url(value)
    if not cleaned:
        raise ValueError(HOSTED_URL_ERROR)
    return cleaned


def _merge_provider_config(
    stored: Mapping[str, object], defaults: Mapping[str, str]
) -> dict[str, str]:
    """Merge a persisted provider row over env defaults with hosted URL sanitization."""
    merged: dict[str, str] = dict(defaults)
    for key in _PROVIDER_CONFIG_KEYS - {"groq_base_url", "base_url"}:
        value = stored.get(key)
        if isinstance(value, str) and value.strip():
            merged[key] = value.strip()
    if merged.get("provider") not in _PROVIDER_TYPES:
        merged["provider"] = defaults["provider"]
    if merged.get("mode") not in _PROVIDER_MODES:
        merged["mode"] = defaults["mode"]
    model_val = stored.get("model")
    if not isinstance(model_val, str) or not model_val.strip():
        merged["model"] = (
            merged["litert_model"] if merged["provider"] == "local" else merged["groq_model"]
        )
    # Presence matters. Empty or malformed saved destinations block hosted use.
    if "groq_base_url" in stored:
        merged["groq_base_url"] = safe_hosted_url(stored["groq_base_url"])
    if merged["provider"] == "groq":
        merged["base_url"] = (
            safe_hosted_url(stored["base_url"]) if "base_url" in stored else merged["groq_base_url"]
        )
        # The editor resubmits groq_base_url. Never fill it with an alternate
        # when the active address is invalid or the only saved address.
        if not merged["base_url"] or "groq_base_url" not in stored:
            merged["groq_base_url"] = merged["base_url"]
    else:
        base_val = stored.get("base_url")
        if isinstance(base_val, str) and base_val.strip():
            merged["base_url"] = base_val.strip()
        else:
            merged["base_url"] = merged["litert_base_url"]
    return merged


def _provider_defaults() -> dict[str, str]:
    """Return the first-run provider config from process env and allowlisted dotenv defaults."""
    from app.llm.client import get_base_url, get_litert_base_url, get_litert_model, get_model

    provider = (
        os.environ.get("TTI_PROVIDER", os.environ.get("TTI_LLM_PROVIDER", "")).strip().lower()
    )
    if provider not in _PROVIDER_TYPES:
        provider = "local"
    mode = os.environ.get("TTI_PROVIDER_MODE", "local_only").strip().lower()
    if mode not in _PROVIDER_MODES:
        mode = "local_only"
    groq_model = get_model()
    litert_model = get_litert_model()
    groq_base_url = get_base_url()
    litert_base_url = get_litert_base_url()
    if provider == "local":
        model = litert_model
        base_url = litert_base_url
    else:
        model = groq_model
        base_url = groq_base_url
    return {
        "provider": provider,
        "mode": mode,
        "model": model,
        "base_url": base_url,
        "groq_model": groq_model,
        "groq_base_url": groq_base_url,
        "litert_model": litert_model,
        "litert_base_url": litert_base_url,
    }


def default_state_path() -> Path:
    """Return the configured local app-state database path."""
    configured = os.environ.get("TTI_APP_STATE_PATH")
    if configured:
        return Path(configured)
    return Path(__file__).resolve().parents[2] / "data" / "app_state.sqlite"


def _now() -> str:
    return datetime.now(UTC).isoformat()


def _execute_migration_sql(conn: sqlite3.Connection, script: str) -> None:
    """Execute migration statements without ``executescript``'s implicit commit."""
    for statement in script.split(";"):
        statement = statement.strip()
        if statement:
            conn.execute(statement)


@contextmanager
def open_state_connection(path: Path) -> Generator[sqlite3.Connection, None, None]:
    """Yield an owned app-state connection; commit on success and always close."""
    conn = sqlite3.connect(path, timeout=SQLITE_BUSY_TIMEOUT_MS / 1000)
    try:
        conn.row_factory = sqlite3.Row
        # WAL allows concurrent readers with a single writer; busy_timeout turns
        # transient writer contention into a bounded wait instead of a failure.
        # journal_mode is persistent per database; these pragmas are safe to
        # issue on every connection.
        conn.execute(f"PRAGMA busy_timeout = {SQLITE_BUSY_TIMEOUT_MS}")
        conn.execute("PRAGMA journal_mode = WAL")
        conn.execute("PRAGMA synchronous = NORMAL")
        yield conn
        conn.commit()
    finally:
        conn.close()


def _has_column(conn: sqlite3.Connection, table: str, column: str) -> bool:
    """Return whether a SQLite table already contains one column."""
    return any(row[1] == column for row in conn.execute(f"PRAGMA table_info({table})"))


# Match known answer fields only. A recursive walk would expose route coordinates,
# identifiers, and other internal fields from saved chat envelopes.
_WORKOUT_FIELDS = (
    "activity_type",
    "date",
    "duration_minutes",
    "avg_heart_rate",
    "distance_meters",
    "energy_burned_kj",
)
_ANSWER_FIELDS: dict[str, tuple[str, ...]] = {
    "workout_card": (*_WORKOUT_FIELDS, "max_heart_rate", "elevation_ascent_meters"),
    "recent_workouts": ("title", "start_date", "end_date"),
    "ranked_list": ("title",),
    "trend_chart": ("title", "metric_label", "metric_unit"),
    "period_summary": ("title", "period_start", "period_end"),
    "comparison": ("title", "this_period_label", "last_period_label"),
    "step_total": ("title", "start_date", "end_date", "total_steps"),
    "metric_average": ("start_date", "end_date", "mean", "total_steps"),
    "fallback": ("text", "message"),
    "": ("title", "text", "message"),
}
_ANSWER_ROWS: dict[str, tuple[str, tuple[str, ...]]] = {
    "recent_workouts": ("workouts", _WORKOUT_FIELDS),
    "ranked_list": ("rows", ("label", "unit", "secondary_unit", "value", "secondary_value")),
    "trend_chart": ("series", ("bucket", "value")),
    "period_summary": ("metrics", ("label", "unit", "value")),
    "comparison": ("metrics", ("label", "unit", "this_value", "last_value", "delta")),
    "fallback": ("table", ("key", "value")),
}
# Keep the stored spelling of decimals and exponents for literal substring search.
_ANSWER_DECODER = json.JSONDecoder(parse_float=str)


def _matches_field(value: object, needle: str) -> bool:
    if isinstance(value, str):
        return needle in value.casefold()
    return type(value) is int and needle in str(value)


def _response_matches(raw: object, needle: str) -> bool:
    """Search decoded answer values without treating serialized JSON as a match."""
    if not isinstance(raw, str) or not raw:
        return False
    # Most results can be ruled out without decoding. Escapes may hide a match
    # (for example a Unicode escape or a quoted phrase), so always decode those.
    if "\\" not in raw and needle not in raw.casefold():
        return False
    try:
        payload = _ANSWER_DECODER.decode(raw)
    except (ValueError, RecursionError):
        return False
    if not isinstance(payload, dict):
        return False
    if _matches_field(payload.get("narrative"), needle):
        return True
    template = payload.get("template_id", "")
    if not isinstance(template, str):
        return False
    # Older results without a template used a top-level text field.
    if not template and _matches_field(payload.get("text"), needle):
        return True
    data = payload.get("data")
    if not isinstance(data, dict):
        return False
    for field in _ANSWER_FIELDS.get(template, ()):
        if _matches_field(data.get(field), needle):
            return True
    row_spec = _ANSWER_ROWS.get(template)
    if row_spec is None:
        return False
    row_key, fields = row_spec
    rows = data.get(row_key)
    if not isinstance(rows, list):
        return False
    for row in rows:
        if isinstance(row, dict):
            for field in fields:
                if _matches_field(row.get(field), needle):
                    return True
    return False


@dataclass(frozen=True)
class DatasetVersion:
    """Safe, immutable description of one locally imported dataset."""

    id: str
    content_hash_prefix: str
    source_size_bytes: int
    parser_version: str
    schema_version: str
    worker_count: int
    coverage_start: str | None
    coverage_end: str | None
    counts: dict[str, int]
    warnings: tuple[str, ...]
    imported_at: str
    activated_at: str | None
    status: str

    def public_dict(self) -> dict[str, object]:
        """Return the JSON-safe status representation with no source identity."""
        return asdict(self)


class AppStateRepository:
    """Repository for versioned local state with idempotent migrations."""

    def __init__(self, path: Path | None = None) -> None:
        """Open a repository at the configured local state database path."""
        self.path = path or default_state_path()
        # Migration runs at most once per repository instance (process-scoped
        # app-owned repositories migrate once at startup), so per-request
        # accessors no longer open a migration connection on every call.
        self._migrated = False
        self._migrate_lock = threading.Lock()

    def _ensure_ready(self) -> None:
        """Apply the versioned schema once per repository instance.

        Thread-safe: the flag is set under a lock so concurrent first use
        (startup + the request threadpool) never races the migration.
        """
        if self._migrated:
            return
        with self._migrate_lock:
            if not self._migrated:
                self.migrate()

    @contextmanager
    def _connection(
        self, conn: sqlite3.Connection | None = None
    ) -> Generator[sqlite3.Connection, None, None]:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        if conn is not None:
            # A caller-provided session connection is owned by the caller;
            # accessors share it but must never close it.
            yield conn
            return
        with open_state_connection(self.path) as owned:
            yield owned

    @contextmanager
    def session(self) -> Generator[sqlite3.Connection, None, None]:
        """Run a batch of accessors over one shared connection.

        The connection stays confined to the calling thread and is closed when
        the block exits, so a whole chat prephase/finalize can touch the store
        with a single connect/close pair instead of one per accessor.
        """
        self._ensure_ready()
        with self._connection() as conn:
            yield conn

    def schema_version(self) -> int:
        """Return the applied app-state schema version (after migrating)."""
        self._ensure_ready()
        with self._connection() as conn:
            return int(conn.execute("PRAGMA user_version").fetchone()[0])

    def migrate(self) -> None:
        """Apply the versioned schema; back up before a future destructive step."""
        with _PROCESS_MIGRATION_LOCK, self._connection() as conn:
            conn.execute("BEGIN IMMEDIATE")
            version = conn.execute("PRAGMA user_version").fetchone()[0]
            if version < 1:
                _execute_migration_sql(
                    conn,
                    """
                    CREATE TABLE IF NOT EXISTS dataset_versions (
                        id TEXT PRIMARY KEY,
                        content_hash_prefix TEXT NOT NULL,
                        source_size_bytes INTEGER NOT NULL,
                        parser_version TEXT NOT NULL,
                        schema_version TEXT NOT NULL,
                        worker_count INTEGER NOT NULL,
                        coverage_start TEXT,
                        coverage_end TEXT,
                        counts_json TEXT NOT NULL,
                        warnings_json TEXT NOT NULL,
                        imported_at TEXT NOT NULL,
                        activated_at TEXT,
                        status TEXT NOT NULL CHECK(status IN ('ready', 'failed', 'importing'))
                    );
                    CREATE TABLE IF NOT EXISTS app_state (
                        key TEXT PRIMARY KEY,
                        value TEXT NOT NULL
                    );
                    PRAGMA user_version = 1;
                    """,
                )
                version = 1
            if version < 2:
                _execute_migration_sql(
                    conn,
                    """
                    CREATE TABLE IF NOT EXISTS conversations (
                        id TEXT PRIMARY KEY, dataset_version_id TEXT, title TEXT NOT NULL,
                        archived INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL,
                        updated_at TEXT NOT NULL
                    );
                    CREATE TABLE IF NOT EXISTS turns (
                        id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL
                        REFERENCES conversations(id),
                        ordinal INTEGER NOT NULL, question TEXT NOT NULL, state TEXT NOT NULL,
                        response_json TEXT, cache_mode TEXT NOT NULL, cache_outcome TEXT NOT NULL,
                        created_at TEXT NOT NULL, completed_at TEXT,
                        UNIQUE(conversation_id, ordinal)
                    );
                    PRAGMA user_version = 2;
                    """,
                )
                version = 2
            if version < 3:
                _execute_migration_sql(
                    conn,
                    """
                    CREATE TABLE IF NOT EXISTS cache_entries (
                        cache_key TEXT PRIMARY KEY, dataset_version_id TEXT NOT NULL,
                        response_json TEXT NOT NULL, created_at TEXT NOT NULL,
                        accessed_at TEXT NOT NULL, hit_count INTEGER NOT NULL DEFAULT 0
                    );
                    PRAGMA user_version = 3;
                    """,
                )
                version = 3
            if version < 4:
                _execute_migration_sql(
                    conn,
                    """
                    CREATE TABLE IF NOT EXISTS saved_views (
                        id TEXT PRIMARY KEY, dataset_version_id TEXT, title TEXT NOT NULL,
                        query_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
                    );
                    PRAGMA user_version = 4;
                    """,
                )
                version = 4
            if version < 5:
                if not _has_column(conn, "turns", "canonical_plan_json"):
                    conn.execute("ALTER TABLE turns ADD COLUMN canonical_plan_json TEXT")
                conn.execute("PRAGMA user_version = 5")
                version = 5
            if version < 6:
                if not _has_column(conn, "turns", "error_message"):
                    conn.execute("ALTER TABLE turns ADD COLUMN error_message TEXT")
                conn.execute("PRAGMA user_version = 6")
                version = 6
            if version < 7:
                _execute_migration_sql(
                    conn,
                    """
                    CREATE TABLE IF NOT EXISTS diagnostics_events (
                        id TEXT PRIMARY KEY,
                        category TEXT NOT NULL,
                        name TEXT NOT NULL,
                        status TEXT NOT NULL,
                        duration_ms REAL,
                        counts_json TEXT NOT NULL,
                        meta_json TEXT NOT NULL,
                        created_at TEXT NOT NULL
                    );
                    PRAGMA user_version = 7;
                    """,
                )
                version = 7
            if version < 8:
                if not _has_column(conn, "turns", "normalized_question"):
                    conn.execute("ALTER TABLE turns ADD COLUMN normalized_question TEXT")
                conn.execute("PRAGMA user_version = 8")
                # Backfill normalized search text for completed turns so the
                # semantic candidate index covers history imported pre-v8.
                rows = conn.execute(
                    "SELECT id, question FROM turns WHERE state = 'completed'"
                ).fetchall()
                for turn_id, question in rows:
                    conn.execute(
                        "UPDATE turns SET normalized_question = ? WHERE id = ?",
                        (normalize_question(str(question)), turn_id),
                    )
                version = 8
            if version < 9:
                # v9: cache entries optionally carry the canonical plan that
                # produced them so an exact-cache hit can skip the DuckDB
                # profile scan without losing the plan for follow-ups.
                if not _has_column(conn, "cache_entries", "canonical_plan_json"):
                    conn.execute("ALTER TABLE cache_entries ADD COLUMN canonical_plan_json TEXT")
                conn.execute("PRAGMA user_version = 9")
                version = 9
        self._migrated = True

    def backup_before_destructive_migration(self) -> Path | None:
        """Create a recoverable snapshot when a future migration needs it."""
        if not self.path.exists():
            return None
        backup = self.path.with_suffix(self.path.suffix + ".bak")
        shutil.copy2(self.path, backup)
        return backup

    def activate(
        self,
        *,
        source_bytes: bytes,
        source_size_bytes: int,
        parser_version: str,
        schema_version: str,
        worker_count: int,
        coverage_start: str | None,
        coverage_end: str | None,
        counts: Mapping[str, int],
        warnings: tuple[str, ...] = (),
        content_hash_prefix: str | None = None,
        export_root: str | Path | None = None,
    ) -> DatasetVersion:
        """Atomically write a validated manifest and set it as the active dataset.

        When provided, export_root records the local directory the import was
        read from, so route file references stored relative to the export can be
        resolved and validated after the import finishes.
        """
        self._ensure_ready()
        dataset_id = f"ds_{uuid.uuid4().hex}"
        imported_at = _now()
        content_hash_prefix = content_hash_prefix or hashlib.sha256(source_bytes).hexdigest()[:16]
        with self._connection() as conn:
            conn.execute("BEGIN IMMEDIATE")
            conn.execute(
                """
                INSERT INTO dataset_versions VALUES
                (?, ?, ?, ?, ?, ?, ?, ?, json(?), json(?), ?, ?, 'ready')
                """,
                (
                    dataset_id,
                    content_hash_prefix,
                    source_size_bytes,
                    parser_version,
                    schema_version,
                    worker_count,
                    coverage_start,
                    coverage_end,
                    json.dumps(dict(counts), sort_keys=True),
                    json.dumps(list(warnings)),
                    imported_at,
                    imported_at,
                ),
            )
            conn.execute(
                "INSERT INTO app_state(key, value) VALUES ('active_dataset_id', ?) "
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                (dataset_id,),
            )
            if export_root is not None:
                conn.execute(
                    "INSERT INTO app_state(key, value) VALUES ('export_root', ?) "
                    "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                    (str(export_root),),
                )
        return self.get_active()  # type: ignore[return-value]

    def activate_file(
        self,
        source: Path,
        **manifest: object,
    ) -> DatasetVersion:
        """Hash an export in chunks and activate a manifest without retaining its path."""
        digest = hashlib.sha256()
        with source.open("rb") as export:
            for chunk in iter(lambda: export.read(1024 * 1024), b""):
                digest.update(chunk)
        return self.activate(
            source_bytes=b"",
            source_size_bytes=source.stat().st_size,
            content_hash_prefix=digest.hexdigest()[:16],
            **manifest,  # type: ignore[arg-type]
        )

    def build_file_manifest(
        self,
        source: Path,
        *,
        parser_version: str,
        schema_version: str,
        worker_count: int,
        coverage_start: str | None,
        coverage_end: str | None,
        counts: Mapping[str, int],
        warnings: tuple[str, ...] = (),
    ) -> DatasetVersion:
        """Prepare an identity without advertising activation in SQLite."""
        with source.open("rb") as handle:
            digest = hashlib.file_digest(handle, "sha256").hexdigest()[:16]
        now = _now()
        return DatasetVersion(
            id=f"ds_{uuid.uuid4().hex}",
            content_hash_prefix=digest,
            source_size_bytes=source.stat().st_size,
            parser_version=parser_version,
            schema_version=schema_version,
            worker_count=worker_count,
            coverage_start=coverage_start,
            coverage_end=coverage_end,
            counts=dict(counts),
            warnings=warnings,
            imported_at=now,
            activated_at=now,
            status="ready",
        )

    def project_generation(self, dataset: DatasetVersion, export_root: Path) -> None:
        """Rebuild the compatibility projection from one committed generation.

        Pointer publication is the durable authority. A projection failure must
        leave it committed so startup can retry this idempotent transaction.
        """
        self._ensure_ready()
        with self._connection() as conn:
            conn.execute("BEGIN IMMEDIATE")
            conn.execute(
                "INSERT OR REPLACE INTO dataset_versions VALUES "
                "(?, ?, ?, ?, ?, ?, ?, ?, json(?), json(?), ?, ?, ?)",
                (
                    dataset.id,
                    dataset.content_hash_prefix,
                    dataset.source_size_bytes,
                    dataset.parser_version,
                    dataset.schema_version,
                    dataset.worker_count,
                    dataset.coverage_start,
                    dataset.coverage_end,
                    json.dumps(dataset.counts, sort_keys=True),
                    json.dumps(dataset.warnings),
                    dataset.imported_at,
                    dataset.activated_at,
                    dataset.status,
                ),
            )
            conn.executemany(
                "INSERT INTO app_state(key, value) VALUES (?, ?) "
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                [("active_dataset_id", dataset.id), ("export_root", str(export_root.resolve()))],
            )

    def get_active(self, conn: sqlite3.Connection | None = None) -> DatasetVersion | None:
        """Return the active manifest, or None while no validated import exists."""
        self._ensure_ready()
        with self._connection(conn) as connection:
            row = connection.execute(
                """
                SELECT d.* FROM dataset_versions d
                JOIN app_state s ON s.value = d.id
                WHERE s.key = 'active_dataset_id'
                """
            ).fetchone()
        return self._dataset_from_row(row) if row else None

    def create_conversation(self, title: str, dataset_version_id: str | None) -> str:
        """Create a local conversation scoped to its dataset version."""
        self._ensure_ready()
        conversation_id, now = f"cv_{uuid.uuid4().hex}", _now()
        with self._connection() as conn:
            conn.execute(
                "INSERT INTO conversations VALUES (?, ?, ?, 0, ?, ?)",
                (
                    conversation_id,
                    dataset_version_id,
                    title.strip() or "New conversation",
                    now,
                    now,
                ),
            )
        return conversation_id

    def get_conversation(
        self, conversation_id: str, conn: sqlite3.Connection | None = None
    ) -> dict[str, object] | None:
        """Return one local conversation without exposing unrelated history."""
        self._ensure_ready()
        with self._connection(conn) as connection:
            row = connection.execute(
                "SELECT * FROM conversations WHERE id = ?", (conversation_id,)
            ).fetchone()
        return dict(row) if row else None

    def semantic_turns(
        self, dataset_version_id: str, conn: sqlite3.Connection | None = None
    ) -> list[dict[str, object]]:
        """Return completed turns scoped to one dataset for semantic matching.

        Exposes only the fields the local candidate verifier needs; question
        text stays on-device and is never sent to a remote service. Full
        response envelopes are deliberately excluded and fetched lazily for the
        single identical candidate, so history is not materialised per request.
        """
        self._ensure_ready()
        with self._connection(conn) as connection:
            rows = connection.execute(
                """
                SELECT t.id, t.conversation_id, t.question, t.created_at,
                       t.canonical_plan_json, t.normalized_question
                FROM turns t
                JOIN conversations c ON c.id = t.conversation_id
                WHERE c.dataset_version_id = ? AND t.state = 'completed'
                  AND t.normalized_question IS NOT NULL
                ORDER BY t.created_at ASC
                """,
                (dataset_version_id,),
            ).fetchall()
        return [dict(row) for row in rows]

    def conversation_plan_turns(
        self,
        conversation_id: str,
        dataset_version_id: str,
        *,
        parent_turn_id: str | None = None,
        include_failed: bool = False,
        conn: sqlite3.Connection | None = None,
    ) -> list[dict[str, object]]:
        """Return only completed non-fallback turn fields needed for follow-up planning.

        With ``include_failed`` and no selected parent, the same read also returns
        completed fallback turns that saved a plan, each with its ``cache_outcome``,
        so an unselected edit can tell when it would skip a failed request.
        """
        self._ensure_ready()
        if include_failed and parent_turn_id is None:
            query = """
                SELECT t.id, t.question, t.canonical_plan_json, t.cache_outcome
                FROM turns t
                JOIN conversations c ON c.id = t.conversation_id
                WHERE t.conversation_id = ?
                  AND c.dataset_version_id = ?
                  AND t.state = 'completed'
                  AND t.canonical_plan_json IS NOT NULL
            """
        else:
            query = """
                SELECT t.id, t.question, t.canonical_plan_json
                FROM turns t
                JOIN conversations c ON c.id = t.conversation_id
                WHERE t.conversation_id = ?
                  AND c.dataset_version_id = ?
                  AND t.state = 'completed'
                  AND t.cache_outcome != 'fallback'
                  AND t.canonical_plan_json IS NOT NULL
            """
        params = (conversation_id, dataset_version_id)
        with self._connection(conn) as connection:
            if parent_turn_id is not None:
                rows = connection.execute(
                    query + " AND t.id = ?", (*params, parent_turn_id)
                ).fetchall()
            else:
                rows = connection.execute(query + " ORDER BY t.ordinal", params).fetchall()
        return [dict(row) for row in rows]

    def list_conversations(
        self, search: str = "", archived: bool = False
    ) -> list[dict[str, object]]:
        """List local conversation metadata filtered by archive state and local literal search."""
        self._ensure_ready()
        needle = search.strip().casefold()
        with self._connection() as conn:
            if not needle:
                rows = conn.execute(
                    "SELECT * FROM conversations WHERE archived = ? ORDER BY updated_at DESC",
                    (int(archived),),
                ).fetchall()
            else:
                # These functions and their search term live only on this request's connection.
                def matches_text(value: object) -> bool:
                    return _matches_field(value, needle)

                def matches_answer(raw: object) -> bool:
                    return _response_matches(raw, needle)

                conn.create_function("matches_text", 1, matches_text, deterministic=True)
                conn.create_function("matches_answer", 1, matches_answer, deterministic=True)
                rows = conn.execute(
                    """
                    SELECT c.* FROM conversations c
                    WHERE c.archived = ? AND (
                        matches_text(c.title) OR EXISTS (
                            SELECT 1 FROM turns t WHERE t.conversation_id = c.id
                            AND (matches_text(t.question) OR matches_answer(t.response_json))
                        )
                    )
                    ORDER BY c.updated_at DESC
                    """,
                    (int(archived),),
                ).fetchall()
        return [dict(row) for row in rows]

    def add_completed_turn(
        self,
        conversation_id: str,
        question: str,
        response_json: str,
        cache_mode: str,
        cache_outcome: str,
        canonical_plan: Mapping[str, object] | None = None,
    ) -> str:
        """Append one immutable completed result and update its conversation timestamp."""
        self._ensure_ready()
        turn_id, now = f"tr_{uuid.uuid4().hex}", _now()
        with self._connection() as conn:
            ordinal = conn.execute(
                "SELECT COALESCE(MAX(ordinal), 0) + 1 FROM turns WHERE conversation_id = ?",
                (conversation_id,),
            ).fetchone()[0]
            conn.execute(
                """
                INSERT INTO turns (id, conversation_id, ordinal, question, state, response_json,
                    cache_mode, cache_outcome, created_at, completed_at, canonical_plan_json,
                    normalized_question)
                VALUES (?, ?, ?, ?, 'completed', ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    turn_id,
                    conversation_id,
                    ordinal,
                    question,
                    response_json,
                    cache_mode,
                    cache_outcome,
                    now,
                    now,
                    json.dumps(canonical_plan, sort_keys=True) if canonical_plan else None,
                    normalize_question(question),
                ),
            )
            conn.execute(
                "UPDATE conversations SET updated_at = ? WHERE id = ?", (now, conversation_id)
            )
        return turn_id

    def create_pending_turn(
        self,
        conversation_id: str,
        question: str,
        cache_mode: str,
        conn: sqlite3.Connection | None = None,
    ) -> str:
        """Append a visible pending turn before executing its answer."""
        self._ensure_ready()
        turn_id, now = f"tr_{uuid.uuid4().hex}", _now()
        with self._connection(conn) as connection:
            ordinal = connection.execute(
                "SELECT COALESCE(MAX(ordinal), 0) + 1 FROM turns WHERE conversation_id = ?",
                (conversation_id,),
            ).fetchone()[0]
            connection.execute(
                """
                INSERT INTO turns (id, conversation_id, ordinal, question, state, cache_mode,
                    cache_outcome, created_at, normalized_question)
                VALUES (?, ?, ?, ?, 'pending', ?, 'pending', ?, ?)
                """,
                (
                    turn_id,
                    conversation_id,
                    ordinal,
                    question,
                    cache_mode,
                    now,
                    normalize_question(question),
                ),
            )
            connection.execute(
                "UPDATE conversations SET updated_at = ? WHERE id = ?", (now, conversation_id)
            )
        return turn_id

    def finish_turn(
        self,
        turn_id: str,
        *,
        response_json: str,
        cache_outcome: str,
        canonical_plan: Mapping[str, object] | None = None,
        conn: sqlite3.Connection | None = None,
    ) -> bool:
        """Atomically promote one pending turn to an immutable completed result."""
        self._ensure_ready()
        with self._connection(conn) as connection:
            changed = connection.execute(
                """
                UPDATE turns SET state = 'completed', response_json = ?, cache_outcome = ?,
                    completed_at = ?, canonical_plan_json = ?
                WHERE id = ? AND state = 'pending'
                """,
                (
                    response_json,
                    cache_outcome,
                    _now(),
                    json.dumps(canonical_plan, sort_keys=True) if canonical_plan else None,
                    turn_id,
                ),
            ).rowcount
        return changed == 1

    def terminate_turn(
        self,
        turn_id: str,
        *,
        state: str,
        message: str,
        conn: sqlite3.Connection | None = None,
    ) -> bool:
        """Persist a retryable terminal failure or cancellation; never leave a gap."""
        self._ensure_ready()
        if state not in {"failed", "cancelled"}:
            raise ValueError("Terminal turn state must be failed or cancelled")
        with self._connection(conn) as connection:
            changed = connection.execute(
                """
                UPDATE turns SET state = ?, cache_outcome = ?, error_message = ?, completed_at = ?
                WHERE id = ? AND state = 'pending'
                """,
                (state, state, message, _now(), turn_id),
            ).rowcount
        return changed == 1

    def get_turns(
        self, conversation_id: str, conn: sqlite3.Connection | None = None
    ) -> list[dict[str, object]]:
        """Return a local transcript in append-only ordinal order."""
        self._ensure_ready()
        with self._connection(conn) as connection:
            rows = connection.execute(
                "SELECT * FROM turns WHERE conversation_id = ? ORDER BY ordinal",
                (conversation_id,),
            ).fetchall()
        return [dict(row) for row in rows]

    def get_turn(
        self, turn_id: str, conn: sqlite3.Connection | None = None
    ) -> dict[str, object] | None:
        """Return one local transcript turn for an explicit follow-up reference."""
        self._ensure_ready()
        with self._connection(conn) as connection:
            row = connection.execute("SELECT * FROM turns WHERE id = ?", (turn_id,)).fetchone()
        return dict(row) if row else None

    def get_conversation_turn(
        self,
        conversation_id: str,
        turn_id: str,
        conn: sqlite3.Connection | None = None,
    ) -> dict[str, object] | None:
        """Return a turn only when it belongs to the requested local conversation."""
        self._ensure_ready()
        with self._connection(conn) as connection:
            row = connection.execute(
                "SELECT * FROM turns WHERE id = ? AND conversation_id = ?",
                (turn_id, conversation_id),
            ).fetchone()
        return dict(row) if row else None

    def rename_conversation(self, conversation_id: str, title: str) -> bool:
        """Rename only the selected local conversation."""
        self._ensure_ready()
        with self._connection() as conn:
            changed = conn.execute(
                "UPDATE conversations SET title = ?, updated_at = ? WHERE id = ?",
                (title.strip(), _now(), conversation_id),
            ).rowcount
        return changed == 1

    def archive_conversation(self, conversation_id: str) -> bool:
        """Hide one local conversation while retaining its immutable turns."""
        self._ensure_ready()
        with self._connection() as conn:
            changed = conn.execute(
                "UPDATE conversations SET archived = 1, updated_at = ? WHERE id = ?",
                (_now(), conversation_id),
            ).rowcount
        return changed == 1

    def restore_conversation(self, conversation_id: str) -> bool:
        """Restore one local conversation while preserving turns and timestamps."""
        self._ensure_ready()
        with self._connection() as conn:
            changed = conn.execute(
                "UPDATE conversations SET archived = 0 WHERE id = ?",
                (conversation_id,),
            ).rowcount
        return changed == 1

    def delete_conversation(self, conversation_id: str) -> bool:
        """Delete local history only; never delete cache entries or health data."""
        self._ensure_ready()
        with self._connection() as conn:
            conn.execute("DELETE FROM turns WHERE conversation_id = ?", (conversation_id,))
            changed = conn.execute(
                "DELETE FROM conversations WHERE id = ?", (conversation_id,)
            ).rowcount
        return changed == 1

    def count_conversations(self) -> int:
        """Return the total number of stored local conversations."""
        self._ensure_ready()
        with self._connection() as conn:
            row = conn.execute("SELECT COUNT(*) FROM conversations").fetchone()
        return int(row[0])

    def delete_all_conversations(self) -> int:
        """Delete all local history; cache, views, and health data remain."""
        self._ensure_ready()
        with self._connection() as conn:
            conn.execute("DELETE FROM turns")
            deleted = conn.execute("DELETE FROM conversations").rowcount
        return deleted

    def cache_usage(self) -> dict[str, int]:
        """Return the local response-cache size in entries and bytes."""
        self._ensure_ready()
        with self._connection() as conn:
            row = conn.execute(
                "SELECT COUNT(*) AS entries, "
                "COALESCE(SUM(length(CAST(response_json AS BLOB))), 0) AS bytes "
                "FROM cache_entries"
            ).fetchone()
        return {"entries": int(row["entries"]), "bytes": int(row["bytes"])}

    def clear_cache(self) -> int:
        """Delete all local cached responses without touching history or health."""
        self._ensure_ready()
        with self._connection() as conn:
            deleted = conn.execute("DELETE FROM cache_entries").rowcount
        return deleted

    def saved_view_count(self) -> int:
        """Return the number of stored local saved dashboard views."""
        self._ensure_ready()
        with self._connection() as conn:
            row = conn.execute("SELECT COUNT(*) FROM saved_views").fetchone()
        return int(row[0])

    def deactivate_active_dataset(self) -> bool:
        """Persistently clear the active-dataset reference (health data already deleted)."""
        self._ensure_ready()
        with self._connection() as conn:
            changed = conn.execute("DELETE FROM app_state WHERE key = 'active_dataset_id'").rowcount
            conn.execute("DELETE FROM app_state WHERE key = 'export_root'")
        return changed == 1

    def get_export_root(self, conn: sqlite3.Connection | None = None) -> Path | None:
        """Return the export directory recorded for the active dataset, if any."""
        self._ensure_ready()
        with self._connection(conn) as connection:
            row = connection.execute(
                "SELECT value FROM app_state WHERE key = 'export_root'"
            ).fetchone()
        if row is None:
            return None
        value = str(row["value"]).strip()
        return Path(value) if value else None

    def create_saved_view(self, title: str, query: Mapping[str, object]) -> str:
        """Persist a validated dashboard scope locally for the active dataset."""
        self._ensure_ready()
        active = self.get_active()
        view_id, now = f"sv_{uuid.uuid4().hex}", _now()
        with self._connection() as conn:
            conn.execute(
                "INSERT INTO saved_views VALUES (?, ?, ?, ?, ?, ?)",
                (
                    view_id,
                    active.id if active else None,
                    title.strip() or "Saved view",
                    json.dumps(query, sort_keys=True),
                    now,
                    now,
                ),
            )
        return view_id

    def list_saved_views(self) -> list[dict[str, object]]:
        """List safe local saved-dashboard scopes by newest update."""
        self._ensure_ready()
        with self._connection() as conn:
            rows = conn.execute("SELECT * FROM saved_views ORDER BY updated_at DESC").fetchall()
        return [{**dict(row), "query": json.loads(str(row["query_json"]))} for row in rows]

    def get_cached_response(
        self, cache_key: str, dataset_version_id: str, conn: sqlite3.Connection | None = None
    ) -> str | None:
        """Read an exact dataset-scoped cached envelope and record its local hit."""
        entry = self.get_cached_entry(cache_key, dataset_version_id, conn=conn)
        return entry[0] if entry is not None else None

    def get_cached_entry(
        self,
        cache_key: str,
        dataset_version_id: str,
        conn: sqlite3.Connection | None = None,
    ) -> tuple[str, dict[str, object] | None] | None:
        """Read a cached envelope plus the canonical plan that produced it.

        Returns ``(response_json, canonical_plan)`` or None. The plan lets a
        cache hit skip the DuckDB profile scan without losing follow-up intent;
        rows written before v9 have no stored plan and return ``None`` for it.
        """
        self._ensure_ready()
        with self._connection(conn) as connection:
            row = connection.execute(
                "SELECT response_json, canonical_plan_json FROM cache_entries "
                "WHERE cache_key = ? AND dataset_version_id = ?",
                (cache_key, dataset_version_id),
            ).fetchone()
            if row is None:
                return None
            connection.execute(
                "UPDATE cache_entries SET accessed_at = ?, hit_count = hit_count + 1 "
                "WHERE cache_key = ?",
                (_now(), cache_key),
            )
        raw_plan = row["canonical_plan_json"]
        plan = json.loads(raw_plan) if raw_plan else None
        return str(row["response_json"]), plan

    def put_cached_response(
        self,
        cache_key: str,
        dataset_version_id: str,
        response_json: str,
        canonical_plan: Mapping[str, object] | None = None,
        conn: sqlite3.Connection | None = None,
    ) -> None:
        """Store a validated local envelope, replacing only the matching exact key.

        The entry is re-associated with the dataset that produced this response:
        when the same question is answered against a freshly re-imported dataset
        (a new ``ds_*`` id), the conflict update must also replace
        ``dataset_version_id`` — otherwise the row would stay tagged with the
        dead dataset id and the cache could never serve the new dataset again.
        """
        self._ensure_ready()
        now = _now()
        plan_json = json.dumps(canonical_plan, sort_keys=True) if canonical_plan else None
        with self._connection(conn) as connection:
            connection.execute(
                "INSERT INTO cache_entries "
                "(cache_key, dataset_version_id, response_json, created_at, accessed_at, "
                " hit_count, canonical_plan_json) "
                "VALUES (?, ?, ?, ?, ?, 0, ?) "
                "ON CONFLICT(cache_key) DO UPDATE SET "
                "dataset_version_id = excluded.dataset_version_id, "
                "response_json = excluded.response_json, "
                "accessed_at = excluded.accessed_at, "
                "canonical_plan_json = excluded.canonical_plan_json",
                (cache_key, dataset_version_id, response_json, now, now, plan_json),
            )
            while True:
                count, byte_count = connection.execute(
                    "SELECT COUNT(*), COALESCE(SUM(length(CAST(response_json AS BLOB))), 0) "
                    "FROM cache_entries"
                ).fetchone()
                if count <= CACHE_MAX_ENTRIES and byte_count <= CACHE_MAX_BYTES:
                    break
                expired = connection.execute(
                    "SELECT cache_key FROM cache_entries "
                    "ORDER BY accessed_at ASC, created_at ASC, cache_key ASC LIMIT 1"
                ).fetchone()
                if expired is None:
                    break
                connection.execute("DELETE FROM cache_entries WHERE cache_key = ?", (expired[0],))

    # ------------------------------------------------------------------
    # Provider config (GH-42): persisted runtime provider selection
    # ------------------------------------------------------------------

    def _read_raw_provider_config(self, conn: sqlite3.Connection) -> dict[str, object]:
        row = conn.execute("SELECT value FROM app_state WHERE key = 'provider_config'").fetchone()
        if row is None:
            return {}
        try:
            loaded = json.loads(str(row["value"]))
        except (ValueError, RecursionError):
            loaded = None
        # An unreadable selection is different from a first run. A blank
        # hosted address requires explicit repair before any hosted request.
        return loaded if isinstance(loaded, dict) else {"groq_base_url": ""}

    def get_provider_config(self, conn: sqlite3.Connection | None = None) -> dict[str, str]:
        """Return the persisted provider config merged over env defaults.

        The persisted JSON (key ``provider_config`` in ``app_state``) overrides
        only the keys the user saved; everything else falls back to
        ``_provider_defaults``. The returned dict always contains
        ``provider, mode, model, base_url, groq_model, groq_base_url,
        litert_model, litert_base_url``.
        """
        self._ensure_ready()
        with self._connection(conn) as connection:
            stored = self._read_raw_provider_config(connection)
        return _merge_provider_config(stored, _provider_defaults())

    def set_provider_config(
        self,
        updates: Mapping[str, object],
        conn: sqlite3.Connection | None = None,
    ) -> dict[str, str]:
        """Persist a provider config update and return the merged result.

        Only ``provider, mode, model, base_url, groq_model, groq_base_url,
        litert_model, litert_base_url`` are accepted; unknown keys are ignored.
        Empty strings clear the override so the env default returns.
        """
        # Normalise incoming values, validating groq_base_url even when inactive.
        cleaned: dict[str, str] = {}
        for key in _PROVIDER_CONFIG_KEYS:
            if key not in updates or key == "base_url":
                continue
            value = updates[key]
            if key == "groq_base_url":
                if value is not None:
                    cleaned[key] = _validated_hosted_update(value)
                continue
            if isinstance(value, str):
                cleaned[key] = value.strip()
        if "provider" in cleaned and cleaned["provider"] not in _PROVIDER_TYPES:
            raise ValueError(f"Unknown provider: {cleaned['provider']}")
        if "mode" in cleaned and cleaned["mode"] not in _PROVIDER_MODES:
            raise ValueError(f"Unknown provider mode: {cleaned['mode']}")

        current = self.get_provider_config(conn=conn)
        target_provider = cleaned.get("provider", current["provider"])
        provider_changed = target_provider != current["provider"]
        if "base_url" in updates and updates["base_url"] is not None:
            raw_base_url = updates["base_url"]
            if target_provider == "groq":
                cleaned["base_url"] = _validated_hosted_update(raw_base_url)
            elif isinstance(raw_base_url, str):
                cleaned["base_url"] = raw_base_url.strip()

        self._ensure_ready()
        with self._connection(conn) as connection:
            raw = self._read_raw_provider_config(connection)
            defaults = _provider_defaults()
            raw_cleaned: dict[str, str] = {
                str(key): value
                for key, value in raw.items()
                if key in _PROVIDER_CONFIG_KEYS and isinstance(value, str)
            }
            # Scrub invalid/non-string legacy hosted URLs and preserve an active-only
            # legacy hosted target in groq_base_url before switching away from groq.
            has_hosted_override = current["provider"] == "groq" and "base_url" in raw
            if "groq_base_url" in raw or (has_hosted_override and target_provider == "local"):
                raw_cleaned["groq_base_url"] = current["groq_base_url"]
            if has_hosted_override:
                raw_cleaned["base_url"] = current["base_url"]

            for key, value in cleaned.items():
                if value == "":
                    raw_cleaned.pop(key, None)
                else:
                    raw_cleaned[key] = value

            if "provider" in cleaned and "model" not in cleaned:
                raw_cleaned.pop("model", None)
            if "base_url" not in cleaned and (
                (target_provider == "local" and "provider" in cleaned)
                or (target_provider == "groq" and (provider_changed or "groq_base_url" in cleaned))
            ):
                raw_cleaned.pop("base_url", None)

            next_config = _merge_provider_config(raw_cleaned, defaults)
            if target_provider == "groq" and not next_config["base_url"]:
                raise ValueError(HOSTED_URL_ERROR)

            if "provider" in cleaned and cleaned.get("model") != "":
                raw_cleaned["model"] = next_config["model"]
            base_cleared = cleaned.get("base_url") == "" or (
                target_provider == "groq"
                and "base_url" not in cleaned
                and cleaned.get("groq_base_url") == ""
            )
            if not base_cleared and (
                "provider" in cleaned or (target_provider == "groq" and "groq_base_url" in cleaned)
            ):
                raw_cleaned["base_url"] = next_config["base_url"]

            connection.execute(
                "INSERT INTO app_state(key, value) VALUES ('provider_config', ?) "
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                (json.dumps(raw_cleaned, sort_keys=True),),
            )
        return self.get_provider_config(conn=conn)

    @staticmethod
    def _dataset_from_row(row: sqlite3.Row) -> DatasetVersion:
        return DatasetVersion(
            id=row["id"],
            content_hash_prefix=row["content_hash_prefix"],
            source_size_bytes=row["source_size_bytes"],
            parser_version=row["parser_version"],
            schema_version=row["schema_version"],
            worker_count=row["worker_count"],
            coverage_start=row["coverage_start"],
            coverage_end=row["coverage_end"],
            counts=json.loads(row["counts_json"]),
            warnings=tuple(json.loads(row["warnings_json"])),
            imported_at=row["imported_at"],
            activated_at=row["activated_at"],
            status=row["status"],
        )
