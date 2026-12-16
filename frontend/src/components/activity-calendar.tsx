import { useEffect, useId, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import type { WorkoutSummary } from '@/api/dashboard'
import {
  buildCalendarModel,
  buildMonthWeeks,
  classifyCalendarDay,
  findAdjacentNavigableMonth,
  findArrowTarget,
  findHomeEndTarget,
  findPageMonthTarget,
  formatMonthTitle,
  isDayEnabled,
  monthKey,
  normalizeDateRange,
  pickDefaultFocusDay,
  snapToNavigableMonth,
} from '@/components/activity-calendar-dates'
import type {
  DayCellInfo,
  DayCellState,
  LoadedDayOverride,
  ObservationsStatus,
} from '@/components/activity-calendar-dates'
import { formatDateRange, isValidDateOnly } from '@/lib/format'

export interface ActivityCalendarProps {
  workouts: WorkoutSummary[]
  range: { start: string; end: string }
  coverage: { start: string; end: string } | null
  observedDays: ReadonlySet<string>
  observationsStatus?: ObservationsStatus
  hasMore: boolean
  selectedDay: string | null
  loadedDay?: LoadedDayOverride | null
  onSelectDay: (day: string | null) => void
}

const WEEKDAYS = [
  { short: 'Mon', full: 'Monday' },
  { short: 'Tue', full: 'Tuesday' },
  { short: 'Wed', full: 'Wednesday' },
  { short: 'Thu', full: 'Thursday' },
  { short: 'Fri', full: 'Friday' },
  { short: 'Sat', full: 'Saturday' },
  { short: 'Sun', full: 'Sunday' },
] as const

const ARROW_DELTAS: Record<string, -7 | -1 | 1 | 7> = {
  ArrowLeft: -1,
  ArrowRight: 1,
  ArrowUp: -7,
  ArrowDown: 7,
}

const FOCUS_CLASS =
  'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-slate-900 [@container_(min-width:15.5rem)]:focus-visible:outline-offset-2'

const GRID_ROW_CLASS = 'grid grid-cols-7 gap-[4px] [@container_(min-width:15.5rem)]:gap-1'

const CELL_BASE_CLASS =
  'relative flex min-h-[1.5rem] w-full min-w-0 flex-col items-center justify-center gap-0.5 rounded-md py-1 text-[0.625rem] leading-none transition-colors select-none [@container_(min-width:15.5rem)]:min-h-[2.5rem] [@container_(min-width:15.5rem)]:rounded-lg [@container_(min-width:15.5rem)]:py-0 [@container_(min-width:15.5rem)]:text-[0.8125rem] [@container_(min-width:15.5rem)]:sm:min-h-[2.75rem]'

const NAV_BUTTON_CLASS = `inline-flex h-9 w-9 items-center justify-center rounded-lg border border-slate-300/90 bg-white text-slate-700 transition-colors hover:border-teal-700/50 hover:bg-teal-50/70 hover:text-teal-800 disabled:cursor-not-allowed disabled:border-slate-200/80 disabled:bg-slate-50/60 disabled:text-slate-300 ${FOCUS_CLASS}`

type MarkerKind = 'dot' | 'ring' | 'ellipsis' | 'dash' | 'inactive' | 'none'
type LegendState = Exclude<DayCellState, 'workout-partial'>

interface DayStateMeta {
  surface: string
  interactive?: string
  marker: MarkerKind
  legendLabel?: (status: ObservationsStatus) => string
}

const UNKNOWN_SURFACE = 'border border-dashed border-slate-400 bg-slate-50'
const UNKNOWN_INTERACTIVE = `${FOCUS_CLASS} font-normal text-slate-700 hover:border-teal-700/50 hover:bg-teal-50/40`

const DAY_STATE_META: Record<DayCellState, DayStateMeta> = {
  workout: {
    surface: 'border border-teal-800/30 bg-teal-700',
    interactive: `${FOCUS_CLASS} font-semibold text-white hover:bg-teal-800`,
    marker: 'dot',
    legendLabel: () => 'Workout',
  },
  'workout-partial': {
    surface: 'border border-dashed border-teal-200 bg-teal-700',
    interactive: `${FOCUS_CLASS} font-semibold text-white ring-1 ring-inset ring-teal-200/80 hover:bg-teal-800`,
    marker: 'dot',
  },
  'observed-no-workout': {
    surface: 'border border-slate-300 bg-white',
    interactive: `${FOCUS_CLASS} font-medium text-slate-900 hover:border-teal-700/60 hover:bg-teal-50/40`,
    marker: 'ring',
    legendLabel: () => 'Readings only',
  },
  'no-observations': {
    surface: 'border border-slate-200/90 bg-slate-100',
    interactive: `${FOCUS_CLASS} font-normal text-slate-700 hover:border-slate-400 hover:bg-slate-200/70`,
    marker: 'none',
    legendLabel: () => 'No readings',
  },
  unloaded: {
    surface: 'border border-dotted border-slate-400 bg-slate-50',
    interactive: `${FOCUS_CLASS} font-medium text-slate-700 hover:border-teal-700/50 hover:bg-teal-50/40`,
    marker: 'ellipsis',
    legendLabel: () => 'Not loaded',
  },
  'unknown-observations': {
    surface: UNKNOWN_SURFACE,
    interactive: UNKNOWN_INTERACTIVE,
    marker: 'dash',
    legendLabel: (status) => (status === 'loading' ? 'Readings loading' : 'Readings unavailable'),
  },
  'unknown-coverage': {
    surface: UNKNOWN_SURFACE,
    interactive: UNKNOWN_INTERACTIVE,
    marker: 'dash',
    legendLabel: () => 'Coverage unknown',
  },
  'outside-coverage': {
    surface: 'border border-dashed border-slate-300 bg-slate-50/70',
    interactive: 'cursor-not-allowed font-normal text-slate-500',
    marker: 'none',
    legendLabel: () => 'Outside import',
  },
  'outside-period': {
    surface: 'border border-transparent bg-transparent',
    interactive: 'cursor-not-allowed font-normal text-slate-400',
    marker: 'inactive',
    legendLabel: () => 'Outside period',
  },
}

const LEGEND_ORDER: readonly LegendState[] = [
  'workout',
  'observed-no-workout',
  'no-observations',
  'unloaded',
  'unknown-observations',
  'unknown-coverage',
  'outside-coverage',
  'outside-period',
]

function isLegendRelevant(state: LegendState, present: ReadonlySet<DayCellState>): boolean {
  if (state === 'workout' || state === 'unloaded') {
    return present.has(state) || present.has('workout-partial')
  }
  return present.has(state)
}

function ChevronIcon({ direction }: { direction: 'prev' | 'next' }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 16 16"
      fill="none"
      className="h-[1.125rem] w-[1.125rem]"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={direction === 'prev' ? 'M10 3.5 5.5 8 10 12.5' : 'M6 3.5 10.5 8 6 12.5'} />
    </svg>
  )
}

function dayCellClasses(state: DayCellState, isSelected: boolean): string {
  if (!isSelected) {
    const meta = DAY_STATE_META[state]
    return `${CELL_BASE_CLASS} ${meta.surface} ${meta.interactive ?? ''}`
  }
  if (state === 'workout' || state === 'workout-partial') {
    const border =
      state === 'workout-partial'
        ? 'border border-dashed border-teal-200'
        : 'border border-teal-950'
    return `${CELL_BASE_CLASS} ${FOCUS_CLASS} ${border} bg-teal-900 font-bold text-white shadow-sm ring-2 ring-teal-700 ring-offset-1 ring-offset-white [@container_(min-width:15.5rem)]:ring-offset-2`
  }
  return `${CELL_BASE_CLASS} ${FOCUS_CLASS} border border-teal-700 bg-teal-50 font-bold text-teal-950 ring-1 ring-teal-700/60 [@container_(min-width:15.5rem)]:border-2 [@container_(min-width:15.5rem)]:ring-2 [@container_(min-width:15.5rem)]:ring-teal-700/20`
}

function StateMarker({
  marker,
  isSelected = false,
  countBadge,
}: {
  marker: MarkerKind
  isSelected?: boolean
  countBadge?: string
}) {
  if (countBadge) {
    return (
      <span className="text-[0.5625rem] font-bold leading-none tabular-nums text-teal-50 [@container_(min-width:15.5rem)]:text-[0.625rem]">
        {countBadge}
      </span>
    )
  }
  if (marker === 'dot') {
    return (
      <span className={`h-1.5 w-1.5 rounded-full ${isSelected ? 'bg-white' : 'bg-teal-100'}`} />
    )
  }
  if (marker === 'ring') {
    return (
      <span
        className={`h-1.5 w-1.5 rounded-full border-[1.5px] ${isSelected ? 'border-teal-700' : 'border-slate-500'}`}
      />
    )
  }
  if (marker === 'ellipsis') {
    return (
      <span
        className={`text-[0.5625rem] font-semibold leading-none [@container_(min-width:15.5rem)]:text-[0.625rem] ${isSelected ? 'text-teal-800' : 'text-slate-600'}`}
      >
        …
      </span>
    )
  }
  if (marker === 'dash') {
    return (
      <span className={`h-0.5 w-2 rounded-full ${isSelected ? 'bg-teal-700' : 'bg-slate-500'}`} />
    )
  }
  if (marker === 'inactive') {
    return <span className="text-xs leading-none text-slate-500">#</span>
  }
  return null
}

function cellCountBadge(cell: DayCellInfo): string | undefined {
  if (cell.state === 'workout-partial') {
    return cell.workoutCount > 9 ? '9+' : `${cell.workoutCount}+`
  }
  if (cell.state === 'workout' && cell.workoutCount > 1) {
    return cell.workoutCount > 9 ? '9+' : `${cell.workoutCount}×`
  }
  return undefined
}

type PendingFocus = { kind: 'day'; day: string } | { kind: 'nav'; dir: 'prev' | 'next' } | null

interface NavState {
  rangeKey: string
  month: string | null
  focusedDay: string | null
  prevSelectedDay: string | null
}

export function ActivityCalendar({
  workouts,
  range,
  coverage,
  observedDays,
  observationsStatus = 'ready',
  hasMore,
  selectedDay,
  loadedDay = null,
  onSelectDay,
}: ActivityCalendarProps) {
  const titleId = useId()
  const instructionsId = useId()
  const normalizedRange = useMemo(() => normalizeDateRange(range), [range])
  const normalizedCoverage = useMemo(() => normalizeDateRange(coverage), [coverage])
  const rangeKey = normalizedRange ? `${normalizedRange.start}:${normalizedRange.end}` : ''

  const model = useMemo(
    () =>
      normalizedRange
        ? buildCalendarModel({
            workouts,
            range: normalizedRange,
            coverage: normalizedCoverage,
            selectedDay,
          })
        : null,
    [workouts, normalizedRange, normalizedCoverage, selectedDay],
  )

  const [navState, setNavState] = useState<NavState>(() => ({
    rangeKey,
    month: null,
    focusedDay: model?.selectedDay ?? null,
    prevSelectedDay: selectedDay,
  }))

  // Adjust navigation state synchronously on range or external selection changes,
  // preserving manual month paging when loaded workouts update.
  if (navState.rangeKey !== rangeKey) {
    setNavState({
      rangeKey,
      month: null,
      focusedDay: model?.selectedDay ?? null,
      prevSelectedDay: selectedDay,
    })
  } else if (navState.prevSelectedDay !== selectedDay) {
    const validSelected = model?.selectedDay ?? null
    const preservedMonth =
      navState.month ??
      (navState.prevSelectedDay && isValidDateOnly(navState.prevSelectedDay)
        ? monthKey(navState.prevSelectedDay)
        : null)
    setNavState({
      rangeKey,
      month: validSelected ? monthKey(validSelected) : preservedMonth,
      focusedDay: validSelected ?? navState.focusedDay,
      prevSelectedDay: selectedDay,
    })
  }

  const pendingFocusRef = useRef<PendingFocus>(null)
  const prevButtonRef = useRef<HTMLButtonElement | null>(null)
  const nextButtonRef = useRef<HTMLButtonElement | null>(null)
  const dayButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map())

  const safeDisplayedMonth = useMemo(
    () => (model ? snapToNavigableMonth(model, navState.month) : null),
    [model, navState.month],
  )

  const prevMonth =
    model && safeDisplayedMonth ? findAdjacentNavigableMonth(model, safeDisplayedMonth, -1) : null
  const nextMonth =
    model && safeDisplayedMonth ? findAdjacentNavigableMonth(model, safeDisplayedMonth, 1) : null

  const activeFocusDay = useMemo(() => {
    if (!model || !safeDisplayedMonth) return null
    if (
      navState.focusedDay &&
      monthKey(navState.focusedDay) === safeDisplayedMonth &&
      isDayEnabled(model, navState.focusedDay)
    ) {
      return navState.focusedDay
    }
    return pickDefaultFocusDay(model, safeDisplayedMonth)
  }, [model, navState.focusedDay, safeDisplayedMonth])

  useEffect(() => {
    const pending = pendingFocusRef.current
    if (!pending) return

    if (pending.kind === 'nav') {
      const primary = pending.dir === 'prev' ? prevButtonRef.current : nextButtonRef.current
      const fallback = activeFocusDay ? dayButtonRefs.current.get(activeFocusDay) : null
      const target = primary && !primary.disabled ? primary : fallback
      if (target && !target.disabled) {
        target.focus()
        pendingFocusRef.current = null
      }
      return
    }

    const button = dayButtonRefs.current.get(pending.day)
    if (button && !button.disabled) {
      button.focus()
      pendingFocusRef.current = null
    }
  }, [safeDisplayedMonth, activeFocusDay, prevMonth, nextMonth])

  const { classifiedWeeks, presentStates } = useMemo(() => {
    const states = new Set<DayCellState>()
    if (!model || !safeDisplayedMonth) {
      return { classifiedWeeks: [] as (DayCellInfo | null)[][], presentStates: states }
    }
    const weeks = buildMonthWeeks(safeDisplayedMonth).map((week) =>
      week.map((day) => {
        if (!day) return null
        const cell = classifyCalendarDay(
          model,
          day,
          observedDays,
          observationsStatus,
          hasMore,
          loadedDay,
        )
        states.add(cell.state)
        return cell
      }),
    )
    return { classifiedWeeks: weeks, presentStates: states }
  }, [model, safeDisplayedMonth, observedDays, observationsStatus, hasMore, loadedDay])

  if (!normalizedRange || !model) {
    return (
      <div
        role="status"
        className="w-full min-w-0 py-4 text-xs text-slate-700 [overflow-wrap:anywhere]"
      >
        Calendar range unavailable.
      </div>
    )
  }

  if (!model.hasNavigableDays || !safeDisplayedMonth) {
    return (
      <div
        role="status"
        className="w-full min-w-0 py-4 text-xs leading-relaxed text-slate-700 [overflow-wrap:anywhere]"
      >
        <p className="font-medium text-slate-800">No imported data in this period.</p>
        {normalizedCoverage ? (
          <p className="mt-1 text-slate-600">
            Imported data covers {formatDateRange(normalizedCoverage.start, normalizedCoverage.end)}
            .
          </p>
        ) : null}
      </div>
    )
  }

  const monthTitle = formatMonthTitle(safeDisplayedMonth)
  const visibleLegend = LEGEND_ORDER.filter((state) => isLegendRelevant(state, presentStates))
  const hasReadingStates =
    presentStates.has('observed-no-workout') ||
    presentStates.has('no-observations') ||
    presentStates.has('unknown-observations')
  const readingsFootnote = !hasReadingStates
    ? null
    : presentStates.has('unknown-observations') && observationsStatus === 'loading'
      ? 'Daily readings (steps, sleep, or rings) are still loading.'
      : presentStates.has('unknown-observations') && observationsStatus === 'unavailable'
        ? 'Daily readings (steps, sleep, or rings) are unavailable.'
        : 'Readings use loaded daily steps, sleep, or rings.'
  const showPaginationNote =
    (hasMore || Boolean(loadedDay?.hasMore)) &&
    (presentStates.has('unloaded') || presentStates.has('workout-partial'))

  const navigateToMonth = (targetMonth: string, nextFocusDay: string | null = null) => {
    if (targetMonth === safeDisplayedMonth) return
    setNavState((prev) => ({ ...prev, month: targetMonth, focusedDay: nextFocusDay }))
    if (nextFocusDay) pendingFocusRef.current = { kind: 'day', day: nextFocusDay }
    if (selectedDay && isValidDateOnly(selectedDay) && monthKey(selectedDay) !== targetMonth) {
      onSelectDay(null)
    }
  }

  const handleMonthNavClick = (delta: -1 | 1) => {
    const targetMonth = delta < 0 ? prevMonth : nextMonth
    if (!targetMonth) return
    const activeControl = delta < 0 ? prevButtonRef.current : nextButtonRef.current
    if (
      findAdjacentNavigableMonth(model, targetMonth, delta) === null &&
      document.activeElement === activeControl
    ) {
      pendingFocusRef.current = { kind: 'nav', dir: delta < 0 ? 'next' : 'prev' }
    }
    navigateToMonth(targetMonth)
  }

  const moveFocusToDay = (targetDay: string) => {
    const targetMonth = monthKey(targetDay)
    if (targetMonth !== safeDisplayedMonth) {
      navigateToMonth(targetMonth, targetDay)
      return
    }
    setNavState((prev) => ({ ...prev, focusedDay: targetDay }))
    const button = dayButtonRefs.current.get(targetDay)
    if (button && !button.disabled) {
      button.focus()
      pendingFocusRef.current = null
    } else {
      pendingFocusRef.current = { kind: 'day', day: targetDay }
    }
  }

  const toggleDay = (day: string) => {
    setNavState((prev) => ({ ...prev, month: safeDisplayedMonth, focusedDay: day }))
    onSelectDay(selectedDay === day ? null : day)
  }

  const handleDayKeyDown = (event: KeyboardEvent<HTMLButtonElement>, day: string) => {
    const arrowDelta = ARROW_DELTAS[event.key]
    if (arrowDelta !== undefined) {
      event.preventDefault()
      const target = findArrowTarget(model, day, arrowDelta)
      if (target) moveFocusToDay(target)
      return
    }

    if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault()
      const target = findHomeEndTarget(
        model,
        safeDisplayedMonth,
        day,
        event.key === 'Home' ? 'start' : 'end',
        event.ctrlKey || event.metaKey,
      )
      if (target) moveFocusToDay(target)
      return
    }

    if (event.key === 'PageUp' || event.key === 'PageDown') {
      event.preventDefault()
      const targetMonth = event.key === 'PageUp' ? prevMonth : nextMonth
      if (!targetMonth) return
      const targetDay = findPageMonthTarget(model, targetMonth, day)
      if (targetDay) navigateToMonth(targetMonth, targetDay)
      return
    }

    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      toggleDay(day)
    }
  }

  return (
    <div
      role="group"
      aria-label="Activity calendar"
      className="w-full min-w-0 bg-white [container-type:inline-size]"
      onKeyDown={(event) => {
        if (event.key === 'Escape' && selectedDay !== null) {
          event.preventDefault()
          event.stopPropagation()
          setNavState((prev) => ({ ...prev, month: safeDisplayedMonth }))
          onSelectDay(null)
        }
      }}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-2.5 sm:pb-3">
        <h3
          id={titleId}
          aria-live="polite"
          className="min-w-0 max-w-full text-lg font-semibold leading-tight tracking-tight text-slate-900 [overflow-wrap:anywhere]"
        >
          {monthTitle}
        </h3>
        <div className="ml-auto flex shrink-0 items-center gap-1">
          <button
            ref={prevButtonRef}
            type="button"
            aria-label="Previous month"
            disabled={!prevMonth}
            onClick={() => handleMonthNavClick(-1)}
            className={NAV_BUTTON_CLASS}
          >
            <ChevronIcon direction="prev" />
          </button>
          <button
            ref={nextButtonRef}
            type="button"
            aria-label="Next month"
            disabled={!nextMonth}
            onClick={() => handleMonthNavClick(1)}
            className={NAV_BUTTON_CLASS}
          >
            <ChevronIcon direction="next" />
          </button>
        </div>
      </div>

      <p id={instructionsId} className="sr-only">
        Use arrow keys to move between days and Page Up or Page Down to change months. Press Enter
        or Space to filter workouts by day. Escape shows all days.
      </p>
      <div
        role="grid"
        aria-labelledby={titleId}
        aria-describedby={instructionsId}
        className="mt-2.5"
      >
        <div role="row" className={`${GRID_ROW_CLASS} pb-1`}>
          {WEEKDAYS.map((weekday) => (
            <div
              key={weekday.short}
              role="columnheader"
              aria-label={weekday.full}
              className="min-w-0 py-0.5 text-center text-xs font-semibold text-slate-600"
            >
              <span aria-hidden="true">{weekday.short[0]}</span>
              <span aria-hidden="true" className="hidden [@container_(min-width:15.5rem)]:inline">
                {weekday.short.slice(1)}
              </span>
            </div>
          ))}
        </div>

        <div className="space-y-[4px] [@container_(min-width:15.5rem)]:space-y-1">
          {classifiedWeeks.map((week, weekIndex) => (
            <div key={`${safeDisplayedMonth}-w${weekIndex}`} role="row" className={GRID_ROW_CLASS}>
              {week.map((cell, dayIndex) => {
                if (!cell) {
                  return (
                    <div
                      key={`${safeDisplayedMonth}-empty-${weekIndex}-${dayIndex}`}
                      role="gridcell"
                      aria-hidden="true"
                      className="min-h-[1.5rem] [@container_(min-width:15.5rem)]:min-h-[2.5rem] [@container_(min-width:15.5rem)]:sm:min-h-[2.75rem]"
                    />
                  )
                }

                const isSelected = selectedDay === cell.day
                const isTabStop = !cell.disabled && activeFocusDay === cell.day
                const badge = cellCountBadge(cell)
                const marker = DAY_STATE_META[cell.state].marker

                return (
                  <div key={cell.day} role="gridcell" className="min-w-0">
                    <button
                      ref={(node) => {
                        if (node) dayButtonRefs.current.set(cell.day, node)
                        else dayButtonRefs.current.delete(cell.day)
                      }}
                      type="button"
                      disabled={cell.disabled}
                      tabIndex={isTabStop ? 0 : -1}
                      aria-label={cell.ariaLabel}
                      {...(cell.disabled ? {} : { 'aria-pressed': isSelected })}
                      data-day={cell.day}
                      data-day-state={cell.state}
                      onClick={() => toggleDay(cell.day)}
                      onFocus={() => {
                        if (!cell.disabled) {
                          setNavState((prev) =>
                            prev.focusedDay === cell.day ? prev : { ...prev, focusedDay: cell.day },
                          )
                        }
                      }}
                      onKeyDown={(event) => handleDayKeyDown(event, cell.day)}
                      className={dayCellClasses(cell.state, isSelected)}
                    >
                      <span aria-hidden="true" className="leading-none tabular-nums">
                        {cell.dayNumber}
                      </span>
                      <span
                        aria-hidden="true"
                        className="flex min-h-[0.625rem] items-center justify-center"
                      >
                        {marker !== 'inactive' ? (
                          <StateMarker
                            marker={marker}
                            isSelected={isSelected}
                            {...(badge ? { countBadge: badge } : {})}
                          />
                        ) : null}
                      </span>
                    </button>
                  </div>
                )
              })}
            </div>
          ))}
        </div>
      </div>

      {visibleLegend.length > 0 ? (
        <div
          aria-label="Calendar legend"
          className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1.5 border-t border-slate-100 pt-2.5 text-xs leading-snug text-slate-700"
        >
          {visibleLegend.map((state) => {
            const meta = DAY_STATE_META[state]
            return (
              <span
                key={state}
                className="inline-flex min-w-0 max-w-full items-center gap-1.5 [overflow-wrap:anywhere]"
              >
                <span
                  aria-hidden="true"
                  className={`inline-flex h-4 w-4 shrink-0 items-center justify-center rounded ${meta.surface}`}
                >
                  <StateMarker marker={meta.marker} />
                </span>
                {meta.legendLabel?.(observationsStatus)}
              </span>
            )
          })}
        </div>
      ) : null}

      {readingsFootnote ? (
        <p className="mt-1.5 text-xs leading-snug text-slate-600 [overflow-wrap:anywhere]">
          {readingsFootnote}
        </p>
      ) : null}

      {showPaginationNote ? (
        <p className="mt-1.5 text-xs leading-snug text-slate-600 [overflow-wrap:anywhere]">
          Showing loaded workouts only. Select a date to check for more.
        </p>
      ) : null}
    </div>
  )
}
