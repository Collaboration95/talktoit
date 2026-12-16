import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import {
  buildLatencyRows,
  buildStatusBreakdown,
  formatCacheHitRate,
  formatDurationMs,
  formatSafeDiagnosticsError,
  sanitizeRedactedExport,
} from '@/components/diagnostics-format'
import { DiagnosticsView } from '@/components/diagnostics-view'
import { formatDateTime } from '@/lib/format'

const server = setupServer()
beforeAll(() => server.listen({ onUnhandledRequest: 'error' }))
afterEach(() => server.resetHandlers())
afterAll(() => server.close())

const SUMMARY = {
  total_events: 4,
  by_category: {
    chat: { count: 2, mean_duration_ms: 20, p95_duration_ms: 25 },
    panel: { count: 2, mean_duration_ms: null, p95_duration_ms: null },
  },
  status_counts: { ok: 3, empty: 1 },
  cache: { hits: 1, misses: 1, hit_rate: 0.5 },
  cache_outcomes: { cached: 1, deterministic_local: 1 },
}

const EVENTS = {
  count: 2,
  events: [
    {
      id: 'de_1',
      category: 'chat',
      name: 'chat_request',
      status: 'ok',
      duration_ms: 20,
      counts: {},
      meta: { plan_mode: 'local' },
      created_at: '2026-08-05T00:00:00+00:00',
    },
    {
      id: 'de_2',
      category: 'panel',
      name: 'panel:steps',
      status: 'empty',
      duration_ms: null,
      counts: {},
      meta: { panel_name: 'steps' },
      created_at: '2026-08-05T00:00:01+00:00',
    },
  ],
}

function seedSuccess() {
  server.use(
    http.get('/api/diagnostics', () => HttpResponse.json(SUMMARY)),
    http.get('/api/diagnostics/events', () => HttpResponse.json(EVENTS)),
  )
}

describe('DiagnosticsView', () => {
  it('shows loading then the aggregate summary', async () => {
    seedSuccess()
    render(<DiagnosticsView />)
    expect(screen.getByText(/loading local diagnostics/i)).toBeInTheDocument()
    await waitFor(() => expect(screen.getByText('4')).toBeInTheDocument())
    expect(screen.getByText('50%')).toBeInTheDocument()
    expect(screen.getAllByText(/chat requests/i).length).toBeGreaterThanOrEqual(1)
    await act(async () => {})
  })

  it('shows recent events and the empty-panel event', async () => {
    seedSuccess()
    render(<DiagnosticsView />)
    await waitFor(() => expect(screen.getByText('chat_request')).toBeInTheDocument())
    expect(screen.getByText('panel:steps')).toBeInTheDocument()
    await act(async () => {})
  })

  it('renders the empty state when no events exist', async () => {
    server.use(
      http.get('/api/diagnostics', () => HttpResponse.json({ ...SUMMARY, total_events: 0 })),
      http.get('/api/diagnostics/events', () => HttpResponse.json({ count: 0, events: [] })),
    )
    render(<DiagnosticsView />)
    await waitFor(() => expect(screen.getByText(/no events recorded yet/i)).toBeInTheDocument())
    await act(async () => {})
  })

  it('shows an error state when the API fails', async () => {
    server.use(
      http.get('/api/diagnostics', () => HttpResponse.json({}, { status: 500 })),
      http.get('/api/diagnostics/events', () => HttpResponse.json({}, { status: 500 })),
    )
    render(<DiagnosticsView />)
    await waitFor(() =>
      expect(screen.getByText(/diagnostics request failed: 500/i)).toBeInTheDocument(),
    )
    await act(async () => {})
  })

  it('clears diagnostics only after confirmation', async () => {
    seedSuccess()
    server.use(http.delete('/api/diagnostics', () => HttpResponse.json({ cleared: 4 })))
    render(<DiagnosticsView />)
    await waitFor(() => expect(screen.getByText(/clear diagnostics/i)).toBeInTheDocument())

    const clearButton = screen.getByRole('button', { name: /clear diagnostics/i })
    await userEvent.click(clearButton)
    expect(
      screen.getByRole('button', { name: /confirm: clear diagnostics\?/i }),
    ).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: /confirm: clear diagnostics\?/i }))
    await waitFor(() => expect(screen.getAllByText(/clear diagnostics/i).length).toBeGreaterThan(0))
    await act(async () => {})
  })

  it('renders fractional, zero, sub-ms, and unknown durations plus formatted timestamps', async () => {
    const firstIso = '2026-08-05T00:00:00+00:00'
    const secondIso = '2026-08-05T01:30:00+00:00'
    server.use(
      http.get('/api/diagnostics', () =>
        HttpResponse.json({
          total_events: 6,
          by_category: {
            planner: { count: 2, mean_duration_ms: 0, p95_duration_ms: 0.045 },
            query: { count: 2, mean_duration_ms: 0.42, p95_duration_ms: 12.5 },
            narrator: { count: 1, mean_duration_ms: 125.4, p95_duration_ms: 1250 },
            panel: { count: 1, mean_duration_ms: null, p95_duration_ms: null },
          },
          status_counts: { ok: 6 },
          cache: { hits: 0, misses: 3, hit_rate: 0 },
          cache_outcomes: { deterministic_local: 3 },
        }),
      ),
      http.get('/api/diagnostics/events', () =>
        HttpResponse.json({
          count: 3,
          events: [
            {
              id: 'de_zero',
              category: 'planner',
              name: 'local_plan',
              status: 'ok',
              duration_ms: 0,
              counts: {},
              meta: {},
              created_at: firstIso,
            },
            {
              id: 'de_subms',
              category: 'query',
              name: 'get_last_workout',
              status: 'ok',
              duration_ms: 0.0004,
              counts: {},
              meta: {},
              created_at: secondIso,
            },
            {
              id: 'de_null',
              category: 'panel',
              name: 'panel:sleep',
              status: 'empty',
              duration_ms: null,
              counts: {},
              meta: {},
              created_at: 'not-a-date',
            },
          ],
        }),
      ),
    )

    render(<DiagnosticsView />)
    await waitFor(() => expect(screen.getByText('0%')).toBeInTheDocument())
    expect(screen.getByText('0 hits · 3 misses · 3 attempts')).toBeInTheDocument()
    expect(screen.getAllByText('0 ms').length).toBeGreaterThanOrEqual(2)
    expect(screen.getByText('0.045 ms')).toBeInTheDocument()
    expect(screen.getByText('0.42 ms')).toBeInTheDocument()
    expect(screen.getByText('12.5 ms')).toBeInTheDocument()
    expect(screen.getByText('125.4 ms')).toBeInTheDocument()
    expect(screen.getByText('1,250 ms')).toBeInTheDocument()
    expect(screen.getByText('<0.001 ms')).toBeInTheDocument()
    expect(screen.getByText(formatDateTime(firstIso))).toBeInTheDocument()
    expect(screen.getByText(formatDateTime(secondIso))).toBeInTheDocument()
  })

  it('distinguishes explicit failure statuses from empty, cancelled, degraded, and over_threshold', async () => {
    server.use(
      http.get('/api/diagnostics', () =>
        HttpResponse.json({
          total_events: 21,
          by_category: {
            chat: { count: 15, mean_duration_ms: 34.2, p95_duration_ms: 88.5 },
            app: { count: 2, mean_duration_ms: null, p95_duration_ms: null },
            benchmark: { count: 2, mean_duration_ms: 15.1, p95_duration_ms: 22.8 },
            panel: { count: 2, mean_duration_ms: 5, p95_duration_ms: 6 },
          },
          status_counts: {
            ok: 5,
            success: 2,
            empty: 2,
            cancelled: 3,
            degraded: 1,
            over_threshold: 1,
            error: 1,
            failed: 1,
            http: 1,
            provider_unavailable: 1,
            timeout: 1,
            data_unavailable: 1,
            internal: 1,
          },
          cache: { hits: 2, misses: 3, hit_rate: 0.4 },
          cache_outcomes: {
            cached: 1,
            semantic_cached: 1,
            deterministic_local: 3,
            error: 7,
          },
        }),
      ),
      http.get('/api/diagnostics/events', () => HttpResponse.json({ count: 0, events: [] })),
    )

    render(<DiagnosticsView />)
    await waitFor(() => expect(screen.getByText('21')).toBeInTheDocument())

    const overview = screen.getByLabelText('Retained diagnostics overview')
    expect(within(overview).getByText('7')).toBeInTheDocument()
    expect(within(overview).getByText(/7 notices counted separately/i)).toBeInTheDocument()
    expect(within(overview).getByText('40%')).toBeInTheDocument()
    expect(within(overview).getByText('2 hits · 3 misses · 5 attempts')).toBeInTheDocument()

    const statusSection = screen.getByRole('region', { name: 'Recorded statuses' })
    expect(within(statusSection).getByText('Empty')).toBeInTheDocument()
    expect(within(statusSection).getByText('Cancelled')).toBeInTheDocument()
    expect(within(statusSection).getByText('Degraded')).toBeInTheDocument()
    expect(within(statusSection).getByText('Over threshold')).toBeInTheDocument()
    expect(within(statusSection).getByText('Provider unavailable')).toBeInTheDocument()
    expect(within(statusSection).getByText('Timed out')).toBeInTheDocument()

    const outcomesSection = screen.getByRole('region', { name: 'Chat cache outcomes' })
    expect(within(outcomesSection).getByText('Exact cache hit')).toBeInTheDocument()
    expect(within(outcomesSection).getByText('Semantic cache hit')).toBeInTheDocument()
    expect(within(outcomesSection).getByText('Deterministic local')).toBeInTheDocument()
    expect(within(outcomesSection).getByText('Chat error')).toBeInTheDocument()
  })

  it('handles fully empty and sparse summaries without fabricated totals or averaged means', async () => {
    server.use(
      http.get('/api/diagnostics', () =>
        HttpResponse.json({
          total_events: 0,
          by_category: {},
          status_counts: {},
          cache: { hits: 0, misses: 0, hit_rate: null },
          cache_outcomes: {},
        }),
      ),
      http.get('/api/diagnostics/events', () => HttpResponse.json({ count: 0, events: [] })),
    )

    render(<DiagnosticsView />)
    await waitFor(() => expect(screen.getByText(/no events recorded yet/i)).toBeInTheDocument())
    expect(screen.getByText('0 hits · 0 misses · 0 attempts')).toBeInTheDocument()
    expect(screen.getByText('No area timings recorded yet.')).toBeInTheDocument()
    expect(screen.getByText('No statuses recorded yet.')).toBeInTheDocument()
    expect(screen.getByText('No chat cache outcomes recorded yet.')).toBeInTheDocument()
    expect(screen.getByText('—')).toBeInTheDocument()
  })

  it('clearly separates retained summary totals from the 50-row recent event limit', async () => {
    server.use(
      http.get('/api/diagnostics', () =>
        HttpResponse.json({
          ...SUMMARY,
          total_events: 120,
        }),
      ),
      http.get('/api/diagnostics/events', () => HttpResponse.json(EVENTS)),
    )

    render(<DiagnosticsView />)
    await waitFor(() => expect(screen.getByText('120')).toBeInTheDocument())
    expect(screen.getByText(/showing 2 loaded \(up to 50\) · 120 retained/i)).toBeInTheDocument()
  })

  it('renders semantic latency and recent event tables without filler copy', async () => {
    server.use(
      http.get('/api/diagnostics', () => HttpResponse.json(SUMMARY)),
      http.get('/api/diagnostics/events', () =>
        HttpResponse.json({
          count: 1,
          events: [
            {
              id: 'de_bench',
              category: 'benchmark',
              name: 'benchmark:chat_http_distinct_fresh',
              status: 'over_threshold',
              duration_ms: 42.5,
              counts: {},
              meta: {},
              created_at: '2026-08-05T00:00:00+00:00',
            },
          ],
        }),
      ),
    )

    render(<DiagnosticsView />)
    await waitFor(() => expect(screen.getByText('4')).toBeInTheDocument())

    const latencyTable = screen.getByRole('table', { name: 'Measured latency by area' })
    expect(within(latencyTable).getByRole('columnheader', { name: 'Area' })).toBeInTheDocument()
    expect(within(latencyTable).getByRole('columnheader', { name: 'Events' })).toBeInTheDocument()
    expect(within(latencyTable).getByRole('columnheader', { name: 'Mean' })).toBeInTheDocument()
    expect(within(latencyTable).getByRole('columnheader', { name: 'p95' })).toBeInTheDocument()
    expect(
      within(latencyTable).getByRole('rowheader', { name: 'Chat requests' }),
    ).toBeInTheDocument()

    const eventsTable = screen.getByRole('table', { name: 'Recent local events' })
    expect(within(eventsTable).getByRole('columnheader', { name: 'Time' })).toBeInTheDocument()
    expect(within(eventsTable).getByRole('columnheader', { name: 'Area' })).toBeInTheDocument()
    expect(within(eventsTable).getByRole('columnheader', { name: 'Operation' })).toBeInTheDocument()
    expect(within(eventsTable).getByRole('columnheader', { name: 'Status' })).toBeInTheDocument()
    expect(within(eventsTable).getByRole('columnheader', { name: 'Duration' })).toBeInTheDocument()
    expect(within(eventsTable).getByText('benchmark:chat_http_distinct_fresh')).toBeInTheDocument()

    const bodyText = (document.body.textContent ?? '').toLowerCase()
    expect(bodyText).not.toContain('derived from failure statuses only')
    expect(bodyText).not.toContain('healthy')
    expect(bodyText).not.toContain('retained chat response provenance counts')
  })

  it('collapses recent events to a compact subset and expands all loaded rows without extra fetches', async () => {
    let eventsRequests = 0
    const twelveEvents = Array.from({ length: 12 }, (_, index) => ({
      id: `de_${index + 1}`,
      category: 'chat',
      name: index === 0 ? 'chat_request' : index === 11 ? 'local_plan' : 'get_last_workout',
      status: 'ok',
      duration_ms: index + 1,
      counts: {},
      meta: {},
      created_at: `2026-08-05T00:00:${String(index).padStart(2, '0')}+00:00`,
    }))

    server.use(
      http.get('/api/diagnostics', () =>
        HttpResponse.json({
          ...SUMMARY,
          total_events: 1287,
        }),
      ),
      http.get('/api/diagnostics/events', () => {
        eventsRequests += 1
        return HttpResponse.json({ count: 12, events: twelveEvents })
      }),
    )

    render(<DiagnosticsView />)
    await waitFor(() => expect(screen.getByText('1,287')).toBeInTheDocument())

    const eventsTable = screen.getByRole('table', { name: 'Recent local events' })
    // 1 header row + 6 visible data rows
    expect(within(eventsTable).getAllByRole('row')).toHaveLength(7)
    expect(
      screen.getByText(/showing 6 of 12 loaded \(up to 50\) · 1,287 retained/i),
    ).toBeInTheDocument()
    expect(screen.queryByText('local_plan')).not.toBeInTheDocument()

    const showAllButton = screen.getByRole('button', { name: /^show all 12$/i })
    expect(showAllButton).toHaveAttribute('aria-expanded', 'false')

    await userEvent.click(showAllButton)
    expect(within(eventsTable).getAllByRole('row')).toHaveLength(13)
    expect(screen.getByText('local_plan')).toBeInTheDocument()
    expect(screen.getByText(/showing 12 loaded \(up to 50\) · 1,287 retained/i)).toBeInTheDocument()
    expect(eventsRequests).toBe(1)

    const showFewerButton = screen.getByRole('button', { name: /^show fewer$/i })
    expect(showFewerButton).toHaveAttribute('aria-expanded', 'true')

    await userEvent.click(showFewerButton)
    expect(within(eventsTable).getAllByRole('row')).toHaveLength(7)
    expect(screen.queryByText('local_plan')).not.toBeInTheDocument()
    expect(eventsRequests).toBe(1)
  })

  it('blocks raw server error detail, event ids/meta/counts, and unrecognized keys from UI', async () => {
    server.use(
      http.get('/api/diagnostics', () =>
        HttpResponse.json({
          total_events: 3,
          by_category: {
            chat: { count: 2, mean_duration_ms: 10, p95_duration_ms: 10 },
            private_user_area: { count: 1, mean_duration_ms: 5, p95_duration_ms: 5 },
          },
          status_counts: {
            ok: 2,
            secret_status_token_abc: 1,
          },
          cache: { hits: 0, misses: 0, hit_rate: null },
          cache_outcomes: {
            private_outcome_xyz: 1,
          },
        }),
      ),
      http.get('/api/diagnostics/events', () =>
        HttpResponse.json({
          count: 1,
          events: [
            {
              id: 'de_secret_event_id_999',
              category: 'private_cat_leak',
              name: '/Users/alice/private_export.xml',
              status: 'secret_status_token_abc',
              duration_ms: 14,
              counts: { secret_count_key: 777 },
              meta: { question: 'How was my heart rate last night?' },
              created_at: '2026-08-05T00:00:00+00:00',
            },
          ],
        }),
      ),
    )

    render(<DiagnosticsView />)
    await waitFor(() => expect(screen.getByText('Unrecognized operation')).toBeInTheDocument())
    expect(screen.getByText('Other area')).toBeInTheDocument()
    expect(screen.getByText('Other status')).toBeInTheDocument()
    expect(screen.getByText('Other outcome')).toBeInTheDocument()

    const bodyText = document.body.textContent ?? ''
    expect(bodyText).not.toContain('de_secret_event_id_999')
    expect(bodyText).not.toContain('private_user_area')
    expect(bodyText).not.toContain('private_cat_leak')
    expect(bodyText).not.toContain('private_export.xml')
    expect(bodyText).not.toContain('secret_status_token_abc')
    expect(bodyText).not.toContain('private_outcome_xyz')
    expect(bodyText).not.toContain('secret_count_key')
    expect(bodyText).not.toContain('777')
    expect(bodyText).not.toContain('heart rate last night')
  })

  it('never renders raw server error detail messages on summary failure', async () => {
    server.use(
      http.get('/api/diagnostics', () =>
        HttpResponse.json(
          { detail: 'SQLite failed at /Users/alice/app_state.db token=secret123' },
          { status: 500 },
        ),
      ),
      http.get('/api/diagnostics/events', () => HttpResponse.json({}, { status: 500 })),
    )

    render(<DiagnosticsView />)
    await waitFor(() =>
      expect(screen.getByText('Could not load local diagnostics.')).toBeInTheDocument(),
    )
    const bodyText = document.body.textContent ?? ''
    expect(bodyText).not.toContain('/Users/alice')
    expect(bodyText).not.toContain('secret123')
    expect(bodyText).not.toContain('SQLite')
  })
})

describe('diagnostics formatting and privacy helpers', () => {
  it('formats durations across zero, sub-ms, fractional, large, and invalid inputs', () => {
    expect(formatDurationMs(null)).toBe('—')
    expect(formatDurationMs(undefined)).toBe('—')
    expect(formatDurationMs(-1)).toBe('—')
    expect(formatDurationMs(Number.NaN)).toBe('—')
    expect(formatDurationMs(0)).toBe('0 ms')
    expect(formatDurationMs(0.0002)).toBe('<0.001 ms')
    expect(formatDurationMs(0.004)).toBe('0.004 ms')
    expect(formatDurationMs(0.05)).toBe('0.05 ms')
    expect(formatDurationMs(0.42)).toBe('0.42 ms')
    expect(formatDurationMs(12.5)).toBe('12.5 ms')
    expect(formatDurationMs(125.4)).toBe('125.4 ms')
    expect(formatDurationMs(1250)).toBe('1,250 ms')
  })

  it('returns — for null or zero-attempt cache rates while preserving 0%', () => {
    expect(formatCacheHitRate(null, 0)).toBe('—')
    expect(formatCacheHitRate(0, 0)).toBe('—')
    expect(formatCacheHitRate(0.5, 0)).toBe('—')
    expect(formatCacheHitRate(0, 4)).toBe('0%')
    expect(formatCacheHitRate(0.5, 2)).toBe('50%')
    expect(formatCacheHitRate(1 / 3, 3)).toBe('33.3%')
  })

  it('never averages unknown category means when grouping unknown areas', () => {
    const rows = buildLatencyRows({
      custom_a: { count: 2, mean_duration_ms: 10, p95_duration_ms: 12 },
      custom_b: { count: 3, mean_duration_ms: 50, p95_duration_ms: 60 },
    })
    expect(rows).toEqual([
      {
        key: '__other__',
        label: 'Other area',
        count: 5,
        meanDurationMs: null,
        p95DurationMs: null,
      },
    ])
  })

  it('counts only explicit failure statuses and ignores prototype keys', () => {
    const breakdown = buildStatusBreakdown({
      ok: 4,
      empty: 2,
      cancelled: 1,
      degraded: 1,
      over_threshold: 1,
      timeout: 2,
      internal: 1,
      constructor: 9,
    })
    expect(breakdown.failureCount).toBe(3)
    expect(breakdown.noticeCount).toBe(5)
    expect(breakdown.items.find((item) => item.key === '__other__')?.count).toBe(9)
  })

  it('rejects unredacted exports and strips arbitrary extra fields', () => {
    expect(sanitizeRedactedExport({ redacted: false, export: SUMMARY })).toEqual({
      ok: false,
      reason: 'not_redacted',
    })
    expect(sanitizeRedactedExport({ redacted: true, export: null })).toEqual({
      ok: false,
      reason: 'invalid_payload',
    })

    const result = sanitizeRedactedExport({
      redacted: true,
      exported_at: '2026-08-05T00:00:00+00:00',
      secret_top: 'leak',
      export: {
        ...SUMMARY,
        events: [{ id: 'de_1', name: 'private' }],
        by_category: {
          ...SUMMARY.by_category,
          private_area: { count: 1, mean_duration_ms: 1, p95_duration_ms: 1 },
        },
        status_counts: { ok: 3, private_status: 2 },
        cache_outcomes: { cached: 1, private_outcome: 4 },
      },
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.json).not.toContain('secret_top')
      expect(result.json).not.toContain('private_area')
      expect(result.json).not.toContain('private_status')
      expect(result.json).not.toContain('private_outcome')
      expect(result.json).not.toContain('events": [')
      expect(JSON.parse(result.json)).toEqual({
        total_events: 4,
        by_category: SUMMARY.by_category,
        status_counts: { ok: 3, other: 2 },
        cache: SUMMARY.cache,
        cache_outcomes: { cached: 1, other: 4 },
      })
    }
  })

  it('preserves numeric summary HTTP errors only when reason is standard or empty', () => {
    expect(
      formatSafeDiagnosticsError(new Error('Diagnostics request failed: 500'), 'Fallback', {
        preserveSummaryHttpStatus: true,
      }),
    ).toBe('Diagnostics request failed: 500')
    expect(
      formatSafeDiagnosticsError(
        new Error('Diagnostics request failed: 503 Service Unavailable'),
        'Fallback',
        { preserveSummaryHttpStatus: true },
      ),
    ).toBe('Diagnostics request failed: 503')
    expect(
      formatSafeDiagnosticsError(
        new Error('Diagnostics request failed: 500 leaked question text'),
        'Fallback',
        { preserveSummaryHttpStatus: true },
      ),
    ).toBe('Fallback')
    expect(
      formatSafeDiagnosticsError(
        new Error('Diagnostics request failed: /Users/alice/secret'),
        'Fallback',
        { preserveSummaryHttpStatus: true },
      ),
    ).toBe('Fallback')
  })
})
