import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  computeDistanceLandmarks,
  computeElapsedTicks,
  findRepeatedPositionSpans,
  formatRouteElapsed,
} from '@/charts/route-elapsed'
import {
  RouteElevationProfile,
  type RouteElevationProfileProps,
} from '@/charts/route-elevation-profile'

function mockResize() {
  let cb: ((e: Array<{ contentRect: { width: number; height: number } }>) => void) | null = null
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(fn: typeof cb) {
        cb = fn
      }
      observe() {}
      disconnect() {}
    },
  )
  return (width: number) => act(() => cb?.([{ contentRect: { width, height: 132 } }]))
}

const mockRect = (svg: Element, width: number) =>
  vi
    .spyOn(svg, 'getBoundingClientRect')
    .mockReturnValue({ left: 0, top: 0, width, height: 132 } as DOMRect)

function firePointer(target: Element, type: string, clientX = 0) {
  const e = new MouseEvent(type, { bubbles: true, cancelable: true, clientX, clientY: 60 })
  Object.defineProperties(e, { pointerId: { value: 1 }, pointerType: { value: 'mouse' } })
  fireEvent(target, e)
}

const baseProps: RouteElevationProfileProps = {
  distances: [0, 500, 500, 500, 1000],
  totalDistance: 1000,
  heights: [10, 30, 30, 30, 50],
  elapsedSeconds: [0, 100, 400, 700, 1000],
  low: 10,
  high: 50,
  selectedIndex: 0,
  onSelectSample: () => {},
}

const pauseRoute = {
  distances: [0, 2000, 4000, 4000, 4000, 5000, 6000],
  elapsedSeconds: [0, 300, 600, 900, 1200, 1800, 2400],
  totalDistance: 6000,
}

function renderProfile(overrides: Partial<RouteElevationProfileProps> = {}) {
  const initial = { ...baseProps, ...overrides }
  const view = render(<RouteElevationProfile {...initial} />)
  const svg = () => screen.getByTestId('elevation-profile-svg')
  const update = (next: Partial<RouteElevationProfileProps>) =>
    view.rerender(<RouteElevationProfile {...initial} {...next} />)
  return { ...view, svg, update }
}

const plotBounds = (svg: Element) => {
  const line = svg.querySelector('line[stroke="#334155"]')
  const left = Number(line?.getAttribute('x1'))
  return { left, width: Number(line?.getAttribute('x2')) - left }
}
const scrubFrac = (svg: Element, frac: number, type = 'pointermove') => {
  const { left, width } = plotBounds(svg)
  firePointer(svg, type, left + width * frac)
}
const numAttr = (el: Element | null, attr: string) => Number(el?.getAttribute(attr))
const crosshairX = (svg: Element) =>
  numAttr(svg.querySelector('[data-testid="profile-crosshair"] line'), 'x1')
const anchorX = (svg: Element) =>
  Number(svg.querySelector('[data-testid="profile-anchor"]')?.getAttribute('points')?.split(',')[0])

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('elapsed formatting and axis ticks', () => {
  it('formats elapsed times, builds non-overlapping ticks, and adapts at narrow widths', () => {
    const formatted = [0, -4, 0.49, 0.5, 59.6, 3599.6, 90_061, Number.NaN].map(formatRouteElapsed)
    expect(formatted.join('|')).toBe('0:00|0:00|<1 s|0:01|1:00|1:00:00|25:01:01|—')

    for (const total of [0.4, 45, 600, 2520, 8100, 90_061]) {
      for (const width of [150, 246, 566]) {
        const ticks = computeElapsedTicks(total, width)
        const labels = ticks.map(formatRouteElapsed)
        expect([ticks[0], ticks.at(-1)]).toEqual([0, total])
        expect(new Set(labels).size).toBe(labels.length)
        for (let i = 1; i < ticks.length; i += 1) {
          const [px, cx] = [(ticks[i - 1]! / total) * width, (ticks[i]! / total) * width]
          const [pw, cw] = [labels[i - 1]!.length * 7, labels[i]!.length * 7]
          expect(i === ticks.length - 1 ? cx - cw : cx - cw / 2).toBeGreaterThan(
            i - 1 === 0 ? px + pw : px + pw / 2,
          )
        }
      }
    }

    const resize = mockResize()
    const { svg } = renderProfile({
      distances: [0, 2000, 4000, 6000, 8000],
      totalDistance: 8000,
      heights: [15, 45, 30, 65, 25],
      elapsedSeconds: [0, 600, 1200, 1800, 2520],
      low: 15,
      high: 65,
      selectedIndex: 2,
    })
    expect(svg().parentElement).toHaveStyle({ height: '132px' })
    const times = () =>
      Array.from(svg().querySelectorAll('text')).filter((el) => el.textContent?.includes(':'))
    const wideCount = times().length
    expect([times().at(0)?.textContent, times().at(-1)?.textContent]).toEqual(['0:00', '42:00'])

    resize(236)
    expect(svg()).toHaveAttribute('viewBox', '0 0 236 132')
    for (const t of svg().querySelectorAll('text'))
      expect(numAttr(t, 'font-size')).toBeGreaterThanOrEqual(11)
    expect(times().length).toBeLessThan(wideCount)
    expect([times().at(0)?.textContent, times().at(-1)?.textContent]).toEqual(['0:00', '42:00'])
  })
})

describe('sparse landmarks, pause timing, and repeated-position key', () => {
  it('snaps landmarks to recorded samples without interpolation and suppresses labels by stride', () => {
    const { distances, elapsedSeconds, totalDistance } = pauseRoute
    expect(computeDistanceLandmarks(distances, elapsedSeconds, totalDistance, 2400, 580)).toEqual([
      { distance: 2000, elapsed: 300, label: '2 km' },
      { distance: 4000, elapsed: 600, label: '4 km' },
      { distance: 5000, elapsed: 1800, label: '5 km' },
    ])
    expect(computeDistanceLandmarks([0, 3500, 7000], [0, 900, 1800], 7000, 1800, 580)).toEqual([])
    expect(
      computeDistanceLandmarks(
        [0, 1080, 1080, 2000, 3000],
        [0, 240, 480, 700, 1000],
        3000,
        1000,
        580,
      )[0],
    ).toEqual({ distance: 1080, elapsed: 240, label: '1.1 km' })

    const metres: number[] = []
    const seconds: number[] = []
    const record = (distance: number, elapsed: number) => {
      metres.push(distance)
      seconds.push(elapsed)
    }
    for (let i = 0; i <= 90; i += 1) record((i / 90) * 4200, i * 10)
    for (let i = 1; i <= 60; i += 1) record(4200, 900 + i * 10)
    for (let i = 1; i <= 105; i += 1) record(4200 + (i / 105) * 4300, 1500 + i * 20)
    const recorded = new Set(seconds)
    const run = (w: number) => computeDistanceLandmarks(metres, seconds, 8500, 3600, w)
    const [wide, medium, narrow] = [run(680), run(314), run(192)]
    const labels = (lms: ReturnType<typeof run>) =>
      lms.flatMap((lm) => (lm.label ? [lm.label] : [])).join(',')

    expect(labels(wide)).toBe('1 km,2 km,3 km,4 km,5 km,6 km,7 km,8 km')
    expect([medium.length, narrow.length]).toEqual([8, 8])
    expect([labels(medium), labels(narrow)]).toEqual(['2 km,4 km,6 km,8 km', '4 km,8 km'])
    for (const lm of narrow) expect(recorded.has(lm.elapsed)).toBe(true)
  })

  it('shows unobstructed pause spans, one Same position key, and omits key without repeats', () => {
    expect(findRepeatedPositionSpans(pauseRoute.distances, pauseRoute.elapsedSeconds)).toEqual([
      { startIndex: 2, endIndex: 4, startElapsed: 600, endElapsed: 1200 },
    ])

    const { container, svg, update } = renderProfile({
      ...pauseRoute,
      heights: [20, 55, 80, 80, 80, 45, 30],
      low: 20,
      high: 80,
      selectedIndex: 3,
    })

    const region = screen.getByRole('region', { name: 'Measured elevation over elapsed time' })
    expect(region).toHaveAttribute('data-has-repeats', 'true')
    expect(svg().querySelectorAll('path')).toHaveLength(2)
    expect(screen.getAllByTestId('profile-repeated-span')).toHaveLength(1)
    expect(svg()).not.toHaveTextContent('Same position')

    const { left, width } = plotBounds(svg())
    expect(crosshairX(svg())).toBeCloseTo(left + width * (900 / 2400), 1)
    const lmX = new Map(
      Array.from(svg().querySelectorAll('[data-testid="profile-distance-landmarks"] text')).map(
        (el) => [el.textContent, numAttr(el, 'x')],
      ),
    )
    expect(lmX.get('5 km')! - lmX.get('4 km')!).toBeGreaterThan(lmX.get('4 km')! - lmX.get('2 km')!)

    expect(screen.getAllByText('Same position')).toHaveLength(1)
    const described = (svg().getAttribute('aria-describedby') ?? '')
      .split(/\s+/)
      .map((id) => document.getElementById(id)?.textContent ?? '')
      .join(' ')
    expect(described).toContain('Scrub or tap to inspect')
    expect(described).toContain('Same position')
    expect(container.textContent).not.toMatch(/\bspeed\b|\bpace\b|km\/h|min\/km/i)

    // The band must not overstate a short pause on a long route.
    update({ elapsedSeconds: [0, 300, 600, 601, 602, 1800, 2400] })
    const band = screen.getByTestId('profile-repeated-span').querySelector('rect')
    expect(numAttr(band, 'width')).toBeCloseTo(width * (2 / 2400), 1)

    update({
      distances: [0, 1000, 2000, 3000],
      totalDistance: 3000,
      heights: [10, 40, 25, 50],
      elapsedSeconds: [0, 300, 600, 900],
      selectedIndex: 1,
    })
    expect(region).not.toHaveAttribute('data-has-repeats')
    expect(screen.queryByTestId('profile-repeated-span')).not.toBeInTheDocument()
    expect(screen.queryByText('Same position')).not.toBeInTheDocument()
  })
})

describe('elapsed scrubbing, direction, and segment anchoring', () => {
  it('scrubs forward and backward across pauses, resizes, clamps, and cancels drag', () => {
    const resize = mockResize()
    const onSelect = vi.fn()
    const { svg } = renderProfile({ onSelectSample: onSelect })

    mockRect(svg(), 640)
    scrubFrac(svg(), 0.42, 'pointerdown')
    scrubFrac(svg(), 0.72)
    scrubFrac(svg(), 0.12)
    expect(onSelect.mock.calls.flat()).toEqual([2, 3, 1])

    resize(236)
    mockRect(svg(), 236)
    onSelect.mockClear()
    scrubFrac(svg(), 0.72)
    firePointer(svg(), 'pointermove', 400)
    firePointer(svg(), 'pointermove', -20)
    expect(onSelect.mock.calls.flat()).toEqual([3, 4, 0])

    onSelect.mockClear()
    firePointer(svg(), 'pointercancel')
    firePointer(svg(), 'pointermove', 120)
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('anchors and clips on elapsed x in both directions and collapses when coincident', () => {
    const { svg, update } = renderProfile({ selectedIndex: 3, anchorIndex: 1 })
    const { left, width } = plotBounds(svg())
    const [x1, x3] = [left + width * 0.1, left + width * 0.7]
    const clip = () => {
      const r = svg().querySelector('clipPath rect')
      return [numAttr(r, 'x'), numAttr(r, 'width')]
    }

    expect(screen.getByTestId('profile-active-track')).toBeInTheDocument()
    expect([anchorX(svg()), crosshairX(svg()), ...clip()]).toEqual([
      expect.closeTo(x1, 0),
      expect.closeTo(x3, 0),
      expect.closeTo(x1, 0),
      expect.closeTo(x3 - x1, 0),
    ])

    update({ selectedIndex: 1, anchorIndex: 3 })
    expect([anchorX(svg()), crosshairX(svg()), ...clip()]).toEqual([
      expect.closeTo(x3, 0),
      expect.closeTo(x1, 0),
      expect.closeTo(x1, 0),
      expect.closeTo(x3 - x1, 0),
    ])

    update({ selectedIndex: 2, anchorIndex: 2 })
    expect(screen.getByTestId('profile-anchor')).toHaveAttribute('fill', 'none')
    expect(screen.queryByTestId('profile-active-track')).not.toBeInTheDocument()
  })
})

describe('flat heights, missing heights, and untimed fallback', () => {
  it('plots flat and missing timed heights as distance vs elapsed, preserves flat height, and handles zero distance', () => {
    const onSelect = vi.fn()
    const { container, svg, update } = renderProfile({
      distances: [0, 1000, 1000, 2500, 4000],
      totalDistance: 4000,
      heights: [34, 34, 34, 34, 34],
      elapsedSeconds: [0, 300, 600, 1200, 1800],
      low: 34,
      high: 34,
      selectedIndex: 3,
      onSelectSample: onSelect,
    })

    const region = screen.getByRole('region', {
      name: 'Measured cumulative distance over elapsed time',
    })
    expect(region).toHaveTextContent('Distance over time')
    expect(region).toHaveTextContent('4 km · 34 m flat')
    expect(screen.getByText('34 m flat').closest('.route-profile-summary')).toBeNull()
    expect(screen.getAllByTestId('profile-repeated-span')).toHaveLength(1)
    expect(screen.getAllByText('Same position')).toHaveLength(1)
    expect(screen.queryByTestId('profile-distance-landmarks')).not.toBeInTheDocument()
    const flatCurveD = svg().querySelector('defs path')?.getAttribute('d')

    update({ heights: null, low: 0, high: 0, selectedIndex: 2, anchorIndex: 1 })
    expect(svg().querySelector('defs path')?.getAttribute('d')).toBe(flatCurveD)
    expect(screen.getByText('4 km · 30:00')).toBeVisible()
    expect(container.textContent).not.toMatch(/elevation/i)
    expect(screen.getByTestId('profile-active-track')).toBeInTheDocument()

    mockRect(svg(), 640)
    scrubFrac(svg(), 1700 / 1800, 'pointerdown')
    expect(onSelect).toHaveBeenLastCalledWith(4)

    update({
      distances: [0, 0, 0],
      totalDistance: 0,
      heights: null,
      elapsedSeconds: [0, 60, 120],
      low: 0,
      high: 0,
      selectedIndex: 1,
    })
    expect(screen.getByText('0 m · 2:00')).toBeVisible()
    expect(svg().textContent).not.toContain('NaN')
  })

  it('preserves untimed fallback when no timing is supplied', () => {
    const onSelect = vi.fn()
    const { container, svg, update } = renderProfile({
      distances: [0, 500, 1000],
      heights: null,
      elapsedSeconds: null,
      onSelectSample: onSelect,
    })
    expect(container).toBeEmptyDOMElement()

    update({
      distances: [0, 100, 900, 1000],
      heights: [10, 40, 20, 30],
      high: 40,
      selectedIndex: 1,
    })
    expect(screen.getByRole('region', { name: 'Measured elevation profile' })).toBeVisible()
    expect(screen.getByText('Elevation profile')).toBeVisible()
    expect(screen.queryByTestId('profile-distance-landmarks')).not.toBeInTheDocument()
    expect(screen.queryByTestId('profile-repeated-span')).not.toBeInTheDocument()
    expect(screen.queryByText('Same position')).not.toBeInTheDocument()

    mockRect(svg(), 640)
    scrubFrac(svg(), 0.85, 'pointerdown')
    expect(onSelect).toHaveBeenLastCalledWith(2)
  })
})

describe('distance axis label and short-route summary', () => {
  it('labels the distance axis and short-route total in the ambiguous metre case', () => {
    const { svg } = renderProfile({
      distances: [0, 139, 299],
      totalDistance: 299,
      heights: [10, 12, 11.5],
      elapsedSeconds: [0, 60, 120],
      low: 10,
      high: 12,
      selectedIndex: 1,
    })

    expect(screen.getByText('10–12 m · 299 m route')).toBeVisible()

    const landmarkTexts = Array.from(
      svg().querySelectorAll('[data-testid="profile-distance-landmarks"] text'),
    )
    expect(landmarkTexts.map((el) => el.textContent)).toEqual(['139 m'])

    const axisLabel = screen.getByTestId('profile-distance-axis-label')
    expect(axisLabel).toHaveTextContent('Distance')
    expect(axisLabel).toHaveAttribute('pointer-events', 'none')
    expect(axisLabel.closest('[data-testid="profile-distance-landmarks"]')).toBeNull()
    expect(numAttr(axisLabel, 'font-size')).toBeGreaterThanOrEqual(11)

    const labelY = numAttr(axisLabel, 'y')
    const landmarkTickY1 = numAttr(
      svg().querySelector('[data-testid="profile-distance-landmarks"] g line'),
      'y1',
    )
    const topYTick = Array.from(svg().querySelectorAll('text[text-anchor="end"]')).find(
      (el) => el.textContent === '12 m',
    )
    expect(labelY).toBe(numAttr(landmarkTexts[0]!, 'y'))
    expect(labelY).toBeGreaterThanOrEqual(11)
    expect(labelY).toBeLessThanOrEqual(landmarkTickY1 - 4)
    expect(numAttr(topYTick ?? null, 'y') - labelY).toBeGreaterThanOrEqual(11)
    expect(numAttr(axisLabel, 'x') + 'Distance'.length * 6.5 + 10).toBeLessThanOrEqual(
      numAttr(landmarkTexts[0]!, 'x') - '139 m'.length * 3.25,
    )
  })

  it('adapts and gates the distance axis label across widths without colliding', () => {
    const resize = mockResize()
    const { svg } = renderProfile({
      distances: [0, 200, 600, 1000, 1400, 1800, 2000],
      totalDistance: 2000,
      heights: [60, 62, 65, 68, 70, 66, 64],
      elapsedSeconds: [0, 70, 250, 450, 650, 850, 1000],
      low: 60,
      high: 70,
      selectedIndex: 2,
    })

    const ticks = () =>
      Array.from(svg().querySelectorAll('[data-testid="profile-distance-landmarks"] text'))

    expect(screen.getByText('60–70 m · 2 km')).toBeVisible()
    expect(ticks().map((el) => el.textContent)).toEqual([
      '0.2 km',
      '0.6 km',
      '1 km',
      '1.4 km',
      '1.8 km',
    ])
    const wideAxis = screen.getByTestId('profile-distance-axis-label')
    expect(wideAxis).toHaveTextContent('Distance')
    expect(numAttr(wideAxis, 'x') + 'Distance'.length * 6.5 + 10).toBeLessThanOrEqual(
      numAttr(ticks()[0]!, 'x') - '0.2 km'.length * 3.25,
    )

    resize(360)
    expect(ticks().map((el) => el.textContent)).toEqual([
      '0.2 km',
      '0.6 km',
      '1 km',
      '1.4 km',
      '1.8 km',
    ])
    const crampedAxis = screen.getByTestId('profile-distance-axis-label')
    expect(crampedAxis).toHaveTextContent('Dist.')
    expect(numAttr(crampedAxis, 'font-size')).toBeGreaterThanOrEqual(11)
    expect(numAttr(crampedAxis, 'y')).toBe(numAttr(ticks()[0]!, 'y'))
    expect(numAttr(crampedAxis, 'x') + 'Dist.'.length * 6.5 + 10).toBeLessThanOrEqual(
      numAttr(ticks()[0]!, 'x') - '0.2 km'.length * 3.25,
    )

    resize(342)
    expect(ticks().map((el) => el.textContent)).toEqual([
      '0.2 km',
      '0.6 km',
      '1 km',
      '1.4 km',
      '1.8 km',
    ])
    expect(screen.queryByTestId('profile-distance-axis-label')).not.toBeInTheDocument()

    resize(236)
    expect(ticks().map((el) => el.textContent)).toEqual(['1 km'])
    expect(screen.getByTestId('profile-distance-axis-label')).toHaveTextContent('Distance')

    resize(120)
    expect(ticks().map((el) => el.textContent)).toEqual(['1 km'])
    const narrowAxis = screen.getByTestId('profile-distance-axis-label')
    expect(narrowAxis).toHaveTextContent('Dist.')
    expect(numAttr(narrowAxis, 'x') + 'Dist.'.length * 6.5 + 10).toBeLessThanOrEqual(
      numAttr(ticks()[0]!, 'x') - '1 km'.length * 3.25,
    )
  })

  it('keeps km summaries unchanged and gates out emergency narrow collisions', () => {
    const resize = mockResize()
    const { svg, update } = renderProfile({
      distances: [0, 2000, 5000, 8500],
      totalDistance: 8500,
      heights: [12, 34, 49, 25],
      elapsedSeconds: [0, 900, 2100, 3600],
      low: 12,
      high: 49,
      selectedIndex: 1,
    })

    expect(screen.getByText('12–49 m · 8.5 km')).toBeVisible()
    expect(screen.getByTestId('profile-distance-axis-label')).toHaveTextContent('Distance')

    update({
      distances: [0, 500, 1000],
      totalDistance: 1000,
      heights: [10, 30, 20],
      elapsedSeconds: [0, 330, 1000],
      low: 10,
      high: 30,
      selectedIndex: 1,
    })
    expect(screen.getByTestId('profile-distance-axis-label')).toHaveTextContent('Distance')

    resize(120)
    const ticks = Array.from(
      svg().querySelectorAll('[data-testid="profile-distance-landmarks"] text'),
    )
    expect(ticks.map((el) => el.textContent)).toEqual(['0.5 km'])
    expect(screen.queryByTestId('profile-distance-axis-label')).not.toBeInTheDocument()
  })

  it('omits the distance axis label for flat, missing, untimed, and unlabeled profiles', () => {
    const { svg, update } = renderProfile({
      distances: [0, 1000, 2000, 4000],
      totalDistance: 4000,
      heights: [34, 34, 34, 34],
      elapsedSeconds: [0, 300, 900, 1800],
      low: 34,
      high: 34,
      selectedIndex: 1,
    })
    expect(screen.queryByTestId('profile-distance-axis-label')).not.toBeInTheDocument()

    update({ heights: null, low: 0, high: 0 })
    expect(screen.queryByTestId('profile-distance-axis-label')).not.toBeInTheDocument()

    update({ elapsedSeconds: null, heights: [10, 40, 20, 30], low: 10, high: 40 })
    expect(screen.queryByTestId('profile-distance-axis-label')).not.toBeInTheDocument()

    update({
      distances: [0, 3500, 7000],
      totalDistance: 7000,
      heights: [10, 40, 20],
      elapsedSeconds: [0, 900, 1800],
      low: 10,
      high: 40,
    })
    expect(screen.queryByTestId('profile-distance-landmarks')).not.toBeInTheDocument()
    expect(screen.queryByTestId('profile-distance-axis-label')).not.toBeInTheDocument()

    update({
      distances: [0, 500, 1000],
      totalDistance: 1000,
      heights: [10, 30, 20],
      elapsedSeconds: [0, 10, 1000],
      low: 10,
      high: 30,
    })
    expect(screen.getByTestId('profile-distance-landmarks')).toBeInTheDocument()
    const tickTexts = svg().querySelectorAll('[data-testid="profile-distance-landmarks"] text')
    expect(tickTexts).toHaveLength(0)
    expect(screen.queryByTestId('profile-distance-axis-label')).not.toBeInTheDocument()
  })
})
