import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import {
  effectiveSavedMode,
  formatStorageSize,
  hasBlockedHostedDestination,
  isSavedHostedBlocked,
  isValidHostedUrl,
  savedBlockedSummary,
  savedModeLabel,
} from '@/components/settings-format'
import { SettingsProvider } from '@/components/settings-provider'
import type { ProviderConfig } from '@/api/settings'

const BASE_PROVIDER: ProviderConfig = {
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
}

const server = setupServer()
beforeAll(() => server.listen({ onUnhandledRequest: 'error' }))
afterEach(() => server.resetHandlers())
afterAll(() => server.close())

const { litert_status: _omitLitertStatus, ...BASE_GROQ_NO_STATUS } = BASE_PROVIDER

describe('settings-format', () => {
  it('returns short plain saved mode labels and keeps local provider always local', () => {
    expect(savedModeLabel({ ...BASE_PROVIDER, provider: 'local', mode: 'local_only' })).toBe(
      'Local only',
    )
    expect(
      savedModeLabel({
        ...BASE_PROVIDER,
        provider: 'local',
        mode: 'remote_planning_and_narration',
      }),
    ).toBe('Local only')
    expect(savedModeLabel({ ...BASE_PROVIDER, provider: 'groq', mode: 'local_only' })).toBe(
      'Local only',
    )
    expect(savedModeLabel({ ...BASE_PROVIDER, provider: 'groq', mode: 'remote_planning' })).toBe(
      'Remote planning',
    )
    expect(
      savedModeLabel({
        ...BASE_PROVIDER,
        provider: 'groq',
        mode: 'remote_planning_and_narration',
      }),
    ).toBe('Remote planning + narration')
    expect(
      savedModeLabel({
        ...BASE_PROVIDER,
        provider: 'groq',
        mode: 'remote_planning',
        base_url: '',
        groq_base_url: '',
      }),
    ).toBe('Hosted access blocked')
    expect(
      savedModeLabel({
        ...BASE_PROVIDER,
        provider: 'groq',
        mode: 'remote_planning',
        base_url: 'https://direct.example.test/v1',
        groq_base_url: '',
      }),
    ).toBe('Remote planning')
    expect(
      savedModeLabel({
        ...BASE_PROVIDER,
        provider: 'groq',
        mode: 'remote_planning',
        base_url: '',
        groq_base_url: 'https://stale.example.test/v1',
      }),
    ).toBe('Hosted access blocked')

    expect(savedBlockedSummary({ mode: 'remote_planning' })).toBe(
      'Remote planning is saved, but the address is invalid. Built-in questions still work.',
    )
    expect(savedBlockedSummary({ mode: 'remote_planning_and_narration' })).toBe(
      'Remote planning and narration are saved, but the address is invalid. Built-in questions still work.',
    )
    expect(savedBlockedSummary({ mode: 'local_only' })).toBe(
      'Hosted requests are off, and the saved address is invalid. Built-in questions still work.',
    )
  })

  it('validates hosted HTTP(S) destinations and distinguishes blocked vs override vs legacy states', () => {
    expect(isValidHostedUrl('https://api.groq.com/openai/v1')).toBe(true)
    expect(isValidHostedUrl('  https://[2001:db8::1]:8443/custom/v2/  ')).toBe(true)
    expect(isValidHostedUrl('http://127.0.0.1:9801/team/V2')).toBe(true)
    expect(isValidHostedUrl('http://localhost:8080/openai/v1')).toBe(true)
    expect(isValidHostedUrl('https://my_service.local:8443/Team/V2')).toBe(true)
    expect(isValidHostedUrl('https://bücher.example.test/v1')).toBe(true)
    expect(isValidHostedUrl('https://api.groq.com./openai/v1')).toBe(true)
    expect(isValidHostedUrl('https://api.groq.com/Team/V2%20ok')).toBe(true)
    expect(isValidHostedUrl('http://127.0.0.0/v1')).toBe(true)

    for (const bad of [
      '',
      '   ',
      'https://user:decoy-secret@api.example.test/v1',
      'https://@api.example.test/v1',
      'https://api.example.test/v1?token=decoy',
      'https://api.example.test/v1#frag',
      'https://api.example.test/v1\n',
      '\thttps://api.example.test/v1',
      'https://[::1]80/v1',
      'https://api.example.test:8_0/v1',
      'https://api.example.test:+80/v1',
      'https://api.example.test:0/v1',
      'https://api.example.test:70000/v1',
      'https://api.example.test:/v1',
      'https://api.example.test/v1%ZZ',
      'https://api%2egroq.com/v1',
      'https://%61pi.groq.com/v1',
      'https://api\u3002groq.com/v1',
      'https://api\uff0egroq.com/v1',
      'https://api\uff61groq.com/v1',
      'http://0127.0.0.1/v1',
      'http://127.0.0.01/v1',
      'http://0177.0.0.1/v1',
      'http://012.0.0.1/v1',
      'https://1.2.3.4./v1',
      'https://api.groq.com/v1\u200b',
      'https://api\u200b.groq.com/v1',
      'https://api.groq.com/v1\ufeff',
      'https://api.groq.com/v1\u202e',
      'https://api.groq.com/v1\u00ad',
      'https://api.groq.com/v1\u0085',
      'ftp://api.example.test/v1',
      'http://0.0.0.0:8080/v1',
      'http://[::]:8080/v1',
      'http://127.1/v1',
      'http://0x7f000001/v1',
      'not-a-url',
    ]) {
      expect(isValidHostedUrl(bad), bad).toBe(false)
    }

    const blockedGroq: ProviderConfig = {
      ...BASE_PROVIDER,
      provider: 'groq',
      mode: 'remote_planning',
      base_url: '',
      groq_base_url: '',
    }
    expect(hasBlockedHostedDestination(blockedGroq)).toBe(true)
    expect(isSavedHostedBlocked(blockedGroq)).toBe(true)
    expect(effectiveSavedMode(blockedGroq)).toBe('local_only')

    const validOverrideWithEmptyAlias: ProviderConfig = {
      ...BASE_PROVIDER,
      provider: 'groq',
      mode: 'remote_planning',
      base_url: 'https://direct.example.test/v1',
      groq_base_url: '',
    }
    expect(hasBlockedHostedDestination(validOverrideWithEmptyAlias)).toBe(false)
    expect(isSavedHostedBlocked(validOverrideWithEmptyAlias)).toBe(false)
    expect(effectiveSavedMode(validOverrideWithEmptyAlias)).toBe('remote_planning')

    const blockedActiveWithStaleAlias: ProviderConfig = {
      ...BASE_PROVIDER,
      provider: 'groq',
      mode: 'remote_planning',
      base_url: '',
      groq_base_url: 'https://stale.example.test/v1',
    }
    expect(hasBlockedHostedDestination(blockedActiveWithStaleAlias)).toBe(true)
    expect(isSavedHostedBlocked(blockedActiveWithStaleAlias)).toBe(true)
    expect(effectiveSavedMode(blockedActiveWithStaleAlias)).toBe('local_only')

    const localWithBlockedHosted: ProviderConfig = {
      ...BASE_PROVIDER,
      provider: 'local',
      mode: 'remote_planning',
      base_url: 'http://127.0.0.1:9379/v1',
      groq_base_url: '',
    }
    expect(hasBlockedHostedDestination(localWithBlockedHosted)).toBe(true)
    expect(isSavedHostedBlocked(localWithBlockedHosted)).toBe(false)
    expect(effectiveSavedMode(localWithBlockedHosted)).toBe('local_only')

    const legacyNullLocal: ProviderConfig = {
      ...BASE_PROVIDER,
      provider: 'local',
      mode: 'local_only',
      base_url: null,
      groq_base_url: null,
    }
    expect(hasBlockedHostedDestination(legacyNullLocal)).toBe(false)
    expect(isSavedHostedBlocked(legacyNullLocal)).toBe(false)
  })

  it('formats binary storage sizes with up to 1 decimal including GiB, 0 B, and dash for invalid input', () => {
    expect(formatStorageSize(0)).toBe('0 B')
    expect(formatStorageSize(512)).toBe('512 B')
    expect(formatStorageSize(1024)).toBe('1 KiB')
    expect(formatStorageSize(1536)).toBe('1.5 KiB')
    expect(formatStorageSize(6_500_000)).toBe('6.2 MiB')
    expect(formatStorageSize(1024 ** 3)).toBe('1 GiB')
    expect(formatStorageSize(4_850_369_370)).toBe('4.5 GiB')
    expect(formatStorageSize(null)).toBe('—')
    expect(formatStorageSize(undefined)).toBe('—')
    expect(formatStorageSize(-1)).toBe('—')
    expect(formatStorageSize(Number.NaN)).toBe('—')
    expect(formatStorageSize(Number.POSITIVE_INFINITY)).toBe('—')
  })
})

describe('SettingsProvider', () => {
  it('shows compact Privacy region and data boundary without implying Groq is active in local_only mode', () => {
    const props = {
      demo: false,
      onRefresh: vi.fn().mockResolvedValue(undefined),
      onSaved: vi.fn(),
    }
    const { rerender } = render(<SettingsProvider {...props} provider={BASE_PROVIDER} />)

    const privacy = screen.getByRole('region', { name: 'Privacy' })
    expect(within(privacy).getByText('Local only')).toBeInTheDocument()
    expect(privacy).not.toHaveTextContent(/hosted requests off/i)
    expect(
      screen.getByRole('option', { name: 'Local only — hosted requests off' }),
    ).toBeInTheDocument()
    expect(privacy).toHaveTextContent('Selected hosted service — inactive')
    expect(privacy).toHaveTextContent('Hosted requests')
    expect(within(privacy).getByText('Off')).toBeInTheDocument()
    expect(privacy).not.toHaveTextContent('Groq hosted')
    expect(privacy).not.toHaveTextContent(/no network egress|on this device/i)
    expect(privacy).toHaveTextContent(
      /your browser sends questions to the computer running talk to it\. imports and health queries run there\./i,
    )
    expect(privacy).toHaveTextContent(
      /doesn’t add raw health records or gps route coordinates to model requests/i,
    )
    expect(privacy).toHaveTextContent(
      /with this setting, chat doesn’t send questions to a model\./i,
    )
    expect(privacy).not.toHaveTextContent(
      /no model is active|local litert server|some questions may send/i,
    )
    expect(privacy).toHaveTextContent(
      /if you enable remote planning, the service at the saved address may receive your full question, including anything you paste, the date range and names of metrics and activities\./i,
    )
    expect(privacy).toHaveTextContent(
      /enabling narration also allows dates and rounded measurements\./i,
    )

    rerender(<SettingsProvider {...props} provider={BASE_GROQ_NO_STATUS} />)
    expect(privacy).toHaveTextContent(
      /with this setting, chat doesn’t send questions to a model\./i,
    )
    expect(privacy).not.toHaveTextContent(/no model is active/i)

    rerender(
      <SettingsProvider
        {...props}
        provider={{
          ...BASE_PROVIDER,
          litert_status: {
            ...BASE_PROVIDER.litert_status!,
            running: true,
            available: true,
            ownership: 'external',
          },
        }}
      />,
    )
    expect(privacy).toHaveTextContent(
      /with this setting, chat doesn’t send questions to a model\./i,
    )
    expect(privacy).not.toHaveTextContent(/no model is active/i)
  })

  it('shows effective local privacy and local LiteRT recipient when local provider has a previously saved remote mode', () => {
    render(
      <SettingsProvider
        provider={{
          ...BASE_PROVIDER,
          provider: 'local',
          mode: 'remote_planning_and_narration',
          egress_categories: [],
        }}
        demo={false}
        onRefresh={vi.fn().mockResolvedValue(undefined)}
        onSaved={vi.fn()}
      />,
    )

    const privacy = screen.getByRole('region', { name: 'Privacy' })
    expect(within(privacy).getByText('Local only')).toBeInTheDocument()
    expect(privacy).not.toHaveTextContent(/hosted requests off/i)
    expect(privacy).toHaveTextContent('Local (LiteRT) on the app computer')
    expect(privacy).toHaveTextContent(
      /when needed, the local litert server can receive your full question, including anything you paste\. planning includes the date range and names of metrics and activities\. narration can include dates and rounded measurements\./i,
    )
    expect(privacy).not.toHaveTextContent(
      /Remote planning \+ narration|if you enable remote planning/i,
    )
  })

  it('places primary Save provider button above optional Local server controls', () => {
    render(
      <SettingsProvider
        provider={BASE_PROVIDER}
        demo={false}
        onRefresh={vi.fn().mockResolvedValue(undefined)}
        onSaved={vi.fn()}
      />,
    )

    const saveButton = screen.getByRole('button', { name: 'Save provider' })
    const serverSummary = screen.getByText('Local server')
    expect(
      saveButton.compareDocumentPosition(serverSummary) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
  })

  it('trims values, sets active payload fields, preserves saved remote mode when local, and calls onSaved then onRefresh', async () => {
    const user = userEvent.setup()
    const events: string[] = []
    let receivedPayload: Record<string, unknown> | null = null

    server.use(
      http.put('/api/settings/provider', async ({ request }) => {
        receivedPayload = (await request.json()) as Record<string, unknown>
        events.push('put')
        return HttpResponse.json({
          ...BASE_PROVIDER,
          provider: 'local',
          mode: 'remote_planning',
          model: 'gemma4-e2b-custom',
          base_url: 'http://127.0.0.1:9379/v1',
          groq_model: 'llama-3.3-70b-versatile',
          groq_base_url: 'https://api.groq.com/openai/v1',
          litert_model: 'gemma4-e2b-custom',
          litert_base_url: 'http://127.0.0.1:9379/v1',
          egress_categories: [],
        })
      }),
    )

    const onSaved = vi.fn(() => {
      events.push('onSaved')
    })
    const onRefresh = vi.fn(async () => {
      events.push('onRefresh')
    })

    render(
      <SettingsProvider
        provider={{ ...BASE_PROVIDER, provider: 'groq', mode: 'remote_planning' }}
        demo={false}
        onRefresh={onRefresh}
        onSaved={onSaved}
      />,
    )

    await user.click(screen.getByRole('button', { name: 'Local (LiteRT)' }))
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument()

    await user.click(screen.getByText('Models & endpoints'))
    const litertModelInput = screen.getByLabelText('LiteRT model')
    await user.clear(litertModelInput)
    await user.type(litertModelInput, '  gemma4-e2b-custom  ')

    await user.click(screen.getByRole('button', { name: 'Save provider' }))

    await waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(1))
    expect(events).toEqual(['put', 'onSaved', 'onRefresh'])
    expect(receivedPayload).toEqual({
      provider: 'local',
      mode: 'remote_planning',
      groq_model: 'llama-3.3-70b-versatile',
      groq_base_url: 'https://api.groq.com/openai/v1',
      litert_model: 'gemma4-e2b-custom',
      litert_base_url: 'http://127.0.0.1:9379/v1',
      model: 'gemma4-e2b-custom',
      base_url: 'http://127.0.0.1:9379/v1',
    })
    expect(onSaved).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'local', mode: 'remote_planning' }),
    )
    expect(screen.queryByText('Unsaved changes')).not.toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent(
      /provider saved — local \(litert\) selected\. hosted requests are off\./i,
    )
  })

  it('never discards an unsaved draft when an unrelated settings refresh arrives', async () => {
    const user = userEvent.setup()
    const onRefresh = vi.fn().mockResolvedValue(undefined)
    const onSaved = vi.fn()

    const { rerender } = render(
      <SettingsProvider
        provider={BASE_PROVIDER}
        demo={false}
        onRefresh={onRefresh}
        onSaved={onSaved}
      />,
    )

    await user.selectOptions(screen.getByRole('combobox'), 'remote_planning')
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument()
    const save = screen.getByRole('button', { name: 'Save provider' })
    expect(save).toHaveAccessibleDescription(
      /Saving allows the service at this address to receive your full question \(including anything you paste\) with your dataset date range, metric names, and activity names for planning\./,
    )
    await user.selectOptions(screen.getByRole('combobox'), 'remote_planning_and_narration')
    expect(save).toHaveAccessibleDescription(
      /plus dates and selected rounded measurements for narration\./,
    )
    expect(
      within(screen.getByRole('region', { name: 'Privacy' })).getByText('Off'),
    ).toBeInTheDocument()
    await user.selectOptions(screen.getByRole('combobox'), 'remote_planning')

    rerender(
      <SettingsProvider
        provider={{
          ...BASE_PROVIDER,
          litert_status: { ...BASE_PROVIDER.litert_status!, running: true, pid: 42 },
        }}
        demo={false}
        onRefresh={onRefresh}
        onSaved={onSaved}
      />,
    )

    expect(screen.getByRole('combobox')).toHaveValue('remote_planning')
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument()
  })

  it('distinguishes failed saves, preserves draft, and recovers on retry without promising remote calls', async () => {
    const user = userEvent.setup()
    let attempt = 0
    server.use(
      http.put('/api/settings/provider', () => {
        attempt += 1
        if (attempt === 1) {
          return HttpResponse.json({ detail: 'Invalid endpoint' }, { status: 422 })
        }
        return HttpResponse.json({
          ...BASE_PROVIDER,
          provider: 'groq',
          mode: 'remote_planning',
          egress_categories: ['question text and dataset metadata (planning)'],
        })
      }),
    )

    const onSaved = vi.fn()
    const onRefresh = vi.fn().mockResolvedValue(undefined)

    render(
      <SettingsProvider
        provider={{ ...BASE_PROVIDER, provider: 'local', mode: 'local_only' }}
        demo={false}
        onRefresh={onRefresh}
        onSaved={onSaved}
      />,
    )

    await user.click(screen.getByRole('button', { name: 'Groq' }))
    await user.selectOptions(screen.getByRole('combobox'), 'remote_planning')
    await user.click(screen.getByRole('button', { name: 'Save provider' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(/422|invalid endpoint/i)
    expect(onSaved).not.toHaveBeenCalled()
    expect(onRefresh).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Groq' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('combobox')).toHaveValue('remote_planning')

    await user.click(screen.getByRole('button', { name: 'Save provider' }))
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    const status = screen.getByRole('status')
    expect(status).toHaveTextContent(
      /remote planning is allowed with the selected hosted service on future chats/i,
    )
    expect(status).not.toHaveTextContent(/will use groq/i)
  })

  it('distinguishes remote planning alone from narration even if the server omits the category list', () => {
    const props = { demo: false, onSaved: vi.fn(), onRefresh: vi.fn() }
    const { rerender } = render(
      <SettingsProvider {...props} provider={{ ...BASE_PROVIDER, mode: 'remote_planning' }} />,
    )
    const privacy = screen.getByRole('region', { name: 'Privacy' })
    expect(privacy).toHaveTextContent('What the hosted service may receive')
    expect(privacy).not.toHaveTextContent('What Groq may receive')
    expect(privacy).toHaveTextContent('Planning: question text and dataset metadata')
    expect(privacy).toHaveTextContent('Remote narration is off.')
    expect(privacy).not.toHaveTextContent(/rounded measurements/i)
    expect(privacy).not.toHaveTextContent(/results stay on this device/i)
    expect(
      screen.queryByText(/built-in questions still work when local \(litert\) is stopped/i),
    ).not.toBeInTheDocument()
    rerender(
      <SettingsProvider
        {...props}
        provider={{ ...BASE_PROVIDER, mode: 'remote_planning_and_narration' }}
      />,
    )
    expect(privacy).toHaveTextContent('Narration: question text and rounded measurements')
    expect(privacy).not.toHaveTextContent('Remote narration is off.')
  })

  it('does not invent local server status when litert_status is absent', () => {
    const { litert_status: _omit, ...providerWithoutStatus } = BASE_PROVIDER
    render(
      <SettingsProvider
        provider={providerWithoutStatus}
        demo={false}
        onRefresh={vi.fn().mockResolvedValue(undefined)}
        onSaved={vi.fn()}
      />,
    )

    expect(screen.queryByText('Local server')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Start local server' })).not.toBeInTheDocument()
  })

  it('keeps local server readiness visible and exposes start/stop controls in the Local server disclosure', async () => {
    const user = userEvent.setup()
    let startCalls = 0
    let stopCalls = 0
    server.use(
      http.post('/api/settings/llm/start', () => {
        startCalls += 1
        return HttpResponse.json({ running: true })
      }),
      http.post('/api/settings/llm/stop', () => {
        stopCalls += 1
        return HttpResponse.json({ running: false })
      }),
    )

    const onRefresh = vi.fn().mockResolvedValue(undefined)
    const { rerender } = render(
      <SettingsProvider
        provider={BASE_PROVIDER}
        demo={false}
        onRefresh={onRefresh}
        onSaved={vi.fn()}
      />,
    )

    expect(
      screen.getByText(/built-in questions still work when local \(litert\) is stopped\./i),
    ).toBeInTheDocument()
    await user.click(screen.getByText('Local server'))
    expect(screen.getByRole('button', { name: 'Stop local server' })).toBeDisabled()
    await user.click(screen.getByRole('button', { name: 'Start local server' }))
    await waitFor(() => expect(startCalls).toBe(1))
    expect(onRefresh).toHaveBeenCalledTimes(1)

    rerender(
      <SettingsProvider
        provider={{
          ...BASE_PROVIDER,
          provider: 'local',
          litert_status: {
            ...BASE_PROVIDER.litert_status!,
            running: true,
            available: true,
            ownership: 'owned',
            pid: 987,
            binary_available: true,
          },
          litert_health: { ok: true, latency_ms: 42 },
        }}
        demo={false}
        onRefresh={onRefresh}
        onSaved={vi.fn()}
      />,
    )

    expect(screen.getByText(/running and ready/i)).toBeInTheDocument()
    expect(screen.getByText(/owned process \(PID 987\)/i)).toBeInTheDocument()
    expect(screen.getByText(/ok \(42 ms\)/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Start local server' })).toBeDisabled()
    await user.click(screen.getByRole('button', { name: 'Stop local server' }))
    await waitFor(() => expect(stopCalls).toBe(1))

    rerender(
      <SettingsProvider
        provider={{
          ...BASE_PROVIDER,
          provider: 'local',
          litert_status: {
            ...BASE_PROVIDER.litert_status!,
            running: false,
            available: false,
            endpoint_reachable: true,
            model_available: false,
            ownership: 'external',
          },
          litert_health: {
            ok: false,
            endpoint_reachable: true,
            model_available: false,
            error: 'Selected model is unavailable',
          },
        }}
        demo={false}
        onRefresh={onRefresh}
        onSaved={vi.fn()}
      />,
    )

    expect(screen.getByText(/endpoint reachable; selected model unavailable/i)).toBeInTheDocument()
    expect(
      screen.queryByText(/built-in questions still work when local \(litert\) is stopped/i),
    ).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Start local server' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Stop local server' })).toBeDisabled()
  })

  it('omits editing and server write controls in demo mode while keeping saved privacy visible', () => {
    render(
      <SettingsProvider
        provider={BASE_PROVIDER}
        demo={true}
        onRefresh={vi.fn().mockResolvedValue(undefined)}
        onSaved={vi.fn()}
      />,
    )

    const privacy = screen.getByRole('region', { name: 'Privacy' })
    expect(privacy).toHaveTextContent('Hosted requests')
    expect(within(privacy).getByText('Off')).toBeInTheDocument()
    expect(privacy).not.toHaveTextContent(/if you enable remote planning/i)
    expect(screen.queryByRole('button', { name: 'Save provider' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Local (LiteRT)' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Groq' })).not.toBeInTheDocument()
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Start local server' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Stop local server' })).not.toBeInTheDocument()
  })

  it('explains blocked hosted state, opens and focuses Groq base URL via keyboard Edit address without writing, and never echoes unsafe URLs', async () => {
    const user = userEvent.setup()
    let putCalls = 0
    server.use(
      http.put('/api/settings/provider', () => {
        putCalls += 1
        return HttpResponse.json(BASE_PROVIDER)
      }),
    )

    const blockedProvider: ProviderConfig = {
      ...BASE_GROQ_NO_STATUS,
      provider: 'groq',
      mode: 'remote_planning',
      base_url: '',
      groq_base_url: '',
      egress_categories: ['question text and dataset metadata (planning)'],
    }
    const onRefresh = vi.fn().mockResolvedValue(undefined)
    const onSaved = vi.fn()

    render(
      <SettingsProvider
        provider={blockedProvider}
        demo={false}
        onRefresh={onRefresh}
        onSaved={onSaved}
      />,
    )

    const privacy = screen.getByRole('region', { name: 'Privacy' })
    expect(privacy).toHaveTextContent('Hosted access blocked')
    expect(privacy).toHaveTextContent('Remote planning saved (paused)')
    expect(privacy).not.toHaveTextContent('invalid hosted address')
    expect(privacy).not.toHaveTextContent('Local only')
    expect(within(privacy).getByText('Off')).toBeInTheDocument()
    expect(privacy).not.toHaveTextContent('What Groq may receive')
    expect(privacy).not.toHaveTextContent('What the hosted service may receive')
    expect(screen.queryByText('Address needed')).not.toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: 'Edit address' })).toHaveLength(1)
    expect(
      screen.getByText(
        'Remote planning is saved, but the address is invalid. Built-in questions still work.',
      ),
    ).toBeInTheDocument()

    const saveButton = screen.getByRole('button', { name: 'Save provider' })
    expect(saveButton).toBeDisabled()

    // Changing mode to local_only on blocked Groq still cannot submit without a valid URL.
    await user.selectOptions(screen.getByRole('combobox'), 'local_only')
    expect(saveButton).toBeDisabled()
    await user.selectOptions(screen.getByRole('combobox'), 'remote_planning')

    const details = screen.getByText('Models & endpoints').closest('details')
    expect(details).not.toHaveAttribute('open')

    // Keyboard-activate Edit address to open Models & endpoints and focus Groq base URL.
    const editButton = screen.getByRole('button', { name: 'Edit address' })
    const groqInput = screen.getByLabelText('Groq base URL')
    expect(groqInput).toHaveAttribute('placeholder', 'Enter hosted address')
    const scrollSpy = vi.fn()
    Object.defineProperty(groqInput, 'scrollIntoView', { configurable: true, value: scrollSpy })
    editButton.focus()
    await user.keyboard('{Enter}')

    expect(details).toHaveAttribute('open')
    expect(groqInput).toHaveFocus()
    expect(scrollSpy).toHaveBeenCalledWith({ block: 'center' })
    expect(groqInput).toHaveAttribute('aria-invalid', 'true')
    expect(putCalls).toBe(0)
    expect(onRefresh).not.toHaveBeenCalled()
    expect(onSaved).not.toHaveBeenCalled()

    // Typing an unsafe address with credentials shows a single safe alert without echoing it.
    const unsafeUrl = 'https://user:decoy-secret@unsafe.example.test/v1'
    await user.type(groqInput, unsafeUrl)
    const alerts = screen.getAllByRole('alert')
    expect(alerts).toHaveLength(1)
    const alert = alerts[0]!
    expect(alert).toHaveTextContent(/invalid hosted address/i)
    expect(alert.textContent).not.toContain('decoy-secret')
    expect(alert.textContent).not.toContain('unsafe.example.test')
    expect(saveButton).toBeDisabled()

    // Activating Edit address again while already open focuses Groq base URL and retains the draft.
    const liveEditButton = screen.getByRole('button', { name: 'Edit address' })
    liveEditButton.focus()
    expect(liveEditButton).toHaveFocus()
    await user.keyboard(' ')
    expect(details).toHaveAttribute('open')
    expect(groqInput).toHaveFocus()
    expect(groqInput).toHaveValue(unsafeUrl)
    expect(putCalls).toBe(0)
  })

  it('requires explicit confirmation before repairing a blocked hosted address into a remote mode and resets confirmation on edits', async () => {
    const user = userEvent.setup()
    let receivedPayload: Record<string, unknown> | null = null
    let putCalls = 0
    server.use(
      http.put('/api/settings/provider', async ({ request }) => {
        putCalls += 1
        receivedPayload = (await request.json()) as Record<string, unknown>
        return HttpResponse.json({
          ...BASE_GROQ_NO_STATUS,
          provider: 'groq',
          mode: 'remote_planning_and_narration',
          model: 'custom-groq-model',
          base_url: 'https://proxy.example.test/openai/v1',
          groq_model: 'custom-groq-model',
          groq_base_url: 'https://proxy.example.test/openai/v1',
          litert_model: 'custom-litert',
          litert_base_url: 'http://127.0.0.1:9444/v1',
          egress_categories: [
            'question text and dataset metadata (planning)',
            'compact rounded measurements (narration)',
          ],
        })
      }),
    )

    const onSaved = vi.fn()
    const onRefresh = vi.fn().mockResolvedValue(undefined)
    render(
      <SettingsProvider
        provider={{
          ...BASE_GROQ_NO_STATUS,
          provider: 'groq',
          mode: 'remote_planning',
          model: 'custom-groq-model',
          base_url: '',
          groq_model: 'custom-groq-model',
          groq_base_url: '',
          litert_model: 'custom-litert',
          litert_base_url: 'http://127.0.0.1:9444/v1',
          egress_categories: [],
        }}
        demo={false}
        onRefresh={onRefresh}
        onSaved={onSaved}
      />,
    )

    await user.click(screen.getByRole('button', { name: 'Edit address' }))
    const groqInput = screen.getByLabelText('Groq base URL')
    await user.type(groqInput, 'https://proxy.example.test/openai/v1')

    const saveButton = screen.getByRole('button', { name: 'Save provider' })
    expect(saveButton).toHaveAccessibleDescription(
      /Saving allows the service at this address to receive your full question \(including anything you paste\) with your dataset date range, metric names, and activity names for planning\./,
    )
    expect(screen.queryByText(/Saving allows Groq to receive/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/proxy\.example\.test/)).not.toBeInTheDocument()
    // Unconfirmed repair must not submit.
    expect(saveButton).toBeDisabled()
    expect(putCalls).toBe(0)

    const confirmCheckbox = screen.getByRole('checkbox', {
      name: /confirm saving this hosted address and allowing remote question planning with the service at this address/i,
    })
    await user.click(confirmCheckbox)
    expect(saveButton).toBeEnabled()

    // Changing hosted access mode resets confirmation and updates the notice.
    await user.selectOptions(screen.getByRole('combobox'), 'remote_planning_and_narration')
    expect(saveButton).toBeDisabled()
    expect(saveButton).toHaveAccessibleDescription(/rounded measurements for narration/)

    const narrationConfirm = screen.getByRole('checkbox', {
      name: /confirm saving this hosted address and allowing remote planning and narration with the service at this address/i,
    })
    expect(narrationConfirm).not.toBeChecked()
    await user.click(narrationConfirm)
    expect(saveButton).toBeEnabled()

    await user.click(saveButton)
    await waitFor(() => expect(putCalls).toBe(1))
    expect(receivedPayload).toEqual({
      provider: 'groq',
      mode: 'remote_planning_and_narration',
      model: 'custom-groq-model',
      base_url: 'https://proxy.example.test/openai/v1',
      groq_model: 'custom-groq-model',
      groq_base_url: 'https://proxy.example.test/openai/v1',
      litert_model: 'custom-litert',
      litert_base_url: 'http://127.0.0.1:9444/v1',
    })
    expect(onSaved).toHaveBeenCalledTimes(1)
    expect(onRefresh).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('status')).toHaveTextContent(
      /remote planning \+ narration is allowed with the selected hosted service on future chats/i,
    )
  })

  it('allows repairing a blocked hosted address into local_only without remote confirmation', async () => {
    const user = userEvent.setup()
    let receivedPayload: Record<string, unknown> | null = null
    server.use(
      http.put('/api/settings/provider', async ({ request }) => {
        receivedPayload = (await request.json()) as Record<string, unknown>
        return HttpResponse.json({
          ...BASE_GROQ_NO_STATUS,
          provider: 'groq',
          mode: 'local_only',
          base_url: 'https://api.groq.com/openai/v1',
          groq_base_url: 'https://api.groq.com/openai/v1',
          egress_categories: [],
        })
      }),
    )

    render(
      <SettingsProvider
        provider={{
          ...BASE_GROQ_NO_STATUS,
          provider: 'groq',
          mode: 'local_only',
          base_url: '',
          groq_base_url: '',
        }}
        demo={false}
        onRefresh={vi.fn().mockResolvedValue(undefined)}
        onSaved={vi.fn()}
      />,
    )

    // Saved local_only with blocked address must not imply remote planning was saved.
    expect(
      screen.getByText(
        'Hosted requests are off, and the saved address is invalid. Built-in questions still work.',
      ),
    ).toBeInTheDocument()
    const privacy = screen.getByRole('region', { name: 'Privacy' })
    expect(privacy).toHaveTextContent('Local only saved')
    expect(privacy).not.toHaveTextContent('invalid hosted address')
    expect(privacy).not.toHaveTextContent('Remote planning saved')

    await user.click(screen.getByRole('button', { name: 'Edit address' }))
    await user.type(screen.getByLabelText('Groq base URL'), 'https://api.groq.com/openai/v1')

    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
    const saveButton = screen.getByRole('button', { name: 'Save provider' })
    expect(saveButton).toBeEnabled()
    await user.click(saveButton)

    await waitFor(() =>
      expect(receivedPayload).toMatchObject({
        provider: 'groq',
        mode: 'local_only',
        base_url: 'https://api.groq.com/openai/v1',
        groq_base_url: 'https://api.groq.com/openai/v1',
      }),
    )
    const status = screen.getByRole('status')
    expect(status).toHaveTextContent(/local-only mode keeps hosted requests off/i)
    expect(status).not.toHaveTextContent(/allowed/i)
  })

  it('always allows switching from blocked Groq to Local without rewriting or clearing the blocked hosted target or losing saved config', async () => {
    const user = userEvent.setup()
    let receivedPayload: Record<string, unknown> | null = null
    const localAfterSave: ProviderConfig = {
      ...BASE_PROVIDER,
      provider: 'local',
      mode: 'remote_planning',
      model: 'custom-litert',
      base_url: 'http://127.0.0.1:9444/v1',
      groq_model: 'custom-groq-model',
      groq_base_url: '',
      litert_model: 'custom-litert',
      litert_base_url: 'http://127.0.0.1:9444/v1',
      egress_categories: [],
    }
    server.use(
      http.put('/api/settings/provider', async ({ request }) => {
        receivedPayload = (await request.json()) as Record<string, unknown>
        return HttpResponse.json(localAfterSave)
      }),
    )

    const onSaved = vi.fn()
    const onRefresh = vi.fn().mockResolvedValue(undefined)
    const { rerender } = render(
      <SettingsProvider
        provider={{
          ...BASE_GROQ_NO_STATUS,
          provider: 'groq',
          mode: 'remote_planning',
          model: 'custom-groq-model',
          base_url: '',
          groq_model: 'custom-groq-model',
          groq_base_url: '',
          litert_model: 'custom-litert',
          litert_base_url: 'http://127.0.0.1:9444/v1',
          egress_categories: [],
        }}
        demo={false}
        onRefresh={onRefresh}
        onSaved={onSaved}
      />,
    )

    // Even if the user typed an invalid or valid unconfirmed draft URL before deciding to go Local,
    // switching to Local works without rewriting or clearing the blocked hosted target.
    await user.click(screen.getByRole('button', { name: 'Edit address' }))
    const groqInput = screen.getByLabelText('Groq base URL')
    await user.type(groqInput, 'https://user:secret@bad.test/v1')
    expect(screen.getByRole('button', { name: 'Save provider' })).toBeDisabled()
    await user.clear(groqInput)
    await user.type(groqInput, 'https://unconfirmed-draft.example.test/v1')
    expect(screen.getByRole('button', { name: 'Save provider' })).toBeDisabled()

    await user.click(screen.getByRole('button', { name: 'Local (LiteRT)' }))
    // Privacy region still shows the saved blocked status until saved.
    const privacy = screen.getByRole('region', { name: 'Privacy' })
    expect(privacy).toHaveTextContent('Hosted access blocked')
    expect(privacy).toHaveTextContent('Remote planning saved (paused)')
    expect(privacy).not.toHaveTextContent('Local (LiteRT)')
    expect(
      screen.getByText(
        /unsaved choice: saving selects local \(litert\) for future chats without changing or clearing the blocked hosted address\./i,
      ),
    ).toBeInTheDocument()
    expect(screen.getByText(/unsaved hosted address draft will not be saved/i)).toBeInTheDocument()

    const saveButton = screen.getByRole('button', { name: 'Save provider' })
    expect(saveButton).toBeEnabled()
    await user.click(saveButton)

    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(localAfterSave))
    expect(receivedPayload).toEqual({
      provider: 'local',
      mode: 'remote_planning',
      groq_model: 'custom-groq-model',
      litert_model: 'custom-litert',
      litert_base_url: 'http://127.0.0.1:9444/v1',
      model: 'custom-litert',
      base_url: 'http://127.0.0.1:9444/v1',
    })
    expect(receivedPayload).not.toHaveProperty('groq_base_url')

    // After saving Local with blocked groq_base_url='', switching back to Groq in draft stays blocked.
    rerender(
      <SettingsProvider
        provider={localAfterSave}
        demo={false}
        onRefresh={onRefresh}
        onSaved={onSaved}
      />,
    )
    expect(screen.getByRole('region', { name: 'Privacy' })).toHaveTextContent('Local (LiteRT)')
    await user.click(screen.getByRole('button', { name: 'Groq' }))
    expect(screen.getByRole('region', { name: 'Privacy' })).toHaveTextContent('Local (LiteRT)')
    expect(screen.getByLabelText('Groq base URL')).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByRole('button', { name: 'Save provider' })).toBeDisabled()
  })

  it('prevents submitting an intentionally cleared hosted URL and never falls back to defaults or stale aliases', async () => {
    const user = userEvent.setup()
    let putCalls = 0
    server.use(
      http.put('/api/settings/provider', () => {
        putCalls += 1
        return HttpResponse.json(BASE_PROVIDER)
      }),
    )

    const { unmount } = render(
      <SettingsProvider
        provider={{ ...BASE_PROVIDER, provider: 'groq', mode: 'remote_planning' }}
        demo={false}
        onRefresh={vi.fn().mockResolvedValue(undefined)}
        onSaved={vi.fn()}
      />,
    )

    await user.click(screen.getByText('Models & endpoints'))
    const groqInput = screen.getByLabelText('Groq base URL')
    await user.clear(groqInput)
    expect(groqInput).toHaveAttribute('aria-invalid', 'true')
    expect(groqInput).toHaveAccessibleDescription(/hosted address required/i)
    expect(screen.getByRole('button', { name: 'Save provider' })).toBeDisabled()
    expect(putCalls).toBe(0)
    unmount()

    // Invalid active base_url='' must never fall back to a stale groq_base_url alias.
    render(
      <SettingsProvider
        provider={{
          ...BASE_PROVIDER,
          provider: 'groq',
          mode: 'remote_planning',
          base_url: '',
          groq_base_url: 'https://stale.example.test/v1',
        }}
        demo={false}
        onRefresh={vi.fn().mockResolvedValue(undefined)}
        onSaved={vi.fn()}
      />,
    )
    await user.click(screen.getByRole('button', { name: 'Edit address' }))
    expect(screen.getByLabelText('Groq base URL')).toHaveValue('')
    expect(screen.getByRole('button', { name: 'Save provider' })).toBeDisabled()
  })

  it('retains a valid effective base_url override when inactive groq_base_url alias is empty', async () => {
    const user = userEvent.setup()
    let receivedPayload: Record<string, unknown> | null = null
    server.use(
      http.put('/api/settings/provider', async ({ request }) => {
        receivedPayload = (await request.json()) as Record<string, unknown>
        return HttpResponse.json({
          ...BASE_PROVIDER,
          provider: 'groq',
          mode: 'remote_planning_and_narration',
          base_url: 'https://direct.example.test/v1',
          groq_base_url: '',
          egress_categories: ['planning', 'narration'],
        })
      }),
    )

    render(
      <SettingsProvider
        provider={{
          ...BASE_PROVIDER,
          provider: 'groq',
          mode: 'remote_planning',
          base_url: 'https://direct.example.test/v1',
          groq_base_url: '',
          egress_categories: ['planning'],
        }}
        demo={false}
        onRefresh={vi.fn().mockResolvedValue(undefined)}
        onSaved={vi.fn()}
      />,
    )

    const privacy = screen.getByRole('region', { name: 'Privacy' })
    expect(privacy).toHaveTextContent('Remote question planning')
    expect(privacy).toHaveTextContent('Selected hosted service')
    expect(screen.queryByText('Hosted access blocked')).not.toBeInTheDocument()

    await user.click(screen.getByText('Models & endpoints'))
    expect(screen.getByLabelText('Groq base URL')).toHaveValue('https://direct.example.test/v1')

    await user.selectOptions(screen.getByRole('combobox'), 'remote_planning_and_narration')
    await user.click(screen.getByRole('button', { name: 'Save provider' }))
    await waitFor(() => expect(receivedPayload).not.toBeNull())
    expect(receivedPayload).toMatchObject({
      provider: 'groq',
      mode: 'remote_planning_and_narration',
      base_url: 'https://direct.example.test/v1',
    })
    expect(receivedPayload).not.toHaveProperty('groq_base_url')
  })

  it('shows blocked hosted status cleanly in demo mode without editing controls', () => {
    render(
      <SettingsProvider
        provider={{
          ...BASE_GROQ_NO_STATUS,
          provider: 'groq',
          mode: 'remote_planning',
          base_url: '',
          groq_base_url: '',
        }}
        demo={true}
        onRefresh={vi.fn().mockResolvedValue(undefined)}
        onSaved={vi.fn()}
      />,
    )

    const privacy = screen.getByRole('region', { name: 'Privacy' })
    expect(privacy).toHaveTextContent('Hosted access blocked')
    expect(privacy).toHaveTextContent('Remote planning saved (paused)')
    expect(privacy).not.toHaveTextContent('Local only')
    expect(
      screen.getByText(
        'Remote planning is saved, but the address is invalid. Built-in questions still work.',
      ),
    ).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Edit address' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Save provider' })).not.toBeInTheDocument()
  })

  it('preserves a valid active Groq override (including path case) across Local switch and back without smuggling drafts or stale aliases', async () => {
    const user = userEvent.setup()
    const payloads: Array<Record<string, unknown>> = []
    let savedState: ProviderConfig = {
      ...BASE_GROQ_NO_STATUS,
      provider: 'groq',
      mode: 'remote_planning',
      base_url: 'https://direct.example.test/Team/V2',
      groq_base_url: '',
      egress_categories: ['planning'],
    }
    server.use(
      http.put('/api/settings/provider', async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>
        payloads.push(body)
        if (body['provider'] === 'local') {
          savedState = {
            ...savedState,
            provider: 'local',
            mode: (body['mode'] as ProviderConfig['mode']) ?? savedState.mode,
            base_url: 'http://127.0.0.1:9379/v1',
            groq_base_url:
              typeof body['groq_base_url'] === 'string'
                ? body['groq_base_url']
                : savedState.groq_base_url,
            egress_categories: [],
          }
        } else {
          savedState = {
            ...savedState,
            provider: 'groq',
            mode: (body['mode'] as ProviderConfig['mode']) ?? 'local_only',
            base_url: (body['base_url'] as string) ?? '',
            groq_base_url:
              typeof body['groq_base_url'] === 'string'
                ? body['groq_base_url']
                : savedState.groq_base_url,
            egress_categories: body['mode'] === 'local_only' ? [] : ['planning'],
          }
        }
        return HttpResponse.json(savedState)
      }),
    )

    const onSaved = vi.fn()
    const { rerender, unmount } = render(
      <SettingsProvider
        provider={savedState}
        demo={false}
        onRefresh={vi.fn().mockResolvedValue(undefined)}
        onSaved={onSaved}
      />,
    )

    // Even if the user types an unconfirmed draft URL before switching to Local,
    // Local switch preserves the saved effective hosted URL (never the draft or '').
    await user.click(screen.getByText('Models & endpoints'))
    const groqInput = screen.getByLabelText('Groq base URL')
    await user.clear(groqInput)
    await user.type(groqInput, 'https://unconfirmed-draft.example.test/v9')
    await user.click(screen.getByRole('button', { name: 'Local (LiteRT)' }))
    expect(
      screen.getByText(
        /unsaved choice: saving selects local \(litert\) for future chats and keeps your previously saved hosted address\./i,
      ),
    ).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Save provider' }))

    await waitFor(() => expect(payloads).toHaveLength(1))
    expect(payloads[0]).toMatchObject({
      provider: 'local',
      groq_base_url: 'https://direct.example.test/Team/V2',
    })

    // Rerender with Local response (which retains stale remote_planning mode);
    // switching back to Groq starts at local_only and keeps exact mixed-case path.
    rerender(
      <SettingsProvider
        provider={savedState}
        demo={false}
        onRefresh={vi.fn().mockResolvedValue(undefined)}
        onSaved={onSaved}
      />,
    )
    await user.click(screen.getByRole('button', { name: 'Groq' }))
    expect(screen.getByRole('combobox')).toHaveValue('local_only')
    expect(screen.getByLabelText('Groq base URL')).toHaveValue(
      'https://direct.example.test/Team/V2',
    )

    await user.click(screen.getByRole('button', { name: 'Save provider' }))
    await waitFor(() => expect(payloads).toHaveLength(2))
    expect(payloads[1]).toMatchObject({
      provider: 'groq',
      mode: 'local_only',
      base_url: 'https://direct.example.test/Team/V2',
      groq_base_url: 'https://direct.example.test/Team/V2',
    })
    unmount()

    // Also verify when saved dedicated groq_base_url is a different stale alias
    // and the user clears or invalidates the draft before switching to Local.
    const staleAliasProvider: ProviderConfig = {
      ...BASE_GROQ_NO_STATUS,
      provider: 'groq',
      mode: 'remote_planning',
      base_url: 'https://direct.example.test/Team/V2',
      groq_base_url: 'https://stale.example.test/v1',
      egress_categories: ['planning'],
    }
    savedState = staleAliasProvider
    render(
      <SettingsProvider
        provider={staleAliasProvider}
        demo={false}
        onRefresh={vi.fn().mockResolvedValue(undefined)}
        onSaved={vi.fn()}
      />,
    )
    await user.click(screen.getByText('Models & endpoints'))
    const staleGroqInput = screen.getByLabelText('Groq base URL')
    await user.clear(staleGroqInput)
    await user.type(staleGroqInput, 'https://user:secret@bad.test/v1')
    await user.click(screen.getByRole('button', { name: 'Local (LiteRT)' }))
    await user.click(screen.getByRole('button', { name: 'Save provider' }))

    await waitFor(() => expect(payloads).toHaveLength(3))
    expect(payloads[2]).toMatchObject({
      provider: 'local',
      groq_base_url: 'https://direct.example.test/Team/V2',
    })
    expect(payloads[2]?.['groq_base_url']).not.toBe('https://stale.example.test/v1')
  })

  it('prevents silent discard when entering a Groq repair while active Local has a blocked hosted alias, and lets user save via Groq local_only or clear for Local', async () => {
    const user = userEvent.setup()
    const payloads: Array<Record<string, unknown>> = []
    server.use(
      http.put('/api/settings/provider', async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>
        payloads.push(body)
        return HttpResponse.json({
          ...BASE_PROVIDER,
          provider: body['provider'] as ProviderConfig['provider'],
          mode: (body['mode'] as ProviderConfig['mode']) ?? 'local_only',
          base_url: (body['base_url'] as string) ?? 'http://127.0.0.1:9379/v1',
          groq_base_url: (body['groq_base_url'] as string) ?? '',
          egress_categories: [],
        })
      }),
    )

    render(
      <SettingsProvider
        provider={{
          ...BASE_PROVIDER,
          provider: 'local',
          mode: 'remote_planning_and_narration',
          base_url: 'http://127.0.0.1:9379/v1',
          groq_base_url: '',
          egress_categories: [],
        }}
        demo={false}
        onRefresh={vi.fn().mockResolvedValue(undefined)}
        onSaved={vi.fn()}
      />,
    )

    await user.click(screen.getByText('Models & endpoints'))
    const groqInput = screen.getByLabelText('Groq base URL')
    expect(groqInput).toHaveAttribute('placeholder', 'Enter hosted address')
    await user.type(groqInput, 'https://repair.example.test/Team/V2')

    // Must not silently discard input on Local save.
    const saveButton = screen.getByRole('button', { name: 'Save provider' })
    expect(saveButton).toBeDisabled()
    expect(
      screen.getByText(/hosted address repairs are not saved while local \(litert\) is selected/i),
    ).toBeInTheDocument()
    expect(payloads).toHaveLength(0)

    // Clearing the hosted draft re-enables Local save without touching groq_base_url.
    await user.clear(groqInput)
    expect(saveButton).toBeEnabled()

    // Re-entering the repair and selecting Groq starts at local_only (never stale narration)
    // and saves without enabling hosted requests.
    await user.type(groqInput, 'https://repair.example.test/Team/V2')
    await user.click(screen.getByRole('button', { name: 'Groq' }))
    expect(screen.getByRole('combobox')).toHaveValue('local_only')
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
    expect(saveButton).toBeEnabled()

    await user.click(saveButton)
    await waitFor(() => expect(payloads).toHaveLength(1))
    expect(payloads[0]).toMatchObject({
      provider: 'groq',
      mode: 'local_only',
      base_url: 'https://repair.example.test/Team/V2',
      groq_base_url: 'https://repair.example.test/Team/V2',
    })
    expect(screen.getByRole('status')).toHaveTextContent(
      /local-only mode keeps hosted requests off/i,
    )
  })

  it('starts Groq at local_only from saved Local with stale remote mode and invalidates confirmation across edits and provider toggles', async () => {
    const user = userEvent.setup()
    render(
      <SettingsProvider
        provider={{
          ...BASE_PROVIDER,
          provider: 'local',
          mode: 'remote_planning_and_narration',
          base_url: 'http://127.0.0.1:9379/v1',
          groq_base_url: '',
          egress_categories: [],
        }}
        demo={false}
        onRefresh={vi.fn().mockResolvedValue(undefined)}
        onSaved={vi.fn()}
      />,
    )

    await user.click(screen.getByRole('button', { name: 'Groq' }))
    expect(screen.getByRole('combobox')).toHaveValue('local_only')

    await user.click(screen.getByRole('button', { name: 'Edit address' }))
    const groqInput = screen.getByLabelText('Groq base URL')
    await user.type(groqInput, 'https://proxy.example.test/Team/V2')
    await user.selectOptions(screen.getByRole('combobox'), 'remote_planning')

    const checkbox = screen.getByRole('checkbox')
    await user.click(checkbox)
    expect(checkbox).toBeChecked()

    // Editing address invalidates confirmation.
    await user.type(groqInput, '/extra')
    expect(screen.getByRole('checkbox')).not.toBeChecked()
    await user.click(screen.getByRole('checkbox'))
    expect(screen.getByRole('checkbox')).toBeChecked()

    // Toggling provider to Local and back preserves unsaved mode choice and invalidates confirmation.
    await user.click(screen.getByRole('button', { name: 'Local (LiteRT)' }))
    await user.click(screen.getByRole('button', { name: 'Groq' }))
    expect(screen.getByRole('combobox')).toHaveValue('remote_planning')
    expect(screen.getByRole('checkbox')).not.toBeChecked()
    expect(screen.getByRole('button', { name: 'Save provider' })).toBeDisabled()
  })

  it('blocks malformed hosted drafts with zero PUTs, preserves draft on server 422 without reflection, and guards blocked 200 responses from allowed copy', async () => {
    const user = userEvent.setup()
    let putCalls = 0
    let respondBlocked200 = false
    server.use(
      http.put('/api/settings/provider', () => {
        putCalls += 1
        if (respondBlocked200) {
          return HttpResponse.json({
            ...BASE_GROQ_NO_STATUS,
            provider: 'groq',
            mode: 'remote_planning',
            base_url: '',
            groq_base_url: '',
            egress_categories: [],
          })
        }
        return HttpResponse.json(
          { detail: 'Rejected https://user:secret-token-xyz@denied.example.test/v1' },
          { status: 422 },
        )
      }),
    )

    const onSaved = vi.fn()
    const onRefresh = vi.fn().mockResolvedValue(undefined)
    render(
      <SettingsProvider
        provider={{
          ...BASE_GROQ_NO_STATUS,
          provider: 'groq',
          mode: 'remote_planning',
          base_url: '',
          groq_base_url: '',
          egress_categories: [],
        }}
        demo={false}
        onRefresh={onRefresh}
        onSaved={onSaved}
      />,
    )

    await user.click(screen.getByRole('button', { name: 'Edit address' }))
    const groqInput = screen.getByLabelText('Groq base URL')
    const saveButton = screen.getByRole('button', { name: 'Save provider' })

    // Representative server-rejected malformed drafts must block submit with zero PUTs.
    for (const malformed of [
      'https://api%2egroq.com/v1',
      'https://api\u3002groq.com/v1',
      'http://0127.0.0.1/v1',
      'https://api.groq.com/v1\u200b',
    ]) {
      await user.clear(groqInput)
      await user.type(groqInput, malformed)
      expect(saveButton).toBeDisabled()
    }
    expect(putCalls).toBe(0)

    // Safe custom mixed-case path passes client validation; server 422 must preserve draft
    // without echoing raw server detail, URL, or credentials.
    await user.clear(groqInput)
    await user.type(groqInput, 'https://proxy.example.test/Team/V2')
    await user.click(screen.getByRole('checkbox'))
    await user.click(saveButton)

    const alert = await screen.findByRole('alert')
    expect(putCalls).toBe(1)
    expect(alert.textContent).not.toContain('secret-token-xyz')
    expect(alert.textContent).not.toContain('denied.example.test')
    expect(alert.textContent).not.toContain('proxy.example.test')
    expect(groqInput).toHaveValue('https://proxy.example.test/Team/V2')
    expect(onSaved).not.toHaveBeenCalled()
    expect(onRefresh).not.toHaveBeenCalled()
    expect(screen.getByRole('checkbox')).not.toBeChecked()

    // Even if a server returns 200 with a blocked Groq payload, status must never claim "allowed".
    respondBlocked200 = true
    await user.click(screen.getByRole('checkbox'))
    await user.click(saveButton)

    await waitFor(() => expect(putCalls).toBe(2))
    const status = await screen.findByRole('status')
    expect(status).toHaveTextContent(/hosted access stays blocked/i)
    expect(status).not.toHaveTextContent(/allowed/i)
  })

  it('preserves server egress_categories alongside concise hosted privacy prose and local demo disclosure', () => {
    const realPlanningCategory =
      'question text and coverage, metric and activity metadata (planning)'
    const realNarrationCategory =
      'question text and compact rounded measurements: duration, heart rate, distance, energy (narration)'
    const props = { demo: false, onRefresh: vi.fn().mockResolvedValue(undefined), onSaved: vi.fn() }

    const { rerender } = render(
      <SettingsProvider
        {...props}
        provider={{
          ...BASE_GROQ_NO_STATUS,
          provider: 'groq',
          mode: 'remote_planning',
          egress_categories: [realPlanningCategory],
        }}
      />,
    )

    const privacy = screen.getByRole('region', { name: 'Privacy' })
    expect(within(privacy).getByText(realPlanningCategory)).toBeInTheDocument()
    expect(privacy).toHaveTextContent(
      /when needed, the service at the saved address can receive your full question, including anything you paste\. planning includes the date range and names of metrics and activities\. remote narration is off\./i,
    )
    expect(privacy).not.toHaveTextContent(/on this device/i)

    rerender(
      <SettingsProvider
        {...props}
        provider={{
          ...BASE_GROQ_NO_STATUS,
          provider: 'groq',
          mode: 'remote_planning_and_narration',
          egress_categories: [realPlanningCategory, realNarrationCategory],
        }}
      />,
    )
    expect(within(privacy).getByText(realPlanningCategory)).toBeInTheDocument()
    expect(within(privacy).getByText(realNarrationCategory)).toBeInTheDocument()
    expect(privacy).toHaveTextContent(/narration can include dates and rounded measurements\./i)
    expect(privacy).not.toHaveTextContent('Remote narration is off.')

    rerender(
      <SettingsProvider
        {...props}
        demo={true}
        provider={{
          ...BASE_GROQ_NO_STATUS,
          provider: 'local',
          mode: 'local_only',
          egress_categories: [],
        }}
      />,
    )
    expect(privacy).toHaveTextContent(/when needed, the local litert server can receive/i)
    expect(privacy).toHaveTextContent(/provider controls are disabled in this demo/i)
    expect(privacy).not.toHaveTextContent(/if you enable remote planning/i)
  })

  it('shows inline missing-key recovery under Saved access only for saved remote Groq missing a key and distinguishes unsaved drafts', async () => {
    const user = userEvent.setup()
    const onSaved = vi.fn()
    const onRefresh = vi.fn().mockResolvedValue(undefined)
    const missingKeyProvider: ProviderConfig = {
      ...BASE_GROQ_NO_STATUS,
      provider: 'groq',
      mode: 'remote_planning',
      egress_categories: ['question text and coverage, metric and activity metadata (planning)'],
      hosted_api_key_missing: true,
    }

    server.use(
      http.put('/api/settings/provider', async ({ request }) => {
        const body = (await request.json()) as { provider: 'local' | 'groq'; mode?: string }
        if (body.provider === 'local') {
          return HttpResponse.json({
            ...BASE_PROVIDER,
            provider: 'local',
            mode: 'remote_planning',
            model: 'gemma4-e2b',
            base_url: 'http://127.0.0.1:9379/v1',
            egress_categories: [],
          })
        }
        return HttpResponse.json({
          ...BASE_GROQ_NO_STATUS,
          provider: 'groq',
          mode: body.mode ?? 'local_only',
          egress_categories: [],
        })
      }),
    )

    const { rerender } = render(
      <SettingsProvider
        provider={missingKeyProvider}
        demo={false}
        onRefresh={onRefresh}
        onSaved={onSaved}
      />,
    )

    const privacy = screen.getByRole('region', { name: 'Privacy' })
    const notice = within(privacy).getByRole('note', { name: 'Saved Groq API key requirement' })
    expect(notice).toHaveTextContent(
      'Groq needs an API key. Set LLM_API_KEY where Talk to It runs, or switch to Local. Built-in questions still work.',
    )
    expect(notice).not.toHaveTextContent(/applies to your saved setting/i)
    // Preserves truthful saved mode and never shows invalid-address repair or key input controls.
    expect(within(privacy).getByText('Remote question planning')).toBeInTheDocument()
    expect(within(privacy).queryByText('Hosted access blocked')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Edit address' })).not.toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: /api key/i })).not.toBeInTheDocument()
    expect(document.querySelector('input[type="password"]')).toBeNull()

    // Drafting a switch to Local keeps the saved notice visible and explicitly distinguishes the unsaved draft.
    const localButton = screen.getByRole('button', { name: 'Local (LiteRT)' })
    await user.click(localButton)
    expect(screen.getByRole('status')).toHaveTextContent('Unsaved changes')
    expect(
      within(privacy).getByRole('note', { name: 'Saved Groq API key requirement' }),
    ).toHaveTextContent(/applies to your saved setting until you save your changes below\./i)
    expect(document.activeElement).toBe(localButton)

    // Saving Local clears the missing-key notice after server returns updated saved config.
    await user.click(screen.getByRole('button', { name: 'Save provider' }))
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1))
    const savedLocal = onSaved.mock.calls[0]?.[0] as ProviderConfig
    rerender(
      <SettingsProvider
        provider={savedLocal}
        demo={false}
        onRefresh={onRefresh}
        onSaved={onSaved}
      />,
    )
    expect(
      within(privacy).queryByRole('note', { name: 'Saved Groq API key requirement' }),
    ).not.toBeInTheDocument()

    // Unsaved draft selecting Groq remote planning while Local is saved must not show the missing-key notice.
    await user.click(screen.getByRole('button', { name: 'Groq' }))
    await user.selectOptions(screen.getByLabelText('Hosted access mode'), 'remote_planning')
    expect(
      within(privacy).queryByRole('note', { name: 'Saved Groq API key requirement' }),
    ).not.toBeInTheDocument()

    // Non-eligible saved states never render the missing-key notice.
    for (const [label, candidate, demoMode] of [
      [
        'local-only disabled',
        {
          ...BASE_GROQ_NO_STATUS,
          provider: 'groq',
          mode: 'local_only',
          hosted_api_key_missing: true,
        },
        false,
      ],
      [
        'configured Groq (flag omitted)',
        {
          ...BASE_GROQ_NO_STATUS,
          provider: 'groq',
          mode: 'remote_planning_and_narration',
          egress_categories: ['planning', 'narration'],
        },
        false,
      ],
      [
        'custom keyless hosted endpoint',
        {
          ...BASE_GROQ_NO_STATUS,
          provider: 'groq',
          mode: 'remote_planning',
          base_url: 'https://custom.example/v1',
          groq_base_url: 'https://custom.example/v1',
        },
        false,
      ],
      [
        'invalid hosted address (shows address repair, never missing-key notice)',
        {
          ...BASE_GROQ_NO_STATUS,
          provider: 'groq',
          mode: 'remote_planning',
          base_url: '',
          groq_base_url: '',
          hosted_api_key_missing: true,
        },
        false,
      ],
      [
        'demo mode',
        {
          ...missingKeyProvider,
        },
        true,
      ],
    ] as const) {
      rerender(
        <SettingsProvider
          provider={candidate as ProviderConfig}
          demo={demoMode}
          onRefresh={onRefresh}
          onSaved={onSaved}
        />,
      )
      expect(
        within(privacy).queryByRole('note', { name: 'Saved Groq API key requirement' }),
        label,
      ).not.toBeInTheDocument()
      if (label.startsWith('invalid hosted address')) {
        expect(screen.getByRole('button', { name: 'Edit address' })).toBeInTheDocument()
      }
    }
  })

  it('distinguishes saved pristine state from unsaved provider edits and keeps disclosure focus rings unclipped', async () => {
    const user = userEvent.setup()
    const onRefresh = vi.fn().mockResolvedValue(undefined)
    const onSaved = vi.fn()
    render(
      <SettingsProvider
        provider={{ ...BASE_PROVIDER, provider: 'local', mode: 'local_only' }}
        demo={false}
        onRefresh={onRefresh}
        onSaved={onSaved}
      />,
    )

    const localBtn = screen.getByRole('button', { name: 'Local (LiteRT)' })
    const groqBtn = screen.getByRole('button', { name: 'Groq' })
    const saveBtn = screen.getByRole('button', { name: 'Save provider' })

    expect(localBtn).toHaveClass('tti-settings-segment--active-local')
    expect(saveBtn).not.toHaveClass('bg-[#0f5c52]')
    expect(saveBtn).toHaveClass('bg-white')

    const endpointsDetails = screen.getByText('Models & endpoints').closest('details')
    const localServerDetails = screen.getByText('Local server').closest('details')
    expect(endpointsDetails).not.toBeNull()
    expect(endpointsDetails).not.toHaveClass('overflow-hidden')
    expect(localServerDetails?.parentElement).not.toHaveClass('overflow-hidden')

    await user.click(groqBtn)
    expect(groqBtn).toHaveClass('tti-settings-segment--active-inactive')
    expect(groqBtn).not.toHaveClass('tti-settings-segment--active-remote')
    expect(saveBtn).toHaveClass('bg-[#0f5c52]', 'text-white')

    const modeSelect = screen.getByLabelText('Hosted access mode')
    expect(modeSelect.tagName).toBe('SELECT')
    expect(modeSelect).toHaveClass('tti-settings-select', 'pr-10')
    await user.selectOptions(modeSelect, 'remote_planning')
    expect(groqBtn).toHaveClass('tti-settings-segment--active-remote')
    expect(saveBtn).toHaveClass('bg-[#0f5c52]', 'text-white')
  })

  it('keeps the native hosted access select and its aria-hidden visual label synchronized across edits and resets without eager saves', async () => {
    const user = userEvent.setup()
    let saveRequests = 0
    server.use(
      http.put('/api/settings/provider', () => {
        saveRequests += 1
        return HttpResponse.json(BASE_PROVIDER)
      }),
    )
    const onRefresh = vi.fn().mockResolvedValue(undefined)
    const onSaved = vi.fn()
    const { rerender } = render(
      <SettingsProvider
        provider={BASE_PROVIDER}
        demo={false}
        onRefresh={onRefresh}
        onSaved={onSaved}
      />,
    )

    const privacy = screen.getByRole('region', { name: 'Privacy' })
    const modeSelect = screen.getByLabelText('Hosted access mode') as HTMLSelectElement
    expect(screen.getAllByRole('combobox')).toEqual([modeSelect])
    expect(modeSelect.tagName).toBe('SELECT')

    modeSelect.focus()
    expect(document.activeElement).toBe(modeSelect)

    const visualFace = modeSelect.nextElementSibling as HTMLElement | null
    expect(visualFace).not.toBeNull()
    expect(visualFace).toHaveAttribute('aria-hidden', 'true')
    expect(visualFace).toHaveTextContent('Local only — hosted requests off')
    expect(visualFace?.textContent).toBe(modeSelect.options[modeSelect.selectedIndex]?.textContent)

    await user.selectOptions(modeSelect, 'remote_planning')
    expect(modeSelect).toHaveValue('remote_planning')
    expect(visualFace).toHaveTextContent('Remote question planning')
    expect(visualFace?.textContent).toBe(modeSelect.options[modeSelect.selectedIndex]?.textContent)
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument()
    expect(within(privacy).getByText('Local only')).toBeInTheDocument()
    expect(saveRequests).toBe(0)

    await user.selectOptions(modeSelect, 'remote_planning_and_narration')
    expect(modeSelect).toHaveValue('remote_planning_and_narration')
    expect(visualFace).toHaveTextContent('Remote planning + narration')
    expect(visualFace?.textContent).toBe(modeSelect.options[modeSelect.selectedIndex]?.textContent)
    expect(saveRequests).toBe(0)

    // Reverting to the saved mode clears the unsaved badge and restores the full local-only label.
    await user.selectOptions(modeSelect, 'local_only')
    expect(modeSelect).toHaveValue('local_only')
    expect(visualFace).toHaveTextContent('Local only — hosted requests off')
    expect(screen.queryByText('Unsaved changes')).not.toBeInTheDocument()
    expect(saveRequests).toBe(0)

    // Toggling provider away and back preserves the pending mode label on remount.
    await user.selectOptions(modeSelect, 'remote_planning')
    await user.click(screen.getByRole('button', { name: 'Local (LiteRT)' }))
    expect(screen.queryByLabelText('Hosted access mode')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Groq' }))
    const remountedSelect = screen.getByLabelText('Hosted access mode') as HTMLSelectElement
    expect(remountedSelect).toHaveValue('remote_planning')
    expect(remountedSelect.nextElementSibling).toHaveAttribute('aria-hidden', 'true')
    expect(remountedSelect.nextElementSibling).toHaveTextContent('Remote question planning')

    // Reverting to pristine and syncing updated saved props updates both native and visual labels.
    await user.selectOptions(remountedSelect, 'local_only')
    expect(screen.queryByText('Unsaved changes')).not.toBeInTheDocument()
    rerender(
      <SettingsProvider
        provider={{
          ...BASE_PROVIDER,
          mode: 'remote_planning',
          egress_categories: ['planning'],
        }}
        demo={false}
        onRefresh={onRefresh}
        onSaved={onSaved}
      />,
    )
    expect(remountedSelect).toHaveValue('remote_planning')
    expect(remountedSelect.nextElementSibling).toHaveTextContent('Remote question planning')
    expect(saveRequests).toBe(0)
    expect(onSaved).not.toHaveBeenCalled()
    expect(onRefresh).not.toHaveBeenCalled()
  })

  it('disables the native hosted access select while a save is in flight', async () => {
    const user = userEvent.setup()
    let resolveSave: () => void = () => {}
    const saveGate = new Promise<void>((resolve) => {
      resolveSave = resolve
    })
    server.use(
      http.put('/api/settings/provider', async () => {
        await saveGate
        return HttpResponse.json({
          ...BASE_PROVIDER,
          mode: 'remote_planning',
          egress_categories: ['planning'],
        })
      }),
    )
    const onRefresh = vi.fn().mockResolvedValue(undefined)
    const onSaved = vi.fn()
    render(
      <SettingsProvider
        provider={BASE_PROVIDER}
        demo={false}
        onRefresh={onRefresh}
        onSaved={onSaved}
      />,
    )

    const modeSelect = screen.getByLabelText('Hosted access mode') as HTMLSelectElement
    const visualFace = modeSelect.nextElementSibling as HTMLElement | null
    expect(modeSelect).toBeEnabled()

    await user.selectOptions(modeSelect, 'remote_planning')
    await user.click(screen.getByRole('button', { name: 'Save provider' }))

    await waitFor(() => expect(modeSelect).toBeDisabled())
    expect(modeSelect).toHaveValue('remote_planning')
    expect(visualFace).toHaveAttribute('aria-hidden', 'true')
    expect(visualFace).toHaveTextContent('Remote question planning')

    await user.selectOptions(modeSelect, 'local_only')
    expect(modeSelect).toHaveValue('remote_planning')

    resolveSave()
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1))
    expect(modeSelect).toBeEnabled()
    expect(modeSelect).toHaveValue('remote_planning')
    expect(visualFace).toHaveTextContent('Remote question planning')
  })

  it('explains the Local (LiteRT) to Groq local_only draft in-place and clears it on revert, remote mode, or save', async () => {
    const user = userEvent.setup()
    const draftHint =
      'Saving switches future chats from Local (LiteRT) to built-in answers only (no model).'
    const savedLocal: ProviderConfig = {
      ...BASE_PROVIDER,
      provider: 'local',
      base_url: 'http://127.0.0.1:9379/v1',
    }
    const savedGroq: ProviderConfig = { ...BASE_GROQ_NO_STATUS, model: 'llama-3.3-70b-versatile' }
    const payloads: Array<Record<string, unknown>> = []
    server.use(
      http.put('/api/settings/provider', async ({ request }) => {
        payloads.push((await request.json()) as Record<string, unknown>)
        return HttpResponse.json(savedGroq)
      }),
    )
    const props = { demo: false, onRefresh: vi.fn().mockResolvedValue(undefined), onSaved: vi.fn() }
    const { rerender } = render(<SettingsProvider {...props} provider={savedLocal} />)
    const privacy = screen.getByRole('region', { name: 'Privacy' })
    const saveBtn = screen.getByRole('button', { name: 'Save provider' })
    expect(screen.getByText('Applies to future chats.')).toBeInTheDocument()
    expect(saveBtn).not.toHaveAttribute('aria-describedby')

    await user.click(screen.getByRole('button', { name: 'Groq' }))
    expect(screen.getByLabelText('Hosted access mode')).toHaveValue('local_only')
    expect(screen.getByText(draftHint)).toBeInTheDocument()
    expect(saveBtn).toHaveAccessibleDescription(draftHint)
    expect(within(privacy).getByText('Local (LiteRT) on the app computer')).toBeInTheDocument()

    await user.selectOptions(screen.getByLabelText('Hosted access mode'), 'remote_planning')
    expect(screen.queryByText(draftHint)).not.toBeInTheDocument()
    expect(screen.getByText('Applies to future chats.')).toBeInTheDocument()
    expect(saveBtn).toHaveAccessibleDescription(/receive your full question/i)

    await user.selectOptions(screen.getByLabelText('Hosted access mode'), 'local_only')
    expect(saveBtn).toHaveAccessibleDescription(draftHint)
    await user.click(screen.getByRole('button', { name: 'Local (LiteRT)' }))
    expect(screen.queryByText(draftHint)).not.toBeInTheDocument()
    expect(saveBtn).not.toHaveAttribute('aria-describedby')

    await user.click(screen.getByRole('button', { name: 'Groq' }))
    await user.click(saveBtn)
    await waitFor(() => expect(props.onSaved).toHaveBeenCalledWith(savedGroq))
    expect(await screen.findByRole('status')).toHaveTextContent(
      /local-only mode keeps hosted requests off/i,
    )
    expect(payloads).toEqual([
      {
        provider: 'groq',
        mode: 'local_only',
        model: 'llama-3.3-70b-versatile',
        base_url: 'https://api.groq.com/openai/v1',
        groq_model: 'llama-3.3-70b-versatile',
        groq_base_url: 'https://api.groq.com/openai/v1',
        litert_model: 'gemma4-e2b',
        litert_base_url: 'http://127.0.0.1:9379/v1',
      },
    ])
    expect(saveBtn).not.toHaveAttribute('aria-describedby')
    rerender(<SettingsProvider {...props} provider={savedGroq} />)
    expect(screen.getByRole('button', { name: 'Groq' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByLabelText('Hosted access mode')).toHaveValue('local_only')
    expect(screen.queryByText(draftHint)).not.toBeInTheDocument()
    expect(screen.getByText('Applies to future chats.')).toBeInTheDocument()
    expect(saveBtn).not.toHaveAttribute('aria-describedby')
    expect(within(privacy).getByText('Local only')).toBeInTheDocument()
    expect(privacy).toHaveTextContent('Selected hosted service — inactive')
    expect(within(privacy).getByText('Off')).toBeInTheDocument()
    expect(privacy).toHaveTextContent(
      /with this setting, chat doesn’t send questions to a model\./i,
    )
  })
})
