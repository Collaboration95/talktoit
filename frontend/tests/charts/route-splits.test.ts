import { describe, expect, it } from 'vitest'
import { formatRouteElapsed } from '@/charts/route-elapsed'
import { formatSegmentReadout } from '@/charts/route-format'
import { formatRouteDistance } from '@/charts/route-metrics'
import { prepareRoute, type PreparedRoute, type RouteProps } from '@/charts/route-projection'
import { computeRouteSplits, type RouteSplit } from '@/charts/route-splits'
import { formatSignedMetricValue } from '@/lib/format'

const DEGREES_PER_METRE = 180 / (Math.PI * 6_371_008.8)
const SPLIT_KEYS = [
  'distanceMetres',
  'elapsedSeconds',
  'endIndex',
  'netElevationMetres',
  'startIndex',
]
const TWO_KM_DISTANCES = [0, 500, 1000, 1500, 2000]
const TWO_KM_ELAPSED = [0, 150, 300, 450, 600]
const RAGGED_DISTANCES = [0, 480, 1015, 1510, 1985, 2350]
const RAGGED_ELAPSED = [0, 145, 310, 465, 610, 725]

function equatorialCoords(distances: readonly number[]): [number, number][] {
  return distances.map((metres) => [metres * DEGREES_PER_METRE, 0])
}

function defaultElapsed(distances: readonly number[]): number[] {
  return distances.map((metres, index) => (index ? Math.max(index, Math.round(metres * 0.3)) : 0))
}

function isPositiveFinite(value: number): boolean {
  return value > 0 && Number.isFinite(value) && !Object.is(value, -0)
}

function prepareExactRoute(
  distances: readonly number[],
  elapsedSeconds: number[] | null = defaultElapsed(distances),
  elevations: number[] | null = null,
) {
  const coordinates = equatorialCoords(distances)
  const prepared = prepareRoute({ coordinates, elevations, elapsedSeconds })!
  const route: PreparedRoute = {
    ...prepared,
    distances: [...distances],
    totalDistance: distances.at(-1) ?? 0,
  }
  return { route, coordinates }
}

function splitsFromCoordinates(
  coordinates: [number, number][],
  elapsedSeconds: number[] | null,
  elevations: number[] | null = null,
) {
  const route = prepareRoute({ coordinates, elevations, elapsedSeconds })!
  return { route, coordinates, splits: computeRouteSplits(route, coordinates) }
}

function splitsWithExactDistances(
  distances: readonly number[],
  elapsedSeconds: number[] | null = defaultElapsed(distances),
  elevations: number[] | null = null,
) {
  const { route, coordinates } = prepareExactRoute(distances, elapsedSeconds, elevations)
  return { route, coordinates, splits: computeRouteSplits(route, coordinates) }
}

function assertValidSplits(
  { route, splits }: { route: PreparedRoute; splits: readonly RouteSplit[] },
  expectedEndIndices?: number[],
  verifyReadout = true,
) {
  const lastIndex = route.distances.length - 1
  const elapsed = route.elapsedSeconds!
  expect(splits.length).toBeGreaterThanOrEqual(2)
  expect([splits[0]!.startIndex, splits.at(-1)!.endIndex]).toEqual([0, lastIndex])
  if (expectedEndIndices) {
    expect(splits.map((split) => split.endIndex)).toEqual(expectedEndIndices)
  }

  let totalDistance = 0
  let totalElapsed = 0
  let totalElevation = 0
  const hasElevation = splits[0]!.netElevationMetres !== null

  splits.forEach((split, index) => {
    const { startIndex, endIndex, distanceMetres, elapsedSeconds, netElevationMetres } = split
    expect(Object.keys(split).sort()).toEqual(SPLIT_KEYS)
    expect(endIndex).toBeGreaterThan(startIndex)
    expect(endIndex).toBeLessThanOrEqual(lastIndex)
    if (index > 0) {
      expect(startIndex).toBe(splits[index - 1]!.endIndex)
    }
    expect(distanceMetres).toBeCloseTo(route.distances[endIndex]! - route.distances[startIndex]!, 9)
    expect(elapsedSeconds).toBeCloseTo(elapsed[endIndex]! - elapsed[startIndex]!, 9)
    expect(isPositiveFinite(distanceMetres)).toBe(true)
    expect(isPositiveFinite(elapsedSeconds)).toBe(true)

    if (hasElevation && route.heights) {
      expect(netElevationMetres).toBeCloseTo(
        route.heights[endIndex]! - route.heights[startIndex]!,
        9,
      )
      expect(Object.is(netElevationMetres, -0)).toBe(false)
      totalElevation += netElevationMetres!
    } else {
      expect(netElevationMetres).toBeNull()
    }

    if (verifyReadout) {
      const readout = formatSegmentReadout(route, startIndex, endIndex)
      const elevationParts =
        netElevationMetres !== null
          ? [`${formatSignedMetricValue(netElevationMetres, 'm')} net elev.`]
          : []
      const expectedLabel = `${formatRouteElapsed(elapsed[startIndex]!)} → ${formatRouteElapsed(elapsed[endIndex]!)} · GPX track`
      expect(readout.label).toBe(expectedLabel)
      expect(readout.value).toEqual([
        formatRouteElapsed(elapsedSeconds),
        formatRouteDistance(distanceMetres),
        ...elevationParts,
      ])
      expect(readout.accessible).not.toMatch(
        /\b(pace|min\/km|km\/h|moving time|NaN|Infinity)\b|(?<!\d)[-−]0\s*(?:m|km)\b/i,
      )
    }

    totalDistance += distanceMetres
    totalElapsed += elapsedSeconds
  })

  expect(totalDistance).toBeCloseTo(route.distances[lastIndex]!, 9)
  expect(totalElapsed).toBeCloseTo(elapsed[lastIndex]!, 9)
  if (hasElevation && route.heights) {
    expect(totalElevation).toBeCloseTo(route.heights[lastIndex]! - route.heights[0]!, 9)
  }
  return splits
}

describe('computeRouteSplits', () => {
  it('matches Measure parity on prepareRoute and snaps within 250 m with 1 mm left-biased midpoints', () => {
    const geoDistances = [0, 320, 680, 1015, 1480, 1990, 2510, 3025, 3470]
    const geoElapsed = [0, 96, 205, 312, 455, 610, 770, 935, 1080]
    assertValidSplits(
      splitsFromCoordinates(
        equatorialCoords(geoDistances),
        geoElapsed,
        [12, 24, 38, 44, 30, 18, 29, 52, 41],
      ),
      [3, 5, 7, 8],
    )

    const asymmetricDistances = [0, 960, 1020, 1980, 2040, 2950, 3050, 3500]
    const asymmetricElapsed = [0, 288, 306, 594, 612, 885, 915, 1050]
    const asymmetricSplits = assertValidSplits(
      splitsWithExactDistances(
        asymmetricDistances,
        asymmetricElapsed,
        [10, 22, 28, 44, 50, 38, 62, 70],
      ),
      [2, 3, 5, 7],
    )
    expect(asymmetricSplits.map((split) => split.distanceMetres)).toEqual([1020, 960, 970, 550])

    assertValidSplits(splitsWithExactDistances([0, 750, 1300, 2000]), [1, 3])
    expect(splitsWithExactDistances([0, 749, 1251, 2000]).splits).toEqual([])
    for (const postMarkDistance of [1050, 1049.999999989, 1049.9995]) {
      assertValidSplits(splitsWithExactDistances([0, 950, postMarkDistance, 2000]), [1, 3])
    }
    assertValidSplits(
      splitsFromCoordinates(equatorialCoords([0, 950, 1050, 2000]), [0, 285, 315, 600]),
      [1, 3],
    )
    assertValidSplits(splitsWithExactDistances([0, 950, 1049.99, 2000]), [2, 3])
  })

  it('handles pre-mark, at-mark (-11 nm and GPX drift), post-mark, start, mid-split, and end pauses', () => {
    const preMarkDistances = [0, 500, 995, 995, 995, 1030, 1500, 2000]
    const preMarkElapsed = [0, 150, 290, 350, 410, 420, 560, 710]
    const preMarkSplits = assertValidSplits(
      splitsWithExactDistances(preMarkDistances, preMarkElapsed, [10, 30, 48, 50, 47, 51, 35, 15]),
      [4, 7],
    )
    expect(preMarkSplits.map((split) => split.elapsedSeconds)).toEqual([410, 300])
    expect(preMarkSplits.map((split) => split.netElevationMetres)).toEqual([37, -32])

    const atMarkDistances = [0, 500, 960, 1000, 1000, 1000, 1040, 1500, 2000]
    const atMarkElapsed = [0, 150, 288, 300, 360, 420, 432, 570, 720]
    assertValidSplits(
      splitsWithExactDistances(
        atMarkDistances,
        atMarkElapsed,
        [10, 30, 48, 50, 53, 49, 52, 35, 15],
      ),
      [3, 8],
    )
    assertValidSplits(
      splitsFromCoordinates(equatorialCoords(atMarkDistances), atMarkElapsed),
      [3, 8],
    )

    const gpxDriftDistances = [0, 500, 1000, 1500, 1999.99987, 1999.99987, 1999.99987, 2040, 3000]
    assertValidSplits(
      splitsWithExactDistances(gpxDriftDistances, [0, 150, 300, 450, 600, 660, 720, 732, 1020]),
      [2, 4, 8],
    )

    const postMarkDistances = [0, 500, 970, 1005, 1005, 1005, 1500, 2000]
    assertValidSplits(
      splitsWithExactDistances(postMarkDistances, [0, 150, 290, 300, 360, 420, 570, 720]),
      [3, 7],
    )

    const multiPauseDistances = [0, 0, 450, 450, 980, 1500, 2000, 2000]
    assertValidSplits(
      splitsWithExactDistances(multiPauseDistances, [0, 20, 155, 245, 405, 560, 710, 800]),
      [4, 7],
    )
  })

  it('handles ragged finals, no phantom finish on [0,1000,2000,2000.0004], and near-finish snapping', () => {
    const raggedSplits = assertValidSplits(
      splitsWithExactDistances(RAGGED_DISTANCES, RAGGED_ELAPSED, [12, 24, 38, 30, 18, 27]),
      [2, 4, 5],
    )
    const finalSplit = raggedSplits[2]!
    expect([
      finalSplit.distanceMetres,
      finalSplit.elapsedSeconds,
      finalSplit.netElevationMetres,
    ]).toEqual([365, 115, 9])

    assertValidSplits(
      splitsWithExactDistances([0, 1000, 2000, 2000.0004], [0, 300, 600, 605]),
      [1, 3],
    )
    assertValidSplits(splitsWithExactDistances(TWO_KM_DISTANCES, TWO_KM_ELAPSED), [2, 4])
    assertValidSplits(splitsWithExactDistances([0, 500, 990, 1500, 1960, 2003]), [2, 5])
    assertValidSplits(splitsWithExactDistances([0, 500, 1010, 1500, 1950, 1997]), [2, 5])
  })

  it('keeps measured spans across skipped km and rejects sparse, hidden-pause, undersampled, stationary, or untimed tracks', () => {
    const skippedMarkSplits = assertValidSplits(
      splitsWithExactDistances([0, 480, 980, 1250, 3550, 4010, 4450]),
      [2, 5, 6],
    )
    expect(skippedMarkSplits.map((split) => split.distanceMetres)).toEqual([980, 3030, 440])

    const rejectedTracks = [
      [0, 600, 3400, 4100],
      [0, 1000, 2000, 4500],
      [0, 1000, 2000, 4000],
      [0, 400, 1600, 2000],
      [0, 400, 800],
      [0, 500, 1000],
      [0, 500, 1000 + 1e-8],
      [0, 0, 0, 0],
    ]
    for (const distances of rejectedTracks) {
      expect(splitsWithExactDistances(distances).splits).toEqual([])
    }
    expect(splitsWithExactDistances([0, 500, 1500, 2000], [0, 150, 750, 900]).splits).toEqual([])
    expect(splitsWithExactDistances(RAGGED_DISTANCES, null).splits).toEqual([])
  })

  it('handles flat 0, -0 normalization, and missing/invalid/overflow elevations', () => {
    const withoutElevation = splitsWithExactDistances(RAGGED_DISTANCES, RAGGED_ELAPSED, null)
    assertValidSplits(withoutElevation, [2, 4, 5])

    for (const heights of [
      [10, 20],
      [10, Number.NaN, 30, 25, 15, 20],
      [10, Infinity, 30, 25, 15, 20],
      [-1e308, 0, 0, 0, 0, 1e308],
    ]) {
      const route = { ...withoutElevation.route, heights }
      const splits = computeRouteSplits(route, withoutElevation.coordinates)
      expect(
        assertValidSplits({ route, splits }, [2, 4, 5], false).every(
          (split) => split.netElevationMetres === null,
        ),
      ).toBe(true)
    }

    for (const flatHeights of [Array<number>(5).fill(25), Array<number>(5).fill(-0)]) {
      const flatFixture = splitsWithExactDistances(
        [-0, ...TWO_KM_DISTANCES.slice(1)],
        [-0, ...TWO_KM_ELAPSED.slice(1)],
        flatHeights,
      )
      expect(
        assertValidSplits(flatFixture, [2, 4]).every((split) =>
          Object.is(split.netElevationMetres, 0),
        ),
      ).toBe(true)
    }
  })

  it('rejects malformed, nonfinite, non-monotonic, and geographically invalid or misaligned inputs', () => {
    const validFixture = prepareExactRoute(TWO_KM_DISTANCES, TWO_KM_ELAPSED)
    const sparseNumbers = Object.assign([] as number[], { 0: 0, 4: 2000 })
    const sparseCoordinates = Object.assign([] as [number, number][], {
      0: [0, 0],
      4: [0.02, 0],
    })
    const replaceSecondCoord = (point: unknown) =>
      validFixture.coordinates.map((coord, index) =>
        index === 1 ? point : coord,
      ) as RouteProps['coordinates']
    const expectRejected = (
      route: PreparedRoute | null | undefined,
      coordinates = validFixture.coordinates,
    ) => expect(computeRouteSplits(route, coordinates)).toEqual([])

    for (const invalidRoute of [null, undefined, 'bad' as unknown as PreparedRoute]) {
      expectRejected(invalidRoute)
    }

    const invalidRoutePatches: Partial<PreparedRoute>[] = [
      { distances: [] },
      { distances: [0], elapsedSeconds: [0] },
      { distances: [10, 500, 1000, 1500, 2000] },
      { distances: [0, 1200, 900, 1500, 2000] },
      { distances: [0, Number.NaN, 1000, 1500, 2000] },
      { distances: [0, 500, 1000, 1500, Infinity] },
      { distances: sparseNumbers },
      { distances: new Float64Array(TWO_KM_DISTANCES) as unknown as number[] },
      { totalDistance: 1500 },
      { elapsedSeconds: [0, 150, 300] },
      { elapsedSeconds: [5, 150, 300, 450, 600] },
      { elapsedSeconds: [0, 150, 300, 300, 600] },
      { elapsedSeconds: [0, 150, 400, 300, 600] },
      { elapsedSeconds: [0, Number.NaN, 300, 450, 600] },
      { elapsedSeconds: [0, 150, 300, 450, Infinity] },
      { elapsedSeconds: sparseNumbers },
    ]
    for (const patch of invalidRoutePatches) {
      expectRejected({ ...validFixture.route, ...patch })
    }

    const extraCoordinates: [number, number][] = [...validFixture.coordinates, [0.025, 0]]
    const invalidCoordinatesList: RouteProps['coordinates'][] = [
      validFixture.coordinates.slice(0, -1),
      extraCoordinates,
      sparseCoordinates,
      null as unknown as RouteProps['coordinates'],
      replaceSecondCoord([Number.NaN, 0]),
      replaceSecondCoord([0.005, Infinity]),
      replaceSecondCoord([0.005]),
    ]
    for (const coordinates of invalidCoordinatesList) {
      expectRejected(validFixture.route, coordinates)
    }

    const linearTrackCoords = (
      startLon: number,
      startLat: number,
      stepLon: number,
      stepLat: number,
    ): [number, number][] =>
      Array.from({ length: 5 }, (_, index) => [
        startLon + index * stepLon,
        startLat + index * stepLat,
      ])
    for (const [startLon, startLat, stepLon, stepLat] of [
      [0, 90.001, 0, 0.0045],
      [0, -90.001, 0, -0.0045],
      [180.001, 0, 0.0045, 0],
      [-180.001, 0, -0.0045, 0],
    ] as const) {
      expect(
        splitsFromCoordinates(
          linearTrackCoords(startLon, startLat, stepLon, stepLat),
          TWO_KM_ELAPSED,
        ).splits,
      ).toEqual([])
    }
  })

  it('supports 500 points, rejects 501 points and impossibly large distances, and preserves reversed antimeridian parity', () => {
    const plateauDistance = 1999.99987
    const distances500 = Array.from({ length: 500 }, (_, index) =>
      index < 185
        ? (index / 185) * plateauDistance
        : index <= 221
          ? plateauDistance
          : plateauDistance + ((index - 221) / 278) * 3000,
    )
    const elapsed500 = distances500.map((_, index) => index * 3)
    const heights500 = distances500.map((dist) => 15 + 20 * Math.sin((Math.PI * dist) / 5000))
    const splits500 = assertValidSplits(
      splitsWithExactDistances(distances500, elapsed500, heights500),
    )
    expect([splits500.length, splits500[1]!.endIndex, splits500[2]!.startIndex]).toEqual([
      5, 185, 185,
    ])

    const coords501 = equatorialCoords(Array.from({ length: 501 }, (_, index) => index * 10))
    const prepared501 = prepareRoute({
      coordinates: coords501,
      elevations: null,
      elapsedSeconds: null,
    })!
    const route501: PreparedRoute = {
      ...prepared501,
      elapsedSeconds: coords501.map((_, index) => index * 3),
    }
    expect(computeRouteSplits(route501, coords501)).toEqual([])

    const fourPointFixture = prepareExactRoute([0, 1000, 2000, 3000], [0, 300, 600, 900])
    const hugeDistanceRoute = {
      ...fourPointFixture.route,
      distances: [0, 1000, 5e8, 1e9],
      totalDistance: 1e9,
    }
    expect(computeRouteSplits(hugeDistanceRoute, fourPointFixture.coordinates)).toEqual([])

    const antipodalCoords: [number, number][] = Array.from({ length: 4 }, (_, index) => [
      index % 2 ? 180 : 0,
      0,
    ])
    expect(splitsFromCoordinates(antipodalCoords, [0, 300, 600, 900]).splits).toEqual([])

    const antimeridianCoords: [number, number][] = Array.from({ length: 31 }, (_, index) => [
      index > 15 ? index * 0.001 - 180.015 : 179.985 + index * 0.001,
      0,
    ])
    const antimeridianHeights = antimeridianCoords.map((_, index) => 20 + index * 2)
    const antimeridianElapsed = antimeridianCoords.map((_, index) => index * 35)
    const forward = splitsFromCoordinates(
      antimeridianCoords,
      antimeridianElapsed,
      antimeridianHeights,
    )
    const reversed = splitsFromCoordinates(
      [...antimeridianCoords].reverse(),
      antimeridianElapsed,
      [...antimeridianHeights].reverse(),
    )
    expect(forward.route.totalDistance).toBeCloseTo(reversed.route.totalDistance, 6)
    expect([assertValidSplits(forward).length, assertValidSplits(reversed).length]).toEqual([4, 4])
    expect(forward.splits.reduce((sum, split) => sum + split.netElevationMetres!, 0)).toBeCloseTo(
      60,
      9,
    )
    expect(reversed.splits.reduce((sum, split) => sum + split.netElevationMetres!, 0)).toBeCloseTo(
      -60,
      9,
    )
  })
})
