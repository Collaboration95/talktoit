import {
  classifyTinyTrendMetric,
  formatReadout,
  isMeasuredValue,
  type TinyTrendMetricKind,
} from '@/charts/trend-readout'
import type { TrendPresentation } from '@/charts/trend-line'
import {
  compactPeriodLabel,
  formatBucketLabel,
  formatChartBucketFullDate,
  formatCompactDateSpan,
  formatDateRange,
  formatNumber,
  formatStepTotal,
  inclusiveCalendarDays,
  isValidDateOnly,
  trendBucketDateBounds,
  trendSeriesCoversWindow,
} from '@/lib/format'
import type { TrendChartData, TrendPoint } from '@/types/templates'

export interface TrendDateRange {
  start: string
  end: string
}

export interface ChatSingleReading {
  dateTime?: string
  date: string
  label: string
  value: string
  valueIncludesLabel: boolean
  detail?: string
  note: string
  isSleep?: boolean
}

// Proportional sans-serif width rank for Jan..Dec (May/Mar widest, Jul narrowest).
const MONTH_RANK = [3, 4, 11, 6, 12, 2, 1, 10, 9, 5, 8, 7] as const

const CANONICAL_SLEEP_NARRATIVE =
  'Measured sleep interval coverage includes awake and in-bed records. It does not measure time asleep. Missing periods have no matching records.'

const SLEEP_NOTE =
  'Records are grouped by start date and can include time awake or in bed. This does not measure time asleep.'

const SLEEP_COUNT_UNAVAILABLE = 'Count of start dates unavailable.'
const MAX_TREND_FACT_POINTS = 8

function isAtRiskTrendValue(raw: number | null | undefined, kind: TinyTrendMetricKind): boolean {
  if (!isMeasuredValue(raw) || raw <= 0) return false
  if (kind === 'sleep') return raw * 60 < 0.5
  if (kind === 'whole') return raw < 0.5
  if (Number.isInteger(raw)) return false
  return formatStepTotal(raw).includes('.')
}

/** Return the first representative point whose rounded narration fact differs from display. */
export function firstAtRiskTrendPoint(data: TrendChartData): TrendPoint | null {
  if (data.granularity !== 'day' && data.granularity !== 'week' && data.granularity !== 'month') {
    return null
  }
  const kind = classifyTinyTrendMetric(data.metric_unit, data.metric_label)
  if (!kind) return null
  const { series } = data
  const half = MAX_TREND_FACT_POINTS / 2
  const headEnd = Math.min(series.length, half)
  for (let i = 0; i < headEnd; i += 1) {
    const point = series[i]
    if (point && isAtRiskTrendValue(point.value, kind)) return point
  }
  const tailStart = Math.max(headEnd, series.length - half)
  for (let i = tailStart; i < series.length; i += 1) {
    const point = series[i]
    if (point && isAtRiskTrendValue(point.value, kind)) return point
  }
  return null
}

/** Match the exact local coverage sentence generated for non-sleep trends. */
export function isCanonicalTrendCoverage(
  data: Pick<TrendChartData, 'metric_label' | 'granularity' | 'series'>,
  narrative: string,
  counts?: { bucketCount: number; measuredCount: number },
): boolean {
  const trimmed = narrative.trim()
  const metric = data.metric_label.trim()
  if (!trimmed || !metric || !trimmed.endsWith('.')) return false
  const preposition = data.granularity === 'day' ? 'on' : 'in'
  const wasPrefix = `${metric} was recorded ${preposition} `
  const werePrefix = `${metric} were recorded ${preposition} `
  if (!trimmed.startsWith(wasPrefix) && !trimmed.startsWith(werePrefix)) return false
  const bucketCount = counts ? counts.bucketCount : data.series.length
  let measuredCount = counts ? counts.measuredCount : 0
  if (!counts) {
    for (let i = 0; i < bucketCount; i += 1) {
      if (isMeasuredValue(data.series[i]?.value)) measuredCount += 1
    }
  }
  if (bucketCount <= 0 || measuredCount <= 0) return false
  const span =
    measuredCount === bucketCount
      ? bucketCount === 1
        ? `1 ${data.granularity}`
        : `all ${formatNumber(bucketCount, 0)} ${data.granularity}s`
      : `${formatNumber(measuredCount, 0)} of ${formatNumber(bucketCount, 0)} ${data.granularity}s`
  return trimmed === `${wasPrefix}${span}.` || trimmed === `${werePrefix}${span}.`
}

/**
 * Hide untrusted prose on validated at-risk trends while keeping safe canonical
 * coverage and sleep caveats, and preserving every unaffected custom note.
 */
export function sanitizeTrendNarrative(
  data: TrendChartData,
  narrative: string,
  atRiskPoint?: TrendPoint | null,
): string {
  const trimmed = narrative.trim()
  if (!trimmed) return ''
  const kind = classifyTinyTrendMetric(data.metric_unit, data.metric_label)
  if (!kind) return trimmed
  if (kind === 'sleep') {
    if (trimmed === CANONICAL_SLEEP_NARRATIVE) return trimmed
  } else if (isCanonicalTrendCoverage(data, trimmed)) {
    return trimmed
  }
  const atRisk = atRiskPoint !== undefined ? atRiskPoint : firstAtRiskTrendPoint(data)
  return atRisk === null ? trimmed : ''
}

function isSleepCountMetric(unit: string, label: string): boolean {
  return classifyTinyTrendMetric(unit, label) === 'sleep'
}

function isValidBoundedRange(range: TrendDateRange | null): range is TrendDateRange {
  return (
    range !== null &&
    range.start !== '0001-01-01' &&
    range.end !== '9999-12-31' &&
    inclusiveCalendarDays(range.start, range.end) !== null
  )
}

function formatRecordStartCount(
  rawCount: unknown,
  clipped: { start: string; end: string } | null,
  granularity: 'week' | 'month',
): string | null {
  if (typeof rawCount !== 'number' || !Number.isSafeInteger(rawCount) || rawCount < 1 || !clipped) {
    return null
  }
  const total = inclusiveCalendarDays(clipped.start, clipped.end)
  if (total === null || total > (granularity === 'week' ? 7 : 31) || rawCount > total) return null
  return `Records started on ${rawCount} of ${total} ${total === 1 ? 'day' : 'days'}.`
}

/** Resolve per-point sleep record-start labels for bounded weekly/monthly Chat series. */
export function sleepRecordStarts(data: TrendChartData, range: TrendDateRange | null) {
  if (
    data.granularity === 'day' ||
    !isValidBoundedRange(range) ||
    !isSleepCountMetric(data.metric_unit, data.metric_label) ||
    (data.series.length === 1 && range.start === range.end)
  ) {
    return null
  }
  const granularity = data.granularity
  let measured = 0
  let validCount = 0
  const rawDetails = data.series.map((point) => {
    if (!isMeasuredValue(point.value)) return null
    measured += 1
    const line = formatRecordStartCount(
      point.record_start_days,
      clippedBucketBounds(point.bucket, granularity, range),
      granularity,
    )
    if (line) validCount += 1
    return line
  })
  if (validCount === 0) return null
  const allMeasured = measured > 0 && validCount === measured
  const details = allMeasured
    ? rawDetails
    : rawDetails.map(
        (line, index) =>
          line ?? (isMeasuredValue(data.series[index]?.value) ? SLEEP_COUNT_UNAVAILABLE : null),
      )
  const reserveCandidates = details.filter((line): line is string => line !== null)
  const reserveDetail = data.series.length > 1 ? widestLabel(reserveCandidates) : undefined
  return {
    details,
    hasCount: (index: number) => rawDetails[index] != null,
    allMeasured,
    ...(reserveDetail ? { reserveDetail } : {}),
  }
}

/** Derive authoritative record-day coverage for a bounded multi-day daily sleep series. */
export function sleepDailyRecordCoverage(
  data: TrendChartData,
  range: TrendDateRange | null,
): string | null {
  if (
    data.granularity !== 'day' ||
    !Array.isArray(data.series) ||
    data.series.length <= 1 ||
    !isValidBoundedRange(range) ||
    range.start === range.end ||
    data.start_date !== range.start ||
    data.end_date !== range.end ||
    !isSleepCountMetric(data.metric_unit, data.metric_label)
  ) {
    return null
  }
  let measured = 0
  const covers = trendSeriesCoversWindow(
    data.series,
    'day',
    range.start,
    range.end,
    (row, expected) => {
      if (!row || typeof row !== 'object') return false
      const point = row as { bucket?: unknown; value?: unknown }
      if (point.bucket !== expected) return false
      if (point.value === null) return true
      if (typeof point.value === 'number' && Number.isFinite(point.value) && point.value >= 0) {
        measured += 1
        return true
      }
      return false
    },
  )
  if (!covers || measured === 0) return null
  const total = data.series.length
  return `Records started on ${formatNumber(measured, 0)} of ${formatNumber(total, 0)} days.`
}

/** True for Chat sleep trend series whose underlying unit is hours. */
export function isSleepHoursTrend(unit: string, label: string): boolean {
  return unit.trim().toLowerCase() === 'hours' && /\bsleep\b/i.test(label)
}

export function sleepTrendTitle(
  data: Pick<TrendChartData, 'granularity' | 'metric_label' | 'metric_unit'>,
): string | null {
  if (!isSleepHoursTrend(data.metric_unit, data.metric_label)) return null
  if (data.granularity === 'day') return 'Sleep records · daily'
  return `Sleep records · ${data.granularity === 'week' ? 'weekly' : 'monthly'} totals`
}

/** Replace only the exact default sleep narrative (or blank) while preserving custom prose. */
export function resolveSleepNote(
  narrative: string,
  multiDay: boolean,
): { note: string; isDefault: boolean } {
  const trimmed = narrative.trim()
  if (!trimmed || trimmed === CANONICAL_SLEEP_NARRATIVE) {
    return {
      note: multiDay ? `${SLEEP_NOTE} Some days may have no records.` : SLEEP_NOTE,
      isDefault: true,
    }
  }
  return { note: trimmed, isDefault: false }
}

/**
 * Format one Chat trend reading. Renders sleep hour values as `7 h` / `7 h 30 min`
 * with whole-minute accuracy while delegating all other metrics to shared `formatReadout`.
 */
export function formatChatTrendValue(
  value: number | null,
  unit: string,
  label: string,
  missing = isSleepHoursTrend(unit, label) ? 'No records' : 'No reading',
): string {
  const sleep = isSleepHoursTrend(unit, label)
  return formatReadout(value, unit, label, missing, {
    tinyThresholds: true,
    ...(sleep ? { hoursStyle: 'hours-minutes' as const } : {}),
  })
}

/**
 * Return the validated inclusive requested date range when `start_date` and `end_date`
 * form a valid ordered non-sentinel window covered by `series`; otherwise null.
 */
export function resolveTrendRange(data: TrendChartData): TrendDateRange | null {
  const { start_date: start, end_date: end } = data
  if (!isValidDateOnly(start) || !isValidDateOnly(end)) return null
  return trendSeriesCoversWindow(data.series, data.granularity, start, end) ? { start, end } : null
}

/** Format a validated range once and check whether the title already carries that scope. */
export function resolveTrendScope(
  title: string,
  range: TrendDateRange,
): { scopeLabel: string; inTitle: boolean } {
  const fullRange = formatDateRange(range.start, range.end)
  const scopeLabel = compactPeriodLabel(fullRange)
  const trimmed = title.trim()
  return {
    scopeLabel,
    inTitle: trimmed.includes(scopeLabel) || trimmed.includes(fullRange),
  }
}

function clippedBucketBounds(
  bucket: string,
  granularity: TrendChartData['granularity'],
  range: TrendDateRange | null,
): { start: string; end: string; partial: boolean } | null {
  const bounds = trendBucketDateBounds(bucket, granularity)
  if (!bounds) return null
  if (!range) return { start: bounds.start, end: bounds.end, partial: false }
  const start = bounds.start < range.start ? range.start : bounds.start
  const end = bounds.end > range.end ? range.end : bounds.end
  if (start > end) return null
  return { start, end, partial: start !== bounds.start || end !== bounds.end }
}

/** Format one bucket's readout / summary / table date label lazily on demand. */
export function formatTrendBucketDate(
  bucket: string,
  granularity: TrendChartData['granularity'],
  range: TrendDateRange | null,
  explicitSpan = false,
): string {
  const clipped = clippedBucketBounds(bucket, granularity, range)
  if (clipped && (clipped.partial || (explicitSpan && range !== null && granularity !== 'day'))) {
    const span = compactPeriodLabel(formatDateRange(clipped.start, clipped.end))
    return explicitSpan && clipped.partial && granularity !== 'day'
      ? `${span} · partial ${granularity}`
      : span
  }
  const fullDate = formatChartBucketFullDate(bucket)
  if (!clipped || granularity === 'day') return fullDate
  return granularity === 'week' ? `Week of ${fullDate}` : `Month starting ${fullDate}`
}

function formatClippedAxisLabel(
  bucket: string,
  granularity: TrendChartData['granularity'],
  range: TrendDateRange,
  includeYear: boolean,
  compact: boolean,
): string | null {
  const clipped = clippedBucketBounds(bucket, granularity, range)
  if (!clipped?.partial) return null
  return compact
    ? formatBucketLabel(clipped.start, { includeYear })
    : formatCompactDateSpan(clipped.start, clipped.end, { includeYear })
}

function visualWidthScore(text: string): number {
  let score = 0
  for (const ch of text) {
    if (ch === ' ') score += 0.45
    else if (/[ilI.,:;'\u2013-]/.test(ch)) score += 0.55
    else if (/[MWmw]/.test(ch)) score += 1.35
    else if (/[A-Z0-9]/.test(ch)) score += 1.05
    else score += 0.9
  }
  return score
}

function widestLabel(labels: readonly string[]): string | undefined {
  let best: string | undefined
  let bestScore = -1
  for (const label of labels) {
    const score = visualWidthScore(label)
    if (score > bestScore) {
      bestScore = score
      best = label
    }
  }
  return best
}

function endpointIncludeYear(data: TrendChartData, range: TrendDateRange): boolean | undefined {
  const { series, granularity } = data
  const n = series.length
  if (n === 0) return undefined
  const years = new Set<string>()
  for (const idx of n === 1 ? [0] : [0, n - 1]) {
    const clipped = clippedBucketBounds(series[idx]!.bucket, granularity, range)
    if (!clipped) continue
    years.add(clipped.start.slice(0, 4))
    if (clipped.partial) years.add(clipped.end.slice(0, 4))
  }
  return years.size > 0 ? years.size > 1 : undefined
}

function pickReserveDate(
  data: TrendChartData,
  range: TrendDateRange | null,
  explicitSpan = false,
): string | undefined {
  const { series, granularity } = data
  const n = series.length
  if (n <= 1) return undefined
  const candidates = [
    formatTrendBucketDate(series[0]!.bucket, granularity, range, explicitSpan),
    formatTrendBucketDate(series[n - 1]!.bucket, granularity, range, explicitSpan),
  ]
  if (n > 2) {
    // Pick one representative interior full period in O(1) pure integer checks (1 Intl call).
    const inner = n - 2
    const samples = Math.min(inner, 24)
    let bestBucket = series[1]!.bucket
    let bestScore = -1
    for (let k = 0; k < samples; k += 1) {
      const idx = 1 + Math.floor((k * (inner - 1)) / Math.max(1, samples - 1))
      const bucket = series[idx]!.bucket
      const bounds = trendBucketDateBounds(bucket, granularity)
      if (!bounds) continue
      const score =
        (Number(bounds.start.slice(8, 10)) >= 10 ? 20 : 0) +
        (MONTH_RANK[Number(bounds.start.slice(5, 7)) - 1] ?? 0)
      if (score > bestScore) {
        bestScore = score
        bestBucket = bucket
      }
    }
    candidates.push(formatTrendBucketDate(bestBucket, granularity, range, explicitSpan))
  }
  return widestLabel(candidates)
}

function pickReserveValue(data: TrendChartData): string | undefined {
  const { series, metric_unit: unit, metric_label: label } = data
  if (series.length <= 1) return undefined
  const unitKey = unit.trim().toLowerCase()
  const tinyKind = classifyTinyTrendMetric(unit, label)
  const sleepHours = isSleepHoursTrend(unit, label)
  const stepMetric = tinyKind === 'steps'
  const tinySleep = tinyKind === 'sleep'
  const tinyWhole = tinyKind === 'whole'
  const fracUnit = tinyKind === null && (unitKey === 'km' || unitKey === 'kg')

  let hasGap = false
  let minVal = Infinity
  let maxVal = -Infinity
  let tinyVal: number | null = null
  let maxPosFracStep = -1
  // Track max magnitude per distinct text-width shape (sub-hour / 1-digit min / 2-digit min / .x).
  const shapeMax = [-1, -1, -1, -1]
  const shapeVal: (number | null)[] = [null, null, null, null]
  const bump = (slot: number, mag: number, val: number) => {
    if (mag > shapeMax[slot]!) {
      shapeMax[slot] = mag
      shapeVal[slot] = val
    }
  }

  for (let i = 0; i < series.length; i += 1) {
    const raw = series[i]?.value
    if (!isMeasuredValue(raw)) {
      hasGap = true
      continue
    }
    if (
      raw > 0 &&
      ((stepMetric && raw < 0.01) || (tinySleep && raw * 60 < 0.5) || (tinyWhole && raw < 0.5))
    ) {
      if (tinyVal === null) tinyVal = raw
      continue
    }
    const v = Math.abs(raw) < 1e-9 ? 0 : raw
    if (v < minVal) minVal = v
    if (v > maxVal) maxVal = v
    if (stepMetric) {
      if (v > 0 && !Number.isInteger(v)) maxPosFracStep = Math.max(maxPosFracStep, v)
    } else if (sleepHours) {
      const absMin = Math.abs(Math.round(v * 60))
      const rem = absMin % 60
      if (absMin < 60) bump(0, absMin, v)
      else if (rem >= 10) bump(2, absMin, v)
      else if (rem > 0) bump(1, absMin, v)
    } else if (fracUnit && Math.round(Math.abs(v) * 10) % 10 !== 0) {
      bump(3, Math.abs(v), v)
    }
  }

  const stepFracReserve =
    maxPosFracStep >= 0
      ? maxPosFracStep < 2 ** 51
        ? Math.floor(maxPosFracStep) + 0.25
        : maxPosFracStep
      : null
  const seen = new Set<number>()
  const candidates: string[] = []
  for (const v of [minVal, maxVal, tinyVal, stepFracReserve, ...shapeVal]) {
    if (v !== null && Number.isFinite(v) && !seen.has(v)) {
      seen.add(v)
      candidates.push(formatChatTrendValue(v, unit, label))
    }
  }
  if (hasGap) candidates.push(formatChatTrendValue(null, unit, label))
  return widestLabel(candidates)
}

/**
 * Keep Chat single-value fact cards and copy in sync for single-day readings,
 * bounded single clipped week/month readings, and bounded single-period sleep totals.
 */
export function chatSingleReading(
  data: TrendChartData,
  narrative = '',
  validatedRange?: TrendDateRange | null,
): ChatSingleReading | null {
  if (data.series.length !== 1) return null
  const point = data.series[0]
  if (!point || !isMeasuredValue(point.value)) return null
  const range = validatedRange !== undefined ? validatedRange : resolveTrendRange(data)
  const sleep = isSleepHoursTrend(data.metric_unit, data.metric_label)

  let date: string
  let dateTime: string | undefined
  let isMultiDay = false
  let detail: string | null = null
  if (data.granularity === 'day') {
    if (range && (range.start !== point.bucket || range.end !== point.bucket)) return null
    date = formatChartBucketFullDate(point.bucket)
    dateTime = point.bucket
  } else {
    if (!range) return null
    const clipped = clippedBucketBounds(point.bucket, data.granularity, range)
    if (!clipped || (!sleep && !clipped.partial)) return null
    isMultiDay = clipped.start !== clipped.end
    date = formatTrendBucketDate(point.bucket, data.granularity, range, sleep && isMultiDay)
    dateTime = isMultiDay ? undefined : clipped.start
    if (
      isMultiDay &&
      isSleepCountMetric(data.metric_unit, data.metric_label) &&
      isValidBoundedRange(range)
    ) {
      detail = formatRecordStartCount(point.record_start_days, clipped, data.granularity)
    }
  }

  const metric = data.metric_label.trim()
  const label = sleep ? (isMultiDay ? 'Sleep records · total' : 'Sleep records') : metric
  const value = formatChatTrendValue(point.value, data.metric_unit, metric)
  const trimmed = sanitizeTrendNarrative(data, narrative)
  const redundant = isCanonicalTrendCoverage(data, trimmed, { bucketCount: 1, measuredCount: 1 })
  return {
    ...(dateTime ? { dateTime } : {}),
    ...(sleep ? { isSleep: true } : {}),
    ...(detail ? { detail } : {}),
    date,
    label,
    value,
    valueIncludesLabel: metric.toLowerCase() === 'steps' && / steps?$/.test(value),
    note: sleep ? resolveSleepNote(trimmed, isMultiDay && !detail).note : redundant ? '' : trimmed,
  }
}

/** Build Chat-only lazy presentation callbacks and O(1)-Intl readout reservation data. */
export function buildChatTrendPresentation(
  data: TrendChartData,
  validatedRange?: TrendDateRange | null,
  validatedSleepCounts?: ReturnType<typeof sleepRecordStarts>,
): TrendPresentation {
  const range = validatedRange !== undefined ? validatedRange : resolveTrendRange(data)
  const { series, granularity } = data
  const sleepHours = isSleepHoursTrend(data.metric_unit, data.metric_label)
  const sleepMultiDay = sleepHours && granularity !== 'day'
  const sleepCounts =
    validatedSleepCounts !== undefined ? validatedSleepCounts : sleepRecordStarts(data, range)

  let periodLabel: string | undefined
  if (range) {
    const { scopeLabel, inTitle } = resolveTrendScope(sleepTrendTitle(data) ?? data.title, range)
    const singlePartial =
      series.length === 1 &&
      Boolean(clippedBucketBounds(series[0]!.bucket, granularity, range)?.partial)
    if (!singlePartial && !inTitle) periodLabel = scopeLabel
  }

  const includeYear = range ? endpointIncludeYear(data, range) : undefined
  const reserveDate = pickReserveDate(data, range, sleepMultiDay)
  const reserveValue = pickReserveValue(data)
  const reserveDetail = sleepCounts?.reserveDetail

  return {
    ...(periodLabel !== undefined ? { periodLabel } : {}),
    ...(includeYear !== undefined ? { includeYear } : {}),
    ...(range
      ? {
          formatDateLabel: (index: number) => {
            const point = series[index]
            return point
              ? formatTrendBucketDate(point.bucket, granularity, range, sleepMultiDay)
              : null
          },
          formatAxisLabel: (index: number, withYear: boolean, compact = false) => {
            const point = series[index]
            return point
              ? formatClippedAxisLabel(point.bucket, granularity, range, withYear, compact)
              : null
          },
        }
      : {}),
    ...(sleepHours || classifyTinyTrendMetric(data.metric_unit, data.metric_label) !== null
      ? {
          formatValue: (value: number | null, missing?: string) =>
            formatChatTrendValue(value, data.metric_unit, data.metric_label, missing),
        }
      : {}),
    ...(sleepCounts ? { formatDetail: (index: number) => sleepCounts.details[index] ?? null } : {}),
    chatLayout: {
      ...(reserveDate !== undefined ? { reserveDate } : {}),
      ...(reserveValue !== undefined ? { reserveValue } : {}),
      ...(reserveDetail !== undefined ? { reserveDetail } : {}),
    },
  }
}
