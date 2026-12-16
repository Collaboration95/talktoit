import { computeElevationRange } from './route-metrics'
import type { PreparedRoute, RouteProps } from './route-projection'

const SPLIT_METRES = 1000
// Quarter-km snap window matches computeDistanceLandmarks (step * 0.25) and keeps marks disjoint.
const MAX_SNAP_ERROR_METRES = SPLIT_METRES * 0.25
// Collapse sub-metre tails and terminal plateaus into the finish so no <1 m micro-split forms.
const MIN_TAIL_METRES = 1
// 1 mm absorbs projection/quantization noise on midpoint ties and at-mark plateaus (-0.13 mm, -11 nm)
// without misclassifying genuine pre-mark pauses (e.g. 995 m) as having reached the mark.
const MARK_TOLERANCE_METRES = 1e-3
const MIN_POINTS = 2
const MAX_POINTS = 500

export interface RouteSplit {
  readonly startIndex: number
  readonly endIndex: number
  readonly distanceMetres: number
  readonly elapsedSeconds: number
  readonly netElevationMetres: number | null
}

function isValidCoord(point: unknown): boolean {
  if (!Array.isArray(point) || point.length !== 2) return false
  const [lon, lat]: readonly unknown[] = point
  return (
    typeof lon === 'number' &&
    typeof lat === 'number' &&
    Math.abs(lon) <= 180 &&
    Math.abs(lat) <= 90
  )
}

function isValidTrack(
  distances: unknown,
  totalDistance: unknown,
  elapsedSeconds: unknown,
  coordinates: unknown,
): distances is readonly number[] {
  if (!Array.isArray(distances) || !Array.isArray(elapsedSeconds) || !Array.isArray(coordinates)) {
    return false
  }
  const count = distances.length
  if (
    count < MIN_POINTS ||
    count > MAX_POINTS ||
    elapsedSeconds.length !== count ||
    coordinates.length !== count ||
    distances[0] !== 0 ||
    elapsedSeconds[0] !== 0 ||
    typeof totalDistance !== 'number' ||
    !Number.isFinite(totalDistance) ||
    totalDistance <= SPLIT_METRES ||
    totalDistance !== distances[count - 1]
  ) {
    return false
  }
  // Reject grossly undersampled routes claiming more complete km than recorded sample intervals.
  if (Math.floor((totalDistance + MARK_TOLERANCE_METRES) / SPLIT_METRES) > count - 1) return false
  if (!isValidCoord(coordinates[0])) return false

  let prevDist = 0
  let prevElapsed = 0
  for (let i = 1; i < count; i += 1) {
    const dist: unknown = distances[i]
    const elapsed: unknown = elapsedSeconds[i]
    if (
      !isValidCoord(coordinates[i]) ||
      typeof dist !== 'number' ||
      !Number.isFinite(dist) ||
      dist < prevDist ||
      typeof elapsed !== 'number' ||
      !Number.isFinite(elapsed) ||
      elapsed <= prevElapsed
    ) {
      return false
    }
    prevDist = dist
    prevElapsed = elapsed
  }
  return true
}

/**
 * Partition a timed prepared route into contiguous 1 km splits snapped to actual recorded
 * sample bounds within 250 m without interpolating times or elevations.
 *
 * Validates raw geographic [lon, lat] bounds (prepareRoute drops raw latitude) and rejects
 * untimed, stationary, malformed, or grossly undersampled routes.
 */
export function computeRouteSplits(
  route: PreparedRoute | null | undefined,
  coordinates: RouteProps['coordinates'],
): readonly RouteSplit[] {
  if (!route || typeof route !== 'object') return []
  const { distances, totalDistance, elapsedSeconds, heights } = route
  if (!elapsedSeconds || !isValidTrack(distances, totalDistance, elapsedSeconds, coordinates)) {
    return []
  }

  const count = distances.length
  const last = count - 1
  const validHeights =
    Array.isArray(heights) && computeElevationRange(heights, count) !== null ? heights : null

  // Single O(n) scan: since MAX_SNAP_ERROR_METRES < 500 m and distances are monotone, each sample
  // competes for at most one integral km mark in strictly increasing mark order. Strictly pre-mark
  // candidates keep the last departure (preserving pre-mark pauses in the earlier split); at-or-after
  // candidates keep the first arrival (within 1 mm drift tolerance). Finish competes to block spurious cuts.
  const boundaries: number[] = [0]
  let activeMark = 0
  let preIdx = -1
  let postIdx = -1

  const flushMark = () => {
    if (activeMark < 1) return
    const target = activeMark * SPLIT_METRES
    let winner = preIdx >= 0 ? preIdx : postIdx
    if (
      preIdx >= 0 &&
      postIdx >= 0 &&
      Math.abs(distances[postIdx]! - target) < target - distances[preIdx]! - MARK_TOLERANCE_METRES
    ) {
      winner = postIdx
    }
    if (winner > 0 && winner < last && totalDistance - distances[winner]! >= MIN_TAIL_METRES) {
      boundaries.push(winner)
    }
    preIdx = -1
    postIdx = -1
  }

  for (let i = 1; i <= last; i += 1) {
    const dist = distances[i]!
    const mark = Math.round(dist / SPLIT_METRES)
    if (mark < 1) continue
    const target = mark * SPLIT_METRES
    if (Math.abs(dist - target) > MAX_SNAP_ERROR_METRES + MARK_TOLERANCE_METRES) continue

    if (mark !== activeMark) {
      flushMark()
      activeMark = mark
    }
    if (dist < target - MARK_TOLERANCE_METRES) {
      preIdx = i
    } else if (postIdx < 0) {
      postIdx = i
    }
  }
  flushMark()

  if (boundaries.length < 2) return []
  boundaries.push(last)

  return boundaries.slice(0, -1).map((startIndex, s) => {
    const endIndex = boundaries[s + 1]!
    const netElev = validHeights ? validHeights[endIndex]! - validHeights[startIndex]! : null
    return {
      startIndex,
      endIndex,
      distanceMetres: distances[endIndex]! - distances[startIndex]!,
      elapsedSeconds: elapsedSeconds[endIndex]! - elapsedSeconds[startIndex]!,
      netElevationMetres: netElev === 0 ? 0 : netElev,
    }
  })
}
