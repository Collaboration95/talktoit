import { useState } from 'react'
import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { WorkoutSummary } from '@/api/dashboard'
import { ActivityCalendar } from '@/components/activity-calendar'
import type { ActivityCalendarProps } from '@/components/activity-calendar'
import {
  buildMonthWeeks,
  daysInMonth,
  shiftMonth,
  weekdayMon0,
  workoutDay,
} from '@/components/activity-calendar-dates'
import { formatDateOnly } from '@/lib/format'

function makeWorkout(
  id: number,
  date: string,
  activityType = 'HKWorkoutActivityTypeRunning',
): WorkoutSummary {
  return {
    id,
    activity_type: activityType,
    date,
    duration_minutes: 42,
    avg_heart_rate: 152,
    distance_meters: 8200,
    energy_burned_kj: 2100,
    source_name: 'Apple Watch',
    fingerprint: `fp-${id}`,
  }
}

function renderCalendar(overrides: Partial<ActivityCalendarProps> = {}) {
  const onSelectDay = overrides.onSelectDay ?? vi.fn()
  const props: ActivityCalendarProps = {
    workouts: [],
    range: { start: '2026-06-01', end: '2026-06-30' },
    coverage: { start: '2026-05-01', end: '2026-06-30' },
    observedDays: new Set<string>(),
    hasMore: false,
    selectedDay: null,
    ...overrides,
    onSelectDay,
  }
  const result = render(<ActivityCalendar {...props} />)
  return { ...result, onSelectDay, props }
}

function ControlledCalendar(
  initial: Omit<ActivityCalendarProps, 'selectedDay' | 'onSelectDay'> & {
    initialSelectedDay?: string | null
    onSelectSpy?: (day: string | null) => void
  },
) {
  const [selectedDay, setSelectedDay] = useState<string | null>(initial.initialSelectedDay ?? null)
  return (
    <ActivityCalendar
      workouts={initial.workouts}
      range={initial.range}
      coverage={initial.coverage}
      observedDays={initial.observedDays}
      {...(initial.observationsStatus ? { observationsStatus: initial.observationsStatus } : {})}
      hasMore={initial.hasMore}
      selectedDay={selectedDay}
      onSelectDay={(day) => {
        initial.onSelectSpy?.(day)
        setSelectedDay(day)
      }}
    />
  )
}

function getDayButton(container: HTMLElement, isoDay: string): HTMLButtonElement {
  const button = container.querySelector<HTMLButtonElement>(`button[data-day="${isoDay}"]`)
  if (!button) {
    throw new Error(`Day button not found for ${isoDay}`)
  }
  return button
}

describe('workoutDay and UTC calendar date helpers', () => {
  it('groups +08:00, Z, arbitrary offsets, date-only, and leap/year boundaries in Singapore time', () => {
    expect(workoutDay('2026-06-05T07:00:00+08:00')).toBe('2026-06-05')
    expect(workoutDay('2026-06-05T00:00:00+08:00')).toBe('2026-06-05')
    expect(workoutDay('2026-06-05T23:59:59+08:00')).toBe('2026-06-05')
    expect(workoutDay('2026-06-04T16:00:00Z')).toBe('2026-06-05')
    expect(workoutDay('2026-06-04T15:59:59Z')).toBe('2026-06-04')
    expect(workoutDay('2026-06-04T23:30:00-05:00')).toBe('2026-06-05')
    expect(workoutDay('2026-06-05T00:30:00+09:00')).toBe('2026-06-04')
    expect(workoutDay('2026-06-05T00:15:00+0800')).toBe('2026-06-05')
    expect(workoutDay('2026-06-05')).toBe('2026-06-05')
    expect(workoutDay('2026-06-05T06:30:00')).toBe('2026-06-05')
    expect(workoutDay('2024-02-28T16:30:00Z')).toBe('2024-02-29')
    expect(workoutDay('2025-12-31T16:00:00Z')).toBe('2026-01-01')
    expect(workoutDay('')).toBe('')
    expect(workoutDay('2026-02-30')).toBe('')
    expect(workoutDay('2026-02-30T00:00:00+08:00')).toBe('')
    expect(workoutDay('03/01/2026')).toBe('')
    expect(workoutDay('2026-06-05T24:00:00+08:00')).toBe('')
    expect(workoutDay('2026-06-05T07:99:00')).toBe('')
    expect(workoutDay('2026-06-05 00:30:00+0900')).toBe('2026-06-04')
    expect(workoutDay('not-a-date')).toBe('')
  })

  it('computes leap years, month lengths, month shifts, and Mon-Sun weekday alignment in UTC', () => {
    expect(daysInMonth(2024, 2)).toBe(29)
    expect(daysInMonth(2025, 2)).toBe(28)
    expect(daysInMonth(2000, 2)).toBe(29)
    expect(daysInMonth(1900, 2)).toBe(28)
    expect(shiftMonth('2025-12', 1)).toBe('2026-01')
    expect(shiftMonth('2026-01', -1)).toBe('2025-12')
    expect(shiftMonth('2024-03', -1)).toBe('2024-02')

    // 2026-06-01 is Monday (0); 2024-02-29 is Thursday (3)
    expect(weekdayMon0('2026-06-01')).toBe(0)
    expect(weekdayMon0('2024-02-29')).toBe(3)

    const feb2024Weeks = buildMonthWeeks('2024-02')
    const feb2024Days = feb2024Weeks.flat().filter((day): day is string => day !== null)
    expect(feb2024Days).toHaveLength(29)
    expect(feb2024Days[0]).toBe('2024-02-01')
    expect(feb2024Days[feb2024Days.length - 1]).toBe('2024-02-29')
    // 2024-02-01 is Thursday -> 3 leading nulls (Mon, Tue, Wed)
    expect(feb2024Weeks[0]?.slice(0, 4)).toEqual([null, null, null, '2024-02-01'])
  })
})

describe('ActivityCalendar DOM contract and accessible names', () => {
  it('renders no section, h2, or tbody and keeps workout types and raw ISO dates out of accessible names', () => {
    const { container } = renderCalendar({
      workouts: [
        makeWorkout(1, '2026-06-05T07:00:00+08:00', 'Running'),
        makeWorkout(2, '2026-06-05T18:00:00+08:00', 'Cycling'),
        makeWorkout(3, '2026-06-08T08:00:00+08:00', 'TraditionalStrengthTraining'),
      ],
      observedDays: new Set(['2026-06-05', '2026-06-06', '2026-06-08']),
    })

    expect(container.querySelector('section')).toBeNull()
    expect(container.querySelector('h2')).toBeNull()
    expect(container.querySelector('tbody')).toBeNull()
    expect(container.querySelector('table')).toBeNull()
    expect(screen.getByRole('grid')).toHaveAccessibleDescription(
      /arrow keys.*Page Up or Page Down.*Enter or Space.*Escape/i,
    )

    const columnHeaders = screen.getAllByRole('columnheader')
    expect(columnHeaders.map((el) => el.textContent)).toEqual([
      'Mon',
      'Tue',
      'Wed',
      'Thu',
      'Fri',
      'Sat',
      'Sun',
    ])
    for (const [index, fullName] of [
      'Monday',
      'Tuesday',
      'Wednesday',
      'Thursday',
      'Friday',
      'Saturday',
      'Sunday',
    ].entries()) {
      expect(columnHeaders[index]).toHaveAccessibleName(fullName)
    }

    const dayButtons = Array.from(container.querySelectorAll<HTMLButtonElement>('button[data-day]'))
    expect(dayButtons).toHaveLength(30)
    for (const button of dayButtons) {
      const label = button.getAttribute('aria-label') ?? ''
      expect(label).not.toMatch(/running|cycling|strength|hkworkout/i)
      expect(label).not.toMatch(/\d{4}-\d{2}-\d{2}/)
      expect(label).not.toMatch(/\brest\b|zero exercise/i)
    }

    expect(container.textContent).not.toMatch(/\d{4}-\d{2}-\d{2}/)

    expect(getDayButton(container, '2026-06-05')).toHaveAccessibleName(
      `${formatDateOnly('2026-06-05')}, 2 workouts`,
    )
    expect(getDayButton(container, '2026-06-08')).toHaveAccessibleName(
      `${formatDateOnly('2026-06-08')}, 1 workout`,
    )
  })
})

describe('ActivityCalendar default month, paging bounds, and remount', () => {
  it('defaults to the latest in-range loaded workout month and falls back to range end when empty', () => {
    const { rerender } = renderCalendar({
      workouts: [
        makeWorkout(1, '2026-05-22T07:00:00+08:00'),
        makeWorkout(2, '2026-07-04T07:00:00+08:00'), // outside range end
      ],
      range: { start: '2026-05-01', end: '2026-06-30' },
      coverage: { start: '2026-05-01', end: '2026-06-30' },
    })

    expect(screen.getByRole('heading', { level: 3 })).toHaveTextContent('May 2026')

    rerender(
      <ActivityCalendar
        workouts={[]}
        range={{ start: '2025-11-01', end: '2025-12-31' }}
        coverage={{ start: '2025-11-01', end: '2025-12-31' }}
        observedDays={new Set()}
        hasMore={false}
        selectedDay={null}
        onSelectDay={vi.fn()}
      />,
    )
    expect(screen.getByRole('heading', { level: 3 })).toHaveTextContent('December 2025')
  })

  it('re-opens the selectedDay month on remount even when latest workout is in a newer month', () => {
    const props: ActivityCalendarProps = {
      workouts: [
        makeWorkout(1, '2026-05-14T07:00:00+08:00'),
        makeWorkout(2, '2026-06-20T07:00:00+08:00'),
      ],
      range: { start: '2026-05-01', end: '2026-06-30' },
      coverage: { start: '2026-05-01', end: '2026-06-30' },
      observedDays: new Set(['2026-05-14', '2026-06-20']),
      hasMore: false,
      selectedDay: '2026-05-14',
      onSelectDay: vi.fn(),
    }

    const first = render(<ActivityCalendar {...props} />)
    expect(screen.getByRole('heading', { level: 3 })).toHaveTextContent('May 2026')
    expect(getDayButton(first.container, '2026-05-14')).toHaveAttribute('aria-pressed', 'true')
    first.unmount()

    const second = render(<ActivityCalendar {...props} />)
    expect(screen.getByRole('heading', { level: 3 })).toHaveTextContent('May 2026')
    expect(getDayButton(second.container, '2026-05-14')).toHaveAttribute('aria-pressed', 'true')
  })

  it('bounds explicit month paging to range without expanding multi-year ranges and clears selection when browsing away', async () => {
    const user = userEvent.setup()
    const onSelectDay = vi.fn()
    const { container } = renderCalendar({
      workouts: [makeWorkout(1, '2026-01-10T07:00:00+08:00')],
      range: { start: '2025-12-10', end: '2026-01-20' },
      coverage: { start: '2020-01-01', end: '2026-01-20' },
      selectedDay: '2026-01-10',
      onSelectDay,
    })

    expect(screen.getByRole('heading', { level: 3 })).toHaveTextContent('January 2026')
    const prevBtn = screen.getByRole('button', { name: 'Previous month' })
    const nextBtn = screen.getByRole('button', { name: 'Next month' })
    expect(prevBtn).toBeEnabled()
    expect(nextBtn).toBeDisabled()

    // Only one month is rendered at a time
    expect(container.querySelectorAll('button[data-day]')).toHaveLength(31)

    await user.click(prevBtn)
    expect(screen.getByRole('heading', { level: 3 })).toHaveTextContent('December 2025')
    expect(onSelectDay).toHaveBeenCalledWith(null)
    expect(prevBtn).toBeDisabled()
    expect(nextBtn).toBeEnabled()
  })

  it('never expands all years even across a multi-year range', () => {
    const { container } = renderCalendar({
      workouts: [],
      range: { start: '2021-01-01', end: '2026-12-31' },
      coverage: { start: '2021-01-01', end: '2026-12-31' },
    })

    expect(screen.getByRole('heading', { level: 3 })).toHaveTextContent('December 2026')
    expect(container.querySelectorAll('button[data-day]')).toHaveLength(31)
    expect(screen.getByRole('button', { name: 'Previous month' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Next month' })).toBeDisabled()
  })

  it('prevents paging or PageUp into blank uncovered months when range extends before imported coverage', async () => {
    const user = userEvent.setup()
    const { container } = renderCalendar({
      workouts: [makeWorkout(1, '2026-06-05T07:00:00+08:00')],
      range: { start: '2026-05-12', end: '2026-06-10' },
      coverage: { start: '2026-06-01', end: '2026-06-10' },
      observedDays: new Set([
        '2026-06-01',
        '2026-06-02',
        '2026-06-03',
        '2026-06-04',
        '2026-06-05',
        '2026-06-06',
        '2026-06-07',
        '2026-06-08',
        '2026-06-09',
        '2026-06-10',
      ]),
    })

    expect(screen.getByRole('heading', { level: 3 })).toHaveTextContent('June 2026')
    expect(screen.getByRole('button', { name: 'Previous month' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Next month' })).toBeDisabled()

    const june5 = getDayButton(container, '2026-06-05')
    act(() => {
      june5.focus()
    })
    await user.keyboard('{PageUp}')
    expect(screen.getByRole('heading', { level: 3 })).toHaveTextContent('June 2026')
    expect(june5).toHaveFocus()
  })

  it('jumps directly to months with a real workout outside coverage across blank years without iterating', async () => {
    const user = userEvent.setup()
    const { container } = renderCalendar({
      workouts: [
        makeWorkout(1, '2024-03-15T07:00:00+08:00'),
        makeWorkout(2, '2026-06-05T07:00:00+08:00'),
      ],
      range: { start: '2024-01-01', end: '2026-06-10' },
      coverage: { start: '2026-06-01', end: '2026-06-10' },
      observedDays: new Set(['2026-06-05']),
    })

    expect(screen.getByRole('heading', { level: 3 })).toHaveTextContent('June 2026')
    const prevBtn = screen.getByRole('button', { name: 'Previous month' })
    const nextBtn = screen.getByRole('button', { name: 'Next month' })
    expect(prevBtn).toBeEnabled()
    expect(nextBtn).toBeDisabled()

    // PageUp jumps directly from June 2026 to March 2024 and focuses the workout day
    act(() => {
      getDayButton(container, '2026-06-05').focus()
    })
    await user.keyboard('{PageUp}')
    expect(screen.getByRole('heading', { level: 3 })).toHaveTextContent('March 2024')
    expect(getDayButton(container, '2024-03-15')).toHaveFocus()
    expect(prevBtn).toBeDisabled()
    expect(nextBtn).toBeEnabled()

    // PageDown returns directly to June 2026 on its nearest enabled day
    await user.keyboard('{PageDown}')
    expect(screen.getByRole('heading', { level: 3 })).toHaveTextContent('June 2026')
    expect(getDayButton(container, '2026-06-10')).toHaveFocus()
  })

  it('shows an unavailable status with no blank-year navigation when range and coverage have zero overlap', () => {
    const { container } = renderCalendar({
      workouts: [],
      range: { start: '2024-01-01', end: '2025-12-31' },
      coverage: { start: '2026-06-01', end: '2026-06-10' },
    })

    const status = screen.getByRole('status')
    expect(status).toHaveTextContent(/No imported data in this period\./i)
    expect(status).toHaveTextContent(
      `${formatDateOnly('2026-06-01')} to ${formatDateOnly('2026-06-10')}`,
    )
    expect(container.textContent).not.toMatch(/\d{4}-\d{2}-\d{2}/)
    expect(screen.queryByRole('grid')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Previous month' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Next month' })).toBeNull()
  })

  it('preserves manual month navigation with controlled selection even after loaded workouts change', async () => {
    const user = userEvent.setup()
    const onSelectDay = vi.fn()
    const initialWorkouts = [makeWorkout(1, '2026-06-10T07:00:00+08:00')]
    const range = { start: '2026-05-01', end: '2026-06-30' }
    const coverage = { start: '2026-05-01', end: '2026-06-30' }

    const { rerender } = renderCalendar({
      workouts: initialWorkouts,
      range,
      coverage,
      selectedDay: '2026-06-10',
      onSelectDay,
    })

    expect(screen.getByRole('heading', { level: 3 })).toHaveTextContent('June 2026')
    await user.click(screen.getByRole('button', { name: 'Previous month' }))
    expect(screen.getByRole('heading', { level: 3 })).toHaveTextContent('May 2026')

    // Loaded workouts update while parent still holds the same controlled selectedDay prop
    rerender(
      <ActivityCalendar
        workouts={[...initialWorkouts, makeWorkout(2, '2026-05-14T07:00:00+08:00')]}
        range={range}
        coverage={coverage}
        observedDays={new Set()}
        hasMore={false}
        selectedDay="2026-06-10"
        onSelectDay={onSelectDay}
      />,
    )
    expect(screen.getByRole('heading', { level: 3 })).toHaveTextContent('May 2026')

    // Also stays in May after parent clears selectedDay and workouts update again
    rerender(
      <ActivityCalendar
        workouts={[
          ...initialWorkouts,
          makeWorkout(2, '2026-05-14T07:00:00+08:00'),
          makeWorkout(3, '2026-06-22T07:00:00+08:00'),
        ]}
        range={range}
        coverage={coverage}
        observedDays={new Set()}
        hasMore={false}
        selectedDay={null}
        onSelectDay={onSelectDay}
      />,
    )
    expect(screen.getByRole('heading', { level: 3 })).toHaveTextContent('May 2026')
  })
})

describe('ActivityCalendar day states, observed vs unavailable, and pagination truthfulness', () => {
  it('distinguishes outside period, outside coverage, observed no-match, no observations, and multiple workouts', () => {
    const { container } = renderCalendar({
      workouts: [
        makeWorkout(1, '2026-06-15T07:00:00+08:00', 'Running'),
        makeWorkout(2, '2026-06-15T12:00:00+08:00', 'Walking'),
        makeWorkout(3, '2026-06-15T15:30:00Z', 'Cycling'), // 23:30+08:00 same Singapore day
      ],
      range: { start: '2026-06-05', end: '2026-06-25' },
      coverage: { start: '2026-06-10', end: '2026-06-20' },
      observedDays: new Set(['2026-06-15', '2026-06-16']),
    })

    const outsidePeriod = getDayButton(container, '2026-06-03')
    expect(outsidePeriod).toBeDisabled()
    expect(outsidePeriod).toHaveAttribute('data-day-state', 'outside-period')
    expect(outsidePeriod).toHaveAccessibleName(
      `${formatDateOnly('2026-06-03')}, outside selected period`,
    )

    const outsideCoverage = getDayButton(container, '2026-06-07')
    expect(outsideCoverage).toBeDisabled()
    expect(outsideCoverage).toHaveAttribute('data-day-state', 'outside-coverage')
    expect(outsideCoverage).toHaveAccessibleName(
      `${formatDateOnly('2026-06-07')}, outside imported coverage`,
    )

    const noObservations = getDayButton(container, '2026-06-12')
    expect(noObservations).toBeEnabled()
    expect(noObservations).toHaveAttribute('data-day-state', 'no-observations')
    expect(noObservations).toHaveAccessibleName(
      `${formatDateOnly('2026-06-12')}, no daily readings shown`,
    )

    const observedNoWorkout = getDayButton(container, '2026-06-16')
    expect(observedNoWorkout).toBeEnabled()
    expect(observedNoWorkout).toHaveAttribute('data-day-state', 'observed-no-workout')
    expect(observedNoWorkout).toHaveAccessibleName(
      `${formatDateOnly('2026-06-16')}, readings only, no matching workouts`,
    )

    const multiWorkout = getDayButton(container, '2026-06-15')
    expect(multiWorkout).toBeEnabled()
    expect(multiWorkout).toHaveAttribute('data-day-state', 'workout')
    expect(multiWorkout).toHaveAccessibleName(`${formatDateOnly('2026-06-15')}, 3 workouts`)
    expect(multiWorkout.textContent).toContain('3×')

    const legend = screen.getByLabelText('Calendar legend')
    expect(within(legend).getByText('Workout')).toBeInTheDocument()
    expect(within(legend).getByText('Readings only')).toBeInTheDocument()
    expect(within(legend).getByText('No readings')).toBeInTheDocument()
    expect(within(legend).getByText('Outside import')).toBeInTheDocument()
    expect(within(legend).getByText('Outside period')).toBeInTheDocument()
    expect(within(legend).queryByText('Not loaded')).toBeNull()
    expect(within(legend).queryByText('Coverage unknown')).toBeNull()
    expect(screen.queryByText(/Observed, no match/i)).toBeNull()
    expect(screen.getByText(/daily steps, sleep, or rings/i)).toBeInTheDocument()
  })

  it('shows only relevant legend statuses for the displayed month', () => {
    renderCalendar({
      workouts: [makeWorkout(1, '2026-06-05T07:00:00+08:00')],
      range: { start: '2026-06-01', end: '2026-06-10' },
      coverage: { start: '2026-06-01', end: '2026-06-10' },
      observedDays: new Set([
        '2026-06-01',
        '2026-06-02',
        '2026-06-03',
        '2026-06-04',
        '2026-06-05',
        '2026-06-06',
        '2026-06-07',
        '2026-06-08',
        '2026-06-09',
        '2026-06-10',
      ]),
    })

    const legend = screen.getByLabelText('Calendar legend')
    expect(within(legend).getByText('Workout')).toBeInTheDocument()
    expect(within(legend).getByText('Readings only')).toBeInTheDocument()
    expect(within(legend).getByText('Outside period')).toBeInTheDocument()
    expect(within(legend).queryByText('No readings')).toBeNull()
    expect(within(legend).queryByText('Outside import')).toBeNull()
    expect(within(legend).queryByText('Not loaded')).toBeNull()
    expect(within(legend).queryByText('Coverage unknown')).toBeNull()
  })

  it('never classifies covered days as no-observations when observationsStatus is loading or unavailable', () => {
    const baseProps: Omit<ActivityCalendarProps, 'observationsStatus' | 'onSelectDay'> = {
      workouts: [makeWorkout(1, '2026-06-05T07:00:00+08:00')],
      range: { start: '2026-06-01', end: '2026-06-10' },
      coverage: { start: '2026-06-01', end: '2026-06-10' },
      observedDays: new Set(['2026-06-06']),
      hasMore: false,
      selectedDay: null,
    }

    const { container, rerender } = renderCalendar({
      ...baseProps,
      observationsStatus: 'loading',
    })

    expect(getDayButton(container, '2026-06-05')).toHaveAccessibleName(
      `${formatDateOnly('2026-06-05')}, 1 workout`,
    )
    expect(getDayButton(container, '2026-06-06')).toHaveAttribute(
      'data-day-state',
      'observed-no-workout',
    )
    const loadingDay = getDayButton(container, '2026-06-07')
    expect(loadingDay).toBeEnabled()
    expect(loadingDay).toHaveAttribute('data-day-state', 'unknown-observations')
    expect(loadingDay).toHaveAccessibleName(
      `${formatDateOnly('2026-06-07')}, daily readings loading, no matching workouts`,
    )
    expect(container.querySelector('[data-day-state="no-observations"]')).toBeNull()
    expect(
      within(screen.getByLabelText('Calendar legend')).getByText('Readings loading'),
    ).toBeInTheDocument()
    expect(within(screen.getByLabelText('Calendar legend')).queryByText('No readings')).toBeNull()

    rerender(
      <ActivityCalendar {...baseProps} observationsStatus="unavailable" onSelectDay={vi.fn()} />,
    )

    const unavailableDay = getDayButton(container, '2026-06-07')
    expect(unavailableDay).toBeEnabled()
    expect(unavailableDay).toHaveAttribute('data-day-state', 'unknown-observations')
    expect(unavailableDay).toHaveAccessibleName(
      `${formatDateOnly('2026-06-07')}, daily readings unavailable, no matching workouts`,
    )
    expect(container.querySelector('[data-day-state="no-observations"]')).toBeNull()
    expect(
      within(screen.getByLabelText('Calendar legend')).getByText('Readings unavailable'),
    ).toBeInTheDocument()
    expect(within(screen.getByLabelText('Calendar legend')).queryByText('No readings')).toBeNull()
  })

  it('handles unknown coverage without inferring observations or disabling in-range days', () => {
    const { container } = renderCalendar({
      workouts: [],
      range: { start: '2026-06-01', end: '2026-06-30' },
      coverage: null,
      observedDays: new Set(['2026-06-10']),
    })

    const observed = getDayButton(container, '2026-06-10')
    expect(observed).toBeEnabled()
    expect(observed).toHaveAttribute('data-day-state', 'observed-no-workout')

    const unknown = getDayButton(container, '2026-06-11')
    expect(unknown).toBeEnabled()
    expect(unknown).toHaveAttribute('data-day-state', 'unknown-coverage')
    expect(unknown).toHaveAccessibleName(`${formatDateOnly('2026-06-11')}, import coverage unknown`)

    expect(screen.getByText('Coverage unknown')).toBeInTheDocument()
  })

  it('marks the oldest loaded day as partial and earlier days as unloaded when hasMore is true', () => {
    const { container, rerender } = renderCalendar({
      workouts: [
        makeWorkout(1, '2026-06-20T07:00:00+08:00'),
        makeWorkout(2, '2026-06-12T18:00:00+08:00'),
        makeWorkout(3, '2026-06-12T07:00:00+08:00'),
      ],
      range: { start: '2026-06-01', end: '2026-06-30' },
      coverage: { start: '2026-06-01', end: '2026-06-30' },
      observedDays: new Set(['2026-06-11', '2026-06-12', '2026-06-18', '2026-06-20']),
      hasMore: true,
    })

    // Days after boundary are complete
    expect(getDayButton(container, '2026-06-20')).toHaveAttribute('data-day-state', 'workout')
    expect(getDayButton(container, '2026-06-20')).toHaveAccessibleName(
      `${formatDateOnly('2026-06-20')}, 1 workout`,
    )
    expect(getDayButton(container, '2026-06-18')).toHaveAttribute(
      'data-day-state',
      'observed-no-workout',
    )

    // Boundary day may be split by newest-first pagination
    const boundary = getDayButton(container, '2026-06-12')
    expect(boundary).toHaveAttribute('data-day-state', 'workout-partial')
    expect(boundary.textContent).toContain('2+')
    expect(boundary).toHaveAccessibleName(
      `${formatDateOnly('2026-06-12')}, 2 loaded workouts, more workouts may not be loaded yet`,
    )

    // Earlier days are unloaded even when daily observations exist
    const earlierObserved = getDayButton(container, '2026-06-11')
    expect(earlierObserved).toHaveAttribute('data-day-state', 'unloaded')
    expect(earlierObserved).toHaveAccessibleName(
      `${formatDateOnly('2026-06-11')}, earlier workouts not loaded yet, daily readings recorded`,
    )

    const earlierUnobserved = getDayButton(container, '2026-06-10')
    expect(earlierUnobserved).toHaveAttribute('data-day-state', 'unloaded')
    expect(earlierUnobserved).toHaveAccessibleName(
      `${formatDateOnly('2026-06-10')}, earlier workouts not loaded yet`,
    )

    expect(
      screen.getByText(/Showing loaded workouts only\. Select a date to check for more\./i),
    ).toBeInTheDocument()

    // Once all pages finish loading (hasMore: false), boundary and earlier days settle cleanly
    rerender(
      <ActivityCalendar
        workouts={[
          makeWorkout(1, '2026-06-20T07:00:00+08:00'),
          makeWorkout(2, '2026-06-12T18:00:00+08:00'),
          makeWorkout(3, '2026-06-12T07:00:00+08:00'),
        ]}
        range={{ start: '2026-06-01', end: '2026-06-30' }}
        coverage={{ start: '2026-06-01', end: '2026-06-30' }}
        observedDays={new Set(['2026-06-11', '2026-06-12', '2026-06-18', '2026-06-20'])}
        hasMore={false}
        selectedDay={null}
        onSelectDay={vi.fn()}
      />,
    )

    expect(getDayButton(container, '2026-06-12')).toHaveAttribute('data-day-state', 'workout')
    expect(getDayButton(container, '2026-06-11')).toHaveAttribute(
      'data-day-state',
      'observed-no-workout',
    )
    expect(getDayButton(container, '2026-06-10')).toHaveAttribute(
      'data-day-state',
      'no-observations',
    )
  })

  it('applies a selected day override only to its own cell and restores on clear', () => {
    const baseProps = {
      workouts: [
        makeWorkout(1, '2026-06-20T07:00:00+08:00'),
        makeWorkout(2, '2026-06-12T07:00:00+08:00'),
      ],
      range: { start: '2026-06-01', end: '2026-06-30' },
      coverage: { start: '2026-06-01', end: '2026-06-30' },
      observedDays: new Set(['2026-06-10', '2026-06-11', '2026-06-12', '2026-06-20']),
      hasMore: true,
    }
    const { container, rerender } = renderCalendar({
      ...baseProps,
      selectedDay: '2026-06-11',
      loadedDay: { day: '2026-06-11', workoutCount: 2, hasMore: false },
    })

    const loadedCell = getDayButton(container, '2026-06-11')
    expect(loadedCell).toHaveAttribute('data-day-state', 'workout')
    expect(loadedCell).toHaveAccessibleName(`${formatDateOnly('2026-06-11')}, 2 workouts`)

    const boundaryCell = getDayButton(container, '2026-06-12')
    expect(boundaryCell).toHaveAttribute('data-day-state', 'workout-partial')
    expect(boundaryCell).toHaveAccessibleName(
      `${formatDateOnly('2026-06-12')}, 1 loaded workout, more workouts may not be loaded yet`,
    )

    const neighborCell = getDayButton(container, '2026-06-10')
    expect(neighborCell).toHaveAttribute('data-day-state', 'unloaded')
    expect(neighborCell).toHaveAccessibleName(
      `${formatDateOnly('2026-06-10')}, earlier workouts not loaded yet, daily readings recorded`,
    )

    rerender(
      <ActivityCalendar {...baseProps} selectedDay={null} loadedDay={null} onSelectDay={vi.fn()} />,
    )

    expect(getDayButton(container, '2026-06-11')).toHaveAttribute('data-day-state', 'unloaded')
    expect(getDayButton(container, '2026-06-11')).toHaveAccessibleName(
      `${formatDateOnly('2026-06-11')}, earlier workouts not loaded yet, daily readings recorded`,
    )
    expect(getDayButton(container, '2026-06-12')).toHaveAttribute(
      'data-day-state',
      'workout-partial',
    )
    expect(getDayButton(container, '2026-06-10')).toHaveAttribute('data-day-state', 'unloaded')
  })

  it('treats all covered days as unloaded when hasMore is true and no workouts are loaded yet', () => {
    const { container } = renderCalendar({
      workouts: [],
      range: { start: '2026-06-01', end: '2026-06-30' },
      coverage: { start: '2026-06-01', end: '2026-06-30' },
      observedDays: new Set(['2026-06-15']),
      hasMore: true,
    })

    expect(getDayButton(container, '2026-06-15')).toHaveAttribute('data-day-state', 'unloaded')
    expect(getDayButton(container, '2026-06-20')).toHaveAttribute('data-day-state', 'unloaded')
  })
  it('renders sparse and zero-workout months cleanly without implying rest or fabricating non-leap dates', () => {
    const { container } = renderCalendar({
      workouts: [],
      range: { start: '2025-02-01', end: '2025-02-28' },
      coverage: { start: '2025-02-01', end: '2025-02-28' },
      observedDays: new Set(['2025-02-14']),
    })

    expect(screen.getByRole('heading', { level: 3 })).toHaveTextContent('February 2025')
    const dayButtons = container.querySelectorAll('button[data-day]')
    expect(dayButtons).toHaveLength(28)
    expect(container.querySelector('button[data-day="2025-02-29"]')).toBeNull()
    expect(getDayButton(container, '2025-02-14')).toHaveAttribute(
      'data-day-state',
      'observed-no-workout',
    )
    expect(getDayButton(container, '2025-02-15')).toHaveAttribute(
      'data-day-state',
      'no-observations',
    )
  })
})

describe('ActivityCalendar selection and keyboard navigation', () => {
  it('maintains a single Tab stop among day buttons and toggles selection via click, Enter, Space, and Escape', async () => {
    const user = userEvent.setup()
    const onSelectSpy = vi.fn()
    const { container } = render(
      <>
        <ControlledCalendar
          workouts={[makeWorkout(1, '2026-06-10T07:00:00+08:00')]}
          range={{ start: '2026-05-01', end: '2026-06-30' }}
          coverage={{ start: '2026-05-01', end: '2026-06-30' }}
          observedDays={new Set(['2026-06-10', '2026-06-11'])}
          hasMore={false}
          onSelectSpy={onSelectSpy}
        />
        <button type="button">After calendar</button>
      </>,
    )

    const grid = screen.getByRole('grid', { name: 'June 2026' })
    const tabbableDays = within(grid)
      .getAllByRole('button')
      .filter((btn) => btn.getAttribute('tabindex') === '0')
    expect(tabbableDays).toHaveLength(1)
    expect(tabbableDays[0]).toHaveAttribute('data-day', '2026-06-10')

    // Tab moves: Previous month -> single day Tab stop (2026-06-10) -> After calendar
    await user.tab()
    expect(screen.getByRole('button', { name: 'Previous month' })).toHaveFocus()
    await user.tab()
    const day10 = getDayButton(container, '2026-06-10')
    expect(day10).toHaveFocus()
    await user.tab()
    expect(screen.getByRole('button', { name: 'After calendar' })).toHaveFocus()

    // Click toggles on and off
    await user.click(day10)
    expect(day10).toHaveAttribute('aria-pressed', 'true')
    expect(onSelectSpy).toHaveBeenLastCalledWith('2026-06-10')

    await user.click(day10)
    expect(day10).toHaveAttribute('aria-pressed', 'false')
    expect(onSelectSpy).toHaveBeenLastCalledWith(null)

    // Enter selects, Space toggles off
    act(() => {
      day10.focus()
    })
    await user.keyboard('{Enter}')
    expect(day10).toHaveAttribute('aria-pressed', 'true')
    expect(onSelectSpy).toHaveBeenCalledTimes(3)

    await user.keyboard(' ')
    expect(day10).toHaveAttribute('aria-pressed', 'false')
    expect(onSelectSpy).toHaveBeenCalledTimes(4)

    // Select again, then Escape clears once
    await user.keyboard('{Enter}')
    expect(day10).toHaveAttribute('aria-pressed', 'true')
    await user.keyboard('{Escape}')
    expect(day10).toHaveAttribute('aria-pressed', 'false')
    expect(onSelectSpy).toHaveBeenCalledTimes(6)
    expect(onSelectSpy).toHaveBeenLastCalledWith(null)
  })

  it('stays in the current month when deselecting a day restored from an earlier month', async () => {
    const user = userEvent.setup()
    const { container } = render(
      <ControlledCalendar
        workouts={[
          makeWorkout(1, '2026-05-12T07:00:00+08:00'),
          makeWorkout(2, '2026-06-20T07:00:00+08:00'),
        ]}
        range={{ start: '2026-05-01', end: '2026-06-30' }}
        coverage={{ start: '2026-05-01', end: '2026-06-30' }}
        observedDays={new Set(['2026-05-12', '2026-06-20'])}
        hasMore={false}
        initialSelectedDay="2026-05-12"
      />,
    )

    expect(screen.getByRole('heading', { level: 3 })).toHaveTextContent('May 2026')
    await user.click(getDayButton(container, '2026-05-12'))
    expect(screen.getByRole('heading', { level: 3 })).toHaveTextContent('May 2026')
    expect(getDayButton(container, '2026-05-12')).toHaveAttribute('aria-pressed', 'false')
  })

  it('navigates ±1 and ±7 across month, leap-day, and year edges and clears selection when leaving selected month', async () => {
    const user = userEvent.setup()
    const onSelectSpy = vi.fn()
    const { container, unmount } = render(
      <ControlledCalendar
        workouts={[makeWorkout(1, '2024-03-01T07:00:00+08:00')]}
        range={{ start: '2024-02-01', end: '2024-03-31' }}
        coverage={{ start: '2024-02-01', end: '2024-03-31' }}
        observedDays={new Set(['2024-02-29', '2024-03-01'])}
        hasMore={false}
        initialSelectedDay="2024-03-01"
        onSelectSpy={onSelectSpy}
      />,
    )

    expect(screen.getByRole('heading', { level: 3 })).toHaveTextContent('March 2024')
    act(() => {
      getDayButton(container, '2024-03-01').focus()
    })

    // ArrowLeft crosses from March 1 into leap day Feb 29 and clears March selection
    await user.keyboard('{ArrowLeft}')
    expect(screen.getByRole('heading', { level: 3 })).toHaveTextContent('February 2024')
    expect(getDayButton(container, '2024-02-29')).toHaveFocus()
    expect(onSelectSpy).toHaveBeenLastCalledWith(null)

    // ArrowDown (+7) crosses back from Feb 29 into March 7
    await user.keyboard('{ArrowDown}')
    expect(screen.getByRole('heading', { level: 3 })).toHaveTextContent('March 2024')
    expect(getDayButton(container, '2024-03-07')).toHaveFocus()

    // ArrowUp (-7) returns to Feb 29
    await user.keyboard('{ArrowUp}')
    expect(screen.getByRole('heading', { level: 3 })).toHaveTextContent('February 2024')
    expect(getDayButton(container, '2024-02-29')).toHaveFocus()

    // ArrowRight (+1) returns to March 1
    await user.keyboard('{ArrowRight}')
    expect(screen.getByRole('heading', { level: 3 })).toHaveTextContent('March 2024')
    expect(getDayButton(container, '2024-03-01')).toHaveFocus()
    unmount()

    // Year-boundary navigation: Jan 2026 <-> Dec 2025
    const yearView = renderCalendar({
      workouts: [makeWorkout(2, '2026-01-01T08:00:00+08:00')],
      range: { start: '2025-12-20', end: '2026-01-10' },
      coverage: { start: '2025-12-20', end: '2026-01-10' },
    })
    act(() => {
      getDayButton(yearView.container, '2026-01-01').focus()
    })
    await user.keyboard('{ArrowLeft}')
    expect(screen.getByRole('heading', { level: 3 })).toHaveTextContent('December 2025')
    expect(getDayButton(yearView.container, '2025-12-31')).toHaveFocus()
    await user.keyboard('{ArrowRight}')
    expect(screen.getByRole('heading', { level: 3 })).toHaveTextContent('January 2026')
    expect(getDayButton(yearView.container, '2026-01-01')).toHaveFocus()
  })

  it('skips disabled outside-coverage cells and supports Home, End, PageUp, and PageDown', async () => {
    const user = userEvent.setup()
    const { container } = renderCalendar({
      workouts: [
        makeWorkout(1, '2026-05-28T07:00:00+08:00'),
        makeWorkout(2, '2026-06-10T07:00:00+08:00'),
      ],
      range: { start: '2026-05-25', end: '2026-06-25' },
      coverage: { start: '2026-06-05', end: '2026-06-20' },
      observedDays: new Set(['2026-06-10']),
    })

    // June 10 (Wednesday) starts focused via single Tab stop
    act(() => {
      getDayButton(container, '2026-06-10').focus()
    })

    // Home -> Monday of that week (June 8); Home again -> first enabled day of month (June 5)
    await user.keyboard('{Home}')
    expect(getDayButton(container, '2026-06-08')).toHaveFocus()

    await user.keyboard('{Home}')
    expect(getDayButton(container, '2026-06-05')).toHaveFocus()

    // ArrowLeft from June 5 skips disabled June 1..4 and May 29..31 to land on enabled workout May 28
    await user.keyboard('{ArrowLeft}')
    expect(screen.getByRole('heading', { level: 3 })).toHaveTextContent('May 2026')
    expect(getDayButton(container, '2026-05-28')).toHaveFocus()

    // PageDown returns to June 2026 on nearest enabled day (June 20)
    await user.keyboard('{PageDown}')
    expect(screen.getByRole('heading', { level: 3 })).toHaveTextContent('June 2026')
    expect(getDayButton(container, '2026-06-20')).toHaveFocus()

    // End -> Sunday of that week (June 20 is last enabled day of week & month, skipping disabled 21)
    await user.keyboard('{ArrowLeft}')
    expect(getDayButton(container, '2026-06-19')).toHaveFocus()
    await user.keyboard('{End}')
    expect(getDayButton(container, '2026-06-20')).toHaveFocus()

    // ArrowRight at coverage end stays put instead of landing on disabled June 21
    await user.keyboard('{ArrowRight}')
    expect(getDayButton(container, '2026-06-20')).toHaveFocus()

    // PageUp goes back to May 2026 on its enabled workout day (May 28)
    await user.keyboard('{PageUp}')
    expect(screen.getByRole('heading', { level: 3 })).toHaveTextContent('May 2026')
    expect(getDayButton(container, '2026-05-28')).toHaveFocus()
  })

  it('clears selection exactly once on Escape without bubbling to ancestor handlers', async () => {
    const user = userEvent.setup()
    const onSelectDay = vi.fn()
    const onParentKeyDown = vi.fn()

    const { container } = render(
      <div onKeyDown={onParentKeyDown}>
        <ActivityCalendar
          workouts={[makeWorkout(1, '2026-06-10T07:00:00+08:00')]}
          range={{ start: '2026-06-01', end: '2026-06-30' }}
          coverage={{ start: '2026-06-01', end: '2026-06-30' }}
          observedDays={new Set(['2026-06-10'])}
          hasMore={false}
          selectedDay="2026-06-10"
          onSelectDay={onSelectDay}
        />
      </div>,
    )

    act(() => {
      getDayButton(container, '2026-06-10').focus()
    })
    await user.keyboard('{Escape}')

    expect(onSelectDay).toHaveBeenCalledTimes(1)
    expect(onSelectDay).toHaveBeenCalledWith(null)
    expect(onParentKeyDown).not.toHaveBeenCalled()
  })

  it('keeps visible focus inside month controls when activating a nav button disables it', async () => {
    const user = userEvent.setup()
    renderCalendar({
      workouts: [makeWorkout(1, '2026-06-10T07:00:00+08:00')],
      range: { start: '2026-05-01', end: '2026-06-30' },
      coverage: { start: '2026-05-01', end: '2026-06-30' },
    })

    const prevBtn = screen.getByRole('button', { name: 'Previous month' })
    const nextBtn = screen.getByRole('button', { name: 'Next month' })

    act(() => {
      prevBtn.focus()
    })
    await user.keyboard('{Enter}')
    expect(screen.getByRole('heading', { level: 3 })).toHaveTextContent('May 2026')
    expect(prevBtn).toBeDisabled()
    expect(nextBtn).toBeEnabled()
    expect(nextBtn).toHaveFocus()

    await user.keyboard('{Enter}')
    expect(screen.getByRole('heading', { level: 3 })).toHaveTextContent('June 2026')
    expect(nextBtn).toBeDisabled()
    expect(prevBtn).toBeEnabled()
    expect(prevBtn).toHaveFocus()
  })
})
