import type { WorkoutDetail as WorkoutDetailData } from '@/api/dashboard'
import {
  computeElevationRange,
  formatElevationRange,
  formatRouteDistance,
} from '@/charts/route-metrics'
import type { ReadyPartitionedRoute } from '@/charts/route-parts'
import {
  formatDateTime,
  formatDurationMinutes,
  formatMetricValue,
  formatNumber,
} from '@/lib/format'

export interface MetricItem {
  label: string
  value: string | null
  secondary?: boolean
}

export interface RouteFacts {
  items: MetricItem[]
  hasLength: boolean
}

export interface WorkoutAttribution {
  dateLabel: string | null
  dateTimeAttr: string | null
  sourceLabel: string | null
}

export interface WorkoutLoadErrorCopy {
  canRetry: boolean
  title: string
  message: string
  /** The link names an import that is no longer active; nothing from it was loaded. */
  otherImport?: boolean
}

/** checkedFetch's message for a link pinned to an import that is no longer active. */
export const OTHER_IMPORT_ERROR = 'Request failed: Workout link is from a different import'
/** A pinned link's response that omits or garbles its import id. */
export const UNVERIFIED_IMPORT_ERROR = 'Workout import could not be verified'

function isFiniteNumber(value: number | null | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function metric(
  label: string,
  value: number | null | undefined,
  format: (n: number) => string | null,
): MetricItem {
  return { label, value: isFiniteNumber(value) ? format(value) : null }
}

/** Format workout timestamp in Asia/Singapore time and preserve honest source attribution. */
export function buildWorkoutAttribution(
  date: string | null | undefined,
  sourceName: string | null | undefined,
): WorkoutAttribution {
  const trimmedDate = date?.trim() ?? ''
  const validDate = trimmedDate && !Number.isNaN(new Date(trimmedDate).getTime())
  return {
    dateLabel: validDate ? formatDateTime(trimmedDate) : null,
    dateTimeAttr: validDate ? trimmedDate : null,
    sourceLabel: sourceName?.trim() || null,
  }
}

export function buildPrimaryMetrics(data: WorkoutDetailData): MetricItem[] {
  return [
    metric('Duration', data.duration_minutes, formatDurationMinutes),
    metric('Distance', data.distance_meters, formatRouteDistance),
    metric('Avg HR', data.avg_heart_rate, (v) => formatMetricValue(v, 'bpm')),
  ]
}

export function buildSecondaryMetrics(data: WorkoutDetailData): MetricItem[] {
  return [
    metric('Max HR', data.max_heart_rate, (v) => formatMetricValue(v, 'bpm')),
    metric('Active energy', data.energy_burned_kj, (v) => formatMetricValue(v, 'kJ')),
    metric('Elevation gain', data.elevation_ascent_meters, (v) => formatMetricValue(v, 'm')),
  ]
}

function computeLatitudeSpan(coordinates: readonly [number, number][]): number {
  if (coordinates.length < 2) return Number.NaN
  let minLat = Infinity
  let maxLat = -Infinity
  for (const [, lat] of coordinates) {
    if (lat < minLat) minLat = lat
    if (lat > maxLat) maxLat = lat
  }
  return maxLat - minLat
}

export function buildRouteFacts(
  data: WorkoutDetailData,
  partitioned?: ReadyPartitionedRoute | null,
  selectedPartIndex?: number | null,
): RouteFacts | null {
  const summary = data.route_summary
  const isMultiPart = Boolean(partitioned?.isMultiPart)
  const part =
    isMultiPart && selectedPartIndex != null
      ? (partitioned?.parts[selectedPartIndex] ?? null)
      : null
  if (isMultiPart && selectedPartIndex != null && !part) return null
  if (!isMultiPart && !summary) return null

  const coords = part?.coordinates ?? partitioned?.coordinates ?? data.gps_route?.coordinates ?? []
  const elevations = part ? part.elevations : data.route_elevations_m
  const elevationRange = computeElevationRange(elevations, coords.length)
  const latitudeSpan =
    !part && summary?.bounds
      ? Math.abs(summary.bounds.max_latitude - summary.bounds.min_latitude)
      : computeLatitudeSpan(coords)

  const hasLine = part
    ? part.coordinates.length >= 2
    : partitioned
      ? partitioned.parts.some((p) => p.coordinates.length >= 2)
      : coords.length >= 2
  const approxLength = !hasLine
    ? null
    : part
      ? part.totalDistance
      : (partitioned?.totalDistance ?? null)

  return {
    items: [
      { ...metric('Displayed points', coords.length, formatNumber), secondary: true },
      metric(
        isMultiPart ? 'Approx. GPS length' : 'Approx. route',
        approxLength,
        formatRouteDistance,
      ),
      elevationRange
        ? {
            label: 'Elevation range',
            value: formatElevationRange(elevationRange.min, elevationRange.max),
          }
        : metric('North–south span', latitudeSpan, (v) => `${formatNumber(v, 3)}° latitude`),
    ],
    hasLength: isFiniteNumber(approxLength),
  }
}

/** Label interrupted GPS summary scope so part facts stay distinct from workout distance. */
export function buildRouteFactsScope(
  partCount: number,
  activePartNumber?: number | null,
): string | null {
  if (partCount <= 1) return null
  return activePartNumber != null
    ? `GPS track · Part ${formatNumber(activePartNumber)} only`
    : `GPS track · All ${formatNumber(partCount)} parts`
}

/** Map fetch failures to safe user copy without guessing causes or leaking raw details. */
export function classifyWorkoutError(error: unknown): WorkoutLoadErrorCopy {
  // Only recognize the specific API responses wrapped by checkedFetch.
  const message = error instanceof Error ? error.message : ''
  if (message === OTHER_IMPORT_ERROR) {
    return {
      canRetry: false,
      otherImport: true,
      title: 'Workout from a different import',
      message:
        'This workout belongs to imported data that is no longer active, so its details and route weren’t loaded.',
    }
  }
  if (message === UNVERIFIED_IMPORT_ERROR) {
    return {
      canRetry: false,
      otherImport: true,
      title: 'Workout import not confirmed',
      message:
        'The response didn’t confirm which import this workout came from, so its details and route weren’t shown.',
    }
  }
  if (message === 'Request failed: Workout link no longer matches this dataset') {
    return {
      canRetry: false,
      title: 'Workout link out of date',
      message:
        'This link no longer matches the current dataset. Open the workout again from the list.',
    }
  }
  if (message === 'Request failed: Workout not found') {
    return {
      canRetry: false,
      title: 'Workout not found',
      message: 'Choose a workout from the current list.',
    }
  }
  return {
    canRetry: true,
    title: 'Error loading workout',
    message: 'Try again or return to the workout list.',
  }
}
