import { memo } from 'react'
import { ReadoutValue } from '@/charts/readout-value'
import { formatMetricAverageParts } from '@/lib/answer-summary'
import '@/templates/answer-surface.css'
import type { MetricAverageData } from '@/types/templates'

interface MetricAverageProps {
  data: MetricAverageData
}

/** Single-metric average fact card with explicit value basis, coverage, and step caveat. */
export const MetricAverage = memo(function MetricAverage({ data }: MetricAverageProps) {
  const { heading, dateSpan, value, basisSuffix, total, detail, note } =
    formatMetricAverageParts(data)
  const hasGap = data.observed_days < data.requested_days
  const spaceIndex = value.indexOf(' ')
  const isLongValue = (spaceIndex === -1 ? value.length : spaceIndex) >= 9

  return (
    <div className="tti-answer-card">
      <div className="min-w-0 [container-type:inline-size]">
        <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
          <h3 className="tti-answer-title">{heading}</h3>
          <p className="tti-answer-meta">{dateSpan}</p>
        </div>
        <p
          className={
            isLongValue
              ? 'mt-2.5 text-[2rem] font-semibold leading-[2.25rem] tracking-[-0.025em] tabular-nums text-[#171917] [font-size:clamp(1.25rem,13cqi,2rem)]'
              : 'mt-2.5 text-[2rem] font-semibold leading-[2.25rem] tracking-[-0.025em] tabular-nums text-[#171917]'
          }
        >
          <ReadoutValue value={value} />
          {basisSuffix ? (
            <>
              {' '}
              <span className="inline-block max-w-full text-[0.9375rem] font-normal leading-[1.375rem] tracking-normal text-[#5c615d]">
                {basisSuffix}
              </span>
            </>
          ) : null}
        </p>
      </div>
      <p
        className={
          hasGap
            ? 'mt-2 text-[0.9375rem] font-medium leading-[1.375rem] tabular-nums text-[#171917]'
            : 'mt-2 text-[0.9375rem] leading-[1.375rem] tabular-nums text-[#3f4440]'
        }
      >
        {total ? (
          <>
            <ReadoutValue value={total} />{' '}
          </>
        ) : null}
        {detail}
      </p>
      {note ? <p className="tti-answer-caveat">{note}</p> : null}
    </div>
  )
})
