import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { drawTrendCanvas, prepareTrend } from '@/charts/trend-canvas'
import { LazyTrendLine } from '@/charts/lazy-trend-line'
import { formatReadout, spokenReadoutValue } from '@/charts/trend-readout'
import {
  buildChatTrendPresentation,
  formatChatTrendValue,
  sanitizeTrendNarrative,
  sleepDailyRecordCoverage,
} from '@/lib/chat-trend'
import { TrendChart } from '@/templates/trend-chart'
import { STEP_COUNTING_NOTE } from '@/lib/step-method'
import type { TrendChartData, TrendPoint } from '@/types/templates'

type Pt = { x: number; y: number }
type Gran = TrendChartData['granularity']
const noop = () => {}

function setupCanvas(w = 640) {
  let subpaths: Pt[][] = []
  let cur: Pt[] = []
  let hasArc = false
  const observers = new Set<{ cb: ResizeObserverCallback; el: Element; obs: ResizeObserver }>()
  const mediaListeners = new Map<string, Set<EventListener>>()
  const base = document.createElement('div').getBoundingClientRect()
  const rect = (): DOMRect => ({
    ...base,
    y: env.top,
    top: env.top,
    right: w,
    bottom: env.top + 232,
    width: w,
    height: 232,
  })
  const entry = (target: Element): ResizeObserverEntry => ({
    target,
    contentRect: rect(),
    borderBoxSize: [],
    contentBoxSize: [],
    devicePixelContentBoxSize: [],
  })
  const env = {
    texts: [] as string[],
    textCalls: [] as {
      text: string
      x: number
      y: number
      align: CanvasTextAlign
      baseline: CanvasTextBaseline
      font: string
    }[],
    dataPaths: [] as Pt[][],
    dprScale: [1, 1] as [number, number],
    lastFont: '',
    drawCount: 0,
    nonFinite: 0,
    top: 0,
    ctx: () => ctx2d,
    observedTargets: () => [...observers].map((o) => o.el),
    mediaQueries: () => [...mediaListeners.entries()].filter(([, s]) => s.size > 0).map(([q]) => q),
    setDpr: (nextDpr: number, fireMedia = true) =>
      act(() => {
        const active = [...mediaListeners.values()].flatMap((set) => [...set])
        vi.stubGlobal('devicePixelRatio', nextDpr)
        if (fireMedia) active.forEach((fn) => fn(new Event('change')))
      }),
    resize: (nextW: number) =>
      act(() => {
        w = nextW
        for (const o of observers) {
          if (o.el.getAttribute('role') === 'slider') o.cb([entry(o.el)], o.obs)
        }
      }),
    setRootFontSize: (px: number | null) =>
      act(() => {
        document.documentElement.style.fontSize = px == null ? '' : `${px}px`
        for (const o of observers) {
          if (o.el.getAttribute('role') !== 'slider') o.cb([entry(o.el)], o.obs)
        }
      }),
  }
  const push = (x: number, y: number, fresh: boolean) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) env.nonFinite += 1
    if (fresh) subpaths.push((cur = [{ x, y }]))
    else cur.push({ x, y })
  }
  const isData = ([a, b, c]: Pt[]) => Boolean(c || (a && b && a.x !== b.x && a.y !== b.y))
  const fontScale = () => {
    const parsed = Number.parseFloat(ctx.font ?? '')
    return Number.isFinite(parsed) && parsed > 0 ? parsed / 12 : 1
  }
  const ctx: Partial<CanvasRenderingContext2D> = {
    font: '12px sans-serif',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    setTransform(a: number | DOMMatrix2DInit = 1, _b?: number, _c?: number, d: number = 1) {
      if (typeof a !== 'number') return
      env.drawCount += 1
      env.dprScale = [a, d]
      env.texts.length = env.textCalls.length = env.dataPaths.length = 0
    },
    beginPath: () => {
      subpaths = []
      hasArc = false
    },
    moveTo: (x, y) => push(x, y, true),
    lineTo: (x, y) => push(x, y, false),
    arc: () => {
      hasArc = true
    },
    fillText(t, x, y) {
      if (!Number.isFinite(x) || !Number.isFinite(y)) env.nonFinite += 1
      const label = String(t)
      const font = ctx.font ?? ''
      env.lastFont = font
      env.texts.push(label)
      env.textCalls.push({
        text: label,
        x,
        y,
        align: ctx.textAlign ?? 'left',
        baseline: ctx.textBaseline ?? 'alphabetic',
        font,
      })
    },
    measureText: (t) => {
      const scale = fontScale()
      const px = 12 * scale
      const baseline = ctx.textBaseline ?? 'alphabetic'
      const [ascentRatio, descentRatio] =
        baseline === 'middle' ? [0.5, 0.5] : baseline === 'top' ? [0, 1] : [0.8, 0.2]
      return {
        width: t.length * 7 * scale,
        actualBoundingBoxAscent: px * ascentRatio,
        actualBoundingBoxDescent: px * descentRatio,
      } as TextMetrics
    },
    stroke: () => {
      if (!hasArc) env.dataPaths.push(...subpaths.filter(isData).map((s) => [...s]))
    },
    clearRect: noop,
    fillRect: noop,
    fill: noop,
    save: noop,
    restore: noop,
    setLineDash: noop,
  }
  const ctx2d = ctx as CanvasRenderingContext2D
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((id: string) =>
    id === '2d' ? ctx2d : null,
  )
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(rect)
  vi.stubGlobal('matchMedia', (query: string) => {
    const listeners = mediaListeners.get(query) ?? new Set<EventListener>()
    mediaListeners.set(query, listeners)
    return {
      matches: true,
      media: query,
      addEventListener: (_type: string, fn: EventListener) => listeners.add(fn),
      removeEventListener: (_type: string, fn: EventListener) => listeners.delete(fn),
    } as unknown as MediaQueryList
  })
  vi.stubGlobal(
    'ResizeObserver',
    class implements ResizeObserver {
      constructor(private readonly cb: ResizeObserverCallback) {}
      observe(el: Element) {
        observers.add({ cb: this.cb, el, obs: this })
        this.cb([entry(el)], this)
      }
      unobserve = noop
      disconnect = () => {
        for (const o of observers) {
          if (o.obs === this) observers.delete(o)
        }
      }
    },
  )
  return env
}

const pts = (...rows: [string, number | null][]): TrendPoint[] =>
  rows.map(([bucket, value]) => ({ bucket, value }))
const daily = (start: string, n: number, val: (i: number) => number | null): TrendPoint[] =>
  Array.from({ length: n }, (_, i) => ({
    bucket: new Date(Date.parse(`${start}T00:00:00Z`) + i * 86_400_000).toISOString().slice(0, 10),
    value: val(i),
  }))
const chart = (
  series: TrendPoint[],
  unit = 'bpm',
  gran: Gran = 'week',
  title = 'Resting HR',
  extra: Partial<TrendChartData> = {},
): TrendChartData => ({
  title,
  metric_label: title,
  metric_unit: unit,
  granularity: gran,
  series,
  ...extra,
})
const scrub = (
  el: Element,
  type: string,
  clientX: number,
  opts?: {
    pointerType?: string
    movementX?: number
    clientY?: number
    buttons?: number
    pointerId?: number
    isPrimary?: boolean
  },
) => {
  const { clientY = 0, buttons = 0, ...rest } = opts ?? {}
  return fireEvent(
    el,
    Object.assign(new MouseEvent(type, { bubbles: true, clientX, clientY, buttons }), {
      pointerType: 'mouse',
      movementX: 0,
      movementY: 0,
      ...rest,
    }),
  )
}
const text = (el: Element) => el.getAttribute('aria-valuetext')

describe('TrendChart', () => {
  let env: ReturnType<typeof setupCanvas>
  beforeEach(() => {
    env = setupCanvas()
  })
  afterEach(() => {
    document.documentElement.style.fontSize = ''
    expect(env.nonFinite).toBe(0)
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('renders narrative, compact axis, full dates, and path via lazy boundary', async () => {
    const user = userEvent.setup()
    const wk = chart(pts(['2026-W23', 51], ['2026-W24', 48.5]))
    const { container } = render(<TrendChart data={wk} narrative="Steady HR this month." />)
    const slider = await screen.findByRole('slider', { name: /Resting HR/i })
    expect(container.querySelector('canvas')).toBeInTheDocument()
    expect(screen.getByText('Steady HR this month.')).toBeInTheDocument()
    expect(text(slider)).toBe('Week of 8 Jun 2026: 49 bpm')
    expect(slider).not.toHaveAttribute('aria-describedby')
    expect(screen.getByText('Week of 8 Jun 2026')).toBeVisible()
    expect(screen.getByText('49 bpm')).toBeVisible()
    expect(screen.getByRole('status')).toHaveTextContent('')
    await waitFor(() => expect(env.texts).toContain('Jun 1'))
    expect(env.drawCount).toBe(1)
    expect(env.dataPaths).toHaveLength(1)
    slider.focus()
    await user.keyboard('{ArrowLeft}')
    expect(text(slider)).toBe('Week of 1 Jun 2026: 51 bpm')
    expect(screen.getByText('Week of 1 Jun 2026')).toBeVisible()
    expect(screen.getByRole('status')).toHaveTextContent('')
  })

  it('shows empty states for empty and all-null series without coercing null to zero', () => {
    const view = render(<TrendChart data={chart([])} />)
    expect(screen.getByText('No trend data available. Try a wider date range.')).toBeInTheDocument()
    expect(view.container.querySelector('canvas')).not.toBeInTheDocument()
    expect(screen.queryByText(STEP_COUNTING_NOTE)).not.toBeInTheDocument()
    const sleep = chart(pts(['2026-06-01', null]), 'hours', 'day', 'Sleep')
    view.rerender(<TrendChart data={sleep} narrative="Includes awake and in-bed records." />)
    expect(screen.getByText(/Try a wider date range/)).toBeInTheDocument()
    expect(screen.getByText('Includes awake and in-bed records.')).toBeInTheDocument()
    expect(screen.queryByText(/0 min/)).not.toBeInTheDocument()
    expect(view.container.querySelector('canvas')).not.toBeInTheDocument()
  })

  it.each<[string, number, string, string, string, string, string?]>([
    ['2026-06-02', 0, 'hours', 'Sleep', '2 Jun 2026', '0 min', 'Sleep records'],
    ['2026-06-01', 0.75, 'hours', 'Sleep', '1 Jun 2026', '45 min', 'Sleep records'],
    ['2026-06-01', 1.2618, 'hours', 'Sleep', '1 Jun 2026', '1 h 16 min', 'Sleep records'],
    ['2026-06-05', 7.5, 'hours', 'Sleep', '5 Jun 2026', '7 h 30 min', 'Sleep records'],
    ['2026-06-08', 7, 'hours', 'Sleep', '8 Jun 2026', '7 h', 'Sleep records'],
    ['2026-06-09', 1, 'count', 'Steps', '9 Jun 2026', '1 step'],
    ['2026-06-10', 0, 'count', 'Steps', '10 Jun 2026', '0 steps'],
    ['2026-06-10', 14053, 'count', 'Steps', '10 Jun 2026', '14,053 steps'],
    ['2026-06-11', 44.61892, 'ms', 'HRV SDNN', '11 Jun 2026', '45 ms', 'HRV SDNN'],
    ['2026-06-12', 61.05181868268979, 'bpm', 'Resting HR', '12 Jun 2026', '61 bpm', 'Resting HR'],
  ])(
    'renders a single-day fact without chart controls (%s, %s %s)',
    (bucket, val, unit, title, date, expected, label) => {
      const { container } = render(
        <TrendChart data={chart(pts([bucket, val]), unit, 'day', title)} narrative="Note." />,
      )
      expect(screen.getByText(date)).toBeVisible()
      expect(screen.getByText(expected)).toBeVisible()
      if (label) expect(screen.getByText(label)).toBeVisible()
      expect(screen.getByText('Note.')).toBeVisible()
      expect(container.textContent).not.toContain(bucket)
      expect(container.querySelector('canvas')).not.toBeInTheDocument()
      expect(screen.queryByRole('slider')).not.toBeInTheDocument()
      expect(screen.queryByRole('button')).not.toBeInTheDocument()
      expect(env.drawCount).toBe(0)
      const notes = screen.queryAllByText(STEP_COUNTING_NOTE)
      expect(notes).toHaveLength(title === 'Steps' ? 1 : 0)
      if (notes[0]) {
        expect(
          Boolean(
            container.querySelector('dl')!.compareDocumentPosition(notes[0]) &
            Node.DOCUMENT_POSITION_FOLLOWING,
          ),
        ).toBe(true)
        expect(notes[0].closest('[role="status"], [role="alert"], [aria-live], button')).toBeNull()
      }
    },
  )

  it.each<[string, TrendChartData]>([
    ['Week of 8 Jun 2026: 51 bpm', chart(pts(['2026-W24', 51]), 'bpm', 'week')],
    [
      'Month starting 1 Jun 2026: 8,500 steps',
      chart(pts(['2026-06', 8500]), 'count', 'month', 'Steps'),
    ],
    ['2 Jun 2026: 52 bpm', chart(pts(['2026-06-01', null], ['2026-06-02', 52]), 'bpm', 'day')],
  ])('keeps chart rendering for %s', async (expected, data) => {
    const { container } = render(<TrendChart data={data} />)
    expect(text(await screen.findByRole('slider'))).toBe(expected)
    expect(container.querySelector('canvas')).toBeInTheDocument()
    const notes = screen.queryAllByText(STEP_COUNTING_NOTE)
    expect(notes).toHaveLength(data.metric_label === 'Steps' ? 1 : 0)
    if (notes[0]) {
      expect(
        Boolean(
          container.querySelector('figure')!.compareDocumentPosition(notes[0]) &
          Node.DOCUMENT_POSITION_FOLLOWING,
        ),
      ).toBe(true)
    }
  })

  it('defaults to last measured point and supports Arrow, Home, End, and scrub', async () => {
    const user = userEvent.setup()
    const s = pts(['2026-06-01', 54], ['2026-06-02', 52], ['2026-06-03', null])
    render(<TrendChart data={chart(s, 'bpm', 'day')} />)
    const slider = await screen.findByRole('slider', { name: /Resting HR/i })
    expect(text(slider)).toBe('2 Jun 2026: 52 bpm')
    slider.focus()
    await user.keyboard('{ArrowRight}')
    expect(text(slider)).toBe('3 Jun 2026: No reading')
    await user.keyboard('{Home}')
    expect(text(slider)).toBe('1 Jun 2026: 54 bpm')
    await user.keyboard('{End}')
    expect(text(slider)).toBe('3 Jun 2026: No reading')
    await user.keyboard('{ArrowLeft}')
    expect(text(slider)).toBe('2 Jun 2026: 52 bpm')
    scrub(slider, 'pointerdown', 40)
    expect(text(slider)).toBe('1 Jun 2026: 54 bpm')
    scrub(slider, 'pointermove', 330)
    expect(text(slider)).toBe('2 Jun 2026: 52 bpm')
    scrub(slider, 'pointermove', 620)
    expect(text(slider)).toBe('3 Jun 2026: No reading')
  })

  it('separates zero from missing and never bridges nulls, omitted weeks, or hourly', async () => {
    const user = userEvent.setup()
    const vals = [5.2, 6.4, null, 0, null, 3.4]
    const gapped = daily('2026-06-01', vals.length, (i) => vals[i] ?? null)
    const view = render(<TrendChart data={chart(gapped, 'km', 'day', 'Distance')} />)
    const slider = await screen.findByRole('slider', { name: /Distance/i })
    expect(text(slider)).toBe('6 Jun 2026: 3.4 km')
    slider.focus()
    await user.keyboard('{ArrowLeft}')
    expect(text(slider)).toBe('5 Jun 2026: No reading')
    await user.keyboard('{ArrowLeft}')
    expect(text(slider)).toBe('4 Jun 2026: 0 km')
    await waitFor(() => expect(env.dataPaths).toHaveLength(1))
    expect(env.dataPaths[0]).toHaveLength(2)

    const omit = chart(pts(['2026-W22', 50], ['2026-W24', 60]))
    const hr = chart(pts(['2026-06-01T09:00', 72], ['2026-06-01T10:00', 78]), 'bpm', 'day', 'Hr')
    for (const [data, expText, expAxis] of [
      [omit, 'Week of 8 Jun 2026: 60 bpm', 'May 25'],
      [hr, '2026-06-01T10:00: 78 bpm', '2026-06-01T09:00'],
    ] as const) {
      view.rerender(<TrendChart data={data} />)
      expect(text(await screen.findByRole('slider'))).toBe(expText)
      await waitFor(() => expect(env.texts).toContain(expAxis))
      expect(env.dataPaths).toHaveLength(0)
    }
  })

  it.each<[string, number, string, string, string?]>([
    ['hours', 1.26, '76 min', '76', '1.5'],
    ['hours', 7.5, '450 min', '450', '8'],
    ['km', 10.466, '10.5 km', '10.466'],
    ['kg', 72.46, '72.5 kg', '72.46'],
    ['minutes', 45.678, '46 min', '45.678'],
    ['minutes', 90, '90 min', '1 h 30 min'],
  ])('formats %s readout and y-axis cleanly', async (unit, val, exp, forbid, axisExpect) => {
    const series = pts(['2026-05-31', null], ['2026-06-01', val])
    render(<TrendChart data={chart(series, unit, 'day', `Metric ${unit}`)} />)
    expect(text(await screen.findByRole('slider'))).toBe(`1 Jun 2026: ${exp}`)
    expect(screen.getByRole('heading', { name: `Metric ${unit}` })).toBeVisible()
    await waitFor(() => expect(env.texts.length).toBeGreaterThan(0))
    if (axisExpect) {
      expect(screen.getByText(unit)).toBeInTheDocument()
      expect(env.texts).toContain(axisExpect)
    }
    expect(env.texts.some((t) => t.includes(forbid))).toBe(false)
  })

  const multiYear: TrendPoint[] = Array.from({ length: 36 }, (_, i) => ({
    bucket: `${2023 + Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, '0')}`,
    value: 6000 + (i % 7) * 500,
  }))
  it.each<[Gran, TrendPoint[], string?, (string | RegExp)[]?]>([
    ['day', pts(['2026-12-30', 60], ['2027-01-01', 59]), '1 Jan 2027', ["Dec 30 '26", "Jan 1 '27"]],
    [
      'week',
      pts(['2026-W52', 60], ['2027-W01', 57]),
      'Week of 4 Jan 2027',
      ["Dec 21 '26", "Jan 4 '27"],
    ],
    [
      'month',
      pts(['2026-11', 62], ['2027-01', 58]),
      'Month starting 1 Jan 2027',
      ["Nov '26", "Jan '27"],
    ],
    ['day', daily('2026-06-01', 10, (i) => (i % 3 === 0 ? 50 + i : null))],
    ['day', daily('2026-07-01', 31, (i) => 7000 + i * 80)],
    ['day', daily('2024-01-01', 366, (i) => 6000 + (i % 15) * 100)],
    ['month', multiYear, 'Month starting 1 Dec 2025', [/'2[345]/]],
  ])('formats %s range (#%#) axis and bounds ticks', async (gran, series, full, axis) => {
    render(<TrendChart data={chart(series, 'count', gran)} />)
    const slider = await screen.findByRole('slider')
    const val = text(slider)
    expect(val).not.toMatch(/Invalid Date|NaN/)
    if (full) {
      expect(val).toContain(full)
      expect(screen.getByText(full)).toBeVisible()
    }
    await waitFor(() => expect(env.texts.length).toBeGreaterThan(0))
    expect(env.texts.length).toBeLessThanOrEqual(12)
    axis?.forEach((m) =>
      expect(env.texts.some((t) => (typeof m === 'string' ? t === m : m.test(t)))).toBe(true),
    )
  })

  it('handles narrow DPR resize, long title, and default reset on remount', async () => {
    vi.stubGlobal('devicePixelRatio', 2)
    const longTitle = 'Daily Active Walking and Running Distance Across Multiple Watch Sources'
    const user = userEvent.setup()
    const s14 = daily('2026-06-01', 14, (i) => 4 + i * 0.5)
    const first = render(<TrendChart data={chart(s14, 'km', 'day', longTitle)} />)
    const slider = await screen.findByRole('slider', { name: new RegExp(longTitle, 'i') })
    expect(screen.getByText(longTitle)).toBeVisible()
    env.resize(260)
    const canvas = first.container.querySelector('canvas')
    await waitFor(() => expect([canvas?.width, canvas?.height]).toEqual([520, 400]))
    expect(env.dprScale).toEqual([2, 2])
    expect(env.texts.length).toBeLessThanOrEqual(12)
    slider.focus()
    await user.keyboard('{ArrowLeft}')
    expect(text(slider)).toContain('13 Jun 2026')
    first.unmount()

    const s2 = pts(['2026-07-01', 8400], ['2026-07-02', 9100])
    render(<TrendChart data={chart(s2, 'count', 'day', 'Steps')} />)
    expect(text(await screen.findByRole('slider'))).toBe('2 Jul 2026: 9,100 steps')
  })

  it('updates backing pixels on DPR-only changes via matchMedia and fresh draw reads', async () => {
    vi.stubGlobal('devicePixelRatio', 1.5)
    const user = userEvent.setup()
    const series = pts(['2026-06-01', 54], ['2026-06-02', 52], ['2026-06-03', 50])
    const view = render(<TrendChart data={chart(series, 'bpm', 'day')} />)
    const slider = await screen.findByRole('slider', { name: /Resting HR/i })
    const canvas = view.container.querySelector('canvas')!
    await waitFor(() => expect([canvas.width, canvas.height]).toEqual([960, 348]))
    expect(env.dprScale).toEqual([1.5, 1.5])
    expect(env.mediaQueries()).toEqual(['(resolution: 1.5dppx)'])

    env.setDpr(2.5, true)
    await waitFor(() => expect([canvas.width, canvas.height]).toEqual([1600, 580]))
    expect(env.dprScale).toEqual([2.5, 2.5])
    expect(env.mediaQueries()).toEqual(['(resolution: 2.5dppx)'])

    // Even if DPR changes silently without a browser event, the next draw reads current DPR.
    env.setDpr(3, false)
    slider.focus()
    await user.keyboard('{ArrowLeft}')
    await waitFor(() => expect([canvas.width, canvas.height]).toEqual([1920, 696]))
    expect(env.dprScale).toEqual([3, 3])

    view.unmount()
    expect(env.mediaQueries()).toEqual([])
  })

  it('keeps narrow year endpoints full at 180px and avoids clipped duplicate hourly labels at 238px', async () => {
    env = setupCanvas(180)
    const yearSpan = daily('2025-12-27', 10, (i) => 55 + i)
    const view = render(<TrendChart data={chart(yearSpan, 'bpm', 'day', 'Resting HR')} />)
    await screen.findByRole('slider', { name: /Resting HR/i })
    await waitFor(() => expect(env.texts).toContain("Dec 27 '25"))
    expect(env.texts).toContain("Jan 5 '26")
    expect(env.texts.some((t) => t.includes('…'))).toBe(false)
    const start = env.textCalls.find((c) => c.text === "Dec 27 '25")!
    const end = env.textCalls.find((c) => c.text === "Jan 5 '26")!
    expect(start.x).toBeGreaterThanOrEqual(4)
    expect(start.x + start.text.length * 7 + 12).toBeLessThanOrEqual(end.x - end.text.length * 7)

    env.resize(238)
    const hourly = pts(['2026-06-01T09:00', 72], ['2026-06-01T10:00', 78])
    view.rerender(<TrendChart data={chart(hourly, 'bpm', 'day', 'Hourly HR')} />)
    const slider = await screen.findByRole('slider', { name: /Hourly HR/i })
    await waitFor(() => expect(env.texts).toContain('2026-06-01T09:00'))
    expect(env.texts.filter((t) => t.startsWith('2026-06-01T'))).toEqual(['2026-06-01T09:00'])
    expect(env.texts.some((t) => t.includes('…'))).toBe(false)
    expect(env.dataPaths).toHaveLength(0)
    expect(text(slider)).toBe('2026-06-01T10:00: 78 bpm')
    expect(slider).not.toHaveAttribute('aria-describedby')
    expect(screen.getByText('2026-06-01T10:00')).toBeVisible()
    expect(screen.getByText('78 bpm')).toBeVisible()
  })

  it('steps across gaps and zero with keyboard edges, focus retention, and single-point bounds', async () => {
    const user = userEvent.setup()
    const series = pts(
      ['2026-06-01', 5.2],
      ['2026-06-02', null],
      ['2026-06-03', 0],
      ['2026-06-04', null],
    )
    const view = render(<TrendChart data={chart(series, 'km', 'day', 'Distance')} />)
    const slider = await screen.findByRole('slider', { name: /Distance/i })
    const prev = screen.getByRole('button', { name: 'Previous period' })
    const next = screen.getByRole('button', { name: 'Next period' })
    expect(text(slider)).toBe('3 Jun 2026: 0 km')

    next.focus()
    await user.keyboard(' ')
    expect(text(slider)).toBe('4 Jun 2026: No reading')
    expect(next).toHaveAttribute('aria-disabled', 'true')
    expect(next).toHaveAttribute('tabindex', '-1')
    expect(next).toHaveFocus()
    await user.keyboard('{Enter}')
    await user.click(next)
    expect(text(slider)).toBe('4 Jun 2026: No reading')

    await user.click(prev)
    expect(text(slider)).toBe('3 Jun 2026: 0 km')
    expect(next).toHaveAttribute('aria-disabled', 'false')

    prev.focus()
    await user.keyboard('{Enter}')
    expect(text(slider)).toBe('2 Jun 2026: No reading')
    await user.keyboard('{Enter}')
    expect(text(slider)).toBe('1 Jun 2026: 5.2 km')
    expect(prev).toHaveAttribute('aria-disabled', 'true')
    expect(prev).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(text(slider)).toBe('1 Jun 2026: 5.2 km')

    const one = pts(['2026-06-10', 14053])
    view.rerender(
      <LazyTrendLine series={one} metricLabel="Steps" metricUnit="count" title="Steps" />,
    )
    const singleSlider = await screen.findByRole('slider', { name: /Steps/i })
    const singlePrev = screen.getByRole('button', { name: 'Previous period' })
    const singleNext = screen.getByRole('button', { name: 'Next period' })
    expect(singlePrev).toHaveAttribute('aria-disabled', 'true')
    expect(singleNext).toHaveAttribute('aria-disabled', 'true')
    await user.click(singlePrev)
    await user.click(singleNext)
    expect(text(singleSlider)).toBe('10 Jun 2026: 14,053 steps')
    expect(screen.getByRole('status')).toHaveTextContent('')
  })

  it('announces button steps only and guards one motionless scroll pointermove after keyboard step', async () => {
    const user = userEvent.setup()
    const series = pts(['2026-06-01', 54], ['2026-06-02', 52], ['2026-06-03', 50])
    const view = render(<TrendChart data={chart(series, 'bpm', 'day', 'Resting HR')} />)
    const slider = await screen.findByRole('slider', { name: /Resting HR/i })
    const prev = screen.getByRole('button', { name: 'Previous period' })
    const next = screen.getByRole('button', { name: 'Next period' })
    const status = screen.getByRole('status')

    expect(view.container.querySelectorAll('[aria-live]')).toHaveLength(1)
    expect(status).toHaveAttribute('aria-live', 'polite')
    expect(screen.getByText('3 Jun 2026').closest('[aria-live]')).toBeNull()

    // Scrub and slider keys stay silent.
    scrub(slider, 'pointerdown', 40)
    scrub(slider, 'pointermove', 330)
    slider.focus()
    await user.keyboard('{ArrowRight}')
    expect(text(slider)).toBe('3 Jun 2026: 50 bpm')
    expect(status).toHaveTextContent('')

    // Stationary plot: WebKit zero-delta first mouse move still scrubs immediately.
    prev.focus()
    await user.keyboard('{Enter}')
    expect(text(slider)).toBe('2 Jun 2026: 52 bpm')
    expect(status).toHaveTextContent('2 Jun 2026: 52 bpm')
    scrub(slider, 'pointermove', 40)
    expect(text(slider)).toBe('1 Jun 2026: 54 bpm')
    expect(status).toHaveTextContent('')

    // Scroll-shifted plot: preserve initial top across repeated keys and ignore one motionless move.
    next.focus()
    await user.keyboard('{Enter}')
    env.top = -132
    await user.keyboard('{Enter}')
    expect(text(slider)).toBe('3 Jun 2026: 50 bpm')
    expect(status).toHaveTextContent('3 Jun 2026: 50 bpm')
    scrub(slider, 'pointermove', 40)
    expect(text(slider)).toBe('3 Jun 2026: 50 bpm')
    expect(status).toHaveTextContent('3 Jun 2026: 50 bpm')
    scrub(slider, 'pointermove', 40)
    expect(text(slider)).toBe('1 Jun 2026: 54 bpm')
    expect(status).toHaveTextContent('')

    // Deliberate motion, pointerdown, touch, slider keys, and clicked steps are never suppressed.
    next.focus()
    await user.keyboard('{Enter}')
    env.top -= 132
    scrub(slider, 'pointermove', 620, { movementX: 6 })
    expect(text(slider)).toBe('3 Jun 2026: 50 bpm')

    prev.focus()
    await user.keyboard('{Enter}')
    env.top -= 132
    scrub(slider, 'pointerdown', 40)
    expect(text(slider)).toBe('1 Jun 2026: 54 bpm')

    next.focus()
    await user.keyboard('{Enter}')
    env.top -= 132
    scrub(slider, 'pointerdown', 620, { clientY: env.top + 80, pointerType: 'touch', pointerId: 1 })
    scrub(slider, 'pointerup', 620, { clientY: env.top + 80, pointerType: 'touch', pointerId: 1 })
    expect(text(slider)).toBe('3 Jun 2026: 50 bpm')

    prev.focus()
    await user.keyboard('{Enter}')
    slider.focus()
    await user.keyboard('{ArrowRight}')
    env.top -= 132
    scrub(slider, 'pointermove', 40)
    expect(text(slider)).toBe('1 Jun 2026: 54 bpm')

    next.focus()
    await user.keyboard('{Enter}')
    await user.click(next)
    expect(status).toHaveTextContent('3 Jun 2026: 50 bpm')
    env.top -= 132
    scrub(slider, 'pointermove', 40)
    expect(text(slider)).toBe('1 Jun 2026: 54 bpm')
    expect(status).toHaveTextContent('')

    // Replacing series clears any prior button announcement.
    await user.click(next)
    expect(status).toHaveTextContent('2 Jun 2026: 52 bpm')
    view.rerender(
      <TrendChart
        data={chart(pts(['2026-07-01', 8400], ['2026-07-02', 9100]), 'count', 'day', 'Steps')}
      />,
    )
    expect(text(await screen.findByRole('slider', { name: /Steps/i }))).toBe(
      '2 Jul 2026: 9,100 steps',
    )
    expect(screen.getByRole('status')).toHaveTextContent('')
  })

  it('ignores stationary scroll-induced hover across charts while preserving genuine WebKit motion', async () => {
    const user = userEvent.setup()
    const hr = pts(['2026-06-01', 54], ['2026-06-02', 52], ['2026-06-03', 50])
    const steps = pts(['2026-06-01', 6000], ['2026-06-02', 7000], ['2026-06-03', 8000])
    render(
      <>
        <TrendChart data={chart(hr, 'bpm', 'day', 'Resting HR')} />
        <TrendChart data={chart(steps, 'count', 'day', 'Daily Steps', { metric_label: 'Steps' })} />
      </>,
    )
    const hrSlider = await screen.findByRole('slider', { name: /Resting HR/i })
    const stepsSlider = await screen.findByRole('slider', { name: /Daily Steps/i })
    expect(text(hrSlider)).toBe('3 Jun 2026: 50 bpm')
    expect(text(stepsSlider)).toBe('3 Jun 2026: 8,000 steps')

    // First WebKit hover (movementX/Y=0) with no prior cursor still scrubs after scroll.
    fireEvent.scroll(window)
    scrub(hrSlider, 'pointermove', 40, { clientY: 120 })
    expect(text(hrSlider)).toBe('1 Jun 2026: 54 bpm')

    // Fractional tap/click on first chart + scroll: truncated stationary hover on fresh second chart is ignored.
    scrub(hrSlider, 'pointerdown', 40.7, { clientY: 180.6, pointerType: 'touch' })
    scrub(hrSlider, 'pointerup', 40.7, { clientY: 180.6, pointerType: 'touch' })
    fireEvent.scroll(window)
    scrub(stepsSlider, 'pointermove', 40, { clientY: 180 })
    expect(text(stepsSlider)).toBe('3 Jun 2026: 8,000 steps')

    // Pinned second chart stays pinned when scrolling under a stationary mouse parked on first chart.
    await user.click(screen.getAllByRole('button', { name: 'Previous period' })[1]!)
    expect(text(stepsSlider)).toBe('2 Jun 2026: 7,000 steps')
    scrub(hrSlider, 'pointermove', 40, { clientY: 180 })
    fireEvent.scroll(window)
    scrub(stepsSlider, 'pointermove', 40, { clientY: 180 })
    expect(text(stepsSlider)).toBe('2 Jun 2026: 7,000 steps')

    // Subsequent genuine WebKit-style motion (movementX/Y=0, slow 1px client change) scrubs immediately.
    scrub(stepsSlider, 'pointermove', 41, { clientY: 180 })
    expect(text(stepsSlider)).toBe('1 Jun 2026: 6,000 steps')
    scrub(stepsSlider, 'pointermove', 620, { clientY: 180 })
    expect(text(stepsSlider)).toBe('3 Jun 2026: 8,000 steps')
  })

  it('keeps pointerdown, touch, and dragged moves active after scroll and cleans up listeners', async () => {
    const addSpy = vi.spyOn(window, 'addEventListener')
    const removeSpy = vi.spyOn(window, 'removeEventListener')
    const series = pts(['2026-06-01', 54], ['2026-06-02', 52], ['2026-06-03', 50])
    const view = render(<TrendChart data={chart(series, 'bpm', 'day', 'Resting HR')} />)
    const slider = await screen.findByRole('slider', { name: /Resting HR/i })

    scrub(document.body, 'pointermove', 40, { clientY: 180 })
    fireEvent.scroll(window)
    scrub(slider, 'pointerdown', 40, { clientY: 180 })
    expect(text(slider)).toBe('1 Jun 2026: 54 bpm')

    scrub(slider, 'pointerdown', 620, { clientY: 180 })
    expect(text(slider)).toBe('3 Jun 2026: 50 bpm')
    scrub(document.body, 'pointermove', 40, { clientY: 180 })
    fireEvent.scroll(window)
    scrub(slider, 'pointerdown', 40, { clientY: 180, pointerType: 'touch', pointerId: 1 })
    scrub(slider, 'pointerup', 40, { clientY: 180, pointerType: 'touch', pointerId: 1 })
    expect(text(slider)).toBe('1 Jun 2026: 54 bpm')

    scrub(slider, 'pointerdown', 620, { clientY: 180 })
    scrub(document.body, 'pointermove', 40, { clientY: 180 })
    fireEvent.scroll(window)
    scrub(slider, 'pointermove', 40, { clientY: 180, buttons: 1 })
    expect(text(slider)).toBe('1 Jun 2026: 54 bpm')

    view.unmount()
    for (const type of ['pointermove', 'pointerdown', 'pointerup', 'wheel', 'scroll']) {
      const added = addSpy.mock.calls.filter(([t]) => t === type).length
      const removed = removeSpy.mock.calls.filter(([t]) => t === type).length
      expect(added).toBeGreaterThanOrEqual(1)
      expect(removed).toBe(added)
    }
  })

  it('preserves dashboard left-aligned selected readings when scrolling under a stationary pointer', async () => {
    const user = userEvent.setup()
    const series = pts(['2026-06-01', 6000], ['2026-06-02', 7000], ['2026-06-03', 8000])
    render(
      <LazyTrendLine
        series={series}
        metricLabel="Steps"
        metricUnit="count"
        title="Steps"
        dashboardMetric="steps"
      />,
    )
    const slider = await screen.findByRole('slider', { name: 'Steps' })
    expect(text(slider)).toBe('Latest · 3 Jun 2026: 8,000 steps')
    expect(screen.getByText('Latest')).toBeVisible()

    await user.click(screen.getByRole('button', { name: 'Previous period' }))
    expect(text(slider)).toBe('2 Jun 2026: 7,000 steps')
    expect(screen.getByText('Selected')).toBeVisible()

    scrub(document.body, 'pointermove', 40, { clientY: 180 })
    fireEvent.scroll(window)
    scrub(slider, 'pointermove', 40, { clientY: 180 })
    expect(text(slider)).toBe('2 Jun 2026: 7,000 steps')

    scrub(slider, 'pointermove', 41, { clientY: 180 })
    expect(text(slider)).toBe('1 Jun 2026: 6,000 steps')
  })

  it('ignores touch scroll, diagonal, mixed, cancel, lost capture, second contact, and orphan moves', async () => {
    const touch = (
      el: Element,
      type: string,
      x: number,
      y: number,
      pointerId: number,
      isPrimary?: boolean,
    ) =>
      scrub(el, type, x, {
        clientY: y,
        pointerType: 'touch',
        pointerId,
        ...(isPrimary === undefined ? {} : { isPrimary }),
      })
    const chatSeries = pts(
      ['2026-06-01', 5.2],
      ['2026-06-02', null],
      ['2026-06-03', 0],
      ['2026-06-04', 6.4],
    )
    const dashSeries = pts(
      ['2026-06-01', 6000],
      ['2026-06-02', null],
      ['2026-06-03', 0],
      ['2026-06-04', 8000],
    )
    render(
      <>
        <TrendChart data={chart(chatSeries, 'km', 'day', 'Distance')} />
        <LazyTrendLine
          series={dashSeries}
          metricLabel="Steps"
          metricUnit="count"
          title="Steps"
          dashboardMetric="steps"
        />
      </>,
    )
    const slider = await screen.findByRole('slider', { name: /Distance/i })
    const dashSlider = await screen.findByRole('slider', { name: 'Steps' })
    const canvas = slider.querySelector('canvas')!

    // Vertical drag out and back, diagonal/mixed drag, and out-of-bounds release do not select.
    touch(slider, 'pointerdown', 40, 100, 1)
    expect(text(slider)).toBe('4 Jun 2026: 6.4 km')
    touch(slider, 'pointermove', 40, 108, 1)
    touch(slider, 'pointermove', 40, 100, 1)
    touch(slider, 'pointerup', 40, 100, 1)

    touch(slider, 'pointerdown', 230, 100, 2)
    touch(slider, 'pointermove', 239, 108, 2)
    touch(slider, 'pointermove', 40, 108, 2)
    touch(slider, 'pointermove', 230, 100, 2)
    touch(slider, 'pointerup', 230, 100, 2)

    touch(slider, 'pointerdown', 40, 100, 3)
    touch(slider, 'pointerup', 40, 260, 3)
    touch(slider, 'pointerdown', 40, 2, 4)
    touch(slider, 'pointerup', 40, -1, 4)

    // Leaving the plot vertically before horizontal lock rejects even after returning horizontally.
    touch(slider, 'pointerdown', 40, 2, 11)
    touch(slider, 'pointermove', 40, -1, 11)
    touch(slider, 'pointermove', 230, 10, 11)
    touch(slider, 'pointerup', 230, 10, 11)

    // Scroll, cancel, lost capture, second contact (on or outside plot), and orphan moves stay rejected.
    touch(slider, 'pointerdown', 430, 100, 5)
    fireEvent.scroll(window)
    touch(slider, 'pointerup', 430, 100, 5)

    touch(slider, 'pointerdown', 40, 100, 6)
    touch(slider, 'pointercancel', 40, 100, 6)
    touch(slider, 'pointerup', 40, 100, 6)

    touch(canvas, 'pointerdown', 40, 100, 7)
    touch(canvas, 'lostpointercapture', 40, 100, 7)
    touch(canvas, 'pointerup', 40, 100, 7)

    touch(slider, 'pointerdown', 40, 100, 8, true)
    touch(slider, 'pointerdown', 230, 100, 9, false)
    touch(slider, 'pointerup', 230, 100, 9, false)
    touch(slider, 'pointermove', 140, 100, 8, true)
    touch(slider, 'pointerup', 40, 100, 8, true)

    touch(slider, 'pointerdown', 40, 100, 12, true)
    touch(document.body, 'pointerdown', 230, 100, 13, false)
    touch(slider, 'pointermove', 140, 100, 12, true)
    touch(slider, 'pointerup', 140, 100, 12, true)

    touch(slider, 'pointerdown', 40, 100, 14, true)
    touch(dashSlider, 'pointerdown', 230, 100, 15, false)
    touch(slider, 'pointerup', 40, 100, 14, true)

    touch(slider, 'pointermove', 40, 100, 99)
    expect(text(slider)).toBe('4 Jun 2026: 6.4 km')

    // Dashboard trend preserves Latest badge and readout during vertical touch scroll.
    touch(dashSlider, 'pointerdown', 40, 100, 10)
    touch(dashSlider, 'pointermove', 40, 112, 10)
    touch(dashSlider, 'pointercancel', 40, 112, 10)
    expect(text(dashSlider)).toBe('Latest · 4 Jun 2026: 8,000 steps')
    expect(screen.getByText('Latest')).toBeVisible()
  })

  it('commits touch taps and horizontal scrubs across gap and zero while preserving non-touch', async () => {
    const touch = (el: Element, type: string, x: number, y: number, pointerId: number) =>
      scrub(el, type, x, { clientY: y, pointerType: 'touch', pointerId })
    const series = pts(
      ['2026-06-01', 5.2],
      ['2026-06-02', null],
      ['2026-06-03', 0],
      ['2026-06-04', 6.4],
    )
    render(<TrendChart data={chart(series, 'km', 'day', 'Distance')} />)
    const slider = await screen.findByRole('slider', { name: /Distance/i })
    const status = screen.getByRole('status')

    // In-bounds taps defer until release and stay silent across genuine zero and missing values.
    touch(slider, 'pointerdown', 430, 100, 1)
    touch(slider, 'pointermove', 433, 102, 1)
    expect(text(slider)).toBe('4 Jun 2026: 6.4 km')
    touch(slider, 'pointerup', 433, 102, 1)
    expect(text(slider)).toBe('3 Jun 2026: 0 km')
    expect(status).toHaveTextContent('')

    touch(slider, 'pointerdown', 230, 100, 2)
    touch(slider, 'pointerup', 230, 100, 2)
    expect(text(slider)).toBe('2 Jun 2026: No reading')

    // Horizontal scrub crosses zero and gap, returns to origin, commits on up, retains on cancel.
    touch(slider, 'pointerdown', 40, 100, 3)
    expect(text(slider)).toBe('2 Jun 2026: No reading')
    touch(slider, 'pointermove', 56, 102, 3)
    expect(text(slider)).toBe('1 Jun 2026: 5.2 km')
    touch(slider, 'pointermove', 430, 102, 3)
    expect(text(slider)).toBe('3 Jun 2026: 0 km')
    touch(slider, 'pointermove', 230, 120, 3)
    expect(text(slider)).toBe('2 Jun 2026: No reading')
    touch(slider, 'pointermove', 40, 100, 3)
    expect(text(slider)).toBe('1 Jun 2026: 5.2 km')
    touch(slider, 'pointerup', 620, 100, 3)
    expect(text(slider)).toBe('4 Jun 2026: 6.4 km')

    touch(slider, 'pointerdown', 40, 100, 4)
    touch(slider, 'pointermove', 430, 100, 4)
    expect(text(slider)).toBe('3 Jun 2026: 0 km')
    touch(slider, 'pointercancel', 40, 100, 4)
    expect(text(slider)).toBe('3 Jun 2026: 0 km')

    // Active scrub continues past the plot edge and across resize, and freezes on outside second touch.
    touch(slider, 'pointerdown', 430, 100, 6)
    touch(slider, 'pointermove', 400, 100, 6)
    touch(slider, 'pointermove', 40, -10, 6)
    expect(text(slider)).toBe('1 Jun 2026: 5.2 km')
    env.resize(320)
    touch(slider, 'pointermove', 300, 100, 6)
    expect(text(slider)).toBe('4 Jun 2026: 6.4 km')
    scrub(document.body, 'pointerdown', 200, {
      clientY: 100,
      pointerType: 'touch',
      pointerId: 7,
      isPrimary: false,
    })
    touch(slider, 'pointermove', 40, 100, 6)
    touch(slider, 'pointerup', 40, 100, 6)
    expect(text(slider)).toBe('4 Jun 2026: 6.4 km')
    env.resize(640)

    // Pen, unspecified pointerType, and mouse stay immediately responsive.
    scrub(slider, 'pointerdown', 40, { clientY: 100, pointerType: 'pen', pointerId: 5 })
    expect(text(slider)).toBe('1 Jun 2026: 5.2 km')
    scrub(slider, 'pointermove', 620, { clientY: 100, pointerType: 'pen', pointerId: 5 })
    expect(text(slider)).toBe('4 Jun 2026: 6.4 km')
    fireEvent(slider, new MouseEvent('pointerdown', { bubbles: true, clientX: 230, clientY: 100 }))
    expect(text(slider)).toBe('2 Jun 2026: No reading')
    scrub(slider, 'pointermove', 430, { clientY: 100, pointerType: 'mouse' })
    expect(text(slider)).toBe('3 Jun 2026: 0 km')
  })

  it('keeps pending touch on stable rerender and clears it on series, plot, or size change', async () => {
    const touch = (el: Element, type: string, x: number, y: number, pointerId: number) =>
      scrub(el, type, x, { clientY: y, pointerType: 'touch', pointerId })
    const series1 = pts(
      ['2026-06-01', 5.2],
      ['2026-06-02', null],
      ['2026-06-03', 0],
      ['2026-06-04', 6.4],
    )
    const data1 = chart(series1, 'km', 'day', 'Distance')
    const view = render(<TrendChart data={data1} />)
    const slider = await screen.findByRole('slider', { name: /Distance/i })

    touch(slider, 'pointerdown', 40, 100, 1)
    view.rerender(<TrendChart data={data1} narrative="Steady distance." />)
    touch(slider, 'pointerup', 40, 100, 1)
    expect(text(slider)).toBe('1 Jun 2026: 5.2 km')

    touch(slider, 'pointerdown', 430, 100, 5)
    env.top += 0.5
    touch(slider, 'pointerup', 430, 100, 5)
    expect(text(slider)).toBe('3 Jun 2026: 0 km')

    touch(slider, 'pointerdown', 40, 100, 6)
    env.top += 1
    touch(slider, 'pointerup', 40, 100, 6)
    expect(text(slider)).toBe('3 Jun 2026: 0 km')
    env.top = 0

    touch(slider, 'pointerdown', 430, 100, 2)
    const series2 = pts(['2026-07-01', 3.1], ['2026-07-02', 4.5], ['2026-07-03', 0])
    view.rerender(<TrendChart data={chart(series2, 'km', 'day', 'Distance')} />)
    const nextSlider = await screen.findByRole('slider', { name: /Distance/i })
    touch(nextSlider, 'pointermove', 40, 100, 2)
    touch(nextSlider, 'pointerup', 40, 100, 2)
    expect(text(nextSlider)).toBe('3 Jul 2026: 0 km')
    view.unmount()

    const lazyView = render(
      <LazyTrendLine series={series2} metricLabel="Distance" metricUnit="km" title="Distance" />,
    )
    const lazySlider = await screen.findByRole('slider', { name: /Distance/i })
    touch(lazySlider, 'pointerdown', 40, 100, 3)
    lazyView.rerender(
      <LazyTrendLine series={[]} metricLabel="Distance" metricUnit="km" title="Distance" />,
    )
    lazyView.rerender(
      <LazyTrendLine series={series2} metricLabel="Distance" metricUnit="km" title="Distance" />,
    )
    const remounted = await screen.findByRole('slider', { name: /Distance/i })
    touch(remounted, 'pointerup', 40, 100, 3)
    expect(text(remounted)).toBe('3 Jul 2026: 0 km')

    touch(remounted, 'pointerdown', 40, 100, 4)
    env.resize(320)
    touch(remounted, 'pointerup', 40, 100, 4)
    expect(text(remounted)).toBe('3 Jul 2026: 0 km')
  })

  it('preserves full visible and accessible dates across narrow widths', async () => {
    env = setupCanvas(180)
    const user = userEvent.setup()
    const hasDate = (full: string) =>
      expect(
        screen.getByText((_, el) => el?.tagName === 'DIV' && el.textContent === full),
      ).toBeVisible()

    const daySteps = chart(pts(['2026-06-09', 0], ['2026-06-10', 150428]), 'count', 'day', 'Steps')
    const view = render(<TrendChart data={daySteps} />)
    const slider = await screen.findByRole('slider', { name: /Steps/i })
    hasDate('10 Jun 2026')
    expect(screen.getByText('150,428 steps')).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Previous period' }))
    expect(text(slider)).toBe('9 Jun 2026: 0 steps')
    hasDate('9 Jun 2026')

    view.rerender(
      <TrendChart data={chart(pts(['2025-W52', 55], ['2026-W01', 51]), 'bpm', 'week')} />,
    )
    const weekSlider = await screen.findByRole('slider', { name: /Resting HR/i })
    hasDate('Week of 29 Dec 2025')
    expect(text(weekSlider)).toBe('Week of 29 Dec 2025: 51 bpm')
    env.resize(220)
    hasDate('Week of 29 Dec 2025')

    view.rerender(
      <TrendChart data={chart(pts(['2025-11', 62], ['2025-12', 58]), 'bpm', 'month')} />,
    )
    const monthSlider = await screen.findByRole('slider', { name: /Resting HR/i })
    hasDate('Month starting 1 Dec 2025')
    expect(text(monthSlider)).toBe('Month starting 1 Dec 2025: 58 bpm')
    env.resize(320)
    hasDate('Month starting 1 Dec 2025')
  })

  it('falls back to the data table on null canvas context and recovers on retry', async () => {
    const user = userEvent.setup()
    const onCaughtError = vi.fn()
    const ctxSpy = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
    const series = pts(['2026-06-01', 54], ['2026-06-02', 52])
    render(<TrendChart data={chart(series, 'bpm', 'day')} />, { onCaughtError })

    expect(
      await screen.findByText('Chart could not be loaded. You can still use the data below.'),
    ).toBeInTheDocument()
    expect(screen.getByRole('cell', { name: '52 bpm' })).toBeInTheDocument()
    expect(onCaughtError).toHaveBeenCalledTimes(1)
    expect(onCaughtError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Canvas 2D context is unavailable' }),
      expect.any(Object),
    )

    ctxSpy.mockRestore()
    env = setupCanvas()
    await user.click(screen.getByRole('button', { name: 'Retry chart' }))
    const slider = await screen.findByRole('slider', { name: /Resting HR/i })
    expect(text(slider)).toBe('2 Jun 2026: 52 bpm')
  })

  it('shows exact clipped spans, scope, and axis endpoints for partial weekly periods', async () => {
    const user = userEvent.setup()
    const data = chart(
      pts(['2026-W23', 25100], ['2026-W24', 20700]),
      'count',
      'week',
      'Steps Trend',
      {
        metric_label: 'Steps',
        start_date: '2026-06-05',
        end_date: '2026-06-09',
      },
    )
    render(<TrendChart data={data} narrative="Steps were recorded in all 2 weeks." />)
    const slider = await screen.findByRole('slider', { name: /Steps Trend/i })
    expect(screen.getByText('5–9 Jun 2026')).toBeVisible()
    expect(text(slider)).toBe('8–9 Jun 2026: 20,700 steps')
    expect(screen.getByText('8–9 Jun 2026')).toBeVisible()
    expect(screen.getByText('20,700 steps')).toBeVisible()
    await waitFor(() => expect(env.texts).toContain('Jun 5–7'))
    expect(env.texts).toContain('Jun 8–9')
    expect(env.texts).not.toContain('Jun 1')
    expect(env.texts).not.toContain('Jun 8')

    await user.click(screen.getByRole('button', { name: 'Previous period' }))
    expect(text(slider)).toBe('5–7 Jun 2026: 25,100 steps')
    expect(screen.getByText('5–7 Jun 2026')).toBeVisible()
    expect(screen.getByRole('status')).toHaveTextContent('5–7 Jun 2026: 25,100 steps')
  })

  it('keeps genuine full weeks and months unclipped while clipping partial ends on long series', async () => {
    const user = userEvent.setup()
    const fullWeeks = chart(
      pts(['2026-W23', 50000], ['2026-W24', 48000]),
      'count',
      'week',
      'Steps Trend',
      { metric_label: 'Steps', start_date: '2026-06-01', end_date: '2026-06-14' },
    )
    const view = render(<TrendChart data={fullWeeks} />)
    const slider = await screen.findByRole('slider', { name: /Steps Trend/i })
    expect(text(slider)).toBe('Week of 8 Jun 2026: 48,000 steps')
    await waitFor(() => expect(env.texts).toContain('Jun 1'))
    expect(env.texts).toContain('Jun 8')

    const longWeeks = chart(
      Array.from({ length: 22 }, (_, i) => ({
        bucket: `2026-W${String(i + 3).padStart(2, '0')}`,
        value: 38000 + i * 500,
      })),
      'count',
      'week',
      'Steps Trend',
      { metric_label: 'Steps', start_date: '2026-01-15', end_date: '2026-06-09' },
    )
    view.rerender(<TrendChart data={longWeeks} />)
    const longSlider = await screen.findByRole('slider', { name: /Steps Trend/i })
    expect(screen.getByText('15 Jan – 9 Jun 2026')).toBeVisible()
    expect(text(longSlider)).toBe('8–9 Jun 2026: 48,500 steps')
    await waitFor(() => expect(env.texts).toContain('Jan 15–18'))
    expect(env.texts).toContain('Jun 8–9')
    expect(env.texts).not.toContain('Jan 12')

    longSlider.focus()
    await user.keyboard('{Home}')
    expect(text(longSlider)).toBe('15–18 Jan 2026: 38,000 steps')
    await user.keyboard('{ArrowRight}')
    expect(text(longSlider)).toBe('Week of 19 Jan 2026: 38,500 steps')
  })

  it('reuses succinct value card for bounded single partial week/month while keeping full periods charted', async () => {
    const partialWeek = chart(pts(['2026-W23', 25100]), 'count', 'week', 'Steps Trend', {
      metric_label: 'Steps',
      start_date: '2026-06-05',
      end_date: '2026-06-07',
    })
    const view = render(
      <TrendChart data={partialWeek} narrative="Steps were recorded in 1 week." />,
    )
    expect(screen.getAllByText('5–7 Jun 2026')).toHaveLength(1)
    expect(screen.getByText('25,100 steps')).toBeVisible()
    expect(screen.queryByText('Steps were recorded in 1 week.')).not.toBeInTheDocument()
    expect(screen.queryByText('Steps Trend')).not.toBeInTheDocument()
    expect(view.container.querySelector('canvas')).not.toBeInTheDocument()
    expect(screen.queryByRole('slider')).not.toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
    expect(env.drawCount).toBe(0)

    const partialMonth = chart(pts(['2026-06', 45800]), 'count', 'month', 'Steps Trend', {
      metric_label: 'Steps',
      start_date: '2026-06-05',
      end_date: '2026-06-09',
    })
    view.rerender(<TrendChart data={partialMonth} narrative="Steps were recorded in 1 month." />)
    expect(screen.getAllByText('5–9 Jun 2026')).toHaveLength(1)
    expect(screen.getByText('45,800 steps')).toBeVisible()
    expect(screen.queryByText('Steps were recorded in 1 month.')).not.toBeInTheDocument()
    expect(view.container.querySelector('canvas')).not.toBeInTheDocument()

    const partialSleep = chart(pts(['2026-W23', 7.5]), 'hours', 'week', 'Sleep interval coverage', {
      metric_label: 'Sleep',
      start_date: '2026-06-05',
      end_date: '2026-06-07',
    })
    const caveat =
      'Measured sleep interval coverage includes awake and in-bed records. It does not measure time asleep.'
    view.rerender(<TrendChart data={partialSleep} narrative={caveat} />)
    expect(screen.getByText('Sleep records · total')).toBeVisible()
    expect(screen.getByText('5–7 Jun 2026 · partial week')).toBeVisible()
    expect(screen.getByText('7 h 30 min')).toBeVisible()
    expect(screen.getByText(caveat)).toBeVisible()
    expect(view.container.querySelector('canvas')).not.toBeInTheDocument()

    const singleSliver = chart(pts(['2026-W23', 52]), 'bpm', 'week', 'Resting HR Trend', {
      metric_label: 'Resting HR',
      start_date: '2026-06-05',
      end_date: '2026-06-05',
    })
    view.rerender(<TrendChart data={singleSliver} narrative="Slightly below baseline." />)
    expect(screen.getByText('Resting HR')).toBeVisible()
    expect(screen.getByText('5 Jun 2026').tagName).toBe('TIME')
    expect(screen.getByText('52 bpm')).toBeVisible()
    expect(screen.getByText('Slightly below baseline.')).toBeVisible()
    expect(view.container.querySelector('canvas')).not.toBeInTheDocument()

    // Genuine single full week and full leap month still render the chart.
    const fullWeek = chart(pts(['2026-W23', 60154]), 'count', 'week', 'Steps Trend', {
      metric_label: 'Steps',
      start_date: '2026-06-01',
      end_date: '2026-06-07',
    })
    view.rerender(<TrendChart data={fullWeek} />)
    expect(text(await screen.findByRole('slider'))).toBe('Week of 1 Jun 2026: 60,154 steps')
    expect(view.container.querySelector('canvas')).toBeInTheDocument()

    const fullLeapMonth = chart(pts(['2024-02', 200000]), 'count', 'month', 'Steps Trend', {
      metric_label: 'Steps',
      start_date: '2024-02-01',
      end_date: '2024-02-29',
    })
    view.rerender(<TrendChart data={fullLeapMonth} />)
    expect(text(await screen.findByRole('slider'))).toBe('Month starting 1 Feb 2024: 200,000 steps')
    expect(view.container.querySelector('canvas')).toBeInTheDocument()
  })

  it('formats cross-year and cross-month partial spans and falls back cleanly at 180px', async () => {
    const user = userEvent.setup()
    const yearCross = chart(
      pts(['2026-W01', 52485], ['2026-W02', 16031]),
      'count',
      'week',
      'Steps Trend',
      { metric_label: 'Steps', start_date: '2025-12-30', end_date: '2026-01-06' },
    )
    const view = render(<TrendChart data={yearCross} />)
    const slider = await screen.findByRole('slider', { name: /Steps Trend/i })
    expect(screen.getByText('30 Dec 2025 to 6 Jan 2026')).toBeVisible()
    expect(text(slider)).toBe('5–6 Jan 2026: 16,031 steps')
    await waitFor(() => expect(env.texts).toContain("Dec 30 '25–Jan 4 '26"))
    expect(env.texts).toContain("Jan 5–6 '26")
    expect(env.texts).not.toContain("Dec 29 '25")

    slider.focus()
    await user.keyboard('{ArrowLeft}')
    expect(text(slider)).toBe('30 Dec 2025 to 4 Jan 2026: 52,485 steps')

    // At 180px the full cross-year span pair collides; compact fallback keeps clipped start dates.
    env.resize(180)
    await waitFor(() => expect(env.texts).toContain("Dec 30 '25"))
    expect(env.texts).toContain("Jan 5 '26")
    expect(env.texts).not.toContain("Dec 29 '25")

    env.resize(640)
    const monthCross = chart(
      pts(['2026-W09', 27266], ['2026-W10', 23778]),
      'count',
      'week',
      'Steps Trend',
      { metric_label: 'Steps', start_date: '2026-02-26', end_date: '2026-03-04' },
    )
    view.rerender(<TrendChart data={monthCross} />)
    const monthSlider = await screen.findByRole('slider', { name: /Steps Trend/i })
    expect(screen.getByText('26 Feb – 4 Mar 2026')).toBeVisible()
    await waitFor(() => expect(env.texts).toContain('Feb 26–Mar 1'))
    expect(env.texts).toContain('Mar 2–4')
    expect(env.texts).not.toContain('Feb 23')
    monthSlider.focus()
    await user.keyboard('{Home}')
    expect(text(monthSlider)).toBe('26 Feb – 1 Mar 2026: 27,266 steps')
  })

  it('renders Chat sleep trend readouts and fallback table in hours and minutes with caveats', async () => {
    const user = userEvent.setup()
    const caveat =
      'Measured sleep interval coverage includes awake and in-bed records. It does not measure time asleep.'
    const sleep = chart(
      pts(['2026-W23', 7.5], ['2026-W24', 7]),
      'hours',
      'week',
      'Sleep interval coverage',
      { metric_label: 'Sleep', start_date: '2026-06-05', end_date: '2026-06-09' },
    )
    const view = render(<TrendChart data={sleep} narrative={caveat} />)
    const slider = await screen.findByRole('slider', { name: /Sleep records · weekly totals/i })
    expect(screen.getByText('hours')).toBeVisible()
    expect(screen.getByText(caveat)).toBeVisible()
    expect(text(slider)).toBe('8–9 Jun 2026 · partial week: 7 h')
    expect(screen.getByText('7 h')).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Previous period' }))
    expect(text(slider)).toBe('5–7 Jun 2026 · partial week: 7 h 30 min')
    expect(screen.getByText('7 h 30 min')).toBeVisible()
    expect(screen.queryByText(/450 min|420 min/)).not.toBeInTheDocument()
    view.unmount()

    const onCaughtError = vi.fn()
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
    render(
      <TrendChart
        data={chart(
          pts(['2026-W23', 7.5], ['2026-W24', null], ['2026-W25', 7]),
          'hours',
          'week',
          'Sleep interval coverage',
          { metric_label: 'Sleep', start_date: '2026-06-05', end_date: '2026-06-16' },
        )}
        narrative={caveat}
      />,
      { onCaughtError },
    )
    const table = await screen.findByRole('table', {
      name: 'Sleep records · weekly totals (5–16 Jun 2026)',
    })
    expect(table).toBeVisible()
    expect(
      screen.getByRole('rowheader', { name: '5–7 Jun 2026 · partial week' }),
    ).toBeInTheDocument()
    expect(screen.getByRole('rowheader', { name: '8–14 Jun 2026' })).toBeInTheDocument()
    expect(
      screen.getByRole('rowheader', { name: '15–16 Jun 2026 · partial week' }),
    ).toBeInTheDocument()
    expect(screen.getByRole('cell', { name: '7 h 30 min' })).toBeInTheDocument()
    expect(screen.getByRole('cell', { name: '—' })).toBeInTheDocument()
    expect(screen.getByRole('cell', { name: '7 h' })).toBeInTheDocument()
    expect(screen.queryByText(/450 min|420 min/)).not.toBeInTheDocument()
  })

  it('labels single full/partial sleep totals, weekly series, gaps, zero vs null, and legacy turns', async () => {
    const user = userEvent.setup()
    const canonical =
      'Measured sleep interval coverage includes awake and in-bed records. It does not measure time asleep. Missing periods have no matching records.'
    const sleepChart = (
      granularity: 'day' | 'week' | 'month',
      series: Array<[string, number | null]>,
      start_date?: string,
      end_date?: string,
    ) =>
      chart(pts(...series), 'hours', granularity, 'Sleep interval coverage', {
        metric_label: 'Sleep',
        ...(start_date && end_date ? { start_date, end_date } : {}),
      })

    const singleCases = [
      ['week', '2026-W23', 7.5, '2026-06-01', '2026-06-07', '1–7 Jun 2026', '7 h 30 min'],
      ['month', '2026-05', 197.5, '2026-05-01', '2026-05-31', '1–31 May 2026', '197 h 30 min'],
      ['week', '2026-W23', 0, '2026-06-01', '2026-06-07', '1–7 Jun 2026', '0 min'],
      ['day', '2026-06-05', 7.5, '2026-06-05', '2026-06-05', '5 Jun 2026', '7 h 30 min'],
    ] as const

    const view = render(<TrendChart data={sleepChart('day', [['2026-06-05', 7.5]])} />)
    for (const [gran, bucket, rawVal, start, end, date, value] of singleCases) {
      view.rerender(
        <TrendChart
          data={sleepChart(gran, [[bucket, rawVal]], start, end)}
          narrative={canonical}
        />,
      )
      const multiDay = gran !== 'day'
      expect(screen.getByText(multiDay ? 'Sleep records · total' : 'Sleep records')).toBeVisible()
      expect(screen.getByText(value)).toBeVisible()
      expect(view.container.querySelector('canvas')).not.toBeInTheDocument()
      if (multiDay) {
        expect(screen.getByText(date)).toBeVisible()
        expect(
          screen.getByText(/grouped by start date.*Some days may have no records\./i),
        ).toBeVisible()
        expect(screen.queryByText(/Week of|partial/i)).not.toBeInTheDocument()
      } else {
        expect(screen.getByText(date).tagName).toBe('TIME')
        expect(screen.getByText(/grouped by start date.*not measure time asleep/i)).toBeVisible()
        expect(
          screen.queryByText(/Some days may have no records|total|partial/i),
        ).not.toBeInTheDocument()
      }
    }

    // Multi-week May 2026 keeps TrendLine with full/partial spans, 0 min vs No records, and one note.
    const mayPts: Array<[string, number | null]> = [
      ['2026-W18', 22],
      ['2026-W19', 36.25],
      ['2026-W20', null],
      ['2026-W21', 0],
      ['2026-W22', 44],
    ]
    view.rerender(
      <TrendChart
        data={sleepChart('week', mayPts, '2026-05-01', '2026-05-31')}
        narrative={canonical}
      />,
    )
    const maySlider = await screen.findByRole('slider', { name: /Sleep records · weekly totals/i })
    expect(screen.getByText('1–31 May 2026')).toBeVisible()
    expect(text(maySlider)).toBe('25–31 May 2026: 44 h')
    maySlider.focus()
    await user.keyboard('{ArrowLeft}')
    expect(text(maySlider)).toBe('18–24 May 2026: 0 min')
    await user.keyboard('{ArrowLeft}')
    expect(text(maySlider)).toBe('11–17 May 2026: No records')
    await user.keyboard('{Home}')
    expect(text(maySlider)).toBe('1–3 May 2026 · partial week: 22 h')
    expect(screen.queryByText(/3d|Week of/i)).not.toBeInTheDocument()
    expect(screen.getAllByText(/not measure time asleep/i)).toHaveLength(1)

    // Multi-point series with one measured value stays charted; legacy unbounded keeps "Week of".
    const sparsePts: Array<[string, number | null]> = [
      ['2026-W23', 7.5],
      ['2026-W24', null],
    ]
    view.rerender(
      <TrendChart
        data={sleepChart('week', sparsePts, '2026-06-01', '2026-06-14')}
        narrative={canonical}
      />,
    )
    expect(
      text(await screen.findByRole('slider', { name: /Sleep records · weekly totals/i })),
    ).toBe('1–7 Jun 2026: 7 h 30 min')

    view.rerender(
      <TrendChart
        data={sleepChart('week', [['2026-W23', 7.5]])}
        narrative="Saved legacy explanation."
      />,
    )
    const legacySlider = await screen.findByRole('slider', {
      name: /Sleep records · weekly totals/i,
    })
    expect(text(legacySlider)).toBe('Week of 1 Jun 2026: 7 h 30 min')
    expect(screen.getByText('Saved legacy explanation.')).toBeVisible()
    expect(screen.queryByText('1–7 Jun 2026')).not.toBeInTheDocument()
  })

  it('reserves worst-case readout space in Chat only and degrades invalid direct bounds safely', async () => {
    const rhr = chart(
      pts(
        ['2026-06-05', 51],
        ['2026-06-06', null],
        ['2026-06-07', null],
        ['2026-06-08', 49],
        ['2026-06-09', null],
      ),
      'bpm',
      'day',
      'Resting HR Trend',
      { metric_label: 'Resting HR', start_date: '2026-06-05', end_date: '2026-06-09' },
    )
    const view = render(<TrendChart data={rhr} />)
    await screen.findByRole('slider', { name: /Resting HR Trend/i })
    const slots = view.container.querySelectorAll('.tti-chat-trend-slot[data-reserve]')
    expect(slots).toHaveLength(2)
    expect(slots[0]).toHaveClass('tti-chat-trend-date-slot')
    expect(slots[1]?.getAttribute('data-reserve')).toBe('No reading')
    expect(view.container.querySelector('.tti-chat-trend-scope')).toBeInTheDocument()
    expect(view.container.querySelector('.tti-chat-trend-readout')).toBeInTheDocument()

    // Sleep value reservation accounts for varying h / h min / min widths and equal tabular digits.
    view.rerender(
      <TrendChart
        data={chart(
          pts(
            ['2026-06-05', 7],
            ['2026-06-06', 7.5],
            ['2026-06-07', 8],
            ['2026-06-08', 9],
            ['2026-06-09', 10],
          ),
          'hours',
          'day',
          'Sleep interval coverage',
          { metric_label: 'Sleep', start_date: '2026-06-05', end_date: '2026-06-09' },
        )}
      />,
    )
    await screen.findByRole('slider', { name: /Sleep records · daily/i })
    expect(
      view.container
        .querySelectorAll('.tti-chat-trend-slot[data-reserve]')[1]
        ?.getAttribute('data-reserve'),
    ).toBe('7 h 30 min')

    view.rerender(
      <TrendChart
        data={chart(
          pts(['2026-06-05', 5002], ['2026-06-06', 13999]),
          'count',
          'day',
          'Steps Trend',
          { metric_label: 'Steps', start_date: '2026-06-05', end_date: '2026-06-06' },
        )}
      />,
    )
    await screen.findByRole('slider', { name: /Steps Trend/i })
    expect(
      view.container
        .querySelectorAll('.tti-chat-trend-slot[data-reserve]')[1]
        ?.getAttribute('data-reserve'),
    ).toBe('13,999 steps')

    // Direct invalid/inconsistent bounds fall back cleanly without Invalid Date or inverted ranges.
    view.rerender(
      <TrendChart
        data={chart(pts(['2026-W23', 51], ['2026-W24', 49]), 'bpm', 'week', 'Resting HR', {
          start_date: '2026-06-09',
          end_date: '2026-06-05',
        })}
      />,
    )
    expect(text(await screen.findByRole('slider'))).toBe('Week of 8 Jun 2026: 49 bpm')

    // Shared LazyTrendLine (Dashboard path) keeps default markup without Chat layout classes.
    view.rerender(
      <LazyTrendLine
        series={pts(['2026-06-05', 7.5], ['2026-06-06', 7])}
        metricLabel="Sleep"
        metricUnit="hours"
        title="Sleep interval coverage"
      />,
    )
    expect(text(await screen.findByRole('slider'))).toBe('6 Jun 2026: 420 min')
    expect(view.container.querySelector('.tti-chat-trend')).not.toBeInTheDocument()
    expect(view.container.querySelector('.tti-chat-trend-scope')).not.toBeInTheDocument()
  })

  it('keeps large multi-year daily series lazy with bounded Intl calls and no rerender rescans', async () => {
    const longDaily = daily('2024-01-01', 1095, (i) => (i % 19 === 0 ? null : 5000 + (i % 7000)))
    const data = chart(longDaily, 'count', 'day', 'Steps Trend', {
      metric_label: 'Steps',
      start_date: longDaily[0]!.bucket,
      end_date: longDaily[longDaily.length - 1]!.bucket,
    })

    const dtfFmt = vi.spyOn(
      Intl.DateTimeFormat.prototype as unknown as { format: unknown },
      'format',
      'get',
    )
    const dtfParts = vi.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts')
    const nfFmt = vi.spyOn(
      Intl.NumberFormat.prototype as unknown as { format: unknown },
      'format',
      'get',
    )

    const view = render(<TrendChart data={data} narrative="Three years of steps." />)
    await screen.findByRole('slider', { name: /Steps Trend/i })
    await waitFor(() => expect(env.texts.length).toBeGreaterThan(0))

    const mountCalls =
      dtfFmt.mock.calls.length + dtfParts.mock.calls.length + nfFmt.mock.calls.length
    expect(mountCalls).toBeGreaterThan(0)
    expect(mountCalls).toBeLessThan(40)

    dtfFmt.mockClear()
    dtfParts.mockClear()
    nfFmt.mockClear()
    view.rerender(<TrendChart data={data} narrative="Three years of steps." />)
    expect(dtfFmt.mock.calls.length + dtfParts.mock.calls.length + nfFmt.mock.calls.length).toBe(0)
  })

  it.each([
    ['historical steps unit', pts(['2026-06-07', 0]), 'steps', 'Steps', 'Steps Trend', true],
    ['all-null steps', pts(['2026-06-07', null]), 'count', 'Steps', 'Steps Trend', false],
    ['misleading title on HR', pts(['2026-06-07', 58]), 'bpm', 'Resting HR', 'Steps Trend', false],
    ['generic count metric', pts(['2026-06-07', 12]), 'count', 'Floors climbed', 'Floors', false],
    ['misleading label', pts(['2026-06-07', 8000]), 'count', 'Steps goal', 'Steps goal', false],
    ['wrong unit on Steps', pts(['2026-06-07', 58]), 'bpm', 'Steps', 'Steps', false],
  ] as const)(
    'gates step note on identity (%s)',
    (_name, points, unit, metric_label, title, ok) => {
      render(
        <TrendChart
          data={chart(points, unit, 'day', title, { metric_label })}
          narrative="Mentioning steps in prose."
        />,
      )
      expect(screen.queryAllByText(STEP_COUNTING_NOTE)).toHaveLength(ok ? 1 : 0)
    },
  )

  const SLEEP_CANONICAL_NOTE =
    'Measured sleep interval coverage includes awake and in-bed records. It does not measure time asleep. Missing periods have no matching records.'
  const SLEEP_COUNT_UNAVAILABLE = 'Count of start dates unavailable.'
  const RAW_SLEEP_PROBE = '3; SELECT * FROM records'
  const sleepCountChart = (
    gran: 'day' | 'week' | 'month',
    bounds: [string, string] | null,
    ...rows: Array<[string, number | null, unknown?]>
  ) =>
    chart(
      rows.map(([b, v, d]) => ({
        bucket: b,
        value: v,
        ...(d !== undefined && { record_start_days: d as number }),
      })),
      'hours',
      gran,
      'Sleep interval coverage',
      { metric_label: 'Sleep', ...(bounds && { start_date: bounds[0], end_date: bounds[1] }) },
    )

  it.each([
    [
      'weekly total',
      sleepCountChart('week', ['2026-06-01', '2026-06-07'], ['2026-W23', 7.5, 1]),
      '7 h 30 min',
      'Records started on 1 of 7 days.',
    ],
    [
      'monthly total',
      sleepCountChart('month', ['2026-05-01', '2026-05-31'], ['2026-05', 197.5, 27]),
      '197 h 30 min',
      'Records started on 27 of 31 days.',
    ],
    [
      'leap February total',
      sleepCountChart('month', ['2024-02-01', '2024-02-29'], ['2024-02', 180, 29]),
      '180 h',
      'Records started on 29 of 29 days.',
    ],
  ] as const)(
    'shows sleep record-start count on single-period %s and keeps custom narrative',
    (_name, data, val, detail) => {
      const view = render(<TrendChart data={data} narrative={SLEEP_CANONICAL_NOTE} />)
      expect(screen.getByText(val)).toBeVisible()
      expect(screen.getByText(detail)).toBeVisible()
      expect(screen.getAllByText(/does not measure time asleep\./i)).toHaveLength(1)
      expect(screen.queryByText(/Some days may have no records\./i)).not.toBeInTheDocument()

      view.rerender(<TrendChart data={data} narrative="Custom sleep prose." />)
      expect(screen.getByText('Custom sleep prose.')).toBeVisible()
    },
  )

  it('shows sleep record-start counts across partial, gap, zero, and cross-year chart navigation', async () => {
    const user = userEvent.setup()
    const view = render(
      <TrendChart
        data={sleepCountChart(
          'week',
          ['2026-05-28', '2026-06-03'],
          ['2026-W22', 29.5, 4],
          ['2026-W23', null],
        )}
        narrative={SLEEP_CANONICAL_NOTE}
      />,
    )
    const slider = await screen.findByRole('slider', { name: /Sleep records · weekly totals/i })
    expect(text(slider)).toBe(
      '28–31 May 2026 · partial week: 29 h 30 min. Records started on 4 of 4 days.',
    )
    expect(view.container.querySelector('.tti-chat-trend-detail')).toHaveAttribute(
      'data-reserve',
      'Records started on 4 of 4 days.',
    )
    expect(screen.queryByText(/Some days may have no records\./i)).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Next period' }))
    expect(text(slider)).toBe('1–3 Jun 2026 · partial week: No records')
    expect(screen.getByRole('status')).toHaveTextContent('1–3 Jun 2026 · partial week: No records')

    view.rerender(
      <TrendChart
        data={sleepCountChart(
          'week',
          ['2026-06-07', '2026-06-14'],
          ['2026-W23', 0, 1],
          ['2026-W24', 42, 6],
        )}
        narrative={SLEEP_CANONICAL_NOTE}
      />,
    )
    await user.click(screen.getByRole('button', { name: 'Previous period' }))
    const oneDay = '7 Jun 2026 · partial week: 0 min. Records started on 1 of 1 day.'
    expect(text(await screen.findByRole('slider'))).toBe(oneDay)
    expect(screen.getByRole('status')).toHaveTextContent(oneDay)

    view.rerender(
      <TrendChart
        data={sleepCountChart(
          'week',
          ['2025-12-30', '2026-01-06'],
          ['2026-W01', 40, 6],
          ['2026-W02', 14, 2],
        )}
        narrative={SLEEP_CANONICAL_NOTE}
      />,
    )
    const yearSlider = await screen.findByRole('slider')
    yearSlider.focus()
    await user.keyboard('{ArrowLeft}')
    expect(text(yearSlider)).toBe(
      '30 Dec 2025 to 4 Jan 2026 · partial week: 40 h. Records started on 6 of 6 days.',
    )
  })

  it('shows unavailable count fallback on mixed measured points, announcements, and fallback table', async () => {
    const user = userEvent.setup()
    const mixed = sleepCountChart(
      'week',
      ['2026-05-01', '2026-05-24'],
      ['2026-W18', 0, 1],
      ['2026-W19', 36.25],
      ['2026-W20', null, RAW_SLEEP_PROBE],
      ['2026-W21', 44, 9],
    )
    const view = render(<TrendChart data={mixed} narrative={SLEEP_CANONICAL_NOTE} />)
    const slider = await screen.findByRole('slider', { name: /Sleep records · weekly totals/i })
    const prev = screen.getByRole('button', { name: 'Previous period' })

    expect(screen.getByText(SLEEP_COUNT_UNAVAILABLE)).toBeVisible()
    expect(view.container.querySelector('.tti-chat-trend-detail')).toHaveAttribute(
      'data-reserve',
      SLEEP_COUNT_UNAVAILABLE,
    )
    expect(text(slider)).toBe(`18–24 May 2026: 44 h. ${SLEEP_COUNT_UNAVAILABLE}`)
    expect(screen.getByText(/Some days may have no records\./i)).toBeVisible()
    expect(screen.getAllByText(/does not measure time asleep\./i)).toHaveLength(1)
    expect(view.container.textContent).not.toMatch(/SELECT|9 of/)

    await user.click(prev)
    expect(text(slider)).toBe('11–17 May 2026: No records')
    expect(screen.getByRole('status')).toHaveTextContent('11–17 May 2026: No records')
    expect(screen.queryByText(SLEEP_COUNT_UNAVAILABLE)).not.toBeInTheDocument()

    await user.click(prev)
    const missingReading = `4–10 May 2026: 36 h 15 min. ${SLEEP_COUNT_UNAVAILABLE}`
    expect(text(slider)).toBe(missingReading)
    expect(screen.getByRole('status')).toHaveTextContent(missingReading)
    expect(screen.getByText(SLEEP_COUNT_UNAVAILABLE)).toBeVisible()

    slider.focus()
    await user.keyboard('{Home}')
    expect(text(slider)).toBe('1–3 May 2026 · partial week: 0 min. Records started on 1 of 3 days.')
    view.unmount()

    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
    render(<TrendChart data={mixed} narrative={SLEEP_CANONICAL_NOTE} />, {
      onCaughtError: vi.fn(),
    })
    await screen.findByRole('table', { name: 'Sleep records · weekly totals (1–24 May 2026)' })
    expect(screen.getAllByRole('columnheader').map((h) => h.textContent)).toEqual([
      'Period',
      'Sleep',
    ])
    expect(screen.getByText('0 min')).toBeVisible()
    expect(screen.getByText('Records started on 1 of 3 days.')).toBeVisible()
    expect(screen.getAllByText(SLEEP_COUNT_UNAVAILABLE)).toHaveLength(2)
    expect(screen.getByRole('cell', { name: '—' })).toBeInTheDocument()
  })

  it.each([
    [
      'malformed-only count',
      sleepCountChart('week', ['2026-06-01', '2026-06-07'], ['2026-W23', 7.5, RAW_SLEEP_PROBE]),
    ],
    [
      'single-day clipped week',
      sleepCountChart('week', ['2026-06-05', '2026-06-05'], ['2026-W23', 7.5, 1]),
    ],
    [
      'reversed bounds',
      sleepCountChart('week', ['2026-06-07', '2026-06-01'], ['2026-W23', 7.5, 1]),
    ],
    ['unbounded legacy week', sleepCountChart('week', null, ['2026-W23', 7.5, 1])],
    ['daily sleep', sleepCountChart('day', ['2026-06-05', '2026-06-05'], ['2026-06-05', 7.5, 1])],
    [
      'non-sleep Steps metric',
      {
        ...sleepCountChart('week', ['2026-06-01', '2026-06-07'], ['2026-W23', 7.5, 1]),
        metric_label: 'Steps',
        metric_unit: 'count',
      },
    ],
    [
      'misleading Sleep goal in hours',
      {
        ...sleepCountChart('week', ['2026-06-01', '2026-06-07'], ['2026-W23', 7.5, 1]),
        metric_label: 'Sleep goal',
      },
    ],
    [
      'Sleep in non-hours unit',
      {
        ...sleepCountChart('week', ['2026-06-01', '2026-06-07'], ['2026-W23', 450, 1]),
        metric_unit: 'min',
      },
    ],
  ] as const)('omits sleep record-start counts for %s without leaking metadata', (_name, data) => {
    const { container } = render(<TrendChart data={data} narrative={SLEEP_CANONICAL_NOTE} />)
    expect(screen.queryByText(/Records started on/i)).not.toBeInTheDocument()
    expect(screen.queryByText(SLEEP_COUNT_UNAVAILABLE)).not.toBeInTheDocument()
    expect(container.textContent).not.toContain(RAW_SLEEP_PROBE)
  })

  it('formats scoped tiny trend values and preserves old defaults for out-of-scope metrics', () => {
    const check = (raw: number | null, unit: string, label: string, vis: string, spk = vis) => {
      const out = formatChatTrendValue(raw, unit, label)
      expect(out).toBe(vis)
      expect(spokenReadoutValue(out)).toBe(spk)
    }
    for (const [u, l, tiny] of [
      ['bpm', 'Resting HR', 0.3],
      ['ms', 'HRV SDNN', 0.2],
      ['ms', 'HRV (SDNN)', 0.2],
      ['kJ', 'Active Energy', 0.4],
    ] as const) {
      for (const v of [0, -0, -1e-10]) check(v, u, l, `0 ${u}`)
      check(-1, u, l, `-1 ${u}`)
      for (const v of [1e-10, tiny, 0.49]) check(v, u, l, `<1 ${u}`, `less than 1 ${u}`)
      for (const v of [0.5, 0.51]) check(v, u, l, `1 ${u}`)
    }
    for (const v of [null, Number.NaN, Number.POSITIVE_INFINITY]) {
      check(v, 'count', 'Steps', 'No reading')
    }
    for (const v of [0, -0, -1e-10]) check(v, 'count', 'Steps', '0 steps')
    check(-5, 'count', 'Steps', '-5 steps')
    check(-3.2, 'count', 'Steps', '-3 steps')
    for (const [v, u] of [
      [1e-10, 'count'],
      [0.004, 'count'],
      [0.004, 'Count'],
      [0.00999, 'steps'],
      [0.004, 'step'],
    ] as const) {
      check(v, u, 'Steps', '<0.01 steps', 'less than 0.01 steps')
    }
    for (const [v, vis] of [
      [0.01, '0.01 steps'],
      [0.5, '0.5 steps'],
      [0.995, '1 step'],
      [1, '1 step'],
      [1.004, '1 step'],
      [1.005, '1.01 steps'],
      [1.5, '1.5 steps'],
      [2026.4, '2,026.4 steps'],
      [8420.6, '8,420.6 steps'],
      [8420.996, '8,421 steps'],
    ] as const) {
      check(v, 'count', 'Steps', vis)
    }
    check(null, 'hours', 'Sleep', 'No records')
    for (const v of [0, -0, -1e-10, -0.001]) check(v, 'hours', 'Sleep', '0 min')
    for (const v of [1e-10, 0.004, 29 / 3600]) {
      check(v, 'hours', 'Sleep', '<1 min', 'less than 1 min')
    }
    check(29 / 3600, 'hours', 'Sleep interval coverage', '<1 min', 'less than 1 min')
    for (const v of [30 / 3600, 60 / 3600]) check(v, 'hours', 'Sleep', '1 min')
    check(90 / 3600, 'hours', 'Sleep', '2 min')
    check(150 / 3600, 'hours', 'Sleep', '3 min')
    for (const [v, u, l, vis] of [
      [0.004, 'count', 'Step-ups', '0'],
      [1.5, 'count', 'Step-ups', '2'],
      [0.004, 'steps', 'Step-ups', '0 steps'],
      [0.2, 'count', 'Count', '0'],
      [0.2, 'count', 'Flights climbed', '0'],
      [29 / 3600, 'hours', 'Sleep goal', '0 min'],
      [29 / 3600, 'hours', 'Workout duration', '0 min'],
      [29 / 3600, 'hr', 'Sleep', '0 hr'],
      [0.2, 'minutes', 'Sleep', '0 min'],
      [0.3, 'bpm', 'Workout HR', '0 bpm'],
      [0.2, 'ms', 'Ground Contact Time', '0 ms'],
      [0.4, 'kJ', 'Basal Energy', '0 kJ'],
      [0.4, 'kj', 'Active Energy', '0 kj'],
      [0.04, 'km', 'Distance', '0 km'],
    ] as const) {
      check(v, u, l, vis)
    }
    expect(formatReadout(0.3, 'bpm', 'Resting HR')).toBe('0 bpm')
    expect(formatReadout(0.004, 'count', 'Steps')).toBe('0 steps')
    expect(
      formatReadout(29 / 3600, 'hours', 'Sleep', 'No reading', { hoursStyle: 'hours-minutes' }),
    ).toBe('0 min')
  })

  it('keeps tiny cards, status, reserve width, prose guard, and table in sync', async () => {
    const user = userEvent.setup()
    const view = render(<TrendChart data={chart(pts(['2026-06-09', 0]), 'bpm', 'day')} />)
    const cardCases: Array<[number, string, string, string, string | null, string, boolean]> = [
      [0.004, 'count', 'Steps', '<0.01 steps', 'less than 0.01 steps', 'Recorded 0 steps.', false],
      [2026.4, 'count', 'Steps', '2,026.4 steps', null, 'You took 2026 steps.', false],
      [1.5, 'count', 'Steps', '1.5 steps', null, 'Watch worn loosely on 9 Jun 2026.', false],
      [0.995, 'count', 'Steps', '1 step', null, 'Watch worn loosely on 9 Jun 2026.', true],
      [0.2, 'ms', 'HRV SDNN', '<1 ms', 'less than 1 ms', 'HRV was 0 ms on 9 Jun 2026.', false],
      [0.4, 'kJ', 'Active Energy', '<1 kJ', 'less than 1 kJ', '', false],
      [29 / 3600, 'hours', 'Sleep', '<1 min', 'less than 1 min', 'Sleep was 0 min.', false],
      [30 / 3600, 'hours', 'Sleep', '1 min', null, 'Short nap recorded.', true],
      [0.25, 'hours', 'Sleep', '15 min', null, 'Short nap recorded.', true],
      [0.004, 'count', 'Step-ups', '0', null, 'Logged indoors.', true],
    ]
    for (const [val, unit, label, vis, spk, note, showNote] of cardCases) {
      view.rerender(
        <TrendChart data={chart(pts(['2026-06-09', val]), unit, 'day', label)} narrative={note} />,
      )
      expect(screen.getByText(vis)).toBeVisible()
      if (spk) {
        expect(screen.getByText(vis)).toHaveAttribute('aria-hidden', 'true')
        expect(screen.getByText(spk)).toHaveClass('sr-only')
      } else {
        expect(screen.queryByText(/less than/i)).toBeNull()
      }
      if (note) {
        expect(Boolean(screen.queryByText(note))).toBe(showNote)
      }
      expect(screen.queryAllByText(STEP_COUNTING_NOTE)).toHaveLength(label === 'Steps' ? 1 : 0)
    }

    const rhr = chart(
      pts(['2026-06-05', null], ['2026-06-06', 1e-10], ['2026-06-07', 0.5]),
      'bpm',
      'day',
      'Resting HR Trend',
      { metric_label: 'Resting HR', start_date: '2026-06-05', end_date: '2026-06-07' },
    )
    view.rerender(<TrendChart data={rhr} narrative="Resting HR dropped to 0 bpm on 6 Jun 2026." />)
    expect(screen.queryByText(/dropped to 0 bpm/)).toBeNull()
    const slider = await screen.findByRole('slider', { name: /Resting HR Trend/i })
    await user.click(screen.getByRole('button', { name: 'Previous period' }))
    expect(text(slider)).toBe('6 Jun 2026: less than 1 bpm')
    expect(screen.getByRole('status')).toHaveTextContent('6 Jun 2026: less than 1 bpm')
    expect(screen.getByText('<1 bpm')).toHaveAttribute('aria-hidden', 'true')
    expect(screen.getAllByText('less than 1 bpm')).toHaveLength(1)
    slider.focus()
    await user.keyboard('{ArrowRight}')
    expect(text(slider)).toBe('7 Jun 2026: 1 bpm')
    expect(screen.getByRole('status')).toHaveTextContent('')
    scrub(slider, 'pointerdown', 330)
    expect(text(slider)).toBe('6 Jun 2026: less than 1 bpm')

    const midPoints = Array.from({ length: 9 }, (_, index) => ({
      bucket: `2026-06-0${index + 1}`,
      value: index < 4 ? null : index === 4 ? 0.3 : 54,
    }))
    view.rerender(
      <TrendChart
        data={chart(midPoints, 'bpm', 'day', 'Resting HR Trend', {
          metric_label: 'Resting HR',
          start_date: '2026-06-01',
          end_date: '2026-06-09',
        })}
        narrative="Resting HR stayed near 54 bpm."
      />,
    )
    expect(screen.getByText('Resting HR stayed near 54 bpm.')).toBeVisible()

    for (const [vals, reserve] of [
      [[0, 1e-10], '<0.01 steps'],
      [[0, 12.34, 15.5], '15.25 steps'],
      [[0, 1.005, 2], '1.25 steps'],
      [[0, 1200, 8900], '8,900 steps'],
      [[0, 1e12 + 0.25, 1e12 + 0.5], '1,000,000,000,000.25 steps'],
    ] as const) {
      const points = vals.map((v, i) => [`2026-06-0${5 + i}`, v] as [string, number])
      view.rerender(
        <TrendChart
          data={chart(pts(...points), 'count', 'day', 'Steps Trend', {
            metric_label: 'Steps',
            start_date: '2026-06-05',
            end_date: `2026-06-0${4 + vals.length}`,
          })}
          narrative={`Steps were recorded on all ${vals.length} days.`}
        />,
      )
      await screen.findByRole('slider', { name: /Steps Trend/i })
      expect(view.container.querySelector('.tti-chat-trend-value')).toHaveAttribute(
        'data-reserve',
        reserve,
      )
      if (reserve.includes('.25')) expect(screen.queryByText(reserve)).toBeNull()
      expect(screen.getByText(`Steps were recorded on all ${vals.length} days.`)).toBeVisible()
    }
    view.unmount()

    const longFractional = daily('2024-01-01', 1095, (index) => {
      if (index === 0) return 0.995
      if (index === 1) return 1.004
      if (index === 1093) return 8420.996
      if (index % 29 === 0) return null
      return 100.004
    })
    const longSteps = chart(longFractional, 'count', 'day', 'Steps Trend', {
      metric_label: 'Steps',
      start_date: longFractional[0]!.bucket,
      end_date: longFractional[longFractional.length - 1]!.bucket,
    })
    const dtfFmt = vi.spyOn(
      Intl.DateTimeFormat.prototype as unknown as { format: unknown },
      'format',
      'get',
    )
    const dtfParts = vi.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts')
    const nfFmt = vi.spyOn(
      Intl.NumberFormat.prototype as unknown as { format: unknown },
      'format',
      'get',
    )
    const stressView = render(<TrendChart data={longSteps} narrative="Steady spring totals." />)
    await screen.findByRole('slider', { name: /Steps Trend/i })
    await waitFor(() => expect(env.texts.length).toBeGreaterThan(0))
    const stressMountCalls =
      dtfFmt.mock.calls.length + dtfParts.mock.calls.length + nfFmt.mock.calls.length
    expect(stressMountCalls).toBeGreaterThan(0)
    expect(stressMountCalls).toBeLessThan(40)
    expect(screen.getByText('Steady spring totals.')).toBeVisible()
    expect(stressView.container.querySelector('.tti-chat-trend-value')).toHaveAttribute(
      'data-reserve',
      '8,420.25 steps',
    )
    expect(screen.queryByText('8,420.25 steps')).toBeNull()

    dtfFmt.mockClear()
    dtfParts.mockClear()
    nfFmt.mockClear()
    stressView.rerender(<TrendChart data={longSteps} narrative="Steady spring totals." />)
    expect(dtfFmt.mock.calls.length + dtfParts.mock.calls.length + nfFmt.mock.calls.length).toBe(0)

    expect(sanitizeTrendNarrative(longSteps, 'Steady spring totals.')).toBe('Steady spring totals.')
    expect(nfFmt.mock.calls.length).toBeLessThanOrEqual(8)
    nfFmt.mockClear()
    const presentation = buildChatTrendPresentation(longSteps)
    expect(presentation.chatLayout?.reserveValue).toBe('8,420.25 steps')
    expect(nfFmt.mock.calls.length).toBeLessThanOrEqual(6)
    dtfFmt.mockRestore()
    dtfParts.mockRestore()
    nfFmt.mockRestore()
    stressView.unmount()

    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
    render(<TrendChart data={rhr} />, { onCaughtError: vi.fn() })
    const table = await screen.findByRole('table', { name: 'Resting HR Trend (5–7 Jun 2026)' })
    for (const name of ['—', 'less than 1 bpm', '1 bpm']) {
      expect(within(table).getByRole('cell', { name })).toBeInTheDocument()
    }
    expect(within(table).getByText('<1 bpm')).toHaveAttribute('aria-hidden', 'true')
  })

  it('uses exclusive gap/measured readout classes and 44px Chat stepper controls', async () => {
    const user = userEvent.setup()
    const data = chart(
      pts(['2026-06-05', 52], ['2026-06-06', null], ['2026-06-07', 50]),
      'bpm',
      'day',
      'Resting HR Trend',
      { metric_label: 'Resting HR', start_date: '2026-06-05', end_date: '2026-06-07' },
    )
    const { container } = render(<TrendChart data={data} />)
    await screen.findByRole('slider', { name: /Resting HR Trend/i })

    const valueSlot = container.querySelector('.tti-chat-trend-value')!
    expect(valueSlot).toHaveClass(
      'tti-chat-trend-value-measured',
      'text-[1.25rem]',
      'font-semibold',
    )
    expect(valueSlot).not.toHaveClass('tti-chat-trend-value-gap', 'text-base', 'font-medium')

    const controls = container.querySelector('.tti-chat-trend-controls')!
    const prev = within(controls as HTMLElement).getByRole('button', { name: 'Previous period' })
    const next = within(controls as HTMLElement).getByRole('button', { name: 'Next period' })
    expect(prev).toHaveClass('h-11', 'w-11')
    expect(next).toHaveClass('h-11', 'w-11')

    await user.click(prev)
    expect(screen.getByText('No reading')).toBeVisible()
    expect(valueSlot).toHaveClass('tti-chat-trend-value-gap', 'text-base', 'font-medium')
    expect(valueSlot).not.toHaveClass(
      'tti-chat-trend-value-measured',
      'text-[1.25rem]',
      'font-semibold',
    )
  })

  it('renders header and range before trend prose and links figure aria-labelledby', async () => {
    const data = chart(
      pts(['2026-06-08', 8100], ['2026-06-09', 9400], ['2026-06-10', 10100]),
      'count',
      'day',
      'Steps Trend',
      { metric_label: 'Steps', start_date: '2026-06-08', end_date: '2026-06-10' },
    )
    const { container } = render(
      <TrendChart data={data} narrative="Steps were recorded on all 3 days." />,
    )
    await screen.findByRole('slider', { name: /Steps Trend/i })

    const headings = screen.getAllByRole('heading', { name: 'Steps Trend' })
    expect(headings).toHaveLength(1)
    const heading = headings[0]!
    const scope = screen.getByText('8–10 Jun 2026')
    const prose = screen.getByText('Steps were recorded on all 3 days.')
    const figure = container.querySelector('figure')!

    expect(Boolean(heading.compareDocumentPosition(scope) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(
      true,
    )
    expect(Boolean(scope.compareDocumentPosition(prose) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(
      true,
    )
    expect(Boolean(prose.compareDocumentPosition(figure) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(
      true,
    )
    expect(figure).toHaveAttribute('aria-labelledby', heading.id)
    expect(screen.getByText(STEP_COUNTING_NOTE)).toBeVisible()
  })

  it('shows sleep coverage ahead of readings and advisory caveat under plot and fallback', async () => {
    const user = userEvent.setup()
    const follows = (a: Node, b: Node) =>
      Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING)
    const sleepCaveat =
      'Records are grouped by start date and can include time awake or in bed. This does not measure time asleep.'
    const sparseDaily = sleepCountChart(
      'day',
      ['2026-06-01', '2026-06-10'],
      ['2026-06-01', null],
      ['2026-06-02', null],
      ['2026-06-03', null],
      ['2026-06-04', null],
      ['2026-06-05', 7.5],
      ['2026-06-06', null],
      ['2026-06-07', null],
      ['2026-06-08', 7],
      ['2026-06-09', null],
      ['2026-06-10', null],
    )

    const view = render(<TrendChart data={sparseDaily} narrative={SLEEP_CANONICAL_NOTE} />)
    const slider = await screen.findByRole('slider', { name: /Sleep records · daily/i })

    const heading = screen.getByRole('heading', { name: 'Sleep records · daily' })
    const coverage = screen.getByText('Records started on 2 of 10 days.')
    const caveat = screen.getByText(sleepCaveat)
    const figure = view.container.querySelector('figure')!
    const hoursUnit = screen.getByText('hours')

    expect(hoursUnit).toBeVisible()
    expect(figure.contains(hoursUnit)).toBe(true)
    expect(follows(hoursUnit, slider)).toBe(true)
    expect(screen.getByText('1–10 Jun 2026')).toBeVisible()
    expect(coverage).toBeVisible()
    expect(caveat).toBeVisible()
    expect(caveat).toHaveClass('tti-answer-caveat')
    expect(screen.getAllByText(/does not measure time asleep\./i)).toHaveLength(1)
    expect(screen.queryByText(/Some days may have no records\./i)).not.toBeInTheDocument()
    expect(follows(heading, coverage)).toBe(true)
    expect(follows(coverage, figure)).toBe(true)
    expect(follows(figure, caveat)).toBe(true)
    expect(figure).toHaveAttribute('aria-labelledby', heading.id)
    expect(text(slider)).toBe('8 Jun 2026: 7 h')

    const nextButton = screen.getByRole('button', { name: 'Next period' })
    await user.click(nextButton)
    expect(text(slider)).toBe('9 Jun 2026: No records')
    await user.click(nextButton)
    expect(text(slider)).toBe('10 Jun 2026: No records')
    expect(nextButton).toHaveAttribute('aria-disabled', 'true')

    // Zero counts as a recorded start day while null remains missing.
    view.rerender(
      <TrendChart
        data={sleepCountChart(
          'day',
          ['2026-06-08', '2026-06-10'],
          ['2026-06-08', 0],
          ['2026-06-09', null],
          ['2026-06-10', 7],
        )}
        narrative={SLEEP_CANONICAL_NOTE}
      />,
    )
    expect(screen.getByText('Records started on 2 of 3 days.')).toBeVisible()
    expect(screen.queryByText(/Some days may have no records\./i)).not.toBeInTheDocument()

    // Unbounded daily sleep omits derived counts and keeps the caveat under the plot.
    view.rerender(
      <TrendChart
        data={sleepCountChart('day', null, ['2026-06-05', 7.5], ['2026-06-08', 7])}
        narrative={SLEEP_CANONICAL_NOTE}
      />,
    )
    expect(screen.queryByText(/Records started on/i)).not.toBeInTheDocument()
    const unboundedCaveat = screen.getByText(/Some days may have no records\./i)
    expect(unboundedCaveat).toBeVisible()
    expect(follows(view.container.querySelector('figure')!, unboundedCaveat)).toBe(true)

    // Single-day sleep keeps the 12px caveat directly paired with the reading.
    view.rerender(
      <TrendChart
        data={sleepCountChart('day', ['2026-06-08', '2026-06-08'], ['2026-06-08', 7])}
        narrative={SLEEP_CANONICAL_NOTE}
      />,
    )
    expect(screen.getByText('Sleep records')).toBeVisible()
    expect(screen.getByText('7 h')).toBeVisible()
    const singleCaveat = screen.getByText(sleepCaveat)
    expect(singleCaveat).toBeVisible()
    expect(singleCaveat).toHaveClass('text-xs', 'leading-[1.125rem]')
    expect(screen.queryByText(/Records started on|Some days may have no records\./i)).toBeNull()
    view.unmount()

    // Fallback table shows unit, coverage ahead of tabulated readings, and disclosure under the table.
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
    render(<TrendChart data={sparseDaily} narrative={SLEEP_CANONICAL_NOTE} />, {
      onCaughtError: vi.fn(),
    })
    const table = await screen.findByRole('table', {
      name: 'Sleep records · daily (1–10 Jun 2026)',
    })
    const fbCoverage = screen.getByText('Records started on 2 of 10 days.')
    const fbCaveat = screen.getByText(sleepCaveat)
    expect(screen.getAllByText('hours')).toHaveLength(1)
    expect(screen.getByText('hours')).toBeVisible()
    expect(follows(fbCoverage, table)).toBe(true)
    expect(follows(table, fbCaveat)).toBe(true)
    expect(within(table).getByRole('cell', { name: '7 h' })).toBeInTheDocument()
    expect(within(table).getAllByRole('cell', { name: '—' })).toHaveLength(8)
  })

  it('validates daily sleep coverage for duplicates, ranges, and invalid values', async () => {
    const validZero = sleepCountChart(
      'day',
      ['2026-06-08', '2026-06-09'],
      ['2026-06-08', 0],
      ['2026-06-09', null],
    )
    expect(sleepDailyRecordCoverage(validZero, { start: '2026-06-08', end: '2026-06-09' })).toBe(
      'Records started on 1 of 2 days.',
    )

    const interiorDuplicate = sleepCountChart(
      'day',
      ['2026-06-01', '2026-06-04'],
      ['2026-06-01', 7.5],
      ['2026-06-02', null],
      ['2026-06-02', null],
      ['2026-06-04', 7],
    )
    expect(
      sleepDailyRecordCoverage(interiorDuplicate, { start: '2026-06-01', end: '2026-06-04' }),
    ).toBeNull()

    expect(
      sleepDailyRecordCoverage(validZero, { start: '2026-06-08', end: '2026-06-10' }),
    ).toBeNull()
    expect(sleepDailyRecordCoverage(validZero, null)).toBeNull()
    expect(
      sleepDailyRecordCoverage(
        sleepCountChart('day', null, ['2026-06-08', 0], ['2026-06-09', null]),
        { start: '2026-06-08', end: '2026-06-09' },
      ),
    ).toBeNull()
    expect(
      sleepDailyRecordCoverage(
        sleepCountChart('day', ['2026-06-08', '2026-06-08'], ['2026-06-08', 7]),
        { start: '2026-06-08', end: '2026-06-08' },
      ),
    ).toBeNull()
    expect(
      sleepDailyRecordCoverage(
        sleepCountChart(
          'day',
          ['2026-06-08', '2026-06-09'],
          ['2026-06-08', null],
          ['2026-06-09', null],
        ),
        { start: '2026-06-08', end: '2026-06-09' },
      ),
    ).toBeNull()
    expect(
      sleepDailyRecordCoverage(
        sleepCountChart(
          'day',
          ['0001-01-01', '0001-01-02'],
          ['0001-01-01', 7],
          ['0001-01-02', null],
        ),
        { start: '0001-01-01', end: '0001-01-02' },
      ),
    ).toBeNull()
    expect(
      sleepDailyRecordCoverage(
        sleepCountChart(
          'day',
          ['2026-06-08', '2026-06-09'],
          ['2026-06-08', Number.NaN],
          ['2026-06-09', 7],
        ),
        { start: '2026-06-08', end: '2026-06-09' },
      ),
    ).toBeNull()

    const negativeDaily = sleepCountChart(
      'day',
      ['2026-06-08', '2026-06-10'],
      ['2026-06-08', -1],
      ['2026-06-09', null],
      ['2026-06-10', 7],
    )
    expect(
      sleepDailyRecordCoverage(negativeDaily, { start: '2026-06-08', end: '2026-06-10' }),
    ).toBeNull()

    render(<TrendChart data={negativeDaily} narrative={SLEEP_CANONICAL_NOTE} />)
    const slider = await screen.findByRole('slider', { name: /Sleep records · daily/i })
    expect(screen.queryByText(/Records started on/i)).not.toBeInTheDocument()
    const caveat = screen.getByText(/Some days may have no records\./i)
    expect(caveat).toBeVisible()
    expect(slider).toHaveAttribute('aria-describedby', caveat.id)
  })

  it('links sleep slider to existing lead coverage and caveat safely', async () => {
    const user = userEvent.setup()
    const sleepCaveat =
      'Records are grouped by start date and can include time awake or in bed. This does not measure time asleep.'
    const sparseDaily = sleepCountChart(
      'day',
      ['2026-06-01', '2026-06-10'],
      ['2026-06-01', null],
      ['2026-06-02', null],
      ['2026-06-03', null],
      ['2026-06-04', null],
      ['2026-06-05', 7.5],
      ['2026-06-06', null],
      ['2026-06-07', null],
      ['2026-06-08', 7],
      ['2026-06-09', null],
      ['2026-06-10', null],
    )

    const view = render(<TrendChart data={sparseDaily} narrative={SLEEP_CANONICAL_NOTE} />)
    const slider = await screen.findByRole('slider', { name: /Sleep records · daily/i })
    const coverage = screen.getByText('Records started on 2 of 10 days.')
    const caveat = screen.getByText(sleepCaveat)
    const ids = (slider.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean)

    expect(ids).toEqual([coverage.id, caveat.id])
    for (const id of ids) expect(document.getElementById(id)).not.toBeNull()
    expect(slider).toHaveAccessibleDescription(`Records started on 2 of 10 days. ${sleepCaveat}`)
    expect(text(slider)).toBe('8 Jun 2026: 7 h')
    expect(screen.getByRole('status')).toHaveTextContent('')

    slider.focus()
    await user.keyboard('{ArrowLeft}')
    expect(slider).toHaveFocus()
    expect(text(slider)).toBe('7 Jun 2026: No records')
    expect(screen.getByRole('status')).toHaveTextContent('')

    await user.click(screen.getByRole('button', { name: 'Next period' }))
    expect(text(slider)).toBe('8 Jun 2026: 7 h')
    expect(screen.getByRole('status')).toHaveTextContent('8 Jun 2026: 7 h')

    // Custom sleep narrative omits the default caveat, leaving only the existing coverage ID.
    view.rerender(<TrendChart data={sparseDaily} narrative="Custom sleep note." />)
    const customCoverage = screen.getByText('Records started on 2 of 10 days.')
    expect(slider).toHaveAttribute('aria-describedby', customCoverage.id)
    expect(slider).toHaveAccessibleDescription('Records started on 2 of 10 days.')

    // Unbounded daily sleep omits coverage, leaving only the existing caveat ID.
    view.rerender(
      <TrendChart
        data={sleepCountChart('day', null, ['2026-06-05', 7.5], ['2026-06-08', 7])}
        narrative={SLEEP_CANONICAL_NOTE}
      />,
    )
    const unboundedCaveat = screen.getByText(`${sleepCaveat} Some days may have no records.`)
    expect(slider).toHaveAttribute('aria-describedby', unboundedCaveat.id)
    expect(slider).toHaveAccessibleDescription(`${sleepCaveat} Some days may have no records.`)

    // Non-sleep Chat charts keep no aria-describedby on the slider.
    view.rerender(
      <TrendChart
        data={chart(
          pts(['2026-06-08', 8100], ['2026-06-09', 9400]),
          'count',
          'day',
          'Steps Trend',
          { metric_label: 'Steps', start_date: '2026-06-08', end_date: '2026-06-09' },
        )}
        narrative="Steps were recorded on all 2 days."
      />,
    )
    const stepsSlider = await screen.findByRole('slider', { name: /Steps Trend/i })
    expect(stepsSlider).not.toHaveAttribute('aria-describedby')
    view.unmount()

    // Preserves externalDescribedBy and presentation.note; leaves dashboard unchanged.
    const combo = render(
      <div>
        <p id="ext-desc">External summary.</p>
        <LazyTrendLine
          series={pts(['2026-W23', 10], ['2026-W24', 12])}
          metricLabel="Workouts"
          metricUnit="count"
          title="Weekly volume"
          presentation={{
            note: 'Selection skips weeks without workouts.',
            chatLayout: { externalDescribedBy: 'ext-desc' },
          }}
        />
      </div>,
    )
    const comboSlider = await screen.findByRole('slider', { name: /Weekly volume/i })
    const noteEl = screen.getByText('Selection skips weeks without workouts.')
    expect(comboSlider).toHaveAttribute('aria-describedby', `ext-desc ${noteEl.id}`)
    expect(comboSlider).toHaveAccessibleDescription(
      'External summary. Selection skips weeks without workouts.',
    )

    combo.rerender(
      <LazyTrendLine
        series={pts(['2026-W23', 10], ['2026-W24', 12])}
        metricLabel="Workouts"
        metricUnit="count"
        title="Weekly volume"
        dashboardMetric="steps"
        presentation={{
          note: 'Selection skips weeks without workouts.',
          chatLayout: { externalDescribedBy: 'ext-desc' },
        }}
      />,
    )
    const dashSlider = await screen.findByRole('slider', { name: /Weekly volume/i })
    const dashNote = screen.getByText('Selection skips weeks without workouts.')
    expect(dashSlider).toHaveAttribute('aria-describedby', dashNote.id)
    expect(dashSlider).toHaveAccessibleDescription('Selection skips weeks without workouts.')
  })

  it('distinguishes Chat active point date from period caption across states', async () => {
    const user = userEvent.setup()
    const data = chart(
      pts(['2026-06-07', 0], ['2026-06-08', null], ['2026-06-09', 9400], ['2026-06-10', 10100]),
      'count',
      'day',
      'Steps Trend',
      { metric_label: 'Steps', start_date: '2026-06-07', end_date: '2026-06-10' },
    )
    const view = render(<TrendChart data={data} narrative="Steps were recorded on 3 of 4 days." />)
    const slider = await screen.findByRole('slider', { name: /Steps Trend/i })

    const scope = screen.getByText('7–10 Jun 2026')
    const dateSlot = view.container.querySelector('.tti-chat-trend-date-slot')!

    expect(scope).toHaveClass('tti-chat-trend-scope', 'tti-answer-meta')
    expect(scope).not.toHaveClass(
      'tti-chat-trend-date-slot',
      'tti-chat-trend-date-measured',
      'tti-chat-trend-date-gap',
    )

    expect(dateSlot).toHaveTextContent('10 Jun 2026')
    expect(dateSlot).toHaveAttribute('data-reserve', '10 Jun 2026')
    expect(dateSlot).toHaveClass(
      'tti-chat-trend-date-measured',
      'tabular-nums',
      'font-medium',
      'text-[#0f5c52]',
    )
    expect(dateSlot).not.toHaveClass('tti-chat-trend-date-gap', 'font-normal', 'text-[#5c615d]')
    expect(text(slider)).toBe('10 Jun 2026: 10,100 steps')

    slider.focus()
    await user.keyboard('{Home}')
    expect(slider).toHaveFocus()
    expect(dateSlot).toHaveTextContent('7 Jun 2026')
    expect(dateSlot).toHaveAttribute('data-reserve', '10 Jun 2026')
    expect(screen.queryByText('10 Jun 2026')).not.toBeInTheDocument()
    expect(dateSlot).toHaveClass('tti-chat-trend-date-measured', 'text-[#0f5c52]')
    expect(dateSlot).not.toHaveClass('tti-chat-trend-date-gap', 'text-[#3f4440]')
    expect(text(slider)).toBe('7 Jun 2026: 0 steps')

    await user.keyboard('{ArrowRight}')
    expect(slider).toHaveFocus()
    expect(dateSlot).toHaveTextContent('8 Jun 2026')
    expect(dateSlot).toHaveClass(
      'tti-chat-trend-date-gap',
      'tabular-nums',
      'font-medium',
      'text-[#3f4440]',
    )
    expect(dateSlot).not.toHaveClass('tti-chat-trend-date-measured', 'text-[#0f5c52]')
    expect(text(slider)).toBe('8 Jun 2026: No reading')
    expect(screen.getByText('7–10 Jun 2026')).toBeVisible()

    await user.keyboard('{End}')
    expect(slider).toHaveFocus()
    expect(dateSlot).toHaveTextContent('10 Jun 2026')
    expect(dateSlot).toHaveClass('tti-chat-trend-date-measured', 'text-[#0f5c52]')
    expect(dateSlot).not.toHaveClass('tti-chat-trend-date-gap', 'text-[#3f4440]')
    expect(text(slider)).toBe('10 Jun 2026: 10,100 steps')

    view.rerender(
      <LazyTrendLine
        series={data.series}
        metricLabel="Steps"
        metricUnit="count"
        title="Steps Trend"
        dashboardMetric="steps"
      />,
    )
    await screen.findByRole('slider', { name: /Steps Trend/i })
    expect(view.container.querySelector('.tti-chat-trend-date-slot')).toBeNull()
    expect(view.container.querySelector('.tti-chat-trend-date-measured')).toBeNull()
    expect(view.container.querySelector('.tti-chat-trend-date-gap')).toBeNull()
  })

  it('scales Chat canvas axes and height at inflated root, restores on zoom out, and leaves Dashboard at 12px', async () => {
    vi.stubGlobal('devicePixelRatio', 2)
    env = setupCanvas(230)
    const stepsSeries = daily('2026-06-01', 10, (i) => 5400 + ((i * 1900) % 7200))
    const data = chart(stepsSeries, 'count', 'day', 'Steps Trend', {
      metric_label: 'Steps',
      start_date: '2026-06-01',
      end_date: '2026-06-10',
    })

    const view = render(<TrendChart data={data} narrative="Steps were recorded on all 10 days." />)
    const slider = await screen.findByRole('slider', { name: /Steps Trend/i })
    const canvas = view.container.querySelector('canvas')!

    // Default 16px root keeps 12px axes and 200px narrow CSS height.
    await waitFor(() => expect(env.lastFont.startsWith('12px ')).toBe(true))
    expect([canvas.width, canvas.height]).toEqual([460, 400])

    // Inflating root to 32px at 230px scales Chat axes to 16px and reserves height for labels.
    env.setRootFontSize(32)
    await waitFor(() => expect(env.lastFont.startsWith('16px ')).toBe(true))
    expect(canvas.height).toBeGreaterThan(400)
    expect(canvas.width).toBe(460)
    expect(env.texts).toContain('0')
    expect(env.texts).toContain('Jun 1')
    expect(env.texts).toContain('Jun 10')
    expect(env.texts.some((t) => t.includes('…'))).toBe(false)
    expect(env.texts.filter((t) => t.startsWith('Jun '))).toEqual(['Jun 1', 'Jun 10'])
    const cssHeight = canvas.height / 2
    for (const call of env.textCalls) {
      const px = Number.parseFloat(call.font)
      if (call.baseline === 'middle') {
        expect(call.y - px / 2).toBeGreaterThanOrEqual(0)
        expect(call.y + px / 2).toBeLessThanOrEqual(cssHeight)
      } else {
        expect(call.y).toBeGreaterThanOrEqual(0)
        expect(call.y + px).toBeLessThanOrEqual(cssHeight)
      }
    }

    // Pointer hit-testing stays aligned with recomputed scaled xs.
    scrub(slider, 'pointerdown', 72)
    expect(text(slider)).toContain('1 Jun 2026')
    scrub(slider, 'pointerdown', 218)
    expect(text(slider)).toContain('10 Jun 2026')

    // Wider plot at 32px root scales further (18-20px).
    env.resize(360)
    await waitFor(() => expect(Number.parseFloat(env.lastFont)).toBeGreaterThanOrEqual(18))
    expect(canvas.width).toBe(720)
    expect(canvas.height).toBeGreaterThan(464)

    // Zooming back out to 16px and restoring width reverts to exact 12px default without reload.
    env.setRootFontSize(16)
    env.resize(640)
    await waitFor(() => expect(env.lastFont.startsWith('12px ')).toBe(true))
    expect([canvas.width, canvas.height]).toEqual([1280, 464])
    view.unmount()

    // Dashboard charts remain at 12px and default height even when root font size is 32px.
    env = setupCanvas(230)
    document.documentElement.style.fontSize = '32px'
    const dash = render(
      <LazyTrendLine
        series={stepsSeries}
        metricLabel="Steps"
        metricUnit="count"
        title="Steps"
        dashboardMetric="steps"
      />,
    )
    await screen.findByRole('slider', { name: /Steps/i })
    const dashCanvas = dash.container.querySelector('canvas')!
    await waitFor(() => expect(env.lastFont.startsWith('12px ')).toBe(true))
    expect([dashCanvas.width, dashCanvas.height]).toEqual([460, 400])
  })

  it('reuses an existing app rem probe without mutating document.body and cleans up on unmount', async () => {
    env = setupCanvas(230)
    const bodyChildrenBefore = document.body.children.length
    const stepsSeries = daily('2026-06-01', 10, (i) => 5400 + ((i * 1900) % 7200))
    const data = chart(stepsSeries, 'count', 'day', 'Steps Trend', {
      metric_label: 'Steps',
      start_date: '2026-06-01',
      end_date: '2026-06-10',
    })

    const view = render(
      <div>
        <span aria-hidden="true" className="tti-app-rem-probe" />
        <TrendChart data={data} />
        <TrendChart data={data} />
      </div>,
    )
    const sliders = await screen.findAllByRole('slider', { name: /Steps Trend/i })
    expect(sliders).toHaveLength(2)
    // Only the render root was added to document.body; no imperative body probes or per-card probes.
    expect(document.body.children).toHaveLength(bodyChildrenBefore + 1)
    const appProbe = view.container.querySelector('span[aria-hidden="true"]')!
    const nonSliderTargets = env
      .observedTargets()
      .filter((el) => el.getAttribute('role') !== 'slider')
    expect(nonSliderTargets).toEqual([appProbe, appProbe])

    env.setRootFontSize(32)
    await waitFor(() => expect(env.lastFont.startsWith('16px ')).toBe(true))
    env.setRootFontSize(16)
    await waitFor(() => expect(env.lastFont.startsWith('12px ')).toBe(true))

    view.unmount()
    expect(env.observedTargets()).toEqual([])
  })

  it('preserves cross-year endpoints, long ticks, negative zero-baseline ticks, and sub-hour ticks at 230px', async () => {
    env = setupCanvas(230)
    document.documentElement.style.fontSize = '32px'
    const yearSpan = daily('2025-12-27', 10, (i) => 6000 + i * 400)
    const data = chart(yearSpan, 'count', 'day', 'Steps Trend', {
      metric_label: 'Steps',
      start_date: '2025-12-27',
      end_date: '2026-01-05',
    })

    const view = render(<TrendChart data={data} />)
    await screen.findByRole('slider', { name: /Steps Trend/i })
    await waitFor(() => expect(env.texts).toContain("Dec 27 '25"))
    expect(env.texts).toContain("Jan 5 '26")
    expect(env.texts).toContain('0')
    expect(env.texts.some((t) => t.includes('…'))).toBe(false)
    const drawnPx = Number.parseFloat(env.lastFont)
    expect(drawnPx).toBeGreaterThanOrEqual(14)
    const scale = drawnPx / 12
    const start = env.textCalls.find((c) => c.text === "Dec 27 '25")!
    const end = env.textCalls.find((c) => c.text === "Jan 5 '26")!
    expect(start.x).toBeGreaterThanOrEqual(4)
    expect(end.x).toBeLessThanOrEqual(226)
    expect(start.x + start.text.length * 7 * scale + 12).toBeLessThanOrEqual(
      end.x - end.text.length * 7 * scale,
    )

    // Ultra-narrow 180px steps font down cleanly rather than clipping or dropping year endpoints.
    env.resize(180)
    await waitFor(() => expect(env.lastFont.startsWith('12px ')).toBe(true))
    expect(env.texts).toContain("Dec 27 '25")
    expect(env.texts).toContain("Jan 5 '26")
    expect(env.texts.some((t) => t.includes('…'))).toBe(false)

    // Long Y-tick labels at 230px step down cleanly without ellipsizing.
    env.resize(230)
    const longTicks = chart(
      daily('2026-06-01', 6, (i) => (i + 1) * 2_000_000),
      'count',
      'day',
      'Steps Trend',
      { metric_label: 'Steps', start_date: '2026-06-01', end_date: '2026-06-06' },
    )
    view.rerender(<TrendChart data={longTicks} />)
    await waitFor(() => expect(env.texts).toContain('15,000,000'))
    expect(env.texts).toContain('0')
    expect(env.texts).toContain('Jun 1')
    expect(env.texts).toContain('Jun 6')
    expect(env.texts.some((t) => t.includes('…'))).toBe(false)
    expect(Number.parseFloat(env.lastFont)).toBe(14)

    // Sub-hour sleep ticks at 230px keep fractional y-ticks clear and hours unit visible.
    const subHour = sleepCountChart(
      'day',
      ['2026-06-01', '2026-06-04'],
      ['2026-06-01', 0.25],
      ['2026-06-02', null],
      ['2026-06-03', 0.42],
      ['2026-06-04', null],
    )
    view.rerender(<TrendChart data={subHour} narrative={SLEEP_CANONICAL_NOTE} />)
    await waitFor(() => expect(env.texts).toContain('0.5'))
    expect(env.texts).toContain('0')
    expect(screen.getAllByText('hours')).toHaveLength(1)
    view.unmount()

    // Direct draw regression: negative-to-positive ticks on tight height with stale textBaseline.
    const negSeries = pts(['2026-06-01', -18], ['2026-06-02', 0], ['2026-06-03', 26])
    const negTrend = prepareTrend(negSeries, 'points')
    const ctx = env.ctx()
    ctx.textBaseline = 'top'
    const xs = drawTrendCanvas(ctx, negTrend, 1, 230, 120, 1, { rootFontSize: 32 })
    expect(xs).toHaveLength(3)
    const yCalls = env.textCalls.filter((c) => c.baseline === 'middle')
    const yTexts = yCalls.map((c) => c.text)
    expect(yTexts[0]).toBe(negTrend.yScale!.ticks[0]!.label)
    expect(yTexts[yTexts.length - 1]).toBe(
      negTrend.yScale!.ticks[negTrend.yScale!.ticks.length - 1]!.label,
    )
    expect(yTexts).toContain('0')
    for (let i = 1; i < yCalls.length; i += 1) {
      expect(yCalls[i - 1]!.y - yCalls[i]!.y).toBeGreaterThanOrEqual(20)
    }
    const xCalls = env.textCalls.filter((c) => c.baseline === 'top')
    expect(xCalls.map((c) => c.text)).toEqual(['Jun 1', 'Jun 3', 'Jun 2'])
    const xSpans = xCalls
      .map((c) => {
        const w = c.text.length * 7 * (Number.parseFloat(c.font) / 12)
        const left = c.align === 'left' ? c.x : c.align === 'right' ? c.x - w : c.x - w / 2
        return { left, right: left + w }
      })
      .sort((a, b) => a.left - b.left)
    for (let i = 1; i < xSpans.length; i += 1) {
      expect(xSpans[i]!.left - xSpans[i - 1]!.right).toBeGreaterThanOrEqual(16)
    }
    for (const c of xCalls) {
      expect(c.y + Number.parseFloat(c.font)).toBeLessThanOrEqual(120)
    }
  })

  it('anchors Chat sleep hours unit, keeps fallback and all-missing units visible, and keeps title and partial-week readout intact', async () => {
    const user = userEvent.setup()
    env = setupCanvas(230)
    document.documentElement.style.fontSize = '32px'
    const sparseDaily = sleepCountChart(
      'day',
      ['2026-06-01', '2026-06-10'],
      ['2026-06-01', null],
      ['2026-06-02', null],
      ['2026-06-03', null],
      ['2026-06-04', null],
      ['2026-06-05', 7.5],
      ['2026-06-06', null],
      ['2026-06-07', null],
      ['2026-06-08', 7],
      ['2026-06-09', null],
      ['2026-06-10', null],
    )

    const view = render(<TrendChart data={sparseDaily} narrative={SLEEP_CANONICAL_NOTE} />)
    const slider = await screen.findByRole('slider', { name: /Sleep records · daily/i })
    const heading = screen.getByRole('heading', { name: 'Sleep records · daily' })
    const figure = view.container.querySelector('figure')!
    const hoursLabels = screen.getAllByText('hours')

    expect(heading).toHaveTextContent('Sleep records · daily')
    expect(heading.textContent).toBe('Sleep records · daily')
    expect(heading.querySelector('.whitespace-nowrap')?.textContent).toBe('· daily')
    expect(hoursLabels).toHaveLength(1)
    expect(figure.contains(hoursLabels[0]!)).toBe(true)
    expect(heading.contains(hoursLabels[0]!)).toBe(false)
    await waitFor(() => expect(env.lastFont.startsWith('16px ')).toBe(true))
    expect(env.texts).toContain('0')
    expect(env.texts).toContain('8')
    expect(env.texts).toContain('Jun 1')
    expect(env.texts).toContain('Jun 10')
    expect(text(slider)).toBe('8 Jun 2026: 7 h')

    const nextButton = screen.getByRole('button', { name: 'Next period' })
    await user.click(nextButton)
    expect(text(slider)).toBe('9 Jun 2026: No records')

    await user.click(nextButton)
    expect(text(slider)).toBe('10 Jun 2026: No records')
    expect(nextButton).toHaveAttribute('aria-disabled', 'true')

    // Partial-week sleep keeps visible date structurally aligned with its reserved string.
    const partialWeekly = sleepCountChart(
      'week',
      ['2026-06-05', '2026-06-09'],
      ['2026-W23', 7.5],
      ['2026-W24', 7],
    )
    view.rerender(<TrendChart data={partialWeekly} narrative={SLEEP_CANONICAL_NOTE} />)
    const weekSlider = await screen.findByRole('slider', { name: /Sleep records · weekly totals/i })
    expect(text(weekSlider)).toBe('8–9 Jun 2026 · partial week: 7 h')
    const weekHeading = screen.getByRole('heading', { name: 'Sleep records · weekly totals' })
    expect(weekHeading.textContent).toBe('Sleep records · weekly totals')
    expect(weekHeading.querySelector('.whitespace-nowrap')?.textContent).toBe('· weekly')
    const dateEl = screen.getByText('8–9 Jun 2026 · partial week')
    expect(dateEl.children).toHaveLength(0)
    expect(dateEl.parentElement).toHaveAttribute('data-reserve', '5–7 Jun 2026 · partial week')

    // Custom 10–12 character first words after the separator stay wrappable at 230px / large text.
    const customLongTitle = chart(
      daily('2026-06-01', 4, (i) => 60 + i),
      'bpm',
      'day',
      'Heart rate · Measurements',
      { metric_label: 'Heart rate', start_date: '2026-06-01', end_date: '2026-06-04' },
    )
    view.rerender(<TrendChart data={customLongTitle} />)
    const customHeading = await screen.findByRole('heading', {
      name: 'Heart rate · Measurements',
    })
    expect(customHeading.textContent).toBe('Heart rate · Measurements')
    expect(customHeading.querySelector('.whitespace-nowrap')).toBeNull()
    view.unmount()

    // All-missing / no y-scale hours chart still shows the visible hours unit.
    const allMissing = render(
      <LazyTrendLine
        series={pts(['2026-06-01', null], ['2026-06-02', null])}
        metricLabel="Sleep"
        metricUnit="hours"
        title="Sleep records · daily"
        presentation={{ chatLayout: {} }}
      />,
    )
    await screen.findByRole('slider', { name: /Sleep records · daily/i })
    expect(screen.getAllByText('hours')).toHaveLength(1)
    expect(screen.getByText('hours')).toBeVisible()
    await waitFor(() => expect(env.texts).toContain('No recorded readings'))
    allMissing.unmount()

    // Canvas-unavailable fallback table preserves the visible hours unit without duplication.
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
    render(<TrendChart data={sparseDaily} narrative={SLEEP_CANONICAL_NOTE} />, {
      onCaughtError: vi.fn(),
    })
    await screen.findByRole('table', { name: 'Sleep records · daily (1–10 Jun 2026)' })
    expect(screen.getAllByText('hours')).toHaveLength(1)
    expect(screen.getByText('hours')).toBeVisible()
  })
})
