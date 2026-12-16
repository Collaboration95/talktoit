import { isValidDateOnly } from '@/lib/format'

export interface DashboardQuery {
  tab: 'overview' | 'workouts'
  start?: string
  end?: string
  activityType?: string
  source?: string
  selectedWorkout?: number
  selectedWorkoutFingerprint?: string
  /** The opaque import a workout link was created from; older links have none. */
  selectedWorkoutDataset?: string
}

const DEFAULT_QUERY: DashboardQuery = { tab: 'overview' }

function safeText(value: string | null): value is string {
  return (
    value !== null &&
    value.length > 0 &&
    value.length <= 160 &&
    ![...value].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
  )
}

/** Accept only the server's opaque import id shape; never arbitrary text in a URL. */
export function isDatasetPin(value: unknown): value is string {
  return typeof value === 'string' && /^ds_[A-Za-z0-9_]{1,64}$/.test(value)
}

/** Decode a shareable dashboard URL into a validated, safe scope. */
export function decodeDashboardQuery(search: string): DashboardQuery {
  const params = new URLSearchParams(search)
  const tab = params.get('tab') === 'workouts' ? 'workouts' : DEFAULT_QUERY.tab
  const start = params.get('start')
  const end = params.get('end')
  const selected = Number(params.get('workout'))
  const hasSelection = Number.isSafeInteger(selected) && selected > 0
  const selectedFingerprint = params.get('workout_fp')
  const selectedDataset = params.get('workout_ds')
  const activityType = params.get('activity_type')
  const source = params.get('source')
  return {
    tab,
    ...(isValidDateOnly(start) && isValidDateOnly(end) && start <= end ? { start, end } : {}),
    ...(safeText(activityType) ? { activityType } : {}),
    ...(safeText(source) ? { source } : {}),
    ...(hasSelection ? { selectedWorkout: selected } : {}),
    ...(selectedFingerprint && /^[a-f0-9]{16}$/.test(selectedFingerprint)
      ? { selectedWorkoutFingerprint: selectedFingerprint }
      : {}),
    // An import pin only qualifies a selected workout; alone it would linger in shared URLs.
    ...(hasSelection && isDatasetPin(selectedDataset)
      ? { selectedWorkoutDataset: selectedDataset }
      : {}),
  }
}

/** Encode only validated dashboard state for a stable shareable URL. */
export function encodeDashboardQuery(query: DashboardQuery): string {
  const params = new URLSearchParams({ tab: query.tab })
  if (isValidDateOnly(query.start) && isValidDateOnly(query.end) && query.start <= query.end) {
    params.set('start', query.start)
    params.set('end', query.end)
  }
  if (query.activityType) params.set('activity_type', query.activityType)
  if (query.source) params.set('source', query.source)
  if (query.selectedWorkout) params.set('workout', String(query.selectedWorkout))
  if (query.selectedWorkoutFingerprint) params.set('workout_fp', query.selectedWorkoutFingerprint)
  if (isDatasetPin(query.selectedWorkoutDataset))
    params.set('workout_ds', query.selectedWorkoutDataset)
  return params.toString()
}
