import {
  formatChartBucketFullDate,
  formatDurationHoursMinutes,
  formatDurationMinutes,
  formatMetricValue,
  formatNumber,
  formatStepCount,
  formatStepTotal,
  isMeasuredValue,
} from '@/lib/format'
import { isStepTrendIdentity } from '@/lib/step-method'
import type { TrendChartData } from '@/types/templates'

export type DashboardTrendMetric = 'steps' | 'heart' | 'sleep'
export type TinyTrendMetricKind = 'steps' | 'whole' | 'sleep'

export interface ReadoutFormatOptions {
  hoursStyle?: 'minutes' | 'hours-minutes' | undefined
  tinyThresholds?: boolean | undefined
}

const RESTING_HR_LABEL = /^resting\s+(?:hr|heart\s+rate)$/i
const HRV_LABEL = /^(?:hrv|heart\s+rate\s+variability)(?:\s+(?:sdnn|\(sdnn\)))?$/i
const ACTIVE_ENERGY_LABEL = /^active\s+energy$/i
const SLEEP_TREND_LABELS = new Set(['sleep', 'sleep interval coverage'])

/** Classify structured trend metrics eligible for tiny-value readout rules. */
export function classifyTinyTrendMetric(unit: string, label: string): TinyTrendMetricKind | null {
  const u = unit.trim()
  const l = label.trim()
  if (isStepTrendIdentity(l, u)) return 'steps'
  if (u.toLowerCase() === 'hours' && SLEEP_TREND_LABELS.has(l.toLowerCase())) return 'sleep'
  if (
    (u === 'bpm' && RESTING_HR_LABEL.test(l)) ||
    (u === 'ms' && HRV_LABEL.test(l)) ||
    (u === 'kJ' && ACTIVE_ENERGY_LABEL.test(l))
  ) {
    return 'whole'
  }
  return null
}

/** Expand `<` thresholds to spoken/copy wording (`<1 bpm`, `Up <1 ms`, `Down <0.1 km`). */
export function spokenReadoutValue(formatted: string): string {
  if (/^<(?=\d)/.test(formatted)) return `less than ${formatted.slice(1)}`
  return formatted.replace(/^(Up|Down) <(?=\d)/, '$1 by less than ')
}

/** Shared readout formatting options derived from the dashboard metric presentation. */
export function readoutOptionsForMetric(
  dashboardMetric?: DashboardTrendMetric,
): ReadoutFormatOptions | undefined {
  if (!dashboardMetric) return undefined
  return dashboardMetric === 'sleep'
    ? { hoursStyle: 'hours-minutes', tinyThresholds: true }
    : { tinyThresholds: true }
}

export { isMeasuredValue } from '@/lib/format'

/** Format one reading with shared helpers for charts, facts, tables, and slider aria-valuetext. */
export function formatReadout(
  value: number | null,
  unit: string,
  label: string,
  missing = 'No reading',
  options?: ReadoutFormatOptions,
): string {
  if (!isMeasuredValue(value)) return missing
  const u = unit.trim()
  if (options?.tinyThresholds && value >= 0) {
    const kind = classifyTinyTrendMetric(u, label)
    if (kind === 'steps') return formatStepTotal(value)
    if (kind === 'sleep' && value > 0 && value * 60 < 0.5) return '<1 min'
    if (kind === 'whole' && value > 0 && value < 0.5) return `<1 ${u}`
  }
  const v = Math.abs(value) < 1e-9 ? 0 : value
  const key = u.toLowerCase()
  if (key === 'minutes' || key === 'min') return formatDurationMinutes(v) ?? missing
  if (key === 'hours') {
    return (
      (options?.hoursStyle === 'hours-minutes'
        ? formatDurationHoursMinutes(v)
        : formatMetricValue(v, 'hours')) ?? missing
    )
  }
  if (key === 'kg') return `${formatNumber(v, 1)} kg`
  if (key === 'km') return formatMetricValue(v, 'km') ?? missing
  if (key === 'steps' || key === 'step') return formatStepCount(v)
  if (key === 'count') {
    return isStepTrendIdentity(label, u) ? formatStepCount(v) : formatNumber(v, 0)
  }
  return u ? (formatMetricValue(v, u) ?? missing) : formatNumber(v, 0)
}

/** Keep the displayed and copied day in sync, including coverage caveats. */
export function singleDayReading(data: TrendChartData, narrative = '') {
  if (data.granularity !== 'day' || data.series.length !== 1) return null
  const point = data.series[0]
  if (!point || !isMeasuredValue(point.value)) return null

  const metric = data.metric_label.trim()
  const label = metric.toLowerCase() === 'sleep' ? 'Sleep interval coverage' : metric
  const value = formatReadout(point.value, data.metric_unit, metric)
  // Only the boilerplate coverage count duplicates the fact on this card.
  const note = narrative.trim()
  const redundant =
    note === `${metric} was recorded on 1 day.` || note === `${metric} were recorded on 1 day.`
  return {
    bucket: point.bucket,
    date: formatChartBucketFullDate(point.bucket),
    label,
    value,
    valueIncludesLabel: metric.toLowerCase() === 'steps' && / steps?$/.test(value),
    note: redundant ? '' : note,
  }
}
