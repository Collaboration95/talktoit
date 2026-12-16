import { useEffect, useId, useRef, useState } from 'react'
import type { ChangeEvent } from 'react'
import { isZipExport } from '@/api/imports'
import type { ImportJob } from '@/api/imports'
import { SettingsChevron } from './settings-chevron'
import { formatCoverageRange, formatDatasetCount } from './settings-format'

type ExportKind = 'xml' | 'zip'

const IPHONE_EXPORT_INSTRUCTION =
  'On iPhone: Health → Profile → Export All Health Data, then select the ZIP from your browser device or transfer it there first.'

const JOB_STATE_LABELS: Record<ImportJob['state'], string> = {
  queued: 'Queued',
  running: 'Running',
  succeeded: 'Succeeded',
  failed: 'Failed',
  cancelled: 'Cancelled',
}

function isActiveImportJob(job: ImportJob | null): boolean {
  return job?.state === 'queued' || job?.state === 'running'
}

function isCancelledImportJob(job: ImportJob): boolean {
  return (
    job.state === 'cancelled' ||
    (job.state === 'failed' &&
      (Boolean(job.cancelled) || job.error === 'The import was cancelled.'))
  )
}

function terminalJobIdentity(job: ImportJob | null): string | null {
  if (!job || isActiveImportJob(job)) return null
  return `${job.id}:${isCancelledImportJob(job) ? 'cancelled' : job.state}`
}

function jobStateLabel(job: ImportJob): string {
  if (isCancelledImportJob(job)) return 'Cancelled'
  if (Object.hasOwn(JOB_STATE_LABELS, job.state)) return JOB_STATE_LABELS[job.state]
  const raw = String(job.state)
  return raw ? raw.charAt(0).toUpperCase() + raw.slice(1) : ''
}

/** Match backend extension + non-empty checks without a MIME gate or reading bytes. */
function validateImportFile(file: File): { kind: ExportKind | null; error: string | null } {
  const kind = isZipExport(file) ? 'zip' : /\.xml$/i.test(file.name.trim()) ? 'xml' : null
  if (!kind) {
    return { kind: null, error: 'Choose an Apple Health .zip archive or .xml export file.' }
  }
  return file.size > 0
    ? { kind, error: null }
    : {
        kind: null,
        error: 'The selected file is empty. Choose a non-empty Apple Health .zip or .xml file.',
      }
}

function formatArchiveSummary(job: ImportJob): string | null {
  const archive = job.report?.archive
  if (!archive) return null
  const { routes_included: included, routes_saved: saved } = archive
  const counts = job.report?.counts
  if (
    typeof included !== 'boolean' ||
    !Number.isSafeInteger(saved) ||
    saved < 0 ||
    (!included && saved !== 0) ||
    saved > (counts?.['workouts'] ?? saved) ||
    saved > (counts?.['workout_routes'] ?? saved)
  )
    return null
  if (!included) return 'GPS routes were not included.'
  return saved
    ? `Saved GPS samples for ${formatDatasetCount('workouts', saved)}.`
    : 'No usable GPS routes were found in this ZIP.'
}

function ImportSummary({ job, muted = false }: { job: ImportJob; muted?: boolean }) {
  const counts = Object.entries(job.report?.counts ?? {})
    .map(([key, count]) => formatDatasetCount(key, count))
    .filter(Boolean)
  const coverage = formatCoverageRange(job.report?.coverage_start, job.report?.coverage_end)
  const archiveSummary = formatArchiveSummary(job)

  return (
    <div
      className={`mt-1.5 min-w-0 space-y-0.5 text-sm tabular-nums ${
        muted ? 'text-[#171917]' : 'text-[#0f5c52]'
      }`}
    >
      <p className="min-w-0 font-medium [overflow-wrap:anywhere]">
        {counts.length
          ? `Imported ${counts.join(' · ')}.`
          : 'Import succeeded. Counts are unavailable.'}
      </p>
      {archiveSummary ? (
        <p className="min-w-0 text-[#5c615d] [overflow-wrap:anywhere]">{archiveSummary}</p>
      ) : null}
      {coverage ? (
        <p className="min-w-0 text-[#5c615d] [overflow-wrap:anywhere]">
          Coverage {coverage.replace(/^(From|Through) /, (prefix) => prefix.toLowerCase())}.
        </p>
      ) : null}
    </div>
  )
}

export interface SettingsImportProps {
  job: ImportJob | null
  error: string | null
  discovering: boolean
  cancelling: boolean
  busy: boolean
  uploading: boolean
  reconnected: boolean
  demo: boolean
  healthBusy: boolean
  hasDataset: boolean
  onUpload: (file: File, includeRoutes?: boolean) => void
  onCancel: () => void
  onRetry: () => void
}

export function SettingsImport({
  job,
  error,
  discovering,
  cancelling,
  busy,
  uploading,
  reconnected,
  demo,
  healthBusy,
  hasDataset,
  onUpload,
  onCancel,
  onRetry,
}: SettingsImportProps) {
  const [selectedKind, setSelectedKind] = useState<ExportKind | null>(null)
  const [includeRoutes, setIncludeRoutes] = useState(false)
  const [validationError, setValidationError] = useState<string | null>(null)
  const [selectedAfterJob, setSelectedAfterJob] = useState<string | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const routesCheckboxId = useId()
  const routesHelpId = useId()

  const activeTracked = Boolean(job && isActiveImportJob(job) && busy && !discovering)
  const pollingInterrupted = Boolean(job && isActiveImportJob(job) && !busy)
  const terminalJobKey = terminalJobIdentity(job)
  const terminalJob = terminalJobKey !== null
  const pickerDisabled = busy || uploading || healthBusy || demo
  const submitDisabled = !selectedKind || pickerDisabled
  const hasSelectedFile = Boolean(selectedKind || validationError)
  const selectionStatus =
    !pickerDisabled && selectedKind ? `${selectedKind.toUpperCase()} selected` : null

  function resetSelection(clearInput = false) {
    setSelectedKind(null)
    setIncludeRoutes(false)
    setValidationError(null)
    setSelectedAfterJob(null)
    if (clearInput && fileInputRef.current) fileInputRef.current.value = ''
  }

  const resettableJob = Boolean(job && (job.state === 'succeeded' || isCancelledImportJob(job)))
  useEffect(() => {
    if (resettableJob) resetSelection(true)
  }, [job?.id, resettableJob])

  useEffect(() => {
    const input = fileInputRef.current
    if (!input) return
    const onNativeCancel = () => (input.files?.length ? setIncludeRoutes(false) : resetSelection())
    input.addEventListener('cancel', onNativeCancel)
    return () => input.removeEventListener('cancel', onNativeCancel)
  }, [demo])

  function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0] ?? null
    if (!file) return resetSelection()
    const { kind, error: problem } = validateImportFile(file)
    setIncludeRoutes(false)
    setSelectedKind(kind)
    setValidationError(problem)
    setSelectedAfterJob(terminalJobKey)
  }

  function handleSubmit() {
    if (submitDisabled) return
    const file = fileInputRef.current?.files?.[0] ?? null
    if (!file) return resetSelection()
    if (selectedKind === 'zip') {
      const routes = includeRoutes
      resetSelection(true)
      onUpload(file, routes)
      return
    }
    setValidationError(null)
    if (resettableJob) setSelectedAfterJob(null)
    onUpload(file)
  }

  if (selectedAfterJob !== null && job && selectedAfterJob !== terminalJobKey) {
    setSelectedAfterJob(null)
  }

  const showStatusCard = Boolean(job && (activeTracked || terminalJob))
  const showPreviousImport = Boolean(
    terminalJobKey && !pickerDisabled && hasSelectedFile && selectedAfterJob === terminalJobKey,
  )
  const showReplacementInStatus = Boolean(
    hasDataset && ((showStatusCard && job?.state !== 'succeeded') || pollingInterrupted),
  )
  const jobToneClass = !job
    ? ''
    : job.state === 'succeeded'
      ? showPreviousImport
        ? 'border-black/[0.08] bg-[#f7f7f5]'
        : 'border-[#c7e0db] bg-[#eef6f4]'
      : isCancelledImportJob(job)
        ? 'border-[#e5cca0] bg-[#fdf7eb]'
        : job.state === 'failed'
          ? 'border-[#ebd0d4] bg-[#fef4f5]'
          : 'border-[#c7e0db] bg-[#f7faf9]'

  const jobDotClass = !job
    ? ''
    : job.state === 'succeeded'
      ? 'bg-[#0f5c52]'
      : isCancelledImportJob(job)
        ? 'bg-[#b4690e]'
        : job.state === 'failed'
          ? 'bg-[#a62232]'
          : 'bg-[#0f5c52]'

  return (
    <div className="min-w-0 space-y-3.5">
      <h3 className="text-[1.0625rem] font-semibold tracking-[-0.01em] text-[#171917]">
        Import Apple Health data
      </h3>

      {!demo && healthBusy && (
        <p
          role="status"
          className="tti-import-notice min-w-0 rounded-xl border border-[#e5cca0] bg-[#fdf7eb] px-3.5 py-2.5 text-sm text-[#6a460b] [overflow-wrap:anywhere]"
        >
          Wait for health data removal to finish before starting an import.
        </p>
      )}

      {discovering ? (
        <p role="status" className="min-w-0 text-sm text-[#5c615d] [overflow-wrap:anywhere]">
          Checking active imports…
        </p>
      ) : null}

      {uploading && !job ? (
        <p
          role="status"
          className="tti-import-notice min-w-0 rounded-xl border border-[#c7e0db] bg-[#eef6f4] px-3.5 py-2.5 text-sm font-medium text-[#0f5c52] [overflow-wrap:anywhere]"
        >
          Uploading file…
        </p>
      ) : null}

      {showStatusCard && job ? (
        <div className="min-w-0 space-y-1.5">
          {showPreviousImport ? (
            <p className="min-w-0 text-xs font-medium text-[#5c615d] [overflow-wrap:anywhere]">
              Previous import
            </p>
          ) : null}
          <div
            className={`tti-import-notice min-w-0 rounded-xl border p-3.5 ${jobToneClass}`}
            role="status"
          >
            <p className="flex min-w-0 items-center gap-2 text-sm font-semibold text-[#171917]">
              <span className={`size-2 shrink-0 rounded-full ${jobDotClass}`} aria-hidden="true" />
              <span className="min-w-0 break-words [overflow-wrap:anywhere]">
                {job.filename} · {jobStateLabel(job)}
              </span>
            </p>
            {activeTracked && (
              <p className="mt-1.5 min-w-0 text-sm leading-[1.45] text-[#5c615d] [overflow-wrap:anywhere]">
                {reconnected
                  ? 'Reconnected to an active import. Staging and validating locally.'
                  : job.state === 'queued'
                    ? 'Queued for local staging and validation.'
                    : 'Staging and validating locally.'}
              </p>
            )}
            {job.error ? (
              <p className="mt-1.5 min-w-0 [overflow-wrap:anywhere] text-sm leading-[1.45] text-[#5c615d]">
                {job.error}
              </p>
            ) : null}
            {hasDataset && job.state !== 'succeeded' ? (
              <p className="mt-1.5 min-w-0 text-[0.8125rem] leading-[1.45] text-[#5c615d] [overflow-wrap:anywhere]">
                A new import replaces active data only when successful.
              </p>
            ) : null}
            {activeTracked ? (
              <button
                type="button"
                onClick={onCancel}
                disabled={cancelling || demo}
                className="tti-import-notice-action mt-2.5 inline-flex min-h-11 max-w-full items-center justify-center rounded-xl border border-black/15 bg-white px-4 py-2 text-center text-sm font-semibold text-[#171917] shadow-sm [overflow-wrap:anywhere] hover:bg-[#f4f5f3] disabled:cursor-not-allowed disabled:opacity-50"
              >
                {cancelling ? 'Cancelling…' : 'Cancel import'}
              </button>
            ) : null}
            {job.state === 'succeeded' ? (
              <ImportSummary job={job} muted={showPreviousImport} />
            ) : null}
          </div>
        </div>
      ) : null}

      {pollingInterrupted || error ? (
        <div
          role="alert"
          className="tti-import-notice min-w-0 space-y-2 rounded-xl border border-[#ebd0d4] bg-[#fef4f5] px-3.5 py-3 text-sm text-[#7c1925]"
        >
          {pollingInterrupted && job ? (
            <p className="min-w-0 [overflow-wrap:anywhere] font-semibold">
              {job.filename} · Status unknown
            </p>
          ) : null}
          <p className="min-w-0 leading-[1.45] [overflow-wrap:anywhere]">
            {error ??
              'Import status is unknown or interrupted. Check active imports before retrying.'}
          </p>
          {hasDataset && pollingInterrupted && !showStatusCard ? (
            <p className="min-w-0 text-[0.8125rem] leading-[1.45] text-[#7c1925] [overflow-wrap:anywhere]">
              A new import replaces active data only when successful.
            </p>
          ) : null}
          <button
            type="button"
            onClick={onRetry}
            disabled={discovering}
            className="tti-import-notice-action inline-flex min-h-11 max-w-full items-center justify-center rounded-xl border border-[#dfb4ba] bg-white px-3.5 py-2 text-center text-sm font-semibold text-[#7c1925] [overflow-wrap:anywhere] hover:bg-[#fbe8ea] disabled:opacity-50"
          >
            Check active imports
          </button>
        </div>
      ) : null}

      {demo ? (
        <>
          <p className="tti-import-notice min-w-0 rounded-xl border border-black/[0.08] bg-[#f7f7f5] px-3.5 py-3 text-sm leading-[1.45] text-[#5c615d] [overflow-wrap:anywhere]">
            Imports are disabled in the synthetic demo. Run tti locally to upload an Apple Health
            ZIP or unpacked{' '}
            <code className="rounded bg-white px-1.5 py-0.5 font-mono text-xs text-[#171917]">
              export.xml
            </code>{' '}
            file.
          </p>
          <p className="text-[0.8125rem] leading-[1.45] text-[#5c615d]">
            {IPHONE_EXPORT_INSTRUCTION}
          </p>
        </>
      ) : (
        <div className="tti-settings-import min-w-0 space-y-3">
          {!hasDataset && !activeTracked && (
            <p className="text-[0.875rem] leading-[1.45] text-[#5c615d]">
              {IPHONE_EXPORT_INSTRUCTION}
            </p>
          )}

          <div className="min-w-0">
            <div className="tti-import-picker relative min-w-0">
              <input
                ref={fileInputRef}
                type="file"
                accept=".zip,.xml,application/zip,application/xml,text/xml"
                aria-label="Apple Health export file"
                disabled={pickerDisabled}
                onClick={() => {
                  if (!pickerDisabled) resetSelection(true)
                }}
                onChange={handleFileChange}
                className={`tti-import-picker-input block min-h-11 w-full max-w-full min-w-0 cursor-pointer border disabled:cursor-not-allowed disabled:opacity-60 ${
                  hasSelectedFile ? 'tti-import-picker-input--selected' : ''
                }`}
              />
              <span
                aria-hidden="true"
                className="tti-import-picker-face pointer-events-none hidden min-h-11 w-full items-center justify-center rounded-xl border px-3 py-2 text-center text-sm font-semibold [overflow-wrap:anywhere]"
              >
                {hasSelectedFile ? 'Change file' : 'Choose file'}
              </span>
            </div>
            <p
              aria-live="polite"
              aria-atomic="true"
              className={
                selectionStatus
                  ? 'mt-1.5 min-w-0 text-sm font-medium text-[#0f5c52] [overflow-wrap:anywhere]'
                  : 'sr-only'
              }
            >
              {selectionStatus ?? ''}
            </p>
          </div>

          {validationError && (
            <p
              role="alert"
              className="tti-import-notice min-w-0 [overflow-wrap:anywhere] rounded-xl border border-[#ebd0d4] bg-[#fef4f5] px-3.5 py-2.5 text-sm text-[#7c1925]"
            >
              {validationError}
            </p>
          )}

          {!activeTracked && (
            <>
              {selectedKind === 'zip' && (
                <div className="tti-import-routes-box rounded-xl border border-black/[0.08] bg-[#f7f7f5] px-3.5 py-0.5">
                  <label
                    htmlFor={routesCheckboxId}
                    className="flex min-h-11 cursor-pointer items-start gap-2.5 py-3 text-sm font-medium text-[#171917]"
                  >
                    <input
                      id={routesCheckboxId}
                      type="checkbox"
                      checked={includeRoutes}
                      disabled={pickerDisabled}
                      aria-describedby={routesHelpId}
                      onChange={(event) => setIncludeRoutes(event.target.checked)}
                      className="mt-0.5 size-4 shrink-0 cursor-pointer accent-[#0f5c52] disabled:cursor-not-allowed"
                    />
                    <span className="min-w-0 [overflow-wrap:anywhere]">Include GPS routes</span>
                  </label>
                  <p
                    id={routesHelpId}
                    className="tti-import-routes-help min-w-0 pb-2.5 pl-6 text-[0.8125rem] leading-[1.45] text-[#5c615d] [overflow-wrap:anywhere]"
                  >
                    Saves up to 500 locations per workout in your local health database, with
                    elevation and elapsed time when available. Raw GPX files are not retained.
                  </p>
                </div>
              )}

              <div className="min-w-0 space-y-1.5 text-[0.875rem] leading-[1.45] text-[#5c615d] [overflow-wrap:anywhere]">
                {selectedKind !== 'zip' && (
                  <p>
                    {selectedKind === 'xml'
                      ? 'Use the original ZIP to include GPS routes.'
                      : 'Choose an Apple Health ZIP or XML file. Use the original ZIP to include GPS routes.'}
                  </p>
                )}
                <p>
                  Your browser sends a copy of the selected file to the computer running Talk to It.
                  {selectedKind === 'zip'
                    ? ' The whole ZIP is sent even when GPS routes are off.'
                    : ''}
                </p>
                {hasDataset && !showReplacementInStatus && (
                  <p>A new import replaces active data only when successful.</p>
                )}
              </div>

              <button
                type="button"
                onClick={handleSubmit}
                disabled={submitDisabled}
                className="tti-import-submit inline-flex min-h-11 w-full items-center justify-center rounded-xl bg-[#0f5c52] px-4 py-2.5 text-center text-[0.9375rem] font-semibold text-white shadow-sm [overflow-wrap:anywhere] hover:bg-[#0c4a42] disabled:cursor-not-allowed disabled:border disabled:border-black/[0.12] disabled:bg-[#eff0ed] disabled:text-[#5c615d] disabled:shadow-none sm:w-auto"
              >
                {uploading ? 'Importing…' : 'Import health data'}
              </button>

              {hasDataset && (
                <p className="text-[0.8125rem] leading-[1.45] text-[#5c615d]">
                  {IPHONE_EXPORT_INSTRUCTION}
                </p>
              )}
            </>
          )}
        </div>
      )}

      <div className="tti-settings-disclosure-group min-w-0">
        {!demo && (
          <details className="group min-w-0">
            <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-2 text-sm font-medium text-[#171917] [&::-webkit-details-marker]:hidden">
              <span className="min-w-0 break-words [overflow-wrap:anywhere]">
                File limits &amp; cleanup
              </span>
              <SettingsChevron />
            </summary>
            <div className="min-w-0 space-y-2 text-sm text-[#5c615d] [overflow-wrap:anywhere]">
              <p>
                The upload and the unpacked{' '}
                <code className="rounded bg-white px-1 py-0.5 font-mono text-xs text-[#171917]">
                  export.xml
                </code>{' '}
                each have a 2 GiB limit by default. After processing, the app removes its temporary
                copies. Your original file stays unchanged.
              </p>
            </div>
          </details>
        )}

        <details className="group min-w-0">
          <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-2 text-sm font-medium text-[#171917] [&::-webkit-details-marker]:hidden">
            <span className="min-w-0 break-words [overflow-wrap:anywhere]">
              Need GPS workout route maps?
            </span>
            <SettingsChevron />
          </summary>
          <div className="min-w-0 space-y-2 text-sm text-[#5c615d] [overflow-wrap:anywhere]">
            <p>
              Standalone XML uploads do not include companion GPX files. Upload the original ZIP
              with GPS routes enabled, or keep companion folders alongside the unpacked export and
              run the local import command.
            </p>
            <code className="block max-w-full break-all rounded-lg border border-black/[0.08] bg-white px-2.5 py-2 font-mono text-xs text-[#171917]">
              make ingest EXPORT_PATH=/path/to/apple_health_export/export.xml
            </code>
          </div>
        </details>
      </div>
    </div>
  )
}
