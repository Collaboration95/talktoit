import { useId } from 'react'
import {
  buildStarterPrompts,
  formatStarterRelativePeriod,
  type RelativePeriodUnit,
  type StarterPromptInputs,
  type StarterPromptKind,
  type StarterRelativePeriod,
} from './seed-prompt-starters'

interface SeedPromptsProps extends StarterPromptInputs {
  onSelect: (prompt: string) => void
  disabled: boolean
}

const iconPaths: Record<StarterPromptKind, string> = {
  workouts:
    'M10 6.25a5.25 5.25 0 1 0 0 10.5 5.25 5.25 0 1 0 0-10.5M10 8.75v2.75l1.75 1M8.25 3.25h3.5',
  steps: 'M4.25 14.75v-3M8 14.75v-6M11.75 14.75v-4.5M15.5 14.75v-8.5',
  sleep: 'M14.75 12.25a5.5 5.5 0 0 1-7-7 5.75 5.75 0 1 0 7 7Z',
  resting_hr:
    'M10 16s-5.5-3.25-5.5-7.4a3.2 3.2 0 0 1 5.5-2.22 3.2 3.2 0 0 1 5.5 2.22c0 4.15-5.5 7.4-5.5 7.4Z',
  hrv: 'M2.75 10h2.75l2-4.25 2.75 8.5 2.25-5.25 1.75 1h3',
  active_energy: 'M11 3 5.5 11h4.25l-.75 6 5.5-8h-4.25L11 3Z',
}

const DATE_TOKEN_RE =
  /(\d{4}-\d{2}-\d{2}|\b\d{1,2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4}\b|\d{1,2}–\d{1,2})/g

function renderQuestion(question: string) {
  const parts = question.split(DATE_TOKEN_RE)
  if (parts.length === 1) return question
  return parts.map((part, index) =>
    index % 2 === 1 ? (
      // Keep short ranges together. A full date endpoint may need to wrap on its own line.
      <span
        key={index}
        className={part.includes('–') ? 'whitespace-nowrap' : 'inline-block max-w-full'}
      >
        {part}
      </span>
    ) : (
      part
    ),
  )
}

/** Starter question list backed strictly by imported sources and validated dataset dates. */
export function SeedPrompts({ onSelect, disabled, ...inputs }: SeedPromptsProps) {
  const regionId = useId()
  const headingId = `${regionId}-heading`
  const periodNoteIds: Record<RelativePeriodUnit, string> = {
    month: `${regionId}-period-month`,
    year: `${regionId}-period-year`,
  }
  const prompts = buildStarterPrompts(inputs)
  const useTwoColumns = prompts.length >= 3
  const hasAvailableActivityRings = inputs.metricStates?.['activity_rings'] === 'available'
  const relativePeriods: StarterRelativePeriod[] = []
  for (const unit of ['month', 'year'] as const) {
    const period = prompts.find((item) => item.relativePeriod?.unit === unit)?.relativePeriod
    if (period) relativePeriods.push(period)
  }

  return (
    <section aria-labelledby={headingId} className="tti-seed-prompts">
      {prompts.length > 0 ? (
        <>
          <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
            <h2
              id={headingId}
              className="text-xs font-semibold uppercase tracking-[0.06em] text-[#666b66]"
            >
              Try asking
            </h2>
            {relativePeriods.length > 0 && (
              <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-0.5 text-xs text-[#666b66]">
                {relativePeriods.map((period) => (
                  <p key={period.unit} id={periodNoteIds[period.unit]} className="min-w-0">
                    {formatStarterRelativePeriod(period)}
                  </p>
                ))}
              </div>
            )}
          </div>

          <ul
            className={`tti-starter-list grid grid-cols-1 ${useTwoColumns ? 'tti-starter-grid-two' : ''}`}
          >
            {prompts.map((item, index) => (
              <li
                key={item.question}
                className={`flex min-w-0 border-b border-[#ecebe6] ${
                  index === 0
                    ? 'border-t'
                    : useTwoColumns && index === 1
                      ? 'tti-starter-second'
                      : ''
                }`}
              >
                <button
                  type="button"
                  disabled={disabled}
                  aria-describedby={
                    item.relativePeriod ? periodNoteIds[item.relativePeriod.unit] : undefined
                  }
                  onClick={() => onSelect(item.question)}
                  className="tti-starter-button group flex h-full min-h-11 w-full min-w-0 items-center gap-3 text-left motion-safe:transition-colors hover:bg-white/80 active:bg-[#edf5f3] focus-visible:bg-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#0f5c52] disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent"
                >
                  <span
                    aria-hidden="true"
                    className="tti-starter-icon flex size-4 shrink-0 items-center justify-center text-[#666b66] motion-safe:transition-colors group-enabled:group-hover:text-[#0f5c52]"
                  >
                    <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" className="size-4">
                      <path
                        d={iconPaths[item.kind]}
                        stroke="currentColor"
                        strokeWidth="1.5"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  </span>
                  <span className="min-w-0 flex-1 text-balance break-words text-[0.9375rem] font-medium leading-[1.45] text-[#171917] motion-safe:transition-colors group-enabled:group-hover:text-black">
                    {renderQuestion(item.question)}
                  </span>
                  <svg
                    aria-hidden="true"
                    viewBox="0 0 16 16"
                    fill="none"
                    className="size-4 shrink-0 text-[#8c918b] motion-safe:transition-[transform,color] group-enabled:group-hover:text-[#0f5c52] motion-safe:group-enabled:group-hover:translate-x-0.5"
                  >
                    <path
                      d="m6 3.5 4.5 4.5L6 12.5"
                      stroke="currentColor"
                      strokeWidth="1.5"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                </button>
              </li>
            ))}
          </ul>
        </>
      ) : (
        <>
          <h2 id={headingId} className="sr-only">
            Starter questions
          </h2>
          <p className="border-y border-[#ecebe6] py-3.5 text-sm leading-relaxed text-[#5c615d]">
            {hasAvailableActivityRings
              ? 'No starter questions for this import. To see your Activity Rings, open Dashboard. Try a wider date range if the dates you want are missing.'
              : 'No supported starter questions for this dataset yet. Ask a specific question in the question box or check available data in Settings.'}
          </p>
        </>
      )}
    </section>
  )
}
