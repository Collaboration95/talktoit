import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import { App } from '@/app'
import type { StoredTurn } from '@/api/conversations'
import type { ChatEnvelope, FollowupSuggestion } from '@/types/templates'

vi.mock('@/charts/route-explorer', () => ({ default: () => <div data-testid="route-explorer" /> }))

const DS_A = 'ds_alpha'
const Q_RUN = 'Show my last run'
const SEED = 'Show my last workout'
const CONVS = '/api/conversations'
const RUN_TURNS = '/api/conversations/cv_runs/turns'
const COV = { coverage_start: '2026-01-01', coverage_end: '2026-08-31' }
const json = HttpResponse.json
const err500 = () => json({ detail: 'Unavailable' }, { status: 500 })

const answer = (
  turn_id: string,
  narrative: string,
  followup_suggestions?: FollowupSuggestion[],
  dataset_version_id: string = DS_A,
): ChatEnvelope => ({
  template_id: 'ranked_list',
  data: { title: 'Workouts', rows: [{ rank: 1, label: 'Aug 30', value: 8, unit: 'km' }] },
  narrative,
  metadata: {
    api_version: 'v1',
    provenance: 'deterministic_local',
    dataset_version_id,
    turn_id,
    ...(followup_suggestions ? { followup_suggestions } : {}),
  },
})
const turn = (
  id: string,
  question: string,
  env: ChatEnvelope | string | null,
  state: StoredTurn['state'] = 'completed',
): StoredTurn => ({
  id,
  question,
  state,
  response_json: typeof env === 'string' ? env : env ? JSON.stringify(env) : null,
  error_message: state === 'failed' ? 'Failed.' : null,
})
const conv = (id: string, title: string) => ({
  id,
  title,
  dataset_version_id: DS_A,
  created_at: '2026-08-31T10:00:00Z',
  updated_at: '2026-08-31T10:00:00Z',
})

const CV_RUNS = conv('cv_runs', 'Morning runs')
const CV_BIKE = conv('cv_bike', 'Evening bike')
// Cached metadata carries a stale turn_id so authoritative row IDs are verified.
const RUN_TURN = turn('tr_run_1', Q_RUN, answer('tr_cached_stale', 'Last run 8 km.'))
const BIKE_TURN = turn('tr_bike_1', 'Show my last ride', answer('tr_bike_1', 'Last ride 24 km.'))
const FRESH_TURN = turn('tr_run_2', 'Weekly steps', answer('tr_run_2', 'Fresh turn answer.'))
const FALLBACK_ENV: ChatEnvelope = {
  ...answer('tr_run_1', ''),
  template_id: 'fallback',
  data: { question: Q_RUN, table: null, text: 'Unsupported.', reason: 'unsupported' },
}

function gate() {
  let hit!: (signal: AbortSignal) => void
  let release!: () => void
  const ready = new Promise<AbortSignal>((r) => {
    hit = r
  })
  const wait = new Promise<void>((r) => {
    release = r
  })
  return {
    entered: () => act(() => ready),
    finish: () => act(async () => release()),
    enter(signal: AbortSignal) {
      hit(signal)
      return wait
    },
  }
}

type Gate = ReturnType<typeof gate>
const initState = () => ({
  datasetId: DS_A as string | null,
  conversations: [CV_RUNS, CV_BIKE],
  submitted: [] as Record<string, unknown>[],
  statusCalls: 0,
  turnsCalls: 0,
  runsGate: null as Gate | null,
  chatGate: null as Gate | null,
})
let state = initState()
const patch = (p: Partial<typeof state>) => () => Object.assign(state, p)

const server = setupServer(
  http.get('/health', () => json({ status: 'ok' })),
  http.get('/api/diagnostics', () =>
    json({ total_events: 0, by_category: {}, cache: { hits: 0, misses: 0, hit_rate: null } }),
  ),
  http.get('/api/diagnostics/events', () => json({ count: 0, events: [] })),
  http.get('/api/settings', () => {
    const on = state.datasetId !== null
    return json({
      dataset: on ? { id: state.datasetId, ...COV, counts: { workouts: 12 } } : null,
      provider: { provider: 'local', mode: 'local_only' },
      quality: { metric_states: on ? { workouts: 'available', steps: 'available' } : {} },
    })
  }),
  http.get('/api/status', () => {
    state.statusCalls += 1
    const id = state.datasetId
    return json({
      readiness: id ? 'ready' : 'no_active_import',
      dataset: id ? { id, ...COV } : null,
    })
  }),
  http.get(CONVS, () => json(state.conversations)),
  http.get(`${CONVS}/:id/turns`, async ({ params, request }) => {
    state.turnsCalls += 1
    if (!state.conversations.some((c) => c.id === params['id'])) return json([])
    if (params['id'] === CV_RUNS.id && state.runsGate) await state.runsGate.enter(request.signal)
    return json(params['id'] === CV_RUNS.id ? [RUN_TURN] : [BIKE_TURN])
  }),
  http.post(CONVS, () => json({ id: 'cv_new' })),
  http.delete(`${CONVS}/:id`, ({ params }) => {
    state.conversations = state.conversations.filter((c) => c.id !== params['id'])
    return new HttpResponse(null, { status: 204 })
  }),
  http.post('/api/chat', async ({ request }) => {
    state.submitted.push((await request.json()) as Record<string, unknown>)
    if (state.chatGate) await state.chatGate.enter(request.signal)
    return json(answer('tr_reply', 'Reply ready.'))
  }),
)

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
afterEach(() => {
  state = initState()
  vi.restoreAllMocks()
  server.resetHandlers()
  window.history.replaceState({}, '', '/')
})
afterAll(() => {
  server.close()
  HTMLDialogElement.prototype.showModal = originalShowModal
  HTMLDialogElement.prototype.close = originalClose
})

const composer = () =>
  screen.getByRole('textbox', { name: 'Ask a question about your health data' })
const btn = (name: string | RegExp) => screen.getByRole('button', { name })
const findBtn = (name: string | RegExp) => screen.findByRole('button', { name })
const queryBtn = (name: string) => screen.queryByRole('button', { name })
const diagReady = () => screen.findByRole('heading', { name: 'Local diagnostics' })
const typeDraft = (value: string) => fireEvent.change(composer(), { target: { value } })
const popTo = (search: string) =>
  act(() => {
    window.history.pushState({}, '', search)
    window.dispatchEvent(new PopStateEvent('popstate'))
  })

async function openRunFollowUpAndLeave(draft = '') {
  const view = render(<App />, { reactStrictMode: true })
  fireEvent.click(await findBtn(CV_RUNS.title))
  await screen.findByText('Last run 8 km.')
  expect(composer()).toHaveAttribute('placeholder', 'Ask about your health data…')
  fireEvent.click(btn('Ask about this answer'))
  expect(screen.getByText(`Following up on: ${Q_RUN}`)).toBeVisible()
  expect(composer()).toHaveAttribute('placeholder', 'Ask a follow-up…')
  if (draft) typeDraft(draft)
  fireEvent.click(btn('Diagnostics'))
  await diagReady()
  return view
}

async function submit(text?: string) {
  if (text !== undefined) typeDraft(text)
  fireEvent.click(btn(/^Ask$/))
  await screen.findByText('Reply ready.')
}

const expectNoStorage = () => {
  expect([localStorage.length, sessionStorage.length]).toEqual([0, 0])
  expect(history.state).toEqual({})
}
const envMeta = (turn_id: string | null, dataset_version_id: string | null) => ({
  api_version: 'v1' as const,
  provenance: 'deterministic_local' as const,
  dataset_version_id,
  turn_id,
})

describe('App chat continuity', () => {
  it('restores authoritative parent, fresh answer, and exact draft across tabs and popstate', async () => {
    const draft = '  Compare pace\n  by week  '
    await openRunFollowUpAndLeave(draft)
    expect(location.search).toBe('?tab=diagnostics')
    expect(history.state).toEqual({})
    expect([localStorage.length, sessionStorage.length]).toEqual([0, 0])
    const freshTurns = vi.fn(() => json([RUN_TURN, FRESH_TURN]))
    server.use(http.get(RUN_TURNS, freshTurns))
    fireEvent.click(btn('Chat'))
    await screen.findByText('Fresh turn answer.')
    expect(btn(CV_RUNS.title)).toHaveAttribute('aria-current', 'true')
    expect(screen.getByText(`Following up on: ${Q_RUN}`)).toBeVisible()
    expect(composer()).toHaveValue(draft)
    expect(state.statusCalls).toBe(1)
    expect(freshTurns).toHaveBeenCalledTimes(1)
    popTo('?tab=diagnostics')
    await diagReady()
    popTo('?tab=chat')
    await screen.findByText('Fresh turn answer.')
    expect(composer()).toHaveValue(draft)
    await submit()
    expect(state.submitted).toEqual([
      { question: draft.trim(), conversation_id: CV_RUNS.id, parent_turn_id: RUN_TURN.id },
    ])
  })

  it.each<[string, StoredTurn[]]>([
    ['missing', [FRESH_TURN]],
    ['failed', [turn(RUN_TURN.id, Q_RUN, null, 'failed'), FRESH_TURN]],
    ['fallback', [turn(RUN_TURN.id, Q_RUN, FALLBACK_ENV), FRESH_TURN]],
    ['malformed', [turn(RUN_TURN.id, Q_RUN, '{bad'), FRESH_TURN]],
  ])('drops stale parent on return when fresh rows have a %s parent', async (_, rows) => {
    const draft = '  Check pace details  '
    await openRunFollowUpAndLeave(draft)
    server.use(http.get(RUN_TURNS, () => json(rows)))
    fireEvent.click(btn('Chat'))
    await screen.findByText('Fresh turn answer.')
    expect(btn(CV_RUNS.title)).toHaveAttribute('aria-current', 'true')
    expect(composer()).toHaveValue(draft)
    expect(composer()).toHaveAttribute('placeholder', 'Ask about your health data…')
    expect(screen.queryByText(/Following up on:/)).toBeNull()
    await submit()
    expect(state.submitted).toEqual([{ question: draft.trim(), conversation_id: CV_RUNS.id }])
  })

  it.each<[string, () => unknown]>([
    ['identical dates with changed ID', patch({ datasetId: 'ds_beta' })],
    ['removed conversation', patch({ conversations: [CV_BIKE] })],
    ['unavailable history', () => server.use(http.get(CONVS, err500))],
    [
      'archived conversation',
      () => server.use(http.get(CONVS, () => json([{ ...CV_RUNS, archived: 1 }]))),
    ],
    [
      'turn from another chat',
      () =>
        server.use(http.get(RUN_TURNS, () => json([{ ...RUN_TURN, conversation_id: CV_BIKE.id }]))),
    ],
    ['duplicate turn ids', () => server.use(http.get(RUN_TURNS, () => json([RUN_TURN, RUN_TURN])))],
    ['empty turns', () => server.use(http.get(RUN_TURNS, () => json([])))],
    ['unavailable turns', () => server.use(http.get(RUN_TURNS, err500))],
    ['unavailable status', () => server.use(http.get('/api/status', err500))],
  ])('keeps exact draft standalone on %s and sends to a new chat', async (_, mutate) => {
    const draft = '  Keep standalone draft  '
    await openRunFollowUpAndLeave(draft)
    mutate()
    fireEvent.click(btn('Chat'))
    await screen.findByText(/Your draft was kept as a new question\./)
    expect(composer()).toHaveValue(draft)
    expect(screen.queryByText(Q_RUN)).toBeNull()
    expect(screen.queryByText(/Following up on:/)).toBeNull()
    await submit()
    expect(state.submitted).toEqual([{ question: draft.trim(), conversation_id: 'cv_new' }])
  })

  it('keeps exact draft editable and blocks sending on deactivated dataset until an import returns', async () => {
    const draft = '  Keep standalone draft  '
    await openRunFollowUpAndLeave(draft)
    state.datasetId = null
    fireEvent.click(btn('Chat'))
    await screen.findByText(/Your draft was kept as a new question\./)
    expect(composer()).toHaveValue(draft)
    expect(composer()).toBeEnabled()
    expect(screen.queryByText(Q_RUN)).toBeNull()
    expect(screen.queryByText(/Following up on:/)).toBeNull()
    expect(btn(/^Ask$/)).toBeDisabled()
    expect(await findBtn('Open Settings to import')).toBeVisible()
    fireEvent.keyDown(composer(), { key: 'Enter' })
    expect(state.submitted).toEqual([])

    fireEvent.click(btn('Diagnostics'))
    await diagReady()
    state.datasetId = 'ds_beta'
    fireEvent.click(btn('Chat'))
    await findBtn(SEED)
    expect(composer()).toHaveValue(draft)
    expect(btn(/^Ask$/)).toBeEnabled()
    await submit()
    expect(state.submitted).toEqual([{ question: draft.trim(), conversation_id: 'cv_new' }])
  })

  it.each<[string, () => unknown, string | undefined, string]>([
    ['typing', () => typeDraft('  Typed first  '), undefined, 'cv_new'],
    ['New conversation', () => fireEvent.click(btn('New conversation')), 'Brand new', 'cv_new'],
    [
      'explicit selection',
      async () => {
        fireEvent.click(await findBtn(CV_BIKE.title))
        await screen.findByText('Last ride 24 km.')
      },
      'How far?',
      CV_BIKE.id,
    ],
    [
      'deletion',
      async () => {
        vi.spyOn(window, 'confirm').mockReturnValue(true)
        fireEvent.click(await findBtn(`Actions for ${CV_RUNS.title}`))
        fireEvent.click(btn(`Delete ${CV_RUNS.title}`))
        await waitFor(() => expect(queryBtn(CV_RUNS.title)).toBeNull())
      },
      'After delete',
      'cv_new',
    ],
  ])('lets %s win over held resume turns', async (_, compete, nextQ, convId) => {
    await openRunFollowUpAndLeave('Old draft')
    const turns = gate()
    state.runsGate = turns
    fireEvent.click(btn('Chat'))
    await turns.entered()
    await compete()
    await turns.finish()
    expect(composer()).toHaveValue(nextQ === undefined ? '  Typed first  ' : '')
    if (convId === CV_BIKE.id) expect(btn(CV_BIKE.title)).toHaveAttribute('aria-current', 'true')
    await submit(nextQ)
    expect(screen.queryByText(Q_RUN)).toBeNull()
    expect(screen.queryByText(/Following up on:/)).toBeNull()
    expect(state.submitted).toEqual([{ question: nextQ ?? 'Typed first', conversation_id: convId }])
  })

  it('keeps the pending follow-up when archiving a different chat', async () => {
    server.use(
      http.post(`${CONVS}/cv_bike/archive`, () => {
        state.conversations = [CV_RUNS]
        return json({ ok: true })
      }),
    )
    await openRunFollowUpAndLeave('Compare my runs')
    const turns = gate()
    state.runsGate = turns
    fireEvent.click(btn('Chat'))
    const signal = await turns.entered()
    fireEvent.click(btn(`Actions for ${CV_BIKE.title}`))
    fireEvent.click(btn(`Archive ${CV_BIKE.title}`))
    await waitFor(() => expect(queryBtn(CV_BIKE.title)).toBeNull())
    await turns.finish()
    expect(signal.aborted).toBe(false)
    expect(await screen.findByText(`Following up on: ${Q_RUN}`)).toBeVisible()
    expect(composer()).toHaveValue('Compare my runs')
    expect(btn(CV_RUNS.title)).toHaveAttribute('aria-current', 'true')
  })

  it.each(['history', 'turns'])(
    'keeps resuming while browsing Archived during a slow %s read',
    async (step) => {
      await openRunFollowUpAndLeave('Keep the follow-up')
      const held = gate()
      if (step === 'turns') state.runsGate = held
      server.use(
        http.get(CONVS, async ({ request }) => {
          if (new URL(request.url).searchParams.has('archived')) return json([])
          if (step === 'history') await held.enter(request.signal)
          return json(state.conversations)
        }),
      )
      fireEvent.click(btn('Chat'))
      const signal = await held.entered()
      fireEvent.click(btn('Archived'))
      await screen.findByText('No archived conversations.')
      await held.finish()
      expect(signal.aborted).toBe(false)
      expect(await screen.findByText(`Following up on: ${Q_RUN}`)).toBeVisible()
      expect(composer()).toHaveValue('Keep the follow-up')
      expect(screen.getByText('No archived conversations.')).toBeVisible()
      expect(queryBtn(CV_RUNS.title)).toBeNull()
    },
  )

  it('lets a seed submit win over held resume turns', async () => {
    await openRunFollowUpAndLeave()
    const turns = gate()
    const chat = gate()
    state.runsGate = turns
    state.chatGate = chat
    fireEvent.click(btn('Chat'))
    await turns.entered()
    fireEvent.click(await findBtn(SEED))
    await chat.entered()
    await turns.finish()
    await chat.finish()
    await screen.findByText('Reply ready.')
    expect(screen.queryByText(Q_RUN)).toBeNull()
    expect(screen.queryByText(/Following up on:/)).toBeNull()
    expect(state.submitted).toEqual([{ question: SEED, conversation_id: 'cv_new' }])
  })

  it('keeps an unsent draft when a starter is attempted during held resume turns', async () => {
    await openRunFollowUpAndLeave('Old draft')
    const turns = gate()
    state.runsGate = turns
    fireEvent.click(btn('Chat'))
    await turns.entered()
    const starter = await findBtn(SEED)
    expect(starter).toBeDisabled()
    fireEvent.click(starter)
    expect(composer()).toHaveValue('Old draft')
    expect(state.submitted).toEqual([])
    await turns.finish()
    expect(await screen.findByText(`Following up on: ${Q_RUN}`)).toBeVisible()
    expect(composer()).toHaveValue('Old draft')
    expect(state.submitted).toEqual([])
  })

  it('makes no extra status or turns calls on fresh and draft-only round-trips', async () => {
    render(<App />)
    await findBtn(SEED)
    for (const draft of ['', '  Draft only\nline 2  ']) {
      if (draft) typeDraft(draft)
      fireEvent.click(btn('Diagnostics'))
      await diagReady()
      fireEvent.click(btn('Chat'))
      await findBtn(SEED)
    }
    expect(composer()).toHaveValue('  Draft only\nline 2  ')
    expect([state.statusCalls, state.turnsCalls]).toEqual([0, 0])
    await submit()
    expect(state.submitted).toEqual([{ question: 'Draft only\nline 2', conversation_id: 'cv_new' }])
  })

  it('does not replay held resume after popstate leave or unmount into a fresh App', async () => {
    const view = await openRunFollowUpAndLeave('Draft before unmount')
    const turns = gate()
    state.runsGate = turns
    popTo('?tab=chat')
    const signal = await turns.entered()
    popTo('?tab=diagnostics')
    expect(signal.aborted).toBe(true)
    await diagReady()
    view.unmount()
    await turns.finish()
    state = initState()
    window.history.replaceState({}, '', '/')
    render(<App />)
    await findBtn(CV_RUNS.title)
    await findBtn(SEED)
    expect(composer()).toHaveValue('')
    expect(btn(CV_RUNS.title)).not.toHaveAttribute('aria-current')
    expect(screen.queryByText(Q_RUN)).toBeNull()
    expect([state.statusCalls, state.turnsCalls]).toEqual([0, 0])
  })

  it('aborts a sent follow-up on leave without replaying it or reusing its parent', async () => {
    await openRunFollowUpAndLeave('Ask once')
    fireEvent.click(btn('Chat'))
    await screen.findByText(`Following up on: ${Q_RUN}`)
    const chat = gate()
    state.chatGate = chat
    fireEvent.click(btn('Ask'))
    const signal = await chat.entered()
    fireEvent.click(btn('Diagnostics'))
    await diagReady()
    expect(signal.aborted).toBe(true)
    await chat.finish()
    fireEvent.click(btn('Chat'))
    await screen.findByText('Last run 8 km.')
    expect(composer()).toHaveValue('')
    expect(screen.queryByText(/Following up on:/)).toBeNull()
    expect(screen.queryByText('Reply ready.')).toBeNull()
    expect(state.submitted).toEqual([
      { question: 'Ask once', conversation_id: CV_RUNS.id, parent_turn_id: RUN_TURN.id },
    ])
  })

  it.each(['Clear', 'Ask about this answer'])(
    'lets %s cancel a pending history switch',
    async (action) => {
      const turns = gate()
      state.runsGate = turns
      render(<App />)
      fireEvent.click(await findBtn(CV_BIKE.title))
      await screen.findByText('Last ride 24 km.')
      if (action === 'Clear') fireEvent.click(btn('Ask about this answer'))
      typeDraft('Keep this question')
      fireEvent.click(btn(CV_RUNS.title))
      await turns.entered()
      fireEvent.click(btn(action))
      await turns.finish()
      expect(composer()).toHaveFocus()
      expect(composer()).toHaveValue('Keep this question')
      expect(composer()).toHaveAttribute(
        'placeholder',
        action === 'Clear' ? 'Ask about your health data…' : 'Ask a follow-up…',
      )
      expect(btn(CV_BIKE.title)).toHaveAttribute('aria-current', 'true')
      await submit()
      expect(state.submitted).toEqual([
        {
          question: 'Keep this question',
          conversation_id: CV_BIKE.id,
          ...(action === 'Clear' ? {} : { parent_turn_id: BIKE_TURN.id }),
        },
      ])
    },
  )

  it('lets a freshly typed draft beat a late manually selected history load', async () => {
    const turns = gate()
    state.runsGate = turns
    render(<App />)
    fireEvent.click(await findBtn(CV_RUNS.title))
    await turns.entered()
    const draft = '  Freshly typed draft  '
    typeDraft(draft)
    await turns.finish()
    expect(composer()).toHaveValue(draft)
    expect(screen.queryByText('Last run 8 km.')).toBeNull()
    expect(btn(CV_RUNS.title)).not.toHaveAttribute('aria-current')
    await submit()
    expect(state.submitted).toEqual([{ question: draft.trim(), conversation_id: 'cv_new' }])
  })

  it('restores follow-up suggestions on empty tab return, preserves picked draft, and drops stale hints', async () => {
    const hints = ['Only runs', 'Only rides'] as FollowupSuggestion[]
    const roundTrip = async (beforeReturn?: () => void) => {
      fireEvent.click(btn('Diagnostics'))
      await diagReady()
      beforeReturn?.()
      fireEvent.click(btn('Chat'))
    }
    const labels = () =>
      within(screen.getByRole('group', { name: 'Follow-up suggestions' }))
        .getAllByRole('button')
        .map((b) => b.textContent)
    server.use(
      http.get(RUN_TURNS, () =>
        json([
          turn('tr_stale', 'Cached', answer('tr_other', 'Cached.', ['By week'])),
          turn('tr_run_1', Q_RUN, answer('tr_run_1', 'Last run 8 km.', hints)),
        ]),
      ),
    )
    render(<App />, { reactStrictMode: true })
    fireEvent.click(await findBtn(CV_RUNS.title))
    await screen.findByText('Last run 8 km.')
    fireEvent.click(btn('Show answer details'))
    const ask = screen.getAllByRole('button', { name: 'Ask about this answer' })
    fireEvent.click(ask[0]!)
    expect(screen.queryByRole('group', { name: 'Follow-up suggestions' })).toBeNull()
    expect(composer()).toHaveAttribute('placeholder', 'Ask a follow-up…')
    fireEvent.click(ask[1]!)
    expect(labels()).toEqual(hints)

    await roundTrip(() => expect([localStorage.length, sessionStorage.length]).toEqual([0, 0]))
    await screen.findByText(`Following up on: ${Q_RUN}`)
    expect(composer()).toHaveAttribute('placeholder', 'Ask a follow-up…')
    expect(labels()).toEqual(hints)

    fireEvent.click(btn('Only runs'))
    typeDraft('Only runs in May')
    await roundTrip()
    await screen.findByText(`Following up on: ${Q_RUN}`)
    expect(composer()).toHaveValue('Only runs in May')
    expect(screen.queryByRole('group', { name: 'Follow-up suggestions' })).toBeNull()
    await submit()
    expect(composer()).toHaveAttribute('placeholder', 'Ask about your health data…')
    expect(state.submitted).toEqual([
      { question: 'Only runs in May', conversation_id: CV_RUNS.id, parent_turn_id: 'tr_run_1' },
    ])

    fireEvent.click(screen.getAllByRole('button', { name: 'Ask about this answer' })[1]!)
    await roundTrip(patch({ datasetId: 'ds_beta' }))
    await screen.findByText(/This chat uses a different import\./)
    expect(composer()).toHaveAttribute('placeholder', 'Ask about your health data…')
    expect(screen.queryByRole('group', { name: 'Follow-up suggestions' })).toBeNull()
  })

  it('keeps exact untrimmed draft in memory across sidebar New conversation and tab unmount without storage', async () => {
    const exactDraft = '  Compare weekly\n  running distance  '
    server.use(
      http.post('/api/chat', async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>
        state.submitted.push(body)
        if (body['conversation_id'] === CV_RUNS.id) {
          return json(
            { detail: { code: 'data_unavailable', message: 'Different import.' } },
            { status: 409 },
          )
        }
        return json(answer('tr_new_1', 'Reply ready.'))
      }),
    )
    render(<App />, { reactStrictMode: true })
    fireEvent.click(await findBtn(CV_RUNS.title))
    await screen.findByText('Last run 8 km.')
    fireEvent.click(btn('Ask about this answer'))
    typeDraft(exactDraft)
    state.datasetId = 'ds_beta'
    fireEvent.click(btn(/^Ask$/))

    expect(await screen.findByText('Earlier import · Read-only')).toBeVisible()
    expect(btn('Use draft in new chat')).toBeVisible()

    // Sidebar New conversation keeps composer empty and retains explicit restore without silently discarding.
    fireEvent.click(btn('New conversation'))
    expect(composer()).toHaveValue('')
    expect(btn('Restore draft')).toBeEnabled()

    // Typing a different draft protects it from accidental overwrite.
    typeDraft('Different draft')
    expect(btn('Restore draft')).toBeDisabled()
    typeDraft('')
    expect(btn('Restore draft')).toBeEnabled()

    // Held draft survives tab unmount in memory only (no storage or history.state writes).
    fireEvent.click(btn('Diagnostics'))
    await diagReady()
    expectNoStorage()

    fireEvent.click(btn('Chat'))
    expect(await findBtn('Restore draft')).toBeEnabled()
    fireEvent.click(btn('Restore draft'))
    expect(composer()).toHaveValue(exactDraft)
    await submit()
    expect(state.submitted).toEqual([
      { question: exactDraft.trim(), conversation_id: CV_RUNS.id, parent_turn_id: RUN_TURN.id },
      { question: exactDraft.trim(), conversation_id: 'cv_new' },
    ])
  })

  it('retains draft across lost active import until data returns and recovers cleanly', async () => {
    const exactDraft = '  Show steps\n  last 7 days  '
    const noImportText =
      'Import your Apple Health export in Settings, then ask about your measurements.'
    server.use(
      http.post('/api/chat', async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>
        state.submitted.push(body)
        if (state.datasetId === null) {
          return json({
            ...FALLBACK_ENV,
            data: {
              question: body['question'],
              table: null,
              text: noImportText,
              reason: 'no_matching_data',
            },
            narrative: noImportText,
            metadata: envMeta(null, null),
          })
        }
        return json(answer('tr_after_import', 'Reply ready.'))
      }),
    )
    render(<App />, { reactStrictMode: true })
    await findBtn(SEED)
    typeDraft(exactDraft)
    state.datasetId = null
    fireEvent.click(btn(/^Ask$/))

    // Fresh chat returns cleanly to idle with held draft and import guidance (no fake turn).
    expect(await findBtn('Restore draft')).toBeEnabled()
    expect(screen.queryByText(/Import your Apple Health export in Settings/)).toBeNull()
    expect(await findBtn('Open Settings to import')).toBeVisible()

    // Visit Diagnostics/Settings, activate new dataset, return to Chat, restore and submit.
    fireEvent.click(btn('Diagnostics'))
    await diagReady()
    state.datasetId = 'ds_reimported'
    fireEvent.click(btn('Chat'))
    expect(await findBtn('Restore draft')).toBeEnabled()
    fireEvent.click(btn('Restore draft'))
    expect(composer()).toHaveValue(exactDraft)
    await submit()
    expect(state.submitted).toEqual([
      { question: exactDraft.trim(), conversation_id: 'cv_new' },
      { question: exactDraft.trim(), conversation_id: 'cv_new' },
    ])
  })

  it('lets manual selection of an earlier-import chat beat held resume and avoids stale resume on tab return', async () => {
    const oldConv = { ...conv('cv_old', 'Earlier import chat'), dataset_version_id: 'ds_earlier' }
    state.conversations = [CV_RUNS, CV_BIKE, oldConv]
    server.use(
      http.get(`${CONVS}/cv_old/turns`, () =>
        json([
          turn('tr_old_1', 'Old question', {
            ...answer('tr_old_1', 'Old import answer.'),
            metadata: envMeta('tr_old_1', 'ds_earlier'),
          }),
        ]),
      ),
    )

    await openRunFollowUpAndLeave('Pending draft')
    const resumeGate = gate()
    state.runsGate = resumeGate
    fireEvent.click(btn('Chat'))
    await resumeGate.entered()

    fireEvent.click(await findBtn('Earlier import chat'))
    expect(await screen.findByText('Old import answer.')).toBeVisible()
    expect(screen.getByText('Earlier import · Read-only')).toBeVisible()
    await resumeGate.finish()

    // Late resume must not overwrite the manually selected read-only chat.
    expect(screen.getByText('Old import answer.')).toBeVisible()
    expect(screen.queryByText('Last run 8 km.')).toBeNull()
    expect(
      screen.queryByRole('textbox', { name: 'Ask a question about your health data' }),
    ).toBeNull()

    // Leaving the read-only chat and returning to Chat lands cleanly without extra /api/status or /turns calls,
    // while keeping the exact unsent draft available for explicit restore without storage writes.
    const callsBeforeLeave = [state.statusCalls, state.turnsCalls]
    fireEvent.click(btn('Diagnostics'))
    await diagReady()
    expectNoStorage()
    fireEvent.click(btn('Chat'))
    await findBtn(SEED)
    expect([state.statusCalls, state.turnsCalls]).toEqual(callsBeforeLeave)
    expect(screen.queryByText(/This chat uses a different import\./)).toBeNull()
    expect(btn('Restore draft')).toBeEnabled()
    fireEvent.click(btn('Restore draft'))
    expect(composer()).toHaveValue('Pending draft')
  })

  it('prevents colliding earlier-import workout links from opening live workout preview while preserving current-import preview', async () => {
    const collidingId = 7
    const collidingFp = '0123456789abcdef'
    let detailCalls = 0
    state.conversations = [
      CV_RUNS,
      { ...conv('cv_old', 'Earlier workout chat'), dataset_version_id: 'ds_earlier' },
    ]
    const workoutAnswer = (turnId: string, datasetId: string, narrative: string): ChatEnvelope => ({
      template_id: 'workout_card',
      data: {
        activity_type: 'Running',
        date: '2026-06-05T07:00:00+08:00',
        duration_minutes: 45,
        avg_heart_rate: 150,
        max_heart_rate: 175,
        distance_meters: 8500,
        distance_unit: 'km',
        energy_burned_kj: 2200,
        elevation_ascent_meters: 40,
        workout_id: collidingId,
        workout_fingerprint: collidingFp,
      },
      narrative,
      metadata: envMeta(turnId, datasetId),
    })
    server.use(
      http.get(`${CONVS}/cv_old/turns`, () =>
        json([turn('tr_old_w', Q_RUN, workoutAnswer('tr_old_w', 'ds_earlier', 'Old run.'))]),
      ),
      http.get(RUN_TURNS, () =>
        json([turn('tr_cur_w', Q_RUN, workoutAnswer('tr_cur_w', DS_A, 'Current run.'))]),
      ),
      http.get('/api/dashboard/workouts/:id', () => {
        detailCalls += 1
        return json({ id: collidingId })
      }),
    )

    render(<App />)
    fireEvent.click(await findBtn('Earlier workout chat'))
    expect(await screen.findByText('Old run.')).toBeVisible()
    expect(screen.getByText('Earlier import · Read-only')).toBeVisible()
    expect(screen.queryByRole('link', { name: 'Open workout details' })).toBeNull()
    expect(document.querySelector('a[href*="workout"]')).toBeNull()
    expect(detailCalls).toBe(0)

    fireEvent.click(btn(CV_RUNS.title))
    expect(await screen.findByText('Current run.')).toBeVisible()
    expect(screen.getByRole('link', { name: 'Open workout details' })).toHaveAttribute(
      'href',
      `?tab=workouts&workout=${collidingId}&workout_fp=${collidingFp}&workout_ds=${DS_A}`,
    )
  })

  it('pins chat workout previews across Back/Forward and refuses colliding re-imports until confirmed', async () => {
    const collidingId = 7
    const collidingFp = '0123456789abcdef'
    const unpinnedUrl = `?tab=workouts&workout=${collidingId}&workout_fp=${collidingFp}`
    const pinnedUrl = `${unpinnedUrl}&workout_ds=${DS_A}`
    let activeImport = DS_A
    const pins: (string | null)[] = []

    const workoutAnswer: ChatEnvelope = {
      template_id: 'workout_card',
      data: {
        activity_type: 'Running',
        date: '2026-06-05T07:00:00+08:00',
        duration_minutes: 45,
        avg_heart_rate: 150,
        max_heart_rate: 175,
        distance_meters: 8500,
        distance_unit: 'km',
        energy_burned_kj: 2200,
        elevation_ascent_meters: 40,
        workout_id: collidingId,
        workout_fingerprint: collidingFp,
      },
      narrative: 'Pinned run.',
      metadata: envMeta('tr_pin_w', DS_A),
    }

    server.use(
      http.get(RUN_TURNS, () => json([turn('tr_pin_w', Q_RUN, workoutAnswer)])),
      http.get('/api/dashboard/workouts/7', ({ request }) => {
        const dataset = new URL(request.url).searchParams.get('dataset')
        pins.push(dataset)
        if (dataset && dataset !== activeImport) {
          return json({ detail: 'Workout link is from a different import' }, { status: 404 })
        }
        return json({
          id: collidingId,
          fingerprint: collidingFp,
          activity_type: 'Running',
          date: '2026-06-05T07:00:00+08:00',
          duration_minutes: 45,
          avg_heart_rate: 150,
          max_heart_rate: 175,
          distance_meters: 8500,
          distance_unit: 'm',
          energy_burned_kj: 2200,
          elevation_ascent_meters: 40,
          source_name: 'Apple Watch',
          gps_route: {
            type: 'LineString',
            coordinates: [
              [103.82, 1.35],
              [103.83, 1.36],
            ],
          },
          route: { state: 'available', message: 'Route data is available.' },
          metadata: [],
          resource: { dataset_version_id: activeImport },
        })
      }),
    )

    render(<App />)
    fireEvent.click(await findBtn(CV_RUNS.title))
    expect(await screen.findByText('Pinned run.')).toBeVisible()
    fireEvent.click(screen.getByRole('link', { name: 'Open workout details' }))

    const dialog = await screen.findByRole('dialog', { name: 'Workout details' })
    expect(await within(dialog).findByTestId('route-explorer')).toBeInTheDocument()
    expect(window.location.search).toBe(pinnedUrl)
    expect(window.history.state).toEqual({ workoutPreview: true })
    expect(pins).toEqual([DS_A])

    // Back closes the preview while keeping the conversation mounted.
    act(() => {
      window.history.replaceState({}, '', '?tab=chat')
      window.dispatchEvent(new PopStateEvent('popstate', { state: {} }))
    })
    expect(screen.queryByRole('dialog', { name: 'Workout details' })).toBeNull()
    expect(screen.getByText('Pinned run.')).toBeVisible()

    // A colliding re-import becomes active; Forward refuses the stale pin with no route shown.
    activeImport = 'ds_beta'
    act(() => {
      window.history.replaceState({ workoutPreview: true }, '', pinnedUrl)
      window.dispatchEvent(new PopStateEvent('popstate', { state: { workoutPreview: true } }))
    })
    const reopened = await screen.findByRole('dialog', { name: 'Workout details' })
    expect(await within(reopened).findByRole('alert')).toHaveTextContent(
      'Workout from a different import',
    )
    expect(within(reopened).queryByTestId('route-explorer')).toBeNull()
    expect(pins).toEqual([DS_A, DS_A])

    // Explicit opt-in opens the current import and re-pins the history entry.
    fireEvent.click(within(reopened).getByRole('button', { name: 'Open in current data' }))
    expect(await within(reopened).findByTestId('route-explorer')).toBeInTheDocument()
    expect(pins).toEqual([DS_A, DS_A, null])
    expect(window.location.search).toBe(`${unpinnedUrl}&workout_ds=ds_beta`)
    expect(window.history.state).toEqual({ workoutPreview: true })

    // A separate unpinned preview history entry asks again without keeping the prior route.
    act(() => {
      window.history.replaceState({ workoutPreview: true }, '', unpinnedUrl)
      window.dispatchEvent(new PopStateEvent('popstate', { state: { workoutPreview: true } }))
    })
    const unpinned = await screen.findByRole('dialog', { name: 'Workout details' })
    expect(
      await within(unpinned).findByRole('heading', { name: 'Confirm workout link' }),
    ).toBeInTheDocument()
    expect(within(unpinned).queryByTestId('route-explorer')).toBeNull()
    expect(pins).toEqual([DS_A, DS_A, null])
  })
})

describe('Dashboard Steps draft in Chat', () => {
  const PREPARED = 'Compare steps from 25 Aug 2026 to 31 Aug 2026 vs 18 Aug 2026 to 24 Aug 2026'
  const [DS_B, DS_C] = ['ds_beta', 'ds_gamma']
  type CreateReply = 'ok' | 'moved' | 'busy' | 'network'
  let created: Record<string, unknown>[] = []
  let createdDatasets = new Map<string, string>()
  let createReply: CreateReply = 'ok'
  let gates: { settings?: Gate; list?: Gate } = {}

  beforeEach(() => {
    created = []
    createdDatasets = new Map()
    createReply = 'ok'
    gates = {}
    server.use(
      // Resolvers that return nothing fall through to the shared handlers.
      http.get('/api/settings', async ({ request }) => {
        await gates.settings?.enter(request.signal)
      }),
      http.get(CONVS, async ({ request }) => {
        await gates.list?.enter(request.signal)
      }),
      http.get('/api/saved-views', () => json([])),
      http.get('/api/dashboard/:panel*', ({ request }) =>
        new URL(request.url).pathname === '/api/dashboard/steps'
          ? json({
              metric_label: 'Steps',
              metric_unit: 'count',
              granularity: 'day',
              series: [{ bucket: '2026-08-30', value: 0 }],
              resource: { dataset_version_id: state.datasetId, state: 'success' },
            })
          : err500(),
      ),
      http.post(CONVS, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>
        created.push(body)
        if (createReply === 'network') return HttpResponse.error()
        if (createReply === 'busy') return json({ detail: 'Health data is busy.' }, { status: 409 })
        // Like the server, a guarded create succeeds only while its import is active.
        const expected = body['expected_dataset_version_id']
        if (createReply === 'moved' || (expected !== undefined && expected !== state.datasetId)) {
          return json(
            { detail: { code: 'data_unavailable', message: 'The active import changed.' } },
            { status: 409 },
          )
        }
        const id = `cv_${created.length}`
        if (state.datasetId) createdDatasets.set(id, state.datasetId)
        return json({ id })
      }),
      http.post('/api/chat', async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>
        state.submitted.push(body)
        if (state.chatGate) await state.chatGate.enter(request.signal)
        const datasetId =
          typeof body['conversation_id'] === 'string'
            ? createdDatasets.get(body['conversation_id'])
            : undefined
        return json(answer('tr_reply', 'Reply ready.', undefined, datasetId ?? DS_A))
      }),
    )
  })

  const draftAction = async () => {
    const hero = await screen.findByRole('region', { name: 'Steps' })
    await waitFor(() => expect(hero).not.toHaveAttribute('aria-busy'))
    await within(hero).findByText('25–31 Aug 2026')
    return within(hero).queryByRole('button', { name: /^Draft in Chat/ })
  }
  const chatReady = () =>
    Promise.all([
      screen.findByText('Imported data · 1 Jan 2026 to 31 Aug 2026'),
      findBtn(CV_RUNS.title),
    ])
  const prepareFromDashboard = async () => {
    fireEvent.click(btn('Dashboard'))
    const action = await draftAction()
    fireEvent.click(action!)
    fireEvent.click(action!)
    expect(composer()).toHaveValue(PREPARED)
    await chatReady()
  }

  it('prepares an editable draft once, keeps its import guard through edits, and sends only on Ask', async () => {
    window.history.replaceState({}, '', '?tab=dashboard')
    render(<App />, { reactStrictMode: true })
    fireEvent.click((await draftAction())!)
    expect(composer()).toHaveValue(PREPARED)
    expect(composer()).toHaveFocus()
    expect([location.search, history.state]).toEqual(['?tab=chat', {}])
    expect([localStorage.length, sessionStorage.length]).toEqual([0, 0])
    await chatReady()
    expect(btn(SEED)).toBeDisabled()
    fireEvent.click(btn(SEED))
    expect(composer()).toHaveValue(PREPARED)
    expect([created, state.submitted]).toEqual([[], []])

    // A full replacement is still an edit of the prepared draft; Back hides the action.
    typeDraft('  Steps since the 25th?  ')
    popTo('?tab=dashboard')
    expect(await draftAction()).toBeNull()
    popTo('?tab=chat')
    await chatReady()
    expect(btn(SEED)).toBeDisabled()
    fireEvent.click(btn(SEED))
    expect(composer()).toHaveValue('  Steps since the 25th?  ')
    expect(composer()).not.toHaveFocus()
    expect([created, state.submitted]).toEqual([[], []])
    await submit()
    expect(created).toEqual([{ title: 'Steps since the 25th?', expected_dataset_version_id: DS_A }])
    expect(state.submitted).toEqual([
      { question: 'Steps since the 25th?', conversation_id: 'cv_1' },
    ])

    // Clearing the box to empty drops the guard for the next question.
    fireEvent.click(btn('New conversation'))
    await prepareFromDashboard()
    typeDraft('')
    await submit('Show my steps')
    expect(created.at(-1)).toEqual({ title: 'Show my steps' })
    fireEvent.click(btn('New conversation'))
    await prepareFromDashboard()
    typeDraft('')
    expect(btn(SEED)).toBeEnabled()
    fireEvent.click(btn(SEED))
    await screen.findByText('Reply ready.')
    // Typed asks stay unguarded after clearing, but starters still bind to Chat's own import.
    expect(created.at(-1)).toEqual({ title: SEED, expected_dataset_version_id: DS_A })
  })

  it('restores a refused draft only onto the import Chat shows and guards it there (A→B→C)', async () => {
    const edited = `${PREPARED} please`
    const editedTitle = edited.slice(0, 80)
    const restore = () => btn('Restore draft')
    render(<App />, { reactStrictMode: true })
    await chatReady()
    await prepareFromDashboard()
    typeDraft(edited)
    // A→B before Ask, and the check that follows fails: the draft waits, Discard stays.
    state.datasetId = DS_B
    server.use(http.get('/api/settings', err500, { once: true }))
    fireEvent.click(btn(/^Ask$/))
    expect(await screen.findByText('Couldn’t check the active import.')).toBeVisible()
    expect(screen.getByText('Your unsent draft is still available.')).toBeVisible()
    expect([restore(), btn('Discard draft')].map((b) => b.hasAttribute('disabled'))).toEqual([
      true,
      false,
    ])
    expect([created, state.submitted]).toEqual([
      [{ title: editedTitle, expected_dataset_version_id: DS_A }],
      [],
    ])
    expect(queryBtn('Retry')).toBeNull()
    // A held draft is Chat work the Dashboard must not replace.
    fireEvent.click(btn('Dashboard'))
    expect(await draftAction()).toBeNull()
    const settings = gate()
    gates.settings = settings
    fireEvent.click(btn('Chat'))
    await settings.entered()
    expect(screen.getByText('Checking the active import…')).toBeVisible()
    fireEvent.click(restore())
    expect(composer()).toHaveValue('')
    expect(restore()).toBeDisabled()
    await settings.finish()
    gates = {}
    await chatReady()
    expect(screen.queryByText('Checking the active import…')).toBeNull()

    // Restore under B re-pins B; after B→C, Enter is refused before any chat or answer.
    fireEvent.click(restore())
    expect(composer()).toHaveValue(edited)
    expect(composer()).toHaveFocus()
    state.datasetId = DS_C
    fireEvent.keyDown(composer(), { key: 'Enter' })
    expect(await screen.findByText('Your unsent draft is still available.')).toBeVisible()
    expect(created.slice(1)).toEqual([{ title: editedTitle, expected_dataset_version_id: DS_B }])
    expect(state.submitted).toEqual([])

    // Recovered under C, Restore re-pins C and the exact question is asked once.
    await waitFor(() => expect(restore()).toBeEnabled())
    fireEvent.click(restore())
    await submit()
    expect(created.slice(2)).toEqual([{ title: editedTitle, expected_dataset_version_id: DS_C }])
    expect(state.submitted).toEqual([{ question: edited, conversation_id: 'cv_3' }])
  })

  it('retries a busy prepared question only under its guard and never into a later chat', async () => {
    const guarded = { title: PREPARED, expected_dataset_version_id: DS_A }
    const failBusy = async () => {
      await prepareFromDashboard()
      createReply = 'busy'
      fireEvent.click(btn(/^Ask$/))
      expect(await screen.findByText('Health data is busy.')).toBeVisible()
      expect(screen.queryByText('Your unsent draft is still available.')).toBeNull()
    }
    render(<App />, { reactStrictMode: true })
    await chatReady()

    await failBusy()
    createReply = 'ok'
    fireEvent.click(btn('Retry'))
    await screen.findByText('Reply ready.')
    expect(created.slice(-2)).toEqual([guarded, guarded])
    expect(state.submitted).toEqual([{ question: PREPARED, conversation_id: 'cv_2' }])

    // The import changed before Retry: nothing is sent and the next chat is not left read-only.
    fireEvent.click(btn('New conversation'))
    await failBusy()
    createReply = 'moved'
    fireEvent.click(btn('Retry'))
    expect(await screen.findByText('Your unsent draft is still available.')).toBeVisible()
    expect([screen.queryByText('Health data is busy.'), queryBtn('Retry')]).toEqual([null, null])
    createReply = 'ok'
    await submit('Show my steps')
    expect(screen.queryByRole('region', { name: 'Read-only conversation' })).toBeNull()
    expect(composer()).toBeEnabled()
    expect(state.submitted).toHaveLength(2)

    // After another question starts a chat, the failed prepared question cannot retry into it.
    fireEvent.click(btn('Discard draft'))
    fireEvent.click(btn('New conversation'))
    await failBusy()
    createReply = 'ok'
    await submit('Show my sleep')
    expect(queryBtn('Retry')).toBeNull()
    expect(created.at(-1)).toEqual({ title: 'Show my sleep' })
    expect(state.submitted.map((body) => body['question'])).toEqual([
      PREPARED,
      'Show my steps',
      'Show my sleep',
    ])
  })

  it('holds a failed or interrupted first question on leave so the Dashboard cannot replace it', async () => {
    const maybeSaved = 'Your last question is still available. It may already be saved in History.'
    render(<App />, { reactStrictMode: true })
    await chatReady()
    // A malformed first answer was dispatched and may be saved, so it is not called unsent.
    server.use(
      http.post(
        '/api/chat',
        async ({ request }) => {
          state.submitted.push((await request.json()) as Record<string, unknown>)
          return json({ unexpected: true })
        },
        { once: true },
      ),
    )
    typeDraft('Show my steps')
    fireEvent.click(btn(/^Ask$/))
    await findBtn('Retry')
    fireEvent.click(btn('Dashboard'))
    expect(await draftAction()).toBeNull()
    fireEvent.click(btn('Chat'))
    await chatReady()
    expect(screen.getByText(maybeSaved)).toBeVisible()
    fireEvent.click(btn('Restore draft'))
    expect(composer()).toHaveValue('Show my steps')
    expect(composer()).toHaveFocus()
    expect(state.submitted).toHaveLength(1)
    await submit()
    expect(created.at(-1)).toEqual({ title: 'Show my steps' })

    // A prepared question whose chat never started (transport error) leaves through Back.
    fireEvent.click(btn('New conversation'))
    await prepareFromDashboard()
    createReply = 'network'
    fireEvent.click(btn(/^Ask$/))
    await findBtn('Retry')
    popTo('?tab=dashboard')
    expect(await draftAction()).toBeNull()
    popTo('?tab=chat')
    await chatReady()
    expect(screen.getByText('Your unsent draft is still available.')).toBeVisible()
    // Discard frees the Dashboard draft again; nothing is trapped.
    fireEvent.click(btn('Discard draft'))
    fireEvent.click(btn('Dashboard'))
    expect(await draftAction()).not.toBeNull()

    // Leaving while a first answer is pending interrupts it; it is held, not resent.
    createReply = 'ok'
    fireEvent.click(btn('Chat'))
    await chatReady()
    const chat = gate()
    state.chatGate = chat
    typeDraft('Show my sleep')
    fireEvent.click(btn(/^Ask$/))
    const signal = await chat.entered()
    fireEvent.click(btn('Dashboard'))
    expect(await draftAction()).toBeNull()
    expect(signal.aborted).toBe(true)
    await chat.finish()
    fireEvent.click(btn('Chat'))
    await chatReady()
    expect(screen.getByText(maybeSaved)).toBeVisible()
    expect(state.submitted.map((body) => body['question'])).toEqual([
      'Show my steps',
      'Show my steps',
      'Show my sleep',
    ])
  })

  it('keeps a refused prepared Retry and newer composer text apart, also when refused again', async () => {
    const holdsPrepared = 'Your earlier draft is available once the question box is empty.'
    const retryRefused = async (typed: string, next: string) => {
      createReply = 'busy'
      fireEvent.click(btn(/^Ask$/))
      await findBtn('Retry')
      createReply = 'ok'
      typeDraft(typed)
      state.datasetId = next
      fireEvent.click(btn('Retry'))
      expect(await screen.findByText(holdsPrepared)).toBeVisible()
      expect(composer()).toHaveValue(typed)
      expect(btn('Restore draft')).toBeDisabled()
      expect(screen.queryByRole('region', { name: 'Read-only conversation' })).toBeNull()
    }
    render(<App />, { reactStrictMode: true })
    await chatReady()
    await prepareFromDashboard()
    await retryRefused('Unrelated question', DS_B)
    // Preserved typed draft keeps starter prompts disabled; clearing enables Restore and starters.
    const starter = await findBtn(SEED)
    expect(starter).toBeDisabled()
    fireEvent.click(starter)
    expect(composer()).toHaveValue('Unrelated question')
    expect(state.submitted).toEqual([])
    // Clearing the box is the person's choice; Restore then re-pins the import shown (B).
    typeDraft('')
    await waitFor(() => expect(btn('Restore draft')).toBeEnabled())
    fireEvent.click(btn('Restore draft'))
    expect(composer()).toHaveValue(PREPARED)
    expect(btn(SEED)).toBeDisabled()
    await retryRefused('Newer question', DS_C)
    expect(created.map((body) => body['expected_dataset_version_id'])).toEqual([
      DS_A,
      DS_A,
      DS_B,
      DS_B,
    ])
    expect(state.submitted).toEqual([])
    // Newer ordinary text stays ordinary; the held question is still there afterwards.
    await submit()
    expect(created.at(-1)).toEqual({ title: 'Newer question' })
    expect(screen.getByText('Your unsent draft is still available.')).toBeVisible()

    // Refused by the chat request after its own chat was created: the same split, not read-only.
    await waitFor(() => expect(btn('Restore draft')).toBeEnabled())
    fireEvent.click(btn('Restore draft'))
    server.use(
      http.post(
        '/api/chat',
        () => json({ detail: { code: 'data_unavailable', message: 'Moved.' } }, { status: 409 }),
        { once: true },
      ),
    )
    await retryRefused('Other question', DS_C)
    expect(created.slice(-2)).toEqual([
      { title: PREPARED, expected_dataset_version_id: DS_C },
      { title: PREPARED, expected_dataset_version_id: DS_C },
    ])
    expect(state.submitted.map((body) => body['question'])).toEqual(['Newer question'])
  })

  it('keeps a prepared draft guarded when opening an earlier-import chat holds it', async () => {
    const useDraft = () => btn('Use draft in new chat')
    window.history.replaceState({}, '', '?tab=dashboard')
    state.datasetId = DS_B
    render(<App />, { reactStrictMode: true })
    fireEvent.click((await draftAction())!)
    await chatReady()
    // Runs belong to import A, so opening them under B is read-only and holds the draft.
    fireEvent.click(btn(CV_RUNS.title))
    await screen.findByText('Last run 8 km.')
    state.datasetId = DS_C
    fireEvent.click(useDraft())
    expect(composer()).toHaveValue(PREPARED)
    const settings = gate()
    gates.settings = settings
    fireEvent.click(btn(/^Ask$/))
    expect(await screen.findByText('Your unsent draft is still available.')).toBeVisible()
    expect([created, state.submitted]).toEqual([
      [{ title: PREPARED, expected_dataset_version_id: DS_B }],
      [],
    ])
    // While the import is checked, a read-only chat defers the draft but can still discard it.
    await settings.entered()
    fireEvent.click(btn(CV_RUNS.title))
    await screen.findByText('Last run 8 km.')
    expect(screen.getByText('Checking the active import…')).toHaveAttribute('role', 'status')
    expect(useDraft()).toBeDisabled()
    fireEvent.click(btn('Discard draft'))
    expect(btn('Start new chat')).toBeEnabled()
    await settings.finish()
  })

  it('preserves a prepared draft guard across editable History and New, re-pins on Restore, blocks dual-slot overwrite, and resumes Dashboard Draft in Chat on Discard', async () => {
    const edited = `  ${PREPARED}\n  please  `
    const editedTitle = Array.from(edited.trim()).slice(0, 80).join('')
    window.history.replaceState({}, '', '?tab=dashboard')
    render(<App />, { reactStrictMode: true })
    fireEvent.click((await draftAction())!)
    await chatReady()
    typeDraft(edited)

    // Switching to an editable History chat holds the exact guarded draft without implying sent.
    fireEvent.click(btn(CV_RUNS.title))
    expect(await screen.findByText('Last run 8 km.')).toBeVisible()
    expect(composer()).toHaveValue('')
    expect(screen.getByText('Your unsent draft is still available.')).toBeVisible()
    expectNoStorage()

    // With both slots occupied, switching to another row or New blocks with zero extra /turns fetch.
    typeDraft('Second editable draft')
    const callsBeforeBlock = state.turnsCalls
    fireEvent.click(btn(CV_BIKE.title))
    expect(state.turnsCalls).toBe(callsBeforeBlock)
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Didn’t switch conversations. Choose Discard draft or clear the question box.',
    )
    expect(screen.getByRole('alert').closest('[role="status"]')).toBeNull()
    expect(composer()).toHaveValue('Second editable draft')
    fireEvent.click(btn('New conversation'))
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Didn’t start a new conversation. Choose Discard draft or clear the question box.',
    )
    expect(composer()).toHaveValue('Second editable draft')

    // Clearing unblocks Restore; moving A→B across Dashboard re-pins B on Restore without auto-send.
    typeDraft('')
    expect(screen.queryByRole('alert')).toBeNull()
    fireEvent.click(btn('Dashboard'))
    expect(await draftAction()).toBeNull()
    state.datasetId = DS_B
    fireEvent.click(btn('Chat'))
    await chatReady()
    await waitFor(() => expect(btn('Restore draft')).toBeEnabled())
    fireEvent.click(btn('Restore draft'))
    expect(composer()).toHaveValue(edited)
    expect(composer()).toHaveFocus()
    expect(state.submitted).toEqual([])
    await submit()
    expect(created).toEqual([{ title: editedTitle, expected_dataset_version_id: DS_B }])
    expect(state.submitted).toEqual([{ question: edited.trim(), conversation_id: 'cv_1' }])

    // Explicit New holds an ordinary unsent draft; discarding it resumes Dashboard Draft in Chat.
    fireEvent.click(btn('New conversation'))
    typeDraft('  Unsent loose draft  ')
    fireEvent.click(btn('New conversation'))
    expect(composer()).toHaveValue('')
    expect(screen.getByText('Your unsent draft is still available.')).toBeVisible()
    fireEvent.click(btn('Dashboard'))
    expect(await draftAction()).toBeNull()
    fireEvent.click(btn('Chat'))
    await chatReady()
    fireEvent.click(btn('Discard draft'))
    fireEvent.click(btn('Dashboard'))
    expect(await draftAction()).not.toBeNull()
    expectNoStorage()
  })

  it('preserves guarded held A alongside typed B on 409 and no_active_import across tab unmount/return and re-pins A only on explicit Restore', async () => {
    const heldBlocked = 'Your earlier draft is available once the question box is empty.'
    const typedB = '  Second question B\n  for beta  '
    const typedB2 = '  Question during import loss  '
    const noImportText =
      'Import your Apple Health export in Settings, then ask about your measurements.'
    let chatOutcome: 'ok' | 'stale409' | 'no_active_import' = 'ok'
    server.use(
      http.post('/api/chat', async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>
        state.submitted.push(body)
        if (chatOutcome === 'stale409') {
          return json(
            { detail: { code: 'data_unavailable', message: 'Different import.' } },
            { status: 409 },
          )
        }
        if (chatOutcome === 'no_active_import') {
          return json({
            ...FALLBACK_ENV,
            data: {
              question: body['question'],
              table: null,
              text: noImportText,
              reason: 'no_matching_data',
            },
            narrative: noImportText,
            metadata: envMeta(null, null),
          })
        }
        const datasetId =
          typeof body['conversation_id'] === 'string'
            ? createdDatasets.get(body['conversation_id'])
            : undefined
        return json(
          answer('tr_reply', 'Reply ready.', undefined, datasetId ?? state.datasetId ?? DS_A),
        )
      }),
    )

    window.history.replaceState({}, '', '?tab=dashboard')
    render(<App />, { reactStrictMode: true })
    fireEvent.click((await draftAction())!)
    await chatReady()

    // Hold guarded prepared draft A by opening editable CV_RUNS, then hit 409 on typed B.
    fireEvent.click(btn(CV_RUNS.title))
    expect(await screen.findByText('Last run 8 km.')).toBeVisible()
    typeDraft(typedB)
    state.datasetId = DS_B
    chatOutcome = 'stale409'
    fireEvent.click(btn(/^Ask$/))
    expect(await screen.findByText('Earlier import · Read-only')).toBeVisible()
    expect(btn('Start new chat')).toBeEnabled()
    expect(btn('Discard draft')).toBeEnabled()
    expect(queryBtn('Use draft in new chat')).toBeNull()

    // Tab unmount & return skips resume and keeps BOTH guarded A and typed B with zero stray writes.
    fireEvent.click(btn('Dashboard'))
    expect(await draftAction()).toBeNull()
    expectNoStorage()
    const callsBeforeReturn = [
      state.statusCalls,
      state.turnsCalls,
      created.length,
      state.submitted.length,
    ]
    fireEvent.click(btn('Chat'))
    await chatReady()
    expect([state.statusCalls, state.turnsCalls, created.length, state.submitted.length]).toEqual(
      callsBeforeReturn,
    )
    expect(composer()).toHaveValue(typedB)
    expect(screen.getByText(heldBlocked)).toBeVisible()
    expect(btn('Restore draft')).toBeDisabled()

    // Ordinary Ask works on B while guarded A stays held; explicit Restore then re-pins A to DS_B.
    chatOutcome = 'ok'
    await submit()
    expect(created.at(-1)).toEqual({ title: typedB.trim() })
    expect(screen.getByText('Your unsent draft is still available.')).toBeVisible()
    await waitFor(() => expect(btn('Restore draft')).toBeEnabled())
    const submittedBeforeRestore = state.submitted.length
    fireEvent.click(btn('Restore draft'))
    expect(composer()).toHaveValue(PREPARED)
    expect(composer()).toHaveFocus()
    expect(state.submitted).toHaveLength(submittedBeforeRestore)
    await submit()
    expect(created.at(-1)).toEqual({ title: PREPARED, expected_dataset_version_id: DS_B })

    // Hold guarded prepared A again, then hit 200 no_active_import on typed B across tab unmount/return.
    fireEvent.click(btn('New conversation'))
    await prepareFromDashboard()
    fireEvent.click(btn('New conversation'))
    typeDraft(typedB2)
    state.datasetId = null
    chatOutcome = 'no_active_import'
    fireEvent.click(btn(/^Ask$/))
    expect(
      await screen.findByText('Import Apple Health data in Settings to ask questions.'),
    ).toBeVisible()
    expect(await screen.findByText('No active import is loaded.')).toBeVisible()
    expect(composer()).toHaveValue(typedB2)
    expect(btn(/^Ask$/)).toBeDisabled()
    expect(btn('Restore draft')).toBeDisabled()
    expect(screen.queryByText(/Import your Apple Health export in Settings/)).toBeNull()
    const postsBeforeLossReturn = [created.length, state.submitted.length]
    fireEvent.keyDown(composer(), { key: 'Enter' })
    expect([created.length, state.submitted.length]).toEqual(postsBeforeLossReturn)

    fireEvent.click(btn('Diagnostics'))
    await diagReady()
    expectNoStorage()
    state.datasetId = DS_C
    chatOutcome = 'ok'
    fireEvent.click(btn('Chat'))
    await chatReady()
    expect([created.length, state.submitted.length]).toEqual(postsBeforeLossReturn)
    expect(composer()).toHaveValue(typedB2)
    expect(btn(/^Ask$/)).toBeEnabled()
    typeDraft('')
    await waitFor(() => expect(btn('Restore draft')).toBeEnabled())
    fireEvent.click(btn('Restore draft'))
    expect(composer()).toHaveValue(PREPARED)
    expect([created.length, state.submitted.length]).toEqual(postsBeforeLossReturn)
    await submit()
    expect(created.at(-1)).toEqual({ title: PREPARED, expected_dataset_version_id: DS_C })
  })

  it('preserves maybe-sent held A and an interrupted first question B across tab unmount/return without relabeling either as unsent', async () => {
    const maybeSaved = 'Your last question is still available. It may already be saved in History.'
    const earlierMaybeSaved =
      'Your earlier question is available once the question box is empty. It may already be saved in History.'
    const boxMaybeSaved = 'The question in the box may already be saved in History.'
    render(<App />, { reactStrictMode: true })
    await chatReady()

    // Create a maybe-sent held A via a malformed first response followed by leaving Chat.
    server.use(
      http.post(
        '/api/chat',
        async ({ request }) => {
          state.submitted.push((await request.json()) as Record<string, unknown>)
          return json({ unexpected: true })
        },
        { once: true },
      ),
    )
    typeDraft('First maybe-sent A')
    fireEvent.click(btn(/^Ask$/))
    await findBtn('Retry')
    fireEvent.click(btn('Dashboard'))
    expect(await draftAction()).toBeNull()
    fireEvent.click(btn('Chat'))
    await chatReady()
    expect(screen.getByText(maybeSaved)).toBeVisible()
    expect(screen.queryByText(earlierMaybeSaved)).toBeNull()

    // Whitespace keeps the single-item line; a nonblank unsent draft labels the held item earlier.
    typeDraft('   ')
    expect(screen.getByText(maybeSaved)).toBeVisible()
    typeDraft('Additional unsent draft')
    const unsentStatus = screen.getByText(earlierMaybeSaved)
    expect(unsentStatus).toBeVisible()
    expect(unsentStatus).toHaveAttribute('role', 'status')
    expect(unsentStatus.textContent).not.toContain('First maybe-sent A')
    expect(unsentStatus.textContent).not.toContain('Additional unsent draft')
    expect(screen.getByText('Earlier question')).toBeVisible()
    expect(screen.queryByText('Earlier draft')).toBeNull()
    expect(btn('Discard draft')).toHaveAccessibleDescription(
      'Discard draft clears only the earlier question. The question box stays untouched.',
    )
    expect(screen.queryByText(/Your last question/)).toBeNull()
    expect(screen.queryByText(boxMaybeSaved)).toBeNull()
    typeDraft('')
    expect(screen.getByText(maybeSaved)).toBeVisible()

    // With maybe-sent A held, submit B and interrupt it by switching to Dashboard.
    const chat = gate()
    state.chatGate = chat
    typeDraft('Second interrupted B')
    fireEvent.click(btn(/^Ask$/))
    const signal = await chat.entered()
    const postsBeforeLeave = [created.length, state.submitted.length]
    fireEvent.click(btn('Dashboard'))
    expect(await draftAction()).toBeNull()
    expect(signal.aborted).toBe(true)
    expectNoStorage()
    await chat.finish()
    state.chatGate = null

    // Returning to Chat keeps both A and B with uncertainty preserved and zero unexpected POSTs.
    fireEvent.click(btn('Chat'))
    await chatReady()
    expect([created.length, state.submitted.length]).toEqual(postsBeforeLeave)
    expect(composer()).toHaveValue('Second interrupted B')
    const dualMaybeStatus = screen.getByText(`${earlierMaybeSaved} ${boxMaybeSaved}`)
    expect(dualMaybeStatus).toBeVisible()
    expect(dualMaybeStatus).toHaveAttribute('role', 'status')
    expect(dualMaybeStatus.textContent).not.toContain('First maybe-sent A')
    expect(dualMaybeStatus.textContent).not.toContain('Second interrupted B')
    expect(screen.getByText('Earlier question')).toBeVisible()
    expect(screen.queryByText('Earlier draft')).toBeNull()
    expect(btn('Discard draft')).toHaveAccessibleDescription(
      'Discard draft clears only the earlier question. The question box stays untouched.',
    )
    expect(screen.queryByText(/Your last question/)).toBeNull()
    expect(screen.queryByText(/Your unsent draft/)).toBeNull()

    // Discarding only A keeps B focused in composer with its History warning still visible.
    fireEvent.click(btn('Discard draft'))
    expect(composer()).toHaveValue('Second interrupted B')
    expect(composer()).toHaveFocus()
    expect(screen.getByText(boxMaybeSaved)).toBeVisible()
    expect(screen.getByText(boxMaybeSaved)).toHaveAttribute('role', 'status')
    expect([created.length, state.submitted.length]).toEqual(postsBeforeLeave)

    // Explicit New holds B still marked maybe-sent; Restore keeps the warning on the same question.
    fireEvent.click(btn('New conversation'))
    expect(composer()).toHaveValue('')
    expect(screen.getByText(maybeSaved)).toBeVisible()
    expect(screen.queryByText(/Your unsent draft/)).toBeNull()
    fireEvent.click(btn('Restore draft'))
    expect(composer()).toHaveValue('Second interrupted B')
    expect(composer()).toHaveFocus()
    expect(screen.getByText(boxMaybeSaved)).toBeVisible()
    expect(screen.getByText(boxMaybeSaved)).toHaveAttribute('role', 'status')

    // Select-all replacement clears the stale History warning before a later hold.
    typeDraft('Replaced fresh question C')
    expect(screen.queryByText(boxMaybeSaved)).toBeNull()
    fireEvent.click(btn('New conversation'))
    expect(composer()).toHaveValue('')
    expect(screen.getByText('Your unsent draft is still available.')).toBeVisible()
    expect(screen.queryByText(maybeSaved)).toBeNull()
    expect([created.length, state.submitted.length]).toEqual(postsBeforeLeave)
    expectNoStorage()
  })

  it('keeps guarded maybe-sent warning on Restore and drops stale warning on replacement while preserving import guard', async () => {
    const maybeSaved = 'Your last question is still available. It may already be saved in History.'
    const boxMaybeSaved = 'The question in the box may already be saved in History.'
    const replaced = 'Edited guarded question'
    window.history.replaceState({}, '', '?tab=dashboard')
    render(<App />, { reactStrictMode: true })
    fireEvent.click((await draftAction())!)
    await chatReady()

    // Interrupt a guarded first question after its conversation is created.
    const chat = gate()
    state.chatGate = chat
    fireEvent.click(btn(/^Ask$/))
    const signal = await chat.entered()
    const postsBeforeLeave = [created.length, state.submitted.length]
    fireEvent.click(btn('Dashboard'))
    expect(await draftAction()).toBeNull()
    expect(signal.aborted).toBe(true)
    await chat.finish()
    state.chatGate = null

    // Returning and restoring keeps the History warning for that same question with zero POSTs.
    fireEvent.click(btn('Chat'))
    await chatReady()
    expect(screen.getByText(maybeSaved)).toBeVisible()
    fireEvent.click(btn('Restore draft'))
    expect(composer()).toHaveValue(PREPARED)
    expect(composer()).toHaveFocus()
    expect(screen.getByText(boxMaybeSaved)).toBeVisible()
    expect(screen.getByText(boxMaybeSaved)).toHaveAttribute('role', 'status')
    expect([created.length, state.submitted.length]).toEqual(postsBeforeLeave)

    // Direct replacement clears maybe-sent uncertainty without dropping the import guard.
    typeDraft(replaced)
    expect(screen.queryByText(boxMaybeSaved)).toBeNull()
    fireEvent.click(btn('New conversation'))
    expect(screen.getByText('Your unsent draft is still available.')).toBeVisible()
    expect(screen.queryByText(maybeSaved)).toBeNull()

    // Moving to import B and restoring re-pins the preserved guard to DS_B with no stale warning.
    fireEvent.click(btn('Dashboard'))
    expect(await draftAction()).toBeNull()
    state.datasetId = DS_B
    fireEvent.click(btn('Chat'))
    await chatReady()
    await waitFor(() => expect(btn('Restore draft')).toBeEnabled())
    fireEvent.click(btn('Restore draft'))
    expect(composer()).toHaveValue(replaced)
    expect(screen.queryByText(boxMaybeSaved)).toBeNull()
    expect([created.length, state.submitted.length]).toEqual(postsBeforeLeave)
    await submit()
    expect(created.at(-1)).toEqual({ title: replaced, expected_dataset_version_id: DS_B })
    expectNoStorage()
  })

  it('preserves restored maybe-sent uncertainty across changed-import 409, pre-create failure, leave/return, and Retry while keeping edits and newer drafts unsent', async () => {
    const maybeSaved = 'Your last question is still available. It may already be saved in History.'
    const earlierMaybeSaved =
      'Your earlier question is available once the question box is empty. It may already be saved in History.'
    const boxMaybeSaved = 'The question in the box may already be saved in History.'
    const padded = `  ${PREPARED}  `
    const edited = 'Compare steps this week vs last week'
    window.history.replaceState({}, '', '?tab=dashboard')
    render(<App />, { reactStrictMode: true })
    fireEvent.click((await draftAction())!)
    await chatReady()

    // Interrupt a guarded first send so Chat holds it with maybe-sent uncertainty.
    const chat = gate()
    state.chatGate = chat
    fireEvent.click(btn(/^Ask$/))
    const signal = await chat.entered()
    fireEvent.click(btn('Dashboard'))
    expect(await draftAction()).toBeNull()
    expect(signal.aborted).toBe(true)
    await chat.finish()
    state.chatGate = null

    // Restore, add surrounding whitespace only, and hit a genuine changed-import 409 on create.
    fireEvent.click(btn('Chat'))
    await chatReady()
    expect(screen.getByText(maybeSaved)).toBeVisible()
    fireEvent.click(btn('Restore draft'))
    expect(screen.getByText(boxMaybeSaved)).toBeVisible()
    typeDraft(padded)
    expect(screen.getByText(boxMaybeSaved)).toBeVisible()
    state.datasetId = DS_B
    fireEvent.click(btn(/^Ask$/))
    expect(await screen.findByText(maybeSaved)).toBeVisible()
    expect(screen.queryByText('Your unsent draft is still available.')).toBeNull()
    expect(created.at(-1)).toEqual({ title: PREPARED, expected_dataset_version_id: DS_A })

    // Re-restore onto DS_B: padded text and uncertainty remain, then pre-create fails (busy).
    await waitFor(() => expect(btn('Restore draft')).toBeEnabled())
    fireEvent.click(btn('Restore draft'))
    expect(composer()).toHaveValue(padded)
    expect(screen.getByText(boxMaybeSaved)).toBeVisible()
    createReply = 'busy'
    fireEvent.click(btn(/^Ask$/))
    expect(await screen.findByText('Health data is busy.')).toBeVisible()
    expect(await findBtn('Retry')).toBeEnabled()

    // Leaving and returning after a pre-create failure still keeps the earlier dispatch warning.
    fireEvent.click(btn('Dashboard'))
    expect(await draftAction()).toBeNull()
    fireEvent.click(btn('Chat'))
    await chatReady()
    expect(screen.getByText(maybeSaved)).toBeVisible()
    expect(screen.queryByText('Your unsent draft is still available.')).toBeNull()

    // Retry after a pre-create failure on a changed import keeps the guarded question maybe-sent
    // while leaving a newer unrelated composer draft unsent and unguarded.
    fireEvent.click(btn('Restore draft'))
    expect(composer()).toHaveValue(PREPARED)
    expect(screen.getByText(boxMaybeSaved)).toBeVisible()
    fireEvent.click(btn(/^Ask$/))
    expect(await screen.findByText('Health data is busy.')).toBeVisible()
    typeDraft('Fresh unrelated question')
    createReply = 'ok'
    state.datasetId = DS_C
    fireEvent.click(btn('Retry'))
    expect(await screen.findByText(earlierMaybeSaved)).toBeVisible()
    expect(composer()).toHaveValue('Fresh unrelated question')
    expect(screen.queryByText(boxMaybeSaved)).toBeNull()
    expect(btn('Restore draft')).toBeDisabled()
    await submit()
    expect(created.at(-1)).toEqual({ title: 'Fresh unrelated question' })
    expect(screen.getByText(maybeSaved)).toBeVisible()

    // Negative control: an actual text edit clears maybe-sent while keeping the import guard.
    await waitFor(() => expect(btn('Restore draft')).toBeEnabled())
    fireEvent.click(btn('Restore draft'))
    expect(screen.getByText(boxMaybeSaved)).toBeVisible()
    typeDraft(edited)
    expect(screen.queryByText(boxMaybeSaved)).toBeNull()
    createReply = 'busy'
    fireEvent.click(btn(/^Ask$/))
    expect(await screen.findByText('Health data is busy.')).toBeVisible()
    fireEvent.click(btn('Dashboard'))
    expect(await draftAction()).toBeNull()
    fireEvent.click(btn('Chat'))
    await chatReady()
    expect(screen.getByText('Your unsent draft is still available.')).toBeVisible()
    expect(screen.queryByText(maybeSaved)).toBeNull()
    fireEvent.click(btn('Restore draft'))
    expect(composer()).toHaveValue(edited)
    expect(screen.queryByText(boxMaybeSaved)).toBeNull()
    createReply = 'ok'
    await submit()
    expect(created.at(-1)).toEqual({ title: edited, expected_dataset_version_id: DS_C })
    expectNoStorage()
  })

  it('offers the draft only while Chat has no draft or chat to restore, including unsettled first runs', async () => {
    // First run with no import, then data arrives before the Dashboard opens.
    state.datasetId = null
    render(<App />, { reactStrictMode: true })
    expect(await screen.findByRole('heading', { name: 'Import Apple Health data' })).toBeVisible()
    state.datasetId = DS_A
    fireEvent.click(btn('Dashboard'))
    expect(await draftAction()).not.toBeNull()

    // Leaving Chat before its settings and history settle.
    const [settings, list] = [gate(), gate()]
    gates = { settings, list }
    fireEvent.click(btn('Chat'))
    await settings.entered()
    await list.entered()
    fireEvent.click(btn('Dashboard'))
    await settings.finish()
    await list.finish()
    gates = {}
    expect(await draftAction()).not.toBeNull()

    // A typed draft or a chat to reopen hides the action until Chat is empty again.
    fireEvent.click(btn('Chat'))
    await chatReady()
    typeDraft(' ')
    fireEvent.click(btn('Dashboard'))
    expect(await draftAction()).toBeNull()
    fireEvent.click(btn('Chat'))
    await chatReady()
    typeDraft('')
    fireEvent.click(btn(CV_RUNS.title))
    await screen.findByText('Last run 8 km.')
    fireEvent.click(btn('Dashboard'))
    expect(await draftAction()).toBeNull()
  })
})
