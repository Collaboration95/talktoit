import type { GpsRoute } from '@/api/dashboard'
import { computeElevationRange } from './route-metrics'
import type { RouteDistanceBasis, RoutePart } from './route-parts'

export const MAX_MULTI_PART_POINTS = 500

export function isValidCoordinate(point: unknown): point is [number, number] {
  if (!Array.isArray(point) || point.length !== 2) return false
  const [lon, lat]: readonly unknown[] = point
  return (
    typeof lon === 'number' &&
    typeof lat === 'number' &&
    Math.abs(lon) <= 180 &&
    Math.abs(lat) <= 90
  )
}

export interface RoutePartContext {
  readonly number: number
  readonly total: number
}

export interface RouteProps {
  coordinates: GpsRoute['coordinates']
  elevations: number[] | null
  elapsedSeconds?: number[] | null
  trackDistances?: readonly number[] | null
  partContext?: RoutePartContext | null
}

export interface ScreenPoint {
  x: number
  y: number
  ground: number
}

export interface PreparedRoute {
  distances: number[]
  distanceBasis: RouteDistanceBasis
  totalDistance: number
  heights: number[] | null
  elapsedSeconds: number[] | null
  low: number
  high: number
  canTilt: boolean
  exaggeration: number
  readonly east: Float64Array
  readonly north: Float64Array
  readonly overheadScale: number
  readonly tiltedScale: number
  readonly tiltedPivotScreenY: number
  readonly tiltedScreenRadius: number
}

export interface ProjectedRoute {
  screen: ScreenPoint[]
  heights: number[] | null
  tilted: boolean
  canTilt: boolean
  exaggeration: number
  northAngle: number
  scale: number
}

export interface ProjectedRouteOverview {
  readonly partScreens: readonly (readonly ScreenPoint[])[]
  readonly startPoint: ScreenPoint
  readonly endPoint: ScreenPoint
  readonly combinedEndpoints: boolean
  readonly scale: number
  readonly spatialSpan: number
  readonly northAngle: 0
}

const EARTH_RADIUS_M = 6_371_008.8
const RADIANS = Math.PI / 180
const METRES_PER_DEGREE = EARTH_RADIUS_M * RADIANS
const PITCH = 54 * RADIANS
export const COS_PITCH = Math.cos(PITCH)
const SIN_PITCH = Math.sin(PITCH)

export const VIEWBOX_WIDTH = 640
export const VIEWBOX_HEIGHT = 272
const CENTER_X = VIEWBOX_WIDTH / 2
const CENTER_Y = VIEWBOX_HEIGHT / 2
const PAD_X = 32
const PAD_Y = 20
const USABLE_WIDTH = VIEWBOX_WIDTH - PAD_X * 2
const USABLE_HEIGHT = VIEWBOX_HEIGHT - PAD_Y * 2

function wrapDeltaDegrees(delta: number): number {
  return ((((delta + 180) % 360) + 360) % 360) - 180
}

/** Exact zero at or beyond ±90° so IEEE-754 cos(π/2) cannot invent motion at the poles. */
function cosLatitude(latDegrees: number): number {
  return Math.abs(latDegrees) >= 90 ? 0 : Math.max(0, Math.cos(latDegrees * RADIANS))
}

function haversineMetres(lon1: number, lat1: number, lon2: number, lat2: number): number {
  if (lon1 === lon2 && lat1 === lat2) return 0
  const dLat = (lat2 - lat1) * RADIANS
  const dLon = wrapDeltaDegrees(lon2 - lon1) * RADIANS
  if (dLat === 0 && dLon === 0) return 0
  const sinHalfLat = Math.sin(dLat / 2)
  const sinHalfLon = Math.sin(dLon / 2)
  const a =
    sinHalfLat * sinHalfLat + cosLatitude(lat1) * cosLatitude(lat2) * sinHalfLon * sinHalfLon
  const clamped = Math.min(1, Math.max(0, a))
  return 2 * EARTH_RADIUS_M * Math.atan2(Math.sqrt(clamped), Math.sqrt(1 - clamped))
}

const CHORD_SLACK_BASE_M = 0.1 + 1e-6
const CHORD_SLACK_REL = 1e-7

/** Nonnegative finite 0.1 m value within safe tenth-metre integer range. */
export function isTenthMetre(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 0 &&
    value * 10 <= Number.MAX_SAFE_INTEGER &&
    Math.round(value * 10) / 10 === value
  )
}

function exceedsChordSlack(trackDelta: number, chordMetres: number): boolean {
  return trackDelta + CHORD_SLACK_BASE_M + CHORD_SLACK_REL * chordMetres < chordMetres
}

/** Build cumulative haversine distances within a single continuous coordinate sequence. */
export function computeCumulativeDistances(coordinates: readonly [number, number][]): number[] {
  const distances: number[] = [0]
  for (let i = 1; i < coordinates.length; i += 1) {
    const prev = coordinates[i - 1]!
    const curr = coordinates[i]!
    distances.push(distances[i - 1]! + haversineMetres(prev[0], prev[1], curr[0], curr[1]))
  }
  return distances
}

/** Validate and rebase one part's 0.1 m cumulative source distances against its chords. */
export function validatePartTrackDistances(
  raw: unknown,
  chords: readonly number[],
  start = 0,
  requireZeroOrigin = true,
): number[] | null {
  const count = chords.length
  if (!Array.isArray(raw) || count === 0 || start < 0 || start + count > raw.length) return null
  if (requireZeroOrigin && raw.length !== count) return null
  const origin: unknown = raw[start]
  if (!isTenthMetre(origin) || (requireZeroOrigin && origin !== 0)) return null
  const out: number[] = [0]
  let prevRaw = origin
  for (let i = 1; i < count; i += 1) {
    const value: unknown = raw[start + i]
    if (!isTenthMetre(value) || value < prevRaw) return null
    if (exceedsChordSlack(value - prevRaw, chords[i]! - chords[i - 1]!)) return null
    const rel = Math.round((value - origin) * 10) / 10
    out.push(rel === 0 ? 0 : rel)
    prevRaw = value
  }
  if (exceedsChordSlack(out[count - 1]!, chords[count - 1]!)) return null
  return out
}

function computeNorthAngle(sinYaw: number, cosYaw: number): number {
  const rawNx = -sinYaw
  const nx = Math.abs(rawNx) < 1e-15 ? 0 : rawNx
  const rawNegNy = cosYaw * COS_PITCH
  const negNy = Math.abs(rawNegNy) < 1e-15 ? 0 : rawNegNy
  const degrees = Math.atan2(nx, negNy) / RADIANS
  return degrees === 0 ? 0 : degrees
}

const MIN_ELAPSED_POINTS = 2
const MAX_ELAPSED_POINTS = 500

function validateElapsedSeconds(
  elapsedSeconds: readonly number[] | null | undefined,
  expectedLength: number,
): number[] | null {
  if (
    !Array.isArray(elapsedSeconds) ||
    expectedLength < MIN_ELAPSED_POINTS ||
    expectedLength > MAX_ELAPSED_POINTS ||
    elapsedSeconds.length !== expectedLength ||
    elapsedSeconds[0] !== 0
  ) {
    return null
  }
  const validated = [0]
  let prev = 0
  for (let i = 1; i < expectedLength; i += 1) {
    const value = elapsedSeconds[i]
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= prev) return null
    validated.push(value)
    prev = value
  }
  return validated
}

const ENDPOINT_OVERLAP_PX = 4

interface TangentPlaneFit {
  readonly groups: { readonly east: Float64Array; readonly north: Float64Array }[]
  readonly scale: number
  readonly span: number
  readonly totalPoints: number
  readonly firstCoord: [number, number]
  readonly lastCoord: [number, number]
}

/** Shared guarded tangent-plane projection and overhead framing across 1 or more disjoint parts. */
function fitTangentPlane(
  coordinateGroups: readonly (readonly [number, number][])[],
  maxTotalPoints?: number,
): TangentPlaneFit | null {
  if (!Array.isArray(coordinateGroups) || coordinateGroups.length === 0) return null

  let totalPoints = 0
  let firstCoord: [number, number] | null = null
  let lastCoord: [number, number] | null = null
  let minLat = Infinity
  let maxLat = -Infinity

  for (const coords of coordinateGroups) {
    if (!Array.isArray(coords) || coords.length === 0) return null
    for (let i = 0; i < coords.length; i += 1) {
      const point = coords[i]
      if (!isValidCoordinate(point)) return null
      if (!firstCoord) firstCoord = point
      lastCoord = point
      if (point[1] < minLat) minLat = point[1]
      if (point[1] > maxLat) maxLat = point[1]
      totalPoints += 1
      if (maxTotalPoints !== undefined && totalPoints > maxTotalPoints) return null
    }
  }
  if (!firstCoord || !lastCoord) return null

  const [originLon, originLat] = firstCoord
  const eastScale = METRES_PER_DEGREE * cosLatitude((minLat + maxLat) / 2)
  const groups: { east: Float64Array; north: Float64Array }[] = []
  let [minEast, maxEast, minNorth, maxNorth] = [Infinity, -Infinity, Infinity, -Infinity]

  for (const coords of coordinateGroups) {
    const east = new Float64Array(coords.length)
    const north = new Float64Array(coords.length)
    let prevLon = coords[0]![0]
    let wrapOffset = originLon + wrapDeltaDegrees(prevLon - originLon) - prevLon

    for (let i = 0; i < coords.length; i += 1) {
      const [rawLon, lat] = coords[i]!
      if (i > 0) {
        const rawDelta = rawLon - prevLon
        if (Math.abs(rawDelta) > 180) wrapOffset -= Math.round(rawDelta / 360) * 360
        prevLon = rawLon
      }
      const e = eastScale === 0 ? 0 : (rawLon + wrapOffset - originLon) * eastScale
      const n = (lat - originLat) * METRES_PER_DEGREE
      east[i] = e
      north[i] = n
      if (e < minEast) minEast = e
      if (e > maxEast) maxEast = e
      if (n < minNorth) minNorth = n
      if (n > maxNorth) maxNorth = n
    }
    groups.push({ east, north })
  }

  const [centerEast, centerNorth] = [(minEast + maxEast) / 2, (minNorth + maxNorth) / 2]
  const [width, height] = [maxEast - minEast, maxNorth - minNorth]
  const candidate =
    width > 0 || height > 0
      ? Math.min(
          width > 0 ? USABLE_WIDTH / width : Infinity,
          height > 0 ? USABLE_HEIGHT / height : Infinity,
        )
      : 0
  const scale = Number.isFinite(candidate) ? candidate : 0

  for (const { east, north } of groups) {
    for (let i = 0; i < east.length; i += 1) {
      east[i] = east[i]! - centerEast
      north[i] = north[i]! - centerNorth
    }
  }

  return { groups, scale, span: Math.hypot(width, height), totalPoints, firstCoord, lastCoord }
}

function toOverheadScreen(east: Float64Array, north: Float64Array, scale: number): ScreenPoint[] {
  const screen: ScreenPoint[] = []
  for (let i = 0; i < east.length; i += 1) {
    const x = CENTER_X + east[i]! * scale
    const y = CENTER_Y - north[i]! * scale
    screen.push({ x, y, ground: y })
  }
  return screen
}

/**
 * Precompute route distances, validated elevations and elapsed timings, centred tangent-plane
 * coordinates, and O(n) yaw-invariant 3D framing once so rotations only perform fast O(n) math.
 */
export function prepareRoute({
  coordinates,
  elevations,
  elapsedSeconds,
  trackDistances,
}: RouteProps): PreparedRoute | null {
  const fit = fitTangentPlane([coordinates])
  if (!fit) return null

  const { east, north } = fit.groups[0]!
  const count = coordinates.length
  const range = computeElevationRange(elevations, count)
  const heights = range ? elevations : null
  const validElapsedSeconds = validateElapsedSeconds(elapsedSeconds, count)
  const low = range?.min ?? 0
  const high = range?.max ?? 0

  const chords = computeCumulativeDistances(coordinates)
  const sourceDistances =
    trackDistances != null ? validatePartTrackDistances(trackDistances, chords) : null
  const distances = sourceDistances ?? chords
  const distanceBasis: RouteDistanceBasis = sourceDistances ? 'source' : 'displayed'
  const totalDistance = distances[count - 1]!
  const overheadScale = fit.scale

  const relief = heights !== null ? high - low : 0
  let radius = 0
  if (relief > 0) {
    for (let i = 0; i < count; i += 1) {
      const dist = Math.hypot(east[i]!, north[i]!)
      if (dist > radius) radius = dist
    }
  }

  let canTilt = heights !== null && relief > 0 && radius > 0 && Number.isFinite(radius)
  let exaggeration = 1
  let tiltedScale = overheadScale
  let tiltedPivotScreenY = CENTER_Y
  let tiltedScreenRadius = 0

  if (canTilt) {
    const diameter = radius * 2
    exaggeration = Math.max(1, Math.min(20, Math.round((diameter * 0.22) / relief)))
    const bottomExtent = radius * COS_PITCH
    let topExtent = bottomExtent
    for (let i = 0; i < count; i += 1) {
      const r = Math.hypot(east[i]!, north[i]!)
      const t = r * COS_PITCH + (heights![i]! - low) * exaggeration * SIN_PITCH
      if (t > topExtent) topExtent = t
    }
    const verticalSpan = topExtent + bottomExtent
    const candidateScale = Math.min(USABLE_WIDTH / diameter, USABLE_HEIGHT / verticalSpan)
    if (Number.isFinite(candidateScale) && candidateScale > 0) {
      tiltedScale = candidateScale
      tiltedPivotScreenY = CENTER_Y + ((topExtent - bottomExtent) / 2) * tiltedScale
      tiltedScreenRadius = radius * tiltedScale
    } else {
      canTilt = false
      exaggeration = 1
    }
  }

  return {
    distances,
    distanceBasis,
    totalDistance,
    heights,
    elapsedSeconds: validElapsedSeconds,
    low,
    high,
    canTilt,
    exaggeration,
    east,
    north,
    overheadScale,
    tiltedScale,
    tiltedPivotScreenY,
    tiltedScreenRadius,
  }
}

/**
 * Project a prepared route to SVG 640x272 coordinates.
 * Overhead (angle === null or !canTilt) is true-aspect north-up.
 * 3D tilted view preserves constant centre, scale, and exaggeration across all angles.
 */
export function projectPreparedRoute(
  prepared: PreparedRoute,
  angle: number | null,
  naturalHeight = false,
): ProjectedRoute {
  const { east, north, heights, low, canTilt } = prepared
  const count = east.length
  const tilted = angle !== null && Number.isFinite(angle) && canTilt
  const screen: ScreenPoint[] = []

  if (!tilted) {
    return {
      screen: toOverheadScreen(east, north, prepared.overheadScale),
      heights,
      tilted: false,
      canTilt,
      exaggeration: 1,
      northAngle: 0,
      scale: prepared.overheadScale,
    }
  }

  const exaggeration = naturalHeight ? 1 : prepared.exaggeration
  const scale = prepared.tiltedScale
  const pivotScreenY = prepared.tiltedPivotScreenY
  const yaw = angle * RADIANS
  const cosYaw = Math.cos(yaw)
  const sinYaw = Math.sin(yaw)
  const heightFactor = exaggeration * SIN_PITCH * scale

  for (let i = 0; i < count; i += 1) {
    const de = east[i]!
    const dn = north[i]!
    const x = CENTER_X + (de * cosYaw - dn * sinYaw) * scale
    const ground = pivotScreenY - (dn * cosYaw + de * sinYaw) * COS_PITCH * scale
    const y = ground - (heights![i]! - low) * heightFactor
    screen.push({ x, y, ground })
  }

  return {
    screen,
    heights,
    tilted: true,
    canTilt,
    exaggeration,
    northAngle: computeNorthAngle(sinYaw, cosYaw),
    scale,
  }
}

/** Local tangent-plane approximation for workout-scale routes. Unwrap the date line. */
export function projectRoute(
  props: RouteProps,
  angle: number | null,
  naturalHeight = false,
): ProjectedRoute | null {
  const prepared = prepareRoute(props)
  return prepared ? projectPreparedRoute(prepared, angle, naturalHeight) : null
}

/** Project disjoint recorded parts into one north-up overhead frame without bridging gaps. */
export function projectRouteOverview(
  parts: readonly Pick<RoutePart, 'coordinates'>[],
): ProjectedRouteOverview | null {
  if (!Array.isArray(parts) || parts.length === 0) return null
  const fit = fitTangentPlane(
    parts.map((part) => part.coordinates),
    MAX_MULTI_PART_POINTS,
  )
  if (!fit) return null

  const partScreens = fit.groups.map(({ east, north }) => toOverheadScreen(east, north, fit.scale))
  const startPoint = partScreens[0]![0]!
  const lastScreen = partScreens[partScreens.length - 1]!
  const endPoint = lastScreen[lastScreen.length - 1]!
  const combinedEndpoints =
    fit.totalPoints > 1 &&
    Math.abs(fit.firstCoord[0] - fit.lastCoord[0]) < 1e-6 &&
    Math.abs(fit.firstCoord[1] - fit.lastCoord[1]) < 1e-6 &&
    Math.hypot(endPoint.x - startPoint.x, endPoint.y - startPoint.y) < ENDPOINT_OVERLAP_PX

  return {
    partScreens,
    startPoint,
    endPoint,
    combinedEndpoints,
    scale: fit.scale,
    spatialSpan: fit.span,
    northAngle: 0,
  }
}

/** Binary search for the nearest sample index on a non-decreasing series, clamped and endpoint-friendly. */
export function nearestSample(values: readonly number[], target: number): number {
  const last = values.length - 1
  if (last <= 0 || Number.isNaN(target) || target <= values[0]!) {
    return 0
  }
  if (target >= values[last]!) {
    return last
  }
  let lo = 0
  let hi = last
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (values[mid]! < target) {
      lo = mid + 1
    } else {
      hi = mid
    }
  }
  const prev = lo - 1
  return target - values[prev]! <= values[lo]! - target ? prev : lo
}
