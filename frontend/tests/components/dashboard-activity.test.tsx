import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Profiler } from 'react'
import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import { DashboardView } from '@/components/dashboard-view'
import {
  buildObservedDays,
  isSummarySessionsKnown,
  resolveCalendarRange,
  resolveObservationsStatus,
  summarizeVolume,
  summarizeWorkouts,
  volumeReading,
} from '@/components/dashboard-activity-summary'
import type { ActivityRingDay, TrendResponse, WorkoutSummary } from '@/api/dashboard'

vi.mock('@/charts/trend-line', () => ({ TrendLine: () => <div data-testid="trend-line" /> }))

describe('training volume readings', () => {
  const raw = { sessions: 3, duration_minutes: 0, distance_meters: 3500, energy_kj: 0 }

  it('keeps the zero in a duration series only when at least one workout recorded it', () => {
    const series = [0, 1, 3, 0].map((duration_minutes) => ({
      ...raw,
      measured: { duration_minutes, distance_meters: 2, energy_kj: 0 },
    }))
    expect(series.map((row) => volumeReading(row, 'duration_minutes'))).toEqual([null, 0, 0, null])
    const summary = summarizeVolume(series[1]!)
    expect(summary.distance).toMatchObject({
      number: '3.5',
      unit: 'km',
      partial: true,
      measuredCount: 2,
    })
    expect(summary.energy).toBeNull()
    expect(summary.duration).toMatchObject({
      number: '0',
      unit: 'min',
      partial: true,
      measuredCount: 1,
    })
  })

  it('handles older servers without inferring a measurement from an empty sum', () => {
    expect(summarizeVolume(raw)).toMatchObject({
      sessions: 3,
      duration: null,
      distance: { number: '3.5', unit: 'km', partial: false },
      energy: null,
    })
  })

  it.each([-1, 0.5, 4, Infinity])('treats invalid measurement count %s as unavailable', (count) => {
    const row = {
      ...raw,
      measured: { duration_minutes: count, distance_meters: count, energy_kj: count },
    }
    expect(volumeReading(row, 'distance_meters')).toBeNull()
  })
})

const DEMO_WORKOUTS: WorkoutSummary[] = [
  {
    id: 3,
    activity_type: 'Cycling',
    date: '2026-06-08T18:15:00+08:00',
    duration_minutes: 50,
    avg_heart_rate: 136,
    distance_meters: 18400,
    energy_burned_kj: 1900,
    source_name: 'Strava',
    fingerprint: 'cccccccccccccccc',
  },
  {
    id: 2,
    activity_type: 'TraditionalStrengthTraining',
    date: '2026-06-06T09:00:00+08:00',
    duration_minutes: 40,
    avg_heart_rate: 122,
    distance_meters: null,
    energy_burned_kj: 1100,
    source_name: 'Apple Watch',
    fingerprint: 'bbbbbbbbbbbbbbbb',
  },
  {
    id: 1,
    activity_type: 'Running',
    date: '2026-06-05T07:00:00+08:00',
    duration_minutes: 45.5,
    avg_heart_rate: 148,
    distance_meters: 8500,
    energy_burned_kj: 2500,
    source_name: 'Apple Watch',
    fingerprint: 'aaaaaaaaaaaaaaaa',
  },
]

const STEPS_SERIES: TrendResponse = {
  metric_label: 'Steps',
  metric_unit: 'count',
  granularity: 'day',
  series: [
    { bucket: '2026-06-02', value: null },
    { bucket: '2026-06-05', value: 11200 },
    { bucket: '2026-06-06', value: 8400 },
    { bucket: '2026-06-07', value: 6500 },
    { bucket: '2026-06-08', value: 9800 },
  ],
}

const SLEEP_SERIES: TrendResponse = {
  metric_label: 'Sleep',
  metric_unit: 'hours',
  granularity: 'day',
  series: [
    { bucket: '2026-06-02', value: null },
    { bucket: '2026-06-05', value: 7.5 },
    { bucket: '2026-06-08', value: 7.0 },
  ],
}

const SUMMARY_DAYS: ActivityRingDay[] = [
  {
    date: '2026-06-09',
    energy_kj: 2100,
    energy_goal_kj: 2500,
    exercise_min: 35,
    exercise_goal_min: 30,
    stand_hours: 12,
    stand_goal_hours: 12,
  },
  {
    // Goals only, no actual readings — must NOT count as an observed day.
    date: '2026-06-03',
    energy_kj: null,
    energy_goal_kj: 2500,
    exercise_min: null,
    exercise_goal_min: 30,
    stand_hours: null,
    stand_goal_hours: 12,
  },
]

const server = setupServer(
  http.get('/health', () => HttpResponse.json({ status: 'ok' })),
  http.get('/api/saved-views', () => HttpResponse.json([])),
  http.get('/api/status', () =>
    HttpResponse.json({
      readiness: 'ready',
      dataset: { coverage_start: '2026-06-01', coverage_end: '2026-06-10' },
    }),
  ),
  http.get('/api/dashboard/summary', () => HttpResponse.json({ days: SUMMARY_DAYS })),
  http.get('/api/dashboard/workouts', ({ request }) => {
    const params = new URL(request.url).searchParams
    const activityType = params.get('activity_type')
    const source = params.get('source')
    const filtered = DEMO_WORKOUTS.filter(
      (workout) =>
        (!activityType || workout.activity_type === activityType) &&
        (!source || workout.source_name === source),
    )
    return HttpResponse.json({ workouts: filtered, next_cursor: null })
  }),
  http.get('/api/dashboard/workouts/:id', ({ params }) => {
    const id = Number(params['id'])
    return HttpResponse.json({
      id,
      fingerprint: id === 21 ? '0000000000000021' : 'aaaaaaaaaaaaaaaa',
      activity_type: 'Running',
      date: id === 21 ? '2026-06-04T07:00:00+08:00' : '2026-06-05T07:00:00+08:00',
      duration_minutes: id === 21 ? 30 : 45.5,
      avg_heart_rate: 148,
      max_heart_rate: 170,
      distance_meters: id === 21 ? 5000 : 8500,
      distance_unit: 'm',
      energy_burned_kj: id === 21 ? 1200 : 2500,
      elevation_ascent_meters: 40,
      source_name: 'Apple Watch',
      gps_route: null,
      metadata: [],
      route: { state: 'missing', message: 'No route available.' },
    })
  }),
  http.get('/api/dashboard/volume', () =>
    HttpResponse.json({
      granularity: 'week',
      totals: { sessions: 3, duration_minutes: 135.5, distance_meters: 26900, energy_kj: 5500 },
      series: [
        {
          bucket: '2026-W23',
          sessions: 3,
          duration_minutes: 135.5,
          distance_meters: 26900,
          energy_kj: 5500,
        },
      ],
      by_activity: [],
    }),
  ),
  http.get('/api/dashboard/steps', () => HttpResponse.json(STEPS_SERIES)),
  http.get('/api/dashboard/heart', () =>
    HttpResponse.json({
      metric_label: 'Resting HR',
      metric_unit: 'bpm',
      granularity: 'week',
      series: [{ bucket: '2026-W23', value: 52 }],
    }),
  ),
  http.get('/api/dashboard/sleep', () => HttpResponse.json(SLEEP_SERIES)),
  http.get('/api/dashboard/sleep/stages', () =>
    HttpResponse.json({
      total_asleep_hours: 7.5,
      stages_hours: { Core: 4.0, REM: 2.0 },
      stage_data_available: true,
      message: 'Measured from Apple Watch.',
    }),
  ),
  http.get('/api/dashboard/capabilities', () =>
    HttpResponse.json({
      capabilities: [{ name: 'workouts', present: true, state: 'available' }],
    }),
  ),
)

beforeAll(() => server.listen())
afterEach(() => {
  server.resetHandlers()
  window.history.replaceState({}, '', '/')
  vi.restoreAllMocks()
})
afterAll(() => server.close())

function getCalendarDayButton(day: string): HTMLButtonElement {
  const calendar = screen.getByRole('group', { name: 'Activity calendar' })
  const button = calendar.querySelector<HTMLButtonElement>(`button[data-day="${day}"]`)
  if (!button) throw new Error(`Calendar day button not found for ${day}`)
  return button
}

describe('dashboard-activity-summary helpers', () => {
  it('omits null metrics instead of turning them into zeros and preserves measured zeros', () => {
    const allNull: WorkoutSummary[] = [
      {
        id: 10,
        activity_type: 'Yoga',
        date: '2026-06-05T07:00:00+08:00',
        duration_minutes: null,
        avg_heart_rate: null,
        distance_meters: null,
        energy_burned_kj: null,
        source_name: 'Watch',
        fingerprint: '0000000000000010',
      },
    ]
    const nullSummary = summarizeWorkouts(allNull, false)
    expect(nullSummary.sessions).toBe(1)
    expect(nullSummary.duration).toBeNull()
    expect(nullSummary.distance).toBeNull()
    expect(nullSummary.energy).toBeNull()

    const measuredZero: WorkoutSummary[] = [
      {
        ...allNull[0]!,
        id: 11,
        duration_minutes: 30,
        distance_meters: 0,
        energy_burned_kj: 0,
      },
    ]
    const zeroSummary = summarizeWorkouts(measuredZero, true)
    expect(zeroSummary.isLoadedPartial).toBe(true)
    expect(zeroSummary.distance?.number).toBe('0')
    expect(zeroSummary.distance?.unit).toBe('km')
    expect(zeroSummary.energy?.number).toBe('0')
    expect(zeroSummary.energy?.unit).toBe('kJ')

    // Unknown/unloaded empty summary returns null sessions rather than inventing zero.
    const unknownEmpty = summarizeWorkouts([], true, { sessionsKnown: false })
    expect(unknownEmpty.sessions).toBeNull()
  })

  it('builds observedDays strictly from non-null daily steps, sleep, and actual ring readings', () => {
    const observed = buildObservedDays(STEPS_SERIES, SLEEP_SERIES, SUMMARY_DAYS)
    expect(observed.has('2026-06-05')).toBe(true)
    expect(observed.has('2026-06-07')).toBe(true)
    expect(observed.has('2026-06-09')).toBe(true)
    expect(observed.has('2026-06-02')).toBe(false)
    expect(observed.has('2026-06-03')).toBe(false)
  })

  it('resolves observationsStatus from loading and failure states across steps, sleep, and summary', () => {
    expect(
      resolveObservationsStatus({
        scopePending: false,
        stepsLoading: false,
        sleepLoading: false,
        summaryLoading: false,
        stepsFailed: false,
        sleepFailed: false,
        summaryFailed: false,
      }),
    ).toBe('ready')

    expect(
      resolveObservationsStatus({
        scopePending: true,
        stepsLoading: false,
        sleepLoading: false,
        summaryLoading: false,
        stepsFailed: false,
        sleepFailed: false,
        summaryFailed: false,
      }),
    ).toBe('loading')

    expect(
      resolveObservationsStatus({
        scopePending: false,
        stepsLoading: false,
        sleepLoading: true,
        summaryLoading: false,
        stepsFailed: true,
        sleepFailed: false,
        summaryFailed: false,
      }),
    ).toBe('loading')

    expect(
      resolveObservationsStatus({
        scopePending: false,
        stepsLoading: false,
        sleepLoading: false,
        summaryLoading: false,
        stepsFailed: true,
        sleepFailed: false,
        summaryFailed: false,
      }),
    ).toBe('unavailable')
  })

  it('distinguishes known zero sessions from unloaded, missing, and unobserved days', () => {
    const coverage = { start: '2026-06-01', end: '2026-06-10' }
    const calendarRange = { start: '2026-06-01', end: '2026-06-10' }
    const observed = new Set(['2026-06-07'])
    // Observed day, fully loaded -> known zero sessions.
    expect(
      isSummarySessionsKnown({
        selectedDay: '2026-06-07',
        displayedCount: 0,
        hasMore: false,
        oldestLoadedDay: '2026-06-05',
        coverage,
        observedDays: observed,
        calendarRange,
      }),
    ).toBe(true)
    // Unloaded day -> unknown (do not invent zero).
    expect(
      isSummarySessionsKnown({
        selectedDay: '2026-06-04',
        displayedCount: 0,
        hasMore: true,
        oldestLoadedDay: '2026-06-05',
        coverage,
        observedDays: observed,
        calendarRange,
      }),
    ).toBe(false)
    // Unobserved day -> unknown (do not invent zero).
    expect(
      isSummarySessionsKnown({
        selectedDay: '2026-06-02',
        displayedCount: 0,
        hasMore: false,
        oldestLoadedDay: '2026-06-05',
        coverage,
        observedDays: observed,
        calendarRange,
      }),
    ).toBe(false)
    // Period outside imported coverage with no observed days -> unknown (do not invent zero).
    expect(
      isSummarySessionsKnown({
        selectedDay: null,
        displayedCount: 0,
        hasMore: false,
        oldestLoadedDay: null,
        coverage: { start: '2026-06-01', end: '2026-06-10' },
        observedDays: new Set(),
        calendarRange: { start: '2026-07-01', end: '2026-07-31' },
      }),
    ).toBe(false)
  })

  it('resolves calendar range from explicit scope or latest 30 coverage days, else null', () => {
    expect(
      resolveCalendarRange(
        { start: '2026-05-01', end: '2026-05-31' },
        { start: '2026-06-01', end: '2026-06-10' },
      ),
    ).toEqual({ start: '2026-05-01', end: '2026-05-31' })
    expect(resolveCalendarRange({}, { start: '2026-06-01', end: '2026-06-10' })).toEqual({
      start: '2026-05-12',
      end: '2026-06-10',
    })
    expect(resolveCalendarRange({}, null)).toBeNull()
  })
})

describe('Dashboard activity journal integration', () => {
  it('filters locally by calendar day without extra API calls or URL mutations and returns focus on All days', async () => {
    const requests: string[] = []
    const listener = ({ request }: { request: Request }) => {
      const path = new URL(request.url).pathname
      if (path.startsWith('/api/dashboard/')) requests.push(path)
    }
    server.events.on('request:start', listener)

    try {
      const user = userEvent.setup()
      render(<DashboardView />)
      await screen.findByRole('button', { name: /5 Jun 2026.*Running/ })
      await waitFor(() => expect(screen.queryAllByTestId(/^panel-loading-/)).toHaveLength(0))

      const summary = screen.getByLabelText('Workout journal summary')
      expect(summary).toHaveTextContent('Period summary')
      expect(summary).not.toHaveTextContent('Shown workouts')
      expect(summary).toHaveTextContent('3')
      expect(summary).toHaveTextContent('136 min')
      expect(summary).toHaveTextContent('26.9 km')
      expect(summary).toHaveTextContent('2 of 3 logged')
      expect(summary).toHaveTextContent('5,500 kJ')

      const urlBefore = window.location.search
      requests.length = 0

      await user.click(getCalendarDayButton('2026-06-05'))

      // Local filter only: no API fetches and no URL mutation.
      expect(requests).toHaveLength(0)
      expect(window.location.search).toBe(urlBefore)

      const tableRegion = screen.getByRole('region', { name: 'Recent workouts table' })
      expect(within(tableRegion).getAllByRole('row')).toHaveLength(2) // header + 1 workout
      expect(within(tableRegion).getByRole('button', { name: /5 Jun 2026.*Running/ })).toBeVisible()
      expect(
        within(tableRegion).queryByRole('button', { name: /8 Jun 2026.*Cycling/ }),
      ).not.toBeInTheDocument()

      const daySummary = screen.getByLabelText('Workout journal summary')
      expect(daySummary).toHaveTextContent('Selected day · 5 Jun 2026')
      expect(daySummary).toHaveTextContent('46 min')
      expect(daySummary).toHaveTextContent('8.5 km')
      expect(daySummary).toHaveTextContent('2,500 kJ')
      expect(daySummary).not.toHaveTextContent('of')

      await user.click(screen.getByRole('button', { name: 'All days' }))
      expect(requests).toHaveLength(0)
      expect(within(tableRegion).getAllByRole('row')).toHaveLength(4) // header + 3 workouts
      expect(screen.queryByRole('button', { name: 'All days' })).not.toBeInTheDocument()
      // Clearing from All days returns focus to the previously selected calendar date.
      await waitFor(() => expect(getCalendarDayButton('2026-06-05')).toHaveFocus())
    } finally {
      server.events.removeListener('request:start', listener)
    }
  })

  it('anchors summary strip on empty days, distinguishes observed vs unobserved, and omits calendar without coverage', async () => {
    const user = userEvent.setup()
    const first = render(<DashboardView />)
    await screen.findByRole('button', { name: /5 Jun 2026.*Running/ })
    await waitFor(() => expect(screen.queryAllByTestId(/^panel-loading-/)).toHaveLength(0))

    // 2026-06-07 has steps (observed) but no workouts: summary stays anchored with real 0 sessions.
    await user.click(getCalendarDayButton('2026-06-07'))
    const workoutsRegion = screen.getByRole('region', { name: /^Recent Workouts/ })
    const observedSummary = screen.getByLabelText('Workout journal summary')
    expect(observedSummary).toHaveTextContent('Selected day · 7 Jun 2026')
    expect(observedSummary).toHaveTextContent('0')
    expect(within(observedSummary).getAllByText('—')).toHaveLength(3)
    const observedStatus = within(workoutsRegion).getByRole('status')
    expect(observedStatus).toHaveTextContent(/no workouts recorded on 7 Jun 2026/i)
    expect(observedStatus).toHaveTextContent(/daily steps, sleep, or ring readings were recorded/i)
    expect(observedStatus.textContent?.toLowerCase()).not.toContain('rest')

    // 2026-06-02 has null steps/sleep and no ring data (unobserved): sessions is em dash, not 0.
    await user.click(getCalendarDayButton('2026-06-02'))
    const unobservedSummary = screen.getByLabelText('Workout journal summary')
    expect(unobservedSummary).toHaveTextContent('Selected day · 2 Jun 2026')
    expect(within(unobservedSummary).getAllByText('—')).toHaveLength(4)
    const unobservedStatus = within(workoutsRegion).getByRole('status')
    expect(unobservedStatus).toHaveTextContent(
      /no workouts and no daily steps, sleep, or ring readings shown for 2 Jun 2026/i,
    )

    // 2026-06-03 has only ring goals (null actuals) -> also treated as unobserved.
    await user.click(getCalendarDayButton('2026-06-03'))
    expect(within(workoutsRegion).getByRole('status')).toHaveTextContent(
      /no daily steps, sleep, or ring readings shown for 3 Jun 2026/i,
    )

    first.unmount()

    // Without coverage or explicit scope, calendar is omitted cleanly.
    server.use(
      http.get('/api/status', () =>
        HttpResponse.json({ readiness: 'no_active_import', dataset: null }),
      ),
    )
    render(<DashboardView />)
    await screen.findByText(/import data to choose a period/i)
    expect(screen.queryByRole('group', { name: 'Activity calendar' })).not.toBeInTheDocument()
  })

  it('never suggests no readings when steps, sleep, or summary fails', async () => {
    server.use(http.get('/api/dashboard/steps', () => HttpResponse.json({}, { status: 500 })))

    const user = userEvent.setup()
    render(<DashboardView />)
    await screen.findByRole('button', { name: /5 Jun 2026.*Running/ })
    await waitFor(() => expect(screen.queryAllByTestId(/^panel-loading-/)).toHaveLength(0))

    // 2026-06-07 only had steps in the fixture; with steps failing, it must not claim no readings.
    await user.click(getCalendarDayButton('2026-06-07'))
    const workoutsRegion = screen.getByRole('region', { name: /^Recent Workouts/ })
    const status = within(workoutsRegion).getByRole('status')
    expect(status).toHaveTextContent(/daily readings could not be loaded/i)
    expect(status.textContent?.toLowerCase()).not.toContain('no daily')
    expect(status.textContent?.toLowerCase()).not.toContain('no observations')

    // Summary strip stays anchored with unknown sessions (em dash), never inventing 0.
    const summary = screen.getByLabelText('Workout journal summary')
    expect(within(summary).getAllByText('—')).toHaveLength(4)
  })

  it('hides calendar and counts while workouts are loading or failed, and masks stale rows before effects', async () => {
    let releaseWorkouts: (() => void) | undefined
    let failWorkouts = false
    let blockWorkouts = true

    server.use(
      http.get('/api/dashboard/workouts', async () => {
        if (blockWorkouts) {
          await new Promise<void>((resolve) => {
            releaseWorkouts = resolve
          })
        }
        if (failWorkouts) return HttpResponse.json({}, { status: 500 })
        return HttpResponse.json({ workouts: DEMO_WORKOUTS, next_cursor: null })
      }),
    )

    const staleCommits: boolean[] = []
    const user = userEvent.setup()
    render(
      <Profiler
        id="workouts-masking"
        onRender={() => {
          const runningPill = screen.queryByRole('button', { name: /^Running/ })
          if (runningPill?.getAttribute('aria-pressed') === 'true') {
            staleCommits.push(
              screen.queryByRole('button', { name: /8 Jun 2026.*Cycling/ }) !== null,
            )
          }
        }}
      >
        <DashboardView />
      </Profiler>,
    )

    // Initial load: calendar and summary strip are masked; filters stay available without fake 0 counts.
    expect(screen.getByTestId('panel-loading-workouts')).toBeInTheDocument()
    expect(screen.queryByRole('group', { name: 'Activity calendar' })).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Workout journal summary')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'All' })).toHaveTextContent(/^All$/)
    expect(screen.getByLabelText('Filter workouts by source')).toBeEnabled()

    // Resolve initial load -> calendar and counts appear.
    await waitFor(() => expect(releaseWorkouts).toBeDefined())
    blockWorkouts = false
    await act(async () => releaseWorkouts?.())
    await screen.findByRole('button', { name: /8 Jun 2026.*Cycling/ })
    expect(screen.getByRole('group', { name: 'Activity calendar' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /All 3/ })).toBeInTheDocument()

    // Trigger filter change while blocking response -> stale rows must be masked on commit before effects run.
    blockWorkouts = true
    releaseWorkouts = undefined
    await user.click(screen.getByRole('button', { name: /Running 1/ }))
    expect(staleCommits.length).toBeGreaterThan(0)
    expect(staleCommits).not.toContain(true)
    expect(screen.getByTestId('panel-loading-workouts')).toBeInTheDocument()
    expect(screen.queryByRole('group', { name: 'Activity calendar' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'All' })).toHaveTextContent(/^All$/)

    // Fail the request -> calendar stays hidden and counts stay masked, filters remain usable.
    failWorkouts = true
    await waitFor(() => expect(releaseWorkouts).toBeDefined())
    await act(async () => releaseWorkouts?.())
    expect(await screen.findByText(/Could not load workouts/i)).toBeInTheDocument()
    expect(screen.queryByRole('group', { name: 'Activity calendar' })).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Workout journal summary')).not.toBeInTheDocument()
    expect(screen.getByLabelText('Filter workouts by source')).toBeEnabled()
  })

  it('renders em dashes for all-null metrics and anchors summary with em dashes for unloaded dates', async () => {
    server.use(
      http.get('/api/dashboard/workouts', ({ request }) => {
        const cursor = new URL(request.url).searchParams.get('cursor')
        if (cursor === 'page-2') {
          return HttpResponse.json({
            workouts: [
              {
                id: 21,
                activity_type: 'Running',
                date: '2026-06-04T07:00:00+08:00',
                duration_minutes: 30,
                avg_heart_rate: 142,
                distance_meters: 5000,
                energy_burned_kj: 1200,
                source_name: 'Apple Watch',
                fingerprint: '0000000000000021',
              },
            ],
            next_cursor: null,
          })
        }
        return HttpResponse.json({
          workouts: [
            {
              id: 20,
              activity_type: 'Yoga',
              date: '2026-06-08T07:00:00+08:00',
              duration_minutes: null,
              avg_heart_rate: null,
              distance_meters: null,
              energy_burned_kj: null,
              source_name: 'Apple Watch',
              fingerprint: '0000000000000020',
            },
          ],
          next_cursor: 'page-2',
        })
      }),
    )

    const user = userEvent.setup()
    render(<DashboardView />)
    await screen.findByRole('button', { name: /8 Jun 2026.*Yoga/ })

    const summary = screen.getByLabelText('Workout journal summary')
    expect(summary).toHaveTextContent('Loaded in period')
    expect(summary).not.toHaveTextContent('0 min')
    expect(summary).not.toHaveTextContent('0 km')
    expect(summary).not.toHaveTextContent('0 kJ')
    expect(within(summary).getAllByText('—')).toHaveLength(3)

    const workoutsRegion = screen.getByRole('region', { name: /^Recent Workouts/ })
    const journal = within(workoutsRegion)
    expect(journal.getByRole('status', { name: 'Workout pages' })).toHaveTextContent(
      '1 workout loaded',
    )

    // Selecting an earlier unloaded date keeps summary strip anchored with em dashes (no invented zero)
    // and offers explicit day load instead of duplicating the period pager.
    await user.click(getCalendarDayButton('2026-06-04'))
    expect(journal.getByText(/earlier workouts are not loaded yet/i)).toHaveAttribute(
      'role',
      'status',
    )
    expect(journal.getByRole('button', { name: 'Load this day' })).toBeEnabled()
    expect(journal.queryByRole('button', { name: 'Load more workouts' })).not.toBeInTheDocument()
    const unloadedSummary = screen.getByLabelText('Workout journal summary')
    expect(unloadedSummary).toHaveTextContent('Selected day · 4 Jun 2026')
    expect(within(unloadedSummary).getAllByText('—')).toHaveLength(4)

    // Returning to All days restores the period pager; loading the next page then re-selecting 4 Jun settles its summary.
    await user.click(screen.getByRole('button', { name: 'All days' }))
    expect(journal.getByRole('status', { name: 'Workout pages' })).toHaveTextContent(
      '1 workout loaded',
    )
    await user.click(screen.getByRole('button', { name: 'Load more workouts' }))
    await screen.findByRole('button', { name: /4 Jun 2026.*Running/ })
    await user.click(getCalendarDayButton('2026-06-04'))

    const daySummary = screen.getByLabelText('Workout journal summary')
    expect(daySummary).not.toHaveTextContent('Loaded')
    expect(daySummary).toHaveTextContent('30 min')
    expect(daySummary).toHaveTextContent('5 km')
    expect(daySummary).toHaveTextContent('1,200 kJ')

    // Clearing to All days shows partial qualification for 2 loaded workouts (Yoga has nulls).
    await user.click(screen.getByRole('button', { name: 'All days' }))
    const combinedSummary = screen.getByLabelText('Workout journal summary')
    expect(combinedSummary).toHaveTextContent('2')
    expect(within(combinedSummary).getAllByText('1 of 2 logged')).toHaveLength(3)
  })

  it('preserves paginated rows, selected day, and focus across same-scope browser Back without refetching', async () => {
    const requests: string[] = []
    const listener = ({ request }: { request: Request }) => {
      const url = new URL(request.url)
      if (
        url.pathname.startsWith('/api/dashboard/') &&
        !url.pathname.startsWith('/api/dashboard/workouts/')
      ) {
        requests.push(url.pathname)
      }
    }
    server.events.on('request:start', listener)

    server.use(
      http.get('/api/dashboard/workouts', ({ request }) => {
        const cursor = new URL(request.url).searchParams.get('cursor')
        if (cursor === 'page-2') {
          return HttpResponse.json({
            workouts: [
              {
                id: 21,
                activity_type: 'Running',
                date: '2026-06-04T07:00:00+08:00',
                duration_minutes: 30,
                avg_heart_rate: 142,
                distance_meters: 5000,
                energy_burned_kj: 1200,
                source_name: 'Apple Watch',
                fingerprint: '0000000000000021',
              },
            ],
            next_cursor: null,
          })
        }
        return HttpResponse.json({ workouts: DEMO_WORKOUTS, next_cursor: 'page-2' })
      }),
    )

    try {
      const user = userEvent.setup()
      render(<DashboardView />)
      await screen.findByRole('button', { name: /5 Jun 2026.*Running/ })
      await waitFor(() => expect(screen.queryAllByTestId(/^panel-loading-/)).toHaveLength(0))

      // Load page 2, then filter to 4 Jun (a paginated workout).
      await user.click(screen.getByRole('button', { name: 'Load more workouts' }))
      await screen.findByRole('button', { name: /4 Jun 2026.*Running/ })
      await user.click(getCalendarDayButton('2026-06-04'))

      const listSearch = window.location.search
      requests.length = 0

      // Enter workout detail -> detail container receives focus on entry.
      await user.click(screen.getByRole('button', { name: /4 Jun 2026.*Running/ }))
      const backButton = await screen.findByRole('button', { name: '← Back to list' })
      expect(document.activeElement).toHaveAttribute('tabindex', '-1')
      expect(document.activeElement?.contains(backButton)).toBe(true)

      // Simulate browser Back to the same scope URL.
      await act(async () => {
        window.history.replaceState({}, '', listSearch || '/')
        window.dispatchEvent(new PopStateEvent('popstate'))
      })

      // Same-scope Back must NOT re-fetch, must preserve paginated row & selectedDay, and must restore focus.
      expect(requests).toHaveLength(0)
      expect(screen.getByRole('button', { name: 'All days' })).toBeInTheDocument()
      const restoredButton = screen.getByRole('button', { name: /4 Jun 2026.*Running/ })
      await waitFor(() => expect(restoredButton).toHaveFocus())
    } finally {
      server.events.removeListener('request:start', listener)
    }
  })

  it('preserves selected day across explicit Back to list and returns focus to the opened row', async () => {
    const user = userEvent.setup()
    render(<DashboardView />)
    await screen.findByRole('button', { name: /5 Jun 2026.*Running/ })

    await user.click(getCalendarDayButton('2026-06-05'))
    const runButton = screen.getByRole('button', { name: /5 Jun 2026.*Running/ })
    await user.click(runButton)

    const backButton = await screen.findByRole('button', { name: '← Back to list' })
    await user.click(backButton)

    // Selected day filter stays active and focus returns to the opened workout button.
    expect(screen.getByRole('button', { name: 'All days' })).toBeInTheDocument()
    const restoredRunButton = screen.getByRole('button', { name: /5 Jun 2026.*Running/ })
    await waitFor(() => expect(restoredRunButton).toHaveFocus())
  })

  it('scrolls selected result into view on narrow-screen pointer tap but not on initial render or keyboard arrows', async () => {
    const scrollSpy = vi.fn()
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      writable: true,
      value: scrollSpy,
    })
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: vi.fn((query: string) => ({
        matches: query.includes('max-width: 1023px'),
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    })

    const user = userEvent.setup()
    render(<DashboardView />)
    await screen.findByRole('button', { name: /5 Jun 2026.*Running/ })

    // No scroll on initial render.
    expect(scrollSpy).not.toHaveBeenCalled()

    // Keyboard navigation and Enter selection must not scroll-spam.
    const day8 = getCalendarDayButton('2026-06-08')
    act(() => {
      day8.focus()
    })
    await user.keyboard('{ArrowLeft}')
    await user.keyboard('{Enter}')
    expect(scrollSpy).not.toHaveBeenCalled()

    // Pointer tap on a workout day brings selected result + All days into view while keeping focus on date.
    await user.click(getCalendarDayButton('2026-06-05'))
    expect(scrollSpy).toHaveBeenCalledTimes(1)
    expect(getCalendarDayButton('2026-06-05')).toHaveFocus()

    // Pointer tap on an empty day also brings empty status + All days into view.
    await user.click(getCalendarDayButton('2026-06-07'))
    expect(scrollSpy).toHaveBeenCalledTimes(2)

    // Clearing via All days returns focus to the previously selected date.
    await user.click(screen.getByRole('button', { name: 'All days' }))
    await waitFor(() => expect(getCalendarDayButton('2026-06-07')).toHaveFocus())
  })

  it('clears selected day on activity filter, source filter, period preset, Reset, and saved view apply', async () => {
    server.use(
      http.get('/api/saved-views', () =>
        HttpResponse.json([
          {
            id: 'sv_june',
            title: 'June Focus',
            query: { tab: 'workouts', start: '2026-06-01', end: '2026-06-10' },
          },
        ]),
      ),
    )

    const user = userEvent.setup()
    render(<DashboardView />)
    await screen.findByRole('button', { name: /5 Jun 2026.*Running/ })

    // 1. Activity filter clears selected day.
    await user.click(getCalendarDayButton('2026-06-05'))
    expect(screen.getByRole('button', { name: 'All days' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /Running 1/ }))
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'All days' })).not.toBeInTheDocument(),
    )

    // 2. Source filter clears selected day.
    await user.click(getCalendarDayButton('2026-06-05'))
    expect(screen.getByRole('button', { name: 'All days' })).toBeInTheDocument()
    await user.selectOptions(screen.getByLabelText('Filter workouts by source'), 'Apple Watch')
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'All days' })).not.toBeInTheDocument(),
    )

    // 3. Period preset clears selected day.
    await user.click(getCalendarDayButton('2026-06-05'))
    expect(screen.getByRole('button', { name: 'All days' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Latest 7 data days' }))
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'All days' })).not.toBeInTheDocument(),
    )

    // 4. Reset clears selected day.
    await user.click(getCalendarDayButton('2026-06-05'))
    expect(screen.getByRole('button', { name: 'All days' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Reset' }))
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'All days' })).not.toBeInTheDocument(),
    )

    // 5. Saved view clears selected day.
    await user.click(getCalendarDayButton('2026-06-05'))
    expect(screen.getByRole('button', { name: 'All days' })).toBeInTheDocument()
    await user.click(await screen.findByRole('button', { name: 'June Focus' }))
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'All days' })).not.toBeInTheDocument(),
    )
  })

  it('distinguishes same-day timezone timestamps, formats date-only/naive/invalid dates safely, and preserves long source option names', async () => {
    const longSource = 'UltraLongOutdoorEnduranceSportsTrackerDeviceProMaxEdition2026'
    server.use(
      http.get('/api/dashboard/workouts', () =>
        HttpResponse.json({
          workouts: [
            {
              id: 101,
              activity_type: 'Running',
              date: '2026-06-05T18:30:00+08:00',
              duration_minutes: 35,
              avg_heart_rate: 150,
              distance_meters: 6000,
              energy_burned_kj: 1600,
              source_name: longSource,
              fingerprint: '1010101010101010',
            },
            {
              id: 102,
              activity_type: 'Running',
              date: '2026-06-05T07:00:00+08:00',
              duration_minutes: 45.5,
              avg_heart_rate: 148,
              distance_meters: 8500,
              energy_burned_kj: 2500,
              source_name: 'Apple Watch',
              fingerprint: '1020102010201020',
            },
            {
              id: 103,
              activity_type: 'Walking',
              date: '2026-06-06',
              duration_minutes: 20,
              avg_heart_rate: null,
              distance_meters: 1500,
              energy_burned_kj: 400,
              source_name: 'Apple Watch',
              fingerprint: '1030103010301030',
            },
            {
              id: 104,
              activity_type: 'Yoga',
              date: '2026-06-07T08:15:00',
              duration_minutes: 30,
              avg_heart_rate: null,
              distance_meters: null,
              energy_burned_kj: 500,
              source_name: 'Apple Watch',
              fingerprint: '1040104010401040',
            },
            {
              id: 105,
              activity_type: 'Cycling',
              date: 'not-a-date',
              duration_minutes: 25,
              avg_heart_rate: null,
              distance_meters: null,
              energy_burned_kj: null,
              source_name: 'Apple Watch',
              fingerprint: '1050105010501050',
            },
          ],
          next_cursor: null,
        }),
      ),
    )

    render(<DashboardView />)
    const tableRegion = await screen.findByRole('region', { name: 'Recent workouts table' })
    const morningRun = within(tableRegion).getByRole('button', {
      name: /5 Jun 2026, 7:00 am · Running/i,
    })
    const eveningRun = within(tableRegion).getByRole('button', {
      name: /5 Jun 2026, 6:30 pm · Running/i,
    })
    expect(morningRun).toBeVisible()
    expect(eveningRun).toBeVisible()
    expect(morningRun).not.toBe(eveningRun)

    expect(within(tableRegion).getByRole('button', { name: '6 Jun 2026 · Walking' })).toBeVisible()
    expect(within(tableRegion).getByRole('button', { name: '7 Jun 2026 · Yoga' })).toBeVisible()
    expect(within(tableRegion).getByRole('button', { name: '— · Cycling' })).toBeVisible()

    const sourceSelect = screen.getByLabelText('Filter workouts by source')
    expect(within(sourceSelect).getByRole('option', { name: longSource })).toBeInTheDocument()
  })

  it('reveals training volume activity breakdown with semantic headers and activity measurements', async () => {
    const cycling = {
      activity_type: 'Cycling',
      sessions: 1,
      duration_minutes: 50,
      distance_meters: 18400,
      energy_kj: 1900,
      measured: { duration_minutes: 1, distance_meters: 1, energy_kj: 1 },
    }
    const strength = {
      activity_type: 'TraditionalStrengthTraining',
      sessions: 1,
      duration_minutes: 40,
      distance_meters: 0,
      energy_kj: 1100,
      measured: { duration_minutes: 1, distance_meters: 0, energy_kj: 1 },
    }
    const totals = {
      sessions: 2,
      duration_minutes: 90,
      distance_meters: 18400,
      energy_kj: 3000,
      measured: { duration_minutes: 2, distance_meters: 1, energy_kj: 2 },
    }
    server.use(
      http.get('/api/dashboard/volume', () =>
        HttpResponse.json({
          granularity: 'week',
          totals,
          series: [{ bucket: '2026-W23', ...totals }],
          by_activity: [cycling, strength],
        }),
      ),
    )

    const user = userEvent.setup()
    render(<DashboardView />)

    const totalsGroup = await screen.findByRole('group', { name: 'Training volume totals' })
    expect(totalsGroup).toHaveTextContent('90 min')
    expect(totalsGroup).toHaveTextContent('18.4 km')
    expect(totalsGroup).toHaveTextContent('3,000 kJ')

    const volumeRegion = screen.getByRole('region', { name: /^Training Volume/ })
    await user.click(within(volumeRegion).getByText(/Activity breakdown/))
    const breakdownRegion = within(volumeRegion).getByRole('region', {
      name: 'Training volume by activity table',
    })
    expect(
      within(breakdownRegion)
        .getAllByRole('columnheader')
        .map((header) => header.textContent),
    ).toEqual(['Activity', 'Sessions', 'Duration', 'Distance', 'Active energy'])

    const cyclingRow = within(breakdownRegion).getByRole('row', { name: /Cycling/ })
    expect(cyclingRow).toHaveTextContent('1 session')
    expect(cyclingRow).toHaveTextContent('50 min')
    expect(cyclingRow).toHaveTextContent('18.4 km')
    expect(cyclingRow).toHaveTextContent('1,900 kJ')

    const strengthRow = within(breakdownRegion).getByRole('row', {
      name: /Traditional Strength Training/,
    })
    expect(strengthRow).toHaveTextContent('1 session')
    expect(strengthRow).toHaveTextContent('40 min')
    expect(strengthRow).toHaveTextContent('Unavailable')
    expect(strengthRow).toHaveTextContent('1,100 kJ')
  })

  it('shows GPS route cue only for strict true, omits orphan separator, keeps unique descriptions, and preserves row/keyboard selection', async () => {
    const workouts = [
      { ...DEMO_WORKOUTS[0]!, has_saved_route: true as const },
      { ...DEMO_WORKOUTS[2]!, source_name: '   ', has_saved_route: true as const },
      DEMO_WORKOUTS[1]!,
      ...([false, null, 'true', 1] as unknown[]).map(
        (value, index) =>
          ({
            ...DEMO_WORKOUTS[1]!,
            id: 200 + index,
            source_name: `Device ${index}`,
            has_saved_route: value,
          }) as unknown as WorkoutSummary,
      ),
    ]
    server.use(
      http.get('/api/dashboard/workouts', () => HttpResponse.json({ workouts, next_cursor: null })),
    )

    const user = userEvent.setup()
    render(<DashboardView />)
    const table = await screen.findByRole('region', { name: 'Recent workouts table' })
    const rows = within(table).getAllByRole('row').slice(1)
    expect(rows).toHaveLength(7)

    const [withSource, emptySource, ...ineligible] = rows
    expect(within(withSource!).getAllByRole('cell')[2]).toHaveTextContent('Strava · GPS route')
    expect(within(withSource!).getAllByRole('button')).toHaveLength(1)
    expect(within(emptySource!).getAllByRole('cell')[2]?.textContent?.trim()).toBe('GPS route')
    expect(within(emptySource!).getAllByRole('cell')[2]?.textContent).not.toContain('·')

    const cycleBtn = within(withSource!).getByRole('button', {
      name: '8 Jun 2026, 6:15 pm · Cycling',
    })
    const runBtn = within(emptySource!).getByRole('button', {
      name: '5 Jun 2026, 7:00 am · Running',
    })
    expect(cycleBtn).toHaveAccessibleDescription('GPS route')
    expect(runBtn).toHaveAccessibleDescription('GPS route')
    const id1 = cycleBtn.getAttribute('aria-describedby')
    const id2 = runBtn.getAttribute('aria-describedby')
    expect(id1).toBeTruthy()
    expect(id2).toBeTruthy()
    expect(id1).not.toBe(id2)
    expect(document.getElementById(id1!)).toHaveTextContent('GPS route')

    for (const row of ineligible) {
      const sourceCell = within(row).getAllByRole('cell')[2]?.textContent ?? ''
      expect(sourceCell).not.toContain('GPS route')
      expect(sourceCell).not.toContain('·')
      expect(within(row).getByRole('button')).not.toHaveAttribute('aria-describedby')
    }

    await user.click(within(withSource!).getByText('GPS route'))
    await user.click(await screen.findByRole('button', { name: '← Back to list' }))
    const restoredRun = await screen.findByRole('button', {
      name: '5 Jun 2026, 7:00 am · Running',
    })
    restoredRun.focus()
    await user.keyboard('{Enter}')
    expect(await screen.findByRole('button', { name: '← Back to list' })).toBeVisible()
  })
})
