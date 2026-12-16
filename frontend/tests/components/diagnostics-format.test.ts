import {
  buildCacheOutcomeBreakdown,
  buildLatencyRows,
  buildStatusBreakdown,
  formatCacheHitRate,
  getCategoryLabel,
  getOperationDisplay,
  getStatusDisplay,
  sanitizeRedactedExport,
} from '@/components/diagnostics-format'

const VALID_SUMMARY = {
  total_events: 10,
  by_category: {
    chat: { count: 6, mean_duration_ms: 12.345, p95_duration_ms: 48.75 },
    app: { count: 4, mean_duration_ms: null, p95_duration_ms: null },
  },
  status_counts: { ok: 8, timeout: 2 },
  cache: { hits: 2, misses: 4, hit_rate: 0.333 },
  cache_outcomes: { cached: 2, deterministic_local: 4 },
}

describe('diagnostics-format regression checks', () => {
  it('treats out-of-range and non-finite cache hit rates or attempts as unavailable', () => {
    expect(formatCacheHitRate(1.2, 3)).toBe('—')
    expect(formatCacheHitRate(-0.1, 3)).toBe('—')
    expect(formatCacheHitRate(Number.NaN, 3)).toBe('—')
    expect(formatCacheHitRate(Number.POSITIVE_INFINITY, 3)).toBe('—')
    expect(formatCacheHitRate(0.5, -1)).toBe('—')
    expect(formatCacheHitRate(0.5, Number.NaN)).toBe('—')
    expect(formatCacheHitRate(1, 3)).toBe('100%')
    expect(formatCacheHitRate(-0, 3)).toBe('0%')
  })

  it('rejects fractional, negative, non-finite, or malformed counts instead of dropping them', () => {
    const invalidExports: unknown[] = [
      { ...VALID_SUMMARY, total_events: 4.8 },
      { ...VALID_SUMMARY, total_events: -1 },
      { ...VALID_SUMMARY, total_events: Number.NaN },
      { ...VALID_SUMMARY, total_events: Number.POSITIVE_INFINITY },
      {
        ...VALID_SUMMARY,
        by_category: { chat: { count: 2.5, mean_duration_ms: 10, p95_duration_ms: 20 } },
      },
      {
        ...VALID_SUMMARY,
        by_category: {
          ...VALID_SUMMARY.by_category,
          unknown_group: { count: -1, mean_duration_ms: null, p95_duration_ms: null },
        },
      },
      {
        ...VALID_SUMMARY,
        by_category: {
          ...VALID_SUMMARY.by_category,
          unknown_group: { count: 1.5, mean_duration_ms: 1, p95_duration_ms: 2 },
        },
      },
      {
        ...VALID_SUMMARY,
        by_category: { ...VALID_SUMMARY.by_category, unknown_group: null },
      },
      {
        ...VALID_SUMMARY,
        by_category: { chat: { count: 2, mean_duration_ms: -0.5, p95_duration_ms: 1 } },
      },
      { ...VALID_SUMMARY, status_counts: { ok: -3 } },
      { ...VALID_SUMMARY, status_counts: { ok: 1.5 } },
      { ...VALID_SUMMARY, status_counts: { ok: 3, unknown_status: 0.5 } },
      { ...VALID_SUMMARY, status_counts: { ok: 3, constructor: -1 } },
      { ...VALID_SUMMARY, status_counts: { ok: Number.NaN } },
      { ...VALID_SUMMARY, cache: { hits: 1.5, misses: 2, hit_rate: 0.5 } },
      { ...VALID_SUMMARY, cache: { hits: 1, misses: -1, hit_rate: 0.5 } },
      { ...VALID_SUMMARY, cache: { hits: Number.POSITIVE_INFINITY, misses: 1, hit_rate: 0.5 } },
      { ...VALID_SUMMARY, cache: { hits: 1, misses: 1, hit_rate: 1.2 } },
      { ...VALID_SUMMARY, cache: { hits: 1, misses: 1, hit_rate: -0.1 } },
      { ...VALID_SUMMARY, cache_outcomes: { cached: 1.2 } },
      { ...VALID_SUMMARY, cache_outcomes: { cached: 1, unknown_outcome: -2 } },
      { ...VALID_SUMMARY, cache_outcomes: { cached: Number.POSITIVE_INFINITY } },
    ]

    for (const candidate of invalidExports) {
      expect(sanitizeRedactedExport({ redacted: true, export: candidate })).toEqual({
        ok: false,
        reason: 'invalid_payload',
      })
    }
  })

  it('preserves measured fractional durations and partially populated or empty summaries', () => {
    const partial = sanitizeRedactedExport({ redacted: true, export: VALID_SUMMARY })
    expect(partial.ok).toBe(true)
    if (partial.ok) {
      expect(JSON.parse(partial.json)).toEqual(VALID_SUMMARY)
    }

    const emptySummary = {
      total_events: 0,
      by_category: {},
      status_counts: {},
      cache: { hits: 0, misses: 0, hit_rate: null },
      cache_outcomes: {},
    }
    const empty = sanitizeRedactedExport({ redacted: true, export: emptySummary })
    expect(empty.ok).toBe(true)
    if (empty.ok) {
      expect(JSON.parse(empty.json)).toEqual(emptySummary)
    }
  })

  it('safely handles prototype-like keys without leaking labels or inventing timings', () => {
    for (const key of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
      const byCategory = {
        ...VALID_SUMMARY.by_category,
        [key]: { count: 4, mean_duration_ms: 99.5, p95_duration_ms: 150.2 },
      }
      const statusCounts = { ...VALID_SUMMARY.status_counts, [key]: 3 }
      const cacheOutcomes = { ...VALID_SUMMARY.cache_outcomes, [key]: 5 }

      const latencyRows = buildLatencyRows(byCategory)
      const statusBreakdown = buildStatusBreakdown(statusCounts)
      const outcomeItems = buildCacheOutcomeBreakdown(cacheOutcomes)
      const sanitized = sanitizeRedactedExport({
        redacted: true,
        export: {
          ...VALID_SUMMARY,
          by_category: byCategory,
          status_counts: statusCounts,
          cache_outcomes: cacheOutcomes,
        },
      })

      expect(getCategoryLabel(key)).toBe('Other')
      expect(getOperationDisplay(key)).toEqual({
        label: 'Unrecognized operation',
        publicName: null,
      })
      expect(getStatusDisplay(key)).toEqual({ label: 'Other', group: 'other' })
      expect(latencyRows.find((row) => row.key === '__other__')).toEqual({
        key: '__other__',
        label: 'Other area',
        count: 4,
        meanDurationMs: null,
        p95DurationMs: null,
      })
      expect(statusBreakdown.items.find((item) => item.key === '__other__')?.count).toBe(3)
      expect(outcomeItems.find((item) => item.key === '__other__')?.count).toBe(5)
      expect(sanitized.ok).toBe(true)
      if (sanitized.ok) {
        expect(JSON.parse(sanitized.json)).toEqual({
          ...VALID_SUMMARY,
          status_counts: { ...VALID_SUMMARY.status_counts, other: 3 },
          cache_outcomes: { ...VALID_SUMMARY.cache_outcomes, other: 5 },
        })
      }

      const serialized = JSON.stringify([latencyRows, statusBreakdown, outcomeItems, sanitized])
      expect(serialized).not.toContain(key)
    }
  })

  it('keeps the failure total consistent with the labels on individual events', () => {
    const counts = { timeout: 2, http: 1, internal: 3, empty: 1, cancelled: 4, success: 9 }
    const { items, failureCount } = buildStatusBreakdown(counts)
    expect(failureCount).toBe(6)
    for (const item of items) {
      expect(getStatusDisplay(item.key)).toEqual({ label: item.label, group: item.group })
    }
  })

  it('labels panel:capabilities as Metric availability panel', () => {
    expect(getOperationDisplay('panel:capabilities')).toEqual({
      label: 'Metric availability panel',
      publicName: 'panel:capabilities',
    })
  })
})
