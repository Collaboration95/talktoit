import type {
  DiagnosticsCategory,
  DiagnosticsCategoryStats,
  DiagnosticsSummary,
} from '@/api/diagnostics'
import { formatDateTime, formatNumber } from '@/lib/format'

const CATEGORY_LABELS: Record<DiagnosticsCategory, string> = {
  chat: 'Chat requests',
  query: 'Local queries',
  panel: 'Dashboard panels',
  planner: 'Question planning',
  narrator: 'Narrative writing',
  import: 'Import pipeline',
  app: 'Application lifecycle',
  benchmark: 'Performance benchmarks',
}

const CATEGORY_ORDER = Object.keys(CATEGORY_LABELS)

export type StatusGroup = 'ok' | 'notice' | 'failure' | 'other'

interface StatusMeta {
  label: string
  group: Exclude<StatusGroup, 'other'>
}

const STATUS_META: Record<string, StatusMeta> = {
  ok: { label: 'OK', group: 'ok' },
  success: { label: 'Success', group: 'ok' },
  empty: { label: 'Empty', group: 'notice' },
  cancelled: { label: 'Cancelled', group: 'notice' },
  degraded: { label: 'Degraded', group: 'notice' },
  over_threshold: { label: 'Over threshold', group: 'notice' },
  error: { label: 'Error', group: 'failure' },
  failed: { label: 'Failed', group: 'failure' },
  http: { label: 'HTTP error', group: 'failure' },
  provider_unavailable: { label: 'Provider unavailable', group: 'failure' },
  timeout: { label: 'Timed out', group: 'failure' },
  data_unavailable: { label: 'Data unavailable', group: 'failure' },
  internal: { label: 'Internal error', group: 'failure' },
}

const CACHE_OUTCOME_LABELS: Record<string, string> = {
  cached: 'Exact cache hit',
  semantic_cached: 'Semantic cache hit',
  deterministic_local: 'Deterministic local',
  remote_planned: 'Remote planned',
  fallback: 'Fallback response',
  error: 'Chat error',
  uncached: 'Uncached',
  unknown: 'Unknown provenance',
}

const OPERATION_LABELS: Record<string, string> = {
  ingest: 'Apple Health import',
  startup: 'Application startup',
  litert_autostart: 'Local LLM autostart',
  chat_request: 'Chat request',
  semantic_candidates: 'Semantic cache lookup',
  local_plan: 'Local question plan',
  remote_plan: 'Remote question plan',
  narrative: 'Response narrative',
  get_last_workout: 'Last workout query',
  get_top_workouts: 'Top workouts query',
  get_sleep_trend: 'Sleep trend query',
  get_trend: 'Metric trend query',
  get_period_summary: 'Period summary query',
  get_comparison: 'Period comparison query',
  get_fallback_answer: 'Fallback answer query',
  'panel:summary': 'Activity rings panel',
  'panel:workouts': 'Workouts panel',
  'panel:volume': 'Training volume panel',
  'panel:steps': 'Steps panel',
  'panel:heart': 'Heart rate panel',
  'panel:sleep': 'Sleep panel',
  'panel:sleep_stages': 'Sleep stages panel',
  'panel:capabilities': 'Metric availability panel',
  'panel:workout_detail': 'Workout detail panel',
  'panel:status': 'Dataset status panel',
  'benchmark:ingest_full_wall': 'Benchmark: full ingest',
  'benchmark:ingest_tree_peak_rss': 'Benchmark: ingest peak RSS',
  'benchmark:ingest_rows_per_second': 'Benchmark: ingest throughput',
  'benchmark:workload_process_wall': 'Benchmark: workload wall time',
  'benchmark:query_latest_cold': 'Benchmark: latest query (cold)',
  'benchmark:query_latest_warm': 'Benchmark: latest query (warm)',
  'benchmark:query_ranked_cold': 'Benchmark: ranked query (cold)',
  'benchmark:query_ranked_warm': 'Benchmark: ranked query (warm)',
  'benchmark:query_paged_cold': 'Benchmark: paged query (cold)',
  'benchmark:query_paged_warm': 'Benchmark: paged query (warm)',
  'benchmark:query_trend_cold': 'Benchmark: trend query (cold)',
  'benchmark:query_trend_warm': 'Benchmark: trend query (warm)',
  'benchmark:chat_http_cold': 'Benchmark: chat HTTP (cold)',
  'benchmark:chat_http_fresh': 'Benchmark: chat HTTP (fresh)',
  'benchmark:chat_http_distinct_fresh': 'Benchmark: chat HTTP (distinct fresh)',
  'benchmark:chat_http_cached': 'Benchmark: chat HTTP (cached)',
  'benchmark:chat_http_denied': 'Benchmark: chat HTTP (denied)',
  'benchmark:dashboard_http_cold': 'Benchmark: dashboard HTTP (cold)',
  'benchmark:dashboard_http_warm': 'Benchmark: dashboard HTTP (warm)',
  'benchmark:profile_calls': 'Benchmark: profile calls',
  'benchmark:deterministic_chat': 'Benchmark: deterministic chat',
  'benchmark:cache_hit_chat': 'Benchmark: cache hit chat',
  'benchmark:local_planner': 'Benchmark: local planner',
  'benchmark:probe': 'Benchmark: probe',
}

const STANDARD_HTTP_REASONS: ReadonlySet<string> = new Set([
  '',
  'bad request',
  'unauthorized',
  'forbidden',
  'not found',
  'method not allowed',
  'request timeout',
  'conflict',
  'gone',
  'unprocessable entity',
  'unprocessable content',
  'too many requests',
  'internal server error',
  'not implemented',
  'bad gateway',
  'service unavailable',
  'gateway timeout',
])

const SUMMARY_HTTP_ERROR_RE =
  /^Diagnostics request failed:\s*([1-5]\d{2})(?:\s+([A-Za-z ]{1,40}))?$/

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value) as unknown
  return proto === Object.prototype || proto === null
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

export function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isDiagnosticsCategory(value: string): value is DiagnosticsCategory {
  return Object.hasOwn(CATEGORY_LABELS, value)
}

function getOwn<T>(record: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined
}

interface PartitionedCounts<T> {
  known: Array<{ key: string; meta: T; count: number }>
  otherCount: number
}

function partitionCountMap<T>(
  raw: Record<string, unknown>,
  allowlist: Record<string, T>,
  strict: true,
): PartitionedCounts<T> | null
function partitionCountMap<T>(
  raw: Record<string, unknown>,
  allowlist: Record<string, T>,
  strict: false,
): PartitionedCounts<T>
function partitionCountMap<T>(
  raw: Record<string, unknown>,
  allowlist: Record<string, T>,
  strict: boolean,
): PartitionedCounts<T> | null {
  const known: Array<{ key: string; meta: T; count: number }> = []
  let otherCount = 0

  for (const [key, count] of Object.entries(raw)) {
    if (!isNonNegativeInteger(count)) {
      if (strict) return null
      continue
    }
    const meta = getOwn(allowlist, key)
    if (meta !== undefined) {
      known.push({ key, meta, count })
    } else {
      otherCount += count
      if (strict && !Number.isSafeInteger(otherCount)) return null
    }
  }

  return { known, otherCount }
}

function sanitizeCountMap<T>(
  raw: Record<string, unknown>,
  allowlist: Record<string, T>,
): Record<string, number> | null {
  const partitioned = partitionCountMap(raw, allowlist, true)
  if (!partitioned) return null
  const result: Record<string, number> = {}
  for (const entry of partitioned.known) {
    result[entry.key] = entry.count
  }
  if (partitioned.otherCount > 0) {
    result['other'] = partitioned.otherCount
  }
  return result
}

function parseCategoryStats(raw: unknown): DiagnosticsCategoryStats | null {
  if (!isPlainRecord(raw)) return null
  const count = raw['count']
  const mean = raw['mean_duration_ms']
  const p95 = raw['p95_duration_ms']
  if (
    !isNonNegativeInteger(count) ||
    (mean !== null && !isNonNegativeNumber(mean)) ||
    (p95 !== null && !isNonNegativeNumber(p95))
  ) {
    return null
  }
  return { count, mean_duration_ms: mean, p95_duration_ms: p95 }
}

/**
 * Format a measured latency in milliseconds while preserving 0, meaningful
 * fractional values, and readable sub-millisecond durations.
 */
export function formatDurationMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) {
    return '—'
  }
  if (ms === 0) return `${formatNumber(0)} ms`
  if (ms < 0.001) return '<0.001 ms'
  if (ms < 0.1) return `${formatNumber(ms, 3)} ms`
  if (ms < 1) return `${formatNumber(ms, 2)} ms`
  if (ms < 1000) return `${formatNumber(ms, 1)} ms`
  return `${formatNumber(ms, 0)} ms`
}

/**
 * Format chat cache hit rate. Null, zero attempts, or out-of-range ratios
 * outside `[0, 1]` render as `—`; a measured 0% rate across one or more
 * attempts preserves `0%`.
 */
export function formatCacheHitRate(hitRate: number | null | undefined, attempts: number): string {
  if (
    !Number.isFinite(attempts) ||
    attempts <= 0 ||
    hitRate === null ||
    hitRate === undefined ||
    !Number.isFinite(hitRate) ||
    hitRate < 0 ||
    hitRate > 1
  ) {
    return '—'
  }
  return `${formatNumber(hitRate === 0 ? 0 : hitRate * 100, 1)}%`
}

export function formatEventTimestamp(iso: string | null | undefined): string {
  if (!iso) return '—'
  const parsed = new Date(iso)
  if (Number.isNaN(parsed.getTime())) return '—'
  return formatDateTime(iso)
}

export function getCategoryLabel(category: string): string {
  return isDiagnosticsCategory(category) ? CATEGORY_LABELS[category] : 'Other'
}

export function getOperationDisplay(name: string): { label: string; publicName: string | null } {
  const label = getOwn(OPERATION_LABELS, name)
  return label !== undefined
    ? { label, publicName: name }
    : { label: 'Unrecognized operation', publicName: null }
}

export function getStatusDisplay(status: string): { label: string; group: StatusGroup } {
  return getOwn(STATUS_META, status) ?? { label: 'Other', group: 'other' }
}

export interface LatencyRow {
  key: string
  label: string
  count: number
  meanDurationMs: number | null
  p95DurationMs: number | null
}

/**
 * Build allowlisted latency rows from `by_category`. Unknown categories are
 * grouped into an `Other area` count without averaging or inventing timings.
 */
export function buildLatencyRows(
  byCategory:
    | Partial<Record<DiagnosticsCategory, DiagnosticsCategoryStats>>
    | Record<string, DiagnosticsCategoryStats | undefined>
    | null
    | undefined,
): LatencyRow[] {
  if (!isPlainRecord(byCategory)) return []
  const rows: LatencyRow[] = []
  let unknownCount = 0

  for (const [key, rawStats] of Object.entries(byCategory)) {
    if (!isPlainRecord(rawStats) || !isNonNegativeInteger(rawStats['count'])) continue
    if (isDiagnosticsCategory(key)) {
      const meanRaw = rawStats['mean_duration_ms']
      const p95Raw = rawStats['p95_duration_ms']
      rows.push({
        key,
        label: CATEGORY_LABELS[key],
        count: rawStats['count'],
        meanDurationMs: isNonNegativeNumber(meanRaw) ? meanRaw : null,
        p95DurationMs: isNonNegativeNumber(p95Raw) ? p95Raw : null,
      })
    } else {
      unknownCount += rawStats['count']
    }
  }

  rows.sort((left, right) => {
    if (right.count !== left.count) return right.count - left.count
    return CATEGORY_ORDER.indexOf(left.key) - CATEGORY_ORDER.indexOf(right.key)
  })

  if (unknownCount > 0) {
    rows.push({
      key: '__other__',
      label: 'Other area',
      count: unknownCount,
      meanDurationMs: null,
      p95DurationMs: null,
    })
  }

  return rows
}

export interface StatusBreakdownItem {
  key: string
  label: string
  group: StatusGroup
  count: number
}

export interface StatusBreakdown {
  failureCount: number
  noticeCount: number
  items: StatusBreakdownItem[]
}

const STATUS_GROUP_ORDER: Record<StatusGroup, number> = {
  failure: 0,
  notice: 1,
  ok: 2,
  other: 3,
}

/**
 * Derive explicit failure counts and allowlisted status rows strictly from
 * `status_counts`. Non-failure notices (`empty`, `cancelled`, `degraded`,
 * `over_threshold`) are kept distinct from failures, and unrecognized keys are
 * grouped without rendering raw strings.
 */
export function buildStatusBreakdown(
  statusCounts: Record<string, number> | null | undefined,
): StatusBreakdown {
  if (!isPlainRecord(statusCounts)) {
    return { failureCount: 0, noticeCount: 0, items: [] }
  }

  const { known, otherCount } = partitionCountMap(statusCounts, STATUS_META, false)
  let failureCount = 0
  let noticeCount = 0
  const items: StatusBreakdownItem[] = known.map(({ key, meta, count }) => {
    if (meta.group === 'failure') failureCount += count
    else if (meta.group === 'notice') noticeCount += count
    return { key, label: meta.label, group: meta.group, count }
  })

  items.sort((left, right) => {
    const groupDiff = STATUS_GROUP_ORDER[left.group] - STATUS_GROUP_ORDER[right.group]
    if (groupDiff !== 0) return groupDiff
    if (right.count !== left.count) return right.count - left.count
    return left.label.localeCompare(right.label)
  })

  if (otherCount > 0) {
    items.push({
      key: '__other__',
      label: 'Other status',
      group: 'other',
      count: otherCount,
    })
  }

  return { failureCount, noticeCount, items }
}

export interface CacheOutcomeItem {
  key: string
  label: string
  count: number
}

export function buildCacheOutcomeBreakdown(
  cacheOutcomes: Record<string, number> | null | undefined,
): CacheOutcomeItem[] {
  if (!isPlainRecord(cacheOutcomes)) return []

  const { known, otherCount } = partitionCountMap(cacheOutcomes, CACHE_OUTCOME_LABELS, false)
  const items: CacheOutcomeItem[] = known.map(({ key, meta, count }) => ({
    key,
    label: meta,
    count,
  }))

  items.sort((left, right) => {
    if (right.count !== left.count) return right.count - left.count
    return left.label.localeCompare(right.label)
  })

  if (otherCount > 0) {
    items.push({ key: '__other__', label: 'Other outcome', count: otherCount })
  }

  return items
}

export type SanitizedExportResult =
  | { ok: true; json: string }
  | { ok: false; reason: 'not_redacted' | 'invalid_payload' }

type SanitizedDiagnosticsSummary = Omit<DiagnosticsSummary, 'by_category'> & {
  by_category: Partial<Record<DiagnosticsCategory, DiagnosticsCategoryStats>>
}

/**
 * Validate and constrain an export response to `redacted === true` and the
 * closed set of aggregate summary fields so event rows or arbitrary metadata
 * can never enter the preview or clipboard payload.
 */
export function sanitizeRedactedExport(payload: unknown): SanitizedExportResult {
  if (!isPlainRecord(payload)) {
    return { ok: false, reason: 'invalid_payload' }
  }
  if (payload['redacted'] !== true) {
    return { ok: false, reason: 'not_redacted' }
  }

  const rawExport = payload['export']
  if (!isPlainRecord(rawExport)) {
    return { ok: false, reason: 'invalid_payload' }
  }

  const totalEvents = rawExport['total_events']
  const rawByCategory = rawExport['by_category']
  const rawStatusCounts = rawExport['status_counts']
  const rawCache = rawExport['cache']
  const rawCacheOutcomes = rawExport['cache_outcomes']

  if (
    !isNonNegativeInteger(totalEvents) ||
    !isPlainRecord(rawByCategory) ||
    !isPlainRecord(rawStatusCounts) ||
    !isPlainRecord(rawCache) ||
    !isPlainRecord(rawCacheOutcomes)
  ) {
    return { ok: false, reason: 'invalid_payload' }
  }

  const hits = rawCache['hits']
  const misses = rawCache['misses']
  const hitRate = rawCache['hit_rate']
  if (
    !isNonNegativeInteger(hits) ||
    !isNonNegativeInteger(misses) ||
    (hitRate !== null && (!isNonNegativeNumber(hitRate) || hitRate > 1))
  ) {
    return { ok: false, reason: 'invalid_payload' }
  }

  const byCategory: Partial<Record<DiagnosticsCategory, DiagnosticsCategoryStats>> = {}
  for (const [category, rawStats] of Object.entries(rawByCategory)) {
    const stats = parseCategoryStats(rawStats)
    if (!stats) {
      return { ok: false, reason: 'invalid_payload' }
    }
    if (isDiagnosticsCategory(category)) {
      byCategory[category] = stats
    }
  }

  const statusCounts = sanitizeCountMap(rawStatusCounts, STATUS_META)
  const cacheOutcomes = sanitizeCountMap(rawCacheOutcomes, CACHE_OUTCOME_LABELS)
  if (!statusCounts || !cacheOutcomes) {
    return { ok: false, reason: 'invalid_payload' }
  }

  const sanitized: SanitizedDiagnosticsSummary = {
    total_events: totalEvents,
    by_category: byCategory,
    status_counts: statusCounts,
    cache: {
      hits,
      misses,
      hit_rate: hitRate,
    },
    cache_outcomes: cacheOutcomes,
  }

  return { ok: true, json: JSON.stringify(sanitized, null, 2) }
}

/**
 * Return a privacy-safe fixed error message, never rendering raw server detail.
 * Preserves the numeric `Diagnostics request failed: <status>` format only when
 * `checkedFetch` produced a standard numeric HTTP status wrapper.
 */
export function formatSafeDiagnosticsError(
  error: unknown,
  fallback: string,
  options?: { preserveSummaryHttpStatus?: boolean },
): string {
  if (options?.preserveSummaryHttpStatus && error instanceof Error) {
    const match = SUMMARY_HTTP_ERROR_RE.exec(error.message.trim())
    if (match) {
      const code = match[1]
      const reason = (match[2] ?? '').trim().toLowerCase()
      if (code && STANDARD_HTTP_REASONS.has(reason)) {
        return `Diagnostics request failed: ${code}`
      }
    }
  }
  return fallback
}
