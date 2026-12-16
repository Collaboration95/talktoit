import { formatAnswerDistanceKm, formatMetricValue, formatNumber } from '@/lib/format'
import type { ComparisonMetric, PeriodMetric } from '@/types/templates'

const PARTIAL_LABELS = new Map<string, string>([
  ['Total Distance', 'Recorded distance'],
  ['Total Duration', 'Recorded duration'],
  ['Active Energy', 'Recorded active energy'],
])

type PeriodRow = { unit?: unknown; value?: unknown; measured_sessions?: unknown }
type ComparisonRow = {
  unit?: unknown
  this_value?: unknown
  last_value?: unknown
  this_measured_sessions?: unknown
  last_measured_sessions?: unknown
}

const isCount = (v: unknown, max = Number.MAX_SAFE_INTEGER): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= max
const hasValidSide = (measured: unknown, value: unknown, max: number): boolean =>
  isCount(measured, max) && (measured === 0) === (value === null)
const hasSidedKey = (row: ComparisonRow): boolean =>
  row.this_measured_sessions !== undefined || row.last_measured_sessions !== undefined
const hasObservedMeta = (r: Record<string, unknown>): boolean =>
  (r['value_basis'] ??
    r['this_observed_days'] ??
    r['this_requested_days'] ??
    r['last_observed_days'] ??
    r['last_requested_days']) != null
const formatCount = (measured: number, total: number): string =>
  `${formatNumber(measured || 0, 0)} of ${formatNumber(total || 0, 0)} ${total === 1 ? 'workout' : 'workouts'}`
const partialLabel = (label: string, hasRecorded: boolean): string =>
  hasRecorded ? (PARTIAL_LABELS.get(label) ?? label) : label
const findSessions = <T extends { unit?: unknown }>(rows: readonly T[]): T | null => {
  const matches = rows.filter((row) => row.unit === 'sessions')
  return matches.length === 1 ? (matches[0] ?? null) : null
}

export function periodTotalSessions(metrics: readonly PeriodRow[]): number | null {
  const row = findSessions(metrics)
  return row && row.measured_sessions === undefined && isCount(row.value) ? row.value : null
}

export function comparisonSessionTotals(
  metrics: readonly ComparisonRow[],
): readonly [number, number] | null {
  const row = findSessions(metrics)
  return row && !hasSidedKey(row) && isCount(row.this_value) && isCount(row.last_value)
    ? [row.this_value, row.last_value]
    : null
}

export function isValidPeriodWorkoutCoverage(metrics: readonly Record<string, unknown>[]): boolean {
  if (metrics.some(hasSidedKey)) return false
  if (!metrics.some((m) => m['measured_sessions'] !== undefined)) return true
  const total = periodTotalSessions(metrics)
  return (
    total !== null &&
    metrics.every(
      (m) =>
        !hasObservedMeta(m) &&
        (m['unit'] === 'sessions' || hasValidSide(m['measured_sessions'], m['value'], total)),
    )
  )
}

export function isValidComparisonWorkoutCoverage(
  metrics: readonly Record<string, unknown>[],
): boolean {
  if (metrics.some((m) => m['measured_sessions'] !== undefined)) return false
  if (!metrics.some(hasSidedKey)) return true
  const totals = comparisonSessionTotals(metrics)
  return (
    totals !== null &&
    metrics.every(
      (m) =>
        !hasObservedMeta(m) &&
        (m['unit'] === 'sessions' ||
          (hasValidSide(m['this_measured_sessions'], m['this_value'], totals[0]) &&
            hasValidSide(m['last_measured_sessions'], m['last_value'], totals[1]) &&
            ((m['this_value'] !== null && m['last_value'] !== null) || m['delta'] === null))),
    )
  )
}

export const formatPeriodMetricValue = (value: number | null, unit: string): string | null =>
  unit.trim() === 'km'
    ? formatAnswerDistanceKm(value === 0 ? 0 : value, 'km')
    : formatMetricValue(value === 0 ? 0 : value, unit.trim())

export function describePeriodMetricCoverage(metric: PeriodMetric, total: number | null) {
  const label = metric.label.trim()
  const measured = metric.measured_sessions
  if (
    total === null ||
    metric.unit === 'sessions' ||
    !isCount(measured, total) ||
    measured >= total
  )
    return { label, note: null }
  return { label: partialLabel(label, metric.value !== null), note: formatCount(measured, total) }
}

export function describeComparisonRowCoverage(
  metric: ComparisonMetric,
  totals: readonly [number, number] | null,
) {
  const label = metric.label.trim()
  const tm = metric.this_measured_sessions
  const lm = metric.last_measured_sessions
  if (!totals || metric.unit === 'sessions') return { label, thisNote: null, lastNote: null }
  const [thisTotal, lastTotal] = totals
  if (!isCount(tm, thisTotal) || !isCount(lm, lastTotal) || (tm >= thisTotal && lm >= lastTotal))
    return { label, thisNote: null, lastNote: null }
  return {
    label: partialLabel(label, metric.this_value !== null || metric.last_value !== null),
    thisNote: formatCount(tm, thisTotal),
    lastNote: formatCount(lm, lastTotal),
  }
}
