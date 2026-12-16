import type {
  ActivityRingDay,
  DashboardScope,
  TrainingVolumeTotals,
  TrendResponse,
  WorkoutSummary,
} from '@/api/dashboard'
import type { DashboardCoverage } from '@/components/dashboard-period-controls'
import type { DateRange, ObservationsStatus } from '@/components/activity-calendar-dates'
import {
  formatDateOnly,
  formatDateRange,
  formatDistanceKm,
  formatDurationMinutes,
  formatMetricValue,
  isValidDateOnly,
  shiftDateOnly,
} from '@/lib/format'

export interface MetricSummaryValue {
  number: string
  unit: string | null
  measuredCount: number
  totalCount: number
  partial: boolean
}

export interface WorkoutJournalSummary {
  sessions: number | null
  duration: MetricSummaryValue | null
  distance: MetricSummaryValue | null
  energy: MetricSummaryValue | null
  isLoadedPartial: boolean
}

export interface SelectedDayFacts {
  dayLabel: string
  outsideCoverage: boolean
  isObserved: boolean
  dayMayBeUnloaded: boolean
}

function splitFormattedMetric(formatted: string | null): { number: string; unit: string | null } {
  if (!formatted) return { number: '—', unit: null }
  const splitIndex = formatted.lastIndexOf(' ')
  if (splitIndex === -1) return { number: formatted, unit: null }
  return {
    number: formatted.slice(0, splitIndex),
    unit: formatted.slice(splitIndex + 1),
  }
}

function summarizeNumericMetric(
  values: readonly (number | null)[],
  formatTotal: (sum: number) => string | null,
): MetricSummaryValue | null {
  const totalCount = values.length
  let measuredCount = 0
  let sum = 0
  for (const value of values) {
    if (value !== null) {
      measuredCount += 1
      sum += value
    }
  }
  return metricSummary(formatTotal(sum), measuredCount, totalCount)
}

function metricSummary(
  formatted: string | null,
  measuredCount: number,
  totalCount: number,
): MetricSummaryValue | null {
  if (!formatted || measuredCount === 0) return null
  const { number, unit } = splitFormattedMetric(formatted)
  return {
    number,
    unit,
    measuredCount,
    totalCount,
    partial: measuredCount < totalCount,
  }
}

type VolumeField = keyof NonNullable<TrainingVolumeTotals['measured']>

/** Old responses cannot distinguish a zero from an empty sum. */
export function volumeReading(row: TrainingVolumeTotals, field: VolumeField): number | null {
  const value = row[field]
  if (!Number.isFinite(value)) return null
  if (!row.measured) return value === 0 ? null : value
  const count = row.measured[field]
  return Number.isSafeInteger(count) && count > 0 && count <= row.sessions ? value : null
}

export function summarizeVolume(row: TrainingVolumeTotals) {
  const summary = (field: VolumeField, format: (value: number) => string | null) => {
    const value = volumeReading(row, field)
    if (value === null) return null
    return metricSummary(format(value), row.measured?.[field] ?? row.sessions, row.sessions)
  }
  return {
    sessions: row.sessions,
    duration: summary('duration_minutes', formatDurationMinutes),
    distance: summary('distance_meters', formatDistanceKm),
    energy: summary('energy_kj', (value) => formatMetricValue(value, 'kJ')),
  }
}

/**
 * Determine whether daily observation sources (steps, sleep, activity rings) are ready,
 * still loading, or partially unavailable so failed reads never imply zero readings.
 */
export function resolveObservationsStatus(params: {
  scopePending: boolean
  stepsLoading: boolean
  sleepLoading: boolean
  summaryLoading: boolean
  stepsFailed: boolean
  sleepFailed: boolean
  summaryFailed: boolean
}): ObservationsStatus {
  if (params.scopePending || params.stepsLoading || params.sleepLoading || params.summaryLoading) {
    return 'loading'
  }
  if (params.stepsFailed || params.sleepFailed || params.summaryFailed) {
    return 'unavailable'
  }
  return 'ready'
}

/**
 * Derive shared factual flags for a selected calendar day so summary metrics
 * and empty-day status copy stay consistent without duplicated checks.
 */
export function getSelectedDayFacts(params: {
  selectedDay: string
  hasMore: boolean
  oldestLoadedDay: string | null
  coverage: DashboardCoverage | null
  observedDays: ReadonlySet<string>
}): SelectedDayFacts {
  const { selectedDay, hasMore, oldestLoadedDay, coverage, observedDays } = params
  return {
    dayLabel: formatDateOnly(selectedDay),
    outsideCoverage:
      coverage !== null && (selectedDay < coverage.start || selectedDay > coverage.end),
    isObserved: observedDays.has(selectedDay),
    dayMayBeUnloaded: hasMore && (oldestLoadedDay === null || selectedDay <= oldestLoadedDay),
  }
}

/**
 * Decide whether an empty workout count represents a known zero rather than
 * an unloaded, out-of-coverage, or unobserved/unknown state.
 */
export function isSummarySessionsKnown(params: {
  selectedDay: string | null
  displayedCount: number
  hasMore: boolean
  oldestLoadedDay: string | null
  coverage: DashboardCoverage | null
  observedDays: ReadonlySet<string>
  calendarRange: DateRange | null
}): boolean {
  const { selectedDay, displayedCount, hasMore, coverage, calendarRange, observedDays } = params
  if (displayedCount > 0) return true
  if (!coverage) return false
  if (selectedDay) {
    const facts = getSelectedDayFacts({ ...params, selectedDay })
    return facts.isObserved && !facts.outsideCoverage && !facts.dayMayBeUnloaded
  }
  if (!calendarRange || hasMore) return false
  // Imported bounds alone do not prove that the selected period has readings.
  for (const day of observedDays) {
    if (
      day >= calendarRange.start &&
      day <= calendarRange.end &&
      day >= coverage.start &&
      day <= coverage.end
    )
      return true
  }
  return false
}

/**
 * Summarize displayed workout rows without inventing zeros for missing metrics
 * or unknown/unloaded session counts. Null values are excluded from sums.
 */
export function summarizeWorkouts(
  workouts: readonly WorkoutSummary[],
  hasMore: boolean,
  options: { sessionsKnown?: boolean } = {},
): WorkoutJournalSummary {
  const sessionsKnown = workouts.length > 0 ? true : (options.sessionsKnown ?? true)
  return {
    sessions: sessionsKnown ? workouts.length : null,
    duration: summarizeNumericMetric(
      workouts.map((workout) => workout.duration_minutes),
      (total) => formatDurationMinutes(total),
    ),
    distance: summarizeNumericMetric(
      workouts.map((workout) => workout.distance_meters),
      (total) => formatDistanceKm(total),
    ),
    energy: summarizeNumericMetric(
      workouts.map((workout) => workout.energy_burned_kj),
      (total) => formatMetricValue(total, 'kJ'),
    ),
    isLoadedPartial: hasMore,
  }
}

/**
 * Resolve the calendar range: explicit scope when set, otherwise the latest 30 data days
 * ending at coverage.end. Returns null when neither is available so the calendar is omitted.
 */
export function resolveCalendarRange(
  scope: DashboardScope,
  coverage: DashboardCoverage | null,
): { start: string; end: string } | null {
  if (scope.start && scope.end) {
    return { start: scope.start, end: scope.end }
  }
  if (coverage) {
    return { start: shiftDateOnly(coverage.end, -29), end: coverage.end }
  }
  return null
}

/**
 * Collect calendar days (YYYY-MM-DD) with non-null daily steps, daily sleep,
 * or actual non-null activity ring measurements.
 */
export function buildObservedDays(
  steps: TrendResponse | null,
  sleep: TrendResponse | null,
  summary: readonly ActivityRingDay[],
): ReadonlySet<string> {
  const days = new Set<string>()
  if (steps) {
    for (const point of steps.series) {
      if (point.value !== null && isValidDateOnly(point.bucket)) {
        days.add(point.bucket)
      }
    }
  }
  if (sleep) {
    for (const point of sleep.series) {
      if (point.value !== null && isValidDateOnly(point.bucket)) {
        days.add(point.bucket)
      }
    }
  }
  for (const day of summary) {
    if (typeof day?.date !== 'string' || !isValidDateOnly(day.date)) continue
    const hasActualRingData =
      day.energy_kj !== null || day.exercise_min !== null || day.stand_hours !== null
    if (hasActualRingData) {
      days.add(day.date)
    }
  }
  return days
}

export interface SelectedDayEmptyStatusInput {
  selectedDay: string
  hasMore: boolean
  oldestLoadedDay: string | null
  coverage: DashboardCoverage | null
  observedDays: ReadonlySet<string>
  observationsStatus: ObservationsStatus
  hasFilters: boolean
}

/**
 * Return a concise, factual empty-day message that distinguishes observed days without
 * matching workouts from days with no daily readings, failed observation reads,
 * out-of-coverage dates, and unloaded pages.
 */
export function getSelectedDayEmptyStatus({
  selectedDay,
  hasMore,
  oldestLoadedDay,
  coverage,
  observedDays,
  observationsStatus,
  hasFilters,
}: SelectedDayEmptyStatusInput): string {
  const { dayLabel, outsideCoverage, isObserved, dayMayBeUnloaded } = getSelectedDayFacts({
    selectedDay,
    hasMore,
    oldestLoadedDay,
    coverage,
    observedDays,
  })

  if (outsideCoverage && coverage) {
    return `${dayLabel} is outside imported coverage (${formatDateRange(coverage.start, coverage.end)}).`
  }

  const workoutNoun = hasFilters ? 'matching workouts' : 'workouts'

  if (dayMayBeUnloaded) {
    if (isObserved) {
      return `Earlier workouts are not loaded yet for ${dayLabel}. Daily steps, sleep, or ring readings were recorded.`
    }
    if (observationsStatus === 'loading') {
      return `Earlier workouts are not loaded yet for ${dayLabel}. Daily readings are still loading.`
    }
    if (observationsStatus === 'unavailable') {
      return `Earlier workouts are not loaded yet for ${dayLabel}. Daily readings are unavailable.`
    }
    return `Earlier workouts are not loaded yet for ${dayLabel}.`
  }

  if (!coverage) {
    return `No ${workoutNoun} on ${dayLabel}. Imported coverage is unavailable.`
  }

  if (isObserved) {
    if (hasFilters) {
      return `No workouts matching the active filters on ${dayLabel}. Daily steps, sleep, or ring readings were recorded.`
    }
    return `No workouts recorded on ${dayLabel}. Daily steps, sleep, or ring readings were recorded.`
  }

  if (observationsStatus === 'loading') {
    return `No ${workoutNoun} on ${dayLabel}. Daily readings are still loading.`
  }

  if (observationsStatus === 'unavailable') {
    return `No ${workoutNoun} on ${dayLabel}. Daily readings could not be loaded.`
  }

  return `No ${workoutNoun} and no daily steps, sleep, or ring readings shown for ${dayLabel}.`
}
