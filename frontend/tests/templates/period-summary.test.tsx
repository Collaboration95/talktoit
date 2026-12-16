import { render, screen } from '@testing-library/react'
import { PeriodSummary } from '@/templates/period-summary'
import type { PeriodSummaryData } from '@/types/templates'

const validData: PeriodSummaryData = {
  title: 'Last Week',
  period_start: '2026-06-01',
  period_end: '2026-06-07',
  metrics: [
    { label: 'Workouts', value: 5, unit: 'sessions' },
    { label: 'Total Distance', value: null, unit: 'km' },
  ],
}

describe('PeriodSummary', () => {
  it('renders title', () => {
    render(<PeriodSummary data={validData} />)
    expect(screen.getByText('Last Week')).toBeInTheDocument()
  })

  it('renders metric values', () => {
    render(<PeriodSummary data={validData} />)
    expect(screen.getByText('5 sessions')).toBeInTheDocument()
  })

  it('renders em-dash for null metric values', () => {
    render(<PeriodSummary data={validData} />)
    expect(screen.getByText('—')).toBeInTheDocument()
  })

  it('shows a short total distance as under 0.1 km, not zero', () => {
    const metrics = [
      { label: 'Total Distance', value: 0.04, unit: 'km' },
      { label: 'Total Duration', value: 0.4, unit: 'min' },
    ]
    render(<PeriodSummary data={{ ...validData, metrics }} />)
    expect(screen.getByText('<0.1 km')).toBeVisible()
    expect(screen.getByText('0 min')).toBeVisible() // Only distance changes.
  })

  it('labels a day once and distinguishes a missing reading from zero', () => {
    render(
      <PeriodSummary
        data={{
          title: '5 Jun 2026',
          period_start: '2026-06-05',
          period_end: '2026-06-05',
          metrics: [
            { label: 'Workouts', value: 1, unit: 'sessions' },
            { label: 'Total Distance', value: 0, unit: 'km' },
            { label: 'Active Energy', value: null, unit: 'kJ' },
          ],
        }}
        narrative="5 Jun 2026 · You recorded 1 workout."
      />,
    )
    expect(screen.getAllByText(/5 Jun 2026/)).toHaveLength(1)
    expect(screen.getByText('You recorded 1 workout.')).toBeInTheDocument()
    expect(screen.getByText('1 session')).toBeInTheDocument()
    expect(screen.getByText('0 km')).toBeInTheDocument()
    expect(screen.getByText('—')).toBeInTheDocument()
    expect(screen.getByText(/A dash means a measurement is missing/)).toBeInTheDocument()
  })

  it('retains a descriptive title and a one-day scope', () => {
    render(<PeriodSummary data={{ ...validData, title: 'Running', period_end: '2026-06-01' }} />)
    expect(screen.getByRole('heading', { name: 'Running' })).toBeInTheDocument()
    expect(screen.getByText('1 Jun 2026')).toBeInTheDocument()
  })

  it('shows the date span once while keeping the standalone text unchanged', () => {
    const narrative = '1 Jun 2026 to 7 Jun 2026 · You recorded 5 workouts.'
    render(<PeriodSummary data={validData} narrative={narrative} />)
    expect(screen.getAllByText(/1 Jun 2026 to 7 Jun 2026/)).toHaveLength(1)
    expect(screen.getByText('You recorded 5 workouts.')).toBeVisible()
  })

  it('trims exact filtered activity prefixes without stripping unmatched prefixes', () => {
    const { rerender } = render(
      <PeriodSummary
        data={{
          title: 'Cycling summary',
          period_start: '2026-06-06',
          period_end: '2026-06-08',
          metrics: [{ label: 'Workouts', value: 1, unit: 'sessions' }],
        }}
        narrative="6 Jun 2026 to 8 Jun 2026 · Cycling · You recorded 1 workout totaling 45 min."
      />,
    )
    expect(screen.getByRole('heading', { name: 'Cycling summary' })).toBeVisible()
    expect(screen.getAllByText(/6 Jun 2026 to 8 Jun 2026/)).toHaveLength(1)
    expect(screen.getByText('You recorded 1 workout totaling 45 min.')).toBeVisible()

    // A mismatched activity prefix is preserved rather than silently hidden.
    rerender(
      <PeriodSummary
        data={{
          title: 'Cycling summary',
          period_start: '2026-06-06',
          period_end: '2026-06-08',
          metrics: [{ label: 'Workouts', value: 1, unit: 'sessions' }],
        }}
        narrative="6 Jun 2026 to 8 Jun 2026 · Running · You recorded 1 workout."
      />,
    )
    expect(screen.getByText('Running · You recorded 1 workout.')).toBeVisible()
  })

  it('does not imply a full month for partial-period month headings while preserving full months and meaningful titles', () => {
    const { rerender } = render(
      <PeriodSummary
        data={{
          title: 'June 2026',
          period_start: '2026-06-06',
          period_end: '2026-06-08',
          metrics: [{ label: 'Workouts', value: 2, unit: 'sessions' }],
        }}
        narrative="6 Jun 2026 to 8 Jun 2026 · You recorded 2 workouts."
      />,
    )
    expect(screen.getByRole('heading', { name: '6 Jun 2026 to 8 Jun 2026' })).toBeVisible()
    expect(screen.queryByText('June 2026')).not.toBeInTheDocument()
    expect(screen.getAllByText(/6 Jun 2026 to 8 Jun 2026/)).toHaveLength(1)

    rerender(
      <PeriodSummary
        data={{
          title: 'June 2026',
          period_start: '2026-06-01',
          period_end: '2026-06-30',
          metrics: [{ label: 'Workouts', value: 14, unit: 'sessions' }],
        }}
      />,
    )
    expect(screen.getByRole('heading', { name: 'June 2026' })).toBeVisible()
    expect(screen.getByText('1 Jun 2026 to 30 Jun 2026')).toBeVisible()

    rerender(
      <PeriodSummary
        data={{
          title: 'June training block',
          period_start: '2026-06-06',
          period_end: '2026-06-08',
          metrics: [{ label: 'Workouts', value: 2, unit: 'sessions' }],
        }}
      />,
    )
    expect(screen.getByRole('heading', { name: 'June training block' })).toBeVisible()
  })
})
