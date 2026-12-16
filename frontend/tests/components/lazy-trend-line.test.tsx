import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { LazyTrendLine } from '@/charts/lazy-trend-line'
import { TrainingVolumePanel } from '@/components/training-volume-panel'

vi.mock('@/charts/trend-line', () => {
  throw new Error('synthetic rejected chart module')
})

it.each([
  [
    'Sleep interval coverage',
    'Sleep',
    'hours',
    [
      { bucket: '2024-12-28', value: 7.5 },
      { bucket: '2024-12-29', value: 2.5 },
      { bucket: '2024-12-30', value: null },
      { bucket: '2024-12-31', value: 0 },
    ],
    ['28 Dec 2024', '450 min', '29 Dec 2024', '150 min', '—', '0 min'],
  ],
  [
    'Steps Trend',
    'Steps',
    'count',
    [
      { bucket: '2026-06-09', value: 1 },
      { bucket: '2026-06-10', value: null },
      { bucket: '2026-06-11', value: 0 },
    ],
    ['9 Jun 2026', '1 step', '—', '0 steps'],
  ],
] as const)(
  'keeps formatted measured values, gaps and zero usable after a chart import failure (%s)',
  async (title, metricLabel, metricUnit, series, expected) => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const user = userEvent.setup()
      render(
        <>
          <p>Show my measured {metricLabel.toLowerCase()}</p>
          <LazyTrendLine
            title={title}
            metricLabel={metricLabel}
            metricUnit={metricUnit}
            series={[...series]}
          />
        </>,
      )
      expect(await screen.findByRole('alert')).toHaveTextContent('Chart could not be loaded.')
      const table = screen.getByRole('table', { name: title })
      for (const cell of expected) expect(within(table).getByText(cell)).toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: 'Retry chart' }))
      expect(await screen.findByRole('alert')).toBeInTheDocument()
      expect(screen.getByText(`Show my measured ${metricLabel.toLowerCase()}`)).toBeInTheDocument()
      expect(screen.getByRole('table')).toBeInTheDocument()
    } finally {
      errors.mockRestore()
    }
  },
)

it('applies dashboard metric sleep formatting and weekly labels in fallback tables without altering defaults', async () => {
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    render(
      <>
        <LazyTrendLine
          title="Sleep fallback"
          metricLabel="Sleep"
          metricUnit="hours"
          dashboardMetric="sleep"
          series={[
            { bucket: '2026-06-07', value: 0 },
            { bucket: '2026-06-08', value: 0.5 },
            { bucket: '2026-06-09', value: 6 + 59.6 / 60 },
            { bucket: '2026-06-10', value: 7 + 1 / 60 },
            { bucket: '2026-06-11', value: null },
          ]}
        />
        <LazyTrendLine
          title="Heart fallback"
          metricLabel="Resting HR"
          metricUnit="bpm"
          dashboardMetric="heart"
          series={[{ bucket: '2026-W23', value: 51 }]}
        />
      </>,
    )
    const sleepTable = await screen.findByRole('table', { name: 'Sleep fallback' })
    for (const cell of ['0 min', '30 min', '7 h', '7 h 1 min', '—']) {
      expect(within(sleepTable).getByRole('cell', { name: cell })).toBeInTheDocument()
    }
    expect(sleepTable.textContent).not.toMatch(/421 min|420 min/)

    const heartTable = screen.getByRole('table', { name: 'Heart fallback' })
    expect(within(heartTable).getByText('Week beginning 1 Jun 2026')).toBeInTheDocument()
    expect(within(heartTable).getByRole('cell', { name: '51 bpm' })).toBeInTheDocument()

    const row = (bucket: string, duration_minutes: number) => ({
      bucket,
      sessions: 2,
      duration_minutes: 0,
      distance_meters: 0,
      energy_kj: 0,
      measured: { duration_minutes, distance_meters: 0, energy_kj: 0 },
    })
    render(
      <TrainingVolumePanel
        volume={{
          granularity: 'week',
          totals: { ...row('total', 1), sessions: 4 },
          series: [row('2025-W22', 1), row('2025-W24', 0)],
          by_activity: [],
        }}
        loading={false}
        failed={false}
        onRetry={() => {}}
        rangeStart="2025-05-28"
        rangeEnd="2025-06-10"
      />,
    )
    const volTable = await screen.findByRole('table', {
      name: 'Duration per week (Workouts in 2 of 3 weeks)',
    })
    for (const text of [
      '28 May – 1 Jun 2025 · Partial week',
      '0 min · 1 of 2 logged',
      '9–10 Jun 2025 · Partial week',
      'No duration recorded',
    ]) {
      expect(within(volTable).getByText(text)).toBeInTheDocument()
    }
  } finally {
    errors.mockRestore()
  }
})
