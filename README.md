# Talk to It

**Explore your Apple Health export in plain English, on your own computer.**

Talk to It imports an Apple Health ZIP or XML into a local DuckDB database so you can ask plain-English questions in Chat, inspect interactive workout routes, and track steps, activity rings and training volume on Dashboard. Built-in questions and the synthetic demo run locally with no model download, API key or personal export.

[Try the demo](#try-the-demo) · [Import your data](#import-your-data) · [Using the app](#using-the-app) · [Privacy](#privacy) · [Contributing](CONTRIBUTING.md) · [Developer guide](docs/ENGINEERING.md)

<p align="center">
  <a href="docs/images/chat-run-phone.png"><img src="docs/images/chat-run-phone.png" width="31%" alt="Chat answer to Show my last run showing a 46-minute, 8.5 km run on 5 June 2026 with heart rate, energy, elevation gain and an Open workout details link"></a>
  <a href="docs/images/chat-steps-phone.png"><img src="docs/images/chat-steps-phone.png" width="31%" alt="Chat answer to Show my daily steps this month showing ten daily totals and 10,100 steps selected on 10 June 2026"></a>
  <a href="docs/images/dashboard-phone.png"><img src="docs/images/dashboard-phone.png" width="31%" alt="Dashboard showing 65,221 steps for 4–10 June 2026, 10,100 steps on 10 June, Draft in Chat and Activity Rings"></a>
</p>

*Synthetic ten-day demo (`make demo`, 1–10 June). Ask **Show my last run** to inspect the 5 June 8.5 km run and open its workout details. Ask **Show my daily steps this month** to step through daily totals ending at 10,100 on 10 June. Switch to **Dashboard** to see the 65,221 seven-day total for 4–10 June alongside Activity Rings, or choose **Draft in Chat** to prefill an average-steps question. Select any screenshot to open the full PNG.*

## Try the demo

Run the local synthetic demo on macOS or Linux with Bash, Make, [uv](https://docs.astral.sh/uv/), Python 3.12+ and Node 20.x (at least 20.19, with `npm` running on that Node 20 runtime). If another Node version is first on `PATH`, switch with your version manager (such as `nvm install`) or prepend your Node 20 `bin` directory before `make install`. An authenticated GitHub CLI (`gh auth login`) is only needed for the clone command below. If you already have the source, start from the repository root at `make install` with no GitHub account required.

Both demos load temporary synthetic data through the real importer and need no personal export, API key or model download. Each blocks model calls, changes to settings and additional imports.

```sh
gh repo clone Collaboration95/talktoit
cd talktoit
make install
make doctor
make demo
```

Open the printed loopback URL. The ten-day demo covers 1 to 10 June with three workouts and two saved GPS routes, including the 5 June run. Press Ctrl-C to stop the demo and remove its temporary database and history.

1. Ask **Show my last run** to see the 46-minute, 8.5 km run on 5 June, or ask **Show my daily steps this month** (10,100 steps on 10 June) and switch to **Dashboard** to see the 65,221 seven-day total for 4–10 June and **Draft in Chat**. Ask **Show my last 5 workouts** (in the ten-day demo this lists all three sessions), open any workout by title, or filter by activity and source in **Dashboard** under **All**.
2. From the 5 June run, choose **Open workout details** and **Expand route** (shown as an icon on a phone). Drag to rotate, try **Overhead** (**2D** on narrow screens), or play the 20-second tour. Watch the marker pause halfway through. The hatched band shows two minutes of samples at the same location.
3. Tap the elevation profile, choose **Measure**, then tap another point. Read the elapsed time, distance and net elevation change for the yellow section. Choose **Height ×20** to see the same section at **×1**. The recorded elevation and measurements stay the same. **Clear** leaves the second point selected. Press **Esc** twice to return to chat.

![3D route and linked elevation profile with the section from 10:51 to 30:34 highlighted in yellow](docs/images/route-explorer.png)

*The yellow section of this synthetic 8.5 km run covers 3.6 km in 19 min 43 s, including two minutes at the same location (hatched band). It ends 35 m lower than it starts. This view exaggerates height 20×.*

<details>
<summary>Follow a measurement from Chat to Dashboard on desktop (ten-day demo)</summary>

These desktop screenshots and **All** totals come from the ten-day demo (`make demo`). Ask **Show my daily steps this month**. Use the arrows above the chart to move between days. The demo ends on 10 June, with 10,100 steps that day. Step totals include all sources, so two devices can count the same steps.

![A chat answer with ten daily step totals and 10 June selected](docs/images/daily-steps.png)

Open **Dashboard** and choose **All**. The steps card shows the same 10,100 steps on 10 June and a total of 65,221 for 4–10 June. The workout summary covers 1–10 June. Two of the three workouts recorded a distance.

![Dashboard with 65,221 steps over seven days, activity rings for 10 June and 53.5 km from two workouts](docs/images/dashboard.png)

</details>

For a 94-day synthetic dataset covering 9 March to 10 June (44 workouts and four saved GPS routes, including the 5 June run), run the history demo instead.

```sh
make demo-history
```

Ask **Top 5 runs by distance** to see runs from 11.4 km on 17 May down to 8.0 km. Ask **Compare my training this month vs last month** to compare June's 3 sessions through 10 June against May's 16. Ask **Average daily steps from 19 May 2026 to 25 May 2026** to see 8,937 steps per day with readings (53,622 steps over six days). The recorded zero on 19 May counts, while 20 May has no reading and is left out.

## Import your data

In Health on your iPhone, tap your profile picture and choose **Export All Health Data**. Transfer the ZIP to your computer and keep it outside the repository. For a second export, [choose separate storage](#keeping-a-second-export-separate) before starting the app.

1. Run `make run` and open [127.0.0.1:8000](http://127.0.0.1:8000).
2. In **Settings**, select the original ZIP or an unpacked `export.xml`.
3. To explore routes, choose the ZIP and check **Include GPS routes**. This saves up to 500 locations per workout in your local health database, with elevation and elapsed time when available. The checkbox starts off, and raw GPX files are not retained.
4. Select **Import health data**. A new import replaces active data only when it succeeds, and your original export stays unchanged. After it finishes, try “Show my last workout” in Chat or open a workout in Dashboard.

You can also import from the terminal before starting the app. Omit `INCLUDE_ROUTES=1` to skip GPS samples from the ZIP.

```sh
make ingest EXPORT_PATH="/path/to/Health export.zip" INCLUDE_ROUTES=1
make run
```

New imports keep route annotations out of workout details and workout elevation. Selecting a ZIP still sends the whole ZIP to the computer running Talk to It, while GPX coordinate inclusion is controlled independently by **Include GPS routes** or `INCLUDE_ROUTES=1`. This protects new imports only. If a prior import mixed route annotations into the workout details, import the original export again to rebuild corrected results.

For an unpacked export, `make ingest EXPORT_PATH=/path/to/apple_health_export/export.xml` reads routes on demand. Keep the `workout-routes` folder beside the XML. A browser upload of XML alone has no access to companion files.

In **Settings**, you can check local storage counts and clear cached answers, chat history, diagnostics or imported health data independently after confirmation. Removing imported health data keeps chat history and settings separate.

## Using the app

### Chat and history

Starter questions use the dates available for each measurement. A gap in a chart means that period has no usable reading, separate from a recorded zero. Relative dates such as “this week” use the latest date in the import. Supported questions run through local rules, including recent workouts, rankings, daily trends, sleep summaries and two-period comparisons. For open-ended questions, see [provider choice](#provider-choice) and [privacy](#privacy) before enabling a model.

Open a workout directly from a chat answer or ranking, or use **Copy summary** to copy the dates, values and coverage caveats (if clipboard access is blocked, the same text is selected for manual copying). Unsent drafts stay recoverable if you switch tabs or conversations.

To find an earlier answer, search **Recent** or **Archived** in the Chat sidebar. On a phone, open **History** first. Search looks in titles, questions and saved answer text. Choose **Restore** to return an archived conversation to **Recent**.

### Workout routes

Routes with complete, varying elevations support 3D with a linked elevation profile, compass and a **Height** toggle to switch between exaggerated and true-scale (**×1**) elevation. Other usable tracks open overhead. A track saved in separate parts opens on an overview of all parts. Choose a part in **Route view** to explore it.

The tour follows recorded time when every point has a valid timestamp in order. Otherwise it follows distance, as on the demo ride. GPS track length is shown separately from workout distance because GPS jitter and gaps can differ from the recorded workout total. GeoJSON downloads contain only the two-dimensional track. Treat these coordinates as private.

### Dashboard and diagnostics

**Dashboard** pairs a weekly step chart (tap, scrub or step through individual days with recorded coverage) with activity rings, training volume noting how many sessions contributed each measurement, and a filterable workout calendar and journal. **Diagnostics** shows local request status, latency and a redacted export stored only on your computer, with no prompts, health values, routes or files.

### Phones, touch and larger text

On portrait phones, **Chat**, **Dashboard**, **Diagnostics** and **Settings** sit in a bottom navigation bar. When text is enlarged, navigation switches to a **Menu** disclosure so controls stay readable.

In **Chat** on narrow screens, the question box stays clear of the bottom bar and orientation changes, and **History** opens saved conversations on demand. Inline phone routes use compact labels (**2D** for **Overhead** and an icon for **Expand route**) with larger touch controls. Scrolling past a trend chart or route keeps the inspected date or point selected, and the weekly chart stays legible in forced-colors mode.

### Terminal CLI

The terminal CLI uses the same local query and orchestration path as the web app and needs no running server. Passing `LOCAL=1` keeps a session local without changing saved provider settings.

```sh
make run-cli INTERACTIVE=1 LOCAL=1
make run-cli LOCAL=1 QUESTION="Show my last run"
make run-cli LOCAL=1 QUESTION="Show my last run" JSON=1
make status
make diagnostics
```

See the [terminal guide](docs/LOCAL_CHAT_LOOP.md) for local model selection, piping, follow-up flags and cache controls.

## Provider choice

**You can start without a model.** Questions such as “Show my last run” and “Show daily steps over the last 7 days” use local rules and DuckDB. The app answers those directly, even with Groq selected.

For other wording, choose a provider in **Settings → Provider preferences**. The choice is stored in local SQLite and applies to the next question. Upgrades keep saved settings. Check them before asking about sensitive data.

- **Local (LiteRT)** is the default. It runs LiteRT-LM on this computer. If you already have LiteRT-LM installed, you can download the default model with the command below. The download requires network access.
- **Groq** requires an explicit remote mode and, for built-in Groq (`api.groq.com`), a usable `LLM_API_KEY` (or `GROQ_API_KEY`) set where Talk to It runs or in a matching `.env` file. Without a key, requests to built-in Groq are blocked before sending, built-in questions still work, and you can switch to **Local (LiteRT)** in **Settings → Provider preferences** (or pass `LOCAL=1` to `make run-cli`). Checking for a key does not verify that the credentials are valid. Custom OpenAI-compatible endpoints are allowed without a key, so leaving `LLM_API_KEY` unset does not turn off sharing once a remote mode is enabled. Review what the selected mode shares below.

```sh
litert-lm import --from-huggingface-repo litert-community/gemma-4-E2B-it-litert-lm gemma-4-E2B-it.litertlm gemma4-e2b
```

### Running LiteRT-LM

With **Local (LiteRT)** selected, the backend tries to start the installed server at startup. If the runtime or model is missing, you can still ask supported questions. See the [terminal guide](docs/LOCAL_CHAT_LOOP.md#local-model-selection) for selecting an installed model.

Run `TTI_LOCAL_AUTOSTART=0 make run` for manual control in Settings. The app keeps its server running across backend restarts by default. Set `TTI_LOCAL_STOP_ON_EXIT=1` to stop the server the app started on exit. Logs and the process ID live next to `TTI_APP_STATE_PATH` (`backend/data/` by default).

## Privacy

Imports, saved conversations and cached answers are local files. Treat them and downloaded routes as private. The demo keeps a separate temporary store. No account is required. `make dev`, `make run` and `make run-monitor` bind to loopback (FastAPI on `127.0.0.1`) and disable Uvicorn access logs so local searches stay out of terminal output.

**Local (LiteRT)** uses a loopback endpoint, by default `http://127.0.0.1:9379/v1`. Both local and hosted chat bypass environment proxies and refuse redirects. Local model checks use the same safeguards. For **Groq**, the selected mode controls what the app can send to the configured endpoint when local rules cannot answer a question.

| Groq mode | What the provider can receive |
| --- | --- |
| `local_only` (default) | No provider requests. |
| `remote_planning` | The question, date coverage, available metrics and workout types, and tool definitions. |
| `remote_planning_and_narration` | The planning request above. For eligible answers, a second request with the question, tool name and a compact selection of rounded facts. |

The app excludes raw records and GPS geometry from these projections. **Anything you type in the question can still be shared in remote modes.** Requests to built-in Groq (`api.groq.com`) also require a usable API key, while enabled custom OpenAI-compatible endpoints can receive those requests without one. To force a local terminal session without changing saved settings, run `make run-cli INTERACTIVE=1 LOCAL=1`.

## Configuration

Set startup options in the shell that starts the app. Saved values in **Settings → Provider preferences** take precedence over the corresponding startup defaults. API keys never persist in saved settings. For `LLM_API_KEY` (`GROQ_API_KEY`), `LLM_MODEL` (`GROQ_MODEL`), `LITERT_MODEL` and loopback `LITERT_BASE_URL`, the app checks the process environment first, then `.env` in the project root, then `backend/.env`. In a `.env` file, `LLM_BASE_URL` or `GROQ_BASE_URL` only limits which destination that file's key can match and never selects the hosted destination. Every other option comes from the process environment only, including `TTI_PROVIDER` (or legacy `TTI_LLM_PROVIDER` only when `TTI_PROVIDER` is unset) and `TTI_PROVIDER_MODE`. Ambient `OPENAI_API_KEY` and `OPENAI_BASE_URL` values are ignored. Restart the backend after changing a file.

See [the example configuration](.env.example) for the supported entries. Without a URL entry in the same file, a file key matches only the default Groq endpoint. To use a custom hosted URL, set it in Settings or the process environment. A configuration file alone cannot enable remote processing.

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `EXPORT_PATH` | for `make ingest` | — | Path to your Apple Health ZIP or XML |
| `TTI_IMPORT_MAX_BYTES` | no | `2147483648` | Limit for a browser upload, a ZIP and its expanded XML, applied separately. Set in the process environment. |
| `TTI_PROVIDER` | no | `local` | Choose `local` for **Local (LiteRT)** or `groq` for **Groq** (process environment only, legacy alias `TTI_LLM_PROVIDER` only when `TTI_PROVIDER` is unset). |
| `TTI_LOCAL_AUTOSTART` | no | `1` | Start the owned `litert-lm serve` on backend startup when the effective provider is `local`. Set to `0` for manual Start/Stop only. |
| `TTI_LOCAL_AUTOSTART_TIMEOUT_SECONDS` | no | `3` | Bounded wait for the local server to become healthy at startup. |
| `TTI_LOCAL_STOP_ON_EXIT` | no | `0` | Set to `1` to stop the owned local server when the backend exits. Default leaves it running so restarts keep the model warm. |
| `LLM_API_KEY` | built-in Groq remote modes | — | API key for Groq or a compatible hosted endpoint (alias `GROQ_API_KEY`). Required before sending to built-in Groq (`api.groq.com`), optional for custom OpenAI-compatible endpoints. Never saved in Settings. |
| `LLM_BASE_URL` | no | `https://api.groq.com/openai/v1` | Hosted endpoint when set in the process environment (alias `GROQ_BASE_URL`). In a file this only limits where that file's key can be sent and never selects the hosted destination. |
| `LLM_MODEL` | no | `llama-3.3-70b-versatile` | Groq model name (alias `GROQ_MODEL`) |
| `LITERT_BASE_URL` | no | `http://127.0.0.1:9379/v1` | LiteRT-LM loopback base URL |
| `LITERT_MODEL` | no | `gemma4-e2b` | LiteRT-LM model name |
| `LITERT_SERVE_CMD` | no | `litert-lm serve …` | Override LiteRT serve command (e.g. custom binary path). Falls back to `~/litert-lm/.venv/bin/litert-lm`. |
| `TTI_INGEST_WORKERS` | no | `auto` | V2 worker count, with explicit values clamped to 1–8. |
| `TTI_INGEST_FALLBACK_LEGACY` | no | `0` | Set to `1` to retry with the legacy parser if V2 compatibility checks fail. |
| `TTI_PROVIDER_MODE` | no | `local_only` | Controls which requests a hosted provider can receive (process environment only). See [Privacy](#privacy). |
| `TTI_PROVIDER_TIMEOUT_SECONDS` | no | `15` | Time limit for each planning or narration stage, including the queue, retries and pauses between attempts. |
| `TTI_PROVIDER_MAX_RETRIES` | no | `2` | Maximum retries for transient failures within the same time limit. |
| `TTI_PROVIDER_CIRCUIT_FAILURE_THRESHOLD` | no | `3` | Transient failures before temporary circuit open |
| `TTI_DB_PATH` | no | `backend/data/health.duckdb` | DuckDB health database path (generations live in a sibling `<name>.datasets` directory). Use an absolute path. |
| `TTI_APP_STATE_PATH` | no | `backend/data/app_state.sqlite` | SQLite app-state path for conversations, saved views, cache, provider preferences and diagnostics. Use an absolute path. |
| `TTI_INGEST_SHARDS` | no | `<TTI_DB_PATH>.datasets/shards` | Optional parent directory for temporary V2 Parquet shards during ingestion. Use an absolute path. |

### Keeping a second export separate

Point both `TTI_DB_PATH` and `TTI_APP_STATE_PATH` to a fresh absolute directory outside the repository. Changing only `TTI_DB_PATH` keeps the existing SQLite history and preferences, and relative paths resolve under `backend/` because `make` runs `uv run --directory backend`.

Stop any app on `127.0.0.1:8000` first. The subshell keeps overrides local, skips `make run` if `make ingest` fails, and sets `TTI_LOCAL_AUTOSTART=0` to prevent automatic LiteRT startup on launch only. `TTI_INGEST_SHARDS` and `INCLUDE_ROUTES=1` are optional.

```sh
(
  STORE="/path/to/second-store"
  export TTI_DB_PATH="$STORE/health.duckdb"
  export TTI_APP_STATE_PATH="$STORE/app_state.sqlite"
  export TTI_INGEST_SHARDS="$STORE/shards"
  export TTI_LOCAL_AUTOSTART=0

  make ingest EXPORT_PATH="/path/to/second-export.zip" && make run
)
```

Pass the same `TTI_DB_PATH` and `TTI_APP_STATE_PATH` whenever you reopen that dataset with `make run` or `make run-cli`. Leave both unset to return to your default `backend/data/` workspace.

## Development

Run `make` to see the command list. `make install`, `make demo`, `make demo-history`, `make doctor` and `make check-local` run a read-only Node 20.19+ preflight (`scripts/doctor.sh`, also checking `npm` on Node 20 for `install`, `demo`, `demo-history` and `doctor`) before mutating or building. `make install` then syncs the lockfiles and replaces `frontend/node_modules` via `npm ci`.

| Task | Command |
| --- | --- |
| Check local prerequisites | `make doctor` |
| Run FastAPI and Vite with hot reload | `make dev` |
| Serve the built app with peak memory reports | `make run-monitor` |
| Check uncommitted app, test, Python script and `.mjs` syntax edits | `make check-local` |
| Check one area | `make check-backend`, `make check-frontend` or `make check-scripts` |
| Run static checks and version sync | `make check` |
| Run all checks, tests and coverage gates | `make check-full` |
| Test the demo after a production build | `uv run --directory backend pytest ../scripts/test_demo.py -n 0 --no-cov` |

See [CONTRIBUTING.md](CONTRIBUTING.md) for the contributor quickstart, plus the [local chat guide](docs/LOCAL_CHAT_LOOP.md), [API contract](docs/SPEC.md) and [engineering guide](docs/ENGINEERING.md) for provider setup, testing and architecture. Run `make verify-headless` for focused API and rendering checks.

## License

MIT
