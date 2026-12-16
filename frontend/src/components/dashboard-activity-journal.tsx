import { memo, useEffect, useId, useLayoutEffect, useMemo, useRef } from 'react'
import { FOCUS_RING } from '@/components/dashboard-panel'
import { WorkoutSummaryMetrics } from '@/components/workout-summary-metrics'
import { WorkoutFilterControls } from '@/components/workout-filters'
import { ActivityCalendar } from '@/components/activity-calendar'
import {
  formatWorkoutDate,
  workoutDay,
  type LoadedDayOverride,
  type ObservationsStatus,
} from '@/components/activity-calendar-dates'
import type { DashboardScope, WorkoutFilters, WorkoutSummary } from '@/api/dashboard'
import type { DashboardCoverage } from '@/components/dashboard-period-controls'
import {
  getSelectedDayEmptyStatus,
  getSelectedDayFacts,
  isSummarySessionsKnown,
  summarizeWorkouts,
} from '@/components/dashboard-activity-summary'
import type { WorkoutsQuery } from '@/lib/use-dashboard-data'
import {
  formatActivityType,
  formatDateOnly,
  formatDistanceKm,
  formatDurationMinutes,
  formatMetricValue,
  formatNumber,
} from '@/lib/format'

function formatWorkoutCount(count: number): string {
  return `${formatNumber(count)} ${count === 1 ? 'workout' : 'workouts'}`
}

function isNarrowViewport(): boolean {
  if (typeof window === 'undefined') return false
  if (typeof window.matchMedia === 'function') {
    return window.matchMedia('(max-width: 1023px)').matches
  }
  return window.innerWidth < 1024
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  )
}

function focusWorkoutRowOrAllDays(
  container: HTMLElement | null,
  allDaysButton: HTMLButtonElement | null,
  workouts: readonly WorkoutSummary[],
  rowIndex: number,
  fallbackToAllDays: boolean,
) {
  const row = workouts[rowIndex]
  if (row) {
    container?.querySelector<HTMLButtonElement>(`button[data-workout-id="${row.id}"]`)?.focus()
  } else if (fallbackToAllDays) {
    allDaysButton?.focus()
  }
}

function ActivitySummaryStrip({
  workouts,
  total,
  hasMore,
  hasFilters,
  selectedDay,
  sessionsKnown,
}: {
  workouts: readonly WorkoutSummary[]
  total: number | null
  hasMore: boolean
  hasFilters: boolean
  selectedDay: string | null
  sessionsKnown: boolean
}) {
  const summary = useMemo(
    () => summarizeWorkouts(workouts, hasMore, { sessionsKnown }),
    [workouts, hasMore, sessionsKnown],
  )

  const scopeHeading = selectedDay
    ? `Selected day · ${formatDateOnly(selectedDay)}`
    : hasMore
      ? total !== null
        ? `Latest ${formatNumber(workouts.length)} of ${formatNumber(total)} workouts`
        : 'Loaded in period'
      : hasFilters
        ? 'Filtered period'
        : 'Period summary'

  return (
    <div
      aria-label="Workout journal summary"
      className="mb-4 border-b border-black/[0.08] pb-3.5 sm:mb-5 sm:pb-4"
    >
      <div className="mb-2 flex min-h-4 flex-wrap items-center justify-between gap-2 sm:mb-2.5 sm:min-h-5">
        <span className="min-w-0 text-xs font-medium leading-4 text-[#5c6360] [overflow-wrap:anywhere]">
          {scopeHeading}
        </span>
        {selectedDay && hasMore ? (
          <span className="min-w-0 text-xs font-medium leading-4 tabular-nums text-[#0f5c52] [overflow-wrap:anywhere]">
            {workouts.length === 0
              ? 'Not loaded'
              : total !== null
                ? `Loaded ${formatNumber(workouts.length)} of ${formatNumber(total)}`
                : 'Loaded rows'}
          </span>
        ) : null}
      </div>
      <WorkoutSummaryMetrics summary={summary} />
    </div>
  )
}

/** Memoized workout journal row: semantic table row with responsive stacked card layout. */
const WorkoutRow = memo(function WorkoutRow({
  workout,
  onSelect,
}: {
  workout: WorkoutSummary
  onSelect: (workout: WorkoutSummary) => void
}) {
  const routeCueId = useId()
  const hasSavedRoute = workout.has_saved_route === true
  const hasSourceName = workout.source_name.trim().length > 0
  const dateLabel = formatWorkoutDate(workout.date)
  const activityLabel = formatActivityType(workout.activity_type)
  const metrics = [
    { label: 'Duration', value: formatDurationMinutes(workout.duration_minutes) ?? '—' },
    { label: 'Avg HR', value: formatMetricValue(workout.avg_heart_rate, 'bpm') ?? '—' },
    { label: 'Distance', value: formatDistanceKm(workout.distance_meters) ?? '—' },
    { label: 'Energy', value: formatMetricValue(workout.energy_burned_kj, 'kJ') ?? '—' },
  ] as const

  return (
    <tr
      onClick={() => onSelect(workout)}
      className="group grid cursor-pointer grid-cols-12 items-start gap-x-2 gap-y-1 px-1.5 pb-2.5 pt-2 motion-safe:transition-colors hover:bg-[#f6f6f4] sm:gap-x-3 sm:px-2"
    >
      <td className="order-2 col-span-12 min-w-0 text-balance text-left text-xs font-medium leading-4 tabular-nums text-[#606865] [@container_(min-width:14rem)]:col-span-5 [@container_(min-width:14rem)]:pt-2 [@container_(min-width:14rem)]:text-right [@container_(min-width:24rem)]:col-span-4">
        {dateLabel}
      </td>
      <td
        className="order-1 col-span-12 min-w-0 [@container_(min-width:14rem)]:col-span-7 [@container_(min-width:24rem)]:col-span-8"
        title={workout.activity_type}
      >
        <button
          type="button"
          data-workout-id={workout.id}
          aria-label={`${dateLabel} · ${activityLabel}`}
          aria-describedby={hasSavedRoute ? routeCueId : undefined}
          onClick={(event) => {
            event.stopPropagation()
            onSelect(workout)
          }}
          className={`flex min-h-10 w-full max-w-full items-center gap-1.5 rounded py-1 pe-0.5 text-left text-[0.9375rem] font-semibold leading-snug text-[#171917] motion-safe:transition-colors hover:text-[#0f5c52] group-hover:text-[#0f5c52] sm:min-h-9 ${FOCUS_RING}`}
        >
          <span className="min-w-0 [overflow-wrap:anywhere]">{activityLabel}</span>
          <svg
            aria-hidden="true"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
            strokeLinejoin="round"
            className="size-3.5 shrink-0 text-[#68706c] motion-safe:transition-transform group-hover:translate-x-0.5 group-hover:text-[#0f5c52]"
          >
            <path d="M6 3.5L10.5 8L6 12.5" />
          </svg>
        </button>
      </td>
      <td className="order-3 col-span-12 min-w-0 text-xs leading-4 text-[#606865] [overflow-wrap:anywhere] [@container_(min-width:14rem)]:-mt-1">
        {workout.source_name}
        {hasSavedRoute ? (
          <>
            {hasSourceName ? ' ' : null}
            <span className="whitespace-nowrap [overflow-wrap:normal]">
              {hasSourceName ? (
                <span aria-hidden="true" className="text-[#68706c]">
                  ·{' '}
                </span>
              ) : null}
              <span id={routeCueId} className="font-medium text-[#0f5c52]">
                GPS route
              </span>
            </span>
          </>
        ) : null}
      </td>
      {metrics.map((metric) => (
        <td
          key={metric.label}
          className="order-4 col-span-12 flex min-w-0 flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 tabular-nums [@container_(min-width:11rem)]:col-span-6 [@container_(min-width:11rem)]:block [@container_(min-width:20rem)]:col-span-3"
        >
          <span aria-hidden="true" className="block text-xs font-medium leading-4 text-[#606865]">
            {metric.label}
          </span>
          <span className="block text-[0.8125rem] font-semibold leading-[1.125rem] text-[#171917] [overflow-wrap:anywhere] sm:text-sm sm:leading-5">
            {metric.value}
          </span>
        </td>
      ))}
    </tr>
  )
})

function WorkoutsLoadingSkeleton() {
  return (
    <div
      className="rounded-2xl bg-[#f6f6f4] px-4 py-6 text-center ring-1 ring-black/[0.045]"
      data-testid="panel-loading-workouts"
      role="status"
      aria-live="polite"
    >
      <div className="mx-auto mb-2 flex max-w-xs flex-col gap-1.5" aria-hidden="true">
        <div className="h-2.5 w-3/4 self-center rounded-full bg-black/[0.08] motion-safe:animate-pulse" />
        <div className="h-2 w-1/2 self-center rounded-full bg-black/[0.06] motion-safe:animate-pulse" />
      </div>
      <span className="text-sm font-medium text-[#5c6360]">Loading workouts…</span>
    </div>
  )
}

export interface DashboardActivityJournalProps {
  workouts: WorkoutSummary[]
  filters: WorkoutFilters | null
  availableTypes: string[]
  availableSources: string[]
  loading: boolean
  failed: boolean
  nextWorkoutCursor: string | null
  loadMoreError: string | null
  loadingMore: boolean
  scope: DashboardScope
  coverage: DashboardCoverage | null
  calendarRange: { start: string; end: string } | null
  observedDays: ReadonlySet<string>
  observationsStatus: ObservationsStatus
  selectedDay: string | null
  dayWorkouts: WorkoutsQuery | null
  onLoadDay: (periodDayWorkouts?: readonly WorkoutSummary[]) => void
  onSelectDay: (day: string | null) => void
  onScopeChange: (scope: DashboardScope) => void
  onSelect: (workout: WorkoutSummary) => void
  onLoadMore: () => void
}

export function DashboardActivityJournal({
  workouts,
  availableTypes,
  availableSources,
  filters,
  loading,
  failed,
  nextWorkoutCursor,
  loadMoreError,
  loadingMore,
  scope,
  coverage,
  calendarRange,
  observedDays,
  observationsStatus,
  selectedDay,
  dayWorkouts,
  onLoadDay,
  onSelectDay,
  onScopeChange,
  onSelect,
  onLoadMore,
}: DashboardActivityJournalProps) {
  const workoutsReady = !loading && !failed
  const hasMore = Boolean(nextWorkoutCursor)
  const hasFilters = Boolean(scope.activityType || scope.source)

  const calendarContainerRef = useRef<HTMLDivElement | null>(null)
  const selectedResultRef = useRef<HTMLDivElement | null>(null)
  const allDaysButtonRef = useRef<HTMLButtonElement | null>(null)
  const lastCalendarInteractionRef = useRef<'pointer' | 'keyboard' | null>(null)
  const pendingScrollToSelectionRef = useRef<string | null>(null)
  const pendingReturnFocusDayRef = useRef<string | null>(null)
  const pendingDayFocusRef = useRef<string | null>(null)
  const focusNextRow = useRef<number | null>(null)

  const periodDayWorkouts = useMemo(
    () =>
      selectedDay ? workouts.filter((workout) => workoutDay(workout.date) === selectedDay) : [],
    [workouts, selectedDay],
  )

  const dayLookupLoading = Boolean(selectedDay && dayWorkouts?.loading)
  const dayLookupFailed = Boolean(selectedDay && dayWorkouts?.failed)
  const activeDay =
    selectedDay && dayWorkouts && !dayWorkouts.loading && !dayWorkouts.failed ? dayWorkouts : null
  const dayLookupHasMore = Boolean(activeDay?.nextCursor)
  const displayedWorkouts =
    selectedDay === null ? workouts : (activeDay?.workouts ?? periodDayWorkouts)

  const oldestLoadedDay = useMemo(() => {
    let oldest: string | null = null
    for (const workout of workouts) {
      const day = workoutDay(workout.date)
      if (!day) continue
      if (calendarRange && day > calendarRange.end) continue
      if (oldest === null || day < oldest) {
        oldest = day
      }
    }
    return oldest
  }, [workouts, calendarRange])

  const matchesSingleDayPeriod =
    selectedDay !== null && scope.start === selectedDay && scope.end === selectedDay
  const effectiveHasMore = activeDay ? dayLookupHasMore : hasMore
  const effectiveOldestLoadedDay = activeDay ? null : oldestLoadedDay

  const selectedDayFacts = selectedDay
    ? getSelectedDayFacts({
        selectedDay,
        hasMore: effectiveHasMore,
        oldestLoadedDay: effectiveOldestLoadedDay,
        coverage,
        observedDays,
      })
    : null

  const summaryHasMore =
    selectedDay === null
      ? hasMore
      : Boolean(
          selectedDayFacts?.dayMayBeUnloaded &&
          (displayedWorkouts.length > 0 || !selectedDayFacts.outsideCoverage),
        )

  const canLoadDay = selectedDay !== null && !activeDay && summaryHasMore
  const showLoadDayAction = canLoadDay || dayLookupLoading || dayLookupFailed

  const activeDayFilters = activeDay ? activeDay.filters : matchesSingleDayPeriod ? filters : null
  const activeDayTotal =
    activeDayFilters && activeDayFilters.total >= displayedWorkouts.length
      ? activeDayFilters.total
      : null

  const activeDayCount = activeDay ? activeDay.workouts.length : null
  const loadedDayOverride = useMemo<LoadedDayOverride | null>(
    () =>
      selectedDay && activeDayCount !== null
        ? { day: selectedDay, workoutCount: activeDayCount, hasMore: dayLookupHasMore }
        : null,
    [selectedDay, activeDayCount, dayLookupHasMore],
  )

  const sessionsKnown = isSummarySessionsKnown({
    selectedDay,
    displayedCount: displayedWorkouts.length,
    hasMore: selectedDay ? effectiveHasMore : hasMore,
    oldestLoadedDay: effectiveOldestLoadedDay,
    coverage,
    observedDays,
    calendarRange,
  })

  const selectedDayEmptyMessage =
    selectedDay && displayedWorkouts.length === 0
      ? getSelectedDayEmptyStatus({
          selectedDay,
          hasMore: effectiveHasMore,
          oldestLoadedDay: effectiveOldestLoadedDay,
          coverage,
          observedDays,
          observationsStatus,
          hasFilters,
        })
      : null

  const selectedDayLabel = selectedDay ? formatDateOnly(selectedDay) : ''
  const selectedDayCountLabel = !selectedDay
    ? ''
    : displayedWorkouts.length === 0
      ? canLoadDay && !dayLookupLoading
        ? ' · Not loaded'
        : ''
      : summaryHasMore
        ? activeDayTotal !== null
          ? ` · ${formatNumber(displayedWorkouts.length)} of ${formatNumber(activeDayTotal)} loaded`
          : ` · ${formatNumber(displayedWorkouts.length)} loaded`
        : ` · ${formatWorkoutCount(displayedWorkouts.length)}`

  const pagerCursor = selectedDay === null ? nextWorkoutCursor : (activeDay?.nextCursor ?? null)
  const pagerLoading = selectedDay === null ? loadingMore : (activeDay?.loadingMore ?? false)
  const pagerError = selectedDay === null ? loadMoreError : (activeDay?.loadMoreError ?? null)
  const pagerTotal = selectedDay === null ? (filters?.total ?? null) : activeDayTotal
  const pagerSuffix = selectedDay ? ` for ${selectedDayLabel}` : ''
  const handlePagerLoadMore = () => {
    if (selectedDay === null) onLoadMore()
    else activeDay?.loadMore()
  }

  // With a keyboard the pager moves below the newly inserted rows. Keep reading
  // at the first new row, unless focus moved away while the request was pending.
  useLayoutEffect(() => {
    if (pagerLoading || focusNextRow.current === null) return
    const targetIndex = focusNextRow.current
    focusNextRow.current = null
    if (!workoutsReady || pagerError) return
    focusWorkoutRowOrAllDays(
      selectedResultRef.current,
      allDaysButtonRef.current,
      displayedWorkouts,
      targetIndex,
      Boolean(selectedDay),
    )
  }, [displayedWorkouts, pagerLoading, workoutsReady, pagerError, selectedDay])

  // Move keyboard focus to the first loaded row (or first newly appended row when
  // seeded, falling back to All days if none) once a keyboard-activated day load
  // finishes, unless focus moved away on blur.
  useLayoutEffect(() => {
    if (!workoutsReady || !selectedDay || pendingDayFocusRef.current !== selectedDay) {
      pendingDayFocusRef.current = null
      return
    }
    if (dayLookupLoading || (!activeDay && !dayLookupFailed)) return
    pendingDayFocusRef.current = null
    if (dayLookupFailed) return
    focusWorkoutRowOrAllDays(
      selectedResultRef.current,
      allDaysButtonRef.current,
      displayedWorkouts,
      activeDay?.seededCount ?? 0,
      true,
    )
  }, [workoutsReady, selectedDay, dayLookupLoading, activeDay, dayLookupFailed, displayedWorkouts])

  // Bring the selected result (including empty state) and All days into view on narrow-screen pointer taps.
  useEffect(() => {
    if (!workoutsReady || !selectedDay) return
    if (pendingScrollToSelectionRef.current !== selectedDay) return
    pendingScrollToSelectionRef.current = null
    if (!isNarrowViewport()) return
    const target = selectedResultRef.current
    if (!target || typeof target.scrollIntoView !== 'function') return
    target.scrollIntoView({
      behavior: prefersReducedMotion() ? 'auto' : 'smooth',
      block: 'nearest',
    })
  }, [selectedDay, workoutsReady])

  // Return focus to the previously selected calendar date when clearing via All days.
  useEffect(() => {
    if (!workoutsReady || selectedDay !== null) return
    const targetDay = pendingReturnFocusDayRef.current
    if (!targetDay) return
    pendingReturnFocusDayRef.current = null
    const button = calendarContainerRef.current?.querySelector<HTMLButtonElement>(
      `button[data-day="${targetDay}"]`,
    )
    if (button && !button.disabled) {
      button.focus()
      if (isNarrowViewport() && typeof button.scrollIntoView === 'function') {
        button.scrollIntoView({
          behavior: prefersReducedMotion() ? 'auto' : 'smooth',
          block: 'nearest',
        })
      }
    }
  }, [selectedDay, workoutsReady])

  const handleCalendarSelectDay = (day: string | null) => {
    const interaction = lastCalendarInteractionRef.current
    lastCalendarInteractionRef.current = null
    pendingDayFocusRef.current = null
    focusNextRow.current = null
    if (day !== null && interaction === 'pointer') {
      pendingScrollToSelectionRef.current = day
    } else {
      pendingScrollToSelectionRef.current = null
    }
    onSelectDay(day)
  }

  const handleClearSelectedDay = () => {
    if (selectedDay) {
      pendingReturnFocusDayRef.current = selectedDay
    }
    pendingScrollToSelectionRef.current = null
    pendingDayFocusRef.current = null
    focusNextRow.current = null
    onSelectDay(null)
  }

  const handleLoadSelectedDay = (keyboardActivated: boolean) => {
    if (!selectedDay || dayLookupLoading) return
    pendingDayFocusRef.current = keyboardActivated ? selectedDay : null
    focusNextRow.current = null
    onLoadDay(periodDayWorkouts)
  }

  const showCalendar = workoutsReady && calendarRange !== null

  return (
    <div className="w-full min-w-0 [container-type:inline-size]">
      {workoutsReady ? (
        <ActivitySummaryStrip
          workouts={displayedWorkouts}
          total={selectedDay === null ? (filters?.total ?? null) : activeDayTotal}
          hasMore={summaryHasMore}
          hasFilters={hasFilters}
          selectedDay={selectedDay}
          sessionsKnown={sessionsKnown}
        />
      ) : null}

      <div
        className={
          showCalendar
            ? 'grid grid-cols-1 gap-5 [@container_(min-width:54rem)]:grid-cols-[minmax(19.25rem,21.5rem)_minmax(0,1fr)] [@container_(min-width:54rem)]:items-start [@container_(min-width:54rem)]:gap-6'
            : 'space-y-3'
        }
      >
        {showCalendar && calendarRange ? (
          <div
            ref={calendarContainerRef}
            onPointerDown={() => {
              lastCalendarInteractionRef.current = 'pointer'
            }}
            onKeyDown={() => {
              lastCalendarInteractionRef.current = 'keyboard'
            }}
            className="min-w-0 border-b border-black/[0.08] pb-4 [@container_(min-width:54rem)]:border-b-0 [@container_(min-width:54rem)]:border-r [@container_(min-width:54rem)]:pb-0 [@container_(min-width:54rem)]:pr-6"
          >
            <ActivityCalendar
              workouts={workouts}
              range={calendarRange}
              coverage={coverage}
              observedDays={observedDays}
              observationsStatus={observationsStatus}
              hasMore={hasMore}
              selectedDay={selectedDay}
              loadedDay={loadedDayOverride}
              onSelectDay={handleCalendarSelectDay}
            />
          </div>
        ) : null}

        <div className="min-w-0">
          <WorkoutFilterControls
            workouts={workouts}
            availableTypes={availableTypes}
            availableSources={availableSources}
            filters={filters}
            ready={workoutsReady}
            scope={scope}
            onScopeChange={onScopeChange}
          />

          <div ref={selectedResultRef} className="scroll-mb-4 scroll-mt-4">
            {workoutsReady && selectedDay ? (
              <div className="mb-3 rounded-xl border border-black/[0.08] bg-[#f6f6f4] px-3 py-2 text-xs text-[#171917] sm:px-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0 [overflow-wrap:anywhere]">
                    <span className="font-medium tabular-nums">
                      Selected day: {selectedDayLabel}
                      {selectedDayCountLabel}
                    </span>
                    {canLoadDay &&
                    !dayLookupLoading &&
                    !dayLookupFailed &&
                    activeDayTotal === null &&
                    displayedWorkouts.length > 0 ? (
                      <p className="mt-0.5 text-xs text-[#5c6360]">
                        More {hasFilters ? 'matching workouts' : 'workouts'} may not be loaded yet.
                      </p>
                    ) : null}
                  </div>
                  <div
                    className={`flex max-w-full flex-wrap items-center gap-2 ${
                      showLoadDayAction ? 'w-full sm:w-auto' : ''
                    }`}
                  >
                    {showLoadDayAction ? (
                      <button
                        type="button"
                        aria-disabled={dayLookupLoading}
                        aria-busy={dayLookupLoading}
                        onClick={(event) => handleLoadSelectedDay(event.detail === 0)}
                        onBlur={() => {
                          pendingDayFocusRef.current = null
                        }}
                        className={`min-h-11 max-w-full flex-1 rounded-[10px] border px-3 py-1.5 text-xs font-medium motion-safe:transition-colors [overflow-wrap:anywhere] aria-disabled:cursor-wait sm:min-h-9 sm:flex-initial ${
                          dayLookupFailed
                            ? 'border-red-300 bg-white text-red-800 hover:bg-red-50'
                            : 'border-transparent bg-[#0f5c52] text-white hover:bg-[#0b4941] aria-disabled:bg-[#0f5c52]/75'
                        } ${FOCUS_RING}`}
                      >
                        {dayLookupLoading
                          ? 'Loading…'
                          : dayLookupFailed
                            ? 'Retry'
                            : 'Load this day'}
                      </button>
                    ) : null}
                    <button
                      ref={allDaysButtonRef}
                      type="button"
                      onClick={handleClearSelectedDay}
                      className={`min-h-11 max-w-full rounded-[10px] border border-black/[0.11] bg-white px-3 py-1.5 text-xs font-medium text-[#171917] shadow-[0_1px_1px_rgba(23,25,23,0.03)] motion-safe:transition-colors [overflow-wrap:anywhere] hover:border-black/[0.18] hover:bg-[#efefec] sm:min-h-9 ${
                        showLoadDayAction ? 'flex-1 sm:flex-initial' : ''
                      } ${FOCUS_RING}`}
                    >
                      All days
                    </button>
                  </div>
                </div>
                {dayLookupFailed ? (
                  <p
                    role="alert"
                    className="mt-2 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs leading-relaxed text-red-900"
                  >
                    {displayedWorkouts.length > 0
                      ? `Could not load all workouts for ${selectedDayLabel}. Showing loaded period workouts.`
                      : `Could not load workouts for ${selectedDayLabel}. Try again or return to All days.`}
                  </p>
                ) : null}
                {displayedWorkouts.length > 0 &&
                (dayLookupLoading || (activeDay && !dayLookupHasMore)) ? (
                  <span role="status" aria-live="polite" className="sr-only">
                    {dayLookupLoading
                      ? `Loading workouts for ${selectedDayLabel}…`
                      : `Loaded ${formatWorkoutCount(displayedWorkouts.length)} for ${selectedDayLabel}.`}
                  </span>
                ) : null}
              </div>
            ) : null}

            {loading ? (
              <WorkoutsLoadingSkeleton />
            ) : failed ? (
              <div
                role="alert"
                className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800"
              >
                Could not load workouts. Retry or Reset the filters.
              </div>
            ) : selectedDay && displayedWorkouts.length === 0 ? (
              dayLookupFailed ? null : (
                <div
                  role="status"
                  aria-live={dayLookupLoading ? 'polite' : undefined}
                  className="rounded-2xl border border-dashed border-black/[0.1] bg-[#f6f6f4] px-4 py-5 text-sm leading-relaxed text-[#2c3330]"
                >
                  {dayLookupLoading
                    ? `Loading workouts for ${selectedDayLabel}…`
                    : selectedDayEmptyMessage}
                </div>
              )
            ) : displayedWorkouts.length === 0 ? (
              <div
                role="status"
                className="rounded-2xl border border-dashed border-black/[0.1] bg-[#f6f6f4] px-4 py-6 text-center text-sm text-[#5c6360]"
              >
                No workouts match this scope. Change filters or Reset.
              </div>
            ) : (
              <div
                role="region"
                aria-label="Recent workouts table"
                tabIndex={0}
                className={`w-full min-w-0 border-t border-black/[0.08] [container-type:inline-size] ${FOCUS_RING}`}
              >
                <table className="block w-full border-collapse text-sm">
                  <caption className="sr-only">Recent workouts</caption>
                  <thead className="sr-only">
                    <tr>
                      <th scope="col">Date</th>
                      <th scope="col">Workout</th>
                      <th scope="col">Source</th>
                      <th scope="col">Duration</th>
                      <th scope="col">Avg HR</th>
                      <th scope="col">Distance</th>
                      <th scope="col">Energy</th>
                    </tr>
                  </thead>
                  <tbody className="block divide-y divide-black/[0.07]">
                    {displayedWorkouts.map((workout) => (
                      <WorkoutRow key={workout.id} workout={workout} onSelect={onSelect} />
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {workoutsReady && pagerCursor ? (
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
              <button
                type="button"
                aria-disabled={pagerLoading}
                aria-busy={pagerLoading}
                className={`min-h-11 w-full max-w-full rounded-[10px] border border-[#0f5c52]/35 bg-white px-4 py-1.5 text-sm font-medium text-[#0f5c52] motion-safe:transition-colors [overflow-wrap:anywhere] hover:border-[#0f5c52]/60 hover:bg-[#eef5f3] aria-disabled:cursor-wait aria-disabled:border-black/[0.08] aria-disabled:bg-[#f6f6f4] aria-disabled:text-[#5c6360] sm:w-auto ${FOCUS_RING}`}
                onClick={(event) => {
                  if (pagerLoading) return
                  focusNextRow.current = event.detail === 0 ? displayedWorkouts.length : null
                  handlePagerLoadMore()
                }}
                onBlur={() => {
                  focusNextRow.current = null
                }}
              >
                {selectedDay ? 'Load more for this day' : 'Load more workouts'}
              </button>
              <span
                role="status"
                aria-label={selectedDay ? 'Selected day workout pages' : 'Workout pages'}
                className="text-xs tabular-nums text-[#606865]"
              >
                {pagerLoading
                  ? `Loading more workouts${pagerSuffix}…`
                  : pagerTotal !== null
                    ? `${formatNumber(displayedWorkouts.length)} of ${formatNumber(pagerTotal)} workouts loaded${pagerSuffix}`
                    : `${formatWorkoutCount(displayedWorkouts.length)} loaded${pagerSuffix}`}
              </span>
            </div>
          ) : null}

          {workoutsReady && pagerError ? (
            <p
              role="alert"
              className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800"
            >
              {pagerError}
            </p>
          ) : null}
        </div>
      </div>
    </div>
  )
}
