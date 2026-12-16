import { isMeasuredValue } from '@/lib/format'
import type { ComparisonData, ComparisonMetric, TrendChartData } from '@/types/templates'

export const STEP_COUNTING_NOTE =
  'Step totals include all sources. Two devices can count the same steps.'

const STEP_TREND_UNITS = new Set(['count', 'steps', 'step'])
const STEP_COMPARISON_LABELS = new Set(['steps per observed day', 'steps'])

/** True only for validated step trend metric identities (never titles, prose, or generic count). */
export function isStepTrendIdentity(metricLabel: string, metricUnit: string): boolean {
  return (
    metricLabel.trim().toLowerCase() === 'steps' &&
    STEP_TREND_UNITS.has(metricUnit.trim().toLowerCase())
  )
}

/** True when a validated trend series identifies steps and has at least one measured reading (including 0). */
export function hasMeasuredStepTrend(
  data: Pick<TrendChartData, 'metric_label' | 'metric_unit' | 'series'> | null,
): boolean {
  return (
    data !== null &&
    isStepTrendIdentity(data.metric_label, data.metric_unit) &&
    data.series.some((point) => isMeasuredValue(point.value))
  )
}

const isMeasuredSide = (value: number | null, observedDays: number | null | undefined) =>
  isMeasuredValue(value) && (observedDays == null || observedDays > 0)

const isStepComparisonMetric = (metric: ComparisonMetric) =>
  metric.value_basis !== 'observation_mean' &&
  STEP_COMPARISON_LABELS.has(metric.label.trim().toLowerCase()) &&
  metric.unit.trim().toLowerCase() === 'steps/day'

/** True when a comparison displays at least one measured step value (including real 0 with observed days). */
export function hasMeasuredStepComparison(data: Pick<ComparisonData, 'metrics'>): boolean {
  return data.metrics.some(
    (metric) =>
      isStepComparisonMetric(metric) &&
      (isMeasuredSide(metric.this_value, metric.this_observed_days) ||
        isMeasuredSide(metric.last_value, metric.last_observed_days)),
  )
}

/** Append the step-counting note once after existing summary text; never emit note-only output. */
export function appendStepCountingNote(summary: string): string {
  const trimmed = summary.trim()
  if (!trimmed) return ''
  return trimmed.includes(STEP_COUNTING_NOTE) ? trimmed : `${trimmed}\n${STEP_COUNTING_NOTE}`
}
