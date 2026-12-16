import { act, renderHook, waitFor } from '@testing-library/react'
import * as api from '@/api/diagnostics'
import { useDiagnosticsData } from '@/components/diagnostics-data'

vi.mock('@/api/diagnostics')

const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
const SUMMARY: api.DiagnosticsSummary = {
  total_events: 4,
  by_category: {} as api.DiagnosticsSummary['by_category'],
  status_counts: { ok: 4 },
  cache: { hits: 1, misses: 1, hit_rate: 0.5 },
  cache_outcomes: { cached: 1 },
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

beforeEach(() => {
  vi.mocked(api.fetchDiagnosticsEvents).mockResolvedValue({ count: 0, events: [] })
})

afterEach(() => {
  vi.clearAllMocks()
  if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard)
  else Reflect.deleteProperty(navigator, 'clipboard')
})

describe('useDiagnosticsData', () => {
  it('holds the clear lock across DELETE and post-clear reread after evicting stale data', async () => {
    const deleteReq = deferred<number>()
    const reloadSummary = deferred<api.DiagnosticsSummary>()
    vi.mocked(api.fetchDiagnosticsSummary)
      .mockResolvedValueOnce(SUMMARY)
      .mockReturnValueOnce(reloadSummary.promise)
    vi.mocked(api.clearDiagnostics).mockReturnValueOnce(deleteReq.promise)

    const { result } = renderHook(() => useDiagnosticsData(25))
    await waitFor(() => expect(result.current.pendingOp).toBeNull())
    expect(api.fetchDiagnosticsEvents).toHaveBeenCalledWith(undefined, 25)

    const onCleared = vi.fn()
    let clearTask!: Promise<void>
    await act(async () => result.current.confirmClear(onCleared))
    expect(api.clearDiagnostics).not.toHaveBeenCalled()
    act(() => {
      expect(result.current.startClear()).toBe(true)
    })
    act(() => {
      clearTask = result.current.confirmClear(onCleared)
    })

    await act(async () => deleteReq.resolve(4))
    expect(result.current).toMatchObject({ summary: null, events: null, pendingOp: 'clear' })
    expect(result.current.cancelClear()).toBe(false)
    expect(result.current.dismissExport()).toBe(false)
    await act(async () => {
      await Promise.all([result.current.refresh(), result.current.exportRedacted()])
    })
    expect(api.fetchDiagnosticsSummary).toHaveBeenCalledTimes(2)
    expect(api.exportDiagnostics).not.toHaveBeenCalled()

    await act(async () => {
      reloadSummary.reject(new Error('Diagnostics request failed: 500'))
      await clearTask
    })
    expect(result.current).toMatchObject({
      pendingOp: null,
      summary: null,
      clearedReloadFailed: true,
    })
    expect(onCleared).toHaveBeenCalledWith({ status: 'cleared', summaryOk: false, eventsOk: true })
  })

  it('ignores a stale copy settling during a newer pending export without unlocking it', async () => {
    const staleCopy = deferred<void>()
    const nextExport = deferred<{ redacted: boolean; export: api.DiagnosticsSummary }>()
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockReturnValueOnce(staleCopy.promise) },
    })
    vi.mocked(api.fetchDiagnosticsSummary).mockResolvedValue(SUMMARY)
    vi.mocked(api.exportDiagnostics)
      .mockResolvedValueOnce({ redacted: true, export: SUMMARY })
      .mockReturnValueOnce(nextExport.promise)

    const { result } = renderHook(() => useDiagnosticsData(50))
    await waitFor(() => expect(result.current.pendingOp).toBeNull())
    await act(async () => result.current.exportRedacted())

    const onStaleCopy = vi.fn()
    const onNextExport = vi.fn()
    let copyTask!: Promise<void>
    let exportTask!: Promise<void>
    act(() => {
      copyTask = result.current.copyExport(onStaleCopy)
    })
    act(() => {
      expect(result.current.dismissExport()).toBe(true)
      exportTask = result.current.exportRedacted(onNextExport)
    })

    await act(async () => {
      staleCopy.resolve()
      await copyTask
    })
    expect(onStaleCopy).not.toHaveBeenCalled()
    expect(result.current).toMatchObject({ pendingOp: 'export', copyStatus: 'idle' })
    await act(async () => result.current.refresh())
    expect(api.fetchDiagnosticsSummary).toHaveBeenCalledTimes(1)

    await act(async () => {
      nextExport.resolve({ redacted: true, export: SUMMARY })
      await exportTask
    })
    expect(result.current.pendingOp).toBeNull()
    expect(onNextExport).toHaveBeenCalledWith('exported')
  })
})
