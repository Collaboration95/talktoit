import { act, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import RouteExplorer from '@/charts/route-explorer'
import {
  buildCurtainPath,
  computeScaleBar,
  findNearestRouteSample,
  normalizeAngle,
} from '@/charts/route-format'
import { projectRoute, type RouteProps } from '@/charts/route-projection'

const loop: RouteProps = {
  coordinates: [
    [103, 1],
    [103.02, 1.01],
    [103.01, 1],
    [103, 1],
  ],
  elevations: [11.2, 101.7, 37, 10],
}

function makeClosedLoop(pointCount: number, radius = 0.008): RouteProps {
  const coordinates: [number, number][] = []
  const elevations: number[] = []
  for (let i = 0; i < pointCount; i += 1) {
    const theta = (2 * Math.PI * i) / (pointCount - 1)
    const isLast = i === pointCount - 1
    coordinates.push(
      isLast
        ? [103.82 + radius, 1.35]
        : [103.82 + radius * Math.cos(theta), 1.35 + radius * Math.sin(theta)],
    )
    elevations.push(15 + 35 * Math.sin(theta) ** 2 + 12 * Math.cos(theta * 2))
  }
  return { coordinates, elevations }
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
  opts: {
    pointerId: number
    clientX: number
    clientY: number
    button?: number
    buttons?: number
    isPrimary?: boolean
  },
) {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: opts.clientX,
    clientY: opts.clientY,
    button: opts.button ?? 0,
    buttons: opts.buttons ?? 0,
  })
  Object.defineProperty(event, 'pointerId', { value: opts.pointerId })
  Object.defineProperty(event, 'pointerType', { value: 'mouse' })
  if (opts.isPrimary !== undefined) {
    Object.defineProperty(event, 'isPrimary', { value: opts.isPrimary })
  }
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

function parseScaleBarLabelMetres(label: string): number {
  const kmMatch = /^([\d.,]+)\s*km$/.exec(label.trim())
  if (kmMatch) return Number(kmMatch[1]!.replace(/,/g, '')) * 1000
  const mMatch = /^([\d.,]+)\s*m$/.exec(label.trim())
  if (mMatch) return Number(mMatch[1]!.replace(/,/g, ''))
  throw new Error(`Unexpected scale bar label: ${label}`)
}

function parseScaleBarWidthPx(scaleBar: HTMLElement): number {
  const d = scaleBar.querySelector('path')?.getAttribute('d') ?? ''
  const match = /H([\d.]+)V0$/.exec(d)
  if (!match) throw new Error(`Unexpected scale bar path: ${d}`)
  return Number(match[1]) - 1
}

it('traces measured samples with keyboard controls, rotates, and preserves selection across toggles', async () => {
  const user = userEvent.setup()
  render(<RouteExplorer {...loop} />)

  expect(screen.getByText(/Start and finish/)).toBeVisible()
  expect(screen.getByText(/Height ×\d+/)).toBeVisible()
  expect(screen.getByTestId('north-compass')).toBeInTheDocument()
  expect(screen.queryByText(/North up/i)).not.toBeInTheDocument()

  // Profile already provides "Scrub or tap to inspect"; explorer does not duplicate it.
  expect(screen.getAllByText(/scrub or tap/i)).toHaveLength(1)

  const rotate = screen.getByRole('slider', { name: 'Rotate route' })
  fireEvent.change(rotate, { target: { value: '30' } })
  expect(rotate).toHaveValue('30')
  fireEvent.keyDown(rotate, { key: 'ArrowRight' })
  expect(rotate).toHaveValue('35')

  const point = screen.getByRole('slider', { name: 'Route point' })
  fireEvent.keyDown(point, { key: 'ArrowRight' })
  expect(point).toHaveValue('1')
  expect(point).toHaveAttribute('aria-valuetext', 'Point 2 of 4 · 2.5 km · 102 m')
  expect(screen.getByTestId('route-readout')).toHaveTextContent('Point 2 of 4 · 2.5 km · 102 m')
  expect(screen.getByTestId('route-active-track')).toBeInTheDocument()

  fireEvent.keyDown(point, { key: 'End' })
  expect(point).toHaveValue('3')
  fireEvent.keyDown(point, { key: 'Home' })
  expect(point).toHaveValue('0')
  fireEvent.change(point, { target: { value: '1' } })

  await user.click(screen.getByRole('button', { name: 'Overhead' }))
  expect(screen.queryByRole('slider', { name: 'Rotate route' })).not.toBeInTheDocument()
  expect(screen.getByRole('img')).toHaveAccessibleName(/north up/)
  expect(screen.getByTestId('north-compass')).toHaveAttribute('data-north-angle', '0')
  expect(screen.getAllByText(/North up/i)).toHaveLength(1)
  expect(screen.getAllByText(/scrub or tap/i)).toHaveLength(1)
  expect(screen.getByTestId('route-readout')).toHaveTextContent('Point 2 of 4 · 2.5 km · 102 m')
  expect(screen.getByRole('slider', { name: 'Route point' })).toHaveValue('1')

  await user.click(screen.getByRole('button', { name: '3D elevation' }))
  expect(screen.getByRole('slider', { name: 'Rotate route' })).toHaveValue('35')
})

it('renders a constant-element batched curtain for a 241-point closed loop', () => {
  render(<RouteExplorer {...makeClosedLoop(241)} />)

  expect(screen.getByText(/Start and finish/)).toBeVisible()
  const curtain = screen.getByTestId('route-elevation-curtain')
  const curtainPaths = curtain.querySelectorAll('path')
  // Constant element count (batched curtain + batched elevation ribs), not 240 per-point wall paths.
  expect(curtainPaths.length).toBeGreaterThanOrEqual(1)
  expect(curtainPaths.length).toBeLessThanOrEqual(2)
  expect(screen.getByTestId('route-scale-bar')).toBeInTheDocument()
  expect(screen.getByRole('region', { name: 'Measured elevation profile' })).toBeVisible()
})

it('supports horizontal drag rotation, keeps exact degree readout in sync, and taps to inspect', () => {
  render(<RouteExplorer {...loop} />)
  const sceneSvg = screen.getByRole('img')
  expect(sceneSvg).toHaveClass('touch-pan-y')
  mockSvgRect(sceneSvg, 640, 272)

  // Dragging 120px across 640px gives +33.75° -> 59° (not a multiple of 5)
  firePointer(sceneSvg, 'pointerdown', { pointerId: 1, button: 0, clientX: 200, clientY: 130 })
  firePointer(sceneSvg, 'pointermove', { pointerId: 1, clientX: 320, clientY: 132 })
  firePointer(sceneSvg, 'pointerup', { pointerId: 1, clientX: 320, clientY: 132 })

  const rotate = screen.getByRole('slider', { name: 'Rotate route' })
  expect(rotate).toHaveAttribute('step', '1')
  expect(rotate).toHaveValue('59')
  expect(screen.getByTestId('route-rotation-readout')).toHaveTextContent('59°')

  fireEvent.keyDown(rotate, { key: 'ArrowRight' })
  expect(rotate).toHaveValue('64')
  expect(screen.getByTestId('route-rotation-readout')).toHaveTextContent('64°')

  // Tap directly on a measured route point selects it
  const projected = projectRoute(loop, 64)!
  const targetPoint = projected.screen[2]!
  firePointer(sceneSvg, 'pointerdown', {
    pointerId: 2,
    button: 0,
    clientX: targetPoint.x,
    clientY: targetPoint.y,
  })
  firePointer(sceneSvg, 'pointerup', {
    pointerId: 2,
    clientX: targetPoint.x,
    clientY: targetPoint.y,
  })
  expect(screen.getByRole('slider', { name: 'Route point' })).toHaveValue('2')
})

it('scrubs the distance-scaled elevation profile along actual distance and snaps to measured samples', () => {
  render(<RouteExplorer {...loop} />)
  const profileSvg = screen.getByTestId('elevation-profile-svg')
  expect(profileSvg).toHaveClass('touch-pan-y')
  mockSvgRect(profileSvg, 640, 132)

  firePointer(profileSvg, 'pointerdown', { pointerId: 3, button: 0, clientX: 310, clientY: 60 })
  expect(screen.getByRole('slider', { name: 'Route point' })).toHaveValue('1')

  firePointer(profileSvg, 'pointermove', { pointerId: 3, clientX: 620, clientY: 60 })
  firePointer(profileSvg, 'pointerup', { pointerId: 3, clientX: 620, clientY: 60 })
  expect(screen.getByRole('slider', { name: 'Route point' })).toHaveValue('3')
  expect(screen.getByTestId('profile-crosshair')).toBeInTheDocument()
})

it('updates pinned segment measurement via profile scrub and scene tap and preserves it across view toggles', async () => {
  const user = userEvent.setup()
  render(<RouteExplorer {...loop} />)
  fireEvent.click(screen.getByRole('button', { name: 'Expand route' }))

  const slider = screen.getByRole('slider', { name: 'Route point' })
  const sceneSvg = screen.getByRole('img')
  const profileSvg = screen.getByTestId('elevation-profile-svg')
  fireEvent.change(slider, { target: { value: '1' } })
  fireEvent.click(screen.getByRole('button', { name: 'Measure' }))

  mockSvgRect(profileSvg, 640, 132)
  firePointer(profileSvg, 'pointerdown', { pointerId: 30, button: 0, clientX: 620, clientY: 60 })
  firePointer(profileSvg, 'pointerup', { pointerId: 30, clientX: 620, clientY: 60 })
  expect(slider).toHaveValue('3')
  expect(screen.getByTestId('route-segment-readout')).toHaveTextContent(/Point 2 → 4.*-92 m/)
  expect(screen.getByTestId('route-anchor-point')).toBeInTheDocument()
  expect(screen.getByTestId('profile-anchor')).toBeInTheDocument()

  mockSvgRect(sceneSvg, 440, 272)
  const target = projectRoute(loop, 25)!.screen[2]!
  firePointer(sceneSvg, 'pointerdown', {
    pointerId: 31,
    button: 0,
    clientX: target.x - 100,
    clientY: target.y,
  })
  firePointer(sceneSvg, 'pointerup', {
    pointerId: 31,
    clientX: target.x - 100,
    clientY: target.y,
  })
  expect(slider).toHaveValue('2')
  expect(screen.getByTestId('route-segment-readout')).toHaveTextContent(/Point 2 → 3.*-65 m/)

  await user.click(screen.getByRole('button', { name: 'Overhead' }))
  expect(screen.getByRole('button', { name: 'Clear' })).toBeEnabled()
  expect(screen.getByTestId('route-anchor-point')).toBeInTheDocument()
  expect(screen.getByTestId('profile-anchor')).toBeInTheDocument()
  expect(screen.getByTestId('route-segment-readout')).toHaveTextContent(/Point 2 → 3.*-65 m/)

  await user.click(screen.getByRole('button', { name: '3D elevation' }))
  expect(screen.getByTestId('route-segment-readout')).toHaveTextContent(/Point 2 → 3.*-65 m/)
})

it('shows a valid flat measured elevation profile overhead when elevations are constant', () => {
  render(<RouteExplorer {...loop} elevations={[5, 5, 5, 5]} />)
  expect(screen.getByRole('img')).toHaveAccessibleName(/north up/)
  expect(screen.queryByRole('button', { name: '3D elevation' })).not.toBeInTheDocument()
  expect(screen.getByRole('region', { name: 'Measured elevation profile' })).toBeVisible()
  expect(screen.getByText('5 m flat')).toBeVisible()
  expect(screen.getByTestId('elevation-profile-svg').innerHTML).not.toMatch(/NaN|Infinity/)
  expect(screen.getByRole('slider', { name: 'Route point' })).toBeInTheDocument()
  expect(screen.getAllByText(/North up/i)).toHaveLength(1)
})

it.each<[string, number[] | null]>([
  ['null', null],
  ['short array', [3]],
  ['contains NaN', [1, 2, NaN, 4]],
])(
  'omits 3D and elevation profile when elevation is incomplete or invalid (%s)',
  (_label, elevations) => {
    render(<RouteExplorer {...loop} elevations={elevations} />)
    expect(screen.getByRole('img')).toHaveAccessibleName(/north up/)
    expect(screen.queryByRole('button', { name: '3D elevation' })).not.toBeInTheDocument()
    expect(
      screen.queryByRole('region', { name: 'Measured elevation profile' }),
    ).not.toBeInTheDocument()
    expect(screen.getByRole('slider')).toHaveAccessibleName('Route point')
  },
)

it('handles zero horizontal distance, single points, and empty routes cleanly', () => {
  const { rerender } = render(
    <RouteExplorer
      coordinates={[
        [103, 1],
        [103, 1],
        [103, 1],
      ]}
      elevations={[10, 15, 20]}
    />,
  )
  expect(screen.getByRole('img')).toHaveAccessibleName(/north up/)
  expect(screen.getByRole('img').innerHTML).not.toMatch(/NaN|Infinity/)
  expect(
    screen.queryByRole('region', { name: 'Measured elevation profile' }),
  ).not.toBeInTheDocument()
  expect(screen.queryByTestId('route-scale-bar')).not.toBeInTheDocument()
  expect(screen.getByRole('slider', { name: 'Route point' })).toBeInTheDocument()

  rerender(<RouteExplorer coordinates={[[1, 1]]} elevations={[12]} />)
  expect(screen.queryByRole('slider')).not.toBeInTheDocument()
  expect(screen.getByRole('img').innerHTML).not.toMatch(/NaN|Infinity/)
  expect(screen.getByTestId('route-readout')).toHaveTextContent('Point 1 of 1 · 12 m')

  rerender(<RouteExplorer coordinates={[]} elevations={null} />)
  expect(screen.getByText('No route available')).toBeVisible()
})

it('uses cropped tilted viewBox, preserves true-aspect overhead, and hit-tests accurately under crop and CTM', async () => {
  const user = userEvent.setup()
  render(<RouteExplorer {...loop} />)

  const sceneSvg = screen.getByRole('img')
  expect(sceneSvg).toHaveAttribute('viewBox', '100 0 440 272')

  // Simulate narrow mobile 320px layout (286x173) using analytic viewBox mapping
  mockSvgRect(sceneSvg, 286, 173)
  const projected = projectRoute(loop, 25)!
  const target = projected.screen[2]!
  const scale = Math.min(286 / 440, 173 / 272)
  const offsetX = (286 - 440 * scale) / 2
  const offsetY = (173 - 272 * scale) / 2
  const clientX = offsetX + (target.x - 100) * scale
  const clientY = offsetY + target.y * scale

  firePointer(sceneSvg, 'pointerdown', { pointerId: 10, clientX, clientY })
  firePointer(sceneSvg, 'pointerup', { pointerId: 10, clientX, clientY })
  expect(screen.getByRole('slider', { name: 'Route point' })).toHaveValue('2')

  // Verify browser getScreenCTM path takes precedence when present
  const ctmTarget = projected.screen[1]!
  Object.defineProperty(sceneSvg, 'getScreenCTM', {
    configurable: true,
    value: () => ({
      a: 0.75,
      b: 0,
      c: 0,
      d: 0.75,
      e: -55,
      f: 12,
      inverse() {
        return { a: 1 / 0.75, b: 0, c: 0, d: 1 / 0.75, e: 55 / 0.75, f: -12 / 0.75 }
      },
    }),
  })
  const ctmX = ctmTarget.x * 0.75 - 55
  const ctmY = ctmTarget.y * 0.75 + 12
  firePointer(sceneSvg, 'pointerdown', { pointerId: 11, clientX: ctmX, clientY: ctmY })
  firePointer(sceneSvg, 'pointerup', { pointerId: 11, clientX: ctmX, clientY: ctmY })
  expect(screen.getByRole('slider', { name: 'Route point' })).toHaveValue('1')

  await user.click(screen.getByRole('button', { name: 'Overhead' }))
  expect(sceneSvg).toHaveAttribute('viewBox', '0 0 640 272')
})

function parseViewBox(svg: Element) {
  const parts = (svg.getAttribute('viewBox') ?? '').split(' ').map(Number)
  expect(parts).toHaveLength(4)
  return { x: parts[0]!, y: parts[1]!, width: parts[2]!, height: parts[3]! }
}

function getExpandedSceneSvg(): Element {
  const dialog = screen.getByRole('dialog', { name: 'Route explorer' })
  const svg = within(dialog).getByRole('img')
  expect(svg.isConnected).toBe(true)
  return svg
}

it('fits expanded 3D viewBox safely and keeps camera steady across controls', async () => {
  const user = userEvent.setup()
  render(<RouteExplorer {...loop} />)

  expect(screen.getByRole('img')).toHaveAttribute('viewBox', '100 0 440 272')

  fireEvent.click(screen.getByRole('button', { name: 'Expand route' }))
  const expandedSvg = getExpandedSceneSvg()
  const expandedAttr = expandedSvg.getAttribute('viewBox')!
  const vb = parseViewBox(expandedSvg)
  expect(vb.y).toBe(0)
  expect(vb.height).toBe(272)
  expect(vb.x + vb.width / 2).toBe(320)
  expect(vb.width).toBeGreaterThanOrEqual(300)
  expect(vb.width).toBeLessThan(440)

  let minLeftMargin = Number.POSITIVE_INFINITY
  let minRightMargin = Number.POSITIVE_INFINITY
  for (const naturalHeight of [false, true]) {
    for (let angle = -180; angle <= 180; angle += 5) {
      for (const pt of projectRoute(loop, angle, naturalHeight)!.screen) {
        minLeftMargin = Math.min(minLeftMargin, pt.x - vb.x)
        minRightMargin = Math.min(minRightMargin, vb.x + vb.width - pt.x)
      }
    }
  }
  expect(minLeftMargin).toBeGreaterThanOrEqual(22 - 1e-6)
  expect(minRightMargin).toBeGreaterThanOrEqual(22 - 1e-6)

  // Slider, keyboard rotation, and height toggles keep the expanded camera steady.
  const rotate = screen.getByRole('slider', { name: 'Rotate route' })
  fireEvent.change(rotate, { target: { value: '90' } })
  expect(getExpandedSceneSvg()).toHaveAttribute('viewBox', expandedAttr)
  fireEvent.keyDown(rotate, { key: 'ArrowRight' })
  expect(getExpandedSceneSvg()).toHaveAttribute('viewBox', expandedAttr)

  const heightBtn = within(screen.getByTestId('route-instrument-bar')).getByRole('button')
  await user.click(heightBtn)
  expect(getExpandedSceneSvg()).toHaveAttribute('viewBox', expandedAttr)
  heightBtn.focus()
  await user.keyboard('{Enter}')
  expect(getExpandedSceneSvg()).toHaveAttribute('viewBox', expandedAttr)

  // Overhead keeps 640x272; collapsing restores inline 100 0 440 272.
  await user.click(screen.getByRole('button', { name: 'Overhead' }))
  expect(getExpandedSceneSvg()).toHaveAttribute('viewBox', '0 0 640 272')
  await user.click(screen.getByRole('button', { name: '3D elevation' }))
  expect(getExpandedSceneSvg()).toHaveAttribute('viewBox', expandedAttr)
  fireEvent.click(screen.getByRole('button', { name: 'Collapse route' }))
  expect(screen.getByRole('img')).toHaveAttribute('viewBox', '100 0 440 272')
})

it('updates expanded portrait scale bar via ResizeObserver and hit-tests fitted viewBox', () => {
  const originalRO = globalThis.ResizeObserver
  const observers = new Map<Element, (rect: DOMRect) => void>()
  globalThis.ResizeObserver = class MockResizeObserver {
    private readonly callback: ResizeObserverCallback
    constructor(callback: ResizeObserverCallback) {
      this.callback = callback
    }
    observe(target: Element) {
      observers.set(target, (contentRect) =>
        this.callback([{ target, contentRect } as ResizeObserverEntry], this),
      )
    }
    unobserve(target: Element) {
      observers.delete(target)
    }
    disconnect() {}
  }

  try {
    render(<RouteExplorer {...loop} />)
    const inlineSvg = screen.getByRole('img')
    act(() => {
      observers.get(inlineSvg)!(new DOMRect(0, 0, 286, 173))
    })
    const inlinePath = screen
      .getByTestId('route-scale-bar')
      .querySelector('path')
      ?.getAttribute('d')

    fireEvent.click(screen.getByRole('button', { name: 'Expand route' }))
    const expandedSvg = getExpandedSceneSvg()
    const vb = parseViewBox(expandedSvg)

    const notifyResize = observers.get(expandedSvg)
    expect(notifyResize).toBeDefined()
    act(() => {
      notifyResize!(new DOMRect(0, 0, 320, 355))
    })

    const projected = projectRoute(loop, 25)!
    const scaleBar = screen.getByTestId('route-scale-bar')
    expect(scaleBar.querySelector('path')?.getAttribute('d')).not.toBe(inlinePath)
    const widthPx = parseScaleBarWidthPx(scaleBar)
    const distMetres = parseScaleBarLabelMetres(scaleBar.textContent ?? '')
    const expectedCssPerSvg = Math.min(320 / vb.width, 355 / vb.height)
    expect(widthPx).toBeCloseTo(distMetres * projected.scale * expectedCssPerSvg, 0)

    mockSvgRect(expandedSvg, 320, 355)
    const target = projected.screen[2]!
    const offsetX = (320 - vb.width * expectedCssPerSvg) / 2
    const offsetY = (355 - vb.height * expectedCssPerSvg) / 2
    const clientX = offsetX + (target.x - vb.x) * expectedCssPerSvg
    const clientY = offsetY + (target.y - vb.y) * expectedCssPerSvg
    firePointer(expandedSvg, 'pointerdown', { pointerId: 12, clientX, clientY })
    firePointer(expandedSvg, 'pointerup', { pointerId: 12, clientX, clientY })
    expect(screen.getByRole('slider', { name: 'Route point' })).toHaveValue('2')
  } finally {
    globalThis.ResizeObserver = originalRO
  }
})

it('clamps expanded 3D viewBox width for extreme relief and keeps flat routes overhead', () => {
  const { rerender } = render(
    <RouteExplorer
      coordinates={[
        [0, 0],
        [0.001, 0],
      ]}
      elevations={[0, 10_000]}
    />,
  )
  expect(screen.getByRole('img')).toHaveAttribute('viewBox', '100 0 440 272')

  fireEvent.click(screen.getByRole('button', { name: 'Expand route' }))
  expect(getExpandedSceneSvg()).toHaveAttribute('viewBox', '170 0 300 272')

  rerender(
    <RouteExplorer
      coordinates={[
        [0, 0],
        [0.1, 0],
        [0.1, 0.05],
      ]}
      elevations={[100, 100.001, 100]}
    />,
  )
  expect(getExpandedSceneSvg()).toHaveAttribute('viewBox', '100 0 440 272')

  rerender(<RouteExplorer coordinates={loop.coordinates} elevations={[10, 10, 10, 10]} />)
  expect(getExpandedSceneSvg()).toHaveAttribute('viewBox', '0 0 640 272')

  fireEvent.click(screen.getByRole('button', { name: 'Collapse route' }))
})

it('captures pointer immediately, ignores non-primary pointers, and avoids stuck rotation on cancel or lost capture', () => {
  render(<RouteExplorer {...loop} />)
  const sceneSvg = screen.getByRole('img')
  mockSvgRect(sceneSvg, 640, 272)
  const setCapture = vi.fn()
  const releaseCapture = vi.fn()
  Object.defineProperty(sceneSvg, 'setPointerCapture', { configurable: true, value: setCapture })
  Object.defineProperty(sceneSvg, 'releasePointerCapture', {
    configurable: true,
    value: releaseCapture,
  })
  Object.defineProperty(sceneSvg, 'hasPointerCapture', { configurable: true, value: () => true })

  firePointer(sceneSvg, 'pointerdown', {
    pointerId: 20,
    clientX: 200,
    clientY: 130,
    isPrimary: false,
  })
  firePointer(sceneSvg, 'pointermove', {
    pointerId: 20,
    clientX: 350,
    clientY: 130,
    isPrimary: false,
  })
  expect(screen.getByRole('slider', { name: 'Rotate route' })).toHaveValue('25')
  expect(setCapture).not.toHaveBeenCalled()

  firePointer(sceneSvg, 'pointerdown', {
    pointerId: 21,
    clientX: 200,
    clientY: 130,
    buttons: 1,
    isPrimary: true,
  })
  expect(setCapture).toHaveBeenCalledWith(21)
  firePointer(sceneSvg, 'pointermove', { pointerId: 21, clientX: 203, clientY: 130, buttons: 1 })
  firePointer(sceneSvg, 'lostpointercapture', { pointerId: 21, clientX: 203, clientY: 130 })
  firePointer(sceneSvg, 'pointermove', { pointerId: 21, clientX: 360, clientY: 130, buttons: 0 })
  expect(screen.getByRole('slider', { name: 'Rotate route' })).toHaveValue('25')

  firePointer(sceneSvg, 'pointerdown', {
    pointerId: 22,
    clientX: 200,
    clientY: 130,
    buttons: 1,
    isPrimary: true,
  })
  firePointer(sceneSvg, 'pointercancel', { pointerId: 22, clientX: 202, clientY: 130 })
  expect(releaseCapture).toHaveBeenCalledWith(22)
  firePointer(sceneSvg, 'pointermove', { pointerId: 22, clientX: 360, clientY: 130, buttons: 0 })
  expect(screen.getByRole('slider', { name: 'Rotate route' })).toHaveValue('25')
})

it('renders separate start and finish markers in tilted view when identical coordinates have differing elevations', async () => {
  const user = userEvent.setup()
  const steppedLoop: RouteProps = {
    coordinates: [
      [103, 1],
      [103.02, 1.01],
      [103.01, 1],
      [103, 1],
    ],
    elevations: [10, 95, 50, 75],
  }
  render(<RouteExplorer {...steppedLoop} />)

  expect(screen.getByTestId('route-start-marker')).toBeInTheDocument()
  expect(screen.getByTestId('route-finish-marker')).toBeInTheDocument()
  expect(screen.queryByTestId('route-start-finish-marker')).not.toBeInTheDocument()
  expect(screen.getByText('Start')).toBeVisible()
  expect(screen.getByText('Finish')).toBeVisible()

  await user.click(screen.getByRole('button', { name: 'Overhead' }))
  expect(screen.getByTestId('route-start-finish-marker')).toBeInTheDocument()
  expect(screen.getByText('Start and finish')).toBeVisible()
})

it('does not cover start or finish marker with a white center dot when selected', () => {
  const openRoute: RouteProps = {
    coordinates: [
      [103, 1],
      [103.01, 1.01],
      [103.02, 1.015],
    ],
    elevations: [10, 40, 25],
  }
  render(<RouteExplorer {...openRoute} />)

  const point = screen.getByRole('slider', { name: 'Route point' })
  expect(screen.queryByTestId('route-selected-center-dot')).not.toBeInTheDocument()

  fireEvent.change(point, { target: { value: '1' } })
  expect(screen.getByTestId('route-selected-center-dot')).toBeInTheDocument()

  fireEvent.change(point, { target: { value: '2' } })
  expect(screen.queryByTestId('route-selected-center-dot')).not.toBeInTheDocument()
})

it('places compass, mode badge, and exact 252px-safe scale bar in a dedicated instrument bar outside the plot', () => {
  const originalRO = globalThis.ResizeObserver
  const observers = new Map<Element, (rect: DOMRect) => void>()
  globalThis.ResizeObserver = class MockResizeObserver {
    private readonly callback: ResizeObserverCallback
    constructor(callback: ResizeObserverCallback) {
      this.callback = callback
    }
    observe(target: Element) {
      observers.set(target, (contentRect) =>
        this.callback([{ target, contentRect } as ResizeObserverEntry], this),
      )
    }
    unobserve(target: Element) {
      observers.delete(target)
    }
    disconnect() {}
  }

  try {
    // Large 48 km loop whose tilted scale bar at 252px must stay exact and fit without overlapping.
    const longLoop = makeClosedLoop(120, 0.068)
    const projected = projectRoute(longLoop, 25)!
    render(<RouteExplorer {...longLoop} />)

    const plotContainer = screen.getByRole('img').parentElement!
    const instrumentBar = screen.getByTestId('route-instrument-bar')
    const compass = within(instrumentBar).getByTestId('north-compass')
    const scaleBar = within(instrumentBar).getByTestId('route-scale-bar')

    // HUD sits strictly outside the route plot container
    expect(plotContainer.contains(compass)).toBe(false)
    expect(plotContainer.contains(scaleBar)).toBe(false)
    expect(within(instrumentBar).getByText(/Height ×\d+/)).toBeVisible()

    const compassSvg = compass.querySelector('svg')
    expect(compassSvg).toHaveAttribute('width', '44')
    expect(compassSvg).toHaveAttribute('height', '44')
    expect(compass.querySelector('text')).toHaveAttribute('font-size', '11')

    const initialPath = scaleBar.querySelector('path')?.getAttribute('d')

    // Resize to 252x153 (320px phone card): scale bar updates truthfully and stays <= 80px wide
    act(() => {
      observers.get(screen.getByRole('img'))!(new DOMRect(0, 0, 252, 153))
    })
    const narrowScaleBar = within(instrumentBar).getByTestId('route-scale-bar')
    const narrowPath = narrowScaleBar.querySelector('path')?.getAttribute('d')
    expect(narrowPath).toBeTruthy()
    expect(narrowPath).not.toBe(initialPath)

    const widthPx = parseScaleBarWidthPx(narrowScaleBar)
    const distMetres = parseScaleBarLabelMetres(narrowScaleBar.textContent ?? '')
    const expectedCssPerSvg = Math.min(252 / 440, 153 / 272)
    expect(widthPx).toBeLessThanOrEqual(80)
    expect(widthPx).toBeGreaterThanOrEqual(20)
    expect(widthPx).toBeCloseTo(distMetres * projected.scale * expectedCssPerSvg, 0)
  } finally {
    globalThis.ResizeObserver = originalRO
  }
})

it('reserves instrument-bar scale width from observed center width and grid symmetry', () => {
  const originalRO = globalThis.ResizeObserver
  const observers = new Map<Element, (rect: DOMRect) => void>()
  globalThis.ResizeObserver = class MockResizeObserver {
    private readonly callback: ResizeObserverCallback
    constructor(callback: ResizeObserverCallback) {
      this.callback = callback
    }
    observe(target: Element) {
      observers.set(target, (contentRect) =>
        this.callback([{ target, contentRect } as ResizeObserverEntry], this),
      )
    }
    unobserve(target: Element) {
      observers.delete(target)
    }
    disconnect() {}
  }

  try {
    const longLoop = makeClosedLoop(120, 0.068)
    const projected = projectRoute(longLoop, 25)!
    document.documentElement.style.fontSize = '32px'
    render(<RouteExplorer {...longLoop} />)

    const instrumentBar = screen.getByTestId('route-instrument-bar')
    const center = instrumentBar.querySelector('.route-instrument-center')!
    expect(center).toContainElement(within(instrumentBar).getByRole('button'))

    const sceneSvg = screen.getByRole('img')
    act(() => {
      observers.get(sceneSvg)!(new DOMRect(0, 0, 320, 200))
    })
    const portraitBar = within(instrumentBar).getByTestId('route-scale-bar')
    const portraitWidth = parseScaleBarWidthPx(portraitBar)
    const portraitMetres = parseScaleBarLabelMetres(portraitBar.textContent ?? '')
    expect(portraitWidth).toBeLessThanOrEqual(84)
    expect(portraitWidth).toBeGreaterThanOrEqual(20)
    expect(portraitWidth).toBeCloseTo(
      portraitMetres * projected.scale * Math.min(320 / 440, 200 / 272),
      0,
    )

    // Re-measuring through the center slot reserves the observed center width in flex layout.
    mockSvgRect(sceneSvg, 300, 216)
    act(() => {
      observers.get(center)!(new DOMRect(0, 0, 140, 44))
    })
    const landscapeBar = within(instrumentBar).getByTestId('route-scale-bar')
    const landscapeWidth = parseScaleBarWidthPx(landscapeBar)
    const landscapeMetres = parseScaleBarLabelMetres(landscapeBar.textContent ?? '')
    expect(landscapeWidth).toBeLessThanOrEqual(74)
    expect(landscapeWidth).toBeGreaterThanOrEqual(20)
    expect(landscapeWidth).toBeCloseTo(
      landscapeMetres * projected.scale * Math.min(300 / 440, 216 / 272),
      0,
    )

    // In 1fr_auto_1fr grid layout (e.g. >=640px zoomed split), reserve symmetric side tracks.
    Object.assign(instrumentBar.style, {
      display: 'grid',
      paddingLeft: '8px',
      paddingRight: '8px',
      columnGap: '6px',
    })
    mockSvgRect(sceneSvg, 344, 216)
    act(() => {
      observers.get(center)!(new DOMRect(0, 0, 180, 44))
    })
    const splitGridBar = within(instrumentBar).getByTestId('route-scale-bar')
    const splitGridWidth = parseScaleBarWidthPx(splitGridBar)
    const splitGridMetres = parseScaleBarLabelMetres(splitGridBar.textContent ?? '')
    expect(splitGridWidth).toBeLessThanOrEqual(66)
    expect(splitGridWidth).toBeGreaterThanOrEqual(20)
    expect(splitGridWidth).toBeCloseTo(
      splitGridMetres * projected.scale * Math.min(344 / 440, 216 / 272),
      0,
    )

    // Narrower center content frees symmetric grid space for a wider truthful scale bar.
    act(() => {
      observers.get(center)!(new DOMRect(0, 0, 96, 26))
    })
    const widerGridBar = within(instrumentBar).getByTestId('route-scale-bar')
    const widerGridWidth = parseScaleBarWidthPx(widerGridBar)
    expect(widerGridWidth).toBeGreaterThan(splitGridWidth)
    expect(widerGridWidth).toBeLessThanOrEqual(108)
  } finally {
    document.documentElement.style.fontSize = ''
    globalThis.ResizeObserver = originalRO
    vi.restoreAllMocks()
  }
})

it('toggles 3D height scale with keyboard focus, SVG roundtrip, and reset', async () => {
  const user = userEvent.setup()
  const autoFactor = projectRoute(loop, 25)!.exaggeration
  expect(autoFactor).toBeGreaterThan(1)

  const { rerender } = render(<RouteExplorer {...loop} />)
  const instrumentBar = screen.getByTestId('route-instrument-bar')
  const sceneSvg = screen.getByRole('img')
  const initialSvg = sceneSvg.innerHTML
  const autoLabel = `Height ×${autoFactor}. Use equal height and distance scales`
  const naturalLabel = `Height ×1. Exaggerate height ${autoFactor} times`

  const heightBtn = within(instrumentBar).getByRole('button', { name: autoLabel })
  expect(heightBtn).toHaveAttribute('type', 'button')
  expect(heightBtn).toHaveAttribute('title', autoLabel)
  expect(heightBtn).toHaveTextContent(`Height ×${autoFactor}`)
  expect(heightBtn.closest('[aria-hidden="true"]')).toBeNull()

  fireEvent.click(screen.getByRole('button', { name: 'Expand route' }))
  const point = screen.getByRole('slider', { name: 'Route point' })
  fireEvent.change(point, { target: { value: '1' } })
  fireEvent.click(screen.getByRole('button', { name: 'Measure' }))
  fireEvent.change(point, { target: { value: '2' } })
  const segmentText = screen.getByTestId('route-segment-readout').textContent
  const expandedAutoSvg = sceneSvg.innerHTML

  await user.click(heightBtn)
  expect(within(instrumentBar).getByRole('button', { name: naturalLabel })).toBe(heightBtn)
  expect(heightBtn).toHaveAttribute('title', naturalLabel)
  expect(heightBtn).toHaveFocus()
  expect(heightBtn).toHaveTextContent('Height ×1')
  expect(sceneSvg.innerHTML).not.toBe(expandedAutoSvg)
  expect(point).toHaveValue('2')
  expect(screen.getByTestId('route-segment-readout').textContent).toBe(segmentText)
  expect(screen.getByTestId('route-anchor-point')).toBeInTheDocument()

  await user.click(screen.getByRole('button', { name: 'Overhead' }))
  expect(within(instrumentBar).queryByRole('button')).not.toBeInTheDocument()
  expect(within(instrumentBar).getByText('North up')).toBeVisible()

  await user.click(screen.getByRole('button', { name: '3D elevation' }))
  const restoredBtn = within(instrumentBar).getByRole('button', { name: naturalLabel })
  await user.click(screen.getByRole('button', { name: 'Collapse route' }))
  expect(within(instrumentBar).getByRole('button', { name: naturalLabel })).toBe(restoredBtn)

  fireEvent.change(point, { target: { value: '0' } })
  restoredBtn.focus()
  await user.keyboard('{Enter}')
  expect(restoredBtn).toHaveFocus()
  expect(restoredBtn).toHaveAccessibleName(autoLabel)
  expect(sceneSvg.innerHTML).toBe(initialSvg)

  await user.keyboard(' ')
  expect(restoredBtn).toHaveFocus()
  expect(restoredBtn).toHaveAccessibleName(naturalLabel)

  rerender(
    <RouteExplorer
      coordinates={loop.coordinates.map(([lon, lat]): [number, number] => [lon, lat])}
      elevations={[...loop.elevations!]}
    />,
  )
  expect(within(instrumentBar).getByRole('button', { name: autoLabel })).toBeVisible()
  expect(sceneSvg.innerHTML).toBe(initialSvg)
})

it('keeps active tour running on pointer and keyboard height toggles', async () => {
  const user = userEvent.setup()
  try {
    vi.stubGlobal('requestAnimationFrame', () => 1)
    vi.stubGlobal('cancelAnimationFrame', () => {})

    render(<RouteExplorer {...loop} />)
    const instrumentBar = screen.getByTestId('route-instrument-bar')
    const heightBtn = within(instrumentBar).getByRole('button')
    await user.click(screen.getByRole('button', { name: 'Play route tour' }))
    expect(screen.getByRole('button', { name: 'Pause route tour' })).toBeInTheDocument()

    await user.click(heightBtn)
    expect(screen.getByRole('button', { name: 'Pause route tour' })).toBeInTheDocument()
    await user.keyboard('{Enter}')
    expect(screen.getByRole('button', { name: 'Pause route tour' })).toBeInTheDocument()

    firePointer(screen.getByRole('img'), 'pointerdown', {
      pointerId: 40,
      button: 0,
      isPrimary: true,
      clientX: 200,
      clientY: 130,
    })
    expect(screen.getByRole('button', { name: 'Play route tour' })).toBeInTheDocument()
  } finally {
    vi.unstubAllGlobals()
  }
})

it('omits the height scale button for automatic 1x, flat, and missing-height routes', () => {
  const cliff: RouteProps = {
    coordinates: [
      [0, 0],
      [0.001, 0],
    ],
    elevations: [0, 10_000],
  }
  expect(projectRoute(cliff, 25)!.exaggeration).toBe(1)

  const { rerender } = render(<RouteExplorer {...cliff} />)
  const instrumentBar = screen.getByTestId('route-instrument-bar')
  expect(within(instrumentBar).getByText('Height ×1')).toBeVisible()
  expect(within(instrumentBar).queryByRole('button')).not.toBeInTheDocument()

  rerender(<RouteExplorer coordinates={loop.coordinates} elevations={[10, 10, 10, 10]} />)
  expect(within(instrumentBar).getByText('North up')).toBeVisible()
  expect(within(instrumentBar).queryByRole('button')).not.toBeInTheDocument()

  rerender(<RouteExplorer coordinates={loop.coordinates} elevations={null} />)
  expect(within(instrumentBar).getByText('North up')).toBeVisible()
  expect(within(instrumentBar).queryByRole('button')).not.toBeInTheDocument()
})

describe('3D true-scale guidance', () => {
  it('updates timed 3D guidance at true scale without changing defaults or labels', async () => {
    const user = userEvent.setup()
    const timedRepeat: RouteProps = {
      coordinates: [
        [103, 1],
        [103.005, 1.005],
        [103.005, 1.005],
        [103.01, 1.01],
        [103.015, 1],
      ],
      elevations: [12, 30, 30, 49, 20],
      elapsedSeconds: [0, 60, 180, 240, 300],
    }
    const timedFactor = projectRoute(timedRepeat, 25)!.exaggeration
    expect(timedFactor).toBeGreaterThan(1)

    render(<RouteExplorer {...timedRepeat} />)
    const instrumentBar = screen.getByTestId('route-instrument-bar')
    const timedAutoLabel = `Height ×${timedFactor}. Use equal height and distance scales`
    const timedNaturalLabel = `Height ×1. Exaggerate height ${timedFactor} times`

    expect(screen.getByText('20 s tour · Follows recorded time')).toBeVisible()
    expect(screen.getByText('Drag to rotate. Dashed line shows lowest height.')).toBeVisible()
    expect(screen.getByText('Same position')).toBeVisible()

    const timedHeightBtn = within(instrumentBar).getByRole('button', { name: timedAutoLabel })
    const heightIcon = timedHeightBtn.querySelector('svg.route-height-icon')
    expect(heightIcon).not.toBeNull()
    expect(heightIcon).toHaveAttribute('aria-hidden', 'true')
    expect(heightIcon).toHaveAttribute('focusable', 'false')

    await user.click(timedHeightBtn)
    expect(within(instrumentBar).getByRole('button', { name: timedNaturalLabel })).toBe(
      timedHeightBtn,
    )
    expect(screen.getByText('Drag to rotate. Height is at true scale.')).toBeVisible()
    expect(screen.queryByText(/dashed line/i)).not.toBeInTheDocument()
    expect(screen.getByText('20 s tour · Follows recorded time')).toBeVisible()
    expect(screen.getByText('Same position')).toBeVisible()
    expect(timedHeightBtn.querySelector('svg.route-height-icon')).toBe(heightIcon)

    await user.click(screen.getByRole('button', { name: 'Overhead' }))
    expect(screen.getByText('Tap route to inspect GPX height.')).toBeVisible()
    expect(screen.queryByText(/true scale/i)).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '3D elevation' }))
    expect(screen.getByText('Drag to rotate. Height is at true scale.')).toBeVisible()

    await user.click(within(instrumentBar).getByRole('button', { name: timedNaturalLabel }))
    expect(screen.getByText('Drag to rotate. Dashed line shows lowest height.')).toBeVisible()
  })

  it('updates untimed 3D guidance across reversible height-scale toggles', async () => {
    const user = userEvent.setup()
    const loopFactor = projectRoute(loop, 25)!.exaggeration
    const untimedDashedHint =
      'Drag to rotate. The dashed line shows the GPX track at its lowest elevation.'

    render(<RouteExplorer {...loop} />)
    const instrumentBar = screen.getByTestId('route-instrument-bar')
    expect(screen.getByText(untimedDashedHint)).toBeVisible()

    await user.click(
      within(instrumentBar).getByRole('button', {
        name: `Height ×${loopFactor}. Use equal height and distance scales`,
      }),
    )
    expect(screen.getByText('Drag to rotate. Height is at true scale.')).toBeVisible()

    await user.click(
      within(instrumentBar).getByRole('button', {
        name: `Height ×1. Exaggerate height ${loopFactor} times`,
      }),
    )
    expect(screen.getByText(untimedDashedHint)).toBeVisible()
  })

  it('uses true-scale 3D guidance and overhead guidance for automatic 1x routes', async () => {
    const user = userEvent.setup()
    const cliff: RouteProps = {
      coordinates: [
        [0, 0],
        [0.001, 0],
      ],
      elevations: [0, 10_000],
    }

    render(<RouteExplorer {...cliff} />)
    const instrumentBar = screen.getByTestId('route-instrument-bar')
    expect(within(instrumentBar).getByText('Height ×1')).toBeVisible()
    expect(screen.getByText('Drag to rotate. Height is at true scale.')).toBeVisible()

    await user.click(screen.getByRole('button', { name: 'Overhead' }))
    expect(screen.getByText('Tap the route to inspect a recorded GPX height.')).toBeVisible()
  })

  it('preserves flat, missing-height, and single-point fallback guidance', () => {
    const { rerender } = render(
      <RouteExplorer coordinates={loop.coordinates} elevations={[10, 10, 10, 10]} />,
    )
    expect(screen.getByText('All recorded GPX heights are equal.')).toBeVisible()

    rerender(<RouteExplorer coordinates={loop.coordinates} elevations={null} />)
    expect(
      screen.getByText('The profile and 3D view need a recorded GPX height at every point.'),
    ).toBeVisible()

    rerender(<RouteExplorer coordinates={[[103, 1]]} elevations={[10]} />)
    expect(screen.getByText('One recorded GPX point.')).toBeVisible()
  })
})

describe('route-format scene helpers', () => {
  it('batches 3D curtain quads with consistent left-to-right winding across closed loops', () => {
    const path = buildCurtainPath([
      { x: 100, y: 80, ground: 120 },
      { x: 200, y: 60, ground: 120 },
      { x: 100, y: 70, ground: 130 },
    ])
    const moves = path.match(/M100 /g) ?? []
    expect(moves).toHaveLength(2)
  })

  it('computes scale bars, angle normalization, and route hit-testing', () => {
    const bar = computeScaleBar(0.15, 5000)
    expect(bar?.label).toBe('500 m')
    expect(computeScaleBar(0.15, 0)).toBeNull()

    expect(normalizeAngle(190)).toBe(-170)
    expect(normalizeAngle(-190)).toBe(170)

    const pts = [
      { x: 50, y: 100, ground: 120 },
      { x: 150, y: 100, ground: 120 },
    ]
    expect(findNearestRouteSample(pts, 145, 105)).toBe(1)
    expect(findNearestRouteSample(pts, 500, 250)).toBeNull()
  })
})

describe('touch scroll safety on scene and expanded sections', () => {
  it('guards scene touch scroll, child drag transfer, tap, and part switch', async () => {
    const user = userEvent.setup()
    const part1: RouteProps = { ...loop, partContext: { number: 1, total: 2 } }
    const { rerender } = render(<RouteExplorer {...part1} />)
    const sceneSvg = screen.getByRole('img')
    const backdrop = sceneSvg.querySelector('rect')!
    const slider = screen.getByRole('slider', { name: 'Route point' })
    const rotate = screen.getByRole('slider', { name: 'Rotate route' }) as HTMLInputElement
    mockSvgRect(sceneSvg, 440, 272)
    const capture = mockCapture(sceneSvg)

    // Vertical swipe returning to origin, outside lift, cancelled touch, and pinch never commit
    const target = projectRoute(loop, 25)!.screen[2]!
    const [tx, ty] = [target.x - 100, target.y]
    touch(backdrop, 'pointerdown', 201, tx, ty)
    touch(backdrop, 'pointermove', 201, tx + 2, ty + 20)
    touch(backdrop, 'pointermove', 201, tx, ty)
    touch(backdrop, 'pointerup', 201, tx, ty)
    touch(backdrop, 'pointerdown', 202, tx, ty)
    touch(backdrop, 'pointerup', 202, tx, 300)
    touch(backdrop, 'pointerdown', 203, tx, ty)
    touch(backdrop, 'pointercancel', 203, tx, ty)
    touch(backdrop, 'pointerup', 203, tx, ty)
    touch(backdrop, 'pointerdown', 204, tx, ty)
    touch(backdrop, 'pointerdown', 205, tx + 40, ty, false)
    touch(backdrop, 'pointermove', 204, tx + 60, ty)
    touch(backdrop, 'pointerup', 204, tx, ty)
    expect(slider).toHaveValue('0')
    expect(rotate).toHaveValue('25')
    expect(capture.set).not.toHaveBeenCalled()

    // Horizontal drag on nested child captures outer SVG, survives bubbled child loss,
    // continues rotating on second move, and terminates on real outer capture loss or cancel
    touch(backdrop, 'pointerdown', 206, 150, 130)
    touch(backdrop, 'pointermove', 206, 154, 131)
    expect(capture.set).not.toHaveBeenCalled()
    expect(rotate).toHaveValue('25')

    touch(backdrop, 'pointermove', 206, 210, 132)
    expect(capture.set).toHaveBeenCalledWith(206)
    const angle1 = Number(rotate.value)
    expect(angle1).not.toBe(25)

    touch(backdrop, 'lostpointercapture', 206, 210, 132)
    touch(sceneSvg, 'pointermove', 206, 270, 134)
    const angle2 = Number(rotate.value)
    expect(angle2).not.toBe(angle1)

    capture.lose()
    touch(sceneSvg, 'lostpointercapture', 206, 270, 134)
    touch(sceneSvg, 'pointermove', 206, 340, 134)
    expect(rotate).toHaveValue(String(angle2))

    touch(backdrop, 'pointerdown', 207, 150, 130)
    touch(backdrop, 'pointermove', 207, 210, 131)
    const angle3 = Number(rotate.value)
    touch(sceneSvg, 'pointercancel', 207, 210, 131)
    touch(sceneSvg, 'pointermove', 207, 300, 131)
    expect(rotate).toHaveValue(String(angle3))

    // Stable tap on nested child survives a stable-prop rerender and commits on lift
    const tap = projectRoute(loop, angle3)!.screen[2]!
    touch(backdrop, 'pointerdown', 208, tap.x - 100, tap.y)
    rerender(<RouteExplorer {...part1} />)
    expect(slider).toHaveValue('0')
    touch(backdrop, 'pointerup', 208, tap.x - 98, tap.y - 2)
    expect(slider).toHaveValue('2')

    // Overhead mode ignores swipes returning to origin and selects on stable tap
    await user.click(screen.getByRole('button', { name: 'Overhead' }))
    mockSvgRect(sceneSvg, 640, 272)
    const ov = projectRoute(loop, null)!.screen[1]!
    touch(sceneSvg, 'pointerdown', 209, ov.x, ov.y)
    touch(sceneSvg, 'pointermove', 209, ov.x + 24, ov.y)
    touch(sceneSvg, 'pointerup', 209, ov.x, ov.y)
    touch(sceneSvg, 'pointerdown', 210, ov.x, ov.y)
    touch(sceneSvg, 'pointermove', 210, ov.x, ov.y + 24)
    touch(sceneSvg, 'pointerup', 210, ov.x, ov.y)
    expect(slider).toHaveValue('2')
    touch(sceneSvg, 'pointerdown', 211, ov.x, ov.y)
    touch(sceneSvg, 'pointerup', 211, ov.x, ov.y)
    expect(slider).toHaveValue('1')

    // Switching to another part discards stale pending touch state
    const part2: RouteProps = {
      coordinates: [
        [103.05, 1.02],
        [103.07, 1.03],
        [103.06, 1.02],
      ],
      elevations: [20, 65, 35],
      partContext: { number: 2, total: 2 },
    }
    const p2 = projectRoute(part2, null)!.screen[1]!
    touch(sceneSvg, 'pointerdown', 212, p2.x, p2.y)
    rerender(<RouteExplorer {...part2} />)
    touch(sceneSvg, 'pointerup', 212, p2.x, p2.y)
    expect(slider).toHaveValue('0')
  })

  it('preserves expanded section attribution during vertical touch scrolls', async () => {
    const user = userEvent.setup()
    const degPerM = 180 / (Math.PI * 6_371_008.8)
    const timedRoute: RouteProps = {
      coordinates: [0, 500, 1020, 1500, 1995, 1995, 2500].map((m) => [103 + m * degPerM, 1]),
      elevations: [12, 24, 30, 18, 22, 22, 16],
      elapsedSeconds: [0, 155, 318, 470, 625, 745, 905],
    }

    const { container } = render(<RouteExplorer {...timedRoute} />)
    await user.click(container.querySelector<HTMLElement>('.route-sections summary')!)
    const list = screen.getByRole('list', { name: 'Route sections' })
    await user.click(within(list).getAllByRole('button')[0]!)

    const slider = screen.getByRole('slider', { name: 'Route point' }) as HTMLInputElement
    const readout = () => screen.getByTestId('route-segment-readout')
    const profileSvg = screen.getByTestId('elevation-profile-svg')
    const sceneSvg = screen.getByRole('img')
    expect(slider.valueAsNumber).toBe(318)
    expect(readout()).toHaveTextContent('Section 1 of 3')

    // Vertical touch scrolls on expanded profile and scene keep endpoint and section intact
    mockSvgRect(profileSvg, 640, 132)
    touch(profileSvg, 'pointerdown', 301, 600, 60)
    touch(profileSvg, 'pointermove', 301, 602, 84)
    touch(profileSvg, 'pointerup', 301, 600, 60)
    expect(slider.valueAsNumber).toBe(318)
    expect(readout()).toHaveTextContent('Section 1 of 3')

    const [vbX = 0, vbY = 0, vbW = 440, vbH = 272] = (sceneSvg.getAttribute('viewBox') ?? '')
      .split(' ')
      .map(Number)
    mockSvgRect(sceneSvg, vbW, vbH)
    const endTarget = projectRoute(timedRoute, 25)!.screen[6]!
    const [sx, sy] = [endTarget.x - vbX, endTarget.y - vbY]
    touch(sceneSvg, 'pointerdown', 302, sx, sy)
    touch(sceneSvg, 'pointermove', 302, sx + 1, sy + 20)
    touch(sceneSvg, 'pointerup', 302, sx, sy)
    expect(slider.valueAsNumber).toBe(318)
    expect(screen.getByRole('slider', { name: 'Rotate route' })).toHaveValue('25')
    expect(readout()).toHaveTextContent('Section 1 of 3')

    // Deliberate stable touch tap on profile commits endpoint on lift and clears section label
    touch(profileSvg, 'pointerdown', 303, 600, 60)
    expect(slider.valueAsNumber).toBe(318)
    touch(profileSvg, 'pointerup', 303, 601, 61)
    expect(slider.valueAsNumber).toBe(905)
    expect(readout().textContent).not.toContain('Section 1 of 3')
    expect(screen.getByTestId('route-anchor-point')).toBeInTheDocument()
  })
})
