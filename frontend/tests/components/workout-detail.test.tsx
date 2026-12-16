import { useLayoutEffect } from 'react'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import type { WorkoutDetail as WorkoutDetailData } from '@/api/dashboard'
import { WorkoutDetail } from '@/components/workout-detail'
import { formatDateTime } from '@/lib/format'

const server = setupServer()
const chartState = vi.hoisted(() => ({
  fail: false,
  lastProps: null as Record<string, unknown> | null,
}))
vi.mock('@/charts/route-explorer', () => ({
  default: (props: Record<string, unknown>) => {
    if (chartState.fail) throw new Error('synthetic route chart failure')
    chartState.lastProps = props
    return <div data-testid="route-explorer" />
  },
}))

beforeAll(() => server.listen())
afterEach(() => {
  chartState.fail = false
  chartState.lastProps = null
  server.resetHandlers()
  vi.restoreAllMocks()
})
afterAll(() => server.close())

const FP_PRIMARY = 'a1b2c3d4e5f60718'
const FP_SECONDARY = '1029384756abcdef'
const FP_TERTIARY = 'fedcba9876543210'
const SAMPLE_COORDS: [number, number][] = [
  [103.8198, 1.3521],
  [103.8204, 1.3532],
]

const NULL_METRICS = {
  duration_minutes: null,
  avg_heart_rate: null,
  max_heart_rate: null,
  distance_meters: null,
  energy_burned_kj: null,
  elevation_ascent_meters: null,
} as const

const BASE_WORKOUT: WorkoutDetailData = {
  id: 1,
  activity_type: 'Running',
  date: '2026-06-05T07:00:00+08:00',
  duration_minutes: 45.5,
  avg_heart_rate: 148,
  max_heart_rate: 178,
  distance_meters: 8500,
  distance_unit: 'm',
  energy_burned_kj: 2500,
  elevation_ascent_meters: 45,
  source_name: 'Garmin Forerunner',
  gps_route: null,
  metadata: [
    { key: 'HKWeatherTemperature', value: '28 °C' },
    { key: 'HKWorkoutBrandName', value: 'Polar H10' },
  ],
}

type RouteSummary = NonNullable<WorkoutDetailData['route_summary']>
interface RouteFixtureOptions {
  coordinates?: [number, number][]
  elevations?: number[] | null
  elapsedSeconds?: number[] | null
  trackDistanceMeters?: number[]
  distanceMeters?: number
  summary?: Partial<RouteSummary> | null
}

const makeWorkout = (overrides: Partial<WorkoutDetailData> = {}): WorkoutDetailData => ({
  ...BASE_WORKOUT,
  ...overrides,
})

function makeRouteFields(options: RouteFixtureOptions = {}): Partial<WorkoutDetailData> {
  const coordinates = options.coordinates ?? SAMPLE_COORDS
  const bounds = {
    min_longitude: Infinity,
    min_latitude: Infinity,
    max_longitude: -Infinity,
    max_latitude: -Infinity,
  }
  for (const [lon, lat] of coordinates) {
    bounds.min_longitude = Math.min(bounds.min_longitude, lon)
    bounds.max_longitude = Math.max(bounds.max_longitude, lon)
    bounds.min_latitude = Math.min(bounds.min_latitude, lat)
    bounds.max_latitude = Math.max(bounds.max_latitude, lat)
  }
  const route: Partial<WorkoutDetailData> = {
    gps_route: { type: 'LineString', coordinates },
    route_elevations_m: options.elevations === undefined ? [10.2, 26.8] : options.elevations,
    ...(options.elapsedSeconds !== undefined ? { route_elapsed_s: options.elapsedSeconds } : {}),
    ...(options.trackDistanceMeters !== undefined
      ? { route_track_distance_m: options.trackDistanceMeters }
      : {}),
  }
  if (options.summary !== null) {
    route.route_summary = {
      point_count: coordinates.length,
      distance_meters: options.distanceMeters ?? 1200,
      start: coordinates[0]!,
      end: coordinates[coordinates.length - 1]!,
      bounds,
      ...options.summary,
    }
  }
  return route
}

function mockWorkout(overrides: Partial<WorkoutDetailData> = {}, id = 1) {
  server.use(
    http.get(`/api/dashboard/workouts/${id}`, () =>
      HttpResponse.json(makeWorkout({ id, ...overrides })),
    ),
  )
}

function deferred<T>() {
  let resolve!: (value: T) => void
  return { promise: new Promise<T>((r) => (resolve = r)), resolve }
}

const normalizedDatePattern = (iso: string) =>
  new RegExp(
    formatDateTime(iso)
      .replace(/\s+/g, ' ')
      .replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
  )

const readBlobText = (blob: Blob) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result ?? ''))
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read blob'))
    reader.readAsText(blob)
  })

const queryBack = () => screen.queryByRole('button', { name: '← Back to list' })
const queryDownload = () => screen.queryByRole('button', { name: 'Download GeoJSON' })
const GUESSED_DIAGNOSIS_RE = /no longer matches|out of date|stale|import/i
const NO_MEASUREMENTS_RE = /no workout (measurements|metrics|readings) available/i
const FOLDER_UPLOAD_CLAIM_RE = /(?:folder\s+(?:upload|import)|upload\s+(?:a|the)?\s*folder)/i

describe('WorkoutDetail', () => {
  it('shows loading status with data-testid and optional back button while pending', async () => {
    server.use(http.get('/api/dashboard/workouts/:id', () => new Promise(() => {})))
    const { rerender } = render(<WorkoutDetail workoutId={1} />)

    expect(screen.getByTestId('loading')).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('Loading workout…')
    expect(queryBack()).not.toBeInTheDocument()

    const onBack = vi.fn()
    rerender(<WorkoutDetail workoutId={1} onBack={onBack} />)
    expect(screen.getByTestId('loading')).toBeInTheDocument()
    await userEvent.setup().click(screen.getByRole('button', { name: '← Back to list' }))
    expect(onBack).toHaveBeenCalledTimes(1)
  })

  it('never paints a previous route against a changed fingerprint', async () => {
    server.use(http.get('/api/dashboard/workouts/:id', () => HttpResponse.json(makeWorkout({}))))
    const snapshots: boolean[] = []
    function Screen({ fingerprint }: { fingerprint: string }) {
      useLayoutEffect(() => {
        snapshots.push(screen.queryByText('Running') !== null)
      }, [fingerprint])
      return <WorkoutDetail workoutId={1} fingerprint={fingerprint} />
    }
    const { rerender } = render(<Screen fingerprint={FP_PRIMARY} />)
    expect(await screen.findByText('Running')).toBeInTheDocument()
    rerender(<Screen fingerprint={FP_SECONDARY} />)
    expect(snapshots).toEqual([false, false])
    expect(await screen.findByText('Running')).toBeInTheDocument()
  })

  it('clears prior workout while switching props and lets latest id + fingerprint win', async () => {
    const requests: [string, string | null][] = []
    const [second, third] = [deferred<Response>(), deferred<Response>()]
    server.use(
      http.get('/api/dashboard/workouts/:id', ({ params, request }) => {
        const id = String(params['id'])
        requests.push([id, new URL(request.url).searchParams.get('fingerprint')])
        if (id === '1') return HttpResponse.json(makeWorkout({ id: 1, ...makeRouteFields() }))
        return id === '2' ? second.promise : third.promise
      }),
    )

    const { rerender } = render(<WorkoutDetail workoutId={1} fingerprint={FP_PRIMARY} />)
    expect(await screen.findByText('Running')).toBeInTheDocument()
    expect(queryDownload()).toBeInTheDocument()

    rerender(<WorkoutDetail workoutId={2} fingerprint={FP_SECONDARY} />)
    expect(screen.getByTestId('loading')).toBeInTheDocument()
    expect(screen.queryByText('Running')).not.toBeInTheDocument()
    expect(queryDownload()).not.toBeInTheDocument()
    await waitFor(() => expect(requests).toHaveLength(2))

    rerender(<WorkoutDetail workoutId={3} fingerprint={FP_TERTIARY} />)
    await waitFor(() => expect(requests).toHaveLength(3))

    second.resolve(
      HttpResponse.json(makeWorkout({ id: 2, activity_type: 'Cycling', ...makeRouteFields() })),
    )
    await Promise.resolve()
    expect(screen.getByTestId('loading')).toBeInTheDocument()
    expect(screen.queryByText('Cycling')).not.toBeInTheDocument()
    expect(queryDownload()).not.toBeInTheDocument()

    third.resolve(
      HttpResponse.json(makeWorkout({ id: 3, activity_type: 'Swimming', gps_route: null })),
    )
    expect(await screen.findByText('Swimming')).toBeInTheDocument()
    expect(screen.queryByText(/Running|Cycling/)).not.toBeInTheDocument()
    expect(queryDownload()).not.toBeInTheDocument()
    expect(requests).toEqual([
      ['1', FP_PRIMARY],
      ['2', FP_SECONDARY],
      ['3', FP_TERTIARY],
    ])
  })

  it('renders metrics, Singapore time, distinct source vs brand metadata, and optional onBack', async () => {
    const utcCrossMidnight = '2026-06-05T16:30:00Z'
    mockWorkout({ date: utcCrossMidnight })
    const user = userEvent.setup()
    const { rerender } = render(<WorkoutDetail workoutId={1} />)

    expect(await screen.findByText('Running')).toBeInTheDocument()
    for (const value of ['46 min', '8.5 km', '148 bpm', '178 bpm', '2,500 kJ', '45 m']) {
      expect(screen.getByText(value)).toBeInTheDocument()
    }
    expect(screen.getByText(normalizedDatePattern(utcCrossMidnight))).toBeInTheDocument()
    expect(screen.queryByText(/2026-06-05T16:30:00Z|5 Jun 2026/i)).not.toBeInTheDocument()
    expect(screen.getByText(/Garmin Forerunner/)).not.toHaveTextContent(/Polar H10/)
    expect(screen.getByText('No route available')).toBeInTheDocument()
    expect(queryDownload()).not.toBeInTheDocument()
    expect(queryBack()).not.toBeInTheDocument()

    await user.click(screen.getByText('Workout metadata'))
    for (const cell of ['HKWeatherTemperature', '28 °C', 'HKWorkoutBrandName', 'Polar H10']) {
      expect(screen.getByText(cell)).toBeInTheDocument()
    }

    const onBack = vi.fn()
    rerender(<WorkoutDetail workoutId={1} onBack={onBack} />)
    await user.click(screen.getByRole('button', { name: '← Back to list' }))
    expect(onBack).toHaveBeenCalledTimes(1)
  })

  it('formats HealthKit activity identifiers and omits blank source without falling back to brand metadata', async () => {
    for (const source_name of ['', '   ']) {
      mockWorkout({
        activity_type: 'HKWorkoutActivityTypeTraditionalStrengthTraining',
        source_name,
      })
      const { unmount } = render(<WorkoutDetail workoutId={1} />)

      const heading = await screen.findByRole('heading', { name: 'Traditional Strength Training' })
      expect(screen.queryByText(/HKWorkoutActivityType/)).not.toBeInTheDocument()
      expect(heading.parentElement).toHaveTextContent(normalizedDatePattern(BASE_WORKOUT.date))
      expect(heading.parentElement?.textContent).not.toMatch(/\bvia\b|Garmin|Polar H10/i)
      unmount()
    }
  })

  it('distinguishes explicit zero metrics from null metrics and hides empty metadata', async () => {
    mockWorkout({
      ...NULL_METRICS,
      duration_minutes: 0,
      distance_meters: 0,
      energy_burned_kj: 0,
      metadata: [],
    })
    render(<WorkoutDetail workoutId={1} />)

    expect(await screen.findByText('Running')).toBeInTheDocument()
    expect(screen.getByText('0 min')).toBeInTheDocument()
    expect(screen.getByText('0 kJ')).toBeInTheDocument()
    // Only the distance is zero. Elevation gain is missing.
    expect(screen.getAllByText('0 m')).toHaveLength(1)
    expect(screen.queryByText(/\d+\s*bpm/i)).not.toBeInTheDocument()
    expect(screen.queryByText(NO_MEASUREMENTS_RE)).not.toBeInTheDocument()
    expect(screen.queryByText('Workout metadata')).not.toBeInTheDocument()
  })

  it('shows one plain-language notice and no empty pseudo-readings when all measurements are null', async () => {
    mockWorkout({ ...NULL_METRICS, metadata: [] })
    render(<WorkoutDetail workoutId={1} />)

    expect(await screen.findByText('Running')).toBeInTheDocument()
    expect(screen.getByText(NO_MEASUREMENTS_RE)).toBeInTheDocument()
    const labels = ['Duration', 'Distance', 'Avg HR', 'Max HR', 'Active energy', 'Elevation gain']
    for (const label of labels) expect(screen.queryByText(label)).not.toBeInTheDocument()
    expect(screen.queryAllByText('—')).toHaveLength(0)
  })

  it('leads with available secondary readings when the entire primary group is missing', async () => {
    mockWorkout({ ...NULL_METRICS, max_heart_rate: 107, energy_burned_kj: 0 })
    render(<WorkoutDetail workoutId={1} />)
    const summary = await screen.findByLabelText('Primary workout metrics')
    expect(summary).toHaveTextContent('107 bpm')
    expect(summary).toHaveTextContent('0 kJ')
    expect(summary).toHaveTextContent('Not available')
    expect(screen.queryByText('Duration')).not.toBeInTheDocument()
    expect(screen.queryByText('Additional workout metrics')).not.toBeInTheDocument()
  })

  it('handles unavailable date, source and activity without inventing labels', async () => {
    mockWorkout({ activity_type: 'HKWorkoutActivityType', date: 'bad date', source_name: ' ' })
    render(<WorkoutDetail workoutId={1} />)
    expect(await screen.findByRole('heading', { name: 'Workout' })).toBeVisible()
    expect(screen.getByText('Date and source not available')).toBeVisible()
    expect(screen.queryByText(/Invalid Date|via /)).not.toBeInTheDocument()
  })

  it('never derives recorded distance or elevation gain from the GPS track when metrics are null', async () => {
    mockWorkout({
      ...NULL_METRICS,
      duration_minutes: 42,
      avg_heart_rate: 145,
      metadata: [],
      ...makeRouteFields({
        coordinates: [...SAMPLE_COORDS, [103.8211, 1.3545]],
        elevations: [10, 45, 85],
        trackDistanceMeters: [0, 3200, 6400],
        distanceMeters: 6400,
      }),
    })
    render(<WorkoutDetail workoutId={1} />)

    expect(await screen.findByRole('button', { name: 'Download GeoJSON' })).toBeInTheDocument()
    expect(screen.getByText('42 min')).toBeInTheDocument()
    expect(screen.getByText('145 bpm')).toBeInTheDocument()
    expect(screen.getByText('10–85 m')).toBeVisible()
    // The track length appears once. Elevation range cannot tell us the ascent.
    expect(screen.getAllByText('6.4 km')).toHaveLength(1)
    expect(screen.queryByText(/^(75|0) m$/)).not.toBeInTheDocument()
    expect(screen.queryByText(/\d+\s*kJ/i)).not.toBeInTheDocument()
  })

  it('directs the reader to the list when the workout itself is missing', async () => {
    server.use(
      http.get('/api/dashboard/workouts/42', () =>
        HttpResponse.json({ detail: 'Workout not found' }, { status: 404 }),
      ),
    )
    render(<WorkoutDetail workoutId={42} />)
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Workout not found')
    expect(alert).toHaveTextContent('current list')
    expect(screen.queryByRole('button', { name: 'Retry workout' })).not.toBeInTheDocument()
    expect(queryBack()).not.toBeInTheDocument()
  })

  it('handles known stale-link error without Retry workout and supports optional onBack', async () => {
    server.use(
      http.get('/api/dashboard/workouts/42', () =>
        HttpResponse.json(
          { detail: 'Workout link no longer matches this dataset' },
          { status: 404 },
        ),
      ),
    )

    const { rerender } = render(<WorkoutDetail workoutId={42} fingerprint={FP_PRIMARY} />)
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(/no longer matches|out of date/i)
    expect(screen.queryByRole('button', { name: 'Retry workout' })).not.toBeInTheDocument()
    expect(queryBack()).not.toBeInTheDocument()

    const onBack = vi.fn()
    rerender(<WorkoutDetail workoutId={42} fingerprint={FP_PRIMARY} onBack={onBack} />)
    expect(screen.queryByRole('button', { name: 'Retry workout' })).not.toBeInTheDocument()
    await userEvent.setup().click(screen.getByRole('button', { name: '← Back to list' }))
    expect(onBack).toHaveBeenCalledTimes(1)
  })

  it('refuses a link pinned to another import and opens the current match only on request', async () => {
    const pins: (string | null)[] = []
    server.use(
      http.get('/api/dashboard/workouts/42', ({ request }) => {
        const dataset = new URL(request.url).searchParams.get('dataset')
        pins.push(dataset)
        return dataset
          ? HttpResponse.json(
              { detail: 'Workout link is from a different import' },
              { status: 404 },
            )
          : HttpResponse.json(
              makeWorkout({
                id: 42,
                ...makeRouteFields(),
                resource: { dataset_version_id: 'ds_new' },
              }),
            )
      }),
    )
    window.history.replaceState(
      { workoutPreview: true },
      '',
      `?tab=dashboard&workout=42&workout_fp=${FP_PRIMARY}&workout_ds=ds_old&ref=x#content`,
    )
    try {
      const user = userEvent.setup()
      render(<WorkoutDetail workoutId={42} fingerprint={FP_PRIMARY} dataset="ds_old" />)
      expect(await screen.findByRole('alert')).toHaveTextContent('Workout from a different import')
      expect(screen.queryByRole('button', { name: 'Retry workout' })).not.toBeInTheDocument()
      expect(screen.queryByTestId('route-explorer')).not.toBeInTheDocument()
      expect(pins).toEqual(['ds_old'])

      await user.click(screen.getByRole('button', { name: 'Open in current data' }))
      expect(await screen.findByTestId('route-explorer')).toBeInTheDocument()
      expect(pins).toEqual(['ds_old', null])
      expect(window.location.search).toBe(
        `?tab=dashboard&workout=42&workout_fp=${FP_PRIMARY}&workout_ds=ds_new&ref=x`,
      )
      expect(window.location.hash).toBe('#content')
      expect(window.history.state).toEqual({ workoutPreview: true })
    } finally {
      window.history.replaceState({}, '', '/')
    }
  })

  it.each([
    ['omits its import', undefined, 'Workout import not confirmed'],
    ['garbles its import', 'ds_a/b', 'Workout import not confirmed'],
    ['reports no active import', null, 'Workout from a different import'],
  ] as const)('never paints a pinned response that %s', async (_label, served, title) => {
    server.use(
      http.get('/api/dashboard/workouts/42', () =>
        HttpResponse.json(
          makeWorkout({
            id: 42,
            ...makeRouteFields(),
            ...(served === undefined ? {} : { resource: { dataset_version_id: served } }),
          }),
        ),
      ),
    )
    const onOtherImport = vi.fn()
    render(
      <WorkoutDetail
        workoutId={42}
        fingerprint={FP_PRIMARY}
        dataset="ds_old"
        onOtherImport={onOtherImport}
      />,
    )
    expect(await screen.findByRole('alert')).toHaveTextContent(title)
    expect(screen.queryByTestId('route-explorer')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Open in current data' })).toBeInTheDocument()
    expect(onOtherImport).toHaveBeenCalledTimes(1)
  })

  it('opens current data without claiming a pin the response did not name', async () => {
    server.use(
      http.get('/api/dashboard/workouts/42', ({ request }) =>
        new URL(request.url).searchParams.get('dataset')
          ? HttpResponse.json(
              { detail: 'Workout link is from a different import' },
              { status: 404 },
            )
          : HttpResponse.json(makeWorkout({ id: 42, ...makeRouteFields() })),
      ),
    )
    window.history.replaceState(
      {},
      '',
      `?tab=workouts&workout=42&workout_fp=${FP_PRIMARY}&workout_ds=ds_old`,
    )
    try {
      render(<WorkoutDetail workoutId={42} fingerprint={FP_PRIMARY} dataset="ds_old" />)
      await userEvent
        .setup()
        .click(await screen.findByRole('button', { name: 'Open in current data' }))
      expect(await screen.findByTestId('route-explorer')).toBeInTheDocument()
      expect(window.location.search).toBe(`?tab=workouts&workout=42&workout_fp=${FP_PRIMARY}`)
    } finally {
      window.history.replaceState({}, '', '/')
    }
  })

  it('never paints another import when a server answers despite the pin', async () => {
    server.use(
      http.get('/api/dashboard/workouts/42', () =>
        HttpResponse.json(
          makeWorkout({ id: 42, ...makeRouteFields(), resource: { dataset_version_id: 'ds_new' } }),
        ),
      ),
    )
    render(<WorkoutDetail workoutId={42} fingerprint={FP_PRIMARY} dataset="ds_old" />)
    expect(await screen.findByRole('alert')).toHaveTextContent('Workout from a different import')
    expect(screen.queryByTestId('route-explorer')).not.toBeInTheDocument()
    expect(queryDownload()).not.toBeInTheDocument()
  })

  it.each([
    [
      '500 with recover detail',
      42,
      500,
      'DuckDB WAL recover error at /Users/private/export.xml: disk I/O failed',
      /DuckDB|SQL|WAL|\/Users\/private|export\.xml|disk I\/O/i,
      false,
    ],
    [
      '404 unrelated not-found with valid fingerprint',
      99,
      404,
      'Route cache not found in /var/private/local.duckdb',
      /\/var\/private|local\.duckdb|Route cache not found/i,
      true,
    ],
  ] as const)(
    'shows generic retryable alert without leaks or guessed diagnoses on %s',
    async (_label, id, status, detail, leak, withBack) => {
      const requests: [string, string | null][] = []
      server.use(
        http.get('/api/dashboard/workouts/:id', ({ params, request }) => {
          requests.push([
            String(params['id']),
            new URL(request.url).searchParams.get('fingerprint'),
          ])
          if (requests.length === 1) return HttpResponse.json({ detail }, { status })
          return HttpResponse.json(makeWorkout({ id, activity_type: 'Cycling' }))
        }),
      )
      const navigation = withBack ? { onBack: vi.fn() } : {}
      const user = userEvent.setup()
      render(<WorkoutDetail workoutId={id} fingerprint={FP_PRIMARY} {...navigation} />)

      const alert = await screen.findByRole('alert')
      expect(alert.textContent?.trim().length).toBeGreaterThan(0)
      expect(document.body.textContent).not.toMatch(leak)
      expect(alert.textContent).not.toMatch(GUESSED_DIAGNOSIS_RE)
      if (navigation.onBack) {
        await user.click(screen.getByRole('button', { name: '← Back to list' }))
        expect(navigation.onBack).toHaveBeenCalledTimes(1)
      } else {
        expect(queryBack()).not.toBeInTheDocument()
      }

      await user.click(screen.getByRole('button', { name: 'Retry workout' }))
      expect(await screen.findByText('Cycling')).toBeInTheDocument()
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      expect(requests).toEqual([
        [String(id), FP_PRIMARY],
        [String(id), FP_PRIMARY],
      ])
    },
  )

  it.each([
    [
      'missing' as const,
      'No route available',
      /XML uploads do not include companion GPX files/,
      'No companion file at /Users/private/workout-routes/missing_1.gpx',
      /\/Users\/private|missing_1\.gpx/,
    ],
    [
      'invalid' as const,
      'Route could not be read',
      /companion route file is unreadable/,
      'XMLSyntaxError in /Users/private/export/workout-routes/bad_route.gpx line 42',
      /XMLSyntaxError|\/Users\/private|bad_route\.gpx/,
    ],
    [
      'excluded' as const,
      'GPS routes excluded',
      /Include GPS routes/,
      'Location marker',
      /Location marker/,
    ],
  ])(
    'explains %s route accurately without folder-upload claims, download, or raw paths',
    async (state, heading, expectedCopy, message, leak) => {
      mockWorkout({ gps_route: null, route: { state, message } })
      render(<WorkoutDetail workoutId={1} />)

      expect(await screen.findByText(heading)).toBeInTheDocument()
      expect(screen.getByText(expectedCopy)).toBeInTheDocument()
      expect(document.body.textContent).not.toMatch(FOLDER_UPLOAD_CLAIM_RE)
      expect(document.body.textContent).not.toMatch(leak)
      expect(queryDownload()).not.toBeInTheDocument()
      expect(screen.queryByTestId('route-explorer')).not.toBeInTheDocument()
    },
  )

  it('hides stale route samples when the current import excluded them', async () => {
    mockWorkout({ ...makeRouteFields(), route: { state: 'excluded', message: '' } })
    render(<WorkoutDetail workoutId={1} />)
    expect(await screen.findByText('GPS routes excluded')).toBeVisible()
    expect(queryDownload()).not.toBeInTheDocument()
    expect(screen.queryByTestId('route-explorer')).not.toBeInTheDocument()
    expect(screen.queryByText('Approx. route')).toBeNull()
  })

  it('distinguishes recorded workout metrics from approximate GPS route facts for source and legacy payloads', async () => {
    mockWorkout({
      distance_meters: 35,
      elevation_ascent_meters: 45,
      ...makeRouteFields({
        trackDistanceMeters: [0, 1200],
        summary: { point_count: 99 },
      }),
    })
    const { rerender } = render(<WorkoutDetail workoutId={1} />)

    expect(await screen.findByText('GPS Route')).toBeInTheDocument()
    const routeRegion = screen.getByRole('region', { name: 'GPS Route' })
    expect(await screen.findByTestId('route-explorer')).toBeInTheDocument()
    expect(within(routeRegion).queryByText('GPS track')).not.toBeInTheDocument()
    for (const label of ['Displayed points', 'Approx. route', 'Elevation range']) {
      expect(screen.getByText(label)).not.toHaveClass('truncate')
    }
    const routeSummary = screen.getByLabelText('GPS route summary')
    expect(routeSummary).toHaveTextContent('Displayed points2')
    expect(screen.queryByText('99')).not.toBeInTheDocument()
    expect(screen.getByText('Simplified 2D')).toBeVisible()
    expect(screen.getByText(/uses all recorded points/)).toBeVisible()
    expect(screen.queryByText(/gaps between parts/)).not.toBeInTheDocument()
    expect(chartState.lastProps?.['trackDistances']).toEqual([0, 1200])
    for (const value of ['35 m', '45 m', '1.2 km', '10–27 m']) {
      expect(screen.getByText(value)).toBeVisible()
    }
    const download = within(routeRegion).getByRole('button', { name: 'Download GeoJSON' })
    expect(download).toHaveAccessibleDescription('Simplified 2D')

    // Legacy omitted and invalid-track single-part routes fall back to displayed points without inferring sampling from route_summary.point_count.
    for (const [id, trackDistanceMeters] of [
      [2, undefined],
      [3, [0, 50]],
    ] as const) {
      mockWorkout(
        {
          distance_meters: 35,
          ...makeRouteFields({
            distanceMeters: 1200,
            ...(trackDistanceMeters ? { trackDistanceMeters: [...trackDistanceMeters] } : {}),
            summary: { point_count: 99 },
          }),
        },
        id,
      )
      rerender(<WorkoutDetail workoutId={id} />)
      expect(await screen.findByTestId('route-explorer')).toBeInTheDocument()
      expect(screen.getByLabelText('GPS route summary')).toHaveTextContent(
        /Displayed points2.*139 m/,
      )
      expect(screen.queryByText('99')).not.toBeInTheDocument()
      expect(screen.queryByText('1.2 km')).not.toBeInTheDocument()
      expect(screen.queryByText('Simplified 2D')).not.toBeInTheDocument()
      expect(screen.getByText(/estimated from the displayed points/)).toBeVisible()
      expect(chartState.lastProps?.['trackDistances']).toBeUndefined()
    }
  })

  it('scopes disjoint GPS parts separately from workout distance and keeps the all-parts export cue when viewing a part', async () => {
    const part1: [number, number][] = [
      [103.81, 1.35],
      [103.815, 1.35],
      [103.82, 1.35],
    ]
    const part2: [number, number][] = [
      [103.87, 1.36],
      [103.875, 1.36],
      [103.88, 1.36],
    ]
    mockWorkout({
      activity_type: 'Cycling',
      distance_meters: 45000,
      ...makeRouteFields({
        coordinates: [...part1, ...part2],
        elevations: [10, 22, 18, 40, 68, 52],
        trackDistanceMeters: [0, 820.2, 1640.4, 1640.4, 2460.7, 3280.9],
        distanceMeters: 3280.9,
      }),
      route_segment_starts: [3],
    })

    const user = userEvent.setup()
    render(<WorkoutDetail workoutId={1} />)

    const routeRegion = await screen.findByRole('region', { name: 'GPS Route' })
    expect(await within(routeRegion).findByTestId('route-parts-overview')).toBeInTheDocument()
    expect(screen.getByLabelText('Primary workout metrics')).toHaveTextContent('45 km')
    expect(within(routeRegion).getByText('GPS track · All 2 parts')).toBeVisible()
    expect(within(routeRegion).getByLabelText('GPS route summary (all parts)')).toHaveTextContent(
      /Displayed points6.*3\.3 km.*10–68 m/,
    )
    expect(within(routeRegion).getAllByText(/gaps?/i)).toHaveLength(1)
    expect(
      within(routeRegion).getByRole('button', { name: 'Download GeoJSON' }),
    ).toHaveAccessibleDescription('All parts · simplified 2D')

    const view = within(routeRegion).getByLabelText('Route view') as HTMLSelectElement
    await user.selectOptions(view, '1')
    expect(view).toHaveFocus()
    expect(within(routeRegion).getByText('GPS track · Part 2 only')).toBeVisible()
    expect(within(routeRegion).getByLabelText('Part 2 route summary')).toHaveTextContent(
      /Displayed points3.*1\.6 km.*40–68 m/,
    )
    expect(screen.queryByText(/workout distance/)).not.toBeInTheDocument()
    expect(within(routeRegion).queryByText(/gaps?/i)).not.toBeInTheDocument()
    const partDownload = within(routeRegion).getByRole('button', { name: 'Download GeoJSON' })
    expect(partDownload).toBeEnabled()
    expect(partDownload).toHaveAccessibleDescription('All parts · simplified 2D')
    expect(within(routeRegion).getByText('All parts · simplified 2D')).toBeVisible()
  })

  it('omits length caveats for single-point routes and selected singleton parts', async () => {
    mockWorkout(
      makeRouteFields({
        coordinates: [[103.8198, 1.3521]],
        elevations: [14.2],
        trackDistanceMeters: [0],
        distanceMeters: 0,
      }),
    )
    const user = userEvent.setup()
    const { rerender } = render(<WorkoutDetail workoutId={1} />)

    const routeRegion = await screen.findByRole('region', { name: 'GPS Route' })
    expect(await within(routeRegion).findByTestId('route-explorer')).toBeInTheDocument()
    expect(within(routeRegion).queryByText('GPS track')).not.toBeInTheDocument()
    expect(within(routeRegion).getByLabelText('GPS route summary')).toHaveTextContent(
      /Displayed points1.*Approx\. route—Not available.*14 m/,
    )
    expect(
      within(routeRegion).queryByText(/GPS length|uses all recorded|estimated from the displayed/i),
    ).not.toBeInTheDocument()
    expect(queryDownload()).not.toBeInTheDocument()
    expect(
      within(routeRegion).getByText('Single-point routes cannot be exported as GeoJSON.'),
    ).toBeVisible()

    mockWorkout(
      {
        ...makeRouteFields({
          coordinates: [...SAMPLE_COORDS, [103.825, 1.358]],
          elevations: [10, 20, 30],
          summary: null,
        }),
        route_segment_starts: [2],
      },
      2,
    )
    rerender(<WorkoutDetail workoutId={2} />)

    const multiRegion = await screen.findByRole('region', { name: 'GPS Route' })
    await user.selectOptions(await within(multiRegion).findByLabelText('Route view'), '1')
    expect(within(multiRegion).getByText('GPS track · Part 2 only')).toBeVisible()
    expect(within(multiRegion).getByLabelText('Part 2 route summary')).toHaveTextContent(
      /Displayed points1.*Approx\. GPS length—Not available.*30 m/,
    )
    expect(
      within(multiRegion).queryByText(/Length (?:uses|is estimated)|GPS jitter/i),
    ).not.toBeInTheDocument()
    expect(queryDownload()).not.toBeInTheDocument()
    expect(
      within(multiRegion).getByText('GeoJSON unavailable because one part has only one point.'),
    ).toBeVisible()
  })

  it('keeps length caveats when a multi-point route has zero GPS length', async () => {
    mockWorkout(
      makeRouteFields({
        coordinates: [
          [103.8198, 1.3521],
          [103.8198, 1.3521],
        ],
        elevations: [14.2, 14.2],
        trackDistanceMeters: [0, 0],
        distanceMeters: 0,
      }),
    )
    render(<WorkoutDetail workoutId={1} />)

    const routeRegion = await screen.findByRole('region', { name: 'GPS Route' })
    expect(await within(routeRegion).findByTestId('route-explorer')).toBeInTheDocument()
    expect(within(routeRegion).getByLabelText('GPS route summary')).toHaveTextContent(
      /Displayed points2.*Approx\. route0 m.*14 m/,
    )
    expect(
      within(routeRegion).getByText(
        /GPS length uses all recorded points\. GPS jitter can make it differ from the workout distance\./,
      ),
    ).toBeVisible()
  })

  it('keeps route download, metrics, and navigation available when its chart fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    chartState.fail = true
    mockWorkout(makeRouteFields({ elevations: null, summary: null }))
    const user = userEvent.setup()
    const onBack = vi.fn()
    render(<WorkoutDetail workoutId={1} onBack={onBack} />)

    expect(await screen.findByRole('alert')).toHaveTextContent('Chart could not be loaded.')
    expect(screen.getByText('46 min')).toBeInTheDocument()
    expect(queryDownload()).toBeEnabled()

    chartState.fail = false
    await user.click(screen.getByRole('button', { name: 'Retry chart' }))
    expect(await screen.findByTestId('route-explorer')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '← Back to list' }))
    expect(onBack).toHaveBeenCalledOnce()
  })

  it.each([
    [
      'single-part singleton',
      makeRouteFields({ coordinates: [[103.8198, 1.3521]], elevations: [14.2], summary: null }),
      'Single-point routes cannot be exported as GeoJSON.',
      false,
    ],
    [
      'multi-part singleton',
      {
        ...makeRouteFields({
          coordinates: [...SAMPLE_COORDS, [103.825, 1.358]],
          elevations: [10, 20, 30],
          summary: null,
        }),
        route_segment_starts: [2],
      },
      'GeoJSON unavailable because one part has only one point.',
      true,
    ],
  ])(
    'omits download and download fallback copy when a %s chart fails',
    async (_label, fields, expectedCopy, selectPart) => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      chartState.fail = true
      mockWorkout(fields)
      render(<WorkoutDetail workoutId={1} />)

      if (selectPart) {
        await userEvent.setup().selectOptions(await screen.findByLabelText('Route view'), '1')
      }

      expect(await screen.findByRole('alert')).toHaveTextContent('Chart could not be loaded.')
      expect(queryDownload()).not.toBeInTheDocument()
      expect(screen.queryByText(/Download GeoJSON to view/i)).not.toBeInTheDocument()
      expect(screen.getByText(expectedCopy)).toBeVisible()
    },
  )

  it.each([
    ['mismatched length', [10.2]],
    ['non-finite values', [10.2, null as unknown as number]],
  ])(
    'falls back to North–south span when route_elevations_m has %s while preserving GeoJSON download',
    async (_label, elevations) => {
      mockWorkout(makeRouteFields({ elevations }))
      render(<WorkoutDetail workoutId={1} />)

      expect(await screen.findByText('North–south span')).toBeInTheDocument()
      expect(screen.queryByText('Elevation range')).not.toBeInTheDocument()
      expect(screen.getByText(/0\.001°/)).toBeInTheDocument()
      expect(screen.queryByText(/10–/)).not.toBeInTheDocument()
      expect(queryDownload()).toBeEnabled()
    },
  )

  it('computes elevation range without spread limits for large routes', async () => {
    const coordinates = Array.from({ length: 4000 }, (_, i): [number, number] => [
      103.8 + i * 0.00001,
      1.35,
    ])
    const elevations = Array.from({ length: 4000 }, (_, i) => 12 + (i % 40))
    mockWorkout(makeRouteFields({ coordinates, elevations, distanceMeters: 4200 }))
    render(<WorkoutDetail workoutId={1} />)
    expect(await screen.findByText('12–51 m')).toBeInTheDocument()
  })

  it('downloads the exact full-precision 2D GeoJSON blob and expected filename', async () => {
    const exactRoute = {
      type: 'LineString' as const,
      coordinates: [
        [103.819812345, 1.352198765],
        [103.820456789, 1.353212345],
      ] as [number, number][],
    }
    mockWorkout(
      makeRouteFields({
        coordinates: exactRoute.coordinates,
        elevations: [14.6, 29.3],
        summary: null,
      }),
    )

    let capturedBlob: Blob | null = null
    let downloadedFilename = ''
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockImplementation((obj) => {
      capturedBlob = obj as Blob
      return 'blob:synthetic-route'
    })
    const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      downloadedFilename = this.download
    })

    render(<WorkoutDetail workoutId={1} />)
    await userEvent.setup().click(await screen.findByRole('button', { name: 'Download GeoJSON' }))

    expect(createObjectURL).toHaveBeenCalledTimes(1)
    expect(capturedBlob).toBeInstanceOf(Blob)
    expect(capturedBlob!.type).toBe('application/geo+json')
    expect(downloadedFilename).toBe('workout-1-route.geojson')
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:synthetic-route')
    expect(await readBlobText(capturedBlob!)).toBe(JSON.stringify(exactRoute, null, 2))
  })

  it('forwards route_elapsed_s to RouteExplorer without inferring from duration or leaking into GeoJSON', async () => {
    const exactRoute = {
      type: 'LineString' as const,
      coordinates: SAMPLE_COORDS,
    }
    mockWorkout({
      duration_minutes: 45.5,
      ...makeRouteFields({
        coordinates: exactRoute.coordinates,
        elevations: null,
        elapsedSeconds: [0, 95],
      }),
    })

    let capturedBlob: Blob | null = null
    vi.spyOn(URL, 'createObjectURL').mockImplementation((obj) => {
      capturedBlob = obj as Blob
      return 'blob:timed-route'
    })
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})

    const { rerender } = render(<WorkoutDetail workoutId={1} />)
    expect(await screen.findByTestId('route-explorer')).toBeInTheDocument()
    expect(chartState.lastProps).toEqual({
      coordinates: exactRoute.coordinates,
      elevations: null,
      elapsedSeconds: [0, 95],
    })

    await userEvent.setup().click(screen.getByRole('button', { name: 'Download GeoJSON' }))
    expect(await readBlobText(capturedBlob!)).toBe(JSON.stringify(exactRoute, null, 2))

    mockWorkout({ duration_minutes: 45.5, ...makeRouteFields() }, 2)
    rerender(<WorkoutDetail workoutId={2} />)
    expect(await screen.findByTestId('route-explorer')).toBeInTheDocument()
    expect(chartState.lastProps).toEqual({
      coordinates: SAMPLE_COORDS,
      elevations: [10.2, 26.8],
      elapsedSeconds: null,
    })
  })
})
