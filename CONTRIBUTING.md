# Contributing to Talk to It

Start with the synthetic demo before making changes. No personal export, API key or local model is required.

## Quick start

You need Bash, Make, `uv`, Python 3.12+ and Node 20.x (at least 20.19, with `npm` running on that Node 20 runtime), matching the [README](README.md#try-the-demo). An authenticated GitHub CLI (`gh auth login`) is only for the example clone step below; if you already have the source, start from the repository root at `make install`—no GitHub account is needed to run the local synthetic demo. `make install`, `make doctor`, `make demo`, `make demo-history` and `make check-local` run a read-only toolchain preflight first; if another Node version is first on `PATH`, use your version manager (such as `nvm install`) or prepend your Node 20 `bin` directory.

```sh
gh repo clone Collaboration95/talktoit
cd talktoit
make install
make doctor
make demo
```

Open the loopback URL printed by the demo and ask **Show my last run** to confirm everything works. Press Ctrl-C to stop the demo and remove its temporary database and history.

Unlike the isolated demo, `make dev` starts hot-reloading FastAPI (`:8000`) and Vite (`:5173`) against your usual data paths. Run `TTI_LOCAL_AUTOSTART=0 make dev` to skip automatic LiteRT startup, and press Ctrl-C before switching branches or running `make install`.

## Where to work

- `backend/app/` and `backend/tests/` hold the FastAPI routes, DuckDB ingestion and queries, local chat planning and SQLite app state.
- `frontend/src/` and `frontend/tests/` hold the React components, answer templates, charts, typed API clients and Vitest/MSW tests.
- `scripts/` and `docs/` hold the launchers, synthetic demo, browser acceptance harness, [API contract](docs/SPEC.md), [health data style guide](docs/HEALTH_DATA_UI_STYLEGUIDE.md) and [engineering guide](docs/ENGINEERING.md).

## Checks and tests

- `make check-local` runs the Node 20.19+ preflight, then version sync plus static checks for uncommitted edits under `backend/`, `frontend/`, Python files under `scripts/`, and syntax-only checks for changed `.mjs` files under `scripts/` without extra dependencies. A clean tree, docs-only edits or shell edits under `scripts/` run the preflight and version sync only.
- `make check-backend` and `make test-backend` check and test Python code under `backend/`.
- `make test-backend-focused TESTS="tests/unit/test_api_contracts.py::test_name"` runs selected backend test files or node IDs (with or without `backend/`) in one worker, without coverage or `uv` sync. The usual test fixtures still give each test temporary stores; `make test-backend` keeps the coverage gate.
- `make check-frontend` and `make test-frontend` check and test TypeScript and React code under `frontend/`. For a single frontend test file, run `npm --prefix frontend run test:run -- tests/charts/route-explorer.test.tsx`.
- `make check-scripts` checks Python scripts statically. `make test-tooling` runs `scripts/*.test.mjs` and `scripts/browser-acceptance/*.test.mjs` (toolchain preflight, launchers, browser-free harness logic and contract oracles) using Node alone, with no Playwright, browser launch, network, extra dependencies or `frontend/dist` build required; live Playwright browser acceptance runs separately.
- `make verify-headless` runs focused API, chat and template contract tests without a browser.
- `make check` runs all static checks and `scripts/check-versions.sh` across the repository.
- `make check-full` runs `make check`, `make test-tooling`, the browser-harness shutdown test, backend pytest with coverage gates (80% overall, 90% `app/ingest`, 70% `app/llm`) and frontend Vitest with coverage.
- GitHub Actions (`.github/workflows/ci.yml`) runs backend, frontend and version-check jobs plus a production `build`, `ubuntu-browser-acceptance` and `macos-lifecycle-smoke`.

## Privacy and git hygiene

Keep personal Apple Health exports, generated DuckDB or SQLite stores, `.env` files, API keys, GPS routes and screenshots containing real health data out of the repository and pull requests. Use synthetic fixtures and temporary paths when testing.

See the [engineering guide](docs/ENGINEERING.md) for coding conventions, storage rules and optional pre-commit hook setup.
