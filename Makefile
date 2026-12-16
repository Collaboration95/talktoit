# tti — Developer Makefile
#
# All commands run from the repo root. Backend targets use
# `uv run --directory backend`; frontend targets use
# `npm --prefix frontend run <script>`.

.PHONY: help doctor install dev demo demo-history dev-backend dev-frontend status \
        test test-bk test-fe test-all test-backend test-frontend test-watch test-tooling \
        typecheck typecheck-backend typecheck-frontend typecheck-tests \
        lint lint-backend lint-frontend format format-backend format-frontend \
        coverage ingest clean build run run-monitor run-cli check check-full groq-smoke verify-headless \
        test-bench bench bench-synthetic diagnostics dist check-versions \
        check-backend check-frontend check-scripts check-local test-backend-focused

help:
	@echo "Talk to It  |  make <target>"
	@awk -F ':.*## ' '/^[a-z-]+:.*## / {printf "  %-21s %s\n", $$1, $$2}' Makefile

doctor: ## Check Node, npm, uv and local dependencies without installing anything
	@bash scripts/doctor.sh

# ── Bootstrap ────────────────────────────────────────────────────────────────
install: ## Sync from lockfiles (npm ci replaces frontend/node_modules)
	@bash scripts/doctor.sh --mode install
	uv sync --directory backend --dev --locked
	npm --prefix frontend ci

# ── Development ──────────────────────────────────────────────────────────────
dev: ## Run FastAPI on :8000 and Vite on :5173 with hot reload
	node scripts/dev.mjs

demo: ## Try the app with synthetic data in temporary storage
	@bash scripts/doctor.sh --mode demo
	npm --prefix frontend run build
	uv run --no-sync --directory backend python ../scripts/demo.py

demo-history: ## Try the app with 94 days of synthetic data in temporary storage
	@bash scripts/doctor.sh --mode demo
	npm --prefix frontend run build
	uv run --no-sync --directory backend python ../scripts/demo.py --history

dev-backend:
	uv run --directory backend uvicorn app.main:app \
	  --reload --host 127.0.0.1 --port 8000 --no-access-log

dev-frontend:
	npm --prefix frontend run dev

# ── Ingest ───────────────────────────────────────────────────────────────────
# V2 parallel byte-scan ingestion (default)
# Resolve relative paths in the caller's directory without splitting paths on spaces.
ingest: ## Import with EXPORT_PATH=/path/to/export.zip [INCLUDE_ROUTES=1] or export.xml [WORKERS=N]
	@set -eu; \
	test -n "$${EXPORT_PATH:-}" || { echo "Set EXPORT_PATH to an Apple Health export.xml or export.zip" >&2; exit 1; }; \
	case "$$EXPORT_PATH" in /*) set -- "$$EXPORT_PATH" ;; *) set -- "$$PWD/$$EXPORT_PATH" ;; esac; \
	if [ "$${INCLUDE_ROUTES:-}" = 1 ]; then set -- "$$@" --include-routes; fi; \
	if [ "$${LEGACY:-}" = 1 ]; then set -- "$$@" --legacy; fi; \
	if [ -n "$${WORKERS:-}" ]; then export TTI_INGEST_WORKERS="$$WORKERS"; fi; \
	exec uv run --directory backend python -m app.ingest.run "$$@"

# ── Benchmark tests ─────────────────────────────────────────────────────────
# Benchmark/long-running policy tests are excluded from the default pytest run
# and CI via the `-m "not benchmark"` exclude in backend/pyproject.toml addopts.
# Run them explicitly here; the CLI -m overrides the addopts exclude.
test-bench:
	uv run --directory backend pytest -m benchmark --no-cov

# Privacy-safe local performance/event inspection without a server.
diagnostics: ## Inspect the local diagnostics summary
	uv run --directory backend python -m app.cli.diagnostics summary

bench: ## Run backend benchmarks excluded from ordinary tests
	uv run --directory backend pytest tests/bench -m benchmark --no-cov -q

# Slow generated-only baseline; run on a quiet machine, never in ordinary CI.
# Sampling/limitations/protocol: docs/decisions/performance-baseline.md
# Default per config: imports 3+1 warmup; workloads 20+2 warmups, one verified generation.
# Pilot (quiet machine only): BENCH_ARGS="--cases representative --seeds 137 --workers 1 --ingestion-samples 1 --ingestion-warmups 0"
# Import sample counts can grow only if measured comparison noise is inconclusive.
bench-synthetic:
	@node -e 'if (process.versions.node.split(".")[0] !== "20") process.exit(1)'
	@npm --prefix frontend run build -- --manifest >&2
	@uv run --directory backend python -m app.bench.synthetic $(BENCH_ARGS)

# ── Tests ────────────────────────────────────────────────────────────────────
test: test-all ## Run tooling, backend and frontend tests
test-all: test-tooling test-backend test-frontend
test-bk: test-backend
test-fe: test-frontend

test-tooling: ## Run browser-free script, harness and contract tests in isolation
	node --test scripts/*.test.mjs scripts/browser-acceptance/*.test.mjs

test-backend:
	uv run --directory backend pytest

# Selected files or node IDs under backend/tests, e.g. TESTS="tests/unit/test_x.py::test_y[a-1]".
# One worker, no coverage files or gate, no uv sync. backend/tests/conftest.py still gives
# each test temporary stores. The shell splits TESTS on whitespace without evaluating it.
test-backend-focused: export FOCUSED_TESTS = $(TESTS)
test-backend-focused: ## Run selected backend TESTS in one worker without coverage or uv sync
	@set -ef; \
	for item in $$FOCUSED_TESTS; do \
	  item="$${item#backend/}"; \
	  case "$${item%%::*}" in \
	    */../*) ;; \
	    tests/*.py) [ -f "backend/$${item%%::*}" ] && { set -- "$$@" "$$item"; continue; } ;; \
	  esac; \
	  echo "No test file or node ID under backend/tests: $$item" >&2; exit 2; \
	done; \
	[ $$# -gt 0 ] || { echo 'Set TESTS to test files or node IDs, e.g. TESTS=tests/unit/test_api_contracts.py' >&2; exit 2; }; \
	[ -x backend/.venv/bin/pytest ] || { echo 'backend/.venv/bin/pytest is missing. Run make install once.' >&2; exit 1; }; \
	unset PYTEST_ADDOPTS; \
	cd backend && exec ./.venv/bin/pytest -n 0 --no-cov -q "$$@"

test-frontend:
	npm --prefix frontend run test -- --run

test-watch: ## Watch frontend tests during development
	npm --prefix frontend run test

# Contract-focused verification; does not start a server or need personal data.
verify-headless: ## Check API, chat and frontend contracts without a browser
	uv run --directory backend pytest \
		tests/integration/test_dashboard_contracts.py \
		tests/integration/test_chat.py \
		tests/integration/test_question_corpus.py \
		tests/integration/test_import_activation.py \
		tests/integration/test_pytest_storage.py \
		tests/unit/test_api_contracts.py \
		tests/unit/test_chat_cache.py \
		tests/unit/test_provider_gateway.py \
		tests/unit/test_provider_redaction.py \
		tests/unit/test_diagnostics.py \
		tests/integration/test_diagnostics_api.py \
		-q --no-cov
	npm --prefix frontend run test -- --run tests/api tests/components/template-dispatch.test.tsx

# ── Typechecking ─────────────────────────────────────────────────────────────
typecheck: typecheck-backend typecheck-frontend ## Run Pyright and TypeScript

typecheck-backend:
	# scripts/pyright.sh runs the locked Pyright without version requests.
	uv run --directory backend bash ../scripts/pyright.sh

typecheck-frontend:
	npm --prefix frontend run typecheck

# Opt-in standard mode for backend/tests with the installed backend/.venv (no uv sync).
typecheck-tests: ## Check backend tests with Pyright standard mode (opt-in)
	bash scripts/pyright.sh -p backend/pyrightconfig.tests.json --stats

# ── Linting & Formatting ─────────────────────────────────────────────────────
lint: lint-backend lint-frontend ## Run Ruff and oxlint

lint-backend:
	uv run --directory backend ruff check app tests

lint-frontend:
	npm --prefix frontend run lint

format: format-backend format-frontend ## Apply Ruff and Prettier to source files

format-backend:
	uv run --directory backend ruff format app tests
	uv run --directory backend ruff check --fix app tests

format-frontend:
	npm --prefix frontend run format

# ── Coverage ─────────────────────────────────────────────────────────────────
coverage:
	uv run --directory backend pytest --cov=app --cov-report=html
	npm --prefix frontend run test -- --run --coverage
	@echo "Backend: open backend/htmlcov/index.html"
	@echo "Frontend: open frontend/coverage/index.html"

# ── Run (production: build FE, serve from FastAPI) ──────────────────────────
RUN_HINT := Open http://127.0.0.1:8000 once Uvicorn has started. Press Ctrl+C to stop.

run: build ## Build and serve the app on :8000
	@printf '%s\n' '$(RUN_HINT)'
	@exec uv run --directory backend uvicorn app.main:app --host 127.0.0.1 --port 8000 --no-access-log

run-monitor: build ## Build and serve the app on :8000 with periodic server peak RSS
	@printf '%s\n' '$(RUN_HINT)'
	@exec bash scripts/run_with_monitor.sh

groq-smoke:
	bash scripts/groq_smoke.sh "$(QUESTION)"

# Continuous local chat: make run-cli INTERACTIVE=1 LOCAL=1 [LOCAL_MODEL=installed-id]
# DB_PATH is interpreted from the repository root before uv changes directory.
run-cli: export TTI_CLI_QUESTION = $(QUESTION)
run-cli: export TTI_CLI_DB_PATH = $(if $(DB_PATH),$(if $(filter /%,$(DB_PATH)),$(DB_PATH),$(CURDIR)/$(DB_PATH)),)
run-cli: export TTI_CLI_LOCAL_MODEL = $(LOCAL_MODEL)
run-cli: ## Ask with QUESTION="Show my last run" or use INTERACTIVE=1 LOCAL=1
	@uv run --directory backend python -m app.cli.chat \
	  $(if $(QUESTION),--question "$$TTI_CLI_QUESTION",) \
	  $(if $(JSON),--json,) \
	  $(if $(INTERACTIVE),--interactive,) \
	  $(if $(LOCAL),--local,) \
	  $(if $(LOCAL_MODEL),--local-model "$$TTI_CLI_LOCAL_MODEL",) \
	  $(if $(DB_PATH),--db-path "$$TTI_CLI_DB_PATH",)

status:
	uv run --directory backend python -m app.cli.status --json

# ── Build ────────────────────────────────────────────────────────────────────
build: ## Build the production frontend
	npm --prefix frontend run build

# ── Version consistency (CI + local) ────────────────────────────────────────
check-versions:
	bash scripts/check-versions.sh

# ── Distributable build (version-consistent + frontend dist) ────────────────
dist: check-versions build
	@echo "=== dist ready: frontend/dist (serve via make run) ==="

# ── CI checks (run before pushing) ──────────────────────────────────────────
check-local: ## Check uncommitted app, test, Python script and .mjs syntax edits
	@bash scripts/doctor.sh --mode check-local
	@node scripts/check-local.mjs

check-backend: lint-backend typecheck-backend ## Check backend lint, types and formatting
	uv run --directory backend ruff format --check app tests

check-frontend: lint-frontend typecheck-frontend ## Check frontend lint, types and formatting
	npm --prefix frontend run format:check

check-scripts: ## Check Python script lint, types and formatting
	backend/.venv/bin/ruff check --no-cache scripts
	backend/.venv/bin/ruff format --check --no-cache scripts
	env -i PATH="$$PATH" bash scripts/pyright.sh -p scripts/pyrightconfig.json

check: check-backend check-frontend check-scripts check-versions ## Run static checks and verify version sync
	@echo "=== all checks passed ==="

check-full: check test-tooling ## Add tests and coverage gates to make check
	uv run --directory backend python ../scripts/browser-acceptance/test_shutdown.py
	@echo "=== backend: tests + per-module coverage ==="
	uv run --directory backend pytest
	uv run --directory backend coverage report --include="app/ingest/*" --fail-under=90
	uv run --directory backend coverage report --include="app/llm/*" --fail-under=70
	@echo "=== frontend: tests + coverage ==="
	npm --prefix frontend run test -- --run --coverage
	@echo "=== static checks, tests and coverage passed ==="

# ── Clean ────────────────────────────────────────────────────────────────────
clean:
	rm -rf frontend/dist frontend/coverage
	rm -rf backend/.venv backend/htmlcov backend/__pycache__
	find . -name "*.pyc" -delete
	find . -name "__pycache__" -type d -exec rm -rf {} +
