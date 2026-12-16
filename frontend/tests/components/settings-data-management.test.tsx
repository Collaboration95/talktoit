import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import { SettingsDataManagement } from '@/components/settings-data-management'
import type { Settings } from '@/api/settings'
import { localProvider } from '../fixtures'

const SETTINGS: Settings = {
  dataset: {
    id: 'ds_1',
    content_hash_prefix: 'abc123',
    source_size_bytes: 4096,
    parser_version: 'v2',
    schema_version: '1',
    worker_count: 8,
    coverage_start: '2026-01-01',
    coverage_end: '2026-08-31',
    counts: { records: 1234, workouts: 12 },
    warnings: [],
    imported_at: '2026-08-05T10:00:00+00:00',
    activated_at: '2026-08-05T10:00:00+00:00',
    status: 'active',
  },
  provider: localProvider,
  storage: {
    app_state_bytes: 8192,
    health_db_bytes: 6_500_000,
    cache: { entries: 3, bytes: 512 },
    conversations: 2,
    saved_views: 1,
    diagnostics_events: 5,
  },
  quality: {
    active: true,
    parser_version: 'v2',
    schema_version: '1',
    coverage_start: '2026-01-01',
    coverage_end: '2026-08-31',
    warnings: [],
    metric_states: { steps: 'available' },
    vocabulary: ['available', 'unavailable', 'out_of_range', 'unsupported', 'malformed'],
  },
}

const server = setupServer()
const originalShowModal = HTMLDialogElement.prototype.showModal
const originalClose = HTMLDialogElement.prototype.close

beforeAll(() => {
  server.listen({ onUnhandledRequest: 'error' })
  if (typeof HTMLDialogElement.prototype.showModal !== 'function') {
    HTMLDialogElement.prototype.showModal = function showModal() {
      this.setAttribute('open', '')
    }
  }
  if (typeof HTMLDialogElement.prototype.close !== 'function') {
    HTMLDialogElement.prototype.close = function close() {
      this.removeAttribute('open')
    }
  }
})
afterEach(() => server.resetHandlers())
afterAll(() => {
  server.close()
  HTMLDialogElement.prototype.showModal = originalShowModal
  HTMLDialogElement.prototype.close = originalClose
})

async function openClearDisclosure(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByText('Clear stored data'))
}

describe('SettingsDataManagement', () => {
  it('formats binary storage sizes including GiB/0 B and tolerates missing partial storage fields', () => {
    const partialSettings = {
      ...SETTINGS,
      storage: {
        app_state_bytes: 0,
        health_db_bytes: 4_850_369_370,
        cache: { entries: 0, bytes: 0 },
      },
    } as unknown as Settings

    render(
      <SettingsDataManagement
        settings={partialSettings}
        demo={false}
        importBusy={false}
        stale={false}
        onHealthBusyChange={vi.fn()}
        onCleared={vi.fn().mockResolvedValue(undefined)}
      />,
    )

    expect(screen.getByText('Health database')).toBeInTheDocument()
    expect(screen.getAllByText('4.5 GiB').length).toBeGreaterThan(0)
    expect(screen.getByText('0 B')).toBeInTheDocument()
    expect(screen.getByText('0 entries')).toBeInTheDocument()
    expect(screen.getAllByText('—').length).toBeGreaterThan(0)
  })

  it('uses native alertdialog with bounded scroll classes, initial Cancel focus, Escape, no double-click confirm, and restores focus to enabled trigger after commit', async () => {
    const user = userEvent.setup()
    let deleteCalls = 0
    server.use(
      http.delete('/api/settings/history', async ({ request }) => {
        deleteCalls += 1
        expect(await request.json()).toEqual({ confirm: true, scope: 'history' })
        return HttpResponse.json({ deleted: 2, scope: 'history' })
      }),
    )

    const onCleared = vi.fn().mockResolvedValue(undefined)
    render(
      <SettingsDataManagement
        settings={SETTINGS}
        demo={false}
        importBusy={false}
        stale={false}
        onHealthBusyChange={vi.fn()}
        onCleared={onCleared}
      />,
    )

    await openClearDisclosure(user)
    const historyTrigger = screen.getByRole('button', { name: /clear chat history/i })

    await user.dblClick(historyTrigger)
    expect(deleteCalls).toBe(0)

    const dialog = screen.getByRole('alertdialog')
    expect(dialog.tagName).toBe('DIALOG')
    expect(dialog).toHaveAttribute('open')
    expect(dialog.className).toContain('overflow-y-auto')
    expect(dialog.className).toContain('max-h-[calc(100dvh-2rem)]')

    const cancelBtn = within(dialog).getByRole('button', { name: 'Cancel' })
    expect(cancelBtn).toHaveFocus()
    expect(
      within(dialog).getByRole('button', { name: /confirm: clear chat history\?/i }),
    ).toBeInTheDocument()
    expect(dialog).toHaveTextContent(/2 conversations/i)
    expect(dialog).toHaveTextContent(/saved views/i)

    await user.keyboard('{Escape}')
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(historyTrigger).toHaveFocus()
    expect(deleteCalls).toBe(0)

    await user.click(historyTrigger)
    await user.click(screen.getByRole('button', { name: /confirm: clear chat history\?/i }))
    await waitFor(() => expect(onCleared).toHaveBeenCalledWith('history'))
    expect(deleteCalls).toBe(1)
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    // Focus restores after React commit to the exact enabled trigger, not summary.
    expect(historyTrigger).toBeEnabled()
    expect(historyTrigger).toHaveFocus()
  })

  it('keeps focus inside dialog while DELETE is pending, blocks Escape, sends one request, and recovers on failure', async () => {
    const user = userEvent.setup()
    let attempts = 0
    let releaseFirst: (() => void) | undefined
    server.use(
      http.delete('/api/settings/cache', async ({ request }) => {
        attempts += 1
        expect(await request.json()).toEqual({ confirm: true, scope: 'cache' })
        if (attempts === 1) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve
          })
          return HttpResponse.json({ detail: 'Cache lock timeout' }, { status: 409 })
        }
        return HttpResponse.json({ cleared: 3, scope: 'cache' })
      }),
    )

    const onCleared = vi.fn().mockResolvedValue(undefined)
    render(
      <SettingsDataManagement
        settings={SETTINGS}
        demo={false}
        importBusy={false}
        stale={false}
        onHealthBusyChange={vi.fn()}
        onCleared={onCleared}
      />,
    )

    await openClearDisclosure(user)
    const cacheTrigger = screen.getByRole('button', { name: /clear response cache/i })
    await user.click(cacheTrigger)
    await user.click(screen.getByRole('button', { name: /confirm: clear response cache\?/i }))

    const dialog = screen.getByRole('alertdialog')
    await waitFor(() => expect(dialog).toHaveAttribute('aria-busy', 'true'))
    expect(dialog.contains(document.activeElement)).toBe(true)

    // Escape cannot close while request is pending.
    await user.keyboard('{Escape}')
    expect(screen.getByRole('alertdialog')).toBeInTheDocument()
    expect(attempts).toBe(1)

    releaseFirst?.()
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/409|cache lock timeout/i)
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus()
    expect(onCleared).not.toHaveBeenCalled()

    await user.click(
      within(dialog).getByRole('button', { name: /confirm: clear response cache\?/i }),
    )
    await waitFor(() => expect(onCleared).toHaveBeenCalledWith('cache'))
    expect(attempts).toBe(2)
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(cacheTrigger).toHaveFocus()
  })

  it('gates health removal on dataset presence and importBusy, notifies onHealthBusyChange, and restores focus to summary when disabled after clear', async () => {
    const user = userEvent.setup()
    let resolveDelete: (() => void) | undefined
    server.use(
      http.delete('/api/settings/health', async ({ request }) => {
        expect(await request.json()).toEqual({ confirm: true, scope: 'health' })
        await new Promise<void>((resolve) => {
          resolveDelete = resolve
        })
        return HttpResponse.json({ deleted: 1, scope: 'health' })
      }),
    )

    const onHealthBusyChange = vi.fn()
    let rerenderView: ((next: Settings) => void) | undefined
    const onCleared = vi.fn(async () => {
      rerenderView?.({ ...SETTINGS, dataset: null })
    })

    const { rerender } = render(
      <SettingsDataManagement
        settings={{ ...SETTINGS, dataset: null }}
        demo={false}
        importBusy={false}
        stale={false}
        onHealthBusyChange={onHealthBusyChange}
        onCleared={onCleared}
      />,
    )
    rerenderView = (next) =>
      rerender(
        <SettingsDataManagement
          settings={next}
          demo={false}
          importBusy={false}
          stale={false}
          onHealthBusyChange={onHealthBusyChange}
          onCleared={onCleared}
        />,
      )

    await openClearDisclosure(user)
    expect(screen.getByRole('button', { name: /clear imported health data/i })).toBeDisabled()

    rerender(
      <SettingsDataManagement
        settings={SETTINGS}
        demo={false}
        importBusy={true}
        stale={false}
        onHealthBusyChange={onHealthBusyChange}
        onCleared={onCleared}
      />,
    )
    expect(screen.getByRole('button', { name: /clear imported health data/i })).toBeDisabled()

    rerenderView(SETTINGS)
    const healthBtn = screen.getByRole('button', { name: /clear imported health data/i })
    expect(healthBtn).toBeEnabled()
    await user.click(healthBtn)

    const dialog = screen.getByRole('alertdialog')
    expect(dialog).toHaveTextContent(
      /chat history, response cache, diagnostics events, and saved views remain separate/i,
    )

    await user.click(
      within(dialog).getByRole('button', { name: /confirm: clear imported health data\?/i }),
    )
    await waitFor(() => expect(onHealthBusyChange).toHaveBeenCalledWith(true))
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeDisabled()

    resolveDelete?.()
    await waitFor(() => expect(onCleared).toHaveBeenCalledWith('health'))
    expect(onHealthBusyChange).toHaveBeenLastCalledWith(false)
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /clear imported health data/i })).toBeDisabled()
    expect(screen.getByText('Clear stored data').closest('summary')).toHaveFocus()
  })

  it('describes a single-day import accurately and suspends removal while verifying a replacement', async () => {
    const user = userEvent.setup()
    const props = { demo: false, stale: false, onHealthBusyChange: vi.fn(), onCleared: vi.fn() }
    const { rerender } = render(
      <SettingsDataManagement
        {...props}
        settings={{
          ...SETTINGS,
          dataset: {
            ...SETTINGS.dataset!,
            counts: { records: 1, workouts: 1 },
            coverage_end: '2026-01-01',
          },
        }}
        importBusy={false}
      />,
    )
    await openClearDisclosure(user)
    await user.click(screen.getByRole('button', { name: 'Clear imported health data' }))
    const dialog = screen.getByRole('alertdialog')
    expect(dialog).toHaveAccessibleDescription(/1 Jan 2026 · 1 record · 1 workout · 6.2 MiB/)
    expect(dialog).not.toHaveTextContent('1 Jan 2026 to 1 Jan 2026')
    rerender(
      <SettingsDataManagement
        {...props}
        settings={{
          ...SETTINGS,
          dataset: null,
          storage: { ...SETTINGS.storage, health_db_bytes: null },
        }}
        importBusy
        datasetPending
      />,
    )
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(screen.getByText('Updating dataset')).toBeVisible()
    expect(screen.queryByText(/no active (health )?dataset/i)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Clear imported health data' })).toBeDisabled()
    expect(props.onCleared).not.toHaveBeenCalled()
  })

  it('closes an open confirmation dialog if the active dataset id changes before confirmation', async () => {
    const user = userEvent.setup()
    const { rerender } = render(
      <SettingsDataManagement
        settings={SETTINGS}
        demo={false}
        importBusy={false}
        stale={false}
        onHealthBusyChange={vi.fn()}
        onCleared={vi.fn().mockResolvedValue(undefined)}
      />,
    )

    await openClearDisclosure(user)
    await user.click(screen.getByRole('button', { name: /clear imported health data/i }))
    expect(screen.getByRole('alertdialog')).toBeInTheDocument()

    rerender(
      <SettingsDataManagement
        settings={{
          ...SETTINGS,
          dataset: { ...SETTINGS.dataset!, id: 'ds_2', content_hash_prefix: 'def456' },
        }}
        demo={false}
        importBusy={false}
        stale={false}
        onHealthBusyChange={vi.fn()}
        onCleared={vi.fn().mockResolvedValue(undefined)}
      />,
    )

    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent(/active dataset changed/i)
  })

  it('omits clear controls in demo mode and disables all clear buttons when stale', async () => {
    const user = userEvent.setup()
    const { rerender } = render(
      <SettingsDataManagement
        settings={SETTINGS}
        demo={true}
        importBusy={false}
        stale={false}
        onHealthBusyChange={vi.fn()}
        onCleared={vi.fn().mockResolvedValue(undefined)}
      />,
    )

    expect(screen.getByText('Health database')).toBeInTheDocument()
    expect(screen.queryByText('Clear stored data')).not.toBeInTheDocument()
    expect(screen.getByText(/Data removal is disabled/)).toBeVisible()
    expect(screen.queryByRole('button', { name: /clear /i })).not.toBeInTheDocument()

    rerender(
      <SettingsDataManagement
        settings={SETTINGS}
        demo={false}
        importBusy={false}
        stale={true}
        onHealthBusyChange={vi.fn()}
        onCleared={vi.fn().mockResolvedValue(undefined)}
      />,
    )

    await openClearDisclosure(user)
    expect(screen.getByRole('button', { name: /clear response cache/i })).toBeDisabled()
    expect(screen.getByRole('button', { name: /clear chat history/i })).toBeDisabled()
    expect(screen.getByRole('button', { name: /clear diagnostics events/i })).toBeDisabled()
    expect(screen.getByRole('button', { name: /clear imported health data/i })).toBeDisabled()
  })

  it('separates Clear stored data into its own group outside the storage card', () => {
    render(
      <SettingsDataManagement
        settings={SETTINGS}
        demo={false}
        importBusy={false}
        stale={false}
        onHealthBusyChange={vi.fn()}
        onCleared={vi.fn().mockResolvedValue(undefined)}
      />,
    )

    const countsCard = screen.getByLabelText('Local storage counts').parentElement
    const clearDetails = screen.getByText('Clear stored data').closest('details')
    expect(countsCard).not.toBeNull()
    expect(clearDetails).not.toBeNull()
    expect(countsCard!.contains(clearDetails!)).toBe(false)
    expect(clearDetails!.parentElement).not.toHaveClass('overflow-hidden')
    expect(screen.getByText('Cache, history, diagnostics, or health database')).toBeVisible()
  })
})
