import { useId } from 'react'
import { PANEL_LABELS, type PanelKey } from '@/lib/use-dashboard-data'

export const FOCUS_RING =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-700 focus-visible:ring-offset-2'

export function ChevronIcon({ className = 'size-3.5' }: { className?: string }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={`${className} shrink-0 text-[#68706c] motion-safe:transition-transform group-open:rotate-180`}
    >
      <path d="M4 6l4 4 4-4" />
    </svg>
  )
}

export function NoData({ hint, compact = false }: { hint?: string; compact?: boolean }) {
  return (
    <div
      role="status"
      className={`min-w-0 w-full rounded-2xl border border-dashed border-black/[0.1] bg-[#f6f6f4] px-3.5 text-center [overflow-wrap:anywhere] sm:px-4 ${
        compact ? 'py-4' : 'py-6'
      }`}
    >
      <p className="text-sm font-medium text-[#2c3330]">No data</p>
      {hint ? <p className="mt-1 text-xs text-[#606865]">{hint}</p> : null}
    </div>
  )
}

export function PanelError({ panel, compact = false }: { panel: PanelKey; compact?: boolean }) {
  return (
    <div
      role="alert"
      className={`min-w-0 w-full rounded-2xl border border-amber-200/90 bg-amber-50/85 px-3.5 text-sm text-amber-950 [overflow-wrap:anywhere] sm:px-4 ${
        compact ? 'py-3' : 'py-3.5'
      }`}
    >
      Could not load {PANEL_LABELS[panel]}. Use Retry unavailable panels to try again.
    </div>
  )
}

export function PanelSkeleton({ panel, compact = false }: { panel: PanelKey; compact?: boolean }) {
  return (
    <div
      className={`min-w-0 w-full rounded-2xl bg-[#f6f6f4] px-3.5 text-center ring-1 ring-black/[0.045] [overflow-wrap:anywhere] sm:px-4 ${
        compact ? 'py-4' : 'py-6'
      }`}
      data-testid={`panel-loading-${panel}`}
      role="status"
      aria-live="polite"
    >
      <div className="mx-auto mb-2 flex max-w-xs flex-col gap-1.5" aria-hidden="true">
        <div className="h-2.5 w-3/4 self-center rounded-full bg-black/[0.08] motion-safe:animate-pulse" />
        <div className="h-2 w-1/2 self-center rounded-full bg-black/[0.06] motion-safe:animate-pulse" />
      </div>
      <span className="text-xs font-medium text-[#5c6360]">Loading {PANEL_LABELS[panel]}…</span>
    </div>
  )
}

export function Section({
  title,
  period,
  periodDisplay,
  subtitle,
  metadata,
  action,
  loading = false,
  compact = false,
  className = '',
  children,
}: {
  title: string
  period?: string
  /** Optional concise visible period text while keeping full `period` in the heading aria-label. */
  periodDisplay?: string
  subtitle?: string
  metadata?: string
  action?: React.ReactNode
  loading?: boolean
  compact?: boolean
  className?: string
  children: React.ReactNode
}) {
  const headingId = useId()
  const visiblePeriod = periodDisplay ?? period
  return (
    <section
      aria-labelledby={headingId}
      aria-busy={loading || undefined}
      className={`min-w-0 rounded-[20px] border border-black/[0.08] bg-white shadow-[0_1px_2px_rgba(23,25,23,0.04)] ${
        compact ? 'px-4 py-3.5 sm:px-6 sm:py-5' : 'p-4 sm:p-5'
      } ${metadata ? 'tti-trend-section' : ''} ${className}`}
    >
      <div
        className={
          metadata
            ? 'tti-trend-section-header mb-3 grid min-w-0 grid-cols-1 items-end gap-x-3 gap-y-0.5'
            : `flex min-w-0 flex-wrap items-start justify-between gap-x-3 gap-y-2 ${
                compact ? 'mb-2.5 sm:mb-3' : 'mb-3.5'
              }`
        }
      >
        <div className={metadata ? 'contents' : 'min-w-[min(8rem,100%)] flex-1'}>
          <h2
            id={headingId}
            className="min-w-0 text-[1.0625rem] font-semibold leading-[1.294] tracking-[-0.015em] text-[#171917] [overflow-wrap:anywhere]"
            {...(period ? { 'aria-label': `${title} (${period})` } : {})}
          >
            <span aria-hidden={period ? true : undefined}>{title}</span>
            {period ? (
              <span
                aria-hidden="true"
                className="mt-0.5 block text-balance text-xs font-normal leading-[1.333] tracking-normal tabular-nums text-[#606865] sm:text-[0.8125rem] sm:leading-[1.385]"
              >
                {visiblePeriod}
              </span>
            ) : null}
          </h2>
          {metadata ? (
            <p className="tti-trend-section-meta min-w-0 break-words text-left text-xs font-medium leading-[1.333] tabular-nums text-[#606865]">
              {metadata}
            </p>
          ) : null}
          {subtitle ? (
            <p
              className={
                metadata
                  ? 'tti-trend-section-subtitle min-w-0 text-xs leading-[1.35] text-[#606865] [overflow-wrap:anywhere] sm:text-[0.8125rem] sm:leading-[1.385]'
                  : 'mt-0.5 text-xs leading-[1.35] text-[#606865] [overflow-wrap:anywhere] sm:text-[0.8125rem] sm:leading-[1.385]'
              }
            >
              {subtitle}
            </p>
          ) : null}
        </div>
        {action ? <div className="min-w-0 max-w-full shrink-0">{action}</div> : null}
      </div>
      {children}
    </section>
  )
}
