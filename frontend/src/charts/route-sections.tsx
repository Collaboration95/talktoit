import { memo, useRef, useState, type KeyboardEvent, type RefObject } from 'react'
import { formatMetricValue, formatNumber, formatSignedMetricValue } from '@/lib/format'
import { formatRouteElapsed } from './route-elapsed'
import type { RouteSplit } from './route-splits'

const LONG_LIST_THRESHOLD = 9
const METRIC_CELL = 'route-sections-metric text-right font-medium text-slate-900'
const FOCUS_RING =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-700 focus-visible:ring-offset-2'

function Chevron({ className, d }: { className: string; d: string }) {
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={`size-4 shrink-0 ${className}`}
    >
      <path d={d} />
    </svg>
  )
}

export const RouteSections = memo(function RouteSections({
  splits,
  onSelectSection,
  listRef,
}: {
  readonly splits: readonly RouteSplit[]
  readonly onSelectSection: (
    split: RouteSplit,
    sectionNumber: number,
    trigger: HTMLButtonElement,
  ) => void
  readonly listRef: RefObject<HTMLDivElement | null>
}) {
  const [openedFor, setOpenedFor] = useState<readonly RouteSplit[] | null>(null)
  const summaryRef = useRef<HTMLElement>(null)
  const afterListRef = useRef<HTMLSpanElement>(null)

  const isOpen = openedFor === splits
  const hasElevation = splits.some((split) => split.netElevationMetres !== null)

  function handleKeyDown(event: KeyboardEvent<HTMLDetailsElement>) {
    if (!isOpen || event.key !== 'Escape' || event.altKey || event.ctrlKey || event.metaKey) return
    event.preventDefault()
    event.stopPropagation()
    setOpenedFor(null)
    summaryRef.current?.focus({ preventScroll: true })
  }

  return (
    <div className="route-sections mt-2 px-2 sm:px-0">
      <details
        open={isOpen}
        onToggle={(event) => setOpenedFor(event.currentTarget.open ? splits : null)}
        onKeyDown={handleKeyDown}
        className="group"
      >
        <summary
          ref={summaryRef}
          className={`flex min-h-11 cursor-pointer list-none items-center justify-between gap-2 rounded-lg text-sm font-medium text-slate-700 transition-colors motion-reduce:transition-none hover:text-slate-950 [&::-webkit-details-marker]:hidden ${FOCUS_RING}`}
        >
          <span className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
            <span>Route sections</span>{' '}
            <span className="text-xs font-normal tabular-nums text-slate-500">
              <span aria-hidden="true">· </span>
              {formatNumber(splits.length)}
            </span>
          </span>
          <Chevron
            d="m5.5 7.75 4.5 4.5 4.5-4.5"
            className="text-slate-500 transition-transform motion-reduce:transition-none group-open:rotate-180"
          />
        </summary>

        {isOpen && (
          <div className="mt-1 pb-1" data-has-elevation={hasElevation ? 'true' : 'false'}>
            <p className="mb-2 text-xs leading-relaxed text-slate-600">
              Recorded points mark roughly 1 km sections. Times include stops. Select a row to see
              it on the route.
            </p>

            {splits.length > LONG_LIST_THRESHOLD && (
              <button
                type="button"
                onClick={() => afterListRef.current?.focus()}
                className={`sr-only focus:not-sr-only focus:mb-1.5 focus:inline-flex focus:min-h-10 focus:items-center focus:rounded-lg focus:border focus:border-slate-300 focus:bg-white focus:px-3 focus:text-xs focus:font-medium focus:text-teal-800 ${FOCUS_RING}`}
              >
                Skip route sections
              </button>
            )}

            <div
              aria-hidden="true"
              className="route-sections-head route-sections-grid border-y border-slate-200/80 py-1.5 text-xs font-medium text-slate-600"
            >
              <span>#</span>
              <span className="text-right">Distance</span>
              <span className="text-right">Elapsed</span>
              {hasElevation && <span className="text-right">Net elev.</span>}
              <span />
            </div>

            <div
              ref={listRef}
              className="route-sections-list overflow-y-auto overscroll-contain border-b border-slate-200/80"
            >
              <ol aria-label="Route sections" className="divide-y divide-slate-100">
                {splits.map((split, index) => {
                  const sectionNumber = formatNumber(index + 1)
                  const distanceLabel = formatMetricValue(split.distanceMetres, 'm') ?? '—'
                  const elapsedLabel = formatRouteElapsed(split.elapsedSeconds)
                  const elevLabel =
                    split.netElevationMetres !== null
                      ? formatSignedMetricValue(split.netElevationMetres, 'm')
                      : null
                  const ariaLabel = `Inspect section ${sectionNumber} on route: ${distanceLabel}, ${elapsedLabel} elapsed${elevLabel ? `, ${elevLabel} net elevation` : ''}`
                  const cells: [string, string, string][] = [
                    ['#', sectionNumber, 'route-sections-index text-xs font-medium text-slate-500'],
                    ['Dist. ', distanceLabel, METRIC_CELL],
                    ['Elapsed ', elapsedLabel, METRIC_CELL],
                  ]
                  if (hasElevation) {
                    cells.push([
                      'Net elev. ',
                      elevLabel ?? '—',
                      'route-sections-metric text-right text-slate-700',
                    ])
                  }

                  return (
                    <li key={`${split.startIndex}-${split.endIndex}`}>
                      <button
                        type="button"
                        aria-label={ariaLabel}
                        onClick={(event) => onSelectSection(split, index + 1, event.currentTarget)}
                        className="route-sections-row route-sections-grid group/row min-h-11 w-full cursor-pointer items-center py-2 text-left text-sm tabular-nums text-slate-900 transition-colors motion-reduce:transition-none hover:bg-slate-50 focus-visible:bg-teal-50/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-teal-700"
                      >
                        {cells.map(([label, value, className]) => (
                          <span key={label} className={className}>
                            <span className="route-sections-inline-label" aria-hidden="true">
                              {label}
                            </span>
                            {value}
                          </span>
                        ))}
                        <Chevron
                          d="m7.75 5.5 4.5 4.5-4.5 4.5"
                          className="route-sections-arrow justify-self-end text-slate-400 transition-colors motion-reduce:transition-none group-hover/row:text-teal-700 group-focus-visible/row:text-teal-700"
                        />
                      </button>
                    </li>
                  )
                })}
              </ol>
            </div>
            <span ref={afterListRef} tabIndex={-1} className="sr-only" />
          </div>
        )}
      </details>
    </div>
  )
})
