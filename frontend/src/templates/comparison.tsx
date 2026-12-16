import { useId } from 'react'
import { ReadoutValue } from '@/charts/readout-value'
import '@/templates/answer-surface.css'
import '@/templates/comparison.css'
import {
  hasComparisonDelta,
  isMeasuredAverageMetric,
  parseComparisonTitle,
} from '@/lib/answer-summary'
import {
  formatMeasuredAverage,
  formatMetricValue,
  formatSignedMetricValue,
  isMeasuredValue,
} from '@/lib/format'
import { hasMeasuredStepComparison, STEP_COUNTING_NOTE } from '@/lib/step-method'
import { comparisonSessionTotals, describeComparisonRowCoverage } from '@/lib/workout-coverage'
import type { ComparisonData, ComparisonMetric } from '@/types/templates'

interface ComparisonProps {
  data: ComparisonData
  narrative?: string
}

const measuredValue = (value: number | null | undefined): number | null =>
  isMeasuredValue(value) ? (value === 0 ? 0 : value) : null

const dayCoverage = (
  observed: number | null | undefined,
  requested: number | null | undefined,
): string | null =>
  isMeasuredValue(observed) && isMeasuredValue(requested) ? `${observed}/${requested} days` : null

const hasFiniteDelta = (metric: ComparisonMetric): boolean =>
  hasComparisonDelta(metric) &&
  isMeasuredValue(metric.this_value) &&
  isMeasuredValue(metric.last_value) &&
  isMeasuredValue(metric.delta)

function cardHeading(
  rawTitle: string,
  titleInfo: ReturnType<typeof parseComparisonTitle>,
  hasMetrics: boolean,
  isMeasuredMetric: boolean,
): string {
  if (!titleInfo.hasPeriods) return rawTitle
  if (!hasMetrics) {
    return titleInfo.context ? `${titleInfo.context}: ${titleInfo.periods}` : titleInfo.periods
  }
  if (isMeasuredMetric) return rawTitle
  if (!titleInfo.context) return titleInfo.periods
  if (titleInfo.context.toLowerCase() === 'all activities') return 'All activities comparison'
  return titleInfo.context.toLowerCase().endsWith(' comparison')
    ? titleInfo.context
    : `${titleInfo.context} comparison`
}

export function Comparison({ data, narrative }: ComparisonProps) {
  const titleId = useId()
  const deltaNoteId = useId()
  const footerNoteId = useId()
  const stepNoteId = useId()
  const rawTitle = data.title.trim()
  const titleInfo = parseComparisonTitle(data)
  const isMeasuredMetric = data.metrics.some(isMeasuredAverageMetric)
  const isMeasuredTable = data.metrics.length > 0 && data.metrics.every(isMeasuredAverageMetric)
  const hasSubunitAverage = data.metrics.some(
    (metric) =>
      isMeasuredAverageMetric(metric) &&
      ((formatMeasuredAverage(measuredValue(metric.this_value), metric.unit)?.startsWith('<') ??
        false) ||
        (formatMeasuredAverage(measuredValue(metric.last_value), metric.unit)?.startsWith('<') ??
          false)),
  )
  const heading = cardHeading(rawTitle, titleInfo, data.metrics.length > 0, isMeasuredMetric)
  const text = narrative?.trim() ?? ''
  const activityPrefix =
    !isMeasuredMetric && titleInfo.context && titleInfo.context.toLowerCase() !== 'all activities'
      ? `${titleInfo.context} · `
      : null
  const summary = hasSubunitAverage
    ? ''
    : activityPrefix && text.startsWith(activityPrefix)
      ? text.slice(activityPrefix.length)
      : text
  const hasDelta = data.metrics.some(hasFiniteDelta)
  const workoutCoverage = comparisonSessionTotals(data.metrics)
  const hasCoverage = data.metrics.some(
    (metric) =>
      dayCoverage(metric.this_observed_days, metric.this_requested_days) !== null ||
      dayCoverage(metric.last_observed_days, metric.last_requested_days) !== null,
  )
  const missing = data.metrics.some(
    (metric) => !isMeasuredValue(metric.this_value) || !isMeasuredValue(metric.last_value),
  )
  const allFirstMissing =
    isMeasuredTable &&
    data.metrics.length > 1 &&
    data.metrics.every((metric) => !isMeasuredValue(metric.this_value))
  const allSecondMissing =
    isMeasuredTable &&
    data.metrics.length > 1 &&
    data.metrics.every((metric) => !isMeasuredValue(metric.last_value))
  const firstHeaderTone = allFirstMissing
    ? 'text-[#5c615d]'
    : isMeasuredTable
      ? 'text-[#3f4440]'
      : 'text-[#0f5c52]'
  const secondHeaderTone = allSecondMissing
    ? 'text-[#5c615d]'
    : isMeasuredTable
      ? 'text-[#3f4440]'
      : 'text-[#171917]'
  const periodHeaderWeight = isMeasuredTable ? 'font-medium' : 'font-semibold'
  const showStepNote = hasMeasuredStepComparison(data)
  const footerNote = [
    hasCoverage && 'Day counts show days with readings out of days requested.',
    missing && 'A dash means a measurement is missing.',
  ]
    .filter(Boolean)
    .join(' ')
  const describedBy =
    [hasDelta && deltaNoteId, footerNote && footerNoteId, showStepNote && stepNoteId]
      .filter(Boolean)
      .join(' ') || undefined

  return (
    <div className="tti-answer-card tti-comparison-card">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2 id={titleId} className="tti-answer-title">
          {heading}
        </h2>
        {data.metrics.length === 0 && !titleInfo.hasPeriods ? (
          <p className="tti-answer-meta">{titleInfo.periods}</p>
        ) : null}
      </div>
      {summary ? <p className="tti-answer-body mt-1.5">{summary}</p> : null}
      {data.metrics.length === 0 ? (
        <p className="mt-3 text-[0.9375rem] text-[#5c615d]">
          No measurements to compare. Try a wider date range.
        </p>
      ) : (
        <>
          {hasDelta ? (
            <p
              id={deltaNoteId}
              className={`${summary ? 'mt-2' : 'mt-1.5'} text-xs leading-[1.125rem] text-[#5c615d]`}
            >
              Changes use the first period minus the second, before rounding.
            </p>
          ) : null}
          <table
            role="table"
            aria-labelledby={titleId}
            aria-describedby={describedBy}
            className={`tti-comparison-table ${isMeasuredTable ? 'tti-comparison-table--measured ' : ''}${hasDelta ? 'mt-3' : 'mt-3.5'}`}
          >
            <thead role="rowgroup" className="tti-comparison-head">
              <tr
                role="row"
                className="tti-comparison-row border-b border-[#ecebe6] pb-2 text-xs text-[#5c615d]"
              >
                <th
                  role="columnheader"
                  scope="col"
                  className="tti-comparison-col-metric font-medium"
                >
                  Metric
                </th>
                <th
                  role="columnheader"
                  scope="col"
                  className={`tti-comparison-col-first ${periodHeaderWeight} ${firstHeaderTone}`}
                >
                  <span>{titleInfo.first}</span>
                  {allFirstMissing ? (
                    <span aria-hidden="true" className="tti-comparison-header-note">
                      No data
                    </span>
                  ) : null}
                </th>
                <th
                  role="columnheader"
                  scope="col"
                  className={`tti-comparison-col-second ${periodHeaderWeight} ${secondHeaderTone}`}
                >
                  <span>{titleInfo.second}</span>
                  {allSecondMissing ? (
                    <span aria-hidden="true" className="tti-comparison-header-note">
                      No data
                    </span>
                  ) : null}
                </th>
                <th
                  role="columnheader"
                  scope="col"
                  className="tti-comparison-col-change text-right font-medium"
                >
                  Change
                </th>
              </tr>
            </thead>
            <tbody role="rowgroup" className="tti-comparison-body divide-y divide-[#ecebe6]">
              {data.metrics.map((metric, index) => (
                <ComparisonRow
                  key={`${metric.label}-${index}`}
                  metric={metric}
                  firstLabel={titleInfo.first}
                  secondLabel={titleInfo.second}
                  workoutCoverage={workoutCoverage}
                  measuredTable={isMeasuredTable}
                  allFirstMissing={allFirstMissing}
                  allSecondMissing={allSecondMissing}
                />
              ))}
            </tbody>
          </table>
          {footerNote ? (
            <p
              id={footerNoteId}
              className="border-t border-[#ecebe6] pt-3 text-xs leading-[1.125rem] text-[#5c615d]"
            >
              {footerNote}
            </p>
          ) : null}
          {showStepNote ? (
            <p
              id={stepNoteId}
              className={`${footerNote ? 'mt-1.5' : 'border-t border-[#ecebe6] pt-3'} text-xs leading-[1.125rem] text-[#5c615d] [overflow-wrap:anywhere]`}
            >
              {STEP_COUNTING_NOTE}
            </p>
          ) : null}
        </>
      )}
    </div>
  )
}

function ComparisonRow({
  metric,
  firstLabel,
  secondLabel,
  workoutCoverage,
  measuredTable,
  allFirstMissing,
  allSecondMissing,
}: {
  metric: ComparisonMetric
  firstLabel: string
  secondLabel: string
  workoutCoverage: readonly [number, number] | null
  measuredTable: boolean
  allFirstMissing: boolean
  allSecondMissing: boolean
}) {
  const delta = hasFiniteDelta(metric)
    ? formatSignedMetricValue(measuredValue(metric.delta), metric.unit)
    : null
  const coverage = describeComparisonRowCoverage(metric, workoutCoverage)
  const measuredAverage = isMeasuredAverageMetric(metric)
  const deltaTone = measuredTable ? 'text-[#3f4440]' : 'text-gray-500'
  const deltaCellClass =
    measuredTable && delta !== null
      ? `tti-comparison-delta tti-comparison-delta--value font-medium ${deltaTone}`
      : `tti-comparison-delta font-medium ${deltaTone}`
  const deltaValueClass = measuredTable ? `tti-comparison-delta-value ${deltaTone}` : deltaTone
  return (
    <tr role="row" className="tti-comparison-row py-3">
      <th
        role="rowheader"
        scope="row"
        className={`tti-comparison-metric ${measuredTable ? 'font-medium' : 'font-semibold'} text-[#171917]`}
      >
        {coverage.label}
      </th>
      <Reading
        periodLabel={firstLabel}
        value={measuredValue(metric.this_value)}
        unit={metric.unit}
        observed={metric.this_observed_days}
        requested={metric.this_requested_days}
        workoutNote={coverage.thisNote}
        measuredAverage={measuredAverage}
        measuredTable={measuredTable}
        columnAllMissing={allFirstMissing}
        first
      />
      <Reading
        periodLabel={secondLabel}
        value={measuredValue(metric.last_value)}
        unit={metric.unit}
        observed={metric.last_observed_days}
        requested={metric.last_requested_days}
        workoutNote={coverage.lastNote}
        measuredAverage={measuredAverage}
        measuredTable={measuredTable}
        columnAllMissing={allSecondMissing}
      />
      <td role="cell" className={deltaCellClass}>
        <span aria-hidden="true" className="tti-comparison-narrow-label text-[#5c615d]">
          Change
        </span>{' '}
        {delta !== null ? (
          <span className={deltaValueClass}>
            <ReadoutValue value={delta} />
          </span>
        ) : (
          <span className={measuredTable ? 'font-normal text-[#5c615d]' : 'text-[#5c615d]'}>
            No comparison
          </span>
        )}
      </td>
    </tr>
  )
}

function Reading({
  periodLabel,
  value,
  unit,
  observed,
  requested,
  workoutNote,
  measuredAverage,
  measuredTable,
  columnAllMissing,
  first,
}: {
  periodLabel: string
  value: number | null
  unit: string
  observed: number | null | undefined
  requested: number | null | undefined
  workoutNote: string | null
  measuredAverage: boolean
  measuredTable: boolean
  columnAllMissing: boolean
  first?: boolean
}) {
  const coverageText = dayCoverage(observed, requested) ?? workoutNote
  const formatted = measuredAverage
    ? formatMeasuredAverage(value, unit)
    : formatMetricValue(value, unit)
  const cellClass = measuredTable
    ? `tti-comparison-cell ${first ? 'tti-comparison-first' : 'tti-comparison-second'}`
    : `tti-comparison-cell ${first ? 'tti-comparison-first font-semibold text-[#171917]' : 'tti-comparison-second text-[#3f4440]'}`
  const narrowLabelTone = measuredTable && !columnAllMissing ? 'text-[#3f4440]' : 'text-[#5c615d]'

  return (
    <td role="cell" className={cellClass}>
      <span aria-hidden="true" className={`tti-comparison-narrow-label ${narrowLabelTone}`}>
        {periodLabel}
      </span>{' '}
      {formatted !== null ? (
        measuredTable ? (
          <span className="tti-comparison-value text-[#171917]">
            <ReadoutValue value={formatted} />
          </span>
        ) : (
          <span>
            <ReadoutValue value={formatted} />
          </span>
        )
      ) : measuredTable ? (
        <span className="tti-comparison-missing">
          <span aria-hidden="true" className="tti-comparison-dash">
            —
          </span>{' '}
          <span
            className={
              columnAllMissing
                ? 'tti-comparison-missing-cue tti-comparison-missing-cue--column'
                : 'tti-comparison-missing-cue'
            }
          >
            No data
          </span>
        </span>
      ) : (
        <span aria-label="No measurement">—</span>
      )}
      {coverageText ? (
        <>
          {' '}
          <span className="mt-0.5 block text-xs font-normal text-[#5c615d]">{coverageText}</span>
        </>
      ) : null}
    </td>
  )
}
