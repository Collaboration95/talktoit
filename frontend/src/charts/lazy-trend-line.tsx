import { memo } from 'react'
import { DeferredChart } from '@/components/deferred-chart'
import { formatChartBucketFullDate, isWeekBucket } from '@/lib/format'
import { ReadoutValue } from '@/charts/readout-value'
import { formatReadout, isMeasuredValue, readoutOptionsForMetric } from '@/charts/trend-readout'
import type { TrendLineProps } from '@/charts/trend-line'

const loadTrendLine = () =>
  import('@/charts/trend-line').then(({ TrendLine }) => ({ default: TrendLine }))

/** Keeps chart code outside the chat entry and retains measured values on failure. */
export const LazyTrendLine = memo(function LazyTrendLine(props: TrendLineProps) {
  return (
    <DeferredChart load={loadTrendLine} chartProps={props} fallback={<TrendTable {...props} />} />
  )
})

// Constructing all rows here, instead of inline in the fallback prop, keeps
// even a multi-year series off the normal chart-rendering path.
function TrendTable({
  series,
  title,
  metricLabel,
  metricUnit,
  dashboardMetric,
  presentation,
}: TrendLineProps) {
  const readoutOptions = readoutOptionsForMetric(dashboardMetric)
  const caption = presentation?.periodLabel ? `${title} (${presentation.periodLabel})` : title
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-left text-sm">
        <caption className="mb-2 text-left font-medium">{caption}</caption>
        <thead>
          <tr>
            <th scope="col">Period</th>
            <th scope="col">{metricLabel}</th>
          </tr>
        </thead>
        <tbody>
          {series.map((point, index) => {
            const customDate = presentation?.formatDateLabel?.(index)
            const fullDate = customDate == null ? formatChartBucketFullDate(point.bucket) : ''
            const periodLabel =
              customDate ??
              (dashboardMetric === 'heart' && isWeekBucket(point.bucket)
                ? `Week beginning ${fullDate}`
                : fullDate)
            const detail = isMeasuredValue(point.value)
              ? (presentation?.formatDetail?.(index) ?? null)
              : null
            const valueText = presentation?.formatValue
              ? presentation.formatValue(point.value, '—', index)
              : formatReadout(point.value, metricUnit, metricLabel, '—', readoutOptions)
            return (
              <tr key={point.bucket}>
                <th scope="row" className="pr-4 font-normal">
                  {periodLabel}
                </th>
                <td>
                  <ReadoutValue value={valueText} />
                  {detail ? (
                    <div className="text-xs font-normal text-slate-600">{detail}</div>
                  ) : null}
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}
