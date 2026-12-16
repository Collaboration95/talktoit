import { memo, type Ref } from 'react'

interface RouteTourControlsProps {
  readonly isPlaying: boolean
  readonly isAtEnd: boolean
  readonly progressRingRef: Ref<SVGCircleElement>
  readonly descriptionId: string
  readonly onTogglePlay: () => void
  readonly onReset: () => void
}

export const RouteTourControls = memo(function RouteTourControls({
  isPlaying,
  isAtEnd,
  progressRingRef,
  descriptionId,
  onTogglePlay,
  onReset,
}: RouteTourControlsProps) {
  const primaryLabel = isPlaying
    ? 'Pause route tour'
    : isAtEnd
      ? 'Replay route tour'
      : 'Play route tour'

  return (
    <div className="flex shrink-0 items-center gap-1">
      <button
        type="button"
        aria-label={primaryLabel}
        aria-describedby={descriptionId}
        title={primaryLabel}
        onClick={onTogglePlay}
        className={`route-tour-btn relative inline-flex h-[clamp(36px,2.25rem,44px)] w-[clamp(36px,2.25rem,44px)] shrink-0 items-center justify-center rounded-lg border transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-300 ${
          isPlaying
            ? 'border-teal-400/60 bg-slate-900 text-white hover:border-teal-300'
            : 'border-slate-700 bg-slate-800/90 text-teal-200 hover:border-teal-400/70 hover:text-white'
        }`}
      >
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 m-auto h-[29px] w-[29px] rounded-full border-2 border-slate-700/45"
        />
        <svg
          viewBox="0 0 30 30"
          className={`pointer-events-none absolute inset-0 m-auto h-[30px] w-[30px] ${
            isPlaying ? 'text-amber-300' : 'text-amber-300/75'
          }`}
          aria-hidden="true"
          focusable="false"
        >
          <circle
            ref={progressRingRef}
            cx="15"
            cy="15"
            r="13.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            transform="rotate(-90 15 15)"
            pathLength={1}
            strokeDasharray="1"
            strokeDashoffset="1.0000"
            strokeOpacity="0"
          />
        </svg>
        {isPlaying ? (
          <svg
            viewBox="0 0 16 16"
            className="relative h-[16px] w-[16px]"
            fill="currentColor"
            aria-hidden="true"
            focusable="false"
          >
            <rect x="3.75" y="2.5" width="3" height="11" rx="0.8" />
            <rect x="9.25" y="2.5" width="3" height="11" rx="0.8" />
          </svg>
        ) : isAtEnd ? (
          <svg
            viewBox="0 0 16 16"
            className="relative h-[16px] w-[16px]"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.9"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
            focusable="false"
          >
            <path d="M13 8a5 5 0 1 1-1.9-3.9" />
            <path d="M11.25 1.85V5H8.1" />
          </svg>
        ) : (
          <svg
            viewBox="0 0 16 16"
            className="relative h-[16px] w-[16px]"
            fill="currentColor"
            aria-hidden="true"
            focusable="false"
          >
            <path d="M4.75 2.5L13 8L4.75 13.5V2.5Z" />
          </svg>
        )}
      </button>

      <button
        type="button"
        aria-label="Reset route tour"
        title="Reset route tour"
        onClick={onReset}
        className="route-tour-btn inline-flex h-[clamp(36px,2.25rem,44px)] w-[clamp(36px,2.25rem,44px)] shrink-0 items-center justify-center rounded-lg border border-slate-700/90 bg-slate-950/70 text-slate-300 transition-colors hover:border-slate-500 hover:text-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-300"
      >
        <svg
          viewBox="0 0 16 16"
          className="h-[18px] w-[18px]"
          fill="currentColor"
          aria-hidden="true"
          focusable="false"
        >
          <rect x="2.75" y="2.75" width="2" height="10.5" rx="0.65" />
          <path d="M13 3L6.25 8L13 13V3Z" />
        </svg>
      </button>
    </div>
  )
})
