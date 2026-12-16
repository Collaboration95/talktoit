import type { Ref } from 'react'
import { useId } from 'react'
import type { DiagnosticsEvent } from '@/api/diagnostics'
import type {
  CacheOutcomeItem,
  LatencyRow,
  StatusBreakdown,
  StatusBreakdownItem,
  StatusGroup,
} from '@/components/diagnostics-format'
import {
  isNonNegativeInteger as isValidCount,
  formatCacheHitRate,
  formatDurationMs,
  formatEventTimestamp,
  getCategoryLabel,
  getOperationDisplay,
  getStatusDisplay,
} from '@/components/diagnostics-format'
import { formatNumber } from '@/lib/format'
import './diagnostics-view.css'

export const RECENT_EVENTS_LIMIT = 50
export const INITIAL_VISIBLE_EVENTS = 6

export const FOCUS_RING = 'tti-diag-focus'

const STATUS_INDICATOR_CLASSES: Record<StatusGroup, string> = {
  ok: 'tti-diag-status-ok',
  notice: 'tti-diag-status-notice',
  failure: 'tti-diag-status-failure',
  other: 'tti-diag-status-other',
}

const STATUS_TAG_CLASSES: Partial<Record<StatusGroup, string>> = {
  notice: 'tti-diag-tag-notice',
  failure: 'tti-diag-tag-failure',
  other: 'tti-diag-tag-other',
}

const STATUS_GROUP_TAG: Partial<Record<StatusGroup, string>> = {
  notice: 'Notice',
  failure: 'Failure',
  other: 'Other',
}

function formatCount(value: unknown): string {
  return isValidCount(value) ? formatNumber(value) : '—'
}

function pluralize(count: number | null, singular: string, plural: string): string {
  return `${formatCount(count)} ${count === 1 ? singular : plural}`
}

interface DiagnosticsOverviewStripProps {
  totalEvents: number
  areaCount: number | null
  failureCount: number | null
  noticeCount: number
  cacheHits: number | null
  cacheMisses: number | null
  cacheHitRate: number | null
}

export function DiagnosticsOverviewStrip({
  totalEvents,
  areaCount,
  failureCount,
  noticeCount,
  cacheHits,
  cacheMisses,
  cacheHitRate,
}: DiagnosticsOverviewStripProps) {
  const cacheAttempts =
    isValidCount(cacheHits) && isValidCount(cacheMisses) && isValidCount(cacheHits + cacheMisses)
      ? cacheHits + cacheMisses
      : null

  return (
    <section aria-label="Retained diagnostics overview" className="tti-diag-section tti-diag-sheet">
      <div className="tti-diag-overview-grid">
        <div className="tti-diag-metric">
          <p className="tti-diag-metric-label">Failures</p>
          <p
            className={`tti-diag-metric-value tti-diag-num${
              isValidCount(failureCount) && failureCount > 0 ? ' tti-diag-metric-value-danger' : ''
            }`}
          >
            {formatCount(failureCount)}
          </p>
          {isValidCount(noticeCount) && noticeCount > 0 ? (
            <p className="tti-diag-metric-note tti-diag-num">
              {pluralize(noticeCount, 'notice', 'notices')} counted separately
            </p>
          ) : null}
        </div>

        <div className="tti-diag-metric">
          <p className="tti-diag-metric-label">Retained events</p>
          <p className="tti-diag-metric-value tti-diag-num">{formatCount(totalEvents)}</p>
          {isValidCount(areaCount) ? (
            <p className="tti-diag-metric-note tti-diag-num">
              {pluralize(areaCount, 'area', 'areas')}
            </p>
          ) : null}
        </div>

        <div className="tti-diag-metric">
          <p className="tti-diag-metric-label">Chat cache hit rate</p>
          <p className="tti-diag-metric-value tti-diag-num">
            {cacheAttempts === null ? '—' : formatCacheHitRate(cacheHitRate, cacheAttempts)}
          </p>
          <p className="tti-diag-metric-note tti-diag-num">
            {pluralize(cacheHits, 'hit', 'hits')} · {pluralize(cacheMisses, 'miss', 'misses')} ·{' '}
            {pluralize(cacheAttempts, 'attempt', 'attempts')}
          </p>
        </div>
      </div>
    </section>
  )
}

interface DiagnosticsLatencyTableProps {
  rows: LatencyRow[]
}

export function DiagnosticsLatencyTable({ rows }: DiagnosticsLatencyTableProps) {
  const headingId = useId()

  return (
    <section className="tti-diag-section">
      <div className="tti-diag-section-head">
        <h3 id={headingId} className="tti-diag-section-title">
          Measured latency by area
        </h3>
        <p className="tti-diag-section-sub">
          Events include untimed activity. Mean and p95 use timed events only. For 1–19 samples, p95
          is the longest time.
        </p>
      </div>

      <div className="tti-diag-sheet">
        {rows.length > 0 ? (
          <div
            role="region"
            aria-labelledby={headingId}
            tabIndex={0}
            className={`tti-diag-table-wrap ${FOCUS_RING}`}
          >
            <table aria-labelledby={headingId} className="tti-diag-latency-table">
              <thead>
                <tr>
                  <th scope="col">Area</th>
                  <th scope="col">Events</th>
                  <th scope="col">Mean</th>
                  <th scope="col">p95</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.key}>
                    <th scope="row">{row.label}</th>
                    <td className="tti-diag-num tti-diag-cell-muted">{formatCount(row.count)}</td>
                    <td className="tti-diag-num">{formatDurationMs(row.meanDurationMs)}</td>
                    <td className="tti-diag-num">{formatDurationMs(row.p95DurationMs)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="tti-diag-empty">No area timings recorded yet.</p>
        )}
      </div>
    </section>
  )
}

function BreakdownCard({
  title,
  subtitle,
  emptyText,
  items,
}: {
  title: string
  subtitle: string
  emptyText: string
  items: (CacheOutcomeItem | StatusBreakdownItem)[]
}) {
  const headingId = useId()

  return (
    <section aria-labelledby={headingId} className="tti-diag-section">
      <div className="tti-diag-section-head">
        <h3 id={headingId} className="tti-diag-section-title">
          {title}
        </h3>
        <p className="tti-diag-section-sub">{subtitle}</p>
      </div>

      <div className="tti-diag-sheet">
        {items.length > 0 ? (
          <dl className="tti-diag-dl">
            {items.map((item) => (
              <div key={item.key} className="tti-diag-dl-row">
                <dt className="tti-diag-dl-term">
                  <span>{item.label}</span>
                  {'group' in item && STATUS_GROUP_TAG[item.group] ? (
                    <span className={`tti-diag-tag ${STATUS_TAG_CLASSES[item.group] ?? ''}`}>
                      {STATUS_GROUP_TAG[item.group]}
                    </span>
                  ) : null}
                </dt>
                <dd className="tti-diag-dl-value tti-diag-num">{formatCount(item.count)}</dd>
              </div>
            ))}
          </dl>
        ) : (
          <p className="tti-diag-empty">{emptyText}</p>
        )}
      </div>
    </section>
  )
}

interface DiagnosticsBreakdownCardsProps {
  statusBreakdown: StatusBreakdown
  cacheOutcomeItems: CacheOutcomeItem[]
}

export function DiagnosticsBreakdownCards({
  statusBreakdown,
  cacheOutcomeItems,
}: DiagnosticsBreakdownCardsProps) {
  return (
    <div className="tti-diag-breakdowns-wrap">
      <div className="tti-diag-breakdowns">
        <BreakdownCard
          title="Recorded statuses"
          subtitle="Notices are listed separately from failures."
          emptyText="No statuses recorded yet."
          items={statusBreakdown.items}
        />
        <BreakdownCard
          title="Chat cache outcomes"
          subtitle="Chat response sources, separate from cache attempts."
          emptyText="No chat cache outcomes recorded yet."
          items={cacheOutcomeItems}
        />
      </div>
    </div>
  )
}

interface DiagnosticsRecentEventsSectionProps {
  recentEvents: DiagnosticsEvent[]
  totalRetainedEvents: number | null
  eventsError: string | null
  showAllEvents: boolean
  actionBusy: boolean
  refreshing: boolean
  headingRef?: Ref<HTMLHeadingElement>
  retryButtonRef?: Ref<HTMLButtonElement>
  onToggleShowAll: () => void
  onRetry: (origin: HTMLButtonElement) => void
}

function formatRecentEventsScope(
  visibleCount: number,
  loadedCount: number,
  totalRetained: number | null,
): string {
  const shown =
    visibleCount < loadedCount
      ? `Showing ${formatNumber(visibleCount)} of ${formatNumber(loadedCount)}`
      : `Showing ${formatNumber(visibleCount)}`
  if (!isValidCount(totalRetained)) return `${shown} loaded.`
  const limit = loadedCount < RECENT_EVENTS_LIMIT ? ` (up to ${RECENT_EVENTS_LIMIT})` : ''
  return `${shown} loaded${limit} · ${formatNumber(totalRetained)} retained.`
}

function RecentEventRow({ event }: { event: DiagnosticsEvent }) {
  const operation = getOperationDisplay(event.name)
  const status = getStatusDisplay(event.status)

  return (
    <tr role="row" className="tti-diag-events-row">
      <td role="cell" className="tti-diag-ev-op">
        <div className="tti-diag-ev-op-label">{operation.label}</div>
        {operation.publicName ? (
          <code className="tti-diag-ev-op-code">{operation.publicName}</code>
        ) : null}
      </td>
      <td role="cell" className="tti-diag-ev-status">
        <span className={`tti-diag-status ${STATUS_INDICATOR_CLASSES[status.group]}`}>
          <span className="tti-diag-status-dot" aria-hidden="true" />
          <span>{status.label}</span>
        </span>
      </td>
      <td role="cell" className="tti-diag-ev-area">
        {getCategoryLabel(event.category)}
      </td>
      <td role="cell" className="tti-diag-ev-duration tti-diag-num">
        {formatDurationMs(event.duration_ms)}
      </td>
      <td role="cell" className="tti-diag-ev-time tti-diag-num">
        {formatEventTimestamp(event.created_at)}
      </td>
    </tr>
  )
}

export function DiagnosticsRecentEventsSection({
  recentEvents,
  totalRetainedEvents,
  eventsError,
  showAllEvents,
  actionBusy,
  refreshing,
  headingRef,
  retryButtonRef,
  onToggleShowAll,
  onRetry,
}: DiagnosticsRecentEventsSectionProps) {
  const headingId = useId()
  const tableId = useId()
  const canToggle = recentEvents.length > INITIAL_VISIBLE_EVENTS
  const visibleEvents = showAllEvents ? recentEvents : recentEvents.slice(0, INITIAL_VISIBLE_EVENTS)
  const staleRowsNote =
    recentEvents.length === 1
      ? ' Showing the previously loaded row.'
      : recentEvents.length > 1
        ? ' Showing previously loaded rows.'
        : ''

  return (
    <section aria-labelledby={headingId} className="tti-diag-section">
      <div className="tti-diag-section-head-split">
        <div className="tti-diag-title-group">
          <h3
            ref={headingRef}
            id={headingId}
            tabIndex={-1}
            className={`tti-diag-section-title ${FOCUS_RING}`}
          >
            Recent local events
          </h3>
          {visibleEvents.length > 0 ? (
            <p className="tti-diag-section-sub tti-diag-num">
              {formatRecentEventsScope(
                visibleEvents.length,
                recentEvents.length,
                totalRetainedEvents,
              )}
            </p>
          ) : null}
        </div>
        {canToggle ? (
          <button
            type="button"
            aria-expanded={showAllEvents}
            aria-controls={tableId}
            onClick={onToggleShowAll}
            className={`tti-diag-btn tti-diag-btn-quiet ${FOCUS_RING}`}
          >
            {showAllEvents ? 'Show fewer' : `Show all ${formatNumber(recentEvents.length)}`}
          </button>
        ) : null}
      </div>

      <div className="tti-diag-sheet">
        {eventsError ? (
          <div
            role="alert"
            className={`tti-diag-events-alert${
              visibleEvents.length > 0 ? ' tti-diag-events-alert-with-rows' : ''
            }`}
          >
            <p>
              {eventsError}
              {staleRowsNote}
            </p>
            <button
              ref={retryButtonRef}
              type="button"
              onClick={(event) => onRetry(event.currentTarget)}
              disabled={actionBusy}
              className={`tti-diag-btn tti-diag-btn-danger-outline ${FOCUS_RING}`}
            >
              {refreshing ? 'Refreshing…' : 'Retry'}
            </button>
          </div>
        ) : null}

        {visibleEvents.length > 0 ? (
          <table
            id={tableId}
            role="table"
            aria-label="Recent local events"
            className="tti-diag-events-table"
          >
            <thead role="rowgroup">
              <tr role="row">
                <th scope="col" role="columnheader">
                  Operation
                </th>
                <th scope="col" role="columnheader">
                  Status
                </th>
                <th scope="col" role="columnheader">
                  Area
                </th>
                <th scope="col" role="columnheader">
                  Duration
                </th>
                <th scope="col" role="columnheader">
                  Time
                </th>
              </tr>
            </thead>
            <tbody role="rowgroup">
              {visibleEvents.map((event, index) => (
                <RecentEventRow key={event.id || `event-${index}`} event={event} />
              ))}
            </tbody>
          </table>
        ) : !eventsError ? (
          <p className="tti-diag-empty">
            {totalRetainedEvents === 0 ? 'No events recorded yet.' : 'No recent events returned.'}
          </p>
        ) : null}
      </div>
    </section>
  )
}
