# Portable production browser acceptance

This focused follow-up supplies the real-browser part of #176/#199/#150. It does
not close those gates or replace the broader #148/#164 lifecycle, coverage,
dependency, review, or merged-main receipts. The parent batches this change with
the #187 chart repair; there is no standalone PR.

## Boundary and reproduction

Use Node 20 and Python 3.12. From the repository root:

```bash
uv sync --directory backend --dev --locked --python 3.12
npm --prefix frontend ci
npm --prefix scripts/browser-acceptance ci --ignore-scripts
npm --prefix scripts/browser-acceptance audit
cd scripts/browser-acceptance
./node_modules/.bin/playwright install chromium
cd ../..
npm --prefix frontend run build
npm --prefix scripts/browser-acceptance run self-test
PYTHONPATH="$PWD/backend" uv run --directory backend python ../scripts/browser-acceptance/self_test.py
browser_artifacts=$(mktemp -d)
uv run --directory backend python ../scripts/browser-acceptance/run.py --artifacts "$browser_artifacts"
```

On Ubuntu, install Chromium using the locked package's
`playwright install --with-deps chromium` command. No global Playwright, npx
cache, Chrome channel, developer home path, Docker, hosted service, personal
export, or reference `/tmp` script is required. The separate package and lock pin
Playwright and playwright-core to **1.63.0**; application locks are unchanged.

The runner requires an empty artifact directory and a production build. It serves
that build from the real FastAPI application over an ephemeral loopback TCP port,
using one Uvicorn process with the asyncio loop. It rejects uncommitted changes
under `backend/app` and `frontend/src`. The receipt records the actual checkout
HEAD, OS, Node/Python/Chromium/Playwright versions and child exits. Rebuild after
changing product source; the runner does not rebuild or certify a stale build.

All databases, XML, job records, provider-denial events, subprocess output and
handoff identities live in one private temporary directory. The supervisor closes
Chromium, terminates owned process groups (including the importer's detached
session), checks for surviving non-zombie processes, and removes temporary files
on success, assertion failure, timeout, KeyboardInterrupt or SIGTERM. An external
SIGKILL of the supervisor cannot execute Python cleanup; CI uses disposable
runners. Nothing in that private directory is uploaded.

Only synthetic screenshots and a sanitized `receipt.json` survive. Responses,
rows, SQL, question/prompt bodies, database/XML files, maps, traces, videos, raw
exceptions and server logs are not published. Screenshot text comes exclusively
from the synthetic fixture and fixed acceptance questions.

### Optional local WebKit run

Omitting `--browser` runs Chromium unchanged; default `ubuntu-browser-acceptance`
CI and the performance acceptance suite remain Chromium-only and unchanged. To
run the same full acceptance journey and crash-recovery checks locally in
Apple's WebKit engine, install the locked package's WebKit binary once (on
Ubuntu, use `playwright install --with-deps webkit`), ensure the same
production frontend build and clean committed source prerequisite holds, run the
browser self-test first, and pass a distinct, fresh empty artifact directory:

```bash
cd scripts/browser-acceptance
./node_modules/.bin/playwright install webkit
cd ../..
npm --prefix frontend run build
node scripts/browser-acceptance/self-test.mjs --browser webkit
webkit_artifacts=$(mktemp -d)
uv run --directory backend python ../scripts/browser-acceptance/run.py --browser webkit --artifacts "$webkit_artifacts"
```

CLI parsing rejects flag abbreviations, duplicate `--browser` flags, caller-defined
binaries, unknown engines, and missing WebKit binaries, failing closed with no
fallback between engines. The supervisor clears `browser-runtime.json` before
each phase, requires a fresh matching runtime file on phase success, and fails
closed on missing or cross-phase mismatched engine/version receipts. Default
Chromium receipts keep `browser.chromium` unchanged; WebKit receipts record the
launched version under `browser.webkit` alongside `browser.playwright`.

Existing failure guards remain unchanged: only `net::ERR_ABORTED` is exempt from
`errors.request`, and no WebKit `requestfailed` errors are suppressed or waived
pending actual WebKit run evidence. On WebKit only, when a phase fails solely due
to counted `requestfailed` events and every counted failure is a same-origin
non-navigation `GET` `fetch` with the same exact WebKit cancellation text
(`cancelled`, `Cancelled`, or `Load request cancelled`), `browser.mjs` reports
the corresponding fixed kebab-case failure code
(`webkit-requestfailed-same-origin-get-fetch-cancelled`,
`webkit-requestfailed-same-origin-get-fetch-cancelled-titlecase`, or
`webkit-requestfailed-same-origin-get-fetch-load-request-cancelled`) via
`requireCriterion` without altering the failing result, adding criteria, or
logging URLs, request details, or raw error strings; mixed or other failures keep
`unexpected-browser-network-or-runtime-error`. Desktop Playwright WebKit at a
390×844 viewport checks Apple's engine locally but is distinct from physical
iPhone Safari / iOS testing.

Cross-engine acceptance assertions stay condition-based without cancellation
waivers, sleeps, or production changes. In
`scoped-dashboard-filter-zero-reset-keyboard-route`, the journey verifies
observable intermediate workout-list and training-volume readiness—including the
single-row `Running` table, `Filtered period` summary, `Activity breakdown (1)`,
and `1 / 46 min / 8.5 km / 2,500 kJ` volume totals before applying `Strava`,
plus adjacent period, cleared-source, and reset transitions via public UI state
and `aria-busy` settlement—so rapid filter steps do not self-abort in-flight
`/api/dashboard/workouts` or `/api/dashboard/volume` reads. In
`zip-gps-part-bend-measure`, `assertBendReadout` checks
`.route-explorer-readout-meta` and `.route-explorer-readout-value` directly:
whitespace-normalized visible metadata and separate metric span `.innerText()`
values alongside exact DOM `textContent` (`12:03 → 8:03 · GPX track`, `4:00`,
`220 m`, `-2 m net elev.`) and literal `' · '` separators with no extra or
hidden nodes, vertical row ordering, full bounding-box containment, width
unclipped checks, and height unclipped checks whenever `overflowY` is
non-visible. This avoids WebKit's dropped space after a soft-wrapped separator in
joined `.innerText()` at 320 px / 200% text without relaxing real text or
layout checks. Historical Chromium and WebKit runs remain prior evidence only;
these harness updates have not yet been rerun against live browsers and require
fresh Chromium and WebKit acceptance runs to verify.

## Isolation and real lifecycle

The supervisor constructs a clean child environment, sets temporary database and
app-state paths, disables model autostart/stop, and caps ingestion at two workers.
The acceptance helper disables `.env` loading before application initialization,
denies `ProviderGateway` inference, and denies Python TCP/DNS egress and reads of
`.env` or `personal-assets`. `sitecustomize.py` applies this to the official
importer and spawned Python workers, failing closed if initialization fails.
Uvicorn uses asyncio so Python socket audit denial also covers asynchronous
connections. Browser routing allows only the exact loopback origin, blocks
WebSockets and service workers, and treats external requests, unexpected failed
requests, HTTP errors, console errors and uncaught page errors as failures.
Expected `net::ERR_ABORTED` cancellations when panels unmount are classified
separately from network faults. There are no scenario retries.

Recognized questions must not even attempt inference. The deliberately open-ended
question-provider fallback may reach the denial shim, which rejects it before
client/provider execution; all TCP/DNS/private-file attempts still fail. The
disposable Python self-test demonstrates each denial. The browser self-test
proves that a zero changed to missing, wrong identity, an injected 2000-pixel
element, and joined, short, gapless, jumping, reordered or annotated route
downloads are rejected by the actual acceptance assertions.

Native file input upload uses `POST /api/imports`, which launches the official
V2 `app.ingest.run` subprocess. No job state, importer, API response or frontend
is mocked. The job is identified through the public list after HTTP 202 rather
than relying on Chromium retaining POST bodies in its DevTools inspector cache.

For reconnect, cancellation and interruption, the repository's
`app.bench.corpus.write_corpus` generates its fixed-seed representative recipe:
500,000 records, 8,192 workouts, 180 days. This fixture is never fully imported
for acceptance: the real running job is cancelled or killed. State predicates
require `running`, a real start timestamp, zero reported progress, the matching
job in Settings and an enabled cancellation control before acting. A job that
finishes before an action fails acceptance; there is no artificial scheduling
barrier, estimated progress, product hook or fake job transition.

After navigation and reload discover the same running job, cancellation must
produce the durable cancelled state and retain the original dataset. A second
running import is interrupted by SIGKILL of the backend and its importer process
tree. A fresh process and fresh browser context must report the same durable job
as failed/interrupted, with useful retry guidance and no active cancel button.
The original dataset ID and known values must survive. This is a process-tree
crash, not power-loss simulation or the complete #164 activation-boundary matrix.

## Assertions and independent oracles

| Criterion                 | Executed public boundary and independent expectation                                                                                                                                                                                                                                                     |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Onboarding and import     | Empty `/api/status`, keyboard activation of Settings, native XML input, real terminal success, three workouts, coverage 1–10 Jun 2026, new `ds_` identity. Canonical fixture: `backend/tests/fixtures/sample.xml`.                                                                                       |
| Known values and identity | HTTP daily steps sum to 90,954; browser run, fresh official CLI run and API identity agree; duration is 45.5 minutes and renders as 46 min.                                                                                                                                                              |
| Scoping and recovery      | Dataset-anchored latest seven days, custom period, Running + Strava zero-result scope, independent HTTP zero-workout oracle, visible filter controls and keyboard Reset restore rows and clear URL scope.                                                                                                |
| Routes                    | XML is copied without GPX. Referenced-but-missing run GPX renders unreadable guidance; the strength workout without a reference renders route absence and XML-only/Settings instructions. Settings discloses companion-file limits.                                                                      |
| Route parts               | The included ZIP adds a generated ride with two parts 25 min and 2 km apart. Keyboard entry, all-parts and Part 2 facts, Home/End elapsed 0/1200 s, one overview stroke per part and the 500-point MultiLineString download must exclude the gap; the 45 km workout distance stays separate.             |
| Route bend measure        | Reselects Part 2 at 1440×900, checks Collapse/Measure/Escape focus, measures 151→101 (12:03 → 8:03, 4:00, 220 m recorded GPX, -2 m) in Overhead and 3D at -45° with SVG compass (+59.6° north) and Height ×17, repeats 2-point measure at 320 px with bounds, then restores All parts and 390×844.       |
| Sleep                     | Browser chat and fresh official CLI data agree; HTTP dashboard series match. Overlapping sources produce 7.5 h on 5 Jun and 7 h on 8 Jun, totaling 14.5 h; missing 6 Jun stays null. Dashboard stages total 14.5 h and bounded stage partitions render; unsupported interpretation is actionable.        |
| Unequal comparisons       | Browser/HTTP/CLI agree with independent fixture arithmetic: steps 30,800/3 vs 60,154/7; RHR 48.5 vs 51; HRV 38.9 vs 48.65. Observed/requested days are checked per row and rendered. Tone remains neutral. Missing prior periods stay null; the legacy workout comparison still returns one run vs zero. |
| Zero versus missing       | A second official generated corpus (four records, one workout, two days) replaces the sample through native upload. Its measured zero steps render numerically with 1/1 days; missing steps/RHR/HRV render as missing with 0/1 days and null deltas. HTTP/browser/fresh CLI identity and payloads agree. |
| Chat recovery             | Empty, ambiguous, unsupported sleep and denied provider outcomes preserve the original question and display recovery guidance; keyboard submit and answer expand/collapse work. Raw implementation content is rejected.                                                                                  |
| Layout                    | Real browser screenshots (Chromium by default; WebKit when requested locally) and overflow, visible-viewport phone navigation, control-clearance, and chart-gesture assertions at 1440×900 and 390×844 across 49 layout captures (36 prior plus 13 visible-viewport shots). Viewport emulation, not physical-phone acceptance. |

Readiness uses state predicates with deadlines. The only fixed browser wait is
300 ms for screenshot animation settling; no response-time or throughput claim is
made. Layout failures accumulate while lifecycle checks continue, and still make
the final command exit 1. Fatal prerequisite failures stop dependent scenarios.

### Expanded visible-viewport captures

The suite preserves all 36 earlier layout captures (with their original
`fullPage` settings) and adds 13 visible-viewport (`fullPage: false`) captures,
bringing the total to 49 layout captures alongside 38 additional phone
navigation, control-clearance, and chart-gesture checks:

- Onboarding: `onboarding-chat-phone-viewport` (first-ever Chat welcome),
  `onboarding-settings-phone-viewport` (onboarding Settings).
- Chat and workouts: `steps-starter-phone-viewport` (daily-steps starter),
  `steps-trend-phone-viewport` and `steps-trend-desktop` (daily-steps trend),
  `workout-phone-viewport` (workout answer), `average-steps-phone-viewport`
  (saved average steps answer), `clarification-draft-phone-viewport`
  (clarification draft).
- Dashboard, diagnostics, and Settings: `dashboard-all-desktop` (Dashboard All
  range), `dashboard-average-phone-viewport` (Dashboard average view),
  `dashboard-average-answer-phone-viewport` (Dashboard average opened answer),
  `diagnostics-viewport-phone` (Diagnostics), `active-import-phone-viewport`
  (active import in Settings).

The historical 47-criterion Chromium receipts recorded below (`0cf870f`,
PR #212, and `5c21941`) predate both this 49-layout phone-viewport expansion
and optional local WebKit support; full independent Chromium and WebKit
acceptance runs on the updated suite are required separately.

## Original local receipt and discovered blocker

23 October 2026 local macOS run against product code `51bc6dc`, checked out at
parent documentation head `e33545b3885542ed9e056c764d5339b5f369ef06`:
Python **3.12.11**, Node **20.20.2**, Playwright **1.63.0**, bundled Chromium
**153.0.8010.12**. `run.py` completed both phases and exited **1**, correctly
retaining the following product failure:

- `layout-active-import-phone`, `layout-cancelled-import-phone`, and
  `layout-recovered-job-phone` are false. At 390 px, Settings' XML import
  instructions contain the unbroken token
  `EXPORT_PATH=/path/to/apple_health_export/export.xml`; the document/screenshot
  extends to **451 px**. Reproduce by opening Settings at 390×844, before or
  after a synthetic import. The `<code className="block rounded bg-gray-50 px-1">`
  in `frontend/src/components/settings-view.tsx` needs a product-owned fix.

All other recorded layout and functional criteria passed, including real
reconnect/cancel, backend SIGKILL exit **-9**, durable recovery, analytics oracles,
zero/missing rendering, no browser errors/external requests, no backend TCP/DNS or
private-file attempts, denied provider execution and verified process cleanup.
No application file was changed to bypass the failure. The failing assertions
remain enabled for the parent to replay after its authorized frontend repair.

Validation commands: Node syntax checks, Python compilation, helper Ruff
lint/format, `actionlint .github/workflows/ci.yml`, browser sensitivity self-test,
Python safety self-test, production build and `make check` exited **0**. The
isolated browser-tooling `npm audit --json` exited **0**, zero findings. The
frontend install still reports the parent's existing seven dependency findings;
this change does not alter, suppress or dispose of them. Broad backend coverage
was not rerun for this test-only change.

## CI and parent handoff

### Combined parent replay — local PASS

The original overflow assertions remain enabled. Parent commit
`0cf870fbf531472f40c8cf6ed1bd2667664f35dd` wraps the displayed Settings command
with `break-all`; command text and import behavior are unchanged. It also includes
the explicit chart-loading repair. After rebuilding, the same supervisor passed
**all 47 criteria**, exit **0**, in 26.31 seconds on macOS, Python 3.12.11,
Node 20.20.2 and bundled Chromium 153.0.8010.12/Playwright 1.63.0. Journey and
recovery exited 0; the deliberately killed backend exited -9. Process and temporary
storage cleanup passed. The exact-head receipt and synthetic screenshots are
archived locally under `/tmp/tti-final-20261023/browser-0cf870f/`.

The parent inspected recovered-job and comparison phone screenshots. Settings
fits 390 px with its recovery instructions and controls visible; the complete
comparison question, measured values, coverage and neutral changes remain readable.
This is desktop Chromium at a phone viewport, not a physical-phone test.

At the same product head, affected Settings tests, full frontend coverage
(222 tests), `make check`, production build, actionlint and both sensitivity/safety
self-tests exited 0. Browser-tooling audit exits 0 with no findings. The complete
backend/coverage gate had already passed on identical backend source (995 tests;
89.30% overall, 91.55% ingestion, 85.32% LLM). An initial parent run's global
`TTI_LOCAL_AUTOSTART=0` override contradicted four mocked-autostart unit tests;
the failed receipt is archived, and removing that override passed all 27 lifecycle
unit tests and the full gate without test or application changes.

No timing qualification is inferred from this functional run. Quiet paired chart
requalification, actual Ubuntu execution, final review and merged-main acceptance
remain separate requirements.

### Hosted qualification

`ubuntu-browser-acceptance` is an independent, 15-minute Ubuntu 24.04 job. It installs
both existing application locks and the separate browser lock, audits the browser
package, caches and installs the locked Chromium headless shell, verifies library
availability through an actual launch, checks syntax/sensitivity, builds the production frontend and
runs the same supervisor. An `always()` step provides a setup-failure receipt if
the harness could not start; another uploads only PNGs and the sanitized receipt
for seven days. Existing macOS lifecycle, Ubuntu test/coverage/build and weekly
audit gates are unchanged.

The `5105dc5` CI attempt reached the unchanged 15-minute limit: browser/dependency
provisioning consumed 14m22s, dominated by slow Azure Ubuntu mirror downloads, and
the actual journey was cancelled after 21 seconds. This is a failed/incomplete
receipt, not accepted Linux evidence. GitHub's check annotation explicitly reports
the maximum execution time (run `39832338300`, job `120011437502`).

Hosted browser setup now pins Ubuntu 24.04, caches the exact lock-selected browser
revision, installs only the headless Chromium shell actually used by the harness,
and launches it to validate the runner's libraries. Host validation is not disabled:
missing libraries or a failed launch fail the job before acceptance. This avoids
unconditional package upgrades/font downloads on the hosted image. Fresh or local
Ubuntu installations may still need the documented `install --with-deps` command.
The complete browser scenarios, artifact policy and 15-minute limit are unchanged.
Actual success on the updated workflow remains required.

Earlier PR #212 and `5c21941` Linux receipts passed all 47 criteria at their recorded
sources. They do not qualify the cancelled `5105dc5` attempt or this changed setup.
Actual updated-head Ubuntu execution remains required; local launch/static checks
are not Linux acceptance. The parent retains the current artifact/check receipt,
independent review and actual-main qualification before issue or gate completion.
