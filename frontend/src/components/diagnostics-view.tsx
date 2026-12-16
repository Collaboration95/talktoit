import { useEffect, useId, useRef, useState } from 'react'
import { useDiagnosticsData } from '@/components/diagnostics-data'
import { DiagnosticsExportPanel } from '@/components/diagnostics-export-panel'
import {
  buildCacheOutcomeBreakdown,
  buildLatencyRows,
  buildStatusBreakdown,
} from '@/components/diagnostics-format'
import {
  DiagnosticsBreakdownCards,
  DiagnosticsLatencyTable,
  DiagnosticsOverviewStrip,
  DiagnosticsRecentEventsSection,
  FOCUS_RING,
  RECENT_EVENTS_LIMIT,
} from '@/components/diagnostics-tables'
import './diagnostics-view.css'

type FocusTarget =
  | 'refresh'
  | 'export'
  | 'copy'
  | 'manual-copy'
  | 'clear'
  | 'confirm-clear'
  | 'clear-notice'
  | 'retry-error'
  | 'retry-summary'
  | 'retry-events'
  | 'events-heading'

const ACTION_BUTTON_CLASSES = {
  neutral: `tti-diag-btn tti-diag-btn-neutral ${FOCUS_RING}`,
  accent: `tti-diag-btn tti-diag-btn-quiet ${FOCUS_RING}`,
  warning: `tti-diag-btn tti-diag-btn-warning ${FOCUS_RING}`,
  danger: `tti-diag-btn tti-diag-btn-danger ${FOCUS_RING}`,
  dangerOutline: `tti-diag-btn tti-diag-btn-danger-outline ${FOCUS_RING}`,
} as const

function useDiagnosticsFocus(busy: boolean) {
  const nodesRef = useRef<Partial<Record<FocusTarget, HTMLElement | null>>>({})
  const pendingRef = useRef<{ target: FocusTarget; origin: HTMLElement } | null>(null)

  // A second manual-copy attempt can request focus without changing the visible status.
  useEffect(() => {
    if (busy || !pendingRef.current) return
    const { target, origin } = pendingRef.current
    pendingRef.current = null
    const active = document.activeElement
    if (
      active &&
      active !== document.body &&
      active !== document.documentElement &&
      active !== origin
    ) {
      return
    }
    nodesRef.current[target]?.focus()
  })

  return {
    ref: (target: FocusTarget) => (el: HTMLElement | null) => {
      nodesRef.current[target] = el
    },
    queue: (target: FocusTarget, origin: HTMLElement) => {
      pendingRef.current = { target, origin }
    },
  }
}

function DiagnosticsTitle() {
  return (
    <div className="tti-diag-title-group">
      <h2 className="tti-diag-title">Local diagnostics</h2>
      <p className="tti-diag-subtitle">
        Stored on the computer running Talk to It only. No prompts, health values, routes, or files.
      </p>
    </div>
  )
}

export function DiagnosticsView() {
  const data = useDiagnosticsData(RECENT_EVENTS_LIMIT)
  const { summary, pendingOp } = data
  const actionBusy = pendingOp !== null
  const refreshing = pendingOp === 'refresh'
  const clearing = pendingOp === 'clear'
  const [showAllEvents, setShowAllEvents] = useState(false)
  const focus = useDiagnosticsFocus(actionBusy)
  const retentionHeadingId = useId()

  function refreshFrom(
    origin: HTMLElement,
    retryTarget?: 'retry-error' | 'retry-summary' | 'retry-events',
  ) {
    void data.refresh(({ summaryOk, eventsOk }) => {
      if (retryTarget === 'retry-events') {
        focus.queue(eventsOk ? 'events-heading' : 'retry-events', origin)
      } else {
        focus.queue(retryTarget && !summaryOk ? retryTarget : 'refresh', origin)
      }
    })
  }

  function handleExport(origin: HTMLElement) {
    void data.exportRedacted((outcome) => {
      focus.queue(outcome === 'exported' ? 'copy' : 'export', origin)
    })
  }

  function handleCopyExport(origin: HTMLElement) {
    void data.copyExport((outcome) => {
      focus.queue(outcome === 'copied' ? 'copy' : 'manual-copy', origin)
    })
  }

  function handleConfirmClear(origin: HTMLElement) {
    void data.confirmClear((outcome) => {
      if (outcome.status === 'clear-failed') {
        focus.queue('clear', origin)
        return
      }
      setShowAllEvents(false)
      focus.queue(
        !outcome.summaryOk ? 'retry-error' : !outcome.eventsOk ? 'retry-events' : 'clear-notice',
        origin,
      )
    })
  }

  if (!summary && (refreshing || clearing)) {
    return (
      <div className="tti-diag">
        <div role="status" className="tti-diag-sheet tti-diag-state-card">
          {refreshing ? 'Loading local diagnostics…' : 'Clearing local diagnostics…'}
        </div>
      </div>
    )
  }

  if (!summary) {
    return (
      <div className="tti-diag">
        <DiagnosticsTitle />

        <div role="alert" className="tti-diag-sheet tti-diag-error-card">
          {data.clearedReloadFailed ? (
            <>
              <p className="tti-diag-error-title">
                Local diagnostics were cleared on the computer running Talk to It, but reloading the
                empty view failed.
              </p>
              {data.summaryError ? (
                <p className="tti-diag-error-detail">{data.summaryError}</p>
              ) : null}
            </>
          ) : (
            <p className="tti-diag-error-detail">
              {data.summaryError ?? 'Diagnostics are unavailable.'}
            </p>
          )}
          <div>
            <button
              ref={focus.ref('retry-error')}
              type="button"
              onClick={(event) => refreshFrom(event.currentTarget, 'retry-error')}
              disabled={actionBusy}
              className={ACTION_BUTTON_CLASSES.neutral}
            >
              Retry
            </button>
          </div>
        </div>
      </div>
    )
  }

  const statusBreakdown = buildStatusBreakdown(summary.status_counts)
  const latencyRows = buildLatencyRows(summary.by_category)
  const cacheOutcomeItems = buildCacheOutcomeBreakdown(summary.cache_outcomes)
  const recentEvents = (data.events?.events ?? []).slice(0, RECENT_EVENTS_LIMIT)

  return (
    <div className="tti-diag">
      <header className="tti-diag-header">
        <DiagnosticsTitle />
        <div className="tti-diag-actions">
          <button
            ref={focus.ref('refresh')}
            type="button"
            onClick={(event) => refreshFrom(event.currentTarget)}
            disabled={actionBusy}
            className={ACTION_BUTTON_CLASSES.neutral}
          >
            {refreshing ? 'Refreshing…' : 'Refresh'}
          </button>
          <button
            ref={focus.ref('export')}
            type="button"
            onClick={(event) => handleExport(event.currentTarget)}
            disabled={actionBusy}
            className={ACTION_BUTTON_CLASSES.accent}
          >
            {pendingOp === 'export' ? 'Exporting…' : 'Export redacted JSON'}
          </button>
        </div>
      </header>

      {data.clearNotice ? (
        <p
          ref={focus.ref('clear-notice')}
          tabIndex={-1}
          role="status"
          className={`tti-diag-banner tti-diag-banner-success ${FOCUS_RING}`}
        >
          {data.clearNotice}
        </p>
      ) : null}

      {data.summaryError ? (
        <div role="alert" className="tti-diag-banner tti-diag-banner-warning">
          <div className="tti-diag-banner-body">
            <p className="tti-diag-banner-title">{data.summaryError}</p>
            <p className="tti-diag-banner-note">
              Showing the previous summary because the refresh failed.
            </p>
          </div>
          <button
            ref={focus.ref('retry-summary')}
            type="button"
            onClick={(event) => refreshFrom(event.currentTarget, 'retry-summary')}
            disabled={actionBusy}
            className={ACTION_BUTTON_CLASSES.warning}
          >
            {refreshing ? 'Refreshing…' : 'Retry'}
          </button>
        </div>
      ) : null}

      {data.exportError ? (
        <p role="alert" className="tti-diag-banner tti-diag-banner-danger">
          {data.exportError}
        </p>
      ) : null}

      {data.exportedJson ? (
        <DiagnosticsExportPanel
          exportedJson={data.exportedJson}
          copyStatus={data.copyStatus}
          disabled={clearing}
          copyButtonRef={focus.ref('copy')}
          manualTextareaRef={focus.ref('manual-copy')}
          onCopy={handleCopyExport}
          onDismiss={(origin) => {
            if (data.dismissExport()) focus.queue('export', origin)
          }}
        />
      ) : null}

      <DiagnosticsOverviewStrip
        totalEvents={summary.total_events}
        areaCount={summary.by_category ? latencyRows.length : null}
        failureCount={summary.status_counts ? statusBreakdown.failureCount : null}
        noticeCount={statusBreakdown.noticeCount}
        cacheHits={summary.cache?.hits ?? null}
        cacheMisses={summary.cache?.misses ?? null}
        cacheHitRate={summary.cache?.hit_rate ?? null}
      />

      <DiagnosticsLatencyTable rows={latencyRows} />

      <DiagnosticsBreakdownCards
        statusBreakdown={statusBreakdown}
        cacheOutcomeItems={cacheOutcomeItems}
      />

      <DiagnosticsRecentEventsSection
        recentEvents={recentEvents}
        totalRetainedEvents={
          data.summaryError || data.eventsError || summary.total_events < recentEvents.length
            ? null
            : summary.total_events
        }
        eventsError={data.eventsError}
        showAllEvents={showAllEvents}
        actionBusy={actionBusy}
        refreshing={refreshing}
        headingRef={focus.ref('events-heading')}
        retryButtonRef={focus.ref('retry-events')}
        onToggleShowAll={() => setShowAllEvents((prev) => !prev)}
        onRetry={(origin) => refreshFrom(origin, 'retry-events')}
      />

      <section aria-labelledby={retentionHeadingId} className="tti-diag-section">
        <div className="tti-diag-section-head">
          <h3 id={retentionHeadingId} className="tti-diag-section-title">
            Local retention
          </h3>
        </div>
        <div className="tti-diag-sheet tti-diag-retention-sheet">
          <div className="tti-diag-retention-row">
            <p className="tti-diag-retention-copy">
              Deletes local performance events only. Health data, cached answers, and chat history
              are not affected.
            </p>
            <div className="tti-diag-actions">
              {data.confirmingClear ? (
                <>
                  <button
                    ref={focus.ref('confirm-clear')}
                    type="button"
                    onClick={(event) => handleConfirmClear(event.currentTarget)}
                    disabled={actionBusy}
                    className={ACTION_BUTTON_CLASSES.danger}
                  >
                    {clearing ? 'Clearing…' : 'Confirm: clear diagnostics?'}
                  </button>
                  <button
                    type="button"
                    onClick={(event) => {
                      if (data.cancelClear()) focus.queue('clear', event.currentTarget)
                    }}
                    disabled={clearing}
                    className={ACTION_BUTTON_CLASSES.neutral}
                  >
                    Cancel
                  </button>
                </>
              ) : (
                <button
                  ref={focus.ref('clear')}
                  type="button"
                  onClick={(event) => {
                    if (data.startClear()) focus.queue('confirm-clear', event.currentTarget)
                  }}
                  disabled={actionBusy}
                  className={ACTION_BUTTON_CLASSES.dangerOutline}
                >
                  {clearing ? 'Clearing…' : 'Clear diagnostics'}
                </button>
              )}
            </div>
          </div>

          {data.clearError ? (
            <p role="alert" className="tti-diag-retention-error">
              {data.clearError}
            </p>
          ) : null}
        </div>
      </section>
    </div>
  )
}
