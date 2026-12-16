import { useId, useState } from 'react'
import { ReadoutValue } from '@/charts/readout-value'
import { WorkoutDetailLink } from '@/components/workout-detail-link'
import * as fmt from '@/lib/format'
import '@/templates/answer-surface.css'
import type { RecentWorkout, RecentWorkoutsData } from '@/types/templates'

const INITIAL_VISIBLE = 5
const LIST_CLS = 'divide-y divide-[#ecebe6] border-t border-[#ecebe6]'
const ROW_COLS =
  'grid-cols-[minmax(0,1fr)_min(35%,4.25rem)] gap-x-2 sm:grid-cols-[minmax(0,1fr)_6rem_6rem] sm:gap-x-4'
const DURATION_CLS = 'text-sm font-semibold leading-5 text-[#171917] sm:self-center'
const DISTANCE_CLS =
  'text-xs leading-4 text-[#5c615d] sm:self-center sm:text-sm sm:font-semibold sm:leading-5 sm:text-[#171917]'
type Props = { data: RecentWorkoutsData; narrative?: string }

function metricCell(label: string, value: string | null, className: string) {
  return (
    <div className={`min-w-0 text-right tabular-nums ${className}`}>
      <span className="sr-only">{label} </span>
      {value === null ? (
        <span className="font-normal text-[#5c615d]">
          <span aria-hidden="true">—</span>
          <span className="sr-only">Not recorded</span>
        </span>
      ) : (
        <span>
          <ReadoutValue value={value} />
        </span>
      )}
    </div>
  )
}

function renderRow(workout: RecentWorkout, position: number, total: number) {
  const activity = fmt.formatActivityType(workout.activity_type)
  const timestamp = fmt.formatDateTime(workout.date)
  const hr = fmt.formatMetricValue(workout.avg_heart_rate, 'bpm')
  const details = [hr && `Avg HR ${hr}`, fmt.formatMetricValue(workout.energy_burned_kj, 'kJ')]
    .filter(Boolean)
    .join(' · ')
  const label = `${activity}, ${timestamp}, workout ${position} of ${total}. Open workout details`
  const supporting = (
    <>
      <time dateTime={workout.date}>{timestamp}</time>
      {details && <span className="hidden sm:inline"> · {details}</span>}
    </>
  )

  return (
    <li key={workout.workout_id} className={`grid ${ROW_COLS} items-center py-0.5 sm:py-2`}>
      <div className="min-w-0">
        <WorkoutDetailLink
          reference={workout}
          label={activity}
          accessibleLabel={label}
          supporting={supporting}
          variant="list"
        />
      </div>
      <div className="min-w-0 sm:contents">
        {metricCell('Duration', fmt.formatDurationMinutes(workout.duration_minutes), DURATION_CLS)}
        {metricCell('Distance', fmt.formatDistanceKm(workout.distance_meters), DISTANCE_CLS)}
      </div>
    </li>
  )
}

/** Renders a compact chronological journal of recent workouts for chat answers. */
export function RecentWorkouts({ data, narrative }: Props) {
  const titleId = useId()
  const extraListId = useId()
  const [expanded, setExpanded] = useState(false)

  const { workouts } = data
  const total = workouts.length
  const initial = workouts.slice(0, INITIAL_VISIBLE)
  const extra = workouts.slice(INITIAL_VISIBLE)
  const hasOverflow = extra.length > 0
  const range =
    data.start_date && data.end_date && fmt.formatDateRange(data.start_date, data.end_date)
  const scope = range && !narrative?.includes(range) ? fmt.compactPeriodLabel(range) : null
  const showOrder = total > 1 && !/\bnewest[\s-]+first\b/i.test(narrative ?? '')
  const meta = [scope, showOrder && 'Newest first'].filter(Boolean).join(' · ')
  const hasMissing = (expanded ? workouts : initial).some(
    (w) => w.duration_minutes === null || w.distance_meters === null,
  )

  return (
    <section aria-labelledby={titleId} className="tti-answer-card">
      <h2 id={titleId} className="tti-answer-title">
        {data.title}
      </h2>
      {narrative && <p className="tti-answer-body mt-1">{narrative}</p>}
      {meta && <p className="mt-1 text-xs leading-4 text-[#5c615d]">{meta}</p>}

      <div
        aria-hidden="true"
        className={`mt-3 hidden ${ROW_COLS} border-b border-[#ecebe6] pb-2 text-xs font-medium text-[#5c615d] sm:grid`}
      >
        <span>Workout</span>
        <span className="text-right">Duration</span>
        <span className="text-right">Distance</span>
      </div>

      <ol aria-labelledby={titleId} className={`mt-2 ${LIST_CLS} sm:mt-0 sm:border-t-0`}>
        {initial.map((w, i) => renderRow(w, i + 1, total))}
      </ol>

      {hasOverflow && (
        <>
          <div className="flex items-center justify-between gap-2 border-t border-[#ecebe6]">
            <p
              aria-live="polite"
              aria-atomic="true"
              className="text-xs font-medium tabular-nums text-[#5c615d]"
            >
              {fmt.formatNumber(expanded ? total : initial.length)} of {fmt.formatNumber(total)}{' '}
              workouts
            </p>
            <button
              type="button"
              aria-expanded={expanded}
              aria-controls={extraListId}
              onClick={() => setExpanded((open) => !open)}
              className="inline-flex min-h-11 items-center gap-1 rounded-md px-1 text-[0.8125rem] font-medium text-[#0f5c52] hover:text-[#0b463e] hover:underline hover:underline-offset-4 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0f5c52]"
            >
              <span>{expanded ? 'Show fewer' : `Show all ${fmt.formatNumber(total)}`}</span>
              <svg
                aria-hidden="true"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.6"
                className={`size-3.5 shrink-0 transition-transform ${expanded ? 'rotate-180' : ''}`}
              >
                <path d="m4 6 4 4 4-4" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
          </div>
          <ol
            id={extraListId}
            start={INITIAL_VISIBLE + 1}
            aria-label="Additional workouts"
            hidden={!expanded}
            className={LIST_CLS}
          >
            {expanded && extra.map((w, i) => renderRow(w, INITIAL_VISIBLE + i + 1, total))}
          </ol>
        </>
      )}

      {(data.has_more || hasMissing) && (
        <p
          className={`flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs leading-[1.125rem] text-[#5c615d] ${
            hasOverflow && !expanded ? 'mt-0.5' : 'border-t border-[#ecebe6] pt-2.5'
          }`}
        >
          {data.has_more && <span>Older matches exist.</span>}
          {hasMissing && <span>— Not recorded</span>}
        </p>
      )}
    </section>
  )
}
