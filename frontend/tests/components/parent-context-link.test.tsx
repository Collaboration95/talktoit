import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import { ChatView } from '@/components/chat-view'
import { OpenWorkoutPreview } from '@/lib/workout-navigation'

vi.mock('@/charts/trend-line', () => ({ TrendLine: () => <div data-testid="trend-line" /> }))

const Q1 = 'Show my last 2 workouts from 2026-06-05 to 2026-06-08'
const Q2 = 'Show daily steps from 2026-06-06 to 2026-06-08'
const Q3 = 'Only rides'
const Q4 = 'Compare to previous period'

const recentWorkouts = (turnId: string, resolvedParent?: string, datasetId = 'ds_1') => ({
  template_id: 'recent_workouts',
  data: {
    title: resolvedParent ? 'Recent cycling workouts' : 'Recent workouts',
    limit: 2,
    has_more: false,
    start_date: '2026-06-05',
    end_date: '2026-06-08',
    workouts: [
      {
        workout_id: 1,
        workout_fingerprint: 'a1b2c3d4e5f60708',
        activity_type: 'Cycling',
        date: '2026-06-08T18:00:00+08:00',
        duration_minutes: 120,
        distance_meters: 45000,
        energy_burned_kj: 3800,
        avg_heart_rate: 138,
      },
    ],
  },
  narrative: resolvedParent ? 'Showing 1 matching ride.' : 'Showing 2 recent workouts.',
  metadata: {
    api_version: 'v1' as const,
    provenance: 'deterministic_local' as const,
    dataset_version_id: datasetId,
    turn_id: turnId,
    ...(resolvedParent ? { resolved_parent_turn_id: resolvedParent } : {}),
  },
})

const dailySteps = (turnId: string, resolvedParent?: string, datasetId = 'ds_1') => ({
  template_id: 'trend_chart',
  data: {
    title: 'Steps Trend',
    metric_label: 'Steps',
    metric_unit: 'steps',
    granularity: 'day' as const,
    series: [
      { bucket: '2026-06-06', value: 7600 },
      { bucket: '2026-06-07', value: 5400 },
      { bucket: '2026-06-08', value: 11800 },
    ],
  },
  narrative: 'Steps were recorded on all 3 days.',
  metadata: {
    api_version: 'v1' as const,
    provenance: 'deterministic_local' as const,
    dataset_version_id: datasetId,
    turn_id: turnId,
    ...(resolvedParent ? { resolved_parent_turn_id: resolvedParent } : {}),
  },
})

const comparison = (turnId: string, resolvedParent?: string, datasetId = 'ds_1') => ({
  template_id: 'comparison',
  data: {
    title: 'Measured metric comparison',
    this_period_label: '6–8 Jun 2026',
    last_period_label: '3–5 Jun 2026',
    metrics: [
      {
        label: 'Steps per observed day',
        this_value: 8267,
        last_value: 9403,
        delta: -1137,
        unit: 'steps/day',
        direction: 'down' as const,
      },
    ],
  },
  narrative: 'Steps averaged 8,267 per observed day.',
  metadata: {
    api_version: 'v1' as const,
    provenance: 'deterministic_local' as const,
    dataset_version_id: datasetId,
    turn_id: turnId,
    ...(resolvedParent ? { resolved_parent_turn_id: resolvedParent } : {}),
  },
})

const storedTurn = (
  conversationId: string,
  id: string,
  question: string,
  envelope: Record<string, unknown>,
) => ({
  id,
  conversation_id: conversationId,
  question,
  state: 'completed',
  response_json: JSON.stringify(envelope),
  error_message: null,
})

const mockRect = (top: number, height: number, width = 700): DOMRect => ({
  top,
  bottom: top + height,
  left: 0,
  right: width,
  width,
  height,
  x: 0,
  y: top,
  toJSON: () => ({}),
})

const server = setupServer(
  http.get('/health', () => HttpResponse.json({ status: 'ok' })),
  http.get('/api/conversations', () => HttpResponse.json([])),
  http.get('/api/settings', () =>
    HttpResponse.json({
      dataset: { id: 'ds_1', coverage_start: null, coverage_end: null, counts: {} },
      provider: { provider: 'local', mode: 'local_only' },
      quality: { metric_states: {} },
    }),
  ),
  http.post('/api/conversations', () => HttpResponse.json({ id: 'cv_1' })),
)

beforeAll(() => server.listen())
afterEach(() => {
  server.resetHandlers()
  vi.restoreAllMocks()
})
afterAll(() => server.close())

describe('ChatView parent follow-up context link', () => {
  it('shows Follow-up links only for server-resolved edits in the 4-question flow without nested buttons', async () => {
    const replies = [
      recentWorkouts('tr_1'),
      dailySteps('tr_2'),
      recentWorkouts('tr_3', 'tr_1'),
      comparison('tr_4', 'tr_2'),
    ]
    let call = 0
    server.use(http.post('/api/chat', () => HttpResponse.json(replies[call++]!)))

    const user = userEvent.setup()
    render(<ChatView />)

    await user.type(screen.getByRole('textbox'), Q1)
    await user.click(screen.getByRole('button', { name: 'Ask' }))
    await screen.findByText('Recent workouts')

    await user.type(screen.getByRole('textbox'), Q2)
    await user.click(screen.getByRole('button', { name: 'Ask' }))
    await screen.findByText('Steps were recorded on all 3 days.')

    await user.click(screen.getAllByRole('button', { name: 'Ask about this answer' })[0]!)
    await user.type(screen.getByRole('textbox'), Q3)
    await user.click(screen.getByRole('button', { name: 'Ask' }))
    await screen.findByText('Recent cycling workouts')

    await user.click(screen.getAllByRole('button', { name: 'Ask about this answer' })[1]!)
    await user.type(screen.getByRole('textbox'), Q4)
    await user.click(screen.getByRole('button', { name: 'Ask' }))
    await screen.findByText('Steps averaged 8,267 per observed day.')

    const links = screen.getAllByRole('button', { name: /^Follow-up to/ })
    expect(links).toHaveLength(2)
    expect(screen.getByRole('button', { name: `Follow-up to: ${Q1}` })).toBeVisible()
    expect(screen.getByRole('button', { name: `Follow-up to: ${Q2}` })).toBeVisible()

    // Ensure Show/Hide and Follow-up to are separate sibling controls (no nested buttons).
    for (const link of links) {
      expect(link.closest('button')).toBe(link)
      expect(link.querySelector('button')).toBeNull()
    }

    // Collapsing Q4 keeps its Follow-up to context visible.
    const hideButtons = screen.getAllByRole('button', { name: 'Hide answer details' })
    await user.click(hideButtons[3]!)
    expect(screen.queryByText('Steps averaged 8,267 per observed day.')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: `Follow-up to: ${Q2}` })).toBeVisible()
  })

  it('reveals a collapsed earlier target on reopen, clears sticky UI, preserves state, and restores focus on return', async () => {
    let requestCount = 0
    server.use(
      http.get('/api/conversations', () =>
        HttpResponse.json([
          {
            id: 'cv_reopen',
            dataset_version_id: 'ds_1',
            title: 'Four-question flow',
            created_at: '2026-06-08T00:00:00Z',
            updated_at: '2026-06-08T00:00:00Z',
          },
        ]),
      ),
      http.get('/api/conversations/cv_reopen/turns', () => {
        requestCount += 1
        return HttpResponse.json([
          storedTurn('cv_reopen', 'tr_1', Q1, recentWorkouts('tr_1')),
          storedTurn('cv_reopen', 'tr_2', Q2, dailySteps('tr_2')),
          storedTurn('cv_reopen', 'tr_3', Q3, recentWorkouts('tr_3', 'tr_1')),
          storedTurn('cv_reopen', 'tr_4', Q4, comparison('tr_4', 'tr_2')),
        ])
      }),
    )

    const user = userEvent.setup()
    render(<ChatView />)
    await user.click(await screen.findByRole('button', { name: 'Four-question flow' }))
    await screen.findByText('Steps averaged 8,267 per observed day.')

    // Turns 1–3 start collapsed; Turn 3 still shows its Follow-up link.
    expect(screen.queryByText('Steps were recorded on all 3 days.')).not.toBeInTheDocument()
    const q3Link = screen.getByRole('button', { name: `Follow-up to: ${Q1}` })
    const q4Link = screen.getByRole('button', { name: `Follow-up to: ${Q2}` })
    expect(q3Link).toBeVisible()
    expect(q4Link).toBeVisible()

    // Keep an unsent draft and mock sticky composer geometry to verify scroll clearance.
    const composer = screen.getByRole('textbox')
    await user.type(composer, 'unsent draft')
    const scrollBy = vi.fn()
    Object.defineProperty(window, 'scrollBy', { configurable: true, value: scrollBy })
    const composerBar = screen.getByTestId('composer-bar')
    vi.spyOn(composerBar, 'getBoundingClientRect').mockReturnValue(mockRect(560, 140, 800))
    const origGetComputedStyle = window.getComputedStyle
    vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => {
      if (el === composerBar) {
        return { ...origGetComputedStyle(el, pseudo), position: 'sticky' } as CSSStyleDeclaration
      }
      return origGetComputedStyle(el, pseudo)
    })

    const q2Question = screen.getByText(Q2, { selector: 'p' })
    const q2Frame = q2Question.closest('[class*="rounded-xl"]') as HTMLElement
    vi.spyOn(q2Frame, 'getBoundingClientRect').mockReturnValue(mockRect(-220, 80))

    const requestsBefore = requestCount
    const hrefBefore = window.location.href
    const historyLenBefore = window.history.length

    // Keyboard activation on Q4's Follow-up link expands and focuses collapsed Q2.
    q4Link.focus()
    await user.keyboard('{Enter}')
    expect(await screen.findByText('Steps were recorded on all 3 days.')).toBeVisible()
    expect(document.activeElement).toBe(q2Question)
    expect(q2Frame).toHaveAttribute('data-parent-jump-target', 'true')
    expect(scrollBy).toHaveBeenCalledWith(0, -236)

    // Mock Q4 landing behind the sticky composer so return must scroll clear of it.
    const q4Frame = q4Link.closest('[class*="rounded-xl"]') as HTMLElement
    vi.spyOn(q4Frame, 'getBoundingClientRect').mockReturnValue(mockRect(520, 90))

    const backButton = screen.getByRole('button', { name: `Back to follow-up: ${Q4}` })
    backButton.focus()
    await user.keyboard('{Enter}')

    expect(document.activeElement).toBe(q4Link)
    expect(q2Frame).not.toHaveAttribute('data-parent-jump-target')
    expect(scrollBy).toHaveBeenLastCalledWith(0, 504)
    expect(composer).toHaveValue('unsent draft')
    expect(screen.queryByText(/Following up on:/i)).not.toBeInTheDocument()
    expect(requestCount).toBe(requestsBefore)
    expect(window.location.href).toBe(hrefBefore)
    expect(window.history.length).toBe(historyLenBefore)

    // Jumping from collapsed Q3 to collapsed Q1 and returning restores focus specifically to Q3.
    await user.click(q3Link)
    expect(await screen.findByText('Recent workouts')).toBeVisible()
    expect(document.activeElement).toBe(screen.getByText(Q1, { selector: 'p' }))
    await user.click(screen.getByRole('button', { name: `Back to follow-up: ${Q3}` }))
    expect(document.activeElement).toBe(q3Link)
  })

  it('never infers parentage from requested parent_turn_id and omits unproven links on reopen', async () => {
    const replies = [recentWorkouts('tr_1'), dailySteps('tr_2')]
    let idx = 0
    server.use(
      http.post('/api/chat', () => HttpResponse.json(replies[idx++]!)),
      http.get('/api/conversations', () =>
        HttpResponse.json([
          {
            id: 'cv_negative',
            dataset_version_id: 'ds_1',
            title: 'Negative cases',
            created_at: '2026-06-08T00:00:00Z',
            updated_at: '2026-06-08T00:00:00Z',
          },
        ]),
      ),
      http.get('/api/conversations/cv_negative/turns', () =>
        HttpResponse.json([
          storedTurn('cv_negative', 'tr_1', 'Steps', dailySteps('tr_stale')), // row mismatch
          storedTurn('cv_negative', 'tr_2', 'Steps', dailySteps('tr_2')),
          storedTurn('cv_negative', 'tr_3', 'By week', dailySteps('tr_3', 'tr_1')), // parent mismatch
          storedTurn('cv_negative', 'tr_4', Q4, comparison('tr_4', 'tr_2')), // duplicate label
        ]),
      ),
    )

    const user = userEvent.setup()
    render(<ChatView />)

    // Live request with explicit parent_turn_id but no resolved_parent_turn_id in response -> NO link.
    await user.type(screen.getByRole('textbox'), Q1)
    await user.click(screen.getByRole('button', { name: 'Ask' }))
    await screen.findByText('Recent workouts')
    await user.click(screen.getByRole('button', { name: 'Ask about this answer' }))
    await user.type(screen.getByRole('textbox'), Q2)
    await user.click(screen.getByRole('button', { name: 'Ask' }))
    await screen.findByText('Steps were recorded on all 3 days.')
    expect(screen.queryByRole('button', { name: /^Follow-up to/ })).not.toBeInTheDocument()

    // Reopen negative-case transcript: tr_3's link is omitted; tr_4's link disambiguates duplicate "Steps".
    await user.click(await screen.findByRole('button', { name: 'Negative cases' }))
    await screen.findByText('Steps averaged 8,267 per observed day.')
    const links = screen.getAllByRole('button', { name: /^Follow-up to/ })
    expect(links).toHaveLength(1)
    expect(links[0]).toHaveTextContent('Follow-up to question 2: Steps')
  })

  it('preserves an active selected-parent banner and unsent draft across Tab-driven round trip and renders both links on chained targets', async () => {
    let requestCount = 0
    server.use(
      http.get('/api/conversations', () =>
        HttpResponse.json([
          {
            id: 'cv_banner',
            dataset_version_id: 'ds_1',
            title: 'Selected parent round trip',
            created_at: '2026-06-08T00:00:00Z',
            updated_at: '2026-06-08T00:00:00Z',
          },
        ]),
      ),
      http.get('/api/conversations/cv_banner/turns', () => {
        requestCount += 1
        return HttpResponse.json([
          storedTurn('cv_banner', 'tr_1', Q1, recentWorkouts('tr_1')),
          storedTurn('cv_banner', 'tr_2', Q2, dailySteps('tr_2')),
          storedTurn('cv_banner', 'tr_3', Q3, recentWorkouts('tr_3', 'tr_1')),
          storedTurn('cv_banner', 'tr_4', Q4, comparison('tr_4', 'tr_2')),
          storedTurn('cv_banner', 'tr_5', 'By week', dailySteps('tr_5', 'tr_3')),
        ])
      }),
    )

    const user = userEvent.setup()
    render(<ChatView />)
    await user.click(await screen.findByRole('button', { name: 'Selected parent round trip' }))
    await screen.findByText('Steps were recorded on all 3 days.')

    // Select a different answer (Q5) as the active follow-up parent and enter an unsent draft.
    await user.click(screen.getByRole('button', { name: 'Ask about this answer' }))
    expect(screen.getByText('Following up on: By week')).toBeVisible()
    const composer = screen.getByRole('textbox')
    await user.type(composer, 'distinct unsent draft')

    const requestsBefore = requestCount
    const q4Link = screen.getByRole('button', { name: `Follow-up to: ${Q2}` })
    await user.click(q4Link)

    const q2Question = screen.getByText(Q2, { selector: 'p' })
    expect(document.activeElement).toBe(q2Question)

    // Reach Back naturally via Tab (Hide -> Back) without programmatically focusing it.
    await user.tab()
    expect(document.activeElement).toHaveAccessibleName('Hide answer details')
    await user.tab()
    const backBtn = screen.getByRole('button', { name: `Back to follow-up: ${Q4}` })
    expect(document.activeElement).toBe(backBtn)

    await user.keyboard('{Enter}')
    expect(document.activeElement).toBe(q4Link)
    expect(screen.getByText('Following up on: By week')).toBeVisible()
    expect(composer).toHaveValue('distinct unsent draft')
    expect(requestCount).toBe(requestsBefore)

    // Chained follow-up target (Q3 is a follow-up to Q1 and parent of Q5) renders both sibling links cleanly.
    const q5Link = screen.getByRole('button', { name: `Follow-up to: ${Q3}` })
    await user.click(q5Link)
    const q3ParentLink = screen.getByRole('button', { name: `Follow-up to: ${Q1}` })
    const q3BackLink = screen.getByRole('button', { name: 'Back to follow-up: By week' })
    expect(q3ParentLink).toBeVisible()
    expect(q3BackLink).toBeVisible()
    expect(q3ParentLink.parentElement).toBe(q3BackLink.parentElement)
    expect(q3ParentLink.contains(q3BackLink)).toBe(false)
    expect(q3BackLink.contains(q3ParentLink)).toBe(false)
  })

  it('supports in-transcript parent jump on earlier-import read-only chats without sending, extra requests, or wrong-import workout opens', async () => {
    let turnsRequests = 0
    let chatPosts = 0
    const openWorkout = vi.fn()
    server.use(
      http.get('/api/settings', () =>
        HttpResponse.json({
          dataset: { id: 'ds_active', coverage_start: null, coverage_end: null, counts: {} },
          provider: { provider: 'local', mode: 'local_only' },
          quality: { metric_states: {} },
        }),
      ),
      http.get('/api/conversations', () =>
        HttpResponse.json([
          {
            id: 'cv_earlier',
            dataset_version_id: 'ds_old',
            title: 'Earlier import history',
            created_at: '2026-05-01T00:00:00Z',
            updated_at: '2026-05-01T00:00:00Z',
          },
        ]),
      ),
      http.get('/api/conversations/cv_earlier/turns', () => {
        turnsRequests += 1
        return HttpResponse.json([
          storedTurn('cv_earlier', 'tr_1', Q1, recentWorkouts('tr_1', undefined, 'ds_old')),
          storedTurn('cv_earlier', 'tr_2', Q3, recentWorkouts('tr_2', 'tr_1', 'ds_old')),
          storedTurn('cv_earlier', 'tr_3', Q4, comparison('tr_3', 'tr_1', 'ds_other')),
        ])
      }),
      http.post('/api/chat', () => {
        chatPosts += 1
        return HttpResponse.json(recentWorkouts('tr_unexpected', undefined, 'ds_active'))
      }),
    )

    const user = userEvent.setup()
    render(
      <OpenWorkoutPreview.Provider value={openWorkout}>
        <ChatView />
      </OpenWorkoutPreview.Provider>,
    )

    // Hold a draft in the fresh chat before switching into the earlier-import transcript.
    await user.type(await screen.findByRole('textbox'), 'draft for active import')
    await user.click(await screen.findByRole('button', { name: 'Earlier import history' }))
    await screen.findByText('Earlier import · Read-only')

    // Read-only transcript has no composer and no follow-up action, while preserving held draft.
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Ask about this answer' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Use draft in new chat' })).toBeVisible()

    // Only tr_2 (same ds_old) gets a Follow-up link; tr_3 (ds_other) is omitted.
    const links = screen.getAllByRole('button', { name: /^Follow-up to/ })
    expect(links).toHaveLength(1)
    const jumpLink = screen.getByRole('button', { name: `Follow-up to: ${Q1}` })

    const requestsBefore = turnsRequests
    await user.click(jumpLink)

    // Parent turn expands without extra fetches, moves focus, and disables wrong-import workout links.
    expect(turnsRequests).toBe(requestsBefore)
    expect(chatPosts).toBe(0)
    expect(screen.getByText('Recent workouts')).toBeVisible()
    expect(document.activeElement).toBe(screen.getByText(Q1, { selector: 'p' }))
    expect(screen.queryByRole('button', { name: /Open workout details/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /Cycling/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Ask about this answer' })).not.toBeInTheDocument()
    expect(openWorkout).not.toHaveBeenCalled()

    // Keyboard return via Tab -> Back restores focus to the origin link with held draft intact.
    await user.tab()
    expect(document.activeElement).toHaveAccessibleName('Hide answer details')
    await user.tab()
    const backBtn = screen.getByRole('button', { name: `Back to follow-up: ${Q3}` })
    expect(document.activeElement).toBe(backBtn)
    await user.keyboard('{Enter}')
    expect(document.activeElement).toBe(jumpLink)
    expect(turnsRequests).toBe(requestsBefore)
    expect(chatPosts).toBe(0)

    // Recovering the held draft leaves read-only mode and clears jump state.
    await user.click(screen.getByRole('button', { name: 'Use draft in new chat' }))
    expect(await screen.findByRole('textbox')).toHaveValue('draft for active import')
    expect(screen.queryByRole('button', { name: /^Back to follow-up/ })).not.toBeInTheDocument()
  })

  it('preserves matching parent links in legacy history without dataset_version_id and rejects untrimmed conversation datasets', async () => {
    server.use(
      http.get('/api/conversations', () =>
        HttpResponse.json([
          {
            id: 'cv_legacy',
            title: 'Legacy history',
            created_at: '2026-06-08T00:00:00Z',
            updated_at: '2026-06-08T00:00:00Z',
          },
          {
            id: 'cv_untrimmed',
            dataset_version_id: ' ds_1 ',
            title: 'Untrimmed dataset history',
            created_at: '2026-06-08T00:00:00Z',
            updated_at: '2026-06-08T00:00:00Z',
          },
        ]),
      ),
      http.get('/api/conversations/cv_legacy/turns', () =>
        HttpResponse.json([
          storedTurn('cv_legacy', 'tr_1', Q1, recentWorkouts('tr_1')),
          storedTurn('cv_legacy', 'tr_2', Q3, recentWorkouts('tr_2', 'tr_1')),
        ]),
      ),
      http.get('/api/conversations/cv_untrimmed/turns', () =>
        HttpResponse.json([
          storedTurn('cv_untrimmed', 'tr_1', Q1, recentWorkouts('tr_1')),
          storedTurn('cv_untrimmed', 'tr_2', Q3, recentWorkouts('tr_2', 'tr_1')),
        ]),
      ),
    )

    const user = userEvent.setup()
    render(<ChatView />)

    await user.click(await screen.findByRole('button', { name: 'Legacy history' }))
    await screen.findByText('Recent cycling workouts')
    expect(screen.getByRole('button', { name: `Follow-up to: ${Q1}` })).toBeVisible()

    await user.click(screen.getByRole('button', { name: 'Untrimmed dataset history' }))
    await screen.findByText('Recent cycling workouts')
    expect(screen.queryByRole('button', { name: /^Follow-up to/ })).not.toBeInTheDocument()
  })
})
