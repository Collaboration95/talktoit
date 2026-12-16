import { StrictMode } from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import { DiagnosticsView } from '@/components/diagnostics-view'

const server = setupServer()
const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard')

function setMockClipboard(value: { writeText?: (text: string) => Promise<void> } | undefined) {
  Object.defineProperty(navigator, 'clipboard', {
    value,
    configurable: true,
    writable: true,
  })
}

function restoreClipboard() {
  if (originalClipboardDescriptor) {
    Object.defineProperty(navigator, 'clipboard', originalClipboardDescriptor)
  } else {
    Reflect.deleteProperty(navigator as unknown as Record<string, unknown>, 'clipboard')
  }
}

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason?: unknown) => void
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const SUMMARY = {
  total_events: 4,
  by_category: {
    chat: { count: 2, mean_duration_ms: 20, p95_duration_ms: 25 },
    panel: { count: 2, mean_duration_ms: null, p95_duration_ms: null },
  },
  status_counts: { ok: 3, empty: 1 },
  cache: { hits: 1, misses: 1, hit_rate: 0.5 },
  cache_outcomes: { cached: 1, deterministic_local: 1 },
}

const EMPTY_SUMMARY = {
  total_events: 0,
  by_category: {},
  status_counts: {},
  cache: { hits: 0, misses: 0, hit_rate: null },
  cache_outcomes: {},
}

const EVENTS = {
  count: 2,
  events: [
    {
      id: 'de_1',
      category: 'chat',
      name: 'chat_request',
      status: 'ok',
      duration_ms: 20,
      counts: {},
      meta: { plan_mode: 'local' },
      created_at: '2026-08-05T00:00:00+00:00',
    },
    {
      id: 'de_2',
      category: 'panel',
      name: 'panel:steps',
      status: 'empty',
      duration_ms: null,
      counts: {},
      meta: { panel_name: 'steps' },
      created_at: '2026-08-05T00:00:01+00:00',
    },
  ],
}

beforeAll(() => server.listen({ onUnhandledRequest: 'error' }))
afterEach(() => {
  server.resetHandlers()
  restoreClipboard()
})
afterAll(() => server.close())

describe('DiagnosticsView refresh, partial errors, and recovery', () => {
  it('recovers from an initial API failure via Retry', async () => {
    let attempt = 0
    server.use(
      http.get('/api/diagnostics', () => {
        attempt += 1
        if (attempt === 1) return HttpResponse.json({}, { status: 500 })
        return HttpResponse.json(SUMMARY)
      }),
      http.get('/api/diagnostics/events', () => {
        if (attempt === 1) return HttpResponse.json({}, { status: 500 })
        return HttpResponse.json(EVENTS)
      }),
    )

    render(<DiagnosticsView />)
    await waitFor(() =>
      expect(screen.getByText('Diagnostics request failed: 500')).toBeInTheDocument(),
    )

    await userEvent.click(screen.getByRole('button', { name: /retry/i }))
    await waitFor(() => expect(screen.getByText('4')).toBeInTheDocument())
    expect(screen.getByText('chat_request')).toBeInTheDocument()
  })

  it('shows an honest stale snapshot banner when refresh fails and recovers on retry', async () => {
    let summaryCalls = 0
    server.use(
      http.get('/api/diagnostics', () => {
        summaryCalls += 1
        if (summaryCalls === 1) return HttpResponse.json(SUMMARY)
        if (summaryCalls === 2) return HttpResponse.json({}, { status: 503 })
        return HttpResponse.json({ ...SUMMARY, total_events: 9 })
      }),
      http.get('/api/diagnostics/events', () => HttpResponse.json(EVENTS)),
    )

    render(<DiagnosticsView />)
    await waitFor(() => expect(screen.getByText('4')).toBeInTheDocument())

    await userEvent.click(screen.getByRole('button', { name: /^refresh$/i }))
    await waitFor(() =>
      expect(screen.getByText('Diagnostics request failed: 503')).toBeInTheDocument(),
    )
    expect(
      screen.getByText(/showing the previous summary because the refresh failed/i),
    ).toBeInTheDocument()
    expect(screen.getByText('4')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: /^retry$/i }))
    await waitFor(() => expect(screen.getByText('9')).toBeInTheDocument())
    expect(screen.queryByText(/previous summary/i)).not.toBeInTheDocument()
  })

  it('never combines stale rows or a stale summary with fresh counts after a partial refresh', async () => {
    server.use(
      http.get('/api/diagnostics', () => HttpResponse.json(SUMMARY)),
      http.get('/api/diagnostics/events', () => HttpResponse.json(EVENTS)),
    )
    render(<DiagnosticsView />)
    await screen.findByText('chat_request')
    const recent = within(screen.getByRole('region', { name: 'Recent local events' }))
    const refresh = screen.getByRole('button', { name: 'Refresh' })

    server.use(
      http.get('/api/diagnostics', () => HttpResponse.json(EMPTY_SUMMARY)),
      http.get('/api/diagnostics/events', () => HttpResponse.json({}, { status: 503 })),
    )
    await userEvent.click(refresh)
    expect(await recent.findByText(/previously loaded rows/i)).toBeInTheDocument()
    expect(recent.getByText('chat_request')).toBeInTheDocument()
    expect(recent.queryByText(/retained|latest/i)).not.toBeInTheDocument()

    server.use(
      http.get('/api/diagnostics', () => HttpResponse.json({}, { status: 503 })),
      http.get('/api/diagnostics/events', () => HttpResponse.json({ count: 0, events: [] })),
    )
    await userEvent.click(refresh)
    expect(await recent.findByText('No recent events returned.')).toBeInTheDocument()
    expect(recent.queryByText(/no events recorded yet|retained/i)).not.toBeInTheDocument()

    server.use(http.get('/api/diagnostics', () => HttpResponse.json(EMPTY_SUMMARY)))
    await userEvent.click(refresh)
    expect(await recent.findByText('No events recorded yet.')).toBeInTheDocument()
  })

  it('keeps the summary visible when recent events fail and recovers on retry', async () => {
    let eventsCalls = 0
    server.use(
      http.get('/api/diagnostics', () => HttpResponse.json(SUMMARY)),
      http.get('/api/diagnostics/events', () => {
        eventsCalls += 1
        if (eventsCalls === 1) {
          return HttpResponse.json(
            { detail: 'secret events failure /private/path' },
            { status: 500 },
          )
        }
        return HttpResponse.json(EVENTS)
      }),
    )

    render(<DiagnosticsView />)
    await waitFor(() => expect(screen.getByText('4')).toBeInTheDocument())
    expect(screen.getByText('Could not load recent local events.')).toBeInTheDocument()
    expect(document.body.textContent ?? '').not.toContain('/private/path')
    expect(screen.queryByText(/no events recorded yet/i)).not.toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: /^retry$/i }))
    await waitFor(() => expect(screen.getByText('chat_request')).toBeInTheDocument())
  })
})

describe('DiagnosticsView explicit export and clipboard copy', () => {
  it('exports only on explicit click, enforces redaction, strips extras, and copies on user click', async () => {
    let exportCalls = 0
    const writeText = vi.fn<(_: string) => Promise<void>>().mockResolvedValue(undefined)
    setMockClipboard({ writeText })

    server.use(
      http.get('/api/diagnostics', () => HttpResponse.json(SUMMARY)),
      http.get('/api/diagnostics/events', () => HttpResponse.json(EVENTS)),
      http.post('/api/diagnostics/export', async ({ request }) => {
        exportCalls += 1
        expect(await request.json()).toEqual({ confirmed: true })
        return HttpResponse.json({
          redacted: true,
          exported_at: '2026-08-05T00:00:00+00:00',
          export: {
            ...SUMMARY,
            events: EVENTS.events,
            private_extra: 'do-not-leak',
          },
        })
      }),
    )

    render(<DiagnosticsView />)
    await waitFor(() => expect(screen.getByText('4')).toBeInTheDocument())
    expect(exportCalls).toBe(0)
    expect(writeText).not.toHaveBeenCalled()

    await userEvent.click(screen.getByRole('button', { name: /export redacted json/i }))
    const preview = await screen.findByLabelText('Redacted diagnostics JSON preview')
    expect(exportCalls).toBe(1)
    expect(preview.textContent).not.toContain('do-not-leak')
    expect(preview.textContent).not.toContain('de_1')
    expect(JSON.parse(preview.textContent ?? '')).toEqual(SUMMARY)
    expect(writeText).not.toHaveBeenCalled()

    await userEvent.click(screen.getByRole('button', { name: /copy json/i }))
    await waitFor(() =>
      expect(screen.getByText(/copied redacted json to clipboard/i)).toBeInTheDocument(),
    )
    expect(writeText).toHaveBeenCalledTimes(1)
    expect(JSON.parse(writeText.mock.calls[0]?.[0] ?? '')).toEqual(SUMMARY)
  })

  it('blocks export preview when redacted is not true', async () => {
    server.use(
      http.get('/api/diagnostics', () => HttpResponse.json(SUMMARY)),
      http.get('/api/diagnostics/events', () => HttpResponse.json(EVENTS)),
      http.post('/api/diagnostics/export', () =>
        HttpResponse.json({ redacted: false, export: SUMMARY }),
      ),
    )

    render(<DiagnosticsView />)
    await waitFor(() => expect(screen.getByText('4')).toBeInTheDocument())

    await userEvent.click(screen.getByRole('button', { name: /export redacted json/i }))
    await waitFor(() =>
      expect(
        screen.getByText('Export blocked: response did not confirm redaction.'),
      ).toBeInTheDocument(),
    )
    expect(screen.queryByLabelText('Redacted diagnostics JSON preview')).not.toBeInTheDocument()
  })

  it('falls back to selectable readonly manual-copy text when clipboard write is denied', async () => {
    const writeText = vi.fn<(_: string) => Promise<void>>().mockRejectedValue(new Error('Denied'))
    setMockClipboard({ writeText })

    server.use(
      http.get('/api/diagnostics', () => HttpResponse.json(SUMMARY)),
      http.get('/api/diagnostics/events', () => HttpResponse.json(EVENTS)),
      http.post('/api/diagnostics/export', () =>
        HttpResponse.json({ redacted: true, export: SUMMARY }),
      ),
    )

    render(<DiagnosticsView />)
    await waitFor(() => expect(screen.getByText('4')).toBeInTheDocument())

    await userEvent.click(screen.getByRole('button', { name: /export redacted json/i }))
    await screen.findByLabelText('Redacted diagnostics JSON preview')

    await userEvent.click(screen.getByRole('button', { name: /copy json/i }))
    const manualBox = await screen.findByLabelText<HTMLTextAreaElement>(
      'Redacted JSON for manual copy',
    )
    expect(manualBox).toHaveAttribute('readonly')
    expect(JSON.parse(manualBox.value)).toEqual(SUMMARY)
    expect(screen.getByText(/clipboard access is unavailable/i)).toBeInTheDocument()
  })

  it('falls back to manual-copy recovery when clipboard API is unsupported', async () => {
    setMockClipboard(undefined)

    server.use(
      http.get('/api/diagnostics', () => HttpResponse.json(SUMMARY)),
      http.get('/api/diagnostics/events', () => HttpResponse.json(EVENTS)),
      http.post('/api/diagnostics/export', () =>
        HttpResponse.json({ redacted: true, export: SUMMARY }),
      ),
    )

    render(<DiagnosticsView />)
    await waitFor(() => expect(screen.getByText('4')).toBeInTheDocument())

    await userEvent.click(screen.getByRole('button', { name: /export redacted json/i }))
    await screen.findByLabelText('Redacted diagnostics JSON preview')

    await userEvent.click(screen.getByRole('button', { name: /copy json/i }))
    const manualBox = await screen.findByLabelText<HTMLTextAreaElement>(
      'Redacted JSON for manual copy',
    )
    expect(manualBox).toHaveAttribute('readonly')
    expect(JSON.parse(manualBox.value)).toEqual(SUMMARY)
  })
})

describe('DiagnosticsView clear confirmation, errors, and reload failure', () => {
  it('cancels clear confirmation without sending DELETE', async () => {
    let deleteCalls = 0
    server.use(
      http.get('/api/diagnostics', () => HttpResponse.json(SUMMARY)),
      http.get('/api/diagnostics/events', () => HttpResponse.json(EVENTS)),
      http.delete('/api/diagnostics', () => {
        deleteCalls += 1
        return HttpResponse.json({ cleared: 4 })
      }),
    )

    render(<DiagnosticsView />)
    await waitFor(() => expect(screen.getByText('4')).toBeInTheDocument())

    await userEvent.click(screen.getByRole('button', { name: /clear diagnostics/i }))
    expect(
      screen.getByRole('button', { name: /confirm: clear diagnostics\?/i }),
    ).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: /^cancel$/i }))

    expect(screen.getByRole('button', { name: /clear diagnostics/i })).toBeInTheDocument()
    expect(deleteCalls).toBe(0)
  })

  it('clears exported preview and shows fresh empty state on confirmed clear', async () => {
    let cleared = false
    server.use(
      http.get('/api/diagnostics', () => HttpResponse.json(cleared ? EMPTY_SUMMARY : SUMMARY)),
      http.get('/api/diagnostics/events', () =>
        HttpResponse.json(cleared ? { count: 0, events: [] } : EVENTS),
      ),
      http.post('/api/diagnostics/export', () =>
        HttpResponse.json({ redacted: true, export: SUMMARY }),
      ),
      http.delete('/api/diagnostics', () => {
        cleared = true
        return HttpResponse.json({ cleared: 4 })
      }),
    )

    render(<DiagnosticsView />)
    await waitFor(() => expect(screen.getByText('4')).toBeInTheDocument())

    await userEvent.click(screen.getByRole('button', { name: /export redacted json/i }))
    await screen.findByLabelText('Redacted diagnostics JSON preview')

    await userEvent.click(screen.getByRole('button', { name: /clear diagnostics/i }))
    await userEvent.click(screen.getByRole('button', { name: /confirm: clear diagnostics\?/i }))

    await waitFor(() => expect(screen.getByText(/no events recorded yet/i)).toBeInTheDocument())
    expect(screen.getByText('Local diagnostics were cleared.')).toBeInTheDocument()
    expect(screen.queryByLabelText('Redacted diagnostics JSON preview')).not.toBeInTheDocument()
    expect(screen.queryByText('chat_request')).not.toBeInTheDocument()
  })

  it('shows a safe clear error without dropping existing data when DELETE fails', async () => {
    server.use(
      http.get('/api/diagnostics', () => HttpResponse.json(SUMMARY)),
      http.get('/api/diagnostics/events', () => HttpResponse.json(EVENTS)),
      http.delete('/api/diagnostics', () =>
        HttpResponse.json({ detail: 'secret sqlite lock /var/private' }, { status: 500 }),
      ),
    )

    render(<DiagnosticsView />)
    await waitFor(() => expect(screen.getByText('4')).toBeInTheDocument())

    await userEvent.click(screen.getByRole('button', { name: /clear diagnostics/i }))
    await userEvent.click(screen.getByRole('button', { name: /confirm: clear diagnostics\?/i }))

    await waitFor(() =>
      expect(
        screen.getByText('Could not clear local diagnostics. Refresh to check current events.'),
      ).toBeInTheDocument(),
    )
    expect(document.body.textContent ?? '').not.toContain('were not removed')
    expect(document.body.textContent ?? '').not.toContain('/var/private')
    expect(screen.getByText('4')).toBeInTheDocument()
    expect(screen.getByText('chat_request')).toBeInTheDocument()
  })

  it('never shows deleted data or misleading clear failure if clear succeeds but reload fails', async () => {
    let phase: 'initial' | 'after-clear-fail' | 'recovered' = 'initial'
    server.use(
      http.get('/api/diagnostics', () => {
        if (phase === 'initial') return HttpResponse.json(SUMMARY)
        if (phase === 'after-clear-fail') return HttpResponse.json({}, { status: 500 })
        return HttpResponse.json(EMPTY_SUMMARY)
      }),
      http.get('/api/diagnostics/events', () => {
        if (phase === 'initial') return HttpResponse.json(EVENTS)
        if (phase === 'after-clear-fail') return HttpResponse.json({}, { status: 500 })
        return HttpResponse.json({ count: 0, events: [] })
      }),
      http.post('/api/diagnostics/export', () =>
        HttpResponse.json({ redacted: true, export: SUMMARY }),
      ),
      http.delete('/api/diagnostics', () => {
        phase = 'after-clear-fail'
        return HttpResponse.json({ cleared: 4 })
      }),
    )

    render(<DiagnosticsView />)
    await waitFor(() => expect(screen.getByText('4')).toBeInTheDocument())

    await userEvent.click(screen.getByRole('button', { name: /export redacted json/i }))
    await screen.findByLabelText('Redacted diagnostics JSON preview')

    await userEvent.click(screen.getByRole('button', { name: /clear diagnostics/i }))
    await userEvent.click(screen.getByRole('button', { name: /confirm: clear diagnostics\?/i }))

    await waitFor(() =>
      expect(
        screen.getByText(
          'Local diagnostics were cleared on the computer running Talk to It, but reloading the empty view failed.',
        ),
      ).toBeInTheDocument(),
    )
    expect(screen.queryByText('chat_request')).not.toBeInTheDocument()
    expect(screen.queryByText('panel:steps')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Redacted diagnostics JSON preview')).not.toBeInTheDocument()
    expect(screen.queryByText(/could not clear local diagnostics/i)).not.toBeInTheDocument()

    phase = 'recovered'
    await userEvent.click(screen.getByRole('button', { name: /^retry$/i }))
    await waitFor(() => expect(screen.getByText(/no events recorded yet/i)).toBeInTheDocument())
  })
})

describe('DiagnosticsView overlap, race protection, and StrictMode/unmount safety', () => {
  it('guards synchronous double-clicks and disables conflicting actions while refresh is pending', async () => {
    let summaryCalls = 0
    const refreshDeferred = createDeferred<Response>()

    server.use(
      http.get('/api/diagnostics', () => {
        summaryCalls += 1
        if (summaryCalls === 1) return HttpResponse.json(SUMMARY)
        return refreshDeferred.promise
      }),
      http.get('/api/diagnostics/events', () => HttpResponse.json(EVENTS)),
    )

    render(<DiagnosticsView />)
    await waitFor(() => expect(screen.getByText('4')).toBeInTheDocument())

    const refreshButton = screen.getByRole('button', { name: /^refresh$/i })
    fireEvent.click(refreshButton)
    fireEvent.click(refreshButton)

    await waitFor(() => expect(screen.getByRole('button', { name: /refreshing/i })).toBeDisabled())
    expect(screen.getByRole('button', { name: /export redacted json/i })).toBeDisabled()
    expect(screen.getByRole('button', { name: /clear diagnostics/i })).toBeDisabled()
    expect(summaryCalls).toBe(2)

    await act(async () => {
      refreshDeferred.resolve(HttpResponse.json({ ...SUMMARY, total_events: 11 }))
    })
    await waitFor(() => expect(screen.getByText('11')).toBeInTheDocument())
  })

  it('guards synchronous double-click on confirmed clear and disables conflicting actions', async () => {
    let deleteCalls = 0
    const deleteDeferred = createDeferred<Response>()

    server.use(
      http.get('/api/diagnostics', () =>
        HttpResponse.json(deleteCalls > 0 ? EMPTY_SUMMARY : SUMMARY),
      ),
      http.get('/api/diagnostics/events', () =>
        HttpResponse.json(deleteCalls > 0 ? { count: 0, events: [] } : EVENTS),
      ),
      http.delete('/api/diagnostics', () => {
        deleteCalls += 1
        return deleteDeferred.promise
      }),
    )

    render(<DiagnosticsView />)
    await waitFor(() => expect(screen.getByText('4')).toBeInTheDocument())

    await userEvent.click(screen.getByRole('button', { name: /clear diagnostics/i }))
    const confirmButton = screen.getByRole('button', { name: /confirm: clear diagnostics\?/i })
    fireEvent.click(confirmButton)
    fireEvent.click(confirmButton)

    await waitFor(() => expect(screen.getByRole('button', { name: /clearing/i })).toBeDisabled())
    await waitFor(() => expect(deleteCalls).toBe(1))
    expect(screen.getByRole('button', { name: /^refresh$/i })).toBeDisabled()
    expect(screen.getByRole('button', { name: /export redacted json/i })).toBeDisabled()
    expect(screen.getByRole('button', { name: /^cancel$/i })).toBeDisabled()

    await act(async () => {
      deleteDeferred.resolve(HttpResponse.json({ cleared: 4 }))
    })
    await waitFor(() => expect(screen.getByText(/no events recorded yet/i)).toBeInTheDocument())
    expect(deleteCalls).toBe(1)
  })

  it('guards synchronous double-click on export, disables conflicting actions, and hides raw export errors', async () => {
    let exportCalls = 0
    const exportDeferred = createDeferred<Response>()

    server.use(
      http.get('/api/diagnostics', () => HttpResponse.json(SUMMARY)),
      http.get('/api/diagnostics/events', () => HttpResponse.json(EVENTS)),
      http.post('/api/diagnostics/export', () => {
        exportCalls += 1
        return exportDeferred.promise
      }),
    )

    render(<DiagnosticsView />)
    await waitFor(() => expect(screen.getByText('4')).toBeInTheDocument())

    const exportButton = screen.getByRole('button', { name: /export redacted json/i })
    fireEvent.click(exportButton)
    fireEvent.click(exportButton)

    await waitFor(() => expect(screen.getByRole('button', { name: /exporting/i })).toBeDisabled())
    expect(screen.getByRole('button', { name: /^refresh$/i })).toBeDisabled()
    expect(screen.getByRole('button', { name: /clear diagnostics/i })).toBeDisabled()
    await waitFor(() => expect(exportCalls).toBe(1))

    await act(async () => {
      exportDeferred.resolve(
        HttpResponse.json({ detail: 'internal export path /Users/alice/secret' }, { status: 500 }),
      )
    })

    await waitFor(() =>
      expect(
        screen.getByText('Could not export redacted diagnostics. Try again.'),
      ).toBeInTheDocument(),
    )
    expect(document.body.textContent ?? '').not.toContain('/Users/alice/secret')
    expect(exportCalls).toBe(1)
  })

  it('shows cleared summary without old events when clear succeeds and only events reload fails', async () => {
    let cleared = false
    server.use(
      http.get('/api/diagnostics', () => HttpResponse.json(cleared ? EMPTY_SUMMARY : SUMMARY)),
      http.get('/api/diagnostics/events', () => {
        if (cleared) return HttpResponse.json({}, { status: 500 })
        return HttpResponse.json(EVENTS)
      }),
      http.delete('/api/diagnostics', () => {
        cleared = true
        return HttpResponse.json({ cleared: 4 })
      }),
    )

    render(<DiagnosticsView />)
    await waitFor(() => expect(screen.getByText('chat_request')).toBeInTheDocument())

    await userEvent.click(screen.getByRole('button', { name: /clear diagnostics/i }))
    await userEvent.click(screen.getByRole('button', { name: /confirm: clear diagnostics\?/i }))

    await waitFor(() =>
      expect(
        screen.getByText(
          'Local diagnostics were cleared, but recent local events could not be reloaded.',
        ),
      ).toBeInTheDocument(),
    )
    expect(screen.queryByText('chat_request')).not.toBeInTheDocument()
    expect(screen.queryByText('panel:steps')).not.toBeInTheDocument()
  })

  it('ignores stale copy completion after hiding and re-exporting', async () => {
    const firstCopy = createDeferred<void>()
    const writeText = vi.fn<(_: string) => Promise<void>>().mockReturnValueOnce(firstCopy.promise)
    setMockClipboard({ writeText })

    server.use(
      http.get('/api/diagnostics', () => HttpResponse.json(SUMMARY)),
      http.get('/api/diagnostics/events', () => HttpResponse.json(EVENTS)),
      http.post('/api/diagnostics/export', () =>
        HttpResponse.json({ redacted: true, export: SUMMARY }),
      ),
    )

    render(<DiagnosticsView />)
    await waitFor(() => expect(screen.getByText('4')).toBeInTheDocument())

    await userEvent.click(screen.getByRole('button', { name: /export redacted json/i }))
    await screen.findByLabelText('Redacted diagnostics JSON preview')

    await userEvent.click(screen.getByRole('button', { name: /copy json/i }))
    expect(screen.getByRole('button', { name: /copying/i })).toBeDisabled()

    await userEvent.click(screen.getByRole('button', { name: /^hide$/i }))
    expect(screen.queryByLabelText('Redacted diagnostics JSON preview')).not.toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: /export redacted json/i }))
    await screen.findByLabelText('Redacted diagnostics JSON preview')

    await act(async () => {
      firstCopy.resolve()
    })
    expect(screen.queryByText(/copied redacted json to clipboard/i)).not.toBeInTheDocument()
  })

  it('ignores stale mount responses under StrictMode and unmount', async () => {
    const firstSummary = createDeferred<Response>()
    const firstEvents = createDeferred<Response>()
    let summaryCall = 0
    let eventsCall = 0

    server.use(
      http.get('/api/diagnostics', () => {
        summaryCall += 1
        if (summaryCall === 1) return firstSummary.promise
        return HttpResponse.json({ ...SUMMARY, total_events: 17 })
      }),
      http.get('/api/diagnostics/events', () => {
        eventsCall += 1
        if (eventsCall === 1) return firstEvents.promise
        return HttpResponse.json(EVENTS)
      }),
    )

    const { unmount } = render(
      <StrictMode>
        <DiagnosticsView />
      </StrictMode>,
    )

    await waitFor(() => expect(screen.getByText('17')).toBeInTheDocument())

    await act(async () => {
      firstSummary.resolve(HttpResponse.json({ ...SUMMARY, total_events: 999 }))
      firstEvents.resolve(HttpResponse.json({ count: 0, events: [] }))
    })
    expect(screen.getByText('17')).toBeInTheDocument()
    expect(screen.queryByText('999')).not.toBeInTheDocument()

    unmount()
  })

  it('never repopulates cleared state when a stale pre-clear request settles late', async () => {
    const staleSummary = createDeferred<Response>()
    const staleEvents = createDeferred<Response>()
    let summaryCall = 0
    let eventsCall = 0
    let cleared = false

    server.use(
      http.get('/api/diagnostics', () => {
        summaryCall += 1
        if (summaryCall === 1) return staleSummary.promise
        return HttpResponse.json(cleared ? EMPTY_SUMMARY : SUMMARY)
      }),
      http.get('/api/diagnostics/events', () => {
        eventsCall += 1
        if (eventsCall === 1) return staleEvents.promise
        return HttpResponse.json(cleared ? { count: 0, events: [] } : EVENTS)
      }),
      http.delete('/api/diagnostics', () => {
        cleared = true
        return HttpResponse.json({ cleared: 4 })
      }),
    )

    render(
      <StrictMode>
        <DiagnosticsView />
      </StrictMode>,
    )

    await waitFor(() => expect(screen.getByText('chat_request')).toBeInTheDocument())
    await userEvent.click(screen.getByRole('button', { name: /clear diagnostics/i }))
    await userEvent.click(screen.getByRole('button', { name: /confirm: clear diagnostics\?/i }))
    await waitFor(() => expect(screen.getByText(/no events recorded yet/i)).toBeInTheDocument())

    await act(async () => {
      staleSummary.resolve(HttpResponse.json({ ...SUMMARY, total_events: 777 }))
      staleEvents.resolve(HttpResponse.json(EVENTS))
    })

    expect(screen.getByText(/no events recorded yet/i)).toBeInTheDocument()
    expect(screen.queryByText('777')).not.toBeInTheDocument()
    expect(screen.queryByText('chat_request')).not.toBeInTheDocument()
  })
})

describe('DiagnosticsView stale preview invalidation, clipboard getter errors, and focus management', () => {
  it('clears prior export preview and copy status when refreshing to updated data', async () => {
    let summaryCall = 0
    const writeText = vi.fn<(_: string) => Promise<void>>().mockResolvedValue(undefined)
    setMockClipboard({ writeText })

    const initialSummary = { ...SUMMARY, total_events: 1287 }
    const refreshedSummary = { ...SUMMARY, total_events: 4 }

    server.use(
      http.get('/api/diagnostics', () => {
        summaryCall += 1
        return HttpResponse.json(summaryCall === 1 ? initialSummary : refreshedSummary)
      }),
      http.get('/api/diagnostics/events', () => HttpResponse.json(EVENTS)),
      http.post('/api/diagnostics/export', () =>
        HttpResponse.json({ redacted: true, export: initialSummary }),
      ),
    )

    render(<DiagnosticsView />)
    await waitFor(() => expect(screen.getByText('1,287')).toBeInTheDocument())

    await userEvent.click(screen.getByRole('button', { name: /export redacted json/i }))
    const preview = await screen.findByLabelText('Redacted diagnostics JSON preview')
    expect(preview.textContent).toContain('1287')

    await userEvent.click(screen.getByRole('button', { name: /copy json/i }))
    await waitFor(() =>
      expect(screen.getByText(/copied redacted json to clipboard/i)).toBeInTheDocument(),
    )

    await userEvent.click(screen.getByRole('button', { name: /^refresh$/i }))
    await waitFor(() => expect(screen.getByText('4')).toBeInTheDocument())
    expect(screen.queryByLabelText('Redacted diagnostics JSON preview')).not.toBeInTheDocument()
    expect(screen.queryByText(/copied redacted json to clipboard/i)).not.toBeInTheDocument()
  })

  it('falls back to manual copy and focuses textarea when navigator.clipboard getter throws', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      get() {
        throw new DOMException('Clipboard blocked', 'SecurityError')
      },
    })

    server.use(
      http.get('/api/diagnostics', () => HttpResponse.json(SUMMARY)),
      http.get('/api/diagnostics/events', () => HttpResponse.json(EVENTS)),
      http.post('/api/diagnostics/export', () =>
        HttpResponse.json({ redacted: true, export: SUMMARY }),
      ),
    )

    render(<DiagnosticsView />)
    await waitFor(() => expect(screen.getByText('4')).toBeInTheDocument())

    await userEvent.click(screen.getByRole('button', { name: /export redacted json/i }))
    await screen.findByLabelText('Redacted diagnostics JSON preview')

    const copyButton = screen.getByRole('button', { name: /copy json/i })
    copyButton.focus()
    await userEvent.keyboard('{Enter}')

    const manualBox = await screen.findByLabelText<HTMLTextAreaElement>(
      'Redacted JSON for manual copy',
    )
    expect(manualBox).toHaveFocus()
    expect(JSON.parse(manualBox.value)).toEqual(SUMMARY)
  })

  it('keeps keyboard focus across export, hide, refresh, cancel, and post-clear flows', async () => {
    let cleared = false
    server.use(
      http.get('/api/diagnostics', () => HttpResponse.json(cleared ? EMPTY_SUMMARY : SUMMARY)),
      http.get('/api/diagnostics/events', () =>
        HttpResponse.json(cleared ? { count: 0, events: [] } : EVENTS),
      ),
      http.post('/api/diagnostics/export', () =>
        HttpResponse.json({ redacted: true, export: SUMMARY }),
      ),
      http.delete('/api/diagnostics', () => {
        cleared = true
        return HttpResponse.json({ cleared: 4 })
      }),
    )

    render(<DiagnosticsView />)
    await waitFor(() => expect(screen.getByText('4')).toBeInTheDocument())

    const exportButton = screen.getByRole('button', { name: /export redacted json/i })
    exportButton.focus()
    await userEvent.keyboard('{Enter}')
    const copyButton = await screen.findByRole('button', { name: /copy json/i })
    await waitFor(() => expect(copyButton).toHaveFocus())

    const hideButton = screen.getByRole('button', { name: /^hide$/i })
    hideButton.focus()
    await userEvent.keyboard('{Enter}')
    await waitFor(() => expect(exportButton).toHaveFocus())

    const refreshButton = screen.getByRole('button', { name: /^refresh$/i })
    refreshButton.focus()
    await userEvent.keyboard('{Enter}')
    await waitFor(() => expect(refreshButton).toBeEnabled())
    await waitFor(() => expect(refreshButton).toHaveFocus())

    const clearButton = screen.getByRole('button', { name: /clear diagnostics/i })
    clearButton.focus()
    await userEvent.keyboard('{Enter}')
    const confirmButton = await screen.findByRole('button', {
      name: /confirm: clear diagnostics\?/i,
    })
    await waitFor(() => expect(confirmButton).toHaveFocus())

    const cancelButton = screen.getByRole('button', { name: /^cancel$/i })
    cancelButton.focus()
    await userEvent.keyboard('{Enter}')
    const clearButtonAfterCancel = await screen.findByRole('button', {
      name: /clear diagnostics/i,
    })
    await waitFor(() => expect(clearButtonAfterCancel).toHaveFocus())

    clearButtonAfterCancel.focus()
    await userEvent.keyboard('{Enter}')
    const confirmClearButton = await screen.findByRole('button', {
      name: /confirm: clear diagnostics\?/i,
    })
    await waitFor(() => expect(confirmClearButton).toHaveFocus())
    await userEvent.keyboard('{Enter}')

    const notice = await screen.findByText('Local diagnostics were cleared.')
    await waitFor(() => expect(notice).toHaveFocus())
  })

  it('moves keyboard focus to Retry when clear succeeds but post-clear reload fails', async () => {
    let cleared = false
    server.use(
      http.get('/api/diagnostics', () => {
        if (cleared) return HttpResponse.json({}, { status: 500 })
        return HttpResponse.json(SUMMARY)
      }),
      http.get('/api/diagnostics/events', () => {
        if (cleared) return HttpResponse.json({}, { status: 500 })
        return HttpResponse.json(EVENTS)
      }),
      http.delete('/api/diagnostics', () => {
        cleared = true
        return HttpResponse.json({ cleared: 4 })
      }),
    )

    render(<DiagnosticsView />)
    await waitFor(() => expect(screen.getByText('4')).toBeInTheDocument())

    const clearButton = screen.getByRole('button', { name: /clear diagnostics/i })
    clearButton.focus()
    await userEvent.keyboard('{Enter}')
    const confirmButton = await screen.findByRole('button', {
      name: /confirm: clear diagnostics\?/i,
    })
    await waitFor(() => expect(confirmButton).toHaveFocus())
    await userEvent.keyboard('{Enter}')

    const retryButton = await screen.findByRole('button', { name: /^retry$/i })
    await waitFor(() => expect(retryButton).toHaveFocus())
  })

  it('does not steal focus when the user moves to another control while export or refresh is pending', async () => {
    const exportDeferred = createDeferred<Response>()
    const refreshDeferred = createDeferred<Response>()
    let summaryCalls = 0

    server.use(
      http.get('/api/diagnostics', () => {
        summaryCalls += 1
        if (summaryCalls === 1) return HttpResponse.json(SUMMARY)
        return refreshDeferred.promise
      }),
      http.get('/api/diagnostics/events', () => HttpResponse.json(EVENTS)),
      http.post('/api/diagnostics/export', () => exportDeferred.promise),
    )

    render(
      <div>
        <button type="button">Outside control</button>
        <DiagnosticsView />
      </div>,
    )
    await waitFor(() => expect(screen.getByText('4')).toBeInTheDocument())

    const outsideButton = screen.getByRole('button', { name: 'Outside control' })
    const exportButton = screen.getByRole('button', { name: /export redacted json/i })
    exportButton.focus()
    fireEvent.click(exportButton)
    await waitFor(() => expect(screen.getByRole('button', { name: /exporting/i })).toBeDisabled())

    outsideButton.focus()
    expect(outsideButton).toHaveFocus()

    await act(async () => {
      exportDeferred.resolve(HttpResponse.json({ redacted: true, export: SUMMARY }))
    })
    await screen.findByRole('button', { name: /copy json/i })
    expect(outsideButton).toHaveFocus()

    const refreshButton = screen.getByRole('button', { name: /^refresh$/i })
    refreshButton.focus()
    fireEvent.click(refreshButton)
    await waitFor(() => expect(screen.getByRole('button', { name: /refreshing/i })).toBeDisabled())

    outsideButton.focus()
    expect(outsideButton).toHaveFocus()

    await act(async () => {
      refreshDeferred.resolve(HttpResponse.json({ ...SUMMARY, total_events: 8 }))
    })
    await waitFor(() => expect(screen.getByText('8')).toBeInTheDocument())
    expect(outsideButton).toHaveFocus()
  })
})
