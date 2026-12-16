// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'
import { cancelImport, fetchImport, listImports, startImport } from '@/api/imports'

afterEach(() => vi.restoreAllMocks())

it.each([
  ['My export.xml', 'application/xml', undefined, 'My%20export.xml', 'application/xml'],
  ['Archive #1.zip.XML', 'text/plain', true, 'Archive%20%231.zip.XML', 'text/plain'],
  ['Synthetic Private.ZiP', 'application/octet-stream', undefined, 'export.zip', 'application/zip'],
  ['Another #2.ZIP', '', true, 'export.zip&include_routes=true', 'application/zip'],
] as const)(
  'streams %s with the exact filename and consent parameters',
  async (name, type, consent, query, mime) => {
    const file = new File(['synthetic'], name, { type })
    const read = vi.spyOn(file, 'arrayBuffer')
    const { signal } = new AbortController()
    const report =
      mime === 'application/zip'
        ? { archive: { routes_included: !!consent, routes_saved: consent ? 4 : 0 } }
        : {}
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(Response.json({ id: 'j1', report }))
    expect(await startImport(file, signal, consent)).toMatchObject({ id: 'j1', report })
    expect(fetchSpy).toHaveBeenCalledOnce()
    const [url, init] = fetchSpy.mock.calls[0]!
    expect(url).toBe('/api/imports?filename=' + query)
    expect(init).toMatchObject({ method: 'POST', headers: { 'Content-Type': mime } })
    expect(init?.signal).toBe(signal)
    expect(init?.body).toBe(file)
    // A naked ReadableStream fails here without a duplex option.
    expect(() => new Request('http://localhost/api/imports', init)).not.toThrow()
    expect(read).not.toHaveBeenCalled()
  },
)

it('lists, reads and cancels imports with the supplied abort signal and encoded identifiers', async () => {
  const controller = new AbortController()
  const fetchSpy = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(new Response('[]'))
    .mockResolvedValueOnce(new Response('{"id":"a/b","state":"running"}'))
    .mockResolvedValueOnce(new Response('{"id":"a/b","state":"failed"}'))
  expect(await listImports(controller.signal)).toEqual([])
  expect((await fetchImport('a/b', controller.signal)).state).toBe('running')
  expect((await cancelImport('a/b', controller.signal)).state).toBe('failed')
  expect(fetchSpy.mock.calls.map(([url]) => url)).toEqual([
    '/api/imports',
    '/api/imports/a%2Fb',
    '/api/imports/a%2Fb',
  ])
  expect(fetchSpy.mock.calls[2]?.[1]).toMatchObject({ method: 'DELETE', signal: controller.signal })
})
