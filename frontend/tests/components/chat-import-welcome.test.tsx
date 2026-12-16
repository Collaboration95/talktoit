import { act, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import type { RefObject } from 'react'
import { App } from '@/app'
import { ChatView } from '@/components/chat-view'
import type { ChatMemory } from '@/lib/use-chat-resume'
import { localProvider } from '../fixtures'

const json = HttpResponse.json
const EMPTY = {
  dataset: null,
  provider: { provider: 'local', mode: 'local_only' },
  quality: { metric_states: {} },
}
const ACTIVE = {
  dataset: {
    id: 'ds_active',
    coverage_start: '2026-06-01',
    coverage_end: '2026-06-15',
    counts: { workouts: 2 },
  },
  provider: EMPTY.provider,
  quality: { metric_states: { steps: 'available' }, metric_coverage: {} },
}
const FULL_EMPTY = {
  dataset: null,
  provider: localProvider,
  storage: {
    app_state_bytes: 0,
    health_db_bytes: null,
    cache: { entries: 0, bytes: 0 },
    conversations: 0,
    saved_views: 0,
    diagnostics_events: 0,
  },
  quality: {
    active: false,
    parser_version: null,
    schema_version: null,
    coverage_start: null,
    coverage_end: null,
    warnings: [],
    metric_states: {},
    vocabulary: [],
  },
}

function deferredResponse() {
  let hit!: () => void
  let resolve!: (res: Response) => void
  const entered = new Promise<void>((r) => (hit = r))
  return {
    entered,
    handle: () => (hit(), new Promise<Response>((r) => (resolve = r))),
    reply: (res: Response) => act(async () => resolve(res)),
  }
}

let posts = { chat: 0, conversations: 0 }
const server = setupServer(
  http.get('/health', () => json({ status: 'ok' })),
  http.get('/api/imports', () => json([])),
  http.get('/api/conversations', () => json([])),
  http.get('/api/settings', ({ request }) =>
    json(new URL(request.url).searchParams.get('view') === 'chat' ? EMPTY : FULL_EMPTY),
  ),
  http.post(
    '/api/conversations',
    () => ((posts.conversations += 1), json({ id: 'cv_unexpected' })),
  ),
  http.post(
    '/api/chat',
    () => ((posts.chat += 1), json({ detail: 'Unexpected' }, { status: 500 })),
  ),
)

const welcome = () => screen.queryByRole('heading', { name: 'Import Apple Health data' })
const findWelcome = () => screen.findByRole('heading', { name: 'Import Apple Health data' })
const composer = () => screen.queryByRole('textbox', { name: /ask a question/i })

beforeAll(() => server.listen({ onUnhandledRequest: 'error' }))
beforeEach(() => (posts = { chat: 0, conversations: 0 }))
afterEach(() => {
  expect(posts).toEqual({ chat: 0, conversations: 0 })
  server.resetHandlers()
  window.history.replaceState({}, '', '/')
})
afterAll(() => server.close())

describe('ChatView first-run import welcome', () => {
  it('replaces blank confirmed-empty composer with compact welcome, single CTA, numbered steps, and link fallback', async () => {
    const view = render(<ChatView onOpenSettings={vi.fn()} />)
    const heading = await findWelcome()
    expect(heading).toBeVisible()
    expect(composer()).toBeNull()
    expect(screen.queryByRole('heading', { name: 'Ask a question' })).toBeNull()
    expect(screen.queryByRole('button', { name: /^Ask$/ })).toBeNull()

    const chat = within(screen.getByRole('region', { name: 'Chat' }))
    const cta = chat.getByRole('button', { name: 'Import in Settings' })
    expect(chat.getAllByRole('button')).toEqual([cta])
    expect(cta.className).toContain('w-full')
    expect(cta.querySelector('svg')).toHaveAttribute('aria-hidden', 'true')

    expect(heading.closest('header')?.querySelector('img')).toBeNull()

    // Secondary copy sits after the primary CTA so the action stays above the fold.
    const intro = screen.getByText('Ask about your steps, workouts and sleep after import.')
    expect(cta.compareDocumentPosition(intro) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(
      screen.getByText('Data is stored on the computer running Talk to It. Hosted sharing is off.'),
    ).toBeVisible()

    const steps = screen.getAllByRole('listitem')
    expect(steps).toHaveLength(3)
    expect(steps[0]).toHaveTextContent(/Export All Health Data/)
    expect(steps[1]).toHaveTextContent(
      /ZIP is available on the device where you opened this page\./,
    )
    expect(steps[2]).toHaveTextContent(/Import health data/)
    expect(screen.getByText(/export\.xml/)).toBeVisible()
    expect(screen.getByText(/Include GPS routes/)).toBeVisible()
    expect(screen.getByRole('complementary', { name: 'Chat history' })).toBeVisible()

    view.unmount()
    render(<ChatView />)
    expect(await screen.findByRole('link', { name: 'Import in Settings' })).toHaveAttribute(
      'href',
      '?tab=settings',
    )
  })

  it('keeps composer on loading, error, malformed payload, and active datasets', async () => {
    const settings = deferredResponse()
    server.use(http.get('/api/settings', settings.handle))
    const loading = render(<ChatView onOpenSettings={vi.fn()} />)
    await settings.entered
    expect(composer()).toBeVisible()
    expect(welcome()).toBeNull()
    loading.unmount()

    for (const [label, handler, waitForReady] of [
      [
        'error',
        () => json({ detail: 'Unavailable' }, { status: 500 }),
        () => screen.findByRole('button', { name: 'Retry available questions' }),
      ],
      [
        'malformed',
        () => json({ provider: EMPTY.provider, quality: { metric_states: {} } }),
        () => screen.findByText('Local only'),
      ],
      [
        'active',
        () => json(ACTIVE),
        () => screen.findByRole('button', { name: 'Show my last workout' }),
      ],
    ] as const) {
      server.use(http.get('/api/settings', handler))
      const view = render(<ChatView onOpenSettings={vi.fn()} />)
      expect(await waitForReady(), label).toBeVisible()
      expect(composer(), label).toBeVisible()
      expect(welcome(), label).toBeNull()
      view.unmount()
    }
  })

  it.each([
    [
      { provider: 'local', mode: 'local_only' },
      'Local only',
      /Hosted sharing is off\./,
      false,
      'teal',
    ],
    [
      { provider: 'local', mode: 'remote_planning', hosted_endpoint_blocked: true },
      'Local only',
      /Hosted sharing is off\./,
      false,
      'teal',
    ],
    [
      { provider: 'groq', mode: 'remote_planning_and_narration', hosted_endpoint_blocked: true },
      'Hosted access blocked',
      /Hosted access is blocked in Settings\. Built-in questions still work\./,
      true,
      'amber',
    ],
    [
      { provider: 'groq', mode: 'local_only', hosted_endpoint_blocked: true },
      'Hosted access blocked',
      /Hosted access is blocked in Settings\. Built-in questions still work\./,
      true,
      'amber',
    ],
    [
      { provider: 'groq', mode: 'local_only' },
      'Local only',
      /Hosted sharing is off\./,
      false,
      'teal',
    ],
    [
      { provider: 'groq', mode: 'remote_planning' },
      'Remote planning',
      /Hosted planning can share your full question \(including anything you paste\) with your date range, metric names and activity names\./,
      true,
      'amber',
    ],
    [
      { provider: 'groq', mode: 'remote_planning_and_narration' },
      'Remote planning and narration',
      /Hosted planning and narration can share your full question \(including anything you paste\) with your date range, metric names and activity names for planning, plus dates and rounded measurements for narration\./,
      true,
      'amber',
    ],
    [
      { provider: 'groq', mode: 'unexpected_future_mode' },
      null,
      /Check Settings to see whether hosted sharing is enabled\./,
      true,
      null,
    ],
    [null, null, /Check Settings to see whether hosted sharing is enabled\./, true, null],
  ])(
    'reports accurate provider and storage status without false sharing claims (%#)',
    async (provider, badge, detail, forbidLocal, tone) => {
      server.use(
        http.get('/api/settings', () =>
          json(provider ? { dataset: null, provider } : { dataset: null }),
        ),
      )
      render(<ChatView />)
      await findWelcome()
      const notice = screen.getByText(detail)
      expect(notice).toHaveTextContent(/^Data is stored on the computer running Talk to It\./)
      if (badge) {
        const chip = screen.getByText(badge)
        expect(chip).toBeVisible()
        if (tone) expect(chip.className).toContain(tone)
      }
      if (forbidLocal) expect(screen.queryByText(/local only/i)).toBeNull()
    },
  )

  it('preserves an existing draft while blocking submit, returns to welcome on erase with CTA focus, and keeps draft across import without autosend', async () => {
    const draft = '  Private heart rate note  '
    const memory: RefObject<ChatMemory> = { current: { draft: '' } }
    const settings = deferredResponse()
    server.use(http.get('/api/settings', settings.handle))

    const user = userEvent.setup()
    const view = render(<ChatView memory={memory} onOpenSettings={vi.fn()} />)
    const box = screen.getByRole('textbox', { name: /ask a question/i })
    await user.type(box, draft)
    await settings.reply(json(EMPTY))

    expect(welcome()).toBeNull()
    expect(box).toHaveValue(draft)
    expect(screen.getByRole('button', { name: /^Ask$/ })).toBeDisabled()
    expect(screen.getByText('Import Apple Health data in Settings to ask questions.')).toBeVisible()
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(posts).toEqual({ chat: 0, conversations: 0 })

    // Returning after import restores the exact draft ready to edit, with no autosend.
    view.unmount()
    server.use(http.get('/api/settings', () => json(ACTIVE)))
    const active = render(<ChatView memory={memory} onOpenSettings={vi.fn()} />)
    expect(await screen.findByRole('button', { name: 'Show my last workout' })).toBeVisible()
    expect(composer()).toHaveValue(draft)
    active.unmount()

    // Returning to empty with the saved draft keeps it editable; erasing it moves focus to the welcome CTA.
    server.use(http.get('/api/settings', () => json(EMPTY)))
    render(<ChatView memory={memory} onOpenSettings={vi.fn()} />)
    const returnedBox = screen.getByRole('textbox', { name: /ask a question/i })
    expect(await screen.findByRole('button', { name: 'Open Settings to import' })).toBeVisible()
    expect(returnedBox).toHaveValue(draft)
    expect(welcome()).toBeNull()

    await user.clear(returnedBox)
    const cta = await screen.findByRole('button', { name: 'Import in Settings' })
    expect(cta).toHaveFocus()
    expect(composer()).toBeNull()
  })

  it('moves focus to the welcome CTA when focused empty composer transitions to confirmed empty', async () => {
    const settings = deferredResponse()
    server.use(http.get('/api/settings', settings.handle))

    render(<ChatView onOpenSettings={vi.fn()} />)
    await settings.entered
    const box = screen.getByRole('textbox', { name: /ask a question/i })
    box.focus()
    expect(box).toHaveFocus()

    await settings.reply(json(EMPTY))
    const cta = await screen.findByRole('button', { name: 'Import in Settings' })
    expect(cta).toHaveFocus()
    expect(composer()).toBeNull()
  })

  it('guards pending history selection during loading, keeps welcome steady on history errors/delays, and returns to welcome on reset or delete', async () => {
    const settings = deferredResponse()
    const firstHistory = deferredResponse()
    const secondHistory = deferredResponse()
    let rows = [
      { id: 'cv_fail', title: 'Failing thread', dataset_version_id: 'ds_old' },
      { id: 'cv_old', title: 'Retained run summary', dataset_version_id: 'ds_old' },
      { id: 'cv_empty', title: 'Empty retained thread', dataset_version_id: 'ds_old' },
    ]
    let oldCalls = 0
    server.use(
      http.get('/api/settings', settings.handle),
      http.get('/api/conversations', () => json(rows)),
      http.get('/api/conversations/cv_fail/turns', () =>
        json({ detail: 'Unavailable' }, { status: 500 }),
      ),
      http.get('/api/conversations/cv_old/turns', () => {
        oldCalls += 1
        return oldCalls === 1 ? firstHistory.handle() : secondHistory.handle()
      }),
      http.get('/api/conversations/cv_empty/turns', () => json([])),
      http.delete('/api/conversations/cv_old', () => {
        rows = rows.filter((row) => row.id !== 'cv_old')
        return json({ ok: true })
      }),
    )

    const user = userEvent.setup()
    render(<ChatView onOpenSettings={vi.fn()} />)
    const history = within(screen.getByRole('complementary', { name: 'Chat history' }))

    // Rapid transition: select history before settings resolves so welcome does not flash mid-load.
    await user.click(await history.findByRole('button', { name: 'Retained run summary' }))
    await firstHistory.entered
    await settings.reply(json(EMPTY))
    expect(welcome()).toBeNull()

    await firstHistory.reply(
      json([
        {
          id: 'tr_old',
          question: 'Show my last run',
          state: 'failed',
          response_json: null,
          error_message: 'Saved earlier turn.',
        },
      ]),
    )
    expect(await screen.findByText('Saved earlier turn.')).toBeVisible()
    expect(screen.getByText('No active import · Read-only')).toBeVisible()
    expect(welcome()).toBeNull()

    // Resetting returns to welcome.
    await user.click(screen.getByRole('button', { name: 'New conversation' }))
    expect(await findWelcome()).toBeVisible()

    // Failing history click from welcome keeps welcome steady and surfaces sidebar error.
    await user.click(history.getByRole('button', { name: 'Failing thread' }))
    expect(await history.findByText(/Unavailable|Could not load/)).toBeVisible()
    expect(welcome()).toBeVisible()

    // Delayed history click from welcome keeps welcome steady until turns arrive.
    await user.click(history.getByRole('button', { name: 'Retained run summary' }))
    await secondHistory.entered
    expect(welcome()).toBeVisible()
    await secondHistory.reply(
      json([
        {
          id: 'tr_old',
          question: 'Show my last run',
          state: 'failed',
          response_json: null,
          error_message: 'Saved earlier turn.',
        },
      ]),
    )
    expect(await screen.findByText('Saved earlier turn.')).toBeVisible()
    expect(welcome()).toBeNull()

    // Deleting the active old chat restores welcome.
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    try {
      await user.click(history.getByRole('button', { name: 'Actions for Retained run summary' }))
      await user.click(history.getByRole('button', { name: 'Delete Retained run summary' }))
      expect(await findWelcome()).toBeVisible()
    } finally {
      confirm.mockRestore()
    }

    // Empty retained thread opens as read-only, not welcome; Start new chat returns to welcome.
    await user.click(history.getByRole('button', { name: 'Empty retained thread' }))
    expect(await screen.findByText('No saved messages in this conversation.')).toBeVisible()
    expect(welcome()).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Start new chat' }))
    expect(await findWelcome()).toBeVisible()
  })

  it('does not dismiss a pending resume notice until cleared', async () => {
    const memory: RefObject<ChatMemory> = {
      current: { draft: '', conversationId: 'cv_prev', datasetVersionId: 'ds_old' },
    }
    const user = userEvent.setup()
    render(<ChatView memory={memory} onOpenSettings={vi.fn()} />)

    const status = await screen.findByRole('status')
    expect(status).toHaveTextContent(/Couldn’t reopen this chat\./)
    expect(welcome()).toBeNull()

    await user.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(await findWelcome()).toBeVisible()
  })

  it('opens Settings import form via keyboard CTA and focuses main landmark', async () => {
    const user = userEvent.setup()
    render(<App />)
    const cta = await screen.findByRole('button', { name: 'Import in Settings' })
    cta.focus()
    expect(cta).toHaveFocus()
    await user.keyboard('{Enter}')

    expect(window.location.search).toBe('?tab=settings')
    expect(await screen.findByRole('heading', { name: 'Import Apple Health data' })).toBeVisible()
    expect(screen.getByLabelText('Apple Health export file')).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Import health data' })).toBeDisabled()
    expect(screen.getByRole('main')).toHaveFocus()
  })
})
