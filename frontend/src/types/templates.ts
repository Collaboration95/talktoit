export const STEP_TOTAL_FOLLOWUP_SUGGESTIONS = ['By day', 'By week', 'By month'] as const

export const FOLLOWUP_SUGGESTIONS = [
  'Compare to previous period',
  ...STEP_TOTAL_FOLLOWUP_SUGGESTIONS,
  'Only runs',
  'Only rides',
  'Only strength workouts',
] as const
export type FollowupSuggestion = (typeof FOLLOWUP_SUGGESTIONS)[number]

export const RECOGNIZED_TEMPLATES: ReadonlySet<string> = new Set([
  'workout_card',
  'recent_workouts',
  'ranked_list',
  'trend_chart',
  'period_summary',
  'comparison',
  'step_total',
  'metric_average',
  'fallback',
])
export const TURN_ID_PATTERN = /^tr_[A-Za-z0-9_-]{1,125}$/
export const DATASET_ID_PATTERN = /^ds_[A-Za-z0-9_-]{1,125}$/

// Envelope
export interface ChatEnvelope {
  template_id: string
  data: unknown
  narrative: string
  metadata?: {
    api_version: 'v1'
    provenance:
      | 'unknown'
      | 'deterministic_local'
      | 'remote_planned'
      | 'fallback'
      | 'cached'
      | 'semantic_cached'
    dataset_version_id?: string | null
    coverage_start?: string | null
    coverage_end?: string | null
    generated_at?: string | null
    turn_id?: string | null
    resolved_parent_turn_id?: string | null
    followup_suggestions?: FollowupSuggestion[]
  }
}

// workout_card (SPEC §2.1)
export interface GpsRoute {
  type: 'LineString'
  coordinates: [number, number][]
}

export interface WorkoutReference {
  workout_id?: number | null
  workout_fingerprint?: string | null
}

export interface WorkoutCardData extends WorkoutReference {
  activity_type: string
  date: string // ISO-8601 with timezone
  duration_minutes: number | null
  avg_heart_rate: number | null
  max_heart_rate: number | null
  distance_meters: number | null
  distance_unit: 'km' | 'm'
  energy_burned_kj: number | null
  elevation_ascent_meters: number | null
  gps_route?: GpsRoute | null // optional: may be absent entirely (SPEC §2.1)
  min_duration_minutes?: number | null
}

// recent_workouts (additive v1)
export interface RecentWorkout {
  workout_id: number
  workout_fingerprint: string
  activity_type: string
  date: string // ISO-8601 datetime with +08:00 offset
  duration_minutes: number | null
  distance_meters: number | null
  energy_burned_kj: number | null
  avg_heart_rate: number | null
}

export interface RecentWorkoutsData {
  title: string
  limit: number
  has_more: boolean
  start_date: string | null
  end_date: string | null
  workouts: RecentWorkout[]
}

// ranked_list (SPEC §2.2)
export interface RankedListRow extends WorkoutReference {
  rank: number
  label: string
  value: number
  unit: string
  secondary_value?: number | null
  secondary_unit?: string | null
}

export interface RankedListData {
  title: string
  period_start?: string | null
  period_end?: string | null
  rows: RankedListRow[]
}

// trend_chart (SPEC §2.3)
export interface TrendPoint {
  bucket: string
  value: number | null
  record_start_days?: number | null
}

export interface TrendChartData {
  title: string
  metric_label: string
  metric_unit: string
  granularity: 'day' | 'week' | 'month'
  series: TrendPoint[]
  start_date?: string | null
  end_date?: string | null
}

// period_summary (SPEC §2.4)
export interface PeriodMetric {
  label: string
  value: number | null
  unit: string
  measured_sessions?: number
}

export interface PeriodSummaryData {
  title: string
  period_start: string
  period_end: string
  metrics: PeriodMetric[]
}

// comparison (SPEC §2.5)
export interface ComparisonMetric {
  label: string
  this_value: number | null
  last_value: number | null
  delta: number | null
  unit: string
  direction: 'up' | 'down' | 'flat'
  this_observed_days?: number | null
  this_requested_days?: number | null
  last_observed_days?: number | null
  last_requested_days?: number | null
  value_basis?: 'observed_day_mean' | 'observation_mean' | null
  direction_tone?: 'neutral' | null
  this_measured_sessions?: number
  last_measured_sessions?: number
}

export interface ComparisonData {
  title: string
  this_period_label: string
  last_period_label: string
  metrics: ComparisonMetric[]
}

// step_total (additive v1)
export interface StepTotalData {
  title: 'Step total'
  start_date: string
  end_date: string
  total_steps: number
  observed_days: number
  requested_days: number
}

// metric_average (additive v1)
interface MetricAverageBase {
  start_date: string
  end_date: string
  mean: number
  observed_days: number
  requested_days: number
}

export interface MetricAverageStepsData extends MetricAverageBase {
  metric_id: 'steps'
  value_basis: 'observed_day_mean'
  total_steps: number
  zero_days: number
}

export interface MetricAverageReadingData extends MetricAverageBase {
  metric_id: 'resting_hr' | 'hrv'
  value_basis: 'observation_mean'
  measurement_count: number
}

export type MetricAverageData = MetricAverageStepsData | MetricAverageReadingData

export interface MetricAverageEnvelope extends ChatEnvelope {
  template_id: 'metric_average'
  data: MetricAverageData
  metadata: Omit<NonNullable<ChatEnvelope['metadata']>, 'provenance'> & {
    provenance: 'deterministic_local' | 'cached' | 'semantic_cached'
  }
}

// fallback (SPEC §2.6)
export interface FallbackTableRow {
  key: string
  value: string
}

export interface FallbackData {
  question: string
  table: FallbackTableRow[] | null
  text: string | null
  message?: string
  reason?:
    | 'unsupported'
    | 'no_matching_data'
    | 'clarification_needed'
    | 'provider_unavailable'
    | 'unavailable'
}
