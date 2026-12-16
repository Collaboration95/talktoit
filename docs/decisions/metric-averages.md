# Decision: one-period averages for steps, resting HR, and HRV

**Status:** Accepted
**Contract:** [SPEC §2.9](../SPEC.md#29-metric_average)

## Why

People ask “What was my average HRV last month?” or “How many steps did I take on
average last week?”. A trend or a total answers a different question, and the
provider planner cannot answer it without local data. One measured value with its
coverage answers it locally. It describes imported measurements, not a medical or
causal interpretation.

## Choices

- Steps average the daily sums over the days with usable step readings. Resting HR and
  HRV average every reading equally. The explicit comparison already uses these
  bases ([comparison decision](metric-comparisons.md)): daily sums per observed day
  for steps and equal-weight readings for resting HR and HRV.
- A day without a usable reading is not a day without steps, so it is excluded rather
  than counted as 0, while a day whose readings sum to 0 still counts. Each answer
  shows how many days had readings.
- Averages count the same rows as totals, trends and comparisons (SPEC §2.3), so the
  answer adds no query shape or row check of its own. A resting HR or HRV day sum too
  large to represent is added again at scale, as comparisons do. A step total too
  large to represent is refused, and a positive mean never shows as 0.
- In v1 the answer offers no follow-up suggestions. A regroup would show sums instead
  of an average, and comparing periods stays a separate explicit request. Typed edits
  get local guidance.
- The tool is local-only and its answer is worded locally, so no payload or narrative
  reaches a provider.

## Compatibility

The API stays v1 with no planner-contract change. Bumping the cache key to
`chat-cache-v26` skips older cached answers while existing conversation history
remains readable, and older clients show their unknown-template fallback.
