import { memo, useId, useMemo, useState } from 'react'
import type { TrendChartData } from '@/types/templates'
import { LazyTrendLine as TrendLine } from '@/charts/lazy-trend-line'
import { ReadoutValue } from '@/charts/readout-value'
import { isMeasuredValue } from '@/charts/trend-readout'
import {
  buildChatTrendPresentation,
  chatSingleReading,
  resolveSleepNote,
  resolveTrendRange,
  resolveTrendScope,
  sanitizeTrendNarrative,
  sleepDailyRecordCoverage,
  sleepRecordStarts,
  sleepTrendTitle,
} from '@/lib/chat-trend'
import { isStepTrendIdentity, STEP_COUNTING_NOTE } from '@/lib/step-method'
import '@/templates/answer-surface.css'

interface TrendChartProps {
  data: TrendChartData
  narrative?: string
}

function formatTitleBreaks(title: string) {
  const sep = ' · '
  const idx = title.indexOf(sep)
  if (idx <= 0 || idx + sep.length >= title.length) return title
  const tail = title.slice(idx + sep.length)
  const sp = tail.indexOf(' ')
  const firstWord = sp > 0 ? tail.slice(0, sp) : tail
  if (sp === 0 || firstWord.length > 7) return title
  const rest = sp > 0 ? tail.slice(sp) : ''
  return (
    <>
      {title.slice(0, idx)} <span className="whitespace-nowrap">{`· ${firstWord}`}</span>
      {rest}
    </>
  )
}

/** A single-day, single clipped partial, or single-period sleep reading needs no plot. Keep other full and multi-period charts inspectable. */
export const TrendChart = memo(function TrendChart({ data, narrative }: TrendChartProps) {
  const headingId = useId()
  const coverageId = `${headingId}-coverage`
  const caveatId = `${headingId}-caveat`
  const [plotUnitShown, setPlotUnitShown] = useState(false)
  const isHoursUnit = data.metric_unit.trim().toLowerCase() === 'hours'
  const model = useMemo(() => {
    const hasMeasured = data.series.some((point) => isMeasuredValue(point.value))
    const range = resolveTrendRange(data)
    if (!hasMeasured) {
      const scope = range ? resolveTrendScope(data.title, range) : null
      return {
        kind: 'empty' as const,
        scopeLabel: scope && !scope.inTitle ? scope.scopeLabel : null,
      }
    }
    const showStepNote = isStepTrendIdentity(data.metric_label, data.metric_unit)
    const single = chatSingleReading(data, narrative, range)
    if (single) return { kind: 'single' as const, single, showStepNote }
    const safeNarrative = sanitizeTrendNarrative(data, narrative ?? '')
    const sleepTitle = sleepTrendTitle(data)
    const sleepCounts = sleepRecordStarts(data, range)
    const dailySleepCoverage = sleepDailyRecordCoverage(data, range)
    const hasAuthoritativeSleepDays = Boolean(sleepCounts?.allMeasured || dailySleepCoverage)
    const sleepNote = sleepTitle
      ? resolveSleepNote(safeNarrative, !hasAuthoritativeSleepDays)
      : null
    const externalDescribedBy = [
      dailySleepCoverage ? coverageId : '',
      sleepNote?.isDefault ? caveatId : '',
    ]
      .filter(Boolean)
      .join(' ')
    const basePresentation = buildChatTrendPresentation(data, range, sleepCounts)
    const presentation = basePresentation.chatLayout
      ? {
          ...basePresentation,
          chatLayout: {
            ...basePresentation.chatLayout,
            externalHeaderId: headingId,
            ...(externalDescribedBy ? { externalDescribedBy } : {}),
            ...(isHoursUnit ? { onPlotUnitMount: setPlotUnitShown } : {}),
          },
        }
      : basePresentation
    return {
      kind: 'chart' as const,
      title: sleepTitle ?? data.title,
      leadCoverage: dailySleepCoverage,
      leadNarrative: sleepNote?.isDefault ? null : safeNarrative || null,
      sleepCaveat: sleepNote?.isDefault ? sleepNote.note : null,
      footerNote: showStepNote ? STEP_COUNTING_NOTE : null,
      presentation,
    }
  }, [caveatId, coverageId, data, headingId, isHoursUnit, narrative])

  if (model.kind === 'empty') {
    return (
      <div className="tti-chat-trend-card tti-answer-card">
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
          <h2 className="tti-answer-title">{data.title}</h2>
          {model.scopeLabel ? (
            <p className="tti-chat-trend-scope tti-answer-meta">{model.scopeLabel}</p>
          ) : null}
        </div>
        {narrative ? <p className="tti-answer-body mt-2">{narrative}</p> : null}
        <p className="mt-2 text-[0.9375rem] leading-[1.375rem] text-[#5c615d]">
          No trend data available. Try a wider date range.
        </p>
      </div>
    )
  }

  if (model.kind === 'single') {
    const { single } = model
    return (
      <div className="tti-answer-card">
        <dl className="min-w-0">
          <dt className="relative flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
            <span className={single.valueIncludesLabel ? 'sr-only' : 'tti-answer-title'}>
              {single.label}
            </span>{' '}
            {single.dateTime ? (
              <time dateTime={single.dateTime} className="tti-chat-trend-scope tti-answer-meta">
                {single.date}
              </time>
            ) : (
              <span className="tti-chat-trend-scope tti-answer-meta">{single.date}</span>
            )}
          </dt>
          <dd className="mt-2.5 text-[2rem] font-semibold leading-[2.25rem] tracking-[-0.025em] tabular-nums text-[#171917]">
            <ReadoutValue value={single.value} />
          </dd>
        </dl>
        {single.detail ? (
          <p className="mt-2 text-[0.9375rem] font-normal leading-[1.375rem] text-[#3f4440]">
            {single.detail}
          </p>
        ) : null}
        {single.note ? (
          <p
            className={
              single.isSleep
                ? 'mt-1.5 text-xs font-normal leading-[1.125rem] text-[#5c615d] [overflow-wrap:anywhere]'
                : 'tti-answer-body mt-2.5'
            }
          >
            {single.note}
          </p>
        ) : null}
        {model.showStepNote ? <p className="tti-answer-caveat">{STEP_COUNTING_NOTE}</p> : null}
      </div>
    )
  }

  const hasLeadCopy = Boolean(model.leadCoverage || model.leadNarrative)
  const showFallbackHours = isHoursUnit && !plotUnitShown

  return (
    <div className="tti-chat-trend-card tti-answer-card">
      <div
        className={`flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5${
          hasLeadCopy ? '' : ' mb-1.5'
        }`}
      >
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <h3 id={headingId} className="tti-answer-title break-words">
            {formatTitleBreaks(model.title)}
          </h3>
          {showFallbackHours ? (
            <span className="text-xs font-normal leading-4 text-[#5c615d]">hours</span>
          ) : null}
        </div>
        {model.presentation.periodLabel ? (
          <p className="tti-chat-trend-scope tti-answer-meta">{model.presentation.periodLabel}</p>
        ) : null}
      </div>
      {model.leadCoverage ? (
        <p
          id={coverageId}
          className={
            model.leadNarrative
              ? 'mt-1 text-[0.8125rem] font-medium leading-[1.125rem] text-[#3f4440] [overflow-wrap:anywhere]'
              : 'mb-2 mt-1 text-[0.8125rem] font-medium leading-[1.125rem] text-[#3f4440] [overflow-wrap:anywhere]'
          }
        >
          {model.leadCoverage}
        </p>
      ) : null}
      {model.leadNarrative ? (
        <p className="tti-answer-body mb-1 mt-1">{model.leadNarrative}</p>
      ) : null}
      <TrendLine
        series={data.series}
        metricLabel={data.metric_label}
        metricUnit={data.metric_unit}
        title={model.title}
        presentation={model.presentation}
      />
      {model.sleepCaveat ? (
        <p id={caveatId} className="tti-answer-caveat">
          {model.sleepCaveat}
        </p>
      ) : null}
      {model.footerNote ? <p className="tti-answer-caveat">{model.footerNote}</p> : null}
    </div>
  )
})
