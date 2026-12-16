import type { ScreenPoint } from './route-projection'

export interface RouteCrossing {
  readonly x: number
  readonly y: number
  readonly ground: number
  readonly index: number
  readonly a: ScreenPoint
  readonly b: ScreenPoint
}

export interface RouteDepth {
  readonly gaps: readonly (readonly [number, number])[]
  readonly crossings: readonly RouteCrossing[]
}

interface Segment {
  index: number
  a: ScreenPoint
  b: ScreenPoint
  len: number
  arcStart: number
  minX: number
  maxX: number
}

const EMPTY_DEPTH: RouteDepth = { gaps: [], crossings: [] }
const MIN_SIN_ANGLE = 0.2
const MIN_DEPTH_DELTA = 1.5
// Half the 8.5-unit casing plus a small allowance for antialiasing.
const FRONT_CLEARANCE = 4.5
const MAX_HALF_GAP = 13
const HIT_RADIUS = 2.5
const MAX_PAIR_CHECKS = 150_000
// Pathological noisy tracks with thousands of crossings shred the trail into unreadable
// fragments and bloat SVG path output; fall back cleanly to the uncut baseline.
const MAX_CANDIDATE_GAPS = 2_048

const isFinitePoint = (p: ScreenPoint) =>
  Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.ground)

/** Sort and merge overlapping or touching [start, end] arc-length gap intervals. */
function mergeGaps(raw: [number, number][]): [number, number][] {
  if (raw.length === 0) return []
  raw.sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const merged: [number, number][] = []
  for (const [start, end] of raw) {
    if (end <= start) continue
    const prev = merged[merged.length - 1]
    if (prev && start <= prev[1]) prev[1] = Math.max(prev[1], end)
    else merged.push([start, end])
  }
  return merged
}

/**
 * Find 3D self-crossings on a tilted route and return sorted, merged, clipped arc-length
 * [start, end] gaps to cut on the occluded back arm (shared by full and active trails).
 *
 * Depth rule: in tilted orthographic projection, points at the same screen (x, y) share
 * a view ray, so larger interpolated `ground` is closer to the camera regardless of trace
 * order. All lengths, intersections, depths, and gaps use unrounded ScreenPoint geometry.
 */
export function buildRouteDepth(screen: readonly ScreenPoint[]): RouteDepth {
  if (screen.length < 4) return EMPTY_DEPTH

  const segments: Segment[] = []
  let totalLen = 0
  for (let i = 1; i < screen.length; i += 1) {
    const a = screen[i - 1]!
    const b = screen[i]!
    const rawLen = Math.hypot(b.x - a.x, b.y - a.y)
    const len = Number.isFinite(rawLen) ? rawLen : 0
    if (isFinitePoint(a) && isFinitePoint(b) && len >= 0.05) {
      const minX = Math.min(a.x, b.x)
      const maxX = Math.max(a.x, b.x)
      segments.push({ index: i - 1, a, b, len, arcStart: totalLen, minX, maxX })
    }
    totalLen += len
  }
  if (segments.length < 2 || totalLen <= 0 || !Number.isFinite(totalLen)) return EMPTY_DEPTH

  // X-sweep with Y rejection; bail out with EMPTY_DEPTH on budget exhaustion to avoid partial cuts.
  segments.sort((u, v) => u.minX - v.minX)
  const rawGaps: [number, number][] = []
  const crossings: RouteCrossing[] = []
  let checks = 0

  for (let i = 0; i < segments.length; i += 1) {
    const sa = segments[i]!
    const dxA = sa.b.x - sa.a.x
    const dyA = sa.b.y - sa.a.y
    const aMinY = Math.min(sa.a.y, sa.b.y) - 1e-6
    const aMaxY = Math.max(sa.a.y, sa.b.y) + 1e-6
    for (let j = i + 1; j < segments.length; j += 1) {
      const sb = segments[j]!
      if (sb.minX > sa.maxX + 1e-6) break
      checks += 1
      if (checks > MAX_PAIR_CHECKS) return EMPTY_DEPTH
      if (Math.abs(sa.index - sb.index) <= 1) continue
      if (Math.max(sb.a.y, sb.b.y) < aMinY || Math.min(sb.a.y, sb.b.y) > aMaxY) continue

      const dxB = sb.b.x - sb.a.x
      const dyB = sb.b.y - sb.a.y
      const denom = dxA * dyB - dyA * dxB
      const sinTheta = Math.abs(denom) / (sa.len * sb.len)
      if (sinTheta < MIN_SIN_ANGLE) continue

      const ox = sb.a.x - sa.a.x
      const oy = sb.a.y - sa.a.y
      const rawT = (ox * dyB - oy * dxB) / denom
      const rawU = (ox * dyA - oy * dxA) / denom
      if (rawT < -1e-6 || rawT > 1 + 1e-6 || rawU < -1e-6 || rawU > 1 + 1e-6) continue

      const t = Math.max(0, Math.min(1, rawT))
      const u = Math.max(0, Math.min(1, rawU))
      const gA = sa.a.ground + t * (sa.b.ground - sa.a.ground)
      const gB = sb.a.ground + u * (sb.b.ground - sb.a.ground)
      if (Math.abs(gA - gB) < MIN_DEPTH_DELTA) continue

      const halfGap = Math.min(MAX_HALF_GAP, FRONT_CLEARANCE / sinTheta)
      const sA = sa.arcStart + t * sa.len
      const sB = sb.arcStart + u * sb.len
      if (Math.abs(sA - sB) <= halfGap * 2) continue
      if (Math.min(sA, sB) <= 0.5 && totalLen - Math.max(sA, sB) <= 0.5) continue

      if (rawGaps.length >= MAX_CANDIDATE_GAPS) return EMPTY_DEPTH
      const { index, a, b } = gA > gB ? sa : sb
      const backS = gA > gB ? sB : sA
      rawGaps.push([Math.max(0, backS - halfGap), Math.min(totalLen, backS + halfGap)])
      const x = sa.a.x + t * dxA
      const y = sa.a.y + t * dyA
      crossings.push({ x, y, ground: Math.max(gA, gB), index, a, b })
    }
  }

  const gaps = mergeGaps(rawGaps)
  return gaps.length > 0 ? { gaps, crossings } : EMPTY_DEPTH
}

/** Prefer the front arm's nearest measured endpoint on a precise tap (~2.5 SVG units). */
export function frontSampleAt(depth: RouteDepth, x: number, y: number): number | null {
  if (!Number.isFinite(x) || !Number.isFinite(y) || depth.crossings.length === 0) return null
  const distSq = (px: number, py: number) => (x - px) ** 2 + (y - py) ** 2
  let minSq = Infinity
  for (const c of depth.crossings) {
    const d = distSq(c.x, c.y)
    if (d <= HIT_RADIUS * HIT_RADIUS && d < minSq) minSq = d
  }
  if (!Number.isFinite(minSq)) return null
  const nearSq = Math.min(HIT_RADIUS, Math.sqrt(minSq) + 0.5) ** 2
  let best: RouteCrossing | null = null
  for (const c of depth.crossings) {
    if (distSq(c.x, c.y) <= nearSq && (!best || c.ground > best.ground)) best = c
  }
  if (!best) return null
  return distSq(best.a.x, best.a.y) < distSq(best.b.x, best.b.y) ? best.index : best.index + 1
}
