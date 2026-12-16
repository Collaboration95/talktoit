const METRICS = new Set(['steps', 'resting_hr', 'hrv'])
const STATES = new Set(['available', 'unavailable', 'out_of_range', 'malformed', 'unsupported'])

export function isEligibleMetricState(metric: string, state: unknown): boolean {
  return METRICS.has(metric) && typeof state === 'string' && STATES.has(state)
}
