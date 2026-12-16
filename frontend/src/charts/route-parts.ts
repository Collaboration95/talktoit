import {
  computeCumulativeDistances,
  isTenthMetre,
  isValidCoordinate,
  MAX_MULTI_PART_POINTS,
  validatePartTrackDistances,
} from './route-projection'

export type RouteDistanceBasis = 'source' | 'displayed'

export interface RoutePart {
  readonly index: number
  readonly coordinates: [number, number][]
  readonly elevations: number[] | null
  readonly elapsedSeconds: number[] | null
  readonly distances: number[]
  readonly totalDistance: number
}

export interface ReadyPartitionedRoute {
  readonly status: 'ready'
  readonly isMultiPart: boolean
  readonly coordinates: [number, number][]
  readonly parts: readonly RoutePart[]
  readonly hasSingletonPart: boolean
  readonly distanceBasis: RouteDistanceBasis
  readonly hasInvalidTrackDistance: boolean
  readonly totalDistance: number
}

export type PartitionedRouteResult =
  | { readonly status: 'empty' }
  | { readonly status: 'invalid' }
  | ReadyPartitionedRoute

export type RouteGeoJsonExport =
  | { readonly type: 'LineString'; readonly coordinates: [number, number][] }
  | { readonly type: 'MultiLineString'; readonly coordinates: [number, number][][] }

export { isValidCoordinate, MAX_MULTI_PART_POINTS }

function validateCoordinates(gpsRoute: unknown): [number, number][] | 'empty' | 'invalid' {
  if (gpsRoute == null) return 'empty'
  if (typeof gpsRoute !== 'object') return 'invalid'
  const { type, coordinates } = gpsRoute as { type?: unknown; coordinates?: unknown }
  if (type !== 'LineString' || !Array.isArray(coordinates)) return 'invalid'
  if (coordinates.length === 0) return 'empty'
  const out: [number, number][] = []
  for (let i = 0; i < coordinates.length; i += 1) {
    const point: unknown = coordinates[i]
    if (!isValidCoordinate(point)) return 'invalid'
    out.push([point[0], point[1]])
  }
  return out
}

function validateSegmentStarts(raw: unknown, count: number): number[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length >= count) return null
  const starts: number[] = []
  let prev = 0
  for (let i = 0; i < raw.length; i += 1) {
    const v: unknown = raw[i]
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1 || v >= count || v <= prev) {
      return null
    }
    starts.push(v)
    prev = v
  }
  return starts
}

function sliceFinite(raw: unknown, total: number, start: number, end: number): number[] | null {
  if (!Array.isArray(raw) || raw.length !== total) return null
  const out: number[] = []
  for (let i = start; i < end; i += 1) {
    const v: unknown = raw[i]
    if (typeof v !== 'number' || !Number.isFinite(v)) return null
    out.push(v)
  }
  return out
}

function rebaseElapsed(raw: unknown, total: number, start: number, end: number): number[] | null {
  const slice = sliceFinite(raw, total, start, end)
  if (!slice || slice.length < 2 || slice[0]! < 0) return null
  const origin = slice[0]!
  const out = [0]
  for (let i = 1; i < slice.length; i += 1) {
    const delta = slice[i]! - origin
    if (!Number.isFinite(delta) || delta <= out[i - 1]!) return null
    out.push(delta)
  }
  return out
}

function rebaseTrackDistances(
  raw: unknown,
  bounds: readonly number[],
  partChords: readonly (readonly number[])[],
  summaryDistanceMeters: unknown,
): { readonly parts: number[][]; readonly totalDistance: number } | null {
  const count = bounds[bounds.length - 1]!
  if (
    !Array.isArray(raw) ||
    raw.length !== count ||
    count === 0 ||
    !isTenthMetre(summaryDistanceMeters) ||
    raw[0] !== 0 ||
    raw[count - 1] !== summaryDistanceMeters
  ) {
    return null
  }
  const parts: number[][] = []
  for (let k = 0; k < bounds.length - 1; k += 1) {
    const s = bounds[k]!
    if (k > 0 && raw[s] !== raw[s - 1]) return null
    const validated = validatePartTrackDistances(raw, partChords[k]!, s, false)
    if (!validated) return null
    parts.push(validated)
  }
  const total = raw[count - 1]!
  return { parts, totalDistance: total === 0 ? 0 : total }
}

/** Validate and partition a GPS route once for rendering, distance basis, and GeoJSON export. */
export function partitionRoute({
  gpsRoute,
  segmentStarts,
  elevations,
  elapsedSeconds,
  trackDistanceMeters,
  summaryDistanceMeters,
}: {
  readonly gpsRoute: unknown
  readonly segmentStarts?: unknown
  readonly elevations?: unknown
  readonly elapsedSeconds?: unknown
  readonly trackDistanceMeters?: unknown
  readonly summaryDistanceMeters?: unknown
}): PartitionedRouteResult {
  const hasStarts = segmentStarts !== undefined
  const coords = validateCoordinates(gpsRoute)
  if (coords === 'invalid') return { status: 'invalid' }
  if (coords === 'empty') return hasStarts ? { status: 'invalid' } : { status: 'empty' }

  const count = coords.length
  let bounds: number[]
  if (!hasStarts) {
    bounds = [0, count]
  } else {
    if (count > MAX_MULTI_PART_POINTS) return { status: 'invalid' }
    const starts = validateSegmentStarts(segmentStarts, count)
    if (!starts) return { status: 'invalid' }
    bounds = [0, ...starts, count]
  }

  const partCoords: [number, number][][] = []
  const partChords: number[][] = []
  for (let k = 0; k < bounds.length - 1; k += 1) {
    const s = bounds[k]!
    const e = bounds[k + 1]!
    const slice = hasStarts ? coords.slice(s, e) : coords
    partCoords.push(slice)
    partChords.push(computeCumulativeDistances(slice))
  }

  const hasTrackDistance = trackDistanceMeters !== undefined
  const sourceTrack = hasTrackDistance
    ? rebaseTrackDistances(trackDistanceMeters, bounds, partChords, summaryDistanceMeters)
    : null

  const parts: RoutePart[] = []
  let displayedTotal = 0
  for (let k = 0; k < bounds.length - 1; k += 1) {
    const s = bounds[k]!
    const e = bounds[k + 1]!
    const distances = sourceTrack ? sourceTrack.parts[k]! : partChords[k]!
    const totalDistance = distances[distances.length - 1]!
    displayedTotal += totalDistance
    parts.push({
      index: k + 1,
      coordinates: partCoords[k]!,
      elevations: sliceFinite(elevations, count, s, e),
      elapsedSeconds: hasStarts
        ? rebaseElapsed(elapsedSeconds, count, s, e)
        : Array.isArray(elapsedSeconds)
          ? (elapsedSeconds as number[])
          : null,
      distances,
      totalDistance,
    })
  }

  return {
    status: 'ready',
    isMultiPart: hasStarts,
    coordinates: coords,
    parts,
    hasSingletonPart: parts.some((p) => p.coordinates.length < 2),
    distanceBasis: sourceTrack ? 'source' : 'displayed',
    hasInvalidTrackDistance: hasTrackDistance && sourceTrack === null,
    totalDistance: sourceTrack ? sourceTrack.totalDistance : displayedTotal,
  }
}

/** Build a bare 2D GeoJSON geometry from a validated partition; refuses export on any singleton part. */
export function buildRouteGeoJsonExport(
  partitioned: PartitionedRouteResult,
): RouteGeoJsonExport | null {
  if (partitioned.status !== 'ready' || partitioned.hasSingletonPart) return null
  return partitioned.isMultiPart
    ? { type: 'MultiLineString', coordinates: partitioned.parts.map((part) => part.coordinates) }
    : { type: 'LineString', coordinates: partitioned.coordinates }
}
