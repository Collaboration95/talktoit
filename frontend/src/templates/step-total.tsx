import { memo } from 'react'
import { ReadoutValue } from '@/charts/readout-value'
import { formatStepTotalParts } from '@/lib/answer-summary'
import { STEP_COUNTING_NOTE } from '@/lib/step-method'
import '@/templates/answer-surface.css'
import type { StepTotalData } from '@/types/templates'

interface StepTotalProps {
  data: StepTotalData
}

/** Multi-day step total fact card matching single-value TrendChart rhythm with explicit day coverage. */
export const StepTotal = memo(function StepTotal({ data }: StepTotalProps) {
  const { dateSpan, total, coverage } = formatStepTotalParts(data)
  const hasGap = data.observed_days < data.requested_days
  const spaceIndex = total.indexOf(' ')
  const isLongTotal = (spaceIndex === -1 ? total.length : spaceIndex) >= 9

  return (
    <div className="tti-answer-card">
      <dl className="min-w-0 [container-type:inline-size]">
        <dt className="relative flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
          <span className="sr-only">{data.title}</span>{' '}
          <span className="tti-chat-trend-scope tti-answer-meta">{dateSpan}</span>
        </dt>
        <dd
          className={
            isLongTotal
              ? 'mt-2 text-[2rem] font-semibold leading-[2.25rem] tracking-[-0.025em] tabular-nums text-[#171917] [font-size:clamp(1.25rem,13cqi,2rem)]'
              : 'mt-2 text-[2rem] font-semibold leading-[2.25rem] tracking-[-0.025em] tabular-nums text-[#171917]'
          }
        >
          <ReadoutValue value={total} />
        </dd>
      </dl>
      <p
        className={
          hasGap
            ? 'mt-2 text-[0.9375rem] font-medium leading-[1.375rem] tabular-nums text-[#171917]'
            : 'mt-2 text-[0.9375rem] leading-[1.375rem] tabular-nums text-[#3f4440]'
        }
      >
        {coverage}
      </p>
      <p className="tti-answer-caveat">{STEP_COUNTING_NOTE}</p>
    </div>
  )
})
