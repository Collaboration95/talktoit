import type { TrendResponse } from '@/api/dashboard'
import { formatPlannerDateRange, isValidDateOnly, shiftDateOnly } from '@/lib/format'
import { isStepTrendIdentity } from '@/lib/step-method'

export interface DashboardWeekWindow {
  start: string
  end: string
  dates: string[]
}

export type DashboardWeekDraftKind = 'comparison' | 'average'

export interface DashboardWeekDraft {
  kind: DashboardWeekDraftKind
  question: string
}

const MAX_WINDOW_DAYS = 7
const MIN_CALENDAR_DATE = '0001-01-01'
const MAX_CALENDAR_DATE = '9999-12-31'

function isValidCoverage(coverage: { start: string; end: string }): boolean {
  return (
    isValidDateOnly(coverage.start) &&
    isValidDateOnly(coverage.end) &&
    coverage.start <= coverage.end
  )
}

/** True when a displayed window length supports the requested Chat draft kind. */
export function isDraftKindSupportedForDays(
  kind: DashboardWeekDraftKind,
  dayCount: number,
): boolean {
  return dayCount <= MAX_WINDOW_DAYS && (kind === 'comparison' ? dayCount >= 1 : dayCount >= 2)
}

/** True when a daily step reading is a finite non-negative number (including 0). */
export function isMeasuredStepCount(value: number | null): value is number {
  return value !== null && Number.isFinite(value) && value >= 0
}

/** Resolve the inclusive calendar-day window (up to 7 days) shown by DashboardWeek. */
export function resolveDashboardWeekWindow(
  start?: string,
  end?: string,
): DashboardWeekWindow | null {
  if (!isValidDateOnly(end)) return null
  const rawDefaultStart = shiftDateOnly(end, 1 - MAX_WINDOW_DAYS)
  const defaultStart = isValidDateOnly(rawDefaultStart) ? rawDefaultStart : MIN_CALENDAR_DATE
  let windowStart = defaultStart
  if (start !== undefined && start !== '') {
    if (!isValidDateOnly(start) || start > end) return null
    if (start > defaultStart) windowStart = start
  }
  const dates: string[] = []
  let cursor = windowStart
  while (dates.length < MAX_WINDOW_DAYS) {
    dates.push(cursor)
    if (cursor === end) break
    cursor = shiftDateOnly(cursor, 1)
  }
  return { start: windowStart, end, dates }
}

/**
 * Resolve the single editable Chat draft for the shown steps window. Prefers comparing the shown
 * window with the immediately prior equal range when both lie safely within import coverage; falls
 * back to the daily average over the shown 2–7 covered days only when that prior range predates
 * coverage. Chat date bounds need a day on either side, so the first and last calendar days never
 * qualify.
 */
export function resolveDashboardWeekDraft(
  start: string | undefined,
  end: string | undefined,
  coverage: { start: string; end: string } | null,
): DashboardWeekDraft | null {
  if (!coverage || !isValidCoverage(coverage)) return null
  const window = resolveDashboardWeekWindow(start, end)
  if (!window) return null
  if (
    window.start <= MIN_CALENDAR_DATE ||
    window.end >= MAX_CALENDAR_DATE ||
    window.start < coverage.start ||
    window.end > coverage.end
  ) {
    return null
  }
  const priorStart = shiftDateOnly(window.start, -window.dates.length)
  const priorEnd = shiftDateOnly(window.start, -1)
  if (
    !isValidDateOnly(priorStart) ||
    !isValidDateOnly(priorEnd) ||
    priorStart <= MIN_CALENDAR_DATE
  ) {
    return null
  }
  const currentRange = formatPlannerDateRange(window.start, window.end)
  if (priorStart >= coverage.start) {
    const priorRange = formatPlannerDateRange(priorStart, priorEnd)
    return {
      kind: 'comparison',
      question: `Compare steps from ${currentRange} vs ${priorRange}`,
    }
  }
  if (!isDraftKindSupportedForDays('average', window.dates.length)) return null
  return {
    kind: 'average',
    question: `Average daily steps from ${currentRange}`,
  }
}

/** True when DashboardWeek will render at least one measured step day in the active window. */
export function hasDashboardWeekSteps(
  steps: TrendResponse | null,
  start?: string,
  end?: string,
): boolean {
  if (!steps || !isStepTrendIdentity(steps.metric_label, steps.metric_unit)) return false
  const windowRange = resolveDashboardWeekWindow(start, end)
  if (!windowRange) return false
  const windowDates = new Set(windowRange.dates)
  return steps.series.some(
    (point) => windowDates.has(point.bucket) && isMeasuredStepCount(point.value),
  )
}
