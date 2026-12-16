import { useMemo } from 'react'
import type { DashboardScope, WorkoutFilters, WorkoutSummary } from '@/api/dashboard'
import { FOCUS_RING } from '@/components/dashboard-panel'
import { formatActivityType, formatNumber } from '@/lib/format'

interface Props {
  workouts: readonly WorkoutSummary[]
  filters: WorkoutFilters | null
  availableTypes: readonly string[]
  availableSources: readonly string[]
  ready: boolean
  scope: DashboardScope
  onScopeChange: (next: DashboardScope) => void
}

const MAX_TYPE_BUTTONS = 4
// WebKit can ignore min-height on a native select and let long option labels expand ancestor
// scrollWidth past the select's box; use a fixed tap target and contain:layout to bound it.
const SELECT_STYLE = `h-11 min-w-0 max-w-full rounded-lg border border-slate-300 bg-white px-2 text-base text-slate-900 [contain:layout] sm:h-10 sm:text-sm [@container_(min-width:20rem)]:px-3 ${FOCUS_RING}`

export function WorkoutFilterControls({
  workouts,
  filters,
  availableTypes,
  availableSources,
  ready,
  scope,
  onScopeChange,
}: Props) {
  const types = useMemo(
    () =>
      [...new Set([...availableTypes, ...(scope.activityType ? [scope.activityType] : [])])].sort(
        (a, b) => formatActivityType(a).localeCompare(formatActivityType(b)),
      ),
    [availableTypes, scope.activityType],
  )
  const sources = useMemo(
    () => [...new Set([...availableSources, ...(scope.source ? [scope.source] : [])])].sort(),
    [availableSources, scope.source],
  )
  const counts = useMemo(() => {
    if (filters) return new Map(Object.entries(filters.activity_counts))
    const seen = new Map<string, number>()
    for (const row of workouts) {
      seen.set(row.activity_type, (seen.get(row.activity_type) ?? 0) + 1)
    }
    return seen
  }, [filters, workouts])

  const change = (key: 'activityType' | 'source', value: string) => {
    const next = { ...scope }
    if (value) next[key] = value
    else delete next[key]
    onScopeChange(next)
  }
  const options = ['', ...types].map((type) => {
    const count = type
      ? (counts.get(type) ?? (filters?.truncated ? null : 0))
      : (filters?.all_activities ?? workouts.length)
    return {
      type,
      label: type ? formatActivityType(type) : 'All',
      count: ready && count !== null ? formatNumber(count) : null,
      selected: type === (scope.activityType ?? ''),
    }
  })
  const compact = types.length > MAX_TYPE_BUTTONS

  return (
    <div data-workout-filters className="mb-3 min-w-0 space-y-2 [container-type:inline-size]">
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-x-3 gap-y-2.5">
        {compact ? (
          <label className="flex w-full min-w-0 max-w-full flex-wrap items-center gap-x-2 gap-y-1 text-xs font-medium text-slate-600 [@container_(min-width:20rem)]:w-auto">
            <span className="shrink-0">Activity</span>
            <select
              className={`${SELECT_STYLE} flex-1 basis-[12rem] [@container_(min-width:20rem)]:w-48 [@container_(min-width:20rem)]:flex-none`}
              value={scope.activityType ?? ''}
              aria-label="Filter workouts by type"
              onChange={(event) => change('activityType', event.target.value)}
            >
              {options.map(({ type, label, count }) => (
                <option key={type} value={type}>
                  {type ? label : 'All activities'}
                  {count !== null ? ` (${count})` : ''}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <div
            role="group"
            className="flex min-w-0 max-w-full flex-[1_1_16rem] flex-wrap gap-1.5"
            aria-label="Filter workouts by type"
          >
            {options.map(({ type, label, count, selected }) => (
              <button
                key={type}
                type="button"
                aria-pressed={selected}
                onClick={() => change('activityType', selected ? '' : type)}
                className={`min-h-11 min-w-0 max-w-full rounded-2xl border px-2.5 py-1.5 text-left text-xs font-medium transition-colors [overflow-wrap:anywhere] sm:min-h-10 sm:text-sm [@container_(min-width:20rem)]:rounded-full [@container_(min-width:20rem)]:px-3 ${FOCUS_RING} ${
                  selected
                    ? 'border-teal-700 bg-teal-700 text-white hover:bg-teal-800'
                    : 'border-slate-200 bg-white text-slate-700 hover:border-teal-700/50 hover:text-teal-800'
                }`}
              >
                {label}
                {count !== null ? (
                  <>
                    {' '}
                    <span className="tabular-nums">{count}</span>
                  </>
                ) : null}
              </button>
            ))}
          </div>
        )}
        <label className="flex w-full min-w-0 max-w-full flex-wrap items-center gap-x-2 gap-y-1 text-xs font-medium text-slate-600 [@container_(min-width:20rem)]:w-auto">
          <span className="shrink-0">Source</span>
          <select
            value={scope.source ?? ''}
            aria-label="Filter workouts by source"
            onChange={(event) => change('source', event.target.value)}
            className={`${SELECT_STYLE} flex-1 ${
              compact
                ? 'basis-[12rem] [@container_(min-width:20rem)]:w-48'
                : 'basis-[9rem] [@container_(min-width:20rem)]:w-36'
            } [@container_(min-width:20rem)]:flex-none`}
          >
            <option value="">All sources</option>
            {sources.map((source) => (
              <option key={source} value={source}>
                {source}
              </option>
            ))}
          </select>
        </label>
      </div>
      {ready && !filters && (
        <p className="text-xs text-slate-600">Filter counts reflect loaded rows.</p>
      )}
      {ready && filters?.truncated && (
        <p className="text-xs text-slate-600">
          Some filters are hidden. Choose a shorter period to see more.
        </p>
      )}
    </div>
  )
}
