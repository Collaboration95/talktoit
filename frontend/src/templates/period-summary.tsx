import { ReadoutValue } from '@/charts/readout-value'
import type { PeriodSummaryData } from '@/types/templates'
import { formatDateRange, isFullCalendarMonth } from '@/lib/format'
import '@/templates/answer-surface.css'
import {
  describePeriodMetricCoverage,
  formatPeriodMetricValue,
  periodTotalSessions,
} from '@/lib/workout-coverage'

interface PeriodSummaryProps {
  data: PeriodSummaryData
  narrative?: string
}

const BARE_MONTH_YEAR_TITLE =
  /^(?:January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\s+\d{4}$/i

function formatPeriodHeading(
  rawTitle: string,
  startDate: string,
  endDate: string,
  range: string,
): string {
  if (BARE_MONTH_YEAR_TITLE.test(rawTitle) && !isFullCalendarMonth(startDate, endDate)) {
    return range
  }
  return rawTitle
}

function stripPeriodPrefix(narrative: string | undefined, range: string, heading: string): string {
  const text = narrative?.trim() ?? ''
  if (!text) return ''
  const activity = heading.endsWith(' summary') ? heading.slice(0, -' summary'.length).trim() : ''
  const prefixes = activity ? [`${range} · ${activity} · `, `${range} · `] : [`${range} · `]
  for (const prefix of prefixes) {
    if (text.startsWith(prefix)) return text.slice(prefix.length)
  }
  return text
}

/** Renders aggregate metrics for a training period. */
export function PeriodSummary({ data, narrative }: PeriodSummaryProps) {
  const range = formatDateRange(data.period_start, data.period_end)
  const heading = formatPeriodHeading(data.title.trim(), data.period_start, data.period_end, range)
  // The standalone summary carries a date (and activity when filtered) for copied answers and CLI output.
  const summary = stripPeriodPrefix(narrative, range, heading)
  const totalSessions = periodTotalSessions(data.metrics)
  const missing = data.metrics.some((metric) => metric.value === null)
  return (
    <div className="tti-answer-card [container-type:inline-size]">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2 className="tti-answer-title text-balance">{heading}</h2>
        {range !== heading ? <p className="tti-answer-meta text-balance">{range}</p> : null}
      </div>
      {summary ? <p className="tti-answer-body mt-1.5">{summary}</p> : null}
      {data.metrics.length === 0 ? (
        <p className="mt-3 text-[0.9375rem] text-[#5c615d]">No data available for this period.</p>
      ) : (
        <dl className="mt-3.5 grid grid-cols-1 gap-x-4 [@container_(min-width:15rem)]:grid-cols-2 [@container_(min-width:28rem)]:grid-cols-4">
          {data.metrics.map((metric) => {
            const { label, note } = describePeriodMetricCoverage(metric, totalSessions)
            const formatted = formatPeriodMetricValue(metric.value, metric.unit) ?? '—'
            return (
              <div key={metric.label} className="min-w-0 border-t border-[#ecebe6] py-2.5">
                <dt className="text-xs font-medium leading-4 text-[#5c615d]">{label}</dt>
                <dd className="mt-1 min-w-0">
                  <span className="block text-[1.125rem] font-semibold leading-6 tracking-[-0.015em] tabular-nums text-[#171917]">
                    <ReadoutValue value={formatted} />
                  </span>
                  {note ? (
                    <span className="mt-0.5 block text-xs font-normal leading-4 text-[#5c615d]">
                      {note}
                    </span>
                  ) : null}
                </dd>
              </div>
            )
          })}
        </dl>
      )}
      {missing ? <p className="tti-answer-caveat">A dash means a measurement is missing.</p> : null}
    </div>
  )
}
