import { useCallback, useEffect, useRef, useState } from 'react'
import { fetchSettings } from '@/api/settings'
import type { ClearScope, ProviderConfig } from '@/api/settings'
import type { ImportJob } from '@/api/imports'
import { useImportJob } from '@/lib/use-import-job'
import { SettingsDataManagement } from './settings-data-management'
import { SettingsDataset } from './settings-dataset'
import {
  effectiveSavedMode,
  isSavedHostedBlocked,
  savedBlockedSummary,
  savedModeLabel,
  type SettingsSnapshot,
} from './settings-format'
import { SettingsImport } from './settings-import'
import { SettingsProvider } from './settings-provider'
import './settings-view.css'

const DEMO_BANNER_TEXT =
  'Synthetic demo · Changes are temporary. Imports and model controls are disabled.'

interface SettingsState {
  data: SettingsSnapshot | null
  loading: boolean
  loadError: string | null
  refreshError: string | null
}

interface ImportSyncState {
  uploading: boolean
  startedLocally: boolean
  liveJobId: string | null
  pendingRefreshJobId: string | null
  suppressedJobId: string | null
}

function isActiveImportJob(job: ImportJob | null): boolean {
  return job?.state === 'queued' || job?.state === 'running'
}

/** Detect the synthetic demo strictly from scripts/demo.py's injected banner immediately before #root. */
function isSyntheticDemo(): boolean {
  if (typeof document === 'undefined') return false
  const banner = document.getElementById('root')?.previousElementSibling
  return (banner?.textContent ?? '').replace(/\s+/g, ' ').trim() === DEMO_BANNER_TEXT
}

function maskHealthDataset(settings: SettingsSnapshot): SettingsSnapshot {
  return {
    ...settings,
    dataset: null,
    storage: { ...settings.storage, health_db_bytes: null },
    quality: {
      ...settings.quality,
      active: false,
      coverage_start: null,
      coverage_end: null,
      warnings: [],
      metric_states: {},
    },
  }
}

export function SettingsView() {
  const [settingsState, setSettingsState] = useState<SettingsState>({
    data: null,
    loading: true,
    loadError: null,
    refreshError: null,
  })
  const [healthBusy, setHealthBusy] = useState(false)
  const [importSync, setImportSync] = useState<ImportSyncState>({
    uploading: false,
    startedLocally: false,
    liveJobId: null,
    pendingRefreshJobId: null,
    suppressedJobId: null,
  })

  const mountedRef = useRef(false)
  const requestGenRef = useRef(0)
  const loadAbortRef = useRef<AbortController | null>(null)
  const focusHostedAddressRef = useRef<(() => void) | null>(null)

  const imports = useImportJob()
  const { job: importJob, error: importError } = imports
  const importJobRef = useRef<ImportJob | null>(null)
  importJobRef.current = importJob

  const demo = isSyntheticDemo()

  const invalidateInFlightLoad = useCallback(() => {
    requestGenRef.current += 1
    loadAbortRef.current?.abort()
  }, [])

  const load = useCallback(async () => {
    if (!mountedRef.current) return
    const gen = ++requestGenRef.current
    loadAbortRef.current?.abort()
    const controller = new AbortController()
    loadAbortRef.current = controller

    setSettingsState((prev) =>
      prev.data === null ? { ...prev, loading: true, loadError: null } : prev,
    )

    try {
      const data = await fetchSettings(controller.signal)
      if (!mountedRef.current || gen !== requestGenRef.current) return
      setSettingsState({ data, loading: false, loadError: null, refreshError: null })
      setImportSync((prev) =>
        prev.pendingRefreshJobId ? { ...prev, pendingRefreshJobId: null } : prev,
      )
    } catch (err) {
      if (!mountedRef.current || gen !== requestGenRef.current || controller.signal.aborted) {
        return
      }
      const message = err instanceof Error && err.message ? err.message : 'Could not load settings'
      setSettingsState((prev) =>
        prev.data === null
          ? { ...prev, loading: false, loadError: message }
          : { ...prev, refreshError: message },
      )
    }
  }, [])

  useEffect(() => {
    mountedRef.current = true
    void load()
    return () => {
      mountedRef.current = false
      loadAbortRef.current?.abort()
    }
  }, [load])

  const importJobId = importJob?.id ?? null
  const importJobState = importJob?.state ?? null

  const isLiveCompletion =
    importJobState === 'succeeded' &&
    importJobId !== null &&
    importJobId !== importSync.suppressedJobId &&
    (importSync.liveJobId === importJobId || importSync.startedLocally)

  useEffect(() => {
    if (!importJobId || !importJobState) {
      if (!importSync.uploading && importSync.startedLocally) {
        setImportSync((prev) => ({ ...prev, startedLocally: false }))
      }
      return
    }
    if (importJobState === 'queued' || importJobState === 'running') {
      if (importSync.liveJobId !== importJobId) {
        setImportSync((prev) => ({ ...prev, liveJobId: importJobId }))
      }
      return
    }
    if (importJobState === 'failed' || importJobState === 'cancelled') {
      if (importSync.startedLocally || importSync.liveJobId !== null) {
        setImportSync((prev) => ({ ...prev, startedLocally: false, liveJobId: null }))
      }
      return
    }
    if (isLiveCompletion) {
      setImportSync((prev) => ({
        ...prev,
        startedLocally: false,
        liveJobId: null,
        pendingRefreshJobId: importJobId,
      }))
      void load()
    }
  }, [
    importJobId,
    importJobState,
    importSync.liveJobId,
    importSync.startedLocally,
    importSync.uploading,
    isLiveCompletion,
    load,
  ])

  const handleProviderSaved = useCallback(
    (provider: ProviderConfig) => {
      if (!mountedRef.current) return
      invalidateInFlightLoad()
      setSettingsState((prev) => (prev.data ? { ...prev, data: { ...prev.data, provider } } : prev))
    },
    [invalidateInFlightLoad],
  )

  const handleCleared = useCallback(
    async (scope: ClearScope) => {
      if (!mountedRef.current) return
      invalidateInFlightLoad()

      if (scope === 'health') {
        const currentJobId = importJobRef.current?.id ?? null
        setImportSync((prev) => ({
          ...prev,
          pendingRefreshJobId: null,
          suppressedJobId: currentJobId ?? prev.suppressedJobId,
        }))
        setSettingsState((prev) =>
          prev.data ? { ...prev, data: maskHealthDataset(prev.data) } : prev,
        )
      }

      await load()
    },
    [invalidateInFlightLoad, load],
  )

  const handleUpload = useCallback(
    (file: File, includeRoutes = false) => {
      if (demo || healthBusy) return
      setImportSync((prev) => ({
        ...prev,
        uploading: true,
        startedLocally: true,
        liveJobId: null,
        suppressedJobId: null,
      }))
      void imports.upload(file, includeRoutes).finally(() => {
        if (mountedRef.current) {
          setImportSync((prev) => ({ ...prev, uploading: false }))
        }
      })
    },
    [demo, healthBusy, imports],
  )

  const handleCancel = useCallback(() => {
    if (!demo) void imports.cancel()
  }, [demo, imports])

  const handleRetry = useCallback(() => {
    setImportSync((prev) => ({ ...prev, startedLocally: false }))
    imports.retry()
  }, [imports])

  const { data: settings, loading: initialLoading, loadError, refreshError } = settingsState

  if (initialLoading && !settings) {
    return (
      <div className="tti-settings-view mx-auto max-w-4xl py-6" role="status">
        <p className="text-[0.9375rem] text-[#5c615d]">Loading settings…</p>
      </div>
    )
  }

  if (!settings) {
    return (
      <div
        role="alert"
        className="tti-settings-view mx-auto max-w-4xl space-y-3 rounded-2xl border border-[#ebd0d4] bg-[#fef4f5] p-4 text-[0.9375rem] text-[#7c1925] sm:p-5"
      >
        <p className="font-medium">{loadError ?? 'Settings are unavailable.'}</p>
        <button
          type="button"
          onClick={() => void load()}
          className="inline-flex min-h-11 items-center rounded-xl border border-[#dfb4ba] bg-white px-4 py-2 text-sm font-semibold text-[#7c1925] hover:bg-[#fbe8ea]"
        >
          Retry loading settings
        </button>
      </div>
    )
  }

  const awaitingPostImportRefresh = importSync.pendingRefreshJobId !== null || isLiveCompletion
  const stale = refreshError !== null

  const suppressSucceededJob =
    importJob?.state === 'succeeded' &&
    (importJob.id === importSync.suppressedJobId ||
      (!awaitingPostImportRefresh &&
        (!settings.dataset ||
          (Boolean(importJob.report?.dataset_version_id) &&
            settings.dataset.id !== importJob.report?.dataset_version_id))))

  const visibleImportJob = suppressSucceededJob ? null : importJob
  const reconnectedImport = Boolean(
    visibleImportJob &&
    isActiveImportJob(visibleImportJob) &&
    imports.busy &&
    !imports.discovering &&
    !importSync.startedLocally,
  )
  const importBusyForDataManagement =
    imports.busy || importSync.uploading || Boolean(importError) || awaitingPostImportRefresh
  const managementSettings = awaitingPostImportRefresh ? maskHealthDataset(settings) : settings
  const savedHostedBlocked = isSavedHostedBlocked(settings.provider)
  const isRemoteMode = effectiveSavedMode(settings.provider) !== 'local_only'

  const hasDatasetOrUpdating = Boolean(settings.dataset) || awaitingPostImportRefresh
  const datasetCard = (
    <div
      key="dataset"
      className={
        hasDatasetOrUpdating
          ? 'tti-settings-card min-w-0 p-4 sm:p-5'
          : 'tti-settings-card--quiet min-w-0 px-4 py-3 sm:px-5 sm:py-3.5'
      }
    >
      <SettingsDataset
        dataset={settings.dataset}
        quality={settings.quality}
        updating={awaitingPostImportRefresh}
        refreshFailed={awaitingPostImportRefresh && stale}
        stale={stale}
      />
    </div>
  )
  const importCard = (
    <div key="import" className="tti-settings-card min-w-0 p-4 sm:p-5">
      <SettingsImport
        job={visibleImportJob}
        error={importError}
        discovering={imports.discovering}
        cancelling={imports.cancelling}
        busy={imports.busy}
        uploading={importSync.uploading}
        reconnected={reconnectedImport}
        demo={demo}
        healthBusy={healthBusy}
        hasDataset={hasDatasetOrUpdating}
        onUpload={handleUpload}
        onCancel={handleCancel}
        onRetry={handleRetry}
      />
    </div>
  )

  return (
    <div className="tti-settings-view mx-auto max-w-4xl space-y-5 sm:space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <h2 className="tti-settings-title min-w-0 break-words [overflow-wrap:anywhere]">
          Settings &amp; data controls
        </h2>
        {!savedHostedBlocked && (
          <div
            role="group"
            aria-label="Effective saved mode"
            className={
              isRemoteMode
                ? 'tti-settings-mode-pill--remote inline-flex max-w-full items-center gap-2 rounded-full border border-amber-300 bg-amber-50 px-3 py-1 text-[0.8125rem] font-semibold text-amber-950'
                : 'tti-settings-mode-pill--local inline-flex max-w-full items-center gap-2 rounded-full border border-teal-200 bg-teal-50 px-3 py-1 text-[0.8125rem] font-medium text-teal-900'
            }
          >
            <span
              className={
                isRemoteMode
                  ? 'size-2 shrink-0 rounded-full bg-[#b4690e]'
                  : 'size-2 shrink-0 rounded-full bg-[#0f5c52]'
              }
              aria-hidden="true"
            />
            <span className="min-w-0 break-words [overflow-wrap:anywhere]">
              {savedModeLabel(settings.provider)}
            </span>
          </div>
        )}
      </div>

      {savedHostedBlocked && (
        <div
          role="region"
          aria-label="Effective saved mode"
          className="flex flex-col items-start gap-2.5 rounded-2xl border border-amber-300 bg-[#fdf7eb] px-4 py-3.5 text-sm text-[#6a460b] sm:flex-row sm:items-center sm:justify-between sm:gap-3"
        >
          <div className="min-w-0 flex-1 space-y-0.5">
            <p className="flex items-center gap-2 font-semibold text-[#533606]">
              <span className="size-2 shrink-0 rounded-full bg-[#b4690e]" aria-hidden="true" />
              <span className="min-w-0 break-words [overflow-wrap:anywhere]">
                Hosted access blocked
              </span>
            </p>
            <p className="break-words text-[#6a460b] [overflow-wrap:anywhere]">
              {savedBlockedSummary(settings.provider)}
            </p>
          </div>
          {!demo && (
            <button
              type="button"
              onClick={() => focusHostedAddressRef.current?.()}
              className="inline-flex min-h-11 max-w-full shrink-0 items-center justify-center break-words rounded-xl border border-[#d8b473] bg-white px-3.5 py-2 text-sm font-semibold text-[#533606] [overflow-wrap:anywhere] hover:bg-[#f9efd8]"
            >
              Edit address
            </button>
          )}
        </div>
      )}

      {refreshError && (
        <div
          role="alert"
          className="tti-settings-refresh-alert flex flex-col items-start gap-3 rounded-2xl border border-[#e5cca0] bg-[#fdf7eb] px-4 py-3.5 text-sm text-[#6a460b]"
        >
          <div className="tti-settings-refresh-copy w-full min-w-0 space-y-1 [overflow-wrap:anywhere]">
            <p className="font-semibold text-[#533606]">Could not refresh settings</p>
            <p className="leading-[1.45]">
              Shown values may be out of date, and destructive actions are paused until refresh
              succeeds.
            </p>
            <p className="text-[0.8125rem] leading-[1.4] text-[#5c615d]">{refreshError}</p>
          </div>
          <button
            type="button"
            onClick={() => void load()}
            className="tti-settings-refresh-action inline-flex min-h-11 min-w-0 max-w-full shrink-0 items-center justify-center rounded-xl border border-[#d8b473] bg-white px-3.5 py-2 text-center text-sm font-semibold text-[#533606] [overflow-wrap:anywhere] hover:bg-[#f9efd8]"
          >
            Retry refresh
          </button>
        </div>
      )}

      <div className="grid min-w-0 items-start gap-5 md:grid-cols-2">
        <section
          aria-label="Health dataset and import"
          className="tti-settings-health min-w-0 space-y-4"
        >
          {hasDatasetOrUpdating ? [datasetCard, importCard] : [importCard, datasetCard]}
        </section>

        <div className="min-w-0">
          <SettingsProvider
            provider={settings.provider}
            demo={demo}
            onRefresh={load}
            onSaved={handleProviderSaved}
            hasTopBlockedNotice={savedHostedBlocked}
            focusHostedAddressRef={focusHostedAddressRef}
          />
        </div>
      </div>

      <div className="min-w-0">
        <SettingsDataManagement
          settings={managementSettings}
          demo={demo}
          importBusy={importBusyForDataManagement}
          datasetPending={awaitingPostImportRefresh}
          stale={stale}
          onHealthBusyChange={setHealthBusy}
          onCleared={handleCleared}
        />
      </div>
    </div>
  )
}
