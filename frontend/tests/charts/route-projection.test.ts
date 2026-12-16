import { describe, expect, it } from 'vitest'
import {
  nearestSample,
  prepareRoute,
  projectPreparedRoute,
  projectRoute,
  type RouteProps,
  type ScreenPoint,
} from '@/charts/route-projection'

const EARTH_RADIUS_M = 6_371_008.8
const RADIANS = Math.PI / 180

const track = (...pts: [number, number][]): [number, number][] => pts
const TRIANGLE = track([103, 1], [103.01, 1], [103.01, 1.01])

/** Synthetic demo loop matching scripts/demo.py geometry. */
function makeSyntheticDemoLoop(distance: number, gain: number, phase: number): RouteProps {
  const raw: [number, number, number][] = []
  for (let i = 0; i <= 240; i += 1) {
    const u = (2 * Math.PI * i) / 240
    const r =
      1 +
      0.34 * Math.cos(2 * u - 0.5) +
      0.24 * Math.sin(3 * u + phase) -
      0.14 * Math.cos(4 * u + 1.1) +
      0.09 * Math.sin(5 * u - 0.7) +
      0.05 * Math.cos(7 * u + 0.3)
    raw.push([
      1.25 * r * Math.cos(u) + 0.18 * Math.sin(2 * u + 0.6),
      0.88 * r * Math.sin(u) - 0.14 * Math.cos(3 * u - 0.4),
      Math.sin(u + phase) + 0.38 * Math.sin(3 * u - 0.8) + 0.12 * Math.cos(5 * u),
    ])
  }
  let length = 0
  let ascent = 0
  let lowest = Infinity
  for (let i = 0; i < raw.length; i += 1) {
    const pt = raw[i]!
    if (pt[2] < lowest) lowest = pt[2]
    if (i > 0) {
      const prev = raw[i - 1]!
      length += Math.hypot(pt[0] - prev[0], pt[1] - prev[1])
      ascent += Math.max(0, pt[2] - prev[2])
    }
  }
  const deg = distance / length / (EARTH_RADIUS_M * RADIANS)
  const cosLat = Math.cos(1.35 * RADIANS)
  return {
    coordinates: raw.map(([x, y]) => [103.82 + (x * deg) / cosLat, 1.35 + y * deg]),
    elevations: raw.map(([, , z]) => 12 + ((z - lowest) * gain) / ascent),
  }
}

function angularDiffDeg(a: number, b: number): number {
  return Math.abs(((((a - b + 180) % 360) + 360) % 360) - 180)
}

function screenBounds(points: readonly ScreenPoint[]) {
  let allFinite = true
  let minX = Infinity
  let maxX = -Infinity
  let minY = Infinity
  let maxY = -Infinity
  let maxYAboveGround = -Infinity
  for (const p of points) {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y) || !Number.isFinite(p.ground)) {
      allFinite = false
      continue
    }
    if (p.x < minX) minX = p.x
    if (p.x > maxX) maxX = p.x
    const top = Math.min(p.y, p.ground)
    const bottom = Math.max(p.y, p.ground)
    if (top < minY) minY = top
    if (bottom > maxY) maxY = bottom
    if (p.y - p.ground > maxYAboveGround) maxYAboveGround = p.y - p.ground
  }
  return { allFinite, minX, maxX, minY, maxY, maxYAboveGround }
}

function expectInsideSafeFrame(points: readonly ScreenPoint[]) {
  const b = screenBounds(points)
  expect(b.allFinite).toBe(true)
  expect(b.minX).toBeGreaterThanOrEqual(32 - 1e-6)
  expect(b.maxX).toBeLessThanOrEqual(608 + 1e-6)
  expect(b.minY).toBeGreaterThanOrEqual(20 - 1e-6)
  expect(b.maxY).toBeLessThanOrEqual(252 + 1e-6)
  expect(b.maxYAboveGround).toBeLessThanOrEqual(1e-9)
}

describe('prepareRoute and degenerate / flat / missing fallbacks', () => {
  it('returns null for empty coordinates', () => {
    expect(prepareRoute({ coordinates: [], elevations: null })).toBeNull()
    expect(projectRoute({ coordinates: [], elevations: [] }, 25)).toBeNull()
  })

  it('handles single, coincident, and exact-pole points as zero-span finite overhead', () => {
    const single = prepareRoute({ coordinates: track([103.8, 1.35]), elevations: [25] })!
    expect(single).toMatchObject({
      distances: [0],
      totalDistance: 0,
      heights: [25],
      low: 25,
      high: 25,
      canTilt: false,
    })
    expect(projectPreparedRoute(single, 30)).toMatchObject({
      tilted: false,
      exaggeration: 1,
      northAngle: 0,
      scale: 0,
      screen: [{ x: 320, y: 136, ground: 136 }],
    })

    const coincidentTracks = [
      track([103.8, 1.35], [103.8, 1.35], [103.8, 1.35]),
      track([0, 90], [90, 90], [180, 90]),
      track([0, -90], [-120, -90], [120, -90]),
    ]
    for (const coordinates of coincidentTracks) {
      const prepared = prepareRoute({ coordinates, elevations: [10, 90, 30] })!
      expect(prepared.distances).toEqual([0, 0, 0])
      expect(prepared.totalDistance).toBe(0)
      expect(prepared.canTilt).toBe(false)
      const proj = projectPreparedRoute(prepared, 45)
      expect(proj).toMatchObject({ tilted: false, exaggeration: 1, northAngle: 0, scale: 0 })
      expect(proj.screen.every((p) => p.x === 320 && p.y === 136 && p.ground === 136)).toBe(true)
    }
  })

  it.each<[string, number[] | null]>([
    ['null', null],
    ['short', [10, 20]],
    ['long', [10, 20, 30, 40]],
    ['NaN', [10, Number.NaN, 30]],
    ['+Infinity', [10, Number.POSITIVE_INFINITY, 30]],
    ['-Infinity', [10, Number.NEGATIVE_INFINITY, 30]],
    ['overflowing high - low', [-1e308, 0, 1e308]],
  ])('omits invalid or overflowing elevations (%s)', (_label, elevations) => {
    const prepared = prepareRoute({ coordinates: TRIANGLE, elevations })!
    expect(prepared).toMatchObject({ heights: null, low: 0, high: 0, canTilt: false })
    const proj = projectPreparedRoute(prepared, 35)
    expect(proj).toMatchObject({
      heights: null,
      tilted: false,
      canTilt: false,
      exaggeration: 1,
      northAngle: 0,
    })
    expect(proj.scale).toBeGreaterThan(0)
    expect(proj.screen.every((p) => Number.isFinite(p.x) && p.y === p.ground)).toBe(true)
  })

  it('keeps flat elevations overhead while retaining bounds, and guards non-finite angles', () => {
    const flat = prepareRoute({ coordinates: TRIANGLE, elevations: [42, 42, 42] })!
    expect(flat).toMatchObject({ heights: [42, 42, 42], low: 42, high: 42, canTilt: false })
    expect(projectPreparedRoute(flat, 25)).toMatchObject({
      tilted: false,
      exaggeration: 1,
      northAngle: 0,
    })

    const tiltable = prepareRoute({ coordinates: TRIANGLE, elevations: [10, 50, 20] })!
    expect(tiltable.canTilt).toBe(true)
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(projectPreparedRoute(tiltable, bad)).toMatchObject({
        tilted: false,
        exaggeration: 1,
        northAngle: 0,
      })
    }
  })
})

describe('dateline, haversine distances, and overhead true aspect', () => {
  it('computes haversine distances across dateline, duplicates, seam, and antipodes', () => {
    const eastbound = prepareRoute({
      coordinates: track([179.99, 0], [179.99, 0], [-179.99, 0], [-179.99, 0.02]),
      elevations: null,
    })!
    const leg = 0.02 * EARTH_RADIUS_M * RADIANS
    expect(eastbound.distances[0]).toBe(0)
    expect(eastbound.distances[1]).toBe(0)
    expect(eastbound.distances[2]).toBeCloseTo(leg, 3)
    expect(eastbound.totalDistance).toBeCloseTo(leg * 2, 3)

    const overhead = projectPreparedRoute(eastbound, null)
    const [start, dup, east, north] = overhead.screen
    expect(dup).toEqual(start)
    expect(east!.x).toBeGreaterThan(start!.x)
    expect(north!.y).toBeLessThan(east!.y)
    expect(east!.x - start!.x).toBeCloseTo(east!.y - north!.y, 3)
    expect((east!.x - start!.x) / leg).toBeCloseTo(overhead.scale, 6)

    expect(
      prepareRoute({ coordinates: track([180, 0], [-180, 0]), elevations: null })!.totalDistance,
    ).toBe(0)
    expect(
      prepareRoute({ coordinates: track([0, 0], [180, 0]), elevations: null })!.totalDistance,
    ).toBeCloseTo(Math.PI * EARTH_RADIUS_M, 2)
  })

  it('preserves exact dateline loop closure and cosine-latitude true aspect', () => {
    const loop = prepareRoute({
      coordinates: track([179.99, 0], [-179.99, 0], [-179.99, 0.015], [179.99, 0.015], [179.99, 0]),
      elevations: [10, 40, 80, 30, 10],
    })!
    for (const angle of [null, 0, 25, 90, -135, 180]) {
      const { screen } = projectPreparedRoute(loop, angle)
      expect(screen[0]).toEqual(screen[screen.length - 1])
    }

    // At 60° lat, 0.02° lon matches 0.01° lat in ground metres (cos 60° = 0.5)
    const highLat = projectRoute(
      { coordinates: track([10, 60], [10.02, 60], [10.02, 60.01]), elevations: null },
      null,
    )!
    const [a, b, c] = highLat.screen
    expect(b!.x - a!.x).toBeCloseTo(b!.y - c!.y, 1)
    expect(highLat.northAngle).toBe(0)
  })
})

describe('full 3D rotation invariants, northAngle, scale, and demo footprint', () => {
  it.each([
    ['8.5 km demo loop', 8500, 45, 0.4],
    ['45 km demo loop', 45000, 320, 2.2],
  ])(
    'keeps constant centre, scale, and safe bounds across 360° (%s)',
    (_name, distance, gain, phase) => {
      const props = makeSyntheticDemoLoop(distance, gain, phase)
      const prepared = prepareRoute(props)!
      expect(prepared.canTilt).toBe(true)
      expect(prepared.totalDistance).toBeCloseTo(distance, -2)

      const ref = projectPreparedRoute(prepared, 0)
      const pivotY =
        (ref.screen[0]!.ground + projectPreparedRoute(prepared, 180).screen[0]!.ground) / 2

      let allValid = true
      let minX = Infinity
      let maxX = -Infinity
      let minY = Infinity
      let maxY = -Infinity
      let maxYAboveGround = -Infinity
      let maxMidXErr = 0
      let maxMidYErr = 0
      let maxWidth = 0
      let maxHeight = 0

      for (let angle = -180; angle <= 180; angle += 5) {
        const proj = projectPreparedRoute(prepared, angle)
        const opp = projectPreparedRoute(prepared, angle + 180)
        const b = screenBounds(proj.screen)

        allValid &&=
          b.allFinite &&
          proj.tilted &&
          proj.scale === ref.scale &&
          proj.exaggeration === ref.exaggeration &&
          proj.screen.length === props.coordinates.length

        minX = Math.min(minX, b.minX)
        maxX = Math.max(maxX, b.maxX)
        minY = Math.min(minY, b.minY)
        maxY = Math.max(maxY, b.maxY)
        maxYAboveGround = Math.max(maxYAboveGround, b.maxYAboveGround)
        maxWidth = Math.max(maxWidth, b.maxX - b.minX)
        maxHeight = Math.max(maxHeight, b.maxY - b.minY)

        for (let i = 0; i < proj.screen.length; i += 1) {
          const p = proj.screen[i]!
          const q = opp.screen[i]!
          maxMidXErr = Math.max(maxMidXErr, Math.abs((p.x + q.x) / 2 - 320))
          maxMidYErr = Math.max(maxMidYErr, Math.abs((p.ground + q.ground) / 2 - pivotY))
        }
      }

      expect(allValid).toBe(true)
      expect(minX).toBeGreaterThanOrEqual(32 - 1e-6)
      expect(maxX).toBeLessThanOrEqual(608 + 1e-6)
      expect(minY).toBeGreaterThanOrEqual(20 - 1e-6)
      expect(maxY).toBeLessThanOrEqual(252 + 1e-6)
      expect(maxYAboveGround).toBeLessThanOrEqual(1e-9)
      expect(maxMidXErr).toBeLessThan(1e-8)
      expect(maxMidYErr).toBeLessThan(1e-8)
      expect(maxWidth).toBeGreaterThan(300)
      expect(maxHeight).toBeGreaterThan(220)

      const at25 = projectPreparedRoute(prepared, 25)
      expect(projectRoute(props, 25)).toEqual(at25)
      const wrappedPos = projectPreparedRoute(prepared, 385)
      const wrappedNeg = projectPreparedRoute(prepared, -335)
      expect(angularDiffDeg(wrappedPos.northAngle, at25.northAngle)).toBeLessThan(1e-9)
      expect(angularDiffDeg(wrappedNeg.northAngle, at25.northAngle)).toBeLessThan(1e-9)

      let maxWrapErr = 0
      for (let i = 0; i < at25.screen.length; i += 1) {
        const r = at25.screen[i]!
        const pos = wrappedPos.screen[i]!
        const neg = wrappedNeg.screen[i]!
        maxWrapErr = Math.max(
          maxWrapErr,
          Math.abs(pos.x - r.x),
          Math.abs(pos.y - r.y),
          Math.abs(neg.x - r.x),
          Math.abs(neg.y - r.y),
        )
      }
      expect(maxWrapErr).toBeLessThan(1e-8)
    },
  )

  it('computes foreshortened northAngle and accurate horizontal scale', () => {
    const legDeg = 0.01
    const legMetres = legDeg * EARTH_RADIUS_M * RADIANS
    const prepared = prepareRoute({
      coordinates: track([0, 0], [0, legDeg], [legDeg, 0]),
      elevations: [0, 80, 20],
    })!

    const at0 = projectPreparedRoute(prepared, 0)
    expect(at0.northAngle).toBe(0)
    expect((at0.screen[2]!.x - at0.screen[0]!.x) / legMetres).toBeCloseTo(at0.scale, 6)

    const at90 = projectPreparedRoute(prepared, 90)
    expect(at90.northAngle).toBe(-90)
    expect((at90.screen[0]!.x - at90.screen[1]!.x) / legMetres).toBeCloseTo(at90.scale, 6)

    expect(projectPreparedRoute(prepared, -90).northAngle).toBe(90)
    expect(projectPreparedRoute(prepared, 180).northAngle).toBe(180)
    expect(projectPreparedRoute(prepared, -180).northAngle).toBe(180)

    const at45 = projectPreparedRoute(prepared, 45)
    expect(at45.northAngle).toBeGreaterThan(-65)
    expect(at45.northAngle).toBeLessThan(-55)

    let maxAngleErr = 0
    for (let angle = -180; angle <= 180; angle += 15) {
      const proj = projectPreparedRoute(prepared, angle)
      const expected =
        Math.atan2(
          proj.screen[1]!.x - proj.screen[0]!.x,
          -(proj.screen[1]!.ground - proj.screen[0]!.ground),
        ) / RADIANS
      maxAngleErr = Math.max(maxAngleErr, angularDiffDeg(proj.northAngle, expected))
    }
    expect(maxAngleErr).toBeLessThan(1e-9)
  })
})

describe('uneven distances, nearestSample, extreme geometry, and large routes', () => {
  it('finds nearest sample by metres, clamps extremes, and keeps endpoints sticky', () => {
    expect(nearestSample([], 10)).toBe(0)
    expect(nearestSample([0], -10)).toBe(0)

    const uneven = [0, 1, 2, 3, 500, 505, 1000]
    const pairs: [number, number][] = [
      [-50, 0],
      [Number.NEGATIVE_INFINITY, 0],
      [Number.NaN, 0],
      [0, 0],
      [250, 3],
      [251.5, 3],
      [260, 4],
      [504, 5],
      [1000, 6],
      [Number.POSITIVE_INFINITY, 6],
    ]
    expect(pairs.map(([target]) => nearestSample(uneven, target))).toEqual(
      pairs.map(([, idx]) => idx),
    )

    const dupEnds = [0, 0, 0, 100, 200, 200, 200]
    expect([
      nearestSample(dupEnds, 0),
      nearestSample(dupEnds, 100),
      nearestSample(dupEnds, 200),
    ]).toEqual([0, 3, 6])
  })

  it('centres rotation pivot geometrically despite uneven point density', () => {
    const coordinates: [number, number][] = Array.from({ length: 100 }, (_, i) => [i * 1e-6, 0])
    const elevations = Array.from({ length: 100 }, (_, i) => 10 + (i % 5))
    coordinates.push([0.02, 0])
    elevations.push(110)

    const prepared = prepareRoute({ coordinates, elevations })!
    const { screen } = projectPreparedRoute(prepared, 0)
    expect((screen[0]!.x + screen[screen.length - 1]!.x) / 2).toBeCloseTo(320, 4)
    expect(nearestSample(prepared.distances, prepared.totalDistance * 0.9)).toBe(
      coordinates.length - 1,
    )
    expect(nearestSample(prepared.distances, prepared.totalDistance * 0.1)).toBe(99)
  })

  it('handles cliffs, tiny relief, 1D tracks, and near-polar geometry without clipping', () => {
    const cliff = prepareRoute({ coordinates: track([0, 0], [0.001, 0]), elevations: [0, 10_000] })!
    expect(cliff).toMatchObject({ canTilt: true, exaggeration: 1 })
    for (const angle of [0, 45, 90, 180, -90]) {
      expectInsideSafeFrame(projectPreparedRoute(cliff, angle).screen)
    }

    const subtle = prepareRoute({
      coordinates: track([0, 0], [0.1, 0], [0.1, 0.05]),
      elevations: [100, 100.001, 100],
    })!
    expect(subtle.exaggeration).toBe(20)
    expectInsideSafeFrame(projectPreparedRoute(subtle, 60).screen)

    const nsOverhead = projectRoute(
      { coordinates: track([0, 0], [0, 0.01], [0, 0.02]), elevations: [5, 55, 15] },
      null,
    )!
    expect(nsOverhead.scale).toBeGreaterThan(0)
    expect(nsOverhead.screen[0]!.x).toBe(320)
    expect(nsOverhead.screen[2]!.y).toBeLessThan(nsOverhead.screen[0]!.y)

    const nearPolar = prepareRoute({
      coordinates: track([0, 89.99], [90, 89.99], [180, 90]),
      elevations: [0, 50, 100],
    })!
    expect(nearPolar.distances[2]! - nearPolar.distances[1]!).toBeCloseTo(
      0.01 * EARTH_RADIUS_M * RADIANS,
      2,
    )
    expectInsideSafeFrame(projectPreparedRoute(nearPolar, 30).screen)
  })

  it('handles 50,000-point routes without stack overflow, fake points, or clipping', () => {
    const count = 50_000
    const coordinates: [number, number][] = []
    const elevations: number[] = []
    for (let i = 0; i < count; i += 1) {
      const t = (2 * Math.PI * i) / (count - 1)
      coordinates.push([103.82 + 0.02 * Math.cos(t), 1.35 + 0.01 * Math.sin(t)])
      elevations.push(20 + 40 * Math.sin(3 * t))
    }

    const prepared = prepareRoute({ coordinates, elevations })!
    expect(prepared.distances.length).toBe(count)
    expect(prepared.totalDistance).toBeGreaterThan(0)
    expect(prepared.canTilt).toBe(true)

    const proj0 = projectPreparedRoute(prepared, 0)
    const proj75 = projectPreparedRoute(prepared, 75)
    expect(proj0.screen.length).toBe(count)
    expect(proj75.screen.length).toBe(count)
    expect(proj0.scale).toBe(proj75.scale)
    expect(proj0.exaggeration).toBe(proj75.exaggeration)
    expectInsideSafeFrame(proj75.screen)

    const midIdx = nearestSample(prepared.distances, prepared.totalDistance / 2)
    expect(midIdx).toBeGreaterThan(count * 0.45)
    expect(midIdx).toBeLessThan(count * 0.55)
  })

  it('projects 1x height across yaws with identical pivot, scale, x, ground, and bounds', () => {
    const props: RouteProps = { coordinates: TRIANGLE, elevations: [10, 60, 20] }
    const prepared = prepareRoute(props)!
    expect(prepared.canTilt).toBe(true)
    expect(prepared.exaggeration).toBeGreaterThan(1)

    for (const angle of [-135, -45, 0, 25, 90, 180]) {
      const auto = projectPreparedRoute(prepared, angle)
      const natural = projectPreparedRoute(prepared, angle, true)
      expect(projectPreparedRoute(prepared, angle, false)).toEqual(auto)
      expect(projectRoute(props, angle, true)).toEqual(natural)
      expect(natural).toMatchObject({
        tilted: true,
        canTilt: true,
        exaggeration: 1,
        scale: auto.scale,
        northAngle: auto.northAngle,
      })
      expectInsideSafeFrame(natural.screen)
      for (let i = 0; i < auto.screen.length; i += 1) {
        const a = auto.screen[i]!
        const n = natural.screen[i]!
        expect(n.x).toBe(a.x)
        expect(n.ground).toBe(a.ground)
        expect(n.ground - n.y).toBeCloseTo((a.ground - a.y) / auto.exaggeration, 9)
      }
    }

    expect(projectPreparedRoute(prepared, null, true)).toEqual(projectPreparedRoute(prepared, null))

    const cliff = prepareRoute({ coordinates: track([0, 0], [0.001, 0]), elevations: [0, 10_000] })!
    expect(cliff.exaggeration).toBe(1)
    expect(projectPreparedRoute(cliff, 25, true)).toEqual(projectPreparedRoute(cliff, 25))
  })

  it('bounds tilted horizontal radius tightly across all yaws and height modes', () => {
    const flat = prepareRoute({ coordinates: TRIANGLE, elevations: [10, 10, 10] })!
    expect(flat.tiltedScreenRadius).toBe(0)
    const noElev = prepareRoute({ coordinates: TRIANGLE, elevations: null })!
    expect(noElev.tiltedScreenRadius).toBe(0)

    const maxFlatRadius = 232 / (2 * Math.cos(54 * RADIANS))
    const steepCliff: RouteProps = {
      coordinates: track([0, 0], [0.001, 0]),
      elevations: [0, 10_000],
    }
    const flatLimit: RouteProps = {
      coordinates: track([0, 0], [0.1, 0], [0.1, 0.05]),
      elevations: [100, 100.001, 100],
    }
    const cases: RouteProps[] = [
      makeSyntheticDemoLoop(8500, 45, 0.4),
      makeSyntheticDemoLoop(45000, 320, 2.2),
      steepCliff,
      flatLimit,
    ]

    for (const props of cases) {
      const prepared = prepareRoute(props)!
      expect(prepared.canTilt).toBe(true)
      expect(prepared.tiltedScreenRadius).toBeGreaterThan(0)
      expect(prepared.tiltedScreenRadius).toBeLessThanOrEqual(maxFlatRadius + 1e-6)

      let observedMaxOffset = 0
      for (const naturalHeight of [false, true]) {
        for (let angle = -180; angle <= 180; angle += 5) {
          const { screen } = projectPreparedRoute(prepared, angle, naturalHeight)
          for (const pt of screen) {
            const offset = Math.abs(pt.x - 320)
            if (offset > observedMaxOffset) observedMaxOffset = offset
          }
        }
      }
      // 5° yaw sampling hits within cos(2.5°) > 0.999 of the exact peak horizontal radius.
      expect(observedMaxOffset).toBeLessThanOrEqual(prepared.tiltedScreenRadius + 1e-9)
      expect(observedMaxOffset).toBeGreaterThanOrEqual(prepared.tiltedScreenRadius * 0.998)
    }

    expect(prepareRoute(steepCliff)!.tiltedScreenRadius).toBeLessThan(5)
  })
})
