import type { MetricCoverage } from '@/api/settings'
import {
  PLANNER_MONTHS,
  compactPeriodLabel,
  formatDateRange,
  formatPlannerDateRange,
  isValidDateOnly,
} from '@/lib/format'

export type StarterPromptKind =
  | 'workouts'
  | 'steps'
  | 'sleep'
  | 'resting_hr'
  | 'hrv'
  | 'active_energy'

export type RelativePeriodUnit = 'month' | 'year'

export interface StarterRelativePeriod {
  unit: RelativePeriodUnit
  start: string
  end: string
}

export interface StarterPrompt {
  kind: StarterPromptKind
  question: string
  relativePeriod?: StarterRelativePeriod
}

export interface StarterPromptInputs {
  metricStates?: Record<string, string> | undefined
  metricCoverage?: MetricCoverage | undefined
  workoutCount?: number | undefined
  coverageStart?: string | null | undefined
  coverageEnd?: string | null | undefined
}

interface ResolvedMetricWindow {
  granularity: 'daily' | 'weekly' | 'monthly'
  scope: string
  relativePeriod?: StarterRelativePeriod
}

const MS_PER_DAY = 86_400_000
const DAILY_MAX_DAYS = 31
const WEEKLY_MAX_DAYS = 180

const METRIC_ORDER: ReadonlyArray<{
  kind: Exclude<StarterPromptKind, 'workouts'>
  phrase: string
}> = [
  { kind: 'steps', phrase: 'steps' },
  { kind: 'sleep', phrase: 'sleep coverage' },
  { kind: 'resting_hr', phrase: 'resting heart rate' },
  { kind: 'hrv', phrase: 'HRV' },
  { kind: 'active_energy', phrase: 'active energy' },
]

/** Format a validated relative starter period using the shared date format. */
export function formatStarterRelativePeriod(period: StarterRelativePeriod): string {
  const range = formatDateRange(period.start, period.end)
  return period.unit === 'month'
    ? `This month · ${compactPeriodLabel(range)}`
    : `This year · ${range}`
}

function resolveMetricWindowInternal(
  coverageStart?: string | null,
  coverageEnd?: string | null,
  datasetEnd: string | null = coverageEnd ?? null,
): ResolvedMetricWindow {
  if (
    !isValidDateOnly(coverageStart) ||
    !isValidDateOnly(coverageEnd) ||
    coverageStart > coverageEnd
  ) {
    return { granularity: 'daily', scope: 'this month' }
  }

  const days =
    Math.round(
      (Date.parse(`${coverageEnd}T00:00:00Z`) - Date.parse(`${coverageStart}T00:00:00Z`)) /
        MS_PER_DAY,
    ) + 1
  const granularity =
    days <= DAILY_MAX_DAYS ? 'daily' : days <= WEEKLY_MAX_DAYS ? 'weekly' : 'monthly'

  // The planner resolves "this" against the *whole* import, even for sparse metrics.
  const current = coverageEnd === datasetEnd
  if (coverageStart.slice(0, 7) === coverageEnd.slice(0, 7)) {
    const monthName = PLANNER_MONTHS[Number(coverageStart.slice(5, 7)) - 1]
    if (monthName && coverageStart === coverageEnd) {
      return {
        granularity,
        scope: `on ${Number(coverageStart.slice(8))} ${monthName} ${coverageStart.slice(0, 4)}`,
      }
    }
    if (current && coverageStart.endsWith('-01')) {
      return {
        granularity,
        scope: 'this month',
        relativePeriod: { unit: 'month', start: coverageStart, end: coverageEnd },
      }
    }
    if (monthName) {
      return {
        granularity,
        scope: `from ${Number(coverageStart.slice(8))}–${Number(coverageEnd.slice(8))} ${monthName} ${coverageStart.slice(0, 4)}`,
      }
    }
  }

  if (
    current &&
    coverageStart.slice(0, 4) === coverageEnd.slice(0, 4) &&
    coverageStart.endsWith('-01-01')
  ) {
    return {
      granularity,
      scope: 'this year',
      relativePeriod: { unit: 'year', start: coverageStart, end: coverageEnd },
    }
  }

  return { granularity, scope: `from ${formatPlannerDateRange(coverageStart, coverageEnd)}` }
}

/** Derive a planner-supported granularity and date scope from validated dataset bounds. */
export function resolveMetricWindow(
  coverageStart?: string | null,
  coverageEnd?: string | null,
  datasetEnd: string | null = coverageEnd ?? null,
): { granularity: 'daily' | 'weekly' | 'monthly'; scope: string } {
  const { granularity, scope } = resolveMetricWindowInternal(coverageStart, coverageEnd, datasetEnd)
  return { granularity, scope }
}

/** Build deterministic, planner-supported starter questions for imported sources. */
export function buildStarterPrompts({
  metricStates = {},
  metricCoverage,
  workoutCount = 0,
  coverageStart,
  coverageEnd,
}: StarterPromptInputs): StarterPrompt[] {
  const prompts: StarterPrompt[] = []

  if (Number.isFinite(workoutCount) && workoutCount > 0) {
    prompts.push({ kind: 'workouts', question: 'Show my last workout' })
  }

  for (const { kind, phrase } of METRIC_ORDER) {
    if (metricStates[kind] !== 'available') continue
    const span = metricCoverage?.[kind]
    // Only older servers omit the entire map. A missing entry in a current
    // response means there are no usable trend buckets for that metric.
    if (
      metricCoverage !== undefined &&
      (!span ||
        !isValidDateOnly(span.start) ||
        !isValidDateOnly(span.end) ||
        span.start > span.end ||
        (isValidDateOnly(coverageStart) && span.start < coverageStart) ||
        (isValidDateOnly(coverageEnd) && span.end > coverageEnd))
    ) {
      continue
    }
    const { granularity, scope, relativePeriod } = resolveMetricWindowInternal(
      span?.start ?? coverageStart,
      span?.end ?? coverageEnd,
      coverageEnd ?? null,
    )
    prompts.push({
      kind,
      question: `Show my ${granularity} ${phrase} ${scope}`,
      ...(relativePeriod ? { relativePeriod } : {}),
    })
  }

  return prompts
}
