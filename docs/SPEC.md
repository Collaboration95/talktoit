# tti v1 API and template contract

This document is the durable contract between the local backend analytics layer and the
frontend renderers. Backend query code may evolve internally, but a response that claims a
known `template_id` must continue to satisfy the corresponding payload below.

## 1. Chat envelope

Every successful chat response has this JSON shape:

```json
{
  "template_id": "workout_card",
  "data": {},
  "narrative": "Short factual context.",
  "metadata": {
    "api_version": "v1",
    "provenance": "deterministic_local",
    "dataset_version_id": "ds_…",
    "coverage_start": "2026-01-01",
    "coverage_end": "2026-06-10",
    "generated_at": "2026-07-21T10:00:00+00:00"
  }
}
```

`template_id` selects the renderer. `data` is validated server-side before it is returned.
Known payloads use the models in `backend/app/models/templates.py`; unknown template IDs must
be rendered by the frontend fallback path and must not crash the chat view.

`metadata.provenance` is one of `unknown`, `deterministic_local`, `remote_planned`, `fallback`,
or `cached`. Dataset and coverage fields are nullable when no validated import is active.
Dates are ISO-8601 strings. Numeric values are measured or explicitly derived facts; the
contract does not authorize diagnostic or causal language.

## 2. Known template payloads

### 2.1 `workout_card`

```json
{
  "activity_type": "Running",
  "date": "2026-06-05T07:00:00+08:00",
  "duration_minutes": 45.5,
  "avg_heart_rate": 148,
  "max_heart_rate": 171,
  "distance_meters": 8500,
  "distance_unit": "m",
  "energy_burned_kj": 2500,
  "elevation_ascent_meters": 45.2,
  "gps_route": {"type": "LineString", "coordinates": [[103.8, 1.3]]},
  "workout_id": 1,
  "workout_fingerprint": "0123456789abcdef"
}
```

Required fields are `activity_type`, `date`, `duration_minutes`, `avg_heart_rate`,
`max_heart_rate`, `distance_meters`, `distance_unit`, `energy_burned_kj`, and
`elevation_ascent_meters`. Optional fields may be absent or explicitly `null`; the frontend
must treat both as “not available”. GPS coordinates remain local and must never enter provider
or narrative payloads.

### 2.2 `ranked_list`

```json
{
  "title": "Top running workouts by distance",
  "rows": [
    {
      "rank": 1,
      "label": "Running — 2026-06-05",
      "value": 8.5,
      "unit": "km",
      "workout_id": 1,
      "workout_fingerprint": "0123456789abcdef"
    }
  ]
}
```

Each row requires `rank`, `label`, `value`, and `unit`. The secondary measurement
is optional. Render it only when both `secondary_value` and `secondary_unit`
are present. Each workout can occupy at most one rank. Ties are resolved by
most recent start time, then highest workout ID.

Local ranking questions accept 1 to 100 in digits or one to ten in words.
“Show my five longest runs” and “Show my longest five runs” both rank by
duration. “Top two runs by distance last week” ranks by distance. If fewer
sessions qualify, only those sessions appear.

The optional `workout_id` and `workout_fingerprint` fields are additive in v1.
Use a valid pair to open the local detail view. Rows without a pair, including
older saved answers, remain readable as plain text. The detail endpoint checks
the fingerprint before returning the workout. These identifiers stay out of
narration requests.

### 2.3 `trend_chart`

```json
{
  "title": "Resting heart rate",
  "metric_label": "Resting HR",
  "metric_unit": "bpm",
  "granularity": "week",
  "series": [{"bucket": "2026-W23", "value": 51}]
}
```

`granularity` is `day`, `week`, or `month`. A missing bucket is represented by `value: null`,
not zero.

Steps, resting HR and HRV count a stored row only when its value is finite and zero or
more and its unit is one the metric recognizes (or no unit is stored). Rows
with a negative or non-finite value or another unit are left out when read and stay
stored unchanged. Answers do not list them. A recorded zero, including negative zero,
is an observed zero. A day or bucket with only left-out rows is missing, like one with
no rows, never zero. Missing days are not estimated, so a week or month with missing
days covers only its observed days. Day, week and month buckets, step totals, metric
comparisons and data availability all read the same counted rows.

### 2.4 `period_summary`

```json
{
  "title": "Training summary",
  "period_start": "2026-06-01",
  "period_end": "2026-06-10",
  "metrics": [{"label": "Workouts", "value": 4, "unit": "sessions"}]
}
```

### 2.5 `comparison`

```json
{
  "title": "This period vs last period",
  "this_period_label": "June 1–10",
  "last_period_label": "May 22–31",
  "metrics": [
    {"label": "Distance", "this_value": 25, "last_value": 20,
     "delta": 5, "unit": "km", "direction": "up"}
  ]
}
```

`direction` is `up`, `down`, or `flat` and describes the displayed numeric comparison only.
It is not a health interpretation. Workout period totals snap each valid workout's canonical
reading once to integer microseconds, micrometres, and microjoules (exact below roughly `1e15`
micro-units per workout), sum and difference those integers exactly, and convert each output value
once. Readings exceeding `BIGINT` micro-units are dropped like overflowing unit conversions: valid
workouts in the same period still contribute, and a total becomes `null` when no valid readings
remain. Metric comparisons add optional nullable row fields:
`this_observed_days`, `this_requested_days`, `last_observed_days`,
`last_requested_days`, `value_basis` (`observed_day_mean` or `observation_mean`),
and `direction_tone` (`neutral`). Existing workout rows remain valid without them.
Steps use `steps/day` and average daily sums of counted rows (§2.3) over observed days.
Resting HR (`bpm`) and HRV (`ms`) average counted observations. Missing sides, including
one whose rows were all left out, and their deltas are null. True zero counts as
observed. No percentage is emitted. When every counted reading of a metric in both periods
is a multiple of `2^-60` below `2^63`, its two values are exact means rounded once to the
nearest double. Equal means are then flat and means one double apart keep their direction.
Otherwise that metric keeps the compensated floating-point summary in both periods.

With two named periods, the first fills `this_*` and the second fills
`last_*`. The change is first minus second, before rounding. For an import
ending 10 June 2026, “Compare my workouts last week vs this week” shows
1–7 June first and 8–10 June second. “Compare steps this month vs last month”
uses 1–10 June and 1–31 May. Each label shows the actual date range.
Choose all workouts, one activity, or a list of supported measurements.
Mixed activities and unsupported filters prompt a local clarification.

Sleep reuses `trend_chart` with `metric_label: Sleep`, `metric_unit: hours` and a
coverage title. Its series unions all selected category intervals, including
awake/in-bed, per SGT start bucket. It does not measure time asleep. Whole
intervals stay in their start bucket; missing buckets are null. Measured week and
month points may add an optional `record_start_days`: the distinct SGT dates in that
bucket and window on which those records started (records started on 1 of 7 days).
It is not nights or time asleep. It is absent for day or empty buckets and older
answers, where it is unknown. Source selection excludes exact AutoSleep and NULL
sources. Without a grouping word, “How much sleep did I get” or “How long did I
sleep” for one named month with a year, or one complete ISO month, returns a single
monthly value. It is never a sum of weeks or days. Direct questions about time asleep,
actual sleep or real sleep point to Measured asleep time under Measured Sleep Stages
on the Dashboard for total time in records labeled asleep, giving Start and End ISO
dates to Apply when a valid period was resolved. Questions that also ask about stages,
awake or in-bed time, averages, mixed grouping or health keep their earlier replies.
Sleep questions and results are never provider input, including
unsupported wording. See the accepted
[measurement decision](decisions/sleep-chat.md) and
[comparison decision](decisions/metric-comparisons.md).

### 2.6 `fallback`

```json
{
  "question": "The original user question",
  "table": [{"key": "coverage", "value": "2026-01-01 to 2026-06-10"}],
  "text": "A concise, safe explanation."
}
```

`table` and `text` are independently nullable. The optional nullable `reason` is one of
`unsupported`, `no_matching_data`, `clarification_needed`, `provider_unavailable`, or
`unavailable`. Existing clients may ignore it; clients must tolerate its absence in stored
answers. It selects local recovery guidance and never authorizes a new capability. Fallbacks must be useful without exposing raw
prompts, SQL, implementation details, or unapproved health records.

### 2.7 `recent_workouts`

“Show my last five runs” returns a chronological list. “Show my last run”
keeps the single `workout_card` response. Rankings still use `ranked_list`.
The following example shows the most recent match in a one-day window.

```json
{
  "title": "Recent running workouts",
  "limit": 5,
  "has_more": false,
  "start_date": "2026-06-05",
  "end_date": "2026-06-05",
  "workouts": [
    {
      "workout_id": 1,
      "workout_fingerprint": "3814c2afc741a26f",
      "activity_type": "Running",
      "date": "2026-06-05T07:00:00+08:00",
      "duration_minutes": 45.5,
      "distance_meters": 8500,
      "energy_burned_kj": 2500,
      "avg_heart_rate": 148
    }
  ]
}
```

This is an additive v1 template. Older clients can use their existing unknown-template
fallback. All keys are required. The inclusive date bounds are either both set or both
null. The local tool accepts a limit from 1 to 20 and defaults to 5. A successful
answer has 1 to `limit` unique workouts sorted by descending start instant and then
descending ID. The query reads one extra row to set `has_more`. No matches yield
a `no_matching_data` fallback. A client can reveal more of the returned rows
without making another request.

The timestamp carries a fixed `+08:00` offset and up to six fractional digits.
Use the instant's calendar day in `Asia/Singapore` when checking the requested
window, including historical dates. The four measurements may be null. The positive
ID and 16-character lowercase hexadecimal fingerprint identify the detail link.
The list stays local, excludes sources, coordinates and route geometry, and is
unavailable to the provider planner and narrator.

### 2.8 `step_total`

“How many steps did I take last week?” or “Total steps in May 2026” returns one
period's step total from the local-only `get_step_total(start_date, end_date)` tool.

```json
{
  "title": "Step total",
  "start_date": "2026-05-01",
  "end_date": "2026-05-31",
  "total_steps": 300868.0,
  "observed_days": 29,
  "requested_days": 31
}
```

This is an additive v1 template, all keys are required, and `title` is always
`Step total`. The inclusive period
covers 2 to 366 local days within the queryable range (0001-01-02 to 9999-12-30), and
`requested_days` equals that day count. `total_steps` is the unrounded, finite,
non-negative sum of the daily step values. `observed_days` counts days with at least
one counted step row (§2.3), including a recorded zero. Other days are not estimated. A
period without counted step rows returns a `no_matching_data` fallback, never a zero total.

The total adds up the same daily values as a daily `trend_chart` for steps, in one
query: counted `StepCount` rows from every source, grouped by the local start day of
each record. Overlapping devices are not deduplicated, so clients show
“Step totals include all sources. Two devices can count the same steps.” once.
The narrative leaves that note out. A daily value that is still negative, non-finite
or overflowing fails the answer rather than being skipped.

Displayed totals round half-up to two decimals from the shortest decimal form and drop
trailing zeros, as in `300,868 steps`, `1.01 steps` or `1 step`. A raw total above 0
and below 0.01 shows as `<0.01 steps`. A question that resolves to one day keeps the
dated one-day `trend_chart`. Average wording, as in “How many steps did I take on
average last week?”, uses `metric_average` (§2.9). Questions about sources, devices,
workouts, an ambiguous “the last week”, or a missing year ask for clarification. Grouped
wording such as “per day” or “by week” stays on the trend path. The suggested
follow-ups are “By day”, “By week” and “By month”, each a step trend for the same
dates, and a view with a single bucket is not offered. A total is not compared with
its previous period, because a comparison shows steps per observed day. The tool is
unavailable to the provider planner and narrator.

### 2.9 `metric_average`

“Average daily steps in May 2026”, “What was my average HRV over the past 30 days?”
or “How many steps did I take on average last week?” returns one measured average from
the local-only `get_metric_average(metric_id, start_date, end_date)` tool.

```json
{"metric_id": "steps", "start_date": "2026-06-01", "end_date": "2026-06-07",
 "mean": 6000.0, "value_basis": "observed_day_mean", "observed_days": 5,
 "requested_days": 7, "total_steps": 30000.0, "zero_days": 1}
```

```json
{"metric_id": "hrv", "start_date": "2026-05-16", "end_date": "2026-06-14",
 "mean": 50.0, "value_basis": "observation_mean", "observed_days": 2,
 "requested_days": 30, "measurement_count": 4}
```

This is an additive v1 template with no title or unit fields. `metric_id` is `steps`,
`resting_hr` or `hrv`. The inclusive period covers 2 to 366 local days and
`requested_days` equals that count. `observed_days` (1 to `requested_days`) counts
local days with at least one usable reading. `mean` is unrounded, finite and
non-negative.

- Steps use `observed_day_mean`. The daily sums of every source's step records are
  added into `total_steps`, and `mean` is exactly `total_steps / observed_days`.
  `zero_days` counts observed days whose sum is 0. Every observed day is 0 exactly
  when `total_steps` is 0.
- Resting HR (bpm) and HRV SDNN (ms) use `observation_mean`, so every reading counts
  equally. `measurement_count` (at least `observed_days`) counts the readings.

Only the fields for the metric's basis are present, and the others are absent, never
null. Booleans, strings, negative or non-finite numbers, negative zero and
inconsistent counts are rejected, including on serialization.

Averages read the counted rows of §2.3, like totals, trends and comparisons. Steps use
`count`, resting HR uses `count/min` or `bpm`, and HRV uses `ms` or `milliseconds`, or
`s`, `sec` or `seconds` × 1000, ignoring case and surrounding whitespace. The answer
does not say how many rows were left out. A day without a counted reading is missing,
never 0. A period with no counted reading returns a `no_matching_data` fallback with
its dates, never a zero average. A resting HR or HRV day sum too large to represent is
added again at a power-of-two scale, as metric comparisons do, so its readings still
count. A step total too large to represent, or a positive mean that would round to 0,
returns an `unavailable` fallback with its dates.

Displays round the mean half-up to whole steps, bpm or ms, as in
`6,000 steps per day with usable readings`, `52 bpm` or `50 ms`. A positive mean below
0.5 shows as `<1`. The step total uses the step-total format. The narrative names the
period, the measured total or reading count and the days with readings. A period whose
days with readings are all 0 says how many days were recorded as 0 steps. Steps add
“Days without usable step readings are excluded.” when days lack a usable reading,
whether none was imported or every row was left out, and resting HR and HRV add “Each
reading counts equally.” Clients add the all-sources step note once.

Questions must name one of the three metrics with an average word and one date
range. The range can be calendar wording (last month, May 2026), “over the last N
days”, or explicit dates. A named month with its year and explicit dates need no
import, but a range counted from the latest recorded day does. A question that names
an app or device anywhere around the average word, as in “My Apple Watch average daily
steps last week”, “What is the average daily steps from my Apple Watch last week?” or
“At home, average my watch steps last week”, gets the shared source refusal before any
other reply, and it is never answered from the exact cache. “What is the average HRV on
Apple Watch?” names no source of the user's own and is not refused. One period before
the average, as in “Last week, average daily steps”, is its date range. Each of these
other questions is clarified locally instead of answered.

- It adds a grouping, as in “How many steps did I take per week on average last month?”
- It asks about calendar, active or zero days, or a threshold.
- It names energy or calories. Only active energy alone, with dates or none, gets a
  suggestion for its daily values. Other energy, details or advice get the limit alone.
- It starts with a detail other than one period, as in “In Singapore, average daily
  steps last week”, or adds words after the metric to a leading period.
- It names more than one metric, or a unit other than the metric's own.
- It covers one day or more than 366 days.
- It uses an ambiguous “the last week”, a month without a year, or a relative range
  before any import. A day without a year asks for a date range, not the year.
- It asks whether a value is normal.

The answer offers no follow-up suggestions. A typed regroup, comparison or filter
on the only or selected average is explained locally and is never planned. An average
is never offered as an answer to change, yet it still keeps an unselected edit from
reaching an older answer. If a different request failed after the only average, or
only averages could be meant, the reply to that edit asks for the full question again,
with its measure and dates. A
reworded question with the same metric and dates can reuse a saved average, worded
locally. Comparing two periods stays a separate explicit `comparison`. The tool is
unavailable to the provider planner and narrator.
See the [average decision](decisions/metric-averages.md).

## 3. Runtime and compatibility rules

- Trim and bound user questions before database or provider work.
- Resolve relative dates against the active dataset’s latest date, never the computer clock.
- Preserve the `ChatResponse` envelope and validate every known template end to end.
- Unknown templates use the fallback renderer and are treated as compatibility events.
- Error responses use the versioned `ProblemDetail` envelope with a safe error code and request
  ID; they do not include provider exceptions, SQL, paths, prompts, or raw health data.
- LLM provider is `local` (LiteRT-LM `gemma4-e2b` on `http://127.0.0.1:9379/v1`, zero egress) or `groq`
  (hosted OpenAI-compatible). The choice is persisted in `app_state.provider_config`
  (`PUT /api/settings/provider`) and takes effect on the next chat without a restart. Saved
  provider fields take precedence over the corresponding startup defaults, and API keys never
  persist in `provider_config`. The default provider is `local`. `TTI_PROVIDER` (or legacy
  `TTI_LLM_PROVIDER` only when `TTI_PROVIDER` is unset) and `TTI_PROVIDER_MODE` are read from
  the process environment only. Only allowlisted `LLM_API_KEY`, `GROQ_API_KEY`, `LLM_MODEL`,
  `GROQ_MODEL`, `LITERT_MODEL`, and loopback `LITERT_BASE_URL` values are read from project
  root `.env` or `backend/.env` after the process environment. File `LLM_BASE_URL` or
  `GROQ_BASE_URL` entries only restrict where that file's key can match and never select the
  hosted destination. Lifecycle: `GET /api/settings/llm/health`,
  `POST /api/settings/llm/start|stop` (pidfile + log in `backend/data/`, `LITERT_SERVE_CMD`
  override, `~/litert-lm/.venv/bin/litert-lm` fallback). On backend startup the owned server
  is autostarted when the effective provider is `local` (`TTI_LOCAL_AUTOSTART=1`, bounded by
  `TTI_LOCAL_AUTOSTART_TIMEOUT_SECONDS`), and `TTI_LOCAL_STOP_ON_EXIT=1` opts into stopping
  it on backend exit.
- For the Groq provider, egress is additionally gated by `TTI_PROVIDER_MODE` (or the saved
  mode): `local_only`, `remote_planning`, or `remote_planning_and_narration`. When a remote
  mode is enabled for the built-in Groq host (`api.groq.com`), requests are blocked before
  sending unless a usable `LLM_API_KEY` or `GROQ_API_KEY` is configured. In that state,
  built-in local questions still work, users can configure a key or switch to `local`, full
  settings (`GET /api/settings` and `PUT /api/settings/provider`, never `view=chat`) include
  `hosted_api_key_missing: true`, and passive `GET /api/settings/llm/health` returns
  `ok: false`. Checking for a configured key does not verify that credentials are valid.
  Custom OpenAI-compatible endpoints are deliberately allowed without an API key, so the
  absence of a key alone does not turn off sharing with an enabled custom endpoint. The local
  provider always permits both planning and narration with no external egress. Raw records,
  GPS geometry, device blobs, and source paths are never allowed in provider messages
  (enforced by `app.llm.provider_projection` and `app.llm.litert`/`provider_gateway`).

The Pydantic models and TypeScript types are the executable form of this document. Contract
changes require tests on both sides and an explicit API version decision.

### 3.1 Starter question dates

`GET /api/settings?view=chat` includes `quality.metric_coverage`. This additive
v1 field maps supported trend IDs (`steps`, `sleep`, `resting_hr`, `hrv`,
`active_energy`) to inclusive `start` and `end` ISO dates in Asia/Singapore.
The dates bound usable observations for that trend. Sleep uses interval start
dates. A range can contain gaps, which retain their null chart values.

Chat shows a trend starter only for an available metric with a valid range.
An empty map offers no trend starters. If an older server omits the map,
the client falls back to dataset dates. A relative starter such as “this month”
requires the same end date as the whole dataset. Otherwise the question
names the dates explicitly. This field stays local to the chat landing page.

A metric available on a single date produces a question such as
“Show my daily steps on 9 June 2026”. The planner also accepts `on 2026-06-09`
and whole English month-first dates with an explicit year such as
`on May 19, 2026` (comma optional, matching ordinal suffix allowed such as
`on May 3rd, 2026`), as well as one-day step questions like
“How many steps did I take on May 19, 2026?” (or “walk”).
The English month abbreviations the app displays (`Jan` to `Dec`, and `Sept`)
work in the same day-first and month-first forms when the year is written, as
in `on 9 Jun 2026` or `on Jun 9, 2026`. An abbreviated date without its year
asks for a complete date rather than for the year. An explicit range starts
with “from” or “between” and names either one month's days—as in
`from 1–7 Jun 2026`, `from 1 to 7 June 2026` (or `through`, with spaces), or
`from June 1–7, 2026` (full month name)—or two whole days written the same
way, each with its own year, as in `from 2026-06-01 to 2026-06-17`,
`from 1 Jun 2026 to 17 Jun 2026`, `from May 28, 2026 through June 4, 2026` or
`between 28 May 2026 and 4 June 2026`. A metric comparison takes two ranges
written the same way. Apart from the shared year in
`between June 1–7 and June 8–14, 2026`, no date takes its year from another.
For a daily metric this selects one bucket. Workouts are selected by their
local start day, and sleep intervals remain in the bucket where they started.
Coverage merges overlapping intervals and measures elapsed time in UTC.
A change in the local clock cannot add or subtract recorded minutes.
Incomplete, conflicting or invalid date clauses require clarification.

### Measured sleep stages

`GET /api/dashboard/sleep/stages` counts whole intervals that start during
the selected Singapore dates. Only recognized asleep labels contribute to
`total_asleep_hours`. It counts each instant once, even if several sources
recorded it. Awake and in-bed intervals can appear in the coverage chart
without adding to this total.

The `stages_hours` keys are `core`, `deep` and `rem`. Missing labels have no
entry. Overlaps within one stage count once. If different stages overlap
for any positive duration, the response keeps the total, omits all stage
values and explains the conflict. Unlabeled sleep can make the total larger
than the stage sum. The server checks overlaps before rounding to hundredths
of an hour.

Use `resource.state` to distinguish a measured total (`success`) from
no recognized asleep intervals (`empty`). The latter keeps the v1 numeric
placeholder of zero. `stage_data_available` describes the breakdown alone.

## 4. Local workout routes

`GET /api/dashboard/workouts/{workout_id}` exposes a two-dimensional
`gps_route` LineString and two independently nullable measurement arrays.
The parser samples at most 500 valid coordinates in order, preserving both
endpoints. Each array uses exactly the same sample indices.

- `route_elevations_m` gives the GPX elevation in metres. Missing or non-finite
  elevation at any valid point makes the entire elevation field null.
- `route_elapsed_s` gives seconds since the first valid point, starting at zero.
  It requires at least two points and exactly one time with a UTC offset at
  every valid point. Times must increase strictly, including at points omitted
  by sampling. Any violation leaves the field null and preserves the geometry
  and elevations. Absolute GPX timestamps stay out of the response.
- `route_segment_starts` lists the sample indices that begin each later
  recorded part, in strictly increasing order from 1 to the last index. A part
  is a run of valid points in one `<trkseg>`, so every new `<trk>` or `<trkseg>`
  starts one. No time or distance rule splits a track. The step into a listed
  index was never travelled. Clients must not draw it or count its distance,
  time or elevation change as movement. The key is omitted when the route has
  one part. Sampling keeps the first and last point of every part. Parts share
  the remaining samples in proportion to their other points, and a single part is
  sampled exactly as before. A track whose parts need more than 500 endpoints
  is `invalid`, so parts are never joined or dropped. `route_summary.distance_meters`
  adds only steps within a part.
- `route_track_distance_m` is present only when sampling dropped points. At
  each sample it gives the cumulative length in metres of the full recorded
  polyline, rounded to 0.1 m. It uses the same sphere (radius 6,371,008.8 m) and
  counts every recorded step, including GPS noise and outliers. It has no
  jitter threshold or deduplication, and skips only the steps into part starts.
  The values start at 0 and never decrease. At a part start the value repeats
  the previous one exactly, so clients can rebase each part. A repeated value
  alone never means a break or a stop. Only `route_segment_starts` marks breaks.
  With the array, `route_summary.distance_meters` equals its last value. It is a
  length along recorded GPS points, not ground truth or the device's workout
  `distance_meters`, which is unchanged. Inconsistent stored values are dropped.

ZIP imports store the sampled arrays only when the user includes GPS routes.
Existing archive tables without timing still return their original samples.
Archive tables from before recorded parts return their original single track.
Re-importing the ZIP with GPS routes included records the parts and track
distances. A part list that is missing or malformed in a newer table makes that
route `invalid`. Tables without track distances omit the array.

`route.state` is `available`, `missing`, `invalid` or `excluded`. The last state
identifies a ZIP reference for which GPS samples were deliberately omitted.
Every state except `available` leaves all three fields and the route summary null
and omits `route_segment_starts` and `route_track_distance_m`.
This is a v1 addition. Older clients can use the nullable geometry to decide
whether to draw a track.

The route view uses a local projection, discloses the vertical multiplier
and keeps 2D GeoJSON download when every recorded part has at least two points.
Single-part routes export a 2D LineString and multi-part routes export a 2D
MultiLineString of all displayed points across parts. Any single-point part
renders as an isolated dot and omits GeoJSON download. GPS length uses all
recorded points within each part when `route_track_distance_m` is present, or
is estimated from the displayed points otherwise. Either can differ from the
recorded workout distance due to GPS noise. Neither counts the jump across a
recorded part boundary.
The optional 20-second tour follows elapsed time when available. Otherwise
it follows track distance. On a timed track the profile shows elevation
over elapsed time, or cumulative distance when elevation is missing or flat.
Hatching marks repeated positions without guessing why they repeat.

Chat can open a local workout by ID and fingerprint. Geometry, elevations, elapsed times,
part starts and track distances stay out of chat responses, planning and narration. Expanding the route reuses
the loaded track. Collapse restores the selected point, rotation and focus.
Escape closes the expanded view before the enclosing workout.

**Measure** pins a sample in the expanded explorer. The second sample can
be selected on the track, on the profile or with the **Route point** slider.
Distance uses cumulative recorded track distance between the two indices when
`route_track_distance_m` is available and valid. Otherwise it sums the
displayed segments between them. Neither counts gaps across recorded part
boundaries.
Net elevation is the second height minus the first, in metres. It appears
only when the track has complete elevations. On timed tracks the duration
is the absolute difference between the two elapsed times, including any
repeated positions. Reversing the indices reverses the sign of elevation
change and preserves distance and duration. Clearing or collapsing releases the pin
and retains the selected point. The measurement stays in the current view.

## 5. Training volume and partial measurements

The first page of `GET /api/dashboard/workouts` includes a v1 `filters` object
for the entire requested date window, independent of `limit`. Pages requested
with a cursor omit it. The journal retains the first response while paging.

When the list does not yet cover a selected calendar date, **Load this day**
requests that date with the active source and activity filters. Further day
pages use a separate cursor. **All days** restores the period list and cursor.
An unloaded date cannot establish a zero-workout day.

- `total` counts all matching workouts after both activity and source filters.
- `all_activities` counts all activities at the chosen source. `activity_counts`
  splits that count by activity and includes zero for types from other sources.
- `sources` lists the source names in the date window. Choices are independent
  of the activity selection, so it is possible to explore an empty combination.
- Options are distinct names of 1–160 characters. Each list includes up to
  100 names plus an in-range selection outside that limit. `truncated` signals
  hidden options. Neither the option limits nor paging reduce the two totals.

Older servers can omit `filters`. The client labels counts from those responses
as applying only to loaded sessions. Even with the new counts, sums in the
workout list describe loaded measurements. The volume endpoint covers the
whole scope.

`GET /api/dashboard/volume` returns `totals`, a weekly or monthly `series`, and
`by_activity`. Each group includes the number of sessions and three totals.
`measured` reports how many distinct workouts contributed a reading to each
total, after unit conversion and before rounding.

```json
{
  "sessions": 3,
  "duration_minutes": 226,
  "distance_meters": 53500,
  "energy_kj": 8100,
  "measured": {
    "duration_minutes": 3,
    "distance_meters": 2,
    "energy_kj": 3
  }
}
```

In this example, two sessions contributed to the 53.5 km total. Multiple valid
distance readings in the same workout count as one session. A recorded zero
counts. Missing readings and unsupported units do not.

The counts are additive in v1. Existing numeric fields retain their units and
return zero for an empty sum. Clients display a gap when the count is zero and
show the contributing session count for partial totals. For older responses
without `measured`, the dashboard can still show nonzero totals. It leaves
ambiguous zero sums unavailable.

## 6. Local imports

`POST /api/imports?filename=export.zip` accepts the raw bytes of an Apple
Health ZIP. Keep `filename=export.xml` or omit the parameter for a standalone
XML upload. The UI uses the fixed name `export.zip` for archives. Only a ZIP
can request `include_routes=true`. It defaults to false on every upload.

A 202 response contains a job ID. Poll `GET /api/imports/{id}` for a terminal
state. Early validation can return 422 for an invalid selection, 413 for a
body over the configured limit, or 409 if another import is running. An
archive that fails validation in the worker produces a failed job. The
previous dataset stays active until the new generation commits.

The optional `archive` field appears in a successful ZIP job's v1 `report`.

```json
{
  "archive": { "routes_included": true, "routes_saved": 1 }
}
```

`routes_included` records the choice. `routes_saved` counts workouts with a
usable sampled track. `counts.workout_routes` counts references in the XML and
can be higher. The content hash and `source_size_bytes` describe the XML.
Each successful import has its own dataset version, including a reimport of
the same XML with a different route choice. No ZIP entry names, coordinates,
or file paths belong in the report.

## 7. Local conversation history

`GET /api/conversations` lists recent conversations, newest update first.
Add `archived=true` to list only archived conversations. An empty search
reads conversation metadata alone. The optional `search` parameter matches
a literal substring after trimming and case folding. The characters `%` and
`_` have no wildcard meaning.

Search includes titles, questions, narratives and selected answer fields
such as chart labels, dates and stored measurements. It excludes planner
JSON, record IDs, metadata and route coordinates. Search matches the stored
spelling of numbers, which can differ from rounded values on screen.

| Request under `/api/conversations/{id}` | Effect |
| --- | --- |
| `PATCH` with a `title` | Rename the conversation. Names must contain at least one non-whitespace character and at most 160 characters. |
| `POST /archive` | Move the conversation to the archive and keep its turns. |
| `POST /restore` | Return it to Recent. Restoring an active conversation is harmless. The stored timestamp and dataset association are unchanged. |
| `DELETE` | Remove this conversation and its turns. Cached answers and imported health records remain separate. |

These mutations return `{"ok": true}` on success and HTTP 404 for a
missing conversation.
