import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import { DashboardView } from '@/components/dashboard-view'
import { TrainingVolumePanel } from '@/components/training-volume-panel'
import * as dashboardApi from '@/api/dashboard'
import type {
  TrainingVolumeBucket,
  TrainingVolumeResponse,
  TrendPoint,
  TrendResponse,
} from '@/api/dashboard'

const noop = () => {}

function setupCanvas(width = 640) {
  const textsByCanvas = new Map<HTMLCanvasElement, string[]>()
  const base = document.createElement('div').getBoundingClientRect()
  const rect = (): DOMRect => ({
    ...base,
    y: 0,
    top: 0,
    right: width,
    bottom: 232,
    width,
    height: 232,
  })
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (
    this: HTMLCanvasElement,
    id: string,
  ) {
    if (id !== '2d') return null
    const list = textsByCanvas.get(this) ?? []
    textsByCanvas.set(this, list)
    const ctx: Partial<CanvasRenderingContext2D> = {
      textAlign: 'left',
      setTransform: noop,
      beginPath: noop,
      moveTo: noop,
      lineTo: noop,
      arc: noop,
      fillText: (text: string) => {
        list.push(text)
      },
      measureText: (text) => ({ width: text.length * 7 }) as TextMetrics,
      stroke: noop,
      clearRect: () => {
        list.length = 0
      },
      fillRect: noop,
      fill: noop,
      save: noop,
      restore: noop,
      setLineDash: noop,
    }
    return ctx as CanvasRenderingContext2D
  })
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(rect)
  vi.stubGlobal(
    'ResizeObserver',
    class implements ResizeObserver {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe(target: Element) {
        this.callback(
          [
            {
              target,
              contentRect: rect(),
              borderBoxSize: [],
              contentBoxSize: [],
              devicePixelContentBoxSize: [],
            },
          ],
          this,
        )
      }
      unobserve = noop
      disconnect = noop
    },
  )
  return {
    textsFor: (figure: HTMLElement) => {
      const el = figure.querySelector('canvas')
      return el ? (textsByCanvas.get(el) ?? []) : []
    },
  }
}

const dailySeries = (startIso: string, values: (number | null)[]): TrendPoint[] => {
  const startMs = Date.parse(`${startIso}T00:00:00Z`)
  return values.map((value, index) => ({
    bucket: new Date(startMs + index * 86_400_000).toISOString().slice(0, 10),
    value,
  }))
}

const weeklySeries = (year: number, startWeek: number, values: (number | null)[]): TrendPoint[] =>
  values.map((value, index) => ({
    bucket: `${year}-W${String(startWeek + index).padStart(2, '0')}`,
    value,
  }))

const trendResponse = (kind: 'steps' | 'heart' | 'sleep', series: TrendPoint[]): TrendResponse => {
  if (kind === 'steps') {
    return { metric_label: 'Steps', metric_unit: 'count', granularity: 'day', series }
  }
  if (kind === 'heart') {
    return { metric_label: 'Resting HR', metric_unit: 'bpm', granularity: 'week', series }
  }
  return { metric_label: 'Sleep', metric_unit: 'hours', granularity: 'day', series }
}

const visibleFigureHeadings = (figure: HTMLElement) =>
  within(figure)
    .queryAllByRole('heading')
    .filter((heading) => !heading.classList.contains('sr-only'))

const readoutText = (figure: HTMLElement) =>
  (figure.querySelector('figcaption')?.textContent ?? '').replace(/\s+/g, ' ').trim()

const scrub = (element: Element, type: string, clientX: number) =>
  fireEvent(
    element,
    Object.assign(new MouseEvent(type, { bubbles: true, clientX }), {
      pointerType: 'mouse',
      movementX: 0,
      movementY: 0,
    }),
  )

async function findTrendPanel(regionName: RegExp, figureName: string) {
  const region = screen.getByRole('region', { name: regionName })
  const figure = await within(region).findByRole('figure', { name: figureName })
  return {
    region,
    figure,
    slider: within(figure).getByRole('slider'),
    prev: within(figure).getByRole('button', { name: 'Previous period' }),
    next: within(figure).getByRole('button', { name: 'Next period' }),
    status: within(figure).getByRole('status'),
  }
}

const DEFAULT_STEPS = trendResponse('steps', [
  { bucket: '2026-06-08', value: 6400 },
  { bucket: '2026-06-09', value: null },
  { bucket: '2026-06-10', value: 9200 },
  { bucket: '2026-06-11', value: null },
])

const DEFAULT_HEART = trendResponse('heart', [
  { bucket: '2026-W21', value: 54 },
  { bucket: '2026-W22', value: null },
  { bucket: '2026-W23', value: 51 },
])

const DEFAULT_SLEEP = trendResponse('sleep', [
  { bucket: '2026-06-09', value: 7 },
  { bucket: '2026-06-10', value: 7 + 1 / 60 },
])

const server = setupServer(
  http.get('/health', () => HttpResponse.json({ status: 'ok' })),
  http.get('/api/saved-views', () => HttpResponse.json([])),
  http.get('/api/status', () =>
    HttpResponse.json({
      readiness: 'ready',
      dataset: { coverage_start: '2026-03-01', coverage_end: '2026-06-11' },
    }),
  ),
  http.get('/api/dashboard/summary', () => HttpResponse.json({ days: [] })),
  http.get('/api/dashboard/workouts', () => HttpResponse.json({ workouts: [], next_cursor: null })),
  http.get('/api/dashboard/volume', () =>
    HttpResponse.json({
      granularity: 'week',
      totals: { sessions: 2, duration_minutes: 90, distance_meters: 10000, energy_kj: 2400 },
      series: [
        {
          bucket: '2026-W23',
          sessions: 2,
          duration_minutes: 90,
          distance_meters: 10000,
          energy_kj: 2400,
        },
      ],
      by_activity: [],
    }),
  ),
  http.get('/api/dashboard/steps', () => HttpResponse.json(DEFAULT_STEPS)),
  http.get('/api/dashboard/heart', () => HttpResponse.json(DEFAULT_HEART)),
  http.get('/api/dashboard/sleep', () => HttpResponse.json(DEFAULT_SLEEP)),
  http.get('/api/dashboard/sleep/stages', () =>
    HttpResponse.json({
      total_asleep_hours: 0,
      stages_hours: {},
      stage_data_available: false,
      message: 'Sleep stage labels are not available for this period.',
      resource: { state: 'empty' },
    }),
  ),
  http.get('/api/dashboard/capabilities', () => HttpResponse.json({ capabilities: [] })),
)

beforeAll(() => server.listen({ onUnhandledRequest: 'error' }))
beforeEach(() => setupCanvas(640))
afterEach(() => {
  server.resetHandlers()
  window.history.replaceState({}, '', '/')
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})
afterAll(() => server.close())

describe('Dashboard trend panels', () => {
  it('shows header context, left-aligned DOM order, grouped dates, and accessible weekly labels across all three trend panels', async () => {
    const stepsValues: (number | null)[] = Array.from({ length: 30 }, () => null)
    for (const [i, v] of [
      [0, 5100],
      [3, 6200],
      [7, 0],
      [10, 7400],
      [14, 8300],
      [18, 9100],
      [21, 6800],
      [24, 7900],
      [27, 8600],
      [28, 9200],
    ] as const) {
      stepsValues[i] = v
    }

    const heartValues: (number | null)[] = Array.from({ length: 14 }, () => null)
    heartValues[10] = 54 // 2026-W21 (18 May 2026)
    heartValues[11] = 52 // 2026-W22 (25 May 2026, double-digit day)

    const sleepValues: (number | null)[] = Array.from({ length: 30 }, () => null)
    for (let i = 0; i < 10; i += 1) sleepValues[i * 2] = 7
    sleepValues[25] = 0
    sleepValues[28] = 7 + 1 / 60 // 10 Jun 2026

    server.use(
      http.get('/api/dashboard/steps', () =>
        HttpResponse.json(trendResponse('steps', dailySeries('2026-05-13', stepsValues))),
      ),
      http.get('/api/dashboard/heart', () =>
        HttpResponse.json(trendResponse('heart', weeklySeries(2026, 11, heartValues))),
      ),
      http.get('/api/dashboard/sleep', () =>
        HttpResponse.json(trendResponse('sleep', dailySeries('2026-05-13', sleepValues))),
      ),
    )

    render(<DashboardView />)

    const steps = await findTrendPanel(/Daily Steps/, 'Steps')
    expect(within(steps.region).getByText('10 of 30 days recorded')).toBeVisible()
    expect(visibleFigureHeadings(steps.figure)).toHaveLength(0)
    expect(within(steps.region).getAllByText('9,200 steps')).toHaveLength(1)
    expect(readoutText(steps.figure)).toContain('Latest · 10 Jun 2026')
    expect(within(steps.figure).getByText('10 Jun 2026')).toHaveClass('whitespace-nowrap')
    expect(steps.figure.querySelectorAll('.tti-trend-date-sizer')).toHaveLength(0)
    expect(steps.slider).toHaveAttribute('aria-valuetext', 'Latest · 10 Jun 2026: 9,200 steps')
    // DOM and visual order: reading -> Previous -> Next -> slider
    const stepsReadout = steps.figure.querySelector('.tti-trend-readout')!
    expect(
      stepsReadout.compareDocumentPosition(steps.prev) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
    expect(
      steps.prev.compareDocumentPosition(steps.next) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
    expect(
      steps.next.compareDocumentPosition(steps.slider) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()

    const heart = await findTrendPanel(/Resting Heart Rate/, 'Resting HR')
    expect(within(heart.region).getByText('Weekly average · 2 of 14 weeks recorded')).toBeVisible()
    expect(visibleFigureHeadings(heart.figure)).toHaveLength(0)
    expect(within(heart.region).getAllByText('52 bpm')).toHaveLength(1)
    expect(readoutText(heart.figure)).toContain('Latest · Week of 25 May 2026')
    expect(readoutText(heart.figure)).not.toContain('Week beginning')
    expect(within(heart.figure).getByText('25 May 2026')).toHaveClass('whitespace-nowrap')
    expect(heart.slider).toHaveAttribute(
      'aria-valuetext',
      'Latest · Week beginning 25 May 2026: 52 bpm weekly average',
    )

    const sleep = await findTrendPanel(/Sleep Interval Coverage/, 'Sleep interval coverage')
    const sleepMeta = within(sleep.region).getByText('12 of 30 days recorded')
    const sleepCaveat = within(sleep.region).getByText(/Includes awake and in-bed records/i)
    expect(sleepMeta).toBeVisible()
    expect(sleepCaveat).toBeVisible()
    expect(
      sleepMeta.compareDocumentPosition(sleepCaveat) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
    expect(visibleFigureHeadings(sleep.figure)).toHaveLength(0)
    expect(within(sleep.region).getAllByText('7 h 1 min')).toHaveLength(1)
    expect(within(sleep.region).queryByText('421 min')).not.toBeInTheDocument()
    expect(within(sleep.region).queryByText('7.0 h')).not.toBeInTheDocument()
    expect(readoutText(sleep.figure)).toContain('Latest · 10 Jun 2026')
    expect(sleep.slider).toHaveAttribute('aria-valuetext', 'Latest · 10 Jun 2026: 7 h 1 min')
  })

  it('counts finite zero as recorded, excludes null and non-finite values, and keeps empty series truthful', async () => {
    const fetchTrendSpy = vi
      .spyOn(dashboardApi, 'fetchTrend')
      .mockImplementation(async (endpoint) => {
        if (endpoint === 'steps') {
          return trendResponse('steps', [
            { bucket: '2026-06-05', value: 0 },
            { bucket: '2026-06-06', value: Number.NaN },
            { bucket: '2026-06-07', value: Number.POSITIVE_INFINITY },
            { bucket: '2026-06-08', value: Number.NEGATIVE_INFINITY },
            { bucket: '2026-06-09', value: null },
            { bucket: '2026-06-10', value: 4200 },
          ])
        }
        if (endpoint === 'heart') {
          return trendResponse('heart', [
            { bucket: '2026-W21', value: 55 },
            { bucket: '2026-W22', value: 0 },
            { bucket: '2026-W23', value: null },
          ])
        }
        return trendResponse(
          'sleep',
          dailySeries(
            '2026-05-13',
            Array.from({ length: 30 }, () => null),
          ),
        )
      })

    const user = userEvent.setup()
    const first = render(<DashboardView />)

    const steps = await findTrendPanel(/Daily Steps/, 'Steps')
    expect(within(steps.region).getByText('2 of 6 days recorded')).toBeVisible()
    expect(within(steps.figure).getByText('4,200 steps')).toBeVisible()

    for (const expectedDate of ['9 Jun 2026', '8 Jun 2026', '7 Jun 2026', '6 Jun 2026']) {
      await user.click(steps.prev)
      expect(readoutText(steps.figure)).toContain(expectedDate)
      expect(readoutText(steps.figure)).toContain('No reading')
    }
    await user.click(steps.prev)
    expect(readoutText(steps.figure)).toContain('5 Jun 2026')
    expect(readoutText(steps.figure)).toContain('0 steps')

    const heart = await findTrendPanel(/Resting Heart Rate/, 'Resting HR')
    expect(within(heart.region).getByText('Weekly average · 2 of 3 weeks recorded')).toBeVisible()
    expect(within(heart.figure).getByText('0 bpm')).toBeVisible()
    expect(readoutText(heart.figure)).toContain('Latest · Week of 25 May 2026')

    const sleepRegion = screen.getByRole('region', { name: /Sleep Interval Coverage/ })
    expect(await within(sleepRegion).findByText('No data')).toBeVisible()
    expect(within(sleepRegion).getByText('No readings to show for this period.')).toBeVisible()
    expect(within(sleepRegion).getByRole('status').textContent).not.toMatch(/recorded/i)
    expect(within(sleepRegion).queryByRole('slider')).not.toBeInTheDocument()
    expect(within(sleepRegion).queryByText(/0 of 30/i)).not.toBeInTheDocument()
    expect(within(sleepRegion).queryByText('0 min')).not.toBeInTheDocument()

    first.unmount()

    fetchTrendSpy.mockImplementation(async (endpoint) =>
      trendResponse(
        endpoint,
        endpoint === 'heart'
          ? [
              { bucket: '2026-W22', value: Number.NaN },
              { bucket: '2026-W23', value: Number.POSITIVE_INFINITY },
            ]
          : [],
      ),
    )

    render(<DashboardView />)
    for (const regionName of [/Daily Steps/, /Resting Heart Rate/, /Sleep Interval Coverage/]) {
      const region = screen.getByRole('region', { name: regionName })
      expect(await within(region).findByText('No data')).toBeVisible()
      expect(within(region).getByText('No readings to show for this period.')).toBeVisible()
      expect(within(region).getByRole('status').textContent).not.toMatch(/recorded/i)
      expect(within(region).queryByRole('slider')).not.toBeInTheDocument()
      expect(within(region).queryByText(/0 (?:steps|bpm|min)/)).not.toBeInTheDocument()
    }
  })

  it('steps through gaps via buttons, keyboard, and pointer scrub with live status and no stale Latest label', async () => {
    const user = userEvent.setup()
    render(<DashboardView />)

    const steps = await findTrendPanel(/Daily Steps/, 'Steps')
    expect(steps.status).toHaveAttribute('aria-live', 'polite')
    expect(steps.status).toHaveTextContent('')
    expect(readoutText(steps.figure)).toContain('Latest · 10 Jun 2026')

    await user.click(steps.next)
    expect(readoutText(steps.figure)).toContain('11 Jun 2026')
    expect(readoutText(steps.figure)).toContain('No reading')
    expect(steps.region.textContent).not.toMatch(/\blatest\b/i)
    expect(steps.status).toHaveTextContent('11 Jun 2026: No reading')

    await user.click(steps.prev)
    expect(readoutText(steps.figure)).toContain('Latest · 10 Jun 2026')
    expect(steps.status).toHaveTextContent('Latest · 10 Jun 2026: 9,200 steps')

    await user.click(steps.prev)
    expect(readoutText(steps.figure)).toContain('9 Jun 2026')
    expect(readoutText(steps.figure)).toContain('No reading')
    expect(steps.region.textContent).not.toMatch(/\blatest\b/i)

    steps.slider.focus()
    await user.keyboard('{ArrowLeft}')
    expect(readoutText(steps.figure)).toContain('8 Jun 2026')
    expect(readoutText(steps.figure)).toContain('6,400 steps')
    expect(steps.status).toHaveTextContent('')

    await user.keyboard('{End}')
    expect(readoutText(steps.figure)).toContain('11 Jun 2026')
    expect(steps.region.textContent).not.toMatch(/\blatest\b/i)

    await user.keyboard('{Home}')
    expect(readoutText(steps.figure)).toContain('8 Jun 2026')

    await user.keyboard('{ArrowRight}{ArrowRight}')
    expect(readoutText(steps.figure)).toContain('Latest · 10 Jun 2026')

    scrub(steps.slider, 'pointerdown', 40)
    expect(readoutText(steps.figure)).toContain('8 Jun 2026')
    expect(steps.region.textContent).not.toMatch(/\blatest\b/i)

    const heart = await findTrendPanel(/Resting Heart Rate/, 'Resting HR')
    expect(readoutText(heart.figure)).toContain('Latest · Week of 1 Jun 2026')
    expect(heart.figure.querySelectorAll('.tti-trend-date-sizer')).toHaveLength(0)

    await user.click(heart.prev)
    expect(heart.region.textContent).not.toMatch(/\blatest\b/i)
    expect(readoutText(heart.figure)).toContain('Week of 25 May 2026')
    expect(readoutText(heart.figure)).toContain('No reading')
    expect(heart.status).toHaveTextContent('Week beginning 25 May 2026: No reading')

    await user.click(heart.prev)
    expect(heart.region.textContent).not.toMatch(/\blatest\b/i)
    expect(readoutText(heart.figure)).toContain('Week of 18 May 2026')
    expect(readoutText(heart.figure)).toContain('54 bpm')
    expect(heart.slider).toHaveAttribute(
      'aria-valuetext',
      'Week beginning 18 May 2026: 54 bpm weekly average',
    )
    expect(heart.status).toHaveTextContent('Week beginning 18 May 2026: 54 bpm weekly average')
  })

  it('formats sleep coverage with shared compact durations and whole-minute rollover across readout, slider, and live status', async () => {
    server.use(
      http.get('/api/dashboard/sleep', () =>
        HttpResponse.json(
          trendResponse('sleep', [
            { bucket: '2026-06-01', value: 0 },
            { bucket: '2026-06-02', value: 0.5 },
            { bucket: '2026-06-03', value: 59.4 / 60 },
            { bucket: '2026-06-04', value: 59.6 / 60 },
            { bucket: '2026-06-05', value: 6 + 59.6 / 60 },
            { bucket: '2026-06-06', value: 7 },
            { bucket: '2026-06-07', value: 7 + 1 / 60 },
            { bucket: '2026-06-08', value: 7.5 },
            { bucket: '2026-06-09', value: null },
          ]),
        ),
      ),
    )

    const user = userEvent.setup()
    render(<DashboardView />)

    const sleep = await findTrendPanel(/Sleep Interval Coverage/, 'Sleep interval coverage')
    expect(within(sleep.region).getByText('8 of 9 days recorded')).toBeVisible()
    expect(readoutText(sleep.figure)).toContain('Latest · 8 Jun 2026')
    expect(readoutText(sleep.figure)).toContain('7 h 30 min')
    expect(sleep.slider).toHaveAttribute('aria-valuetext', 'Latest · 8 Jun 2026: 7 h 30 min')

    await user.click(sleep.next)
    expect(readoutText(sleep.figure)).toContain('9 Jun 2026')
    expect(readoutText(sleep.figure)).toContain('No reading')

    const expectedSteps: [string, string, RegExp?][] = [
      ['8 Jun 2026', '7 h 30 min', /450 min|7\.5 h/],
      ['7 Jun 2026', '7 h 1 min', /421 min/],
      ['6 Jun 2026', '7 h', /420 min|7 h 0 min/],
      ['5 Jun 2026', '7 h', /6 h 60 min|420 min|7 h 0 min/],
      ['4 Jun 2026', '1 h', /0 h 60 min|60 min|1 h 0 min/],
      ['3 Jun 2026', '59 min', /0 h 59 min/],
      ['2 Jun 2026', '30 min', /0 h 30 min/],
      ['1 Jun 2026', '0 min', /0 h 0 min/],
    ]

    for (const [dateText, expectedValue, forbidden] of expectedSteps) {
      await user.click(sleep.prev)
      const ariaText = sleep.slider.getAttribute('aria-valuetext') ?? ''
      expect(readoutText(sleep.figure)).toContain(dateText)
      expect(readoutText(sleep.figure)).toContain(expectedValue)
      expect(ariaText).toContain(dateText)
      expect(ariaText).toContain(expectedValue)
      expect(sleep.status.textContent).toContain(expectedValue)
      if (forbidden) {
        expect(readoutText(sleep.figure)).not.toMatch(forbidden)
        expect(ariaText).not.toMatch(forbidden)
      }
    }
  })

  it('keeps weekly and count context visible during chart failure fallback and recovers on retry', async () => {
    server.use(
      http.get('/api/dashboard/sleep', () =>
        HttpResponse.json(
          trendResponse('sleep', [
            { bucket: '2026-06-05', value: 0 },
            { bucket: '2026-06-06', value: 0.5 },
            { bucket: '2026-06-07', value: 59.6 / 60 },
            { bucket: '2026-06-08', value: null },
            { bucket: '2026-06-09', value: 7 },
            { bucket: '2026-06-10', value: 7 + 1 / 60 },
          ]),
        ),
      ),
    )

    const onCaughtError = vi.fn()
    const ctxSpy = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
    const user = userEvent.setup()

    render(<DashboardView />, { onCaughtError })

    // Resting Heart Rate keeps its weekly average context above the failed chart fallback and recovers on retry.
    const heartRegion = screen.getByRole('region', { name: /Resting Heart Rate/ })
    expect(await within(heartRegion).findByRole('alert')).toHaveTextContent(
      'Chart could not be loaded.',
    )
    expect(within(heartRegion).getByText('Weekly average · 2 of 3 weeks recorded')).toBeVisible()
    const heartTable = within(heartRegion).getByRole('table')
    expect(within(heartTable).getByText('Week beginning 18 May 2026')).toBeInTheDocument()
    expect(within(heartTable).getByText('Week beginning 25 May 2026')).toBeInTheDocument()
    expect(within(heartTable).getByText('Week beginning 1 Jun 2026')).toBeInTheDocument()
    expect(
      within(heartTable)
        .getAllByRole('cell')
        .map((cell) => cell.textContent?.trim()),
    ).toEqual(['54 bpm', '—', '51 bpm'])

    // Sleep keeps its count context and whole measured minutes in the fallback table.
    const sleepRegion = screen.getByRole('region', { name: /Sleep Interval Coverage/ })
    expect(await within(sleepRegion).findByRole('alert')).toHaveTextContent(
      'Chart could not be loaded.',
    )
    expect(within(sleepRegion).getByText('5 of 6 days recorded')).toBeVisible()
    const sleepTable = within(sleepRegion).getByRole('table')
    expect(
      within(sleepTable)
        .getAllByRole('cell')
        .map((cell) => cell.textContent?.trim()),
    ).toEqual(['0 min', '30 min', '1 h', '—', '7 h', '7 h 1 min'])
    expect(sleepTable.textContent).not.toMatch(/\b(?:421 min|420 min|60 min|7\.0 h)\b/)
    expect(onCaughtError).toHaveBeenCalled()

    ctxSpy.mockRestore()
    setupCanvas(640)

    await user.click(within(heartRegion).getByRole('button', { name: 'Retry chart' }))
    const recoveredHeartSlider = await within(heartRegion).findByRole('slider')
    await waitFor(() => {
      expect(recoveredHeartSlider).toHaveAttribute(
        'aria-valuetext',
        'Latest · Week beginning 1 Jun 2026: 51 bpm weekly average',
      )
    })
    expect(within(heartRegion).getByText('Weekly average · 2 of 3 weeks recorded')).toBeVisible()

    await user.click(within(sleepRegion).getByRole('button', { name: 'Retry chart' }))
    const recoveredSleepSlider = await within(sleepRegion).findByRole('slider')
    await waitFor(() => {
      expect(recoveredSleepSlider).toHaveAttribute(
        'aria-valuetext',
        'Latest · 10 Jun 2026: 7 h 1 min',
      )
    })
  })

  it('keeps dashboard presentation isolated from Training Volume', async () => {
    render(<DashboardView />)

    const volumeRegion = screen.getByRole('region', { name: /Training Volume/ })
    const volumeFigure = await within(volumeRegion).findByRole('figure')
    const volumeSlider = within(volumeFigure).getByRole('slider')

    expect(visibleFigureHeadings(volumeFigure)).toHaveLength(1)
    expect(within(volumeFigure).getByRole('heading', { name: /Duration per week/i })).toBeVisible()
    expect(volumeFigure.querySelector('.tti-trend-inspector')).toBeNull()
    expect(readoutText(volumeFigure)).toContain('90 min')
    expect(readoutText(volumeFigure)).not.toContain('1 h 30 min')
    expect(volumeSlider.getAttribute('aria-valuetext')).toContain('90 min')
    expect(volumeSlider.getAttribute('aria-valuetext')).not.toContain('1 h 30 min')
  })

  it('renders standalone one-day readings for an explicit exact day without loading charts, controls, or Monday week dates', async () => {
    window.history.replaceState({}, '', '/?tab=workouts&start=2026-06-05&end=2026-06-05')
    const seenUrls: string[] = []
    server.use(
      http.get('/api/dashboard/volume', () =>
        HttpResponse.json({
          granularity: 'week',
          totals: { sessions: 0, duration_minutes: 0, distance_meters: 0, energy_kj: 0 },
          series: [],
          by_activity: [],
        }),
      ),
      http.get('/api/dashboard/steps', ({ request }) => {
        seenUrls.push(new URL(request.url).pathname + new URL(request.url).search)
        return HttpResponse.json(trendResponse('steps', [{ bucket: '2026-06-05', value: 1 }]))
      }),
      http.get('/api/dashboard/heart', ({ request }) => {
        seenUrls.push(new URL(request.url).pathname + new URL(request.url).search)
        return HttpResponse.json(trendResponse('heart', [{ bucket: '2026-W23', value: 51.4 }]))
      }),
      http.get('/api/dashboard/sleep', ({ request }) => {
        seenUrls.push(new URL(request.url).pathname + new URL(request.url).search)
        return HttpResponse.json(
          trendResponse('sleep', [{ bucket: '2026-06-05', value: 7 + 1 / 60 }]),
        )
      }),
    )

    // Keep canvas unavailable so mounting the lazy chart would surface a chart error.
    const onCaughtError = vi.fn()
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)

    render(<DashboardView />, { onCaughtError })

    const stepsRegion = screen.getByRole('region', { name: 'Daily Steps (5 Jun 2026)' })
    expect(await within(stepsRegion).findByText('1 step')).toBeVisible()
    expect(within(stepsRegion).getAllByText('5 Jun 2026')).toHaveLength(1)

    const heartRegion = screen.getByRole('region', { name: 'Resting Heart Rate (5 Jun 2026)' })
    expect(await within(heartRegion).findByText('51 bpm')).toBeVisible()
    expect(within(heartRegion).getByText('Daily average')).toBeVisible()
    expect(within(heartRegion).getByText('51 bpm').closest('p')?.textContent).toBe(
      '51 bpm Daily average',
    )
    expect(within(heartRegion).getAllByText('5 Jun 2026')).toHaveLength(1)
    expect(heartRegion.textContent).not.toMatch(
      /1 Jun 2026|Week of|Week beginning|Weekly average|Averages individual readings/i,
    )

    const sleepRegion = screen.getByRole('region', { name: 'Sleep Interval Coverage (5 Jun 2026)' })
    expect(await within(sleepRegion).findByText('7 h 1 min')).toBeVisible()
    expect(within(sleepRegion).getByText(/Includes awake and in-bed records/i)).toBeVisible()
    expect(within(sleepRegion).getAllByText('5 Jun 2026')).toHaveLength(1)
    expect(sleepRegion.textContent).not.toMatch(/421 min|7\.0 h/)

    for (const region of [stepsRegion, heartRegion, sleepRegion]) {
      expect(within(region).queryByRole('figure')).not.toBeInTheDocument()
      expect(within(region).queryByRole('slider')).not.toBeInTheDocument()
      expect(
        within(region).queryByRole('button', { name: /Previous period|Next period/i }),
      ).not.toBeInTheDocument()
      expect(within(region).queryByRole('alert')).not.toBeInTheDocument()
      expect(within(region).queryByRole('status')).not.toBeInTheDocument()
      expect(region.querySelector('canvas')).toBeNull()
      expect(region.textContent).not.toMatch(/1 of 1|\blatest\b|Loading chart/i)
    }
    expect(onCaughtError).not.toHaveBeenCalled()
    expect(seenUrls).toEqual(
      expect.arrayContaining([
        '/api/dashboard/steps?start=2026-06-05&end=2026-06-05&granularity=day',
        '/api/dashboard/heart?start=2026-06-05&end=2026-06-05&granularity=week',
        '/api/dashboard/sleep?start=2026-06-05&end=2026-06-05&granularity=day',
      ]),
    )
  })

  it('handles zero, empty, error retry, and malformed or off-date buckets in exact one-day scopes', async () => {
    window.history.replaceState({}, '', '/?tab=workouts&start=2026-06-05&end=2026-06-05')
    server.use(
      http.get('/api/dashboard/steps', () =>
        HttpResponse.json(trendResponse('steps', [{ bucket: '2026-06-05', value: 0 }])),
      ),
      http.get('/api/dashboard/heart', () =>
        HttpResponse.json(trendResponse('heart', [{ bucket: '2026-W23', value: 0 }])),
      ),
      http.get('/api/dashboard/sleep', () =>
        HttpResponse.json(trendResponse('sleep', [{ bucket: '2026-06-05', value: 0 }])),
      ),
    )

    const zeroView = render(<DashboardView />)
    const zeroSteps = screen.getByRole('region', { name: 'Daily Steps (5 Jun 2026)' })
    const zeroHeart = screen.getByRole('region', { name: 'Resting Heart Rate (5 Jun 2026)' })
    const zeroSleep = screen.getByRole('region', { name: 'Sleep Interval Coverage (5 Jun 2026)' })
    expect(await within(zeroSteps).findByText('0 steps')).toBeVisible()
    expect(await within(zeroHeart).findByText('0 bpm')).toBeVisible()
    expect(within(zeroHeart).getByText('Daily average')).toBeVisible()
    expect(await within(zeroSleep).findByText('0 min')).toBeVisible()
    expect(within(zeroSleep).getByText(/Includes awake and in-bed records/i)).toBeVisible()
    for (const region of [zeroSteps, zeroHeart, zeroSleep]) {
      expect(within(region).queryByText('No data')).not.toBeInTheDocument()
      expect(within(region).queryByRole('slider')).not.toBeInTheDocument()
    }
    zeroView.unmount()

    // Empty/null readings stay NoData; a failed panel surfaces an alert and recovers on retry.
    let heartAttempts = 0
    server.use(
      http.get('/api/dashboard/steps', () =>
        HttpResponse.json(trendResponse('steps', [{ bucket: '2026-06-05', value: null }])),
      ),
      http.get('/api/dashboard/heart', () => {
        heartAttempts += 1
        if (heartAttempts === 1) return HttpResponse.json({}, { status: 500 })
        return HttpResponse.json(trendResponse('heart', [{ bucket: '2026-W23', value: 51 }]))
      }),
      http.get('/api/dashboard/sleep', () => HttpResponse.json(trendResponse('sleep', []))),
    )

    const user = userEvent.setup()
    const recoveryView = render(<DashboardView />)
    const emptySteps = screen.getByRole('region', { name: 'Daily Steps (5 Jun 2026)' })
    const failedHeart = screen.getByRole('region', { name: 'Resting Heart Rate (5 Jun 2026)' })
    const emptySleep = screen.getByRole('region', { name: 'Sleep Interval Coverage (5 Jun 2026)' })

    expect(await within(emptySteps).findByText('No data')).toBeVisible()
    expect(within(emptySteps).getByRole('status')).toHaveTextContent(
      'No readings to show for this period.',
    )
    expect(within(emptySteps).getByRole('status').textContent).not.toMatch(/recorded/i)
    expect(await within(emptySleep).findByText('No data')).toBeVisible()
    expect(within(emptySleep).getByRole('status')).toHaveTextContent(
      'No readings to show for this period.',
    )
    expect(within(emptySleep).getByRole('status').textContent).not.toMatch(/recorded/i)
    expect(within(emptySleep).getByText(/Includes awake and in-bed records/i)).toBeVisible()
    expect(await within(failedHeart).findByRole('alert')).toHaveTextContent(
      /Could not load heart rate/i,
    )
    expect(failedHeart.textContent).not.toMatch(/Averages individual readings/i)

    await user.click(screen.getByRole('button', { name: 'Retry unavailable panels' }))
    expect(await within(failedHeart).findByText('51 bpm')).toBeVisible()
    expect(within(failedHeart).getByText('Daily average')).toBeVisible()
    expect(within(failedHeart).queryByRole('slider')).not.toBeInTheDocument()
    expect(failedHeart.textContent).not.toContain('1 Jun 2026')
    recoveryView.unmount()

    // Guard off-date daily bucket or malformed length from rendering as a one-day fact.
    server.use(
      http.get('/api/dashboard/steps', () =>
        HttpResponse.json(trendResponse('steps', [{ bucket: '2026-06-04', value: 8100 }])),
      ),
      http.get('/api/dashboard/heart', () =>
        HttpResponse.json(
          trendResponse('heart', [
            { bucket: '2026-W22', value: 53 },
            { bucket: '2026-W23', value: 51 },
          ]),
        ),
      ),
      http.get('/api/dashboard/sleep', () =>
        HttpResponse.json(
          trendResponse('sleep', [
            { bucket: '2026-06-04', value: 7 },
            { bucket: '2026-06-05', value: 7.5 },
          ]),
        ),
      ),
    )

    render(<DashboardView />)
    const guardedSteps = await findTrendPanel(/Daily Steps/, 'Steps')
    expect(within(guardedSteps.region).getByText('1 of 1 day recorded')).toBeVisible()
    expect(readoutText(guardedSteps.figure)).toContain('Latest · 4 Jun 2026')
    expect(readoutText(guardedSteps.figure)).toContain('8,100 steps')

    const guardedHeart = await findTrendPanel(/Resting Heart Rate/, 'Resting HR')
    expect(
      within(guardedHeart.region).getByText('Weekly average · 2 of 2 weeks recorded'),
    ).toBeVisible()
    expect(guardedHeart.region.textContent).not.toContain('Daily average')

    const guardedSleep = await findTrendPanel(/Sleep Interval Coverage/, 'Sleep interval coverage')
    expect(within(guardedSleep.region).getByText('2 of 2 days recorded')).toBeVisible()
    expect(readoutText(guardedSleep.figure)).toContain('7 h 30 min')
  })

  it('guards single-day weekly heart readings against wrong weeks and handles ISO year boundaries', async () => {
    // Wrong single weekly bucket (2026-W22) under 2026-06-05 (which belongs to 2026-W23) falls back to chart.
    window.history.replaceState({}, '', '/?tab=workouts&start=2026-06-05&end=2026-06-05')
    server.use(
      http.get('/api/dashboard/steps', () =>
        HttpResponse.json(trendResponse('steps', [{ bucket: '2026-06-05', value: 9200 }])),
      ),
      http.get('/api/dashboard/heart', () =>
        HttpResponse.json(trendResponse('heart', [{ bucket: '2026-W22', value: 53 }])),
      ),
      http.get('/api/dashboard/sleep', () =>
        HttpResponse.json(trendResponse('sleep', [{ bucket: '2026-06-05', value: 7.5 }])),
      ),
    )

    const wrongWeekView = render(<DashboardView />)
    const wrongWeekHeart = await findTrendPanel(/Resting Heart Rate/, 'Resting HR')
    expect(
      within(wrongWeekHeart.region).getByText('Weekly average · 1 of 1 week recorded'),
    ).toBeVisible()
    expect(readoutText(wrongWeekHeart.figure)).toContain('Latest · Week of 25 May 2026')
    expect(readoutText(wrongWeekHeart.figure)).toContain('53 bpm')
    expect(wrongWeekHeart.region.textContent).not.toContain('Daily average')
    wrongWeekView.unmount()

    // ISO year boundary: 2025-12-29 belongs to ISO 2026-W01 (not 2025-W52 / invalid 2025-W53).
    window.history.replaceState({}, '', '/?tab=workouts&start=2025-12-29&end=2025-12-29')
    server.use(
      http.get('/api/dashboard/steps', () =>
        HttpResponse.json(trendResponse('steps', [{ bucket: '2025-12-29', value: 8400 }])),
      ),
      http.get('/api/dashboard/heart', () =>
        HttpResponse.json(trendResponse('heart', [{ bucket: '2026-W01', value: 52 }])),
      ),
      http.get('/api/dashboard/sleep', () =>
        HttpResponse.json(trendResponse('sleep', [{ bucket: '2025-12-29', value: 7 }])),
      ),
    )

    const boundaryMatchView = render(<DashboardView />)
    const boundaryHeart = screen.getByRole('region', { name: 'Resting Heart Rate (29 Dec 2025)' })
    expect(await within(boundaryHeart).findByText('52 bpm')).toBeVisible()
    expect(within(boundaryHeart).getByText('Daily average')).toBeVisible()
    expect(within(boundaryHeart).queryByRole('slider')).not.toBeInTheDocument()
    expect(boundaryHeart.textContent).not.toMatch(/Weekly average|Week of|Week beginning/i)
    boundaryMatchView.unmount()

    // Non-existent 2025-W53 under 2025-12-29 must not be accepted as a Daily average.
    server.use(
      http.get('/api/dashboard/heart', () =>
        HttpResponse.json(trendResponse('heart', [{ bucket: '2025-W53', value: 54 }])),
      ),
    )

    const invalidWeekView = render(<DashboardView />)
    const invalidWeekHeart = await findTrendPanel(/Resting Heart Rate/, 'Resting HR')
    expect(
      within(invalidWeekHeart.region).getByText('Weekly average · 1 of 1 week recorded'),
    ).toBeVisible()
    expect(readoutText(invalidWeekHeart.figure)).toContain('54 bpm')
    expect(invalidWeekHeart.region.textContent).not.toContain('Daily average')
    invalidWeekView.unmount()
  })

  it('preserves multi-day trend charts for a multi-day scope inside one week with gaps and one heart bucket', async () => {
    window.history.replaceState({}, '', '/?tab=workouts&start=2026-06-01&end=2026-06-05')
    server.use(
      http.get('/api/dashboard/steps', () =>
        HttpResponse.json(
          trendResponse('steps', dailySeries('2026-06-01', [null, null, null, null, 9200])),
        ),
      ),
      http.get('/api/dashboard/heart', () =>
        HttpResponse.json(trendResponse('heart', [{ bucket: '2026-W23', value: 51 }])),
      ),
      http.get('/api/dashboard/sleep', () =>
        HttpResponse.json(
          trendResponse('sleep', dailySeries('2026-06-01', [null, null, null, null, 7.5])),
        ),
      ),
    )

    render(<DashboardView />)

    const steps = await findTrendPanel(/Daily Steps/, 'Steps')
    expect(within(steps.region).getByText('1 of 5 days recorded')).toBeVisible()
    expect(readoutText(steps.figure)).toContain('Latest · 5 Jun 2026')
    expect(readoutText(steps.figure)).toContain('9,200 steps')

    const heart = await findTrendPanel(/Resting Heart Rate/, 'Resting HR')
    expect(within(heart.region).getByText('Weekly average · 1 of 1 week recorded')).toBeVisible()
    expect(readoutText(heart.figure)).toContain('Latest · 1–5 Jun 2026 · Partial week')
    expect(readoutText(heart.figure)).toContain('51 bpm')
    expect(heart.slider).toHaveAttribute(
      'aria-valuetext',
      'Latest · 1–5 Jun 2026 · Partial week: 51 bpm weekly average',
    )
    expect(heart.region.textContent).not.toContain('Daily average')

    const sleep = await findTrendPanel(/Sleep Interval Coverage/, 'Sleep interval coverage')
    expect(within(sleep.region).getByText('1 of 5 days recorded')).toBeVisible()
    expect(readoutText(sleep.figure)).toContain('Latest · 5 Jun 2026')
    expect(readoutText(sleep.figure)).toContain('7 h 30 min')
  })

  it('masks stale readings while a scope change is pending and transitions cleanly between multi-day and single-day scopes', async () => {
    let gate: { promise: Promise<void>; resolve: () => void } | null = null
    const openGate = () => {
      let resolve!: () => void
      const promise = new Promise<void>((r) => {
        resolve = r
      })
      gate = { promise, resolve }
    }
    const releaseGate = () => {
      const current = gate
      gate = null
      current?.resolve()
    }

    server.use(
      http.get('/api/dashboard/steps', async ({ request }) => {
        const start = new URL(request.url).searchParams.get('start')
        if (gate) await gate.promise
        if (start === '2026-06-05') {
          return HttpResponse.json(trendResponse('steps', [{ bucket: '2026-06-05', value: 9200 }]))
        }
        if (start === '2026-06-06') {
          return HttpResponse.json(trendResponse('steps', [{ bucket: '2026-06-06', value: 4500 }]))
        }
        return HttpResponse.json(DEFAULT_STEPS)
      }),
      http.get('/api/dashboard/heart', async ({ request }) => {
        const start = new URL(request.url).searchParams.get('start')
        if (gate) await gate.promise
        if (start === '2026-06-05') {
          return HttpResponse.json(trendResponse('heart', [{ bucket: '2026-W23', value: 51 }]))
        }
        if (start === '2026-06-06') {
          return HttpResponse.json(trendResponse('heart', [{ bucket: '2026-W23', value: 53 }]))
        }
        return HttpResponse.json(DEFAULT_HEART)
      }),
      http.get('/api/dashboard/sleep', async ({ request }) => {
        const start = new URL(request.url).searchParams.get('start')
        if (gate) await gate.promise
        if (start === '2026-06-05') {
          return HttpResponse.json(trendResponse('sleep', [{ bucket: '2026-06-05', value: 7.5 }]))
        }
        if (start === '2026-06-06') {
          return HttpResponse.json(
            trendResponse('sleep', [{ bucket: '2026-06-06', value: 7 + 1 / 60 }]),
          )
        }
        return HttpResponse.json(DEFAULT_SLEEP)
      }),
    )

    const user = userEvent.setup()
    render(<DashboardView />)

    // Initial multi-day chart with a live announcement from stepping.
    const initialSteps = await findTrendPanel(/Daily Steps/, 'Steps')
    await user.click(initialSteps.prev)
    expect(initialSteps.status).toHaveTextContent('9 Jun 2026: No reading')

    // Apply exact single day 2026-06-05 while requests are held pending.
    openGate()
    const startInput = screen.getByLabelText('Period start')
    const endInput = screen.getByLabelText('Period end')
    await user.clear(startInput)
    await user.type(startInput, '2026-06-05')
    await user.clear(endInput)
    await user.type(endInput, '2026-06-05')
    await user.click(screen.getByRole('button', { name: 'Apply custom period' }))

    const stepsJun5 = screen.getByRole('region', { name: 'Daily Steps (5 Jun 2026)' })
    const heartJun5 = screen.getByRole('region', { name: 'Resting Heart Rate (5 Jun 2026)' })
    const sleepJun5 = screen.getByRole('region', { name: 'Sleep Interval Coverage (5 Jun 2026)' })
    expect(stepsJun5).toHaveAttribute('aria-busy', 'true')
    expect(within(stepsJun5).getByTestId('panel-loading-steps')).toBeVisible()
    expect(within(stepsJun5).queryByText('9,200 steps')).not.toBeInTheDocument()
    expect(stepsJun5.textContent).not.toContain('9 Jun 2026')
    expect(within(heartJun5).getByTestId('panel-loading-heart')).toBeVisible()
    expect(within(sleepJun5).getByTestId('panel-loading-sleep')).toBeVisible()

    releaseGate()
    expect(await within(stepsJun5).findByText('9,200 steps')).toBeVisible()
    expect(await within(heartJun5).findByText('51 bpm')).toBeVisible()
    expect(within(heartJun5).getByText('Daily average')).toBeVisible()
    expect(await within(sleepJun5).findByText('7 h 30 min')).toBeVisible()
    expect(within(stepsJun5).queryByRole('status')).not.toBeInTheDocument()
    expect(within(stepsJun5).queryByRole('slider')).not.toBeInTheDocument()

    // Switch to another single day (2026-06-06) and verify prior single-day values stay masked while pending.
    openGate()
    await user.clear(startInput)
    await user.type(startInput, '2026-06-06')
    await user.clear(endInput)
    await user.type(endInput, '2026-06-06')
    await user.click(screen.getByRole('button', { name: 'Apply custom period' }))

    const stepsJun6 = screen.getByRole('region', { name: 'Daily Steps (6 Jun 2026)' })
    const heartJun6 = screen.getByRole('region', { name: 'Resting Heart Rate (6 Jun 2026)' })
    const sleepJun6 = screen.getByRole('region', { name: 'Sleep Interval Coverage (6 Jun 2026)' })
    expect(within(stepsJun6).getByTestId('panel-loading-steps')).toBeVisible()
    expect(within(stepsJun6).queryByText('9,200 steps')).not.toBeInTheDocument()
    expect(within(heartJun6).queryByText('51 bpm')).not.toBeInTheDocument()
    expect(within(sleepJun6).queryByText('7 h 30 min')).not.toBeInTheDocument()

    releaseGate()
    expect(await within(stepsJun6).findByText('4,500 steps')).toBeVisible()
    expect(await within(heartJun6).findByText('53 bpm')).toBeVisible()
    expect(within(heartJun6).getByText('Daily average')).toBeVisible()
    expect(await within(sleepJun6).findByText('7 h 1 min')).toBeVisible()

    // Resetting returns all three panels to multi-day charts.
    await user.click(screen.getByRole('button', { name: 'Reset' }))
    const resetSteps = await findTrendPanel(/Daily Steps/, 'Steps')
    expect(within(resetSteps.region).getByText('2 of 4 days recorded')).toBeVisible()
    const resetHeart = await findTrendPanel(/Resting Heart Rate/, 'Resting HR')
    expect(
      within(resetHeart.region).getByText('Weekly average · 2 of 3 weeks recorded'),
    ).toBeVisible()
    const resetSleep = await findTrendPanel(/Sleep Interval Coverage/, 'Sleep interval coverage')
    expect(within(resetSleep.region).getByText('2 of 2 days recorded')).toBeVisible()
  })

  const setupHeartScope = (start: string, end: string, series: TrendPoint[]) => {
    window.history.replaceState({}, '', `/?tab=workouts&start=${start}&end=${end}`)
    server.use(
      http.get('/api/dashboard/heart', () => HttpResponse.json(trendResponse('heart', series))),
    )
  }

  const renderHeartScope = async (
    start: string,
    end: string,
    series: TrendPoint[],
    width = 640,
  ) => {
    const canvas = setupCanvas(width)
    setupHeartScope(start, end, series)
    const view = render(<DashboardView />)
    return { canvas, view, heart: await findTrendPanel(/Resting Heart Rate/, 'Resting HR') }
  }

  const expectAria = (slider: HTMLElement, value: string) =>
    expect(slider).toHaveAttribute('aria-valuetext', value)

  it('displays inclusive partial-week intersections for multi-week and single-bucket weekly heart scopes', async () => {
    const user = userEvent.setup()
    const multiSeries = weeklySeries(2026, 22, [55, null, 48.5])
    const multi = await renderHeartScope('2026-05-28', '2026-06-10', multiSeries)
    const { heart } = multi
    expect(within(heart.region).getByText('Weekly average · 2 of 3 weeks recorded')).toBeVisible()
    expect(heart.region.querySelector('.tti-trend-section-subtitle')).toBeNull()
    expect(
      within(heart.region).getByText('Averages individual readings in each week.'),
    ).toBeVisible()
    expect(readoutText(heart.figure)).toContain('Latest · 8–10 Jun 2026 · Partial week')
    expect(readoutText(heart.figure)).toContain('49 bpm')
    const sizerTexts = (figure: HTMLElement) =>
      [...figure.querySelectorAll('.tti-trend-date-sizer')].map((el) => {
        expect(el).toHaveAttribute('aria-hidden', 'true')
        expect(el.textContent).toBe('')
        return [...el.querySelectorAll('[data-sizer-text]')]
          .map((token) => token.getAttribute('data-sizer-text') ?? '')
          .join('')
      })

    expect(heart.figure.querySelector('.tti-trend-date-qualifier')).toHaveTextContent(
      'Partial week',
    )
    expect(heart.figure.querySelector('.tti-trend-date')).toHaveClass('tti-trend-date-reserved')
    expect(sizerTexts(heart.figure)).toEqual([
      'Selected28–31 May 2026 · Partial week',
      'Latest · 8–10 Jun 2026 · Partial week',
    ])
    expectAria(heart.slider, 'Latest · 8–10 Jun 2026 · Partial week: 49 bpm weekly average')
    await waitFor(() =>
      expect(multi.canvas.textsFor(heart.figure)).toEqual(
        expect.arrayContaining(['May 28–31', 'Jun 1', 'Jun 8–10']),
      ),
    )
    expect(multi.canvas.textsFor(heart.figure)).not.toContain('May 25')

    heart.slider.focus()
    await user.keyboard('{Home}')
    expect(readoutText(heart.figure)).toContain('28–31 May 2026 · Partial week')
    expect(readoutText(heart.figure)).not.toContain('25 May 2026')
    expectAria(heart.slider, '28–31 May 2026 · Partial week: 55 bpm weekly average')

    // Stationary-pointer guard preserves selected partial week across scroll.
    scrub(document.body, 'pointermove', 300)
    fireEvent.scroll(window)
    scrub(heart.slider, 'pointermove', 300)
    expectAria(heart.slider, '28–31 May 2026 · Partial week: 55 bpm weekly average')

    await user.click(heart.next)
    expect(readoutText(heart.figure)).toContain('Week of 1 Jun 2026')
    expect(heart.figure.querySelector('.tti-trend-date-qualifier')).toBeNull()
    expect(heart.region.textContent).not.toMatch(/\blatest\b|partial week/i)
    expect(heart.status).toHaveTextContent('Week beginning 1 Jun 2026: No reading')
    await user.click(heart.next)
    expect(heart.status).toHaveTextContent(
      'Latest · 8–10 Jun 2026 · Partial week: 49 bpm weekly average',
    )
    await user.click(heart.prev)
    await user.click(heart.prev)
    expect(heart.status).toHaveTextContent('28–31 May 2026 · Partial week: 55 bpm weekly average')
    heart.slider.focus()
    await user.keyboard('{End}')
    expectAria(heart.slider, 'Latest · 8–10 Jun 2026 · Partial week: 49 bpm weekly average')
    multi.view.unmount()

    // Single partial-week bucket (9–10 Jun 2026, 52 bpm): never displays outside Monday (8 Jun).
    const single = await renderHeartScope('2026-06-09', '2026-06-10', weeklySeries(2026, 24, [52]))
    expect(
      within(single.heart.region).getByText('Weekly average · 1 of 1 week recorded'),
    ).toBeVisible()
    expect(readoutText(single.heart.figure)).toContain('Latest · 9–10 Jun 2026 · Partial week')
    expect(readoutText(single.heart.figure)).toContain('52 bpm')
    expect(single.heart.region.textContent).not.toMatch(/8 Jun 2026|Week of|Week beginning/)
    expectAria(single.heart.slider, 'Latest · 9–10 Jun 2026 · Partial week: 52 bpm weekly average')
    expect(single.heart.prev).toHaveAttribute('aria-disabled', 'true')
    expect(single.heart.next).toHaveAttribute('aria-disabled', 'true')
    expect(single.heart.figure.querySelector('.tti-trend-date')).not.toHaveClass(
      'tti-trend-date-reserved',
    )
    expect(single.heart.figure.querySelectorAll('.tti-trend-date-sizer')).toHaveLength(0)
    await waitFor(() => expect(single.canvas.textsFor(single.heart.figure)).toContain('Jun 9–10'))
    expect(single.canvas.textsFor(single.heart.figure)).not.toContain('Jun 8')
  })

  it('handles partial-week date boundaries, narrow clipped ticks, and table fallback', async () => {
    const user = userEvent.setup()
    const cases: {
      start: string
      end: string
      series: TrendPoint[]
      width?: number
      init: string
      home?: string
      endAria?: string
      ticks: string[]
      absent: string[]
      sizers?: string[]
    }[] = [
      {
        start: '2026-05-31',
        end: '2026-06-08',
        series: weeklySeries(2026, 22, [55, 53, null]),
        init: 'Latest · Week beginning 1 Jun 2026: 53 bpm weekly average',
        home: '31 May 2026 · Partial week: 55 bpm weekly average',
        endAria: '8 Jun 2026 · Partial week: No reading',
        ticks: ['May 31', 'Jun 8'],
        absent: ['May 25'],
      },
      {
        start: '2026-04-30',
        end: '2026-05-10',
        series: weeklySeries(2026, 18, [54, 52]),
        init: 'Latest · Week beginning 4 May 2026: 52 bpm weekly average',
        home: '30 Apr – 3 May 2026 · Partial week: 54 bpm weekly average',
        ticks: ['Apr 30–May 3'],
        absent: ['Apr 27'],
      },
      {
        start: '2025-12-30',
        end: '2026-01-14',
        series: weeklySeries(2026, 1, [54, 0, null]),
        width: 185,
        init: 'Latest · Week beginning 5 Jan 2026: 0 bpm weekly average',
        home: '30 Dec 2025 to 4 Jan 2026 · Partial week: 54 bpm weekly average',
        endAria: '12–14 Jan 2026 · Partial week: No reading',
        ticks: ["Dec 30 '25", "Jan 12 '26"],
        absent: ["Dec 29 '25"],
        sizers: [
          'Selected30 Dec 2025 to 4 Jan 2026 · Partial week',
          'Latest · Week of 5 Jan 2026',
          'Selected12–14 Jan 2026 · Partial week',
        ],
      },
      {
        start: '2026-01-01',
        end: '2026-01-14',
        series: weeklySeries(2026, 1, [53, 52, 51]),
        init: 'Latest · 12–14 Jan 2026 · Partial week: 51 bpm weekly average',
        home: '1–4 Jan 2026 · Partial week: 53 bpm weekly average',
        ticks: ['Jan 1–4', 'Jan 12–14'],
        absent: ["Dec 29 '25", "Jan 1–4 '26"],
      },
      {
        start: '2025-12-15',
        end: '2025-12-31',
        series: [...weeklySeries(2025, 51, [56, 54]), { bucket: '2026-W01', value: 51 }],
        init: 'Latest · 29–31 Dec 2025 · Partial week: 51 bpm weekly average',
        ticks: ['Dec 15', 'Dec 29–31'],
        absent: ["Dec 29–31 '25"],
      },
    ]

    for (const tc of cases) {
      const { canvas, view, heart } = await renderHeartScope(tc.start, tc.end, tc.series, tc.width)
      expectAria(heart.slider, tc.init)
      if (tc.sizers) {
        expect(
          [...heart.figure.querySelectorAll('.tti-trend-date-sizer')].map((el) => {
            expect(el).toHaveAttribute('aria-hidden', 'true')
            expect(el.textContent).toBe('')
            return [...el.querySelectorAll('[data-sizer-text]')]
              .map((token) => token.getAttribute('data-sizer-text') ?? '')
              .join('')
          }),
        ).toEqual(tc.sizers)
      }
      for (const [key, expected] of [
        ['{Home}', tc.home],
        ['{End}', tc.endAria],
      ] as const) {
        if (!expected) continue
        heart.slider.focus()
        await user.keyboard(key)
        expectAria(heart.slider, expected)
      }
      await waitFor(() =>
        expect(canvas.textsFor(heart.figure)).toEqual(expect.arrayContaining(tc.ticks)),
      )
      for (const absent of tc.absent) expect(canvas.textsFor(heart.figure)).not.toContain(absent)
      view.unmount()
    }

    // Fallback table on canvas failure also uses clipped partial-week dates.
    const onCaughtError = vi.fn()
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
    setupHeartScope('2026-05-28', '2026-06-10', weeklySeries(2026, 22, [55, null, 48.5]))
    render(<DashboardView />, { onCaughtError })
    const heartRegion = screen.getByRole('region', { name: /Resting Heart Rate/ })
    expect(await within(heartRegion).findByRole('alert')).toHaveTextContent(
      'Chart could not be loaded.',
    )
    const table = within(heartRegion).getByRole('table')
    for (const label of [
      '28–31 May 2026 · Partial week',
      'Week beginning 1 Jun 2026',
      '8–10 Jun 2026 · Partial week',
    ]) {
      expect(within(table).getByText(label)).toBeInTheDocument()
    }
    expect(onCaughtError).toHaveBeenCalled()
  })

  const vb = (bucket: string, duration_minutes: number, extra?: Partial<TrainingVolumeBucket>) => ({
    bucket,
    sessions: 1,
    duration_minutes,
    distance_meters: 5000,
    energy_kj: 1200,
    ...extra,
  })
  const makeVol = (
    granularity: 'week' | 'month',
    series: TrainingVolumeBucket[],
    overrides?: Partial<TrainingVolumeResponse>,
  ): TrainingVolumeResponse => ({
    granularity,
    totals: {
      sessions: series.reduce((n, r) => n + r.sessions, 0),
      duration_minutes: series.reduce((n, r) => n + r.duration_minutes, 0),
      distance_meters: series.reduce((n, r) => n + r.distance_meters, 0),
      energy_kj: series.reduce((n, r) => n + r.energy_kj, 0),
    },
    series,
    by_activity: [],
    ...overrides,
  })
  const volEl = (
    volume: TrainingVolumeResponse,
    rangeStart = '2025-05-28',
    rangeEnd = '2025-06-10',
    granularity?: 'week' | 'month',
    hasFilters?: boolean,
  ) => (
    <TrainingVolumePanel
      volume={volume}
      loading={false}
      failed={false}
      onRetry={noop}
      rangeStart={rangeStart}
      rangeEnd={rangeEnd}
      granularity={granularity}
      hasFilters={hasFilters}
    />
  )

  it('clarifies sparse weekly/monthly partials, single-day spans, narrow ticks, keyboard and pointer', async () => {
    const canvas = setupCanvas(640)
    const user = userEvent.setup()
    const sparse = makeVol('week', [
      vb('2025-W22', 40, { distance_meters: 7500 }),
      vb('2025-W24', 30, { distance_meters: 5200 }),
    ])
    const view = render(volEl(sparse))
    expect(screen.getByLabelText('Training volume totals')).toHaveTextContent(/70 min.*12\.7 km/)

    const slider = await screen.findByRole('slider', { name: /Duration per week/i })
    expect(screen.getByText('Workouts in 2 of 3 weeks')).toBeVisible()
    expectAria(slider, '9–10 Jun 2025 · Partial week: 30 min')
    expect(slider).toHaveAccessibleDescription('Selection skips weeks without workouts.')
    await waitFor(() =>
      expect(canvas.textsFor(view.container)).toEqual(
        expect.arrayContaining(['May 28–Jun 1', 'Jun 9–10']),
      ),
    )
    expect(canvas.textsFor(view.container)).not.toContain('May 26')

    const prev = () => screen.getByRole('button', { name: 'Previous period' })
    await user.click(prev())
    expectAria(slider, '28 May – 1 Jun 2025 · Partial week: 40 min')
    expect(screen.getByRole('status')).toHaveTextContent(
      '28 May – 1 Jun 2025 · Partial week: 40 min',
    )
    slider.focus()
    await user.keyboard('{End}')
    expectAria(slider, '9–10 Jun 2025 · Partial week: 30 min')
    scrub(slider, 'pointerdown', 20)
    expectAria(slider, '28 May – 1 Jun 2025 · Partial week: 40 min')

    const full = makeVol('week', [vb('2025-W22', 40), vb('2025-W23', 50), vb('2025-W24', 30)])
    view.rerender(volEl(full))
    expect(screen.queryByText(/Workouts in 3 of 3/i)).not.toBeInTheDocument()
    expect(slider).not.toHaveAttribute('aria-describedby')
    await user.click(prev())
    expectAria(slider, 'Week of 2 Jun 2025: 50 min')

    const w24 = makeVol('week', [vb('2025-W24', 30)])
    const singles: [TrainingVolumeResponse, string, string, string, string, string, string?][] = [
      [
        w24,
        '2025-06-09',
        '2025-06-10',
        '9–10 Jun 2025 · Partial week: 30 min',
        'Jun 9–10',
        'Jun 9',
      ],
      [w24, '2025-06-10', '2025-06-10', '10 Jun 2025 · Partial week: 30 min', 'Jun 10', 'Jun 9'],
      [
        makeVol('week', [vb('2025-W23', 45)]),
        '2025-05-26',
        '2025-06-15',
        'Week of 2 Jun 2025: 45 min',
        'Jun 2',
        'May 26',
        'Workouts in 1 of 3 weeks',
      ],
    ]
    for (const [vol, start, end, aria, tick, absent, period] of singles) {
      view.rerender(volEl(vol, start, end))
      expectAria(slider, aria)
      expect(slider).not.toHaveAttribute('aria-describedby')
      if (period) expect(screen.getByText(period)).toBeVisible()
      else expect(screen.queryByText(/Workouts in/i)).not.toBeInTheDocument()
      await waitFor(() => expect(canvas.textsFor(view.container)).toContain(tick))
      expect(canvas.textsFor(view.container)).not.toContain(absent)
    }

    const monthly = makeVol('month', [
      vb('2025-01', 90, { sessions: 2 }),
      vb('2025-12', 45.5),
      vb('2026-01', 30),
    ])
    view.rerender(volEl(monthly, '2025-01-20', '2026-01-10'))
    expect(screen.getByText('Workouts in 3 of 13 months')).toBeVisible()
    expect(slider).toHaveAccessibleDescription('Selection skips months without workouts.')
    expectAria(slider, '1–10 Jan 2026 · Partial month: 30 min')
    await waitFor(() =>
      expect(canvas.textsFor(view.container)).toEqual(
        expect.arrayContaining(["Jan 20–31 '25", "Jan 1–10 '26"]),
      ),
    )
    for (const step of [
      'Month starting 1 Dec 2025: 46 min',
      '20–31 Jan 2025 · Partial month: 90 min',
    ]) {
      await user.click(prev())
      expectAria(slider, step)
    }
    view.unmount()

    const narrow = setupCanvas(185)
    const nv = render(volEl(monthly, '2025-01-20', '2026-01-10'))
    await screen.findByRole('slider')
    await waitFor(() =>
      expect(narrow.textsFor(nv.container)).toEqual(
        expect.arrayContaining(["Jan 20 '25", "Jan 1 '26"]),
      ),
    )
    expect(narrow.textsFor(nv.container)).not.toContain("Jan '25")
  })

  it('handles zero vs unlogged volume, DashboardView default 90d/filters, and contradictory/untrusted guards', async () => {
    const user = userEvent.setup()
    const logged = (k: string, dur: number, sessions = 2) =>
      vb(k, 0, { sessions, measured: { duration_minutes: dur, distance_meters: 1, energy_kj: 1 } })
    const view = render(volEl(makeVol('week', [logged('2025-W22', 1), logged('2025-W24', 0)])))
    const slider = await screen.findByRole('slider')
    expect(screen.getByText('Workouts in 2 of 3 weeks')).toBeVisible()
    expectAria(slider, '28 May – 1 Jun 2025 · Partial week: 0 min · 1 of 2 logged')
    await user.click(screen.getByRole('button', { name: 'Next period' }))
    expectAria(slider, '9–10 Jun 2025 · Partial week: No duration recorded')
    expect(screen.getByRole('status')).toHaveTextContent(
      '9–10 Jun 2025 · Partial week: No duration recorded',
    )

    view.rerender(volEl(makeVol('week', [logged('2025-W22', 0), logged('2025-W24', 0, 1)])))
    expect(screen.getByText('Workouts in 2 of 3 weeks')).toBeVisible()
    expect(screen.getByText('No duration recorded for these sessions.')).toBeVisible()
    expect(screen.queryByRole('slider')).not.toBeInTheDocument()

    const base = makeVol('week', [vb('2025-W22', 40), vb('2025-W24', 30)])
    const bads: [TrainingVolumeResponse, 'month' | undefined, string?, string?][] = [
      [{ ...base, resource: { state: 'empty' } }, undefined],
      [{ ...base, resource: { state: 'stale' } }, undefined],
      [{ ...base, resource: { dataset_version_id: null } }, undefined],
      [base, 'month'],
      [makeVol('week', [vb('2025-W22', 40), vb('2025-W25', 30)]), undefined],
      [makeVol('week', [vb('2025-W22', 40, { sessions: 0 }), vb('2025-W24', 30)]), undefined],
      [makeVol('week', [logged('2025-W22', 3), vb('2025-W24', 30)]), undefined],
      [{ ...base, totals: { ...base.totals, sessions: 9 } }, undefined],
      [makeVol('week', [vb('2025-W53', 40)]), undefined, '2025-12-29', '2026-01-04'],
    ]
    for (const [vol, gran, start, end] of bads) {
      view.rerender(volEl(vol, start, end, gran))
      const s = await screen.findByRole('slider')
      expect(s.getAttribute('aria-valuetext')).not.toContain('Partial')
      expect(s).not.toHaveAttribute('aria-describedby')
      expect(screen.queryByText(/Workouts in/i)).not.toBeInTheDocument()
    }
    view.unmount()

    const mountVol = (url: string, vol: TrainingVolumeResponse, failStatus = false) => {
      window.history.replaceState({}, '', url)
      server.use(
        http.get('/api/status', () =>
          failStatus
            ? HttpResponse.json({}, { status: 500 })
            : HttpResponse.json({
                readiness: 'ready',
                dataset: { id: 'ds_1', coverage_start: '2025-01-01', coverage_end: '2025-06-10' },
              }),
        ),
        http.get('/api/dashboard/volume', () => HttpResponse.json(vol)),
      )
      const v = render(<DashboardView />)
      return { v, r: screen.getByRole('region', { name: /Training Volume/ }) }
    }
    const d1 = mountVol(
      '/',
      makeVol('week', [vb('2025-W11', 40), vb('2025-W24', 30)], {
        resource: { dataset_version_id: 'ds_1', state: 'success' },
      }),
    )
    expectAria(await within(d1.r).findByRole('slider'), '9–10 Jun 2025 · Partial week: 30 min')
    expect(within(d1.r).getByText('Workouts in 2 of 14 weeks')).toBeVisible()
    d1.v.unmount()

    const fUrl = '/?tab=workouts&start=2025-05-28&end=2025-06-10&activity_type=Running'
    const d2 = mountVol(fUrl, base)
    expect(await within(d2.r).findByRole('slider')).toHaveAccessibleDescription(
      'Selection skips weeks without matching workouts.',
    )
    expect(within(d2.r).getByText('Matching workouts in 2 of 3 weeks')).toBeVisible()
    d2.v.unmount()

    const d3 = mountVol(fUrl, makeVol('week', []))
    expect(await within(d3.r).findByText('No matching workouts in this period.')).toBeVisible()
    d3.v.unmount()

    // Failed /api/status hides dataset range so sparse/partial claims are omitted even on valid volume.
    const d4 = mountVol('/', base, true)
    const s4 = await within(d4.r).findByRole('slider')
    expectAria(s4, 'Week of 9 Jun 2025: 30 min')
    expect(within(d4.r).queryByText(/Workouts in/i)).not.toBeInTheDocument()
    expect(s4).not.toHaveAttribute('aria-describedby')
    d4.v.unmount()
  })

  it('explains edge-omitted training volume weeks and filtered months', async () => {
    const canvas = setupCanvas(640)
    const user = userEvent.setup()
    const demo = makeVol('week', [vb('2026-W23', 106, { sessions: 2 }), vb('2026-W24', 120)], {
      resource: { dataset_version_id: 'ds_demo', state: 'success' },
    })
    const view = render(volEl(demo, '2026-03-13', '2026-06-10', 'week'))

    const slider = await screen.findByRole('slider', { name: /Duration per week/i })
    expect(screen.getByText('Workouts in 2 of 14 weeks')).toBeVisible()
    expect(screen.getByText('Only weeks with workouts are shown.')).toBeVisible()
    expect(slider).toHaveAccessibleDescription('Only weeks with workouts are shown.')
    expectAria(slider, '8–10 Jun 2026 · Partial week: 120 min')
    await waitFor(() =>
      expect(canvas.textsFor(view.container)).toEqual(
        expect.arrayContaining(['Jun 1', 'Jun 8–10']),
      ),
    )
    await user.click(screen.getByRole('button', { name: 'Previous period' }))
    expectAria(slider, 'Week of 1 Jun 2026: 106 min')

    const trailingFilteredMonth = makeVol('month', [vb('2026-01', 90), vb('2026-02', 60)])
    view.rerender(volEl(trailingFilteredMonth, '2026-01-01', '2026-03-31', 'month', true))
    expect(screen.getByText('Matching workouts in 2 of 3 months')).toBeVisible()
    expect(screen.getByText('Only months with matching workouts are shown.')).toBeVisible()
    expect(slider).toHaveAccessibleDescription('Only months with matching workouts are shown.')
    expectAria(slider, 'Month starting 1 Feb 2026: 60 min')

    // Negative cases: singleton, all-logged filtered months, open-ended All, stale, no duration.
    view.rerender(volEl(makeVol('week', [vb('2026-W24', 120)]), '2026-03-13', '2026-06-10', 'week'))
    expect(screen.getByText('Workouts in 1 of 14 weeks')).toBeVisible()
    expect(screen.queryByText(/Only weeks with/i)).not.toBeInTheDocument()
    expect(slider).not.toHaveAttribute('aria-describedby')

    const fullMonths = makeVol('month', [vb('2026-01', 90), vb('2026-02', 60), vb('2026-03', 45)])
    view.rerender(volEl(fullMonths, '2026-01-01', '2026-03-31', 'month', true))
    expect(screen.queryByText(/Matching workouts in/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/Only months with/i)).not.toBeInTheDocument()
    expect(slider).not.toHaveAttribute('aria-describedby')

    view.rerender(volEl(demo, '0001-01-01', '9999-12-31', 'week'))
    expect(screen.queryByText(/Workouts in/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/Only weeks with/i)).not.toBeInTheDocument()
    expect(slider).not.toHaveAttribute('aria-describedby')

    view.rerender(
      volEl({ ...demo, resource: { state: 'stale' } }, '2026-03-13', '2026-06-10', 'week'),
    )
    expect(screen.queryByText(/Workouts in/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/Only weeks with/i)).not.toBeInTheDocument()
    expect(slider).not.toHaveAttribute('aria-describedby')

    const unlogged = (bucket: string) =>
      vb(bucket, 0, { measured: { duration_minutes: 0, distance_meters: 1, energy_kj: 1 } })
    const noDuration = makeVol('week', [unlogged('2026-W23'), unlogged('2026-W24')])
    view.rerender(volEl(noDuration, '2026-03-13', '2026-06-10', 'week'))
    expect(screen.getByText('Workouts in 2 of 14 weeks')).toBeVisible()
    expect(screen.getByText('No duration recorded for these sessions.')).toBeVisible()
    expect(screen.queryByText(/Only weeks with/i)).not.toBeInTheDocument()
    expect(screen.queryByRole('slider')).not.toBeInTheDocument()
  })

  it('formats tiny Dashboard trend readings across cards, charts, and live status', async () => {
    const mock = (s: TrendPoint[], h: TrendPoint[], sl: TrendPoint[]) =>
      server.use(
        http.get('/api/dashboard/steps', () => HttpResponse.json(trendResponse('steps', s))),
        http.get('/api/dashboard/heart', () => HttpResponse.json(trendResponse('heart', h))),
        http.get('/api/dashboard/sleep', () => HttpResponse.json(trendResponse('sleep', sl))),
      )

    window.history.replaceState({}, '', '/?tab=workouts&start=2026-06-05&end=2026-06-05')
    mock(
      dailySeries('2026-06-05', [0.004]),
      weeklySeries(2026, 23, [0.3]),
      dailySeries('2026-06-05', [29 / 3600]),
    )
    const single = render(<DashboardView />)
    for (const [name, vis, spk] of [
      ['Daily Steps (5 Jun 2026)', '<0.01 steps', 'less than 0.01 steps'],
      ['Resting Heart Rate (5 Jun 2026)', '<1 bpm', 'less than 1 bpm'],
      ['Sleep Interval Coverage (5 Jun 2026)', '<1 min', 'less than 1 min'],
    ] as const) {
      const region = screen.getByRole('region', { name })
      expect(await within(region).findByText(vis)).toHaveAttribute('aria-hidden', 'true')
      expect(within(region).getByText(spk)).toHaveClass('sr-only')
    }
    single.unmount()

    window.history.replaceState({}, '', '/')
    mock(
      dailySeries('2026-06-09', [0, 1e-10]),
      weeklySeries(2026, 22, [0.5, 0.3]),
      dailySeries('2026-06-09', [30 / 3600, 29 / 3600]),
    )
    const user = userEvent.setup()
    render(<DashboardView />)
    expect((await findTrendPanel(/Daily Steps/, 'Steps')).slider).toHaveAttribute(
      'aria-valuetext',
      'Latest · 10 Jun 2026: less than 0.01 steps',
    )
    const heart = await findTrendPanel(/Resting Heart Rate/, 'Resting HR')
    expect(heart.slider).toHaveAttribute(
      'aria-valuetext',
      'Latest · Week beginning 1 Jun 2026: less than 1 bpm weekly average',
    )
    await user.click(heart.prev)
    expect(heart.status).toHaveTextContent('Week beginning 25 May 2026: 1 bpm weekly average')
    heart.slider.focus()
    await user.keyboard('{ArrowRight}')
    expect(heart.status).toHaveTextContent('')
    const sleep = await findTrendPanel(/Sleep Interval Coverage/, 'Sleep interval coverage')
    expect(sleep.slider).toHaveAttribute('aria-valuetext', 'Latest · 10 Jun 2026: less than 1 min')
  })
})
