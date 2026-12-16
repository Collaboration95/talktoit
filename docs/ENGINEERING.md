# tti — Engineering Standards & Developer Experience

> This document specifies the tooling, quality gates, and conventions that govern the tti
> codebase. It covers the Python backend, the TypeScript frontend, the Makefile entrypoints,
> the version gate, and the local-first storage layout. It is kept in sync with the running
> tree; when a code change lands (new module, new target, new gate), update this file in the
> same change.

New to the repository? Start with [CONTRIBUTING.md](../CONTRIBUTING.md) for the synthetic quickstart and everyday checks, or jump to [First-Time Setup](#10-first-time-setup).

---

## 1. Repository Layout

```
tti/
├── backend/                 # FastAPI app + ingestion pipeline + LLM tooling (Python 3.12, uv)
│   ├── app/
│   │   ├── main.py          # create_app factory; APP_VERSION; router mounts; /health
│   │   ├── api/             # chat, conversations, dashboard, diagnostics, settings,
│   │   │                    #   saved_views, status — thin handlers, logic lives elsewhere
│   │   ├── analytics/       # metric registry + execution engine (metric_catalog, registry)
│   │   ├── ingest/          # XML → DuckDB: run | coordinator | bytescan | parser |
│   │   │                    #   reconcile | gpx | compatibility (V2 default, --legacy)
│   │   ├── llm/             # orchestrator, tools, local_planner, client, provider_gateway,
│   │   │                    #   provider_projection, cache_keys, semantic_candidates,
│   │   │                    #   followups, prompt_format
│   │   ├── db/              # connection, schema, migrate, queries, aggregations, data_profile
│   │   ├── state/           # AppStateRepository (WAL-back SQLite) + diagnostics store
│   │   ├── bench/           # deterministic benchmark runner (asserts documented thresholds)
│   │   ├── models/          # Pydantic request/response/template contracts
│   │   └── cli/             # headless chat, diagnostics inspector, status
│   ├── tests/
│   │   ├── unit/            # pure-logic tests (fast, no DB & no network)
│   │   ├── integration/     # real DuckDB (in-memory or tmp files), ASGI endpoints, app state
│   │   ├── bench/           # @pytest.mark.benchmark — NOT run by default (see §2.4)
│   │   └── fixtures/        # synthetic export, GPX, corpus manifest
│   ├── pyproject.toml       # uv-managed; deps, ruff, pyright, pytest + coverage config
│   └── pyrightconfig.json   # Pyright type checker config (strict minus relaxed rules)
├── frontend/                # React 19 + TypeScript + Vite (Node 20)
│   ├── src/
│   │   ├── components/      # chat-view, dashboard-view, settings-view, diagnostics-view…
│   │   ├── templates/       # one renderer per template_id (workout-card, ranked-list, …)
│   │   ├── charts/          # interactive trends, ranked bars, activity rings and route profiles
│   │   ├── api/             # typed fetch clients for backend endpoints
│   │   ├── lib/             # format helpers, use-backend-health, dashboard-query
│   │   ├── types/           # shared TypeScript interfaces incl. template payloads
│   │   ├── index.css        # Tailwind entrypoint (@tailwind directives)
│   │   └── vite-env.d.ts    # /// <reference types="vite/client" />
│   ├── tests/               # Vitest + Testing Library + MSW (setup file in tests/setup.ts)
│   ├── tsconfig.json        # strict; baseUrl "@/..." alias
│   ├── tsconfig.check.json  # adds tests and Vitest globals to the strict config
│   ├── vite.config.ts       # Vite + Vitest config (jsdom env)
│   ├── tailwind.config.ts   # Tailwind v3 source scanning
│   ├── postcss.config.js    # tailwindcss + autoprefixer
│   ├── .oxlintrc.json
│   ├── .prettierrc
│   └── package.json
├── .nvmrc                   # Node 20 for root commands and frontend
├── scripts/
│   ├── doctor.sh            # read-only toolchain and dependency preflight (doctor/install/check-local/demo)
│   ├── check-local.mjs      # scoped static checks for uncommitted edits
│   ├── pyright.sh           # offline launcher for the locked backend Pyright
│   ├── dev.mjs              # supervises both development servers
│   ├── demo.py              # synthetic demo with isolated storage
│   ├── check-versions.sh    # version-consistency gate (backend, frontend, runtime)
│   ├── browser-acceptance/  # pinned synthetic real-browser/import/restart harness
│   └── groq_smoke.sh        # quick end-to-end LLM smoke against the CLI
├── experiments/             # one-off explorations; not production code
│   └── chart-comparison/    # chart-library evaluation gallery (DONE)
├── docs/
│   ├── ENGINEERING.md       # This file
│   ├── SPEC.md              # durable API + template payload contract (see §11)
│   ├── HEALTH_DATA_UI_STYLEGUIDE.md
│   ├── LLM_CLI_AND_TOOL_RESILIENCE_PLAN.md
│   └── planning/            # design notes
├── .github/
│   └── workflows/
│       ├── ci.yml           # lint/typecheck/test/build, version sync, browser & macOS checks
│       └── audit.yml        # weekly dependency CVE audit
├── .vscode/
│   ├── settings.json        # workspace editor settings
│   └── extensions.json      # recommended extensions
├── Makefile                 # root-level developer commands
├── CHANGELOG.md             # Keep a Changelog; versioned with check-versions
├── .editorconfig
├── .gitignore
├── .pre-commit-config.yaml
├── .env.example             # Optional model defaults and shell configuration examples
├── CONTRIBUTING.md          # contributor quickstart, code map and check scopes
├── README.md
└── LICENSE                  # MIT
```

**Rules:**
- `backend/` and `frontend/` are peers — no symlinks or cross-directory imports.
- `experiments/` is exempt from all quality gates. It is throwaway code.
- `personal-assets/` is gitignored unconditionally — it contains real health data. Health
  data never enters the repo: ingested DBs, GPX/ECG, and app-state files live under
  `backend/data/` (gitignored).

---

## 2. Python Backend Tooling

### 2.1 Runtime & Package Manager

| Tool | Choice | Reason |
|---|---|---|
| Python version | **3.12+** | `match` statements, `tomllib` built-in, best typing support, uv default |
| Package manager | **uv** | fast resolves, lock-style sync, single binary |
| Virtual env | managed by uv | `uv sync --directory backend --dev --locked` creates `.venv`, with no manual activation needed |

`pyproject.toml` is the single config file for deps, tool settings, and metadata.
No `setup.py`, no `requirements.txt`, no `setup.cfg`. The app version lives here AND in
`frontend/package.json` AND `app/main.py::APP_VERSION` — all three must agree, enforced by
`scripts/check-versions.sh` (§2.6, §7).

**Resolved versions live in `backend/uv.lock`, not in `pyproject.toml`.** The manifest states
floors (`ruff>=0.11.0`, `pyright>=1.1.400`, …); the lockfile is what `uv sync` and CI actually
install, so it is the source of truth when documenting or reviewing versions.

| Tool | Floor in `pyproject.toml` | Resolved in `uv.lock` |
|---|---|---|
| Ruff | `>=0.11.0` | 0.15.20 |
| Pyright | `>=1.1.400` | 1.1.410 |
| pytest | `>=8.3.0` | 9.1.1 |
| pytest-cov | `>=6.0.0` | 7.1.0 |
| coverage | `>=7.6.0` | 7.14.3 |
| pip-audit | `>=2.7.0` | 2.10.1 |

Interpreter note: `requires-python = ">=3.12"` and Pyright target `pythonVersion: "3.12"`
are the compatibility floor. uv installs the newest allowed interpreter, so a local `.venv`
may run 3.13 while the type checker still validates 3.12 compatibility. Nothing in the tree
relies on 3.13-only syntax — keep it that way so the two stay interchangeable.

### 2.2 Linting & Formatting

**Tool: [Ruff](https://docs.astral.sh/ruff/)** — replaces flake8 + isort + black + bandit in one
binary (pydocstyle via the `D` rules).

Version comes from `uv.lock` (currently **0.15.20**, floor `>=0.11.0` in `pyproject.toml`).
The pre-commit hook pins the same version in `.pre-commit-config.yaml`; keep both pins
aligned when updating Ruff (§6).

```toml
# backend/pyproject.toml
[tool.ruff]
target-version = "py312"
line-length = 100

[tool.ruff.lint]
select = ["E", "W", "F", "I", "B", "C4", "UP", "S", "ANN", "D", "RUF"]
ignore = [
  "D100",   # missing docstring in public module
  "D104",   # missing docstring in public package
]

[tool.ruff.lint.per-file-ignores]
# Test code: no type/annotation/docstring/assert enforcement.
"tests/**" = ["ANN", "D", "S101"]
# Explicit GPX parser settings disable entity resolution and network access.
"app/ingest/gpx.py" = ["S320"]

[tool.ruff.lint.pydocstyle]
convention = "google"

[tool.ruff.format]
quote-style = "double"
indent-style = "space"
```

**No Pylint.** Ruff covers its most useful rules with lower noise.

### 2.3 Type Checking

**Tool: [Pyright](https://github.com/microsoft/pyright)** — **strict mode, with five rules
relaxed** (see note below).

Version comes from `uv.lock` (currently **1.1.410**, floor `>=1.1.400`). Pyright is the
decided choice over mypy (§9).

```json
// backend/pyrightconfig.json
{
  "include": ["app"],
  "exclude": ["tests"],
  "venvPath": ".",
  "venv": ".venv",
  "pythonVersion": "3.12",
  "typeCheckingMode": "strict",
  "reportMissingImports": true,
  "reportMissingTypeStubs": false,
  "reportUnknownMemberType": false,
  "reportUnknownVariableType": false,
  "reportUnknownArgumentType": false,
  "reportUnusedFunction": false,
  "reportInvalidTypeForm": false
}
```

The relaxed strict-mode rules are:
- `reportUnknown*Type/ArgumentType` — DuckDB/lxml ship incomplete stubs, so unknown-type
  rules are noisy on third-party objects.
- `reportUnusedFunction` — test fixtures and FastAPI route dependencies are consumed by
  pytest/FastAPI injection, not by direct calls.
- `reportInvalidTypeForm` — some dynamic patterns (e.g. `dict.setdefault`, `MagicMock`)
  are spurious.

Revisit and re-enable gradually as stubs improve. Tracked in §9.

Run `make typecheck-backend` after installation. It, `make typecheck-tests`,
`make check-local`, `make check-scripts`, the pre-commit hook and CI all call
`scripts/pyright.sh`.
The script runs the Pyright bundled in the locked `pyright` wheel, using Node from
your `PATH`, and makes no version requests. On its own, the wheel's launcher asks
PyPI for its latest release on every run. `UV_OFFLINE` and `npm_config_offline`
do not stop that request, and neither does setting `PYRIGHT_PYTHON_FORCE_VERSION`
to the locked version. The script sets `PYRIGHT_PYTHON_IGNORE_WARNINGS=1` and ignores
other `PYRIGHT_PYTHON_*` overrides, which would fetch another Pyright with npm,
Pylance metadata from GitHub, or Node via nodeenv. Diagnostic rules and Pyright's
exit status are unchanged. For a one-off run, use `../scripts/pyright.sh` from
`backend/` instead of `uv run pyright`.

Network is needed only for setup: Node 20.19+ (20.x) and `make install`, which downloads the
locked packages. As before, `make typecheck-backend` lets `uv run` check
`backend/.venv` against `uv.lock`; that needs no network while the environment is in
sync, and `UV_OFFLINE=1` limits any repair to uv's cache. Without Node on `PATH`, the
script stops and says so instead of downloading Node.
`backend/tests/integration/test_pyright_launcher.py` runs the installed launcher with
every connection and child process refused, except the bundled Pyright launch, which
it fakes.

#### Optional test type checking

The default `backend/pyrightconfig.json` gate checks `app/` only and excludes
`tests/`. Passing a test path to the default config from `backend/` can still
report zero errors while checking zero files. Use `backend/pyrightconfig.tests.json`
with `--stats` and read the `Found N source files` count to verify that Pyright
analyzed the target files.

From the repository root, `make typecheck-tests` checks every file under
`backend/tests/` with that config (`standard` mode, versus `strict` for `app/`)
and `--stats`. It uses the preinstalled dependencies in `backend/.venv` without
`uv sync`. No other Make target, the pre-commit hook or CI runs it.

From `backend/`, check a single test file with the local config path.

```bash
../scripts/pyright.sh -p pyrightconfig.tests.json --stats tests/unit/test_aggregations.py
```

From the repository root, pass paths relative to the root instead.

```bash
bash scripts/pyright.sh -p backend/pyrightconfig.tests.json --stats backend/tests/unit/test_aggregations.py
```

Pass plain file paths without pytest `::` node selectors, or omit paths to check
every file under `tests/`. The opt-in `standard` mode catches typed misuse against
`app/`, though untyped fixtures and mocks may still escape checking.

### 2.4 Testing

**Tool: pytest** with `pytest-asyncio` (async tests), `pytest-cov` (coverage),
`pytest-xdist` (`-n auto`), and `httpx` (ASGI transport client).

```toml
# backend/pyproject.toml
[tool.pytest.ini_options]
asyncio_mode = "auto"
testpaths = ["tests"]
addopts = "--cov=app --cov-report=term-missing --cov-report=xml --cov-report=html --cov-fail-under=80 -n auto -m \"not benchmark\""
markers = [
  "ingest_contract: canonical ingest compatibility and typed-schema release gate",
  "benchmark: deterministic performance-policy checks; excluded from the default run",
]
```

Backend pytest workers discard inherited app, provider and import options
before collecting tests. Each test gets temporary database paths, with
LiteRT autostart and automatic shutdown disabled. The test process skips
project environment files and blocks outbound socket connections. Tests
that exercise lifecycle behavior explicitly enable the relevant stub.
Child processes inherit the temporary paths. When starting a separate
service, give it its own generated data and isolated configuration.

`make verify-headless` exercises the diagnostics API and CLI tests against
temporary stores. Use `make diagnostics` to inspect the configured local store.

**Coverage gates (all enforced in CI and `make check-full`):**
- Overall: **80%** — `--cov-fail-under=80` fails any `uv run --directory backend pytest`.
- `app/ingest/`: **90%** — `coverage report --include="app/ingest/*" --fail-under=90`.
- `app/llm/`: **70%** — `coverage report --include="app/llm/*" --fail-under=70`.

`[tool.coverage.run] omit = ["app/ingest/run.py"]` — CLI entry points are exercised via
`make ingest`, not unit tests.

**Benchmark separation:** benchmark/long-running policy tests live in `backend/tests/bench/`
(and any test marked `@pytest.mark.benchmark`, e.g. worker-policy long runs) and are
**excluded from the default pytest run and CI** by the `-m "not benchmark"` addopt. Run
them explicitly with `make test-bench` (= `pytest -m benchmark --no-cov`) or `make bench`
(＝ `pytest tests/bench -m benchmark --no-cov -q`). Benchmarks run against synthetic data
only, record privacy-safe `benchmark` diagnostics events, and assert documented thresholds.

`make bench-synthetic` is the separate, slow generated-only baseline runner. It builds a
Node 20 production manifest, then reports small/representative fixed-seed cases using
median/nearest-rank p95, full official CLI import wall time and sampled process-tree RSS.
It is never part of the default tests or tiny `make bench` policy suite. Run only after
other agents stop CPU-heavy work. See [the measurement protocol](decisions/performance-baseline.md)
for sampling options, privacy boundaries, HTTP/browser limitations and pending decisions.

**Test split:**
- `tests/unit/` — pure logic only; no DuckDB, no filesystem, no network. Fast.
- `tests/integration/` — real DuckDB (in-memory DB seeded from `tests/fixtures/sample.xml`
  or a tmp dir via `TTI_DB_PATH`/`TTI_APP_STATE_PATH`), real ASGI app, real app-state store.
  Never mock the database.
- `tests/bench/` — deterministic performance-policy jobs, `-m benchmark` only.
- `tests/fixtures/` — synthetic, committed, small: sample export, GPX route, corpus manifest.
  `personal-assets/` data is never used in tests.

An in-memory DuckDB connection does not isolate imports. Import records, staging,
dataset generations and default shards live beside `TTI_DB_PATH` (in `<name>.datasets/`),
and app state lives at `TTI_APP_STATE_PATH`; both default to `backend/data/`. The conftest
sets both for every test, so try app code from a test rather than a standalone script.
Run selected test files or node IDs with
`make test-backend-focused TESTS="tests/unit/test_api_contracts.py"`: one worker, no
coverage gate or files, and no `uv` sync. A standalone script must set both variables
to a fresh absolute directory.

### 2.5 Security Scanning

Ruff's `S` (bandit) rules catch the main classes of Python security issues at lint time.
For dependency CVEs: **`pip-audit`** — run weekly by `.github/workflows/audit.yml` and
manually via `uv run --directory backend pip-audit` (from `backend/` so it audits the
backend project's resolved dependencies).

### 2.6 Version Gate & Changelog

- `scripts/check-versions.sh` fails when the version in `backend/pyproject.toml`
  (`version = "…"`), OR `frontend/package.json` (`"version"`), OR
  `backend/app/main.py::APP_VERSION` disagree.
- Gated in CI (`version-consistency` job), in `make check`, in `make check-full`, and in
  `make dist` (which also builds the frontend).
- User-facing changes are logged in `CHANGELOG.md` (Keep a Changelog format), grouped under
  the same synced version.

### 2.7 Local-First Storage

Everything user-owned stays local under `backend/data/` (gitignored); the repo never ships
health data.

- **DuckDB** — `backend/data/health.duckdb` (override via `TTI_DB_PATH`): raw Apple Health
  rows + derived aggregates. SQL is the engine of record: queries push ordering/limits and
  aggregation into SQL rather than into Python. Example: `get_top_workouts` ranks with
  `ORDER BY {metric} DESC NULLS LAST, start_date DESC, id DESC LIMIT ?` in a single query
  (metric column comes from a closed Literal whitelist — never interpolated input).
- **Durable activation** — new imports publish immutable DB/manifest generations under
  `<configured-db-path>.datasets/`; a versioned atomic `active.json` pointer is the activation
  authority. Import and startup recovery share a mandatory POSIX writer lock. Recovery
  validates the committed generation before providers/health migrations and repairs the
  SQLite manifest/root projection. `resolve_db_path()` identifies the configured namespace;
  `resolve_effective_db_path()` follows the pointer. Published DBs open read-only. See
  `docs/decisions/dataset-lifecycle.md` for the wire format, crash boundaries, legacy adoption,
  leases, tombstone deletion, and owned import recovery.
- **Request snapshots** — use `dataset_snapshot()` for a leased connection, immutable
  manifest and export root. Readers take a stable cross-process shared generation lock and
  reread the pointer before opening DuckDB. HTTP, CLI, dashboard caches, routes and status
  use that tuple; they do not borrow identity from SQLite. Explicit external CLI sources
  remain unassociated. No active pointer yields an empty in-memory schema and no identity;
  dashboard resources are empty, Settings metrics unavailable, and chat offers import
  guidance without model execution. Never create a configured health file for onboarding.
  Connection-consuming offloads use `app.db.async_worker` to shield and drain work
  before propagating cancellation. Dashboard HTTP registration applies the same rule;
  snapshot teardown waits for actual worker exit, even after repeated cancellation.
- **Deletion and retirement** — deletion uses the same writer lock as import, commits an
  inactive pointer, clears the projection, then waits a bounded time for exclusive generation
  leases. Busy/unremovable data stays inactive and returns a safe retryable 409. Recovery
  retries cleanup without resurrecting it. Retain the newest rollback pointer; retire older
  copies only after leases drain. Unknown entries and changed contents are preserved.
  Versioned `retirement.json` records proven former rollback pointers and directory
  identities before their reference is replaced. Publication, recovery and snapshot
  release retry this queue; an unreferenced directory name alone grants no cleanup authority.
  Cleanup validates recorded identity after the exclusive lease, then uses the shared
  `app.state.cleanup_claims` format-2 protocol: persist original authority, atomically
  capture on the same filesystem, validate the captured object, persist validation,
  then dispose only within the held private namespace. A parent descriptor alone
  does not prove child-file identity. Public source names are never unlinked after
  validation. Replacements and mismatched claims retain durable proof for manual
  recovery. Empty allocation/claim directories, completion records and stable locks
  remain. Older deletion intents cannot gain missing authority through journal,
  retirement-queue or claim recovery. This protocol trusts private claim contents
  and targets local POSIX filesystems; see `ownership-claim-response.md` for limits.
- **Owned import recovery** — after lifecycle recovery returns with no locks held, startup
  runs `recover_import_jobs(repository)` on a worker thread before providers/migrations.
  See `docs/decisions/import-artifact-ownership.md` for ownership/liveness and durable jobs.
- **SQLite app-state** — `backend/data/app_state.sqlite` (override via `TTI_APP_STATE_PATH`):
  dataset manifests, conversations/turns, saved views, and the validated chat cache. Opened
  with `PRAGMA journal_mode = WAL`, `synchronous = NORMAL`, and a bounded
  `busy_timeout` (5 s) so the dashboard threadpool and chat can share the file concurrently.
- **Dataset identity = cache invalidation** — every import/activation mints a new
  `ds_*` id in `dataset_versions`; chat cache entries are scoped by `(cache_key,
  dataset_version_id)` so a re-ingested export (changed file, changed coverage dates)
  automatically misses and refetches fresh answers. `cache_mode="fresh"` forces the same
  refetch on demand. Semantic reuse and selected follow-ups require the current
  `SNAPSHOT_CONTRACT` and `PLANNER_CONTRACT` markers from `backend/app/llm/cache_keys.py`,
  and replaying an answer also requires matching `CACHE_KEY_VERSION` and the provider
  settings fingerprint. Each HTTP request uses the same
  settings snapshot for provider permissions and cache keys. A follow-up can still
  use a validated plan after changing providers, and older transcripts remain readable.
  Synthetic dependency overrides must bind their tuple explicitly
  with `bind_dataset_snapshot`; unbound connections never borrow a dataset identity.
- **Diagnostics store** — privacy-safe performance/event telemetry in the same SQLite file:
  allowlisted metadata per category (no question text, health values, paths, or SQL), a
  retention cap (`max_events`, default 5000, oldest evicted), and summaries computed in SQL
  (`GROUP BY` + a column-pruned ordered scan) instead of loading every JSON payload. Clearable
  independently of cache/history/health data.
- `backend/app/state/app_state.py::APP_STATE_SCHEMA_VERSION` is the single source of truth
  for the SQLite schema version; startup migrations are idempotent and unit-tested.

### 2.8 Apple Health archives

The browser and CLI use the same ZIP reader and staged XML pipeline. The reader
accepts one `export.xml` at the top level or inside a single folder. It streams the
selected member into an owned temporary file. Filenames from the archive never
become destination paths. Only a referenced file in the matching `workout-routes`
folder can supply samples, and only when the user explicitly includes routes.

The default limit is 2 GiB each for the uploaded body, the ZIP and the expanded
XML. Set `TTI_IMPORT_MAX_BYTES` in the process environment before launching the
service or CLI to change it. The central directory is limited to 50,000 members
and 16 MiB. GPX reading allows 16 MiB per member and 512 MiB total. Unusable or
oversized route files leave the workout available without its track.

ZIP generations carry an `archive_routes` table even with GPS turned off.
Workout detail reads that table under the existing dataset lease. It never
resolves ZIP references against files on disk. Plain XML generations keep their
existing companion-file lookup rooted beside the imported XML. An XML file
uploaded alone has no corresponding GPX files. Recovery cleans up owned
temporary files after the worker exits, including on the next start after a
hard interruption. The user's original export is outside this cleanup.

All import modes (default V2, `--legacy`, and `TTI_INGEST_FALLBACK_LEGACY=1`)
require an un-namespaced `HealthData` root, un-namespaced top-level `Record`,
`Workout` or `ActivitySummary` rows, and at least one supported health row
before activating a dataset. Legitimately sparse exports (such as record-,
workout-, or activity-summary-only files) and namespaced extension elements
continue to import, while empty, namespaced-row, or malformed exports fail
with fixed messages before replacing an active dataset.

Only bare `Record`, `Workout`, and `ActivitySummary` elements placed directly
under `HealthData` are imported and counted. Whole `Correlation` elements
(including their metadata and nested member rows) are skipped rather than
imported. If a nonstandard export places health rows only inside `Correlation`
containers or other wrappers with no direct top-level rows, the importer treats
it as having no supported rows and leaves any active dataset unchanged; move
those rows directly under `HealthData` before importing. Identical direct
top-level rows are retained as written, with no deduplication.

On new imports, unreadable, negative, non-finite, or out-of-range
`ActivitySummary` ring measurements and goals (including stand-hour values
outside 32-bit integer range) are stored as `NULL` in that field only while
explicit `0` stays `0`, missing optional goals stay `NULL`, and valid peer
fields on the same row are preserved. This applies to new imports only and
cannot recover unparseable values previously stored as zero in earlier
databases.

---

## 3. TypeScript Frontend Tooling

### 3.1 Runtime & Package Manager

| Tool | Choice |
|---|---|
| Node version | **20.19+ within Node 20** — the locked oxlint requires 20.19 or newer |
| Package manager | **npm** (lock file committed) |
| Build tool | **Vite 6.x** |
| Framework | **React 19** + TypeScript (TS ~5.8) |

As on the backend, `package.json` declares caret ranges and `frontend/package-lock.json`
holds the resolved versions — the lockfile is the source of truth for reviews:

| Tool | Range in `package.json` | Resolved in `package-lock.json` |
|---|---|---|
| TypeScript | `~5.8.0` | 5.8.3 |
| Vite | `^6.4.5` | 6.4.5 |
| Vitest / coverage-v8 | `4.1.12` (both) | 4.1.12 |
| oxlint | `^1.8.0` | 1.71.0 |
| Prettier | `^3.5.0` | 3.8.4 |

**`allowScripts`:** `frontend/package.json` whitelists the three packages whose postinstall
scripts are required — **esbuild**, **fsevents**, **msw** — pinned to exact versions so
`npm ci` runs without prompts and documents which packages may run install-scripts.

#### `frontend/package.json` scripts (canonical command names)

All Makefile / CI / pre-commit entrypoints call these via
`npm --prefix frontend run <script>` — never `npm --prefix frontend exec …`
(`exec` does not `cd` into the prefix and would resolve the wrong `tsconfig`/`src`).

```jsonc
// frontend/package.json
{
  "engines": { "node": "^20.19.0" },
  "scripts": {
    "dev": "vite",
    "build": "tsc -b && vite build",
    "typecheck": "tsc -b tsconfig.json tsconfig.check.json",
    "lint": "oxlint src tests vite.config.ts tailwind.config.ts postcss.config.js",
    "format": "prettier --write \"{src,tests}/**/*.{ts,tsx,css}\" \"*.config.{ts,js}\"",
    "format:check": "prettier --check \"{src,tests}/**/*.{ts,tsx,css}\" \"*.config.{ts,js}\"",
    "test": "vitest",
    "test:run": "vitest run",
    "test:coverage": "vitest run --coverage"
  }
}
```

devDependencies the frontend tooling assumes (declare them explicitly, `jsdom` especially):
vite, @vitejs/plugin-react, typescript, oxlint, prettier, tailwindcss@^3, postcss,
autoprefixer, vitest, @vitest/coverage-v8, jsdom, @testing-library/react,
@testing-library/user-event, @testing-library/jest-dom, msw.

### 3.2 TypeScript Config — Strict Mode

```jsonc
// frontend/tsconfig.json
{
  "compilerOptions": {
    "target": "ES2023",
    "lib": ["ES2023", "DOM", "DOM.Iterable"],
    "module": "ESNext",
    "moduleResolution": "bundler",
    "jsx": "react-jsx",
    "types": ["vite/client"],
    "noEmit": true,
    "allowImportingTsExtensions": true,
    "resolveJsonModule": true,
    "verbatimModuleSyntax": true,
    "baseUrl": ".",
    "paths": { "@/*": ["./src/*"] },
    "strict": true,
    "noUnusedLocals": true,
    "noUnusedParameters": true,
    "noImplicitReturns": true,
    "noFallthroughCasesInSwitch": true,
    "exactOptionalPropertyTypes": true,
    "noUncheckedIndexedAccess": true,
    "noPropertyAccessFromIndexSignature": true,
    "skipLibCheck": true,
    "forceConsistentCasingInFileNames": true
  },
  "include": ["src"]
}
```

`make typecheck-frontend` checks two projects. The first checks application code with only
Vite globals. The second, `tsconfig.check.json`, checks Vitest tests, Vite and Tailwind
configuration and includes the Vitest globals. The config uses Node 20 type declarations.
This catches stale API fixtures without making test helpers visible to production code.
Both inherit `noEmit`. TypeScript caches incremental checks in ignored `*.tsbuildinfo` files.
The production build still uses only the application project.

**`noUncheckedIndexedAccess`:** every array index access returns `T | undefined` — health
data has gaps and empty series, so explicit null checks are worth the friction.
**`exactOptionalPropertyTypes`:** `{ x?: string }` means the property is *absent*, never
`x: string | undefined` — this matters for template payloads (see §11).

### 3.3 Linting & Formatting

**Lint: [oxlint](https://oxc.rs/docs/guide/usage/linter)** — Rust-based. **Limitations:
oxlint is not type-aware by default**, so we deliberately exclude type-aware rules such as
`typescript/no-floating-promises` (a rule that silently no-ops is worse than none).

```jsonc
// frontend/.oxlintrc.json
{
  "$schema": "./node_modules/oxlint/configuration_schema.json",
  "plugins": ["react", "typescript", "unicorn"],
  "rules": {
    "react/rules-of-hooks": "error",
    "react/only-export-components": ["warn", { "allowConstantExport": true }],
    "react/self-closing-comp": "warn",
    "typescript/no-explicit-any": "warn",
    "typescript/consistent-type-imports": "error",
    "unicorn/filename-case": ["error", { "case": "kebabCase" }],
    "no-console": "warn"
  },
  "env": { "browser": true, "es2023": true }
}
```

**Format: [Prettier](https://prettier.io/)** — separate concern from linting.

```json
// frontend/.prettierrc
{
  "semi": false,
  "singleQuote": true,
  "trailingComma": "all",
  "printWidth": 100,
  "tabWidth": 2
}
```

### 3.4 Testing

**Tool: [Vitest](https://vitest.dev/)**, jsdom environment for all test files. MSW
(Mock Service Worker) intercepts real `fetch` calls at the network level, so tests run
against the real API-client code.

```ts
// frontend/vite.config.ts
export default defineConfig({
  plugins: [react()],
  resolve: { alias: { '@': resolve(__dirname, './src') } },
  test: {
    globals: true,
    environment: 'jsdom',
    setupFiles: ['./tests/setup.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
      thresholds: { statements: 80, lines: 80, functions: 80, branches: 70 },
      include: ['src/**/*.{ts,tsx}'],
      exclude: ['tests/**', 'src/main.tsx', '**/*.d.ts'],
    },
  },
})
```

**jsdom AbortSignal caveat — why the components guard it:** vitest runs jsdom, which brings
its own `AbortController`/`AbortSignal` classes. Node's fetch (undici) rejects everything
*not* an instance of *its* `AbortSignal` — `TypeError: RequestInit: Expected signal … to be
an instance of AbortSignal` — even when MSW intercepts the request. This is the only reason
`chat-view.tsx` and `dashboard-view.tsx` route around it
(`navigator.userAgent.includes('jsdom')`) before passing the `AbortSignal` into the API
clients. Do NOT remove those branches to "simplify" — they carry the production
abort/cancel path through real browsers. The `/health` probe hook
(`frontend/src/lib/use-backend-health.ts`) is also shared by both views (single
implementation, unit-tested).

**What to test:**
- Templates: renders valid data, and meaningful loading/empty/error/fallback states.
- API clients: parse response shapes (MSW), propagate options (`signal`, conversation id).
- Shared helpers (`src/lib/format.ts`, `dashboard-query.ts`) and the health hook.
- Stateful components: loading, success, empty, error, fallback, cancel paths.

**What NOT to test:**
- The chart libraries themselves. Test only that wrappers pass the right props.
- CSS/visual appearance.

Chat starters use the lightweight Settings view to match supported questions to the
available metrics and workout count. Their granularity follows the imported date span.
`use-import-job.ts` reconnects through `GET /api/imports`, polls with an abort signal,
reconciles cancellation races, and discards superseded responses. Workers are process-local;
job records are durable, and startup reconciles them with committed generations and owned
operations. Missing jobs remain unknown/interrupted. The UI displays reported states and known counts,
never estimates ingestion progress. Settings and model health share a one-second loopback
probe, offloaded from the event loop. Hosted health is configuration-only. Egress categories
include question text for both planning and narration; narration also uses rounded facts.

Dashboard training volume has a separate abortable effect and scope-generation guard;
its granularity changes and local retry leave other panels and pagination intact.
`charts/lazy-trend-line.tsx` and workout-route rendering use `DeferredChart` to defer
the drawing code until the chart is needed. Import resources and resolved components are shared by loader identity;
failed imports/renders retain surrounding answers and formatted data or route download.
Explicit loading state avoids React's Suspense commit delay. Retry starts a new import resource;
browsers may retain failed modules, so the data fallback
remains usable. The [frontend performance decision](decisions/performance-frontend.md)
records production graph evidence, synthetic functional checks and pending quiet timings.

Trend charts and activity rings use the browser's Canvas 2D API. Trend points
are spaced by calendar period. A missing reading breaks the line, and a measured
zero stays on the scale. Keep keyboard inspection, the text readout, and the
data table fallback available when changing the drawing code. Ranked bars use
HTML and CSS. Workout detail links require both the local ID and the matching
workout fingerprint, so older answers without either field remain readable.

### 3.5 Styling

The frontend uses Tailwind CSS 3 with PostCSS and Autoprefixer. The config scans
`index.html` and the TypeScript source in `src/`. Import the stylesheet once in
`src/main.tsx`. Check new layouts on narrow screens and exercise keyboard focus
and reduced motion alongside the default styles.

### 3.6 Hot Reload

`make dev` starts FastAPI with `--reload` and the Vite dev server concurrently; backend
reloads on `.py` changes, the frontend HMRs on `src/` changes. The Node launcher uses the
existing `dev-backend` and `dev-frontend` targets. It stops both process groups on Ctrl+C
or when either target exits, and needs no extra npm download.

---

## 4. Makefile — Root-Level Commands

All commands run from the repo root. Backend targets use **`uv run --directory backend`**
(cds into `backend/` before running — using `--project` instead would leave cwd at the repo
root and break every relative path); frontend targets use
**`npm --prefix frontend run <script>`** against the named scripts in §3.1
(never `npm … exec`, which does not `cd`).

Run `make` or `make help` for the command list. Use `make doctor` to check installed
tools without starting the app. `make install`, `make demo`, `make demo-history` and
`make check-local` run read-only preflight modes of `scripts/doctor.sh` (Node 20.19+
within 20.x, plus `uv` and `npm` running on Node 20 for `install`, `demo` and
`demo-history`) before mutating or building. `make install` then syncs the locked
backend environment and runs `npm ci`,
which replaces `frontend/node_modules`; run it after checking out a different
dependency lockfile, with the dev servers stopped.

```makefile
# Selected targets. See the root Makefile for details.
demo:           # preflight, build frontend and run the demo with temporary synthetic data (--no-sync)
demo-history:   # same isolated demo with 94 days of synthetic history
dev:            # FastAPI :8000 + Vite :5173 concurrently
ingest:         # EXPORT_PATH=… (.zip with optional INCLUDE_ROUTES=1, or .xml) [WORKERS=N] [LEGACY=1]
run:            # build frontend and serve from FastAPI on 127.0.0.1:8000
run-monitor:    # also report the server process's peak RSS every five seconds
run-cli:        # make run-cli [QUESTION="…"] [INTERACTIVE=1] [LOCAL=1] [LOCAL_MODEL=…] [JSON=1] [DB_PATH=…]
status:         # make status — prints the current dataset / scanning state (JSON)
diagnostics:    # app.cli.diagnostics summary (privacy-safe event inspection)
groq-smoke:     # end-to-end LLM smoke via scripts/groq_smoke.sh

# Menu of quality gates
lint:        # ruff + oxlint
typecheck:   # pyright + tsc
typecheck-tests: # opt-in Pyright standard mode for backend/tests (not in check or CI)
test:        # test-all → tooling + backend pytest + frontend vitest run
test-tooling: # run browser-free script, harness and contract tests in isolation (Node only, no browser launch)
test-bench:  # uv run --directory backend pytest -m benchmark --no-cov   (excluded by default)
bench:       # uv run --directory backend pytest tests/bench -m benchmark --no-cov -q
verify-headless:  # contract-focused backend/frontend test subset (incl. temp-store diagnostics tests)
check-backend:   # ruff check, pyright, ruff format --check
check-frontend:  # oxlint, tsc and Prettier for app, tests and build configuration
check-scripts:   # Ruff and Pyright for the Python demo and browser scripts
check-local: # quick feedback on uncommitted frontend, backend, Python script and .mjs syntax edits
check:       # check-backend + check-frontend + check-scripts + check-versions
check-full:  # check + test-tooling + browser-harness shutdown test + backend/frontend coverage gates
check-versions:  # bash scripts/check-versions.sh — version sync gate
dist:        # check-versions build — version-consistent distributable frontend build
coverage:    # pytest --cov + vitest --coverage with html/XML reports
clean:       rm -rf frontend/dist frontend/coverage backend/.venv backend/htmlcov …
```

`make check-local` runs the Node 20.19+ preflight (`scripts/doctor.sh --mode check-local`)
and always checks versions. It asks Git about staged, unstaged
and untracked changes, then checks files as they currently exist on disk.
Renames select both affected projects. A clean tree, docs-only changes or edits
limited to shell files under `scripts/` run only the preflight and version check.

- Frontend edits run lint, project-level TypeScript checks and Prettier on changed
  files. A frontend configuration change expands formatting to the whole frontend.
- Backend edits run Ruff on the app and tests. App edits also run Pyright.
- Python files, stubs, notebooks and Ruff or Pyright settings under `scripts/`
  select `make check-scripts` once, including for the demo and browser harness.
  Edits limited to these files skip the app checks.
- Regular `.mjs` files under `scripts/` run a Node syntax-only check
  (`node --check -- <file>`) without executing code, resolving imports or
  running `make check-scripts`.
- Changes to `backend/pyproject.toml`, `backend/pyrightconfig.json` or
  `backend/uv.lock` select both backend and script checks. The scripts inherit
  backend settings and use the same locked tools.

`make check-scripts` uses the Node executable on your path. `make test-tooling`
runs `scripts/*.test.mjs` and `scripts/browser-acceptance/*.test.mjs` using
Node alone—covering toolchain preflight, launchers, browser-free harness logic
and contract oracles in isolation with no Playwright, browser launch, network
or `frontend/dist` build (live browser acceptance runs separately). Use
`make check` for the full tree.

`make check-full` covers static analysis, versions, tooling and browser-harness
shutdown tests, plus backend and frontend tests with coverage gates. CI also
runs a production build, `ubuntu-browser-acceptance` and `macos-lifecycle-smoke`.

**Related commands**
- `run-cli` supports one-shot or interactive chat. `LOCAL_MODEL=…` implies `LOCAL=1`;
  both override saved provider settings for this process. `DB_PATH` is relative to the
  repository root. Direct `python -m app.cli.chat` also accepts `--cache-mode default|fresh`,
  `--conversation-id`, `--parent-turn-id`, and `--verbose`. See
  [Local chat from the terminal](LOCAL_CHAT_LOOP.md) for setup, flags and output contracts.
- `make test` is an alias for `make test-all` (`test-tooling` + `test-backend` + `test-frontend`).
- Benchmarks never run in the default `test-backend` (see §2.4 — the `-m "not benchmark"`
  exclude in `pyproject.toml` addopts); `make test-bench` / `make bench` run them.
- `verify-headless` runs contract-focused backend pytest suites (dashboard, chat,
  import activation, API, privacy and temp-store diagnostics API/CLI tests) plus
  matching frontend Vitest tests, with no server or personal data. Run
  `make diagnostics` to inspect the configured local store.

---

## 5. Code Conventions

### 5.1 Python Docstrings — Google Style

Every public function, class, and method gets a docstring. Private (`_` prefix) functions
get one only if the behavior is non-obvious.

```python
def bucket_key(d: date, granularity: Granularity) -> str:
    """Map a date to its aggregation bucket for the given granularity.

    Weeks start on Monday (ISO); months are calendar months. Keys are
    zero-padded ISO strings so lexicographic order equals time order.

    Args:
        d: Date to bucket.
        granularity: One of ``"day"``, ``"week"``, ``"month"``.

    Returns:
        The bucket key, e.g. ``"2026-W24"`` for week granularity.
    """
```

Rules: summary first, body after a blank line; `Args:`/`Returns:`/`Raises:` sections only
when non-trivial; no `"""Returns: the thing"""` noise.

### 5.2 TypeScript / JSDoc

Exported components and functions get a brief JSDoc; one-liner for simple cases.

```tsx
/**
 * Renders a single workout session summary card.
 * Data shape is the backend WorkoutCard template payload.
 */
export function WorkoutCard({ data }: { data: WorkoutCardPayload }) {
```

```ts
/** Formats a duration in minutes as a compact label, e.g. "45.5 min". */
export function formatDurationMinutes(minutes: number | null): string | null {
```

Rules: no `@param`/`@returns` annotations; annotate the WHY, not the WHAT; no multi-paragraph
blocks.

### 5.3 Inline Comments Policy

Write comments for WHY, never for WHAT.

```python
# Good — explains a non-obvious constraint:
# Apple Health records timestamps in local time without a UTC offset;
# we normalise to UTC here using the export's declared timezone.
dt = dt.replace(tzinfo=ZoneInfo(tz))
```

Banned comment patterns:
- `# TODO` without a GitHub issue number: `# TODO(#123): …`
- `# type: ignore` without explaining why
- Commented-out code: delete it; git has the history
- `# fmt: off` blocks without a compelling reason

### 5.4 File & Naming Conventions

**Python:** `snake_case.py` files; PascalCase classes; snake_case functions/variables;
SCREAMING_SNAKE_CASE constants; `_leading_underscore` private.
**TypeScript:** `kebab-case.tsx` components, `kebab-case.ts` utilities; PascalCase components
matching their file; `useXxx.ts` hooks; PascalCase types (no `I` prefix).

**No barrel files (`index.ts` re-exporting everything).** Import directly from the file.

---

## 6. Pre-commit Hooks

**Tool: [pre-commit](https://pre-commit.com/)**, config in `.pre-commit-config.yaml`:

```yaml
repos:
  - repo: https://github.com/astral-sh/ruff-pre-commit     # rev v0.15.20
    hooks: [id: ruff-check (--fix), id: ruff-format]
  - repo: local
    hooks:                  # system hooks call the canonical commands
      - pyright: make typecheck-backend
      - tsc: npm --prefix frontend run typecheck
      - oxlint: npm --prefix frontend run lint
      - prettier-check: npm --prefix frontend run format:check
  - repo: pre-commit/pre-commit-hooks                       # rev v5.0.0
      trailing-whitespace, end-of-file-fixer, check-merge-conflict, check-yaml, check-toml
```

**No tests in pre-commit** — too slow for a blocking hook; they run in CI.

Install status is per-clone, outside the repository: `pre-commit install` writes an
untracked hook script under `.git/hooks/`. `make install` skips hook installation, so
run `uv tool install pre-commit && pre-commit install` once per clone if you want commit
hooks (see [First-Time Setup](#10-first-time-setup)). Check whether a clone has it with
`test -x .git/hooks/pre-commit`.

Other things worth knowing about the hook set:

- **Hook versions are pinned by git tag, independently of `uv.lock`/`package-lock.json`.**
  `ruff-pre-commit` and the backend lockfile both use **0.15.20**. Keep the hook revision
  aligned with the locked Ruff version so staged checks and CI use the same rules.
- **The first hook run needs the network; later runs use the cache.** With an empty
  store (`PRE_COMMIT_HOME`, else `$XDG_CACHE_HOME/pre-commit` or `~/.cache/pre-commit`),
  pre-commit clones both remote hook repos from GitHub, even for one hook ID or with
  `SKIP`, then pip-installs the environments of the hooks it will run. `UV_OFFLINE`
  does not apply to it.
  Run `pre-commit install-hooks` once while online, and again after a hook revision
  changes. Later commits reuse the cached environments. A temporary `HOME` without
  `PRE_COMMIT_HOME` gives pre-commit an empty store.
- **The Python and Node hooks use `pass_filenames: false`**, so they run the project-wide
  command on every commit that touches a matching file rather than just the staged paths.
  Ruff (via the `ruff-pre-commit` repo, whose hooks do receive filenames) is the staged-only
  hook. This keeps hook output identical to `make check`, at the cost of a slower commit.

---

## 7. CI — GitHub Actions

### `ci.yml` — runs on every push to `main` and on every PR

See `.github/workflows/ci.yml` for the full workflow definition. The main jobs cover:

- `version-consistency`: runs `bash scripts/check-versions.sh`.
- `lint-backend`, `typecheck-backend`, `test-backend`: sync with `uv sync --directory backend --dev --locked`, then run Ruff, `make typecheck-backend` (with Node 20 on `PATH` for `scripts/pyright.sh`), and `pytest` with the 80% global gate, per-module gates (`app/ingest/*` ≥90%, `app/llm/*` ≥70%) and Codecov upload (`backend/coverage.xml`).
- `lint-frontend`, `typecheck-frontend`, `test-frontend`, `build`: run on Node 20 with `npm --prefix frontend ci`. `test-frontend` runs `make test-tooling` before `vitest run --coverage` and Codecov upload (`frontend/coverage/lcov.info`). `build` waits on the three frontend gates and runs `npm --prefix frontend run build`.
- `ubuntu-browser-acceptance`: runs on `ubuntu-24.04` with locked Python 3.12, frontend and `scripts/browser-acceptance/` installs. It runs `make check-scripts`, audits and self-tests the isolated Playwright harness (including `test_shutdown.py`), builds the production frontend, runs `scripts/test_demo.py`, and executes the synthetic real-Chromium import and restart suite (`scripts/browser-acceptance/run.py`) with sanitized screenshot and receipt artifacts.

The `macos-lifecycle-smoke` job pins Python 3.12 and Node 20, logs/asserts
the runtime versions, installs both committed locks, and runs
`tests/integration/test_maintenance_lifecycle.py` plus the real MSW fetch/cancellation
regression. It imports the synthetic fixture through the official V2 CLI, checks all nine
row counts and six child relationships, verifies the 45.5-minute run and 90,954 steps, and
boots the real ASGI lifespan before/after import to assert `/health` and `/api/status`.
All state lives in a disposable runner temp directory, gateway inference and health
probes are forbidden mocks, and local autostart/stop are disabled. No background web server
is started. This is a smoke job, not the full macOS matrix. Existing Ubuntu coverage gates
remain in place. Remote Actions acceptance must be recorded separately from local success.

### `audit.yml` — runs weekly (Mon 08:00 UTC) + `workflow_dispatch`

- `audit-python` → `uv sync --directory backend --dev --locked --python 3.12` → `uv run --directory backend pip-audit`
- `audit-node` → Node 20 / `npm --prefix frontend ci` → `npm --prefix frontend audit --audit-level=moderate`

The audit severity threshold is unchanged. The remaining Tailwind 3 dependency findings
stay visible and failing; see [the remediation decision](decisions/dependency-remediation.md)
and [fresh dispositions](decisions/dependency-disposition-2026-10.md). Production-only
audits do not substitute for the complete dependency gate. Vitest and coverage-v8 must
remain on exactly the same version; the migration preserves the coverage thresholds and
source include/exclude patterns.

For concurrent local agents use `PYTEST_XDIST_AUTO_NUM_WORKERS=2` and Vitest
`--maxWorkers=2`. Full backend tests leave `TTI_LOCAL_AUTOSTART` unset because the
explicitly mocked autostart lifecycle tests exercise both settings. The dedicated smoke
sets it to 0. Keep health and app-state paths in disposable temp storage for all local
verification; see [the Node 20 baseline](decisions/maintenance-baseline-2026-10.md).

Notes: jobs run independently except `build`, which waits on the frontend gates.
Backend pytest inherits the `-m "not benchmark"` exclusion from `backend/pyproject.toml`.
See `.github/workflows/ci.yml` for runner images, lockfile and Playwright caches, and job timeouts.

---

## 8. Editor Config

`.editorconfig`: 2-space indents, LF, final-newline; Python `[*.py] indent_size = 4`.
Committed `.vscode/settings.json` sets Prettier as the default formatter, Ruff for Python,
`python.analysis.typeCheckingMode: strict`, the frontend TS SDK, and the oxc extension.
`.vscode/extensions.json` recommends ruff, ms-python + pylance, prettier, oxc, tailwindcss,
**not** `dbaeumer.vscode-eslint` — the project lints with oxlint.

---

## 9. Recording Decisions / Open Items

This section tracks decisions that are either settled or deliberately left open, so a
reviewer or new contributor does not relitigate them silently.

1. **Pyright vs mypy — RESOLVED: Pyright.** Hard-coded in §2.3, §6, §7.
2. **noUncheckedIndexedAccess / exactOptionalPropertyTypes — RESOLVED: both enabled**
   (§3.2). Template payloads therefore treat optional fields as *absent*, never
   `undefined` — consistent with `docs/SPEC.md`.
3. **Coverage gates — RESOLVED: enforced.** 80% global (pytest-cov), 90% ingest / 70% llm
   via `coverage report --fail-under` in CI and `make check-full`. The original spec called
   them goals; the audit pass made them gates (§2.4, §7).
4. **oxlint type-aware rules — deliberately not configured.** oxlint is not type-aware, so
   `typescript/no-floating-promises` would silently no-op; floating promises are caught by
   review/tests instead. Revisit when stable (§3.3).
5. **Pyright relaxed rules (reportUnknown*/reportUnusedFunction/reportInvalidTypeForm)** —
   re-enable progressively as third-party stubs improve (§2.3).
6. **MSW — RESOLVED adopted**: network-level interception for all API/component tests
   (§3.4).
7. **Codecov — in place**: backend `coverage.xml` + frontend `lcov.info` uploaded in CI;
   per-repo account tokens live in GitHub secrets.
8. **Monorepo vs separate package.json roots — OPEN**: `backend/`, `frontend/` are separate
   roots via `--prefix`; no workspaces until a shared type package warrants it.
9. **`no-commit-to-branch` — DELIBERATELY ABSENT** from pre-commit: the workflow is
   branch + PR for all work, and the hook list is kept lean (§6).

---

## 10. First-Time Setup

Requires Bash, Make, `uv`, Python 3.12+ and Node 20.x (at least 20.19, with `npm` running on Node 20). An authenticated GitHub CLI (`gh auth login`) is only for the example clone step below; if you already have the source, start from the repository root at `make install`—no GitHub account is needed to run the local synthetic demo. `.nvmrc` selects Node 20; if another Node version is first on `PATH`, prepend your Node 20 `bin` directory or activate it with your version manager before running `make`.

```bash
gh repo clone Collaboration95/talktoit
cd talktoit

# install tools (one-time, if missing)
curl -LsSf https://astral.sh/uv/install.sh | sh   # or brew install uv
nvm install

# bootstrap and verify with synthetic data first
make install
make doctor
make demo

# optional git hooks (once per clone)
uv tool install pre-commit
pre-commit install

# optional: import your own export outside the repo (add INCLUDE_ROUTES=1 for ZIP GPS)
make ingest EXPORT_PATH="/path/to/export.zip"
# or use an unpacked export with companion workout-routes beside it
make ingest EXPORT_PATH="/path/to/export.xml"

# run
make dev        # backend :8000 + frontend :5173 (hot reload)
make run        # single-port production (build FE, serve from :8000)
```

After importing, check `make status` and try `make run-cli QUESTION="Show my last run"`.

`make dev`, `make run` and `make run-monitor` disable Uvicorn access logs to
keep request URLs, including local history searches, out of terminal output.
The monitor reports the Uvicorn process's peak resident memory in MiB on
Linux and macOS. It excludes separate processes such as a local model server.
Use `make verify-headless` for the focused API and client contract checks.

---

## 11. SPEC.md — Durable API Contract

`docs/SPEC.md` is now a real, checked-in contract (not a TODO). It defines the
`{template_id, data}` envelope, the metadata fields (`api_version`, `provenance`,
`dataset_version_id`, `coverage_start/end`, `generated_at`), and the payload shape of every
v1 template: `workout_card`, `ranked_list`, `trend_chart`, `period_summary`, `comparison`,
`fallback`. `provenance` is observable (`deterministic_local`, `remote_planned`,
`semantic_cached`, `cached`, `fallback`) and the chat UI surfaces it. Rules:

- Backend `backend/app/models/templates.py` validates each payload against the spec
  **before** it is returned; unknown `template_id`s must render via the `frontend` fallback
  path and must not crash the chat view.
- Adding a new answer type requires, in the same change: a template model
  (`models/templates.py`), a renderer (`frontend/src/templates/`), a `TemplateDispatch`
  entry (`components/template-dispatch.tsx`), a fallback renderer, and tests for the model
  and every renderer state (§3.4).
- A template whose local sentence comes from its result alone registers that function in
  `RESULT_NARRATIVES` (`backend/app/llm/local_presentation.py`), so fresh answers and
  answers reused through an identical plan share one wording. A template in neither that
  registry nor `_PRESENTED_TEMPLATES` is never reworded: its canonical or history reuse is
  a cache miss and recomputes locally.
- The frontend renders only validated payloads; display via `src/lib/format.ts` helpers
  (§5.2) and chart wrappers (`src/charts/`) — no ad-hoc formatting in templates.
- Keep the user's query visible alongside the rendered answer; keep health-data
  interpretations conservative (measured facts + clearly labelled derived comparisons) per
  `docs/HEALTH_DATA_UI_STYLEGUIDE.md`.

---

*Last updated: 2026-08-08 (audit pass — synced with the running tree; Makefile targets,
marker config, version gate, diagnostics store, SQL-ordered queries, and the shared health
hook documented).*


## 12. Local measured analytics

`queries.get_sleep_trend` owns the shared dashboard and chat sleep coverage
calculation. It groups whole intervals by their Singapore start date and
merges them in UTC order. Subtract UTC timestamps to measure elapsed time
across historical clock changes. The validated `sleep_trend` registry entry
handles categorical sleep separately from numeric `metric_trend`. Dashboard stages
retain asleep-only union and bounded stage partitions. Neither raw intervals nor
sleep questions/results enter provider projections. Supported date scopes and
unsupported sleep wording resolve locally, even with no provider or dataset.

`comparison` accepts optional catalog-limited `metric_ids` for steps, resting HR
and HRV. Steps average daily source sums over observed days; the other two average
observations. Trends, totals, comparisons and capabilities for these three read only
counted rows (SPEC §2.3). Negative, non-finite and other-unit rows stay stored and are
left out in the shared value expression. Optional row coverage/basis/tone fields
travel together through the
Pydantic model, TypeScript type and renderer. A missing side has a null delta;
neutral signed changes imply no health outcome. Omitted `metric_ids` retains the
workout path. Only two complete explicit ISO ranges (`from YYYY-MM-DD to ... vs ...`)
or the English forms in the accepted decision are recognized locally. Ambiguous,
incomplete or unsupported metric comparisons ask for clarification.

`app.presentation` supplies shared readable backend date labels. Frontend
`lib/format` supplies coverage/date labels and converts hour-valued chart
measurements to whole minutes. Cache keys incorporate the version constants in
`backend/app/llm/cache_keys.py` and `backend/app/llm/answer_facts.py`. Semantic intent
includes sleep dates/granularity and
comparison metric selection; leased generation identity and route boundaries remain
unchanged. Synthetic acceptance lives in `tests/integration/test_sleep_metric_chat.py`;
it exercises published generation HTTP/CLI parity with provider calls denied.
Sleep planning requires one complete supported date clause. Stage/category requests
return local unsupported guidance instead of coverage for a different measurement.
Settings starter capabilities count usable numeric observations (including zero) or
categorical text according to the metric catalog; malformed records do not advertise starters.
