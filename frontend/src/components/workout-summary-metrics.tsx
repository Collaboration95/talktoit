import type {
  MetricSummaryValue,
  WorkoutJournalSummary,
} from '@/components/dashboard-activity-summary'
import { formatNumber } from '@/lib/format'

function SummaryMetricCell({
  label,
  metric,
}: {
  label: string
  metric: MetricSummaryValue | null
}) {
  return (
    <div className="min-w-0">
      <dt className="text-xs font-medium leading-4 text-slate-600 [overflow-wrap:anywhere]">
        {label}
      </dt>
      <dd className="mt-0.5 flex min-h-6 items-baseline tabular-nums text-slate-900 sm:mt-1 sm:min-h-7">
        {metric ? (
          <span className="inline-flex max-w-full flex-wrap items-baseline gap-x-1 font-semibold">
            <span className="min-w-0 text-xl leading-none tracking-tight [overflow-wrap:anywhere] [@container_(min-width:34rem)]:text-[1.625rem]">
              {metric.number}
            </span>
            {metric.unit ? (
              <>
                {' '}
                <span className="text-xs font-medium text-slate-600">{metric.unit}</span>
              </>
            ) : null}
          </span>
        ) : (
          <>
            <span
              aria-hidden="true"
              className="text-xl font-medium leading-none text-slate-500 [@container_(min-width:34rem)]:text-[1.625rem]"
            >
              —
            </span>
            <span className="sr-only">Unavailable</span>
          </>
        )}
      </dd>
      {metric?.partial ? (
        <p className="mt-0.5 min-h-4 text-xs leading-4 text-slate-600 [overflow-wrap:anywhere] sm:mt-1">
          {metric.measuredCount} of {metric.totalCount} logged
        </p>
      ) : (
        <p
          aria-hidden="true"
          className="mt-0.5 hidden min-h-4 text-xs leading-4 sm:mt-1 [@container_(min-width:14rem)]:block"
        >
          {'\u00A0'}
        </p>
      )}
    </div>
  )
}

export function WorkoutSummaryMetrics({
  summary,
}: {
  summary: Omit<WorkoutJournalSummary, 'isLoadedPartial'>
}) {
  const sessionMetric: MetricSummaryValue | null =
    summary.sessions !== null
      ? {
          number: formatNumber(summary.sessions),
          unit: null,
          measuredCount: summary.sessions,
          totalCount: summary.sessions,
          partial: false,
        }
      : null

  return (
    <div className="w-full min-w-0 [container-type:inline-size]">
      <dl className="grid grid-cols-1 gap-x-3 gap-y-2 [@container_(min-width:14rem)]:grid-cols-2 [@container_(min-width:24rem)]:gap-x-4 [@container_(min-width:24rem)]:gap-y-3 [@container_(min-width:30rem)]:grid-cols-4 [@container_(min-width:34rem)]:gap-x-6">
        <SummaryMetricCell label="Sessions" metric={sessionMetric} />
        <SummaryMetricCell label="Duration" metric={summary.duration} />
        <SummaryMetricCell label="Distance" metric={summary.distance} />
        <SummaryMetricCell label="Active Energy" metric={summary.energy} />
      </dl>
    </div>
  )
}
