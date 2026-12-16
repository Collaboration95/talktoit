import { render, screen } from '@testing-library/react'
import { WorkoutCard } from '@/templates/workout-card'
import type { WorkoutCardData } from '@/types/templates'

const validData: WorkoutCardData = {
  activity_type: 'Running',
  date: '2026-06-05T07:00:00+08:00',
  duration_minutes: 45.5,
  avg_heart_rate: 148,
  max_heart_rate: 178,
  distance_meters: 8500,
  distance_unit: 'km',
  energy_burned_kj: 2500,
  elevation_ascent_meters: 45,
}

describe('WorkoutCard', () => {
  it('renders activity type', () => {
    render(<WorkoutCard data={validData} />)
    expect(screen.getByText('Running')).toBeInTheDocument()
  })

  it('renders duration', () => {
    render(<WorkoutCard data={validData} />)
    expect(screen.getByText('46 min')).toBeInTheDocument()
  })

  it('renders distance as km', () => {
    render(<WorkoutCard data={validData} />)
    expect(screen.getByText('8.5 km')).toBeInTheDocument()
  })

  it('shows a short recorded distance as under 0.1 km, not zero', () => {
    const { unmount } = render(<WorkoutCard data={{ ...validData, distance_meters: 40 }} />)
    expect(screen.getByText('<0.1 km')).toBeVisible()
    unmount()
    render(<WorkoutCard data={{ ...validData, distance_meters: 0 }} />)
    expect(screen.getByText('0 km')).toBeVisible()
  })

  it('renders narrative when provided', () => {
    render(<WorkoutCard data={validData} narrative="Great run!" />)
    expect(screen.getByText('Great run!')).toBeInTheDocument()
  })

  it('links a selected local workout to the fingerprinted dashboard detail URL', () => {
    render(
      <WorkoutCard
        data={{ ...validData, workout_id: 12, workout_fingerprint: '0123456789abcdef' }}
      />,
    )
    expect(screen.getByRole('link', { name: 'Open workout details' })).toHaveAttribute(
      'href',
      '?tab=workouts&workout=12&workout_fp=0123456789abcdef',
    )
  })

  it.each([
    [-1, '0123456789abcdef'],
    [0, '0123456789abcdef'],
    [Number.MAX_SAFE_INTEGER + 1, '0123456789abcdef'],
    [12, 'not-a-fingerprint'],
  ] as const)(
    'does not navigate from a malformed stored workout reference (%s)',
    (id, fingerprint) => {
      render(
        <WorkoutCard data={{ ...validData, workout_id: id, workout_fingerprint: fingerprint }} />,
      )
      expect(screen.queryByRole('link')).not.toBeInTheDocument()
    },
  )

  it('renders with null heart rate without crashing', () => {
    render(<WorkoutCard data={{ ...validData, avg_heart_rate: null, max_heart_rate: null }} />)
    expect(screen.getByText('Running')).toBeInTheDocument()
  })

  it('renders with null distance without crashing', () => {
    render(<WorkoutCard data={{ ...validData, distance_meters: null }} />)
    expect(screen.getByText('Running')).toBeInTheDocument()
  })

  // R1-03: gps_route absent-vs-null hardening
  it('does not render GPS when gps_route key is absent', () => {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { gps_route: _, ...dataWithoutGps } = { ...validData, gps_route: undefined }
    render(<WorkoutCard data={dataWithoutGps as WorkoutCardData} />)
    expect(screen.queryByText('GPS route available')).not.toBeInTheDocument()
  })

  it('does not render GPS when gps_route is null (defensive)', () => {
    render(<WorkoutCard data={{ ...validData, gps_route: null }} />)
    expect(screen.queryByText('GPS route available')).not.toBeInTheDocument()
  })

  it('omits absent/null duration filter and places active threshold between date and detail link', () => {
    const { container, rerender } = render(<WorkoutCard data={validData} />)
    expect(screen.queryByText(/Duration filter/)).not.toBeInTheDocument()
    rerender(<WorkoutCard data={{ ...validData, min_duration_minutes: null }} />)
    expect(screen.queryByText(/Duration filter/)).not.toBeInTheDocument()

    rerender(
      <WorkoutCard
        data={{
          ...validData,
          workout_id: 12,
          workout_fingerprint: '0123456789abcdef',
          min_duration_minutes: 30,
        }}
      />,
    )
    const filter = screen.getByText(/Duration filter · At least/)
    const link = screen.getByRole('link', { name: 'Open workout details' })
    const date = container.querySelector('h2 + p')
    expect(filter).toHaveTextContent('Duration filter · At least 30 min')
    expect(filter.querySelector('span')).toHaveClass('inline-block', 'max-w-full')
    expect(date!.compareDocumentPosition(filter) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(filter.compareDocumentPosition(link) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(screen.getByText('46 min')).toBeInTheDocument()

    for (const [threshold, expected] of [
      [0, '0 min'],
      [-0, '0 min'],
      [29.5, '29.5 min'],
      [0.4, '0.4 min'],
    ] as const) {
      rerender(<WorkoutCard data={{ ...validData, min_duration_minutes: threshold }} />)
      expect(screen.getByText(/Duration filter · At least/)).toHaveTextContent(
        `Duration filter · At least ${expected}`,
      )
    }
  })

  it('preserves summary-like narrative and omits empty footer wrappers without a link', () => {
    const summaryNarrative = 'Running on 5 Jun 2026 lasted 46 min and covered 8.5 km.'
    const { container, rerender } = render(
      <WorkoutCard data={validData} narrative={summaryNarrative} />,
    )
    expect(screen.getByText(summaryNarrative)).toBeVisible()
    const card = container.firstElementChild!
    expect(card.lastElementChild?.tagName).toBe('DL')

    rerender(
      <WorkoutCard
        data={{ ...validData, workout_id: 12, workout_fingerprint: '0123456789abcdef' }}
        narrative={summaryNarrative}
      />,
    )
    expect(screen.getByText(summaryNarrative)).toBeVisible()
    const link = screen.getByRole('link', { name: 'Open workout details' })
    expect(card.lastElementChild).toBe(link)
    expect(link).toHaveClass('min-h-11', 'w-full')
  })
})
