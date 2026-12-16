import { act, fireEvent, render, screen } from '@testing-library/react'
import RouteExplorer from '@/charts/route-explorer'
import { formatPointReadout, formatSegmentReadout } from '@/charts/route-format'
import { prepareRoute, type RouteProps } from '@/charts/route-projection'

const [PLAY, PAUSE, REPLAY] = ['Play route tour', 'Pause route tour', 'Replay route tour']
const TOUR_BTN = 'button[aria-label$=" route tour"]'

const raf = { now: 1000, id: 1, q: new Map<number, FrameRequestCallback>() }
const stepRaf = (dt = 100, count = 1) => {
  for (let i = 0; i < count; i += 1) {
    raf.now += dt
    act(() => {
      for (const [id, cb] of Array.from(raf.q)) {
        raf.q.delete(id)
        cb(raf.now)
      }
    })
  }
}
const runRaf = (stop: () => boolean, dt = 100) => {
  for (let i = 0; i < 1000 && !stop() && raf.q.size > 0; i += 1) stepRaf(dt)
  return stop()
}

const pts = (...lons: number[]): [number, number][] => lons.map((lon) => [lon, 1])
const line = (n: number): [number, number][] =>
  Array.from({ length: n }, (_, i) => [103 + i * 0.0001, 1])
const mk = (lons: number[], elevations: number[] | null, elapsedSeconds: number[] | null) => ({
  coordinates: pts(...lons),
  elevations,
  elapsedSeconds,
})

const unevenTimed = {
  coordinates: pts(103, 103.005, 103.01, 103.015),
  elevations: [10, 40, 85, 30],
  elapsedSeconds: [0, 80, 90, 100],
} satisfies RouteProps
const stopRoute = mk([103, 103.005, 103.005, 103.01], [15, 55, 55, 30], [0, 30, 150, 180])
const shortTimed = mk([103, 103.00027, 103.00054], [10, 15, 22], [0, 30, 60])

const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
const visible = (text: string) => expect(screen.getByText(text)).toBeVisible()
const slider = () => screen.getByRole('slider', { name: 'Route point' }) as HTMLInputElement
const val = () => slider().valueAsNumber
const aria = () => slider().getAttribute('aria-valuetext') ?? ''
const readout = () => screen.getByTestId('route-readout')
const seg = () => screen.getByTestId('route-segment-readout')
const range = (n: number, step = 1) => Array.from({ length: n }, (_, i) => i * step)
const keys = (...ks: string[]) => {
  ks.forEach((key) => fireEvent.keyDown(slider(), { key }))
  return val()
}
const seek = (v: number) => {
  fireEvent.change(slider(), { target: { value: String(v) } })
  return val()
}

function setup(route: RouteProps) {
  const view = render(<RouteExplorer {...route} />)
  const btn = () => view.container.querySelector<HTMLButtonElement>(TOUR_BTN)!
  const attr = (k: string) => view.container.querySelector('section')!.getAttribute(k)
  const label = () => btn().getAttribute('aria-label')
  const rem = () => Number(btn().querySelector('circle')!.getAttribute('stroke-dashoffset'))
  const start = () => {
    fireEvent.click(btn())
    stepRaf(0)
  }
  return { ...view, attr, btn, label, rem, start }
}

beforeEach(() => {
  Object.assign(raf, { now: 1000, id: 1 })
  raf.q.clear()
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    raf.q.set(raf.id, cb)
    return raf.id++
  })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => {
    raf.q.delete(id)
  })
})
afterEach(() => vi.unstubAllGlobals())

it('validates 2..500 elapsedSeconds arrays, normalizes -0, copies defensively, and rejects malformed inputs', () => {
  const min = prepareRoute(mk([103, 103.005], null, [-0, 12.5]))!
  expect(min.elapsedSeconds).toEqual([0, 12.5])
  expect([Object.is(min.elapsedSeconds![0], 0), min.heights]).toEqual([true, null])

  const t500 = range(500, 2)
  const nan = Number.NaN
  const max = prepareRoute({ coordinates: line(500), elevations: [nan], elapsedSeconds: t500 })!
  t500[1] = 9999
  expect([max.elapsedSeconds?.length, max.elapsedSeconds?.[1], max.heights]).toEqual([500, 2, null])

  const three = pts(103, 103.005, 103.01)
  const sparse = Object.assign([] as number[], { 0: 0, 2: 20 })
  const inf = Number.POSITIVE_INFINITY
  const reject = (bad: unknown, coordinates = three) => {
    const elevations = coordinates.map((_, i) => 10 + i * 5)
    const p = prepareRoute({ coordinates, elevations, elapsedSeconds: bad as number[] | null })!
    expect(p.elapsedSeconds).toBeNull()
    expect(p.heights).toEqual(elevations)
    expect(p.distances).toHaveLength(coordinates.length)
  }
  const rejectAll = (...items: unknown[]) => items.forEach((b) => reject(b))
  rejectAll(null, undefined, '0,10,20', { 0: 0, 1: 10, 2: 20, length: 3 })
  rejectAll(new Float64Array([0, 10, 20]), [0, 10], [0, 10, 20, 30], sparse)
  rejectAll([0, '10', 20], [0, null, 20], [0, nan, 20], [0, 10, inf])
  rejectAll([-inf, 10, 20], [1, 10, 20], [-5, 0, 10], [0, 10, 10], [0, 20, 10])
  reject([0], pts(103))
  reject(range(501), line(501))
})

it('paces the 20 s tour by elapsed time with calm guidance and no extra timing controls', () => {
  const { container, attr, btn, label, rem, start } = setup(unevenTimed)
  expect(attr('data-timed')).toBe('true')
  expect(btn()).toHaveAccessibleDescription('20 s tour · Follows recorded time')
  visible('Drag to rotate. Dashed line shows lowest height.')
  const forbidden = /\b(moving time|pace|km\/h|mph|min\/km|min\/mi|m\/s|bpm)\b/i
  expect(container.textContent).not.toMatch(forbidden)
  const buttonNames = () =>
    screen.getAllByRole('button').map((b) => b.getAttribute('aria-label') || b.textContent)
  const heightControl = 'Height ×5. Use equal height and distance scales'
  expect(buttonNames()).toEqual([
    'Overhead',
    '3D elevation',
    'Expand route',
    heightControl,
    PLAY,
    'Reset route tour',
  ])
  click('Overhead')
  visible('Tap route to inspect GPX height.')
  expect(buttonNames()).toEqual([
    'Overhead',
    '3D elevation',
    'Expand route',
    PLAY,
    'Reset route tour',
  ])
  click('3D elevation')
  expect(buttonNames()).toEqual([
    'Overhead',
    '3D elevation',
    'Expand route',
    heightControl,
    PLAY,
    'Reset route tour',
  ])
  expect([slider().min, slider().max, slider().step]).toEqual(['0', '100', 'any'])
  expect(readout()).toHaveTextContent('Point 1 of 4 · 0:00 elapsed · 0 km · 10 m elevation')
  start()
  stepRaf(100, 60)
  expect(val()).toBe(0)
  expect(rem()).toBeCloseTo(0.7, 2)
  stepRaf(100, 80)
  expect(val()).toBe(80)
  expect(readout()).toHaveTextContent('Point 2 of 4 · 1:20 elapsed')
  expect(runRaf(() => label() === REPLAY)).toBe(true)
  expect([val(), rem()]).toEqual([100, 0])
  expect(readout()).toHaveTextContent('Point 4 of 4 · 1:40 elapsed')
})

it('handles repeated-position stops across keyboard, slider seeks, and playback', () => {
  const { rem, start } = setup(stopRoute)
  for (const [v, text, r] of [
    [30, 'Point 2 of 4 · 0:30 elapsed', 1 - 30 / 180],
    [150, 'Point 3 of 4 · 2:30 elapsed', 1 - 150 / 180],
    [180, 'Point 4 of 4 · 3:00 elapsed', 0],
  ] as const) {
    expect(keys('ArrowRight')).toBe(v)
    expect(readout()).toHaveTextContent(text)
    expect(rem()).toBeCloseTo(r, 3)
  }
  expect([keys('ArrowLeft'), keys('Home'), keys('End')]).toEqual([150, 0, 180])
  expect([seek(140), seek(45)]).toEqual([150, 30])
  keys('Home')
  start()
  stepRaf(100, 80)
  expect(val()).toBe(30)
  stepRaf(100, 40)
  expect(val()).toBe(150)
})

it('supports skip-frame clamping, expand continuity, final-leg resume, replay, seek pause, and reset', () => {
  const { btn, label, rem, start } = setup(
    mk([103, 103.005, 103.01, 103.015], [10, 30, 50, 70], [0, 10, 20, 100]),
  )
  start()
  stepRaf(100)
  const afterOne = rem()
  expect(afterOne).toBeCloseTo(1 - 100 / 20_000, 4)
  stepRaf(10_000)
  expect(afterOne - rem()).toBeCloseTo(100 / 20_000, 4)
  expect(runRaf(() => val() === 100)).toBe(true)
  const midFinal = rem()
  expect(label()).toBe(PAUSE)
  expect(midFinal).toBeGreaterThan(0.1)
  click('Expand route')
  expect(label()).toBe(PAUSE)
  expect(screen.getByRole('dialog', { name: 'Route explorer' })).toBeInTheDocument()
  fireEvent.click(btn())
  expect(label()).toBe(PLAY)
  fireEvent.click(btn())
  expect(val()).toBe(100)
  expect(rem()).toBeCloseTo(midFinal, 4)
  expect(runRaf(() => label() === REPLAY)).toBe(true)
  fireEvent.click(btn())
  expect([label(), val()]).toEqual([PAUSE, 0])
  seek(20)
  expect([label(), val()]).toEqual([PLAY, 20])
  expect(rem()).toBeCloseTo(1 - 20 / 100, 4)
  fireEvent.click(btn())
  click('Reset route tour')
  expect([label(), val(), rem(), raf.q.size]).toEqual([PLAY, 0, 1, 0])
})

it('steps reduced-motion tours in 1 s chunks while keeping opt-in play and keyboard', () => {
  const noop = () => {}
  const mql = { matches: true, addEventListener: noop, removeEventListener: noop }
  vi.stubGlobal('matchMedia', () => mql)
  const { label, rem, start } = setup(stopRoute)
  expect(keys('ArrowRight')).toBe(30)
  keys('Home')
  start()
  stepRaf(100, 9)
  expect(rem()).toBe(1)
  stepRaf(100)
  expect(rem()).toBeCloseTo(1 - 1000 / 20_000, 4)
  expect(runRaf(() => label() === REPLAY)).toBe(true)
})

it('renders compact timed point/segment readouts with net elev. and full accessible elevation', () => {
  setup(stopRoute)
  click('Expand route')
  keys('ArrowRight')
  expect(readout()).toHaveTextContent('Point 2 of 4 · Elapsed 0:30 · 0.6 km · 55 m')
  click('Measure')
  expect(slider()).toHaveFocus()
  expect(seg()).toHaveTextContent(/From 0:30 · GPX track.*Select a second point/)
  expect(seg().textContent).not.toMatch(/reverse/i)
  expect(aria()).toBe(
    'Point 2 of 4 · 0:30 elapsed · 0.6 km · 55 m elevation. Measuring from Point 2 at 0:30 elapsed along the GPX track. Select a second point',
  )
  keys('ArrowRight')
  expect(seg()).toHaveTextContent('0:30 → 2:30 · GPX track 2:00 · 0 m · 0 m net elev.')
  expect(seg().textContent).not.toContain('Point 2')
  expect(aria()).toContain(
    'Segment from Point 2 (0:30 elapsed) to Point 3 (2:30 elapsed), 2:00 elapsed, 0 m estimated from displayed points, 0 m net elevation',
  )
  keys('ArrowRight')
  expect(seg()).toHaveTextContent('0:30 → 3:00 · GPX track 2:30 · 556 m · -25 m net elev.')
  expect(aria()).toContain('-25 m net elevation')
  click('Clear')
  click('Measure')
  keys('ArrowLeft', 'ArrowLeft')
  expect(seg()).toHaveTextContent(
    '3:00 → 0:30 · measured in reverse · GPX track 2:30 · 556 m · +25 m net elev.',
  )
  expect(aria()).toBe(
    'Point 2 of 4 · 0:30 elapsed · 0.6 km · 55 m elevation. Segment measured in reverse from Point 4 (3:00 elapsed) to Point 2 (0:30 elapsed), 2:30 elapsed, 556 m estimated from displayed points, +25 m net elevation',
  )
  click('Clear')
  click('Measure')
  keys('ArrowLeft')
  expect(seg()).toHaveTextContent(
    '0:30 → 0:00 · measured in reverse · GPX track 0:30 · 556 m · -40 m net elev.',
  )
  expect(aria()).toBe(
    'Point 1 of 4 · 0:00 elapsed · 0 km · 15 m elevation. Segment measured in reverse from Point 2 (0:30 elapsed) to Point 1 (0:00 elapsed), 0:30 elapsed, 556 m estimated from displayed points, -40 m net elevation',
  )
})

it('formats sub-second, multi-hour, missing-height, and metres readouts without untimed regressions', () => {
  const sub = prepareRoute(mk([103, 103.000001, 103.01], null, [0, 0.2, 360_781]))!
  const pSub = formatPointReadout(sub, 2)
  expect([pSub.label, pSub.value]).toEqual(['Point 3 of 3 · Elapsed', ['100:13:01', '1.1 km']])
  expect(pSub.accessible).toBe('Point 3 of 3 · 100:13:01 elapsed · 1.1 km')
  const sSub = formatSegmentReadout(sub, 0, 1)
  expect([sSub.label, sSub.value]).toEqual(['0:00 → <1 s · GPX track', ['<1 s', '<1 m']])
  expect(sSub.accessible).toBe(
    'Segment from Point 1 (0:00 elapsed) to Point 2 (<1 s elapsed), <1 s elapsed, <1 m estimated from displayed points',
  )
  expect(formatSegmentReadout(sub, 0, 2).accessible).not.toMatch(/net elevation/i)
  const sSubRev = formatSegmentReadout(sub, 1, 0)
  expect([sSubRev.label, sSubRev.value]).toEqual([
    '<1 s → 0:00 · measured in reverse · GPX track',
    ['<1 s', '<1 m'],
  ])
  expect(sSubRev.accessible).toBe(
    'Segment measured in reverse from Point 2 (<1 s elapsed) to Point 1 (0:00 elapsed), <1 s elapsed, <1 m estimated from displayed points',
  )
  expect(formatSegmentReadout(sub, 2, 0).accessible).not.toMatch(/net elevation/i)
  const timedSource = prepareRoute({ ...stopRoute, trackDistances: [0, 620, 620, 1240] })!
  expect(formatSegmentReadout(timedSource, 1, 1).accessible).toBe(
    'Measuring from Point 2 at 0:30 elapsed along the recorded GPX track. Select a second point',
  )
  expect(formatSegmentReadout(timedSource, 1, 2).accessible).toBe(
    'Segment from Point 2 (0:30 elapsed) to Point 3 (2:30 elapsed), 2:00 elapsed, 0 m along the recorded GPX track, 0 m net elevation',
  )
  expect(formatSegmentReadout(timedSource, 1, 3).accessible).toBe(
    'Segment from Point 2 (0:30 elapsed) to Point 4 (3:00 elapsed), 2:30 elapsed, 620 m along the recorded GPX track, -25 m net elevation',
  )
  expect(formatSegmentReadout(timedSource, 2, 1)).toEqual({
    label: '2:30 → 0:30 · measured in reverse · GPX track',
    value: ['2:00', '0 m', '0 m net elev.'],
    accessible:
      'Segment measured in reverse from Point 3 (2:30 elapsed) to Point 2 (0:30 elapsed), 2:00 elapsed, 0 m along the recorded GPX track, 0 m net elevation',
  })
  expect(formatSegmentReadout(timedSource, 3, 1)).toEqual({
    label: '3:00 → 0:30 · measured in reverse · GPX track',
    value: ['2:30', '620 m', '+25 m net elev.'],
    accessible:
      'Segment measured in reverse from Point 4 (3:00 elapsed) to Point 2 (0:30 elapsed), 2:30 elapsed, 620 m along the recorded GPX track, +25 m net elevation',
  })
  expect(formatSegmentReadout(timedSource, 1, 0)).toEqual({
    label: '0:30 → 0:00 · measured in reverse · GPX track',
    value: ['0:30', '620 m', '-40 m net elev.'],
    accessible:
      'Segment measured in reverse from Point 2 (0:30 elapsed) to Point 1 (0:00 elapsed), 0:30 elapsed, 620 m along the recorded GPX track, -40 m net elevation',
  })
  const pTimed = formatPointReadout(prepareRoute(shortTimed)!, 1)
  expect(pTimed.label).toBe('Point 2 of 3 · Elapsed')
  expect(pTimed.value).toEqual(['0:30', '30 m', '15 m elev.'])
  expect(pTimed.accessible).toBe('Point 2 of 3 · 0:30 elapsed · 30 m · 15 m elevation')
  const pUntimed = formatPointReadout(prepareRoute({ ...shortTimed, elapsedSeconds: null })!, 1)
  expect([pUntimed.label, pUntimed.value]).toEqual(['Point 2 of 3', ['30 m', '15 m']])
  expect(pUntimed.accessible).toBe('Point 2 of 3 · 30 m · 15 m')
  setup(shortTimed)
  click('Expand route')
  keys('ArrowRight')
  click('Measure')
  expect(aria()).toContain('30 m · 15 m elevation. Measuring from Point 2 at 0:30 elapsed')
  expect(aria()).not.toContain('..')
})

it('resets across timed/untimed switches and preserves missing-height and stationary fallbacks', () => {
  const { container, attr, rerender, label, start } = setup(stopRoute)
  start()
  stepRaf(100, 20)
  expect(raf.q.size).toBeGreaterThan(0)
  rerender(<RouteExplorer {...unevenTimed} elapsedSeconds={null} />)
  expect([attr('data-timed'), label(), val(), raf.q.size]).toEqual([null, PLAY, 0, 0])
  expect([slider().max, slider().step]).toEqual(['3', '1'])
  expect(readout().textContent).not.toMatch(/elapsed/i)
  visible('Tour by distance. Timing is illustrative.')
  visible('Drag to rotate. The dashed line shows the GPX track at its lowest elevation.')
  const show = (p: RouteProps) => rerender(<RouteExplorer {...p} />)
  show({ coordinates: unevenTimed.coordinates, elevations: null, elapsedSeconds: [0, 10, 10, 20] })
  expect([attr('data-timed'), attr('data-has-profile')]).toEqual([null, 'false'])
  expect(container.querySelector('.route-explorer-profile')).toBeNull()
  visible('The profile and 3D view need a recorded GPX height at every point.')
  rerender(
    <RouteExplorer
      coordinates={unevenTimed.coordinates}
      elevations={null}
      elapsedSeconds={unevenTimed.elapsedSeconds}
    />,
  )
  expect([attr('data-timed'), attr('data-has-profile')]).toEqual(['true', 'true'])
  expect(container.querySelector('.route-explorer-profile')).not.toBeNull()
  visible('3D view needs a GPX height at every point.')
  expect(readout()).toHaveTextContent('Point 1 of 4 · 0:00 elapsed')
  show(mk([103, 103, 103], null, [0, 45, 90]))
  expect([container.querySelector(TOUR_BTN), attr('data-has-profile')]).toEqual([null, 'false'])
  expect(readout()).toHaveTextContent('Point 1 of 3 · 0:00 elapsed · 0 m')
  keys('ArrowRight')
  expect(readout()).toHaveTextContent('Point 2 of 3 · 0:45 elapsed · 0 m')
})
