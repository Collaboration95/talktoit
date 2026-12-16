import { memo, useMemo, useState } from 'react'
import type { TrainingVolumeResponse } from '@/api/dashboard'
import { LazyTrendLine as TrendLine } from '@/charts/lazy-trend-line'
import type { TrendPresentation } from '@/charts/trend-line'
import {
  summarizeVolume,
  volumeReading,
  type MetricSummaryValue,
} from '@/components/dashboard-activity-summary'
import { ChevronIcon, FOCUS_RING, NoData, PanelSkeleton } from '@/components/dashboard-panel'
import { WorkoutSummaryMetrics } from '@/components/workout-summary-metrics'
import {
  compactPeriodLabel,
  formatActivityType,
  formatBucketLabel,
  formatCompactDateSpan,
  formatDateRange,
  formatDurationMinutes,
  formatNumber,
  inspectSparseTrendBuckets,
  type ClippedTrendBucket,
} from '@/lib/format'

function MeasurementCell({ label, metric }: { label: string; metric: MetricSummaryValue | null }) {
  return (
    <td className="col-span-6 min-w-0 text-slate-800 tabular-nums [overflow-wrap:anywhere] [@container_(min-width:11rem)]:col-span-3 [@container_(min-width:16rem)]:col-span-2 [@container_(min-width:34rem)]:px-3 [@container_(min-width:34rem)]:py-2.5 [@container_(min-width:34rem)]:text-right [@container_(min-width:34rem)]:align-top">
      <span
        className="block text-xs text-slate-600 [@container_(min-width:34rem)]:hidden"
        aria-hidden="true"
      >
        {label}
      </span>
      {metric ? (
        <>
          <span>{metric.number}</span> <span>{metric.unit}</span>
          {metric.partial ? (
            <span className="block text-xs text-slate-600">
              {metric.measuredCount} of {metric.totalCount} logged
            </span>
          ) : null}
        </>
      ) : (
        <>
          <span aria-hidden="true">—</span>
          <span className="sr-only">Unavailable</span>
        </>
      )}
    </td>
  )
}

function ActivityBreakdown({
  rows,
  open,
  onOpenChange,
}: {
  rows: TrainingVolumeResponse['by_activity']
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  return (
    <details
      open={open}
      onToggle={(event) => onOpenChange(event.currentTarget.open)}
      className="group min-w-0 rounded-xl border border-slate-200 bg-slate-50/50"
    >
      <summary
        className={`flex min-h-11 cursor-pointer list-none items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-sm font-medium text-slate-700 hover:bg-slate-100/70 hover:text-slate-900 focus-visible:relative focus-visible:z-10 sm:px-3 [&::-webkit-details-marker]:hidden ${FOCUS_RING}`}
      >
        <span className="min-w-0 [overflow-wrap:anywhere]">
          Activity breakdown <span className="tabular-nums text-slate-600">({rows.length})</span>
        </span>
        <ChevronIcon />
      </summary>
      <div
        role="region"
        aria-label="Training volume by activity table"
        className="w-full min-w-0 rounded-b-xl border-t border-slate-200 bg-white [container-type:inline-size]"
      >
        <table className="block w-full text-left text-sm [@container_(min-width:34rem)]:table">
          <caption className="sr-only">Training volume by activity</caption>
          <thead className="sr-only border-b border-slate-200 bg-slate-50 text-right text-xs text-slate-600 [@container_(min-width:34rem)]:not-sr-only">
            <tr>
              <th scope="col" className="px-3 py-2 text-left">
                Activity
              </th>
              <th scope="col" className="px-3 py-2">
                Sessions
              </th>
              <th scope="col" className="px-3 py-2">
                Duration
              </th>
              <th scope="col" className="px-3 py-2">
                Distance
              </th>
              <th scope="col" className="px-3 py-2">
                Active energy
              </th>
            </tr>
          </thead>
          <tbody className="block divide-y divide-slate-200 [@container_(min-width:34rem)]:table-row-group">
            {rows.map((row) => {
              const summary = summarizeVolume(row)
              return (
                <tr
                  key={row.activity_type}
                  className="grid grid-cols-6 gap-x-2 gap-y-2 p-2.5 [@container_(min-width:16rem)]:p-3 [@container_(min-width:34rem)]:table-row [@container_(min-width:34rem)]:p-0"
                >
                  <th
                    scope="row"
                    className="col-span-6 min-w-0 font-medium text-slate-900 [overflow-wrap:anywhere] [@container_(min-width:11rem)]:col-span-4 [@container_(min-width:34rem)]:max-w-[14rem] [@container_(min-width:34rem)]:px-3 [@container_(min-width:34rem)]:py-2.5 [@container_(min-width:34rem)]:align-top"
                  >
                    {formatActivityType(row.activity_type)}
                  </th>
                  <td className="col-span-6 min-w-0 text-left text-xs text-slate-600 tabular-nums [@container_(min-width:11rem)]:col-span-2 [@container_(min-width:11rem)]:text-right [@container_(min-width:34rem)]:px-3 [@container_(min-width:34rem)]:py-2.5 [@container_(min-width:34rem)]:align-top [@container_(min-width:34rem)]:text-sm">
                    {formatNumber(row.sessions)}
                    <span className="[@container_(min-width:34rem)]:hidden" aria-hidden="true">
                      {row.sessions === 1 ? ' session' : ' sessions'}
                    </span>
                  </td>
                  <MeasurementCell label="Duration" metric={summary.duration} />
                  <MeasurementCell label="Distance" metric={summary.distance} />
                  <MeasurementCell label="Energy" metric={summary.energy} />
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </details>
  )
}

function buildTrainingVolumePresentation(
  volume: TrainingVolumeResponse,
  range: { start: string; end: string } | null,
  hasFilters: boolean,
  expectedGranularity?: 'week' | 'month',
): TrendPresentation {
  const state = volume.resource?.state
  const n = volume.series.length
  const validSeries =
    (expectedGranularity === undefined || volume.granularity === expectedGranularity) &&
    (state === undefined || state === 'success') &&
    volume.resource?.dataset_version_id !== null &&
    n > 0 &&
    volume.series.every((item) => {
      const m = item.measured?.duration_minutes
      return (
        Number.isSafeInteger(item.sessions) &&
        item.sessions > 0 &&
        (m === undefined || (Number.isSafeInteger(m) && m >= 0 && m <= item.sessions))
      )
    }) &&
    Number.isSafeInteger(volume.totals.sessions) &&
    volume.totals.sessions === volume.series.reduce((sum, item) => sum + item.sessions, 0)

  const window = validSeries
    ? inspectSparseTrendBuckets(
        volume.series.map((item) => item.bucket),
        volume.granularity,
        range,
      )
    : null
  const unit = volume.granularity === 'week' ? 'week' : 'month'
  const units = `${unit}s`
  const workouts = hasFilters ? 'matching workouts' : 'workouts'
  const periodLabel =
    window && n < window.totalPeriods
      ? `${hasFilters ? 'Matching workouts' : 'Workouts'} in ${formatNumber(n)} of ${formatNumber(window.totalPeriods)} ${units}`
      : undefined
  const note = window?.hasInteriorGap
    ? `Selection skips ${units} without ${workouts}.`
    : window && n > 1 && n < window.totalPeriods
      ? `Only ${units} with ${workouts} are shown.`
      : undefined

  const edge = (clipped: ClippedTrendBucket | null) =>
    clipped?.partial
      ? {
          ...clipped,
          label: `${compactPeriodLabel(formatDateRange(clipped.start, clipped.end))} · Partial ${unit}`,
        }
      : null
  const first = window ? edge(window.first) : null
  const last = window && n > 1 ? edge(window.last) : first
  const edgeAt = (index: number) => (index === 0 ? first : index === n - 1 ? last : null)
  const includeYear =
    window?.first && window.last
      ? window.first.start.slice(0, 4) !==
        (window.last.partial ? window.last.end : window.last.start).slice(0, 4)
      : undefined

  return {
    ...(periodLabel ? { periodLabel } : {}),
    ...(note ? { note } : {}),
    ...(includeYear !== undefined ? { includeYear } : {}),
    ...(first || last
      ? {
          formatDateLabel: (index: number) => edgeAt(index)?.label ?? null,
          formatAxisLabel: (index: number, withYear: boolean, compact = false) => {
            const ep = edgeAt(index)
            if (!ep) return null
            return compact
              ? formatBucketLabel(ep.start, { includeYear: withYear })
              : formatCompactDateSpan(ep.start, ep.end, { includeYear: withYear })
          },
        }
      : {}),
    formatValue: (value: number | null, _missing?: string, index?: number) => {
      if (value === null || !Number.isFinite(value)) return 'No duration recorded'
      const formatted =
        formatDurationMinutes(Math.abs(value) < 1e-9 ? 0 : value) ?? 'No duration recorded'
      const item = index !== undefined ? volume.series[index] : undefined
      const measured = item?.measured?.duration_minutes
      return item &&
        measured !== undefined &&
        Number.isSafeInteger(measured) &&
        Number.isSafeInteger(item.sessions) &&
        measured > 0 &&
        measured < item.sessions
        ? `${formatted} · ${formatNumber(measured)} of ${formatNumber(item.sessions)} logged`
        : formatted
    },
  }
}

const DurationChart = memo(function DurationChart({
  volume,
  rangeStart,
  rangeEnd,
  hasFilters,
  granularity,
}: {
  volume: TrainingVolumeResponse
  rangeStart?: string | undefined
  rangeEnd?: string | undefined
  hasFilters: boolean
  granularity?: 'week' | 'month' | undefined
}) {
  const durationSeries = useMemo(
    () =>
      volume.series.map((item) => ({
        bucket: item.bucket,
        value: volumeReading(item, 'duration_minutes'),
      })),
    [volume.series],
  )
  const presentation = useMemo(
    () =>
      buildTrainingVolumePresentation(
        volume,
        rangeStart && rangeEnd ? { start: rangeStart, end: rangeEnd } : null,
        hasFilters,
        granularity,
      ),
    [volume, rangeStart, rangeEnd, hasFilters, granularity],
  )
  return durationSeries.some((point) => point.value !== null) ? (
    <TrendLine
      series={durationSeries}
      metricLabel="Duration"
      metricUnit="minutes"
      title={`Duration per ${volume.granularity}`}
      presentation={presentation}
    />
  ) : (
    <div className="space-y-1">
      {presentation.periodLabel ? (
        <p className="text-xs font-medium text-slate-600">{presentation.periodLabel}</p>
      ) : null}
      <p className="text-sm text-slate-600">No duration recorded for these sessions.</p>
    </div>
  )
})

export function TrainingVolumePanel({
  volume,
  loading,
  failed,
  onRetry,
  rangeStart,
  rangeEnd,
  hasFilters = false,
  granularity,
}: {
  volume: TrainingVolumeResponse | null
  loading: boolean
  failed: boolean
  onRetry: () => void
  rangeStart?: string | undefined
  rangeEnd?: string | undefined
  hasFilters?: boolean | undefined
  granularity?: 'week' | 'month' | undefined
}) {
  const [expanded, setExpanded] = useState(false)
  if (loading) return <PanelSkeleton panel="volume" />
  if (failed)
    return (
      <div className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-3 text-sm text-amber-900 sm:px-4">
        <p role="alert" className="font-medium">
          Could not load training volume.
        </p>
        <button
          type="button"
          className={`mt-2 inline-flex max-w-full items-center rounded-lg border border-amber-300 bg-white px-3 py-1.5 text-sm font-medium text-teal-700 transition-colors [overflow-wrap:anywhere] hover:bg-teal-50 ${FOCUS_RING}`}
          onClick={onRetry}
        >
          Retry training volume
        </button>
      </div>
    )
  if (!volume || volume.series.length === 0) {
    return (
      <NoData
        hint={
          hasFilters
            ? 'No matching workouts in this period.'
            : 'No workouts recorded in this period.'
        }
      />
    )
  }
  return (
    <div className="min-w-0 space-y-3.5">
      <div
        role="group"
        aria-label="Training volume totals"
        className="rounded-xl border border-slate-200 bg-slate-50/70 px-2.5 py-2.5 sm:px-4 sm:py-3 md:px-5"
      >
        <WorkoutSummaryMetrics summary={summarizeVolume(volume.totals)} />
      </div>
      <DurationChart
        volume={volume}
        rangeStart={rangeStart}
        rangeEnd={rangeEnd}
        hasFilters={hasFilters}
        granularity={granularity}
      />
      {volume.by_activity.length > 0 ? (
        <ActivityBreakdown rows={volume.by_activity} open={expanded} onOpenChange={setExpanded} />
      ) : null}
    </div>
  )
}
