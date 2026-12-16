import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Profiler } from 'react'
import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import { DashboardView } from '@/components/dashboard-view'
import { STEP_COUNTING_NOTE } from '@/lib/step-method'
import type { TrendResponse, TrainingVolumeResponse } from '@/api/dashboard'
import * as dashboardApi from '@/api/dashboard'

const server = setupServer(
  http.get('/health', () => HttpResponse.json({ status: 'ok' })),
  http.get('/api/conversations', () => HttpResponse.json([])),
  http.get('/api/settings', () => HttpResponse.json({ dataset: null })),
  http.get('/api/saved-views', () => HttpResponse.json([])),
  http.get('/api/status', () =>
    HttpResponse.json({
      readiness: 'ready',
      dataset: { coverage_start: '2024-01-01', coverage_end: '2024-12-31' },
    }),
  ),
  http.get('/api/dashboard/sleep/stages', () =>
    HttpResponse.json({
      total_asleep_hours: 7.5,
      stages_hours: { Core: 3.5, REM: 2 },
      stage_data_available: true,
      message: 'Stages are measured from the selected sleep source.',
    }),
  ),
  http.get('/api/dashboard/workouts/1', () =>
    HttpResponse.json({
      id: 1,
      fingerprint: '0123456789abcdef',
      activity_type: 'Running',
      date: '2026-06-05T07:00:00+08:00',
      duration_minutes: 45.5,
      avg_heart_rate: 148,
      max_heart_rate: 171,
      distance_meters: 8500,
      distance_unit: 'm',
      energy_burned_kj: 2500,
      elevation_ascent_meters: 45.2,
      source_name: 'Apple Watch',
      gps_route: null,
      metadata: [],
      route: { state: 'missing', message: 'No route is available for this workout.' },
      resource: { dataset_version_id: 'ds_alpha' },
    }),
  ),
)
beforeAll(() => server.listen())
afterEach(() => {
  server.resetHandlers()
  window.history.replaceState({}, '', '/')
})
afterAll(() => server.close())

// Keep TrendLine real so trend panel readouts reflect user-visible DOM; jsdom has zero plot width so canvas draw is skipped.
vi.mock('@/charts/route-explorer', () => ({ default: () => <div data-testid="route-explorer" /> }))

const EMPTY_TREND: TrendResponse = {
  metric_label: 'Steps',
  metric_unit: 'count',
  granularity: 'day',
  series: [],
}

const STEPS_TREND: TrendResponse = {
  metric_label: 'Steps',
  metric_unit: 'count',
  granularity: 'day',
  series: [
    { bucket: '2026-06-05', value: 12100 },
    { bucket: '2026-06-06', value: 7600 },
  ],
}

const HEART_TREND: TrendResponse = {
  metric_label: 'Resting HR',
  metric_unit: 'bpm',
  granularity: 'week',
  series: [{ bucket: '2026-W23', value: 51 }],
}

const SLEEP_TREND: TrendResponse = {
  metric_label: 'Sleep',
  metric_unit: 'hours',
  granularity: 'day',
  series: [{ bucket: '2026-06-05', value: 7.5 }],
}

function setupHandlers() {
  server.use(
    http.get('/api/dashboard/summary', () =>
      HttpResponse.json({
        days: [
          {
            date: '2026-06-05',
            energy_kj: 3200,
            energy_goal_kj: 2500,
            exercise_min: 55,
            exercise_goal_min: 30,
            stand_hours: 14,
            stand_goal_hours: 12,
          },
        ],
      }),
    ),
    http.get('/api/dashboard/workouts', () =>
      HttpResponse.json({
        workouts: [
          {
            id: 1,
            activity_type: 'Running',
            date: '2026-06-05T07:00:00+08:00',
            duration_minutes: 45.5,
            avg_heart_rate: 148,
            distance_meters: 8500,
            energy_burned_kj: 2500,
            source_name: 'Apple Watch',
            fingerprint: '0123456789abcdef',
          },
        ],
      }),
    ),
    http.get('/api/dashboard/volume', () =>
      HttpResponse.json({
        granularity: 'week',
        totals: {
          bucket: 'total',
          sessions: 1,
          duration_minutes: 45.5,
          distance_meters: 8500,
          energy_kj: 2500,
        },
        series: [
          {
            bucket: '2026-W23',
            sessions: 1,
            duration_minutes: 45.5,
            distance_meters: 8500,
            energy_kj: 2500,
          },
        ],
        by_activity: [
          {
            activity_type: 'Running',
            sessions: 1,
            duration_minutes: 45.5,
            distance_meters: 8500,
            energy_kj: 2500,
          },
        ],
      }),
    ),
    http.get('/api/dashboard/steps', () => HttpResponse.json(STEPS_TREND)),
    http.get('/api/dashboard/heart', () => HttpResponse.json(HEART_TREND)),
    http.get('/api/dashboard/sleep/stages', () =>
      HttpResponse.json({
        total_asleep_hours: 7.5,
        stages_hours: { Core: 3.5, REM: 2 },
        stage_data_available: true,
        message: 'Stages are measured from the selected sleep source.',
      }),
    ),
    http.get('/api/dashboard/sleep', () => HttpResponse.json(SLEEP_TREND)),
    http.get('/api/dashboard/capabilities', () =>
      HttpResponse.json({
        capabilities: [
          { name: 'resting_hr', present: true, state: 'available' },
          { name: 'steps', present: true, state: 'available' },
          { name: 'sleep', present: true, state: 'available' },
          { name: 'hrv', present: true, state: 'available' },
          { name: 'workouts', present: true, state: 'available' },
        ],
      }),
    ),
    http.get('/api/saved-views', () => HttpResponse.json([])),
    http.get('/api/status', () =>
      HttpResponse.json({
        readiness: 'ready',
        dataset: { coverage_start: '2024-01-01', coverage_end: '2024-12-31' },
      }),
    ),
  )
}

describe('DashboardView', () => {
  it('anchors visible presets to imported coverage and scopes every panel consistently', async () => {
    setupHandlers()
    const requests: URL[] = []
    server.events.on('request:start', ({ request }) => {
      if (new URL(request.url).pathname.startsWith('/api/dashboard/'))
        requests.push(new URL(request.url))
    })
    const user = userEvent.setup()
    render(<DashboardView />)
    const preset = await screen.findByRole('button', { name: 'Latest 7 data days' })
    await waitFor(() => expect(preset).toBeEnabled())
    requests.length = 0
    await user.click(preset)
    await waitFor(() => expect(requests.length).toBe(8))
    for (const request of requests) {
      expect(request.searchParams.get('start')).toBe('2024-12-25')
      expect(request.searchParams.get('end')).toBe('2024-12-31')
    }
    expect(screen.getByLabelText('Active dashboard scope')).toHaveTextContent(
      '25 Dec 2024 to 31 Dec 2024',
    )
    expect(
      screen.getByRole('heading', { name: 'Training Volume (25 Dec 2024 to 31 Dec 2024)' }),
    ).toBeInTheDocument()
    expect(
      screen.getByRole('heading', { name: 'Metric Availability (25 Dec 2024 to 31 Dec 2024)' }),
    ).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Latest 30 data days' }))
    expect(window.location.search).toContain('start=2024-12-02')
    await user.click(screen.getByRole('button', { name: 'All available data' }))
    expect(window.location.search).toContain('start=2024-01-01')
    expect(window.location.search).toContain('end=2024-12-31')
    expect(
      screen.getByRole('heading', { name: 'Metric Availability (1 Jan 2024 to 31 Dec 2024)' }),
    ).toBeInTheDocument()
    server.events.removeAllListeners('request:start')
  })

  it('validates custom periods without requesting drafts and restores URL scope on navigation', async () => {
    setupHandlers()
    let requests = 0
    server.use(
      http.get('/api/dashboard/workouts', () => {
        requests++
        return HttpResponse.json({ workouts: [], next_cursor: null })
      }),
    )
    const user = userEvent.setup()
    render(<DashboardView />)
    const start = await screen.findByLabelText('Period start')
    const end = screen.getByLabelText('Period end')
    await waitFor(() => expect(start).toBeEnabled())
    await waitFor(() => expect(requests).toBe(1))
    fireEvent.change(start, { target: { value: '2024-02-30' } })
    fireEvent.change(end, { target: { value: '2024-03-31' } })
    await user.click(screen.getByRole('button', { name: 'Apply custom period' }))
    expect(screen.getByRole('alert')).toHaveTextContent(/valid calendar dates/i)
    expect(requests).toBe(1)
    fireEvent.change(start, { target: { value: '2024-04-01' } })
    await user.click(screen.getByRole('button', { name: 'Apply custom period' }))
    expect(screen.getByRole('alert')).toHaveTextContent(/start.*end/i)
    expect(requests).toBe(1)
    fireEvent.change(start, { target: { value: '2024-02-01' } })
    fireEvent.change(end, { target: { value: '2024-02-29' } })
    await user.click(screen.getByRole('button', { name: 'Apply custom period' }))
    await waitFor(() => expect(requests).toBe(2))
    const february = window.location.search
    await user.click(screen.getByRole('button', { name: 'Latest 7 data days' }))
    await act(async () => {
      window.history.replaceState({}, '', february)
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    expect(start).toHaveValue('2024-02-01')
    expect(end).toHaveValue('2024-02-29')
    expect(screen.getByLabelText('Active dashboard scope')).toHaveTextContent(
      '1 Feb 2024 to 29 Feb 2024',
    )
  })

  it('disables coverage presets when import coverage is missing or unavailable', async () => {
    setupHandlers()
    server.use(
      http.get('/api/status', () =>
        HttpResponse.json({ readiness: 'no_active_import', dataset: null }),
      ),
    )
    render(<DashboardView />)
    await waitFor(() =>
      expect(screen.getByText(/import data to choose a period/i)).toBeInTheDocument(),
    )
    expect(screen.getByRole('button', { name: 'Latest 7 data days' })).toBeDisabled()
    expect(screen.queryByLabelText('Imported data coverage')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Save view' })).not.toBeInTheDocument()
    await within(screen.getByRole('region', { name: /Metric Availability/ })).findByRole('list')
    expect(screen.queryByText('Which readings count?')).not.toBeInTheDocument()
  })

  it('saves the ordinary default dashboard and restores its default scope', async () => {
    setupHandlers()
    let saved: { title: string; query: Record<string, string> } | undefined
    server.use(
      http.post('/api/saved-views', async ({ request }) => {
        saved = (await request.json()) as typeof saved
        return HttpResponse.json({ id: 'sv_default' })
      }),
      http.get('/api/saved-views', () =>
        HttpResponse.json(saved ? [{ id: 'sv_default', ...saved }] : []),
      ),
    )
    const user = userEvent.setup()
    render(<DashboardView />)
    await user.type(await screen.findByLabelText('Saved view name'), 'My default dashboard')
    await user.click(screen.getByRole('button', { name: 'Save view' }))
    await screen.findByRole('button', { name: 'My default dashboard' })
    expect(saved?.query).toEqual({ tab: 'workouts' })
    await user.click(screen.getByRole('button', { name: 'Latest 7 data days' }))
    await user.click(screen.getByRole('button', { name: 'My default dashboard' }))
    expect(window.location.search).not.toContain('start=')
    expect(window.location.search).toContain('tab=workouts')
    expect(screen.getByLabelText('Active dashboard scope')).toHaveTextContent(
      /default panel periods/i,
    )
  })

  it('round-trips an explicit saved period through application and URL navigation', async () => {
    setupHandlers()
    server.use(
      http.get('/api/saved-views', () =>
        HttpResponse.json([
          {
            id: 'sv_leap',
            title: 'Leap February',
            query: {
              tab: 'overview',
              start: '2024-02-01',
              end: '2024-02-29',
              source: 'Apple Watch',
            },
          },
        ]),
      ),
    )
    const user = userEvent.setup()
    render(<DashboardView />)
    await user.click(await screen.findByRole('button', { name: 'Leap February' }))
    expect(window.location.search).toContain('tab=workouts')
    const savedUrl = window.location.search
    await user.click(screen.getByRole('button', { name: 'Reset' }))
    await act(async () => {
      window.history.replaceState({}, '', savedUrl)
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    expect(screen.getByLabelText('Period start')).toHaveValue('2024-02-01')
    expect(screen.getByLabelText('Filter workouts by source')).toHaveValue('Apple Watch')
    expect(
      screen.getByRole('heading', { name: 'Daily Steps (1 Feb 2024 to 29 Feb 2024)' }),
    ).toBeInTheDocument()
  })

  it('does not invent imported coverage when the status request fails', async () => {
    setupHandlers()
    server.use(http.get('/api/status', () => HttpResponse.json({}, { status: 500 })))
    render(<DashboardView />)
    expect(await screen.findByText(/Could not load: import status/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Latest 7 data days' })).toBeDisabled()
    expect(screen.queryByLabelText('Imported data coverage')).not.toBeInTheDocument()
  })

  it('clears a coverage error after a successful retry', async () => {
    setupHandlers()
    let failing = true
    server.use(
      http.get('/api/status', () =>
        failing
          ? HttpResponse.json({}, { status: 500 })
          : HttpResponse.json({
              readiness: 'ready',
              dataset: { coverage_start: '2024-01-01', coverage_end: '2024-12-31' },
            }),
      ),
    )
    const user = userEvent.setup()
    render(<DashboardView />)
    await screen.findByText(/Could not load: import status/)
    failing = false
    await user.click(screen.getByRole('button', { name: 'Retry unavailable panels' }))
    await screen.findByLabelText('Imported data coverage')
    expect(screen.queryByText(/Could not load: import status/)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Latest 7 data days' })).toBeEnabled()
  })

  it('retains controls and selected filters across zero results, loading, failure and Reset', async () => {
    setupHandlers()
    let fail = false
    let release: (() => void) | undefined
    let block = false
    const all = [
      {
        id: 1,
        activity_type: 'Running',
        source_name: 'Apple Watch',
        date: '2024-12-30T07:00:00+08:00',
        duration_minutes: 30,
        avg_heart_rate: 140,
        distance_meters: 5000,
        energy_burned_kj: 1500,
        fingerprint: '0123456789abcdef',
      },
      {
        id: 2,
        activity_type: 'Cycling',
        source_name: 'Strava',
        date: '2024-12-29T07:00:00+08:00',
        duration_minutes: 60,
        avg_heart_rate: 130,
        distance_meters: 20000,
        energy_burned_kj: 2000,
        fingerprint: 'ffffffffffffffff',
      },
    ]
    server.use(
      http.get('/api/dashboard/workouts', async ({ request }) => {
        if (block)
          await new Promise<void>((resolve) => {
            release = resolve
          })
        if (fail) return HttpResponse.json({}, { status: 500 })
        const params = new URL(request.url).searchParams
        const workouts = all.filter(
          (row) =>
            (!params.get('source') || row.source_name === params.get('source')) &&
            (!params.get('activity_type') || row.activity_type === params.get('activity_type')) &&
            (!params.get('end') || row.date.slice(0, 10) <= params.get('end')!),
        )
        return HttpResponse.json({ workouts, next_cursor: null })
      }),
    )
    const user = userEvent.setup()
    render(<DashboardView />)
    await user.click(await screen.findByRole('button', { name: /Running 1/ }))
    const source = screen.getByLabelText('Filter workouts by source')
    await user.selectOptions(source, 'Strava')
    expect(await screen.findByText(/no workouts match/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Running 0/ })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    expect(screen.getByRole('button', { name: /Cycling 0/ })).toBeInTheDocument()
    expect(source).toHaveValue('Strava')
    expect(screen.getByText(/counts.*loaded rows/i)).toBeInTheDocument()
    block = true
    await user.click(screen.getByRole('button', { name: 'Latest 7 data days' }))
    expect(await screen.findByTestId('panel-loading-workouts')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Reset' })).toBeEnabled()
    expect(source).toBeEnabled()
    await waitFor(() => expect(release).toBeDefined())
    fail = true
    await act(async () => release?.())
    expect(await screen.findByText(/could not load workouts/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Reset' })).toBeEnabled()
    block = false
    fail = false
    await user.click(screen.getByRole('button', { name: 'Reset' }))
    await screen.findByRole('button', { name: /All 2/ })
    for (const key of ['start', 'end', 'source', 'activity_type'])
      expect(new URLSearchParams(window.location.search).has(key)).toBe(false)
  })

  it('ignores a pending pagination response after Reset changes the generation', async () => {
    setupHandlers()
    let release: (() => void) | undefined
    server.use(
      http.get('/api/dashboard/workouts', ({ request }) => {
        if (new URL(request.url).searchParams.has('cursor'))
          return new Promise((resolve) => {
            release = () =>
              resolve(
                HttpResponse.json({
                  workouts: [{ id: 99, activity_type: 'Stale row' }],
                  next_cursor: null,
                }),
              )
          })
        return HttpResponse.json({ workouts: [], next_cursor: 'next' })
      }),
    )
    const user = userEvent.setup()
    window.history.replaceState({}, '', '?tab=workouts&source=Strava')
    render(<DashboardView />)
    await user.click(await screen.findByRole('button', { name: 'Load more workouts' }))
    await waitFor(() => expect(release).toBeDefined())
    await user.click(screen.getByRole('button', { name: 'Reset' }))
    await act(async () => release?.())
    expect(screen.queryByText('Stale row')).not.toBeInTheDocument()
  })

  it('shows loading state initially', async () => {
    // Block requests so loading persists
    server.use(
      http.get('/api/dashboard/summary', () => new Promise(() => {})),
      http.get('/api/dashboard/workouts', () => new Promise(() => {})),
      http.get('/api/dashboard/volume', () => new Promise(() => {})),
      http.get('/api/dashboard/steps', () => new Promise(() => {})),
      http.get('/api/dashboard/heart', () => new Promise(() => {})),
      http.get('/api/dashboard/sleep', () => new Promise(() => {})),
      http.get('/api/dashboard/capabilities', () => new Promise(() => {})),
    )
    render(<DashboardView />)
    expect(screen.getByTestId('panel-loading-summary')).toBeInTheDocument()
    expect(screen.getByTestId('panel-loading-workouts')).toBeInTheDocument()
    expect(screen.getByText(/loading activity rings/i)).toBeInTheDocument()
    expect(screen.queryByText('Which readings count?')).not.toBeInTheDocument()
    await act(async () => {})
  })

  it('renders a panel as soon as its own request resolves', async () => {
    setupHandlers()
    server.use(http.get('/api/dashboard/summary', () => new Promise(() => {})))
    render(<DashboardView />)

    expect(screen.getByTestId('panel-loading-summary')).toBeInTheDocument()
    const workoutsRegion = screen.getByRole('region', { name: /Recent Workouts/ })
    expect(await within(workoutsRegion).findByText('46 min')).toBeInTheDocument()
    expect(screen.getByTestId('panel-loading-summary')).toBeInTheDocument()
  })

  it('renders workout list after load', async () => {
    setupHandlers()
    render(<DashboardView />)
    const workoutsRegion = screen.getByRole('region', { name: /Recent Workouts/ })
    await waitFor(() => {
      expect(within(workoutsRegion).getAllByText('Running').length).toBeGreaterThanOrEqual(1)
    })
    // Check workout row details
    expect(within(workoutsRegion).getByText('46 min')).toBeInTheDocument()
  })

  it('renders training volume totals and activity breakdown', async () => {
    setupHandlers()
    render(<DashboardView />)
    expect(
      await screen.findByRole('heading', {
        name: 'Training Volume (3 Oct 2024 to 31 Dec 2024)',
      }),
    ).toBeInTheDocument()
    const totals = await screen.findByLabelText('Training volume totals')
    expect(totals).toHaveTextContent('46 min')
    expect(totals).toHaveTextContent('8.5 km')
    expect(totals).toHaveTextContent('2,500 kJ')
    expect(totals).not.toHaveTextContent('logged')
    expect(screen.getByText('Training volume by activity')).toBeInTheDocument()
  })

  it('distinguishes partial, missing and recorded zero across the volume panel', async () => {
    setupHandlers()
    const data = {
      sessions: 3,
      duration_minutes: 0,
      distance_meters: 0,
      energy_kj: 540,
      measured: { duration_minutes: 0, distance_meters: 3, energy_kj: 2 },
    }
    server.use(
      http.get('/api/dashboard/volume', () =>
        HttpResponse.json({
          granularity: 'week',
          totals: data,
          series: [{ bucket: '2026-W23', ...data }],
          by_activity: [{ activity_type: 'TraditionalStrengthTraining', ...data }],
        }),
      ),
    )
    const user = userEvent.setup()
    render(<DashboardView />)
    const totals = await screen.findByLabelText('Training volume totals')
    expect(totals).toHaveTextContent('0 km')
    expect(totals).not.toHaveTextContent('0 min')
    expect(totals).toHaveTextContent('540 kJ')
    expect(within(totals).getByText('2 of 3 logged')).toBeVisible()
    expect(within(totals).getByText('—')).toBeVisible()
    const panel = within(screen.getByRole('region', { name: /Training Volume/ }))
    expect(panel.getByText('No duration recorded for these sessions.')).toBeVisible()
    expect(panel.queryByRole('figure')).not.toBeInTheDocument()
    expect(panel.queryByRole('slider')).not.toBeInTheDocument()
    await user.click(panel.getByText(/Activity breakdown/))
    const activity = panel.getByRole('row', { name: /Traditional Strength Training/ })
    expect(activity).toHaveTextContent('—')
    expect(activity).not.toHaveTextContent('0 min')
    expect(activity).toHaveTextContent('0 km')
    expect(activity).toHaveTextContent('540 kJ')
    expect(within(activity).getByText('2 of 3 logged')).toBeVisible()
    await user.click(panel.getByRole('button', { name: 'month' }))
    expect(await panel.findByRole('row', { name: /Traditional Strength Training/ })).toBeVisible()
  })

  it('switches training volume between weekly and monthly buckets', async () => {
    setupHandlers()
    let requestedGranularity = 'week'
    server.use(
      http.get('/api/dashboard/volume', ({ request }) => {
        requestedGranularity = new URL(request.url).searchParams.get('granularity') ?? ''
        return HttpResponse.json({
          granularity: requestedGranularity,
          totals: { sessions: 1, duration_minutes: 45.5, distance_meters: 8500, energy_kj: 2500 },
          series: [
            {
              bucket: requestedGranularity === 'month' ? '2026-06' : '2026-W23',
              sessions: 1,
              duration_minutes: 45.5,
              distance_meters: 8500,
              energy_kj: 2500,
            },
          ],
          by_activity: [],
        })
      }),
    )
    const user = userEvent.setup()
    render(<DashboardView />)
    await screen.findByRole('button', { name: 'month' })
    await user.click(screen.getByRole('button', { name: 'month' }))
    await waitFor(() => expect(requestedGranularity).toBe('month'))
    expect(screen.getByRole('button', { name: 'month' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('renders per-type workout counts from a single pass', async () => {
    setupHandlers()
    const base = {
      date: '2026-06-05T07:00:00+08:00',
      duration_minutes: 30,
      avg_heart_rate: 140,
      distance_meters: 5000,
      energy_burned_kj: 1500,
      source_name: 'Apple Watch',
      fingerprint: '0123456789abcdef',
    }
    server.use(
      http.get('/api/dashboard/workouts', () =>
        HttpResponse.json({
          workouts: [
            { ...base, id: 1, activity_type: 'Running' },
            { ...base, id: 2, activity_type: 'Running' },
            { ...base, id: 3, activity_type: 'Cycling' },
          ],
          next_cursor: null,
        }),
      ),
    )
    render(<DashboardView />)
    await screen.findByRole('button', { name: /All 3/ })
    expect(screen.getByRole('button', { name: /Running 2/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Cycling 1/ })).toBeInTheDocument()
  })

  it('moves an activity filter into the shared URL and workout request scope', async () => {
    let sawFilteredRequest = false
    setupHandlers()
    server.use(
      http.get('/api/dashboard/workouts', ({ request }) => {
        if (new URL(request.url).searchParams.get('activity_type') === 'Running') {
          sawFilteredRequest = true
        }
        return HttpResponse.json({
          workouts: [
            {
              id: 1,
              activity_type: 'Running',
              date: '2026-06-05T07:00:00+08:00',
              duration_minutes: 45.5,
              avg_heart_rate: 148,
              distance_meters: 8500,
              energy_burned_kj: 2500,
              source_name: 'Apple Watch',
              fingerprint: '0123456789abcdef',
            },
          ],
          next_cursor: null,
        })
      }),
    )
    const user = userEvent.setup()
    render(<DashboardView />)
    await user.click(await screen.findByRole('button', { name: /Running 1/ }))
    await waitFor(() => expect(sawFilteredRequest).toBe(true))
    expect(window.location.search).toContain('activity_type=Running')
  })

  it('renders trend charts after load', async () => {
    setupHandlers()
    render(<DashboardView />)
    for (const name of [
      /Training Volume/,
      /Daily Steps/,
      /Resting Heart Rate/,
      /Sleep Interval Coverage/,
    ]) {
      const region = screen.getByRole('region', { name })
      expect(await within(region).findByRole('slider')).toBeInTheDocument()
    }
  })

  it('renders capabilities after load', async () => {
    setupHandlers()
    render(<DashboardView />)
    await waitFor(() => {
      expect(screen.getByText(/resting hr/i)).toBeInTheDocument()
    })
  })

  it('labels imported data outside the selected range distinctly', async () => {
    setupHandlers()
    server.use(
      http.get('/api/dashboard/capabilities', () =>
        HttpResponse.json({
          capabilities: [{ name: 'steps', present: false, state: 'out_of_range' }],
        }),
      ),
    )
    render(<DashboardView />)
    expect(await screen.findByText(/steps out of range/i)).toBeInTheDocument()
  })

  it('labels malformed imported metric values distinctly', async () => {
    setupHandlers()
    let capRequests = 0
    server.use(
      http.get('/api/dashboard/capabilities', () => {
        capRequests += 1
        return HttpResponse.json({
          capabilities: [{ name: 'steps', present: false, state: 'malformed' }],
        })
      }),
    )
    render(<DashboardView />)
    expect(await screen.findByText(/steps malformed/i)).toBeInTheDocument()
    const region = screen.getByRole('region', { name: /Metric Availability/ })
    const list = within(region).getByRole('list', { name: 'Metric availability' })
    const summary = await within(region).findByText('Which readings count?')
    const details = summary.closest('details')
    expect(screen.getAllByText('Which readings count?')).toHaveLength(1)
    expect(list.compareDocumentPosition(summary) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(details).not.toHaveAttribute('open')
    const requestsBeforeToggle = capRequests
    await userEvent.click(summary)
    expect(details).toHaveAttribute('open')
    expect(details).toHaveTextContent(/A recorded zero counts\..*units we don’t support\./)
    await userEvent.click(summary)
    expect(details).not.toHaveAttribute('open')
    expect(capRequests).toBe(requestsBeforeToggle)
    await userEvent.selectOptions(screen.getByLabelText('Filter workouts by source'), 'Apple Watch')
    expect(within(region).getAllByText('Which readings count?')).toHaveLength(1)
  })

  const DIST_LABEL = 'Walking, running or cycling distance (records)'
  const metricItems = async (name: string | RegExp = /Metric Availability/) => {
    const region = screen.getByRole('region', { name })
    return within(
      await within(region).findByRole('list', { name: 'Metric availability' }),
    ).getAllByRole('listitem')
  }
  const itemTexts = (els: HTMLElement[]) => els.map((el) => el.textContent?.trim())
  const mockCaps = (capabilities: unknown[]) =>
    server.use(http.get('/api/dashboard/capabilities', () => HttpResponse.json({ capabilities })))

  it('renders Metric Availability labels, cues, and workout filter scope', async () => {
    setupHandlers()
    const rows: [string, string, string][] = [
      ['steps', 'available', 'Steps ✓ Available'],
      ['resting_hr', 'available', 'Resting HR ✓ Available'],
      ['hrv', 'unavailable', 'HRV (SDNN) Unavailable'],
      ['active_energy', 'out_of_range', 'Active Energy Out of range'],
      ['activity_rings', 'malformed', 'Activity Rings Malformed'],
      ['sleep', 'unsupported', 'Sleep Unsupported'],
      ['distance', 'available', `${DIST_LABEL} ✓ Available`],
      ['workouts', 'available', 'Workouts ✓ Available'],
    ]
    const expected = rows.map(([, , text]) => text)
    mockCaps(rows.map(([name, state]) => ({ name, present: state === 'available', state })))
    server.use(
      http.get('/api/dashboard/workouts', ({ request }) =>
        request.url.includes('source=Apple') ? HttpResponse.json({ workouts: [] }) : undefined,
      ),
    )
    const user = userEvent.setup()
    render(<DashboardView />)
    const region = screen.getByRole('region', { name: 'Metric Availability (All imported data)' })
    const heading = within(region).getByRole('heading', {
      level: 2,
      name: 'Metric Availability (All imported data)',
    })
    for (const text of ['Metric Availability', 'All imported data']) {
      const part = within(heading).getByText(text)
      expect(part).toBeVisible()
      expect(part).toHaveAttribute('aria-hidden', 'true')
    }
    const items = await metricItems('Metric Availability (All imported data)')
    expect(itemTexts(items)).toEqual(expected)
    const tick = within(items[0]!).getByText('✓')
    expect(tick).toBeVisible()
    expect(tick).toHaveAttribute('aria-hidden', 'true')
    const available = within(items[0]!).getAllByText('Available')
    expect(available).toHaveLength(1)
    expect(available[0]!).toBeVisible()
    expect(available[0]!).not.toHaveAttribute('aria-hidden', 'true')
    expect(items[0]!).not.toHaveAttribute('aria-label')
    expect(items[0]!).not.toHaveAttribute('aria-labelledby')
    await user.selectOptions(screen.getByLabelText('Filter workouts by source'), 'Apple Watch')
    await within(screen.getByRole('region', { name: /Recent Workouts/ })).findByText(/No workouts/i)
    expect(itemTexts(await metricItems())).toEqual([
      ...expected.slice(0, 7),
      'Workouts (before filtering) ✓ Available',
    ])
    await user.click(screen.getByRole('button', { name: 'Clear workout filters' }))
    expect((await metricItems())[7]).toHaveTextContent('Workouts ✓ Available')
    await user.click(await screen.findByRole('button', { name: /^Running/ }))
    expect((await metricItems())[7]).toHaveTextContent('Workouts (before filtering) ✓ Available')
  })

  it('handles malformed, prototype-key, legacy, and uncommon capabilities safely', async () => {
    setupHandlers()
    const cap = (name: string, state: unknown, present?: boolean) =>
      state === undefined ? { name, present } : { name, present, state }
    const cases: [Record<string, unknown>, string][] = [
      [cap('steps', false, true), 'Steps Unknown'],
      [cap('resting_hr', '   ', true), 'Resting HR Unknown'],
      [cap('hrv', 'constructor', true), 'HRV (SDNN) Unknown'],
      [cap('active_energy', '__proto__', true), 'Active Energy Unknown'],
      [cap('activity_rings', 'pending_review', true), 'Activity Rings Unknown'],
      [cap('distance', ' available ', true), `${DIST_LABEL} Unknown`],
      [cap('sleep', undefined, true), 'Sleep ✓ Available'],
      [cap('workouts', null, false), 'Workouts Unavailable'],
      [cap('vo2_max', undefined), 'vo2 max Unknown'],
      [cap('constructor', 'unavailable', false), 'constructor Unavailable'],
    ]
    mockCaps(cases.map(([flag]) => flag))
    render(<DashboardView />)
    const items = await metricItems()
    expect(itemTexts(items)).toEqual(cases.map(([, text]) => text))
    expect(screen.queryByText('Which readings count?')).not.toBeInTheDocument()
  })

  it('shows Metric Availability and Activity Rings errors without empty-state copy', async () => {
    setupHandlers()
    server.use(
      http.get('/api/dashboard/capabilities', () => HttpResponse.json({}, { status: 500 })),
      http.get('/api/dashboard/summary', () => HttpResponse.json({}, { status: 500 })),
    )
    render(<DashboardView />)
    const cap = screen.getByRole('region', { name: /Metric Availability/ })
    const rings = screen.getByRole('region', { name: /Activity Rings/ })
    expect(await within(cap).findByRole('alert')).toHaveTextContent(/metric availability/i)
    expect(await within(rings).findByRole('alert')).toHaveTextContent(/activity rings/i)
    expect(within(rings).queryByText('No activity ring data to display.')).not.toBeInTheDocument()
    expect(within(cap).queryByText('Which readings count?')).not.toBeInTheDocument()
  })

  it('omits reading eligibility note for unrelated metrics', async () => {
    setupHandlers()
    mockCaps([{ name: 'sleep', present: true, state: 'available' }])
    render(<DashboardView />)
    await metricItems()
    expect(screen.queryByText('Which readings count?')).not.toBeInTheDocument()
  })

  it('shows local import coverage with the dashboard facts', async () => {
    setupHandlers()
    render(<DashboardView />)
    expect(await screen.findByLabelText('Imported data coverage')).toHaveTextContent(
      '1 Jan 2024 to 31 Dec 2024',
    )
  })

  it('handles empty series gracefully — shows No data', async () => {
    server.use(
      http.get('/api/dashboard/summary', () => HttpResponse.json({ days: [] })),
      http.get('/api/dashboard/workouts', () => HttpResponse.json({ workouts: [] })),
      http.get('/api/dashboard/steps', () => HttpResponse.json(EMPTY_TREND)),
      http.get('/api/dashboard/heart', () => HttpResponse.json({ ...HEART_TREND, series: [] })),
      http.get('/api/dashboard/sleep', () => HttpResponse.json({ ...SLEEP_TREND, series: [] })),
      http.get('/api/dashboard/volume', () =>
        HttpResponse.json({
          granularity: 'week',
          totals: { sessions: 0, duration_minutes: 0, distance_meters: 0, energy_kj: 0 },
          series: [],
          by_activity: [],
        }),
      ),
      http.get('/api/dashboard/capabilities', () => HttpResponse.json({ capabilities: [] })),
    )
    render(<DashboardView />)
    await waitFor(() => {
      const noDataElements = screen.getAllByText('No data')
      expect(noDataElements.length).toBeGreaterThanOrEqual(3)
    })
    expect(
      within(screen.getByRole('region', { name: /Metric Availability/ })).getByRole('status'),
    ).toHaveTextContent('No data')
    expect(screen.queryByText('Which readings count?')).not.toBeInTheDocument()
  })

  it('keeps successful panels visible and offers a retry for a failed panel', async () => {
    setupHandlers()
    server.use(http.get('/api/dashboard/sleep', () => HttpResponse.json({}, { status: 500 })))
    render(<DashboardView />)
    expect((await screen.findAllByText('Running')).length).toBeGreaterThan(0)
    expect(screen.getByText(/Could not load: sleep/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Retry unavailable panels' })).toBeInTheDocument()
  })

  it('keeps healthy panels visible when one panel fails without treating failure as empty', async () => {
    setupHandlers()
    server.use(http.get('/api/dashboard/sleep', () => HttpResponse.json({}, { status: 500 })))
    render(<DashboardView />)
    await waitFor(() => {
      expect(screen.getAllByText('Running').length).toBeGreaterThanOrEqual(1)
    })
    const sleepRegion = screen.getByRole('region', { name: /Sleep Interval Coverage/ })
    expect(within(sleepRegion).getByRole('alert')).toHaveTextContent(/Could not load sleep/i)
    expect(within(sleepRegion).queryByText('No data')).not.toBeInTheDocument()
  })

  it('restores a URL date scope across panel requests', async () => {
    window.history.replaceState({}, '', '?start=2024-01-01&end=2024-01-31')
    setupHandlers()
    render(<DashboardView />)
    await waitFor(() => {
      expect(screen.getByText('Showing 1 Jan 2024 to 31 Jan 2024')).toBeInTheDocument()
    })
    window.history.replaceState({}, '', '/')
  })

  it('lists locally saved dashboard scopes', async () => {
    setupHandlers()
    server.use(
      http.get('/api/saved-views', () =>
        HttpResponse.json([
          {
            id: 'sv_january',
            title: 'January',
            query: { tab: 'overview', start: '2024-01-01', end: '2024-01-31' },
          },
        ]),
      ),
    )
    render(<DashboardView />)
    expect(await screen.findByRole('button', { name: 'January' })).toBeInTheDocument()
  })

  it('does not let an older scoped response replace a newer saved view', async () => {
    window.history.replaceState({}, '', '?start=2024-01-01&end=2024-01-31')
    setupHandlers()
    let releaseOldSummary: (() => void) | undefined
    server.use(
      http.get('/api/dashboard/summary', ({ request }) => {
        if (new URL(request.url).searchParams.get('start') === '2024-01-01') {
          return new Promise((resolve) => {
            releaseOldSummary = () => resolve(HttpResponse.json({ days: [] }))
          })
        }
        return HttpResponse.json({ days: [] })
      }),
      http.get('/api/saved-views', () =>
        HttpResponse.json([
          {
            id: 'sv_february',
            title: 'February',
            query: { tab: 'overview', start: '2024-02-01', end: '2024-02-29' },
          },
        ]),
      ),
    )
    const user = userEvent.setup()
    render(<DashboardView />)
    await user.click(await screen.findByRole('button', { name: 'February' }))
    expect(await screen.findByText('Showing 1 Feb 2024 to 29 Feb 2024')).toBeInTheDocument()
    await act(async () => releaseOldSummary?.())
    expect(screen.getByText('Showing 1 Feb 2024 to 29 Feb 2024')).toBeInTheDocument()
    window.history.replaceState({}, '', '/')
  })

  it('renders measured sleep stages separately from the sleep trend', async () => {
    setupHandlers()
    render(<DashboardView />)
    expect(await screen.findByText('Measured asleep time: 7.5 h')).toBeInTheDocument()
    expect(screen.getByLabelText('Measured sleep stage durations')).toBeInTheDocument()
  })

  it.each([
    ['success', 7.25, 'Different sleep stages overlap.', '7.25 h'],
    ['success', 0, 'No stage labels.', '0 h'],
    ['empty', 0, 'No asleep intervals.', null],
    [undefined, 6.5, 'No stage labels.', '6.5 h'],
    [undefined, 0, 'No asleep intervals.', null],
  ] as const)(
    'shows a measured total independently of stages (%s, %s)',
    async (state, total, message, expected) => {
      setupHandlers()
      server.use(
        http.get('/api/dashboard/sleep/stages', () =>
          HttpResponse.json({
            total_asleep_hours: total,
            stage_data_available: false,
            stages_hours: {},
            message,
            resource: state === undefined ? undefined : { state },
          }),
        ),
      )
      render(<DashboardView />)
      const panel = within(screen.getByRole('region', { name: /Measured Sleep Stages/ }))
      expect(await panel.findByText(message)).toHaveAttribute('role', 'status')
      expect(panel.queryByLabelText('Measured sleep stage durations')).not.toBeInTheDocument()
      if (expected === null) {
        expect(panel.queryByText(/Measured asleep time/)).not.toBeInTheDocument()
      } else {
        expect(panel.getByText(`Measured asleep time: ${expected}`)).toBeInTheDocument()
      }
    },
  )

  it('labels only observed sleep stages and keeps the recorded precision', async () => {
    setupHandlers()
    server.use(
      http.get('/api/dashboard/sleep/stages', () =>
        HttpResponse.json({
          total_asleep_hours: 7.25,
          stage_data_available: true,
          stages_hours: { core: 3.25, rem: 0.04 },
          message: 'Only labeled intervals appear here.',
          resource: { state: 'success' },
        }),
      ),
    )
    render(<DashboardView />)
    const stages = within(await screen.findByLabelText('Measured sleep stage durations'))
    expect(stages.getAllByRole('term').map((term) => term.textContent)).toEqual(['Core', 'REM'])
    expect(stages.getAllByRole('definition').map((value) => value.textContent)).toEqual([
      '3.25 h',
      '0.04 h',
    ])
  })

  it('loads the next cursor page without discarding the first page', async () => {
    setupHandlers()
    server.use(
      http.get('/api/dashboard/workouts', ({ request }) => {
        const cursor = new URL(request.url).searchParams.get('cursor')
        if (cursor === 'next-page') {
          return HttpResponse.json({
            workouts: [
              {
                id: 2,
                activity_type: 'Walking',
                date: '2026-06-04T07:00:00+08:00',
                duration_minutes: 30,
                avg_heart_rate: 100,
                distance_meters: 2000,
                energy_burned_kj: 500,
                source_name: 'Apple Watch',
                fingerprint: 'second-fixture',
              },
            ],
            next_cursor: null,
          })
        }
        return HttpResponse.json({
          workouts: [
            {
              id: 1,
              activity_type: 'Running',
              date: '2026-06-05T07:00:00+08:00',
              duration_minutes: 45.5,
              avg_heart_rate: 148,
              distance_meters: 8500,
              energy_burned_kj: 2500,
              source_name: 'Apple Watch',
              fingerprint: 'first-fixture',
            },
          ],
          next_cursor: 'next-page',
        })
      }),
    )
    const user = userEvent.setup()
    render(<DashboardView />)
    await user.click(await screen.findByRole('button', { name: 'Load more workouts' }))
    expect((await screen.findAllByText('Walking')).length).toBeGreaterThanOrEqual(1)
    expect(screen.getAllByText('Running').length).toBeGreaterThanOrEqual(1)
  })

  const observeApiAndHealth = () => {
    const requests: string[] = []
    const observe = ({ request }: { request: Request }) => {
      const { pathname, search } = new URL(request.url)
      if (pathname === '/health' || pathname.startsWith('/api/')) requests.push(pathname + search)
    }
    server.events.on('request:start', observe)
    return { requests, stop: () => server.events.removeListener('request:start', observe) }
  }

  it.each(['success', 'error'] as const)(
    'requests a cursor once and discards its %s state when returning to the original filters',
    async (pageOutcome) => {
      setupHandlers()
      const [running, cycling, walking] = ['Running', 'Cycling', 'Walking'].map((t, i) => ({
        id: i + 1,
        activity_type: t,
        date: `2026-06-0${5 - i}T07:00:00+08:00`,
        duration_minutes: 30,
        avg_heart_rate: null,
        distance_meters: null,
        energy_burned_kj: null,
        source_name: 'Apple Watch',
        fingerprint: `000000000000000${i + 1}`,
      }))
      let unfilteredLoads = 0
      let cursorRequests = 0
      let releaseCursor: (() => void) | undefined
      server.use(
        http.get('/api/dashboard/workouts', ({ request }) => {
          const params = new URL(request.url).searchParams
          if (params.get('cursor') === 'next-page') {
            cursorRequests += 1
            return new Promise<Response>((resolve) => {
              releaseCursor = () =>
                resolve(
                  pageOutcome === 'success'
                    ? HttpResponse.json({ workouts: [walking], next_cursor: null })
                    : HttpResponse.json({ detail: 'Synthetic outage' }, { status: 500 }),
                )
            })
          }
          if (params.get('activity_type') === 'Running')
            return HttpResponse.json({ workouts: [running], next_cursor: null })
          unfilteredLoads += 1
          return HttpResponse.json(
            unfilteredLoads === 1
              ? { workouts: [running, cycling], next_cursor: 'next-page' }
              : { workouts: [running], next_cursor: null },
          )
        }),
      )
      const user = userEvent.setup()
      render(<DashboardView />)
      const loadMore = await screen.findByRole('button', { name: 'Load more workouts' })
      fireEvent.click(loadMore)
      fireEvent.click(loadMore)
      await waitFor(() => expect(releaseCursor).toBeDefined())
      expect(cursorRequests).toBe(1)
      expect(loadMore).toHaveAttribute('aria-busy', 'true')
      expect(screen.getByText('Loading more workouts…')).toBeVisible()
      await act(async () => releaseCursor?.())
      const region = screen.getByRole('region', { name: /Recent Workouts/ })
      const rows = () => within(screen.getByRole('region', { name: 'Recent workouts table' }))
      if (pageOutcome === 'success') {
        expect(await rows().findByText('Walking')).toBeInTheDocument()
      } else {
        expect(await within(region).findByRole('alert')).toHaveTextContent(/Synthetic outage/i)
        expect(loadMore).toHaveAttribute('aria-disabled', 'false')
        expect(loadMore).toHaveAttribute('aria-busy', 'false')
      }
      expect(screen.queryByText('Loading more workouts…')).not.toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: /Running 1/ }))
      await waitFor(() => expect(rows().queryByText('Cycling')).not.toBeInTheDocument())
      await user.click(screen.getByRole('button', { name: 'Clear workout filters' }))
      await waitFor(() => expect(unfilteredLoads).toBe(2))
      await screen.findByRole('region', { name: 'Recent workouts table' })
      expect(rows().getByText('Running')).toBeInTheDocument()
      expect(rows().queryAllByText(/Cycling|Walking/)).toHaveLength(0)
      expect(screen.queryByRole('button', { name: 'Load more workouts' })).not.toBeInTheDocument()
      expect(within(region).queryByRole('alert')).not.toBeInTheDocument()
      expect(cursorRequests).toBe(1)
    },
  )

  it('asks before opening a link without an import, then pins it to the current one', async () => {
    window.history.replaceState({}, '', '?tab=workouts&workout=1&workout_fp=0123456789abcdef')
    setupHandlers()
    server.use(
      http.get('/api/dashboard/workouts/1', () =>
        HttpResponse.json({
          id: 1,
          fingerprint: '0123456789abcdef',
          activity_type: 'Running',
          date: '2026-06-05T07:00:00+08:00',
          duration_minutes: 45.5,
          avg_heart_rate: null,
          max_heart_rate: null,
          distance_meters: null,
          distance_unit: 'm',
          energy_burned_kj: null,
          elevation_ascent_meters: null,
          source_name: 'Apple Watch',
          gps_route: null,
          metadata: [],
          resource: { dataset_version_id: 'ds_current' },
        }),
      ),
    )
    const { requests, stop } = observeApiAndHealth()
    try {
      render(<DashboardView />)
      await screen.findByRole('heading', { name: 'Confirm workout link' })
      expect(requests).toEqual([])
      await userEvent.click(screen.getByRole('button', { name: 'Open in current data' }))
      await screen.findByRole('heading', { name: 'Running' })
      expect(requests).toEqual(['/api/dashboard/workouts/1?fingerprint=0123456789abcdef'])
      expect(window.location.search).toBe(
        '?tab=workouts&workout=1&workout_fp=0123456789abcdef&workout_ds=ds_current',
      )
    } finally {
      stop()
    }
  })

  const detailFor = (dataset: string) => ({
    id: 1,
    fingerprint: '0123456789abcdef',
    activity_type: 'Running',
    date: '2026-06-05T07:00:00+08:00',
    duration_minutes: 45.5,
    avg_heart_rate: null,
    max_heart_rate: null,
    distance_meters: null,
    distance_unit: 'm',
    energy_burned_kj: null,
    elevation_ascent_meters: null,
    source_name: 'Apple Watch',
    gps_route: {
      type: 'LineString',
      coordinates: [
        [103.82, 1.35],
        [103.83, 1.36],
      ],
    },
    route: { state: 'available', message: 'Route data is available.' },
    metadata: [],
    resource: { dataset_version_id: dataset },
  })
  const refuseOtherImports = (active: () => string, pins: (string | null)[]) =>
    http.get('/api/dashboard/workouts/1', ({ request }) => {
      const dataset = new URL(request.url).searchParams.get('dataset')
      pins.push(dataset)
      return dataset && dataset !== active()
        ? HttpResponse.json({ detail: 'Workout link is from a different import' }, { status: 404 })
        : HttpResponse.json(detailFor(active()))
    })

  it('keeps a choice to open current data to its own history entry', async () => {
    const link = '?tab=workouts&workout=1&workout_fp=0123456789abcdef'
    window.history.replaceState({}, '', link)
    setupHandlers()
    const pins: (string | null)[] = []
    server.use(refuseOtherImports(() => 'ds_current', pins))
    const popTo = (search: string) =>
      act(async () => {
        window.history.replaceState({}, '', search)
        window.dispatchEvent(new PopStateEvent('popstate'))
      })
    const user = userEvent.setup()
    render(<DashboardView />)
    await user.click(await screen.findByRole('button', { name: 'Open in current data' }))
    expect(await screen.findByTestId('route-explorer')).toBeInTheDocument()
    expect(pins).toEqual([null])

    // Another unpinned entry for the same workout asks again; the route is gone at once.
    await popTo(link)
    expect(screen.getByRole('heading', { name: 'Confirm workout link' })).toBeInTheDocument()
    expect(screen.queryByTestId('route-explorer')).not.toBeInTheDocument()
    expect(pins).toEqual([null])

    // An entry pinned to another import is refused, never shown as today's workout.
    await popTo(`${link}&workout_ds=ds_other`)
    expect(screen.queryByTestId('route-explorer')).not.toBeInTheDocument()
    expect(await screen.findByRole('alert')).toHaveTextContent('Workout from a different import')
    expect(pins).toEqual([null, 'ds_other'])
  })

  it('refreshes a list whose row was refused so the next pick opens the current import', async () => {
    setupHandlers()
    let active = 'ds_old'
    const pins: (string | null)[] = []
    let listLoads = 0
    server.use(
      http.get('/api/dashboard/workouts', () => {
        listLoads += 1
        return HttpResponse.json({
          workouts: [
            {
              id: 1,
              activity_type: 'Running',
              date: '2026-06-05T07:00:00+08:00',
              duration_minutes: 45.5,
              avg_heart_rate: 148,
              distance_meters: 8500,
              energy_burned_kj: 2500,
              source_name: 'Apple Watch',
              fingerprint: '0123456789abcdef',
            },
          ],
          resource: { dataset_version_id: active },
        })
      }),
      refuseOtherImports(() => active, pins),
    )
    const user = userEvent.setup()
    render(<DashboardView />)
    const openRow = async () =>
      user.click((await screen.findAllByRole('button', { name: /running/i })).at(-1)!)
    await openRow()
    expect(await screen.findByTestId('route-explorer')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /back to list/i }))

    active = 'ds_new' // re-imported while the list stayed on screen
    const loadsBefore = listLoads
    await openRow()
    expect(await screen.findByRole('alert')).toHaveTextContent('Workout from a different import')
    expect(screen.queryByTestId('route-explorer')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /back to list/i }))
    await waitFor(() => expect(listLoads).toBeGreaterThan(loadsBefore))

    await openRow()
    expect(await screen.findByTestId('route-explorer')).toBeInTheDocument()
    expect(pins).toEqual(['ds_old', 'ds_old', 'ds_new'])
    expect(window.location.search).toContain('workout_ds=ds_new')
  })

  it('defers all hidden panels, health, status and saved views until leaving a direct workout link', async () => {
    window.history.replaceState(
      {},
      '',
      '?tab=workouts&workout=1&workout_fp=0123456789abcdef&workout_ds=ds_alpha',
    )
    setupHandlers()
    const { requests, stop } = observeApiAndHealth()
    try {
      render(<DashboardView />)
      await screen.findByRole('button', { name: /back to list/i })
      expect(requests).toEqual([
        '/api/dashboard/workouts/1?fingerprint=0123456789abcdef&dataset=ds_alpha',
      ])
      await userEvent.click(screen.getByRole('button', { name: /back to list/i }))
      await waitFor(() => {
        expect(requests).toContain('/health')
        expect(requests).toContain('/api/status')
        expect(requests).toContain('/api/saved-views')
        expect(requests.some((url) => url.startsWith('/api/dashboard/steps'))).toBe(true)
      })
    } finally {
      stop()
    }
  })

  it('opens a saved detail without refetching panels, reuses list on popstate Back, and loads saved period on return', async () => {
    window.history.replaceState({}, '', '?tab=workouts')
    setupHandlers()
    const savedQuery = {
      tab: 'workouts',
      start: '2026-06-04',
      end: '2026-06-10',
      source: 'Apple Watch',
      selectedWorkout: 1,
      selectedWorkoutFingerprint: '0123456789abcdef',
      selectedWorkoutDataset: 'ds_alpha',
    }
    server.use(
      http.get('/api/saved-views', () =>
        HttpResponse.json([{ id: 'sv_detail', title: 'Saved run detail', query: savedQuery }]),
      ),
    )
    const { requests, stop } = observeApiAndHealth()
    const popTo = (search: string) =>
      act(async () => {
        window.history.replaceState({}, '', search)
        window.dispatchEvent(new PopStateEvent('popstate'))
      })
    try {
      const user = userEvent.setup()
      render(<DashboardView />)
      const savedButton = await screen.findByRole('button', { name: 'Saved run detail' })
      await screen.findByLabelText('Imported data coverage')
      await waitFor(() => expect(screen.queryAllByTestId(/^panel-loading-/)).toHaveLength(0))
      const detailUrl = '/api/dashboard/workouts/1?fingerprint=0123456789abcdef&dataset=ds_alpha'
      requests.length = 0
      await user.click(savedButton)
      await screen.findByRole('button', { name: /back to list/i })
      expect(requests).toEqual([detailUrl])
      const savedSearch = window.location.search
      requests.length = 0
      await popTo('?tab=workouts')
      expect(
        within(screen.getByRole('region', { name: /Recent Workouts/ })).getByText('46 min'),
      ).toBeInTheDocument()
      expect(requests).toEqual([])
      requests.length = 0
      await popTo(savedSearch)
      await screen.findByRole('button', { name: /back to list/i })
      expect(requests).toEqual([detailUrl])
      requests.length = 0
      await user.click(screen.getByRole('button', { name: /back to list/i }))
      await waitFor(() => expect(requests).toHaveLength(8))
      for (const url of requests)
        expect(url).toMatch(/^\/api\/dashboard\/.*start=2026-06-04&end=2026-06-10/)
      expect(screen.getByText('Showing 4 Jun 2026 to 10 Jun 2026')).toBeInTheDocument()
    } finally {
      stop()
    }
  })

  it('restores a workout detail deep link and returns to its scoped list', async () => {
    window.history.replaceState({}, '', '?tab=workouts&start=2024-01-01&end=2024-01-31&workout=1')
    setupHandlers()
    server.use(http.get('/api/dashboard/workouts/1', () => HttpResponse.json({}, { status: 404 })))
    const user = userEvent.setup()
    render(<DashboardView />)
    await user.click(await screen.findByRole('button', { name: /back to list/i }))
    expect(await screen.findByText('Showing 1 Jan 2024 to 31 Jan 2024')).toBeInTheDocument()
    expect(window.location.search).not.toContain('workout=1')
    window.history.replaceState({}, '', '/')
  })

  it('pins the selected workout URL and request to the import its list came from', async () => {
    setupHandlers()
    const details: string[] = []
    server.use(
      http.get('/api/dashboard/workouts', () =>
        HttpResponse.json({
          workouts: [
            {
              id: 1,
              activity_type: 'Running',
              date: '2026-06-05T07:00:00+08:00',
              duration_minutes: 45.5,
              avg_heart_rate: 148,
              distance_meters: 8500,
              energy_burned_kj: 2500,
              source_name: 'Apple Watch',
              fingerprint: '0123456789abcdef',
            },
          ],
          resource: { dataset_version_id: 'ds_list' },
        }),
      ),
      http.get('/api/dashboard/workouts/1', ({ request }) => {
        details.push(new URL(request.url).search)
        return HttpResponse.json({ detail: 'Workout not found' }, { status: 404 })
      }),
    )
    const user = userEvent.setup()
    render(<DashboardView />)
    const runningButtons = await screen.findAllByRole('button', { name: /running/i })
    await user.click(runningButtons.at(-1)!)
    expect(window.location.search).toContain('workout=1')
    expect(window.location.search).toContain('workout_fp=0123456789abcdef')
    expect(window.location.search).toContain('workout_ds=ds_list')
    await screen.findByRole('alert')
    expect(details).toEqual(['?fingerprint=0123456789abcdef&dataset=ds_list'])
    window.history.replaceState({}, '', '/')
  })

  it('removes a cleared source filter from the shared URL', async () => {
    setupHandlers()
    let releaseWorkouts: (() => void) | undefined
    const workoutsReady = new Promise<void>((resolve) => {
      releaseWorkouts = resolve
    })
    server.use(
      http.get('/api/dashboard/workouts', async ({ request }) => {
        await workoutsReady
        const source = new URL(request.url).searchParams.get('source')
        const all = [
          {
            id: 1,
            activity_type: 'Running',
            date: '2026-06-05T07:00:00+08:00',
            duration_minutes: 45.5,
            avg_heart_rate: 148,
            distance_meters: 8500,
            energy_burned_kj: 2500,
            source_name: 'Apple Watch',
            fingerprint: '0123456789abcdef',
          },
          {
            id: 2,
            activity_type: 'Cycling',
            date: '2026-06-04T07:00:00+08:00',
            duration_minutes: 60,
            avg_heart_rate: 130,
            distance_meters: 20000,
            energy_burned_kj: 1500,
            source_name: 'Strava',
            fingerprint: 'ffffffffffffffff',
          },
        ]
        const workouts = source ? all.filter((workout) => workout.source_name === source) : all
        return HttpResponse.json({ workouts, next_cursor: null })
      }),
    )
    const user = userEvent.setup()
    render(<DashboardView />)
    const select = await screen.findByLabelText('Filter workouts by source')
    expect(screen.getByTestId('panel-loading-workouts')).toBeInTheDocument()
    expect(select).toBeEnabled()
    expect(within(select).queryByRole('option', { name: 'Strava' })).not.toBeInTheDocument()
    releaseWorkouts?.()
    await within(select).findByRole('option', { name: 'Strava' })
    await user.selectOptions(select, 'Strava')
    await waitFor(() => expect(window.location.search).toContain('source=Strava'))
    expect(await screen.findByText('60 min')).toBeInTheDocument()
    // Reset to "All sources" — the stale source param must leave the URL.
    await user.selectOptions(select, '')
    await waitFor(() => expect(window.location.search).not.toContain('source='))
    expect(
      await within(screen.getByRole('region', { name: /Recent Workouts/ })).findByText('46 min'),
    ).toBeInTheDocument()
    expect(screen.getAllByText('Running').length).toBeGreaterThanOrEqual(1)
    window.history.replaceState({}, '', '/')
  })

  it('removes a cleared activity filter from the shared URL', async () => {
    setupHandlers()
    const user = userEvent.setup()
    render(<DashboardView />)
    const runningButton = await screen.findByRole('button', { name: /Running 1/ })
    await user.click(runningButton)
    await waitFor(() => expect(window.location.search).toContain('activity_type=Running'))
    // Toggle the active pill off — the stale activity param must leave the URL.
    await user.click(screen.getByRole('button', { name: /Running 1/ }))
    await waitFor(() => expect(window.location.search).not.toContain('activity_type='))
    window.history.replaceState({}, '', '/')
  })

  it('shows all sources after a filter reset survives a dashboard remount', async () => {
    setupHandlers()
    server.use(
      http.get('/api/dashboard/workouts', ({ request }) => {
        const source = new URL(request.url).searchParams.get('source')
        const all = [
          {
            id: 1,
            activity_type: 'Running',
            date: '2026-06-05T07:00:00+08:00',
            duration_minutes: 45.5,
            avg_heart_rate: 148,
            distance_meters: 8500,
            energy_burned_kj: 2500,
            source_name: 'Apple Watch',
            fingerprint: '0123456789abcdef',
          },
          {
            id: 2,
            activity_type: 'Cycling',
            date: '2026-06-04T07:00:00+08:00',
            duration_minutes: 60,
            avg_heart_rate: 130,
            distance_meters: 20000,
            energy_burned_kj: 1500,
            source_name: 'Strava',
            fingerprint: 'ffffffffffffffff',
          },
        ]
        const workouts = source ? all.filter((workout) => workout.source_name === source) : all
        return HttpResponse.json({ workouts, next_cursor: null })
      }),
    )
    const user = userEvent.setup()
    const firstView = render(<DashboardView />)
    const select = await screen.findByLabelText('Filter workouts by source')
    await within(select).findByRole('option', { name: 'Strava' })
    await user.selectOptions(select, 'Strava')
    await waitFor(() => expect(window.location.search).toContain('source=Strava'))
    expect(await screen.findByText('60 min')).toBeInTheDocument()
    await user.selectOptions(select, '')
    await waitFor(() => expect(window.location.search).not.toContain('source='))
    expect(
      await within(screen.getByRole('region', { name: /Recent Workouts/ })).findByText('46 min'),
    ).toBeInTheDocument()
    firstView.unmount()
    // Simulate the Chat → Dashboard round trip: the view re-initializes from the URL.
    render(<DashboardView />)
    const restoredSelect = await screen.findByLabelText('Filter workouts by source')
    await within(restoredSelect).findByRole('option', { name: 'Strava' })
    expect(
      await within(screen.getByRole('region', { name: /Recent Workouts/ })).findByText('46 min'),
    ).toBeInTheDocument()
    await waitFor(() => expect((restoredSelect as HTMLSelectElement).value).toBe(''))
    expect(screen.getAllByText('Running').length).toBeGreaterThanOrEqual(1)
    expect(screen.getAllByText('Cycling').length).toBeGreaterThanOrEqual(1)
    window.history.replaceState({}, '', '/')
  })
})

describe('App tab navigation', () => {
  it('switches to dashboard view on tab click', async () => {
    setupHandlers()
    const { App } = await import('@/app.tsx')
    const user = userEvent.setup()
    render(<App />)
    // The brand stays in the header while the Chat view unmounts.
    expect(screen.getByRole('region', { name: 'Chat' })).toBeInTheDocument()
    // Click dashboard tab
    await user.click(screen.getByRole('button', { name: /dashboard/i }))
    // Loading state appears (dashboard view mounted)
    await waitFor(() => {
      expect(screen.queryByRole('region', { name: 'Chat' })).not.toBeInTheDocument()
    })
  })

  it('keeps the URL tab in sync when switching views', async () => {
    setupHandlers()
    const { App } = await import('@/app.tsx')
    const user = userEvent.setup()
    render(<App />)
    await user.click(screen.getByRole('button', { name: /dashboard/i }))
    await waitFor(() => expect(window.location.search).toContain('tab=dashboard'))
    await user.click(screen.getByRole('button', { name: /chat/i }))
    await waitFor(() => expect(window.location.search).toContain('tab=chat'))
  })
})

it('labels sleep interval coverage separately from measured asleep stages', async () => {
  setupHandlers()
  render(<DashboardView />)
  const coverage = screen.getByRole('region', { name: /Sleep Interval Coverage/ })
  const stages = screen.getByRole('region', { name: /Measured Sleep Stages/ })
  expect(
    await within(coverage).findByRole('heading', { name: /Sleep Interval Coverage/ }),
  ).toBeInTheDocument()
  expect(
    within(coverage).getByText(
      'Whole intervals count on their start date. Includes awake and in-bed records.',
    ),
  ).toBeVisible()
  expect(within(stages).getByRole('heading', { name: /Measured Sleep Stages/ })).toBeInTheDocument()
  expect(within(stages).getByText('Total time asleep for the selected period.')).toBeVisible()
  expect(await within(stages).findByText('Measured asleep time: 7.5 h')).toBeInTheDocument()
  expect(within(stages).getByLabelText('Measured sleep stage durations')).toBeInTheDocument()
  expect(coverage.textContent).not.toMatch(/\bnights?\b/i)
  expect(stages.textContent).not.toMatch(/\bnights?\b/i)
})

// #186: count real API-client requests; delayed replies deliberately ignore cancellation.
describe('independent training volume lifecycle', () => {
  const volume = (granularity = 'week', sessions = 11) => ({
    granularity,
    totals: { sessions, duration_minutes: 60, distance_meters: 1000, energy_kj: 100 },
    series: [
      {
        bucket: granularity === 'month' ? '2024-12' : '2024-W52',
        sessions,
        duration_minutes: 60,
        distance_meters: 1000,
        energy_kj: 100,
      },
    ],
    by_activity: [],
  })
  const track = () => {
    const requests: URL[] = []
    const listener = ({ request }: { request: Request }) => {
      const url = new URL(request.url)
      if (url.pathname.startsWith('/api/dashboard/') || url.pathname === '/api/status')
        requests.push(url)
    }
    server.events.on('request:start', listener)
    return { requests, stop: () => server.events.removeListener('request:start', listener) }
  }
  const settled = async () => {
    await screen.findByText('46 min')
    await waitFor(() => expect(screen.queryAllByTestId(/^panel-loading-/)).toHaveLength(0))
  }

  it('fetches exactly one volume per toggle and preserves all other panels and pending pagination', async () => {
    setupHandlers()
    let releasePage: (() => void) | undefined
    server.use(
      http.get('/api/dashboard/volume', ({ request }) =>
        HttpResponse.json(volume(new URL(request.url).searchParams.get('granularity')!)),
      ),
    )
    // Keep a loaded workout so pagination is reachable.
    server.use(
      http.get('/api/dashboard/workouts', ({ request }) => {
        if (new URL(request.url).searchParams.has('cursor'))
          return new Promise<Response>((resolve) => {
            releasePage = () =>
              resolve(
                HttpResponse.json({
                  workouts: [
                    {
                      id: 2,
                      activity_type: 'Walking',
                      date: '2024-12-29',
                      duration_minutes: 22,
                      avg_heart_rate: null,
                      distance_meters: null,
                      energy_burned_kj: null,
                      source_name: 'Watch',
                      fingerprint: 'fedcba9876543210',
                    },
                  ],
                  next_cursor: null,
                }),
              )
          })
        return HttpResponse.json({
          workouts: [
            {
              id: 1,
              activity_type: 'Running',
              date: '2024-12-30',
              duration_minutes: 45.5,
              avg_heart_rate: null,
              distance_meters: null,
              energy_burned_kj: null,
              source_name: 'Watch',
              fingerprint: '0123456789abcdef',
            },
          ],
          next_cursor: 'page-two',
        })
      }),
    )
    const tracking = track()
    try {
      const user = userEvent.setup()
      render(<DashboardView />)
      await settled()
      await user.click(screen.getByRole('button', { name: 'Load more workouts' }))
      await waitFor(() => expect(releasePage).toBeDefined())
      tracking.requests.length = 0
      for (const granularity of ['month', 'week']) {
        await user.click(screen.getByRole('button', { name: granularity }))
        await waitFor(() =>
          expect(screen.queryByTestId('panel-loading-volume')).not.toBeInTheDocument(),
        )
        expect(screen.getByText('46 min')).toBeInTheDocument()
      }
      expect(tracking.requests.map((url) => url.pathname)).toEqual([
        '/api/dashboard/volume',
        '/api/dashboard/volume',
      ])
      expect(tracking.requests.map((url) => url.searchParams.get('granularity'))).toEqual([
        'month',
        'week',
      ])
      await act(async () => releasePage!())
      expect(await screen.findByText('22 min')).toBeInTheDocument()
    } finally {
      tracking.stop()
    }
  })

  it('isolates loading, failure and retry to volume and keeps controls available', async () => {
    setupHandlers()
    let release: (() => void) | undefined
    let fail = true
    server.use(
      http.get('/api/dashboard/volume', ({ request }) => {
        const granularity = new URL(request.url).searchParams.get('granularity')!
        if (granularity === 'week') return HttpResponse.json(volume())
        if (fail)
          return new Promise<Response>((resolve) => {
            release = () => resolve(HttpResponse.json({}, { status: 503 }))
          })
        return HttpResponse.json(volume('month', 22))
      }),
    )
    const tracking = track()
    try {
      const user = userEvent.setup()
      render(<DashboardView />)
      await settled()
      tracking.requests.length = 0
      await user.click(screen.getByRole('button', { name: 'month' }))
      expect(screen.getByTestId('panel-loading-volume')).toBeInTheDocument()
      expect(screen.getByText('46 min')).toBeInTheDocument()
      expect(screen.getByLabelText('Filter workouts by source')).toBeEnabled()
      expect(screen.getByRole('button', { name: 'week' })).toBeEnabled()
      await waitFor(() => expect(release).toBeDefined())
      await act(async () => release!())
      expect(await screen.findByText('Could not load training volume.')).toBeInTheDocument()
      expect(screen.queryByText('No data')).not.toBeInTheDocument()
      expect(
        screen.queryByRole('button', { name: 'Retry unavailable panels' }),
      ).not.toBeInTheDocument()
      fail = false
      await user.click(screen.getByRole('button', { name: 'Retry training volume' }))
      await waitFor(() =>
        expect(screen.queryByText('Could not load training volume.')).not.toBeInTheDocument(),
      )
      expect(screen.getByText('46 min')).toBeInTheDocument()
      expect(tracking.requests.map((url) => url.pathname)).toEqual([
        '/api/dashboard/volume',
        '/api/dashboard/volume',
      ])
    } finally {
      tracking.stop()
    }
  })

  it('discards old volume success and failure across toggles, scope generations and unmount', async () => {
    setupHandlers()
    const pending: { url: URL; release: (failed?: boolean) => void; signal: AbortSignal }[] = []
    // This adapter ignores abort so generation guards, rather than fetch cancellation,
    // must reject its late success/failure.
    const request = vi.spyOn(dashboardApi, 'fetchTrainingVolume').mockImplementation(
      (scope = {}, granularity = 'week', signal) =>
        new Promise<TrainingVolumeResponse>((resolve, reject) => {
          const url = new URL('/api/dashboard/volume', window.location.origin)
          url.searchParams.set('granularity', granularity)
          if (scope.start) url.searchParams.set('start', scope.start)
          pending.push({
            url,
            signal: signal!,
            release: (failed = false) =>
              failed
                ? reject(new Error('old volume failure'))
                : resolve(volume(granularity, scope.start ? 33 : 99) as TrainingVolumeResponse),
          })
        }),
    )
    try {
      const user = userEvent.setup()
      const view = render(<DashboardView />)
      await waitFor(() => expect(pending).toHaveLength(1))
      // Controls must remain usable even before volume's first response.
      await user.click(screen.getByRole('button', { name: 'month' }))
      await waitFor(() => expect(pending).toHaveLength(2))
      await user.click(screen.getByRole('button', { name: 'Latest 7 data days' }))
      await waitFor(() => expect(pending).toHaveLength(3))
      expect(pending[2]!.url.searchParams.get('start')).toBe('2024-12-25')
      expect(pending[2]!.url.searchParams.get('granularity')).toBe('month')
      expect(pending[0]!.signal.aborted).toBe(true)
      expect(pending[1]!.signal.aborted).toBe(true)
      await act(async () => pending[2]!.release())
      expect(await screen.findByText('33')).toBeInTheDocument()
      await act(async () => {
        pending[0]!.release()
        pending[1]!.release(true)
      })
      expect(screen.getByText('33')).toBeInTheDocument()
      expect(screen.queryByText('99')).not.toBeInTheDocument()
      expect(screen.queryByText('Could not load training volume.')).not.toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: 'week' }))
      await waitFor(() => expect(pending).toHaveLength(4))
      view.unmount()
      expect(pending[3]!.signal.aborted).toBe(true)
      await act(async () => pending[3]!.release(true))
    } finally {
      request.mockRestore()
    }
  })
})

it('never commits previous volume under a newly selected granularity before effects run', async () => {
  setupHandlers()
  server.use(
    http.get('/api/dashboard/volume', ({ request }) => {
      if (new URL(request.url).searchParams.get('granularity') === 'month')
        return new Promise(() => {})
      return HttpResponse.json({
        granularity: 'week',
        totals: { sessions: 91, duration_minutes: 60, distance_meters: 1000, energy_kj: 100 },
        series: [
          {
            bucket: '2024-W52',
            sessions: 91,
            duration_minutes: 60,
            distance_meters: 1000,
            energy_kj: 100,
          },
        ],
        by_activity: [],
      })
    }),
  )
  const staleCommits: boolean[] = []
  const user = userEvent.setup()
  render(
    <Profiler
      id="volume-visibility"
      onRender={() => {
        // Commit-time DOM inspection precedes passive effects, where requests start.
        if (
          screen.queryByRole('button', { name: 'month' })?.getAttribute('aria-pressed') === 'true'
        )
          staleCommits.push(screen.queryByText('91') !== null)
      }}
    >
      <DashboardView />
    </Profiler>,
  )
  await screen.findByText('91')
  await user.click(screen.getByRole('button', { name: 'month' }))
  expect(staleCommits.length).toBeGreaterThan(0)
  expect(staleCommits).not.toContain(true)
})

describe('DashboardView accessibility and responsive states', () => {
  it('renders named panel regions without adding a duplicate main landmark', async () => {
    setupHandlers()
    render(<DashboardView />)
    await within(screen.getByRole('region', { name: /Recent Workouts/ })).findByText('46 min')

    expect(screen.queryByRole('main')).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Dashboard' })).toBeInTheDocument()
    expect(screen.getByRole('region', { name: /Activity Rings/ })).toBeInTheDocument()
    expect(screen.getByRole('region', { name: /Training Volume/ })).toBeInTheDocument()
    expect(screen.getByRole('region', { name: /Recent Workouts/ })).toBeInTheDocument()
    expect(screen.getByRole('region', { name: /Daily Steps/ })).toBeInTheDocument()
    expect(screen.getByRole('region', { name: /Resting Heart Rate/ })).toBeInTheDocument()
    expect(screen.getByRole('region', { name: /Sleep Interval Coverage/ })).toBeInTheDocument()
    expect(screen.getByRole('region', { name: /Measured Sleep Stages/ })).toBeInTheDocument()
    expect(screen.getByRole('region', { name: /Metric Availability/ })).toBeInTheDocument()

    // Scrollable tables expose keyboard-focusable regions and scoped column headers
    const workoutsTableRegion = screen.getByRole('region', { name: 'Recent workouts table' })
    expect(workoutsTableRegion).toHaveAttribute('tabindex', '0')
    const headers = within(workoutsTableRegion).getAllByRole('columnheader')
    expect(headers).toHaveLength(7)
    for (const header of headers) {
      expect(header).toHaveAttribute('scope', 'col')
    }
    // Rows preserve table semantics while the workout title is a native button
    expect(within(workoutsTableRegion).getAllByRole('row')).toHaveLength(2)
    expect(
      within(workoutsTableRegion).getByRole('button', { name: /5 Jun 2026.*Running/ }),
    ).toBeInTheDocument()
  })

  it('tracks active period presets with aria-pressed and links validation alerts to inputs', async () => {
    setupHandlers()
    const user = userEvent.setup()
    render(<DashboardView />)

    const preset7 = await screen.findByRole('button', { name: 'Latest 7 data days' })
    const preset30 = screen.getByRole('button', { name: 'Latest 30 data days' })
    const presetAll = screen.getByRole('button', { name: 'All available data' })
    await waitFor(() => expect(preset7).toBeEnabled())

    expect(preset7).toHaveAttribute('aria-pressed', 'false')
    await user.click(preset7)
    expect(preset7).toHaveAttribute('aria-pressed', 'true')
    expect(preset30).toHaveAttribute('aria-pressed', 'false')
    expect(presetAll).toHaveAttribute('aria-pressed', 'false')

    await user.click(screen.getByRole('button', { name: 'Reset' }))
    expect(preset7).toHaveAttribute('aria-pressed', 'false')

    // Invalid custom date links error alert via aria-describedby and aria-invalid
    const startInput = screen.getByLabelText('Period start')
    const endInput = screen.getByLabelText('Period end')
    fireEvent.change(startInput, { target: { value: '2024-02-30' } })
    fireEvent.change(endInput, { target: { value: '2024-03-01' } })
    await user.click(screen.getByRole('button', { name: 'Apply custom period' }))

    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent(/valid calendar dates/i)
    expect(startInput).toHaveAttribute('aria-invalid', 'true')
    expect(endInput).toHaveAttribute('aria-invalid', 'true')
    expect(startInput).toHaveAttribute('aria-describedby', alert.id)
    expect(endInput).toHaveAttribute('aria-describedby', alert.id)

    fireEvent.change(startInput, { target: { value: '2024-02-01' } })
    await user.click(screen.getByRole('button', { name: 'Apply custom period' }))
    expect(startInput).toHaveAttribute('aria-invalid', 'false')
    expect(endInput).toHaveAttribute('aria-invalid', 'false')
  })

  it('marks loading sections aria-busy and announces empty, unavailable and error states', async () => {
    let releaseSummary: (() => void) | undefined
    setupHandlers()
    server.use(
      http.get(
        '/api/dashboard/summary',
        () =>
          new Promise((resolve) => {
            releaseSummary = () => resolve(HttpResponse.json({ days: [] }))
          }),
      ),
      http.get('/api/dashboard/sleep/stages', () =>
        HttpResponse.json({
          total_asleep_hours: 0,
          stages_hours: {},
          stage_data_available: false,
          message: 'No sleep stage breakdown recorded for this range.',
        }),
      ),
      http.get('/api/dashboard/workouts', () => HttpResponse.json({}, { status: 500 })),
    )

    const user = userEvent.setup()
    render(<DashboardView />)

    const ringsRegion = screen.getByRole('region', { name: /Activity Rings/ })
    expect(ringsRegion).toHaveAttribute('aria-busy', 'true')
    expect(within(ringsRegion).getByRole('status')).toHaveAttribute('aria-live', 'polite')

    // Partial failure banner and workouts error state both expose alert roles
    const workoutsRegion = screen.getByRole('region', { name: /Recent Workouts/ })
    expect(await within(workoutsRegion).findByRole('alert')).toHaveTextContent(
      /Could not load workouts/i,
    )
    expect(
      screen
        .getAllByRole('alert')
        .some((node) => /Could not load: workouts/i.test(node.textContent ?? '')),
    ).toBe(true)

    // Unavailable sleep stages message is exposed as a status region
    const stagesRegion = screen.getByRole('region', { name: /Measured Sleep Stages/ })
    expect(within(stagesRegion).getByRole('status')).toHaveTextContent(
      /No sleep stage breakdown recorded/i,
    )

    // Resolving summary clears aria-busy and shows accessible empty status
    await waitFor(() => expect(releaseSummary).toBeDefined())
    await act(async () => releaseSummary?.())
    await waitFor(() => expect(ringsRegion).not.toHaveAttribute('aria-busy'))
    expect(within(ringsRegion).getByRole('status')).toHaveTextContent(
      'No dataNo activity ring data to display.',
    )

    // Empty saved-view submission links inline alert to the view name input
    await user.click(screen.getByRole('button', { name: 'Save view' }))
    const viewNameInput = screen.getByLabelText('Saved view name')
    expect(viewNameInput).toHaveAttribute('aria-invalid', 'true')
    const saveErrorId = viewNameInput.getAttribute('aria-describedby')
    expect(saveErrorId).toBeTruthy()
    expect(document.getElementById(saveErrorId!)).toHaveAttribute('role', 'alert')
  })

  it('sorts activity ring dates descending, switches days locally without new requests, and resets on scope change', async () => {
    setupHandlers()
    let summaryRequests = 0
    server.use(
      http.get('/api/dashboard/summary', () => {
        summaryRequests += 1
        return HttpResponse.json({
          days: [
            {
              date: '2026-06-03',
              energy_kj: 1800,
              energy_goal_kj: 2500,
              exercise_min: 20,
              exercise_goal_min: 30,
              stand_hours: 9,
              stand_goal_hours: 12,
            },
            {
              date: '2026-06-05',
              energy_kj: 3200,
              energy_goal_kj: 2500,
              exercise_min: 55,
              exercise_goal_min: 30,
              stand_hours: 14,
              stand_goal_hours: 12,
            },
            {
              date: '2026-06-04',
              energy_kj: 2400,
              energy_goal_kj: 2500,
              exercise_min: 35,
              exercise_goal_min: 30,
              stand_hours: 11,
              stand_goal_hours: 12,
            },
          ],
        })
      }),
    )
    const user = userEvent.setup()
    render(<DashboardView />)

    const ringsRegion = screen.getByRole('region', { name: /Activity Rings/ })
    const dateSelect = (await within(ringsRegion).findByLabelText(
      'Activity rings date',
    )) as HTMLSelectElement
    expect(Array.from(dateSelect.options).map((option) => option.value)).toEqual([
      '2026-06-05',
      '2026-06-04',
      '2026-06-03',
    ])
    expect(dateSelect.value).toBe('2026-06-05')
    expect(within(ringsRegion).getByText('3,200 / 2,500 kJ')).toBeInTheDocument()
    expect(summaryRequests).toBe(1)

    await user.selectOptions(dateSelect, '2026-06-03')
    expect(within(ringsRegion).getByText('1,800 / 2,500 kJ')).toBeInTheDocument()
    expect(summaryRequests).toBe(1)

    await user.click(screen.getByRole('button', { name: 'Latest 7 data days' }))
    await waitFor(() => expect(summaryRequests).toBe(2))
    const resetSelect = (await within(ringsRegion).findByLabelText(
      'Activity rings date',
    )) as HTMLSelectElement
    expect(resetSelect.value).toBe('2026-06-05')
    expect(within(ringsRegion).getByText('3,200 / 2,500 kJ')).toBeInTheDocument()
  })

  it('shows active workout filter scope near volume and workouts and clears only workout filters', async () => {
    setupHandlers()
    const user = userEvent.setup()
    render(<DashboardView />)

    await user.click(await screen.findByRole('button', { name: 'Latest 7 data days' }))
    await user.click(await screen.findByRole('button', { name: /Running 1/ }))

    const scopeNotice = await screen.findByRole('status', {
      name: 'Active workout and training volume filters',
    })
    expect(scopeNotice).toHaveTextContent(/Running/)
    expect(scopeNotice).toHaveTextContent(/Training Volume and Recent Workouts/i)

    await user.click(screen.getByRole('button', { name: 'Clear workout filters' }))
    await waitFor(() =>
      expect(
        screen.queryByRole('status', { name: 'Active workout and training volume filters' }),
      ).not.toBeInTheDocument(),
    )
    expect(window.location.search).toContain('start=2024-12-25')
    expect(window.location.search).toContain('end=2024-12-31')
    expect(window.location.search).not.toContain('activity_type=')
  })

  it('never commits stale workouts or rings under a newly selected scope before effects run', async () => {
    setupHandlers()
    server.use(
      http.get('/api/dashboard/summary', ({ request }) => {
        if (new URL(request.url).searchParams.get('start') === '2024-12-25') {
          return new Promise(() => {})
        }
        return HttpResponse.json({
          days: [
            {
              date: '2026-06-05',
              energy_kj: 3200,
              energy_goal_kj: 2500,
              exercise_min: 55,
              exercise_goal_min: 30,
              stand_hours: 14,
              stand_goal_hours: 12,
            },
          ],
        })
      }),
      http.get('/api/dashboard/workouts', ({ request }) => {
        if (new URL(request.url).searchParams.get('start') === '2024-12-25') {
          return new Promise(() => {})
        }
        return HttpResponse.json({
          workouts: [
            {
              id: 1,
              activity_type: 'Running',
              date: '2026-06-05T07:00:00+08:00',
              duration_minutes: 45.5,
              avg_heart_rate: 148,
              distance_meters: 8500,
              energy_burned_kj: 2500,
              source_name: 'Apple Watch',
              fingerprint: '0123456789abcdef',
            },
          ],
          next_cursor: null,
        })
      }),
    )
    const staleCommits: { workout: boolean; rings: boolean }[] = []
    const user = userEvent.setup()
    render(
      <Profiler
        id="scope-visibility"
        onRender={() => {
          const scopeText = screen.queryByLabelText('Active dashboard scope')?.textContent ?? ''
          if (scopeText.includes('25 Dec 2024 to 31 Dec 2024')) {
            const workoutsRegion = screen.queryByRole('region', { name: /Recent Workouts/ })
            staleCommits.push({
              workout: workoutsRegion
                ? within(workoutsRegion).queryByText('46 min') !== null
                : false,
              rings: screen.queryByText('3,200 / 2,500 kJ') !== null,
            })
          }
        }}
      >
        <DashboardView />
      </Profiler>,
    )
    await within(screen.getByRole('region', { name: /Recent Workouts/ })).findByText('46 min')
    await screen.findByText('3,200 / 2,500 kJ')
    const preset7 = screen.getByRole('button', { name: 'Latest 7 data days' })
    await waitFor(() => expect(preset7).toBeEnabled())
    await user.click(preset7)
    expect(staleCommits.length).toBeGreaterThan(0)
    expect(staleCommits.some((entry) => entry.workout || entry.rings)).toBe(false)
  })

  it('distinguishes coverage failure from missing import data in period controls and section headers', async () => {
    setupHandlers()
    server.use(http.get('/api/status', () => HttpResponse.json({}, { status: 500 })))
    render(<DashboardView />)

    expect(await screen.findByText(/Imported coverage could not be loaded/i)).toBeInTheDocument()
    expect(screen.queryByText(/import data to choose a period/i)).not.toBeInTheDocument()
    expect(
      screen.getByRole('heading', { name: 'Activity Rings (Period unavailable)' }),
    ).toBeInTheDocument()
    expect(screen.queryByText(/Latest available day in/i)).not.toBeInTheDocument()
  })

  it('keeps a ready import with missing coverage distinct from a missing import', async () => {
    setupHandlers()
    server.use(
      http.get('/api/status', () =>
        HttpResponse.json({
          readiness: 'ready',
          dataset: { coverage_start: null, coverage_end: '2024-12-31' },
        }),
      ),
    )
    render(<DashboardView />)
    expect(await screen.findByText(/Imported dates are unavailable/)).toBeInTheDocument()
    expect(screen.queryByText(/import data to choose a period/i)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Latest 7 data days' })).toBeDisabled()
    expect(
      screen.getByRole('heading', { name: 'Activity Rings (Period unavailable)' }),
    ).toBeInTheDocument()
    expect(await screen.findByText('Recorded day')).toBeInTheDocument()
    expect(screen.queryByText('Latest available day')).not.toBeInTheDocument()
  })

  it('clears invalid period drafts on Reset from default scope and when reapplying an active preset', async () => {
    setupHandlers()
    const user = userEvent.setup()
    render(<DashboardView />)

    const startInput = await screen.findByLabelText('Period start')
    const endInput = screen.getByLabelText('Period end')
    const applyBtn = screen.getByRole('button', { name: 'Apply custom period' })
    const preset7 = screen.getByRole('button', { name: 'Latest 7 data days' })
    await waitFor(() => expect(preset7).toBeEnabled())

    // Invalid draft while already on default scope must be cleared by Reset
    fireEvent.change(startInput, { target: { value: '2024-02-30' } })
    fireEvent.change(endInput, { target: { value: '2024-03-01' } })
    await user.click(applyBtn)
    expect(screen.getByRole('alert')).toHaveTextContent(/valid calendar dates/i)

    await user.click(screen.getByRole('button', { name: 'Reset' }))
    expect(startInput).toHaveValue('')
    expect(endInput).toHaveValue('')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    // Invalid draft after selecting 7d must be cleared when clicking 7d again
    await user.click(preset7)
    expect(startInput).toHaveValue('2024-12-25')
    fireEvent.change(startInput, { target: { value: '2024-02-30' } })
    await user.click(applyBtn)
    expect(screen.getByRole('alert')).toHaveTextContent(/valid calendar dates/i)

    await user.click(preset7)
    expect(startInput).toHaveValue('2024-12-25')
    expect(endInput).toHaveValue('2024-12-31')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('updates Activity Rings latest vs selected status and scopes multi-year ring selectors by month', async () => {
    setupHandlers()
    const manyDays = Array.from({ length: 400 }, (_, idx) => {
      const date = new Date(Date.UTC(2026, 5, 10 - idx)).toISOString().slice(0, 10)
      return {
        date,
        energy_kj: 2000 + idx,
        energy_goal_kj: 2500,
        exercise_min: 30,
        exercise_goal_min: 30,
        stand_hours: 10,
        stand_goal_hours: 12,
      }
    })
    let summaryRequests = 0
    server.use(
      http.get('/api/dashboard/summary', () => {
        summaryRequests += 1
        return HttpResponse.json({ days: manyDays })
      }),
    )
    const user = userEvent.setup()
    render(<DashboardView />)

    const ringsRegion = screen.getByRole('region', { name: /Activity Rings/ })
    const monthSelect = (await within(ringsRegion).findByLabelText(
      'Activity rings month',
    )) as HTMLSelectElement
    const dateSelect = within(ringsRegion).getByLabelText(
      'Activity rings date',
    ) as HTMLSelectElement

    // Initial render mounts only days in the active month instead of all 400 days
    expect(dateSelect.options.length).toBeLessThanOrEqual(31)
    expect(monthSelect.options.length).toBeGreaterThan(12)
    expect(within(ringsRegion).getByText('Latest available day')).toBeInTheDocument()

    // Selecting an older day updates status from Latest available day to Selected day
    await user.selectOptions(dateSelect, '2026-06-05')
    expect(within(ringsRegion).getByText('Selected day')).toBeInTheDocument()
    expect(within(ringsRegion).queryByText('Latest available day')).not.toBeInTheDocument()

    // Switching to an earlier year/month updates the day select locally without refetching
    await user.selectOptions(monthSelect, '2025-07')
    expect(dateSelect.value).toBe('2025-07-31')
    expect(within(ringsRegion).getByText('Selected day')).toBeInTheDocument()
    expect(summaryRequests).toBe(1)
  })

  it('rounds fractional workout heart rate to whole bpm and displays active workout filters once', async () => {
    setupHandlers()
    server.use(
      http.get('/api/dashboard/workouts', () =>
        HttpResponse.json({
          workouts: [
            {
              id: 1,
              activity_type: 'Running',
              date: '2026-06-05T07:00:00+08:00',
              duration_minutes: 45.5,
              avg_heart_rate: 148.64,
              distance_meters: 8540,
              energy_burned_kj: 2500.4,
              source_name: 'Apple Watch',
              fingerprint: '0123456789abcdef',
            },
          ],
          next_cursor: null,
        }),
      ),
    )
    const user = userEvent.setup()
    render(<DashboardView />)

    expect(await screen.findByText('149 bpm')).toBeInTheDocument()
    expect(screen.queryByText('148.64 bpm')).not.toBeInTheDocument()
    expect(
      within(screen.getByRole('region', { name: /Recent Workouts/ })).getByText('46 min'),
    ).toBeInTheDocument()
    expect(screen.getAllByText('8.5 km').length).toBeGreaterThanOrEqual(1)
    expect(screen.getAllByText('2,500 kJ').length).toBeGreaterThanOrEqual(1)

    await user.click(screen.getByRole('button', { name: /Running 1/ }))
    expect(
      await screen.findByRole('status', { name: 'Active workout and training volume filters' }),
    ).toBeInTheDocument()
    // Avoid repeating the same filter sentence three times across cards
    expect(screen.queryByText('Filtered to Running.')).not.toBeInTheDocument()
  })

  it('shows period context and a single latest readout without duplicate headings across trend panels', async () => {
    setupHandlers()
    render(<DashboardView />)

    const visibleHeadings = (figure: HTMLElement) =>
      within(figure)
        .queryAllByRole('heading')
        .filter((heading) => !heading.classList.contains('sr-only'))

    const stepsRegion = screen.getByRole('region', { name: /Daily Steps/ })
    const stepsFigure = await within(stepsRegion).findByRole('figure')
    expect(within(stepsRegion).getByText(/2 of 2 days recorded/i)).toBeInTheDocument()
    expect(within(stepsRegion).getAllByText('7,600 steps')).toHaveLength(1)
    expect(stepsFigure.querySelector('figcaption')?.textContent).toMatch(/latest/i)
    expect(stepsFigure.querySelector('figcaption')?.textContent).toContain('6 Jun 2026')
    expect(visibleHeadings(stepsFigure)).toHaveLength(0)

    const heartRegion = screen.getByRole('region', { name: /Resting Heart Rate/ })
    const heartFigure = await within(heartRegion).findByRole('figure')
    expect(within(heartRegion).getByText(/1 of 1 week recorded/i)).toBeInTheDocument()
    expect(within(heartRegion).getAllByText('51 bpm')).toHaveLength(1)
    expect(heartFigure.querySelector('figcaption')?.textContent).toMatch(/latest/i)
    expect(heartFigure.querySelector('figcaption')?.textContent).toMatch(
      /week\s+(?:of|beginning)\s+1 Jun 2026/i,
    )
    expect(heartRegion.textContent).toMatch(/weekly\s+(?:average|avg)/i)
    expect(visibleHeadings(heartFigure)).toHaveLength(0)

    const sleepRegion = screen.getByRole('region', { name: /Sleep Interval Coverage/ })
    const sleepFigure = await within(sleepRegion).findByRole('figure')
    expect(within(sleepRegion).getByText(/1 of 1 day recorded/i)).toBeInTheDocument()
    expect(within(sleepRegion).getByText(/Includes awake and in-bed records/i)).toBeInTheDocument()
    expect(within(sleepRegion).getAllByText('7 h 30 min')).toHaveLength(1)
    expect(within(sleepRegion).queryByText('7.5 h')).not.toBeInTheDocument()
    expect(within(sleepRegion).queryByText('450 min')).not.toBeInTheDocument()
    expect(sleepFigure.querySelector('figcaption')?.textContent).toMatch(/latest/i)
    expect(sleepFigure.querySelector('figcaption')?.textContent).toContain('5 Jun 2026')
    expect(visibleHeadings(sleepFigure)).toHaveLength(0)
  })

  it('uses the singular unit for a lone step in the selected day and latest trend reading', async () => {
    setupHandlers()
    server.use(
      http.get('/api/dashboard/steps', () =>
        HttpResponse.json({
          metric_label: 'Steps',
          metric_unit: 'count',
          granularity: 'day',
          series: [{ bucket: '2024-12-31', value: 1 }],
        }),
      ),
    )
    render(<DashboardView />)

    const trends = screen.getByRole('region', { name: /Daily Steps/ })
    expect(await within(trends).findByText('1 step')).toBeInTheDocument()
    expect(within(trends).getAllByText('1 step')).toHaveLength(1)
    const week = screen.getByRole('region', { name: 'Steps' })
    expect(await within(week).findByText('1 step')).toBeInTheDocument()
  })

  it('dismisses the saved views popover on Escape, Close button, and outside click with readable mobile input', async () => {
    setupHandlers()
    const user = userEvent.setup()
    render(<DashboardView />)

    const trigger = await screen.findByText('Saved views', { selector: 'summary span' })
    const summary = trigger.closest('summary') as HTMLElement
    const details = summary.closest('details') as HTMLDetailsElement
    const input = screen.getByLabelText('Saved view name')

    // Avoid flex-1 in flex-col (which collapses height on mobile); keep sm:flex-1 and explicit h-9
    expect(input.className.split(/\s+/)).not.toContain('flex-1')
    expect(input.className).toContain('sm:flex-1')
    expect(input.className).toContain('h-9')

    await user.click(summary)
    expect(details.open).toBe(true)

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(details.open).toBe(false)
    expect(document.activeElement).toBe(summary)

    await user.click(summary)
    expect(details.open).toBe(true)

    await user.click(screen.getByRole('button', { name: 'Close saved views' }))
    expect(details.open).toBe(false)
    expect(document.activeElement).toBe(summary)

    await user.click(summary)
    expect(details.open).toBe(true)

    fireEvent.pointerDown(screen.getByRole('button', { name: 'Reset' }))
    expect(details.open).toBe(false)
  })

  it('shows inline default panel period explanation without duplicate scope or disclosure chrome and lifts header stacking', async () => {
    setupHandlers()
    const { container } = render(<DashboardView />)

    expect(await screen.findByText('Imported coverage: 1 Jan 2024 to 31 Dec 2024')).toBeVisible()
    expect(container.querySelector('.tti-dashboard-header')).toHaveClass('z-30')
    expect(screen.queryByRole('button', { name: 'Panel period details' })).not.toBeInTheDocument()

    const scopes = screen.getAllByLabelText('Active dashboard scope')
    expect(scopes).toHaveLength(1)
    expect(scopes[0]).toBeVisible()
    expect(scopes[0]!.className.split(/\s+/)).not.toContain('sr-only')
    expect(scopes[0]).toHaveTextContent('Default panel periods: 7, 30 or 90 days')
  })

  it('constrains 160-character activity, source, and saved view names against horizontal overflow', async () => {
    const longActivity = 'A'.repeat(160)
    const longSource = 'B'.repeat(160)
    const longSavedName = 'C'.repeat(160)
    window.history.replaceState(
      {},
      '',
      `?tab=workouts&activity_type=${longActivity}&source=${longSource}`,
    )
    setupHandlers()
    server.use(
      http.get('/api/saved-views', () =>
        HttpResponse.json([
          {
            id: 'sv_long',
            title: longSavedName,
            query: { tab: 'workouts', activityType: longActivity, source: longSource },
          },
        ]),
      ),
    )
    render(<DashboardView />)

    const sourceSelect = await screen.findByLabelText('Filter workouts by source')
    expect(sourceSelect.className).toContain('min-w-0')
    expect(sourceSelect.className).toContain('max-w-full')

    const activityPill = screen.getByRole('button', { name: new RegExp(longActivity) })
    expect(activityPill.className).toContain('min-w-0')
    expect(activityPill.className).toContain('max-w-full')

    const filterNotice = screen.getByRole('status', {
      name: 'Active workout and training volume filters',
    })
    expect(filterNotice.querySelector('p')?.className).toContain('[overflow-wrap:anywhere]')

    const savedButton = await screen.findByRole('button', { name: longSavedName })
    expect(savedButton.className).toContain('max-w-full')
    expect(savedButton.className).toContain('[overflow-wrap:anywhere]')
  })

  it.each([
    ['hero only when both panels have data', [{ bucket: '2024-12-31', value: 7600 }], 'Steps'],
    ['Daily Steps fallback for older real 0', [{ bucket: '2024-12-10', value: 0 }], /Daily Steps/],
    ['omitted when no measured steps exist', [], null],
  ] as const)('places the step note cleanly (%s)', async (_label, series, target) => {
    setupHandlers()
    server.use(
      http.get('/api/dashboard/steps', () => HttpResponse.json({ ...EMPTY_TREND, series })),
    )
    render(<DashboardView />)
    const daily = screen.getByRole('region', { name: /Daily Steps/ })
    if (!target) {
      expect(await within(daily).findByText('No readings to show for this period.')).toBeVisible()
      expect(daily.textContent).not.toMatch(/recorded/i)
      expect(screen.queryByText(STEP_COUNTING_NOTE)).not.toBeInTheDocument()
      return
    }
    const region = screen.getByRole('region', { name: target })
    expect(await within(region).findByText(STEP_COUNTING_NOTE)).toBeVisible()
    expect(screen.getAllByText(STEP_COUNTING_NOTE)).toHaveLength(1)
    for (const nonStep of [/Resting Heart Rate/, /Sleep Interval Coverage/]) {
      expect(
        within(screen.getByRole('region', { name: nonStep })).queryByText(STEP_COUNTING_NOTE),
      ).toBeNull()
    }
  })

  it('offers a Steps Chat draft only for unfiltered hero data from one import generation', async () => {
    const onDraftInChat = vi.fn()
    const mount = (
      search: string,
      resource: TrendResponse['resource'],
      withHandler = true,
      stepsId = 'ds_alpha',
    ) => {
      window.history.replaceState({}, '', search)
      setupHandlers()
      server.use(
        http.get('/api/status', () =>
          HttpResponse.json({
            readiness: 'ready',
            dataset: { id: 'ds_alpha', coverage_start: '2026-03-09', coverage_end: '2026-06-10' },
          }),
        ),
        http.get('/api/dashboard/steps', () =>
          HttpResponse.json({
            ...STEPS_TREND,
            ...(resource ? { resource: { ...resource, dataset_version_id: stepsId } } : {}),
          }),
        ),
      )
      return render(<DashboardView {...(withHandler ? { onDraftInChat } : {})} />)
    }
    const settledHero = async () => {
      const hero = screen.getByRole('region', { name: 'Steps' })
      await waitFor(() => expect(hero).not.toHaveAttribute('aria-busy'))
      return hero
    }

    const ready = mount('?tab=dashboard', { state: 'success' })
    const hero = await settledHero()
    expect(within(hero).getByText('4–10 Jun 2026')).toBeVisible()
    fireEvent.click(within(hero).getByRole('button', { name: /^Draft in Chat/ }))
    expect(onDraftInChat).toHaveBeenCalledExactlyOnceWith(
      'Compare steps from 4 Jun 2026 to 10 Jun 2026 vs 28 May 2026 to 3 Jun 2026',
      'ds_alpha',
    )
    ready.unmount()

    for (const [search, resource, withHandler, stepsId] of [
      ['?tab=dashboard', null, true, 'ds_alpha'],
      ['?tab=dashboard', { state: 'stale' }, true, 'ds_alpha'],
      ['?tab=dashboard', { state: 'success' }, true, 'ds_beta'],
      ['?tab=workouts&source=Apple%20Watch', { state: 'success' }, true, 'ds_alpha'],
      ['?tab=workouts&activity_type=Running', { state: 'success' }, true, 'ds_alpha'],
      ['?tab=dashboard', { state: 'success' }, false, 'ds_alpha'],
    ] as const) {
      const view = mount(search, resource, withHandler, stepsId)
      const blocked = await settledHero()
      expect(within(blocked).queryByRole('button', { name: /^Draft in Chat/ })).toBeNull()
      view.unmount()
    }
    expect(onDraftInChat).toHaveBeenCalledOnce()
  })

  it('falls back to a daily-average Steps Chat draft only when prior coverage is short', async () => {
    const onDraftInChat = vi.fn()
    const mount = ({
      search = '?tab=dashboard',
      readiness = 'ready',
      dataset = { id: 'ds_demo', coverage_start: '2026-06-01', coverage_end: '2026-06-10' },
      granularity = 'day' as TrendResponse['granularity'],
      series = STEPS_TREND.series,
      resource = { state: 'success' as const },
      stepsId = 'ds_demo',
      withHandler = true,
    }: {
      search?: string
      readiness?: string
      dataset?: { id: string; coverage_start: string; coverage_end: string } | null
      granularity?: TrendResponse['granularity']
      series?: TrendResponse['series']
      resource?: TrendResponse['resource']
      stepsId?: string
      withHandler?: boolean
    } = {}) => {
      window.history.replaceState({}, '', search)
      setupHandlers()
      server.use(
        http.get('/api/status', () => HttpResponse.json({ readiness, dataset })),
        http.get('/api/dashboard/steps', () =>
          HttpResponse.json({
            ...STEPS_TREND,
            granularity,
            series,
            ...(resource ? { resource: { ...resource, dataset_version_id: stepsId } } : {}),
          }),
        ),
      )
      return render(<DashboardView {...(withHandler ? { onDraftInChat } : {})} />)
    }
    const settledHero = async () => {
      const hero = screen.getByRole('region', { name: 'Steps' })
      await waitFor(() => expect(hero).not.toHaveAttribute('aria-busy'))
      return hero
    }

    // Default 10-day demo (1–10 Jun) shows 4–10 Jun; prior 28 May–3 Jun predates coverage.
    const demo = mount()
    const hero = await settledHero()
    const range = within(hero).getByText('4–10 Jun 2026')
    expect(range).toBeVisible()
    const action = within(hero).getByRole('button', {
      name: 'Draft in Chat Average steps per day with usable readings',
    })
    expect(action).not.toHaveAttribute('aria-label')
    expect(action).toHaveAccessibleDescription(
      '4–10 Jun 2026 Opens Chat with an editable question. Nothing is sent until you select Ask.',
    )
    expect(action.getAttribute('aria-describedby')?.split(/\s+/)).toContain(range.id)
    expect(action).toHaveTextContent('Average steps per day with usable readings')
    expect(action.textContent).not.toContain('4 Jun 2026')
    expect(onDraftInChat).not.toHaveBeenCalled()
    fireEvent.click(action)
    expect(onDraftInChat).toHaveBeenCalledExactlyOnceWith(
      'Average daily steps from 4 Jun 2026 to 10 Jun 2026',
      'ds_demo',
    )
    // Changing the active import removes the stale draft action instead of offering the old dataset.
    server.use(
      http.get('/api/status', () =>
        HttpResponse.json({
          readiness: 'ready',
          dataset: { id: 'ds_next', coverage_start: '2026-06-05', coverage_end: '2026-06-10' },
        }),
      ),
      http.get('/api/dashboard/steps', () =>
        HttpResponse.json({
          ...STEPS_TREND,
          resource: { state: 'success', dataset_version_id: 'ds_next' },
        }),
      ),
    )
    fireEvent.click(screen.getByRole('button', { name: 'All available data' }))
    await waitFor(() =>
      expect(within(hero).queryByRole('button', { name: /^Draft in Chat/ })).toBeNull(),
    )
    demo.unmount()

    // Real zero step readings in a covered sparse window still qualify on click.
    const zeroView = mount({ series: [{ bucket: '2026-06-05', value: 0 }] })
    const zeroHero = await settledHero()
    fireEvent.click(within(zeroHero).getByRole('button', { name: /^Draft in Chat/ }))
    expect(onDraftInChat).toHaveBeenCalledTimes(2)
    expect(onDraftInChat).toHaveBeenLastCalledWith(
      'Average daily steps from 4 Jun 2026 to 10 Jun 2026',
      'ds_demo',
    )
    zeroView.unmount()

    // Covered 2–6 day sparse window drafts its displayed hero range only.
    const shortView = mount({
      search: '?tab=dashboard&start=2026-06-02&end=2026-06-05',
      series: [{ bucket: '2026-06-05', value: 12100 }],
    })
    const shortHero = await settledHero()
    expect(within(shortHero).getByText('2–5 Jun 2026')).toBeVisible()
    fireEvent.click(within(shortHero).getByRole('button', { name: /^Draft in Chat/ }))
    expect(onDraftInChat).toHaveBeenCalledTimes(3)
    expect(onDraftInChat).toHaveBeenLastCalledWith(
      'Average daily steps from 2 Jun 2026 to 5 Jun 2026',
      'ds_demo',
    )
    shortView.unmount()

    for (const opts of [
      // No synthetic 1-day average at coverage start.
      {
        search: '?tab=dashboard&start=2026-06-01&end=2026-06-01',
        series: [{ bucket: '2026-06-01', value: 4200 }],
      },
      // Partially out-of-coverage current display (6-day import shown as 7 days).
      { dataset: { id: 'ds_demo', coverage_start: '2026-06-05', coverage_end: '2026-06-10' } },
      // Invalid/non-ready import status.
      { readiness: 'no_active_import', dataset: null },
      // Generation mismatch, stale/absent/unavailable resource, non-daily granularity, no usable rows, filters, busy Chat.
      { stepsId: 'ds_other' },
      { resource: { state: 'stale' as const } },
      { resource: null },
      { resource: { state: 'unavailable' as const } },
      { granularity: 'week' as const },
      { series: [{ bucket: '2026-06-05', value: null }] },
      { search: '?tab=workouts&source=Apple%20Watch' },
      { search: '?tab=workouts&activity_type=Running' },
      { withHandler: false },
    ]) {
      const view = mount(opts)
      const blocked = await settledHero()
      expect(within(blocked).queryByRole('button', { name: /^Draft in Chat/ })).toBeNull()
      view.unmount()
    }
    expect(onDraftInChat).toHaveBeenCalledTimes(3)
  })

  describe('activity ring date validation', () => {
    const ringDay = (
      date: unknown,
      energy_kj: number | null,
      exercise_min: number | null = 30,
      stand_hours: number | null = 10,
    ) => ({
      ...(date === undefined ? {} : { date }),
      energy_kj,
      energy_goal_kj: 2500,
      exercise_min,
      exercise_goal_min: 30,
      stand_hours,
      stand_goal_hours: 12,
    })

    it('keeps the full App dashboard mounted for the mixed V2 summary payload and navigates valid days newest-first', async () => {
      window.history.replaceState({}, '', '?tab=dashboard')
      setupHandlers()
      let summaryRequests = 0
      server.use(
        http.get('/api/dashboard/summary', () => {
          summaryRequests += 1
          return HttpResponse.json({
            days: [
              ringDay('2026-08-05', 3210, 45, 13),
              ringDay('2026-08-03x', 9111, 91, 19),
              ringDay('2026-08-02T00:00:00', 9222, 92, 20),
              ringDay('2026-08-01 ', 9333, 93, 21),
              ringDay('2026-08-01', 0, 0, 0),
              ringDay('2026-08-00', 9444, 94, 22),
            ],
          })
        }),
      )
      const { App } = await import('@/app.tsx')
      const user = userEvent.setup()
      render(<App />)

      const workoutsRegion = await screen.findByRole('region', { name: /Recent Workouts/ })
      expect(await within(workoutsRegion).findByText('46 min')).toBeVisible()
      expect(screen.queryByText('This view could not be loaded.')).not.toBeInTheDocument()

      const ringsRegion = screen.getByRole('region', { name: /Activity Rings/ })
      const dateSelect = (await within(ringsRegion).findByLabelText(
        'Activity rings date',
      )) as HTMLSelectElement
      expect(Array.from(dateSelect.options).map((opt) => [opt.value, opt.textContent])).toEqual([
        ['2026-08-05', '5 Aug 2026'],
        ['2026-08-01', '1 Aug 2026'],
      ])
      expect(dateSelect.value).toBe('2026-08-05')
      expect(within(ringsRegion).getByText('3,210 / 2,500 kJ')).toBeVisible()
      expect(ringsRegion.textContent).not.toMatch(/9,111|9,222|9,333|9,444|2 Aug 2026/)

      await user.selectOptions(dateSelect, '2026-08-01')
      expect(within(ringsRegion).getByText('Selected day')).toBeVisible()
      expect(within(ringsRegion).getByText('0 / 2,500 kJ')).toBeVisible()
      expect(within(ringsRegion).getByText('0 / 30 min')).toBeVisible()
      expect(within(ringsRegion).getByText('0 / 12 h')).toBeVisible()
      expect(summaryRequests).toBe(1)
    })

    it.each([
      {
        name: 'keeps valid leap day while rejecting rolled-over and padded dates without marking calendar',
        days: [
          ringDay('2026-02-30', 9555, 95, 23),
          ringDay('2024-02-29 ', 9666, 96, 24),
          ringDay('2024-02-29', 1850, 25, 11),
        ],
        expectedBadge: '29 Feb 2024',
        expectedEnergy: '1,850 / 2,500 kJ',
        checkCalendarUnobserved: '2 Mar 2026',
      },
      {
        name: 'fails safely for a singleton rolled-over invalid date without claiming no activity',
        days: [ringDay('2026-02-30', 9777, 97, 23)],
        expectedBadge: null,
        expectedEnergy: null,
        checkCalendarUnobserved: '2 Mar 2026',
      },
      {
        name: 'fails safely for multi all-invalid, missing, and non-string dates',
        days: [
          ringDay('2026-08-03x', 9111),
          ringDay('2026-08-00', 9222),
          ringDay('2026-02-30', 9333),
          ringDay(undefined, 9444),
          ringDay(null, 9555),
          ringDay(20260805, 9666),
          ringDay(['2026-08-05'], 9777),
        ],
        expectedBadge: null,
        expectedEnergy: null,
        checkCalendarUnobserved: null,
      },
    ])('$name', async ({ days, expectedBadge, expectedEnergy, checkCalendarUnobserved }) => {
      setupHandlers()
      server.use(
        http.get('/api/status', () =>
          HttpResponse.json({
            readiness: 'ready',
            dataset: { coverage_start: '2026-02-01', coverage_end: '2026-03-05' },
          }),
        ),
        http.get('/api/dashboard/steps', () => HttpResponse.json(EMPTY_TREND)),
        http.get('/api/dashboard/sleep', () => HttpResponse.json({ ...SLEEP_TREND, series: [] })),
        http.get('/api/dashboard/summary', () => HttpResponse.json({ days })),
      )
      render(<DashboardView />)

      const workoutsRegion = screen.getByRole('region', { name: /Recent Workouts/ })
      expect(await within(workoutsRegion).findByText('46 min')).toBeVisible()

      const ringsRegion = screen.getByRole('region', { name: /Activity Rings/ })
      await waitFor(() => expect(ringsRegion).not.toHaveAttribute('aria-busy'))

      expect(within(ringsRegion).queryByLabelText('Activity rings date')).not.toBeInTheDocument()
      expect(ringsRegion.textContent).not.toMatch(
        /2 Mar 2026|9,111|9,222|9,333|9,444|9,555|9,666|9,777/,
      )

      if (expectedBadge && expectedEnergy) {
        expect(
          within(ringsRegion).getByLabelText('Activity rings recorded date'),
        ).toHaveTextContent(expectedBadge)
        expect(within(ringsRegion).getByText(expectedEnergy)).toBeVisible()
      } else {
        expect(
          within(ringsRegion).queryByLabelText('Activity rings recorded date'),
        ).not.toBeInTheDocument()
        expect(
          within(ringsRegion).queryByLabelText('Activity ring readings'),
        ).not.toBeInTheDocument()
        const status = within(ringsRegion).getByRole('status')
        expect(status).toHaveTextContent(/unavailable/i)
        expect(status).toHaveTextContent(/usable dates/i)
        expect(status).not.toHaveTextContent(
          /no data|no activity ring records|no activity ring data to display/i,
        )
      }

      if (checkCalendarUnobserved) {
        expect(
          await within(workoutsRegion).findByRole('button', {
            name: `${checkCalendarUnobserved}, no daily readings shown`,
          }),
        ).toBeInTheDocument()
      }
    })
  })

  it('tracks truthful Default period selection, preserves workout filters on return, and keeps empty Apply quiet', async () => {
    setupHandlers()
    const requests: URL[] = []
    server.events.on('request:start', ({ request }) => {
      if (new URL(request.url).pathname.startsWith('/api/dashboard/')) {
        requests.push(new URL(request.url))
      }
    })
    const user = userEvent.setup()
    try {
      render(<DashboardView />)

      const defaultBtn = await screen.findByRole('button', { name: 'Default panel periods' })
      const preset7 = screen.getByRole('button', { name: 'Latest 7 data days' })
      const preset30 = screen.getByRole('button', { name: 'Latest 30 data days' })
      const presetAll = screen.getByRole('button', { name: 'All available data' })
      const customToggle = screen.getByRole('button', { name: 'Custom' })
      const applyBtn = screen.getByRole('button', { name: 'Apply custom period' })
      const startInput = screen.getByLabelText('Period start')
      const endInput = screen.getByLabelText('Period end')
      await waitFor(() => expect(preset7).toBeEnabled())

      // Initial default state: Default is pressed, 7d is not marked for mixed periods, Apply is quiet.
      expect(defaultBtn).toHaveTextContent('Default')
      expect(defaultBtn).toHaveAttribute('aria-pressed', 'true')
      expect(preset7).toHaveAttribute('aria-pressed', 'false')
      expect(preset30).toHaveAttribute('aria-pressed', 'false')
      expect(presetAll).toHaveAttribute('aria-pressed', 'false')
      expect(customToggle).toHaveAttribute('aria-expanded', 'false')
      expect(customToggle).toHaveAttribute('data-applied', 'false')
      expect(applyBtn).toHaveAttribute('data-prominent', 'false')

      // Quiet Apply still runs explicit validation when submitted empty.
      await user.click(applyBtn)
      expect(screen.getByRole('alert')).toHaveTextContent(/valid calendar dates/i)

      // Clicking Default while already on default clears drafts/errors without extra dashboard requests.
      const historyBeforeDefault = window.history.length
      requests.length = 0
      await user.click(defaultBtn)
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      expect(requests).toHaveLength(0)
      expect(window.history.length).toBe(historyBeforeDefault)
      expect(defaultBtn).toHaveAttribute('aria-pressed', 'true')

      // Opening Custom without applying keeps Default active and does not mark Custom applied.
      await user.click(customToggle)
      expect(customToggle).toHaveAttribute('aria-expanded', 'true')
      expect(customToggle).toHaveAttribute('data-applied', 'false')
      expect(defaultBtn).toHaveAttribute('aria-pressed', 'true')

      // Typing draft dates makes Apply prominent; applying makes Custom the single active state.
      fireEvent.change(startInput, { target: { value: '2024-02-01' } })
      fireEvent.change(endInput, { target: { value: '2024-02-29' } })
      expect(applyBtn).toHaveAttribute('data-prominent', 'true')
      await user.click(applyBtn)
      expect(defaultBtn).toHaveAttribute('aria-pressed', 'false')
      expect(preset7).toHaveAttribute('aria-pressed', 'false')
      expect(customToggle).toHaveAttribute('data-applied', 'true')
      expect(applyBtn).toHaveAttribute('data-prominent', 'false')

      // Apply workout filters and 7d, then return to Default: clears only start/end and keeps filters.
      await user.click(await screen.findByRole('button', { name: /Running 1/ }))
      const sourceSelect = screen.getByLabelText('Filter workouts by source')
      await user.selectOptions(sourceSelect, 'Apple Watch')
      await user.click(preset7)
      expect(preset7).toHaveAttribute('aria-pressed', 'true')
      expect(defaultBtn).toHaveAttribute('aria-pressed', 'false')
      expect(customToggle).toHaveAttribute('data-applied', 'false')
      const scoped7dSearch = window.location.search
      expect(scoped7dSearch).toContain('start=2024-12-25')
      expect(scoped7dSearch).toContain('activity_type=Running')
      expect(scoped7dSearch).toContain('source=Apple+Watch')

      requests.length = 0
      await user.click(defaultBtn)
      await waitFor(() => expect(requests.length).toBe(8))
      for (const request of requests) {
        expect(request.searchParams.has('start')).toBe(false)
        expect(request.searchParams.has('end')).toBe(false)
      }
      expect(
        requests.some(
          (request) =>
            request.pathname === '/api/dashboard/workouts' &&
            request.searchParams.get('activity_type') === 'Running' &&
            request.searchParams.get('source') === 'Apple Watch',
        ),
      ).toBe(true)
      expect(defaultBtn).toHaveAttribute('aria-pressed', 'true')
      expect(preset7).toHaveAttribute('aria-pressed', 'false')
      expect(customToggle).toHaveAttribute('aria-expanded', 'false')
      expect(startInput).toHaveValue('')
      expect(endInput).toHaveValue('')
      expect(window.location.search).not.toContain('start=')
      expect(window.location.search).not.toContain('end=')
      expect(window.location.search).toContain('activity_type=Running')
      expect(window.location.search).toContain('source=Apple+Watch')
      expect(
        screen.getByRole('status', { name: 'Active workout and training volume filters' }),
      ).toHaveTextContent(/Running · Apple Watch/)

      // Browser back restores the scoped 7d period and active preset cleanly.
      await act(async () => {
        window.history.replaceState({}, '', scoped7dSearch)
        window.dispatchEvent(new PopStateEvent('popstate'))
      })
      expect(preset7).toHaveAttribute('aria-pressed', 'true')
      expect(defaultBtn).toHaveAttribute('aria-pressed', 'false')
      expect(startInput).toHaveValue('2024-12-25')
      expect(endInput).toHaveValue('2024-12-31')

      // Full Reset remains distinct and clears both period and workout filters.
      await user.click(screen.getByRole('button', { name: 'Reset' }))
      expect(defaultBtn).toHaveAttribute('aria-pressed', 'true')
      expect(window.location.search).not.toContain('start=')
      expect(window.location.search).not.toContain('activity_type=')
      expect(window.location.search).not.toContain('source=')
    } finally {
      server.events.removeAllListeners('request:start')
    }
  })

  it('keeps idle Reset quiet yet live, promotes it for drafts or filters, and clarifies Activity Rings period vs selected day', async () => {
    setupHandlers()
    const user = userEvent.setup()
    render(<DashboardView />)

    const savedViewsLabel = await screen.findByText('Saved views', { selector: 'summary span' })
    const savedViewsSummary = savedViewsLabel.closest('summary') as HTMLElement
    expect(savedViewsLabel).toBeVisible()
    // Bookmark icon + disclosure chevron are both rendered inside Saved views summary.
    expect(savedViewsSummary.querySelectorAll('svg')).toHaveLength(2)

    const resetButton = screen.getByRole('button', { name: 'Reset' })
    const resetLabel = within(resetButton).getByText('Reset')
    expect(resetLabel).toBeVisible()
    expect(resetLabel.className).not.toContain('sr-only')
    expect(resetButton).toBeEnabled()
    expect(resetButton).toHaveAttribute('data-active', 'false')

    expect(screen.getByText('Imported coverage: 1 Jan 2024 to 31 Dec 2024')).toBeVisible()
    expect(screen.getByText('Default panel periods: 7, 30 or 90 days')).toBeVisible()

    // Pending custom date draft promotes Reset and Reset clears it back to quiet.
    const startInput = screen.getByLabelText('Period start')
    fireEvent.change(startInput, { target: { value: '2024-06-01' } })
    expect(resetButton).toHaveAttribute('data-active', 'true')

    resetButton.focus()
    expect(resetButton).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(startInput).toHaveValue('')
    expect(resetButton).toHaveAttribute('data-active', 'false')

    // Workout filter also promotes Reset until cleared.
    await user.click(await screen.findByRole('button', { name: /Running 1/ }))
    expect(resetButton).toHaveAttribute('data-active', 'true')
    await user.click(resetButton)
    expect(resetButton).toHaveAttribute('data-active', 'false')

    const ringsRegion = screen.getByRole('region', {
      name: 'Activity Rings (25 Dec 2024 to 31 Dec 2024)',
    })
    expect(within(ringsRegion).getByText('Period: 25–31 Dec 2024')).toBeVisible()
    expect(await within(ringsRegion).findByText('Latest available day')).toBeVisible()
    expect(ringsRegion.textContent).not.toContain('Latest available day ·')
  })
})
