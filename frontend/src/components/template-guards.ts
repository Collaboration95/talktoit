import {
  inclusiveCalendarDays,
  isValidDateOnly,
  localHealthDay,
  parseIsoDayOrd,
  trendBucketDateBounds,
  trendSeriesCoversWindow,
} from '@/lib/format'
import {
  isValidComparisonWorkoutCoverage,
  isValidPeriodWorkoutCoverage,
} from '@/lib/workout-coverage'
import type {
  ChatEnvelope,
  ComparisonData,
  FallbackData,
  MetricAverageData,
  MetricAverageEnvelope,
  PeriodSummaryData,
  RankedListData,
  RecentWorkoutsData,
  StepTotalData,
  TrendChartData,
  WorkoutCardData,
} from '@/types/templates'

// The local ranking tool accepts at most 100 results.
const MAX_RANKED_ROWS = 100
const MAX_RECENT_WORKOUTS = 20
const STEP_TOTAL_MIN_DAYS = 2
const STEP_TOTAL_MAX_DAYS = 366
const STEP_TOTAL_KEYS = [
  'title',
  'start_date',
  'end_date',
  'total_steps',
  'observed_days',
  'requested_days',
] as const
const AVG_BASE_KEYS = [
  'metric_id',
  'start_date',
  'end_date',
  'mean',
  'value_basis',
  'observed_days',
  'requested_days',
] as const
const AVG_STEPS_KEYS = [...AVG_BASE_KEYS, 'total_steps', 'zero_days'] as const
const AVG_READING_KEYS = [...AVG_BASE_KEYS, 'measurement_count'] as const
const AVG_PROVENANCES = ['deterministic_local', 'cached', 'semantic_cached'] as const
const AVG_UNSAFE_NARRATIVE = [
  /<[a-z/!?]/i,
  /\b(?:metric_id|value_basis|observed_day_mean|observation_mean|observed_days|requested_days|total_steps|zero_days|measurement_count|resting_hr|deterministic_local|semantic_cached|remote_planned|resolved_parent_turn_id|followup_suggestions)\b/i,
]
const RECENT_WORKOUTS_KEYS = [
  'title',
  'limit',
  'has_more',
  'start_date',
  'end_date',
  'workouts',
] as const
const RECENT_WORKOUT_MEASUREMENTS = [
  'duration_minutes',
  'distance_meters',
  'energy_burned_kj',
] as const
const RECENT_WORKOUT_ROW_KEYS = [
  'workout_id',
  'workout_fingerprint',
  'activity_type',
  'date',
  ...RECENT_WORKOUT_MEASUREMENTS,
  'avg_heart_rate',
] as const
const FALLBACK_REASONS = [
  'unsupported',
  'no_matching_data',
  'clarification_needed',
  'provider_unavailable',
  'unavailable',
] as const
const WORKOUT_MEASUREMENTS = [
  'duration_minutes',
  'avg_heart_rate',
  'max_heart_rate',
  'distance_meters',
  'energy_burned_kj',
  'elevation_ascent_meters',
] as const
const SAFE_FINGERPRINT = /^[A-Za-z0-9_-]{1,128}$/
const HEX16_FINGERPRINT = /^[a-f0-9]{16}$/
const ISO_DATETIME =
  /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:[Zz]|[+-](\d{2}):(\d{2}))?$/

// Reject machine output as a whole so a fragment cannot pass for a measured result.
const MACHINE_PATTERNS = [
  /\x60{3}(?:json|sql)\b|\{ *["}]|\[object Object\]/i,
  /\[ *(?:["[{\]]|(?:-?\d+(?:\.\d+)?(?:e[+-]?\d+)?|true|false|null) *[,\]])/i,
  /\b(?:get_[a-z]\w*|workout_card|recent_workouts|ranked_list|trend_chart|period_summary|step_total|metric_average|template_id|tool_name)\b/i,
  /\bUnknown template *:|\bHK(?:Quantity|Category|Workout)[A-Za-z]+\b/i,
  /\b(?:system_prompt|tool_call|function_call)\b|<\|(?:im_start|system|assistant|user)\|>/i,
  /\b(?:SQL|DuckDB|sqlite3|pydantic|Traceback|ValidationError|BinderException|CatalogException|TypeError|ReferenceError)\b/i,
  /\bFile "[^"]+\.py", line \d+|\bat \S+ \([^)]+:\d+:\d+\)/,
  /\bselect (?:\*|\d+(?:$|[;,]| as\b))/i,
  /\bselect (?!an? \w+ from )[^;]{1,120}? from (?!(?:the|an?|this|that|your|my|our)\b)\S/i,
  /\b(?:insert into|delete from|drop table|alter table|create table|pragma|update \S+ set)\b/i,
]

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)
const isFiniteNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const isNonNegativeFiniteNumber = (v: unknown): v is number => isFiniteNumber(v) && v >= 0
const isMeasurement = (v: unknown): boolean => v === null || isFiniteNumber(v)
const inRange = (v: unknown, max: number): boolean => isFiniteNumber(v) && Math.abs(v) <= max
const isInteger = (v: unknown, min: number): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= min
const isOneOf = <T extends string>(v: unknown, list: readonly T[]): v is T =>
  list.some((item) => item === v)
const optional = (v: unknown, ok: (x: unknown) => boolean): boolean => v == null || ok(v)
const isDateOnly = (v: unknown): v is string => typeof v === 'string' && isValidDateOnly(v)
const hasAll = (r: Record<string, unknown>, keys: readonly string[], ok: (x: unknown) => boolean) =>
  keys.every((k) => ok(r[k]))
const hasExactKeys = (r: Record<string, unknown>, keys: readonly string[]): boolean => {
  const ownKeys = Object.keys(r)
  return ownKeys.length === keys.length && keys.every((k) => Object.hasOwn(r, k))
}

// Iteration also checks holes in arrays supplied directly to the component.
function everyItem(value: unknown, valid: (item: unknown) => boolean, max = Infinity) {
  if (!Array.isArray(value) || value.length > max) return false
  for (const item of value) {
    if (!valid(item)) return false
  }
  return true
}

const isRowArray = (
  v: unknown,
  ok: (r: Record<string, unknown>) => boolean,
  max?: number,
): v is Record<string, unknown>[] => everyItem(v, (row) => isRecord(row) && ok(row), max)
const isCoverage = (observed: unknown, requested: unknown): boolean =>
  (observed == null && requested == null) ||
  (isInteger(observed, 0) && isInteger(requested, 1) && observed <= requested)

export function isSafeString(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const text = value.trim().replace(/\s+/g, ' ')
  return !MACHINE_PATTERNS.some((pattern) => pattern.test(text))
}

const isSafeText = (v: unknown): v is string => isSafeString(v) && v.trim() !== ''
const isSafeUnit = (v: unknown): v is string => isSafeText(v) && !/[<>]/.test(v)

// Date loses sub-millisecond precision. For timestamps with the same offset,
// padding the fraction preserves order and lets .5 and .500000 compare equal.
function parseIsoDateTime(
  v: unknown,
  mode: 'general' | 'recent' = 'general',
): { instant: Date; localKey: string } | null {
  if (typeof v !== 'string') return null
  const m = ISO_DATETIME.exec(v)
  if (!m?.[1] || !m[2] || !m[3] || !isValidDateOnly(m[1])) return null
  if (Number(m[2]) > 23 || Number(m[3]) > 59 || Number(m[4] ?? 0) > 59) return null
  if (m[6] !== undefined && (Number(m[6]) > 23 || Number(m[7]) > 59)) return null
  if (mode === 'recent' && (!v.endsWith('+08:00') || !m[4] || (m[5]?.length ?? 0) > 6)) return null
  const instant = new Date(v)
  if (Number.isNaN(instant.getTime())) return null
  return {
    instant,
    localKey: `${m[1]}T${m[2]}:${m[3]}:${m[4] ?? '00'}.${(m[5] ?? '').padEnd(9, '0')}`,
  }
}

const isIsoDateTime = (v: unknown): boolean => parseIsoDateTime(v) !== null

const isGpsRoute = (v: unknown): boolean =>
  isRecord(v) &&
  v['type'] === 'LineString' &&
  Array.isArray(v['coordinates']) &&
  v['coordinates'].length > 0 &&
  everyItem(
    v['coordinates'],
    (p) => Array.isArray(p) && p.length === 2 && inRange(p[0], 180) && inRange(p[1], 90),
  )

export const isWorkoutCardData = (v: unknown): v is WorkoutCardData =>
  isRecord(v) &&
  isSafeText(v['activity_type']) &&
  isIsoDateTime(v['date']) &&
  isOneOf(v['distance_unit'], ['km', 'm']) &&
  hasAll(v, WORKOUT_MEASUREMENTS, isMeasurement) &&
  (!('gps_route' in v) || v['gps_route'] === null || isGpsRoute(v['gps_route'])) &&
  optional(v['workout_id'], (x) => isInteger(x, 0)) &&
  optional(v['workout_fingerprint'], (x) => typeof x === 'string' && SAFE_FINGERPRINT.test(x)) &&
  optional(v['min_duration_minutes'], isNonNegativeFiniteNumber)

export function isRecentWorkoutsData(v: unknown): v is RecentWorkoutsData {
  if (!isRecord(v) || !hasExactKeys(v, RECENT_WORKOUTS_KEYS)) return false
  const { title, limit, has_more: hasMore, start_date: start, end_date: end, workouts } = v
  if (!isSafeText(title) || !isInteger(limit, 1) || limit > MAX_RECENT_WORKOUTS) return false
  if (typeof hasMore !== 'boolean') return false
  if ((start !== null || end !== null) && (!isDateOnly(start) || !isDateOnly(end) || start > end)) {
    return false
  }
  if (start === '0001-01-01' || end === '9999-12-31') return false
  if (!Array.isArray(workouts) || workouts.length === 0 || workouts.length > limit) return false
  if (hasMore && workouts.length !== limit) return false

  const seenIds = new Set<number>()
  let prevKey: string | null = null
  let prevId = 0
  for (const row of workouts) {
    if (!isRecord(row) || !hasExactKeys(row, RECENT_WORKOUT_ROW_KEYS)) return false
    const id = row['workout_id']
    const fingerprint = row['workout_fingerprint']
    const avgHr = row['avg_heart_rate']
    const parsed = parseIsoDateTime(row['date'], 'recent')
    if (
      !isInteger(id, 1) ||
      seenIds.has(id) ||
      typeof fingerprint !== 'string' ||
      !HEX16_FINGERPRINT.test(fingerprint) ||
      !isSafeText(row['activity_type']) ||
      !parsed ||
      !hasAll(row, RECENT_WORKOUT_MEASUREMENTS, isMeasurement) ||
      (avgHr !== null && !Number.isSafeInteger(avgHr))
    ) {
      return false
    }
    if (start !== null && end !== null) {
      const day = localHealthDay(parsed.instant)
      if (day < start || day > end) return false
    }
    if (
      prevKey !== null &&
      (parsed.localKey > prevKey || (parsed.localKey === prevKey && id >= prevId))
    ) {
      return false
    }
    seenIds.add(id)
    prevKey = parsed.localKey
    prevId = id
  }
  return true
}

export function isRankedListData(v: unknown): v is RankedListData {
  if (!isRecord(v)) return false
  const { period_start: start, period_end: end } = v
  if (!optional(start, isDateOnly) || !optional(end, isDateOnly)) return false
  if (isDateOnly(start) && isDateOnly(end) && start > end) return false
  return (
    isSafeText(v['title']) &&
    isRowArray(
      v['rows'],
      (r) =>
        isInteger(r['rank'], 1) &&
        isSafeText(r['label']) &&
        isFiniteNumber(r['value']) &&
        isSafeUnit(r['unit']) &&
        optional(r['secondary_value'], isFiniteNumber) &&
        optional(r['secondary_unit'], isSafeUnit) &&
        (typeof r['secondary_value'] !== 'number' || typeof r['secondary_unit'] === 'string'),
      MAX_RANKED_ROWS,
    )
  )
}

export function validateTrendChartData(
  v: unknown,
): { data: TrendChartData; range: { start: string; end: string } | null } | null {
  if (!isRecord(v)) return null
  const granularity = v['granularity']
  if (
    !hasAll(v, ['title', 'metric_label'], isSafeText) ||
    !isSafeUnit(v['metric_unit']) ||
    !isOneOf(granularity, ['day', 'week', 'month']) ||
    !Array.isArray(v['series'])
  ) {
    return null
  }
  const start = v['start_date']
  const end = v['end_date']
  const series = v['series']
  if (start == null && end == null) {
    for (let i = 0; i < series.length; i += 1) {
      const p: unknown = series[i]
      if (
        !isRecord(p) ||
        typeof p['bucket'] !== 'string' ||
        !isMeasurement(p['value']) ||
        !trendBucketDateBounds(p['bucket'], granularity)
      ) {
        return null
      }
    }
    return { data: v as unknown as TrendChartData, range: null }
  }
  if (!isDateOnly(start) || !isDateOnly(end)) return null
  const ok = trendSeriesCoversWindow(
    series,
    granularity,
    start,
    end,
    (p, expected) => isRecord(p) && p['bucket'] === expected && isMeasurement(p['value']),
  )
  return ok ? { data: v as unknown as TrendChartData, range: { start, end } } : null
}

export function isTrendChartData(v: unknown): v is TrendChartData {
  return validateTrendChartData(v) !== null
}

export function isPeriodSummaryData(v: unknown): v is PeriodSummaryData {
  if (!isRecord(v)) return false
  const { period_start: start, period_end: end } = v
  return (
    isSafeText(v['title']) &&
    isDateOnly(start) &&
    isDateOnly(end) &&
    start <= end &&
    isRowArray(
      v['metrics'],
      (m) => isSafeText(m['label']) && isMeasurement(m['value']) && isSafeUnit(m['unit']),
    ) &&
    isValidPeriodWorkoutCoverage(v['metrics'])
  )
}

export const isComparisonData = (v: unknown): v is ComparisonData =>
  isRecord(v) &&
  hasAll(v, ['title', 'this_period_label', 'last_period_label'], isSafeText) &&
  isRowArray(
    v['metrics'],
    (m) =>
      isSafeText(m['label']) &&
      hasAll(m, ['this_value', 'last_value', 'delta'], isMeasurement) &&
      isSafeUnit(m['unit']) &&
      isOneOf(m['direction'], ['up', 'down', 'flat']) &&
      isCoverage(m['this_observed_days'], m['this_requested_days']) &&
      isCoverage(m['last_observed_days'], m['last_requested_days']) &&
      optional(m['value_basis'], (x) => isOneOf(x, ['observed_day_mean', 'observation_mean'])) &&
      (m['direction_tone'] == null || m['direction_tone'] === 'neutral'),
  ) &&
  isValidComparisonWorkoutCoverage(v['metrics'])

export function isStepTotalData(v: unknown): v is StepTotalData {
  if (!isRecord(v) || !hasExactKeys(v, STEP_TOTAL_KEYS)) return false
  const {
    title,
    start_date: start,
    end_date: end,
    total_steps: totalSteps,
    observed_days: observedDays,
    requested_days: requestedDays,
  } = v
  if (title !== 'Step total') return false
  if (typeof start !== 'string' || typeof end !== 'string') return false
  if (start === '0001-01-01' || end === '9999-12-31') return false
  const startOrd = parseIsoDayOrd(start)
  const endOrd = parseIsoDayOrd(end)
  if (startOrd === null || endOrd === null || startOrd > endOrd) return false
  const span = endOrd - startOrd + 1
  if (span < STEP_TOTAL_MIN_DAYS || span > STEP_TOTAL_MAX_DAYS) return false
  if (!isInteger(requestedDays, STEP_TOTAL_MIN_DAYS) || requestedDays !== span) return false
  if (!isInteger(observedDays, 1) || observedDays > requestedDays) return false
  return isNonNegativeFiniteNumber(totalSteps)
}

const isMetricAverageNumber = (v: unknown): v is number =>
  isNonNegativeFiniteNumber(v) && !Object.is(v, -0)

function isSafeMetricAverageNarrative(value: unknown): value is string {
  return isSafeString(value) && !AVG_UNSAFE_NARRATIVE.some((pattern) => pattern.test(value))
}

export function isMetricAverageData(v: unknown): v is MetricAverageData {
  if (!isRecord(v)) return false
  const start = v['start_date']
  const end = v['end_date']
  const mean = v['mean']
  const observedDays = v['observed_days']
  const requestedDays = v['requested_days']
  if (typeof start !== 'string' || typeof end !== 'string') return false
  if (start === '0001-01-01' || end === '9999-12-31') return false
  const span = inclusiveCalendarDays(start, end)
  if (span === null || span < STEP_TOTAL_MIN_DAYS || span > STEP_TOTAL_MAX_DAYS) return false
  if (!isInteger(requestedDays, STEP_TOTAL_MIN_DAYS) || requestedDays !== span) return false
  if (!isInteger(observedDays, 1) || observedDays > requestedDays) return false
  if (!isMetricAverageNumber(mean)) return false

  if (v['metric_id'] === 'steps') {
    if (!hasExactKeys(v, AVG_STEPS_KEYS) || v['value_basis'] !== 'observed_day_mean') return false
    const totalSteps = v['total_steps']
    const zeroDays = v['zero_days']
    if (!isMetricAverageNumber(totalSteps)) return false
    if (!isInteger(zeroDays, 0) || Object.is(zeroDays, -0) || zeroDays > observedDays) return false
    const allZero = zeroDays === observedDays
    return (
      allZero === (totalSteps === 0) &&
      allZero === (mean === 0) &&
      mean === totalSteps / observedDays
    )
  }

  if (v['metric_id'] === 'resting_hr' || v['metric_id'] === 'hrv') {
    if (!hasExactKeys(v, AVG_READING_KEYS) || v['value_basis'] !== 'observation_mean') return false
    return isInteger(v['measurement_count'], observedDays)
  }

  return false
}

export function isMetricAverageEnvelope(envelope: unknown): envelope is MetricAverageEnvelope {
  if (!isRecord(envelope) || envelope['template_id'] !== 'metric_average') return false
  if (!isSafeMetricAverageNarrative(envelope['narrative'])) return false
  const meta = envelope['metadata']
  if (!isRecord(meta) || meta['api_version'] !== 'v1') return false
  if (!isOneOf(meta['provenance'], AVG_PROVENANCES)) return false
  return isMetricAverageData(envelope['data'])
}

/** Validate that an envelope holds a safe, renderable non-fallback answer template. */
export function isValidAnswerEnvelope(envelope: unknown): envelope is ChatEnvelope {
  if (!isRecord(envelope) || !isSafeString(envelope['narrative'])) return false
  const { template_id: id, data } = envelope
  switch (id) {
    case 'workout_card':
      return isWorkoutCardData(data)
    case 'recent_workouts':
      return isRecentWorkoutsData(data)
    case 'ranked_list':
      return isRankedListData(data)
    case 'trend_chart':
      return isTrendChartData(data)
    case 'period_summary':
      return isPeriodSummaryData(data)
    case 'comparison':
      return isComparisonData(data)
    case 'step_total':
      return isStepTotalData(data)
    case 'metric_average':
      return isMetricAverageEnvelope(envelope)
    default:
      return false
  }
}

/** Validate and normalize a fallback payload, returning null if any field or row is unsafe. */
export function parseFallbackData(v: unknown): FallbackData | null {
  if (!isRecord(v)) return null
  const { question: q, text: rawText, message: rawMessage, reason, table: rawTable } = v
  if (
    !optional(q, (x) => typeof x === 'string') ||
    !optional(rawText, isSafeString) ||
    !optional(rawMessage, isSafeString) ||
    (reason != null && !isOneOf(reason, FALLBACK_REASONS))
  ) {
    return null
  }
  let table: FallbackData['table'] = null
  if (rawTable != null) {
    if (!Array.isArray(rawTable)) return null
    table = []
    for (const r of rawTable) {
      if (!isRecord(r) || !isSafeText(r['key']) || !isSafeString(r['value'])) return null
      table.push({ key: r['key'], value: r['value'] })
    }
  }
  const text = typeof rawText === 'string' && rawText.trim() !== '' ? rawText : null
  const message =
    typeof rawMessage === 'string' && rawMessage.trim() !== '' ? rawMessage : undefined
  return {
    question: typeof q === 'string' ? q : '',
    table,
    text,
    ...(message !== undefined ? { message } : {}),
    ...(reason != null ? { reason } : {}),
  }
}
