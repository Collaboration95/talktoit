import type { WorkoutSummary } from '@/api/dashboard'
import {
  formatDateOnly,
  formatDateTime,
  isValidDateOnly,
  localHealthDay,
  shiftDateOnly,
} from '@/lib/format'

const HEALTH_TIME_ZONE = 'Asia/Singapore'
const HEALTH_LOCALE = 'en-SG'

const CLOCK_AND_ZONE =
  /^[T ](?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?([Zz]|[+-]\d{2}:?\d{2})?$/
const COMPACT_OFFSET_SUFFIX = /([+-]\d{2})(\d{2})$/

const monthTitleFormatter = new Intl.DateTimeFormat(HEALTH_LOCALE, {
  month: 'long',
  year: 'numeric',
  timeZone: HEALTH_TIME_ZONE,
})

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

// A date without a zone is already a local calendar day. Never let the
// viewer's time zone reinterpret it or supply an unrecorded start time.
function normalizeWorkoutDate(iso: string): string {
  const trimmed = iso.trim()
  const date = trimmed.slice(0, 10)
  if (!isValidDateOnly(date)) return ''
  if (date === trimmed) return date
  const clock = CLOCK_AND_ZONE.exec(trimmed.slice(10))
  if (!clock) return ''
  if (!clock[1]) return date
  const zoned = trimmed.replace(' ', 'T').replace(/z$/, 'Z').replace(COMPACT_OFFSET_SUFFIX, '$1:$2')
  return Number.isNaN(Date.parse(zoned)) ? '' : zoned
}

export function formatWorkoutDate(iso: string): string {
  const normalized = normalizeWorkoutDate(iso)
  if (!normalized) return '—'
  return normalized.length === 10 ? formatDateOnly(normalized) : formatDateTime(normalized)
}

/** The Singapore calendar date used for both the visible cell and the local list filter. */
export function workoutDay(iso: string): string {
  const normalized = normalizeWorkoutDate(iso)
  if (!normalized || normalized.length === 10) return normalized
  return localHealthDay(new Date(normalized))
}

export interface DateRange {
  start: string
  end: string
}

/** Normalize a date range into valid ordered bounds, or `null` if invalid. */
export function normalizeDateRange(range: DateRange | null): DateRange | null {
  if (!range || !isValidDateOnly(range.start) || !isValidDateOnly(range.end)) return null
  return range.start <= range.end ? range : { start: range.end, end: range.start }
}

/** Extract `YYYY-MM` from a validated `YYYY-MM-DD` string. */
export function monthKey(dateOnly: string): string {
  return dateOnly.slice(0, 7)
}

function parseMonthKey(month: string): { year: number; month: number } {
  const [yearStr, monthStr] = month.split('-')
  return { year: Number(yearStr), month: Number(monthStr) }
}

/** Number of days in a calendar month using pure UTC arithmetic. */
export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate()
}

/** Monday-first weekday index (`0 = Mon` .. `6 = Sun`) using pure UTC arithmetic. */
export function weekdayMon0(dateOnly: string): number {
  return (new Date(`${dateOnly}T00:00:00Z`).getUTCDay() + 6) % 7
}

/** Shift a `YYYY-MM` month key by `delta` months using pure arithmetic. */
export function shiftMonth(month: string, delta: number): string {
  const { year, month: m } = parseMonthKey(month)
  const total = year * 12 + (m - 1) + delta
  const nextYear = Math.floor(total / 12)
  const nextMonth = (((total % 12) + 12) % 12) + 1
  return `${String(nextYear).padStart(4, '0')}-${pad2(nextMonth)}`
}

/** Format a `YYYY-MM` key as a human-readable month and year, e.g. `June 2026`. */
export function formatMonthTitle(month: string): string {
  return monthTitleFormatter.format(new Date(`${month}-15T12:00:00+08:00`))
}

/** Build Mon–Sun rows for a `YYYY-MM` month with `null` leading/trailing spacers. */
export function buildMonthWeeks(month: string): (string | null)[][] {
  const { year, month: m } = parseMonthKey(month)
  const totalDays = daysInMonth(year, m)
  const cells: (string | null)[] = Array<null>(weekdayMon0(`${month}-01`)).fill(null)

  for (let day = 1; day <= totalDays; day += 1) {
    cells.push(`${month}-${pad2(day)}`)
  }
  while (cells.length % 7 !== 0) {
    cells.push(null)
  }

  const weeks: (string | null)[][] = []
  for (let i = 0; i < cells.length; i += 7) {
    weeks.push(cells.slice(i, i + 7))
  }
  return weeks
}

export type ObservationsStatus = 'ready' | 'loading' | 'unavailable'

export type DayCellState =
  | 'outside-period'
  | 'outside-coverage'
  | 'workout-partial'
  | 'workout'
  | 'unloaded'
  | 'observed-no-workout'
  | 'unknown-coverage'
  | 'unknown-observations'
  | 'no-observations'

/**
 * Bounded calendar index and navigable-month model built in O(|loaded workouts|)
 * without iterating across months or years.
 */
export interface CalendarModel {
  range: DateRange
  coverage: DateRange | null
  /** Contiguous enabled day interval (`range ∩ coverage`, or `range` when coverage is unknown). */
  activeRange: DateRange | null
  activeMonthBounds: { min: string; max: string } | null
  /** Sorted unique months with in-range workouts or a valid in-range `selectedDay`. */
  extraMonths: readonly string[]
  extraMonthSet: ReadonlySet<string>
  hasNavigableDays: boolean
  workoutCounts: ReadonlyMap<string, number>
  latestInRangeWorkoutDay: string | null
  boundaryDay: string | null
  selectedDay: string | null
}

export function buildCalendarModel(params: {
  workouts: readonly WorkoutSummary[]
  range: DateRange
  coverage: DateRange | null
  selectedDay: string | null
}): CalendarModel {
  const { workouts, range, coverage, selectedDay } = params
  const workoutCounts = new Map<string, number>()
  const extraMonthSet = new Set<string>()
  let latestInRangeWorkoutDay: string | null = null
  let boundaryDay: string | null = null

  for (const workout of workouts) {
    const day = workoutDay(workout.date)
    if (!day) continue
    workoutCounts.set(day, (workoutCounts.get(day) ?? 0) + 1)

    if (day <= range.end && (boundaryDay === null || day < boundaryDay)) {
      boundaryDay = day
    }
    if (day >= range.start && day <= range.end) {
      extraMonthSet.add(monthKey(day))
      if (latestInRangeWorkoutDay === null || day > latestInRangeWorkoutDay) {
        latestInRangeWorkoutDay = day
      }
    }
  }

  const validSelected =
    selectedDay &&
    isValidDateOnly(selectedDay) &&
    selectedDay >= range.start &&
    selectedDay <= range.end
      ? selectedDay
      : null
  if (validSelected) {
    extraMonthSet.add(monthKey(validSelected))
  }

  let activeRange: DateRange | null = range
  if (coverage) {
    const start = range.start > coverage.start ? range.start : coverage.start
    const end = range.end < coverage.end ? range.end : coverage.end
    activeRange = start <= end ? { start, end } : null
  }

  const activeMonthBounds = activeRange
    ? { min: monthKey(activeRange.start), max: monthKey(activeRange.end) }
    : null
  const extraMonths = [...extraMonthSet].sort()

  return {
    range,
    coverage,
    activeRange,
    activeMonthBounds,
    extraMonths,
    extraMonthSet,
    hasNavigableDays: activeRange !== null || extraMonths.length > 0,
    workoutCounts,
    latestInRangeWorkoutDay,
    boundaryDay,
    selectedDay: validSelected,
  }
}

export function isDayEnabled(model: CalendarModel, day: string): boolean {
  if (day < model.range.start || day > model.range.end) return false
  if ((model.workoutCounts.get(day) ?? 0) > 0 || model.selectedDay === day) return true
  return (
    model.activeRange !== null && day >= model.activeRange.start && day <= model.activeRange.end
  )
}

function isMonthNavigable(model: CalendarModel, month: string): boolean {
  if (
    model.activeMonthBounds &&
    month >= model.activeMonthBounds.min &&
    month <= model.activeMonthBounds.max
  ) {
    return true
  }
  return model.extraMonthSet.has(month)
}

/** Find the previous (`-1`) or next (`1`) month containing at least one enabled day, in O(|extraMonths|). */
export function findAdjacentNavigableMonth(
  model: CalendarModel,
  month: string,
  delta: -1 | 1,
): string | null {
  let best: string | null = null
  const consider = (candidate: string | null) => {
    if (!candidate) return
    if (delta < 0 ? candidate >= month : candidate <= month) return
    if (best === null || (delta < 0 ? candidate > best : candidate < best)) {
      best = candidate
    }
  }

  if (model.activeMonthBounds) {
    const { min, max } = model.activeMonthBounds
    const intervalCandidate =
      delta < 0
        ? month > max
          ? max
          : month > min
            ? shiftMonth(month, -1)
            : null
        : month < min
          ? min
          : month < max
            ? shiftMonth(month, 1)
            : null
    consider(intervalCandidate)
  }

  for (const extra of model.extraMonths) {
    consider(extra)
  }
  return best
}

/** Default displayed month: valid in-range `selectedDay` month, else latest in-range workout month, else latest navigable month. */
export function resolveDefaultMonth(model: CalendarModel): string | null {
  if (!model.hasNavigableDays) return null
  if (model.selectedDay) return monthKey(model.selectedDay)
  if (model.latestInRangeWorkoutDay) return monthKey(model.latestInRangeWorkoutDay)

  const maxActive = model.activeMonthBounds?.max ?? null
  const maxExtra = model.extraMonths[model.extraMonths.length - 1] ?? null
  if (maxActive && maxExtra) return maxActive > maxExtra ? maxActive : maxExtra
  return maxActive ?? maxExtra
}

/** Keep `month` if it has an enabled day; otherwise snap to an adjacent navigable month or default. */
export function snapToNavigableMonth(model: CalendarModel, month: string | null): string | null {
  if (!model.hasNavigableDays) return null
  if (month && isMonthNavigable(model, month)) return month
  if (!month) return resolveDefaultMonth(model)
  return (
    findAdjacentNavigableMonth(model, month, 1) ??
    findAdjacentNavigableMonth(model, month, -1) ??
    resolveDefaultMonth(model)
  )
}

export interface DayCellInfo {
  day: string
  dayNumber: number
  state: DayCellState
  workoutCount: number
  observed: boolean
  disabled: boolean
  ariaLabel: string
}

export interface LoadedDayOverride {
  day: string
  workoutCount: number
  hasMore: boolean
}

export function classifyCalendarDay(
  model: CalendarModel,
  day: string,
  observedDays: ReadonlySet<string>,
  observationsStatus: ObservationsStatus,
  hasMore: boolean,
  loadedDay?: LoadedDayOverride | null,
): DayCellInfo {
  const dayNumber = Number(day.slice(8, 10))
  const dateLabel = formatDateOnly(day)
  const observed = observedDays.has(day)
  const isLoadedDay = loadedDay?.day === day
  const loadedCount = isLoadedDay ? loadedDay.workoutCount : (model.workoutCounts.get(day) ?? 0)

  const cell = (
    state: DayCellState,
    detail: string,
    workoutCount = 0,
    disabled = false,
  ): DayCellInfo => ({
    day,
    dayNumber,
    state,
    workoutCount,
    observed,
    disabled,
    ariaLabel: `${dateLabel}, ${detail}`,
  })

  if (day < model.range.start || day > model.range.end) {
    return cell('outside-period', 'outside selected period', 0, true)
  }

  if (loadedCount > 0) {
    const isPartial = isLoadedDay ? loadedDay.hasMore : hasMore && model.boundaryDay === day
    if (isPartial) {
      const noun = loadedCount === 1 ? 'loaded workout' : 'loaded workouts'
      return cell(
        'workout-partial',
        `${loadedCount} ${noun}, more workouts may not be loaded yet`,
        loadedCount,
      )
    }
    const noun = loadedCount === 1 ? 'workout' : 'workouts'
    return cell('workout', `${loadedCount} ${noun}`, loadedCount)
  }

  if (model.coverage && (day < model.coverage.start || day > model.coverage.end)) {
    return cell('outside-coverage', 'outside imported coverage', 0, model.selectedDay !== day)
  }

  const isUnloaded = isLoadedDay
    ? loadedDay.hasMore
    : hasMore && (model.boundaryDay === null || day < model.boundaryDay)
  if (isUnloaded) {
    const details = ['earlier workouts not loaded yet']
    if (observed) {
      details.push('daily readings recorded')
    } else if (observationsStatus !== 'ready') {
      details.push(
        observationsStatus === 'loading' ? 'daily readings loading' : 'daily readings unavailable',
      )
    }
    if (model.coverage === null) details.push('import coverage unknown')
    return cell('unloaded', details.join(', '))
  }

  if (observed) {
    return cell('observed-no-workout', 'readings only, no matching workouts')
  }

  if (model.coverage === null) {
    return cell('unknown-coverage', 'import coverage unknown')
  }

  if (observationsStatus !== 'ready') {
    const readingNote =
      observationsStatus === 'loading' ? 'daily readings loading' : 'daily readings unavailable'
    return cell('unknown-observations', `${readingNote}, no matching workouts`)
  }

  return cell('no-observations', 'no daily readings shown')
}

function listEnabledMonthDays(model: CalendarModel, month: string): string[] {
  const { year, month: m } = parseMonthKey(month)
  const total = daysInMonth(year, m)
  const enabled: string[] = []
  for (let d = 1; d <= total; d += 1) {
    const day = `${month}-${pad2(d)}`
    if (isDayEnabled(model, day)) enabled.push(day)
  }
  return enabled
}

/** Pick the single tabbable day within `month` when no focused day is active in that month. */
export function pickDefaultFocusDay(model: CalendarModel, month: string): string | null {
  if (
    model.selectedDay &&
    monthKey(model.selectedDay) === month &&
    isDayEnabled(model, model.selectedDay)
  ) {
    return model.selectedDay
  }

  let latestWorkoutInMonth: string | null = null
  for (const [day, count] of model.workoutCounts) {
    if (count > 0 && monthKey(day) === month && isDayEnabled(model, day)) {
      if (latestWorkoutInMonth === null || day > latestWorkoutInMonth) {
        latestWorkoutInMonth = day
      }
    }
  }
  if (latestWorkoutInMonth) return latestWorkoutInMonth

  if (monthKey(model.range.end) === month && isDayEnabled(model, model.range.end)) {
    return model.range.end
  }
  if (
    model.activeRange &&
    monthKey(model.activeRange.end) === month &&
    isDayEnabled(model, model.activeRange.end)
  ) {
    return model.activeRange.end
  }

  return listEnabledMonthDays(model, month)[0] ?? null
}

/**
 * Find the next enabled day when moving by `delta` (`±1` or `±7`) from `currentDay`,
 * crossing month edges and skipping disabled cells in O(1) + O(|loaded workouts|).
 */
export function findArrowTarget(
  model: CalendarModel,
  currentDay: string,
  delta: -7 | -1 | 1 | 7,
): string | null {
  const candidate = shiftDateOnly(currentDay, delta)
  const forward = delta > 0
  if (forward ? candidate > model.range.end : candidate < model.range.start) return null
  if (isDayEnabled(model, candidate)) return candidate

  let best: string | null = null
  const consider = (day: string) => {
    if (day < model.range.start || day > model.range.end) return
    if (forward ? day < candidate : day > candidate) return
    if (!isDayEnabled(model, day)) return
    if (best === null || (forward ? day < best : day > best)) best = day
  }

  if (model.activeRange) {
    const { start, end } = model.activeRange
    if (forward && candidate <= end) consider(candidate < start ? start : candidate)
    else if (!forward && candidate >= start) consider(candidate > end ? end : candidate)
  }

  for (const [day, count] of model.workoutCounts) {
    if (count > 0) consider(day)
  }
  if (model.selectedDay) consider(model.selectedDay)
  return best
}

/**
 * Find the target day for `Home` or `End` within the displayed month.
 * Moves to the first/last enabled day of the current Mon–Sun week row;
 * if already there (or when `monthEdge` is true), moves to the first/last enabled day of the month.
 */
export function findHomeEndTarget(
  model: CalendarModel,
  month: string,
  currentDay: string,
  direction: 'start' | 'end',
  monthEdge: boolean,
): string | null {
  const monthDays = listEnabledMonthDays(model, month)
  if (monthDays.length === 0) return null

  const monthBoundary = direction === 'start' ? monthDays[0]! : monthDays[monthDays.length - 1]!
  if (monthEdge) return monthBoundary

  const weekMonday = shiftDateOnly(currentDay, -weekdayMon0(currentDay))
  const weekSunday = shiftDateOnly(weekMonday, 6)
  const weekDays = monthDays.filter((day) => day >= weekMonday && day <= weekSunday)
  const weekBoundary =
    (direction === 'start' ? weekDays[0] : weekDays[weekDays.length - 1]) ?? monthBoundary

  return weekBoundary === currentDay ? monthBoundary : weekBoundary
}

/** Find the nearest enabled day in a navigable target month when paging via `PageUp` / `PageDown`. */
export function findPageMonthTarget(
  model: CalendarModel,
  targetMonth: string,
  currentDay: string,
): string | null {
  const { year, month: m } = parseMonthKey(targetMonth)
  const desiredDayNumber = Math.min(Number(currentDay.slice(8, 10)), daysInMonth(year, m))
  const desired = `${targetMonth}-${pad2(desiredDayNumber)}`
  if (isDayEnabled(model, desired)) return desired

  let best: string | null = null
  let bestDistance = Number.POSITIVE_INFINITY
  for (const candidate of listEnabledMonthDays(model, targetMonth)) {
    const distance = Math.abs(Number(candidate.slice(8, 10)) - desiredDayNumber)
    if (distance < bestDistance) {
      bestDistance = distance
      best = candidate
    }
  }
  return best
}
