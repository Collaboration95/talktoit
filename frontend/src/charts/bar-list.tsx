import { WorkoutDetailLink } from '@/components/workout-detail-link'
import { formatDateOnly, formatMetricValue, isValidDateOnly } from '@/lib/format'
import type { RankedListRow } from '@/types/templates'

/** Only a terminal calendar date belongs to the workout label convention. */
function displayLabel(label: string) {
  const separator = ' — '
  const split = label.lastIndexOf(separator)
  const day = label.slice(split + separator.length)
  return split > 0 && isValidDateOnly(day)
    ? `${label.slice(0, split)} on ${formatDateOnly(day)}`
    : label
}

export function BarListChart({ rows }: { rows: RankedListRow[] }) {
  const maximum = rows.reduce((largest, row) => Math.max(largest, row.value), 0)
  // Never compare unlike units or imply that a negative reading is a positive length.
  const comparable = rows.every((row) => row.unit === rows[0]?.unit && row.value >= 0)
  return (
    <ol className="mt-4 space-y-4">
      {rows.map((row, index) => {
        const secondary =
          row.secondary_unit && row.secondary_value != null
            ? formatMetricValue(row.secondary_value, row.secondary_unit)
            : null
        return (
          <li key={`${row.rank}-${row.workout_id ?? row.label}-${index}`} className="space-y-1.5">
            <div className="flex flex-col items-start gap-1 [@container_(min-width:15rem)]:flex-row [@container_(min-width:15rem)]:items-center [@container_(min-width:15rem)]:justify-between [@container_(min-width:15rem)]:gap-2">
              <div className="flex w-full min-w-0 items-center gap-2 text-sm font-medium text-slate-900 [@container_(min-width:15rem)]:w-auto">
                <span className="shrink-0 text-xs text-slate-600 tabular-nums">#{row.rank}</span>
                <WorkoutDetailLink
                  reference={row}
                  label={displayLabel(row.label)}
                  rank={row.rank}
                />
              </div>
              <div className="shrink-0 text-left tabular-nums [@container_(min-width:15rem)]:max-w-[50%] [@container_(min-width:15rem)]:text-right">
                <p className="font-semibold text-slate-900">
                  {formatMetricValue(row.value, row.unit)}
                </p>
                {secondary ? <p className="text-xs text-slate-600">{secondary}</p> : null}
              </div>
            </div>
            {comparable ? (
              <div className="h-1.5 overflow-hidden rounded-full bg-slate-100">
                <div
                  className="h-full rounded-full bg-teal-700"
                  style={{ width: `${maximum > 0 ? (row.value / maximum) * 100 : 0}%` }}
                  aria-hidden="true"
                />
              </div>
            ) : null}
          </li>
        )
      })}
    </ol>
  )
}
