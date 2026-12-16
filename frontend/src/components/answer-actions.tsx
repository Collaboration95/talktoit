import { useEffect, useId, useRef, useState } from 'react'
import '@/templates/answer-surface.css'
import {
  isComparisonData,
  isMetricAverageEnvelope,
  isPeriodSummaryData,
  isRecord,
  isSafeString,
  isStepTotalData,
  isWorkoutCardData,
  validateTrendChartData,
} from '@/components/template-guards'
import {
  formatComparisonSummary,
  formatMetricAverageSummary,
  formatPeriodSummaryCopy,
  formatStepTotalSummary,
  formatTrendSummary,
} from '@/lib/answer-summary'
import { formatDateRange, formatDurationFilterLine, isValidDateOnly } from '@/lib/format'
import { appendStepCountingNote, hasMeasuredStepTrend } from '@/lib/step-method'
import {
  DATASET_ID_PATTERN,
  RECOGNIZED_TEMPLATES,
  TURN_ID_PATTERN,
  type ChatEnvelope,
} from '@/types/templates'

type AnswerSource = NonNullable<ChatEnvelope['metadata']>['provenance']

const SOURCE_LABELS: Record<AnswerSource, string> = {
  deterministic_local: 'Calculated locally',
  cached: 'Cached answer',
  semantic_cached: 'Matching answer from history',
  // The optional planner may be a model on the device or a remote service.
  remote_planned: 'Model-assisted answer',
  fallback: 'Guidance',
  unknown: 'Source unavailable',
}

const ACTION =
  'tti-answer-action inline-flex min-h-11 items-center rounded-md px-1 font-medium text-[#0f5c52] hover:text-[#0b463e] hover:underline hover:underline-offset-4 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0f5c52] disabled:opacity-50'

const isSafeText = (value: unknown): value is string => isSafeString(value) && value.trim() !== ''

function AnswerSourceInfo({ envelope }: { envelope: ChatEnvelope }) {
  const { metadata } = envelope
  if (!metadata) return null
  const label =
    envelope.template_id === 'fallback'
      ? SOURCE_LABELS.fallback
      : SOURCE_LABELS[metadata.provenance]
  const { coverage_start: start, coverage_end: end, dataset_version_id: importId } = metadata
  const datasetId = importId && DATASET_ID_PATTERN.test(importId) ? importId : null
  const coverage =
    isValidDateOnly(start) && isValidDateOnly(end) && start <= end
      ? formatDateRange(start, end)
      : null

  if (!coverage && !datasetId) {
    return (
      <span className="mr-auto inline-flex min-h-11 min-w-0 max-w-full items-center">{label}</span>
    )
  }

  return (
    <details className="group -ml-1.5 mr-auto min-w-0 max-w-full grow open:basis-full">
      <summary className="flex min-h-11 w-fit cursor-pointer list-none items-center gap-0.5 rounded-md px-1.5 font-normal text-[#5c615d] hover:bg-[#171917]/[0.04] hover:text-[#171917] active:bg-[#171917]/[0.07] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0f5c52] [&::-webkit-details-marker]:hidden">
        {label}
        <svg
          aria-hidden="true"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          className="size-3.5 shrink-0 group-open:rotate-180"
        >
          <path d="m4 6 4 4 4-4" />
        </svg>
      </summary>
      <div className="space-y-1 pb-1.5 pl-1.5 text-xs leading-5 text-[#5c615d]">
        {coverage ? <p>Data coverage {coverage}</p> : null}
        {datasetId ? (
          <p>
            Import ID <code className="[overflow-wrap:anywhere]">{datasetId}</code>
          </p>
        ) : null}
      </div>
    </details>
  )
}

function canCopyTrendSummary(data: unknown): boolean {
  if (!isRecord(data)) return false
  const {
    title,
    metric_label: label,
    metric_unit: unit,
    granularity,
    series,
    start_date: start,
    end_date: end,
  } = data
  if (
    !isSafeText(title) ||
    !isSafeText(label) ||
    !isSafeText(unit) ||
    /[<>]/.test(unit) ||
    (granularity !== 'day' && granularity !== 'week' && granularity !== 'month') ||
    !Array.isArray(series)
  ) {
    return false
  }
  if (start != null || end != null) {
    return (
      typeof start === 'string' &&
      typeof end === 'string' &&
      isValidDateOnly(start) &&
      isValidDateOnly(end) &&
      start <= end &&
      start !== '0001-01-01' &&
      end !== '9999-12-31'
    )
  }
  if (granularity !== 'day' || series.length !== 1) return false
  const first: unknown = series[0]
  return (
    isRecord(first) &&
    typeof first['bucket'] === 'string' &&
    typeof first['value'] === 'number' &&
    Number.isFinite(first['value'])
  )
}

function fallbackSummary(data: unknown, narrative: string): string {
  if (!isRecord(data)) return ''
  const rawText = data['text']
  if (rawText != null && !isSafeString(rawText)) return ''
  return (typeof rawText === 'string' && rawText.trim()) || narrative.trim()
}

// TemplateDispatch validates the visible answer. Don't scan its rows again on every render.
function canCopySummary(envelope: ChatEnvelope): boolean {
  const { template_id: templateId, data, narrative } = envelope
  if (!RECOGNIZED_TEMPLATES.has(templateId) || !isSafeString(narrative)) return false

  if (templateId === 'step_total') return isStepTotalData(data)
  if (templateId === 'metric_average') return isMetricAverageEnvelope(envelope)

  if (templateId === 'comparison') {
    return (
      isRecord(data) &&
      isSafeText(data['title']) &&
      isSafeText(data['this_period_label']) &&
      isSafeText(data['last_period_label']) &&
      Array.isArray(data['metrics']) &&
      data['metrics'].length > 0
    )
  }

  if (templateId === 'fallback') return fallbackSummary(data, narrative) !== ''
  if (narrative.trim() !== '') return true
  return templateId === 'trend_chart' && canCopyTrendSummary(data)
}

/** Copy only an answer's readable summary or guidance. Never serialize its data object. */
function summaryText(envelope: ChatEnvelope): string {
  const { template_id: templateId, data, narrative } = envelope
  if (templateId === 'step_total') {
    return isStepTotalData(data) ? formatStepTotalSummary(data) : ''
  }
  if (templateId === 'metric_average') {
    return isMetricAverageEnvelope(envelope) ? formatMetricAverageSummary(envelope.data) : ''
  }

  if (templateId === 'comparison') {
    return isComparisonData(data) ? formatComparisonSummary(data) : ''
  }

  if (templateId === 'fallback') return fallbackSummary(data, narrative)
  if (templateId === 'period_summary' && isPeriodSummaryData(data)) {
    return formatPeriodSummaryCopy(data, narrative)
  }
  if (templateId === 'workout_card' && isWorkoutCardData(data)) {
    const text = narrative.trim()
    const filterLine = formatDurationFilterLine(data.min_duration_minutes)
    return !text || !filterLine || text.includes(filterLine) ? text : `${text}\n${filterLine}`
  }
  if (templateId === 'trend_chart') {
    const validated = validateTrendChartData(data)
    if (!validated) return ''
    const summary = formatTrendSummary(validated.data, narrative, validated.range)
    if (summary) return summary
    const fallback = narrative.trim()
    return fallback && hasMeasuredStepTrend(validated.data)
      ? appendStepCountingNote(fallback)
      : fallback
  }
  return narrative.trim()
}

type CopyState =
  | { kind: 'idle' }
  | { kind: 'busy' | 'copied'; envelope: ChatEnvelope }
  | { kind: 'manual'; envelope: ChatEnvelope; text: string }

const IDLE: CopyState = { kind: 'idle' }

function useCopySummary(envelope: ChatEnvelope) {
  const [state, setState] = useState<CopyState>(IDLE)
  const copyButton = useRef<HTMLButtonElement>(null)
  const selection = useRef<HTMLTextAreaElement>(null)
  const hintId = useId()
  const active = state.kind !== 'idle' && state.envelope === envelope ? state : IDLE

  useEffect(() => {
    setState((current) =>
      current.kind !== 'idle' && current.envelope !== envelope ? IDLE : current,
    )
  }, [envelope])

  useEffect(() => {
    if (active.kind === 'manual') selection.current?.select()
    if (active.kind !== 'copied') return
    const reset = window.setTimeout(() => {
      setState((current) => (current === active ? IDLE : current))
    }, 2500)
    return () => window.clearTimeout(reset)
  }, [active])

  async function copy() {
    const text = summaryText(envelope)
    if (!text) return
    const request = { kind: 'busy', envelope } as const
    setState(request)
    let result: CopyState
    try {
      await navigator.clipboard.writeText(text)
      result = { kind: 'copied', envelope }
    } catch {
      // Some browsers and local development origins restrict clipboard access.
      result = { kind: 'manual', envelope, text }
    }
    // An earlier write may finish after this turn has been replaced or copied again.
    setState((current) => (current === request ? result : current))
  }

  function closeManual() {
    setState(IDLE)
    copyButton.current?.focus()
  }

  return { active, copyButton, selection, hintId, copy, closeManual }
}

interface AnswerActionsProps {
  envelope: ChatEnvelope
  busy: boolean
  onFollowUp?: ((parentId: string) => void) | undefined
  onEditQuestion?: (() => void) | undefined
  onReuseQuestion?: (() => void) | undefined
}

function AnswerActionsFooter({
  envelope,
  busy,
  onFollowUp,
  onEditQuestion,
  onReuseQuestion,
}: AnswerActionsProps) {
  const parent = envelope.metadata?.turn_id
  const canCopy = canCopySummary(envelope)
  const copyState = useCopySummary(envelope)
  const secondaryAction =
    onFollowUp &&
    parent &&
    TURN_ID_PATTERN.test(parent) &&
    envelope.template_id !== 'fallback' &&
    envelope.template_id !== 'metric_average' ? (
      <button type="button" className={ACTION} disabled={busy} onClick={() => onFollowUp(parent)}>
        Ask about this answer
      </button>
    ) : onEditQuestion && envelope.template_id === 'fallback' ? (
      <button type="button" className={ACTION} disabled={busy} onClick={onEditQuestion}>
        Edit question
      </button>
    ) : onReuseQuestion ? (
      <button type="button" className={ACTION} disabled={busy} onClick={onReuseQuestion}>
        Edit question in new chat
      </button>
    ) : null

  return (
    <div className="tti-answer-footer break-words">
      <AnswerSourceInfo envelope={envelope} />
      {canCopy || secondaryAction ? (
        <div className="tti-answer-footer-actions">
          {canCopy ? (
            <button
              ref={copyState.copyButton}
              type="button"
              className={`${ACTION} min-w-11 justify-center`}
              disabled={copyState.active.kind === 'busy'}
              onClick={() => void copyState.copy()}
              aria-label="Copy summary"
            >
              <span role="status">
                {copyState.active.kind === 'copied' ? (
                  'Copied'
                ) : (
                  <>
                    Copy<span className="tti-answer-copy-suffix"> summary</span>
                  </>
                )}
              </span>
            </button>
          ) : null}
          {secondaryAction}
        </div>
      ) : null}
      {canCopy && copyState.active.kind === 'manual' ? (
        <div className="order-last w-full space-y-1.5 pb-2 pt-1">
          <p id={copyState.hintId} role="status" className="text-xs leading-5 text-[#5c615d]">
            Clipboard access is unavailable. Select and copy the summary below.
          </p>
          <textarea
            ref={copyState.selection}
            aria-label="Summary to copy"
            aria-describedby={copyState.hintId}
            className="block min-h-[calc(3lh+1rem+2px)] max-h-[min(22rem,50dvh)] w-full min-w-0 resize-y rounded-[10px] border border-[#e5e4de] bg-white p-2.5 text-base text-[#171917] [field-sizing:content] focus:outline-[#0f5c52] sm:text-sm"
            value={copyState.active.text}
            rows={Math.max(3, copyState.active.text.split('\n', 8).length)}
            readOnly
            onFocus={(event) => event.currentTarget.select()}
          />
          <button type="button" className={ACTION} onClick={copyState.closeManual}>
            Close
          </button>
        </div>
      ) : null}
    </div>
  )
}

export function AnswerActions(props: AnswerActionsProps) {
  if (!isRecord(props.envelope)) return null
  return <AnswerActionsFooter {...props} />
}
