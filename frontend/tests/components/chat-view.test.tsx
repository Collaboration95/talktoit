import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse, delay } from 'msw'
import { setupServer } from 'msw/node'
import { ChatView } from '@/components/chat-view'
import type { ChatMemory } from '@/lib/use-chat-resume'
import { OpenWorkoutPreview } from '@/lib/workout-navigation'

const server = setupServer(
  http.get('/health', () => HttpResponse.json({ status: 'ok' })),
  http.get('/api/conversations', () => HttpResponse.json([])),
  http.get('/api/settings', () =>
    HttpResponse.json({
      dataset: { id: 'ds_fixture', coverage_start: null, coverage_end: null, counts: {} },
      provider: { provider: 'local', mode: 'local_only' },
      quality: { metric_states: {} },
    }),
  ),
  http.post('/api/conversations', () => HttpResponse.json({ id: 'cv_test' })),
)
beforeAll(() => server.listen())
afterEach(() => server.resetHandlers())
afterAll(() => server.close())

// Keep chart drawing in the dedicated canvas suite.
vi.mock('@/charts/trend-line', () => ({ TrendLine: () => <div data-testid="trend-line" /> }))

const WORKOUT_ENVELOPE = {
  template_id: 'workout_card',
  data: {
    activity_type: 'Running',
    date: '2026-06-05T07:00:00+08:00',
    duration_minutes: 45.5,
    avg_heart_rate: null,
    max_heart_rate: null,
    distance_meters: null,
    distance_unit: 'km',
    energy_burned_kj: null,
    elevation_ascent_meters: null,
  },
  narrative: 'Your last run was on June 5.',
  metadata: {
    api_version: 'v1' as const,
    provenance: 'deterministic_local' as const,
    dataset_version_id: 'ds_fixture',
  },
}

describe('ChatView', () => {
  it('renders idle state initially', async () => {
    render(<ChatView />)
    expect(screen.getByText(/ask a question/i)).toBeInTheDocument()
    await act(async () => {})
  })

  it('keeps an entire Unicode character at the conversation title boundary', async () => {
    let posted: unknown
    const first = 'x'.repeat(79) + '🌊'
    server.use(
      http.post('/api/conversations', async ({ request }) => {
        posted = await request.json()
        return HttpResponse.json({ id: 'cv_title' })
      }),
      http.post('/api/chat', () => HttpResponse.json(WORKOUT_ENVELOPE)),
    )
    const user = userEvent.setup()
    render(<ChatView />)
    await user.click(screen.getByRole('textbox'))
    await user.paste(first + ' last run')
    await user.click(screen.getByRole('button', { name: 'Ask' }))
    await screen.findByText(WORKOUT_ENVELOPE.narrative)
    expect(posted).toEqual({ title: first })
  })

  it('shows loading state while request is in flight', async () => {
    let resolve: (v: Response) => void
    server.use(
      http.post('/api/chat', () =>
        new Promise((r) => {
          resolve = r
        }).then(() => HttpResponse.json(WORKOUT_ENVELOPE)),
      ),
    )
    const user = userEvent.setup()
    render(<ChatView />)
    await user.type(screen.getByRole('textbox'), 'last run')
    await user.click(screen.getByRole('button', { name: /ask/i }))
    expect(screen.getByText(/thinking about/i)).toBeInTheDocument()
    resolve!(new Response())
  })

  it('keeps a reader at the transcript end when a new turn is appended', async () => {
    const scrollIntoView = vi.fn()
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: scrollIntoView,
    })
    server.use(http.post('/api/chat', () => HttpResponse.json(WORKOUT_ENVELOPE)))
    const user = userEvent.setup()
    render(<ChatView />)
    await user.type(screen.getByRole('textbox'), 'last run')
    await user.click(screen.getByRole('button', { name: /ask/i }))
    await screen.findByText('Your last run was on June 5.')
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'end' })
  })

  it('cancels an in-flight request via the real abort path without a flash of success', async () => {
    // GH-19: MSW delays the response; clicking Cancel aborts the request and
    // the turn must land in the cancelled-error state (holding in loading until
    // the abort surfaces is illegal, and a success flash is forbidden).
    server.use(
      http.post('/api/chat', async () => {
        await delay('infinite')
        return HttpResponse.json(WORKOUT_ENVELOPE)
      }),
    )
    const user = userEvent.setup()
    render(<ChatView />)
    await user.type(screen.getByRole('textbox'), 'last run')
    await user.click(screen.getByRole('button', { name: /ask/i }))
    expect(screen.getByText(/thinking about/i)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(await screen.findByText('This request was cancelled.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
    // No success flash: the workout card must never appear.
    expect(screen.queryByText('Your last run was on June 5.')).not.toBeInTheDocument()
  })

  it('renders a workout card template on success with the query shown above', async () => {
    server.use(http.post('/api/chat', () => HttpResponse.json(WORKOUT_ENVELOPE)))
    const user = userEvent.setup()
    render(<ChatView />)
    await user.type(screen.getByRole('textbox'), 'last run')
    await user.click(screen.getByRole('button', { name: /ask/i }))
    await waitFor(() => {
      expect(screen.getByText('Running')).toBeInTheDocument()
    })
    // Query is displayed above the answer
    expect(screen.getByText('last run')).toBeInTheDocument()
    expect(screen.getByText('Your last run was on June 5.')).toBeInTheDocument()
    const source = screen.getByText('Calculated locally')
    expect(screen.getByText('ds_fixture')).not.toBeVisible()
    await user.click(source)
    expect(screen.getByText('ds_fixture')).toBeVisible()
  })

  it('collapses answer details without removing the query or stored answer', async () => {
    server.use(http.post('/api/chat', () => HttpResponse.json(WORKOUT_ENVELOPE)))
    const user = userEvent.setup()
    render(<ChatView />)
    await user.type(screen.getByRole('textbox'), 'last run')
    await user.click(screen.getByRole('button', { name: /ask/i }))
    await screen.findByText('Your last run was on June 5.')

    await user.click(screen.getByRole('button', { name: 'Hide answer details' }))
    expect(screen.getByText('last run')).toBeInTheDocument()
    expect(screen.queryByText('Your last run was on June 5.')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Show answer details' })).toHaveAttribute(
      'aria-expanded',
      'false',
    )

    await user.click(screen.getByRole('button', { name: 'Show answer details' }))
    expect(await screen.findByText('Your last run was on June 5.')).toBeInTheDocument()
  })

  it('renders error state on API failure', async () => {
    server.use(http.post('/api/chat', () => HttpResponse.json({}, { status: 500 })))
    const user = userEvent.setup()
    render(<ChatView />)
    await user.type(screen.getByRole('textbox'), 'bad question')
    await user.click(screen.getByRole('button', { name: /ask/i }))
    await waitFor(() => {
      expect(screen.getByText(/request failed/i)).toBeInTheDocument()
    })
  })

  it('restores a persisted failed turn as a visible retryable transcript item', async () => {
    server.use(
      http.get('/api/conversations', () =>
        HttpResponse.json([
          {
            id: 'cv_failed',
            title: 'Retry me',
            dataset_version_id: 'ds_fixture',
            created_at: 'now',
            updated_at: 'now',
          },
        ]),
      ),
      http.get('/api/conversations/cv_failed/turns', () =>
        HttpResponse.json([
          {
            id: 'tr_failed',
            question: 'Last run?',
            state: 'failed',
            response_json: null,
            error_message: 'The answer could not be completed.',
          },
        ]),
      ),
    )
    const user = userEvent.setup()
    render(<ChatView />)
    await user.click(await screen.findByRole('button', { name: 'Retry me' }))
    expect(await screen.findByText('The answer could not be completed.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
  })

  it('recovers a malformed saved response without losing its question', async () => {
    server.use(
      http.get('/api/conversations', () =>
        HttpResponse.json([
          { id: 'cv_malformed', title: 'Malformed history', created_at: 'now', updated_at: 'now' },
        ]),
      ),
      http.get('/api/conversations/cv_malformed/turns', () =>
        HttpResponse.json([
          {
            id: 'tr_malformed',
            question: 'How many steps did I take?',
            state: 'completed',
            response_json: '{not valid json',
            error_message: null,
          },
          {
            id: 'tr_invalid_date',
            question: 'When was my first run?',
            state: 'completed',
            response_json: JSON.stringify({
              ...WORKOUT_ENVELOPE,
              narrative: 'Incorrect date marker',
              data: { ...WORKOUT_ENVELOPE.data, date: '2026-02-29T12:00:00Z' },
            }),
            error_message: null,
          },
          {
            id: 'tr_valid',
            question: 'When was my last run?',
            state: 'completed',
            response_json: JSON.stringify(WORKOUT_ENVELOPE),
            error_message: null,
          },
        ]),
      ),
      http.post('/api/chat', () =>
        HttpResponse.json({ ...WORKOUT_ENVELOPE, narrative: 'The run took 45.5 minutes.' }),
      ),
    )
    const user = userEvent.setup()
    render(<ChatView />)

    await user.click(await screen.findByRole('button', { name: 'Malformed history' }))

    expect(await screen.findByText('How many steps did I take?')).toBeInTheDocument()
    for (const expand of screen.getAllByRole('button', { name: 'Show answer details' })) {
      await user.click(expand)
    }
    expect(screen.getByText(/saved answer could not be restored/i)).toBeInTheDocument()
    expect(screen.getByText('When was my first run?')).toBeVisible()
    expect(screen.getByText('This answer could not be displayed.')).toBeVisible()
    expect(screen.queryByText('Incorrect date marker')).not.toBeInTheDocument()
    expect(screen.getByText(WORKOUT_ENVELOPE.narrative)).toBeVisible()
    expect(screen.getAllByRole('button', { name: 'Ask about this answer' })).toHaveLength(1)
    await user.type(screen.getByRole('textbox'), 'How long was it?{Enter}')
    expect(await screen.findByText('The run took 45.5 minutes.')).toBeVisible()
    expect(screen.getByText('When was my last run?')).toBeVisible()
  })

  it('shows the safe unknown-template fallback for a live answer', async () => {
    server.use(
      http.post('/api/chat', () =>
        HttpResponse.json({
          template_id: 'future_template',
          data: {},
          narrative: 'Future answer.',
        }),
      ),
    )
    const user = userEvent.setup()
    render(<ChatView />)
    await user.type(screen.getByRole('textbox'), 'show something new')
    await user.click(screen.getByRole('button', { name: /ask/i }))

    expect(await screen.findByText('This answer could not be displayed.')).toBeVisible()
    expect(screen.queryByText(/future_template|Future answer/i)).toBeNull()
    expect(screen.queryByRole('button', { name: 'Copy summary' })).toBeNull()
  })

  it('renames a selected local conversation without touching health data', async () => {
    let renamed = false
    server.use(
      http.get('/api/conversations', () =>
        HttpResponse.json([
          {
            id: 'cv_test',
            title: 'Morning runs',
            created_at: '2026-06-05T00:00:00Z',
            updated_at: '2026-06-05T00:00:00Z',
          },
        ]),
      ),
      http.patch('/api/conversations/cv_test', async ({ request }) => {
        expect(await request.json()).toEqual({ title: 'Weekend runs' })
        renamed = true
        return HttpResponse.json({ ok: true })
      }),
    )
    const user = userEvent.setup()
    render(<ChatView />)
    await user.click(await screen.findByRole('button', { name: 'Actions for Morning runs' }))
    await user.click(screen.getByRole('button', { name: 'Rename Morning runs' }))
    const input = screen.getByRole('textbox', { name: 'New conversation title' })
    await user.clear(input)
    await user.type(input, 'Weekend runs')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(renamed).toBe(true))
  })

  it('seed prompt submits directly and shows the query', async () => {
    const createBodies: unknown[] = []
    server.use(
      http.post('/api/conversations', async ({ request }) => {
        createBodies.push(await request.json())
        return HttpResponse.json({ id: 'cv_legacy_seed' })
      }),
      http.post('/api/chat', () => HttpResponse.json(WORKOUT_ENVELOPE)),
      http.get('/api/settings', () =>
        HttpResponse.json({ dataset: { counts: { workouts: 3 } }, quality: { metric_states: {} } }),
      ),
    )
    const user = userEvent.setup()
    render(<ChatView />)
    await user.click(await screen.findByRole('button', { name: /last workout/i }))
    await waitFor(() => {
      expect(screen.getByText('Running')).toBeInTheDocument()
    })
    expect(screen.getByText('Show my last workout')).toBeVisible()
    expect(createBodies).toEqual([{ title: 'Show my last workout' }])
  })

  it('asks the exact starter question for sparse measurements within a larger import', async () => {
    const createBodies: unknown[] = []
    const chatBodies: unknown[] = []
    server.use(
      http.get('/api/settings', () =>
        HttpResponse.json({
          dataset: {
            id: 'ds_sparse',
            counts: {},
            coverage_start: '2023-12-10',
            coverage_end: '2026-06-10',
          },
          quality: {
            metric_states: { hrv: 'available', sleep: 'available' },
            metric_coverage: { hrv: { start: '2024-02-26', end: '2024-02-29' } },
          },
        }),
      ),
      http.post('/api/conversations', async ({ request }) => {
        createBodies.push(await request.json())
        return HttpResponse.json({ id: 'cv_sparse' })
      }),
      http.post('/api/chat', async ({ request }) => {
        chatBodies.push(await request.json())
        return HttpResponse.json({
          ...WORKOUT_ENVELOPE,
          template_id: 'trend_chart',
          data: {
            title: 'HRV',
            metric_label: 'HRV',
            metric_unit: 'ms',
            granularity: 'day',
            series: [
              { bucket: '2024-02-26', value: 46 },
              { bucket: '2024-02-29', value: 44 },
            ],
          },
        })
      }),
    )
    const user = userEvent.setup()
    render(<ChatView />)
    const question = 'Show my daily HRV from 26–29 February 2024'
    const starter = await screen.findByRole('button', { name: question })
    expect(screen.queryByRole('button', { name: /sleep coverage/i })).not.toBeInTheDocument()
    await user.click(starter)
    await waitFor(() => expect(chatBodies).toEqual([{ question, conversation_id: 'cv_sparse' }]))
    expect(createBodies).toEqual([{ title: question, expected_dataset_version_id: 'ds_sparse' }])
    expect(chatBodies[0]).not.toHaveProperty('expected_dataset_version_id')
    expect(screen.getByText(question)).toBeVisible()
  })

  it('disables starters while a draft has text and re-enables them when cleared', async () => {
    const posted: unknown[] = []
    server.use(
      http.get('/api/settings', () =>
        HttpResponse.json({ dataset: { counts: { workouts: 3 } }, quality: { metric_states: {} } }),
      ),
      http.post('/api/chat', async ({ request }) => {
        posted.push(await request.json())
        return HttpResponse.json(WORKOUT_ENVELOPE)
      }),
    )
    const user = userEvent.setup()
    render(<ChatView />)
    const starter = await screen.findByRole('button', { name: 'Show my last workout' })
    const box = screen.getByRole('textbox')
    await user.type(box, 'W')
    expect(starter).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Ask' })).toBeEnabled()
    await user.click(starter)
    expect(box).toHaveValue('W')
    expect(posted).toEqual([])
    fireEvent.change(box, { target: { value: '' } })
    expect(starter).toBeEnabled()
    fireEvent.change(box, { target: { value: '   ' } })
    expect(starter).toBeEnabled()
    await user.click(starter)
    await screen.findByText(WORKOUT_ENVELOPE.narrative)
    expect(posted).toEqual([{ question: 'Show my last workout', conversation_id: 'cv_test' }])
  })

  it('moves the composer into the responsive bottom bar after the first turn', async () => {
    server.use(http.post('/api/chat', () => HttpResponse.json(WORKOUT_ENVELOPE)))
    const user = userEvent.setup()
    render(<ChatView />)
    // Idle state: composer sits in the upper area, no pinned bottom bar.
    expect(screen.queryByTestId('composer-bar')).not.toBeInTheDocument()
    expect(screen.getByRole('textbox')).toBeInTheDocument()
    await user.type(screen.getByRole('textbox'), 'last run')
    await user.click(screen.getByRole('button', { name: /ask/i }))
    await screen.findByText('Your last run was on June 5.')
    const bar = screen.getByTestId('composer-bar')
    expect(bar).toHaveClass('tti-composer-bar')
    expect(bar).not.toHaveClass('sm:sticky')
    expect(within(bar).getByRole('textbox')).toBeInTheDocument()
    // Seed prompts no longer clutter the active conversation.
    expect(screen.queryByRole('button', { name: /last long run/i })).not.toBeInTheDocument()
  })

  it('returns to the idle composer when starting a new conversation', async () => {
    server.use(http.post('/api/chat', () => HttpResponse.json(WORKOUT_ENVELOPE)))
    const user = userEvent.setup()
    render(<ChatView />)
    await user.type(screen.getByRole('textbox'), 'last run')
    await user.click(screen.getByRole('button', { name: /ask/i }))
    await screen.findByText('Your last run was on June 5.')
    expect(screen.getByTestId('composer-bar')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'New conversation' }))
    expect(screen.queryByTestId('composer-bar')).not.toBeInTheDocument()
    expect(screen.getByText(/ask a question/i)).toBeInTheDocument()
  })

  it('holds unsent drafts in memory across a new conversation and between two loaded transcripts', async () => {
    const user = userEvent.setup()
    const threads = ['Morning', 'Evening']
    const posted: unknown[] = []
    server.use(
      http.get('/api/conversations', () =>
        HttpResponse.json(threads.map((title) => ({ id: title, title }))),
      ),
      http.get('/api/conversations/:id/turns', ({ params }) =>
        HttpResponse.json([
          {
            id: `tr_${params['id']}`,
            question: `${params['id']} run`,
            state: 'completed',
            response_json: JSON.stringify(WORKOUT_ENVELOPE),
          },
        ]),
      ),
      http.post('/api/chat', async ({ request }) => {
        posted.push(await request.json())
        return HttpResponse.json(WORKOUT_ENVELOPE)
      }),
    )
    render(<ChatView />)
    const firstDraft = '  first draft\n  line 2  '
    fireEvent.change(screen.getByRole('textbox'), { target: { value: firstDraft } })
    await user.click(screen.getByRole('button', { name: 'New conversation' }))
    expect(screen.getByRole('textbox')).toHaveValue('')
    expect(screen.getByText('Your unsent draft is still available.')).toBeVisible()
    const restoreBtn = screen.getByRole('button', { name: 'Restore draft' })
    const discardBtn = screen.getByRole('button', { name: 'Discard draft' })
    expect(restoreBtn).toHaveClass('min-h-11', 'max-w-full', 'whitespace-normal')
    expect(discardBtn).toHaveClass('min-h-11', 'max-w-full', 'whitespace-normal')

    await user.click(restoreBtn)
    expect(screen.getByRole('textbox')).toHaveValue(firstDraft)
    expect(screen.getByRole('textbox')).toHaveFocus()
    expect(posted).toEqual([])
    await user.clear(screen.getByRole('textbox'))

    for (const title of threads) {
      const exactDraft = `  draft before ${title}\n  details  `
      fireEvent.change(screen.getByRole('textbox'), { target: { value: exactDraft } })
      await user.click(await screen.findByRole('button', { name: title }))
      expect(await screen.findByText(`${title} run`)).toBeVisible()
      expect(screen.getByRole('textbox')).toHaveValue('')
      expect(screen.getByText('Your unsent draft is still available.')).toBeVisible()
      await user.click(screen.getByRole('button', { name: 'Discard draft' }))
      expect(screen.queryByRole('button', { name: 'Restore draft' })).not.toBeInTheDocument()
    }
    expect(posted).toEqual([])
    expect([localStorage.length, sessionStorage.length]).toEqual([0, 0])
  })

  it('uses the saved row as the parent and preserves that context on retry after Clear', async () => {
    const user = userEvent.setup()
    const sent: unknown[] = []
    server.use(
      http.get('/api/conversations', () =>
        HttpResponse.json([{ id: 'cv_saved', title: 'Saved run' }]),
      ),
      http.get('/api/conversations/cv_saved/turns', () =>
        HttpResponse.json([
          {
            id: 'tr_saved',
            question: 'Show my last run',
            state: 'completed',
            response_json: JSON.stringify({
              ...WORKOUT_ENVELOPE,
              metadata: { ...WORKOUT_ENVELOPE.metadata, turn_id: 'tr_other_chat' },
            }),
          },
        ]),
      ),
      http.post('/api/chat', async ({ request }) => {
        sent.push(await request.json())
        return sent.length === 1
          ? HttpResponse.json({ detail: { message: 'Please try again.' } }, { status: 503 })
          : HttpResponse.json({ ...WORKOUT_ENVELOPE, narrative: 'Restored scope.' })
      }),
    )
    render(<ChatView />)
    await user.click(await screen.findByRole('button', { name: 'Saved run' }))
    await user.click(await screen.findByRole('button', { name: 'Ask about this answer' }))
    await user.keyboard('Show the previous week{Enter}')
    await screen.findByText('Please try again.')
    await user.click(screen.getByRole('button', { name: 'Clear' }))
    expect(screen.getByRole('textbox')).toHaveFocus()
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Restored scope.')).toBeVisible()
    const payload = {
      question: 'Show the previous week',
      parent_turn_id: 'tr_saved',
      conversation_id: 'cv_saved',
    }
    expect(sent).toEqual([payload, payload])
    expect(screen.queryByText(/Following up on:/)).not.toBeInTheDocument()
  })

  it('clears a selected parent answer when switching conversations', async () => {
    const answerWithTurn = {
      ...WORKOUT_ENVELOPE,
      metadata: { ...WORKOUT_ENVELOPE.metadata, turn_id: 'tr_parent' },
    }
    let laterRequest: Record<string, unknown> | undefined
    server.use(
      http.get('/api/conversations', () =>
        HttpResponse.json([
          {
            id: 'cv_a',
            title: 'Current',
            dataset_version_id: 'ds_fixture',
            created_at: 'now',
            updated_at: 'now',
          },
          {
            id: 'cv_b',
            title: 'Other',
            dataset_version_id: 'ds_fixture',
            created_at: 'now',
            updated_at: 'now',
          },
        ]),
      ),
      http.get('/api/conversations/cv_b/turns', () => HttpResponse.json([])),
      http.post('/api/conversations', () => HttpResponse.json({ id: 'cv_a' })),
      http.post('/api/chat', async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>
        if (body['question'] === 'new question') laterRequest = body
        return HttpResponse.json(answerWithTurn)
      }),
    )
    const user = userEvent.setup()
    render(<ChatView />)
    await user.type(screen.getByRole('textbox'), 'last run')
    await user.click(screen.getByRole('button', { name: /^ask$/i }))
    await screen.findByText('Your last run was on June 5.')
    const input = screen.getByRole('textbox', { name: 'Ask a question about your health data' })
    expect(input).toHaveAttribute('placeholder', 'Ask about your health data…')
    await user.click(screen.getByRole('button', { name: 'Ask about this answer' }))
    expect(input).toHaveFocus()
    expect(input).toHaveAttribute('placeholder', 'Ask a follow-up…')
    expect(screen.getByText(/Following up on:/)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Other' }))
    await waitFor(() => expect(screen.queryByText(/Following up on:/)).not.toBeInTheDocument())
    expect(
      screen.getByRole('textbox', { name: 'Ask a question about your health data' }),
    ).toHaveAttribute('placeholder', 'Ask about your health data…')

    await user.type(screen.getByRole('textbox'), 'new question')
    await user.click(screen.getByRole('button', { name: /^ask$/i }))
    await waitFor(() => expect(laterRequest).toBeDefined())
    expect(laterRequest).toMatchObject({ question: 'new question', conversation_id: 'cv_b' })
    expect(laterRequest).not.toHaveProperty('parent_turn_id')
  })

  it('renders fallback guidance without blaming the local model', async () => {
    server.use(
      http.post('/api/chat', () =>
        HttpResponse.json({
          template_id: 'fallback',
          data: {
            question: 'pace',
            table: null,
            text: 'Pace ranking is unsupported.',
            reason: 'unsupported',
          },
          narrative: '',
        }),
      ),
    )
    const user = userEvent.setup()
    render(<ChatView />)
    await user.type(screen.getByRole('textbox'), 'pace')
    await user.click(screen.getByRole('button', { name: /^ask$/i }))
    expect(await screen.findByRole('heading', { name: 'Not supported yet' })).toBeInTheDocument()
    expect(screen.queryByText(/start it in Settings/i)).not.toBeInTheDocument()
  })

  it('shows no degraded-answer notice for full answers', async () => {
    server.use(http.post('/api/chat', () => HttpResponse.json(WORKOUT_ENVELOPE)))
    const user = userEvent.setup()
    render(<ChatView />)
    await user.type(screen.getByRole('textbox'), 'last run')
    await user.click(screen.getByRole('button', { name: /ask/i }))
    await screen.findByText('Your last run was on June 5.')
    expect(screen.queryByText(/showing a basic summary of your data/i)).not.toBeInTheDocument()
  })

  it('drops a late conversation load after starting a new conversation', async () => {
    server.use(
      http.get('/api/conversations', () =>
        HttpResponse.json([{ id: 'cv_slow', title: 'Slow', created_at: 'now', updated_at: 'now' }]),
      ),
      http.get('/api/conversations/cv_slow/turns', async () => {
        await delay(60)
        return HttpResponse.json([
          {
            id: 'tr_one',
            question: 'Old question',
            state: 'completed',
            response_json: JSON.stringify(WORKOUT_ENVELOPE),
            error_message: null,
          },
        ])
      }),
    )
    const user = userEvent.setup()
    render(<ChatView />)
    await user.click(await screen.findByRole('button', { name: 'Slow' }))
    // The load is still pending when the user resets to a new conversation.
    await user.click(screen.getByRole('button', { name: 'New conversation' }))
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(screen.queryByText('Old question')).not.toBeInTheDocument()
    expect(screen.getByText(/ask a question/i)).toBeInTheDocument()
  })

  it('resets the transcript when the active conversation is deleted', async () => {
    server.use(
      http.get('/api/conversations', () =>
        HttpResponse.json([
          { id: 'cv_del', title: 'Delete me', created_at: 'now', updated_at: 'now' },
        ]),
      ),
      http.get('/api/conversations/cv_del/turns', () =>
        HttpResponse.json([
          {
            id: 'tr_one',
            question: 'Old question',
            state: 'completed',
            response_json: JSON.stringify(WORKOUT_ENVELOPE),
            error_message: null,
          },
        ]),
      ),
      http.delete('/api/conversations/cv_del', () => HttpResponse.json({ ok: true })),
    )
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    const user = userEvent.setup()
    render(<ChatView />)
    await user.click(await screen.findByRole('button', { name: 'Delete me' }))
    await screen.findByText('Old question')
    await user.click(screen.getByRole('button', { name: 'Actions for Delete me' }))
    await user.click(screen.getByRole('button', { name: 'Delete Delete me' }))
    await waitFor(() => expect(screen.queryByText('Old question')).not.toBeInTheDocument())
    confirm.mockRestore()
  })

  it('shows the backend problem message for a failed answer', async () => {
    server.use(
      http.post('/api/chat', () =>
        HttpResponse.json(
          {
            detail: {
              code: 'provider_unavailable',
              message:
                'The optional language provider is unavailable. Try again or use local mode.',
            },
          },
          { status: 503 },
        ),
      ),
    )
    const user = userEvent.setup()
    render(<ChatView />)
    await user.type(screen.getByRole('textbox'), 'last run')
    await user.click(screen.getByRole('button', { name: /ask/i }))
    expect(
      await screen.findByText(
        'The optional language provider is unavailable. Try again or use local mode.',
      ),
    ).toBeInTheDocument()
  })

  it('surfaces a conversation-create failure in the turn', async () => {
    server.use(
      http.post('/api/conversations', () =>
        HttpResponse.json({ detail: 'Could not create' }, { status: 500 }),
      ),
    )
    const user = userEvent.setup()
    render(<ChatView />)
    await user.type(screen.getByRole('textbox'), 'last run')
    await user.click(screen.getByRole('button', { name: /ask/i }))
    expect(await screen.findByText(/Request failed: Could not create/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
  })

  it.each([
    ['dashboard draft', 'Show my last run'],
    ['starter prompt', 'Show my daily steps this month'],
  ] as const)(
    'blocks /api/chat on malformed guarded create (%s) and retries with dataset guard',
    async (entry, question) => {
      const createBodies: unknown[] = []
      const chatBodies: unknown[] = []
      server.use(
        ...(entry === 'starter prompt'
          ? [
              http.get('/api/settings', () =>
                HttpResponse.json({
                  dataset: {
                    id: 'ds_fixture',
                    coverage_start: '2026-06-01',
                    coverage_end: '2026-06-10',
                    counts: { workouts: 3 },
                  },
                  provider: { provider: 'local', mode: 'local_only' },
                  quality: { metric_states: { steps: 'available', workouts: 'available' } },
                }),
              ),
            ]
          : []),
        http.post('/api/conversations', async ({ request }) => {
          createBodies.push(await request.json())
          if (createBodies.length === 1) {
            return HttpResponse.json({ id: 123 })
          }
          return HttpResponse.json({ id: 'cv_recovered' })
        }),
        http.post('/api/chat', async ({ request }) => {
          chatBodies.push(await request.json())
          return HttpResponse.json(WORKOUT_ENVELOPE)
        }),
      )

      const user = userEvent.setup()
      if (entry === 'dashboard draft') {
        const memory: { current: ChatMemory } = {
          current: { draft: question, draftDatasetId: 'ds_fixture' },
        }
        render(<ChatView memory={memory} />)
        const ask = screen.getByRole('button', { name: 'Ask' })
        await waitFor(() => expect(ask).toBeEnabled())
        await user.click(ask)
      } else {
        render(<ChatView />)
        const starter = await screen.findByRole('button', { name: question })
        starter.focus()
        await user.keyboard('{Enter}')
      }

      expect(await screen.findByText('Could not start this chat. Please try again.')).toBeVisible()
      expect(screen.getByText(question)).toBeVisible()
      const retry = screen.getByRole('button', { name: 'Retry' })
      expect(retry).toBeEnabled()
      expect(chatBodies).toEqual([])
      expect(createBodies).toEqual([{ title: question, expected_dataset_version_id: 'ds_fixture' }])

      await user.click(retry)

      expect(await screen.findByText(WORKOUT_ENVELOPE.narrative)).toBeVisible()
      expect(createBodies).toEqual([
        { title: question, expected_dataset_version_id: 'ds_fixture' },
        { title: question, expected_dataset_version_id: 'ds_fixture' },
      ])
      expect(chatBodies).toEqual([{ question, conversation_id: 'cv_recovered' }])
      expect(chatBodies[0]).not.toHaveProperty('expected_dataset_version_id')
    },
  )

  it('shows a visible error when the conversation list cannot load', async () => {
    server.use(
      http.get('/api/conversations', () =>
        HttpResponse.json({ detail: 'List unavailable' }, { status: 500 }),
      ),
    )
    render(<ChatView />)
    expect(
      await screen.findByText('Could not load conversations: List unavailable'),
    ).toBeInTheDocument()
  })
})

it('formats provenance coverage with the shared readable date range', async () => {
  server.use(
    http.post('/api/chat', () =>
      HttpResponse.json({
        ...WORKOUT_ENVELOPE,
        metadata: {
          ...WORKOUT_ENVELOPE.metadata,
          coverage_start: '2026-06-01',
          coverage_end: '2026-06-10',
        },
      }),
    ),
  )
  const user = userEvent.setup()
  render(<ChatView />)
  await user.type(screen.getByRole('textbox'), 'last run')
  await user.click(screen.getByRole('button', { name: /ask/i }))
  await user.click(await screen.findByText('Calculated locally'))
  expect(screen.getByText('Data coverage 1 Jun 2026 to 10 Jun 2026')).toBeVisible()
  expect(screen.queryByText(/Data coverage 2026-/)).not.toBeInTheDocument()
})

const ANALYTICS_ENVELOPES = [
  {
    template_id: 'trend_chart',
    data: {
      title: 'Sleep interval coverage',
      metric_label: 'Sleep',
      metric_unit: 'hours',
      granularity: 'day',
      series: [{ bucket: '2026-06-01', value: 2.5 }],
    },
    narrative: 'Coverage includes awake and in-bed records.',
  },
  {
    template_id: 'comparison',
    data: {
      title: 'Measured metric comparison',
      this_period_label: '1–7 Jun 2026',
      last_period_label: '25–27 May 2026',
      metrics: [
        {
          label: 'Steps per observed day',
          unit: 'steps/day',
          this_value: 8000,
          last_value: null,
          delta: null,
          direction: 'flat',
          direction_tone: 'neutral',
          this_observed_days: 4,
          this_requested_days: 7,
          last_observed_days: 0,
          last_requested_days: 3,
        },
      ],
    },
    narrative: 'Compare imported measurements.',
  },
]

it.each(ANALYTICS_ENVELOPES)(
  'keeps the analytics question visible through loading and success ($template_id)',
  async (envelope) => {
    let release: () => void = () => {}
    server.use(
      http.post('/api/chat', async () => {
        await new Promise<void>((resolve) => {
          release = resolve
        })
        return HttpResponse.json(envelope)
      }),
    )
    const user = userEvent.setup()
    render(<ChatView />)
    const question =
      envelope.template_id === 'trend_chart'
        ? 'Show my sleep coverage on 1 June 2026'
        : 'Compare steps from 1–7 June 2026 with 8–14 June 2026'
    await user.type(screen.getByRole('textbox'), question)
    await user.click(screen.getByRole('button', { name: /ask/i }))
    await screen.findByText(/thinking about/i)
    expect(screen.getByText(question)).toBeInTheDocument()
    release()
    expect(await screen.findByText(envelope.narrative)).toBeInTheDocument()
    expect(screen.getByText(question)).toBeVisible()
    if (envelope.template_id === 'trend_chart') {
      expect(screen.getByText('1 Jun 2026')).toBeVisible()
      expect(screen.getByText('2 h 30 min')).toBeVisible()
      expect(screen.queryByTestId('trend-line')).not.toBeInTheDocument()
    }
  },
)

it.each([
  {
    template_id: 'fallback',
    data: {
      text: 'No matching sleep records. Try a wider date range.',
      reason: 'no_matching_data',
    },
    narrative: '',
  },
  { template_id: 'future_analytics', data: {}, narrative: '' },
])(
  'keeps the sleep question visible for empty and unknown answers ($template_id)',
  async (envelope) => {
    server.use(http.post('/api/chat', () => HttpResponse.json(envelope)))
    const user = userEvent.setup()
    render(<ChatView />)
    await user.type(screen.getByRole('textbox'), 'Show sleep last week')
    await user.click(screen.getByRole('button', { name: /ask/i }))
    await screen.findByText(
      envelope.template_id === 'fallback'
        ? /No matching sleep records/
        : /This answer could not be displayed/,
    )
    expect(screen.getByText('Show sleep last week')).toBeInTheDocument()
  },
)

it('retains the metric question with an actionable error', async () => {
  server.use(
    http.post('/api/chat', () => HttpResponse.json({ detail: 'Synthetic error' }, { status: 500 })),
  )
  const user = userEvent.setup()
  render(<ChatView />)
  await user.type(screen.getByRole('textbox'), 'Compare steps this week')
  await user.click(screen.getByRole('button', { name: /ask/i }))
  await screen.findByRole('button', { name: /retry/i })
  expect(screen.getByText('Compare steps this week')).toBeInTheDocument()
})

it('shows effective privacy after switching from hosted planning to a local provider', async () => {
  server.use(
    http.get('/api/settings', () =>
      HttpResponse.json({
        dataset: null,
        provider: { provider: 'local', mode: 'remote_planning' },
      }),
    ),
  )
  render(<ChatView />)
  expect(await screen.findByText('Local only')).toBeVisible()
  expect(screen.queryByText('Remote planning')).not.toBeInTheDocument()
})

it('shows compact Hosted access blocked badge in chat when lightweight settings report hosted_endpoint_blocked', async () => {
  server.use(
    http.get('/api/settings', () =>
      HttpResponse.json({
        dataset: { id: 'ds_fixture', coverage_start: null, coverage_end: null, counts: {} },
        provider: {
          provider: 'groq',
          mode: 'remote_planning_and_narration',
          hosted_endpoint_blocked: true,
        },
        quality: { metric_states: {} },
      }),
    ),
    http.post('/api/chat', () => HttpResponse.json(WORKOUT_ENVELOPE)),
  )
  const user = userEvent.setup()
  render(<ChatView />)
  const idleChip = await screen.findByText('Hosted access blocked')
  expect(idleChip).toBeVisible()
  expect(idleChip.className).toContain('amber')
  expect(idleChip.className).not.toContain('teal')
  expect(screen.queryByText(/Local only/i)).not.toBeInTheDocument()
  expect(screen.queryByText(/Remote planning/)).not.toBeInTheDocument()

  await user.type(screen.getByRole('textbox'), 'last run')
  await user.click(screen.getByRole('button', { name: /ask/i }))
  await screen.findByText(WORKOUT_ENVELOPE.narrative)

  const activeChip = screen.getByText('Hosted access blocked')
  expect(activeChip).toBeVisible()
  expect(activeChip.className).toContain('amber')
  expect(activeChip.className).not.toContain('teal')
  expect(screen.queryByText(/Local only/i)).not.toBeInTheDocument()
  expect(screen.queryByText(/Remote planning/)).not.toBeInTheDocument()
})

it('keeps local provider privacy chip as Local only even if hosted_endpoint_blocked is present', async () => {
  server.use(
    http.get('/api/settings', () =>
      HttpResponse.json({
        dataset: null,
        provider: {
          provider: 'local',
          mode: 'remote_planning',
          hosted_endpoint_blocked: true,
        },
      }),
    ),
  )
  render(<ChatView />)
  expect(await screen.findByText('Local only')).toBeVisible()
  expect(screen.queryByText(/hosted access blocked/i)).not.toBeInTheDocument()
})

it('sends the question without waiting for the conversation list to refresh', async () => {
  server.use(
    http.get('/api/conversations', async () => {
      await delay('infinite')
    }),
    http.post('/api/chat', () => HttpResponse.json(WORKOUT_ENVELOPE)),
  )
  const user = userEvent.setup()
  render(<ChatView />)
  await user.type(screen.getByRole('textbox'), 'last run{Enter}')
  expect(await screen.findByText(WORKOUT_ENVELOPE.narrative)).toBeVisible()
})

it('offers recovery when history fails and closes the mobile panel on selection', async () => {
  server.use(http.get('/api/conversations', () => new HttpResponse(null, { status: 500 })))
  const user = userEvent.setup()
  render(<ChatView />)
  const toggle = screen.getByRole('button', { name: 'History' })
  expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await user.click(toggle)
  expect(toggle).toHaveAttribute('aria-expanded', 'true')
  const retry = await screen.findByRole('button', { name: 'Reload history' })
  server.use(
    http.get('/api/conversations', () =>
      HttpResponse.json([
        { id: 'cv_last', title: 'Morning run', dataset_version_id: 'ds_fixture' },
      ]),
    ),
    http.get('/api/conversations/cv_last/turns', () => HttpResponse.json([])),
  )
  await user.click(retry)
  await user.click(await screen.findByRole('button', { name: 'Morning run' }))
  await waitFor(() => expect(toggle).toHaveAttribute('aria-expanded', 'false'))
  expect(toggle).toHaveFocus()
  expect(screen.getByRole('button', { name: 'Morning run' })).toHaveAttribute(
    'aria-current',
    'true',
  )
})

it.each([
  { ...WORKOUT_ENVELOPE, narrative: 'SELECT confidential_marker FROM private_table' },
  {
    ...WORKOUT_ENVELOPE,
    data: { ...WORKOUT_ENVELOPE.data, date: 'bad' },
    narrative: 'Hidden marker.',
  },
  { template_id: 'fallback', data: { text: '{"private":"marker"}' }, narrative: '' },
])('does not offer actions on rejected $template_id content', async (answer) => {
  server.use(
    http.post('/api/chat', () =>
      HttpResponse.json({
        ...answer,
        metadata: { ...WORKOUT_ENVELOPE.metadata, turn_id: 'tr_test' },
      }),
    ),
  )
  const user = userEvent.setup()
  render(<ChatView />)
  await user.type(screen.getByRole('textbox'), 'Show my last run{Enter}')
  expect(await screen.findByText('This answer could not be displayed.')).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Copy summary' })).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Ask about this answer' })).not.toBeInTheDocument()
  expect(screen.queryByText(/marker/i)).not.toBeInTheDocument()
  expect(screen.getByText('Show my last run')).toBeVisible()
})

it.each([
  ['local', 'local_only', 'Local only'],
  ['local', 'remote_planning_and_narration', 'Local only'],
  ['groq', 'local_only', 'Local only'],
  ['groq', 'remote_planning', 'Remote planning'],
  ['groq', 'remote_planning_and_narration', 'Remote planning and narration'],
] as const)(
  'shows %s privacy label (%s -> %s) in idle and active chat without decorative header art',
  async (provider, mode, expectedLabel) => {
    server.use(
      http.get('/api/settings', () =>
        HttpResponse.json({
          dataset: {
            coverage_start: '2026-01-01',
            coverage_end: '2026-08-31',
            counts: { workouts: 4 },
          },
          provider: { provider, mode },
          quality: { metric_states: { steps: 'available' } },
        }),
      ),
      http.post('/api/chat', () => HttpResponse.json(WORKOUT_ENVELOPE)),
    )
    const user = userEvent.setup()
    render(<ChatView />)

    const chat = within(screen.getByRole('region', { name: 'Chat' }))
    const headerArt = (heading: string) =>
      chat.getByRole('heading', { name: heading }).closest('header')?.querySelector('img')

    expect(await screen.findByText(expectedLabel)).toBeVisible()
    expect(screen.getByText('Imported data · 1 Jan 2026 to 31 Aug 2026')).toBeVisible()
    expect(headerArt('Ask a question')).toBeNull()

    await user.type(screen.getByRole('textbox'), 'Show my last run')
    await user.click(screen.getByRole('button', { name: /^ask$/i }))
    await screen.findByText(WORKOUT_ENVELOPE.narrative)

    expect(chat.queryByRole('heading', { name: 'Ask a question' })).toBeNull()
    expect(headerArt('Conversation')).toBeNull()
    expect(screen.getByText(expectedLabel)).toBeVisible()
    expect(screen.getByText('Imported data · 1 Jan 2026 to 31 Aug 2026')).toBeVisible()

    await user.click(screen.getByRole('button', { name: 'New conversation' }))
    expect(headerArt('Ask a question')).toBeNull()
    expect(screen.getByText(expectedLabel)).toBeVisible()
    expect(screen.getByText('Imported data · 1 Jan 2026 to 31 Aug 2026')).toBeVisible()
  },
)

it('keeps long history titles, errors and follow-up questions available in full', async () => {
  const longToken = 'VeryLongUnbrokenHealthMetricIdentifier20260605WithoutSpaces'
  const longQuestion = `Compare ${longToken} across recent workouts`
  const longError = `UpstreamError_${longToken}_TimeoutWithoutSpaces`
  server.use(
    http.get('/api/conversations', () =>
      HttpResponse.json([
        { id: 'cv_long', title: longToken, created_at: 'now', updated_at: 'now' },
      ]),
    ),
    http.get('/api/conversations/cv_long/turns', () =>
      HttpResponse.json([
        {
          id: 'tr_err',
          question: 'Previous failed turn',
          state: 'failed',
          response_json: null,
          error_message: longError,
        },
        {
          id: 'tr_long',
          question: longQuestion,
          state: 'completed',
          response_json: JSON.stringify({
            ...WORKOUT_ENVELOPE,
            metadata: { ...WORKOUT_ENVELOPE.metadata, turn_id: 'tr_long' },
          }),
          error_message: null,
        },
      ]),
    ),
  )
  const user = userEvent.setup()
  render(<ChatView />)

  const historyButton = await screen.findByRole('button', { name: longToken })
  expect(historyButton).toHaveTextContent(longToken)
  expect(historyButton.querySelector('.line-clamp-2')).toBeNull()

  await user.click(historyButton)
  expect(await screen.findByText(longQuestion)).toBeVisible()
  expect(within(screen.getByRole('alert')).getByText(longError)).toBeVisible()

  const input = screen.getByRole('textbox', { name: 'Ask a question about your health data' })
  expect(input).toHaveAttribute('placeholder', 'Ask about your health data…')
  await user.click(screen.getByRole('button', { name: 'Ask about this answer' }))
  const chat = screen.getByRole('region', { name: 'Chat' })
  expect(chat).toHaveAttribute('data-follow-up', 'true')
  expect(input).toHaveAttribute('placeholder', 'Ask a follow-up…')
  expect(screen.getByText(`Following up on: ${longQuestion}`)).not.toHaveClass('line-clamp-2')

  await user.click(screen.getByRole('button', { name: 'Clear' }))
  expect(chat).not.toHaveAttribute('data-follow-up')
  expect(screen.queryByText(`Following up on: ${longQuestion}`)).not.toBeInTheDocument()
  expect(input).toHaveFocus()
  expect(input).toHaveAttribute('placeholder', 'Ask about your health data…')
})

it('keeps a focused composer in view as follow-up context and the keyboard change the layout', async () => {
  server.use(
    http.post('/api/chat', () =>
      HttpResponse.json({
        ...WORKOUT_ENVELOPE,
        metadata: { ...WORKOUT_ENVELOPE.metadata, turn_id: 'tr_follow' },
      }),
    ),
  )
  const original = Object.getOwnPropertyDescriptor(window, 'visualViewport')
  const viewport = Object.assign(new EventTarget(), { height: 640 })
  Object.defineProperty(window, 'visualViewport', { configurable: true, value: viewport })
  try {
    const user = userEvent.setup()
    render(<ChatView />)
    await user.type(screen.getByRole('textbox'), 'Show my last workout{Enter}')
    const followUp = await screen.findByRole('button', { name: 'Ask about this answer' })
    const input = screen.getByRole('textbox')
    const reveal = vi.fn(() => Boolean(screen.queryByText(/Following up on:/)))
    Object.defineProperty(input, 'scrollIntoView', { value: reveal })

    await user.click(followUp)
    expect(input).toHaveFocus()
    expect(reveal).toHaveBeenCalledWith({ block: 'nearest' })
    expect(reveal).toHaveLastReturnedWith(true)

    reveal.mockClear()
    viewport.height = 320
    viewport.dispatchEvent(new Event('resize'))
    viewport.height = 640
    viewport.dispatchEvent(new Event('resize'))
    expect(reveal).toHaveBeenCalledOnce()

    await user.click(screen.getByRole('button', { name: 'Clear' }))
    expect(input).toHaveFocus()
    expect(reveal).toHaveLastReturnedWith(false)

    reveal.mockClear()
    input.blur()
    viewport.height = 320
    viewport.dispatchEvent(new Event('resize'))
    expect(reveal).not.toHaveBeenCalled()
    expect(input).not.toHaveFocus()
  } finally {
    if (original) Object.defineProperty(window, 'visualViewport', original)
    else Reflect.deleteProperty(window, 'visualViewport')
  }
})

it('shows selected-turn follow-up options, switches parents, keeps drafts on Clear, submits edited follow-ups, and reveals composer on Escape cancel', async () => {
  const sent: Record<string, unknown>[] = []
  const reply = (turn_id: string, narrative: string, hints?: string[]) =>
    HttpResponse.json({
      ...WORKOUT_ENVELOPE,
      narrative,
      metadata: {
        ...WORKOUT_ENVELOPE.metadata,
        turn_id,
        ...(hints ? { followup_suggestions: hints } : {}),
      },
    })
  server.use(
    http.post('/api/chat', async ({ request }) => {
      sent.push((await request.json()) as Record<string, unknown>)
      if (sent.length === 1) return reply('tr_1', 'First answer.', ['By week', 'By month'])
      if (sent.length === 2) return reply('tr_2', 'Second answer.', ['Only runs', 'Only rides'])
      if (sent.length === 3) return reply('tr_3', 'Follow-up answer.')
      await delay('infinite')
      return reply('tr_4', 'Never.')
    }),
  )
  const choices = () =>
    within(screen.getByRole('group', { name: 'Follow-up suggestions' }))
      .getAllByRole('button')
      .map((b) => b.textContent)
  const user = userEvent.setup()
  render(<ChatView />)
  await user.type(screen.getByRole('textbox'), 'Show weekly workouts{Enter}')
  await screen.findByText('First answer.')
  expect(screen.queryByRole('group', { name: 'Follow-up suggestions' })).toBeNull()
  await user.type(screen.getByRole('textbox'), 'Show workouts this month{Enter}')
  await screen.findByText('Second answer.')

  const input = screen.getByRole('textbox', { name: 'Ask a question about your health data' })
  expect(input).toHaveAttribute('placeholder', 'Ask about your health data…')
  const ask = screen.getAllByRole('button', { name: 'Ask about this answer' })
  await user.click(ask[0]!)
  expect(input).toHaveAttribute('placeholder', 'Ask a follow-up…')
  expect(choices()).toEqual(['By week', 'By month'])
  await user.click(ask[1]!)
  await user.click(screen.getByRole('button', { name: 'Only runs' }))
  expect(sent).toHaveLength(2)
  await user.click(screen.getByRole('button', { name: 'Clear' }))
  expect(input).toHaveValue('Only runs')
  expect(input).toHaveAttribute('placeholder', 'Ask about your health data…')
  await user.click(ask[1]!)
  expect(screen.queryByRole('group', { name: 'Follow-up suggestions' })).toBeNull()
  await user.type(input, ' in May{Enter}')
  await screen.findByText('Follow-up answer.')
  expect(input).toHaveAttribute('placeholder', 'Ask about your health data…')
  expect(sent[2]).toEqual({
    question: 'Only runs in May',
    conversation_id: 'cv_test',
    parent_turn_id: 'tr_2',
  })

  // Escape cancels a pending contextual follow-up, focuses composer, and reveals parent + options without abort undo.
  await user.click(ask[0]!)
  await user.click(screen.getByRole('button', { name: 'By week' }))
  await user.keyboard('{Enter}')
  const scrollSpy = vi.fn()
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
    configurable: true,
    value: scrollSpy,
  })
  await user.keyboard('{Escape}')
  expect(await screen.findByText('This request was cancelled.')).toBeVisible()
  await act(async () => {})
  expect(input).toBeEnabled()
  expect(input).toHaveFocus()
  expect(input).toHaveAttribute('placeholder', 'Ask a follow-up…')
  expect(screen.getByText('Following up on: Show weekly workouts')).toBeVisible()
  expect(choices()).toEqual(['By week', 'By month'])
  expect(scrollSpy).toHaveBeenCalledWith({ block: 'nearest' })
  expect(scrollSpy).not.toHaveBeenCalledWith({ block: 'end' })
})

it('resets parent context scroll on parent switch and toggles keyboard focusability with overflow', async () => {
  const firstQuestion = 'Show my last 2 workouts from 2026-06-05 to 2026-06-08'
  const secondQuestion = 'Show my last 3 workouts from 2026-06-05 to 2026-06-08'
  let replyCount = 0
  const reply = (turn_id: string, narrative: string) =>
    HttpResponse.json({
      ...WORKOUT_ENVELOPE,
      narrative,
      metadata: {
        ...WORKOUT_ENVELOPE.metadata,
        turn_id,
        followup_suggestions: ['Only runs', 'Only rides'],
      },
    })
  server.use(
    http.post('/api/chat', () => {
      replyCount += 1
      return replyCount === 1 ? reply('tr_1', 'First answer.') : reply('tr_2', 'Second answer.')
    }),
  )

  let resizeCallback: ResizeObserverCallback | null = null
  const observed = new Set<Element>()
  class MockResizeObserver {
    constructor(cb: ResizeObserverCallback) {
      resizeCallback = cb
    }
    observe(target: Element) {
      observed.add(target)
    }
    unobserve(target: Element) {
      observed.delete(target)
    }
    disconnect() {
      observed.clear()
    }
  }
  vi.stubGlobal('ResizeObserver', MockResizeObserver)

  let parentOverflow = false
  const originalClientHeight = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    'clientHeight',
  )
  const originalScrollHeight = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    'scrollHeight',
  )
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get(this: HTMLElement) {
      if (this.classList.contains('tti-parent-context')) return 39
      return originalClientHeight?.get?.call(this) ?? 0
    },
  })
  Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
    configurable: true,
    get(this: HTMLElement) {
      if (this.classList.contains('tti-parent-context')) return parentOverflow ? 58 : 39
      return originalScrollHeight?.get?.call(this) ?? 0
    },
  })

  try {
    const user = userEvent.setup()
    render(<ChatView />)

    await user.type(screen.getByRole('textbox'), `${firstQuestion}{Enter}`)
    await screen.findByText('First answer.')
    await user.type(screen.getByRole('textbox'), `${secondQuestion}{Enter}`)
    await screen.findByText('Second answer.')

    const input = screen.getByRole('textbox', { name: 'Ask a question about your health data' })

    const askButtons = screen.getAllByRole('button', { name: 'Ask about this answer' })
    await user.click(askButtons[0]!)

    const firstContext = screen.getByText(`Following up on: ${firstQuestion}`)
    expect(input).toHaveFocus()
    expect(firstContext).not.toHaveAttribute('tabindex')
    expect(screen.queryByRole('region', { name: 'Follow-up context' })).toBeNull()

    // Non-overflowing parent context does not add an extra Shift+Tab stop.
    await user.tab({ shift: true })
    expect(screen.getByRole('button', { name: 'Clear' })).toHaveFocus()
    await user.tab({ shift: true })
    expect(firstContext).not.toHaveFocus()

    // Overflowing parent context becomes a named focusable region without stealing focus.
    input.focus()
    parentOverflow = true
    act(() => {
      resizeCallback?.([], {} as ResizeObserver)
    })
    const region = screen.getByRole('region', { name: 'Follow-up context' })
    expect(region).toBe(firstContext)
    expect(region).toHaveAttribute('tabindex', '0')
    expect(region).toHaveTextContent(`Following up on: ${firstQuestion}`)
    expect(input).toHaveFocus()

    // Forward Tab from textarea still goes to the first suggestion; Shift+Tab visits Clear then region.
    await user.tab()
    expect(screen.getByRole('button', { name: 'Only runs' })).toHaveFocus()
    await user.tab({ shift: true })
    expect(input).toHaveFocus()
    await user.tab({ shift: true })
    expect(screen.getByRole('button', { name: 'Clear' })).toHaveFocus()
    await user.tab({ shift: true })
    expect(region).toHaveFocus()

    // Switching parents after scrolling resets scrollTop by mounting a fresh context element.
    firstContext.scrollTop = 19
    await user.click(askButtons[1]!)
    const secondContext = screen.getByRole('region', { name: 'Follow-up context' })
    expect(secondContext).not.toBe(firstContext)
    expect(secondContext.scrollTop).toBe(0)
    expect(secondContext).toHaveTextContent(`Following up on: ${secondQuestion}`)
    expect(input).toHaveFocus()

    // Resizing back to non-overflowing removes the extra tab stop and region role.
    parentOverflow = false
    act(() => {
      window.dispatchEvent(new Event('resize'))
    })
    expect(screen.queryByRole('region', { name: 'Follow-up context' })).toBeNull()
    expect(secondContext).not.toHaveAttribute('tabindex')
  } finally {
    vi.unstubAllGlobals()
    if (originalClientHeight) {
      Object.defineProperty(HTMLElement.prototype, 'clientHeight', originalClientHeight)
    } else {
      Reflect.deleteProperty(HTMLElement.prototype, 'clientHeight')
    }
    if (originalScrollHeight) {
      Object.defineProperty(HTMLElement.prototype, 'scrollHeight', originalScrollHeight)
    } else {
      Reflect.deleteProperty(HTMLElement.prototype, 'scrollHeight')
    }
  }
})

const json = HttpResponse.json

const settingsJson = (
  dataset: {
    id?: string | null
    coverage_start?: string | null
    coverage_end?: string | null
    counts?: Record<string, number>
  } | null,
  metricStates: Record<string, string> = {},
) =>
  json({
    dataset: dataset ? { coverage_start: null, coverage_end: null, counts: {}, ...dataset } : null,
    provider: { provider: 'local', mode: 'local_only' },
    quality: { metric_states: metricStates },
  })

const convItem = (id: string, title: string, datasetVersionId: string | null = 'ds_old') => ({
  id,
  title,
  dataset_version_id: datasetVersionId,
  created_at: 'now',
  updated_at: 'now',
})

const workoutEnv = (
  narrative: string,
  meta: Record<string, unknown> = {},
  data: Record<string, unknown> = {},
) => ({
  ...WORKOUT_ENVELOPE,
  data: { ...WORKOUT_ENVELOPE.data, ...data },
  narrative,
  metadata: { ...WORKOUT_ENVELOPE.metadata, ...meta },
})

const completedTurn = (id: string, question: string, envelope: unknown) => ({
  id,
  question,
  state: 'completed' as const,
  response_json: JSON.stringify(envelope),
  error_message: null,
})

const failedTurn = (id: string, question: string, errorMessage: string) => ({
  id,
  question,
  state: 'failed' as const,
  response_json: null,
  error_message: errorMessage,
})

const fallbackEnv = (question: string, text: string, metadata: Record<string, unknown>) => ({
  template_id: 'fallback' as const,
  data: { question, table: null, text, reason: 'no_matching_data' as const },
  narrative: text,
  metadata: { api_version: 'v1' as const, provenance: 'deterministic_local' as const, ...metadata },
})

const stale409 = (message = 'Different import.') =>
  json({ detail: { code: 'data_unavailable', message } }, { status: 409 })

const deferred = () => {
  let release!: () => void
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { promise, release }
}

const askBox = () => screen.getByRole('textbox', { name: 'Ask a question about your health data' })
const readOnlyBar = () => screen.getByRole('region', { name: 'Read-only conversation' })
const readOnlyBarButtons = () =>
  within(readOnlyBar())
    .getAllByRole('button')
    .map((button) => button.textContent?.trim())

function mockHistory({
  settings,
  conversations,
  turns,
  extra = [],
}: {
  settings?: () => Response | Promise<Response>
  conversations: ReturnType<typeof convItem>[]
  turns: Record<string, unknown[]> | ((id: string) => Response | Promise<Response>)
  extra?: Parameters<typeof server.use>
}) {
  server.use(
    ...(settings ? [http.get('/api/settings', settings)] : []),
    http.get('/api/conversations', () => json(conversations)),
    http.get('/api/conversations/:id/turns', ({ params }) => {
      const id = String(params['id'])
      return typeof turns === 'function' ? turns(id) : json(turns[id] ?? [])
    }),
    ...extra,
  )
}

const OLD_ENVELOPE = workoutEnv('Old import run was 10 km.', {
  dataset_version_id: 'ds_old',
  coverage_start: '2025-01-01',
  coverage_end: '2025-12-31',
  turn_id: 'tr_old_1',
  followup_suggestions: ['Only runs' as const],
})

const NEW_COVERAGE = { coverage_start: '2026-01-01', coverage_end: '2026-08-31' }

describe('earlier-import read-only conversations', () => {
  it('shows Earlier import · Read-only without current coverage, hides write controls, retains reading/history actions, and supports explicit Edit question in new chat', async () => {
    let statusCalls = 0
    const posted: Record<string, unknown>[] = []
    let renamedTitle = ''
    mockHistory({
      settings: () =>
        settingsJson(
          { id: 'ds_new', ...NEW_COVERAGE, counts: { workouts: 5 } },
          { workouts: 'available' },
        ),
      conversations: [convItem('cv_old', '2025 runs', 'ds_old')],
      turns: {
        cv_old: [
          failedTurn('tr_old_err', 'Old failed question', 'Previous error.'),
          completedTurn('tr_old_1', 'Show my last run in 2025', OLD_ENVELOPE),
        ],
      },
      extra: [
        http.get('/api/status', () => {
          statusCalls += 1
          return json({ readiness: 'ready', dataset: { id: 'ds_new', ...NEW_COVERAGE } })
        }),
        http.patch('/api/conversations/cv_old', async ({ request }) => {
          renamedTitle = ((await request.json()) as { title: string }).title
          return json({ ok: true })
        }),
        http.post('/api/conversations', () => json({ id: 'cv_fresh' })),
        http.post('/api/chat', async ({ request }) => {
          posted.push((await request.json()) as Record<string, unknown>)
          return json(
            workoutEnv('Fresh 2026 run.', { dataset_version_id: 'ds_new', turn_id: 'tr_new_1' }),
          )
        }),
      ],
    })

    const user = userEvent.setup()
    render(<ChatView />)
    expect(await screen.findByText('Imported data · 1 Jan 2026 to 31 Aug 2026')).toBeVisible()

    await user.click(await screen.findByRole('button', { name: '2025 runs' }))
    expect(await screen.findByText('Old import run was 10 km.')).toBeVisible()

    // Subtitle replaced with read-only scope; current coverage & raw IDs must not appear in header/bar.
    expect(screen.getByText('Earlier import · Read-only')).toBeVisible()
    expect(screen.queryByText(/Imported data ·/)).not.toBeInTheDocument()
    expect(screen.queryByText(/1 Jan 2026 to 31 Aug 2026/)).not.toBeInTheDocument()
    expect(statusCalls).toBe(0)

    // Write/follow-up/retry/composer controls are absent.
    expect(
      screen.queryByRole('textbox', { name: 'Ask a question about your health data' }),
    ).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Ask$/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Ask about this answer' })).not.toBeInTheDocument()
    expect(screen.queryByRole('group', { name: 'Follow-up suggestions' })).not.toBeInTheDocument()

    // Reading controls (Hide/Show, Copy summary, original provenance) and history rename are retained.
    await user.click(screen.getByText('Calculated locally'))
    expect(screen.getByText('Data coverage 1 Jan 2025 to 31 Dec 2025')).toBeVisible()
    expect(screen.getByText('ds_old')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Copy summary' })).toBeEnabled()
    await user.click(screen.getByRole('button', { name: 'Hide answer details' }))
    expect(screen.queryByText('Old import run was 10 km.')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Show answer details' }))
    expect(screen.getByText('Old import run was 10 km.')).toBeVisible()

    await user.click(screen.getByRole('button', { name: 'Actions for 2025 runs' }))
    await user.click(screen.getByRole('button', { name: 'Rename 2025 runs' }))
    const renameInput = screen.getByRole('textbox', { name: 'New conversation title' })
    await user.clear(renameInput)
    await user.type(renameInput, 'Archive 2025 runs')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(renamedTitle).toBe('Archive 2025 runs'))

    // Explicit reuse opens an editable draft in a new chat without auto-submitting or parent linkage.
    await user.click(screen.getByRole('button', { name: 'Edit question in new chat' }))
    expect(askBox()).toHaveValue('Show my last run in 2025')
    expect(askBox()).toHaveFocus()
    expect(posted).toEqual([])
    expect(screen.getByText('Imported data · 1 Jan 2026 to 31 Aug 2026')).toBeVisible()

    await user.keyboard('{Enter}')
    expect(await screen.findByText('Fresh 2026 run.')).toBeVisible()
    expect(posted).toEqual([{ question: 'Show my last run in 2025', conversation_id: 'cv_fresh' }])
  })

  it('shows No active import · Read-only when dataset is null and offers Settings and Start new chat', async () => {
    const onOpenSettings = vi.fn()
    mockHistory({
      settings: () => settingsJson(null),
      conversations: [convItem('cv_old', 'Saved runs', 'ds_old')],
      turns: { cv_old: [completedTurn('tr_old_1', 'Show my last run', OLD_ENVELOPE)] },
    })

    const user = userEvent.setup()
    render(<ChatView onOpenSettings={onOpenSettings} />)
    await user.click(await screen.findByRole('button', { name: 'Saved runs' }))
    expect(await screen.findByText('No active import · Read-only')).toBeVisible()
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Ask about this answer' })).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Edit question in new chat' }),
    ).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Open Settings to import' }))
    expect(onOpenSettings).toHaveBeenCalledOnce()
    await user.click(screen.getByRole('button', { name: 'Start new chat' }))
    expect(screen.getByRole('heading', { name: 'Import Apple Health data' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Import in Settings' })).toBeVisible()
  })

  it('does not briefly offer writes while settings load, then settles to matching or read-only', async () => {
    const settingsGate = deferred()
    mockHistory({
      settings: async () => {
        await settingsGate.promise
        return settingsJson({ id: 'ds_new', ...NEW_COVERAGE })
      },
      conversations: [convItem('cv_old', 'Earlier chat', 'ds_old')],
      turns: { cv_old: [completedTurn('tr_old_1', 'Show my last run', OLD_ENVELOPE)] },
    })

    const user = userEvent.setup()
    render(<ChatView />)
    await user.click(await screen.findByRole('button', { name: 'Earlier chat' }))
    expect(await screen.findByText('Checking import · Read-only')).toBeVisible()
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Ask about this answer' })).not.toBeInTheDocument()

    settingsGate.release()
    expect(await screen.findByText('Earlier import · Read-only')).toBeVisible()
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
  })

  it('treats explicit null conversation dataset_version_id and empty earlier-import chats as read-only', async () => {
    mockHistory({
      settings: () => settingsJson({ id: 'ds_new' }),
      conversations: [
        convItem('cv_null', 'Null dataset chat', null),
        convItem('cv_empty_old', 'Empty earlier chat', 'ds_old'),
      ],
      turns: {
        cv_null: [completedTurn('tr_null', 'Old question', OLD_ENVELOPE)],
        cv_empty_old: [],
      },
    })

    const user = userEvent.setup()
    render(<ChatView />)
    await user.click(await screen.findByRole('button', { name: 'Null dataset chat' }))
    expect(await screen.findByText('Unverified import · Read-only')).toBeVisible()
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Empty earlier chat' }))
    expect(await screen.findByText('Earlier import · Read-only')).toBeVisible()
    expect(screen.getByText('No saved messages in this conversation.')).toBeVisible()
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
  })

  it('uses a single bounded /api/status fallback only when legacy settings omit dataset.id', async () => {
    let statusCalls = 0
    mockHistory({
      settings: () => settingsJson({ ...NEW_COVERAGE, counts: { workouts: 2 } }),
      conversations: [
        convItem('cv_old', 'Legacy old chat', 'ds_old'),
        convItem('cv_same', 'Legacy same chat', 'ds_new'),
      ],
      turns: {
        cv_old: [completedTurn('tr_old_1', 'Old question', OLD_ENVELOPE)],
        cv_same: [
          completedTurn(
            'tr_same_1',
            'Current question',
            workoutEnv(WORKOUT_ENVELOPE.narrative, {
              dataset_version_id: 'ds_new',
              turn_id: 'tr_same_1',
            }),
          ),
        ],
      },
      extra: [
        http.get('/api/status', () => {
          statusCalls += 1
          return json({ readiness: 'ready', dataset: { id: 'ds_new', ...NEW_COVERAGE } })
        }),
      ],
    })

    const user = userEvent.setup()
    render(<ChatView />)
    expect(await screen.findByText('Imported data · 1 Jan 2026 to 31 Aug 2026')).toBeVisible()
    // Fresh chat does not call /api/status.
    expect(statusCalls).toBe(0)

    await user.click(await screen.findByRole('button', { name: 'Legacy old chat' }))
    expect(await screen.findByText('Earlier import · Read-only')).toBeVisible()
    expect(statusCalls).toBe(1)

    // Second history selection reuses the resolved status without another /api/status call.
    await user.click(screen.getByRole('button', { name: 'Legacy same chat' }))
    expect(await screen.findByRole('button', { name: 'Ask about this answer' })).toBeVisible()
    expect(screen.getByText('Imported data · 1 Jan 2026 to 31 Aug 2026')).toBeVisible()
    expect(statusCalls).toBe(1)
  })
})

describe('mid-submit scope races and draft recovery', () => {
  it('recovers exact untrimmed draft on 409 data_unavailable, revalidates to Earlier import, and submits independently without parent', async () => {
    let activeId = 'ds_alpha'
    const revalidateGate = deferred()
    let settingsCalls = 0
    const posted: Record<string, unknown>[] = []
    mockHistory({
      settings: async () => {
        settingsCalls += 1
        if (settingsCalls === 2) await revalidateGate.promise
        return settingsJson(
          {
            id: activeId,
            coverage_start: activeId === 'ds_beta' ? '2026-02-01' : '2026-01-01',
            coverage_end: '2026-08-31',
            counts: { workouts: 4 },
          },
          { workouts: 'available' },
        )
      },
      conversations: [convItem('cv_live', 'Alpha runs', 'ds_alpha')],
      turns: {
        cv_live: [
          completedTurn(
            'tr_alpha_1',
            'Show my last run',
            workoutEnv('Alpha run.', {
              dataset_version_id: 'ds_alpha',
              turn_id: 'tr_alpha_1',
              followup_suggestions: ['Only runs'],
            }),
          ),
        ],
      },
      extra: [
        http.post('/api/conversations', () => json({ id: 'cv_beta_new' })),
        http.post('/api/chat', async ({ request }) => {
          const body = (await request.json()) as Record<string, unknown>
          posted.push(body)
          if (body['conversation_id'] === 'cv_live') {
            return stale409('RAW_409_INTERNAL_DETAIL should never appear')
          }
          return json(
            workoutEnv('Beta answer ready.', {
              dataset_version_id: 'ds_beta',
              turn_id: 'tr_beta_1',
            }),
          )
        }),
      ],
    })

    const user = userEvent.setup()
    render(<ChatView />)
    await user.click(await screen.findByRole('button', { name: 'Alpha runs' }))
    expect(await screen.findByText('Alpha run.')).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Ask about this answer' }))
    expect(screen.getByRole('group', { name: 'Follow-up suggestions' })).toBeVisible()

    const exactDraft = '  Compare pace\n  by week  '
    fireEvent.change(askBox(), { target: { value: exactDraft } })
    activeId = 'ds_beta'
    await user.click(screen.getByRole('button', { name: /^Ask$/ }))

    // Before revalidation completes, stays honest neutral read-only without fake answer or raw 409 text.
    expect(await screen.findByText('Conversation unavailable · Read-only')).toBeVisible()
    expect(screen.queryByText(/RAW_409_INTERNAL_DETAIL/)).not.toBeInTheDocument()
    expect(screen.queryByText(/Following up on:/)).not.toBeInTheDocument()
    expect(screen.queryByRole('group', { name: 'Follow-up suggestions' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
    expect(screen.queryByText('Compare pace')).not.toBeInTheDocument()

    // Once revalidation independently confirms ds_beta !== ds_alpha, upgrades to Earlier import · Read-only.
    revalidateGate.release()
    expect(await screen.findByText('Earlier import · Read-only')).toBeVisible()
    expect(screen.queryByText(/1 Feb 2026 to 31 Aug 2026/)).not.toBeInTheDocument()

    // Explicit recovery loads exact untrimmed draft without auto-sending or carrying parent_turn_id.
    await user.click(screen.getByRole('button', { name: 'Use draft in new chat' }))
    expect(askBox()).toHaveValue(exactDraft)
    expect(askBox()).toHaveFocus()
    expect(posted).toHaveLength(1)

    await user.click(screen.getByRole('button', { name: /^Ask$/ }))
    expect(await screen.findByText('Beta answer ready.')).toBeVisible()
    expect(posted[1]).toEqual({ question: exactDraft.trim(), conversation_id: 'cv_beta_new' })
  })

  it('keeps neutral Conversation unavailable · Read-only copy when 409 data_unavailable occurs without a dataset mismatch', async () => {
    mockHistory({
      conversations: [convItem('cv_deleted', 'Deleted elsewhere', 'ds_fixture')],
      turns: { cv_deleted: [completedTurn('tr_1', 'Show my last run', WORKOUT_ENVELOPE)] },
      extra: [http.post('/api/chat', () => stale409('Conversation missing'))],
    })

    const user = userEvent.setup()
    render(<ChatView />)
    await user.click(await screen.findByRole('button', { name: 'Deleted elsewhere' }))
    await screen.findByText(WORKOUT_ENVELOPE.narrative)

    await user.type(screen.getByRole('textbox'), 'Follow up question{Enter}')
    expect(await screen.findByText('Conversation unavailable · Read-only')).toBeVisible()
    expect(screen.queryByText('Earlier import · Read-only')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Use draft in new chat' })).toBeVisible()
  })

  it.each([
    [
      'plain busy 409',
      () => json({ detail: 'Database is busy.' }, { status: 409 }),
      'Database is busy.',
    ],
    [
      '503 data_unavailable',
      () =>
        json(
          {
            detail: {
              code: 'data_unavailable',
              message: 'Local health data is temporarily unavailable.',
            },
          },
          { status: 503 },
        ),
      'Local health data is temporarily unavailable.',
    ],
  ])(
    'keeps %s as a normal retryable error rather than read-only stale state',
    async (_, response, expected) => {
      mockHistory({
        conversations: [convItem('cv_same', 'Current chat', 'ds_fixture')],
        turns: { cv_same: [completedTurn('tr_1', 'Show my last run', WORKOUT_ENVELOPE)] },
        extra: [http.post('/api/chat', response)],
      })

      const user = userEvent.setup()
      render(<ChatView />)
      await user.click(await screen.findByRole('button', { name: 'Current chat' }))
      await screen.findByText(WORKOUT_ENVELOPE.narrative)
      await user.type(screen.getByRole('textbox'), 'Try again later{Enter}')
      expect(await screen.findByText(expected)).toBeVisible()
      expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled()
      expect(screen.getByRole('textbox')).toBeEnabled()
      expect(screen.queryByText(/Read-only/)).not.toBeInTheDocument()
    },
  )

  it('handles mid-submit no active import (explicit null IDs) cleanly while preserving persisted and omitted-metadata fallbacks', async () => {
    let hasDataset = true
    mockHistory({
      settings: () => settingsJson(hasDataset ? { id: 'ds_fixture' } : null),
      conversations: [convItem('cv_same', 'Active chat', 'ds_fixture')],
      turns: { cv_same: [completedTurn('tr_1', 'Show my last run', WORKOUT_ENVELOPE)] },
    })

    const user = userEvent.setup()
    render(<ChatView />)
    await user.click(await screen.findByRole('button', { name: 'Active chat' }))
    await screen.findByText(WORKOUT_ENVELOPE.narrative)

    // 1. Persisted no_matching_data with dataset/turn IDs renders normally.
    server.use(
      http.post('/api/chat', () =>
        json(
          fallbackEnv('Show sleep', 'No matching sleep measurements in this period.', {
            dataset_version_id: 'ds_fixture',
            turn_id: 'tr_2',
          }),
        ),
      ),
    )
    await user.type(screen.getByRole('textbox'), 'Show sleep{Enter}')
    expect(await screen.findByText('No matching sleep measurements in this period.')).toBeVisible()
    expect(screen.getByRole('textbox')).toBeEnabled()

    // 2. Omitted metadata IDs (not explicit null) still render as normal fallback.
    server.use(
      http.post('/api/chat', () =>
        json(fallbackEnv('Show hrv', 'No matching HRV measurements.', {})),
      ),
    )
    await user.type(screen.getByRole('textbox'), 'Show hrv{Enter}')
    expect(await screen.findByText('No matching HRV measurements.')).toBeVisible()
    expect(screen.getByRole('textbox')).toBeEnabled()

    // 3. Explicit dataset_version_id: null AND turn_id: null triggers no-active-import recovery.
    hasDataset = false
    server.use(
      http.post('/api/chat', () =>
        json(
          fallbackEnv(
            'Show steps',
            'Import your Apple Health export in Settings, then ask about your measurements.',
            { dataset_version_id: null, turn_id: null },
          ),
        ),
      ),
    )
    const exactDraft = '  Show steps\n  this month  '
    fireEvent.change(screen.getByRole('textbox'), { target: { value: exactDraft } })
    await user.click(screen.getByRole('button', { name: /^Ask$/ }))
    expect(await screen.findByText('No active import · Read-only')).toBeVisible()
    expect(screen.getByText('Your unsent draft is still available.')).toBeVisible()
    expect(
      screen.queryByText(/Import your Apple Health export in Settings/),
    ).not.toBeInTheDocument()
    expect(
      within(readOnlyBar()).getByRole('button', { name: 'Use draft in new chat' }),
    ).toBeVisible()
    expect(
      within(readOnlyBar()).getByRole('link', { name: 'Open Settings to import' }),
    ).toBeVisible()
    expect(
      within(readOnlyBar()).queryByRole('button', { name: 'Start new chat' }),
    ).not.toBeInTheDocument()

    let strayWrites = 0
    server.use(
      http.post('/api/conversations', () => {
        strayWrites += 1
        return json({ id: 'cv_stray' })
      }),
      http.post('/api/chat', () => {
        strayWrites += 1
        return json(WORKOUT_ENVELOPE)
      }),
    )
    await user.click(screen.getByRole('button', { name: 'Use draft in new chat' }))
    const recoveredInput = screen.getByRole('textbox')
    expect(recoveredInput).toHaveValue(exactDraft)
    expect(recoveredInput).toBeEnabled()
    expect(recoveredInput).toHaveFocus()
    expect(screen.getByRole('button', { name: /^Ask$/ })).toBeDisabled()
    expect(screen.getByText('Import Apple Health data in Settings to ask questions.')).toBeVisible()
    expect(screen.getByRole('link', { name: 'Open Settings to import' })).toBeVisible()
    fireEvent.keyDown(recoveredInput, { key: 'Enter' })
    expect(strayWrites).toBe(0)
  })

  it('protects a different typed composer draft when Retry hits 409 data_unavailable and hides competing historical reuse actions', async () => {
    let activeId = 'ds_alpha'
    mockHistory({
      settings: () => settingsJson({ id: activeId }),
      conversations: [convItem('cv_retry', 'Retry chat', 'ds_alpha')],
      turns: {
        cv_retry: [
          completedTurn(
            'tr_done',
            'Historical question to reuse',
            workoutEnv(WORKOUT_ENVELOPE.narrative, {
              dataset_version_id: 'ds_alpha',
              turn_id: 'tr_done',
            }),
          ),
          failedTurn('tr_fail', 'Old failed turn question', 'Previous failure.'),
        ],
      },
      extra: [http.post('/api/chat', () => stale409())],
    })

    const user = userEvent.setup()
    render(<ChatView />)
    await user.click(await screen.findByRole('button', { name: 'Retry chat' }))
    await screen.findByText('Previous failure.')

    const typedDraft = '  My separate unsent draft\n  line 2  '
    fireEvent.change(screen.getByRole('textbox'), { target: { value: typedDraft } })
    activeId = 'ds_beta'
    await user.click(screen.getByRole('button', { name: 'Retry' }))

    expect(await screen.findByText('Earlier import · Read-only')).toBeVisible()
    // While a draft is held, hide competing historical reuse and redundant inline Start new chat.
    await user.click(screen.getByRole('button', { name: 'Show answer details' }))
    expect(
      screen.queryByRole('button', { name: 'Edit question in new chat' }),
    ).not.toBeInTheDocument()
    expect(within(readOnlyBar()).getByText('Your unsent draft is still available.')).toBeVisible()
    expect(readOnlyBarButtons()).toEqual(['Use draft in new chat'])

    // Global sidebar New conversation opens a blank chat while preserving explicit restore/discard.
    await user.click(screen.getByRole('button', { name: 'New conversation' }))
    const input = screen.getByRole('textbox')
    expect(input).toHaveValue('')
    expect(screen.getByRole('button', { name: 'Restore draft' })).toBeEnabled()

    await user.type(input, 'Different text')
    expect(screen.getByRole('button', { name: 'Restore draft' })).toBeDisabled()

    await user.clear(input)
    expect(screen.getByRole('button', { name: 'Restore draft' })).toBeEnabled()
    await user.click(screen.getByRole('button', { name: 'Restore draft' }))
    expect(screen.getByRole('textbox')).toHaveValue(typedDraft)
    expect(screen.getByRole('textbox')).toHaveFocus()
  })

  it.each(['from_blank_composer', 'from_current_chat_with_parent'] as const)(
    'preserves exact multiline draft (%s) across earlier-import switches without saved-question overwrite and submits independently',
    async (entryPath) => {
      const exactDraft = '  Show my\n  last run  '
      const posted: Record<string, unknown>[] = []
      mockHistory({
        settings: () =>
          settingsJson(
            { id: 'ds_new', ...NEW_COVERAGE, counts: { workouts: 5 } },
            { workouts: 'available' },
          ),
        conversations: [
          convItem('cv_cur', 'Current runs', 'ds_new'),
          convItem('cv_old_1', 'Earlier runs A', 'ds_old'),
          convItem('cv_old_2', 'Earlier runs B', 'ds_old'),
        ],
        turns: (id) =>
          id === 'cv_cur'
            ? json([
                completedTurn(
                  'tr_cur_1',
                  'Current saved question',
                  workoutEnv('Current answer.', {
                    dataset_version_id: 'ds_new',
                    turn_id: 'tr_cur_1',
                  }),
                ),
              ])
            : json([
                completedTurn(
                  `tr_${id}`,
                  `Old saved question for ${id}`,
                  workoutEnv(`Old answer for ${id}.`, {
                    dataset_version_id: 'ds_old',
                    turn_id: `tr_${id}`,
                  }),
                ),
              ]),
        extra: [
          http.post('/api/conversations', () => json({ id: 'cv_brand_new' })),
          http.post('/api/chat', async ({ request }) => {
            posted.push((await request.json()) as Record<string, unknown>)
            return json(
              workoutEnv('Fresh submitted answer.', {
                dataset_version_id: 'ds_new',
                turn_id: 'tr_brand_new_1',
              }),
            )
          }),
        ],
      })

      const user = userEvent.setup()
      render(<ChatView />)
      await screen.findByRole('button', { name: 'Earlier runs A' })

      if (entryPath === 'from_current_chat_with_parent') {
        await user.click(screen.getByRole('button', { name: 'Current runs' }))
        expect(await screen.findByText('Current answer.')).toBeVisible()
        await user.click(screen.getByRole('button', { name: 'Ask about this answer' }))
        expect(screen.getByText(/Following up on: Current saved question/)).toBeVisible()
      }

      fireEvent.change(askBox(), { target: { value: exactDraft } })

      // Open earlier chat A -> exact draft held, one primary CTA, no Edit question / Start new chat clutter.
      await user.click(screen.getByRole('button', { name: 'Earlier runs A' }))
      expect(await screen.findByText('Old answer for cv_old_1.')).toBeVisible()
      expect(screen.getByText('Earlier import · Read-only')).toBeVisible()
      expect(
        screen.queryByRole('button', { name: 'Edit question in new chat' }),
      ).not.toBeInTheDocument()
      expect(within(readOnlyBar()).getByText('Your unsent draft is still available.')).toBeVisible()
      expect(readOnlyBarButtons()).toEqual(['Use draft in new chat'])

      // Viewing another earlier chat and a same-import chat never silently replaces the held draft.
      await user.click(screen.getByRole('button', { name: 'Earlier runs B' }))
      expect(await screen.findByText('Old answer for cv_old_2.')).toBeVisible()
      expect(screen.getByRole('button', { name: 'Use draft in new chat' })).toBeVisible()

      await user.click(screen.getByRole('button', { name: 'Current runs' }))
      expect(await screen.findByText('Current answer.')).toBeVisible()
      expect(screen.getByRole('textbox')).toHaveValue('')
      expect(screen.getByRole('button', { name: 'Restore draft' })).toBeEnabled()

      await user.click(screen.getByRole('button', { name: 'Earlier runs A' }))
      expect(await screen.findByText('Old answer for cv_old_1.')).toBeVisible()
      expect(posted).toEqual([])

      // Explicit recovery places exact draft in focused fresh composer without auto-send or parent.
      await user.click(screen.getByRole('button', { name: 'Use draft in new chat' }))
      expect(askBox()).toHaveValue(exactDraft)
      expect(askBox()).toHaveFocus()
      expect(screen.queryByText(/Following up on:/)).not.toBeInTheDocument()
      expect(posted).toEqual([])

      await user.click(screen.getByRole('button', { name: /^Ask$/ }))
      expect(await screen.findByText('Fresh submitted answer.')).toBeVisible()
      expect(posted).toEqual([{ question: exactDraft.trim(), conversation_id: 'cv_brand_new' }])
    },
  )

  it('preserves exact draft across rapid history selections and delayed capability checks', async () => {
    const settingsGate = deferred()
    const slowTurnsGate = deferred()
    const exactDraft = '  Weekly pace\n  breakdown  '
    mockHistory({
      settings: async () => {
        await settingsGate.promise
        return settingsJson({ id: 'ds_new' })
      },
      conversations: [
        convItem('cv_slow', 'Slow older chat', 'ds_old'),
        convItem('cv_fast', 'Fast older chat', 'ds_old'),
      ],
      turns: async (id) => {
        if (id === 'cv_slow') {
          await slowTurnsGate.promise
          return json([
            completedTurn(
              'tr_slow',
              'Slow saved question',
              workoutEnv('Slow answer.', { dataset_version_id: 'ds_old' }),
            ),
          ])
        }
        return json([
          completedTurn(
            'tr_fast',
            'Fast saved question',
            workoutEnv('Fast answer.', { dataset_version_id: 'ds_old' }),
          ),
        ])
      },
    })

    const user = userEvent.setup()
    render(<ChatView />)
    await screen.findByRole('button', { name: 'Slow older chat' })
    fireEvent.change(screen.getByRole('textbox'), { target: { value: exactDraft } })

    // Rapidly click slow then fast before /api/settings finishes.
    await user.click(screen.getByRole('button', { name: 'Slow older chat' }))
    await user.click(screen.getByRole('button', { name: 'Fast older chat' }))

    expect(await screen.findByText('Fast answer.')).toBeVisible()
    expect(screen.getByText('Checking import · Read-only')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Use draft in new chat' })).toBeVisible()

    // Late slow turns and delayed settings settle cleanly without dropping the draft.
    slowTurnsGate.release()
    settingsGate.release()
    expect(await screen.findByText('Earlier import · Read-only')).toBeVisible()
    expect(screen.queryByText('Slow answer.')).not.toBeInTheDocument()
    expect(screen.getByText('Fast answer.')).toBeVisible()

    await user.click(screen.getByRole('button', { name: 'Use draft in new chat' }))
    expect(screen.getByRole('textbox')).toHaveValue(exactDraft)
    expect(screen.getByRole('textbox')).toHaveFocus()
  })

  it('keeps mobile/narrow read-only controls wrapping and global New conversation reachable without losing held draft', async () => {
    const exactDraft = '  Mobile draft\n  line 2  '
    mockHistory({
      settings: () => settingsJson({ id: 'ds_new' }),
      conversations: [convItem('cv_old', 'Earlier mobile chat', 'ds_old')],
      turns: {
        cv_old: [
          completedTurn(
            'tr_old_1',
            'Old question',
            workoutEnv('Old mobile answer.', { dataset_version_id: 'ds_old' }),
          ),
        ],
      },
    })

    const user = userEvent.setup()
    render(<ChatView />)
    const toggle = screen.getByRole('button', { name: 'History' })
    await user.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    await screen.findByRole('button', { name: 'Earlier mobile chat' })

    fireEvent.change(screen.getByRole('textbox'), { target: { value: exactDraft } })
    await user.click(screen.getByRole('button', { name: 'Earlier mobile chat' }))
    expect(await screen.findByText('Old mobile answer.')).toBeVisible()
    expect(toggle).toHaveAttribute('aria-expanded', 'false')

    expect(readOnlyBar()).toHaveClass('flex-wrap', 'min-w-0')
    expect(
      within(readOnlyBar()).getByRole('button', { name: 'Use draft in new chat' }),
    ).toHaveClass('min-h-11', 'max-w-full', 'whitespace-normal', 'leading-snug')
    expect(
      within(readOnlyBar()).queryByRole('button', { name: 'Start new chat' }),
    ).not.toBeInTheDocument()

    // Global New conversation opens a blank chat while preserving Restore/Discard draft actions.
    await user.click(screen.getByRole('button', { name: 'New conversation' }))
    expect(screen.getByRole('textbox')).toHaveValue('')
    expect(screen.getByRole('button', { name: 'Restore draft' })).toBeEnabled()

    await user.click(screen.getByRole('button', { name: 'Discard draft' }))
    expect(screen.queryByRole('button', { name: 'Restore draft' })).not.toBeInTheDocument()
  })

  it('protects both drafts when held and composer slots are occupied, resolves cleanly, and allows same-row and delayed-fetch guards', async () => {
    const firstDraft = '  First unsent\n  question  '
    const secondDraft = '  Second unsent\n  question  '
    const turnsRequests: string[] = []
    const posted: unknown[] = []
    const delayedOther = deferred()
    let delayOther = false
    const memory = { current: { draft: '' } as ChatMemory }

    mockHistory({
      settings: () =>
        settingsJson(
          { id: 'ds_new', ...NEW_COVERAGE, counts: { workouts: 5 } },
          { workouts: 'available' },
        ),
      conversations: [
        convItem('cv_cur', 'Current runs', 'ds_new'),
        convItem('cv_other', 'Other runs', 'ds_new'),
      ],
      turns: async (id) => {
        turnsRequests.push(id)
        if (id === 'cv_other' && delayOther) await delayedOther.promise
        return json([
          completedTurn(
            `tr_${id}`,
            `Saved question for ${id}`,
            workoutEnv(`Answer for ${id}.`, {
              dataset_version_id: 'ds_new',
              turn_id: `tr_${id}`,
            }),
          ),
        ])
      },
      extra: [
        http.post('/api/chat', async ({ request }) => {
          posted.push(await request.json())
          return json(workoutEnv('Fresh reply.', { dataset_version_id: 'ds_new' }))
        }),
      ],
    })

    const user = userEvent.setup()
    render(<ChatView memory={memory} />)
    await user.click(await screen.findByRole('button', { name: 'Current runs' }))
    expect(await screen.findByText('Answer for cv_cur.')).toBeVisible()

    // Holding a draft from an editable chat with a parent keeps composer empty and disables starters.
    await user.click(screen.getByRole('button', { name: 'Ask about this answer' }))
    fireEvent.change(askBox(), { target: { value: firstDraft } })
    await user.click(screen.getByRole('button', { name: 'New conversation' }))
    expect(askBox()).toHaveValue('')
    expect(screen.queryByText(/Following up on:/)).not.toBeInTheDocument()
    expect(screen.getByText('Your unsent draft is still available.')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Show my last workout' })).toBeDisabled()

    // Switch with empty composer to cv_cur (allowed), then type a second draft so both slots are occupied.
    await user.click(screen.getByRole('button', { name: 'Current runs' }))
    expect(await screen.findByText('Answer for cv_cur.')).toBeVisible()
    fireEvent.change(askBox(), { target: { value: secondDraft } })
    expect(screen.getByRole('button', { name: 'Restore draft' })).toBeDisabled()

    // Explicit New conversation is blocked without losing either draft or echoing raw text.
    await user.click(screen.getByRole('button', { name: 'New conversation' }))
    const newAlert = screen.getByRole('alert')
    expect(newAlert).toHaveTextContent(
      'Didn’t start a new conversation. Choose Discard draft or clear the question box.',
    )
    expect(newAlert.textContent).not.toContain('First unsent')
    expect(newAlert.textContent).not.toContain('Second unsent')
    expect(newAlert.closest('[role="status"]')).toBeNull()
    expect(document.activeElement).toContainElement(newAlert)
    expect(document.activeElement).toContainElement(
      screen.getByRole('button', { name: 'Discard draft' }),
    )
    expect(askBox()).toHaveValue(secondDraft)
    expect(screen.getByText('Answer for cv_cur.')).toBeVisible()

    // Switching to another History row is blocked with zero new network call and collapses mobile History.
    const toggle = screen.getByRole('button', { name: 'History' })
    await user.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    const callsBeforeBlocked = turnsRequests.length
    await user.click(screen.getByRole('button', { name: 'Other runs' }))
    expect(turnsRequests).toHaveLength(callsBeforeBlocked)
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    const switchAlert = screen.getByRole('alert')
    expect(switchAlert).toHaveTextContent(
      'Didn’t switch conversations. Choose Discard draft or clear the question box.',
    )
    expect(switchAlert.closest('[role="status"]')).toBeNull()
    expect(document.activeElement).toContainElement(switchAlert)
    expect(askBox()).toHaveValue(secondDraft)

    // Same-row reselect is never blocked and keeps both drafts intact.
    await user.click(screen.getByRole('button', { name: 'Current runs' }))
    await waitFor(() => expect(turnsRequests).toHaveLength(callsBeforeBlocked + 1))
    expect(askBox()).toHaveValue(secondDraft)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    // Discarding the held draft focuses the composer, unblocks switching, and keeps the second draft.
    await user.click(screen.getByRole('button', { name: 'Discard draft' }))
    expect(screen.queryByRole('button', { name: 'Restore draft' })).not.toBeInTheDocument()
    expect(askBox()).toHaveValue(secondDraft)
    expect(askBox()).toHaveFocus()

    // Protect during a delayed fetch if the held slot becomes occupied before the response lands.
    delayOther = true
    await user.click(screen.getByRole('button', { name: 'Other runs' }))
    await waitFor(() => expect(turnsRequests.at(-1)).toBe('cv_other'))
    memory.current.heldDraft = firstDraft
    delayedOther.release()
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Didn’t switch conversations. Choose Discard draft or clear the question box.',
    )
    expect(askBox()).toHaveValue(secondDraft)
    expect(screen.queryByText('Answer for cv_other.')).not.toBeInTheDocument()

    // Discard again and switch cleanly, then restore exact untrimmed second draft in a fresh chat.
    delayOther = false
    await user.click(screen.getByRole('button', { name: 'Discard draft' }))
    await user.click(screen.getByRole('button', { name: 'Other runs' }))
    expect(await screen.findByText('Answer for cv_other.')).toBeVisible()
    expect(askBox()).toHaveValue('')
    await user.click(screen.getByRole('button', { name: 'Restore draft' }))
    expect(askBox()).toHaveValue(secondDraft)
    expect(askBox()).toHaveFocus()
    expect(screen.queryByText(/Following up on:/)).not.toBeInTheDocument()
    expect(posted).toEqual([])
    expect([localStorage.length, sessionStorage.length]).toEqual([0, 0])
  })

  it('never stores whitespace-only, same-row, failed, malformed, superseded, or IME-cancelled loads in the held slot', async () => {
    const slowGate = deferred()
    const imeGate = deferred()
    let slowSettled = false
    let imeSettled = false
    mockHistory({
      settings: () =>
        settingsJson(
          { id: 'ds_new', ...NEW_COVERAGE, counts: { workouts: 5 } },
          { workouts: 'available' },
        ),
      conversations: [
        convItem('cv_cur', 'Current runs', 'ds_new'),
        convItem('cv_fail', 'Failing chat', 'ds_new'),
        convItem('cv_bad', 'Malformed chat', 'ds_new'),
        convItem('cv_slow', 'Slow chat', 'ds_new'),
        convItem('cv_fast', 'Fast chat', 'ds_new'),
        convItem('cv_ime', 'IME chat', 'ds_new'),
      ],
      turns: async (id) => {
        if (id === 'cv_fail') return json({ detail: 'Server error' }, { status: 500 })
        if (id === 'cv_bad') return json([{ unexpected: true }])
        if (id === 'cv_slow') {
          await slowGate.promise
          slowSettled = true
        }
        if (id === 'cv_ime') {
          await imeGate.promise
          imeSettled = true
        }
        return json([
          completedTurn(
            `tr_${id}`,
            `Question for ${id}`,
            workoutEnv(`Answer for ${id}.`, { dataset_version_id: 'ds_new', turn_id: `tr_${id}` }),
          ),
        ])
      },
    })

    const user = userEvent.setup()
    render(<ChatView />)
    const starter = await screen.findByRole('button', { name: 'Show my last workout' })

    // Whitespace-only draft is never held on New or History switch.
    fireEvent.change(askBox(), { target: { value: '   \n\t  ' } })
    await user.click(screen.getByRole('button', { name: 'New conversation' }))
    expect(askBox()).toHaveValue('')
    expect(screen.queryByRole('button', { name: 'Restore draft' })).not.toBeInTheDocument()
    expect(starter).toBeEnabled()

    fireEvent.change(askBox(), { target: { value: '   ' } })
    await user.click(screen.getByRole('button', { name: 'Current runs' }))
    expect(await screen.findByText('Answer for cv_cur.')).toBeVisible()
    expect(askBox()).toHaveValue('')
    expect(screen.queryByRole('button', { name: 'Restore draft' })).not.toBeInTheDocument()

    // Same-row reselect, failed load, and malformed load keep draft in composer without holding.
    const exactDraft = '  Keep in composer  '
    fireEvent.change(askBox(), { target: { value: exactDraft } })
    await user.click(screen.getByRole('button', { name: 'Current runs' }))
    expect(askBox()).toHaveValue(exactDraft)
    expect(screen.queryByRole('button', { name: 'Restore draft' })).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Failing chat' }))
    expect(await screen.findByRole('alert')).toBeVisible()
    expect(askBox()).toHaveValue(exactDraft)
    expect(screen.queryByRole('button', { name: 'Restore draft' })).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Malformed chat' }))
    expect(await screen.findByText('Could not load that conversation.')).toBeVisible()
    expect(askBox()).toHaveValue(exactDraft)
    expect(screen.queryByRole('button', { name: 'Restore draft' })).not.toBeInTheDocument()

    // Starting IME composition cancels a pending history load without storing anything new.
    await user.click(screen.getByRole('button', { name: 'IME chat' }))
    fireEvent.compositionStart(askBox())
    imeGate.release()
    await waitFor(() => expect(imeSettled).toBe(true))
    await act(async () => {})
    expect(screen.queryByText('Answer for cv_ime.')).not.toBeInTheDocument()
    expect(askBox()).toHaveValue(exactDraft)
    expect(screen.queryByRole('button', { name: 'Restore draft' })).not.toBeInTheDocument()
    fireEvent.compositionEnd(askBox())

    // Superseded slow load never overwrites the fast switch or held draft.
    await user.click(screen.getByRole('button', { name: 'Slow chat' }))
    await user.click(screen.getByRole('button', { name: 'Fast chat' }))
    expect(await screen.findByText('Answer for cv_fast.')).toBeVisible()
    expect(askBox()).toHaveValue('')
    slowGate.release()
    await waitFor(() => expect(slowSettled).toBe(true))
    await act(async () => {})
    expect(screen.queryByText('Answer for cv_slow.')).not.toBeInTheDocument()
    expect(screen.getByText('Answer for cv_fast.')).toBeVisible()

    // Active IME composition disables Restore draft without trapping after blur.
    fireEvent.compositionStart(askBox())
    expect(screen.getByRole('button', { name: 'Restore draft' })).toBeDisabled()
    fireEvent.blur(askBox())
    expect(screen.getByRole('button', { name: 'Restore draft' })).toBeEnabled()

    // Restoring recovers exact text; New + Discard focuses composer and re-enables starters.
    await user.click(screen.getByRole('button', { name: 'Restore draft' }))
    expect(askBox()).toHaveValue(exactDraft)
    await user.click(screen.getByRole('button', { name: 'New conversation' }))
    expect(screen.getByRole('button', { name: 'Show my last workout' })).toBeDisabled()
    await user.click(screen.getByRole('button', { name: 'Discard draft' }))
    expect(askBox()).toHaveFocus()
    expect(screen.getByRole('button', { name: 'Show my last workout' })).toBeEnabled()
  })

  it('preserves a pre-existing held draft alongside typed B or newer retry C on 409 data_unavailable in fresh and read-only chats', async () => {
    const heldBlocked = 'Your earlier draft is available once the question box is empty.'
    const freshScopeLoss =
      'The answer could not be completed because the active import or conversation is unavailable. Your question was kept.'
    const heldA = '  Earlier held A\n  details  '
    const freshB = '  Fresh typed B\n  line 2  '
    const chatB = '  Transcript B\n  line 2  '
    const newerC = '  Newer retry C\n  line 2  '
    let activeId = 'ds_alpha'
    let settingsCalls = 0
    const turnsRequests: string[] = []
    const createBodies: unknown[] = []
    const chatBodies: unknown[] = []

    mockHistory({
      settings: () => {
        settingsCalls += 1
        return settingsJson(
          { id: activeId, ...NEW_COVERAGE, counts: { workouts: 5 } },
          { workouts: 'available' },
        )
      },
      conversations: [
        convItem('cv_alpha', 'Alpha chat', 'ds_alpha'),
        convItem('cv_beta', 'Beta chat', 'ds_beta'),
        convItem('cv_gamma', 'Gamma chat', 'ds_gamma'),
        convItem('cv_other', 'Other chat', 'ds_beta'),
      ],
      turns: (id) => {
        turnsRequests.push(id)
        if (id === 'cv_gamma') {
          return json([
            completedTurn(
              'tr_gamma_1',
              'Completed gamma question',
              workoutEnv('Gamma history answer.', {
                dataset_version_id: 'ds_gamma',
                turn_id: 'tr_gamma_1',
              }),
            ),
            failedTurn('tr_gamma_err', 'Old failed question', 'Previous failure.'),
          ])
        }
        return json([
          completedTurn(
            `tr_${id}`,
            `Question for ${id}`,
            workoutEnv(`Answer for ${id}.`, {
              dataset_version_id: id === 'cv_alpha' ? 'ds_alpha' : 'ds_beta',
              turn_id: `tr_${id}`,
            }),
          ),
        ])
      },
      extra: [
        http.post('/api/conversations', async ({ request }) => {
          createBodies.push(await request.json())
          return json({ id: `cv_new_${createBodies.length}` })
        }),
        http.post('/api/chat', async ({ request }) => {
          chatBodies.push(await request.json())
          return stale409('RAW_409_DETAIL')
        }),
      ],
    })

    const user = userEvent.setup()
    render(<ChatView />)
    await screen.findByRole('button', { name: 'Alpha chat' })

    // 1. Fresh composer: hold A via New, submit B, hit 409 -> A stays held, B stays in composer.
    fireEvent.change(askBox(), { target: { value: heldA } })
    await user.click(screen.getByRole('button', { name: 'New conversation' }))
    expect(askBox()).toHaveValue('')
    fireEvent.change(askBox(), { target: { value: freshB } })
    const settingsBeforeFresh = settingsCalls
    activeId = 'ds_beta'
    await user.click(screen.getByRole('button', { name: /^Ask$/ }))
    await waitFor(() => expect(askBox()).toHaveValue(freshB))
    await waitFor(() => expect(settingsCalls).toBeGreaterThan(settingsBeforeFresh))
    expect(await screen.findByText('Imported data · 1 Jan 2026 to 31 Aug 2026')).toBeVisible()
    const scopeStatus = screen.getByText(freshScopeLoss)
    expect(scopeStatus).toBeVisible()
    expect(scopeStatus).toHaveAttribute('role', 'status')
    expect(scopeStatus.closest('[role="alert"]')).toBeNull()
    expect(screen.getByRole('button', { name: 'Dismiss' })).toHaveClass(
      'min-h-11',
      'max-w-full',
      'whitespace-normal',
    )
    expect(screen.queryByText(/No active import is loaded/)).not.toBeInTheDocument()
    expect(screen.getByText(heldBlocked)).toBeVisible()
    expect(screen.getByRole('button', { name: 'Restore draft' })).toBeDisabled()
    expect(screen.queryByText(/RAW_409_DETAIL/)).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'New conversation' }))
    const freshConflictAlert = screen.getByRole('alert')
    expect(freshConflictAlert.closest('[role="status"]')).toBeNull()
    expect(
      scopeStatus.compareDocumentPosition(freshConflictAlert) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
    expect(askBox()).toHaveValue(freshB)

    // Clear B to verify A survived untouched, then re-hold A by opening editable cv_beta.
    await user.clear(askBox())
    expect(screen.queryByText(freshScopeLoss)).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Restore draft' }))
    expect(askBox()).toHaveValue(heldA)
    await user.click(screen.getByRole('button', { name: 'Beta chat' }))
    expect(await screen.findByText('Answer for cv_beta.')).toBeVisible()
    expect(askBox()).toHaveValue('')

    // 2. Existing transcript: submit B, hit 409 -> read-only keeps A held and B parked safely.
    fireEvent.change(askBox(), { target: { value: chatB } })
    activeId = 'ds_gamma'
    await user.click(screen.getByRole('button', { name: /^Ask$/ }))
    expect(await screen.findByText('Earlier import · Read-only')).toBeVisible()
    expect(readOnlyBarButtons()).toEqual(['Start new chat', 'Discard draft'])
    expect(within(readOnlyBar()).getByRole('button', { name: 'Start new chat' })).toHaveClass(
      'min-h-11',
      'max-w-full',
      'whitespace-normal',
      'leading-snug',
    )
    expect(within(readOnlyBar()).getByRole('button', { name: 'Discard draft' })).toHaveClass(
      'min-h-11',
      'max-w-full',
      'whitespace-normal',
      'leading-snug',
    )
    expect(
      within(readOnlyBar()).queryByRole('button', { name: 'Use draft in new chat' }),
    ).not.toBeInTheDocument()

    // Blocked History switch from read-only dual state sends 0 /turns fetches and closes mobile panel.
    const toggle = screen.getByRole('button', { name: 'History' })
    await user.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    const turnsBeforeBlock = turnsRequests.length
    await user.click(screen.getByRole('button', { name: 'Other chat' }))
    expect(turnsRequests).toHaveLength(turnsBeforeBlock)
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    const roAlert = within(readOnlyBar()).getByRole('alert')
    expect(roAlert).toHaveTextContent(
      'To switch conversations, choose Discard draft (clears only the earlier one) or Start new chat to review both.',
    )
    expect(roAlert.closest('[role="status"]')).toBeNull()
    expect(readOnlyBar()).toHaveFocus()

    // Start new chat preserves BOTH B (in focused composer) and A (in heldDraftNotice) without auto-send.
    const postsBeforeNew = [createBodies.length, chatBodies.length]
    await user.click(within(readOnlyBar()).getByRole('button', { name: 'Start new chat' }))
    expect(askBox()).toHaveValue(chatB)
    expect(askBox()).toHaveFocus()
    expect(screen.getByText(heldBlocked)).toBeVisible()
    expect([createBodies.length, chatBodies.length]).toEqual(postsBeforeNew)

    // 3. Ordinary retry with newer typed C while A is held: Discard in read-only clears only A and promotes C.
    await user.clear(askBox())
    await user.click(screen.getByRole('button', { name: 'Gamma chat' }))
    expect(await screen.findByText('Previous failure.')).toBeVisible()
    fireEvent.change(askBox(), { target: { value: newerC } })
    activeId = 'ds_delta'
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Earlier import · Read-only')).toBeVisible()
    await user.click(within(readOnlyBar()).getByRole('button', { name: 'Discard draft' }))
    expect(readOnlyBarButtons()).toEqual(['Use draft in new chat'])
    expect(
      within(readOnlyBar()).getByRole('button', { name: 'Use draft in new chat' }),
    ).toHaveFocus()
    await user.click(within(readOnlyBar()).getByRole('button', { name: 'Use draft in new chat' }))
    expect(askBox()).toHaveValue(newerC)
    expect(askBox()).toHaveFocus()
    expect(screen.queryByRole('button', { name: 'Restore draft' })).not.toBeInTheDocument()
    expect([localStorage.length, sessionStorage.length]).toEqual([0, 0])
  })

  it('keeps dual-slot fresh 409 feedback across Discard draft and clears it on Dismiss or editing the kept question', async () => {
    const freshScopeLoss =
      'The answer could not be completed because the active import or conversation is unavailable. Your question was kept.'
    const heldA = 'Earlier held A'
    const freshB = 'Fresh bounced B'
    let activeId = 'ds_alpha'
    const createBodies: unknown[] = []
    const chatBodies: unknown[] = []

    mockHistory({
      settings: () =>
        settingsJson(
          { id: activeId, ...NEW_COVERAGE, counts: { workouts: 5 } },
          { workouts: 'available' },
        ),
      conversations: [],
      turns: {},
      extra: [
        http.post('/api/conversations', async ({ request }) => {
          createBodies.push(await request.json())
          return json({ id: `cv_bounce_${createBodies.length}` })
        }),
        http.post('/api/chat', async ({ request }) => {
          chatBodies.push(await request.json())
          return stale409('RAW_409_BOUNCE')
        }),
      ],
    })

    const user = userEvent.setup()
    render(<ChatView />)
    await screen.findByText('Imported data · 1 Jan 2026 to 31 Aug 2026')

    fireEvent.change(askBox(), { target: { value: heldA } })
    await user.click(screen.getByRole('button', { name: 'New conversation' }))
    fireEvent.change(askBox(), { target: { value: freshB } })
    activeId = 'ds_beta'
    await user.click(screen.getByRole('button', { name: /^Ask$/ }))
    expect(await screen.findByText(freshScopeLoss)).toBeVisible()
    expect(screen.queryByText(/RAW_409_BOUNCE/)).not.toBeInTheDocument()
    expect(screen.queryByText(/No active import is loaded/)).not.toBeInTheDocument()
    expect(askBox()).toHaveValue(freshB)
    const postsAfterBounce = [createBodies.length, chatBodies.length]

    // Dismiss via keyboard clears only the 409 notice, returns focus to the question box
    // without scrolling or submitting, and keeps both A and B intact with zero POSTs.
    const originalScrollIntoView = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      'scrollIntoView',
    )
    const scrollIntoViewSpy = vi.fn()
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      writable: true,
      value: scrollIntoViewSpy,
    })
    const scrollBySpy = vi.spyOn(window, 'scrollBy').mockImplementation(() => {})
    const scrollToSpy = vi.spyOn(window, 'scrollTo').mockImplementation(() => {})
    try {
      const dismissButton = screen.getByRole('button', { name: 'Dismiss' })
      dismissButton.focus()
      await user.keyboard('{Enter}')
      expect(screen.queryByText(freshScopeLoss)).not.toBeInTheDocument()
      const boxAfterDismiss = askBox()
      expect(boxAfterDismiss).toHaveValue(freshB)
      expect(boxAfterDismiss).toHaveFocus()
      expect(boxAfterDismiss).toBeInstanceOf(HTMLTextAreaElement)
      if (boxAfterDismiss instanceof HTMLTextAreaElement) {
        expect(boxAfterDismiss.selectionStart).toBe(freshB.length)
        expect(boxAfterDismiss.selectionEnd).toBe(freshB.length)
      }
      expect(scrollIntoViewSpy).not.toHaveBeenCalled()
      expect(scrollBySpy).not.toHaveBeenCalled()
      expect(scrollToSpy).not.toHaveBeenCalled()
      expect(screen.getByRole('button', { name: 'Restore draft' })).toBeDisabled()
      expect([createBodies.length, chatBodies.length]).toEqual(postsAfterBounce)
    } finally {
      scrollBySpy.mockRestore()
      scrollToSpy.mockRestore()
      if (originalScrollIntoView) {
        Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', originalScrollIntoView)
      } else {
        Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
      }
    }

    // On a second bounce, discarding A keeps B focused and preserves the 409 explanation until edited.
    await user.click(screen.getByRole('button', { name: /^Ask$/ }))
    expect(await screen.findByText(freshScopeLoss)).toBeVisible()
    const postsAfterSecondBounce = [createBodies.length, chatBodies.length]
    await user.click(screen.getByRole('button', { name: 'Discard draft' }))
    expect(screen.queryByRole('button', { name: 'Restore draft' })).not.toBeInTheDocument()
    expect(askBox()).toHaveValue(freshB)
    expect(askBox()).toHaveFocus()
    expect(screen.getByText(freshScopeLoss)).toBeVisible()

    fireEvent.change(askBox(), { target: { value: 'Edited bounced question' } })
    expect(screen.queryByText(freshScopeLoss)).not.toBeInTheDocument()
    expect([createBodies.length, chatBodies.length]).toEqual(postsAfterSecondBounce)
    expect([localStorage.length, sessionStorage.length]).toEqual([0, 0])
  })

  it('preserves a pre-existing held draft and typed B on 200 no_active_import with honest disabled Ask guidance', async () => {
    const heldBlocked = 'Your earlier draft is available once the question box is empty.'
    const heldA = '  Held before import loss  '
    const typedB = '  Typed B before import loss  '
    let hasDataset = true
    const createBodies: unknown[] = []
    const chatBodies: unknown[] = []
    const noImportReply = () =>
      json(
        fallbackEnv(
          typedB.trim(),
          'Import your Apple Health export in Settings, then ask about your measurements.',
          { dataset_version_id: null, turn_id: null },
        ),
      )

    mockHistory({
      settings: () =>
        settingsJson(
          hasDataset ? { id: 'ds_alpha', ...NEW_COVERAGE, counts: { workouts: 3 } } : null,
          { workouts: 'available' },
        ),
      conversations: [convItem('cv_alpha', 'Alpha chat', 'ds_alpha')],
      turns: {
        cv_alpha: [
          completedTurn(
            'tr_1',
            'Saved question',
            workoutEnv('Saved answer.', { dataset_version_id: 'ds_alpha', turn_id: 'tr_1' }),
          ),
        ],
      },
      extra: [
        http.post('/api/conversations', async ({ request }) => {
          createBodies.push(await request.json())
          return json({ id: `cv_new_${createBodies.length}` })
        }),
        http.post('/api/chat', async ({ request }) => {
          chatBodies.push(await request.json())
          return noImportReply()
        }),
      ],
    })

    const user = userEvent.setup()
    const { unmount } = render(<ChatView />)
    await screen.findByRole('button', { name: 'Alpha chat' })

    // 1. Fresh composer + held A + 200 no_active_import -> keeps A held, B in box, Ask disabled.
    fireEvent.change(askBox(), { target: { value: heldA } })
    await user.click(screen.getByRole('button', { name: 'New conversation' }))
    fireEvent.change(askBox(), { target: { value: typedB } })
    hasDataset = false
    await user.click(screen.getByRole('button', { name: /^Ask$/ }))

    expect(
      await screen.findByText('Import Apple Health data in Settings to ask questions.'),
    ).toBeVisible()
    expect(askBox()).toHaveValue(typedB)
    expect(screen.getByRole('button', { name: /^Ask$/ })).toBeDisabled()
    expect(screen.getByText(heldBlocked)).toBeVisible()
    expect(screen.getByRole('link', { name: 'Open Settings to import' })).toBeVisible()
    expect(
      screen.queryByText(/Import your Apple Health export in Settings/),
    ).not.toBeInTheDocument()
    const postsAfterFresh = [createBodies.length, chatBodies.length]
    fireEvent.keyDown(askBox(), { key: 'Enter' })
    expect([createBodies.length, chatBodies.length]).toEqual(postsAfterFresh)

    // 2. Read-only transcript + held A + 200 no_active_import -> Start new chat keeps both with Ask disabled.
    unmount()
    hasDataset = true
    render(<ChatView />)
    await screen.findByRole('button', { name: 'Alpha chat' })
    fireEvent.change(askBox(), { target: { value: heldA } })
    await user.click(screen.getByRole('button', { name: 'Alpha chat' }))
    expect(await screen.findByText('Saved answer.')).toBeVisible()
    fireEvent.change(askBox(), { target: { value: typedB } })
    hasDataset = false
    await user.click(screen.getByRole('button', { name: /^Ask$/ }))

    expect(await screen.findByText('No active import · Read-only')).toBeVisible()
    expect(
      within(readOnlyBar()).getByRole('link', { name: 'Open Settings to import' }),
    ).toBeVisible()
    expect(readOnlyBarButtons()).toEqual(['Start new chat', 'Discard draft'])
    const postsAfterRo = [createBodies.length, chatBodies.length]
    await user.click(within(readOnlyBar()).getByRole('button', { name: 'Start new chat' }))
    expect(askBox()).toHaveValue(typedB)
    expect(screen.getByRole('button', { name: /^Ask$/ })).toBeDisabled()
    expect(screen.getByText(heldBlocked)).toBeVisible()
    fireEvent.keyDown(askBox(), { key: 'Enter' })
    expect([createBodies.length, chatBodies.length]).toEqual(postsAfterRo)
    expect([localStorage.length, sessionStorage.length]).toEqual([0, 0])
  })

  it('binds keyboard-activated starters to the displayed import and preserves existing empty chat scope', async () => {
    const createBodies: unknown[] = []
    const chatBodies: unknown[] = []
    const sameCoverage = {
      coverage_start: '2026-06-01',
      coverage_end: '2026-06-10',
      counts: { workouts: 3 },
    }
    const metricStates = { steps: 'available', workouts: 'available' }
    const activeId = 'ds_alpha'
    mockHistory({
      settings: () => settingsJson({ id: activeId, ...sameCoverage }, metricStates),
      conversations: [convItem('cv_empty_alpha', 'Empty alpha chat', 'ds_alpha')],
      turns: { cv_empty_alpha: [] },
      extra: [
        http.post('/api/conversations', async ({ request }) => {
          createBodies.push(await request.json())
          return json({ id: `cv_guard_${createBodies.length}` })
        }),
        http.post('/api/chat', async ({ request }) => {
          chatBodies.push(await request.json())
          return json(
            workoutEnv('Steps trend ready.', {
              dataset_version_id: activeId,
              turn_id: `tr_${chatBodies.length}`,
            }),
          )
        }),
      ],
    })

    const user = userEvent.setup()
    render(<ChatView />)
    const question = 'Show my daily steps this month'
    const starter = await screen.findByRole('button', { name: question })
    expect(screen.getByText('Imported data · 1 Jun 2026 to 10 Jun 2026')).toBeVisible()

    // Keyboard Enter activates the starter with the displayed import guard only on creation.
    starter.focus()
    await user.keyboard('{Enter}')
    expect(await screen.findByText('Steps trend ready.')).toBeVisible()
    expect(createBodies).toEqual([{ title: question, expected_dataset_version_id: 'ds_alpha' }])
    expect(chatBodies).toEqual([{ question, conversation_id: 'cv_guard_1' }])
    expect(chatBodies[0]).not.toHaveProperty('expected_dataset_version_id')

    // Typed composer asks on a new chat remain unguarded.
    await user.click(screen.getByRole('button', { name: 'New conversation' }))
    await user.type(askBox(), 'Show my workouts{Enter}')
    await waitFor(() => expect(chatBodies).toHaveLength(2))
    expect(createBodies[1]).toEqual({ title: 'Show my workouts' })
    expect(createBodies[1]).not.toHaveProperty('expected_dataset_version_id')

    // An editable empty saved chat keeps its existing server scope and omits conversation creation.
    await user.click(screen.getByRole('button', { name: 'Empty alpha chat' }))
    const emptyChatStarter = await screen.findByRole('button', { name: 'Show my last workout' })
    await user.click(emptyChatStarter)
    await waitFor(() => expect(chatBodies).toHaveLength(3))
    expect(createBodies).toHaveLength(2)
    expect(chatBodies[2]).toEqual({
      question: 'Show my last workout',
      conversation_id: 'cv_empty_alpha',
    })
  })

  it('holds starter question on 409 data_unavailable, blocks starter replacement, and re-pins restored draft to new import B', async () => {
    const createBodies: unknown[] = []
    const chatBodies: unknown[] = []
    const sameCoverage = {
      coverage_start: '2026-06-01',
      coverage_end: '2026-06-10',
      counts: { workouts: 3 },
    }
    const metricStates = { steps: 'available', workouts: 'available' }
    let activeId = 'ds_alpha'
    mockHistory({
      settings: () => settingsJson({ id: activeId, ...sameCoverage }, metricStates),
      conversations: [],
      turns: {},
      extra: [
        http.post('/api/conversations', async ({ request }) => {
          const body: unknown = await request.json()
          createBodies.push(body)
          const expected =
            typeof body === 'object' && body !== null && 'expected_dataset_version_id' in body
              ? body.expected_dataset_version_id
              : undefined
          if (expected !== activeId) {
            return stale409('The active import changed.')
          }
          return json({ id: 'cv_beta' })
        }),
        http.post('/api/chat', async ({ request }) => {
          chatBodies.push(await request.json())
          return json(
            workoutEnv('Beta steps ready.', {
              dataset_version_id: activeId,
              turn_id: 'tr_beta_1',
            }),
          )
        }),
      ],
    })

    const user = userEvent.setup()
    render(<ChatView />)
    const question = 'Show my daily steps this month'
    const starter = await screen.findByRole('button', { name: question })
    expect(screen.getByText('Imported data · 1 Jun 2026 to 10 Jun 2026')).toBeVisible()

    // Import switches to ds_beta with identical dates before keyboard activation.
    activeId = 'ds_beta'
    starter.focus()
    await user.keyboard('{Enter}')

    expect(await screen.findByText('Your unsent draft is still available.')).toBeVisible()
    expect(createBodies).toEqual([{ title: question, expected_dataset_version_id: 'ds_alpha' }])
    expect(chatBodies).toEqual([])
    expect(askBox()).toHaveValue('')

    // Refresh settles on import B with the same coverage dates; Restore becomes enabled.
    const restore = screen.getByRole('button', { name: 'Restore draft' })
    await waitFor(() => expect(restore).toBeEnabled())
    expect(screen.getByText('Imported data · 1 Jun 2026 to 10 Jun 2026')).toBeVisible()

    // Other starters are disabled while the held draft awaits review and cannot replace it.
    const otherStarter = screen.getByRole('button', { name: 'Show my last workout' })
    expect(otherStarter).toBeDisabled()
    await user.click(otherStarter)
    expect(createBodies).toHaveLength(1)
    expect(chatBodies).toEqual([])
    expect(askBox()).toHaveValue('')

    // Explicit Restore places the exact question in the composer without silent submission.
    await user.click(restore)
    expect(askBox()).toHaveValue(question)
    expect(askBox()).toHaveFocus()
    expect(createBodies).toHaveLength(1)
    expect(chatBodies).toEqual([])

    // Manual submission after review is guarded by import B, never stale import A.
    await user.click(screen.getByRole('button', { name: /^Ask$/ }))
    expect(await screen.findByText('Beta steps ready.')).toBeVisible()
    expect(createBodies).toEqual([
      { title: question, expected_dataset_version_id: 'ds_alpha' },
      { title: question, expected_dataset_version_id: 'ds_beta' },
    ])
    expect(chatBodies).toEqual([{ question, conversation_id: 'cv_beta' }])
    expect(chatBodies[0]).not.toHaveProperty('expected_dataset_version_id')
  })

  it('disables historical workout links even on colliding workout_id and fingerprint while keeping current-import links interactive', async () => {
    const collidingId = 42
    const collidingFingerprint = '0123456789abcdef'
    const onPreview = vi.fn()
    let workoutRequests = 0
    const recentRows = Array.from({ length: 6 }, (_, idx) => ({
      workout_id: collidingId + idx,
      workout_fingerprint: collidingFingerprint,
      activity_type: idx === 0 ? 'Running' : 'Cycling',
      date: `2026-06-0${9 - idx}T07:00:00+08:00`,
      duration_minutes: 45,
      distance_meters: 8500,
      avg_heart_rate: 150,
      energy_burned_kj: 2200,
    }))

    mockHistory({
      settings: () => settingsJson({ id: 'ds_new' }),
      conversations: [
        convItem('cv_old_workouts', 'Earlier workouts', 'ds_old'),
        convItem('cv_unknown_workouts', 'Unverified workouts', null),
        convItem('cv_cur_workouts', 'Current workouts', 'ds_new'),
      ],
      turns: (id) => {
        const ds = id === 'cv_cur_workouts' ? 'ds_new' : 'ds_old'
        const meta = { ...WORKOUT_ENVELOPE.metadata, dataset_version_id: ds }
        return json([
          completedTurn(
            `tr_${id}_card`,
            'Show my last run',
            workoutEnv(
              `Single workout summary (${id}).`,
              { dataset_version_id: ds },
              { workout_id: collidingId, workout_fingerprint: collidingFingerprint },
            ),
          ),
          completedTurn(`tr_${id}_ranked`, 'Top runs', {
            template_id: 'ranked_list',
            data: {
              title: 'Longest runs',
              rows: [
                {
                  rank: 1,
                  label: 'Morning Run — 2026-06-05',
                  value: 8.5,
                  unit: 'km',
                  workout_id: collidingId,
                  workout_fingerprint: collidingFingerprint,
                },
              ],
            },
            narrative: `Ranked summary (${id}).`,
            metadata: meta,
          }),
          completedTurn(`tr_${id}_list`, 'Show my recent workouts', {
            template_id: 'recent_workouts',
            data: {
              title: 'Recent workouts',
              limit: 10,
              has_more: false,
              start_date: null,
              end_date: null,
              workouts: recentRows,
            },
            narrative: `Recent list (${id}).`,
            metadata: meta,
          }),
        ])
      },
      extra: [
        http.get('/api/dashboard/workouts/:id', () => {
          workoutRequests += 1
          return json({ id: collidingId, gps_route: [[1, 2]] })
        }),
      ],
    })

    const user = userEvent.setup()
    render(
      <OpenWorkoutPreview.Provider value={onPreview}>
        <ChatView />
      </OpenWorkoutPreview.Provider>,
    )

    // 1. Earlier import: single card, ranked list, and recent workouts (including expanded overflow) have ZERO links.
    await user.click(await screen.findByRole('button', { name: 'Earlier workouts' }))
    expect(await screen.findByText('Recent list (cv_old_workouts).')).toBeVisible()
    expect(screen.getByText('Earlier import · Read-only')).toBeVisible()

    for (const showBtn of screen.getAllByRole('button', { name: 'Show answer details' })) {
      await user.click(showBtn)
    }
    await user.click(screen.getByRole('button', { name: 'Show all 6' }))

    // Saved facts stay readable.
    expect(screen.getByText('Single workout summary (cv_old_workouts).')).toBeVisible()
    expect(screen.getByText('Morning Run on 5 Jun 2026')).toBeVisible()
    expect(screen.getAllByText('Running').length).toBeGreaterThanOrEqual(2)
    expect(screen.getAllByText('45 min').length).toBeGreaterThanOrEqual(1)
    expect(screen.getAllByText('8.5 km').length).toBeGreaterThanOrEqual(1)

    // Zero active workout detail affordances (pointer or keyboard).
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
    expect(document.querySelector('a[href*="workout"]')).toBeNull()
    expect(screen.queryByText(/Open workout details/i)).not.toBeInTheDocument()

    await user.click(screen.getByText('Morning Run on 5 Jun 2026'))
    fireEvent.keyDown(screen.getByText('Morning Run on 5 Jun 2026'), { key: 'Enter' })
    expect(onPreview).not.toHaveBeenCalled()
    expect(workoutRequests).toBe(0)

    // 2. Unverified (null dataset_version_id) import also disables all workout links.
    await user.click(screen.getByRole('button', { name: 'Unverified workouts' }))
    expect(await screen.findByText('Recent list (cv_unknown_workouts).')).toBeVisible()
    expect(screen.getByText('Unverified import · Read-only')).toBeVisible()
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
    expect(document.querySelector('a[href*="workout"]')).toBeNull()

    // 3. Current import keeps guarded links interactive for the exact same ID + fingerprint.
    await user.click(screen.getByRole('button', { name: 'Current workouts' }))
    expect(await screen.findByText('Recent list (cv_cur_workouts).')).toBeVisible()
    for (const showBtn of screen.getAllByRole('button', { name: 'Show answer details' })) {
      await user.click(showBtn)
    }
    const expectedHref = `?tab=workouts&workout=${collidingId}&workout_fp=${collidingFingerprint}&workout_ds=ds_new`
    const cardLink = screen.getByRole('link', { name: 'Open workout details' })
    expect(cardLink).toHaveAttribute('href', expectedHref)
    expect(
      screen.getByRole('link', { name: 'Morning Run on 5 Jun 2026, rank 1. Open workout details' }),
    ).toHaveAttribute('href', expectedHref)
    await user.click(cardLink)
    expect(onPreview).toHaveBeenCalledExactlyOnceWith({
      workoutId: collidingId,
      fingerprint: collidingFingerprint,
      dataset: 'ds_new',
    })
  })

  it('clarifies earlier draft vs question box before refusal, preserves live-region order and keyboard reach, and never echoes raw text', async () => {
    const earlierA = 'Private earlier blood pressure note A'
    const boxB = 'Private newer sleep note B'
    const posted: unknown[] = []
    mockHistory({
      settings: () =>
        settingsJson(
          { id: 'ds_new', ...NEW_COVERAGE, counts: { workouts: 5 } },
          { workouts: 'available' },
        ),
      conversations: [],
      turns: {},
      extra: [
        http.post('/api/chat', async ({ request }) => {
          posted.push(await request.json())
          return json(workoutEnv('Unexpected.'))
        }),
      ],
    })

    const user = userEvent.setup()
    render(<ChatView />)
    const starter = await screen.findByRole('button', { name: 'Show my last workout' })

    // Hold earlier A via New conversation; empty Chat keeps disabled starters before notice and box.
    fireEvent.change(askBox(), { target: { value: earlierA } })
    await user.click(screen.getByRole('button', { name: 'New conversation' }))
    const composerAfterHold = askBox()
    expect(starter).toBeDisabled()
    expect(screen.getByText('Earlier draft')).toBeVisible()
    expect(screen.getByText('Your unsent draft is still available.')).toBeVisible()
    const restoreBtn = screen.getByRole('button', { name: 'Restore draft' })
    const discardBtn = screen.getByRole('button', { name: 'Discard draft' })
    expect(restoreBtn).toBeEnabled()
    expect(discardBtn).toBeEnabled()
    expect(restoreBtn).not.toHaveAttribute('aria-describedby')
    expect(discardBtn).not.toHaveAttribute('aria-describedby')
    expect(
      starter.compareDocumentPosition(restoreBtn) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
    expect(
      discardBtn.compareDocumentPosition(composerAfterHold) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()

    // Typing B makes the earlier-draft-only scope of Discard draft explicit before any refusal.
    fireEvent.change(composerAfterHold, { target: { value: boxB } })
    expect(askBox()).toBe(composerAfterHold)
    expect(restoreBtn).toBeDisabled()
    expect(discardBtn).toBeEnabled()

    const status = screen.getByText(
      'Your earlier draft is available once the question box is empty.',
    )
    expect(status).toBeVisible()
    expect(status).toHaveAttribute('role', 'status')
    expect(restoreBtn).toHaveAccessibleDescription(
      'Your earlier draft is available once the question box is empty.',
    )
    const scopeId = discardBtn.getAttribute('aria-describedby')
    expect(scopeId).toBeTruthy()
    const scopeNote = scopeId ? document.getElementById(scopeId) : null
    expect(scopeNote).not.toBeNull()
    expect(scopeNote).toBeVisible()
    expect(scopeNote).toHaveTextContent(
      'Discard draft clears only the earlier draft. The question box stays untouched.',
    )
    expect(discardBtn).toHaveAccessibleDescription(
      'Discard draft clears only the earlier draft. The question box stays untouched.',
    )
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    // Keyboard refusal keeps status followed by its direct sibling alert and keyboard reach to Discard.
    const newChatBtn = screen.getByRole('button', { name: 'New conversation' })
    newChatBtn.focus()
    await user.keyboard('{Enter}')
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent(
      'Didn’t start a new conversation. Choose Discard draft or clear the question box.',
    )
    expect(status.parentElement).toBe(alert.parentElement)
    expect(status.nextElementSibling).toBe(alert)
    expect(alert.closest('[role="status"]')).toBeNull()
    expect(status.closest('[role="alert"]')).toBeNull()

    const noticeRoot = document.activeElement
    expect(noticeRoot).not.toBeNull()
    expect(noticeRoot).toContainElement(status)
    expect(noticeRoot).toContainElement(alert)
    expect(noticeRoot).toContainElement(discardBtn)
    expect(noticeRoot?.textContent ?? '').not.toContain(earlierA)
    expect(noticeRoot?.textContent ?? '').not.toContain(boxB)
    for (const el of [restoreBtn, discardBtn, status, alert]) {
      expect(el.getAttribute('aria-label') ?? '').not.toContain(earlierA)
      expect(el.getAttribute('aria-label') ?? '').not.toContain(boxB)
    }

    // Tabbing from the focused refusal notice lands directly on active Discard draft; Enter clears only A.
    await user.tab()
    expect(discardBtn).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(screen.queryByRole('button', { name: 'Restore draft' })).not.toBeInTheDocument()
    expect(askBox()).toBe(composerAfterHold)
    expect(askBox()).toHaveValue(boxB)
    expect(askBox()).toHaveFocus()
    expect(posted).toEqual([])
    expect([localStorage.length, sessionStorage.length]).toEqual([0, 0])
  })

  it('reveals refused conflict cards within visualViewport bounds without redundant scroll or autofocus into the box', async () => {
    const rect = (top: number, height: number, width = 358): DOMRect => ({
      x: 16,
      y: top,
      top,
      left: 16,
      right: 16 + width,
      bottom: top + height,
      width,
      height,
      toJSON: () => ({}),
    })
    const originalWidth = Object.getOwnPropertyDescriptor(window, 'innerWidth')
    const originalHeight = Object.getOwnPropertyDescriptor(window, 'innerHeight')
    const originalViewport = Object.getOwnPropertyDescriptor(window, 'visualViewport')
    const originalScrollBy = Object.getOwnPropertyDescriptor(window, 'scrollBy')
    const originalScrollIntoView = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      'scrollIntoView',
    )
    const viewport = Object.assign(new EventTarget(), { width: 390, height: 420, offsetTop: 340 })
    let cardTop = 180
    let cardHeight = 120
    let formTop = 310
    let formHeight = 100
    const scrollBy = vi.fn((_x: number, y = 0) => {
      cardTop -= y
      formTop -= y
    })
    const scrollIntoView = vi.fn()
    const posted: unknown[] = []
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 })
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 })
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: viewport })
    Object.defineProperty(window, 'scrollBy', { configurable: true, value: scrollBy })
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      writable: true,
      value: scrollIntoView,
    })

    try {
      mockHistory({
        settings: () => settingsJson({ id: 'ds_new', ...NEW_COVERAGE, counts: { workouts: 3 } }),
        conversations: [],
        turns: {},
        extra: [
          http.post('/api/chat', async ({ request }) => {
            posted.push(await request.json())
            return json(workoutEnv('Unexpected.'))
          }),
        ],
      })

      const memory: { current: ChatMemory } = {
        current: { draft: 'Second draft B', heldDraft: 'First draft A' },
      }
      render(<ChatView memory={memory} />)
      await screen.findByText('Local only')

      const input = askBox() as HTMLTextAreaElement
      const form = input.form
      const card = screen
        .getByRole('button', { name: 'Discard draft' })
        .closest<HTMLElement>('.tti-held-draft-notice')
      expect(form).not.toBeNull()
      expect(card).not.toBeNull()
      if (!form || !card) throw new Error('Expected conflict card and form')

      vi.spyOn(card, 'getBoundingClientRect').mockImplementation(() => rect(cardTop, cardHeight))
      vi.spyOn(form, 'getBoundingClientRect').mockImplementation(() => rect(formTop, formHeight))
      const triggerConflict = () =>
        fireEvent.click(screen.getByRole('button', { name: 'New conversation' }))

      // 1. Panned visualViewport with zero tabbar inset brings card + box down into [340, 760].
      triggerConflict()
      expect(card).toHaveFocus()
      expect(input).not.toHaveFocus()
      expect(scrollIntoView).not.toHaveBeenCalled()
      expect(scrollBy).toHaveBeenCalledExactlyOnceWith(0, -168)
      expect([cardTop, formTop]).toEqual([348, 478])

      // 2. Repeated refusal when already visible performs zero redundant scroll.
      scrollBy.mockClear()
      triggerConflict()
      expect(card).toHaveFocus()
      expect(scrollBy).not.toHaveBeenCalled()
      expect(scrollIntoView).not.toHaveBeenCalled()

      // 3. Fixed mobile tabbar reveals card + adjacent box together when both fit; in-flow skips.
      viewport.height = 844
      viewport.offsetTop = 0
      document.documentElement.style.setProperty('--tti-tabbar-footprint', '61px')
      cardTop = 540
      cardHeight = 140
      formTop = 690
      formHeight = 120
      scrollBy.mockClear()
      triggerConflict()
      expect(scrollBy).toHaveBeenCalledExactlyOnceWith(0, 35)
      expect([cardTop, formTop]).toEqual([505, 655])

      document.documentElement.style.removeProperty('--tti-tabbar-footprint')
      document.documentElement.dataset['ttiNavFlow'] = 'disclosure'
      cardTop = 540
      formTop = 690
      scrollBy.mockClear()
      triggerConflict()
      expect(scrollBy).not.toHaveBeenCalled()

      // 4. When card + box cannot both fit, keep card visible without pushing its top offscreen.
      delete document.documentElement.dataset['ttiNavFlow']
      document.documentElement.style.setProperty('--tti-tabbar-footprint', '61px')
      viewport.height = 319
      viewport.offsetTop = 0
      cardTop = 120
      cardHeight = 180
      formTop = 310
      formHeight = 120
      scrollBy.mockClear()
      triggerConflict()
      expect(scrollBy).toHaveBeenCalledExactlyOnceWith(0, 50)
      expect(cardTop).toBe(70)

      // 5. A card taller than the visible band pins its top at visibleTop with no redundant scroll.
      cardTop = 90
      cardHeight = 300
      formTop = 400
      formHeight = 100
      scrollBy.mockClear()
      triggerConflict()
      expect(scrollBy).toHaveBeenCalledExactlyOnceWith(0, 90)
      expect(cardTop).toBe(0)
      scrollBy.mockClear()
      triggerConflict()
      expect(scrollBy).not.toHaveBeenCalled()

      // 6. Zero-height viewport and zero-height card perform zero scroll.
      viewport.height = 0
      cardTop = 500
      cardHeight = 120
      scrollBy.mockClear()
      triggerConflict()
      expect(scrollBy).not.toHaveBeenCalled()

      viewport.height = 420
      cardHeight = 0
      scrollBy.mockClear()
      triggerConflict()
      expect(scrollBy).not.toHaveBeenCalled()
      expect(scrollIntoView).not.toHaveBeenCalled()
      expect(input).toHaveValue('Second draft B')
      expect(input).not.toHaveFocus()
      expect(posted).toEqual([])
    } finally {
      document.documentElement.style.removeProperty('--tti-tabbar-footprint')
      delete document.documentElement.dataset['ttiNavFlow']
      if (originalWidth) Object.defineProperty(window, 'innerWidth', originalWidth)
      if (originalHeight) Object.defineProperty(window, 'innerHeight', originalHeight)
      if (originalViewport) Object.defineProperty(window, 'visualViewport', originalViewport)
      else Reflect.deleteProperty(window, 'visualViewport')
      if (originalScrollBy) Object.defineProperty(window, 'scrollBy', originalScrollBy)
      else Reflect.deleteProperty(window, 'scrollBy')
      if (originalScrollIntoView) {
        Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', originalScrollIntoView)
      } else {
        Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
      }
    }
  })

  it('describes read-only dual Discard draft scope honestly without implying an editable box and links disabled single Use draft in new chat to guard status', async () => {
    const earlierMaybe = 'Private earlier maybe-sent A'
    const newerDraft = 'Private newer draft B'
    const earlierUnsent = 'Private earlier guarded draft C'
    const assertUniqueIds = () => {
      const ids = Array.from(document.querySelectorAll('[id]'), (el) => el.id)
      expect(new Set(ids).size).toBe(ids.length)
    }

    let settingsCalls = 0
    const secondSettingsGate = deferred()
    let activeId = 'ds_alpha'
    mockHistory({
      settings: async () => {
        settingsCalls += 1
        if (settingsCalls === 2) await secondSettingsGate.promise
        return settingsJson({ id: activeId, ...NEW_COVERAGE, counts: { workouts: 3 } })
      },
      conversations: [convItem('cv_alpha', 'Alpha chat', 'ds_alpha')],
      turns: {
        cv_alpha: [
          completedTurn(
            'tr_alpha_1',
            'Saved question',
            workoutEnv('Saved answer.', { dataset_version_id: 'ds_alpha', turn_id: 'tr_alpha_1' }),
          ),
        ],
      },
      extra: [http.post('/api/chat', () => stale409('RAW_409'))],
    })

    const user = userEvent.setup()
    const { unmount } = render(
      <ChatView
        memory={{
          current: {
            draft: '',
            heldDraft: earlierMaybe,
            heldDraftGuarded: true,
            heldDraftMaybeSent: true,
          },
        }}
      />,
    )
    await user.click(await screen.findByRole('button', { name: 'Alpha chat' }))
    expect(await screen.findByText('Saved answer.')).toBeVisible()
    fireEvent.change(askBox(), { target: { value: newerDraft } })
    activeId = 'ds_beta'
    await user.click(screen.getByRole('button', { name: /^Ask$/ }))

    const bar = await screen.findByRole('region', { name: 'Read-only conversation' })
    const expectedScope =
      'Discard draft clears only the earlier question (which may already be saved in History). Your newer draft stays kept.'
    expect(within(bar).getByText('Checking the active import…')).toHaveAttribute('role', 'status')
    const discardBtn = within(bar).getByRole('button', { name: 'Discard draft' })
    expect(discardBtn).toHaveAccessibleDescription(expectedScope)
    const scopeId = discardBtn.getAttribute('aria-describedby')
    expect(scopeId).toBeTruthy()
    expect(scopeId ? document.getElementById(scopeId) : null).toBeVisible()
    expect(bar.textContent ?? '').not.toMatch(/question box/i)
    expect(bar.textContent ?? '').not.toContain(earlierMaybe)
    expect(bar.textContent ?? '').not.toContain(newerDraft)
    assertUniqueIds()

    secondSettingsGate.release()
    expect(await screen.findByText('Earlier import · Read-only')).toBeVisible()
    expect(
      within(bar).getByText(
        'Your earlier question is still available. It may already be saved in History. Your newer draft is also kept. Choose Start new chat to review both.',
      ),
    ).toBeVisible()
    expect(discardBtn).toHaveAccessibleDescription(expectedScope)
    await user.click(discardBtn)
    const promotedUseDraft = within(bar).getByRole('button', { name: 'Use draft in new chat' })
    expect(promotedUseDraft).toBeEnabled()
    expect(promotedUseDraft).not.toHaveAttribute('aria-describedby')
    expect(within(bar).getByText('Your unsent draft is still available.')).toBeVisible()
    unmount()

    // Single guarded Use draft in new chat links to checking, error, and no-import status.
    const initialGate = deferred()
    let mode: 'checking' | 'error' | 'none' = 'checking'
    mockHistory({
      settings: async () => {
        if (mode === 'checking') {
          await initialGate.promise
          return json({ detail: 'Unavailable' }, { status: 500 })
        }
        if (mode === 'error') return json({ detail: 'Unavailable' }, { status: 500 })
        return settingsJson(null)
      },
      conversations: [convItem('cv_old', 'Earlier chat', 'ds_old')],
      turns: {
        cv_old: [
          completedTurn(
            'tr_old_1',
            'Old question',
            workoutEnv('Old answer.', { dataset_version_id: 'ds_old', turn_id: 'tr_old_1' }),
          ),
        ],
      },
    })

    render(
      <ChatView
        memory={{ current: { draft: '', heldDraft: earlierUnsent, heldDraftGuarded: true } }}
      />,
    )
    await user.click(await screen.findByRole('button', { name: 'Earlier chat' }))
    const singleBar = await screen.findByRole('region', { name: 'Read-only conversation' })
    const useDraftBtn = within(singleBar).getByRole('button', { name: 'Use draft in new chat' })
    expect(useDraftBtn).toBeDisabled()
    expect(useDraftBtn).toHaveAccessibleDescription('Checking the active import…')
    const waitId = useDraftBtn.getAttribute('aria-describedby')
    expect(waitId ? document.getElementById(waitId) : null).toHaveAttribute('role', 'status')
    assertUniqueIds()

    initialGate.release()
    await waitFor(() =>
      expect(useDraftBtn).toHaveAccessibleDescription('Couldn’t check the active import.'),
    )
    expect(useDraftBtn).toBeDisabled()

    mode = 'none'
    await user.click(within(singleBar).getByRole('button', { name: 'Retry check' }))
    await waitFor(() =>
      expect(useDraftBtn).toHaveAccessibleDescription('No active import is loaded.'),
    )
    expect(useDraftBtn).toBeDisabled()
    expect(singleBar.textContent ?? '').not.toContain(earlierUnsent)
    assertUniqueIds()
  })

  it('explains why Restore draft is disabled during IME composition without live-region chatter, remount, or hiding higher-priority warnings', async () => {
    const heldText = 'Private held IME draft A'
    const composeHint = 'Finish composing in the question box to restore it.'
    let dataset: { id: string } | null = { id: 'ds_new' }
    mockHistory({
      settings: () =>
        settingsJson(dataset ? { ...dataset, ...NEW_COVERAGE, counts: { workouts: 3 } } : null),
      conversations: [],
      turns: {},
    })

    const { unmount } = render(
      <ChatView memory={{ current: { draft: '', heldDraft: heldText } }} />,
    )
    await screen.findByText('Local only')

    const box = askBox() as HTMLTextAreaElement
    const restoreBtn = screen.getByRole('button', { name: 'Restore draft' })
    const discardBtn = screen.getByRole('button', { name: 'Discard draft' })
    const status = screen.getByText('Your unsent draft is still available.')
    box.focus()
    box.setSelectionRange(0, 0)
    expect(restoreBtn).toBeEnabled()
    expect(restoreBtn).not.toHaveAttribute('aria-describedby')

    fireEvent.compositionStart(box)
    expect(askBox()).toBe(box)
    expect(box).toHaveFocus()
    expect([box.selectionStart, box.selectionEnd]).toEqual([0, 0])
    expect(restoreBtn).toBeDisabled()
    expect(discardBtn).toBeEnabled()
    expect(restoreBtn).toHaveTextContent('Restore draft')
    expect(discardBtn).toHaveTextContent('Discard draft')
    expect(restoreBtn).toHaveAccessibleDescription(composeHint)
    const hintId = restoreBtn.getAttribute('aria-describedby')
    const hintNode = hintId ? document.getElementById(hintId) : null
    expect(hintNode).not.toBeNull()
    expect(hintNode).toBeVisible()
    expect(hintNode).not.toHaveAttribute('role')
    expect(hintNode?.closest('[role="status"], [role="alert"], [aria-live]')).toBeNull()
    expect(hintNode?.textContent ?? '').not.toContain(heldText)
    expect(status).toHaveTextContent('Your unsent draft is still available.')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    fireEvent.compositionEnd(box)
    expect(askBox()).toBe(box)
    expect(box).toHaveFocus()
    expect(restoreBtn).toBeEnabled()
    expect(restoreBtn).not.toHaveAttribute('aria-describedby')
    expect(screen.queryByText(composeHint)).not.toBeInTheDocument()
    expect(status).toHaveTextContent('Your unsent draft is still available.')

    fireEvent.compositionStart(box)
    expect(restoreBtn).toBeDisabled()
    fireEvent.blur(box)
    expect(restoreBtn).toBeEnabled()
    expect(screen.queryByText(composeHint)).not.toBeInTheDocument()
    unmount()

    // Preserves maybe-already-saved copy during IME composition.
    const maybeSaved = 'Your last question is still available. It may already be saved in History.'
    const maybeMemory: { current: ChatMemory } = {
      current: { draft: '', heldDraft: heldText, heldDraftMaybeSent: true },
    }
    const maybeMount = render(<ChatView memory={maybeMemory} />)
    await screen.findByText('Local only')
    fireEvent.compositionStart(askBox())
    expect(screen.getByText(maybeSaved)).toHaveAttribute('role', 'status')
    expect(screen.getByRole('button', { name: 'Restore draft' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Restore draft' })).toHaveAccessibleDescription(
      composeHint,
    )
    maybeMount.unmount()

    // Higher-priority guarded wait copy stays linked and is not replaced by the composing hint.
    dataset = null
    const guardedMemory: { current: ChatMemory } = {
      current: { draft: '', heldDraft: heldText, heldDraftGuarded: true },
    }
    render(<ChatView memory={guardedMemory} />)
    expect(await screen.findByText('No active import is loaded.')).toBeVisible()
    fireEvent.compositionStart(askBox())
    const guardedRestore = screen.getByRole('button', { name: 'Restore draft' })
    expect(guardedRestore).toBeDisabled()
    expect(guardedRestore).toHaveAccessibleDescription(/No active import is loaded\./)
    expect(screen.queryByText(composeHint)).not.toBeInTheDocument()
  })

  it('preserves restored maybe-sent uncertainty across no_active_import, dual-slot 409, and cancelled Retry without relabeling newer drafts', async () => {
    const maybeSaved = 'Your last question is still available. It may already be saved in History.'
    const boxMaybeSaved = 'The question in the box may already be saved in History.'
    const dualEarlierUnsentBoxMaybe =
      'Your earlier draft is available once the question box is empty. The question in the box may already be saved in History.'
    const freshScopeLoss =
      'The answer could not be completed because the active import or conversation is unavailable. Your question was kept.'
    const noImportText =
      'Import your Apple Health export in Settings, then ask about your measurements.'
    let activeId: string | null = 'ds_alpha'
    let chatMode: 'no_active_import' | 'stale409' = 'no_active_import'
    let createGate: ReturnType<typeof deferred> | null = null
    const createBodies: Record<string, unknown>[] = []

    mockHistory({
      settings: () =>
        settingsJson(
          activeId ? { id: activeId, ...NEW_COVERAGE, counts: { workouts: 3 } } : null,
          activeId ? { workouts: 'available' } : {},
        ),
      conversations: [],
      turns: {},
      extra: [
        http.post('/api/conversations', async ({ request }) => {
          createBodies.push((await request.json()) as Record<string, unknown>)
          if (createGate) {
            const pending = createGate
            createGate = null
            await pending.promise
          }
          return json({ id: `cv_maybe_${createBodies.length}` })
        }),
        http.post('/api/chat', async ({ request }) => {
          const body = (await request.json()) as Record<string, unknown>
          if (chatMode === 'stale409') return stale409('Different import.')
          return json(
            fallbackEnv(String(body['question'] ?? ''), noImportText, {
              dataset_version_id: null,
              turn_id: null,
            }),
          )
        }),
      ],
    })

    const user = userEvent.setup()

    // 1. Unguarded restored maybe-sent draft on no_active_import stays maybe-sent and unguarded.
    const noImportMount = render(
      <ChatView
        memory={{
          current: {
            draft: '',
            heldDraft: 'Show my weekly steps',
            heldDraftMaybeSent: true,
          },
        }}
      />,
    )
    await screen.findByText('Local only')
    await user.click(screen.getByRole('button', { name: 'Restore draft' }))
    expect(askBox()).toHaveValue('Show my weekly steps')
    expect(screen.getByText(boxMaybeSaved)).toBeVisible()
    activeId = null
    await user.click(screen.getByRole('button', { name: /^Ask$/ }))
    expect(await screen.findByText(maybeSaved)).toBeVisible()
    expect(screen.queryByText('Your unsent draft is still available.')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Restore draft' })).toBeEnabled()
    expect(createBodies.at(-1)).toEqual({ title: 'Show my weekly steps' })
    noImportMount.unmount()

    // 2. Dual-slot fresh 409 keeps held unsent A and box maybe-sent B with exact whitespace.
    activeId = 'ds_alpha'
    chatMode = 'stale409'
    const paddedB = '  Restored maybe-sent B  '
    const dualMount = render(
      <ChatView
        memory={{
          current: {
            draft: paddedB,
            draftMaybeSent: true,
            heldDraft: 'Held unsent A',
          },
        }}
      />,
    )
    await screen.findByText('Local only')
    expect(screen.getByText('Earlier draft')).toBeVisible()
    expect(screen.getByText(dualEarlierUnsentBoxMaybe)).toBeVisible()
    activeId = 'ds_beta'
    await user.click(screen.getByRole('button', { name: /^Ask$/ }))
    expect(await screen.findByText(freshScopeLoss)).toBeVisible()
    expect(askBox()).toHaveValue(paddedB)
    expect(screen.getByText('Earlier draft')).toBeVisible()
    expect(screen.queryByText('Earlier question')).not.toBeInTheDocument()
    expect(screen.getByText(dualEarlierUnsentBoxMaybe)).toBeVisible()
    dualMount.unmount()

    // 3a. Pre-create Cancel -> Retry with a newer composer draft on 409 keeps newer text unsent.
    activeId = 'ds_alpha'
    const cancelGateA = deferred()
    createGate = cancelGateA
    const counterMount = render(
      <ChatView
        memory={{
          current: {
            draft: 'Original maybe-sent Q',
            draftMaybeSent: true,
          },
        }}
      />,
    )
    await screen.findByText('Local only')
    await user.click(screen.getByRole('button', { name: /^Ask$/ }))
    await user.click(await screen.findByRole('button', { name: 'Cancel' }))
    expect(await screen.findByText('This request was cancelled.')).toBeVisible()
    cancelGateA.release()
    fireEvent.change(askBox(), { target: { value: 'Brand new separate draft' } })
    activeId = 'ds_beta'
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Earlier import · Read-only')).toBeVisible()
    expect(within(readOnlyBar()).getByText('Your unsent draft is still available.')).toBeVisible()
    expect(within(readOnlyBar()).queryByText(maybeSaved)).not.toBeInTheDocument()
    await user.click(within(readOnlyBar()).getByRole('button', { name: 'Use draft in new chat' }))
    expect(askBox()).toHaveValue('Brand new separate draft')
    expect(screen.queryByText(boxMaybeSaved)).not.toBeInTheDocument()
    counterMount.unmount()

    // 3b. Pre-create Cancel -> Retry with empty box on 409 preserves earlier dispatch uncertainty.
    activeId = 'ds_alpha'
    const cancelGateB = deferred()
    createGate = cancelGateB
    render(
      <ChatView
        memory={{
          current: {
            draft: 'Original maybe-sent Q',
            draftMaybeSent: true,
          },
        }}
      />,
    )
    await screen.findByText('Local only')
    await user.click(screen.getByRole('button', { name: /^Ask$/ }))
    await user.click(await screen.findByRole('button', { name: 'Cancel' }))
    expect(await screen.findByText('This request was cancelled.')).toBeVisible()
    cancelGateB.release()
    activeId = 'ds_beta'
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Earlier import · Read-only')).toBeVisible()
    expect(within(readOnlyBar()).getByText(maybeSaved)).toBeVisible()
    expect(
      within(readOnlyBar()).queryByText('Your unsent draft is still available.'),
    ).not.toBeInTheDocument()
    await user.click(within(readOnlyBar()).getByRole('button', { name: 'Use draft in new chat' }))
    expect(askBox()).toHaveValue('Original maybe-sent Q')
    expect(screen.getByText(boxMaybeSaved)).toBeVisible()
  })

  it('keeps the History warning when retrying a reopened stored failed turn hits 409 with an empty composer', async () => {
    const maybeSaved = 'Your last question is still available. It may already be saved in History.'
    const boxMaybeSaved = 'The question in the box may already be saved in History.'
    let activeId = 'ds_alpha'
    mockHistory({
      settings: () => settingsJson({ id: activeId }),
      conversations: [convItem('cv_retry_stored', 'Stored failed chat', 'ds_alpha')],
      turns: {
        cv_retry_stored: [
          completedTurn(
            'tr_done',
            'Historical question to reuse',
            workoutEnv(WORKOUT_ENVELOPE.narrative, {
              dataset_version_id: 'ds_alpha',
              turn_id: 'tr_done',
            }),
          ),
          failedTurn('tr_fail', 'Old failed turn question', 'Previous failure.'),
        ],
      },
      extra: [http.post('/api/chat', () => stale409())],
    })

    const user = userEvent.setup()
    render(<ChatView />)
    await user.click(await screen.findByRole('button', { name: 'Stored failed chat' }))
    await screen.findByText('Previous failure.')
    expect(askBox()).toHaveValue('')

    activeId = 'ds_beta'
    await user.click(screen.getByRole('button', { name: 'Retry' }))

    expect(await screen.findByText('Earlier import · Read-only')).toBeVisible()
    expect(within(readOnlyBar()).getByText(maybeSaved)).toBeVisible()
    expect(
      within(readOnlyBar()).queryByText('Your unsent draft is still available.'),
    ).not.toBeInTheDocument()

    await user.click(within(readOnlyBar()).getByRole('button', { name: 'Use draft in new chat' }))
    const input = askBox()
    expect(input).toHaveValue('Old failed turn question')
    expect(input).toBeEnabled()
    expect(input).toHaveFocus()
    expect(screen.getByText(boxMaybeSaved)).toBeVisible()

    await user.type(input, ' updated')
    expect(input).toHaveValue('Old failed turn question updated')
    expect(screen.queryByText(boxMaybeSaved)).not.toBeInTheDocument()
  })
})

describe('clarification question editing', () => {
  const ORIGINAL = 'Compare steps this week'
  const REVISED = 'Compare steps this week vs last week'
  const CLARIFY_TEXT =
    'Please specify two complete date ranges to compare, such as “Compare steps this week vs last week”.'

  const clarifyEnv = (
    overrides: {
      data?: Record<string, unknown>
      metadata?: Record<string, unknown>
      narrative?: string
    } = {},
  ) => ({
    template_id: 'fallback' as const,
    data: {
      question: ORIGINAL,
      table: null,
      text: CLARIFY_TEXT,
      reason: 'clarification_needed' as const,
      ...overrides.data,
    },
    narrative: overrides.narrative ?? CLARIFY_TEXT,
    metadata: {
      api_version: 'v1' as const,
      provenance: 'fallback' as const,
      dataset_version_id: 'ds_fixture',
      turn_id: 'tr_clarify_1',
      ...overrides.metadata,
    },
  })

  it('copies the local clarification question via Enter without sending, keeps draft durable, and asks in the same chat without parent', async () => {
    const memory = { current: { draft: '' } as ChatMemory }
    let conversationCreates = 0
    const chatBodies: Record<string, unknown>[] = []
    server.use(
      http.post('/api/conversations', () => {
        conversationCreates += 1
        return json({ id: 'cv_clarify' })
      }),
      http.post('/api/chat', async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>
        chatBodies.push(body)
        if (chatBodies.length === 1) return json(clarifyEnv())
        return json(workoutEnv('Comparison result for both weeks.', { turn_id: 'tr_repaired_2' }))
      }),
    )

    const user = userEvent.setup()
    render(<ChatView memory={memory} />)
    await user.type(askBox(), ORIGINAL)
    await user.click(screen.getByRole('button', { name: 'Ask' }))

    await screen.findByRole('heading', { name: 'A little more detail needed' })
    expect(screen.getByText('Guidance')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Copy summary' })).toBeInTheDocument()
    const editButton = screen.getByRole('button', { name: 'Edit question' })
    const composerNode = askBox() as HTMLTextAreaElement
    expect(composerNode).not.toHaveFocus()
    expect(conversationCreates).toBe(1)
    expect(chatBodies).toHaveLength(1)

    editButton.focus()
    await user.keyboard('{Enter}')

    expect(askBox()).toBe(composerNode)
    expect(composerNode).toHaveFocus()
    expect(composerNode).toHaveValue(ORIGINAL)
    expect([composerNode.selectionStart, composerNode.selectionEnd]).toEqual([
      ORIGINAL.length,
      ORIGINAL.length,
    ])
    expect(memory.current.draft).toBe(ORIGINAL)
    expect(memory.current.draftDatasetId ?? null).toBeNull()
    expect(memory.current.parentTurnId ?? null).toBeNull()
    expect(screen.queryByRole('button', { name: 'Edit question' })).toBeNull()
    expect(chatBodies).toHaveLength(1)
    expect(conversationCreates).toBe(1)

    await user.keyboard(' vs last week')
    expect(composerNode).toHaveValue(REVISED)
    expect(memory.current.draft).toBe(REVISED)
    expect(chatBodies).toHaveLength(1)
    expect(conversationCreates).toBe(1)

    await user.click(screen.getByRole('button', { name: 'Ask' }))
    await screen.findByText('Comparison result for both weeks.')

    expect(conversationCreates).toBe(1)
    expect(chatBodies).toHaveLength(2)
    expect(chatBodies[1]).toEqual({ question: REVISED, conversation_id: 'cv_clarify' })
    expect(chatBodies[1]).not.toHaveProperty('parent_turn_id')
    expect(screen.getByText(ORIGINAL)).toBeInTheDocument()
    expect(composerNode).toHaveValue('')
    expect(screen.queryByRole('button', { name: 'Edit question' })).toBeNull()
  })

  it('hides Edit question while the composer has text or whitespace and refuses during IME composition', async () => {
    const memory = { current: { draft: '' } as ChatMemory }
    server.use(http.post('/api/chat', () => json(clarifyEnv())))

    const user = userEvent.setup()
    render(<ChatView memory={memory} />)
    await user.type(askBox(), ORIGINAL)
    await user.click(screen.getByRole('button', { name: 'Ask' }))
    await screen.findByRole('button', { name: 'Edit question' })
    const composerNode = askBox() as HTMLTextAreaElement

    await user.type(composerNode, ' ')
    expect(screen.queryByRole('button', { name: 'Edit question' })).toBeNull()

    await user.clear(composerNode)
    expect(screen.getByRole('button', { name: 'Edit question' })).toBeInTheDocument()
    expect(composerNode).toHaveFocus()

    fireEvent.compositionStart(composerNode)
    await user.click(screen.getByRole('button', { name: 'Edit question' }))
    expect(composerNode).toHaveValue('')
    expect(memory.current.draft).toBe('')

    fireEvent.compositionEnd(composerNode)
    await user.click(screen.getByRole('button', { name: 'Edit question' }))
    expect(composerNode).toHaveValue(ORIGINAL)
    expect([composerNode.selectionStart, composerNode.selectionEnd]).toEqual([
      ORIGINAL.length,
      ORIGINAL.length,
    ])
  })

  it.each([
    ['missing turn_id', clarifyEnv({ metadata: { turn_id: null } })],
    ['malformed turn_id', clarifyEnv({ metadata: { turn_id: 'bad' } })],
    ['missing dataset_version_id', clarifyEnv({ metadata: { dataset_version_id: null } })],
    ['mismatched dataset_version_id', clarifyEnv({ metadata: { dataset_version_id: 'ds_other' } })],
    ['padded dataset_version_id', clarifyEnv({ metadata: { dataset_version_id: ' ds_fixture ' } })],
    ['mismatched question echo', clarifyEnv({ data: { question: 'Different question' } })],
    ['empty text', clarifyEnv({ data: { text: '   ' } })],
    ['no_matching_data fallback', clarifyEnv({ data: { reason: 'no_matching_data' } })],
    ['provider_unavailable fallback', clarifyEnv({ data: { reason: 'provider_unavailable' } })],
    ['malformed unsafe text', clarifyEnv({ data: { text: 'SELECT * FROM workouts' } })],
  ])('does not offer Edit question for %s', async (_, envelope) => {
    server.use(http.post('/api/chat', () => json(envelope)))
    const user = userEvent.setup()
    render(<ChatView />)
    await user.type(askBox(), ORIGINAL)
    await user.click(screen.getByRole('button', { name: 'Ask' }))
    await screen.findByText(ORIGINAL)
    await waitFor(() => expect(screen.queryByText(/thinking about/i)).toBeNull())
    expect(screen.queryByRole('button', { name: 'Edit question' })).toBeNull()
  })

  it('never offers Edit question on saved history, earlier imports, further turns, or during pending selection', async () => {
    const pendingLoad = deferred()
    const memory = { current: { draft: '' } as ChatMemory }
    let chatCount = 0
    mockHistory({
      settings: () => settingsJson({ id: 'ds_fixture' }),
      conversations: [
        convItem('cv_saved_same', 'Saved clarification', 'ds_fixture'),
        convItem('cv_saved_old', 'Old clarification', 'ds_old'),
        convItem('cv_pending', 'Pending history', 'ds_fixture'),
      ],
      turns: (id) => {
        if (id === 'cv_pending') {
          return pendingLoad.promise.then(() =>
            json([completedTurn('tr_p1', 'Show my last run', workoutEnv('Loaded pending turn.'))]),
          )
        }
        const ds = id === 'cv_saved_old' ? 'ds_old' : 'ds_fixture'
        return json([
          completedTurn(
            `tr_${id}`,
            ORIGINAL,
            clarifyEnv({ metadata: { dataset_version_id: ds, turn_id: `tr_${id}` } }),
          ),
        ])
      },
      extra: [
        http.post('/api/chat', () => {
          chatCount += 1
          return json(
            chatCount === 1 ? clarifyEnv() : clarifyEnv({ metadata: { turn_id: 'tr_clarify_2' } }),
          )
        }),
      ],
    })

    const user = userEvent.setup()
    render(<ChatView memory={memory} />)

    // 1. Saved history on the same active dataset never gets Edit question.
    await user.click(await screen.findByRole('button', { name: 'Saved clarification' }))
    await screen.findByRole('heading', { name: 'A little more detail needed' })
    expect(screen.queryByRole('button', { name: 'Edit question' })).toBeNull()

    // 2. Earlier-import history keeps Edit question in new chat, not Edit question.
    await user.click(screen.getByRole('button', { name: 'Old clarification' }))
    await screen.findByText('Earlier import · Read-only')
    expect(screen.getByRole('button', { name: 'Edit question in new chat' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Edit question' })).toBeNull()

    // 3. Live clarification turn: late click in the same tick as a History selection is refused.
    await user.click(screen.getByRole('button', { name: 'New conversation' }))
    await user.type(askBox(), ORIGINAL)
    await user.click(screen.getByRole('button', { name: 'Ask' }))
    const editButton = await screen.findByRole('button', { name: 'Edit question' })

    const pendingButton = screen.getByRole('button', { name: 'Pending history' })
    fireEvent.click(pendingButton)
    fireEvent.click(editButton)
    expect(askBox()).toHaveValue('')
    expect(memory.current.draft).toBe('')

    pendingLoad.release()
    await screen.findByText('Loaded pending turn.')

    // 4. A further turn in a live chat never gets Edit question even if clarification_needed.
    await user.click(screen.getByRole('button', { name: 'New conversation' }))
    chatCount = 0
    await user.type(askBox(), ORIGINAL)
    await user.click(screen.getByRole('button', { name: 'Ask' }))
    await screen.findByRole('button', { name: 'Edit question' })
    await user.type(askBox(), ORIGINAL)
    await user.click(screen.getByRole('button', { name: 'Ask' }))
    await waitFor(() => expect(chatCount).toBe(2))
    await waitFor(() => expect(screen.queryByText(/thinking about/i)).toBeNull())
    expect(screen.queryByRole('button', { name: 'Edit question' })).toBeNull()
  })
})

describe('mobile bottom tab bar clearance', () => {
  const mockRect = (top: number, height: number, width = 358): DOMRect => ({
    x: 16,
    y: top,
    top,
    left: 16,
    right: 16 + width,
    bottom: top + height,
    width,
    height,
    toJSON: () => ({}),
  })

  it('lifts idle presubmit composer clear of the real tab bar on first focus and visualViewport shrink, with zero extra scroll on desktop', async () => {
    const originalHeight = Object.getOwnPropertyDescriptor(window, 'innerHeight')
    const originalViewport = Object.getOwnPropertyDescriptor(window, 'visualViewport')
    const originalScrollBy = Object.getOwnPropertyDescriptor(window, 'scrollBy')
    const viewport = Object.assign(new EventTarget(), { height: 844 })
    const scrollBy = vi.fn()
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 })
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: viewport })
    Object.defineProperty(window, 'scrollBy', { configurable: true, value: scrollBy })
    document.documentElement.style.setProperty('--tti-tabbar-footprint', '61px')

    try {
      render(<ChatView />)
      await screen.findByText('Local only')
      expect(screen.queryByTestId('composer-bar')).not.toBeInTheDocument()

      const input = askBox() as HTMLTextAreaElement
      const form = input.form
      expect(form).not.toBeNull()
      if (!form) throw new Error('Expected presubmit composer form')

      let formRect = mockRect(710, 100)
      let inputRect = mockRect(718, 56)
      vi.spyOn(form, 'getBoundingClientRect').mockImplementation(() => formRect)
      vi.spyOn(input, 'getBoundingClientRect').mockImplementation(() => inputRect)
      const formScroll = vi.fn()
      const inputScroll = vi.fn()
      Object.defineProperty(form, 'scrollIntoView', { configurable: true, value: formScroll })
      Object.defineProperty(input, 'scrollIntoView', { configurable: true, value: inputScroll })

      // First focus on idle composer clears the 61px tab bar + 8px gap (810 - 775 = 35).
      act(() => {
        input.focus()
      })
      expect(scrollBy).toHaveBeenCalledExactlyOnceWith(0, 35)

      // Shrinking visualViewport while idle composer is focused reveals the presubmit form.
      scrollBy.mockClear()
      formScroll.mockClear()
      inputScroll.mockClear()
      formRect = mockRect(340, 100)
      inputRect = mockRect(348, 56)
      viewport.height = 460
      viewport.dispatchEvent(new Event('resize'))
      expect(formScroll).toHaveBeenCalledWith({ block: 'nearest' })
      expect(inputScroll).toHaveBeenCalledWith({ block: 'nearest' })
      expect(scrollBy).toHaveBeenCalledExactlyOnceWith(0, 49)

      // Growing viewport back does not re-scroll.
      scrollBy.mockClear()
      inputScroll.mockClear()
      viewport.height = 844
      viewport.dispatchEvent(new Event('resize'))
      expect(inputScroll).not.toHaveBeenCalled()
      expect(scrollBy).not.toHaveBeenCalled()

      // Outside fixed mobile mode (no footprint), focusing performs zero extra scroll.
      input.blur()
      document.documentElement.style.removeProperty('--tti-tabbar-footprint')
      formRect = mockRect(710, 100)
      scrollBy.mockClear()
      act(() => {
        input.focus()
      })
      expect(scrollBy).not.toHaveBeenCalled()
    } finally {
      document.documentElement.style.removeProperty('--tti-tabbar-footprint')
      vi.restoreAllMocks()
      if (originalHeight) Object.defineProperty(window, 'innerHeight', originalHeight)
      if (originalViewport) Object.defineProperty(window, 'visualViewport', originalViewport)
      else Reflect.deleteProperty(window, 'visualViewport')
      if (originalScrollBy) Object.defineProperty(window, 'scrollBy', originalScrollBy)
      else Reflect.deleteProperty(window, 'scrollBy')
    }
  })

  it('reveals a Dashboard-prepared draft clear of the fixed mobile tab bar after settings settle', async () => {
    const originalHeight = Object.getOwnPropertyDescriptor(window, 'innerHeight')
    const originalScrollBy = Object.getOwnPropertyDescriptor(window, 'scrollBy')
    const scrollBy = vi.fn()
    const settingsGate = deferred()
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 })
    Object.defineProperty(window, 'scrollBy', { configurable: true, value: scrollBy })
    document.documentElement.style.setProperty('--tti-tabbar-footprint', '61px')
    server.use(
      http.get('/api/settings', async () => {
        await settingsGate.promise
        return settingsJson({
          id: 'ds_fixture',
          coverage_start: '2026-06-01',
          coverage_end: '2026-06-10',
        })
      }),
    )

    try {
      const draft = 'Average steps per day'
      const memory: { current: ChatMemory } = {
        current: { draft, draftDatasetId: 'ds_fixture', focusDraft: true },
      }
      render(<ChatView memory={memory} />)

      const input = askBox() as HTMLTextAreaElement
      expect(input).toHaveFocus()
      expect([input.selectionStart, input.selectionEnd]).toEqual([draft.length, draft.length])

      const form = input.form
      expect(form).not.toBeNull()
      if (!form) throw new Error('Expected prepared draft composer form')
      vi.spyOn(form, 'getBoundingClientRect').mockReturnValue(mockRect(720, 96))

      settingsGate.release()
      await screen.findByText('Local only')
      expect(scrollBy).toHaveBeenCalledWith(0, 41)
    } finally {
      document.documentElement.style.removeProperty('--tti-tabbar-footprint')
      vi.restoreAllMocks()
      if (originalHeight) Object.defineProperty(window, 'innerHeight', originalHeight)
      if (originalScrollBy) Object.defineProperty(window, 'scrollBy', originalScrollBy)
      else Reflect.deleteProperty(window, 'scrollBy')
    }
  })

  it('clears the fixed mobile tab bar when jumping to a parent turn without a sticky composer', async () => {
    const originalHeight = Object.getOwnPropertyDescriptor(window, 'innerHeight')
    const originalScrollBy = Object.getOwnPropertyDescriptor(window, 'scrollBy')
    const scrollBy = vi.fn()
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 })
    Object.defineProperty(window, 'scrollBy', { configurable: true, value: scrollBy })
    document.documentElement.style.setProperty('--tti-tabbar-footprint', '61px')

    mockHistory({
      settings: () => settingsJson({ id: 'ds_fixture' }),
      conversations: [convItem('cv_jump', 'Run follow-up', 'ds_fixture')],
      turns: {
        cv_jump: [
          completedTurn(
            'tr_p1',
            'Show my last run',
            workoutEnv('First run answer.', { dataset_version_id: 'ds_fixture', turn_id: 'tr_p1' }),
          ),
          completedTurn(
            'tr_p2',
            'Compare pace',
            workoutEnv('Second pace answer.', {
              dataset_version_id: 'ds_fixture',
              turn_id: 'tr_p2',
              resolved_parent_turn_id: 'tr_p1',
            }),
          ),
        ],
      },
    })

    try {
      const user = userEvent.setup()
      render(<ChatView />)
      await user.click(await screen.findByRole('button', { name: 'Run follow-up' }))
      await screen.findByText('Second pace answer.')

      const q1Paragraph = screen.getByText('Show my last run', { selector: 'p' })
      const q1Frame = q1Paragraph.closest('[class*="rounded-xl"]') as HTMLElement
      vi.spyOn(q1Frame, 'getBoundingClientRect').mockReturnValue(mockRect(740, 80))
      scrollBy.mockClear()

      await user.click(screen.getByRole('button', { name: 'Follow-up to: Show my last run' }))
      expect(q1Paragraph).toHaveFocus()
      expect(scrollBy).toHaveBeenCalledExactlyOnceWith(0, 724)
    } finally {
      document.documentElement.style.removeProperty('--tti-tabbar-footprint')
      vi.restoreAllMocks()
      if (originalHeight) Object.defineProperty(window, 'innerHeight', originalHeight)
      if (originalScrollBy) Object.defineProperty(window, 'scrollBy', originalScrollBy)
      else Reflect.deleteProperty(window, 'scrollBy')
    }
  })

  it('scrolls expanded History actions and inline rename form clear of the fixed mobile tab bar', async () => {
    const originalHeight = Object.getOwnPropertyDescriptor(window, 'innerHeight')
    const originalScrollBy = Object.getOwnPropertyDescriptor(window, 'scrollBy')
    const scrollBy = vi.fn()
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 })
    Object.defineProperty(window, 'scrollBy', { configurable: true, value: scrollBy })
    document.documentElement.style.setProperty('--tti-tabbar-footprint', '61px')

    mockHistory({
      settings: () => settingsJson({ id: 'ds_fixture' }),
      conversations: [convItem('cv_hist', 'Morning runs', 'ds_fixture')],
      turns: {},
    })

    const origRect = HTMLElement.prototype.getBoundingClientRect
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      if (
        this.id.includes('-actions-') ||
        (this.tagName === 'FORM' &&
          this.querySelector('input[aria-label="New conversation title"]') !== null)
      ) {
        return mockRect(730, 72)
      }
      return origRect.call(this)
    })

    try {
      const user = userEvent.setup()
      render(<ChatView />)
      const actionsBtn = await screen.findByRole('button', { name: 'Actions for Morning runs' })

      await user.click(actionsBtn)
      expect(scrollBy).toHaveBeenCalledWith(0, 27)

      scrollBy.mockClear()
      await user.click(screen.getByRole('button', { name: 'Rename Morning runs' }))
      expect(screen.getByLabelText('New conversation title')).toHaveFocus()
      expect(scrollBy).toHaveBeenCalledWith(0, 27)

      // Clearing the fixed mobile footprint disables extra scroll adjustments.
      document.documentElement.style.removeProperty('--tti-tabbar-footprint')
      scrollBy.mockClear()
      await user.click(screen.getByRole('button', { name: 'Cancel rename' }))
      await user.click(actionsBtn)
      expect(scrollBy).not.toHaveBeenCalled()
    } finally {
      document.documentElement.style.removeProperty('--tti-tabbar-footprint')
      vi.restoreAllMocks()
      if (originalHeight) Object.defineProperty(window, 'innerHeight', originalHeight)
      if (originalScrollBy) Object.defineProperty(window, 'scrollBy', originalScrollBy)
      else Reflect.deleteProperty(window, 'scrollBy')
    }
  })

  it('quiets the active mobile Conversation header and keeps a 44px Hide toggle', async () => {
    server.use(
      http.post('/api/chat', () =>
        HttpResponse.json({
          ...WORKOUT_ENVELOPE,
          metadata: {
            api_version: 'v1',
            provenance: 'deterministic_local',
            dataset_version_id: 'ds_fixture',
            turn_id: 'tr_1',
          },
        }),
      ),
    )

    const user = userEvent.setup()
    render(<ChatView />)
    const input = await screen.findByRole('textbox', {
      name: 'Ask a question about your health data',
    })
    await user.type(input, 'Show my last run{Enter}')

    const heading = await screen.findByRole('heading', { name: 'Conversation' })
    expect(heading).toHaveClass('text-[0.875rem]', 'sm:text-[1.75rem]')
    expect(screen.getByText('Local only')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Hide answer details' })).toHaveClass('min-h-11')
  })

  const askTextarea = () => {
    const input = askBox()
    if (!(input instanceof HTMLTextAreaElement)) throw new Error('Expected composer textarea')
    return input
  }

  type ViewportEnvOptions = {
    width?: number
    height?: number
    viewportHeight?: number
    offsetTop?: number
    footprint?: string
    navFlow?: 'row' | 'disclosure'
    withObservers?: boolean
  }

  function setupViewportEnv(opts: ViewportEnvOptions = {}) {
    type SavedProp = { target: object; key: PropertyKey; desc: PropertyDescriptor | undefined }
    type ObserverRecord = { cb: ResizeObserverCallback; targets: Set<Element> }
    const { width = 390, height = 844, footprint, navFlow, withObservers } = opts
    const root = document.documentElement
    const prevNavFlow = root.dataset['ttiNavFlow']
    const prevFootprint = root.style.getPropertyValue('--tti-tabbar-footprint')
    const saved: SavedProp[] = []
    const navNodes: HTMLElement[] = []
    const positions = new Map<Element, () => string>()
    let styleSpyInstalled = false

    onTestFinished(() => {
      navNodes.forEach((node) => node.remove())
      if (prevNavFlow === undefined) delete root.dataset['ttiNavFlow']
      else root.dataset['ttiNavFlow'] = prevNavFlow
      if (prevFootprint) root.style.setProperty('--tti-tabbar-footprint', prevFootprint)
      else root.style.removeProperty('--tti-tabbar-footprint')
      vi.restoreAllMocks()
      for (const { target, key, desc } of saved.reverse()) {
        if (desc) Object.defineProperty(target, key, desc)
        else Reflect.deleteProperty(target, key)
      }
    })

    const override = (target: object, key: PropertyKey, value: unknown) => {
      if (!saved.some((item) => item.target === target && item.key === key)) {
        saved.push({ target, key, desc: Object.getOwnPropertyDescriptor(target, key) })
      }
      Object.defineProperty(target, key, { configurable: true, writable: true, value })
    }

    const viewport = Object.assign(new EventTarget(), {
      width,
      height: opts.viewportHeight ?? height,
      offsetTop: opts.offsetTop ?? 0,
    })
    const scrollBy = vi.fn((_x: number, _y = 0) => {})
    override(window, 'innerWidth', width)
    override(window, 'innerHeight', height)
    override(window, 'visualViewport', viewport)
    override(window, 'scrollBy', scrollBy)

    const setChrome = (flow?: 'row' | 'disclosure', nextFootprint?: string) => {
      if (flow) root.dataset['ttiNavFlow'] = flow
      else delete root.dataset['ttiNavFlow']
      if (nextFootprint) root.style.setProperty('--tti-tabbar-footprint', nextFootprint)
      else root.style.removeProperty('--tti-tabbar-footprint')
    }
    setChrome(navFlow, footprint)

    const observers = new Map<ResizeObserver, ObserverRecord>()
    const frames = new Map<number, FrameRequestCallback>()
    const raf = { cancelled: 0, last: null as FrameRequestCallback | null }
    let nextFrameId = 1

    if (withObservers) {
      override(
        globalThis,
        'ResizeObserver',
        class implements ResizeObserver {
          constructor(private readonly cb: ResizeObserverCallback) {}
          observe(target: Element) {
            const record = observers.get(this)
            if (record) record.targets.add(target)
            else observers.set(this, { cb: this.cb, targets: new Set([target]) })
          }
          unobserve = (target: Element) => void observers.get(this)?.targets.delete(target)
          disconnect = () => void observers.delete(this)
        },
      )
      override(window, 'requestAnimationFrame', (cb: FrameRequestCallback) => {
        raf.last = cb
        frames.set(nextFrameId, cb)
        return nextFrameId++
      })
      override(window, 'cancelAnimationFrame', (id: number) => {
        if (frames.delete(id)) raf.cancelled += 1
      })
    }

    const mockPosition = (el: Element, readPosition: () => string) => {
      positions.set(el, readPosition)
      if (styleSpyInstalled) return
      styleSpyInstalled = true
      const original = window.getComputedStyle.bind(window)
      vi.spyOn(window, 'getComputedStyle').mockImplementation((target, pseudo) => {
        const style = original(target, pseudo)
        const getPos = positions.get(target)
        if (!getPos) return style
        return new Proxy(style, {
          get(obj, prop) {
            if (prop === 'position') return getPos()
            const value: unknown = Reflect.get(obj, prop, obj)
            return typeof value === 'function' ? value.bind(obj) : value
          },
        })
      })
    }

    return {
      viewport,
      scrollBy,
      frames,
      raf,
      setChrome,
      mockPosition,
      mountNav: () => {
        const nav = document.createElement('nav')
        nav.className = 'tti-app-nav'
        document.body.appendChild(nav)
        navNodes.push(nav)
        return nav
      },
      setWindow: (w: number, h: number, top = 0) => {
        override(window, 'innerWidth', w)
        override(window, 'innerHeight', h)
        Object.assign(viewport, { width: w, height: h, offsetTop: top })
      },
      resizeViewport: (h: number, top: number, w = viewport.width) => {
        Object.assign(viewport, { width: w, height: h, offsetTop: top })
        act(() => void viewport.dispatchEvent(new Event('resize')))
      },
      fireWindowResize: () => act(() => void window.dispatchEvent(new Event('resize'))),
      notifyResize: (target: Element, w: number, h: number) => {
        const box = [{ inlineSize: w, blockSize: h }]
        const entry: ResizeObserverEntry = {
          target,
          contentRect: mockRect(0, h, w),
          borderBoxSize: box,
          contentBoxSize: box,
          devicePixelContentBoxSize: box,
        }
        act(() => {
          for (const [instance, record] of Array.from(observers.entries())) {
            if (record.targets.has(target)) record.cb([entry], instance)
          }
        })
      },
      flush: () => {
        const pending = Array.from(frames.values())
        frames.clear()
        act(() => pending.forEach((cb) => cb(16)))
      },
      runLastFrame: () => act(() => void raf.last?.(16)),
    }
  }

  it('uses visualViewport offsetTop for panned bounds, avoids double scroll after scrollIntoView, and ignores 0-height viewports', async () => {
    const env = setupViewportEnv()
    const geom = { formTop: 656, formH: 100, inputTop: 664, inputH: 56 }
    env.scrollBy.mockImplementation((_x, y = 0) => {
      geom.formTop -= y
      geom.inputTop -= y
    })

    const draft = 'Compare weekly steps'
    const memory: { current: ChatMemory } = {
      current: { draft, heldDraft: 'Original held question', focusDraft: true },
    }
    render(<ChatView memory={memory} />)
    await screen.findByText('Local only')

    const input = askTextarea()
    const form = input.form
    if (!form) throw new Error('Expected presubmit composer form')

    const expectDraftIntact = () => {
      expect(input).toHaveFocus()
      expect(input).toHaveValue(draft)
      expect([input.selectionStart, input.selectionEnd]).toEqual([draft.length, draft.length])
      expect(
        screen.getByText(/Your earlier draft is available once the question box is empty\./),
      ).toHaveAttribute('role', 'status')
    }
    expectDraftIntact()
    expect(screen.getByRole('button', { name: 'Restore draft' })).toBeDisabled()

    vi.spyOn(form, 'getBoundingClientRect').mockImplementation(() =>
      mockRect(geom.formTop, geom.formH),
    )
    vi.spyOn(input, 'getBoundingClientRect').mockImplementation(() =>
      mockRect(geom.inputTop, geom.inputH),
    )
    const formScroll = vi.fn()
    const inputScroll = vi.fn()
    Object.defineProperty(form, 'scrollIntoView', { configurable: true, value: formScroll })
    Object.defineProperty(input, 'scrollIntoView', { configurable: true, value: inputScroll })

    const refocus = () => {
      input.blur()
      act(() => input.focus())
    }
    const expectNoScrollIntoView = () => {
      expect(formScroll).not.toHaveBeenCalled()
      expect(inputScroll).not.toHaveBeenCalled()
    }
    const resetCase = (formTop: number, inputTop = formTop + 8) => {
      env.resizeViewport(844, 0)
      Object.assign(geom, { formTop, inputTop })
      env.scrollBy.mockClear()
      formScroll.mockReset()
      inputScroll.mockReset()
    }
    const shrinkPanned = (formTop: number, inputTop = formTop + 8) => {
      resetCase(formTop, inputTop)
      env.resizeViewport(420, 340)
    }
    const shrinkUnpanned = (formTop: number, onScrollIntoView: () => void) => {
      resetCase(formTop)
      formScroll.mockImplementation(onScrollIntoView)
      env.resizeViewport(460, 0)
    }

    // No fixed tab bar: [656, 756] stays inside [340, 760] with zero phantom 8px bottom inset.
    env.scrollBy.mockClear()
    env.resizeViewport(420, 340)
    expect(env.scrollBy).not.toHaveBeenCalled()
    expectNoScrollIntoView()
    expect(geom.formTop).toBe(656)

    // With 61px fixed tab bar, bottomLimit is 760 - 61 - 8 = 691 (720 - 691 = 29).
    env.setChrome(undefined, '61px')
    shrinkPanned(620)
    expect(env.scrollBy).toHaveBeenCalledExactlyOnceWith(0, 29)
    expect(geom.formTop).toBe(591)
    expectNoScrollIntoView()

    // Focus helper skips visible panned composer and scrolls only when covered.
    env.scrollBy.mockClear()
    refocus()
    expect(env.scrollBy).not.toHaveBeenCalled()
    Object.assign(geom, { formTop: 620, inputTop: 628 })
    refocus()
    expect(env.scrollBy).toHaveBeenCalledExactlyOnceWith(0, 29)
    expect(geom.formTop).toBe(591)

    // Already visible inside [340, 691], then scrolled above offsetTop (180 -> 348).
    shrinkPanned(580)
    expect(env.scrollBy).not.toHaveBeenCalled()
    shrinkPanned(180)
    expect(env.scrollBy).toHaveBeenCalledExactlyOnceWith(0, -168)
    expect(geom.formTop).toBe(348)

    // Over-tall bar anchored at top + 8 never scrolls above top; covered input lifts by 15px.
    Object.assign(geom, { formH: 400, inputH: 370 })
    shrinkPanned(340)
    expect(env.scrollBy).not.toHaveBeenCalled()
    geom.inputH = 56
    shrinkPanned(340, 650)
    expect(env.scrollBy).toHaveBeenCalledExactlyOnceWith(0, 15)
    expect(geom.inputTop).toBe(635)

    // Active scrollIntoView: moving into [0, 391], panning offsetTop, or adding 69px residual.
    Object.assign(geom, { formH: 100, inputH: 56 })
    shrinkUnpanned(500, () => Object.assign(geom, { formTop: 291, inputTop: 299 }))
    expect(formScroll).toHaveBeenCalledWith({ block: 'nearest' })
    expect(env.scrollBy).not.toHaveBeenCalled()

    shrinkUnpanned(340, () => {
      env.viewport.offsetTop = 120
    })
    expect(formScroll).toHaveBeenCalledWith({ block: 'nearest' })
    expect(env.scrollBy).not.toHaveBeenCalled()

    shrinkUnpanned(500, () => Object.assign(geom, { formTop: 360, inputTop: 368 }))
    expect(env.scrollBy).toHaveBeenCalledExactlyOnceWith(0, 69)
    expect(geom.formTop).toBe(291)

    // Transient 0-height viewport neither scrolls nor erases the prior 844px height baseline.
    resetCase(620)
    env.resizeViewport(0, 0)
    refocus()
    expect(env.scrollBy).not.toHaveBeenCalled()
    expectNoScrollIntoView()

    env.resizeViewport(420, 340)
    expect(env.scrollBy).toHaveBeenCalledExactlyOnceWith(0, 29)
    expect(geom.formTop).toBe(591)

    expectDraftIntact()
    expect(memory.current.heldDraft).toBe('Original held question')
    expect(screen.getByText('Local only')).toBeVisible()
  })

  it('coalesces rotation, guards pre-commit disclosure exit, handles post-refit growth, and cancels on unmount', async () => {
    const env = setupViewportEnv({ width: 568, height: 320, navFlow: 'row', withObservers: true })
    const nav = env.mountNav()
    const box = { formTop: 180, scroll: 0, inputW: 340, scrollH: 48, navH: 44 }
    env.scrollBy.mockImplementation((_x, y = 0) => {
      box.scroll += y
    })
    env.mockPosition(nav, () =>
      document.documentElement.dataset['ttiNavFlow'] || window.innerWidth >= 640
        ? 'static'
        : 'fixed',
    )

    const origRect = HTMLElement.prototype.getBoundingClientRect
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this === nav) return mockRect(window.innerHeight - box.navH, box.navH, window.innerWidth)
      if (this instanceof HTMLTextAreaElement) {
        const h = Number.parseFloat(this.style.height) || 48
        return mockRect(box.formTop + 8 - box.scroll, h, box.inputW)
      }
      if (this instanceof HTMLFormElement) {
        const ta = this.querySelector('textarea')
        const extra = Math.max(0, (Number.parseFloat(ta?.style.height ?? '') || 48) - 48)
        return mockRect(box.formTop - box.scroll, 96 + extra, box.inputW + 24)
      }
      return origRect.call(this)
    })
    vi.spyOn(HTMLTextAreaElement.prototype, 'clientHeight', 'get').mockImplementation(function (
      this: HTMLTextAreaElement,
    ) {
      return Number.parseFloat(this.style.height) || 48
    })
    vi.spyOn(HTMLTextAreaElement.prototype, 'scrollHeight', 'get').mockImplementation(
      () => box.scrollH,
    )

    const draft = 'Compare weekly steps across June and May'
    const memory: { current: ChatMemory } = {
      current: { draft, draftDatasetId: 'ds_fixture', focusDraft: true },
    }
    const view = render(<ChatView memory={memory} />)
    await screen.findByText('Local only')

    const input = askTextarea()
    const form = input.form
    if (!form) throw new Error('Expected composer form')
    expect(input).toHaveFocus()

    const resetScroll = (formTop: number) => {
      Object.assign(box, { formTop, scroll: 0 })
      env.scrollBy.mockClear()
    }
    const resizeTo = (w: number, h: number, flow?: 'row' | 'disclosure', fp?: string) => {
      env.setWindow(w, h)
      env.setChrome(flow, fp)
      env.fireWindowResize()
      env.flush()
    }
    const triggerRefit = (inputW: number, scrollH: number) => {
      Object.assign(box, { inputW, scrollH })
      env.notifyResize(input, inputW, 48)
    }

    // Landscape 568x320 -> portrait 390x420 coalesces viewport + window resize into one frame.
    resetScroll(300)
    box.navH = 61
    env.setWindow(390, 420)
    env.setChrome(undefined, '61px')
    env.resizeViewport(420, 0, 390)
    env.fireWindowResize()
    expect(env.frames.size).toBe(1)
    expect(env.scrollBy).not.toHaveBeenCalled()
    env.flush()
    expect(env.scrollBy).toHaveBeenCalledExactlyOnceWith(0, 45)
    expect(form.getBoundingClientRect().bottom).toBe(351)

    // Pure height growth at same portrait width and unfocused rotation never scroll.
    resetScroll(720)
    resizeTo(390, 844, undefined, '61px')
    expect(env.scrollBy).not.toHaveBeenCalled()

    resizeTo(568, 320, 'row')
    input.blur()
    resetScroll(300)
    resizeTo(390, 420, undefined, '61px')
    expect(env.scrollBy).not.toHaveBeenCalled()

    // Disclosure exit: flushing pre-commit frame while 44px Menu stays mounted scrolls zero even
    // after data-tti-nav-flow and --tti-tabbar-footprint are gone; only committing the 61px fixed
    // nav and notifying its observer corrects once (45px), and repeated delivery is a no-op.
    act(() => input.focus())
    input.setSelectionRange(8, 14)
    const menuBtn = document.createElement('button')
    menuBtn.className = 'tti-app-nav-toggle'
    menuBtn.textContent = 'Menu'
    nav.appendChild(menuBtn)
    box.navH = 44
    resizeTo(320, 380, 'disclosure')

    resetScroll(300)
    env.setWindow(390, 420)
    env.setChrome()
    env.fireWindowResize()
    expect(env.scrollBy).not.toHaveBeenCalled()
    env.flush()
    expect(env.scrollBy).not.toHaveBeenCalled()
    expect(form.getBoundingClientRect().bottom).toBe(396)

    menuBtn.remove()
    box.navH = 61
    env.notifyResize(nav, 390, 61)
    expect(env.scrollBy).not.toHaveBeenCalled()
    expect(env.frames.size).toBe(1)
    env.flush()
    expect(env.scrollBy).toHaveBeenCalledExactlyOnceWith(0, 45)
    expect(form.getBoundingClientRect().bottom).toBe(351)
    expect(form.getBoundingClientRect().bottom).toBeLessThan(nav.getBoundingClientRect().top)

    env.setChrome(undefined, '61px')
    env.notifyResize(nav, 390, 61)
    env.flush()
    expect(env.scrollBy).toHaveBeenCalledTimes(1)

    // Post-refit fitDraft growth a frame later: fixed 61px nav (bottom 351 -> delta 61), in-flow
    // nav without 8px inset (bottom 420 -> delta 62), and zero scroll when unfocused.
    resetScroll(220)
    triggerRefit(220, 144)
    expect(input.style.height).toBe('')
    expect(env.scrollBy).not.toHaveBeenCalled()
    env.flush()
    expect(input.style.height).toBe('144px')
    expect(env.scrollBy).toHaveBeenCalledExactlyOnceWith(0, 61)
    expect(form.getBoundingClientRect().bottom).toBe(351)
    expect(input).toHaveFocus()
    expect(input).toHaveValue(draft)
    expect([input.selectionStart, input.selectionEnd]).toEqual([8, 14])

    triggerRefit(340, 48)
    env.flush()
    expect(input.style.height).toBe('')

    env.setChrome('row')
    resetScroll(290)
    triggerRefit(200, 144)
    expect(input.style.height).toBe('')
    expect(env.scrollBy).not.toHaveBeenCalled()
    env.flush()
    expect(input.style.height).toBe('144px')
    expect(env.scrollBy).toHaveBeenCalledExactlyOnceWith(0, 62)
    expect(form.getBoundingClientRect().bottom).toBe(420)

    input.blur()
    env.scrollBy.mockClear()
    triggerRefit(150, 260)
    env.flush()
    expect(input.style.height).toBe('192px')
    expect(env.scrollBy).not.toHaveBeenCalled()

    // Early unmount cancels queued post-layout frame cleanly and ignores stale callbacks.
    act(() => input.focus())
    resetScroll(300)
    env.setWindow(320, 420)
    const cancelledBefore = env.raf.cancelled
    env.fireWindowResize()
    expect(env.frames.size).toBeGreaterThan(0)
    view.unmount()
    expect(env.frames.size).toBe(0)
    expect(env.raf.cancelled).toBeGreaterThan(cancelledBefore)
    env.runLastFrame()
    expect(env.scrollBy).not.toHaveBeenCalled()
  })

  it('honors panned visualViewport offsetTop and sticky composer bounds during parent turn jump', async () => {
    const env = setupViewportEnv({ footprint: '61px', viewportHeight: 420, offsetTop: 340 })
    let q1Top = 420
    env.scrollBy.mockImplementation((_x, y = 0) => {
      q1Top -= y
    })

    const ds = 'ds_fixture'
    const p1 = completedTurn(
      'tr_p1',
      'Show my last run',
      workoutEnv('First run answer.', { dataset_version_id: ds, turn_id: 'tr_p1' }),
    )
    const p2 = completedTurn(
      'tr_p2',
      'Compare pace',
      workoutEnv('Second pace answer.', {
        dataset_version_id: ds,
        turn_id: 'tr_p2',
        resolved_parent_turn_id: 'tr_p1',
      }),
    )
    mockHistory({
      settings: () => settingsJson({ id: ds }),
      conversations: [convItem('cv_panned_jump', 'Run follow-up', ds)],
      turns: { cv_panned_jump: [p1, p2] },
    })

    const user = userEvent.setup()
    render(<ChatView />)
    await user.click(await screen.findByRole('button', { name: 'Run follow-up' }))
    await screen.findByText('Second pace answer.')

    const composer = askBox()
    await user.type(composer, 'unsent follow-up')

    const q1Paragraph = screen.getByText('Show my last run', { selector: 'p' })
    const q1Frame = q1Paragraph.closest<HTMLElement>('[class*="rounded-xl"]')
    if (!q1Frame) throw new Error('Expected parent question frame')
    vi.spyOn(q1Frame, 'getBoundingClientRect').mockImplementation(() => mockRect(q1Top, 80))

    const jumpToParent = async () => {
      env.scrollBy.mockClear()
      await user.click(screen.getByRole('button', { name: 'Follow-up to: Show my last run' }))
      expect(q1Paragraph).toHaveFocus()
    }

    // Already inside [356, 683]: focuses parent without scrolling above offsetTop.
    await jumpToParent()
    expect(env.scrollBy).not.toHaveBeenCalled()
    expect(q1Top).toBe(420)

    // Below bottom limit (740 > 683): aligns to visual top + 16 (660 - 356 = 304).
    q1Top = 660
    await jumpToParent()
    expect(env.scrollBy).toHaveBeenCalledExactlyOnceWith(0, 304)
    expect(q1Top).toBe(356)

    // Sticky composer at [620, 720] caps bottomLimit at 604 (560 - 356 = 204).
    const composerBar = screen.getByTestId('composer-bar')
    vi.spyOn(composerBar, 'getBoundingClientRect').mockReturnValue(mockRect(620, 100))
    env.mockPosition(composerBar, () => 'sticky')
    q1Top = 560
    await jumpToParent()
    expect(env.scrollBy).toHaveBeenCalledExactlyOnceWith(0, 204)
    expect(q1Top).toBe(356)

    // 0-height viewport preserves semantic focus and unsent draft without scrolling.
    Object.assign(env.viewport, { height: 0, offsetTop: 0 })
    await jumpToParent()
    expect(env.scrollBy).not.toHaveBeenCalled()
    expect(composer).toHaveValue('unsent follow-up')
  })
})

it('does not auto-scroll to transcript end on pure History close while preserving auto-scroll on transcript changes', async () => {
  const originalScrollIntoView = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    'scrollIntoView',
  )
  const scrollIntoViewSpy = vi.fn()
  try {
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      writable: true,
      value: scrollIntoViewSpy,
    })
    let chatReply = 0
    const pendingReplies: Array<() => void> = []
    mockHistory({
      settings: () => settingsJson({ id: 'ds_fixture' }),
      conversations: [convItem('cv_other', 'Other run', 'ds_fixture')],
      turns: {
        cv_other: [
          completedTurn(
            'tr_other',
            'Previous run',
            workoutEnv('Other conversation answer.', {
              dataset_version_id: 'ds_fixture',
              turn_id: 'tr_other',
            }),
          ),
        ],
      },
      extra: [
        http.post('/api/conversations', () => json({ id: 'cv_live' })),
        http.post('/api/chat', () => {
          chatReply += 1
          if (chatReply === 3) {
            return new Promise<Response>((resolve) => {
              pendingReplies.push(() =>
                resolve(
                  json(
                    workoutEnv('Third synthetic run answer.', {
                      dataset_version_id: 'ds_fixture',
                      turn_id: 'tr_live_3',
                    }),
                  ),
                ),
              )
            })
          }
          return json(
            workoutEnv(
              chatReply === 1 ? 'First synthetic run answer.' : 'Second synthetic run answer.',
              { dataset_version_id: 'ds_fixture', turn_id: `tr_live_${chatReply}` },
            ),
          )
        }),
      ],
    })

    const user = userEvent.setup()
    render(<ChatView />)

    await user.type(askBox(), 'Show my last run{Enter}')
    await screen.findByText('First synthetic run answer.')
    expect(scrollIntoViewSpy).toHaveBeenCalledWith({ block: 'end' })

    const toggle = screen.getByRole('button', { name: 'History' })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')

    // Pure Escape close returns focus to the History toggle without scrolling to transcript end.
    await user.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    const searchBox = screen.getByRole('searchbox', { name: 'Search local conversations' })
    await user.click(searchBox)
    expect(searchBox).toHaveFocus()
    scrollIntoViewSpy.mockClear()
    await user.keyboard('{Escape}')
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(toggle).toHaveFocus()
    expect(scrollIntoViewSpy).not.toHaveBeenCalled()

    // Pure toggle close also keeps focus on the toggle without scrolling to transcript end.
    await user.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    scrollIntoViewSpy.mockClear()
    await user.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(toggle).toHaveFocus()
    expect(scrollIntoViewSpy).not.toHaveBeenCalled()

    // Genuine transcript updates while readerIsAtBottom stays true still auto-scroll to the end.
    scrollIntoViewSpy.mockClear()
    await user.type(askBox(), 'Show my pace{Enter}')
    await screen.findByText('Second synthetic run answer.')
    expect(scrollIntoViewSpy).toHaveBeenCalledWith({ block: 'end' })

    // Answer arriving while History is open scrolls on close; a later pure close does not.
    await user.type(askBox(), 'Show my cadence{Enter}')
    await waitFor(() => expect(pendingReplies).toHaveLength(1))
    await user.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    scrollIntoViewSpy.mockClear()
    pendingReplies.shift()?.()
    await screen.findByText('Third synthetic run answer.')
    expect(scrollIntoViewSpy).not.toHaveBeenCalled()
    await user.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(scrollIntoViewSpy).toHaveBeenCalledWith({ block: 'end' })

    await user.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    scrollIntoViewSpy.mockClear()
    await user.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(toggle).toHaveFocus()
    expect(scrollIntoViewSpy).not.toHaveBeenCalled()

    // Selecting another conversation from History closes it and scrolls to transcript end.
    await user.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    const otherRun = await screen.findByRole('button', { name: 'Other run' })
    scrollIntoViewSpy.mockClear()
    await user.click(otherRun)
    await screen.findByText('Other conversation answer.')
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(scrollIntoViewSpy).toHaveBeenCalledWith({ block: 'end' })
  } finally {
    if (originalScrollIntoView) {
      Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', originalScrollIntoView)
    } else {
      Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
    }
  }
})
