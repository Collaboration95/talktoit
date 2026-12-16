import { useState } from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { ClearScope, ProviderConfig, Settings } from '@/api/settings'

const { providerPropsSpy, dataMgmtPropsSpy, capturedCallbacks } = vi.hoisted(() => ({
  providerPropsSpy: vi.fn(),
  dataMgmtPropsSpy: vi.fn(),
  capturedCallbacks: {
    onRefresh: null as (() => Promise<void>) | null,
    onCleared: null as ((scope: ClearScope) => Promise<void>) | null,
  },
}))

vi.mock('@/components/settings-provider', () => ({
  SettingsProvider: (props: {
    provider: ProviderConfig
    demo: boolean
    onRefresh: () => Promise<void>
    onSaved: (provider: ProviderConfig) => void
  }) => {
    providerPropsSpy(props)
    capturedCallbacks.onRefresh = props.onRefresh
    const [draft, setDraft] = useState('')
    return (
      <section aria-label="Mock provider">
        <input
          aria-label="Provider draft"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
        />
        <span data-testid="provider-demo">{String(props.demo)}</span>
        <span data-testid="provider-mode">{props.provider.mode}</span>
        <button
          type="button"
          onClick={() => {
            props.onSaved({
              ...props.provider,
              provider: 'groq',
              mode: 'remote_planning',
            })
            void props.onRefresh()
          }}
        >
          Trigger save provider
        </button>
        <button type="button" onClick={() => void props.onRefresh()}>
          Trigger provider refresh
        </button>
      </section>
    )
  },
}))

vi.mock('@/components/settings-data-management', () => ({
  SettingsDataManagement: (props: {
    settings: Settings
    demo: boolean
    importBusy: boolean
    stale: boolean
    onHealthBusyChange: (busy: boolean) => void
    onCleared: (scope: ClearScope) => Promise<void>
  }) => {
    dataMgmtPropsSpy(props)
    capturedCallbacks.onCleared = props.onCleared
    const bytes = props.settings.storage.health_db_bytes
    const healthBytesLabel =
      typeof bytes === 'number' && Number.isFinite(bytes) ? String(bytes) : 'masked'
    return (
      <section aria-label="Mock data management">
        <span data-testid="mgmt-demo">{String(props.demo)}</span>
        <span data-testid="mgmt-import-busy">{String(props.importBusy)}</span>
        <span data-testid="mgmt-stale">{String(props.stale)}</span>
        <span data-testid="mgmt-dataset">{props.settings.dataset?.id ?? 'none'}</span>
        <span data-testid="mgmt-health-bytes">{healthBytesLabel}</span>
        <button type="button" onClick={() => props.onHealthBusyChange(true)}>
          Start health busy
        </button>
        <button type="button" onClick={() => props.onHealthBusyChange(false)}>
          Stop health busy
        </button>
        <button type="button" onClick={() => void props.onCleared('health')}>
          Confirm mock health clear
        </button>
        <button type="button" onClick={() => void props.onCleared('cache')}>
          Confirm mock cache clear
        </button>
      </section>
    )
  },
}))

import { SettingsView } from '@/components/settings-view'

const DEMO_BANNER_TEXT =
  'Synthetic demo · Changes are temporary. Imports and model controls are disabled.'

const BASE_SETTINGS: Settings = {
  dataset: {
    id: 'ds_1',
    content_hash_prefix: 'abc123',
    source_size_bytes: 4096,
    parser_version: 'v2',
    schema_version: '1',
    worker_count: 4,
    coverage_start: '2026-06-01',
    coverage_end: '2026-06-10',
    counts: { records: 40, workouts: 3 },
    warnings: [],
    imported_at: '2026-08-05T10:00:00+00:00',
    activated_at: '2026-08-05T10:00:00+00:00',
    status: 'active',
  },
  provider: {
    provider: 'groq',
    mode: 'local_only',
    model: null,
    base_url: 'https://api.groq.com/openai/v1',
    groq_model: 'llama-3.3-70b-versatile',
    groq_base_url: 'https://api.groq.com/openai/v1',
    litert_model: 'gemma4-e2b',
    litert_base_url: 'http://127.0.0.1:9379/v1',
    egress_categories: [],
    litert_status: {
      running: false,
      pid: null,
      base_url: 'http://127.0.0.1:9379/v1',
      model: 'gemma4-e2b',
      binary: null,
      binary_available: false,
    },
    litert_health: null,
  },
  storage: {
    app_state_bytes: 1024,
    health_db_bytes: 2048,
    cache: { entries: 2, bytes: 512 },
    conversations: 1,
    saved_views: 0,
    diagnostics_events: 3,
  },
  quality: {
    active: true,
    parser_version: 'v2',
    schema_version: '1',
    coverage_start: '2026-06-01',
    coverage_end: '2026-06-10',
    warnings: [],
    metric_states: { steps: 'available', sleep: 'out_of_range' },
    vocabulary: ['available', 'unavailable', 'out_of_range', 'unsupported', 'malformed'],
  },
}

const server = setupServer(
  http.get('/api/imports', () => HttpResponse.json([])),
  http.get('/api/settings', () => HttpResponse.json(BASE_SETTINGS)),
)

beforeAll(() => server.listen({ onUnhandledRequest: 'error' }))
afterEach(() => {
  server.resetHandlers()
  providerPropsSpy.mockClear()
  dataMgmtPropsSpy.mockClear()
  capturedCallbacks.onRefresh = null
  capturedCallbacks.onCleared = null
  document.body.innerHTML = ''
})
afterAll(() => server.close())

describe('SettingsView lifecycle & orchestration', () => {
  it('renders paired layout heading with effective saved mode status and retries initial load failures', async () => {
    let attempts = 0
    server.use(
      http.get('/api/settings', () => {
        attempts += 1
        if (attempts === 1) return HttpResponse.json({}, { status: 500 })
        return HttpResponse.json(BASE_SETTINGS)
      }),
    )

    render(<SettingsView />)
    expect(screen.getByText(/Loading settings/i)).toBeVisible()
    expect(await screen.findByText(/Settings request failed: 500/i)).toBeVisible()

    await userEvent.click(screen.getByRole('button', { name: 'Retry loading settings' }))
    expect(
      await screen.findByRole('heading', { level: 2, name: 'Settings & data controls' }),
    ).toBeVisible()
    const modePill = screen.getByLabelText('Effective saved mode')
    expect(modePill).toHaveTextContent('Local only')
    expect(modePill.className).toContain('teal')
    expect(screen.getByText('40 records')).toBeVisible()
  })

  it('retains view and unsaved child edits on refresh error, flags stale, and recovers on retry', async () => {
    let failRefresh = false
    server.use(
      http.get('/api/settings', () =>
        failRefresh ? HttpResponse.json({}, { status: 503 }) : HttpResponse.json(BASE_SETTINGS),
      ),
    )

    render(<SettingsView />)
    await screen.findByRole('heading', { level: 2, name: 'Settings & data controls' })

    const draft = screen.getByLabelText('Provider draft')
    await userEvent.type(draft, 'unsaved-model-note')
    expect(draft).toHaveValue('unsaved-model-note')

    failRefresh = true
    await userEvent.click(screen.getByRole('button', { name: 'Trigger provider refresh' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(/Could not refresh settings/i)
    expect(screen.getByTestId('mgmt-stale')).toHaveTextContent('true')
    expect(screen.getByText('40 records')).toBeVisible()
    expect(screen.getByLabelText('Provider draft')).toHaveValue('unsaved-model-note')

    failRefresh = false
    await userEvent.click(screen.getByRole('button', { name: 'Retry refresh' }))
    await waitFor(() => expect(screen.getByTestId('mgmt-stale')).toHaveTextContent('false'))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByLabelText('Provider draft')).toHaveValue('unsaved-model-note')
  })

  it('updates saved provider snapshot immediately via onSaved with distinct remote styling and ignores stale out-of-order GET responses', async () => {
    let resolveSlowRefresh: (() => void) | undefined
    let callCount = 0
    server.use(
      http.get('/api/settings', async () => {
        callCount += 1
        if (callCount === 1) return HttpResponse.json(BASE_SETTINGS)
        if (callCount === 2) {
          await new Promise<void>((resolve) => {
            resolveSlowRefresh = resolve
          })
          return HttpResponse.json(BASE_SETTINGS)
        }
        return HttpResponse.json({
          ...BASE_SETTINGS,
          provider: { ...BASE_SETTINGS.provider, provider: 'groq', mode: 'remote_planning' },
        })
      }),
    )

    render(<SettingsView />)
    await screen.findByRole('heading', { level: 2, name: 'Settings & data controls' })

    // Trigger a slow GET #2
    await userEvent.click(screen.getByRole('button', { name: 'Trigger provider refresh' }))
    await waitFor(() => expect(callCount).toBe(2))

    // Now onSaved updates snapshot immediately with visibly distinct remote styling and starts GET #3
    await userEvent.click(screen.getByRole('button', { name: 'Trigger save provider' }))
    const modePill = screen.getByLabelText('Effective saved mode')
    expect(modePill).toHaveTextContent('Remote planning')
    expect(modePill.className).toContain('amber')
    await waitFor(() => expect(callCount).toBe(3))

    // Let the stale GET #2 resolve late; it must not overwrite the newer saved mode.
    await act(async () => {
      resolveSlowRefresh?.()
    })
    expect(screen.getByLabelText('Effective saved mode')).toHaveTextContent('Remote planning')
  })

  it('masks stale dataset and blocks health clears after live replacement through slow/failed refresh until retry recovers', async () => {
    let settingsGets = 0
    let resolvePostImportRefresh: ((mode: 'fail' | 'succeed') => void) | undefined

    const NEW_SETTINGS: Settings = {
      ...BASE_SETTINGS,
      dataset: {
        ...BASE_SETTINGS.dataset!,
        id: 'ds_2',
        counts: { records: 5, workouts: 1 },
        coverage_start: '2026-07-01',
        coverage_end: '2026-07-05',
      },
      storage: {
        ...BASE_SETTINGS.storage,
        health_db_bytes: 512,
      },
      quality: {
        ...BASE_SETTINGS.quality,
        coverage_start: '2026-07-01',
        coverage_end: '2026-07-05',
      },
    }

    server.use(
      http.get('/api/settings', async () => {
        settingsGets += 1
        if (settingsGets === 1) return HttpResponse.json(BASE_SETTINGS)
        if (settingsGets === 2) {
          const outcome = await new Promise<'fail' | 'succeed'>((resolve) => {
            resolvePostImportRefresh = resolve
          })
          if (outcome === 'fail') return HttpResponse.json({}, { status: 503 })
          return HttpResponse.json(NEW_SETTINGS)
        }
        return HttpResponse.json(NEW_SETTINGS)
      }),
      http.post('/api/imports', () =>
        HttpResponse.json(
          {
            id: 'job_replace',
            filename: 'replacement.xml',
            state: 'succeeded',
            progress: 100,
            report: {
              dataset_version_id: 'ds_2',
              counts: { records: 5 },
              coverage_start: null,
              coverage_end: null,
            },
            error: null,
            created_at: '2026-08-06T10:00:00Z',
            started_at: '2026-08-06T10:00:01Z',
            completed_at: '2026-08-06T10:00:02Z',
          },
          { status: 202 },
        ),
      ),
    )

    render(<SettingsView />)
    await screen.findByText('40 records')
    expect(screen.getByTestId('mgmt-health-bytes')).toHaveTextContent('2048')
    await waitFor(() => expect(screen.getByLabelText('Apple Health export file')).toBeEnabled())

    // Upload a valid .xml whose MIME is text/plain
    const file = new File(['<HealthData />'], 'replacement.xml', { type: 'text/plain' })
    Object.defineProperty(file, 'arrayBuffer', {
      value: async () => new TextEncoder().encode('<HealthData />').buffer,
    })
    fireEvent.change(screen.getByLabelText('Apple Health export file'), {
      target: { files: [file] },
    })
    await userEvent.click(screen.getByRole('button', { name: 'Import health data' }))

    // Before slow GET #2 resolves: neutral Updating state, stale counts/size masked, health clear blocked, truthful succeeded report visible.
    await waitFor(() => expect(settingsGets).toBe(2))
    expect(screen.getByText('Updating')).toBeVisible()
    expect(screen.queryByText('Active')).not.toBeInTheDocument()
    expect(screen.queryByText('40 records')).not.toBeInTheDocument()
    expect(screen.getByTestId('mgmt-dataset')).toHaveTextContent('none')
    expect(screen.getByTestId('mgmt-health-bytes')).toHaveTextContent('masked')
    expect(screen.getByTestId('mgmt-import-busy')).toHaveTextContent('true')
    expect(screen.getByText('replacement.xml · Succeeded')).toBeVisible()
    expect(screen.getByText('Imported 5 records.')).toBeVisible()
    expect(screen.queryByText(/unknown to unknown/i)).not.toBeInTheDocument()

    // Now fail GET #2: must keep masking old data (never reassert 40 records as Active) and allow retry.
    await act(async () => {
      resolvePostImportRefresh?.('fail')
    })
    expect(await screen.findByRole('alert')).toHaveTextContent(/Could not refresh settings/i)
    expect(screen.getByText('Refresh needed')).toBeVisible()
    expect(screen.queryByText('Active')).not.toBeInTheDocument()
    expect(screen.queryByText('40 records')).not.toBeInTheDocument()
    expect(screen.getByTestId('mgmt-dataset')).toHaveTextContent('none')
    expect(screen.getByTestId('mgmt-health-bytes')).toHaveTextContent('masked')
    expect(screen.getByTestId('mgmt-stale')).toHaveTextContent('true')
    expect(screen.getByTestId('mgmt-import-busy')).toHaveTextContent('true')
    expect(screen.getByText('replacement.xml · Succeeded')).toBeVisible()
    expect(screen.getByText('Imported 5 records.')).toBeVisible()

    // Click Retry refresh: GET #3 succeeds with new dataset ds_2.
    await userEvent.click(screen.getByRole('button', { name: 'Retry refresh' }))
    expect(await screen.findByText('5 records')).toBeVisible()
    expect(screen.getByText('Active')).toBeVisible()
    expect(screen.getByText('1 Jul 2026 to 5 Jul 2026')).toBeVisible()
    expect(screen.getByTestId('mgmt-dataset')).toHaveTextContent('ds_2')
    expect(screen.getByTestId('mgmt-health-bytes')).toHaveTextContent('512')
    expect(screen.getByTestId('mgmt-stale')).toHaveTextContent('false')
    expect(screen.getByTestId('mgmt-import-busy')).toHaveTextContent('false')
    expect(screen.getByText('replacement.xml · Succeeded')).toBeVisible()
  })

  it('immediately invalidates dataset, masks removed health size, and suppresses stale succeeded import after confirmed health clear even if refresh fails', async () => {
    server.use(
      http.get('/api/imports', () =>
        HttpResponse.json([
          {
            id: 'job_ok',
            filename: 'sample.xml',
            state: 'succeeded',
            progress: 100,
            report: {
              dataset_version_id: 'ds_1',
              counts: { records: 40 },
              coverage_start: '2026-06-01',
              coverage_end: '2026-06-10',
            },
            error: null,
            created_at: '2026-08-05T10:00:00Z',
            started_at: '2026-08-05T10:00:01Z',
            completed_at: '2026-08-05T10:00:02Z',
          },
        ]),
      ),
    )

    render(<SettingsView />)
    expect(await screen.findByText('sample.xml · Succeeded')).toBeVisible()
    expect(screen.getByText('40 records')).toBeVisible()
    expect(screen.getByTestId('mgmt-health-bytes')).toHaveTextContent('2048')

    // Even if the follow-up refresh fails after confirmed clear, dataset, health size, and succeeded job are invalidated immediately.
    server.use(http.get('/api/settings', () => HttpResponse.json({}, { status: 500 })))
    await userEvent.click(screen.getByRole('button', { name: 'Confirm mock health clear' }))

    expect(await screen.findByText('No health dataset has been imported yet.')).toBeVisible()
    expect(screen.queryByText('sample.xml · Succeeded')).not.toBeInTheDocument()
    expect(screen.getByTestId('mgmt-dataset')).toHaveTextContent('none')
    expect(screen.getByTestId('mgmt-health-bytes')).toHaveTextContent('masked')
    expect(await screen.findByRole('alert')).toHaveTextContent(/Could not refresh settings/i)
    expect(screen.getByTestId('mgmt-stale')).toHaveTextContent('true')
  })

  it('suppresses a stale succeeded import without issuing duplicate initial settings loads', async () => {
    let settingsGets = 0
    server.use(
      http.get('/api/settings', () => {
        settingsGets += 1
        return HttpResponse.json({
          ...BASE_SETTINGS,
          dataset: { ...BASE_SETTINGS.dataset!, id: 'ds_newer' },
        })
      }),
      http.get('/api/imports', () =>
        HttpResponse.json([
          {
            id: 'job_old',
            filename: 'old.xml',
            state: 'succeeded',
            progress: 100,
            report: { dataset_version_id: 'ds_older', counts: { records: 10 } },
            error: null,
            created_at: '2026-08-05T10:00:00Z',
            started_at: '2026-08-05T10:00:01Z',
            completed_at: '2026-08-05T10:00:02Z',
          },
        ]),
      ),
    )

    const { unmount } = render(<SettingsView />)
    await screen.findByRole('heading', { level: 2, name: 'Settings & data controls' })
    await waitFor(() =>
      expect(screen.queryByText('Checking active imports…')).not.toBeInTheDocument(),
    )
    expect(screen.queryByText('old.xml · Succeeded')).not.toBeInTheDocument()
    expect(settingsGets).toBe(1)
    unmount()

    server.use(
      http.get('/api/settings', () =>
        HttpResponse.json({
          ...BASE_SETTINGS,
          dataset: null,
          quality: { ...BASE_SETTINGS.quality, active: false },
        }),
      ),
    )

    render(<SettingsView />)
    await screen.findByText('No health dataset has been imported yet.')
    await waitFor(() =>
      expect(screen.queryByText('Checking active imports…')).not.toBeInTheDocument(),
    )
    expect(screen.queryByText('old.xml · Succeeded')).not.toBeInTheDocument()
  })

  it('reports lost poll 404 as status unknown without fake running text, recovers via discovery retry, and coordinates healthBusy', async () => {
    let listCalls = 0
    server.use(
      http.get('/api/imports', () => {
        listCalls += 1
        if (listCalls === 1) {
          return HttpResponse.json([
            {
              id: 'j_lost',
              filename: 'export.xml',
              state: 'running',
              progress: 0,
              report: null,
              error: null,
              created_at: '2026-08-05T10:00:00Z',
              started_at: '2026-08-05T10:00:01Z',
              completed_at: null,
            },
          ])
        }
        return HttpResponse.json([])
      }),
      http.get('/api/imports/j_lost', () => new HttpResponse(null, { status: 404 })),
    )

    render(<SettingsView />)
    await screen.findByRole('heading', { level: 2, name: 'Settings & data controls' })
    expect(screen.getByTestId('mgmt-import-busy')).toHaveTextContent('true')

    // After poll returns 404: status unknown (never fake "export.xml · running"), picker enabled, importBusy stays true.
    expect(
      await screen.findByText(/unknown or interrupted/i, {}, { timeout: 3000 }),
    ).toBeInTheDocument()
    expect(screen.queryByText(/export\.xml · running/i)).not.toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('export.xml · Status unknown')
    expect(screen.getByLabelText('Apple Health export file')).toBeEnabled()
    expect(screen.getByTestId('mgmt-import-busy')).toHaveTextContent('true')

    // Health busy from SettingsDataManagement disables import controls.
    await userEvent.click(screen.getByRole('button', { name: 'Start health busy' }))
    expect(screen.getByLabelText('Apple Health export file')).toBeDisabled()
    await userEvent.click(screen.getByRole('button', { name: 'Stop health busy' }))
    expect(screen.getByLabelText('Apple Health export file')).toBeEnabled()

    // Discovery retry clears the unknown state and restores mgmt-import-busy to false.
    await userEvent.click(screen.getByRole('button', { name: 'Check active imports' }))
    await waitFor(() => expect(screen.getByTestId('mgmt-import-busy')).toHaveTextContent('false'))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('never issues GET /api/settings after unmount even if a late child callback fires', async () => {
    let settingsGets = 0
    server.use(
      http.get('/api/settings', () => {
        settingsGets += 1
        return HttpResponse.json(BASE_SETTINGS)
      }),
    )

    const { unmount } = render(<SettingsView />)
    await screen.findByRole('heading', { level: 2, name: 'Settings & data controls' })
    expect(settingsGets).toBe(1)

    const lateRefresh = capturedCallbacks.onRefresh
    const lateCleared = capturedCallbacks.onCleared
    unmount()

    await act(async () => {
      await lateRefresh?.()
      await lateCleared?.('cache')
    })
    expect(settingsGets).toBe(1)
  })

  it('detects synthetic demo strictly from exact injected banner immediately before #root without repeating the banner or disabled form', async () => {
    const mountWithBanner = (bannerText: string, addSpacer = false) => {
      document.body.innerHTML = ''
      const banner = document.createElement('div')
      banner.textContent = bannerText
      const root = document.createElement('div')
      root.id = 'root'
      if (addSpacer) {
        const spacer = document.createElement('div')
        document.body.append(banner, spacer, root)
      } else {
        document.body.append(banner, root)
      }
      return render(<SettingsView />, { container: root })
    }

    // Wrong banner text immediately before #root must NOT trigger demo mode.
    const first = mountWithBanner('Synthetic demo · Other text')
    await screen.findByRole('heading', { level: 2, name: 'Settings & data controls' })
    expect(screen.getByLabelText('Apple Health export file')).toBeInTheDocument()
    expect(screen.getByTestId('provider-demo')).toHaveTextContent('false')
    expect(screen.getByTestId('mgmt-demo')).toHaveTextContent('false')
    first.unmount()

    // Exact text NOT immediately before #root (spacer between banner and #root) must NOT trigger demo mode.
    const second = mountWithBanner(DEMO_BANNER_TEXT, true)
    await screen.findByRole('heading', { level: 2, name: 'Settings & data controls' })
    expect(screen.getByLabelText('Apple Health export file')).toBeInTheDocument()
    expect(screen.getByTestId('provider-demo')).toHaveTextContent('false')
    second.unmount()

    // Exact normalized text immediately before #root enables demo mode without duplicating the top banner or disabled form.
    mountWithBanner(`  ${DEMO_BANNER_TEXT}  \n`)
    await screen.findByRole('heading', { level: 2, name: 'Settings & data controls' })

    expect(screen.queryByRole('note', { name: 'Synthetic demo notice' })).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Apple Health export file')).not.toBeInTheDocument()
    expect(screen.getByText(/Imports are disabled in the synthetic demo/i)).toBeVisible()
    expect(screen.getByTestId('provider-demo')).toHaveTextContent('true')
    expect(screen.getByTestId('mgmt-demo')).toHaveTextContent('true')
  })

  it('detects synthetic demo from the static two-span div banner directly preceding #root', async () => {
    document.body.innerHTML = ''
    const banner = document.createElement('div')
    banner.className = 'tti-demo-banner'
    const summary = document.createElement('span')
    summary.className = 'tti-demo-summary'
    summary.textContent = 'Synthetic demo · Changes are temporary.'
    const detail = document.createElement('span')
    detail.className = 'tti-demo-detail'
    detail.textContent = 'Imports and model controls are disabled.'
    banner.append(summary, ' ', detail)
    const root = document.createElement('div')
    root.id = 'root'
    document.body.append(banner, root)

    render(<SettingsView />, { container: root })
    await screen.findByRole('heading', { level: 2, name: 'Settings & data controls' })

    expect(summary).toBeVisible()
    expect(detail).toBeVisible()
    expect(screen.queryByRole('note', { name: 'Synthetic demo notice' })).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Apple Health export file')).not.toBeInTheDocument()
    expect(screen.getByText(/Imports are disabled in the synthetic demo/i)).toBeVisible()
    expect(screen.getByTestId('provider-demo')).toHaveTextContent('true')
    expect(screen.getByTestId('mgmt-demo')).toHaveTextContent('true')
  })
})
