import { isMeasuredValue, spokenReadoutValue } from '@/charts/trend-readout'
import {
  chatSingleReading,
  firstAtRiskTrendPoint,
  formatChatTrendValue,
  formatTrendBucketDate,
  isCanonicalTrendCoverage,
  isSleepHoursTrend,
  resolveSleepNote,
  resolveTrendRange,
  resolveTrendScope,
  sanitizeTrendNarrative,
  sleepDailyRecordCoverage,
  sleepRecordStarts,
  sleepTrendTitle,
} from '@/lib/chat-trend'
import type { TrendDateRange } from '@/lib/chat-trend'
import {
  compactPeriodLabel,
  formatDateRange,
  formatMeasuredAverage,
  formatMetricValue,
  formatNumber,
  formatSignedMetricValue,
  formatStepCount,
  formatStepTotal,
} from '@/lib/format'
import {
  appendStepCountingNote,
  hasMeasuredStepComparison,
  isStepTrendIdentity,
  STEP_COUNTING_NOTE,
} from '@/lib/step-method'
import {
  comparisonSessionTotals,
  describeComparisonRowCoverage,
  describePeriodMetricCoverage,
  formatPeriodMetricValue,
  periodTotalSessions,
} from '@/lib/workout-coverage'
import type {
  ComparisonData,
  ComparisonMetric,
  MetricAverageData,
  PeriodSummaryData,
  StepTotalData,
  TrendChartData,
} from '@/types/templates'

const GENERIC_COMPARISON_TITLE = 'Measured metric comparison'

export const hasComparisonDelta = (metric: ComparisonMetric): boolean =>
  metric.this_value != null && metric.last_value != null && metric.delta != null

export const isMeasuredAverageMetric = (metric: ComparisonMetric): boolean =>
  metric.value_basis === 'observed_day_mean' || metric.value_basis === 'observation_mean'

export interface ComparisonTitleInfo {
  first: string
  second: string
  periods: string
  context: string | null
  hasPeriods: boolean
}

/** Parse compact period labels and the generated `<context>: <first> vs <second>` title shape. */
export function parseComparisonTitle(data: ComparisonData): ComparisonTitleInfo {
  const rawFirst = data.this_period_label.trim()
  const rawSecond = data.last_period_label.trim()
  const first = compactPeriodLabel(rawFirst)
  const second = compactPeriodLabel(rawSecond)
  const rawPeriods = `${rawFirst} vs ${rawSecond}`
  const periods = `${first} vs ${second}`
  const title = data.title.trim()

  if (title === rawPeriods || title === periods) {
    return { first, second, periods, context: null, hasPeriods: true }
  }

  for (const suffix of [`: ${rawPeriods}`, `: ${periods}`]) {
    if (title.endsWith(suffix)) {
      return {
        first,
        second,
        periods,
        context: title.slice(0, -suffix.length).trim() || null,
        hasPeriods: true,
      }
    }
  }

  return { first, second, periods, context: null, hasPeriods: false }
}

function comparisonHeading(data: ComparisonData): string {
  const { periods, context, hasPeriods } = parseComparisonTitle(data)
  const title = data.title.trim()

  if (title === GENERIC_COMPARISON_TITLE || hasPeriods) {
    return context ? `${context}: ${periods}` : periods
  }

  return title.includes(':') ? `${title} · ${periods}` : `${title}: ${periods}`
}

function formatComparisonReading(
  value: number | null,
  unit: string,
  observed: number | null | undefined,
  requested: number | null | undefined,
  workoutNote: string | null = null,
  measuredAverage = false,
): string {
  const formatted = measuredAverage
    ? formatMeasuredAverage(value, unit)
    : formatMetricValue(value === 0 ? 0 : value, unit)
  const reading = formatted !== null ? spokenReadoutValue(formatted) : 'No measurement'
  const coverage =
    observed != null && requested != null ? `${observed}/${requested} days` : workoutNote
  return coverage ? `${reading} (${coverage})` : reading
}

function formatComparisonRow(
  metric: ComparisonMetric,
  workoutCoverage: readonly [number, number] | null,
): string {
  const coverage = describeComparisonRowCoverage(metric, workoutCoverage)
  const unit = metric.unit.trim()
  const measuredAverage = isMeasuredAverageMetric(metric)
  const first = formatComparisonReading(
    metric.this_value,
    unit,
    metric.this_observed_days,
    metric.this_requested_days,
    coverage.thisNote,
    measuredAverage,
  )
  const second = formatComparisonReading(
    metric.last_value,
    unit,
    metric.last_observed_days,
    metric.last_requested_days,
    coverage.lastNote,
    measuredAverage,
  )
  const delta = hasComparisonDelta(metric) ? formatSignedMetricValue(metric.delta, unit) : null
  const change = delta !== null ? spokenReadoutValue(delta) : 'No comparison'
  return `${coverage.label}: ${first} vs ${second} · ${change}`
}

/** Format a validated non-empty comparison as concise plain text using rendered labels only. */
export function formatComparisonSummary(data: ComparisonData): string {
  if (data.metrics.length === 0) return ''
  const workoutCoverage = comparisonSessionTotals(data.metrics)
  const hasCoverage = data.metrics.some(
    (metric) =>
      (metric.this_observed_days != null && metric.this_requested_days != null) ||
      (metric.last_observed_days != null && metric.last_requested_days != null),
  )
  const notes: string[] = []
  if (hasCoverage) notes.push('Days with readings / days requested.')
  if (data.metrics.some(hasComparisonDelta))
    notes.push('Change is first minus second before rounding.')
  const lines = [
    comparisonHeading(data),
    ...data.metrics.map((metric) => formatComparisonRow(metric, workoutCoverage)),
  ]
  if (notes.length > 0) lines.push(notes.join(' '))
  if (hasMeasuredStepComparison(data)) lines.push(STEP_COUNTING_NOTE)
  return lines.join('\n')
}

const PERIOD_SENTENCE_UNITS = new Set(['km', 'm', 'min', 'hours'])

export function formatPeriodSummaryCopy(data: PeriodSummaryData, narrative: string): string {
  const text = narrative.trim()
  if (!text) return ''
  const totalSessions = periodTotalSessions(data.metrics)
  if (totalSessions === null) return text

  const extraLines: string[] = []
  for (const metric of data.metrics) {
    const { label, note } = describePeriodMetricCoverage(metric, totalSessions)
    if (!note || (metric.value !== null && PERIOD_SENTENCE_UNITS.has(metric.unit.trim()))) continue
    const formatted = formatPeriodMetricValue(metric.value, metric.unit) ?? 'No measurement'
    extraLines.push(`${label}: ${formatted} (${note})`)
  }
  return extraLines.length > 0 ? [text, ...extraLines].join('\n') : text
}

const SHORT_GROUPED_SUMMARY_LIMIT = 6

/**
 * Format a validated Chat trend answer for plain-text copy.
 * Preserves legacy unbounded grouped answers as empty (so the caller uses narrative),
 * and produces a concise standalone summary for single-day, single-partial, and bounded trends.
 */
export function formatTrendSummary(
  data: TrendChartData,
  narrative: string,
  validatedRange?: TrendDateRange | null,
): string {
  const range = validatedRange !== undefined ? validatedRange : resolveTrendRange(data)
  const finish = (summary: string) =>
    isStepTrendIdentity(data.metric_label, data.metric_unit)
      ? appendStepCountingNote(summary)
      : summary
  const single = chatSingleReading(data, narrative, range)
  if (single) {
    const { date, label, value, valueIncludesLabel, detail, note } = single
    const spoken = spokenReadoutValue(value)
    const summary = valueIncludesLabel ? `${date} · ${spoken}` : `${date} · ${label} · ${spoken}`
    const lines = [summary, ...(detail ? [detail] : []), ...(note ? [note] : [])]
    return finish(lines.join('\n'))
  }

  const formatValue = (value: number | null) =>
    spokenReadoutValue(formatChatTrendValue(value, data.metric_unit, data.metric_label))
  const rawNarrative = narrative.trim()
  const atRiskPoint = !range && rawNarrative ? firstAtRiskTrendPoint(data) : undefined
  const safeNarrative = sanitizeTrendNarrative(data, narrative, atRiskPoint)
  if (!range) {
    if (!rawNarrative || safeNarrative !== '' || !atRiskPoint) return ''
    const point = atRiskPoint
    const pointDate = formatTrendBucketDate(point.bucket, data.granularity, null)
    const pointValue = formatValue(point.value)
    const sleep = isSleepHoursTrend(data.metric_unit, data.metric_label)
    const metric = data.metric_label.trim()
    const heading = (sleepTrendTitle(data) ?? data.title).trim() || metric
    const includeMetric =
      !sleep &&
      metric !== '' &&
      !(metric.toLowerCase() === 'steps' && / steps?$/.test(pointValue)) &&
      !heading.toLowerCase().includes(metric.toLowerCase())
    const reading = includeMetric ? `${metric} · ${pointValue}` : pointValue
    const row =
      data.series.length === 1 ? `${pointDate}: ${reading}` : `Recorded (${pointDate}): ${reading}`
    const lines = [...(heading ? [heading] : []), row]
    if (sleep) {
      lines.push(resolveSleepNote('', data.series.length > 1 || data.granularity !== 'day').note)
    }
    return finish(lines.join('\n'))
  }

  const sleep = isSleepHoursTrend(data.metric_unit, data.metric_label)
  const sleepMultiDay = sleep && data.granularity !== 'day'
  const trimmedTitle = (sleepTrendTitle(data) ?? data.title).trim()
  const { scopeLabel, inTitle } = resolveTrendScope(trimmedTitle, range)
  const heading = !trimmedTitle
    ? scopeLabel
    : inTitle
      ? trimmedTitle
      : `${trimmedTitle}: ${scopeLabel}`
  let note = sleep ? resolveSleepNote(safeNarrative, true).note : safeNarrative
  let measuredCount = 0
  let latestIndex = -1
  for (let i = 0; i < data.series.length; i += 1) {
    if (isMeasuredValue(data.series[i]?.value)) {
      measuredCount += 1
      latestIndex = i
    }
  }

  if (measuredCount === 0) {
    return `${heading}\n${rawNarrative || 'No recorded readings in this period.'}`
  }

  if (data.series.length === 1) {
    const point = data.series[0]!
    const dateText = formatTrendBucketDate(point.bucket, data.granularity, range)
    const value = formatValue(point.value)
    const redundant =
      !note || isCanonicalTrendCoverage(data, note, { bucketCount: 1, measuredCount: 1 })
    const lines = [heading, `${dateText}: ${value}`]
    if (!redundant && note) lines.push(note)
    return finish(lines.join('\n'))
  }

  const withDetail = (line: string, detail?: string | null) =>
    detail ? `${line} · ${detail}` : line
  const sleepCounts = sleepRecordStarts(data, range)

  if (data.granularity !== 'day' && data.series.length <= SHORT_GROUPED_SUMMARY_LIMIT) {
    if (sleepCounts?.allMeasured) note = resolveSleepNote(safeNarrative, false).note
    const rows = data.series.map((point, index) => {
      const dateText = formatTrendBucketDate(point.bucket, data.granularity, range, sleepMultiDay)
      const value = formatValue(point.value)
      return withDetail(`${dateText}: ${value}`, sleepCounts?.details[index])
    })
    const redundant =
      !note ||
      isCanonicalTrendCoverage(data, note, {
        bucketCount: data.series.length,
        measuredCount,
      })
    const lines = [heading, ...rows]
    if (!redundant && note) lines.push(note)
    return finish(lines.join('\n'))
  }

  const latestPoint = data.series[latestIndex]!
  const latestDate = formatTrendBucketDate(
    latestPoint.bucket,
    data.granularity,
    range,
    sleepMultiDay,
  )
  const latestValue = formatValue(latestPoint.value)
  const latestDetail = sleepCounts?.details[latestIndex] ?? null
  const dailySleepCoverage =
    sleep && data.granularity === 'day' ? sleepDailyRecordCoverage(data, range) : null
  if (sleepCounts?.hasCount(latestIndex) || dailySleepCoverage) {
    note = resolveSleepNote(safeNarrative, false).note
  }
  const lines = [heading, withDetail(`Latest (${latestDate}): ${latestValue}`, latestDetail)]
  if (dailySleepCoverage && !note.includes(dailySleepCoverage)) {
    lines.push(dailySleepCoverage)
  }
  if (note) {
    lines.push(note)
  } else if (measuredCount < data.series.length) {
    lines.push(
      `${formatNumber(measuredCount, 0)} of ${formatNumber(data.series.length, 0)} ${data.granularity}s with readings.`,
    )
  }
  return finish(lines.join('\n'))
}

/** Format the shared display parts for a validated `step_total` card and copy summary. */
export function formatStepTotalParts(data: StepTotalData): {
  dateSpan: string
  total: string
  coverage: string
} {
  return {
    dateSpan: compactPeriodLabel(formatDateRange(data.start_date, data.end_date)),
    total: formatStepTotal(data.total_steps),
    coverage: `${formatNumber(data.observed_days, 0)} of ${formatNumber(data.requested_days, 0)} days recorded`,
  }
}

/** Format a validated step total as concise standalone plain text from structured fields only. */
export function formatStepTotalSummary(data: StepTotalData): string {
  const { dateSpan, total, coverage } = formatStepTotalParts(data)
  const coverageLine =
    data.observed_days < data.requested_days
      ? `${coverage}. Days without step data are not estimated.`
      : coverage
  return `${dateSpan} · ${spokenReadoutValue(total)}\n${coverageLine}\n${STEP_COUNTING_NOTE}`
}

const METRIC_AVERAGE_HEADINGS: Record<MetricAverageData['metric_id'], string> = {
  steps: 'Average daily steps',
  resting_hr: 'Average resting heart rate',
  hrv: 'Average HRV (SDNN)',
}

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many)

/** Format the shared display parts for a validated `metric_average` card and copy summary. */
export function formatMetricAverageParts(data: MetricAverageData) {
  const heading = METRIC_AVERAGE_HEADINGS[data.metric_id]
  const dateSpan = compactPeriodLabel(formatDateRange(data.start_date, data.end_date))
  const observed = formatNumber(data.observed_days, 0)
  const requested = formatNumber(data.requested_days, 0)

  if (data.metric_id === 'steps') {
    const value = data.mean > 0 && data.mean < 0.5 ? '<1 step' : formatStepCount(data.mean)
    const zeroClause =
      data.zero_days > 0
        ? `, including ${formatNumber(data.zero_days, 0)} ${plural(data.zero_days, 'day', 'days')} with 0 steps`
        : ''
    const detail = [
      `in total. Based on ${observed} of ${requested} days${zeroClause}.`,
      ...(data.observed_days < data.requested_days
        ? ['Days without usable step readings are excluded.']
        : []),
    ].join(' ')
    return {
      heading,
      dateSpan,
      value,
      basisSuffix: 'per day with usable readings',
      total: formatStepTotal(data.total_steps),
      detail,
      note: STEP_COUNTING_NOTE,
    }
  }

  const unit = data.metric_id === 'resting_hr' ? 'bpm' : 'ms'
  const value = formatMeasuredAverage(data.mean, unit)!
  const count = formatNumber(data.measurement_count, 0)
  const readingUnit = plural(data.measurement_count, 'reading', 'readings')
  const detail = `${count} ${readingUnit} on ${observed} of ${requested} days. Each reading counts equally.`
  return {
    heading,
    dateSpan,
    value,
    basisSuffix: null,
    total: null,
    detail,
    note: null,
  }
}

/** Format a validated metric average as standalone plain text from structured fields only. */
export function formatMetricAverageSummary(data: MetricAverageData): string {
  const { heading, dateSpan, value, basisSuffix, total, detail, note } =
    formatMetricAverageParts(data)
  const spokenValue = spokenReadoutValue(value)
  const primaryLine = basisSuffix ? `${spokenValue} ${basisSuffix}` : spokenValue
  const detailLine = total ? `${spokenReadoutValue(total)} ${detail}` : detail
  return [`${heading} · ${dateSpan}`, primaryLine, detailLine, ...(note ? [note] : [])].join('\n')
}
