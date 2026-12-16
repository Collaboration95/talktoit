import { useEffect, useId, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent, MouseEvent, PointerEvent } from 'react'
import type { TrendResponse } from '@/api/dashboard'
import { ReadoutValue } from '@/charts/readout-value'
import { spokenReadoutValue } from '@/charts/trend-readout'
import {
  compactPeriodLabel,
  formatDateOnly,
  formatDateRange,
  formatStepTotal,
  formatStepTotalMagnitude,
  formatWeekday,
} from '@/lib/format'
import {
  isDraftKindSupportedForDays,
  isMeasuredStepCount,
  resolveDashboardWeekWindow,
  type DashboardWeekDraftKind,
} from '@/lib/dashboard-week'
import { isStepTrendIdentity, STEP_COUNTING_NOTE } from '@/lib/step-method'
import './dashboard-week.css'

export interface DashboardWeekDraftAction {
  kind: DashboardWeekDraftKind
  onClick: () => void
}

export interface DashboardWeekProps {
  steps: TrendResponse | null
  start?: string | undefined
  end?: string | undefined
  loading: boolean
  failed: boolean
  /** Prepare an editable Chat question for the shown step days. */
  draftAction?: DashboardWeekDraftAction | undefined
}

interface DaySlot {
  date: string
  weekday: string
  dayOfMonth: string
  value: number | null
}

interface PointerGesture {
  pointerId: number
  pointerType: string
  startX: number
  startY: number
  initialIndex: number | null
  scrubbing: boolean
  captured: boolean
  scrollAborted: boolean
}

const TOUCH_SCRUB_THRESHOLD_PX = 8
const MOUSE_SCRUB_THRESHOLD_PX = 4
const CLICK_SUPPRESSION_WINDOW_MS = 350

function formatCoverage(recorded: number, total: number): string {
  return `${recorded} of ${total} ${total === 1 ? 'day' : 'days'} recorded`
}

function dayAriaLabel(day: DaySlot): string {
  return `${formatDateOnly(day.date)}: ${
    day.value === null ? 'no reading' : spokenReadoutValue(formatStepTotal(day.value))
  }`
}

function isRtlElement(element: HTMLElement | null): boolean {
  if (!element) return false
  const computed = window.getComputedStyle(element).direction
  if (computed === 'rtl') return true
  if (computed === 'ltr') return false
  for (let node: HTMLElement | null = element; node; node = node.parentElement) {
    const inlineDir = node.style.direction.toLowerCase()
    if (inlineDir === 'rtl') return true
    if (inlineDir === 'ltr') return false
    const dirAttr = node.getAttribute('dir')?.toLowerCase()
    if (dirAttr === 'rtl') return true
    if (dirAttr === 'ltr') return false
  }
  return false
}

function releaseCaptureIfHeld(grid: HTMLDivElement, gesture: PointerGesture) {
  if (!gesture.captured) return
  gesture.captured = false
  try {
    if (
      typeof grid.releasePointerCapture === 'function' &&
      (typeof grid.hasPointerCapture !== 'function' || grid.hasPointerCapture(gesture.pointerId))
    ) {
      grid.releasePointerCapture(gesture.pointerId)
    }
  } catch {
    // Capture may already have been released by the browser.
  }
}

function WeekStepsBody({
  days,
  recordedCount,
  totalSteps,
  maxSteps,
  defaultSelectedDate,
  showStepNote,
  rangeDescriptionId,
  draftAction,
}: {
  days: DaySlot[]
  recordedCount: number
  totalSteps: number | null
  maxSteps: number
  defaultSelectedDate: string | null
  showStepNote: boolean
  rangeDescriptionId?: string | undefined
  draftAction?: DashboardWeekDraftAction | undefined
}) {
  const groupHintId = useId()
  const draftHintId = useId()
  const activeDraftAction =
    draftAction && isDraftKindSupportedForDays(draftAction.kind, days.length)
      ? draftAction
      : undefined
  const draftDescribedBy = rangeDescriptionId ? `${rangeDescriptionId} ${draftHintId}` : draftHintId
  const gridRef = useRef<HTMLDivElement | null>(null)
  const buttonRefs = useRef<(HTMLButtonElement | null)[]>([])
  const gestureRef = useRef<PointerGesture | null>(null)
  const windowCleanupRef = useRef<(() => void) | null>(null)
  const suppressClickUntilRef = useRef<number | null>(null)
  const [selectedDate, setSelectedDate] = useState<string | null>(defaultSelectedDate)
  const [isScrubbing, setIsScrubbing] = useState(false)

  const clearClickSuppression = () => {
    suppressClickUntilRef.current = null
  }

  const armClickSuppression = () => {
    suppressClickUntilRef.current = Date.now() + CLICK_SUPPRESSION_WINDOW_MS
  }

  const detachWindowListeners = () => {
    windowCleanupRef.current?.()
    windowCleanupRef.current = null
  }

  const clearActiveGesture = (grid: HTMLDivElement | null): PointerGesture | null => {
    detachWindowListeners()
    const gesture = gestureRef.current
    if (!gesture) return null
    gestureRef.current = null
    if (grid) releaseCaptureIfHeld(grid, gesture)
    if (gesture.scrubbing) setIsScrubbing(false)
    return gesture
  }

  const attachWindowListeners = () => {
    detachWindowListeners()
    const handleWindowPointerUp = (event: globalThis.PointerEvent) => {
      const active = gestureRef.current
      if (!active || active.pointerId !== event.pointerId) return
      const ended = clearActiveGesture(gridRef.current)
      if (ended && (ended.scrubbing || ended.scrollAborted)) {
        armClickSuppression()
      }
    }
    const handleWindowPointerCancel = (event: globalThis.PointerEvent) => {
      const active = gestureRef.current
      if (!active || active.pointerId !== event.pointerId) return
      clearActiveGesture(gridRef.current)
    }
    const handleWindowBlur = () => {
      clearActiveGesture(gridRef.current)
    }
    window.addEventListener('pointerup', handleWindowPointerUp)
    window.addEventListener('pointercancel', handleWindowPointerCancel)
    window.addEventListener('blur', handleWindowBlur)
    windowCleanupRef.current = () => {
      window.removeEventListener('pointerup', handleWindowPointerUp)
      window.removeEventListener('pointercancel', handleWindowPointerCancel)
      window.removeEventListener('blur', handleWindowBlur)
    }
  }

  useEffect(
    () => () => {
      windowCleanupRef.current?.()
      windowCleanupRef.current = null
      const active = gestureRef.current
      gestureRef.current = null
      if (active && gridRef.current) {
        releaseCaptureIfHeld(gridRef.current, active)
      }
      suppressClickUntilRef.current = null
    },
    [],
  )

  const { reservedDates, reservedValues } = useMemo(() => {
    const dates = new Set<string>()
    const values = new Set<string>()
    for (const day of days) {
      dates.add(formatDateOnly(day.date))
      values.add(day.value === null ? 'No reading' : formatStepTotal(day.value))
    }
    return {
      reservedDates: Array.from(dates),
      reservedValues: Array.from(values),
    }
  }, [days])

  const activeDay = days.find((day) => day.date === selectedDate) ?? days[0] ?? null
  const totalMagnitude = totalSteps === null ? '—' : formatStepTotalMagnitude(totalSteps)
  const totalAriaLabel =
    totalSteps === null
      ? 'Total steps unavailable'
      : spokenReadoutValue(formatStepTotal(totalSteps, true))
  const scaleLabel = useMemo(() => {
    if (maxSteps <= 0 || totalSteps === null) return null
    const maxLabel = formatStepTotalMagnitude(maxSteps)
    return maxLabel.startsWith('<') ? `Scale 0 to ${maxLabel}` : `Scale 0–${maxLabel}`
  }, [maxSteps, totalSteps])

  const dayIndexFromPointer = (
    grid: HTMLDivElement,
    clientX: number,
    target: EventTarget | null,
  ): number | null => {
    if (days.length === 0) return null
    const rect = grid.getBoundingClientRect()
    if (rect.width > 0 && Number.isFinite(clientX)) {
      const rawRatio = (clientX - rect.left) / rect.width
      const ratio = isRtlElement(grid) ? 1 - rawRatio : rawRatio
      return Math.max(0, Math.min(days.length - 1, Math.floor(ratio * days.length)))
    }
    if (target instanceof Element) {
      const button = target.closest<HTMLButtonElement>('[data-day-index]')
      const rawIndex = button?.getAttribute('data-day-index')
      const parsed = rawIndex === null || rawIndex === undefined ? Number.NaN : Number(rawIndex)
      if (Number.isInteger(parsed) && parsed >= 0 && parsed < days.length) {
        return parsed
      }
    }
    return null
  }

  const selectDayByIndex = (index: number | null, syncFocus = false) => {
    if (index === null) return
    const targetDay = days[index]
    if (!targetDay) return
    setSelectedDate((current) => (current === targetDay.date ? current : targetDay.date))
    if (syncFocus) {
      buttonRefs.current[index]?.focus({ preventScroll: true })
    }
  }

  const handleGridPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.isPrimary === false) return
    if (event.pointerType === 'mouse' && event.button !== 0) return
    clearClickSuppression()
    const grid = event.currentTarget
    clearActiveGesture(grid)
    const initialIndex = dayIndexFromPointer(grid, event.clientX, event.target)
    gestureRef.current = {
      pointerId: event.pointerId,
      pointerType: event.pointerType || 'mouse',
      startX: event.clientX,
      startY: event.clientY,
      initialIndex,
      scrubbing: false,
      captured: false,
      scrollAborted: false,
    }
    attachWindowListeners()
    if (event.pointerType === 'mouse' && initialIndex !== null) {
      selectDayByIndex(initialIndex)
    }
  }

  const handleGridPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const gesture = gestureRef.current
    if (!gesture || gesture.pointerId !== event.pointerId || gesture.scrollAborted) return
    const grid = event.currentTarget
    if (gesture.pointerType === 'mouse' && (event.buttons & 1) === 0) {
      clearActiveGesture(grid)
      return
    }

    if (!gesture.scrubbing) {
      const dx = Math.abs(event.clientX - gesture.startX)
      const dy = Math.abs(event.clientY - gesture.startY)
      const threshold =
        gesture.pointerType === 'mouse' ? MOUSE_SCRUB_THRESHOLD_PX : TOUCH_SCRUB_THRESHOLD_PX

      if (gesture.pointerType !== 'mouse' && dy >= threshold && dy >= dx) {
        gesture.scrollAborted = true
        return
      }
      if (dx < threshold) return
      if (gesture.pointerType !== 'mouse' && dx <= dy * 1.15) return

      gesture.scrubbing = true
      setIsScrubbing(true)
      if (typeof grid.setPointerCapture === 'function') {
        try {
          grid.setPointerCapture(event.pointerId)
          gesture.captured = true
        } catch {
          gesture.captured = false
        }
      }
    }

    const nextIndex = dayIndexFromPointer(grid, event.clientX, event.target)
    const focusInsideGrid = Boolean(grid.contains(document.activeElement))
    selectDayByIndex(nextIndex, focusInsideGrid)
  }

  const handleGridPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    const active = gestureRef.current
    if (!active || active.pointerId !== event.pointerId) return
    const grid = event.currentTarget
    const gesture = clearActiveGesture(grid)
    if (!gesture) return

    if (gesture.scrubbing) {
      const nextIndex = dayIndexFromPointer(grid, event.clientX, event.target)
      const focusInsideGrid = Boolean(grid.contains(document.activeElement))
      selectDayByIndex(nextIndex, focusInsideGrid)
      armClickSuppression()
      return
    }

    if (gesture.scrollAborted) {
      armClickSuppression()
      return
    }

    if (gesture.initialIndex !== null) {
      selectDayByIndex(gesture.initialIndex)
    }
  }

  const handleGridPointerCancel = (event: PointerEvent<HTMLDivElement>) => {
    const active = gestureRef.current
    if (!active || active.pointerId !== event.pointerId) return
    clearActiveGesture(event.currentTarget)
  }

  const handleGridLostPointerCapture = (event: PointerEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget) return
    const gesture = gestureRef.current
    if (!gesture || gesture.pointerId !== event.pointerId) return
    gesture.captured = false
    if (gesture.scrubbing) {
      clearActiveGesture(event.currentTarget)
      armClickSuppression()
    }
  }

  const handleGridClickCapture = (event: MouseEvent<HTMLDivElement>) => {
    const suppressUntil = suppressClickUntilRef.current
    if (suppressUntil === null) return
    suppressClickUntilRef.current = null
    if (Date.now() <= suppressUntil) {
      event.preventDefault()
      event.stopPropagation()
    }
  }

  const handleBarKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    clearClickSuppression()
    const isRtl = isRtlElement(gridRef.current)
    let nextIndex: number | null = null
    if (event.key === 'ArrowRight') {
      nextIndex = isRtl ? Math.max(0, index - 1) : Math.min(days.length - 1, index + 1)
    } else if (event.key === 'ArrowLeft') {
      nextIndex = isRtl ? Math.min(days.length - 1, index + 1) : Math.max(0, index - 1)
    } else if (event.key === 'Home') {
      nextIndex = 0
    } else if (event.key === 'End') {
      nextIndex = days.length - 1
    }

    if (nextIndex === null) return
    event.preventDefault()
    const nextDay = days[nextIndex]
    if (!nextDay) return
    setSelectedDate(nextDay.date)
    buttonRefs.current[nextIndex]?.focus()
  }

  return (
    <>
      <div className="tti-week-hero">
        <div className="tti-week-summary">
          <p className="tti-week-total" aria-label={totalAriaLabel}>
            <span className="tti-week-total-figure">{totalMagnitude}</span>
            {totalSteps !== null ? <span className="tti-week-total-unit">total</span> : null}
          </p>
          <p className="tti-week-coverage">{formatCoverage(recordedCount, days.length)}</p>
        </div>

        {activeDay ? (
          <div aria-label="Selected day steps" className="tti-week-selected">
            <p className="tti-week-selected-date tti-week-slot">
              <span>{formatDateOnly(activeDay.date)}</span>
              {reservedDates.map((label) => (
                <span
                  key={label}
                  aria-hidden="true"
                  className="tti-week-slot-sizer"
                  data-sizer-text={label}
                />
              ))}
            </p>
            <p
              className={`tti-week-selected-value tti-week-slot${
                activeDay.value === null ? ' tti-week-selected-value-missing' : ''
              }`}
            >
              <span>
                {activeDay.value === null ? (
                  'No reading'
                ) : (
                  <ReadoutValue value={formatStepTotal(activeDay.value)} />
                )}
              </span>
              {reservedValues.map((label) => (
                <span
                  key={label}
                  aria-hidden="true"
                  className="tti-week-slot-sizer"
                  data-sizer-text={label}
                />
              ))}
            </p>
          </div>
        ) : null}
      </div>

      <p id={groupHintId} className="sr-only">
        Use Left and Right arrow keys, Home, or End to inspect another day.
      </p>
      {scaleLabel ? (
        <p className="tti-week-scale" aria-hidden="true">
          {scaleLabel}
        </p>
      ) : null}
      <div
        ref={gridRef}
        role="group"
        aria-label="Daily steps in this window"
        aria-describedby={groupHintId}
        data-scrubbing={isScrubbing ? 'true' : undefined}
        onPointerDown={handleGridPointerDown}
        onPointerMove={handleGridPointerMove}
        onPointerUp={handleGridPointerUp}
        onPointerCancel={handleGridPointerCancel}
        onLostPointerCapture={handleGridLostPointerCapture}
        onClickCapture={handleGridClickCapture}
        className="tti-week-grid"
        style={{ gridTemplateColumns: `repeat(${days.length}, minmax(0, 1fr))` }}
      >
        {maxSteps > 0 ? (
          <span className="tti-week-guides" aria-hidden="true">
            <span className="tti-week-guide-top" />
            <span className="tti-week-guide-mid" />
          </span>
        ) : null}
        <span className="tti-week-baseline" aria-hidden="true" />
        {days.map((day, index) => {
          const selected = activeDay?.date === day.date
          const state = day.value === null ? 'missing' : day.value === 0 ? 'zero' : 'positive'
          const barPct =
            state === 'positive' && day.value !== null && maxSteps > 0
              ? Number(Math.min(100, (day.value / maxSteps) * 100).toFixed(2))
              : 0

          return (
            <button
              key={day.date}
              ref={(node) => {
                buttonRefs.current[index] = node
              }}
              type="button"
              tabIndex={selected ? 0 : -1}
              aria-pressed={selected}
              aria-label={dayAriaLabel(day)}
              data-state={state}
              data-day-index={index}
              onClick={() => setSelectedDate(day.date)}
              onKeyDown={(event) => handleBarKeyDown(event, index)}
              className="tti-week-day"
            >
              <span className="tti-week-plot" aria-hidden="true">
                {state === 'positive' ? (
                  <span
                    data-bar="steps"
                    className="tti-week-bar"
                    style={{ height: `${barPct}%` }}
                  />
                ) : state === 'zero' ? (
                  <span className="tti-week-zero">0</span>
                ) : (
                  <span className="tti-week-missing">—</span>
                )}
              </span>

              <span aria-hidden="true" className="tti-week-day-label">
                <span className="tti-week-weekday">
                  {day.weekday[0]}
                  <span className="tti-weekday-tail">{day.weekday.slice(1)}</span>
                </span>
                <span className="tti-week-day-num">{day.dayOfMonth}</span>
                <span className="tti-week-day-dot" />
              </span>
            </button>
          )
        })}
      </div>

      {showStepNote || activeDraftAction ? (
        <div className="tti-week-footer">
          {showStepNote ? <p className="tti-week-note">{STEP_COUNTING_NOTE}</p> : null}
          {activeDraftAction ? (
            <div className="tti-week-draft-wrap">
              <button
                type="button"
                aria-describedby={draftDescribedBy}
                onClick={activeDraftAction.onClick}
                className="tti-week-draft"
              >
                <span className="tti-week-draft-copy">
                  <span className="tti-week-draft-title">Draft in Chat</span>{' '}
                  <span className="tti-week-draft-desc">
                    {activeDraftAction.kind === 'comparison'
                      ? `Average steps per recorded day vs prior ${days.length} ${
                          days.length === 1 ? 'day' : 'days'
                        }`
                      : 'Average steps per day with usable readings'}
                  </span>
                </span>
                <svg
                  aria-hidden="true"
                  focusable="false"
                  viewBox="0 0 16 16"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.75"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  className="tti-week-draft-arrow"
                >
                  <path d="M3.25 8h9.5M8.75 4l4 4-4 4" />
                </svg>
              </button>
              <span id={draftHintId} className="sr-only">
                Opens Chat with an editable question. Nothing is sent until you select Ask.
              </span>
            </div>
          ) : null}
        </div>
      ) : null}
    </>
  )
}

export function DashboardWeek({
  steps,
  start,
  end,
  loading,
  failed,
  draftAction,
}: DashboardWeekProps) {
  const headingId = useId()
  const rangeId = useId()

  const windowRange = useMemo(() => resolveDashboardWeekWindow(start, end), [start, end])

  const { days, recordedCount, totalSteps, maxSteps, defaultSelectedDate } = useMemo(() => {
    if (!windowRange) {
      return {
        days: [] as DaySlot[],
        recordedCount: 0,
        totalSteps: 0,
        maxSteps: 0,
        defaultSelectedDate: null as string | null,
      }
    }

    const windowDates = new Set(windowRange.dates)
    const byDate = new Map<string, number>()
    if (steps) {
      for (const point of steps.series) {
        if (!windowDates.has(point.bucket)) continue
        if (!isMeasuredStepCount(point.value)) continue
        byDate.set(point.bucket, point.value)
      }
    }

    const slots: DaySlot[] = windowRange.dates.map((date) => ({
      date,
      weekday: formatWeekday(date),
      dayOfMonth: String(Number(date.slice(8, 10))),
      value: byDate.get(date) ?? null,
    }))

    let count = 0
    let sum = 0
    let peak = 0
    let latestRecorded: string | null = null

    for (const slot of slots) {
      if (slot.value === null) continue
      count += 1
      sum += slot.value
      if (slot.value > peak) peak = slot.value
      latestRecorded = slot.date
    }

    return {
      days: slots,
      recordedCount: count,
      totalSteps: Number.isFinite(sum) ? sum : null,
      maxSteps: peak,
      defaultSelectedDate: latestRecorded,
    }
  }, [windowRange, steps])

  const rangeText = windowRange
    ? compactPeriodLabel(formatDateRange(windowRange.start, windowRange.end))
    : null
  const isRangeClipped = Boolean(windowRange && start && start < windowRange.start)
  const hasEnd = end !== undefined && end !== ''

  return (
    <section
      aria-labelledby={headingId}
      aria-busy={loading || undefined}
      className="tti-dashboard-week"
    >
      <div className="tti-week-header">
        <h2 id={headingId} className="tti-week-title">
          Steps
        </h2>
        {rangeText ? (
          isRangeClipped ? (
            <div className="tti-week-range-row">
              <p id={rangeId} className="tti-week-range">
                {rangeText}
              </p>
              <span aria-hidden="true" className="tti-week-range-sep">
                ·
              </span>
              <p className="tti-week-range-cap">Last 7 days in range</p>
            </div>
          ) : (
            <p id={rangeId} className="tti-week-range">
              {rangeText}
            </p>
          )
        ) : null}
      </div>

      {loading ? (
        <div role="status" className="tti-week-state tti-week-state-spaced">
          <div>
            <div className="tti-week-skeleton-total" aria-hidden="true" />
            <span className="tti-week-skeleton-status">Loading weekly steps…</span>
          </div>
          <div className="tti-week-skeleton-plot" aria-hidden="true" />
        </div>
      ) : failed ? (
        <div role="alert" className="tti-week-state">
          <p className="tti-week-state-alert">Weekly steps are unavailable right now.</p>
          <p className="tti-week-state-copy">
            Retry unavailable panels or choose another period to refresh.
          </p>
        </div>
      ) : !windowRange ? (
        <div role="status" className="tti-week-state">
          <p className="tti-week-state-figure">—</p>
          <p className="tti-week-state-copy">
            {hasEnd
              ? 'Choose a valid period to view recent daily steps.'
              : 'Date coverage is not available right now. Choose a period or retry to view recent daily steps.'}
          </p>
        </div>
      ) : recordedCount === 0 ? (
        <div role="status" className="tti-week-state tti-week-state-spaced">
          <div>
            <p className="tti-week-state-figure">—</p>
            <p className="tti-week-coverage">
              {`0 of ${days.length} ${days.length === 1 ? 'day' : 'days'} with values`}
            </p>
          </div>
          <p className="tti-week-empty-note">No step readings to show for this period.</p>
        </div>
      ) : (
        <WeekStepsBody
          key={`${windowRange.start}:${windowRange.end}:${defaultSelectedDate ?? ''}`}
          days={days}
          recordedCount={recordedCount}
          totalSteps={totalSteps}
          maxSteps={maxSteps}
          defaultSelectedDate={defaultSelectedDate}
          showStepNote={
            steps !== null && isStepTrendIdentity(steps.metric_label, steps.metric_unit)
          }
          rangeDescriptionId={rangeText ? rangeId : undefined}
          draftAction={draftAction}
        />
      )}
    </section>
  )
}
