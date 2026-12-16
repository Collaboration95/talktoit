import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import { SettingsView } from '@/components/settings-view'
import type { Settings } from '@/api/settings'

const server = setupServer(http.get('/api/imports', () => HttpResponse.json([])))
const originalShowModal = HTMLDialogElement.prototype.showModal
const originalClose = HTMLDialogElement.prototype.close

beforeAll(() => {
  server.listen()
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
    counts: { records: 1234 },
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
      pidfile: '/tmp/litert.pid',
      log_path: '/tmp/litert.log',
    },
    litert_health: null,
  },
  storage: {
    app_state_bytes: 0,
    health_db_bytes: 0,
    cache: { entries: 3, bytes: 0 },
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
    metric_states: { steps: 'available', sleep: 'out_of_range' },
    vocabulary: ['available', 'unavailable', 'out_of_range', 'unsupported', 'malformed'],
  },
}

function seedSuccess(settings: Settings = SETTINGS) {
  server.use(http.get('/api/settings', () => HttpResponse.json(settings)))
}

describe('SettingsView', () => {
  it('shows loading then dataset and privacy details', async () => {
    seedSuccess()
    render(<SettingsView />)
    expect(screen.getByText(/loading settings/i)).toBeInTheDocument()
    await waitFor(() => expect(screen.getByText('Settings & data controls')).toBeInTheDocument())
    const privacy = screen.getByRole('region', { name: 'Privacy' })
    expect(within(privacy).getByText('Local only')).toBeVisible()
    expect(privacy).not.toHaveTextContent(/hosted requests off/i)
    expect(
      screen.getByRole('option', { name: 'Local only — hosted requests off' }),
    ).toBeInTheDocument()
    expect(screen.getByText(/1,?234 records/)).toBeInTheDocument()
    const datasetHeading = screen.getByRole('heading', { name: 'Health dataset' })
    const importHeading = screen.getByRole('heading', { name: 'Import Apple Health data' })
    expect(
      datasetHeading.compareDocumentPosition(importHeading) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
    expect(within(privacy).getByText('Off')).toBeVisible()
    await act(async () => {})
  })

  it('renders a no-dataset empty state with the import picker prioritized first', async () => {
    seedSuccess({ ...SETTINGS, dataset: null, quality: { ...SETTINGS.quality, active: false } })
    render(<SettingsView />)
    await waitFor(() =>
      expect(screen.getByText(/no health dataset has been imported yet/i)).toBeInTheDocument(),
    )
    const importHeading = screen.getByRole('heading', { name: 'Import Apple Health data' })
    const emptyDataset = screen.getByText(/no health dataset has been imported yet/i)
    expect(
      importHeading.compareDocumentPosition(emptyDataset) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
    expect(screen.queryByRole('group', { name: 'Dataset summary' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Import health data' })).toBeDisabled()
    expect(screen.queryByText(/replaces active data/i)).not.toBeInTheDocument()
    expect(screen.queryByText('Which readings count?')).not.toBeInTheDocument()
    await act(async () => {})
  })

  it('shows an error state when the API fails', async () => {
    server.use(http.get('/api/settings', () => HttpResponse.json({}, { status: 500 })))
    render(<SettingsView />)
    await waitFor(() =>
      expect(screen.getByText(/settings request failed: 500/i)).toBeInTheDocument(),
    )
    expect(screen.queryByText('Which readings count?')).not.toBeInTheDocument()
    await act(async () => {})
  })

  it('relabels storage history and clears each scope after confirmation', async () => {
    seedSuccess()
    let deleteCount = 0
    server.use(
      http.delete('/api/settings/history', () => {
        deleteCount += 1
        return HttpResponse.json({ deleted: 2, scope: 'history' })
      }),
    )
    render(<SettingsView />)
    await waitFor(() => expect(screen.getByText('Clear stored data')).toBeInTheDocument())
    await userEvent.click(screen.getByText('Clear stored data'))

    const historyButton = screen.getByRole('button', { name: /clear chat history/i })
    await userEvent.click(historyButton)
    const dialog = screen.getByRole('alertdialog')
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus()
    expect(
      within(dialog).getByRole('button', { name: /confirm: clear chat history\?/i }),
    ).toBeInTheDocument()

    await userEvent.click(
      within(dialog).getByRole('button', { name: /confirm: clear chat history\?/i }),
    )
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    expect(deleteCount).toBe(1)
    expect(historyButton).toHaveFocus()
    await act(async () => {})
  })

  it('marks the health clear action distinctly and requires confirmation', async () => {
    seedSuccess()
    render(<SettingsView />)
    await waitFor(() => expect(screen.getByText('Clear stored data')).toBeInTheDocument())
    await userEvent.click(screen.getByText('Clear stored data'))

    await userEvent.click(screen.getByRole('button', { name: /clear imported health data/i }))
    const dialog = screen.getByRole('alertdialog')
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus()
    expect(
      within(dialog).getByRole('button', { name: /confirm: clear imported health data\?/i }),
    ).toBeInTheDocument()
    await act(async () => {})
  })

  it('shows a stopped-server notice when the local LLM is down', async () => {
    seedSuccess()
    render(<SettingsView />)
    await waitFor(() => expect(screen.getByText('Settings & data controls')).toBeInTheDocument())
    expect(
      screen.getByText(/built-in questions still work when local \(litert\) is stopped\./i),
    ).toBeInTheDocument()
    await act(async () => {})
  })

  it('uploads an XML export and refreshes the active dataset', async () => {
    seedSuccess()
    let statusPolls = 0
    server.use(
      http.post('/api/imports', () =>
        HttpResponse.json(
          {
            id: 'job_1',
            filename: 'export.xml',
            state: 'queued',
            progress: 0,
            report: null,
            error: null,
            created_at: '2026-09-09T00:00:00Z',
            started_at: null,
            completed_at: null,
          },
          { status: 202 },
        ),
      ),
      http.get('/api/imports/job_1', () => {
        statusPolls += 1
        return HttpResponse.json({
          id: 'job_1',
          filename: 'export.xml',
          state: 'succeeded',
          progress: 100,
          report: {
            counts: { records: 2 },
            coverage_start: '2026-01-01',
            coverage_end: '2026-08-31',
          },
          error: null,
          created_at: '2026-09-09T00:00:00Z',
          started_at: '2026-09-09T00:00:01Z',
          completed_at: '2026-09-09T00:00:02Z',
        })
      }),
    )
    render(<SettingsView />)
    await waitFor(() =>
      expect(screen.getByLabelText('Apple Health export file')).toBeInTheDocument(),
    )

    const user = userEvent.setup()
    const file = new File(['<HealthData />'], 'export.xml', { type: 'application/xml' })
    // jsdom's File implementation omits arrayBuffer(), while real browsers
    // provide it for the upload fallback used by the API client.
    Object.defineProperty(file, 'arrayBuffer', {
      value: async () => new TextEncoder().encode('<HealthData />').buffer,
    })
    await user.upload(screen.getByLabelText('Apple Health export file'), file)
    await user.click(screen.getByRole('button', { name: 'Import health data' }))

    await waitFor(() => expect(screen.getByText(/Imported 2 records/)).toBeInTheDocument(), {
      timeout: 3000,
    })
    expect(statusPolls).toBeGreaterThan(0)
    await waitFor(() => expect(screen.getAllByText('Which readings count?')).toHaveLength(1))
  })

  it('hides the stopped-server notice when the local LLM is running', async () => {
    seedSuccess({
      ...SETTINGS,
      provider: {
        ...SETTINGS.provider,
        litert_status: { ...SETTINGS.provider.litert_status!, running: true, pid: 123 },
      },
    })
    render(<SettingsView />)
    await waitFor(() => expect(screen.getByText('Settings & data controls')).toBeInTheDocument())
    expect(
      screen.queryByText(/built-in questions still work when local \(litert\) is stopped/i),
    ).not.toBeInTheDocument()
    await act(async () => {})
  })

  it('shows reading eligibility note once before Data quality', async () => {
    const quality = { ...SETTINGS.quality, metric_states: { steps: 'malformed' } }
    let settingsRequests = 0
    server.use(
      http.get('/api/settings', () => {
        settingsRequests += 1
        return HttpResponse.json({ ...SETTINGS, quality })
      }),
    )
    render(<SettingsView />)
    const section = await screen.findByRole('region', { name: 'Health dataset and import' })
    const summary = within(section).getByText('Which readings count?')
    const details = summary.closest('details')
    const group = within(section).getByRole('group', { name: 'Dataset summary' })
    const dq = within(section).getByText('Data quality & metadata')
    expect(screen.getAllByText('Which readings count?')).toHaveLength(1)
    expect(group.compareDocumentPosition(summary) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(summary.compareDocumentPosition(dq) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(details).not.toHaveAttribute('open')
    const requestsBeforeToggle = settingsRequests
    await userEvent.click(summary)
    expect(details).toHaveAttribute('open')
    expect(details).toHaveTextContent(/A recorded zero counts\..*units we don’t support\./)
    await userEvent.click(summary)
    expect(details).not.toHaveAttribute('open')
    expect(settingsRequests).toBe(requestsBeforeToggle)
  })

  it('hides reading eligibility note when settings refresh becomes stale', async () => {
    let settingsRequests = 0
    server.use(
      http.get('/api/settings', () => {
        settingsRequests += 1
        if (settingsRequests === 1) return HttpResponse.json(SETTINGS)
        return HttpResponse.json({}, { status: 500 })
      }),
      http.delete('/api/settings/history', () =>
        HttpResponse.json({ deleted: 2, scope: 'history' }),
      ),
    )
    render(<SettingsView />)
    const section = await screen.findByRole('region', { name: 'Health dataset and import' })
    expect(within(section).getByText('Which readings count?')).toBeInTheDocument()
    await userEvent.click(screen.getByText('Clear stored data'))
    await userEvent.click(screen.getByRole('button', { name: /clear chat history/i }))
    const dialog = screen.getByRole('alertdialog')
    await userEvent.click(
      within(dialog).getByRole('button', { name: /confirm: clear chat history\?/i }),
    )
    await waitFor(() => expect(screen.getByText(/could not refresh settings/i)).toBeInTheDocument())
    expect(within(section).queryByText('Which readings count?')).not.toBeInTheDocument()
  })
})

it('distinguishes a reachable external endpoint with a missing model from a stopped server', async () => {
  seedSuccess({
    ...SETTINGS,
    provider: {
      ...SETTINGS.provider,
      provider: 'local',
      litert_status: {
        ...SETTINGS.provider.litert_status!,
        running: false,
        endpoint_reachable: true,
        model_available: false,
        available: false,
      },
      litert_health: {
        ok: false,
        endpoint_reachable: true,
        model_available: false,
        error: 'Selected model is unavailable',
      },
    },
  })
  render(<SettingsView />)
  expect(
    await screen.findByText(/endpoint reachable; selected model unavailable/i),
  ).toBeInTheDocument()
  expect(screen.queryByText(/Stopped — chat uses/i)).not.toBeInTheDocument()
})

it('shows effective local privacy when a previously saved hosted mode remains in configuration', async () => {
  seedSuccess({
    ...SETTINGS,
    provider: {
      ...SETTINGS.provider,
      provider: 'local',
      mode: 'remote_planning_and_narration',
      egress_categories: [],
    },
  })
  render(<SettingsView />)
  const privacy = await screen.findByRole('region', { name: 'Privacy' })
  expect(within(privacy).getByText('Local only')).toBeVisible()
  expect(privacy).not.toHaveTextContent(/hosted requests off/i)
  expect(privacy).not.toHaveTextContent('Remote planning + narration')
})

it('shows a single top blocked notice above imports with keyboard Edit address and updates after repair', async () => {
  const user = userEvent.setup()
  const { litert_status: _omitStatus, ...groqProvider } = SETTINGS.provider
  let current: Settings = {
    ...SETTINGS,
    provider: {
      ...groqProvider,
      provider: 'groq',
      mode: 'remote_planning',
      base_url: '',
      groq_base_url: '',
      egress_categories: ['question text and dataset metadata (planning)'],
    },
  }
  server.use(
    http.get('/api/settings', () => HttpResponse.json(current)),
    http.put('/api/settings/provider', async ({ request }) => {
      const body = (await request.json()) as Record<string, string>
      current = {
        ...current,
        provider: {
          ...current.provider,
          provider: 'groq',
          mode: 'remote_planning',
          base_url: body['base_url'] ?? '',
          groq_base_url: body['groq_base_url'] ?? '',
          egress_categories: ['question text and dataset metadata (planning)'],
        },
      }
      return HttpResponse.json(current.provider)
    }),
  )

  render(<SettingsView />)
  const blockedNotice = await screen.findByRole('region', { name: 'Effective saved mode' })
  expect(blockedNotice).toHaveTextContent('Hosted access blocked')
  expect(blockedNotice).toHaveTextContent(
    'Remote planning is saved, but the address is invalid. Built-in questions still work.',
  )
  expect(blockedNotice.className).toContain('amber')
  expect(blockedNotice.className).not.toContain('teal')

  // Top notice and its Edit address action appear before unrelated dataset/import content.
  const importSection = screen.getByRole('region', { name: 'Health dataset and import' })
  expect(
    blockedNotice.compareDocumentPosition(importSection) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy()
  expect(screen.getAllByRole('button', { name: 'Edit address' })).toHaveLength(1)
  expect(screen.queryByText('Address needed')).not.toBeInTheDocument()

  // Privacy saved-state card is not green Local only while Groq remote planning is saved & blocked.
  const privacy = screen.getByRole('region', { name: 'Privacy' })
  expect(privacy).toHaveTextContent('Hosted access blocked')
  expect(privacy).toHaveTextContent('Remote planning saved (paused)')
  expect(privacy).not.toHaveTextContent('invalid hosted address')
  expect(privacy).not.toHaveTextContent('Local only')

  // Keyboard activation of top Edit address expands Models & endpoints, focuses & scrolls Groq base URL.
  const editButton = within(blockedNotice).getByRole('button', { name: 'Edit address' })
  const groqInput = screen.getByLabelText('Groq base URL')
  expect(groqInput).toHaveAttribute('placeholder', 'Enter hosted address')
  const scrollSpy = vi.fn()
  Object.defineProperty(groqInput, 'scrollIntoView', { configurable: true, value: scrollSpy })
  editButton.focus()
  await user.keyboard('{Enter}')
  expect(groqInput).toHaveFocus()
  expect(scrollSpy).toHaveBeenCalledWith({ block: 'center' })

  await user.type(groqInput, 'https://proxy.example.test/openai/v1')
  // Saved notice stays visible until explicit save; Edit address while open keeps draft and refocuses.
  editButton.focus()
  await user.keyboard(' ')
  expect(groqInput).toHaveFocus()
  expect(groqInput).toHaveValue('https://proxy.example.test/openai/v1')

  await user.click(
    screen.getByRole('checkbox', {
      name: /confirm saving this hosted address and allowing remote question planning with the service at this address/i,
    }),
  )
  await user.click(screen.getByRole('button', { name: 'Save provider' }))

  await waitFor(() => {
    const modePill = screen.getByLabelText('Effective saved mode')
    expect(modePill).toHaveTextContent('Remote planning')
    expect(modePill.className).toContain('amber')
  })
  expect(screen.queryByRole('button', { name: 'Edit address' })).not.toBeInTheDocument()
})

it('describes saved local_only blocked address accurately without implying remote planning was enabled', async () => {
  const { litert_status: _omitStatus, ...groqProvider } = SETTINGS.provider
  seedSuccess({
    ...SETTINGS,
    provider: {
      ...groqProvider,
      provider: 'groq',
      mode: 'local_only',
      base_url: '',
      groq_base_url: '',
      egress_categories: [],
    },
  })

  render(<SettingsView />)
  const blockedNotice = await screen.findByRole('region', { name: 'Effective saved mode' })
  expect(blockedNotice).toHaveTextContent('Hosted access blocked')
  expect(blockedNotice).toHaveTextContent(
    'Hosted requests are off, and the saved address is invalid. Built-in questions still work.',
  )
  expect(blockedNotice).not.toHaveTextContent(/remote planning is saved/i)
})
