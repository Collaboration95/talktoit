import { ReadoutValue } from '@/charts/readout-value'
import { WorkoutDetailLink } from '@/components/workout-detail-link'
import '@/templates/answer-surface.css'
import type { WorkoutCardData } from '@/types/templates'
import {
  formatAnswerDistanceKm,
  formatDateTime,
  formatDurationMinutes,
  formatExactDurationMinutes,
  formatMetricValue,
} from '@/lib/format'

interface WorkoutCardProps {
  data: WorkoutCardData
  narrative?: string
}

/** Renders a single workout session summary card. */
export function WorkoutCard({ data, narrative }: WorkoutCardProps) {
  const duration = formatDurationMinutes(data.duration_minutes)
  const distanceKm = formatAnswerDistanceKm(data.distance_meters, 'm')
  const minDuration = formatExactDurationMinutes(data.min_duration_minutes)
  const trimmedNarrative = narrative?.trim() ?? ''

  return (
    <div className="tti-answer-card [container-type:inline-size]">
      <h2 className="tti-answer-title">{data.activity_type}</h2>
      <p className="tti-answer-meta mt-0.5">{formatDateTime(data.date)}</p>
      {minDuration !== null ? (
        <p className="mt-1.5 text-xs leading-[1.125rem] text-[#5c615d] [overflow-wrap:break-word]">
          Duration filter · At least{' '}
          <span className="inline-block max-w-full tabular-nums [overflow-wrap:anywhere]">
            {minDuration}
          </span>
        </p>
      ) : null}
      {trimmedNarrative ? <p className="tti-answer-body mt-2.5">{trimmedNarrative}</p> : null}
      <dl className="tti-workout-grid mt-3.5">
        <Metric label="Duration" value={duration ?? '—'} />
        {data.avg_heart_rate !== null ? (
          <Metric label="Avg HR" value={formatMetricValue(data.avg_heart_rate, 'bpm') ?? '—'} />
        ) : null}
        {data.max_heart_rate !== null ? (
          <Metric label="Max HR" value={formatMetricValue(data.max_heart_rate, 'bpm') ?? '—'} />
        ) : null}
        {distanceKm !== null ? <Metric label="Distance" value={distanceKm} /> : null}
        {data.energy_burned_kj !== null ? (
          <Metric label="Energy" value={formatMetricValue(data.energy_burned_kj, 'kJ') ?? '—'} />
        ) : null}
        {data.elevation_ascent_meters !== null ? (
          <Metric
            label="Elevation gain"
            value={formatMetricValue(data.elevation_ascent_meters, 'm') ?? '—'}
          />
        ) : null}
      </dl>
      {/* GPS guard: check key presence per SPEC §2.1 ("gps_route" in data means GPS exists) */}
      {'gps_route' in data && data.gps_route !== null ? (
        <p className="mt-2 border-t border-[#ecebe6] pt-2.5 text-xs leading-[1.125rem] text-[#5c615d]">
          GPS route available
        </p>
      ) : null}
      <WorkoutDetailLink reference={data} variant="footer" />
    </div>
  )
}

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <div className="tti-workout-cell">
      <dt className="text-xs font-medium leading-4 text-[#5c615d]">{label}</dt>
      <dd className="mt-1 text-[1.125rem] font-semibold leading-6 tracking-[-0.015em] tabular-nums text-[#171917]">
        <ReadoutValue value={value} />
      </dd>
    </div>
  )
}
