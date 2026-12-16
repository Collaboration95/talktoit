import { act, fireEvent, render, screen } from '@testing-library/react'
import RouteExplorer from '@/charts/route-explorer'
import { fmtCoord, formatPointReadout } from '@/charts/route-format'
import { prepareRoute, projectRoute, type RouteProps } from '@/charts/route-projection'

const PLAY = 'Play route tour'
const PAUSE = 'Pause route tour'
const REPLAY = 'Replay route tour'
const TOUR_BTN = 'button[aria-label$=" route tour"]'

const line = (
  lons: number[],
  elevations: number[] | null = lons.map((_, i) => 10 + i * 8),
  lat = 1,
): RouteProps => ({ coordinates: lons.map((lon) => [lon, lat]), elevations })
const hilly: RouteProps = {
  coordinates: Array.from({ length: 6 }, (_, i) => [103 + i * 0.004, 1 + (i % 2) * 0.003]),
  elevations: [12, 48, 95, 62, 118, 34],
}
const uneven = line([...Array.from({ length: 8 }, (_, i) => 103 + i * 0.0002), 103.018, 103.036])
const repeated = line([103, 103, 103.006, 103.006, 103.006, 103.012, 103.018, 103.018])

const raf = { now: 1000, id: 1, cancelled: 0, q: new Map<number, FrameRequestCallback>() }
const stepRaf = (dt = 100) => {
  raf.now += dt
  act(() => {
    for (const [id, cb] of Array.from(raf.q)) {
      raf.q.delete(id)
      cb(raf.now)
    }
  })
}
const runRaf = (stop: () => boolean, dt = 100, onFrame?: (ms: number) => void) => {
  const start = raf.now
  for (let i = 0; i < 1000 && !stop() && raf.q.size > 0; i += 1) {
    stepRaf(dt)
    onFrame?.(raf.now - start)
  }
  return { matched: stop(), elapsedMs: raf.now - start }
}

function mockMotion(matches: boolean) {
  const fns = new Set<(e: MediaQueryListEvent) => void>()
  const mql = {
    matches,
    media: '(prefers-reduced-motion: reduce)',
    addEventListener: (_: string, fn: (e: MediaQueryListEvent) => void) => fns.add(fn),
    removeEventListener: (_: string, fn: (e: MediaQueryListEvent) => void) => fns.delete(fn),
  }
  const match = (q: string) => (q.includes('reduce') ? mql : { ...mql, matches: false })
  vi.stubGlobal('matchMedia', match)
  return (next: boolean) => {
    mql.matches = next
    act(() => fns.forEach((fn) => fn({ matches: next } as MediaQueryListEvent)))
  }
}

const setHidden = (hidden: boolean) => {
  const c = (value: unknown) => ({ configurable: true, value })
  Object.defineProperties(document, {
    hidden: c(hidden),
    visibilityState: c(hidden ? 'hidden' : 'visible'),
  })
  act(() => void document.dispatchEvent(new Event('visibilitychange')))
}

const readoutFor = (route: RouteProps, i: number) =>
  formatPointReadout(prepareRoute(route)!, i).accessible

function mockSvgRect(svg: Element, width: number, height: number) {
  vi.spyOn(svg, 'getBoundingClientRect').mockReturnValue({
    x: 0,
    y: 0,
    left: 0,
    top: 0,
    right: width,
    bottom: height,
    width,
    height,
    toJSON: () => ({}),
  })
}

function touch(
  target: Element,
  type: 'pointerdown' | 'pointermove' | 'pointerup' | 'pointercancel' | 'lostpointercapture',
  pointerId: number,
  clientX: number,
  clientY: number,
  isPrimary = true,
) {
  const buttons = type === 'pointerdown' || type === 'pointermove' ? 1 : 0
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX, clientY, buttons })
  Object.defineProperties(event, {
    pointerId: { value: pointerId },
    pointerType: { value: 'touch' },
    isPrimary: { value: isPrimary },
  })
  fireEvent(target, event)
}

function setup(route: RouteProps) {
  const view = render(<RouteExplorer {...route} />)
  const q = <T extends Element>(s: string) => view.container.querySelector<T>(s)!
  const slider = q<HTMLInputElement>('input[aria-label="Route point"]')
  const btn = () => q<HTMLButtonElement>(TOUR_BTN)
  const label = () => btn().getAttribute('aria-label')
  const max = route.coordinates.length - 1
  const set = (v: number) => fireEvent.change(slider, { target: { value: String(v) } })
  const expectPaused = (idx: number) => {
    expect([label(), slider.valueAsNumber, raf.q.size]).toEqual([PLAY, idx, 0])
    stepRaf(500)
    expect(slider.valueAsNumber).toBe(idx)
  }
  const playTo = (min = 1) => {
    fireEvent.click(btn())
    const r = runRaf(() => slider.valueAsNumber >= min && slider.valueAsNumber < max)
    expect(r.matched).toBe(true)
    return slider.valueAsNumber
  }
  const playToEnd = (start: number, dt = 100, on?: (i: number, t: number) => void) => {
    let prev = start
    const onFrame = (ms: number) => {
      const idx = slider.valueAsNumber
      expect(Number.isInteger(idx) && idx >= prev && idx <= max).toBe(true)
      if (idx !== prev) {
        on?.(idx, ms)
        prev = idx
      }
    }
    const r = runRaf(() => label() === REPLAY, dt, onFrame)
    expect([r.matched, slider.valueAsNumber, raf.q.size, label()]).toEqual([true, max, 0, REPLAY])
    return r
  }
  return { ...view, q, slider, btn, label, max, set, expectPaused, playTo, playToEnd }
}

beforeEach(() => {
  Object.assign(raf, { now: 1000, id: 1, cancelled: 0 })
  raf.q.clear()
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    raf.q.set(raf.id, cb)
    return raf.id++
  })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => {
    if (raf.q.delete(id)) raf.cancelled++
  })
  vi.spyOn(performance, 'now').mockImplementation(() => raf.now)
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  for (const k of ['hidden', 'visibilityState']) Reflect.deleteProperty(document, k)
})

it('does not autoplay, links readout/scene/profile without fabricated metrics, and holds at end', () => {
  const { container, q, slider, label, max, playTo, playToEnd } = setup(hilly)
  const readout = screen.getByTestId('route-readout')
  const dotX = () =>
    Number(q('[data-testid="profile-crosshair"] [fill="#ffffff"]')?.getAttribute('cx'))
  expect([slider.valueAsNumber, raf.q.size]).toEqual([0, 0])
  expect(screen.getByRole('slider', { name: 'Rotate route' })).toHaveValue('25')
  expect(screen.getByRole('button', { name: PLAY })).toBeEnabled()
  expect(screen.queryByRole('button', { name: PAUSE })).not.toBeInTheDocument()
  stepRaf(500)
  expect(slider.valueAsNumber).toBe(0)
  expect(readout.closest('[aria-live], [role="status"], [role="alert"], [role="log"]')).toBeNull()
  const startX = dotX()
  const mid = playTo(2)
  const want = readoutFor(hilly, mid)
  const pt = projectRoute(hilly, 25)!.screen[mid]!
  const ring = q('[data-testid="route-selected-point"] [stroke="#ffffff"]')
  const wantXY = [fmtCoord(pt.x), fmtCoord(pt.y)]
  expect([label(), slider.getAttribute('aria-valuetext')]).toEqual([PAUSE, want])
  expect(readout).toHaveTextContent(want)
  expect([ring?.getAttribute('cx'), ring?.getAttribute('cy')]).toEqual(wantXY)
  expect(dotX()).toBeGreaterThan(startX)
  expect(Boolean(q('[data-testid="route-active-track"]'))).toBe(true)
  expect(Boolean(q('[data-testid="profile-active-track"]'))).toBe(true)
  playToEnd(mid)
  expect(container.textContent).not.toMatch(/\b(km\/h|mph|min\/km|min\/mi|m\/s|bpm)\b/i)
  stepRaf(500)
  expect([slider.valueAsNumber, label()]).toEqual([max, REPLAY])
})

it('paces progression by cumulative distance on uneven sampling', () => {
  const { btn, playToEnd } = setup(uneven)
  let denseEndMs: number | null = null
  let sawMid = false
  fireEvent.click(btn())
  const { elapsedMs } = playToEnd(0, 50, (idx, ms) => {
    if (denseEndMs === null && idx >= 7) denseEndMs = ms
    if (idx === 8) sawMid = true
  })
  expect(sawMid).toBe(true)
  expect(denseEndMs! / elapsedMs).toBeLessThan(0.3)
})

it('advances between sparse measurements and resumes from the final leg without replaying', () => {
  const sparse = line([103, 103.001, 103.002, 103.015], [11, 15, 31, 58])
  const { btn, slider, label, max, playTo, playToEnd, expectPaused } = setup(sparse)
  expect(btn()).toHaveAccessibleDescription(/distance/i)
  playTo(2)
  const remaining = () => Number(btn().querySelector('circle')!.getAttribute('stroke-dashoffset'))
  const before = remaining()
  stepRaf(100)
  const delta = before - remaining()
  expect(delta).toBeGreaterThan(0)
  const after = remaining()
  stepRaf(10_000)
  expect(after - remaining()).toBeCloseTo(delta, 4)
  expect(slider).toHaveAttribute('aria-valuetext', readoutFor(sparse, 2))

  expect(runRaf(() => slider.valueAsNumber === max).matched).toBe(true)
  expect(label()).toBe(PAUSE)
  const left = remaining()
  expect(left).toBeGreaterThan(0)
  fireEvent.click(btn())
  expectPaused(max)
  fireEvent.click(btn())
  expect([slider.valueAsNumber, remaining()]).toEqual([max, left])
  playToEnd(max)
  expect(remaining()).toBe(0)
})

it('pauses and resumes without rewinding, replays from end, and resets cleanly', () => {
  const { q, slider, btn, expectPaused, playTo, playToEnd } = setup(hilly)
  const reset = () => q<HTMLButtonElement>('button[aria-label="Reset route tour"]')
  const pausedAt = playTo(2)
  fireEvent.click(btn())
  expectPaused(pausedAt)
  fireEvent.click(btn())
  expect(slider.valueAsNumber).toBeGreaterThanOrEqual(pausedAt)
  playToEnd(pausedAt)
  fireEvent.click(btn())
  expect(slider.valueAsNumber).toBe(0)
  playToEnd(0)
  for (const playing of [false, true]) {
    if (playing) playTo(1)
    fireEvent.click(reset())
    expectPaused(0)
  }
})

it('yields control on slider, keyboard, profile, and scene gestures while keeping rotation intact', () => {
  const { q, slider, set, expectPaused, playTo } = setup(hilly)
  const rotate = q<HTMLInputElement>('input[aria-label="Rotate route"]')
  for (const el of [slider, screen.getByTestId('elevation-profile-svg'), screen.getByRole('img')]) {
    set(0)
    const at = playTo(1)
    fireEvent.pointerDown(el, { button: 0, isPrimary: true })
    expectPaused(at)
  }
  playTo(1)
  set(4)
  expectPaused(4)
  set(1)
  const beforeKey = playTo(2)
  fireEvent.keyDown(slider, { key: 'ArrowLeft' })
  expectPaused(beforeKey - 1)
  fireEvent.keyDown(rotate, { key: 'ArrowRight' })
  expect(rotate.value).toBe('30')
  expect(screen.getByTestId('route-rotation-readout')).toHaveTextContent('30°')
})

it('pauses on visibility hidden, window blur, and motion preference change without auto-resuming', () => {
  const setMotion = mockMotion(false)
  const { expectPaused, playTo } = setup(hilly)
  const win = (t: string) => act(() => void window.dispatchEvent(new Event(t)))
  let after = 0
  for (const [pause, restore] of [
    [() => setHidden(true), () => setHidden(false)],
    [() => win('blur'), () => win('focus')],
    [() => setMotion(true), () => setMotion(false)],
  ] as const) {
    after = playTo(after + 1)
    pause()
    expectPaused(after)
    restore()
    expectPaused(after)
  }
})

it('cancels animation and resets cleanly on route replacement and unmount', () => {
  const next = line([103.05, 103.06, 103.07, 103.08], [20, 65, 90, 45], 1.05)
  const { rerender, unmount, btn, expectPaused, playTo } = setup(hilly)
  playTo(1)
  expect(raf.q.size).toBeGreaterThan(0)
  rerender(<RouteExplorer {...next} />)
  expect(screen.getByTestId('route-readout')).toHaveTextContent(readoutFor(next, 0))
  expectPaused(0)
  fireEvent.click(btn())
  rerender(<RouteExplorer coordinates={[]} elevations={null} />)
  expect(screen.getByText('No route available')).toBeVisible()
  expect(raf.q.size).toBe(0)
  rerender(<RouteExplorer {...hilly} />)
  fireEvent.click(btn())
  const before = raf.cancelled
  unmount()
  expect([raf.q.size, raf.cancelled > before]).toEqual([0, true])
  expect(() => [setHidden(true), window.dispatchEvent(new Event('blur'))]).not.toThrow()
})

it('never moves backwards across repeated cumulative distances on full run or mid-plateau resume', () => {
  const { distances: d } = prepareRoute(repeated)!
  expect([d[0], d[2], d[6]]).toEqual([d[1], d[4], d[7]])
  const { btn, set, playToEnd } = setup(repeated)
  for (const start of [0, 1, 4]) {
    if (start > 0) set(start)
    fireEvent.click(btn())
    playToEnd(start)
  }
})

it.each<[string, RouteProps, boolean]>([
  ['flat', { ...hilly, elevations: Array(6).fill(15) }, true],
  ['null', { ...hilly, elevations: null }, false],
  ['NaN', { ...hilly, elevations: [10, NaN, 20, 30, 40, 50] }, false],
])('plays overhead routes cleanly with %s elevations', (_label, route, hasProfile) => {
  const { container, btn, playToEnd } = setup(route)
  expect(screen.queryByRole('button', { name: '3D elevation' })).not.toBeInTheDocument()
  expect(Boolean(container.querySelector('[data-testid="elevation-profile-svg"]'))).toBe(hasProfile)
  fireEvent.click(btn())
  playToEnd(0)
})

it.each<[string, RouteProps, boolean]>([
  ['single-point', line([103]), false],
  ['stationary', line([103, 103, 103]), true],
  ['empty', { coordinates: [], elevations: null }, false],
])('omits tour controls for %s route', (_label, route, hasSlider) => {
  const { container } = render(<RouteExplorer {...route} />)
  expect([container.querySelector(TOUR_BTN), raf.q.size]).toEqual([null, 0])
  expect(Boolean(container.querySelector('input[aria-label="Route point"]'))).toBe(hasSlider)
})

it('preserves manual inspection under prefers-reduced-motion and allows opt-in play', () => {
  mockMotion(true)
  const { q, slider, btn, label, playToEnd } = setup(hilly)
  const rotate = q<HTMLInputElement>('input[aria-label="Rotate route"]')
  expect([slider.valueAsNumber, raf.q.size, label()]).toEqual([0, 0, PLAY])
  fireEvent.keyDown(slider, { key: 'ArrowRight' })
  fireEvent.keyDown(rotate, { key: 'ArrowRight' })
  expect([slider.valueAsNumber, rotate.value]).toEqual([1, '30'])
  fireEvent.keyDown(slider, { key: 'Home' })
  fireEvent.click(btn())
  for (let i = 0; i < 10; i++) stepRaf()
  expect(slider.valueAsNumber).toBe(0)
  expect(Number(btn().querySelector('circle')!.getAttribute('stroke-dashoffset'))).toBe(1)
  playToEnd(0)
})

it('pauses an active tour when Measure is clicked in expanded mode and pins that sample', () => {
  const { slider, playTo, expectPaused } = setup(hilly)
  fireEvent.click(screen.getByRole('button', { name: 'Expand route' }))
  const pausedAt = playTo(2)

  fireEvent.click(screen.getByRole('button', { name: 'Measure' }))
  expectPaused(pausedAt)
  expect(screen.getByTestId('route-anchor-point')).toBeInTheDocument()
  expect(screen.getByTestId('route-segment-readout')).toHaveTextContent(
    `From Point ${pausedAt + 1}`,
  )

  fireEvent.keyDown(slider, { key: 'ArrowRight' })
  expect(screen.getByTestId('route-segment-readout')).toHaveTextContent(
    `Point ${pausedAt + 1} → ${pausedAt + 2}`,
  )
})

it('keeps tour playing on touch scroll and pauses on range touch-down or chart commit', () => {
  const { q, btn, slider, set, label, expectPaused, playTo } = setup(hilly)
  const profileSvg = screen.getByTestId('elevation-profile-svg')
  const sceneSvg = screen.getByRole('img')
  const rotate = q<HTMLInputElement>('input[aria-label="Rotate route"]')
  const remaining = () => Number(btn().querySelector('circle')!.getAttribute('stroke-dashoffset'))
  const expectPlayingStep = (idx: number) => {
    const before = remaining()
    expect([label(), slider.valueAsNumber, raf.q.size > 0]).toEqual([PAUSE, idx, true])
    stepRaf(100)
    expect([label(), remaining() < before, raf.q.size > 0]).toEqual([PAUSE, true, true])
  }
  const restart = () => {
    set(0)
    return playTo(1)
  }
  mockSvgRect(profileSvg, 640, 132)
  mockSvgRect(sceneSvg, 440, 272)

  // Vertical scrolls on profile/scene and pinch leave playback advancing on next rAF
  const at = playTo(1)
  touch(profileSvg, 'pointerdown', 401, 500, 60)
  touch(profileSvg, 'pointermove', 401, 502, 82)
  touch(profileSvg, 'pointerup', 401, 500, 60)
  expectPlayingStep(at)

  const pt4 = projectRoute(hilly, 25)!.screen[4]!
  touch(sceneSvg, 'pointerdown', 402, pt4.x - 100, pt4.y)
  touch(sceneSvg, 'pointermove', 402, pt4.x - 98, pt4.y + 20)
  touch(sceneSvg, 'pointerup', 402, pt4.x - 100, pt4.y)
  expectPlayingStep(at)

  touch(sceneSvg, 'pointerdown', 403, 180, 120)
  touch(sceneSvg, 'pointerdown', 404, 260, 120, false)
  touch(sceneSvg, 'pointermove', 403, 120, 120)
  touch(sceneSvg, 'pointerup', 403, 120, 120)
  expect(rotate.value).toBe('25')
  expectPlayingStep(at)

  // Native trace range input pauses immediately on touch-down before any value change
  touch(slider, 'pointerdown', 405, 40, 16)
  expectPaused(at)

  // Committed profile tap and horizontal scrub pause only on lift or after deadband
  const tapAt = restart()
  touch(profileSvg, 'pointerdown', 406, 500, 60)
  expectPlayingStep(tapAt)
  touch(profileSvg, 'pointerup', 406, 501, 61)
  expectPaused(4)

  const scrubAt = restart()
  touch(profileSvg, 'pointerdown', 407, 350, 60)
  expectPlayingStep(scrubAt)
  touch(profileSvg, 'pointermove', 407, 365, 61)
  expectPaused(3)
  touch(profileSvg, 'pointerup', 407, 365, 61)

  // Committed scene rotation and stable tap pause only after deadband or on lift
  const rotAt = restart()
  touch(sceneSvg, 'pointerdown', 408, 160, 120)
  expectPlayingStep(rotAt)
  touch(sceneSvg, 'pointermove', 408, 220, 121)
  expectPaused(rotAt)
  expect(rotate.value).not.toBe('25')
  touch(sceneSvg, 'pointerup', 408, 220, 121)

  const sceneTapAt = restart()
  const pt3 = projectRoute(hilly, Number(rotate.value))!.screen[3]!
  touch(sceneSvg, 'pointerdown', 409, pt3.x - 100, pt3.y)
  expectPlayingStep(sceneTapAt)
  touch(sceneSvg, 'pointerup', 409, pt3.x - 100, pt3.y)
  expectPaused(3)
})
