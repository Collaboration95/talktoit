import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import {
  archiveConversation,
  createConversation,
  deleteConversation,
  getConversationTurns,
  listConversations,
  renameConversation,
  restoreConversation,
} from '@/api/conversations'

const server = setupServer()
beforeAll(() => server.listen({ onUnhandledRequest: 'error' }))
afterEach(() => server.resetHandlers())
afterAll(() => server.close())

describe('local conversation API', () => {
  it('creates, searches, reads, renames, archives, restores, and deletes local history', async () => {
    server.use(
      http.post('/api/conversations', async ({ request }) => {
        expect(await request.json()).toEqual({ title: 'Runs' })
        return HttpResponse.json({ id: 'cv_1' })
      }),
      http.get('/api/conversations', ({ request }) => {
        expect(new URL(request.url).search).toBe('?search=morning%20run')
        return HttpResponse.json([
          { id: 'cv_1', title: 'Runs', created_at: 'now', updated_at: 'now' },
        ])
      }),
      http.get('/api/conversations/cv_1/turns', () =>
        HttpResponse.json([
          {
            id: 'tr_1',
            question: 'Last run?',
            state: 'completed',
            response_json: '{"template_id":"fallback"}',
          },
        ]),
      ),
      http.patch('/api/conversations/cv_1', async ({ request }) => {
        expect(await request.json()).toEqual({ title: 'Morning runs' })
        return HttpResponse.json({ ok: true })
      }),
      http.post('/api/conversations/cv_1/archive', () => HttpResponse.json({ ok: true })),
      http.post('/api/conversations/cv_1/restore', () => HttpResponse.json({ ok: true })),
      http.delete('/api/conversations/cv_1', () => HttpResponse.json({ ok: true })),
    )

    expect(await createConversation('Runs')).toBe('cv_1')
    expect(await listConversations('morning run')).toHaveLength(1)
    expect(await getConversationTurns('cv_1')).toEqual([
      {
        id: 'tr_1',
        question: 'Last run?',
        state: 'completed',
        response_json: '{"template_id":"fallback"}',
      },
    ])
    await renameConversation('cv_1', 'Morning runs')
    await archiveConversation('cv_1')
    await restoreConversation('cv_1')
    await deleteConversation('cv_1')
  })

  it('preserves unarchived list URLs and encodes archived and search params', async () => {
    const requested: string[] = []
    server.use(
      http.get('/api/conversations', ({ request }) => {
        const url = new URL(request.url)
        requested.push(`${url.pathname}${url.search}`)
        return HttpResponse.json([])
      }),
    )

    await listConversations()
    await listConversations('   ')
    await listConversations(' morning run ', false)
    await listConversations('', true)
    await listConversations('   ', true)
    await listConversations(' morning run & pace ', true)

    expect(requested).toEqual([
      '/api/conversations',
      '/api/conversations',
      '/api/conversations?search=morning%20run',
      '/api/conversations?archived=true',
      '/api/conversations?archived=true',
      '/api/conversations?archived=true&search=morning%20run%20%26%20pace',
    ])
  })

  it('encodes conversation ids when restoring', async () => {
    let pathname = ''
    server.use(
      http.post('/api/conversations/:id/restore', ({ request }) => {
        pathname = new URL(request.url).pathname
        return HttpResponse.json({ ok: true })
      }),
    )

    await restoreConversation('cv/1 2')
    expect(pathname).toBe('/api/conversations/cv%2F1%202/restore')
  })

  it('rejects failed local-history requests', async () => {
    server.use(
      http.get('/api/conversations', () => HttpResponse.json({}, { status: 500 })),
      http.post('/api/conversations/cv_1/restore', () =>
        HttpResponse.json({ detail: 'Conversation not found' }, { status: 404 }),
      ),
    )

    await expect(listConversations()).rejects.toThrow('Could not load conversations')
    await expect(listConversations('', true)).rejects.toThrow('Could not load conversations')
    await expect(restoreConversation('cv_1')).rejects.toThrow(
      'Request failed: Conversation not found',
    )
  })

  it('sends a create guard and reports only a problem-detail data_unavailable as scope loss', async () => {
    const bodies: unknown[] = []
    const replies: Record<string, () => Response> = {
      ds_ok: () => HttpResponse.json({ id: 'cv_ok' }),
      ds_moved: () =>
        HttpResponse.json(
          { detail: { code: 'data_unavailable', message: 'The active import changed.' } },
          { status: 409 },
        ),
      ds_busy: () => HttpResponse.json({ detail: 'Health data is busy.' }, { status: 409 }),
      ds_bare: () => HttpResponse.json({}, { status: 409 }),
      ds_down: () => new HttpResponse('Internal Server Error /srv/app.py', { status: 500 }),
      ds_offline: () => HttpResponse.error(),
    }
    server.use(
      http.post('/api/conversations', async ({ request }) => {
        const body = (await request.json()) as { expected_dataset_version_id: string }
        bodies.push(body)
        return replies[body.expected_dataset_version_id]!()
      }),
    )

    await expect(createConversation('Steps', 'ds_ok')).resolves.toBe('cv_ok')
    expect(bodies).toEqual([{ title: 'Steps', expected_dataset_version_id: 'ds_ok' }])
    const failure = (id: string) => createConversation('Steps', id).catch((err: unknown) => err)
    expect(await failure('ds_moved')).toMatchObject({ status: 409, code: 'data_unavailable' })
    for (const [id, message] of [
      ['ds_busy', 'Health data is busy.'],
      ['ds_bare', 'Could not start this chat. Please try again.'],
      ['ds_down', 'Could not start this chat. Please try again.'],
      ['ds_offline', 'Could not start this chat. Please try again.'],
    ] as const) {
      const err = await failure(id)
      expect(err).toMatchObject({ message })
      expect(err).not.toMatchObject({ code: 'data_unavailable' })
    }
  })

  it('accepts valid opaque ASCII ids unchanged on ordinary and guarded create', async () => {
    const validIds = ['c1', 'cv_1', 'conv-123-abc', 'a'.repeat(128)] as const
    let currentId = ''
    server.use(http.post('/api/conversations', () => HttpResponse.json({ id: currentId })))

    for (const id of validIds) {
      currentId = id
      await expect(createConversation('Runs')).resolves.toBe(id)
      await expect(createConversation('Runs', 'ds_ok')).resolves.toBe(id)
    }
  })

  it('rejects malformed 2xx create bodies with a safe error on both branches', async () => {
    const safeError = 'Could not start this chat. Please try again.'
    const badReplies: (() => Response)[] = [
      () => new HttpResponse('<html>leak /srv/app.py</html>', { status: 200 }),
      () => HttpResponse.json(null),
      () => HttpResponse.json(['cv_1']),
      () => HttpResponse.json({}),
      () => HttpResponse.json({ id: 123 }),
      () => HttpResponse.json({ id: '' }),
      () => HttpResponse.json({ id: '   ' }),
      () => HttpResponse.json({ id: ' cv_1 ' }),
      () => HttpResponse.json({ id: '__proto__' }),
      () => HttpResponse.json({ id: '../cv_1' }),
      () => HttpResponse.json({ id: 'cv_1\n' }),
      () => HttpResponse.json({ id: 'a'.repeat(129) }),
    ]
    let reply: () => Response = () => HttpResponse.json({})
    server.use(http.post('/api/conversations', () => reply()))

    for (const makeReply of badReplies) {
      reply = makeReply
      for (const call of [
        () => createConversation('Runs'),
        () => createConversation('Runs', 'ds_ok'),
      ]) {
        const err = await call().catch((caught: unknown) => caught)
        expect(err).toBeInstanceOf(Error)
        expect(err).toMatchObject({ message: safeError })
        expect(err).not.toMatchObject({ code: 'data_unavailable' })
      }
    }

    reply = () => HttpResponse.json({ detail: 'Database locked' }, { status: 500 })
    await expect(createConversation('Runs')).rejects.toThrow('Request failed: Database locked')

    reply = () => HttpResponse.error()
    const networkErr = await createConversation('Runs').catch((caught: unknown) => caught)
    expect(networkErr).toBeInstanceOf(Error)
    expect(networkErr).not.toMatchObject({ message: safeError })
  })
})
