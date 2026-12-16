import { render, screen, within } from '@testing-library/react'
import {
  DiagnosticsLatencyTable,
  DiagnosticsOverviewStrip,
  DiagnosticsRecentEventsSection,
} from '@/components/diagnostics-tables'

const overview = {
  totalEvents: 1,
  areaCount: 1,
  failureCount: 0,
  noticeCount: 1,
  cacheHits: 1,
  cacheMisses: 0,
  cacheHitRate: 1,
}

it('pairs singular count labels with the measured hit rate', () => {
  const { rerender } = render(<DiagnosticsOverviewStrip {...overview} />)
  expect(screen.getByText('1 area')).toBeInTheDocument()
  expect(screen.getByText('1 notice counted separately')).toBeInTheDocument()
  expect(screen.getByText('1 hit · 0 misses · 1 attempt')).toBeInTheDocument()
  expect(screen.getByText('100%')).toBeInTheDocument()

  rerender(
    <DiagnosticsOverviewStrip
      {...overview}
      areaCount={2}
      noticeCount={2}
      cacheHits={0}
      cacheMisses={1}
      cacheHitRate={0}
    />,
  )
  expect(screen.getByText('2 areas')).toBeInTheDocument()
  expect(screen.getByText('2 notices counted separately')).toBeInTheDocument()
  expect(screen.getByText('0 hits · 1 miss · 1 attempt')).toBeInTheDocument()
  expect(screen.getByText('0%')).toBeInTheDocument()
})

it('orders failures before retained events and chat cache hit rate in reading order', () => {
  render(<DiagnosticsOverviewStrip {...overview} />)
  const region = screen.getByRole('region', { name: 'Retained diagnostics overview' })
  const failures = within(region).getByText('Failures')
  const retained = within(region).getByText('Retained events')
  const cacheRate = within(region).getByText('Chat cache hit rate')
  expect(failures.compareDocumentPosition(retained) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  expect(
    retained.compareDocumentPosition(cacheRate) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy()
})

it.each([null, Number.NaN, -1, 1.5])(
  'keeps a known miss count when hits are invalid (%s)',
  (hits) => {
    render(<DiagnosticsOverviewStrip {...overview} cacheHits={hits} cacheMisses={1} />)
    expect(screen.getByText('— hits · 1 miss · — attempts')).toBeInTheDocument()
    expect(screen.queryByText(/%/)).not.toBeInTheDocument()
  },
)

it('leaves absent breakdowns and an unsafe attempt total unmeasured', () => {
  render(
    <DiagnosticsOverviewStrip
      {...overview}
      areaCount={null}
      failureCount={null}
      cacheMisses={Number.MAX_SAFE_INTEGER}
    />,
  )
  expect(screen.queryByText(/areas?$/)).not.toBeInTheDocument()
  expect(screen.getAllByText('—')).toHaveLength(2)
  expect(screen.getByText(/— attempts$/)).toBeInTheDocument()
})

it.each([0, Number.NaN, -1])(
  'omits the separate-notice note when notice count is zero or invalid (%s)',
  (noticeCount) => {
    render(<DiagnosticsOverviewStrip {...overview} noticeCount={noticeCount} />)
    expect(screen.queryByText(/counted separately/i)).not.toBeInTheDocument()
  },
)

it.each([
  { ms: null, label: '—' },
  { ms: 0, label: '0 ms' },
  { ms: 0.0004, label: '<0.001 ms' },
])('renders mean and p95 as $label for a single event', ({ ms, label }) => {
  const row = {
    key: 'chat',
    label: 'Chat requests',
    count: 1,
    meanDurationMs: ms,
    p95DurationMs: ms,
  }
  render(<DiagnosticsLatencyTable rows={[row]} />)
  const table = screen.getByRole('table', { name: 'Measured latency by area' })
  expect(
    within(table)
      .getAllByRole('cell')
      .map((cell) => cell.textContent),
  ).toEqual(['1', label, label])
})

it('explains small-sample p95 and displays measured, untimed, and zero-p95 rows', () => {
  render(
    <DiagnosticsLatencyTable
      rows={[
        { key: 'chat', label: 'Chat requests', count: 2, meanDurationMs: 5.4, p95DurationMs: 8.1 },
        {
          key: 'panel',
          label: 'Dashboard panels',
          count: 2,
          meanDurationMs: null,
          p95DurationMs: null,
        },
        { key: 'query', label: 'Local queries', count: 20, meanDurationMs: 50, p95DurationMs: 0 },
      ]}
    />,
  )

  expect(
    screen.getByText(
      'Events include untimed activity. Mean and p95 use timed events only. For 1–19 samples, p95 is the longest time.',
    ),
  ).toBeInTheDocument()

  const rows = within(screen.getByRole('table', { name: 'Measured latency by area' }))
    .getAllByRole('row')
    .slice(1)
  expect(
    rows.map((row) =>
      within(row)
        .getAllByRole('cell')
        .map((c) => c.textContent),
    ),
  ).toEqual([
    ['2', '5.4 ms', '8.1 ms'],
    ['2', '—', '—'],
    ['20', '50 ms', '0 ms'],
  ])
})

it('exposes the latency table wrapper as a focusable named region', () => {
  render(
    <DiagnosticsLatencyTable
      rows={[
        { key: 'chat', label: 'Chat requests', count: 1, meanDurationMs: 5, p95DurationMs: 5 },
      ]}
    />,
  )
  const region = screen.getByRole('region', { name: 'Measured latency by area' })
  expect(region).toHaveAttribute('tabindex', '0')
  expect(region).toHaveClass('tti-diag-focus')
  region.focus()
  expect(region).toHaveFocus()
  expect(
    within(region).getByRole('table', { name: 'Measured latency by area' }),
  ).toBeInTheDocument()
})

it('describes a single stale row without attaching a newer total', () => {
  const event = {
    id: 'de_1',
    category: 'chat',
    name: 'chat_request',
    status: 'ok',
    duration_ms: 12.5,
    counts: {},
    meta: {},
    created_at: '2026-08-05T00:00:00+00:00',
  }
  render(
    <DiagnosticsRecentEventsSection
      recentEvents={[event]}
      totalRetainedEvents={null}
      eventsError="Could not load recent local events."
      showAllEvents={false}
      actionBusy={false}
      refreshing={false}
      onToggleShowAll={vi.fn()}
      onRetry={vi.fn()}
    />,
  )
  expect(screen.getByText(/Showing the previously loaded row\./)).toBeInTheDocument()
  expect(screen.getByText('Showing 1 loaded.')).toBeInTheDocument()
})
