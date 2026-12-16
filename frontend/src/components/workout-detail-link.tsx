import { useContext, type ReactNode } from 'react'
import { OpenWorkoutPreview, WorkoutLinkDataset, workoutLink } from '@/lib/workout-navigation'
import type { WorkoutReference } from '@/types/templates'

interface Props {
  reference: WorkoutReference
  label?: string
  rank?: number
  accessibleLabel?: string
  supporting?: ReactNode
  variant?: 'default' | 'footer' | 'list'
}

/** Old answers can be read without trusting a workout ID reused by a later import. */
export function WorkoutDetailLink({
  reference,
  label,
  rank,
  accessibleLabel,
  supporting,
  variant = 'default',
}: Props) {
  const preview = useContext(OpenWorkoutPreview)
  const dataset = useContext(WorkoutLinkDataset)
  const { workout_id: workoutId, workout_fingerprint: fingerprint } = reference
  const linkDisabled =
    preview === 'disabled' ||
    !workoutId ||
    !Number.isSafeInteger(workoutId) ||
    workoutId < 1 ||
    typeof fingerprint !== 'string' ||
    !/^[a-f0-9]{16}$/.test(fingerprint)
  if (linkDisabled) {
    if (!label && !supporting) return null
    if (supporting) {
      const listRow = variant === 'list'
      return (
        <div
          className={`flex ${listRow ? 'min-h-11' : 'min-h-10'} w-fit max-w-full min-w-0 flex-col items-start justify-center gap-0.5 text-left`}
        >
          {label ? (
            <span
              className={`max-w-full text-sm font-medium [overflow-wrap:anywhere] ${
                listRow ? 'text-[#171917]' : 'text-slate-900'
              }`}
            >
              {label}
            </span>
          ) : null}
          <span
            className={`max-w-full text-xs font-normal tabular-nums [overflow-wrap:anywhere] ${
              listRow ? 'text-[#5c615d]' : 'text-slate-600'
            }`}
          >
            {supporting}
          </span>
        </div>
      )
    }
    return <span className="min-w-0 [overflow-wrap:anywhere]">{label}</span>
  }

  const target = { workoutId, fingerprint, ...(dataset ? { dataset } : {}) }
  const ariaLabel =
    accessibleLabel?.trim() ||
    (label && rank ? `${label}, rank ${rank}. Open workout details` : undefined)
  const action = (
    <>
      <span className="min-w-0 [overflow-wrap:anywhere]">{label ?? 'Open workout details'}</span>
      <svg
        aria-hidden="true"
        viewBox="0 0 16 16"
        className="size-4 shrink-0"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="m6 3 5 5-5 5" />
      </svg>
    </>
  )

  const linkClass = supporting
    ? 'group flex min-h-11 w-fit max-w-full min-w-0 flex-col items-start justify-center gap-0.5 rounded-md text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0f5c52]'
    : variant === 'footer'
      ? 'mt-1 flex min-h-11 w-full items-center justify-between gap-2 rounded-md border-t border-[#ecebe6] pt-1 text-sm font-medium leading-5 text-[#0f5c52] hover:text-[#0b463e] hover:underline hover:underline-offset-4 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0f5c52]'
      : 'inline-flex min-h-11 max-w-full items-center gap-1 rounded-md text-sm font-medium text-[#0f5c52] hover:text-[#0b463e] hover:underline hover:underline-offset-4 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0f5c52]'

  return (
    <a
      className={linkClass}
      href={workoutLink(target)}
      aria-label={ariaLabel}
      onClick={(event) => {
        if (
          !preview ||
          event.defaultPrevented ||
          event.button !== 0 ||
          event.metaKey ||
          event.ctrlKey ||
          event.altKey ||
          event.shiftKey
        )
          return
        event.preventDefault()
        // Native dialogs restore their previously focused element. A pointer
        // click in WebKit may leave that focus on the composer or the page body.
        event.currentTarget.focus({ preventScroll: true })
        preview(target)
      }}
    >
      {supporting ? (
        <>
          <span className="inline-flex max-w-full items-center gap-1 text-sm font-medium text-[#0f5c52] group-hover:text-[#0b463e] group-hover:underline group-hover:underline-offset-4">
            {action}
          </span>
          <span className="max-w-full text-xs font-normal tabular-nums text-[#5c615d] [overflow-wrap:anywhere]">
            {supporting}
          </span>
        </>
      ) : (
        action
      )}
    </a>
  )
}
