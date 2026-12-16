import userEvent from '@testing-library/user-event'
import { OpenWorkoutPreview } from '@/lib/workout-navigation'
import { fireEvent, render, screen } from '@testing-library/react'
import { RankedList } from '@/templates/ranked-list'
import type { RankedListData } from '@/types/templates'

const validData: RankedListData = {
  title: 'Top 5 Runs',
  rows: [
    { rank: 1, label: 'Run 1', value: 8500, unit: 'm' },
    { rank: 2, label: 'Run 2', value: 5000, unit: 'm' },
  ],
}

describe('RankedList', () => {
  it('renders title', () => {
    render(<RankedList data={validData} />)
    expect(screen.getByText('Top 5 Runs')).toBeInTheDocument()
  })

  it('renders rounded metric values', () => {
    render(<RankedList data={validData} />)
    expect(screen.getByText('8,500 m')).toBeInTheDocument()
  })

  it('renders empty state when rows is empty', () => {
    render(<RankedList data={{ ...validData, rows: [] }} />)
    expect(screen.getByText('No data available.')).toBeInTheDocument()
  })
})

it('keeps a real zero at zero and scales small distances to their actual maximum', () => {
  const rows = [0.5, 0.25, 0].map((value, i) => ({
    value,
    unit: 'km',
    label: 'Walking',
    rank: i + 1,
  }))
  const { rerender } = render(<RankedList data={{ title: 'Walking', rows }} />)
  const widths = () =>
    screen
      .getAllByRole('listitem')
      .map((item) => item.querySelector<HTMLElement>('[aria-hidden=true][style]')?.style.width)
  expect(widths()).toEqual(['100%', '50%', '0%'])
  expect(screen.getByText('0 km')).toBeVisible()
  rerender(
    <RankedList data={{ title: 'All zero', rows: rows.map((row) => ({ ...row, value: 0 })) }} />,
  )
  expect(widths()).toEqual(['0%', '0%', '0%'])
})

it('keeps long labels readable and uses the common calendar format for a dated workout', () => {
  const rows = [
    {
      rank: 1,
      label: 'Traditional Strength Training — 2026-06-05',
      value: 45,
      unit: 'min',
      secondary_value: 0,
      secondary_unit: 'km',
    },
    {
      rank: 2,
      label: 'Original label — 2026-02-30',
      value: 38,
      unit: 'min',
      secondary_value: null,
      secondary_unit: null,
    },
  ]
  render(<RankedList data={{ title: 'Longest', rows }} />)
  expect(screen.getByText('Traditional Strength Training on 5 Jun 2026')).toBeVisible()
  expect(screen.getByText('Original label — 2026-02-30')).not.toHaveClass('truncate')
  expect(screen.getByText('0 km')).toBeVisible()
  expect(screen.queryByRole('link')).not.toBeInTheDocument()
})

it('previews the exact ranked workout, leaving modified clicks and old answers alone', async () => {
  const onPreview = vi.fn()
  const user = userEvent.setup()
  const rows = validData.rows.map((row, index) => ({
    ...row,
    label: 'Running — 2026-06-05',
    workout_id: index + 1,
    workout_fingerprint: index === 0 ? 'invalid' : '0123456789abcdef',
  }))
  render(
    <OpenWorkoutPreview.Provider value={onPreview}>
      <RankedList data={{ ...validData, rows }} />
    </OpenWorkoutPreview.Provider>,
  )
  const link = screen.getByRole('link', {
    name: 'Running on 5 Jun 2026, rank 2. Open workout details',
  })
  expect(screen.getAllByRole('link')).toHaveLength(1)
  expect(link).toHaveAttribute('href', '?tab=workouts&workout=2&workout_fp=0123456789abcdef')
  // Observe native handling after React and stop jsdom attempting an actual navigation.
  const nativeClicks: boolean[] = []
  const observe = (event: MouseEvent) => {
    nativeClicks.push(!event.defaultPrevented)
    event.preventDefault()
  }
  document.addEventListener('click', observe)
  try {
    fireEvent.click(link, { metaKey: true })
    fireEvent.click(link, { ctrlKey: true })
    expect(onPreview).not.toHaveBeenCalled()
    expect(link).not.toHaveFocus()
    await user.tab()
    expect(link).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(onPreview).toHaveBeenCalledExactlyOnceWith({
      workoutId: 2,
      fingerprint: '0123456789abcdef',
    })
    // WebKit can dispatch a pointer click without first focusing the link.
    link.blur()
    onPreview.mockImplementationOnce(() => document.activeElement)
    fireEvent.click(link)
    expect(onPreview).toHaveLastReturnedWith(link)
    expect(nativeClicks).toEqual([true, true, false, false])
  } finally {
    document.removeEventListener('click', observe)
  }
})

it('omits misleading bars for mixed units and negative values in saved lists', () => {
  const rows = validData.rows.map((row, i) => ({ ...row, unit: i ? 'km' : 'm' }))
  const { rerender, container } = render(<RankedList data={{ title: 'Mixed', rows }} />)
  expect(container.querySelector('[aria-hidden=true][style]')).toBeNull()
  rerender(
    <RankedList
      data={{ title: 'Negative', rows: rows.map((row) => ({ ...row, value: -0.5, unit: 'km' })) }}
    />,
  )
  expect(screen.getAllByText('-0.5 km')).toHaveLength(2)
  expect(container.querySelector('[aria-hidden=true][style]')).toBeNull()
})

const linkedRow = (
  label: string,
  value: number,
  workout_id: number,
  extra: Partial<RankedListData['rows'][number]> = {},
) => ({
  rank: 1,
  label,
  value,
  unit: 'min',
  workout_id,
  workout_fingerprint: workout_id % 2 ? 'fedcba9876543210' : '0123456789abcdef',
  ...extra,
})

it('shows compact date spans while trimming exact generated narrative prefixes', () => {
  const rows = [{ rank: 1, label: 'Cycling — 2026-06-07', value: 52, unit: 'min' }]
  const title = 'Cycling ranked by duration'
  const { rerender } = render(<RankedList data={{ title, rows }} />)

  const cases: Array<[Partial<RankedListData>, string | null, string]> = [
    [
      { period_start: '2026-06-06', period_end: '2026-06-08' },
      '6–8 Jun 2026',
      '6 Jun 2026 to 8 Jun 2026 · ',
    ],
    [{ period_start: '2026-06-06', period_end: null }, 'From 6 Jun 2026', 'From 6 Jun 2026 · '],
    [
      { period_start: null, period_end: '2026-06-08' },
      'Through 8 Jun 2026',
      'Through 8 Jun 2026 · ',
    ],
    [{}, null, ''],
  ]
  for (const [bounds, span, prefix] of cases) {
    rerender(
      <RankedList
        data={{ title, ...bounds, rows }}
        narrative={`${title} · ${prefix}Longest ride was 52 min.`}
      />,
    )
    expect(screen.getAllByText(/Cycling ranked by duration/)).toHaveLength(1)
    if (span) expect(screen.getAllByText(span)).toHaveLength(1)
    expect(screen.getByText('Longest ride was 52 min.')).toBeVisible()
  }

  // Mismatched date prefix is preserved rather than silently stripped.
  const mismatched = `${title} · 1 Jun 2026 to 30 Jun 2026 · Different span.`
  rerender(
    <RankedList
      data={{ title, period_start: '2026-06-06', period_end: '2026-06-08', rows }}
      narrative={mismatched}
    />,
  )
  expect(screen.getByText(mismatched)).toBeVisible()
})

it('normalizes only exact legacy generated titles and preserves natural, custom, URL, internal-id, or prototype-key titles', () => {
  const rows = [{ rank: 1, label: 'Running — 2026-06-05', value: 168, unit: 'bpm' }]
  const { rerender } = render(
    <RankedList
      data={{ title: 'Top 2 Running by Avg Hr', rows }}
      narrative="Top 2 Running by Avg Hr · Highest average heart rate was 168 bpm."
    />,
  )
  expect(screen.getByRole('heading', { name: 'Runs by average heart rate' })).toBeVisible()
  expect(screen.getByText('Highest average heart rate was 168 bpm.')).toBeVisible()

  const titles: Array<[string, string?]> = [
    ['Top 5 Running by Distance', 'Runs by distance'],
    ['Top 3 Cycling by Duration', 'Rides by duration'],
    ['Top 4 Walking by Energy', 'Walking ranked by energy'],
    ['Top 2 HKWorkoutActivityTypeRunning by Avg Hr', 'Runs by average heart rate'],
    [
      'Top 3 HKWorkoutActivityTypeTraditionalStrengthTraining by Duration',
      'Traditional Strength Training ranked by duration',
    ],
    ['Runs by duration'],
    ['Rides by duration'],
    ['Traditional Strength Training by duration'],
    ['Top 3 hikes by Elevation'],
    ['Top 2 runs by constructor'],
    ['Top 3 morning runs by the river'],
    ['Top 3 https://example.com/runs by Distance'],
    ['Top 2 workout_id=42 by Distance'],
  ]
  for (const [title, expected = title] of titles) {
    rerender(<RankedList data={{ title, rows }} />)
    expect(screen.getByRole('heading', { name: expected })).toBeVisible()
  }
})

it('suppresses only matching single linked-row sentences while keeping other prose, unlinked, mismatched, and multi-row answers', () => {
  const ride = linkedRow('Cycling — 2026-06-08', 120, 12)
  const rideKm = linkedRow('Cycling — 2026-06-08', 120, 12, {
    secondary_value: 45,
    secondary_unit: 'km',
  })
  const runKm = linkedRow('Running — 2026-06-05', 45.5, 1, {
    secondary_value: 8.5,
    secondary_unit: 'km',
  })
  const strength = linkedRow('Traditional Strength Training — 2026-06-06', 60, 2)
  const span = { period_start: '2026-06-05', period_end: '2026-06-08' }

  const { rerender } = render(
    <RankedList
      data={{ title: 'Rides by duration', ...span, rows: [ride] }}
      narrative="Rides by duration · 5 Jun 2026 to 8 Jun 2026 · The ride on 8 Jun 2026 lasted 120 min."
    />,
  )
  expect(screen.getByRole('heading', { name: 'Rides by duration' })).toBeVisible()
  expect(screen.getByText('5–8 Jun 2026')).toBeVisible()
  expect(
    screen.getByRole('link', { name: 'Cycling on 8 Jun 2026, rank 1. Open workout details' }),
  ).toHaveAttribute('href', '?tab=workouts&workout=12&workout_fp=0123456789abcdef')
  expect(screen.getByText('120 min')).toBeVisible()
  expect(screen.queryByText(/The ride on 8 Jun 2026 lasted 120 min\./)).not.toBeInTheDocument()

  for (const [title, row, sentence, vals] of [
    [
      'Rides by duration',
      rideKm,
      'The ride on 8 Jun 2026 lasted 120 min and covered 45 km.',
      ['120 min', '45 km'],
    ],
    [
      'Runs by duration',
      runKm,
      'The run on 5 Jun 2026 lasted 46 min and covered 8.5 km.',
      ['46 min', '8.5 km'],
    ],
    [
      'Traditional Strength Training by duration',
      strength,
      'Traditional Strength Training on 6 Jun 2026 lasted 60 min.',
      ['60 min'],
    ],
  ] as const) {
    rerender(
      <RankedList
        data={{ title, ...span, rows: [row] }}
        narrative={`${title} · 5 Jun 2026 to 8 Jun 2026 · ${sentence}`}
      />,
    )
    for (const val of vals) expect(screen.getByText(val)).toBeVisible()
    expect(screen.queryByText(sentence)).not.toBeInTheDocument()
  }

  const unlinked = { rank: 1, label: 'Cycling — 2026-06-08', value: 120, unit: 'min' }
  const second = linkedRow('Cycling — 2026-06-06', 90, 13, { rank: 2 })
  for (const [rows, sentence] of [
    [[ride], 'Your longest steady endurance ride.'],
    [[ride], 'The ride on 8 Jun 2026 lasted 120 min. Strong finish.'],
    [[unlinked], 'The ride on 8 Jun 2026 lasted 120 min.'],
    [[ride], 'The ride on 7 Jun 2026 lasted 120 min.'],
    [[rideKm], 'The ride on 8 Jun 2026 lasted 120 min and covered 40 km.'],
    [[ride, second], 'The ride on 8 Jun 2026 lasted 120 min.'],
  ] as const) {
    rerender(
      <RankedList
        data={{ title: 'Rides by duration', ...span, rows: [...rows] }}
        narrative={`Rides by duration · 5 Jun 2026 to 8 Jun 2026 · ${sentence}`}
      />,
    )
    expect(screen.getByText(sentence)).toBeVisible()
  }
})

it('renders tied ranks with distinct linked rows without duplicate-key warnings', () => {
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  try {
    render(
      <RankedList
        data={{
          title: 'Cycling ranked by duration',
          rows: [
            linkedRow('Cycling — 2026-06-06', 45, 10),
            linkedRow('Cycling — 2026-06-08', 45, 11),
          ],
        }}
      />,
    )
    expect(screen.getAllByText('#1')).toHaveLength(2)
    expect(screen.getAllByRole('link')).toHaveLength(2)
    expect(consoleError).not.toHaveBeenCalled()
  } finally {
    consoleError.mockRestore()
  }
})
