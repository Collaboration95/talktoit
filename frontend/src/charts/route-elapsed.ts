import { computeProfileTicks, formatRouteDistance, niceInterval } from './route-metrics'
import { nearestSample } from './route-projection'

export interface DistanceAxisSpec {
  readonly min: number
  readonly max: number
  readonly ticks: readonly number[]
  readonly flat: boolean
}

export interface DistanceLandmark {
  readonly distance: number
  readonly elapsed: number
  readonly label: string | null
}

export interface RepeatedPositionSpan {
  readonly startIndex: number
  readonly endIndex: number
  readonly startElapsed: number
  readonly endElapsed: number
}

const CLOCK_STEPS_SECONDS = [
  1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1200, 1800, 3600, 7200, 10800, 14400, 21600, 43200,
  86400,
]

const LANDMARK_LABEL_STRIDES = [1, 2, 4, 5, 10] as const

function niceClockStep(roughSeconds: number): number {
  if (!Number.isFinite(roughSeconds) || roughSeconds <= 1) return 1
  const threshold = roughSeconds * 0.85
  for (const step of CLOCK_STEPS_SECONDS) {
    if (step >= threshold) return step
  }
  return niceInterval(roughSeconds / 3600) * 3600
}

/**
 * Format elapsed route seconds as compact `m:ss` or `h:mm:ss` (hours can exceed 24).
 * Keeps positive sub-half-second values distinct from `0:00` as `<1 s` and rounds
 * >= 0.5 s cleanly with minute/hour carry-over so `59.6` formats as `1:00`.
 */
export function formatRouteElapsed(seconds: number): string {
  if (!Number.isFinite(seconds)) return '—'
  if (seconds <= 0) return '0:00'
  if (seconds < 0.5) return '<1 s'

  const rounded = Math.round(seconds)
  const hours = Math.floor(rounded / 3600)
  const minutes = Math.floor((rounded % 3600) / 60)
  const secs = rounded % 60
  const secStr = String(secs).padStart(2, '0')
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${secStr}`
  }
  return `${minutes}:${secStr}`
}

/**
 * Compute readable elapsed-time ticks along [0, totalElapsedSeconds] adapted to plot width,
 * preserving start and end with round interior clock intervals and zero label overlap.
 */
export function computeElapsedTicks(
  totalElapsedSeconds: number,
  plotWidthPx: number,
): readonly number[] {
  return computeProfileTicks(totalElapsedSeconds, plotWidthPx, niceClockStep, formatRouteElapsed)
}

/**
 * Compute readable cumulative-distance y-axis ticks for timed routes plotted as distance vs elapsed.
 * Zero-distance routes return a single truthful `0 m` tick with `flat: true`.
 */
export function computeDistanceAxis(totalDistanceMetres: number): DistanceAxisSpec {
  if (!Number.isFinite(totalDistanceMetres) || totalDistanceMetres <= 0) {
    return { min: 0, max: 0, ticks: [0], flat: true }
  }
  if (totalDistanceMetres < 1) {
    return { min: 0, max: totalDistanceMetres, ticks: [0, totalDistanceMetres], flat: false }
  }

  const step = Math.max(1, niceInterval(totalDistanceMetres, 3))
  const count = Math.ceil(totalDistanceMetres / step)
  const max = count * step
  const ticks =
    count > 3 ? [0, max / 2, max] : Array.from({ length: count + 1 }, (_, i) => i * step)
  return { min: 0, max, ticks, flat: false }
}

interface LandmarkCandidate {
  readonly milestone: number
  readonly distance: number
  readonly elapsed: number
  readonly x: number
  readonly text: string
}

// Prefer a regular rhythm of major labels. Keep minor marks even when a label won't fit.
function landmarkLabels(items: readonly LandmarkCandidate[], width: number): Set<number> {
  let fallback = new Set<number>()
  for (const stride of LANDMARK_LABEL_STRIDES) {
    const visible = new Set<number>()
    let right = -Infinity
    let skipped = false
    for (const item of items) {
      if (item.milestone % stride) continue
      const half = item.text.length * 3.25
      if (item.x - half < Math.max(0, right + 10) || item.x + half > width + 4) {
        skipped = true
        continue
      }
      visible.add(item.milestone)
      right = item.x + half
    }
    if (!skipped && visible.size) return visible
    if (stride === 1) fallback = visible
  }
  return fallback
}

/**
 * Compute equal-distance landmarks snapped to actual recorded samples (no interpolated times).
 * Minor ticks keep equal distance intervals while alternate labels suppress cleanly by logical
 * stride when cramped.
 */
export function computeDistanceLandmarks(
  distances: readonly number[],
  elapsedSeconds: readonly number[],
  totalDistance: number,
  totalElapsed: number,
  plotWidthPx: number,
): readonly DistanceLandmark[] {
  const count = distances.length
  if (
    count < 2 ||
    elapsedSeconds.length !== count ||
    !Number.isFinite(totalDistance) ||
    totalDistance <= 0 ||
    !Number.isFinite(totalElapsed) ||
    totalElapsed <= 0
  ) {
    return []
  }

  const width = Number.isFinite(plotWidthPx) && plotWidthPx > 0 ? plotWidthPx : 0
  if (width < 40) return []

  const minStep = totalDistance >= 1000 ? 100 : 1
  const step = Math.max(minStep, niceInterval(totalDistance / 9))
  const maxDistanceError = step * 0.25

  const candidates: LandmarkCandidate[] = []
  let lastUsedIdx = 0
  let prevTickX = -Infinity

  for (let k = 1; ; k += 1) {
    const targetDist = k * step
    if (targetDist >= totalDistance) break

    let idx = nearestSample(distances, targetDist)
    // A distance reached more than once belongs at the first recorded arrival.
    while (idx > 0 && distances[idx] === distances[idx - 1]) idx -= 1
    if (idx <= lastUsedIdx || idx >= count - 1) continue

    const recordedDist = distances[idx]!
    if (Math.abs(recordedDist - targetDist) > maxDistanceError) continue

    const elapsed = elapsedSeconds[idx]!
    const x = (elapsed / totalElapsed) * width
    if (x < 3 || x > width - 3 || x - prevTickX < 4) continue

    lastUsedIdx = idx
    prevTickX = x
    candidates.push({
      milestone: k,
      distance: recordedDist,
      elapsed,
      x,
      text: formatRouteDistance(recordedDist, totalDistance),
    })
  }

  const labeledMilestones = landmarkLabels(candidates, width)
  return candidates.map((c) => ({
    distance: c.distance,
    elapsed: c.elapsed,
    label: labeledMilestones.has(c.milestone) ? c.text : null,
  }))
}

function isSamePositionStep(
  distances: readonly number[],
  coordinates: readonly [number, number][] | null | undefined,
  index: number,
): boolean {
  if (distances[index] !== distances[index - 1]) return false
  if (!coordinates) return true
  const prev = coordinates[index - 1]
  const curr = coordinates[index]
  return Boolean(prev && curr && prev[0] === curr[0] && prev[1] === curr[1])
}

/**
 * Identify contiguous spans where consecutive recorded positions kept both identical coordinates
 * and unchanged cumulative distance while elapsed time continued to increase.
 */
export function findRepeatedPositionSpans(
  distances: readonly number[],
  elapsedSeconds: readonly number[],
  coordinates?: readonly [number, number][] | null,
): readonly RepeatedPositionSpan[] {
  const spans: RepeatedPositionSpan[] = []
  if (elapsedSeconds.length !== distances.length) return spans
  if (coordinates && coordinates.length !== distances.length) return spans
  for (let i = 1; i < distances.length; i += 1) {
    if (!isSamePositionStep(distances, coordinates, i)) continue
    const startIndex = i - 1
    while (i + 1 < distances.length && isSamePositionStep(distances, coordinates, i + 1)) i += 1
    spans.push({
      startIndex,
      endIndex: i,
      startElapsed: elapsedSeconds[startIndex]!,
      endElapsed: elapsedSeconds[i]!,
    })
  }
  return spans
}
