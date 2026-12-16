import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { delay, http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import { ChatView } from '@/components/chat-view'

const json = HttpResponse.json
const RECENT = 'Morning runs'
const ARCHIVED = 'Archived sleep'
const conv = (id: string, title: string) => ({
  id,
  title,
  dataset_version_id: 'ds_fixture',
  created_at: 'now',
  updated_at: 'now',
})
const gate = () => {
  let hit!: () => void
  let done!: () => void
  const ready = new Promise<void>((resolve) => {
    hit = resolve
  })
  const wait = new Promise<void>((resolve) => {
    done = resolve
  })
  return {
    enter: () => {
      hit()
      return wait
    },
    entered: () => act(() => ready),
    finish: () => act(async () => done()),
  }
}

const init = () => ({
  recent: [conv('cv_recent', RECENT)],
  archived: [conv('cv_archived', ARCHIVED)],
  patches: [] as string[],
  turns: [] as string[],
  requests: [] as string[],
  onList: null as null | ((a: boolean, q: string) => Promise<Response | undefined>),
})
let state = init()

const server = setupServer(
  http.get('/health', () => json({ status: 'ok' })),
  http.get('/api/settings', () =>
    json({
      dataset: { id: 'ds_fixture', coverage_start: null, coverage_end: null, counts: {} },
      provider: { provider: 'local', mode: 'local_only' },
      quality: { metric_states: {} },
    }),
  ),
  http.get('/api/conversations', async ({ request }) => {
    const { pathname, search: qs, searchParams: sp } = new URL(request.url)
    state.requests.push(`${pathname}${qs}`)
    const archived = sp.get('archived') === 'true'
    const q = (sp.get('search') ?? '').trim().toLowerCase()
    const list = archived ? state.archived : state.recent
    return (
      (await state.onList?.(archived, q)) ??
      json(list.filter((c) => c.title.toLowerCase().includes(q)))
    )
  }),
  http.get('/api/conversations/:id/turns', ({ params }) => {
    const id = String(params['id'])
    state.turns.push(id)
    return json([{ id: `tr_${id}`, question: id, state: 'failed', error_message: `${id} body` }])
  }),
  http.patch('/api/conversations/:id', async ({ params, request }) => {
    const { title } = (await request.json()) as { title: string }
    state.patches.push(title)
    const row = state.recent.find((c) => c.id === params['id'])
    if (row) row.title = title
    return json({ ok: true })
  }),
  http.post('/api/conversations/:id/:op', ({ params }) => {
    const op = params['op']
    if (op !== 'archive' && op !== 'restore') return json({}, { status: 404 })
    const [from, to] =
      op === 'archive' ? [state.recent, state.archived] : [state.archived, state.recent]
    const i = from.findIndex((c) => c.id === params['id'])
    if (i < 0) return json({}, { status: 404 })
    to.push(...from.splice(i, 1))
    return json({ ok: true })
  }),
)

beforeAll(() => server.listen({ onUnhandledRequest: 'error' }))
beforeEach(() => {
  state = init()
})
afterEach(() => {
  vi.restoreAllMocks()
  server.resetHandlers()
})
afterAll(() => server.close())

const history = () => within(screen.getByRole('complementary', { name: 'Chat history' }))
const btn = (name: string) => screen.getByRole('button', { name })
const queryBtn = (name: string) => screen.queryByRole('button', { name })
const findBtn = (name: string) => screen.findByRole('button', { name })
const box = (name: string | RegExp) => screen.getByRole('textbox', { name })
const search = () => screen.getByRole('searchbox', { name: 'Search local conversations' })
const setVal = (el: HTMLElement, value: string) => fireEvent.change(el, { target: { value } })
const scopes = () => ['Recent', 'Archived'].map((n) => btn(n).getAttribute('aria-pressed'))
const openChat = () => {
  const user = userEvent.setup()
  render(<ChatView />)
  return user
}

describe('ChatView conversation history', () => {
  it('collapses actions and returns focus on Escape without cancelling pending chat', async () => {
    server.use(
      http.post('/api/chat', async () => {
        await delay('infinite')
        return json({})
      }),
    )
    const user = openChat()
    const actions = await findBtn(`Actions for ${RECENT}`)
    expect(actions).toHaveAttribute('aria-expanded', 'false')
    for (const op of ['Rename', 'Archive', 'Delete']) expect(queryBtn(`${op} ${RECENT}`)).toBeNull()
    await user.click(btn(RECENT))
    await screen.findByText('cv_recent body')
    await user.type(box(/Ask a question/), 'Follow up?{Enter}')
    await screen.findByText('Thinking about your question…')
    await user.click(actions)
    expect(actions).toHaveAttribute('aria-expanded', 'true')
    act(() => btn(`Archive ${RECENT}`).focus())
    await user.keyboard('{Escape}')
    expect(actions).toHaveAttribute('aria-expanded', 'false')
    expect(actions).toHaveFocus()
    expect(screen.getByText('Thinking about your question…')).toBeVisible()
    expect(screen.queryByText('This request was cancelled.')).toBeNull()
    await user.click(actions)
    await user.click(btn(`Rename ${RECENT}`))
    expect(box('New conversation title')).toHaveValue(RECENT)
    fireEvent.keyDown(box('New conversation title'), { key: 'Escape', isComposing: true })
    expect(box('New conversation title')).toHaveFocus()
    expect(btn('Cancel rename')).toBeInTheDocument()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('textbox', { name: 'New conversation title' })).toBeNull()
    expect(state.patches).toEqual([])
    expect(actions).toHaveFocus()
  })

  it('validates trimmed rename titles by 1–160 Unicode code points inline', async () => {
    const user = openChat()
    setVal(search(), 'Morning')
    await user.click(await findBtn(`Actions for ${RECENT}`))
    await user.click(btn(`Rename ${RECENT}`))
    const titleBox = box('New conversation title')
    for (const [val, msg] of [
      ['   ', 'Enter a conversation title.'],
      ['🏃'.repeat(161), /161\/160/],
    ] as const) {
      setVal(titleBox, val)
      await user.click(btn('Save'))
      expect(titleBox).toHaveAttribute('aria-invalid', 'true')
      expect(titleBox).toHaveAccessibleDescription(msg)
      expect(history().getByRole('alert')).toHaveTextContent(msg)
      expect(state.patches).toEqual([])
    }
    const valid160 = '🏃'.repeat(160)
    setVal(titleBox, `  ${valid160}  `)
    await user.click(btn('Save'))
    await waitFor(() => expect(state.patches).toEqual([valid160]))
    await history().findByText('No matching conversations.')
    expect(search()).toHaveFocus()
    await user.clear(search())
    await findBtn(valid160)
  })

  it('keeps active chat on cancelled delete and resets and hides it on archive', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    const user = openChat()
    await user.click(await findBtn(RECENT))
    await screen.findByText('cv_recent body')
    await user.click(btn(`Actions for ${RECENT}`))
    await user.click(btn(`Delete ${RECENT}`))
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(screen.getByText('cv_recent body')).toBeVisible()
    await user.click(btn(`Archive ${RECENT}`))
    await waitFor(() => expect(queryBtn(RECENT)).toBeNull())
    expect(screen.queryByText('cv_recent body')).toBeNull()
    expect(confirm).toHaveBeenCalledTimes(1)
    await user.click(btn('Archived'))
    await findBtn(`Restore ${RECENT}`)
  })

  it.each(['Archive', 'Delete'])('keeps a draft and its chat if %s fails', async (op) => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    const failure = () => json({ detail: 'Internal service detail' }, { status: 503 })
    server.use(
      http.delete('/api/conversations/cv_recent', failure),
      http.post('/api/conversations/cv_recent/archive', failure),
    )
    const user = openChat()
    await user.click(await findBtn(RECENT))
    await screen.findByText('cv_recent body')
    setVal(box(/Ask a question/), 'Unsent local question')
    await user.click(btn(`Actions for ${RECENT}`))
    await user.click(btn(`${op} ${RECENT}`))
    expect(await history().findByRole('alert')).toHaveTextContent(
      `Could not ${op.toLowerCase()} this conversation. Try again.`,
    )
    expect(screen.queryByText(/Internal service detail/)).toBeNull()
    expect(box(/Ask a question/)).toHaveValue('Unsent local question')
    expect(screen.getByText('cv_recent body')).toBeVisible()
    expect(btn(RECENT)).toHaveAttribute('aria-current', 'true')
  })

  it('prevents reopening a pending archive after switching scopes and during refresh', async () => {
    const archive = gate()
    const reload = gate()
    server.use(
      http.post('/api/conversations/cv_recent/archive', async () => {
        await archive.enter()
        state.recent = []
        return json({ ok: true })
      }),
    )
    const user = openChat()
    await user.click(await findBtn(`Actions for ${RECENT}`))
    await user.click(btn(`Archive ${RECENT}`))
    await archive.entered()
    await user.click(btn('Archived'))
    await findBtn(`Restore ${ARCHIVED}`)
    await user.click(btn('Recent'))
    expect(await findBtn(RECENT)).toBeDisabled()
    state.onList = async () => {
      await reload.enter()
      return json([])
    }
    await archive.finish()
    await reload.entered()
    expect(queryBtn(RECENT)).toBeNull()
    await reload.finish()
    expect(state.turns).toEqual([])
  })

  it('limits a delayed archive to the chat that requested it', async () => {
    const archive = gate()
    state.recent.push(conv('cv_other', 'My rides'))
    server.use(
      http.post('/api/conversations/cv_recent/archive', async () => {
        await archive.enter()
        state.recent = state.recent.filter((c) => c.id !== 'cv_recent')
        return json({ ok: true })
      }),
    )
    const user = openChat()
    await user.click(await findBtn(RECENT))
    await screen.findByText('cv_recent body')
    setVal(box(/Ask a question/), 'Original draft')
    await user.click(btn(`Actions for ${RECENT}`))
    await user.click(btn(`Archive ${RECENT}`))
    await archive.entered()
    expect(box(/Ask a question/)).toBeDisabled()
    expect(box(/Ask a question/)).toHaveValue('Original draft')
    expect(btn('Ask')).toBeDisabled()
    await user.click(btn('My rides'))
    await screen.findByText('cv_other body')
    expect(box(/Ask a question/)).toBeEnabled()
    await user.type(box(/Ask a question/), 'My next ride')
    await archive.finish()
    await waitFor(() => expect(queryBtn(RECENT)).toBeNull())
    expect(btn('My rides')).toHaveAttribute('aria-current', 'true')
    expect(box(/Ask a question/)).toHaveValue('My next ride')
    expect(box(/Ask a question/)).toHaveFocus()
  })

  it('restores archived chats without reading or changing active chat and draft', async () => {
    const confirm = vi.spyOn(window, 'confirm')
    server.use(
      http.post('/api/conversations/cv_archived/restore', () => json({}, { status: 500 }), {
        once: true,
      }),
    )
    const user = openChat()
    expect(scopes()).toEqual(['true', 'false'])
    await user.click(await findBtn(RECENT))
    await screen.findByText('cv_recent body')
    await user.type(box(/Ask a question/), 'Keep this draft')
    await user.click(btn('Archived'))
    expect(scopes()).toEqual(['false', 'true'])
    await findBtn(`Restore ${ARCHIVED}`)
    expect(history().getByText(ARCHIVED)).toBeInTheDocument()
    expect([queryBtn(ARCHIVED), queryBtn(`Actions for ${ARCHIVED}`)]).toEqual([null, null])
    await user.click(btn(`Restore ${ARCHIVED}`))
    expect(await history().findByRole('alert')).toHaveTextContent(
      'Could not restore this conversation. Try again.',
    )
    expect(btn(`Restore ${ARCHIVED}`)).toHaveFocus()
    await user.click(btn(`Restore ${ARCHIVED}`))
    await history().findByText('No archived conversations.')
    expect(history().getByText('Restored to Recent.')).toBeVisible()
    expect(history().queryByRole('alert')).toBeNull()
    expect(confirm).not.toHaveBeenCalled()
    expect(scopes()).toEqual(['false', 'true'])
    expect(state.turns).toEqual(['cv_recent'])
    expect(screen.getByText('cv_recent body')).toBeVisible()
    expect(box(/Ask a question/)).toHaveValue('Keep this draft')
    await user.click(btn('Recent'))
    expect(await findBtn(RECENT)).toHaveAttribute('aria-current', 'true')
    await user.click(await findBtn(ARCHIVED))
    await screen.findByText('cv_archived body')
    expect(btn(ARCHIVED)).toHaveAttribute('aria-current', 'true')
    expect(state.turns).toEqual(['cv_recent', 'cv_archived'])
  })

  it('handles archived loading, error retry, search, empty state, and stale responses', async () => {
    const [load, scope, oldSearch] = [gate(), gate(), gate()]
    let phase: 'fail' | 'ok' | 'stale' = 'fail'
    state.onList = async (archived, q) => {
      if (archived && phase === 'fail') {
        phase = 'ok'
        await load.enter()
        return json({}, { status: 500 })
      }
      if (archived && phase === 'stale') {
        await scope.enter()
        return json([conv('s', 'Stale')])
      }
      if (!archived && q === 'run') {
        await oldSearch.enter()
        return json([conv('r', 'Old')])
      }
      return !archived && q === 'tempo' ? json([conv('t', 'Tempo')]) : undefined
    }
    const user = openChat()
    await findBtn(RECENT)
    await user.click(btn('Archived'))
    await load.entered()
    expect(history().getByRole('status')).toHaveTextContent('Loading archived conversations…')
    await load.finish()
    await history().findByRole('alert')
    await user.click(btn('Reload history'))
    await findBtn(`Restore ${ARCHIVED}`)
    expect(history().queryByRole('alert')).toBeNull()
    const archQ = '/api/conversations?archived=true&search='
    setVal(search(), 'sleep')
    await waitFor(() => expect(state.requests).toContain(`${archQ}sleep`))
    setVal(search(), 'none')
    await history().findByText('No matching archived conversations.')
    expect(state.requests).toContain(`${archQ}none`)
    setVal(search(), '')
    await user.click(btn('Recent'))
    await findBtn(RECENT)
    phase = 'stale'
    await user.click(btn('Archived'))
    await scope.entered()
    await user.click(btn('Recent'))
    await findBtn(RECENT)
    await scope.finish()
    expect(queryBtn('Restore Stale')).toBeNull()
    setVal(search(), 'run')
    await oldSearch.entered()
    setVal(search(), 'tempo')
    await findBtn('Tempo')
    await oldSearch.finish()
    expect(queryBtn('Old')).toBeNull()
  })

  const stub409 = (message = 'Unavailable.') =>
    server.use(
      http.post('/api/chat', () =>
        json({ detail: { code: 'data_unavailable', message } }, { status: 409 }),
      ),
    )
  const stubDataset = (id: string | null) =>
    server.use(
      http.get('/api/settings', () =>
        json({
          dataset: id ? { id, coverage_start: null, coverage_end: null, counts: {} } : null,
          provider: { provider: 'local', mode: 'local_only' },
          quality: { metric_states: {} },
        }),
      ),
    )
  const submit = async (user: ReturnType<typeof userEvent.setup>, text: string) => {
    setVal(box(/Ask a question/), text)
    await user.click(btn('Ask'))
  }
  const openRecent = async () => {
    const user = openChat()
    await user.click(await findBtn(RECENT))
    await screen.findByText('cv_recent body')
    return user
  }

  it('refreshes once per 409, keeps overlapping affected rows locked against older responses, and removes deleted rows', async () => {
    const [refreshA, refreshB] = [gate(), gate()]
    state.recent.push(conv('cv_b', 'My rides'), conv('cv_c', 'Tempo plan'))
    stub409()
    const user = await openRecent()
    await user.click(btn(`Actions for ${RECENT}`))

    const before = state.requests.length
    let calls = 0
    state.onList = async () => {
      calls += 1
      await (calls === 1 ? refreshA : refreshB).enter()
      return json(calls === 1 ? state.recent : state.recent.slice(1))
    }

    await submit(user, 'First stale')
    await screen.findByText('Conversation unavailable · Read-only')
    await refreshA.entered()
    for (const name of [RECENT, `Actions for ${RECENT}`]) expect(btn(name)).toBeDisabled()
    expect(queryBtn(`Delete ${RECENT}`)).toBeNull()
    expect(btn('My rides')).toBeEnabled()

    await user.click(btn('My rides'))
    await screen.findByText('cv_b body')
    await submit(user, '  Second stale  ')
    await screen.findByText('Conversation unavailable · Read-only')
    await refreshB.entered()
    const locked = [RECENT, `Actions for ${RECENT}`, 'My rides', 'Actions for My rides']
    for (const name of locked) expect(btn(name)).toBeDisabled()
    expect(btn('Tempo plan')).toBeEnabled()

    await refreshA.finish()
    for (const name of locked) expect(btn(name)).toBeDisabled()

    await refreshB.finish()
    await waitFor(() => expect(queryBtn(RECENT)).toBeNull())
    for (const name of ['My rides', 'Actions for My rides', 'Tempo plan']) {
      expect(btn(name)).toBeEnabled()
    }
    expect(queryBtn('Use draft in new chat')).toBeNull()
    await user.click(btn('Start new chat'))
    expect(box(/Ask a question/)).toHaveValue('  Second stale  ')
    expect(btn('Restore draft')).toBeDisabled()
    setVal(box(/Ask a question/), '')
    expect(btn('Restore draft')).toBeEnabled()
    await user.click(btn('Restore draft'))
    expect(box(/Ask a question/)).toHaveValue('First stale')
    expect(state.requests.length - before).toBe(2)
  })

  it('re-enables a surviving earlier-import row and its actions after 409 validation', async () => {
    const refresh = gate()
    stub409('Import changed.')
    const user = await openRecent()

    stubDataset('ds_next')
    state.onList = async () => {
      await refresh.enter()
      return undefined
    }
    await submit(user, 'Follow up after re-import')
    await screen.findByText('Earlier import · Read-only')
    await refresh.entered()
    expect(btn(RECENT)).toBeDisabled()

    state.onList = null
    await refresh.finish()
    await waitFor(() => expect(btn(RECENT)).toBeEnabled())
    expect(btn(RECENT)).toHaveAttribute('aria-current', 'true')
    await user.click(btn(`Actions for ${RECENT}`))
    await user.click(btn(`Rename ${RECENT}`))
    setVal(box('New conversation title'), 'Earlier runs renamed')
    await user.click(btn('Save'))
    await waitFor(() => expect(state.patches).toEqual(['Earlier runs renamed']))
  })

  it('recovers from failed 409 refresh via Reload history and ignores late older create-list responses', async () => {
    state.recent.push(conv('cv_other', 'My rides'))
    stub409()
    const user = await openRecent()
    const toggle = btn('History')
    await user.click(toggle)
    await user.click(btn(`Actions for ${RECENT}`))

    state.recent = state.recent.filter((c) => c.id !== 'cv_recent')
    state.onList = async () => json({}, { status: 500 })
    await submit(user, '  Draft kept  ')
    await findBtn('Reload history')
    act(() => btn('Reload history').focus())
    await user.keyboard('{Escape}')
    expect(toggle).toHaveAttribute('aria-expanded', 'false')

    await user.click(btn('Use draft in new chat'))
    expect(box(/Ask a question/)).toHaveValue('  Draft kept  ')
    state.onList = null
    await user.click(toggle)
    await user.click(btn('Reload history'))
    await findBtn('My rides')
    expect(queryBtn(RECENT)).toBeNull()

    const [oldCreateList, chatGate] = [gate(), gate()]
    let listCall = 0
    state.onList = async () => {
      if (++listCall > 1) return json(state.recent)
      await oldCreateList.enter()
      return json([conv('cv_new', 'First question'), ...state.recent])
    }
    server.use(
      http.post('/api/conversations', () => json({ id: 'cv_new' })),
      http.post('/api/chat', async () => {
        await chatGate.enter()
        return json({ detail: { code: 'data_unavailable', message: 'Gone.' } }, { status: 409 })
      }),
    )
    await submit(user, 'First question')
    await oldCreateList.entered()
    await chatGate.entered()
    await chatGate.finish()
    await findBtn('Restore draft')
    await waitFor(() => expect(listCall).toBe(2))
    await oldCreateList.finish()
    expect(queryBtn('First question')).toBeNull()
  })

  it('preserves active search and Archived scope on 409 data_unavailable', async () => {
    state.recent.push(conv('cv_other', 'Evening rides'))
    stub409()
    const user = await openRecent()

    setVal(search(), 'Morning')
    await waitFor(() => expect(state.requests).toContain('/api/conversations?search=Morning'))
    const beforeSearch = state.requests.length
    state.recent = state.recent.filter((c) => c.id !== 'cv_recent')
    await submit(user, 'Stale while searching')
    await history().findByText('No matching conversations.')
    expect(search()).toHaveValue('Morning')
    expect(state.requests.slice(beforeSearch)).toEqual(['/api/conversations?search=Morning'])

    setVal(search(), '')
    await user.click(await findBtn('Evening rides'))
    await screen.findByText('cv_other body')
    await user.click(btn('Archived'))
    await findBtn(`Restore ${ARCHIVED}`)
    const beforeArchived = state.requests.length
    state.recent = []
    await submit(user, 'Stale while archived')
    await screen.findByText('Conversation unavailable · Read-only')
    expect(scopes()).toEqual(['false', 'true'])
    expect(state.requests.length).toBe(beforeArchived)
    await user.click(btn('Recent'))
    await history().findByText('Your conversations will appear here.')
  })

  it('skips history refresh on non-stale errors and 200 no-active-import envelopes', async () => {
    const user = await openRecent()
    const before = state.requests.length
    const noImport = {
      template_id: 'fallback',
      data: { reason: 'no_matching_data', message: 'Import data in Settings.' },
      narrative: 'Import data in Settings.',
      metadata: {
        api_version: 'v1',
        provenance: 'deterministic_local',
        dataset_version_id: null,
        turn_id: null,
      },
    }
    for (const [reply, text] of [
      [() => json({ detail: 'Database is busy.' }, { status: 409 }), 'Database is busy.'],
      [
        () => json({ detail: { code: 'data_unavailable', message: 'Later.' } }, { status: 503 }),
        'Later.',
      ],
      [() => json({ detail: 'Server error.' }, { status: 500 }), 'Server error.'],
      [() => json(noImport), 'No active import · Read-only'],
    ] as const) {
      if (text.startsWith('No active')) stubDataset(null)
      server.use(http.post('/api/chat', reply))
      await submit(user, 'Check')
      await screen.findByText(text)
    }
    expect(state.requests.length).toBe(before)
  })
})
