import { useEffect, useId, useState } from 'react'
import type { DashboardScope } from '@/api/dashboard'
import { isValidDateOnly, shiftDateOnly } from '@/lib/format'

export interface DashboardCoverage {
  start: string
  end: string
}

const PERIOD_PRESETS = [
  { key: 7, shortLabel: '7d', accessibleLabel: 'Latest 7 data days' },
  { key: 30, shortLabel: '30d', accessibleLabel: 'Latest 30 data days' },
  { key: 'all', shortLabel: 'All', accessibleLabel: 'All available data' },
] as const

type PresetKey = (typeof PERIOD_PRESETS)[number]['key']

const FOCUS_RING =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-700 focus-visible:ring-offset-2'

function CalendarIcon() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="size-3.5 shrink-0"
    >
      <rect x="2.25" y="3.25" width="11.5" height="10.5" rx="1.75" />
      <path d="M5.25 1.75v2.5M10.75 1.75v2.5M2.25 6.5h11.5" />
    </svg>
  )
}

/** Dataset-anchored presets and draft dates; only validated periods change requests. */
export function DashboardPeriodControls({
  scope,
  coverage,
  loading,
  coverageFailed = false,
  hasImport = false,
  resetToken = 0,
  onDraftStateChange,
  onChange,
}: {
  scope: DashboardScope
  coverage: DashboardCoverage | null
  loading: boolean
  coverageFailed?: boolean
  hasImport?: boolean
  resetToken?: number
  onDraftStateChange?: ((hasPendingDraft: boolean) => void) | undefined
  onChange: (scope: DashboardScope) => void
}) {
  const hasExplicitDates = Boolean(scope.start || scope.end)
  const [start, setStart] = useState(scope.start ?? '')
  const [end, setEnd] = useState(scope.end ?? '')
  const [error, setError] = useState<string | null>(null)
  const [customExpanded, setCustomExpanded] = useState(hasExplicitDates)
  const [preferredPreset, setPreferredPreset] = useState<PresetKey | null>(null)
  const errorId = useId()
  const customFormId = useId()

  useEffect(() => {
    setStart(scope.start ?? '')
    setEnd(scope.end ?? '')
    setError(null)
    setCustomExpanded(Boolean(scope.start || scope.end))
    if (!scope.start && !scope.end) {
      setPreferredPreset(null)
    }
  }, [scope.start, scope.end, resetToken])

  const presetRanges = PERIOD_PRESETS.map((preset) => {
    const presetStart = coverage
      ? preset.key === 'all'
        ? coverage.start
        : shiftDateOnly(coverage.end, 1 - preset.key)
      : null
    const matches = Boolean(
      coverage && presetStart && scope.start === presetStart && scope.end === coverage.end,
    )
    return { ...preset, presetStart, matches }
  })

  const isDefaultPeriod = !hasExplicitDates
  const matchingKeys = presetRanges.filter((preset) => preset.matches).map((preset) => preset.key)
  const activePreset: PresetKey | null =
    matchingKeys.length === 0
      ? null
      : preferredPreset !== null && matchingKeys.includes(preferredPreset)
        ? preferredPreset
        : (matchingKeys[0] ?? null)
  const isCustomApplied = hasExplicitDates && activePreset === null
  const trimmedStart = start.trim()
  const trimmedEnd = end.trim()
  const hasDraftDates = trimmedStart.length > 0 || trimmedEnd.length > 0
  const draftMatchesApplied =
    hasExplicitDates && trimmedStart === (scope.start ?? '') && trimmedEnd === (scope.end ?? '')
  const isApplyProminent = hasDraftDates && !draftMatchesApplied
  const hasPendingDraft =
    trimmedStart !== (scope.start ?? '') || trimmedEnd !== (scope.end ?? '') || error !== null

  useEffect(() => {
    onDraftStateChange?.(hasPendingDraft)
  }, [hasPendingDraft, onDraftStateChange])

  const coverageNotice = loading
    ? 'Loading imported coverage…'
    : coverageFailed
      ? 'Imported coverage could not be loaded. Retry unavailable panels or enter dates manually.'
      : hasImport
        ? 'Imported dates are unavailable. Enter a period manually.'
        : 'Import data to choose a period. Coverage is unavailable.'

  const dateInputClass = `tti-period-input min-h-9 w-full min-w-0 max-w-full rounded-[10px] border bg-white px-2.5 py-1 text-sm tabular-nums text-[#171917] placeholder:text-[#6a726f] shadow-[0_1px_1px_rgba(23,25,23,0.03)] min-[360px]:text-base sm:w-[7.75rem] sm:px-2.5 sm:text-sm md:w-32 ${
    error ? 'border-red-300' : 'border-black/[0.11]'
  } ${FOCUS_RING}`

  const activeSegmentClass =
    'bg-white font-semibold text-[#171917] shadow-[0_1px_3px_rgba(23,25,23,0.10),0_0.5px_1px_rgba(23,25,23,0.06)]'
  const inactiveSegmentClass = 'font-medium text-[#4e5552]'

  return (
    <div
      className="tti-period-controls min-w-0 space-y-2"
      role="group"
      aria-label="Dashboard period"
    >
      <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-start sm:gap-x-3 sm:gap-y-2">
        <div className="tti-period-track inline-flex w-full min-w-0 max-w-full items-center gap-[2px] rounded-[12px] bg-[#eaeae6] p-[3px] shadow-[inset_0_1px_1px_rgba(23,25,23,0.045)] sm:w-auto sm:flex-nowrap">
          <fieldset className="tti-period-presets min-w-0 flex-[4.45_1_0%] sm:flex-none">
            <legend className="sr-only">Period</legend>
            <div className="tti-period-preset-grid grid min-w-0 gap-[2px] sm:inline-flex sm:flex-wrap sm:items-center">
              <button
                type="button"
                aria-label="Default panel periods"
                title="Default panel periods (7, 30 or 90 days)"
                aria-pressed={isDefaultPeriod}
                className={`tti-period-option relative min-h-[34px] min-w-0 whitespace-nowrap rounded-[9px] px-2 py-1 text-[0.8125rem] leading-tight motion-safe:transition-[background-color,color,box-shadow] motion-safe:duration-150 before:absolute before:-inset-y-[5px] before:inset-x-0 before:content-[''] sm:min-w-[4.25rem] sm:px-3 sm:text-sm ${FOCUS_RING} ${
                  isDefaultPeriod ? activeSegmentClass : inactiveSegmentClass
                }`}
                onClick={() => {
                  setPreferredPreset(null)
                  setStart('')
                  setEnd('')
                  setError(null)
                  setCustomExpanded(false)
                  if (hasExplicitDates) {
                    const { start: _start, end: _end, ...restScope } = scope
                    onChange(restScope)
                  }
                }}
              >
                Default
              </button>
              {presetRanges.map(({ key: days, shortLabel, accessibleLabel, presetStart }) => {
                const active = activePreset === days
                return (
                  <button
                    key={days}
                    type="button"
                    disabled={!coverage}
                    aria-label={accessibleLabel}
                    title={accessibleLabel}
                    aria-pressed={active}
                    className={`tti-period-option relative min-h-[34px] min-w-0 whitespace-nowrap rounded-[9px] px-2 py-1 text-[0.8125rem] leading-tight motion-safe:transition-[background-color,color,box-shadow] motion-safe:duration-150 before:absolute before:-inset-y-[5px] before:inset-x-0 before:content-[''] disabled:cursor-not-allowed disabled:opacity-45 sm:min-w-[2.75rem] sm:px-3 sm:text-sm ${FOCUS_RING} ${
                      active ? activeSegmentClass : inactiveSegmentClass
                    }`}
                    onClick={() => {
                      if (!coverage || !presetStart) return
                      setPreferredPreset(days)
                      setStart(presetStart)
                      setEnd(coverage.end)
                      setError(null)
                      setCustomExpanded(true)
                      onChange({
                        ...scope,
                        start: presetStart,
                        end: coverage.end,
                      })
                    }}
                  >
                    {shortLabel}
                  </button>
                )
              })}
            </div>
          </fieldset>

          <button
            type="button"
            aria-expanded={customExpanded}
            aria-controls={customFormId}
            data-applied={isCustomApplied ? 'true' : 'false'}
            onClick={() => {
              setCustomExpanded((open) => !open)
              setError(null)
            }}
            className={`tti-period-custom-toggle relative inline-flex min-h-[34px] min-w-0 flex-[1.55_1_0%] shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-[9px] px-2 py-1 text-[0.8125rem] leading-tight motion-safe:transition-[background-color,border-color,color,box-shadow] motion-safe:duration-150 before:absolute before:-inset-y-[5px] before:inset-x-0 before:content-[''] sm:hidden ${FOCUS_RING} ${
              isCustomApplied
                ? activeSegmentClass
                : customExpanded
                  ? 'bg-black/[0.06] font-medium text-[#171917]'
                  : inactiveSegmentClass
            }`}
          >
            <CalendarIcon />
            <span>Custom</span>
          </button>
        </div>

        <span
          aria-hidden="true"
          className="tti-period-divider hidden h-5 w-px shrink-0 bg-black/[0.1] sm:block"
        />

        <form
          id={customFormId}
          noValidate
          className={`tti-period-form ${
            customExpanded ? 'flex' : 'hidden sm:flex'
          } w-full min-w-0 max-w-full flex-wrap items-end gap-2 rounded-[18px] bg-white p-3 shadow-[0_1px_2px_rgba(17,19,18,0.04),0_6px_18px_-10px_rgba(17,19,18,0.08)] ring-1 ring-black/[0.05] sm:w-auto sm:flex-none sm:items-center sm:rounded-none sm:bg-transparent sm:p-0 sm:shadow-none sm:ring-0 md:gap-2.5`}
          onSubmit={(event) => {
            event.preventDefault()
            setCustomExpanded(true)
            if (!isValidDateOnly(start) || !isValidDateOnly(end)) {
              setError('Enter valid calendar dates in YYYY-MM-DD format.')
              return
            }
            if (start > end) {
              setError('The start date must be on or before the end date.')
              return
            }
            setError(null)
            setPreferredPreset(null)
            onChange({ ...scope, start, end })
          }}
        >
          <div className="tti-period-inputs grid min-w-0 flex-1 grid-cols-2 gap-2 sm:flex sm:flex-none sm:items-center sm:gap-2 md:gap-2.5">
            <label className="tti-period-field flex min-w-0 flex-col gap-1 sm:flex-row sm:items-center sm:gap-1.5">
              <span className="text-xs font-medium text-[#5c6360] sm:text-sm">Start</span>
              <input
                aria-label="Period start"
                aria-invalid={Boolean(error)}
                aria-describedby={error ? errorId : undefined}
                placeholder="YYYY-MM-DD"
                type="text"
                autoComplete="off"
                value={start}
                onChange={(event) => setStart(event.target.value)}
                className={dateInputClass}
              />
            </label>
            <label className="tti-period-field flex min-w-0 flex-col gap-1 sm:flex-row sm:items-center sm:gap-1.5">
              <span className="text-xs font-medium text-[#5c6360] sm:text-sm">End</span>
              <input
                aria-label="Period end"
                aria-invalid={Boolean(error)}
                aria-describedby={error ? errorId : undefined}
                placeholder="YYYY-MM-DD"
                type="text"
                autoComplete="off"
                value={end}
                onChange={(event) => setEnd(event.target.value)}
                className={dateInputClass}
              />
            </label>
          </div>
          <button
            type="submit"
            aria-label="Apply custom period"
            title="Apply custom period"
            data-prominent={isApplyProminent ? 'true' : 'false'}
            className={`tti-period-apply relative inline-flex min-h-9 max-w-full shrink-0 items-center justify-center whitespace-nowrap rounded-[10px] border px-3.5 py-1.5 text-sm font-medium motion-safe:transition-colors before:absolute before:-inset-y-[4px] before:inset-x-0 before:content-[''] ${
              isApplyProminent
                ? 'border-transparent bg-[#0f5c52] text-white shadow-[0_1px_2px_rgba(15,92,82,0.18)]'
                : 'border-black/[0.11] bg-white text-[#171917] shadow-[0_1px_1px_rgba(23,25,23,0.03)]'
            } ${FOCUS_RING}`}
          >
            Apply
          </button>
        </form>
      </div>

      {!coverage ? (
        <p
          className={`rounded-[14px] px-3 py-2 text-xs [overflow-wrap:anywhere] ${
            coverageFailed
              ? 'border border-amber-200/90 bg-amber-50/85 text-amber-950'
              : 'bg-white/80 text-[#5c6360] ring-1 ring-black/[0.05]'
          }`}
          role="status"
          aria-live="polite"
        >
          {coverageNotice}
        </p>
      ) : null}

      {error ? (
        <p
          id={errorId}
          role="alert"
          className="rounded-[14px] border border-red-200/90 bg-red-50/90 px-3 py-2 text-xs text-red-800 [overflow-wrap:anywhere]"
        >
          {error}
        </p>
      ) : null}
    </div>
  )
}
