import type { Ref } from 'react'
import { useId } from 'react'
import type { CopyStatus } from '@/components/diagnostics-data'
import { FOCUS_RING } from '@/components/diagnostics-tables'
import './diagnostics-view.css'

export type { CopyStatus }

interface DiagnosticsExportPanelProps {
  exportedJson: string
  copyStatus: CopyStatus
  disabled: boolean
  copyButtonRef?: Ref<HTMLButtonElement>
  manualTextareaRef?: Ref<HTMLTextAreaElement>
  onCopy: (origin: HTMLButtonElement) => void
  onDismiss: (origin: HTMLButtonElement) => void
}

export function DiagnosticsExportPanel({
  exportedJson,
  copyStatus,
  disabled,
  copyButtonRef,
  manualTextareaRef,
  onCopy,
  onDismiss,
}: DiagnosticsExportPanelProps) {
  const headingId = useId()

  return (
    <section aria-labelledby={headingId} className="tti-diag-export">
      <div className="tti-diag-export-head">
        <div className="tti-diag-title-group">
          <h3 id={headingId} className="tti-diag-export-title">
            Redacted JSON export
          </h3>
          <p className="tti-diag-export-note">
            Summary aggregates only. Event rows, prompts, health values, routes, and file paths are
            excluded.
          </p>
        </div>
        <div className="tti-diag-actions">
          <button
            ref={copyButtonRef}
            type="button"
            onClick={(event) => onCopy(event.currentTarget)}
            disabled={disabled || copyStatus === 'copying'}
            className={`tti-diag-btn tti-diag-btn-primary ${FOCUS_RING}`}
          >
            {copyStatus === 'copying' ? 'Copying…' : 'Copy JSON'}
          </button>
          <button
            type="button"
            onClick={(event) => onDismiss(event.currentTarget)}
            disabled={disabled}
            className={`tti-diag-btn tti-diag-btn-neutral ${FOCUS_RING}`}
          >
            Hide
          </button>
        </div>
      </div>

      {copyStatus === 'copied' ? (
        <p role="status" className="tti-diag-export-status tti-diag-export-status-ok">
          <svg
            aria-hidden="true"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className="tti-diag-export-check"
          >
            <path d="M3.5 8.5 6.5 11.5 12.5 5" />
          </svg>
          <span>Copied redacted JSON to clipboard.</span>
        </p>
      ) : null}

      {copyStatus === 'manual' ? (
        <div className="tti-diag-export-manual">
          <p role="status" className="tti-diag-export-status tti-diag-export-status-warn">
            Clipboard access is unavailable. Select and copy the redacted JSON manually below.
          </p>
          <textarea
            ref={manualTextareaRef}
            readOnly
            aria-label="Redacted JSON for manual copy"
            value={exportedJson}
            rows={10}
            onFocus={(event) => event.currentTarget.select()}
            onClick={(event) => event.currentTarget.select()}
            className={`tti-diag-code-block ${FOCUS_RING}`}
          />
        </div>
      ) : (
        <pre
          tabIndex={0}
          aria-label="Redacted diagnostics JSON preview"
          className={`tti-diag-code-block ${FOCUS_RING}`}
        >
          {exportedJson}
        </pre>
      )}
    </section>
  )
}
