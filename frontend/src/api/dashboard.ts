import { checkedFetch } from '@/api/checked-fetch'

export type DatasetGeneration = string | null

export interface DashboardResource {
  dataset_version_id?: string | null | undefined
  state?: 'success' | 'empty' | 'unavailable' | 'stale' | 'error' | undefined
}

export type DashboardResourceObserver = (resource: DashboardResource | null | undefined) => void

export interface ActivityRingDay {
  date: string
  energy_kj: number | null
  energy_goal_kj: number | null
  exercise_min: number | null
  exercise_goal_min: number | null
  stand_hours: number | null
  stand_goal_hours: number | null
}

export interface WorkoutSummary {
  id: number
  activity_type: string
  date: string
  duration_minutes: number | null
  avg_heart_rate: number | null
  distance_meters: number | null
  energy_burned_kj: number | null
  source_name: string
  fingerprint: string
  /** Present and true only when a validated opted-in archive GPS route is saved. */
  has_saved_route?: true
}

export interface TrendPoint {
  bucket: string
  value: number | null
}

export interface TrendResponse {
  metric_label: string
  metric_unit: string
  granularity: string
  series: TrendPoint[]
  resource?: DashboardResource | null | undefined
}

interface TrainingVolumeMetrics {
  duration_minutes: number
  distance_meters: number
  energy_kj: number
}

export interface TrainingVolumeTotals extends TrainingVolumeMetrics {
  sessions: number
  /** Count workouts with a reading, including recorded zeros. Absent on older servers. */
  measured?: TrainingVolumeMetrics
}

export interface TrainingVolumeBucket extends TrainingVolumeTotals {
  bucket: string
}

export interface TrainingVolumeActivity extends TrainingVolumeTotals {
  activity_type: string
}

export interface TrainingVolumeResponse {
  granularity: 'week' | 'month'
  totals: TrainingVolumeTotals
  series: TrainingVolumeBucket[]
  by_activity: TrainingVolumeActivity[]
  resource?: DashboardResource | null | undefined
}

export interface SleepStagesResponse {
  total_asleep_hours: number
  stages_hours: Record<string, number>
  stage_data_available: boolean
  message: string
  resource?: DashboardResource | null | undefined
}

export interface CapabilityFlag {
  name: string
  present: boolean
  state: 'available' | 'unavailable' | 'out_of_range' | 'malformed' | 'unsupported'
}

export interface DatasetStatus {
  readiness: 'ready' | 'no_active_import'
  dataset: {
    id?: string | null | undefined
    coverage_start: string | null
    coverage_end: string | null
  } | null
}

export interface DashboardDateScope {
  start?: string
  end?: string
}

export interface DashboardScope extends DashboardDateScope {
  activityType?: string
  source?: string
}

/** A first-page snapshot covering the full date window, before pagination. */
export interface WorkoutFilters {
  activity_counts: Record<string, number>
  sources: string[]
  total: number
  all_activities: number
  truncated: boolean
}

export interface WorkoutsPage {
  workouts: WorkoutSummary[]
  next_cursor: string | null
  filters?: WorkoutFilters | null
  resource?: DashboardResource | null | undefined
}

// R1-01: Workout detail types
export interface GpsRoute {
  type: 'LineString'
  coordinates: [number, number][]
}

export interface KeyValuePair {
  key: string
  value: string
}

export interface WorkoutDetail {
  id: number
  activity_type: string
  date: string
  duration_minutes: number | null
  avg_heart_rate: number | null
  max_heart_rate: number | null
  distance_meters: number | null
  distance_unit: 'km' | 'm'
  energy_burned_kj: number | null
  elevation_ascent_meters: number | null
  source_name: string
  gps_route: GpsRoute | null
  route_elevations_m?: number[] | null
  route_elapsed_s?: number[] | null
  /** Strictly increasing indices in [1, n-1] starting each subsequent recorded GPS part. */
  route_segment_starts?: number[]
  /** Cumulative source GPX metres at displayed points (0.1 m precision); emitted only when sampled. */
  route_track_distance_m?: number[]
  route?: { state: 'available' | 'missing' | 'invalid' | 'excluded'; message: string }
  metadata: KeyValuePair[]
  route_summary?: {
    point_count: number
    distance_meters: number
    start: [number, number]
    end: [number, number]
    bounds: {
      min_longitude: number
      min_latitude: number
      max_longitude: number
      max_latitude: number
    }
  } | null
  resource?: DashboardResource | null | undefined
}

function parseDatasetGeneration(value: unknown): DatasetGeneration | undefined {
  if (value === null) return null
  if (typeof value === 'string' && value.length > 0) return value
  return undefined
}

export function getResourceDatasetGeneration(
  resource?: DashboardResource | null,
): DatasetGeneration | undefined {
  return parseDatasetGeneration(resource?.dataset_version_id)
}

/** Read a known dataset generation (`string` id or `null` for no active import); `undefined` means absent metadata. */
export function getResponseDatasetGeneration(value: unknown): DatasetGeneration | undefined {
  if (!value || typeof value !== 'object' || !('resource' in value)) return undefined
  return getResourceDatasetGeneration((value as { resource?: DashboardResource | null }).resource)
}

export function getStatusDatasetGeneration(status: DatasetStatus): DatasetGeneration | undefined {
  if (status.dataset === null || status.readiness === 'no_active_import') return null
  return parseDatasetGeneration(status.dataset.id)
}

function buildUrl(path: string, params: URLSearchParams): string {
  const query = params.toString()
  return query ? `${path}?${query}` : path
}

function dateParams(scope: DashboardDateScope = {}): URLSearchParams {
  const params = new URLSearchParams()
  if (scope.start) params.set('start', scope.start)
  if (scope.end) params.set('end', scope.end)
  return params
}

function scopeParams(scope: DashboardScope = {}): URLSearchParams {
  const params = dateParams(scope)
  if (scope.activityType) params.set('activity_type', scope.activityType)
  if (scope.source) params.set('source', scope.source)
  return params
}

async function fetchJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  const response = await checkedFetch(url, signal ? { signal } : undefined)
  return response.json() as Promise<T>
}

export async function fetchSummary(
  scope?: DashboardDateScope,
  signal?: AbortSignal,
  onResource?: DashboardResourceObserver,
): Promise<ActivityRingDay[]> {
  const data = await fetchJson<{
    days: ActivityRingDay[]
    resource?: DashboardResource | null
  }>(buildUrl('/api/dashboard/summary', dateParams(scope)), signal)
  onResource?.(data.resource)
  return data.days
}

export async function fetchWorkouts(
  scope?: DashboardScope,
  cursor?: string,
  signal?: AbortSignal,
): Promise<WorkoutsPage> {
  const params = scopeParams(scope)
  if (cursor) params.set('cursor', cursor)
  return fetchJson<WorkoutsPage>(buildUrl('/api/dashboard/workouts', params), signal)
}

export async function fetchTrend(
  endpoint: 'steps' | 'heart' | 'sleep',
  granularity = 'day',
  scope?: DashboardDateScope,
  signal?: AbortSignal,
): Promise<TrendResponse> {
  const params = dateParams(scope)
  params.set('granularity', granularity)
  return fetchJson<TrendResponse>(buildUrl(`/api/dashboard/${endpoint}`, params), signal)
}

export async function fetchTrainingVolume(
  scope?: DashboardScope,
  granularity: 'week' | 'month' = 'week',
  signal?: AbortSignal,
): Promise<TrainingVolumeResponse> {
  const params = scopeParams(scope)
  params.set('granularity', granularity)
  return fetchJson<TrainingVolumeResponse>(buildUrl('/api/dashboard/volume', params), signal)
}

export async function fetchSleepStages(
  scope?: DashboardDateScope,
  signal?: AbortSignal,
): Promise<SleepStagesResponse> {
  return fetchJson<SleepStagesResponse>(
    buildUrl('/api/dashboard/sleep/stages', dateParams(scope)),
    signal,
  )
}

export async function fetchCapabilities(
  scope?: DashboardDateScope,
  signal?: AbortSignal,
  onResource?: DashboardResourceObserver,
): Promise<CapabilityFlag[]> {
  const data = await fetchJson<{
    capabilities: CapabilityFlag[]
    resource?: DashboardResource | null
  }>(buildUrl('/api/dashboard/capabilities', dateParams(scope)), signal)
  onResource?.(data.resource)
  return data.capabilities
}

export async function fetchDatasetStatus(signal?: AbortSignal): Promise<DatasetStatus> {
  return fetchJson<DatasetStatus>('/api/status', signal)
}

/**
 * Fetch full detail for a single workout (R1-01). A `dataset` pin makes the server
 * refuse the request, before reading any route, unless that import is still active.
 */
export async function fetchWorkoutDetail(
  id: number,
  fingerprint?: string,
  signal?: AbortSignal,
  dataset?: string,
): Promise<WorkoutDetail> {
  const params = new URLSearchParams()
  if (fingerprint) params.set('fingerprint', fingerprint)
  if (dataset) params.set('dataset', dataset)
  return fetchJson<WorkoutDetail>(buildUrl(`/api/dashboard/workouts/${id}`, params), signal)
}
