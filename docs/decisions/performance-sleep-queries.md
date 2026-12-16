# Sleep query performance evidence

## Decisions and measured tradeoff

Daily and multi-day sleep trends use the single UTC interval sweep from `97b5c09` in `get_sleep_trend`. It fetches start-ordered rows from DuckDB, assigns each local Singapore start bucket once per day boundary, and merges overlaps in UTC without a row-count probe threshold.

Sleep stage summaries use the DuckDB window summary from `eecc74e` in `get_sleep_stages_summary` and `get_sleep_stages`. Moving microsecond union math into SQL shrinks stage data transfer from raw sleep rows to at most four summary rows.

In fresh alternating runs on clean 2024 synthetic inputs, integrated `392bea4` cuts median `get_sleep_trend` latency by `2.12x` at 512 rows, `4.86x` at 22,000 rows, and `5.39x` at 125,000 rows versus `bc12cfb`. On warm synchronous `get_sleep_stages`, `392bea4` speeds up 22,000 rows by `2.19x` and 125,000 rows by `3.77x` versus `77cea1d`, trading `0.64 ms` higher median latency at 512 rows for those larger wins.

Integrated `eecc74e` keeps the SQL stage-union approach from the earlier local-only `cb4cd90` experiment while building on the `97b5c09` UTC trend path and centralizing out-of-range timestamp recovery in `get_data_profile`.

## Scope and correctness boundaries

Fresh measurements compare reachable Git commits (`bc12cfb`, `77cea1d`, and `392bea4`) on clean 2024 synthetic inputs where compared revisions return equivalent outputs. Historical comparisons come from earlier local-only archives (`826ea48` and `cb4cd90`) that are not reachable from `HEAD` and are separated below.

Behavioral fixes are separate from speedups and are excluded from timing comparisons.

- `97b5c09` computes UTC elapsed sleep coverage across pre-1982 Singapore clock changes instead of subtracting same-`ZoneInfo` aware local timestamps, which returned wall-clock differences across offset shifts.
- `eecc74e` compares exact microsecond unions of labeled stages against their combined union before rounding so an enveloping unstaged `Asleep` span cannot mask a Core, Deep, or REM conflict, and tightens label matching and invalid-end checks in SQL.
- Numeric metric trends, date-line fixes, real user imports, HTTP latency, CI gating, and medical interpretation are outside this note.

## Fresh alternating evidence (reachable revisions)

Fresh runs executed `bench_sleep_queries.py` on Python `3.12.11`, DuckDB `1.5.4`, one DuckDB thread, macOS `arm64`, an indexed in-memory DuckDB table, and isolated temporary SQLite app state. The 30-day Singapore window (`2024-01-01` to `2024-01-30`) seeds overlapping 8-row sleep blocks across 29 populated days and leaves `2024-01-30` empty.

Each 8-row block totals 72 seconds in `get_sleep_trend` (which counts all sleep categories including `Awake`) and 60 seconds asleep in `get_sleep_stages` (20 seconds Core, 14 seconds Deep, 16 seconds REM, plus 10 non-overlapping seconds of unstaged `Asleep`, excluding `Awake`).

Each pair alternated fresh subprocesses in balanced `A B B A A B B A` order with one warmup and five timed `perf_counter_ns` samples per process, producing 20 pooled warm samples per revision and size. Every subprocess verified SHA-256 hashes of both imported modules (`app/db/queries.py` and `app/api/dashboard.py`) against the requested Git blobs.

Oracle checks ran outside the timer on every warmup and timed call, requiring exact daily buckets, an empty `2024-01-30`, and daily values within `1e-12` for trend, plus exact `total_asleep_hours`, `stages_hours`, and `stage_data_available` for stages. Cross-version parity required an identical `output_sha256` across all eight runs (full serialized `TrendChartData` JSON for trend, and canonical JSON of those three stage fields for stages). Ratio = baseline median / integrated median.

### Direct `get_sleep_trend` (`day`), `bc12cfb` vs `392bea4`

| Records | `bc12cfb` median (min–max, ms) | `392bea4` median (min–max, ms) | Ratio |
| --- | ---: | ---: | ---: |
| 512 | 0.958 (0.841–1.387) | 0.452 (0.396–1.130) | 2.12x |
| 22,000 | 26.653 (26.083–32.533) | 5.479 (5.067–8.305) | 4.86x |
| 125,000 | 157.745 (146.882–217.893) | 29.267 (27.837–44.725) | 5.39x |

### Full synchronous `get_sleep_stages` (warm context, no HTTP), `77cea1d` vs `392bea4`

| Records | `77cea1d` median (min–max, ms) | `392bea4` median (min–max, ms) | Ratio |
| --- | ---: | ---: | ---: |
| 512 | 1.312 (1.056–4.970) | 1.952 (1.564–3.244) | 0.67x |
| 22,000 | 13.812 (12.418–29.793) | 6.308 (5.468–10.217) | 2.19x |
| 125,000 | 97.057 (87.594–151.800) | 25.767 (25.051–29.438) | 3.77x |

Single-machine jitter produced isolated multi-millisecond spikes at 512 and 22,000 rows and wide upper tails on 125,000-row baseline runs. These local measurements document observed behavior and are not CI gates.

## Historical selection evidence (local-only archives)

Earlier selection experiments used different harnesses and local-only commits (`826ea48` and `cb4cd90`) that are not reachable from `HEAD`, so they cannot be reproduced from a clean checkout.

### Historical direct `get_sleep_trend`, `bc12cfb` vs `97b5c09` vs local-only `826ea48`

The archived 2024 trend run rotated all six orderings of the three versions in one single-thread DuckDB process and checked exact serialized JSON equality on every call. Sleep-only unindexed cases (`empty` through `disjoint`) queried a 30-day window (`2024-01-01` to `2024-01-30`) with 18 samples per version, while indexed mixed-record cases used a 500,000-record corpus across 180 days (125,000 sleep rows) for either the final 30 days (22,216 eligible intervals, 12 samples per version) or all 180 days (125,000 eligible intervals, 6 samples per version).

The saved archive omitted machine details, runtime versions, run dates, and source file hashes, so those revision labels cannot be authenticated against recorded file digests. All timing values below are medians in milliseconds.

| Case | Granularity | Window and layout | Eligible | `bc12cfb` median (ms) | `97b5c09` median (ms) | `826ea48` local-only median (ms) |
| --- | --- | --- | ---: | ---: | ---: | ---: |
| `empty` | day | 30d sleep-only unindexed | 0 | 0.207 | 0.208 | 0.184 |
| `few` | day | 30d sleep-only unindexed | 9 | 0.253 | 0.255 | 0.219 |
| `ordinary` | day | 30d sleep-only unindexed | 512 | 0.876 | 0.425 | 0.857 |
| `crossover` | day | 30d sleep-only unindexed | 2,048 | 3.046 | 0.891 | 3.066 |
| `above` | day | 30d sleep-only unindexed | 2,049 | 3.133 | 0.958 | 2.551 |
| `disjoint` | day | 30d sleep-only unindexed | 22,216 | 29.148 | 5.593 | 8.977 |
| `seed137` | day | 30d 500k mixed indexed | 22,216 | 31.037 | 6.813 | 8.159 |
| `seed271` | month | 30d 500k mixed indexed | 22,216 | 50.823 | 8.250 | 8.050 |
| `all137` | day | 180d 500k mixed indexed | 125,000 | 164.777 | 26.747 | 34.597 |

`97b5c09` was chosen over local-only `826ea48` because the single UTC sweep avoided a 2,048-row probe cutoff and a fixed-offset SQL assumption while staying faster across `512`, `2,048`, `2,049`, `22,216`, and `125,000` daily intervals. On `0` and `9` rows, `bc12cfb` and `97b5c09` stayed within `0.002 ms`, while `826ea48` measured slightly lower on those tiny inputs and on `seed271` monthly grouping (`8.050` vs `8.250 ms`).

### Historical stage endpoint, `77cea1d` vs local-only `cb4cd90`

The archived stage captures ran sequentially on Python `3.12.11`, DuckDB `1.5.4`, and one thread with verified source hashes, collecting 7 dashboard-cache clears ("cold") and 14 warm samples per size. Selected normal stage totals agreed (`total_asleep_hours`, `stages_hours`, and `stage_data_available`), rather than full responses.

Those saved stage files omitted workload dates or range, run dates, and generator seed, so their synthetic date window cannot be assumed to match 2024. Execution was non-interleaved, "cold" cleared only the in-process dashboard cache on the same in-memory connection, and all timing values below are medians in milliseconds.

| Records | `77cea1d` warm median (ms) | `cb4cd90` warm median (ms) | `77cea1d` cold median (ms) | `cb4cd90` cold median (ms) |
| --- | ---: | ---: | ---: | ---: |
| 512 | 1.261 | 1.553 | 2.084 | 2.459 |
| 22,000 | 14.215 | 6.810 | 15.093 | 7.739 |
| 125,000 | 90.425 | 30.565 | 100.988 | 31.795 |

## Reproducing fresh measurements

Install the locked backend environment from the repository root if starting from a clean checkout.

```sh
uv sync --directory backend --dev --locked --python 3.12
```

Run the current checkout independently with no Git history required.

```sh
backend/.venv/bin/python backend/tests/bench/bench_sleep_queries.py
```

Run the balanced `A B B A A B B A` comparison across reachable revisions `bc12cfb`, `77cea1d`, and `392bea4` from the repository root. The snippet extracts each revision into a self-cleaning temporary directory, verifies SHA-256 digests of both imported modules against the Git blobs, checks per-size output parity across all eight runs (including under `PYTHONOPTIMIZE=1`), and prints pooled 20-sample medians, min–max spreads, and ratios to stdout. Rerun timings naturally vary across machines and runs.

```sh
backend/.venv/bin/python - <<'PY'
import hashlib, io, json, statistics, subprocess, sys, tarfile, tempfile
from pathlib import Path

FILES = ("app/db/queries.py", "app/api/dashboard.py")
PAIRS = (("trend", "bc12cfb", "392bea4"), ("stages", "77cea1d", "392bea4"))
revs = sorted({r for _, a, b in PAIRS for r in (a, b)})

def blob_sha(rev, rel):
    raw = subprocess.run(["git", "cat-file", "blob", f"{rev}:backend/{rel}"], check=True, capture_output=True).stdout
    return hashlib.sha256(raw).hexdigest()

expected = {r: {f: blob_sha(r, f) for f in FILES} for r in revs}
with tempfile.TemporaryDirectory(prefix="tti-sleep-repro-") as tmp:
    root = Path(tmp)
    for r in revs:
        blob = subprocess.run(["git", "archive", r, "backend/app"], check=True, capture_output=True).stdout
        with tarfile.open(fileobj=io.BytesIO(blob)) as tf:
            tf.extractall(root / r, filter="data")
    for op, a, b in PAIRS:
        pooled, digests, scopes = {a: {}, b: {}}, {}, {}
        for r in (a, b, b, a, a, b, b, a):
            cmd = [sys.executable, "backend/tests/bench/bench_sleep_queries.py", "--op", op, "--app-root", str(root / r / "backend")]
            data = json.loads(subprocess.run(cmd, check=True, capture_output=True, text=True).stdout)
            if data["source_sha256"] != expected[r]:
                raise RuntimeError(f"source hash mismatch for {r}")
            for row in data["results"]:
                n = row["records"]
                pooled[r].setdefault(n, []).extend(row["samples_ms"])
                if digests.setdefault(n, row["output_sha256"]) != row["output_sha256"]:
                    raise RuntimeError(f"output parity mismatch for {op} {n}")
                if scopes.setdefault(n, row["parity_scope"]) != row["parity_scope"]:
                    raise RuntimeError(f"parity scope mismatch for {op} {n}")
        if not digests:
            raise RuntimeError(f"no benchmark results for {op}")
        for n in sorted(digests):
            sa, sb = pooled[a].get(n, []), pooled[b].get(n, [])
            if len(sa) != 20 or len(sb) != 20:
                raise RuntimeError(f"expected 20 samples each for {op} {n}")
            ma, mb = statistics.median(sa), statistics.median(sb)
            print(f"{op:6s} {n:7d}  {a}={ma:7.3f}ms ({min(sa):.3f}-{max(sa):.3f})  {b}={mb:7.3f}ms ({min(sb):.3f}-{max(sb):.3f})  ratio={ma / mb:.2f}x  n=20")
PY
```
