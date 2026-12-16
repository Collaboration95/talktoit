import { formatNumber, formatSignedMetricValue } from '@/lib/format'
import { formatRouteElapsed } from './route-elapsed'
import {
  computeProfileTicks,
  formatElevation,
  formatRouteDistance,
  niceInterval,
} from './route-metrics'
import type { PreparedRoute, ScreenPoint } from './route-projection'

interface ScaleBarSpec {
  readonly distanceMetres: number
  readonly widthPx: number
  readonly label: string
}

interface ElevationAxisSpec {
  readonly min: number
  readonly max: number
  readonly ticks: readonly number[]
  readonly flat: boolean
}

/** Compact single-decimal SVG coordinate formatting for lean DOM attributes. */
export function fmtCoord(value: number): string {
  if (!Number.isFinite(value)) return '0'
  const rounded = Math.round(value * 10) / 10
  return Object.is(rounded, -0) ? '0' : String(rounded)
}

/** Build SVG polygon points for a centred diamond marker. */
export function diamondPoints(x: number, y: number, radius: number): string {
  const cx = fmtCoord(x)
  const cy = fmtCoord(y)
  return `${cx},${fmtCoord(y - radius)} ${fmtCoord(x + radius)},${cy} ${cx},${fmtCoord(y + radius)} ${fmtCoord(x - radius)},${cy}`
}

/** Normalize an angle in degrees into [-180, 180]. */
export function normalizeAngle(angle: number): number {
  if (!Number.isFinite(angle)) return 0
  let wrapped = ((((angle + 180) % 360) + 360) % 360) - 180
  if (wrapped === -180 && angle > 0) wrapped = 180
  return Math.round(wrapped)
}

interface RouteReadout {
  readonly label: string
  readonly value: readonly string[]
  readonly accessible: string
}

/** Format visible and accessible readout fields for a route sample. */
export function formatPointReadout(route: PreparedRoute, index: number): RouteReadout {
  const pointLabel = `Point ${formatNumber(index + 1)} of ${formatNumber(route.distances.length)}`
  const elapsed = route.elapsedSeconds?.[index]
  const d = route.distances[index]
  const dist =
    d !== undefined && Number.isFinite(d) && route.distances.length > 1
      ? formatRouteDistance(d, route.totalDistance)
      : null
  const rawHeight = formatElevation(route.heights?.[index] ?? null)

  if (elapsed === undefined) {
    const value = [dist, rawHeight].filter((part): part is string => part !== null)
    return { label: pointLabel, value, accessible: [pointLabel, ...value].join(' · ') }
  }

  const elapsedLabel = formatRouteElapsed(elapsed)
  const height = rawHeight && dist?.endsWith(' m') ? `${rawHeight} elev.` : rawHeight
  const accessibleHeight = rawHeight ? `${rawHeight} elevation` : null
  const value = [elapsedLabel, dist, height].filter((part): part is string => part !== null)
  const accessible = [pointLabel, `${elapsedLabel} elapsed`, dist, accessibleHeight]
    .filter((part): part is string => part !== null)
    .join(' · ')
  return { label: `${pointLabel} · Elapsed`, value, accessible }
}

/** Format visible and accessible segment measurement readouts from anchor to current sample. */
export function formatSegmentReadout(
  route: PreparedRoute,
  anchorIndex: number,
  index: number,
  wholeMetres = false,
  sectionLabel: string | null = null,
): RouteReadout {
  const { distances, distanceBasis, heights, elapsedSeconds } = route
  const from = formatNumber(anchorIndex + 1)
  const anchorTime = elapsedSeconds?.[anchorIndex]
  const trackLabel = distanceBasis === 'source' ? 'recorded GPX track' : 'GPX track'

  if (anchorIndex === index) {
    if (anchorTime === undefined) {
      return {
        label: `From Point ${from} · GPX track`,
        value: ['Select a second point'],
        accessible: `Measuring from Point ${from} along the ${trackLabel}. Select a second point`,
      }
    }
    const anchorTimeLabel = formatRouteElapsed(anchorTime)
    return {
      label: `From ${anchorTimeLabel} · GPX track`,
      value: ['Select a second point'],
      accessible: `Measuring from Point ${from} at ${anchorTimeLabel} elapsed along the ${trackLabel}. Select a second point`,
    }
  }

  const isReverse = index < anchorIndex
  const to = formatNumber(index + 1)
  const distanceMetres = Math.abs(distances[index]! - distances[anchorIndex]!)
  const dist = formatRouteDistance(distanceMetres, wholeMetres ? 0 : distanceMetres)
  const distancePhrase =
    distanceBasis === 'source'
      ? `${dist} along the recorded GPX track`
      : `${dist} estimated from displayed points`
  const signedNet = heights
    ? formatSignedMetricValue(heights[index]! - heights[anchorIndex]!, 'm')
    : null
  const netElevation = signedNet ? `${signedNet} net elevation` : null
  const currentTime = elapsedSeconds?.[index]
  const sourceLabel = sectionLabel ?? 'GPX track'
  const directionQualifier = isReverse ? ' · measured in reverse' : ''
  const baseSegmentSubject = sectionLabel ? `${sectionLabel}, segment` : 'Segment'
  const segmentSubject = isReverse
    ? `${baseSegmentSubject} measured in reverse`
    : baseSegmentSubject

  if (anchorTime === undefined || currentTime === undefined) {
    return {
      label: `Point ${from} → ${to}${directionQualifier} · ${sourceLabel}`,
      value: netElevation ? [dist, netElevation] : [dist],
      accessible: `${segmentSubject} from Point ${from} to Point ${to}, ${distancePhrase}${netElevation ? `, ${netElevation}` : ''}`,
    }
  }

  const anchorTimeLabel = formatRouteElapsed(anchorTime)
  const currentTimeLabel = formatRouteElapsed(currentTime)
  const elapsedDelta = formatRouteElapsed(Math.abs(currentTime - anchorTime))
  const netShort = signedNet ? `${signedNet} net elev.` : null
  return {
    label: `${anchorTimeLabel} → ${currentTimeLabel}${directionQualifier} · ${sourceLabel}`,
    value: netShort ? [elapsedDelta, dist, netShort] : [elapsedDelta, dist],
    accessible: `${segmentSubject} from Point ${from} (${anchorTimeLabel} elapsed) to Point ${to} (${currentTimeLabel} elapsed), ${elapsedDelta} elapsed, ${distancePhrase}${netElevation ? `, ${netElevation}` : ''}`,
  }
}

/**
 * Convert pointer client coordinates into SVG viewBox coordinates,
 * accounting for default `preserveAspectRatio="xMidYMid meet"`.
 */
export function clientToSvgPoint(
  svg: SVGSVGElement,
  clientX: number,
  clientY: number,
  viewBoxWidth: number,
  viewBoxHeight: number,
): { x: number; y: number } | null {
  const rect = svg.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) return null
  const scale = Math.min(rect.width / viewBoxWidth, rect.height / viewBoxHeight)
  if (scale <= 0) return null
  const offsetX = rect.left + (rect.width - viewBoxWidth * scale) / 2
  const offsetY = rect.top + (rect.height - viewBoxHeight * scale) / 2
  return {
    x: (clientX - offsetX) / scale,
    y: (clientY - offsetY) / scale,
  }
}

/**
 * Build a single batched SVG `<path>` for the 3D elevation curtain.
 * Every segment quad is oriented left-to-right (clockwise in SVG coordinates)
 * so overlapping parts of closed loops fill uniformly under `nonzero` with zero cutouts.
 */
export function buildCurtainPath(screen: readonly ScreenPoint[]): string {
  if (screen.length < 2) return ''
  const parts: string[] = []
  for (let i = 1; i < screen.length; i += 1) {
    const prev = screen[i - 1]!
    const curr = screen[i]!
    const dx = Math.abs(curr.x - prev.x)
    const prevDrop = Math.abs(prev.ground - prev.y)
    const currDrop = Math.abs(curr.ground - curr.y)
    if (dx < 0.05 || (prevDrop < 0.1 && currDrop < 0.1)) continue
    const left = curr.x >= prev.x ? prev : curr
    const right = curr.x >= prev.x ? curr : prev
    parts.push(
      `M${fmtCoord(left.x)} ${fmtCoord(left.ground)}L${fmtCoord(left.x)} ${fmtCoord(left.y)}L${fmtCoord(right.x)} ${fmtCoord(right.y)}L${fmtCoord(right.x)} ${fmtCoord(right.ground)}Z`,
    )
  }
  return parts.join('')
}

/**
 * Build a single batched SVG `<path>` of subtle evenly spaced vertical drop ribs
 * to reinforce elevation depth without creating per-point DOM elements.
 */
export function buildElevationRibsPath(screen: readonly ScreenPoint[], maxRibs = 16): string {
  if (screen.length < 2) return ''
  const parts: string[] = []
  const lastIndex = screen.length - 1
  const count = Math.min(maxRibs, lastIndex)
  let previousIdx = -1
  for (let k = 0; k <= count; k += 1) {
    const idx = Math.round((k * lastIndex) / count)
    if (idx === previousIdx) continue
    previousIdx = idx
    const p = screen[idx]!
    if (Math.abs(p.ground - p.y) < 3) continue
    parts.push(`M${fmtCoord(p.x)} ${fmtCoord(p.ground)}V${fmtCoord(p.y)}`)
  }
  return parts.join('')
}

/** Reuse the same projected coordinates for the full and highlighted tracks. */
export function buildPointTokens(screen: readonly ScreenPoint[]): {
  trailTokens: string[]
  groundTokens: string[]
} {
  const trailTokens: string[] = []
  const groundTokens: string[] = []
  for (let i = 0; i < screen.length; i += 1) {
    const p = screen[i]!
    const x = fmtCoord(p.x)
    trailTokens.push(`${x},${fmtCoord(p.y)}`)
    groundTokens.push(`${x},${fmtCoord(p.ground)}`)
  }
  return { trailTokens, groundTokens }
}

/**
 * Find the nearest measured sample index to an SVG click/tap point on the rendered route.
 * Returns `null` when the click is farther than `maxDistancePx` from the track.
 */
export function findNearestRouteSample(
  screen: readonly ScreenPoint[],
  svgX: number,
  svgY: number,
  maxDistancePx = 36,
): number | null {
  if (screen.length === 0) return null
  if (screen.length === 1) {
    const p = screen[0]!
    return Math.hypot(svgX - p.x, svgY - p.y) <= maxDistancePx ? 0 : null
  }

  let bestIndex = -1
  let bestDistSq = maxDistancePx * maxDistancePx

  // Check distance to each rendered segment so clicks between sparse samples still snap cleanly
  // to the closer measured endpoint of that segment.
  for (let i = 1; i < screen.length; i += 1) {
    const a = screen[i - 1]!
    const b = screen[i]!
    const dx = b.x - a.x
    const dy = b.y - a.y
    const lenSq = dx * dx + dy * dy
    let t = 0
    if (lenSq > 0) {
      t = Math.max(0, Math.min(1, ((svgX - a.x) * dx + (svgY - a.y) * dy) / lenSq))
    }
    const projX = a.x + t * dx
    const projY = a.y + t * dy
    const distSq = (svgX - projX) * (svgX - projX) + (svgY - projY) * (svgY - projY)
    if (distSq <= bestDistSq) {
      bestDistSq = distSq
      bestIndex = t < 0.5 ? i - 1 : i
    }
  }

  return bestIndex >= 0 ? bestIndex : null
}

const SCALE_CANDIDATES_METRES = [
  1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000, 2500, 5000, 10000, 20000, 25000, 50000,
  100000,
]

/** Choose an exact measured scale bar that fits safely within the instrument row at all widths. */
export function computeScaleBar(
  scalePxPerMetre: number,
  totalDistance: number,
  maxWidthPx = 140,
): ScaleBarSpec | null {
  if (
    !Number.isFinite(scalePxPerMetre) ||
    scalePxPerMetre <= 0 ||
    !Number.isFinite(totalDistance) ||
    totalDistance <= 0
  ) {
    return null
  }
  const targetPx = Math.min(76, maxWidthPx * 0.85)
  let best: { dist: number; widthPx: number; score: number } | null = null
  for (const dist of SCALE_CANDIDATES_METRES) {
    const widthPx = dist * scalePxPerMetre
    if (widthPx < 20 || widthPx > maxWidthPx) continue
    const score = Math.abs(widthPx - targetPx)
    if (!best || score < best.score) best = { dist, widthPx, score }
  }
  if (!best) return null
  return {
    distanceMetres: best.dist,
    widthPx: Math.round(best.widthPx * 10) / 10,
    label: formatRouteDistance(best.dist),
  }
}

/**
 * Compute readable whole-metre elevation ticks for the linked elevation profile.
 * Flat measured profiles return a single truthful tick with `flat: true`.
 */
export function computeElevationAxis(low: number, high: number): ElevationAxisSpec {
  const relief = high - low
  if (!Number.isFinite(relief) || relief <= 0) {
    return { min: low, max: high, ticks: [low], flat: true }
  }
  const step = Math.max(1, Math.round(niceInterval(relief, 2)))
  let min = Math.floor(low / step) * step
  if (low >= 0 && min < 0) min = 0
  if (Object.is(min, -0)) min = 0
  let max = Math.ceil(high / step) * step
  if (Object.is(max, -0)) max = 0
  const ticks: number[] = []
  const count = Math.round((max - min) / step)
  if (count <= 4) {
    for (let i = 0; i <= count; i += 1) {
      const value = min + i * step
      ticks.push(Object.is(value, -0) ? 0 : value)
    }
  } else {
    const mid = Math.round((min + max) / 2)
    ticks.push(min, Object.is(mid, -0) ? 0 : mid, max)
  }
  return { min, max, ticks, flat: false }
}

/**
 * Compute readable distance ticks along [0, totalDistance] adapted to plot width
 * so labels never overlap on narrow screens or repeat rounded values on short routes.
 */
export function computeDistanceTicks(
  totalDistanceMetres: number,
  plotWidthPx: number,
): readonly number[] {
  const minStep = totalDistanceMetres >= 1000 ? 100 : 1
  return computeProfileTicks(
    totalDistanceMetres,
    plotWidthPx,
    (rough) => Math.max(minStep, niceInterval(rough)),
    formatRouteDistance,
  )
}
