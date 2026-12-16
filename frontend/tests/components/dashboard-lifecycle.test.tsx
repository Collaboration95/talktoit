import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Profiler } from 'react'
import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import { DashboardView } from '@/components/dashboard-view'
import * as dashboardApi from '@/api/dashboard'
import type { DashboardScope, WorkoutFilters, WorkoutsPage, WorkoutSummary } from '@/api/dashboard'

// Keep the panel lifecycle, lazy trend readouts, and API clients real; jsdom has zero plot width so canvas draw is skipped.

const json = HttpResponse.json
const fail500 = () => json({}, { status: 500 })
const DASHBOARD = '/api/dashboard/'
const PANEL_PATHS = [
  'capabilities',
  'heart',
  'sleep',
  'sleep/stages',
  'steps',
  'summary',
  'volume',
  'workouts',
].map((p) => `${DASHBOARD}${p}`)

const row = (id: number, type: string, mins: number, src = 'Apple Watch'): WorkoutSummary => ({
  id,
  activity_type: type,
  date: '2026-06-05T07:00:00+08:00',
  duration_minutes: mins,
  avg_heart_rate: 140,
  distance_meters: 8500,
  energy_burned_kj: 2000,
  source_name: src,
  fingerprint: String(id).padStart(16, '0'),
})
const workoutPage = (
  workouts: WorkoutSummary[],
  next_cursor: string | null = null,
  filters?: WorkoutFilters,
): WorkoutsPage => ({
  workouts,
  next_cursor,
  ...(filters && { filters }),
})
const trend = (
  metric_label: string,
  metric_unit: string,
  granularity: string,
  bucket: string,
  value: number,
) => ({
  metric_label,
  metric_unit,
  granularity,
  series: [{ bucket, value }],
})

const GOALS = { energy_goal_kj: 2500, exercise_goal_min: 30, stand_goal_hours: 12 }
const RING_DAYS = [
  { date: '2026-06-05', energy_kj: 3200, exercise_min: 55, stand_hours: 14, ...GOALS },
  { date: '2026-06-03', energy_kj: 1800, exercise_min: 25, stand_hours: 10, ...GOALS },
]
const WORKOUTS = [
  row(1, 'Running', 45.5),
  { ...row(2, 'Cycling', 60, 'Strava'), date: '2026-06-08T07:00:00+08:00' },
]
const SAVED_STRAVA_VIEW = {
  id: 'sv1',
  title: 'Strava Cycling',
  query: { tab: 'workouts', activityType: 'Cycling', source: 'Strava' },
}

const gate = () => {
  let resolve!: () => void
  return { promise: new Promise<void>((r) => (resolve = r)), resolve }
}
type GateKey = 'workouts' | 'volume' | 'steps' | 'sleep' | 'page-2' | 'page-3' | `day:${string}`

const freshMock = () => ({
  coverageStart: '2026-05-01',
  coverageEnd: '2026-06-30',
  version: '',
  savedViews: [] as { id: string; title: string; query: Record<string, string> }[],
  workouts: WORKOUTS,
  pages: {} as Record<string, WorkoutsPage>,
  dayPages: {} as Record<string, WorkoutsPage>,
  filters: null as ((params: URLSearchParams) => WorkoutFilters) | null,
  stepsValue: 7600,
  fail: new Set<string>(),
  gates: {} as Partial<Record<GateKey, ReturnType<typeof gate>>>,
})
let mock = freshMock()
let user: ReturnType<typeof userEvent.setup>
const withVersion = <T extends object>(b: T) =>
  mock.version ? { ...b, resource: { dataset_version_id: mock.version } } : b
const release = (...ks: GateKey[]) =>
  act(async () => {
    for (const k of ks) {
      mock.gates[k]?.resolve()
      delete mock.gates[k]
    }
  })

const server = setupServer(
  http.get('/health', () => json({ status: 'ok' })),
  http.get('/api/saved-views', () => json(mock.savedViews)),
  http.get('/api/status', () =>
    mock.fail.has('status')
      ? fail500()
      : json({
          readiness: 'ready',
          dataset: {
            ...(mock.version && { id: mock.version }),
            coverage_start: mock.coverageStart,
            coverage_end: mock.coverageEnd,
          },
        }),
  ),
  http.get(`${DASHBOARD}summary`, () => json(withVersion({ days: RING_DAYS }))),
  http.get(`${DASHBOARD}workouts`, async ({ request }) => {
    const p = new URL(request.url).searchParams
    const [start, cursor] = [p.get('start'), p.get('cursor')]
    if (start && start === p.get('end')) {
      const dayKey = cursor ? `${start}:${cursor}` : start
      await mock.gates[`day:${dayKey}`]?.promise
      return mock.fail.has(dayKey)
        ? fail500()
        : json(withVersion(mock.dayPages[dayKey] ?? workoutPage([])))
    }
    if (cursor === 'page-2' || cursor === 'page-3') {
      await mock.gates[cursor]?.promise
      return json(withVersion(mock.pages[cursor] ?? workoutPage([])))
    }
    await mock.gates.workouts?.promise
    if (mock.fail.has('workouts')) return fail500()
    const [type, source] = [p.get('activity_type'), p.get('source')]
    const rows = mock.workouts.filter(
      (r) => (!type || r.activity_type === type) && (!source || r.source_name === source),
    )
    return json(
      withVersion(workoutPage(rows, mock.pages['page-2'] ? 'page-2' : null, mock.filters?.(p))),
    )
  }),
  http.get(`${DASHBOARD}volume`, async ({ request }) => {
    await mock.gates.volume?.promise
    const p = new URL(request.url).searchParams
    const sessions = p.get('activity_type') || p.get('source') ? 17 : 42
    const granularity = p.get('granularity') === 'month' ? 'month' : 'week'
    const totals = {
      sessions,
      duration_minutes: sessions * 10,
      distance_meters: 8500,
      energy_kj: 2500,
    }
    return json(
      withVersion({
        granularity,
        totals,
        series: [{ bucket: granularity === 'month' ? '2026-06' : '2026-W23', ...totals }],
        by_activity: [],
      }),
    )
  }),
  http.get(`${DASHBOARD}steps`, async () => {
    await mock.gates.steps?.promise
    return json(withVersion(trend('Steps', 'count', 'day', '2026-06-06', mock.stepsValue)))
  }),
  http.get(`${DASHBOARD}heart`, () => json(trend('Resting HR', 'bpm', 'week', '2026-W23', 51))),
  http.get(`${DASHBOARD}sleep`, async () => {
    await mock.gates.sleep?.promise
    return mock.fail.has('sleep')
      ? fail500()
      : json(trend('Sleep', 'hours', 'day', '2026-06-05', 7.5))
  }),
  http.get(`${DASHBOARD}sleep/stages`, () =>
    json({ total_asleep_hours: 7.5, stages_hours: {}, stage_data_available: true, message: 'OK' }),
  ),
  http.get(`${DASHBOARD}capabilities`, () =>
    json(
      withVersion({ capabilities: [{ name: 'resting_hr', present: true, state: 'available' }] }),
    ),
  ),
)

const requests: URL[] = []
const paths = () => requests.map((u) => u.pathname).sort()
const paramMap = () =>
  Object.fromEntries(requests.map((u) => [u.pathname, Object.fromEntries(u.searchParams)]))
const byPath = (p: string) => requests.filter((u) => u.pathname === p)
const clearRequests = () => (requests.length = 0)

beforeAll(() => {
  server.listen({ onUnhandledRequest: 'error' })
  server.events.on('request:start', ({ request }) => {
    const u = new URL(request.url)
    if (u.pathname.startsWith(DASHBOARD) || u.pathname === '/api/status') requests.push(u)
  })
})
beforeEach(() => {
  mock = freshMock()
  user = userEvent.setup()
  clearRequests()
})
afterEach(() => {
  server.resetHandlers()
  window.history.replaceState({}, '', '/')
  vi.restoreAllMocks()
})
afterAll(() => server.close())

const button = (name: string | RegExp) => screen.getByRole('button', { name })
const click = (name: string | RegExp) => user.click(button(name))
const region = (name: RegExp) => screen.getByRole('region', { name })
const coverage = () => screen.getByLabelText('Imported data coverage')
const findCoverage = () => screen.findByLabelText('Imported data coverage')
const sourceSelect = () => screen.getByLabelText('Filter workouts by source') as HTMLSelectElement
const selectSource = (v: string) => user.selectOptions(sourceSelect(), v)
const ringSelect = () =>
  within(region(/Activity Rings/)).getByLabelText('Activity rings date') as HTMLSelectElement
const pickRing = (d: string) => user.selectOptions(ringSelect(), d)
const loading = (p: string) => screen.queryByTestId(`panel-loading-${p}`)
const waitIdle = () =>
  waitFor(() => {
    expect(screen.queryAllByTestId(/^panel-loading-/)).toHaveLength(0)
    expect(screen.queryAllByText('Loading chart…')).toHaveLength(0)
  })
const waitSettled = async () => {
  await findCoverage()
  await waitIdle()
}
const waitCursor = (c: string) =>
  waitFor(() => expect(requests.some((u) => u.searchParams.get('cursor') === c)).toBe(true))
const expectWorkoutOnly = (p: Record<string, string>) => {
  expect(paths()).toEqual([`${DASHBOARD}volume`, `${DASHBOARD}workouts`])
  expect(paramMap()).toEqual({
    [`${DASHBOARD}workouts`]: p,
    [`${DASHBOARD}volume`]: { ...p, granularity: 'week' },
  })
}
const expectDatePanelsIntact = () => {
  expect(within(region(/Activity Rings/)).getByText('1,800 / 2,500 kJ')).toBeInTheDocument()
  expect(ringSelect().value).toBe('2026-06-03')
  expect(within(region(/Daily Steps/)).getByText('7,600 steps')).toBeInTheDocument()
  expect(within(region(/Resting Heart Rate/)).getByText('51 bpm')).toBeInTheDocument()
  expect(within(region(/Sleep Interval Coverage/)).getByText('7 h 30 min')).toBeInTheDocument()
  expect(
    within(region(/Measured Sleep Stages/)).getByText('Measured asleep time: 7.5 h'),
  ).toBeInTheDocument()
  expect(within(region(/Metric Availability/)).getByText(/Resting HR/)).toHaveTextContent(
    'Resting HR ✓ Available',
  )
  for (const p of ['summary', 'steps', 'heart', 'sleep', 'sleepStages', 'capabilities'])
    expect(loading(p)).not.toBeInTheDocument()
}

describe('DashboardView request lifecycle isolation', () => {
  it('fetches only workouts and volume on same-period filters, clear, saved view, popstate, and Reset while masking on commit', async () => {
    mock.savedViews = [SAVED_STRAVA_VIEW]
    const checks: boolean[] = []
    const has = (r: RegExp, t: string) =>
      Boolean(screen.queryByRole('region', { name: r }) && within(region(r)).queryByText(t))
    const onRender = () => {
      if (
        !mock.gates.workouts ||
        screen.queryByRole('button', { name: /^Running/ })?.getAttribute('aria-pressed') !== 'true'
      )
        return
      const stale =
        has(/Recent Workouts/, '60 min') ||
        has(/Recent Workouts/, '46 min') ||
        has(/Training Volume/, '42')
      checks.push(
        !stale && has(/Activity Rings/, '1,800 / 2,500 kJ') && has(/Daily Steps/, '7,600 steps'),
      )
    }
    render(
      <Profiler id="filter-mask" onRender={onRender}>
        <DashboardView />
      </Profiler>,
    )
    await waitSettled()
    await screen.findByRole('button', { name: 'Strava Cycling' })
    await pickRing('2026-06-03')

    mock.gates = { workouts: gate(), volume: gate() }
    clearRequests()
    await click(/Running 1/)
    expect(checks.length).toBeGreaterThan(0)
    expect(checks.every(Boolean)).toBe(true)
    expect(loading('workouts')).toBeInTheDocument()
    expect(loading('volume')).toBeInTheDocument()
    expectDatePanelsIntact()
    await waitFor(() => expect(requests).toHaveLength(2))
    expectWorkoutOnly({ activity_type: 'Running' })
    await release('workouts', 'volume')
    await waitIdle()
    expect(within(region(/Training Volume/)).getByText('17')).toBeInTheDocument()
    expectDatePanelsIntact()

    const pop = () =>
      act(async () => {
        window.history.replaceState({}, '', '?tab=workouts')
        window.dispatchEvent(new PopStateEvent('popstate'))
      })
    const reset = async () => {
      await selectSource('Strava')
      await waitIdle()
      clearRequests()
      await click('Reset')
    }
    const steps: [() => Promise<void>, Record<string, string>][] = [
      [() => selectSource('Strava'), { activity_type: 'Running', source: 'Strava' }],
      [() => click('Clear workout filters'), {}],
      [() => click('Strava Cycling'), { activity_type: 'Cycling', source: 'Strava' }],
      [pop, {}],
      [reset, {}],
    ]
    for (const [run, expected] of steps) {
      clearRequests()
      await run()
      await waitIdle()
      expectWorkoutOnly(expected)
      expectDatePanelsIntact()
    }
  })

  it('refreshes all 8 panels on new dates or saved period with date-only params on 6 endpoints, full filters on 2, and no status refetch', async () => {
    window.history.replaceState({}, '', '?tab=workouts&activity_type=Running&source=Apple+Watch')
    const query = {
      tab: 'workouts',
      start: '2026-05-01',
      end: '2026-05-31',
      activityType: 'Cycling',
      source: 'Strava',
    }
    mock.savedViews = [{ id: 'sv_may', title: 'May Strava', query }]
    const [runningFilters, cyclingFilters] = [
      { activity_type: 'Running', source: 'Apple Watch' },
      { activity_type: 'Cycling', source: 'Strava' },
    ]
    const mapFor = (d: Record<string, string>, f: Record<string, string>, status = false) => ({
      ...(status ? { '/api/status': {} } : {}),
      ...Object.fromEntries(PANEL_PATHS.map((p) => [p, d])),
      [`${DASHBOARD}steps`]: { ...d, granularity: 'day' },
      [`${DASHBOARD}heart`]: { ...d, granularity: 'week' },
      [`${DASHBOARD}sleep`]: { ...d, granularity: 'day' },
      [`${DASHBOARD}workouts`]: { ...d, ...f },
      [`${DASHBOARD}volume`]: { ...d, ...f, granularity: 'week' },
    })
    render(<DashboardView />)
    await waitSettled()
    await screen.findByRole('button', { name: 'May Strava' })
    expect(paths()).toEqual([...PANEL_PATHS, '/api/status'])
    expect(paramMap()).toEqual(mapFor({}, runningFilters, true))
    await pickRing('2026-06-03')

    const checkFull = async (
      label: string,
      d: Record<string, string>,
      f: Record<string, string>,
    ) => {
      clearRequests()
      await click(label)
      await waitFor(() => expect(requests).toHaveLength(8))
      await waitIdle()
      expect(paths()).toEqual(PANEL_PATHS)
      expect(paramMap()).toEqual(mapFor(d, f))
    }
    await checkFull(
      'Latest 7 data days',
      { start: '2026-06-24', end: '2026-06-30' },
      runningFilters,
    )
    expect(ringSelect().value).toBe('2026-06-05')
    await checkFull('May Strava', { start: '2026-05-01', end: '2026-05-31' }, cyclingFilters)
  })

  it('preserves pending date-only successes and failures across workout filter changes', async () => {
    mock.gates = { steps: gate(), sleep: gate() }
    mock.stepsValue = 9420
    mock.fail.add('sleep')
    const runFilter = async (fn: () => Promise<void>, expected: Record<string, string>) => {
      clearRequests()
      await fn()
      await waitFor(() => expect(loading('workouts') || loading('volume')).toBeNull())
      expectWorkoutOnly(expected)
    }
    render(<DashboardView />)
    await screen.findByRole('button', { name: /Running 1/ })
    await runFilter(() => click(/Running 1/), { activity_type: 'Running' })
    await runFilter(() => selectSource('Apple Watch'), {
      activity_type: 'Running',
      source: 'Apple Watch',
    })
    expect(loading('steps')).toBeInTheDocument()
    expect(loading('sleep')).toBeInTheDocument()

    await release('steps', 'sleep')
    const [stepsEl, sleepEl] = [region(/Daily Steps/), region(/Sleep Interval Coverage/)]
    expect(await within(stepsEl).findByText('9,420 steps')).toBeInTheDocument()
    expect(await within(sleepEl).findByRole('alert')).toHaveTextContent(/Could not load sleep/i)

    await runFilter(() => click('Clear workout filters'), {})
    expect(within(stepsEl).getByText('9,420 steps')).toBeInTheDocument()
    expect(within(sleepEl).getByRole('alert')).toHaveTextContent(/Could not load sleep/i)
  })

  it('finds activity types and sources beyond page one and keeps their counts when filtering', async () => {
    const running = row(21, 'Running', 26)
    const older = row(8, 'Rowing', 17, 'Strava')
    server.use(
      http.get(`${DASHBOARD}workouts`, ({ request }) => {
        const params = new URL(request.url).searchParams
        if (params.has('cursor')) return json(workoutPage([older]))
        const rowing = params.get('activity_type') === 'Rowing'
        const watch = params.get('source') === 'Apple Watch'
        return json({
          ...workoutPage(
            rowing ? (watch ? [] : [older]) : [running],
            !rowing && !watch ? 'p2' : null,
          ),
          filters: {
            activity_counts: { Running: 1, Rowing: Number(!watch) },
            sources: ['Strava', 'Apple Watch'],
            all_activities: watch ? 1 : 2,
            total: rowing ? Number(!watch) : watch ? 1 : 2,
            truncated: false,
          },
        })
      }),
    )
    render(<DashboardView />)
    await waitSettled()
    expect(button('Rowing 1')).toBeEnabled()
    expect(button('All 2')).toHaveAttribute('aria-pressed', 'true')
    expect(within(sourceSelect()).getByRole('option', { name: 'Strava' })).toBeVisible()
    expect(screen.queryByText(/counts reflect loaded rows/i)).toBeNull()
    expect(screen.getByText('1 of 2 workouts loaded')).toBeVisible()
    expect(screen.getByLabelText('Workout journal summary')).toHaveTextContent(
      'Latest 1 of 2 workouts',
    )
    expect(screen.queryByText('17 min')).toBeNull()
    clearRequests()
    await click('Rowing 1')
    expect(await screen.findByText('17 min')).toBeVisible()
    expectWorkoutOnly({ activity_type: 'Rowing' })
    expect(button('Running 1')).toBeVisible()
    expect(button('All 2')).toHaveAttribute('aria-pressed', 'false')
    await selectSource('Apple Watch')
    expect(await screen.findByText(/No workouts match this scope/)).toBeVisible()
    expect(button('Rowing 0')).toHaveAttribute('aria-pressed', 'true')
    await click('All 1')
    expect(await screen.findByText('26 min')).toBeVisible()
    await selectSource('')
    await screen.findByText('1 of 2 workouts loaded')
    await click('Load more workouts')
    expect(await screen.findByText('17 min')).toBeVisible()
    expect(button('All 2')).toBeVisible()
    expect(button('Rowing 1')).toBeVisible()
  })

  it('keeps a long activity list compact and makes the range limit clear', async () => {
    const names = ['Cycling', 'Yoga', 'Swimming', 'Walking', 'Running', 'Climbing', 'Rowing']
    server.use(
      http.get(`${DASHBOARD}workouts`, ({ request }) => {
        const activity = new URL(request.url).searchParams.get('activity_type')
        return json({
          ...workoutPage([row(9, activity || 'Running', 29)], activity ? null : 'next'),
          filters: {
            activity_counts: Object.fromEntries(names.map((name) => [name, 1])),
            sources: ['Apple Watch'],
            all_activities: 1150,
            total: activity ? 1 : 1150,
            truncated: true,
          },
        })
      }),
    )
    render(<DashboardView />)
    await waitSettled()
    const activity = screen.getByRole('combobox', { name: 'Filter workouts by type' })
    expect(screen.getByText('1 of 1,150 workouts loaded')).toBeVisible()
    expect(screen.getByText(/Some filters.*shorter period/i)).toBeVisible()
    expect(within(activity).getByRole('option', { name: 'All activities (1,150)' })).toBeVisible()
    expect(within(activity).getByRole('option', { name: 'Rowing (1)' })).toBeVisible()
    clearRequests()
    await user.selectOptions(activity, 'Rowing')
    await waitIdle()
    expectWorkoutOnly({ activity_type: 'Rowing' })
    expect(activity).toHaveValue('Rowing')
    expect(activity).toHaveFocus()
    await user.selectOptions(activity, '')
    await screen.findByText('1 of 1,150 workouts loaded')
    expect(activity).toHaveValue('')
  })

  it('announces paging and puts keyboard focus on the first new workout unless the reader moved on', async () => {
    mock.pages = {
      'page-2': workoutPage([row(10, 'Walking', 22), row(11, 'Cycling', 21)], 'page-3'),
      'page-3': workoutPage([row(12, 'Yoga', 35)]),
    }
    mock.gates = { 'page-2': gate(), 'page-3': gate() }
    render(<DashboardView />)
    await waitSettled()
    clearRequests()
    const more = button('Load more workouts')
    more.focus()
    await user.keyboard('{Enter}')
    await waitCursor('page-2')
    expect(more).toHaveFocus()
    expect(more).toHaveAttribute('aria-disabled', 'true')
    expect(more).toHaveAttribute('aria-busy', 'true')
    expect(screen.getByText('Loading more workouts…')).toHaveAttribute('role', 'status')
    expect(screen.getByText('46 min')).toBeVisible()
    await user.keyboard('{Enter}')
    await release('page-2')
    await waitFor(() => expect(button(/5 Jun 2026.*Walking/)).toHaveFocus())
    expect(more).toHaveAttribute('aria-disabled', 'false')
    expect(screen.queryByText('Loading more workouts…')).toBeNull()
    expect(paths()).toEqual([`${DASHBOARD}workouts`])

    more.focus()
    await user.keyboard(' ')
    await waitCursor('page-3')
    sourceSelect().focus()
    await release('page-3')
    expect(await screen.findByText('35 min')).toBeVisible()
    expect(more).not.toBeInTheDocument()
    expect(sourceSelect()).toHaveFocus()
  })

  it('retries only failed panels independently while keeping healthy panels, ring day, and pending pagination intact', async () => {
    mock.fail.add('status').add('sleep')
    mock.workouts = [WORKOUTS[0]!]
    mock.pages = {
      'page-2': workoutPage([row(10, 'Walking', 22)], 'page-3'),
      'page-3': workoutPage([row(11, 'Hiking', 35)]),
    }
    mock.gates['page-3'] = gate()
    render(<DashboardView />)
    await screen.findByText('46 min')
    await waitIdle()
    expect(screen.getByText(/Could not load:.*sleep.*import status/i)).toBeInTheDocument()
    await click('Load more workouts')
    await screen.findByText('22 min')
    await pickRing('2026-06-03')
    await click('Load more workouts')
    await waitCursor('page-3')

    mock.fail.clear()
    clearRequests()
    await click('Retry unavailable panels')
    await waitSettled()
    expect(paths()).toEqual([`${DASHBOARD}sleep`, '/api/status'])
    expect(screen.queryByText('Retry unavailable panels')).not.toBeInTheDocument()
    expect(within(region(/Sleep Interval Coverage/)).getByText('7 h 30 min')).toBeInTheDocument()
    expect(within(region(/Activity Rings/)).getByText('1,800 / 2,500 kJ')).toBeInTheDocument()
    await release('page-3')
    expect(await screen.findByText('35 min')).toBeInTheDocument()
    expect(screen.getByText('46 min')).toBeInTheDocument()
    expect(screen.getByText('22 min')).toBeInTheDocument()
  })

  it('retries failed workouts without reloading volume or other healthy panels', async () => {
    mock.fail.add('workouts')
    render(<DashboardView />)
    await screen.findByText(/Could not load: workouts/i)
    await waitIdle()
    await pickRing('2026-06-03')
    mock.fail.clear()
    clearRequests()
    await click('Retry unavailable panels')
    await screen.findByText('46 min')
    await waitIdle()
    expect(paths()).toEqual([`${DASHBOARD}workouts`])
    expect(within(region(/Activity Rings/)).getByText('1,800 / 2,500 kJ')).toBeInTheDocument()
  })

  it('ignores stale workout list successes, failures, and pagination across filter changes and unmount', async () => {
    type PendingRequest = {
      cursor: string | undefined
      signal: AbortSignal
      resolve: (p: WorkoutsPage) => void
      reject: (e: Error) => void
    }
    const pending: PendingRequest[] = []
    vi.spyOn(dashboardApi, 'fetchWorkouts').mockImplementation(
      (_s, cursor, signal) =>
        new Promise((resolve, reject) =>
          pending.push({ cursor, signal: signal!, resolve, reject }),
        ),
    )
    // Await nth() outside act(): waitFor switches the act environment off while it polls, so
    // nesting it in act() makes React warn about updates that land during the wait.
    const nth = async (n: number) => {
      await waitFor(() => expect(pending).toHaveLength(n))
      return pending[n - 1]!
    }
    const view = render(<DashboardView />)
    const initial = await nth(1)
    await act(async () => initial.resolve(workoutPage(WORKOUTS, 'page-2')))
    await screen.findByRole('button', { name: /Running 1/ })
    await click('Load more workouts')
    expect((await nth(2)).cursor).toBe('page-2')

    const superseding = [
      () => click(/Running 1/),
      () => selectSource('Strava'),
      () => selectSource(''),
    ]
    for (const [i, run] of superseding.entries()) {
      await run()
      await nth(i + 3)
      expect(pending[i + 1]!.signal.aborted).toBe(true)
    }
    await act(async () => pending[4]!.resolve(workoutPage([row(1, 'Running', 33)])))
    expect(await screen.findByText('33 min')).toBeInTheDocument()

    await act(async () => {
      pending[1]!.resolve(workoutPage([row(99, 'Stale Page Row', 88)]))
      pending[2]!.resolve(workoutPage([row(98, 'Running', 99)]))
      pending[3]!.reject(new Error('stale workout failure'))
    })
    expect(screen.getByText('33 min')).toBeInTheDocument()
    for (const h of ['Stale Page Row', '99 min', /Could not load:?.*workouts/i])
      expect(screen.queryByText(h)).not.toBeInTheDocument()

    await click(/^All(?:\s+\d+)?$/)
    const lastRequest = await nth(6)
    view.unmount()
    expect(lastRequest.signal.aborted).toBe(true)
    await act(async () => lastRequest.reject(new Error('late unmount failure')))
  })

  it('fetches fresh import status and coverage after remounting', async () => {
    const first = render(<DashboardView />)
    expect(await findCoverage()).toHaveTextContent('1 May 2026 to 30 Jun 2026')
    expect(byPath('/api/status')).toHaveLength(1)
    first.unmount()

    mock.coverageEnd = '2026-07-15'
    render(<DashboardView />)
    expect(await findCoverage()).toHaveTextContent('1 May 2026 to 15 Jul 2026')
    expect(byPath('/api/status')).toHaveLength(2)

    await waitIdle()
    clearRequests()
    await click('Latest 7 data days')
    await waitFor(() => expect(requests).toHaveLength(8))
    requests.forEach((r) =>
      expect([r.searchParams.get('start'), r.searchParams.get('end')]).toEqual([
        '2026-07-09',
        '2026-07-15',
      ]),
    )
  })

  it('does not strand pending work on same-scope actions and clears journal day without refetching', async () => {
    mock.savedViews = [{ id: 'sv_default', title: 'Default View', query: { tab: 'workouts' } }]
    mock.pages['page-2'] = workoutPage([row(10, 'Walking', 22)])
    mock.gates = { steps: gate(), workouts: gate(), volume: gate(), 'page-2': gate() }
    render(<DashboardView />)
    await screen.findByRole('button', { name: 'Default View' })
    await findCoverage()

    clearRequests()
    for (const t of ['Reset', /^All(?:\s+\d+)?$/, 'Default View'] as const) await click(t)
    expect(requests).toHaveLength(0)
    await release('steps', 'workouts', 'volume')
    await waitIdle()
    expect(within(region(/Daily Steps/)).getByText('7,600 steps')).toBeInTheDocument()

    for (const name of ['Reset', 'Default View']) {
      await user.click(document.querySelector<HTMLButtonElement>('button[data-day="2026-06-05"]')!)
      expect(button('All days')).toBeInTheDocument()
      clearRequests()
      await click(name)
      expect(screen.queryByText('All days')).not.toBeInTheDocument()
      expect(requests).toHaveLength(0)
    }

    await click('Load more workouts')
    await waitCursor('page-2')
    await click('Reset')
    await release('page-2')
    expect(await screen.findByText('22 min')).toBeInTheDocument()

    mock.gates = { steps: gate(), workouts: gate() }
    await click('Latest 7 data days')
    clearRequests()
    await click('Latest 7 data days')
    expect(requests).toHaveLength(0)
    await release('steps', 'workouts')
    await waitIdle()
    expect(within(region(/Daily Steps/)).getByText('7,600 steps')).toBeInTheDocument()
  })

  it('refreshes status and steps without showing a new workout under old coverage when dataset_version_id changes while mounted', async () => {
    mock.version = 'ds_first'
    let sawNewUnderOld = false
    const onRender = () => {
      const text = screen.queryByLabelText('Imported data coverage')?.textContent ?? ''
      if (screen.queryByText('77 min') && text.includes('1 May 2026')) sawNewUnderOld = true
    }
    render(
      <Profiler id="import-switch" onRender={onRender}>
        <DashboardView />
      </Profiler>,
    )
    await waitSettled()
    expect(coverage()).toHaveTextContent('1 May 2026 to 30 Jun 2026')

    mock.version = 'ds_new'
    mock.coverageStart = '2026-04-01'
    mock.stepsValue = 14320
    mock.workouts = [{ ...row(99, 'Cycling', 77, 'Strava'), date: '2026-06-09T07:00:00+08:00' }]
    clearRequests()
    await selectSource('Strava')

    await waitFor(() => {
      expect(coverage()).toHaveTextContent('1 Apr 2026 to 30 Jun 2026')
      expect(within(region(/Daily Steps/)).getByText('14,320 steps')).toBeInTheDocument()
      expect(screen.getByText('77 min')).toBeInTheDocument()
    })
    await waitIdle()
    expect(sawNewUnderOld).toBe(false)
    expect(sourceSelect().value).toBe('Strava')
    expect(
      screen.getByRole('status', { name: 'Active workout and training volume filters' }),
    ).toHaveTextContent('Strava')

    expect(paths()).toEqual(
      [...PANEL_PATHS, '/api/status', `${DASHBOARD}workouts`, `${DASHBOARD}volume`].sort(),
    )
    for (const p of [`${DASHBOARD}workouts`, `${DASHBOARD}volume`]) {
      expect(byPath(p).at(-1)?.searchParams.get('source')).toBe('Strava')
    }
  })

  it('clears saved-route cues when a new dataset version reuses the same workout IDs without routes', async () => {
    mock.version = 'ds_opt_in'
    mock.workouts = [{ ...WORKOUTS[0]!, has_saved_route: true }, WORKOUTS[1]!]
    render(<DashboardView />)
    await waitSettled()
    expect(button('5 Jun 2026, 7:00 am · Running')).toHaveAccessibleDescription('GPS route')

    mock.version = 'ds_opt_out'
    mock.workouts = [WORKOUTS[0]!, WORKOUTS[1]!]
    await selectSource('Apple Watch')

    await waitFor(() => {
      expect(button('5 Jun 2026, 7:00 am · Running')).not.toHaveAttribute('aria-describedby')
    })
    await waitIdle()
    expect(screen.queryByText('GPS route')).not.toBeInTheDocument()
  })

  it('keeps saved views open on WebKit focusin to enclosing main between pointerdown and click, while outside interactions still close it', async () => {
    mock.savedViews = [SAVED_STRAVA_VIEW]
    render(
      <main id="content" tabIndex={-1}>
        <DashboardView />
      </main>,
    )
    await waitSettled()
    const main = screen.getByRole('main')
    const summary = screen
      .getByText('Saved views', { selector: 'summary span' })
      .closest('summary')!
    const details = summary.closest('details') as HTMLDetailsElement
    const open = async () => {
      await user.click(summary)
      act(() => screen.getByLabelText('Saved view name').focus())
    }

    await open()
    const savedBtn = button('Strava Cycling')
    fireEvent.pointerDown(savedBtn)
    act(() => main.focus())
    expect(details.open).toBe(true)

    clearRequests()
    fireEvent.click(savedBtn)
    expect(details.open).toBe(false)
    expect(summary).toHaveFocus()
    await waitIdle()
    expectWorkoutOnly({ activity_type: 'Cycling', source: 'Strava' })

    for (const dismiss of [
      () => act(() => button('Reset').focus()),
      () => fireEvent.pointerDown(button('Reset')),
      () => fireEvent.pointerDown(main),
    ]) {
      await open()
      dismiss()
      expect(details.open).toBe(false)
    }
  })
})

describe('DashboardView day journal explicit load', () => {
  const dayBtn = (day: string, root: ParentNode = document) =>
    root.querySelector<HTMLButtonElement>(`[data-day="${day}"]`)!
  const journal = () => region(/^Recent Workouts/)
  const summary = (root: HTMLElement = journal()) =>
    within(root).getByLabelText('Workout journal summary')
  const workoutTable = (root: HTMLElement = journal()) =>
    within(root).getByRole('region', { name: /Recent workouts table/ })
  const typeFilters = (root: HTMLElement = journal()) =>
    within(root).getByRole('group', { name: 'Filter workouts by type' })
  const dayActionBar = (root: HTMLElement = journal()) => {
    const heading = within(root).queryByText(/^Selected day:/, { selector: 'span' })
    let current = heading?.parentElement ?? null
    while (current && current !== root && !current.querySelector('button')) {
      current = current.parentElement
    }
    return current && current !== root ? current : null
  }
  const pagerBar = (statusName: string, root: HTMLElement = journal()) =>
    within(root).queryByRole('status', { name: statusName })?.parentElement ?? null
  const qBtn = (name: string | RegExp) => screen.queryByRole('button', { name })
  const qDayAction = (name: string, root: HTMLElement = journal()) => {
    const bar = dayActionBar(root)
    return (
      (bar ? within(bar).queryByRole('button', { name }) : null) ??
      within(root).queryByText(name, { selector: 'button,[role="button"]' })
    )
  }
  const dayAction = (name: string, root: HTMLElement = journal()) =>
    within(dayActionBar(root) ?? root).getByRole('button', { name })
  const dayMore = (root: HTMLElement = journal()) =>
    within(pagerBar('Selected day workout pages', root) ?? root).getByRole('button', {
      name: 'Load more for this day',
    })
  const qDayMore = (root: HTMLElement = journal()) => {
    const bar = pagerBar('Selected day workout pages', root)
    return (
      (bar ? within(bar).queryByRole('button', { name: 'Load more for this day' }) : null) ??
      within(root).queryByText('Load more for this day', { selector: 'button,[role="button"]' })
    )
  }
  const loadDay = async (day: string, root: HTMLElement = journal()) => {
    await user.click(dayBtn(day, root))
    await user.click(dayAction('Load this day', root))
  }
  const focusKey = async (element: HTMLElement, key = '{Enter}') => {
    act(() => {
      element.focus()
    })
    await user.keyboard(key)
  }
  const ids = (root: HTMLElement = journal()) =>
    [...workoutTable(root).querySelectorAll<HTMLElement>('[data-workout-id]')].map((element) =>
      Number(element.getAttribute('data-workout-id')),
    )
  const at = (
    id: number,
    activityType: string,
    dayTime: string,
    durationMinutes: number | null,
    distanceMeters = 8500,
    energyKj = 2000,
  ) => ({
    ...row(id, activityType, durationMinutes ?? 0),
    date: `2026-06-${dayTime}:00+08:00`,
    duration_minutes: durationMinutes,
    avg_heart_rate: durationMinutes === null ? null : 140,
    distance_meters: durationMinutes === null ? null : distanceMeters,
    energy_burned_kj: durationMinutes === null ? null : energyKj,
  })
  const meta = (
    activityCounts: Record<string, number>,
    total: number,
    sources = ['Apple Watch', 'Strava'],
  ) => ({
    activity_counts: activityCounts,
    sources,
    all_activities: Object.values(activityCounts).reduce((sum, count) => sum + count, 0),
    total,
    truncated: false,
  })
  const expectDayReq = (expectedParams: Record<string, string>) => {
    expect(paths()).toEqual([`${DASHBOARD}workouts`])
    expect(Object.fromEntries(requests[0]!.searchParams)).toEqual(expectedParams)
  }

  it('enforces local selection, eligibility, 52 tied-timestamp boundary paging (1/50/52), filters, and All days restore', async () => {
    const rows = Array.from({ length: 52 }, (_, i) =>
      at(200 - i, 'Running', '05T07:00', 10, 1000, 500),
    )
    const d4 = [
      at(21, 'Running', '04T18:00', 30, 5000, 1200),
      at(22, 'Running', '04T07:00', 20, 3000, 800),
    ]
    mock.workouts = [WORKOUTS[1]!, rows[0]!]
    mock.filters = (p) => meta({ Cycling: 1, Running: 60 }, p.get('activity_type') ? 60 : 61)
    mock.pages['page-2'] = workoutPage([at(400, 'Running', '03T08:00', 35)])
    mock.dayPages = {
      '2026-06-05': workoutPage(
        rows.slice(0, 50),
        'day-p2',
        meta({ Running: 52 }, 52, ['Apple Watch']),
      ),
      '2026-06-05:day-p2': workoutPage(rows.slice(50)),
      '2026-06-04': workoutPage(d4, null, meta({ Running: 2 }, 2, ['Apple Watch'])),
    }
    render(<DashboardView />)
    await waitSettled()
    const journalEl = journal()
    const volumeEl = region(/Training Volume/)
    const stepsEl = region(/Daily Steps/)
    let summaryEl = summary(journalEl)
    const url0 = window.location.search
    clearRequests()

    for (const d of ['2026-06-08', '2026-06-06']) {
      await user.click(dayBtn(d, journalEl))
      expect(qDayAction('Load this day', journalEl)).toBeNull()
    }
    expect(summaryEl).toHaveTextContent('0')
    let loadDayBtn!: HTMLElement
    for (const [d, re] of [
      ['2026-06-04', /—.*—.*—.*—/],
      ['2026-06-05', /loaded/i],
    ] as const) {
      await user.click(dayBtn(d, journalEl))
      loadDayBtn = dayAction('Load this day', journalEl)
      expect(loadDayBtn).toBeEnabled()
      expect(qDayMore(journalEl)).toBeNull()
      expect(summaryEl).toHaveTextContent(re)
    }
    expect([ids(journalEl), requests.length, window.location.search]).toEqual([[200], 0, url0])

    // 52 identical-timestamp workouts across boundary: 1 -> 50 -> 52 with ordered distinct ids.
    await user.click(loadDayBtn)
    expect(
      await waitFor(() => {
        const current = ids(journalEl)
        expect(current).toHaveLength(50)
        return current
      }),
    ).toEqual(rows.slice(0, 50).map((w) => w.id))
    expectDayReq({ start: '2026-06-05', end: '2026-06-05' })
    expect(dayBtn('2026-06-05', journalEl)).toHaveAttribute('data-day-state', 'workout-partial')
    expect(summaryEl).toBeVisible()
    expect(summaryEl).toHaveTextContent(/50.*500 min.*50 km.*25,000 kJ/)
    expect(summaryEl).toHaveTextContent('Loaded 50 of 52')
    expect(within(typeFilters(journalEl)).getByRole('button', { name: 'All 61' })).toBeVisible()
    expect(within(volumeEl).getByText('42')).toBeVisible()

    clearRequests()
    await user.click(dayMore(journalEl))
    expect(
      await waitFor(() => {
        const current = ids(journalEl)
        expect(current).toHaveLength(52)
        return current
      }),
    ).toEqual(rows.map((w) => w.id))
    expectDayReq({ start: '2026-06-05', end: '2026-06-05', cursor: 'day-p2' })
    expect(qDayMore(journalEl)).toBeNull()
    expect(dayBtn('2026-06-05', journalEl)).toHaveAttribute('data-day-state', 'workout')
    expect(summaryEl).toBeVisible()
    expect(summaryEl).toHaveTextContent(/52.*520 min.*52 km.*26,000 kJ/)
    expect(summaryEl).not.toHaveTextContent(/loaded/i)

    clearRequests()
    await user.click(dayAction('All days', journalEl))
    expect([requests.length, ids(journalEl)]).toEqual([0, [2, 200]])
    expect(summaryEl).toHaveTextContent('Latest 2 of 61 workouts')
    await waitFor(() => expect(dayBtn('2026-06-05', journalEl)).toHaveFocus())

    // Filtered day load preserves active filters, volume/steps/filter counts, and period pager.
    await user.click(within(typeFilters(journalEl)).getByRole('button', { name: /Running 60/ }))
    await waitIdle()
    await user.selectOptions(
      within(journalEl.querySelector<HTMLElement>('[data-workout-filters]')!).getByLabelText(
        'Filter workouts by source',
      ),
      'Apple Watch',
    )
    await waitIdle()
    summaryEl = summary(journalEl)
    const url1 = window.location.search
    clearRequests()
    await loadDay('2026-06-04', journalEl)
    const d4Table = await within(journalEl).findByRole('region', { name: /Recent workouts table/ })
    expect(
      within(d4Table).getByRole('button', { name: /4 Jun 2026, 6:00 pm · Running/i }),
    ).toBeVisible()
    expect(
      within(d4Table).getByRole('button', { name: /4 Jun 2026, 7:00 am · Running/i }),
    ).toBeVisible()
    expectDayReq({
      start: '2026-06-04',
      end: '2026-06-04',
      activity_type: 'Running',
      source: 'Apple Watch',
    })
    expect(window.location.search).toBe(url1)
    expect(summaryEl).toHaveTextContent(/Selected day · 4 Jun 2026.*2.*50 min.*8 km.*2,000 kJ/)
    expect(within(volumeEl).getByText('17')).toBeVisible()
    expect(within(stepsEl).getByText('7,600 steps')).toBeVisible()

    clearRequests()
    await user.click(dayAction('All days', journalEl))
    expect(requests).toHaveLength(0)
    const pagesStatus = within(journalEl).getByRole('status', { name: 'Workout pages' })
    expect(pagesStatus).toHaveTextContent('1 of 60')
    await user.click(
      within(pagesStatus.parentElement!).getByRole('button', { name: 'Load more workouts' }),
    )
    await within(workoutTable(journalEl)).findByRole('button', { name: /3 Jun 2026.*Running/ })
    expectDayReq({ activity_type: 'Running', source: 'Apple Watch', cursor: 'page-2' })
    for (const d of ['2026-06-03', '2026-06-02']) {
      await user.click(dayBtn(d, journalEl))
      expect(qDayAction('Load this day', journalEl)).toBeNull()
    }
  })

  it('handles legacy metadata absent, empty observed vs unobserved days, and day load/paging retry', async () => {
    mock.workouts = [WORKOUTS[1]!]
    mock.pages['page-2'] = workoutPage([])
    mock.dayPages = {
      '2026-06-04': workoutPage([at(31, 'Yoga', '04T08:00', null)], 'day-p2'),
      '2026-06-04:day-p2': workoutPage([at(32, 'Running', '04T18:00', 30, 5000, 1200)]),
    }
    mock.fail.add('2026-06-04').add('2026-06-04:day-p2')
    render(<DashboardView />)
    await waitSettled()
    expect(screen.getByText(/filter counts reflect loaded rows/i)).toBeVisible()
    for (const [d, dashes, msg, zero] of [
      ['2026-06-03', 3, /no workouts recorded on 3 Jun 2026/i, true],
      ['2026-06-02', 4, /no workouts and no daily steps, sleep, or ring readings/i, false],
    ] as const) {
      await loadDay(d)
      await waitFor(() => expect(qBtn('Load this day')).toBeNull())
      if (zero) expect(within(summary()).getByText('0')).toBeVisible()
      expect(within(summary()).getAllByText('—')).toHaveLength(dashes)
      expect(within(journal()).getByText(msg)).toHaveAttribute('role', 'status')
    }
    await loadDay('2026-06-04')
    expect(await within(journal()).findByRole('alert')).toBeVisible()
    expect(screen.getByRole('group', { name: 'Activity calendar' })).toBeVisible()
    mock.fail.delete('2026-06-04')
    await user.click(
      within(journal()).getByRole('button', { name: /^(Load this day|Retry\b.*)$/i }),
    )
    await screen.findByRole('button', { name: /4 Jun 2026.*Yoga/ })
    expect(within(summary()).getAllByText('—')).toHaveLength(3)
    expect(summary()).not.toHaveTextContent(/0 min|0 km|0 kJ/)

    await user.click(dayMore())
    expect(await within(journal()).findByRole('alert')).toBeVisible()
    mock.fail.delete('2026-06-04:day-p2')
    await user.click(dayMore())
    await screen.findByRole('button', { name: /4 Jun 2026.*Running/ })
    expect(within(journal()).queryByRole('alert')).toBeNull()
    expect(summary()).toHaveTextContent(/2.*30 min.*5 km.*1,200 kJ/)
    expect(within(summary()).getAllByText('1 of 2 logged')).toHaveLength(3)
    expect(qDayMore()).toBeNull()
    clearRequests()
    await click('All days')
    expect(requests).toHaveLength(0)
  })

  it('aborts stale day requests on switches, All days, filters, and unmount, and resolves dataset conflicts', async () => {
    const pendingRequests: {
      scope: DashboardScope | undefined
      signal: AbortSignal
      resolve: (page: WorkoutsPage) => void
      reject: (error: Error) => void
    }[] = []
    const spy = vi
      .spyOn(dashboardApi, 'fetchWorkouts')
      .mockImplementation(
        (scope, _cursor, signal) =>
          new Promise((resolve, reject) =>
            pendingRequests.push({ scope, signal: signal!, resolve, reject }),
          ),
      )
    // Await nth() outside act(): waitFor switches the act environment off while it polls, so
    // nesting it in act() makes React warn about updates that land during the wait.
    const nth = async (count: number) => {
      await waitFor(() => expect(pendingRequests).toHaveLength(count))
      return pendingRequests[count - 1]!
    }
    const view = render(<DashboardView />)
    const initial = await nth(1)
    await act(async () => initial.resolve(workoutPage([WORKOUTS[1]!], 'p2')))
    await waitSettled()

    await loadDay('2026-06-04')
    const stale4 = await nth(2)
    await loadDay('2026-06-03')
    expect(stale4.signal.aborted).toBe(true)
    const day3 = await nth(3)
    await act(async () => day3.resolve(workoutPage([at(51, 'Hiking', '03T07:00', 25)], 'd3')))
    await screen.findByRole('button', { name: /3 Jun 2026.*Hiking/ })
    await act(async () => stale4.resolve(workoutPage([at(99, 'Yoga', '04T09:00', 88)])))
    expect(screen.queryByText('88 min')).toBeNull()

    await user.click(dayMore())
    const stalePg = await nth(4)
    await click('All days')
    expect(stalePg.signal.aborted).toBe(true)
    await act(async () => stalePg.reject(new Error('stale')))
    expect(within(journal()).queryByRole('alert')).toBeNull()

    await loadDay('2026-06-04')
    const preFilter = await nth(5)
    await selectSource('Strava')
    expect(preFilter.signal.aborted).toBe(true)
    const filtered = await nth(6)
    await act(async () => filtered.resolve(workoutPage([WORKOUTS[1]!], 'sp2')))
    await waitIdle()
    await act(async () => preFilter.resolve(workoutPage([at(98, 'Rowing', '04T09:00', 91)])))
    expect(screen.queryByText('91 min')).toBeNull()

    await loadDay('2026-06-04')
    const unmountReq = await nth(7)
    expect(unmountReq.scope).toMatchObject({
      start: '2026-06-04',
      end: '2026-06-04',
      source: 'Strava',
    })
    view.unmount()
    expect(unmountReq.signal.aborted).toBe(true)
    await act(async () => unmountReq.reject(new Error('unmount')))
    spy.mockRestore()
    window.history.replaceState({}, '', '/')

    // Dataset generation conflict on Load this day refreshes all panels & clears selected day without mixing.
    mock = freshMock()
    mock.version = 'ds_first'
    mock.workouts = [WORKOUTS[1]!]
    mock.pages['page-2'] = workoutPage([])
    mock.dayPages['2026-06-04'] = workoutPage([at(98, 'Running', '04T07:00', 66)])
    let mixed = false
    const onRender = () => {
      if (screen.queryByText('66 min') && coverage().textContent?.includes('1 May 2026'))
        mixed = true
    }
    render(
      <Profiler id="day-conflict" onRender={onRender}>
        <DashboardView />
      </Profiler>,
    )
    await waitSettled()
    await user.click(dayBtn('2026-06-04'))
    mock.version = 'ds_new'
    mock.coverageStart = '2026-04-01'
    mock.stepsValue = 14320
    mock.workouts = [at(99, 'Swimming', '12T07:00', 77)]
    mock.pages = {}
    clearRequests()
    await click('Load this day')
    await waitFor(() => expect(screen.getByText('77 min')).toBeInTheDocument())
    await waitIdle()
    expect(mixed).toBe(false)
    expect(coverage()).toHaveTextContent('1 Apr 2026 to 30 Jun 2026')
    expect(qBtn('All days')).toBeNull()
    expect(paths()).toEqual([...PANEL_PATHS, '/api/status', `${DASHBOARD}workouts`].sort())
  })

  it('keeps keyboard focus stable without stealing and never reuses keys/results on delayed repeat load', async () => {
    mock.workouts = [WORKOUTS[1]!]
    mock.pages['page-2'] = workoutPage([])
    mock.dayPages = {
      '2026-06-04': workoutPage([at(61, 'Running', '04T07:00', 30)], 'd4-p2'),
      '2026-06-04:d4-p2': workoutPage([at(62, 'Walking', '04T12:00', 20)], 'd4-p3'),
      '2026-06-04:d4-p3': workoutPage([at(63, 'Yoga', '04T18:00', 15)]),
    }
    mock.gates = {
      'day:2026-06-04': gate(),
      'day:2026-06-04:d4-p2': gate(),
      'day:2026-06-04:d4-p3': gate(),
    }
    let [checking, sawPrev, stoleFocus] = [false, false, false]
    const waitDay = () =>
      waitFor(() =>
        expect(requests.some((url) => url.searchParams.get('start') === '2026-06-04')).toBe(true),
      )
    const onFocusIn = (event: FocusEvent) => {
      if (checking && (event.target as Element | null)?.getAttribute('data-workout-id') === '61')
        stoleFocus = true
    }
    const onRender = () => {
      if (checking && screen.queryByText('30 min')) sawPrev = true
    }
    document.addEventListener('focusin', onFocusIn, true)
    try {
      render(
        <Profiler id="day-repeat" onRender={onRender}>
          <DashboardView />
        </Profiler>,
      )
      await waitSettled()
      await focusKey(dayBtn('2026-06-04'))
      await focusKey(button('Load this day'))
      await waitDay()
      await release('day:2026-06-04')
      await waitFor(() => expect(button(/4 Jun 2026.*Running/)).toHaveFocus())

      const more = dayMore()
      await focusKey(more)
      await waitCursor('d4-p2')
      expect(more).toHaveFocus()
      expect(more).toHaveAttribute('aria-disabled', 'true')
      expect(more).toHaveAttribute('aria-busy', 'true')
      await release('day:2026-06-04:d4-p2')
      await waitFor(() => expect(button(/4 Jun 2026.*Walking/)).toHaveFocus())

      await focusKey(more, ' ')
      await waitCursor('d4-p3')
      act(() => sourceSelect().focus())
      await release('day:2026-06-04:d4-p3')
      await screen.findByRole('button', { name: /4 Jun 2026.*Yoga/ })
      expect(qDayMore()).toBeNull()
      expect(sourceSelect()).toHaveFocus()

      // Reopening same day after All days during delayed repeat must not reuse key/result or steal focus.
      await focusKey(button('All days'))
      await waitFor(() => expect(dayBtn('2026-06-04')).toHaveFocus())
      mock.dayPages['2026-06-04'] = workoutPage([at(64, 'Swimming', '04T09:00', 41)])
      mock.gates['day:2026-06-04'] = gate()
      clearRequests()
      await user.keyboard('{Enter}')
      checking = true
      await focusKey(button('Load this day'))
      await waitDay()
      expect([sawPrev, stoleFocus]).toEqual([false, false])
      expect(screen.getByText(/Loading workouts for 4 Jun 2026/i)).toBeVisible()
      expect(document.activeElement).not.toBe(document.body)

      act(() => sourceSelect().focus())
      await release('day:2026-06-04')
      await screen.findByRole('button', { name: /4 Jun 2026.*Swimming/ })
      expect([sawPrev, stoleFocus]).toEqual([false, false])
      expect(sourceSelect()).toHaveFocus()
    } finally {
      document.removeEventListener('focusin', onFocusIn, true)
    }
  })

  it('continues a 50-row tied-timestamp boundary day from period cursor page-2 via keyboard and restores period paging on All days', async () => {
    const boundaryRows = Array.from({ length: 52 }, (_, index) =>
      at(250 - index, 'Running', '05T07:00', 10, 1000, 500),
    )
    const olderRow = at(400, 'Walking', '04T08:00', 25, 3000, 700)
    mock.workouts = boundaryRows.slice(0, 50)
    mock.pages['page-2'] = workoutPage([olderRow])
    mock.dayPages['2026-06-05:page-2'] = workoutPage(boundaryRows.slice(50))

    render(<DashboardView />)
    await waitSettled()
    expect(ids()).toEqual(boundaryRows.slice(0, 50).map((workout) => workout.id))
    expect(button('Load more workouts')).toBeVisible()

    clearRequests()
    await user.click(dayBtn('2026-06-05'))
    expect(requests).toHaveLength(0)
    expect(button('Load this day')).toBeEnabled()
    expect(qDayMore()).toBeNull()
    expect(qBtn('Load more workouts')).toBeNull()

    await focusKey(button('Load this day'))
    await waitFor(() => expect(ids()).toHaveLength(52))
    expectDayReq({ start: '2026-06-05', end: '2026-06-05', cursor: 'page-2' })
    expect(ids()).toEqual(boundaryRows.map((workout) => workout.id))
    expect(qBtn('Load this day')).toBeNull()
    expect(qDayMore()).toBeNull()
    expect(
      document.querySelector<HTMLButtonElement>(
        `button[data-workout-id="${boundaryRows[50]!.id}"]`,
      ),
    ).toHaveFocus()

    clearRequests()
    await click('All days')
    expect(requests).toHaveLength(0)
    expect(ids()).toEqual(boundaryRows.slice(0, 50).map((workout) => workout.id))
    expect(button('Load more workouts')).toBeEnabled()

    await click('Load more workouts')
    await screen.findByRole('button', { name: /4 Jun 2026.*Walking/ })
    expectDayReq({ cursor: 'page-2' })
    expect(ids()).toEqual([...boundaryRows.slice(0, 50).map((workout) => workout.id), olderRow.id])
    expect(qBtn('Load more workouts')).toBeNull()
  })
})
