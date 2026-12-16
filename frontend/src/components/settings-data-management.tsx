import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { clearScope } from '@/api/settings'
import type { ClearScope, DatasetVersion, Settings } from '@/api/settings'
import { formatNumber } from '@/lib/format'
import { SettingsChevron } from './settings-chevron'
import {
  formatCoverageRange,
  formatDatasetCount,
  formatStorageSize,
  type SettingsSnapshot,
} from './settings-format'

export interface SettingsDataManagementProps {
  settings: SettingsSnapshot
  demo: boolean
  importBusy: boolean
  datasetPending?: boolean
  stale: boolean
  onHealthBusyChange: (busy: boolean) => void
  onCleared: (scope: ClearScope) => Promise<void>
}

interface DialogState {
  scope: ClearScope
  openedDatasetId: string | null
  busy: boolean
  error: string | null
}

const SCOPES: Record<ClearScope, { label: string; summary: string }> = {
  cache: {
    label: 'Response cache',
    summary: 'Cached answers. The app can calculate them again.',
  },
  history: {
    label: 'Chat history',
    summary: 'Saved local conversations. Keeps saved views and health data.',
  },
  diagnostics: {
    label: 'Diagnostics events',
    summary: 'Local timing and error logs.',
  },
  health: {
    label: 'Imported health data',
    summary:
      'Deletes the imported health database and clears the active dataset. Chat history, response cache, diagnostics, and saved views stay separate.',
  },
}

const APP_DATA_SCOPES: readonly ClearScope[] = ['cache', 'history', 'diagnostics']

const triggerLabel = (scope: ClearScope) => `Clear ${SCOPES[scope].label.toLowerCase()}`
const confirmLabel = (scope: ClearScope) => `Confirm: clear ${SCOPES[scope].label.toLowerCase()}?`

const safeCount = (value: number | null | undefined) =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? formatNumber(value) : '—'

const countDetail = (value: number | null | undefined, singular: string, plural: string) =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? ` (${formatNumber(value)} ${value === 1 ? singular : plural})`
    : ''

function formatCacheSummary(cache: Settings['storage']['cache'] | undefined): string {
  const entries = cache?.entries
  const bytes = cache?.bytes
  if (typeof entries !== 'number' || !Number.isFinite(entries) || entries < 0) {
    return formatStorageSize(bytes)
  }
  const text = `${formatNumber(entries)} ${entries === 1 ? 'entry' : 'entries'}`
  return typeof bytes === 'number' && Number.isFinite(bytes) && bytes > 0
    ? `${text} (${formatStorageSize(bytes)})`
    : text
}

function datasetSummaryFragment(
  dataset: DatasetVersion | null | undefined,
  healthDbBytes: number | null | undefined,
): string {
  if (!dataset) return ''
  const size = formatStorageSize(healthDbBytes)
  return [
    formatCoverageRange(dataset.coverage_start, dataset.coverage_end),
    formatDatasetCount('records', dataset.counts?.['records']),
    formatDatasetCount('workouts', dataset.counts?.['workouts']),
    size === '—' ? null : size,
  ]
    .filter(Boolean)
    .join(' · ')
}

function dialogConsequences(
  scope: ClearScope,
  settings: SettingsSnapshot,
): { removes: string; preserves: string } {
  const storage: Partial<SettingsSnapshot['storage']> = settings.storage ?? {}
  if (scope === 'cache') {
    return {
      removes: `Removes all cached local answers${countDetail(storage.cache?.entries, 'cached entry', 'cached entries')}. Answers will be recomputed on future questions.`,
      preserves:
        'Chat history, saved views, diagnostics events, and imported health data will not be touched.',
    }
  }
  if (scope === 'history') {
    return {
      removes: `Permanently deletes all local conversation threads${countDetail(storage.conversations, 'conversation', 'conversations')}.`,
      preserves:
        'Response cache, saved views, diagnostics events, and imported health data will not be touched.',
    }
  }
  if (scope === 'diagnostics') {
    return {
      removes: `Permanently deletes local diagnostics events${countDetail(storage.diagnostics_events, 'event', 'events')}.`,
      preserves:
        'Chat history, response cache, saved views, and imported health data will not be touched.',
    }
  }
  const fragment = datasetSummaryFragment(settings.dataset, storage.health_db_bytes)
  return {
    removes: `Permanently deletes the imported health database${fragment ? ` (${fragment})` : ''} and clears the active dataset.`,
    preserves: 'Chat history, response cache, diagnostics events, and saved views remain separate.',
  }
}

function invalidationNotice(
  dialog: DialogState,
  state: {
    demo: boolean
    stale: boolean
    currentDatasetId: string | null
    importBusy: boolean
    hasDataset: boolean
  },
): string | null {
  if (state.demo || state.stale) {
    return 'Confirmation closed because settings are temporarily read-only.'
  }
  if (state.currentDatasetId !== dialog.openedDatasetId) {
    return 'Confirmation closed because the active dataset changed. Review the updated state before confirming again.'
  }
  if (dialog.scope === 'health' && (state.importBusy || !state.hasDataset)) {
    return state.importBusy
      ? 'Confirmation closed because an import started.'
      : 'Confirmation closed because no active health dataset remains.'
  }
  return null
}

export function SettingsDataManagement({
  settings,
  demo,
  importBusy,
  datasetPending = false,
  stale,
  onHealthBusyChange,
  onCleared,
}: SettingsDataManagementProps) {
  const idPrefix = useId()
  const [dialog, setDialog] = useState<DialogState | null>(null)
  const [statusNotice, setStatusNotice] = useState<string | null>(null)

  const inFlightRef = useRef(false)
  const wasOpenRef = useRef(false)
  const dialogRef = useRef<HTMLDialogElement | null>(null)
  const summaryRef = useRef<HTMLElement | null>(null)
  const cancelButtonRef = useRef<HTMLButtonElement | null>(null)
  const triggerRefs = useRef<Partial<Record<ClearScope, HTMLButtonElement | null>>>({})
  const lastTriggerScopeRef = useRef<ClearScope | null>(null)

  const storage: Partial<SettingsSnapshot['storage']> = settings.storage ?? {}
  const hasDataset = Boolean(settings.dataset)
  const currentDatasetId = settings.dataset?.id ?? null
  const dialogScope = dialog?.scope ?? null
  const isClearing = Boolean(dialog?.busy)
  const dialogError = dialog?.error ?? null
  const writesDisabled = demo || stale
  const appDataDisabled = writesDisabled || isClearing
  const healthDisabled = writesDisabled || importBusy || !hasDataset || isClearing

  const closeDialog = useCallback((notice?: string) => {
    setDialog(null)
    if (notice !== undefined) setStatusNotice(notice)
  }, [])

  // Open native modal with safe initial Cancel focus, and restore focus
  // synchronously after React commits the closed/re-enabled trigger state.
  useLayoutEffect(() => {
    const node = dialogRef.current
    if (dialogScope !== null) {
      wasOpenRef.current = true
      if (node && !node.open) {
        if (typeof node.showModal === 'function') node.showModal()
        else node.setAttribute('open', '')
      }
      cancelButtonRef.current?.focus()
      return () => {
        if (node?.open && typeof node.close === 'function') node.close()
      }
    }
    if (wasOpenRef.current) {
      wasOpenRef.current = false
      const trigger = lastTriggerScopeRef.current
        ? triggerRefs.current[lastTriggerScopeRef.current]
        : null
      if (trigger && trigger.isConnected && !trigger.disabled) trigger.focus()
      else summaryRef.current?.focus()
    }
    return undefined
  }, [dialogScope])

  // Keep focus inside the modal while busy; return to Cancel on failure recovery.
  useLayoutEffect(() => {
    if (dialogScope === null) return
    if (isClearing) dialogRef.current?.focus()
    else if (dialogError) cancelButtonRef.current?.focus()
  }, [dialogScope, isClearing, dialogError])

  // Close an idle confirmation when dataset identity or write gating changes.
  useEffect(() => {
    if (!dialog || dialog.busy) return
    const notice = invalidationNotice(dialog, {
      demo,
      stale,
      currentDatasetId,
      importBusy,
      hasDataset,
    })
    if (notice) closeDialog(notice)
  }, [dialog, demo, stale, importBusy, hasDataset, currentDatasetId, closeDialog])

  function handleOpenDialog(scope: ClearScope) {
    if (dialog !== null) {
      cancelButtonRef.current?.focus()
      return
    }
    if (scope === 'health' ? healthDisabled : appDataDisabled) return
    lastTriggerScopeRef.current = scope
    setStatusNotice(null)
    setDialog({ scope, openedDatasetId: currentDatasetId, busy: false, error: null })
  }

  async function handleConfirm() {
    if (!dialog || inFlightRef.current) return
    const notice = invalidationNotice(dialog, {
      demo,
      stale,
      currentDatasetId,
      importBusy,
      hasDataset,
    })
    if (notice) {
      closeDialog(notice)
      return
    }

    const { scope } = dialog
    inFlightRef.current = true
    setDialog((current) => (current ? { ...current, busy: true, error: null } : null))
    if (scope === 'health') onHealthBusyChange(true)

    try {
      await clearScope(scope)
      try {
        await onCleared(scope)
      } catch {
        // Parent owns refresh error handling; clearScope already succeeded.
      }
      closeDialog(`Cleared ${SCOPES[scope].label.toLowerCase()}.`)
    } catch (err) {
      const message =
        err instanceof Error ? err.message : `Could not clear ${SCOPES[scope].label.toLowerCase()}.`
      setDialog((current) => (current ? { ...current, busy: false, error: message } : null))
    } finally {
      inFlightRef.current = false
      if (scope === 'health') onHealthBusyChange(false)
    }
  }

  const healthDbLabel = formatStorageSize(storage.health_db_bytes)
  const storageItems: ReadonlyArray<[string, string]> = [
    ['Health database', healthDbLabel],
    ['App state', formatStorageSize(storage.app_state_bytes)],
    ['Response cache', formatCacheSummary(storage.cache)],
    ['Chat history', safeCount(storage.conversations)],
    ['Saved views', safeCount(storage.saved_views)],
    ['Diagnostics', safeCount(storage.diagnostics_events)],
  ]

  const dialogTitleId = `${idPrefix}-dialog-title`
  const dialogDescId = `${idPrefix}-dialog-desc`
  const activeConsequences = dialogScope ? dialogConsequences(dialogScope, settings) : null

  return (
    <section aria-label="Storage and data management" className="pt-2">
      <h3 className="mb-3 text-[1.0625rem] font-semibold tracking-[-0.01em] text-[#171917]">
        Storage &amp; data management
      </h3>

      <div className="tti-settings-card tti-settings-storage-card overflow-hidden">
        {demo && (
          <p className="border-b border-black/[0.07] bg-[#f7f7f5] px-4 py-3 text-sm text-[#5c615d] sm:px-5">
            This demo uses temporary storage. Data removal is disabled.
          </p>
        )}
        <dl
          aria-label="Local storage counts"
          className="tti-settings-storage-list grid grid-cols-2 gap-x-4 gap-y-3.5 px-4 py-4 text-sm sm:grid-cols-3 sm:px-5 lg:grid-cols-6"
        >
          {storageItems.map(([label, value]) => (
            <div key={label} className="min-w-0">
              <dt className="break-words text-[0.8125rem] text-[#5c615d] [overflow-wrap:anywhere]">
                {label}
              </dt>
              <dd className="mt-0.5 break-words text-[0.9375rem] font-semibold text-[#171917] tabular-nums [overflow-wrap:anywhere]">
                {value}
              </dd>
            </div>
          ))}
        </dl>
      </div>

      {!demo && (
        <div className="tti-settings-card--danger tti-settings-danger-card mt-6">
          <details className="group">
            <summary
              ref={summaryRef}
              tabIndex={0}
              className="tti-settings-status-summary flex min-h-12 cursor-pointer list-none items-center gap-2 rounded-[calc(1rem-1px)] px-4 py-3 hover:bg-[#fef4f5]/70 group-open:rounded-b-none sm:px-5 [&::-webkit-details-marker]:hidden"
            >
              <span className="tti-settings-status-summary-lead mr-auto min-w-0 pr-1 [overflow-wrap:anywhere]">
                <span className="block text-[0.9375rem] font-semibold text-[#a62232]">
                  Clear stored data
                </span>
                <span className="mt-0.5 block text-[0.8125rem] font-normal text-[#5c615d]">
                  Cache, history, diagnostics, or health database
                </span>
              </span>
              <span className="tti-settings-status-summary-value shrink-0 text-right text-[0.8125rem] font-normal text-[#5c615d] tabular-nums">
                {datasetPending
                  ? stale
                    ? 'Refresh needed'
                    : 'Updating dataset'
                  : hasDataset
                    ? healthDbLabel !== '—'
                      ? healthDbLabel
                      : 'Active dataset'
                    : 'No active dataset'}
              </span>
              <span className="tti-settings-status-summary-chevron flex shrink-0 items-center">
                <SettingsChevron />
              </span>
            </summary>

            <div className="tti-settings-danger-body space-y-4 rounded-b-[calc(1rem-1px)] border-t border-[#ebd0d4] p-4 sm:p-5">
              <p className="min-w-0 text-sm leading-[1.45] text-[#5c615d] [overflow-wrap:anywhere]">
                Each action clears only its named item after confirmation. Clearing cache, chat
                history, or diagnostics keeps imported health data.
              </p>

              {stale && (
                <p
                  role="status"
                  className="tti-settings-danger-notice min-w-0 rounded-xl border border-[#e5cca0] bg-[#fdf7eb] px-3.5 py-2.5 text-sm text-[#6a460b] [overflow-wrap:anywhere]"
                >
                  Settings may be out of date — refresh settings before clearing stored data.
                </p>
              )}
              {statusNotice && (
                <p
                  role="status"
                  className="tti-settings-danger-notice min-w-0 break-words rounded-xl border border-[#c7e0db] bg-[#eef6f4] px-3.5 py-2.5 text-sm text-[#0f5c52] [overflow-wrap:anywhere]"
                >
                  {statusNotice}
                </p>
              )}

              <div className="divide-y divide-black/[0.07] rounded-xl border border-black/[0.08] bg-white">
                {APP_DATA_SCOPES.map((scope) => (
                  <div
                    key={scope}
                    className="tti-settings-danger-row tti-settings-danger-item flex min-w-0 flex-col gap-3 p-3.5"
                  >
                    <div className="min-w-0 [overflow-wrap:anywhere]">
                      <p className="text-sm font-semibold text-[#171917]">{SCOPES[scope].label}</p>
                      <p className="text-sm text-[#5c615d]">{SCOPES[scope].summary}</p>
                    </div>
                    <button
                      ref={(node) => {
                        triggerRefs.current[scope] = node
                      }}
                      type="button"
                      disabled={appDataDisabled}
                      onClick={() => handleOpenDialog(scope)}
                      className="tti-settings-danger-action inline-flex min-h-11 min-w-0 max-w-full shrink-0 items-center justify-center rounded-xl border border-black/15 bg-white px-3.5 py-2 text-center text-sm font-medium text-[#171917] [overflow-wrap:anywhere] hover:bg-[#f4f5f3] disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {dialog?.busy && dialog.scope === scope ? 'Clearing…' : triggerLabel(scope)}
                    </button>
                  </div>
                ))}
              </div>

              <div
                role="group"
                aria-label="Remove imported health data"
                className="tti-settings-danger-health min-w-0 rounded-xl border border-[#ebd0d4] bg-[#fef4f5] p-4"
              >
                <div className="tti-settings-danger-row flex min-w-0 flex-col gap-3">
                  <div className="min-w-0 space-y-1 [overflow-wrap:anywhere]">
                    <h4 className="text-[0.9375rem] font-semibold text-[#7c1925]">
                      Remove imported health data
                    </h4>
                    <p className="text-sm text-[#7c1925]/90">
                      {datasetPending
                        ? 'Health removal is paused until the new dataset details are available.'
                        : hasDataset
                          ? SCOPES.health.summary
                          : 'No active health dataset is currently stored on the computer running Talk to It.'}
                    </p>
                    {importBusy && !datasetPending && (
                      <p className="text-sm font-medium text-[#7c1925]">
                        Health removal is paused until the import status is confirmed and no import
                        is running.
                      </p>
                    )}
                  </div>
                  <button
                    ref={(node) => {
                      triggerRefs.current.health = node
                    }}
                    type="button"
                    disabled={healthDisabled}
                    onClick={() => handleOpenDialog('health')}
                    className="tti-settings-danger-action inline-flex min-h-11 min-w-0 max-w-full shrink-0 items-center justify-center rounded-xl border border-[#dfb4ba] bg-white px-3.5 py-2 text-center text-sm font-semibold text-[#a62232] [overflow-wrap:anywhere] hover:bg-[#fbe8ea] disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {dialog?.busy && dialog.scope === 'health'
                      ? 'Clearing…'
                      : triggerLabel('health')}
                  </button>
                </div>
              </div>
            </div>
          </details>
        </div>
      )}

      {dialogScope !== null && activeConsequences !== null && (
        <dialog
          ref={dialogRef}
          role="alertdialog"
          aria-modal="true"
          aria-labelledby={dialogTitleId}
          aria-describedby={dialogDescId}
          aria-busy={isClearing}
          tabIndex={-1}
          onCancel={(event) => {
            event.preventDefault()
            if (!inFlightRef.current) closeDialog()
          }}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault()
              if (!inFlightRef.current) closeDialog()
            }
          }}
          onClose={() => {
            if (!inFlightRef.current) setDialog(null)
          }}
          onClick={(event) => {
            if (event.target === event.currentTarget && !inFlightRef.current) closeDialog()
          }}
          className="m-auto max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-md overflow-y-auto rounded-2xl border border-black/10 bg-white p-0 shadow-lg outline-none backdrop:bg-black/40"
        >
          <div className="tti-settings-confirm-body min-w-0 p-5">
            <h4
              id={dialogTitleId}
              className={`min-w-0 max-w-full text-base font-semibold [overflow-wrap:anywhere] ${
                dialogScope === 'health' ? 'text-[#7c1925]' : 'text-[#171917]'
              }`}
            >
              {triggerLabel(dialogScope)}
            </h4>
            <div
              id={dialogDescId}
              className="mt-2.5 space-y-2 break-words text-[0.9375rem] leading-[1.45] text-[#171917] [overflow-wrap:anywhere]"
            >
              <p>{activeConsequences.removes}</p>
              <p className="text-sm text-[#5c615d]">{activeConsequences.preserves}</p>
            </div>
            {dialogError && (
              <p
                role="alert"
                className="mt-3 break-words rounded-xl border border-[#ebd0d4] bg-[#fef4f5] px-3.5 py-2.5 text-sm text-[#7c1925] [overflow-wrap:anywhere]"
              >
                {dialogError}
              </p>
            )}
            <div className="mt-5 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
              <button
                ref={cancelButtonRef}
                type="button"
                disabled={isClearing}
                onClick={() => closeDialog()}
                className="tti-settings-confirm-action inline-flex min-h-11 min-w-0 max-w-full items-center justify-center rounded-xl border border-black/15 bg-white px-4 py-2 text-center text-sm font-medium text-[#171917] [overflow-wrap:anywhere] hover:bg-[#f4f5f3] disabled:cursor-not-allowed disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={isClearing}
                onClick={() => void handleConfirm()}
                className={`tti-settings-confirm-action inline-flex min-h-11 min-w-0 max-w-full items-center justify-center rounded-xl px-4 py-2 text-center text-sm font-semibold text-white [overflow-wrap:anywhere] disabled:cursor-not-allowed disabled:opacity-50 ${
                  dialogScope === 'health'
                    ? 'bg-[#a62232] hover:bg-[#8d1b29]'
                    : 'bg-[#0f5c52] hover:bg-[#0c4a42]'
                }`}
              >
                {isClearing ? 'Clearing…' : confirmLabel(dialogScope)}
              </button>
            </div>
          </div>
        </dialog>
      )}
    </section>
  )
}
