import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RouteElevationProfile } from '@/charts/route-elevation-profile'
import { computeDistanceTicks, computeElevationAxis } from '@/charts/route-format'
import { formatRouteDistance } from '@/charts/route-metrics'

type ResizeCallback = (entries: Array<{ contentRect: { width: number; height: number } }>) => void

function installMockResizeObserver() {
  let latestCallback: ResizeCallback | null = null
  const disconnect = vi.fn()
  const observe = vi.fn()

  class MockResizeObserver {
    constructor(cb: ResizeCallback) {
      latestCallback = cb
    }
    observe = observe
    unobserve = vi.fn()
    disconnect = disconnect
  }

  vi.stubGlobal('ResizeObserver', MockResizeObserver)

  return {
    observe,
    disconnect,
    trigger(width: number, height = 132) {
      act(() => {
        latestCallback?.([{ contentRect: { width, height } }])
      })
    },
  }
}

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

function firePointer(
  target: Element,
  type: 'pointerdown' | 'pointermove' | 'pointerup' | 'pointercancel' | 'lostpointercapture',
  opts: { pointerId?: number; clientX?: number; clientY?: number; button?: number } = {},
) {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: opts.clientX ?? 0,
    clientY: opts.clientY ?? 0,
    button: opts.button ?? 0,
  })
  if (opts.pointerId !== undefined) {
    Object.defineProperty(event, 'pointerId', { value: opts.pointerId })
  }
  Object.defineProperty(event, 'pointerType', { value: 'mouse' })
  fireEvent(target, event)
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

function mockCapture(svg: Element) {
  let active: number | null = null
  const set = vi.fn((pid: number) => void (active = pid))
  const release = (pid: number) => {
    if (active === pid) active = null
  }
  Object.defineProperties(svg, {
    setPointerCapture: { configurable: true, value: set },
    releasePointerCapture: { configurable: true, value: release },
    hasPointerCapture: { configurable: true, value: (pid: number) => active === pid },
  })
  return { set, lose: () => void (active = null) }
}

function makeLinearRoute(pointCount: number, totalDistance: number, low: number, high: number) {
  const distances: number[] = []
  const heights: number[] = []
  for (let i = 0; i < pointCount; i += 1) {
    const t = i / (pointCount - 1)
    distances.push(t * totalDistance)
    heights.push(low + (high - low) * Math.sin(t * Math.PI))
  }
  return { distances, totalDistance, heights, low, high }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('RouteElevationProfile readability and responsive sizing', () => {
  it('falls back to 640x132 in jsdom and adapts viewBox to measured narrow widths with >=11px axes', () => {
    const ro = installMockResizeObserver()
    const route = makeLinearRoute(40, 8500, 12, 49)

    render(<RouteElevationProfile {...route} selectedIndex={10} onSelectSample={vi.fn()} />)

    expect(screen.getByRole('region', { name: 'Measured elevation profile' })).toBeVisible()
    const svg = screen.getByTestId('elevation-profile-svg')
    expect(svg).toHaveAttribute('aria-label', 'Distance-scaled measured elevation profile')
    expect(svg).toHaveAttribute('viewBox', '0 0 640 132')
    expect(svg.parentElement).toHaveStyle({ height: '132px' })

    const describedById = svg.getAttribute('aria-describedby')
    expect(describedById).toBeTruthy()
    const hint = document.getElementById(describedById!)
    expect(hint).toHaveTextContent(/scrub or tap/i)

    const wideTickCount = Array.from(svg.querySelectorAll('text')).filter((el) =>
      el.textContent?.includes('km'),
    ).length

    // Narrow 320px phone card (~236px plot container) keeps 132px height and >=11px axis text
    ro.trigger(236, 132)
    expect(svg).toHaveAttribute('viewBox', '0 0 236 132')
    const texts = Array.from(svg.querySelectorAll('text'))
    expect(texts.length).toBeGreaterThan(0)
    for (const text of texts) {
      expect(Number(text.getAttribute('font-size'))).toBeGreaterThanOrEqual(11)
    }

    const narrowXLabels = texts.filter((el) => el.textContent?.includes('km'))
    expect(narrowXLabels.length).toBeLessThan(wideTickCount)
    expect(narrowXLabels.map((el) => el.textContent)).toEqual(['0 km', '5 km', '8.5 km'])
  })

  it('allocates enough left padding for negative and 4-digit elevations at narrow widths', () => {
    const ro = installMockResizeObserver()

    const { rerender } = render(
      <RouteElevationProfile
        {...makeLinearRoute(10, 2400, -420, -180)}
        selectedIndex={0}
        onSelectSample={vi.fn()}
      />,
    )
    ro.trigger(236, 132)

    const svg = screen.getByTestId('elevation-profile-svg')
    const negTick = Array.from(svg.querySelectorAll('text')).find((el) =>
      el.textContent?.startsWith('-'),
    )
    expect(negTick).toBeDefined()
    const negAnchorX = Number(negTick!.getAttribute('x'))
    expect(negAnchorX).toBeGreaterThanOrEqual(45)

    rerender(
      <RouteElevationProfile
        {...makeLinearRoute(10, 5000, -1200, 2480)}
        selectedIndex={0}
        onSelectSample={vi.fn()}
      />,
    )
    const wideTick = Array.from(svg.querySelectorAll('text')).find((el) =>
      el.textContent?.includes(','),
    )
    expect(wideTick).toBeDefined()
    expect(Number(wideTick!.getAttribute('x'))).toBeGreaterThan(negAnchorX)
  })
})

describe('flat vs tiny elevation variation and non-repeating ticks', () => {
  it('keeps small positive distances distinct from the start on a long route', () => {
    expect(formatRouteDistance(0, 8500)).toBe('0 km')
    expect(formatRouteDistance(0.1, 8500)).toBe('<1 m')
    expect(formatRouteDistance(35, 8500)).toBe('35 m')
    expect(formatRouteDistance(1200, 8500)).toBe('1.2 km')
  })

  it('distinguishes truly flat profiles from sub-metre variation without showing 7–7 m', () => {
    const { rerender } = render(
      <RouteElevationProfile
        distances={[0, 500, 1000]}
        totalDistance={1000}
        heights={[7, 7, 7]}
        low={7}
        high={7}
        selectedIndex={0}
        onSelectSample={vi.fn()}
      />,
    )
    expect(screen.getByText('7 m flat')).toBeVisible()

    rerender(
      <RouteElevationProfile
        distances={[0, 500, 1000]}
        totalDistance={1000}
        heights={[6.7, 7.2, 6.9]}
        low={6.7}
        high={7.2}
        selectedIndex={1}
        onSelectSample={vi.fn()}
      />,
    )
    expect(screen.queryByText('7–7 m')).not.toBeInTheDocument()
    expect(screen.queryByText(/flat/i)).not.toBeInTheDocument()
    expect(screen.getByText('~7 m (<1 m)')).toBeVisible()

    // Negative near-zero values never render "-0"
    expect(computeElevationAxis(-0.4, -0.1).ticks).toEqual([-1, 0])
    rerender(
      <RouteElevationProfile
        distances={[0, 500, 1000]}
        totalDistance={1000}
        heights={[-0.2, -0.2, -0.2]}
        low={-0.2}
        high={-0.2}
        selectedIndex={0}
        onSelectSample={vi.fn()}
      />,
    )
    expect(screen.getByText('0 m flat')).toBeVisible()
    expect(screen.getByTestId('elevation-profile-svg').textContent).not.toContain('-0')
  })

  it.each([0.4, 1.4, 2, 2.4, 150, 1040, 2400, 8500])(
    'never repeats rounded distance labels or overlaps across widths for %s m',
    (totalDistance) => {
      for (const plotWidth of [150, 176, 246, 566]) {
        const ticks = computeDistanceTicks(totalDistance, plotWidth)
        const labels = ticks.map((d) => formatRouteDistance(d, totalDistance))
        expect(new Set(labels).size).toBe(labels.length)

        // Verify adjacent tick label boxes do not overlap horizontally
        for (let i = 1; i < ticks.length; i += 1) {
          const prevX = (ticks[i - 1]! / totalDistance) * plotWidth
          const currX = (ticks[i]! / totalDistance) * plotWidth
          const prevW = labels[i - 1]!.length * 7
          const currW = labels[i]!.length * 7
          const prevRight = i - 1 === 0 ? prevX + prevW : prevX + prevW / 2
          const currLeft = i === ticks.length - 1 ? currX - currW : currX - currW / 2
          expect(currLeft).toBeGreaterThan(prevRight)
        }
      }
    },
  )
})

describe('clipPath path reuse and pointer scrubbing', () => {
  it('clips traversed elevation via clipPath without per-point DOM or path reslicing', () => {
    const route = makeLinearRoute(2000, 10_000, 15, 95)
    const { rerender } = render(
      <RouteElevationProfile {...route} selectedIndex={0} onSelectSample={vi.fn()} />,
    )

    const svg = screen.getByTestId('elevation-profile-svg')
    expect(svg.querySelectorAll('path')).toHaveLength(2)
    expect(screen.queryByTestId('profile-active-track')).not.toBeInTheDocument()

    const initialLineD = svg.querySelector('defs path')?.getAttribute('d')
    expect(initialLineD).toBeTruthy()

    rerender(<RouteElevationProfile {...route} selectedIndex={1000} onSelectSample={vi.fn()} />)
    expect(screen.getByTestId('profile-active-track')).toBeInTheDocument()
    expect(svg.querySelectorAll('path')).toHaveLength(2)
    expect(svg.querySelector('defs path')?.getAttribute('d')).toBe(initialLineD)

    const clipRect = svg.querySelector('clipPath rect')
    expect(Number(clipRect?.getAttribute('width'))).toBeGreaterThan(200)
    expect(Number(clipRect?.getAttribute('width'))).toBeLessThan(640)

    rerender(<RouteElevationProfile {...route} selectedIndex={1999} onSelectSample={vi.fn()} />)
    expect(Number(svg.querySelector('clipPath rect')?.getAttribute('width'))).toBe(640)
  })

  it('hit-tests by actual distance, clamps across resize, and cancels drag on scroll/cancel', () => {
    const ro = installMockResizeObserver()
    const onSelect = vi.fn()
    render(
      <RouteElevationProfile
        distances={[0, 100, 900, 1000]}
        totalDistance={1000}
        heights={[10, 40, 20, 30]}
        low={10}
        high={40}
        selectedIndex={0}
        onSelectSample={onSelect}
      />,
    )

    const svg = screen.getByTestId('elevation-profile-svg')
    expect(svg).toHaveClass('touch-pan-y')
    mockSvgRect(svg, 640, 132)

    // Plot starts at padLeft (46) and ends at 626 (plotWidth = 580).
    // 20% along distance = 200 m -> nearest sample is index 1 (100 m)
    firePointer(svg, 'pointerdown', { pointerId: 1, clientX: 46 + 580 * 0.2, clientY: 60 })
    expect(onSelect).toHaveBeenLastCalledWith(1)

    // Resize mid-drag to 236px width: hit-test updates accurately and clamps extremes
    ro.trigger(236, 132)
    mockSvgRect(svg, 236, 132)

    // 80% along narrow plot (padLeft=46, plotWidth=176) = 800 m -> nearest sample is index 2 (900 m)
    firePointer(svg, 'pointermove', { pointerId: 1, clientX: 46 + 176 * 0.8, clientY: 60 })
    expect(onSelect).toHaveBeenLastCalledWith(2)

    // Drag past right edge clamps to final sample; past left edge clamps to 0
    firePointer(svg, 'pointermove', { pointerId: 1, clientX: 500, clientY: 60 })
    expect(onSelect).toHaveBeenLastCalledWith(3)
    firePointer(svg, 'pointermove', { pointerId: 1, clientX: -40, clientY: 60 })
    expect(onSelect).toHaveBeenLastCalledWith(0)

    // Browser scroll takeover fires pointercancel -> subsequent move is ignored
    onSelect.mockClear()
    firePointer(svg, 'pointercancel', { pointerId: 1 })
    firePointer(svg, 'pointermove', { pointerId: 1, clientX: 180, clientY: 60 })
    expect(onSelect).not.toHaveBeenCalled()

    // Lost pointer capture also cancels an active drag
    firePointer(svg, 'pointerdown', { pointerId: 2, clientX: 180, clientY: 60 })
    expect(onSelect).toHaveBeenCalledTimes(1)
    onSelect.mockClear()
    firePointer(svg, 'lostpointercapture', { pointerId: 2 })
    firePointer(svg, 'pointermove', { pointerId: 2, clientX: 60, clientY: 60 })
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('ignores touch-down, vertical scroll, outside lift, cancel, and pinch', () => {
    const onSelect = vi.fn()
    render(
      <RouteElevationProfile
        distances={[0, 100, 900, 1000]}
        totalDistance={1000}
        heights={[10, 40, 20, 30]}
        low={10}
        high={40}
        selectedIndex={0}
        onSelectSample={onSelect}
      />,
    )
    const svg = screen.getByTestId('elevation-profile-svg')
    mockSvgRect(svg, 640, 132)
    const capture = mockCapture(svg)

    // Touch-down + vertical scroll drifting sideways and returning to origin
    touch(svg, 'pointerdown', 101, 500, 60)
    expect(onSelect).not.toHaveBeenCalled()
    expect(capture.set).not.toHaveBeenCalled()
    touch(svg, 'pointermove', 101, 502, 78)
    touch(svg, 'pointermove', 101, 580, 78)
    touch(svg, 'pointermove', 101, 500, 60)
    touch(svg, 'pointerup', 101, 500, 60)

    // Cancelled primary touch and fast vertical lift outside SVG bounds
    touch(svg, 'pointerdown', 102, 500, 60)
    touch(svg, 'pointermove', 102, 501, 72)
    touch(svg, 'pointercancel', 102, 501, 72)
    touch(svg, 'pointerup', 102, 500, 60)
    touch(svg, 'pointerdown', 103, 500, 60)
    touch(svg, 'pointerup', 103, 500, 160)

    // Secondary touch contact aborts the pending primary touch
    touch(svg, 'pointerdown', 104, 200, 60)
    touch(svg, 'pointerdown', 105, 360, 60, false)
    touch(svg, 'pointermove', 104, 280, 60)
    touch(svg, 'pointerup', 104, 200, 60)
    touch(svg, 'pointerup', 105, 360, 60, false)
    expect(onSelect).not.toHaveBeenCalled()
    expect(capture.set).not.toHaveBeenCalled()
  })

  it('handles touch tap, child drag capture transfer, resize, and dataset change', () => {
    const ro = installMockResizeObserver()
    const onSelect = vi.fn()
    const props = {
      distances: [0, 100, 900, 1000],
      totalDistance: 1000,
      heights: [10, 40, 20, 30],
      low: 10,
      high: 40,
      selectedIndex: 0,
      onSelectSample: onSelect,
    }
    const { rerender } = render(<RouteElevationProfile {...props} />)
    const svg = screen.getByTestId('elevation-profile-svg')
    const child = svg.querySelector('use')!
    mockSvgRect(svg, 640, 132)
    const capture = mockCapture(svg)

    // Stable tap on nested SVG child survives a stable-prop rerender and commits on lift
    const tapX = 46 + 580 * 0.8
    touch(child, 'pointerdown', 110, tapX, 60)
    rerender(<RouteElevationProfile {...props} selectedIndex={1} />)
    touch(child, 'pointermove', 110, tapX + 3, 62)
    expect(onSelect).not.toHaveBeenCalled()
    touch(child, 'pointerup', 110, tapX + 3, 62)
    expect(onSelect).toHaveBeenCalledTimes(1)
    expect(onSelect).toHaveBeenLastCalledWith(2)
    expect(capture.set).not.toHaveBeenCalled()

    // Horizontal drag on nested child transfers capture to SVG, survives bubbled child loss +
    // resize, and terminates on real outer capture loss or cancel
    onSelect.mockClear()
    touch(child, 'pointerdown', 111, 160, 60)
    touch(child, 'pointermove', 111, 164, 61)
    expect(onSelect).not.toHaveBeenCalled()
    expect(capture.set).not.toHaveBeenCalled()

    touch(child, 'pointermove', 111, 172, 62)
    expect(capture.set).toHaveBeenCalledWith(111)
    expect(onSelect).toHaveBeenLastCalledWith(1)

    touch(child, 'lostpointercapture', 111, 172, 62)
    rerender(<RouteElevationProfile {...props} selectedIndex={1} />)
    ro.trigger(236, 132)
    mockSvgRect(svg, 236, 132)
    touch(svg, 'pointermove', 111, 46 + 176 * 0.8, 95)
    expect(onSelect).toHaveBeenLastCalledWith(2)

    onSelect.mockClear()
    capture.lose()
    touch(svg, 'lostpointercapture', 111, 46 + 176 * 0.8, 95)
    touch(svg, 'pointermove', 111, 60, 60)
    expect(onSelect).not.toHaveBeenCalled()

    touch(child, 'pointerdown', 112, 60, 60)
    touch(child, 'pointermove', 112, 120, 61)
    onSelect.mockClear()
    touch(svg, 'pointercancel', 112, 120, 61)
    touch(svg, 'pointermove', 112, 220, 61)
    expect(onSelect).not.toHaveBeenCalled()

    // Dataset change discards a stale uncommitted touch candidate
    touch(child, 'pointerdown', 113, 186, 60)
    rerender(
      <RouteElevationProfile
        {...props}
        distances={[0, 300, 700, 1000]}
        heights={[20, 35, 15, 45]}
      />,
    )
    touch(child, 'pointerup', 113, 186, 60)
    expect(onSelect).not.toHaveBeenCalled()
  })
})
