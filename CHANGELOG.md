# Changelog

All notable changes to tti are tracked here. Format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions must
stay in sync across `backend/pyproject.toml`, `frontend/package.json`, and
`backend/app/main.py::APP_VERSION` (enforced by `scripts/check-versions.sh`
in `make check` and CI).

## [Unreleased]

## [0.2.0]

### Added

- Apple Health ZIP imports from Settings or `make ingest`. GPS stays off by
  default, while **Include GPS routes** (`INCLUDE_ROUTES=1`) saves up to 500
  sampled points per workout and separates saved tracks from XML references.
- Interactive 3D route explorer with linked elevation profile, compass,
  keyboard controls, `Height ×20` / `×1` toggle, and two-point measurements
  for distance plus elapsed time and net elevation when available. Complete,
  strictly increasing GPX timestamps drive elapsed-time profiles and tours
  (falling back to distance). Multi-part tracks keep all parts in **Route
  view** with gap indicators, hatched bands mark stationary clusters, and
  heightless tracks support overhead measurements and 2D GeoJSON export.
- Expanded local chat analytics: step totals, step/resting HR/HRV averages
  with observed-day coverage and zero accounting, all-source step notes,
  workout totals, miles and km, minimum duration filters, count rankings
  (including words one to ten), chronological or newest-first recent workouts,
  specific-day lookups, local sleep trends using the dashboard interval union,
  and explicit two-period comparisons. Single readings skip charts, and **Copy
  summary** keeps periods, values, and caveats with manual-copy fallback.
- Import-pinned chat-to-workout links, editable follow-ups, Recent and
  Archived conversation search with restore, tab-resilient drafts, first-run
  welcome, per-metric starters, and Dashboard **Draft in Chat** shortcuts.
- Interactive local terminal chat (`make run-cli INTERACTIVE=1 LOCAL=1`, with
  `LOCAL_MODEL=<id>` or `--local-model <id>`) with readable dates, values,
  coverage, follow-up hints, and compatible JSON/NDJSON output.
- Multi-page workout calendar and journal paging, direct day loading with
  preserved filters, validated GPS badges, session counts on training totals,
  weekly step scrubbing, and keyboard chart data views.
- Isolated synthetic demos (`make demo` for 10 days, `make demo-history` for
  94 days with 44 workouts and four saved routes), `CONTRIBUTING.md`,
  `scripts/check-versions.sh`, and targets `make doctor`, `make check-local`,
  `make check-backend`, `make check-frontend`, `make check-scripts`,
  `make test-tooling`, `make test-backend-focused`, `make verify-headless`,
  `make typecheck-tests`, and `make dist`.
- Import reconnection and cancellation in Settings, distinct chat fallback and
  missing-route explanations, and bounded diagnostics retention (5,000 events
  by default) with narrow-screen tables.

### Changed

- Raised minimum frontend Node to `^20.19.0` (with `npm` on Node 20), checked
  by `scripts/doctor.sh` before `make install`, `make demo`,
  `make demo-history`, and `make check-local`, and backend `pydantic` to
  `>=2.12.0`.
- Replaced `@tremor/react`, `chart.js`, `echarts`, `echarts-for-react`, and
  `react-chartjs-2` with local visualizations, leaving `react` and `react-dom`
  as the only frontend runtime dependencies.
- Automatically retired older cached answers while keeping saved history
  readable, marking prior-import transcripts read-only with draft recovery,
  unifying chat answers on one surface, and moving phone nav below Chat.

### Fixed

- Hardened ingestion on new imports: kept `WorkoutRoute` metadata out of
  workouts, imported only direct `HealthData` children when `Correlations`
  exist, rejected malformed or non-`HealthData` exports, handled single quotes
  and non-element markup, stored `NULL` for omitted optional ring goals and
  unreadable ring values while keeping zeros, and accepted relative or
  spaced/quoted paths in `make ingest`.
- Fixed calculations and chat guards: excluded negative step and heart
  readings, kept aggregates finite with shared unit conversions, prevented
  duplicate workouts from repeated HR stats, anchored relative dates to the
  latest imported date with offset-preserving timestamps, handled Singapore
  clock changes and overlapping sleep intervals, distinguished zeros from
  missing days, and clarified unsupported dates, scopes, and sleep stages.
- Hardened privacy and provider controls: disabled Uvicorn access logs on
  loopback in `make run`, `make run-monitor`, and `make dev` (removing
  macOS-only tool assumptions from `make run`), bypassed proxies and refused
  redirects on loopback endpoints, validated hosted URLs, blocked unconfigured
  built-in Groq calls, bounded timeouts and retries, stopped `.env` from
  mutating process variables, scoped file keys to matching endpoints, and kept
  sleep questions and results local.
- Improved lifecycle, import, and UI resilience: added immutable dataset
  generations with atomic activation and safe cleanup, kept history and
  settings on health deletion, used native `File` bodies for browser XML
  uploads, avoided creating databases on empty installs, moved trend, ranking,
  and diagnostics aggregation into SQL, isolated panel reloads and lazy chart
  retries, and improved phone, large-text, and forced-colors legibility.

### Upgrade and Migration Notes

- **Prerequisites and install**: Ensure Python 3.12+, `uv`, Make, and Node
  20.19+ (20.x, with `npm` on Node 20) are on `PATH`, then run `make doctor`
  and `make install` to sync `backend/uv.lock` (including `pydantic >=2.12.0`)
  and rebuild `frontend/node_modules` via `npm ci`.
- **Existing local data**: SQLite app state migrates from schema v8 to v9 and
  earlier single-file DuckDB databases are adopted into versioned generations
  under `<TTI_DB_PATH>.datasets`. Saved settings and history are normally kept
  (with prior-import transcripts read-only and older cached answers retired),
  though damaged or interrupted stores may require recovery. Back up local
  stores or keep your original export before upgrading, and review **Settings
  → Provider preferences** before asking about sensitive data.
- **When to re-import**: Re-import your original ZIP or `export.xml` if your
  existing database predates the new-import-only ingestion fixes above.
- **Configuration (`.env`)**: Only `LLM_API_KEY` (`GROQ_API_KEY`), `LLM_MODEL`
  (`GROQ_MODEL`), `LITERT_MODEL`, and loopback `LITERT_BASE_URL` are read from
  `.env`, with file keys scoped to a matching `LLM_BASE_URL` (`GROQ_BASE_URL`)
  or default Groq. Export `TTI_PROVIDER`, `TTI_PROVIDER_MODE`, storage paths,
  and LiteRT options in the process environment. Ambient `OPENAI_API_KEY` and
  `OPENAI_BASE_URL` are ignored.

### Known Limitations

- **Source checkout only**: Distributed as a local source checkout with no
  installer, packaged binary, or code signing.
- **Import and route limits**: Browser uploads, ZIP archives, and expanded XML
  each default to a 2 GiB cap (`TTI_IMPORT_MAX_BYTES`). Saved ZIP routes keep
  up to 500 sampled points per workout, browser XML uploads cannot read
  companion `workout-routes` files (use ZIP or `make ingest` on an unpacked
  folder), route timing requires complete strictly increasing GPX timestamps,
  and GeoJSON exports are 2D only.
- **All-source steps and chat scope**: Step totals combine all sources, so
  multiple devices can count the same steps, and source-scoped chat filtering
  is refused locally. Local rules cover recognized health questions, while
  open-ended wording needs a local LiteRT-LM server or an enabled hosted
  provider.

## [0.1.0]

### Added

- Apple Health `export.xml` ingestion (V2 byte-scan pipeline), DuckDB schema
  and reconciliation, dashboard + chat APIs, and the React frontend.
- Local deterministic question planning and semantic cache over prior answers.
- Diagnostics store, app-state migrations, and WAL-backed SQLite settings.
