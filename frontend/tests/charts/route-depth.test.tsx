import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as routeDepth from '@/charts/route-depth'
import RouteExplorer from '@/charts/route-explorer'
import { buildPointTokens, fmtCoord } from '@/charts/route-format'
import { projectRoute, type RouteProps, type ScreenPoint } from '@/charts/route-projection'
import { RouteScene } from '@/charts/route-scene'
import * as routeTrail from '@/charts/route-trail'

type Gap = readonly [number, number]
const OVERPASS: RouteProps = {
  coordinates: [
    [-122.68334, 45.51712],
    [-122.6818, 45.51727],
    [-122.6782, 45.5205],
    [-122.68, 45.52306],
    [-122.6818, 45.52273],
    [-122.6782, 45.5195],
  ],
  elevations: [80, 115, 115, 60, 25, 25],
}
const pts = (...rows: [number, number, number][]): ScreenPoint[] =>
  rows.map(([x, y, ground]) => ({ x, y, ground }))
// Seg 0->1 (len 200) crosses seg 3->4 (len 120) at (140,140): t=0.2 (arc 40), u=0.5 (arc 480), total 540.
// Mean ground of seg 0->1 is 200 (< 215), while interpolated ground at t=0.2 is 236 (> 215).
const X = pts([100, 140, 260], [300, 140, 140], [300, 80, 140], [140, 80, 215], [140, 200, 215])

function expectSingleGap(gaps: readonly Gap[], total: number, rear: number, front: number) {
  expect(gaps).toHaveLength(1)
  const [s, e] = gaps[0]!
  expect(Number.isFinite(s) && Number.isFinite(e) && s >= 0 && e <= total).toBe(true)
  expect(e > s && e - s < 40 && s < rear && e > rear && (front < s - 1 || front > e + 1)).toBe(true)
}
const subpaths = (d: string) =>
  d
    .split(/(?=M)/)
    .filter(Boolean)
    .map((s) =>
      [...s.matchAll(/(-?[\d.]+),(-?[\d.]+)/g)].map((m) => [Number(m[1]), Number(m[2])] as const),
    )
const pathLen = (d: string) =>
  subpaths(d).reduce(
    (t, s) => s.slice(1).reduce((a, p, i) => a + Math.hypot(p[0] - s[i]![0], p[1] - s[i]![1]), t),
    0,
  )
const fullTrail = (svg: Element) =>
  [...svg.querySelectorAll('g')].find(
    (g) => !g.hasAttribute('data-testid') && g.querySelector('path'),
  )!
function expectTrail(group: Element, expected: string) {
  const paths = [...group.querySelectorAll('path')]
  expect(group.getAttribute('stroke-dasharray')).toBeNull()
  expect(paths.length).toBeGreaterThan(0)
  for (const p of paths) {
    expect(p.getAttribute('stroke-dasharray')).toBeNull()
    const d = p.getAttribute('d') ?? ''
    if (expected === 'single') expect(subpaths(d)).toHaveLength(1)
    else expect(d).toBe(expected)
  }
}

function tapSvg(svg: Element, x: number, y: number) {
  for (const type of ['pointerdown', 'pointerup'] as const) {
    const buttons = type === 'pointerdown' ? 1 : 0
    const ev = new MouseEvent(type, { bubbles: true, clientX: x, clientY: y, buttons })
    fireEvent(svg, Object.assign(ev, { pointerId: 1, pointerType: 'mouse' }))
  }
}

afterEach(() => vi.restoreAllMocks())

describe('route-depth geometry', () => {
  it('gaps rear arm by interpolated ground, picks front endpoint, and retains unrounded crossings', () => {
    const fwd = routeDepth.buildRouteDepth(X)
    expectSingleGap(fwd.gaps, 540, 480, 40)
    expect(routeDepth.frontSampleAt(fwd, 140, 140)).toBe(0)
    expect(routeDepth.frontSampleAt(fwd, 100, 140)).toBeNull()
    const rev = routeDepth.buildRouteDepth([...X].reverse())
    expectSingleGap(rev.gaps, 540, 60, 500)
    expect(routeDepth.frontSampleAt(rev, 140, 140)).toBe(4)
    // Unrounded seg 0->1 ends at x=50.04 and crosses seg 3->4 at (50.02,40); 0.1 rounding separates them.
    const near = pts([50.04, 40, 200], [0, 40, 200], [0, 0, 140], [50.06, 0, 140], [49.98, 80, 140])
    const nd = routeDepth.buildRouteDepth(near)
    expectSingleGap(nd.gaps, 220.11, 180.1, 0.02)
    expect(routeDepth.frontSampleAt(nd, 50.02, 40)).toBe(0)
  })
  it('ignores equal/near-equal depth and collinear retraces, and handles repeated or empty inputs', () => {
    for (const g of [160, 160.2]) {
      const p = pts([100, 140, g], [300, 140, g], [300, 80, 160], [200, 80, 160], [200, 200, 160])
      const d = routeDepth.buildRouteDepth(p)
      expect([d.gaps, routeDepth.frontSampleAt(d, 200, 140)]).toEqual([[], null])
    }
    const r = pts([20, 40, 220], [160, 40, 220], [300, 40, 220], [160, 40, 150], [20, 40, 150])
    const retrace = routeDepth.buildRouteDepth(r)
    expect([retrace.gaps, routeDepth.frontSampleAt(retrace, 160, 40)]).toEqual([[], null])
    const dup = routeDepth.buildRouteDepth([X[0]!, ...X.slice(0, 4), X[3]!, X[4]!])
    expectSingleGap(dup.gaps, 540, 480, 40)
    expect(routeDepth.frontSampleAt(dup, 140, 140)).toBe(1)
    expect(routeDepth.buildRouteDepth([]).gaps).toEqual([])
    expect(routeDepth.frontSampleAt(dup, Number.NaN, 140)).toBeNull()
  })
})

describe('buildTrailPath', () => {
  it('reuses path prefixes across gaps, duplicate samples and fully hidden segments', () => {
    const line = [0, 100, 100, 150, 200, 260, 300].map((x) => ({ x, y: 0, ground: 0 }))
    const tokens = buildPointTokens(line).trailTokens
    const gaps: Gap[] = [
      [10, 20],
      [50, 70],
      [120, 220],
      [285, 300],
    ]
    const trail = routeTrail.buildTrailPath(line, tokens, gaps)
    const p1 = 'M0,0L10,0M20,0L50,0M70,0L100,0'
    const p3 = `${p1}L120,0`
    const p5 = `${p3}M220,0L260,0`
    const slices = trail.ends.map((e) => trail.full.slice(0, e))
    expect(slices).toEqual(['', p1, p1, p3, p3, p5, `${p5}L285,0`])
    expect(subpaths(routeTrail.buildTrailPath(line, tokens, []).full)).toHaveLength(1)
    expect(routeTrail.buildTrailPath(line, tokens, [[0, 300]]).full).toBe('')
    const diag = pts([0.04, 0.04, 0], [30.04, 40.04, 0])
    const dTok = buildPointTokens(diag).trailTokens
    expect(routeTrail.buildTrailPath(diag, dTok, [[10, 25]]).full).toBe('M0,0L6,8M15,20L30,40')
    expect(routeTrail.buildTrailPath([], [], [])).toEqual({ full: '', ends: [] })
    const slice = (a: number, b: number) => routeTrail.sliceTrailPath(trail, line, a, b)
    expect([slice(2, 5), slice(5, 2)]).toEqual([slice(5, 2), 'M100,0L120,0M220,0L260,0'])
    expect([slice(3, 5), slice(1, 0)]).toEqual(['M220,0L260,0', p1])
    expect([slice(3, 4), slice(2, 2), slice(1, 2)]).toEqual(['', '', ''])
  })
})

describe('RouteExplorer depth integration', () => {
  it('renders gapped paths without dasharrays, picks front arm, memoizes cursor moves, and leaves overhead single-subpath', () => {
    const proj = projectRoute(OVERPASS, 0)!
    const exp = routeDepth.buildRouteDepth(proj.screen)
    const { trailTokens } = buildPointTokens(proj.screen)
    const trail = routeTrail.buildTrailPath(proj.screen, trailTokens, exp.gaps)
    const ungappedLen = pathLen(routeTrail.buildTrailPath(proj.screen, trailTokens, []).full)
    const gapLen = exp.gaps.reduce((s, [a, b]) => s + (b - a), 0)
    expect(exp.gaps.length).toBeGreaterThan(0)
    expect(subpaths(trail.full)).toHaveLength(exp.gaps.length + 1)
    expect(Math.abs(pathLen(trail.full) - (ungappedLen - gapLen))).toBeLessThan(1)

    const depthSpy = vi.spyOn(routeDepth, 'buildRouteDepth')
    const trailSpy = vi.spyOn(routeTrail, 'buildTrailPath')
    render(<RouteExplorer {...OVERPASS} />)
    const slider = (name: string) => screen.getByRole('slider', { name }) as HTMLInputElement
    fireEvent.change(slider('Rotate route'), { target: { value: '0' } })
    const svg = screen.getByRole('img')
    const rect = { left: 0, top: 0, right: 440, bottom: 272, width: 440, height: 272 } as DOMRect
    vi.spyOn(svg, 'getBoundingClientRect').mockReturnValue(rect)
    const [depthCalls, trailCalls] = [depthSpy.mock.calls.length, trailSpy.mock.calls.length]
    expect(depthCalls >= 1 && trailCalls >= 1).toBe(true)
    expectTrail(fullTrail(svg), trail.full)

    const [a, b] = [proj.screen[1]!, proj.screen[2]!]
    const active = () => screen.getByTestId('route-active-track')
    const crossX = () =>
      Number(screen.getByTestId('profile-crosshair').querySelector('line')?.getAttribute('x1'))
    const startX = crossX()
    // Tilted viewBox starts at x=100; tapping the overpass crossing must pick the 115 m front arm.
    tapSvg(svg, (a.x + b.x) / 2 - 100, (a.y + b.y) / 2)
    const point = slider('Route point')
    const selected = Number(point.value)
    expect([1, 2]).toContain(selected)
    expect(screen.getByTestId('route-readout')).toHaveTextContent('115 m')
    expectTrail(active(), trail.full.slice(0, trail.ends[selected]))
    const frontX = crossX()
    expect(frontX).toBeGreaterThan(startX)
    fireEvent.change(point, { target: { value: '5' } })
    expect(crossX()).toBeGreaterThan(frontX)
    expectTrail(fullTrail(svg), trail.full)
    expectTrail(active(), trail.full.slice(0, trail.ends[5]))
    expect(depthSpy).toHaveBeenCalledTimes(depthCalls)
    expect(trailSpy).toHaveBeenCalledTimes(trailCalls)
    fireEvent.click(screen.getByRole('button', { name: 'Overhead' }))
    expectTrail(fullTrail(svg), 'single')
    expectTrail(active(), 'single')
  })

  it('highlights only the measured interval symmetrically across gaps and restores default on Clear', () => {
    const { screen: s } = projectRoute(OVERPASS, 0)!
    const { trailTokens } = buildPointTokens(s)
    const trail = routeTrail.buildTrailPath(s, trailTokens, routeDepth.buildRouteDepth(s).gaps)
    render(<RouteExplorer {...OVERPASS} />)
    const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
    const set = (name: string, v: number) =>
      fireEvent.change(screen.getByRole('slider', { name }), { target: { value: String(v) } })
    const byId = (id: string) => screen.getByTestId(id)
    const crossX = () => Number(byId('profile-crosshair').querySelector('line')?.getAttribute('x1'))
    const clip = () => {
      const r = byId('elevation-profile-svg').querySelector('clipPath rect')!
      return [Number(r.getAttribute('x')), Number(r.getAttribute('width'))] as const
    }

    click('Expand route')
    set('Rotate route', 0)
    set('Route point', 3)
    const x3 = crossX()
    click('Measure')
    expect(screen.queryByTestId('route-active-track')).toBeNull()
    expect(screen.queryByTestId('profile-active-track')).toBeNull()

    set('Route point', 5)
    const [x5, fwdClip, span35] = [crossX(), clip(), routeTrail.sliceTrailPath(trail, s, 3, 5)]
    expect(subpaths(span35)).toHaveLength(2)
    expect(span35).not.toBe(trail.full.slice(0, trail.ends[5]))
    expectTrail(byId('route-active-track'), span35)
    expect(
      byId('route-anchor-point').compareDocumentPosition(byId('route-selected-point')) & 4,
    ).toBe(4)
    expect([fwdClip[0], fwdClip[0] + fwdClip[1]]).toEqual([
      expect.closeTo(x3, 1),
      expect.closeTo(x5, 1),
    ])

    click('Clear')
    click('Measure')
    set('Route point', 3)
    expectTrail(byId('route-active-track'), span35)
    expect(clip()).toEqual(fwdClip)

    click('Clear')
    expectTrail(byId('route-active-track'), trail.full.slice(0, trail.ends[3]))
    expect(clip()).toEqual([0, expect.closeTo(x3, 1)])
    set('Route point', 5)
    expect(clip()).toEqual([0, 640])
  })
})

describe('outbound direction cue', () => {
  const CLOSED_LOOP: RouteProps = {
    coordinates: [
      [0, 0],
      [0.003, 0],
      [0.01, 0],
      [0.01, 0.01],
      [0, 0.01],
      [0, 0],
    ],
    elevations: [20, 32, 60, 110, 60, 20],
  }
  const SQ = pts(
    [100, 100, 100],
    [200, 100, 100],
    [200, 200, 100],
    [100, 200, 100],
    [100, 100, 100],
  )
  const expectedTransform = (cue: routeTrail.OutboundDirectionCue) =>
    `translate(${fmtCoord(cue.x)} ${fmtCoord(cue.y)}) rotate(${fmtCoord(cue.angleDeg)})`

  it('computes exact screen-space direction, follows reversal, and suppresses ambiguous geometry', () => {
    const cue = routeTrail.findOutboundDirectionCue
    expect(cue(SQ)).toEqual({ x: 168, y: 100, angleDeg: 0 })
    expect(cue([...SQ].reverse())).toEqual({ x: 100, y: 168, angleDeg: 90 })
    expect(cue([SQ[0]!, SQ[0]!, ...SQ])).toEqual({ x: 168, y: 100, angleDeg: 0 })

    const jittered = [
      ...Array.from({ length: 26 }, (_, i) => ({
        x: 100 + 4 * i,
        y: 100 + (i % 2 ? 1 : -1),
        ground: 100,
      })),
      ...pts([200, 200, 100], [100, 200, 100], [100, 99, 100]),
    ]
    const jitterCue = cue(jittered)
    expect(jitterCue).not.toBeNull()
    expect(Math.abs(jitterCue!.angleDeg)).toBeLessThan(5)

    // Distant gaps and pre-start/zero-width contacts pass; any gap in (0, 82] suppresses.
    expect(cue(SQ, [[180, 200]])).toEqual({ x: 168, y: 100, angleDeg: 0 })
    expect(cue(SQ, [[83, 95]])).toEqual({ x: 168, y: 100, angleDeg: 0 })
    expect(
      cue(SQ, [
        [-20, -5],
        [-10, 0],
        [0, 0],
        [40, 40],
        [68, 68],
        [82, 82],
        [50, 30],
        [Number.NaN, 50],
      ]),
    ).toEqual({ x: 168, y: 100, angleDeg: 0 })
    expect(cue(SQ, [[0, 10]])).toBeNull()
    expect(cue(SQ, [[-5, 5]])).toBeNull()
    expect(cue(SQ, [[30, 50]])).toBeNull()
    expect(cue(SQ, [[62, 74]])).toBeNull()
    expect(cue(SQ, [[45, 54]])).toBeNull()
    expect(cue(SQ, [[82, 95]])).toBeNull()

    // Suppress short, stationary, non-finite, bend, retrace, repeated, foreshortened, near-start.
    expect(cue(pts([100, 100, 0], [110, 100, 0], [100, 100, 0]))).toBeNull()
    expect(
      cue(pts([100, 100, 0], [160, 100, 0], [160, 160, 0], [100, 160, 0], [100, 100, 0])),
    ).toBeNull()
    expect(cue(pts([100, 100, 0], [100, 100, 0], [100, 100, 0]))).toBeNull()
    expect(cue(pts([100, 100, 0], [Number.NaN, 100, 0], [200, 100, 0]))).toBeNull()
    expect(
      cue(pts([100, 100, 0], [168, 100, 0], [168, 200, 0], [100, 200, 0], [100, 100, 0])),
    ).toBeNull()
    expect(cue(pts([100, 100, 0], [260, 100, 0], [100, 100, 0]))).toBeNull()
    expect(cue([...SQ.slice(0, -1), ...SQ])).toBeNull()
    expect(
      cue(pts([100, 100, 0], [240, 100, 0], [240, 110, 0], [100, 110, 0], [100, 100, 0])),
    ).toBeNull()
    const nearStart = pts(
      [100, 100, 0],
      [130, 100, 0],
      [130, 120, 0],
      [80, 120, 0],
      [80, 220, 0],
      [200, 220, 0],
      [200, 100, 0],
      [100, 100, 0],
    )
    expect(cue(nearStart)).toBeNull()
  })

  it('renders 0 or 1 decorative chevron, tracks camera and reversal without blocking taps, and memoizes scrubs', () => {
    const cueSpy = vi.spyOn(routeTrail, 'findOutboundDirectionCue')
    const { rerender } = render(<RouteExplorer {...CLOSED_LOOP} />)
    const svg = screen.getByRole('img')
    const rect = { left: 0, top: 0, right: 440, bottom: 272, width: 440, height: 272 } as DOMRect
    vi.spyOn(svg, 'getBoundingClientRect').mockReturnValue(rect)

    const proj25 = projectRoute(CLOSED_LOOP, 25)!
    const cue25 = routeTrail.findOutboundDirectionCue(
      proj25.screen,
      routeDepth.buildRouteDepth(proj25.screen).gaps,
    )!
    expect(cue25).not.toBeNull()
    const chevrons = screen.getAllByTestId('route-outbound-chevron')
    expect(chevrons).toHaveLength(1)
    expect(chevrons[0]).toHaveAttribute('aria-hidden', 'true')
    expect(chevrons[0]).toHaveAttribute('pointer-events', 'none')
    expect(chevrons[0]).toHaveAttribute('transform', expectedTransform(cue25))
    const cuePaths = chevrons[0]!.querySelectorAll('path')
    expect(cuePaths).toHaveLength(2)
    const casingOpacity = Number(cuePaths[0]!.getAttribute('stroke-opacity'))
    expect(casingOpacity).toBeGreaterThan(0)
    expect(casingOpacity).toBeLessThan(1)
    expect(Number(cuePaths[0]!.getAttribute('stroke-width'))).toBeLessThan(4.5)

    const slider = (name: string) => screen.getByRole('slider', { name }) as HTMLInputElement
    fireEvent.change(slider('Rotate route'), { target: { value: '90' } })
    const proj90 = projectRoute(CLOSED_LOOP, 90)!
    const cue90 = routeTrail.findOutboundDirectionCue(
      proj90.screen,
      routeDepth.buildRouteDepth(proj90.screen).gaps,
    )!
    expect(expectedTransform(cue90)).not.toBe(expectedTransform(cue25))
    expect(screen.getByTestId('route-outbound-chevron')).toHaveAttribute(
      'transform',
      expectedTransform(cue90),
    )

    fireEvent.change(slider('Rotate route'), { target: { value: '25' } })
    const callsBeforeScrub = cueSpy.mock.calls.length
    // Tapping right on the chevron must reach the scene and select the outbound sample.
    tapSvg(screen.getByTestId('route-outbound-chevron'), cue25.x - 100, cue25.y)
    expect(Number(slider('Route point').value)).toBe(1)
    expect(screen.queryByTestId('route-outbound-chevron')).toBeNull()
    expect(cueSpy).toHaveBeenCalledTimes(callsBeforeScrub)

    fireEvent.change(slider('Route point'), { target: { value: '0' } })
    expect(screen.getAllByTestId('route-outbound-chevron')).toHaveLength(1)
    expect(cueSpy).toHaveBeenCalledTimes(callsBeforeScrub)

    // Reversing recorded order (untimed, overhead) moves the chevron to the reversed outbound arm.
    const reversed = [...CLOSED_LOOP.coordinates].reverse()
    rerender(<RouteExplorer coordinates={reversed} elevations={null} />)
    const revCue = routeTrail.findOutboundDirectionCue(
      projectRoute({ coordinates: reversed, elevations: null }, null)!.screen,
    )!
    expect(expectedTransform(revCue)).not.toBe(expectedTransform(cue25))
    expect(screen.getAllByTestId('route-outbound-chevron')).toHaveLength(1)
    expect(screen.getByTestId('route-outbound-chevron')).toHaveAttribute(
      'transform',
      expectedTransform(revCue),
    )

    // Open routes and out-and-backs render zero chevrons.
    rerender(<RouteExplorer {...OVERPASS} />)
    expect(screen.queryByTestId('route-outbound-chevron')).toBeNull()
    rerender(
      <RouteExplorer
        coordinates={[
          [0, 0],
          [0.01, 0],
          [0, 0],
        ]}
        elevations={null}
      />,
    )
    expect(screen.queryByTestId('route-outbound-chevron')).toBeNull()
  })

  it('hides on non-start indices, pre-cue gaps, open projections, and 3D split ends', () => {
    const cueSpy = vi.spyOn(routeTrail, 'findOutboundDirectionCue')
    const dupStart: RouteProps = {
      coordinates: [CLOSED_LOOP.coordinates[0]!, ...CLOSED_LOOP.coordinates],
      elevations: [CLOSED_LOOP.elevations![0]!, ...CLOSED_LOOP.elevations!],
    }
    const { rerender, unmount } = render(<RouteExplorer {...dupStart} />)
    const slider = () => screen.getByRole('slider', { name: 'Route point' }) as HTMLInputElement
    expect(screen.getAllByTestId('route-outbound-chevron')).toHaveLength(1)
    const afterDupStart = cueSpy.mock.calls.length
    expect(afterDupStart).toBeGreaterThan(0)

    // Coincident duplicate start (index 1) leaves traversedTrail empty, yet must hide the cue.
    fireEvent.change(slider(), { target: { value: '1' } })
    expect(screen.queryByTestId('route-active-track')).toBeNull()
    expect(screen.queryByTestId('route-outbound-chevron')).toBeNull()
    expect(cueSpy).toHaveBeenCalledTimes(afterDupStart)

    // Finish index coinciding with start also hides the cue; returning to index 0 restores it.
    fireEvent.change(slider(), { target: { value: String(dupStart.coordinates.length - 1) } })
    expect(screen.queryByTestId('route-outbound-chevron')).toBeNull()
    fireEvent.change(slider(), { target: { value: '0' } })
    expect(screen.getAllByTestId('route-outbound-chevron')).toHaveLength(1)
    expect(cueSpy).toHaveBeenCalledTimes(afterDupStart)

    // Obscured outgoing rear arm before [54, 82] suppresses the cue in 3D and restores in overhead.
    const obscuredRearArm: RouteProps = {
      coordinates: [
        [0, 0],
        [0.012, 0],
        [0.012, 0.01],
        [0.0012, 0.01],
        [0.0012, -0.004],
        [0, -0.004],
        [0, 0],
      ],
      elevations: [20, 20, 90, 90, 90, 20, 20],
    }
    const obscuredProj = projectRoute(obscuredRearArm, 25)!
    const obscuredGaps = routeDepth.buildRouteDepth(obscuredProj.screen).gaps
    expect(obscuredGaps).toHaveLength(1)
    expect(obscuredGaps[0]![0]).toBeGreaterThan(0)
    expect(obscuredGaps[0]![1]).toBeLessThan(54)
    expect(routeTrail.findOutboundDirectionCue(obscuredProj.screen, [])).not.toBeNull()
    rerender(<RouteExplorer {...obscuredRearArm} />)
    expect(screen.queryByTestId('route-outbound-chevron')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Overhead' }))
    expect(screen.getAllByTestId('route-outbound-chevron')).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: '3D elevation' }))
    expect(screen.queryByTestId('route-outbound-chevron')).toBeNull()

    // Open route whose endpoints meet only in projection skips cue construction.
    const openProjectedOverlap: RouteProps = {
      coordinates: [
        [0, 0],
        [0.003, 0],
        [0.01, 0],
        [0.01, 0.01],
        [0, 0.01],
        [0.00002, 0],
      ],
      elevations: CLOSED_LOOP.elevations,
    }
    const openProj = projectRoute(openProjectedOverlap, 25)!
    expect(
      Math.hypot(
        openProj.screen[openProj.screen.length - 1]!.x - openProj.screen[0]!.x,
        openProj.screen[openProj.screen.length - 1]!.y - openProj.screen[0]!.y,
      ),
    ).toBeLessThan(4)
    cueSpy.mockClear()
    rerender(<RouteExplorer {...openProjectedOverlap} />)
    expect(screen.getByTestId('route-start-marker')).toBeInTheDocument()
    expect(screen.getByTestId('route-finish-marker')).toBeInTheDocument()
    expect(screen.queryByTestId('route-outbound-chevron')).toBeNull()
    expect(cueSpy).not.toHaveBeenCalled()

    // Differing end elevations split endpoints in 3D (skipping cue), then coincide in Overhead.
    const splitEnds: RouteProps = {
      coordinates: CLOSED_LOOP.coordinates,
      elevations: [20, 32, 60, 110, 60, 75],
    }
    rerender(<RouteExplorer {...splitEnds} />)
    expect(screen.getByTestId('route-start-marker')).toBeInTheDocument()
    expect(screen.getByTestId('route-finish-marker')).toBeInTheDocument()
    expect(screen.queryByTestId('route-outbound-chevron')).toBeNull()
    expect(cueSpy).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Overhead' }))
    expect(screen.getByTestId('route-start-finish-marker')).toBeInTheDocument()
    expect(screen.getAllByTestId('route-outbound-chevron')).toHaveLength(1)
    expect(cueSpy).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: '3D elevation' }))
    expect(screen.queryByTestId('route-outbound-chevron')).toBeNull()
    expect(cueSpy).toHaveBeenCalledTimes(1)
    unmount()

    // Fully hidden traversed trail at non-zero index or anchored start omits the cue.
    const gappedStart = pts(
      [100, 100, 100],
      [110, 100, 100],
      [200, 100, 100],
      [200, 200, 100],
      [100, 200, 100],
      [100, 100, 100],
    )
    vi.spyOn(routeDepth, 'buildRouteDepth').mockReturnValue({ gaps: [[0, 15]], crossings: [] })
    cueSpy.mockClear()
    cueSpy.mockReturnValue({ x: 168, y: 100, angleDeg: 0 })
    const baseSceneProps = {
      screen: gappedStart,
      tilted: true,
      exaggeration: 1,
      rotation: 25,
      northAngle: 0,
      scale: 1,
      totalDistance: 400,
      combinedEndpoints: true,
      onRotate: vi.fn(),
      onSelectSample: vi.fn(),
    }
    const sceneView = render(<RouteScene {...baseSceneProps} selectedIndex={0} />)
    expect(screen.getAllByTestId('route-outbound-chevron')).toHaveLength(1)
    expect(cueSpy).toHaveBeenCalledTimes(1)

    sceneView.rerender(<RouteScene {...baseSceneProps} selectedIndex={1} />)
    expect(screen.queryByTestId('route-active-track')).toBeNull()
    expect(screen.queryByTestId('route-outbound-chevron')).toBeNull()
    expect(cueSpy).toHaveBeenCalledTimes(1)

    sceneView.rerender(<RouteScene {...baseSceneProps} selectedIndex={0} anchorIndex={2} />)
    expect(screen.queryByTestId('route-outbound-chevron')).toBeNull()
    expect(cueSpy).toHaveBeenCalledTimes(1)
  })

  it('omits the chevron behind the tilted start stem or dot and restores in the clear', () => {
    const descendingStart: RouteProps = {
      coordinates: [
        [0, 0],
        [-0.002, -0.0043],
        [0.002, -0.0065],
        [0.0065, -0.002],
        [0.0055, 0.0045],
        [0, 0],
      ],
      elevations: [150, 75, 40, 30, 90, 150],
    }
    const proj25 = projectRoute(descendingStart, 25)!
    expect(routeDepth.buildRouteDepth(proj25.screen).gaps).toEqual([])
    expect(routeTrail.findOutboundDirectionCue(proj25.screen, [])).not.toBeNull()

    render(<RouteExplorer {...descendingStart} />)
    expect(screen.getByTestId('route-start-finish-marker')).toBeInTheDocument()
    expect(screen.queryByTestId('route-outbound-chevron')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Overhead' }))
    expect(screen.getAllByTestId('route-outbound-chevron')).toHaveLength(1)

    fireEvent.click(screen.getByRole('button', { name: '3D elevation' }))
    expect(screen.queryByTestId('route-outbound-chevron')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /Use equal height and distance scales/i }))
    expect(screen.getAllByTestId('route-outbound-chevron')).toHaveLength(1)

    fireEvent.click(screen.getByRole('button', { name: /Exaggerate height/i }))
    expect(screen.queryByTestId('route-outbound-chevron')).toBeNull()

    const rotate = screen.getByRole('slider', { name: 'Rotate route' })
    fireEvent.change(rotate, { target: { value: '90' } })
    expect(screen.getAllByTestId('route-outbound-chevron')).toHaveLength(1)
  })
})
