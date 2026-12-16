import { useCallback, useEffect, useRef, useState } from 'react'
import {
  clearDiagnostics,
  exportDiagnostics,
  fetchDiagnosticsEvents,
  fetchDiagnosticsSummary,
  type DiagnosticsEventsResponse,
  type DiagnosticsSummary,
} from '@/api/diagnostics'
import { formatSafeDiagnosticsError, sanitizeRedactedExport } from '@/components/diagnostics-format'

type ActiveRequest = { kind: 'refresh' | 'export' | 'copy' | 'clear' }
type LoadOutcome = { summaryOk: boolean; eventsOk: boolean }
type ClearOutcome = ({ status: 'cleared' } & LoadOutcome) | { status: 'clear-failed' }
type CopyOutcome = 'copied' | 'manual'
export type CopyStatus = 'idle' | 'copying' | CopyOutcome

const EMPTY_SNAPSHOT = {
  summary: null as DiagnosticsSummary | null,
  events: null as DiagnosticsEventsResponse | null,
  summaryError: null as string | null,
  eventsError: null as string | null,
  clearedReloadFailed: false,
}
const IDLE_EXPORT = {
  exportedJson: null as string | null,
  exportError: null as string | null,
  copyResult: 'idle' as Exclude<CopyStatus, 'copying'>,
}
const IDLE_CLEAR = {
  confirmingClear: false,
  clearError: null as string | null,
  clearNotice: null as string | null,
}
const INITIAL_STATE = { ...EMPTY_SNAPSHOT, ...IDLE_EXPORT, ...IDLE_CLEAR }
type DiagnosticsState = typeof INITIAL_STATE

async function fetchSnapshot(eventsLimit: number, afterClear = false) {
  const [summaryRes, eventsRes] = await Promise.allSettled([
    fetchDiagnosticsSummary(),
    fetchDiagnosticsEvents(undefined, eventsLimit),
  ])
  const summaryOk = summaryRes.status === 'fulfilled'
  const eventsOk = eventsRes.status === 'fulfilled'
  return {
    outcome: { summaryOk, eventsOk },
    apply: (prev: DiagnosticsState): DiagnosticsState => ({
      ...prev,
      summary: summaryOk ? summaryRes.value : prev.summary,
      events: eventsOk ? eventsRes.value : prev.events,
      summaryError: summaryOk
        ? null
        : formatSafeDiagnosticsError(summaryRes.reason, 'Could not load local diagnostics.', {
            preserveSummaryHttpStatus: true,
          }),
      eventsError: eventsOk
        ? null
        : formatSafeDiagnosticsError(
            eventsRes.reason,
            afterClear
              ? 'Local diagnostics were cleared, but recent local events could not be reloaded.'
              : 'Could not load recent local events.',
          ),
      clearedReloadFailed: !summaryOk && (afterClear || prev.clearedReloadFailed),
    }),
  }
}

export function useDiagnosticsData(eventsLimit: number) {
  const [pendingOp, setPendingOp] = useState<ActiveRequest['kind'] | null>('refresh')
  const [state, setState] = useState(INITIAL_STATE)
  const activeRef = useRef<ActiveRequest | null>(null)
  const patch = useCallback((next: Partial<DiagnosticsState>) => {
    setState((prev) => ({ ...prev, ...next }))
  }, [])

  // The ref locks immediately, before React disables buttons. Only the same request
  // may release it, even if another copy has started since the preview was hidden.
  const begin = useCallback((kind: ActiveRequest['kind']) => {
    if (activeRef.current) return null
    const request = { kind }
    activeRef.current = request
    setPendingOp(kind)
    return request
  }, [])

  const finish = useCallback((request: ActiveRequest) => {
    if (activeRef.current !== request) return false
    activeRef.current = null
    setPendingOp(null)
    return true
  }, [])

  const refresh = useCallback(
    async (onSettled?: (outcome: LoadOutcome) => void) => {
      const request = begin('refresh')
      if (!request) return
      patch({ ...IDLE_EXPORT, ...IDLE_CLEAR })
      const loaded = await fetchSnapshot(eventsLimit)
      if (!finish(request)) return
      setState(loaded.apply)
      onSettled?.(loaded.outcome)
    },
    [begin, eventsLimit, finish, patch],
  )

  useEffect(() => {
    void refresh()
    return () => {
      activeRef.current = null
    }
  }, [refresh])

  async function exportRedacted(onSettled?: (outcome: 'exported' | 'failed') => void) {
    const request = begin('export')
    if (!request) return
    patch(IDLE_EXPORT)
    let exportedJson: string | null = null
    let exportError: string | null = null
    try {
      const res = sanitizeRedactedExport(await exportDiagnostics())
      if (res.ok) {
        exportedJson = res.json
      } else {
        exportError =
          res.reason === 'not_redacted'
            ? 'Export blocked: response did not confirm redaction.'
            : 'Export blocked: response did not match the redacted summary format.'
      }
    } catch (error: unknown) {
      exportError = formatSafeDiagnosticsError(
        error,
        'Could not export redacted diagnostics. Try again.',
      )
    }
    if (!finish(request)) return
    patch({ exportedJson, exportError })
    onSettled?.(exportedJson !== null ? 'exported' : 'failed')
  }

  async function copyExport(onSettled?: (outcome: CopyOutcome) => void) {
    if (!state.exportedJson) return
    const request = begin('copy')
    if (!request) return
    let copyResult: CopyOutcome
    try {
      // Access to the clipboard itself can throw, as can the write.
      await navigator.clipboard.writeText(state.exportedJson)
      copyResult = 'copied'
    } catch {
      copyResult = 'manual'
    }
    if (!finish(request)) return
    patch({ copyResult })
    onSettled?.(copyResult)
  }

  function dismissExport() {
    const active = activeRef.current
    if (active && active.kind !== 'copy') return false
    if (active) finish(active)
    patch(IDLE_EXPORT)
    return true
  }

  function startClear() {
    if (activeRef.current !== null) return false
    patch({ confirmingClear: true, clearError: null })
    return true
  }

  function cancelClear() {
    if (activeRef.current?.kind === 'clear') return false
    patch({ confirmingClear: false, clearError: null })
    return true
  }

  async function confirmClear(onSettled?: (outcome: ClearOutcome) => void) {
    if (!state.confirmingClear) return
    const request = begin('clear')
    if (!request) return
    patch({ ...IDLE_EXPORT, clearError: null, clearNotice: null })
    try {
      await clearDiagnostics()
    } catch (error: unknown) {
      if (!finish(request)) return
      const clearError = formatSafeDiagnosticsError(
        error,
        'Could not clear local diagnostics. Refresh to check current events.',
      )
      patch({ ...IDLE_CLEAR, clearError })
      onSettled?.({ status: 'clear-failed' })
      return
    }
    if (activeRef.current !== request) return
    // Evict old data immediately so deleted rows/counts never linger on reload failure.
    patch({ ...EMPTY_SNAPSHOT, ...IDLE_CLEAR, clearNotice: 'Local diagnostics were cleared.' })
    const reload = await fetchSnapshot(eventsLimit, true)
    if (!finish(request)) return
    setState(reload.apply)
    onSettled?.({ status: 'cleared', ...reload.outcome })
  }

  const { copyResult, ...data } = state
  const copyStatus: CopyStatus = pendingOp === 'copy' ? 'copying' : copyResult
  return {
    ...data,
    pendingOp,
    copyStatus,
    refresh,
    exportRedacted,
    copyExport,
    dismissExport,
    startClear,
    cancelClear,
    confirmClear,
  }
}
