import { formatDistanceKm, formatMetricValue, formatNumber } from '@/lib/format'

export function computeElevationRange(
  elevations: number[] | null | undefined,
  expectedLength: number,
): { min: number; max: number } | null {
  if (!elevations?.length || elevations.length !== expectedLength) return null
  let min = Infinity
  let max = -Infinity
  for (const value of elevations) {
    if (!Number.isFinite(value)) return null
    if (value < min) min = value
    if (value > max) max = value
  }
  return Number.isFinite(max - min) ? { min, max } : null
}

/** Keep each distance axis consistent, with metres for samples that would round to 0 km. */
export function formatRouteDistance(
  distanceMetres: number,
  referenceTotalMetres = distanceMetres,
): string {
  if (!Number.isFinite(distanceMetres)) return '—'
  if (distanceMetres > 0 && distanceMetres < 0.5) return '<1 m'
  return (
    (referenceTotalMetres >= 1000 && (distanceMetres === 0 || distanceMetres >= 50)
      ? formatDistanceKm(distanceMetres)
      : formatMetricValue(distanceMetres, 'm')) ?? '—'
  )
}

// Let Intl round both signs consistently, while avoiding negative zero near sea level.
function elevationLabel(value: number): string {
  return formatNumber(Math.abs(value) < 0.5 ? 0 : value)
}

export function formatElevation(elevationMetres: number | null): string | null {
  if (elevationMetres === null || !Number.isFinite(elevationMetres)) return null
  return `${elevationLabel(elevationMetres)} m`
}

export function formatElevationRange(low: number, high: number): string {
  const min = elevationLabel(low)
  const max = elevationLabel(high)
  if (low === high) return `${min} m`
  if (min === max) return `~${min} m (<1 m)`
  return `${min}–${max} m`
}

export function niceInterval(range: number, targetSteps = 1): number {
  const rough = range / Math.max(1, targetSteps)
  if (!Number.isFinite(rough) || rough <= 0) return 1
  const magnitude = 10 ** Math.floor(Math.log10(rough))
  const residual = rough / magnitude
  const nice = residual <= 1.2 ? 1 : residual <= 2.4 ? 2 : residual <= 5.5 ? 5 : 10
  return nice * magnitude
}

/** Keep the endpoints and reserve space for their labels on either profile axis. */
export function computeProfileTicks(
  total: number,
  plotWidthPx: number,
  stepFor: (rough: number) => number,
  formatLabel: (value: number, total: number) => string,
): readonly number[] {
  if (!Number.isFinite(total) || total <= 0) return [0]

  const startLabel = formatLabel(0, total)
  const endLabel = formatLabel(total, total)
  if (endLabel === startLabel) return [0]

  const width = Number.isFinite(plotWidthPx) && plotWidthPx > 0 ? plotWidthPx : 0
  const targetSteps = Math.max(1, Math.min(4, Math.floor(width / 85)))
  const step = stepFor(total / targetSteps)
  if (!Number.isFinite(step) || step <= 0) return [0, total]

  const minGap = 12
  const estWidth = (label: string) => label.length * 7
  const endLeft = width - estWidth(endLabel)

  const ticks: number[] = [0]
  let prevRight = estWidth(startLabel)
  let prevLabel = startLabel

  for (let i = 1; ; i += 1) {
    const tick = i * step
    if (tick >= total) break
    const label = formatLabel(tick, total)
    if (label === prevLabel || label === endLabel) continue
    const x = (tick / total) * width
    const half = estWidth(label) / 2
    if (x - half < prevRight + minGap) continue
    if (x + half > endLeft - minGap) break
    ticks.push(tick)
    prevRight = x + half
    prevLabel = label
  }

  ticks.push(total)
  return ticks
}
