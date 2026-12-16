import type { RankedListData, RankedListRow } from '@/types/templates'
import { BarListChart } from '@/charts/bar-list'
import '@/templates/answer-surface.css'
import {
  compactPeriodLabel,
  formatActivityType,
  formatDateOnly,
  formatMetricValue,
  formatOptionalDateRange,
  isValidDateOnly,
} from '@/lib/format'

interface RankedListProps {
  data: RankedListData
  narrative?: string
}

const LEGACY_TITLE =
  /^Top [1-9]\d* ([A-Za-z]+(?: [A-Za-z]+)*) by (Distance|Duration|Avg Hr|Energy)$/

function formatRankedTitle(rawTitle: string): string {
  const match = LEGACY_TITLE.exec(rawTitle)
  if (!match?.[1] || !match[2]) return rawTitle
  const subject = /^HKWorkoutActivityType[A-Za-z]*$/.test(match[1])
    ? formatActivityType(match[1])
    : match[1]
  const metric = match[2] === 'Avg Hr' ? 'average heart rate' : match[2].toLowerCase()
  if (subject === 'Running') return `Runs by ${metric}`
  if (subject === 'Cycling') return `Rides by ${metric}`
  return `${subject} ranked by ${metric}`
}

function isRedundantSingleRow(summary: string, rows: RankedListRow[]): boolean {
  if (rows.length !== 1) return false
  const row = rows[0]!
  if (row.rank !== 1 || row.unit !== 'min' || !row.workout_id || !row.workout_fingerprint) {
    return false
  }
  const split = row.label.lastIndexOf(' — ')
  const day = split > 0 ? row.label.slice(split + 3) : ''
  const duration = isValidDateOnly(day) ? formatMetricValue(row.value, 'min') : null
  if (!duration) return false
  const activity = row.label.slice(0, split)
  const subject =
    activity === 'Running' ? 'The run' : activity === 'Cycling' ? 'The ride' : activity
  const distance =
    row.secondary_unit === 'km' && row.secondary_value != null
      ? ` and covered ${formatMetricValue(row.secondary_value, 'km')}`
      : ''
  return summary === `${subject} on ${formatDateOnly(day)} lasted ${duration}${distance}.`
}

export function RankedList({ data, narrative }: RankedListProps) {
  const rawTitle = data.title.trim()
  const heading = formatRankedTitle(rawTitle)
  const fullSpan = formatOptionalDateRange(data.period_start, data.period_end)
  const displaySpan = fullSpan ? compactPeriodLabel(fullSpan) : null
  const text = narrative?.trim() ?? ''
  const prefix = fullSpan ? `${rawTitle} · ${fullSpan} · ` : `${rawTitle} · `
  const hasGeneratedPrefix = Boolean(rawTitle && text.startsWith(prefix))
  const trimmed = hasGeneratedPrefix ? text.slice(prefix.length) : text
  const summary = hasGeneratedPrefix && isRedundantSingleRow(trimmed, data.rows) ? '' : trimmed
  return (
    <div className="tti-answer-card [container-type:inline-size]">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2 className="tti-answer-title">{heading}</h2>
        {displaySpan && displaySpan !== heading ? (
          <p className="tti-answer-meta">{displaySpan}</p>
        ) : null}
      </div>
      {summary ? <p className="tti-answer-body mt-1.5">{summary}</p> : null}
      {data.rows.length === 0 ? (
        <p className="mt-2 text-[0.9375rem] text-[#5c615d]">No data available.</p>
      ) : (
        <BarListChart rows={data.rows} />
      )}
    </div>
  )
}
