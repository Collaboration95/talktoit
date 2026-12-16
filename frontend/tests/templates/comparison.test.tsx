import { render, screen, within } from '@testing-library/react'
import { spokenReadoutValue } from '@/charts/trend-readout'
import { formatComparisonSummary } from '@/lib/answer-summary'
import { isComparisonData } from '@/components/template-guards'
import { Comparison } from '@/templates/comparison'
import { STEP_COUNTING_NOTE } from '@/lib/step-method'
import type { ComparisonData, ComparisonMetric } from '@/types/templates'

const validData: ComparisonData = {
  title: 'Running: Jun vs May',
  this_period_label: 'Jun 2026',
  last_period_label: 'May 2026',
  metrics: [
    {
      label: 'Sessions',
      this_value: 14,
      last_value: 12,
      delta: 2,
      unit: 'sessions',
      direction: 'up',
    },
    {
      label: 'Distance',
      this_value: null,
      last_value: 100,
      delta: null,
      unit: 'km',
      direction: 'flat',
    },
  ],
}

describe('Comparison', () => {
  it('renders title', () => {
    render(<Comparison data={validData} />)
    expect(screen.getByText('Running: Jun vs May')).toBeInTheDocument()
  })

  it('renders period labels', () => {
    render(<Comparison data={validData} />)
    // Multiple elements with the period label (header + column header)
    expect(screen.getAllByText('Jun 2026').length).toBeGreaterThan(0)
  })

  it('renders em-dash for null values', () => {
    render(<Comparison data={validData} />)
    expect(screen.getAllByText('—').length).toBeGreaterThan(0)
  })

  it('formats deltas with units', () => {
    render(<Comparison data={validData} />)
    expect(screen.getByText(/\+2 sessions/)).toBeInTheDocument()
  })
})

it('shows metric coverage, neutral signed deltas, zero and missing values', () => {
  render(
    <Comparison
      data={{
        ...validData,
        metrics: [
          {
            label: 'Steps per observed day',
            this_value: 8000,
            last_value: 5000,
            delta: 3000,
            unit: 'steps/day',
            direction: 'up',
            direction_tone: 'neutral',
            this_observed_days: 4,
            this_requested_days: 7,
            last_observed_days: 2,
            last_requested_days: 3,
            value_basis: 'observed_day_mean',
          },
          {
            label: 'HRV SDNN',
            this_value: 0,
            last_value: null,
            delta: null,
            unit: 'ms',
            direction: 'flat',
            direction_tone: 'neutral',
            this_observed_days: 1,
            this_requested_days: 7,
            last_observed_days: 0,
            last_requested_days: 3,
            value_basis: 'observation_mean',
          },
        ],
      }}
    />,
  )
  expect(screen.getByText('4/7 days')).toBeInTheDocument()
  expect(screen.getByText('2/3 days')).toBeInTheDocument()
  expect(screen.getByText('0/3 days')).toBeInTheDocument()
  const stepDelta = screen.getByText(/\+3,000 steps\/day/)
  expect(stepDelta).toHaveClass('tti-comparison-delta-value', 'text-[#3f4440]')
  expect(stepDelta).not.toHaveClass('text-gray-500')
  expect(screen.getByText('0 ms')).toBeInTheDocument()
  expect(screen.queryByText(/%/)).not.toBeInTheDocument()
  const table = screen.getByRole('table')
  const stepNote = screen.getByText(STEP_COUNTING_NOTE)
  expect(screen.getAllByText(STEP_COUNTING_NOTE)).toHaveLength(1)
  expect(table).toHaveAccessibleDescription(
    `Changes use the first period minus the second, before rounding. Day counts show days with readings out of days requested. A dash means a measurement is missing. ${STEP_COUNTING_NOTE}`,
  )
  expect(table.getAttribute('aria-describedby')).not.toBeNull()
  expect(Boolean(table.compareDocumentPosition(stepNote) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(
    true,
  )
  expect(stepNote.closest('[role="status"], [role="alert"], [aria-live], button, table')).toBeNull()
  expect(stepNote).not.toHaveAttribute('tabindex')
})

it('marks missing differences explicitly and exposes linked row and column headers', () => {
  render(<Comparison data={validData} />)
  expect(screen.getByRole('table', { name: validData.title })).toHaveAccessibleDescription(
    /measurement is missing/,
  )
  expect(screen.getByRole('columnheader', { name: 'Change' })).toBeInTheDocument()
  expect(screen.getByRole('rowheader', { name: 'Distance' })).toBeInTheDocument()
  expect(screen.getByText('No comparison')).toBeVisible()
  expect(screen.queryByText(/→/)).not.toBeInTheDocument()
  expect(screen.getByText('100 km')).toBeVisible()
  expect(screen.queryByText(STEP_COUNTING_NOTE)).not.toBeInTheDocument()
})

it('does not imply a movement for a measured zero difference', () => {
  const data: ComparisonData = {
    ...validData,
    metrics: [
      {
        label: 'Heart rate',
        this_value: 55,
        last_value: 55,
        delta: 0,
        unit: 'bpm',
        direction: 'flat',
      },
    ],
  }
  render(<Comparison data={data} />)
  expect(screen.getByText('0 bpm')).toBeVisible()
  expect(screen.queryByText('No comparison')).not.toBeInTheDocument()
  const deltaCue = screen.getByText(BEFORE_ROUNDING)
  const table = screen.getByRole('table', { name: data.title })
  expect(deltaCue).toBeVisible()
  expect(isBefore(deltaCue, table)).toBe(true)
  expect(table.nextElementSibling).toBeNull()
  expectDescribedBy(table, [deltaCue])
  expect(screen.queryByText(STEP_COUNTING_NOTE)).not.toBeInTheDocument()
  expect(formatComparisonSummary(data)).toBe(
    `${VALID_SUMMARY_HEADING}\nHeart rate: 55 bpm vs 55 bpm · 0 bpm\nChange is first minus second before rounding.`,
  )
})

it('guides users with no comparison rows', () => {
  render(<Comparison data={{ ...validData, metrics: [] }} />)
  expect(screen.getByText(/Try a wider date range/)).toBeVisible()
  expect(screen.queryByRole('table')).not.toBeInTheDocument()
  expect(screen.queryByText(STEP_COUNTING_NOTE)).not.toBeInTheDocument()
})

const stepRow = (m: Partial<ComparisonData['metrics'][number]>): ComparisonData => ({
  ...validData,
  metrics: [
    {
      label: 'Steps',
      this_value: null,
      last_value: null,
      delta: null,
      unit: 'steps/day',
      direction: 'flat',
      ...m,
    },
  ],
})

it.each<[string, ComparisonData, boolean]>([
  [
    'measured real 0',
    stepRow({ label: 'Steps per observed day', this_value: 0, this_observed_days: 3 }),
    true,
  ],
  ['historical real 0', stepRow({ this_value: 0 }), true],
  [
    'observed_days=0',
    stepRow({ label: 'Steps per observed day', this_value: 0, this_observed_days: 0 }),
    false,
  ],
  ['all-null steps', stepRow({ label: 'Steps per observed day' }), false],
  ['observation_mean', stepRow({ this_value: 5000, value_basis: 'observation_mean' }), false],
  ['wrong unit', stepRow({ this_value: 5000, unit: 'count' }), false],
  ['misleading title', { ...validData, title: 'Step Training: Jun vs May' }, false],
])('gates the step note in comparison (%s)', (_label, data, expected) => {
  render(<Comparison data={data} />)
  expect(screen.queryAllByText(STEP_COUNTING_NOTE)).toHaveLength(expected ? 1 : 0)
})

it('uses a concise heading for generated workout comparisons while preserving full context in summaries, empty states, and narrow labels', () => {
  const filtered: ComparisonData = {
    title: 'Cycling: 6 Jun 2026 to 8 Jun 2026 vs 3 Jun 2026 to 5 Jun 2026',
    this_period_label: '6 Jun 2026 to 8 Jun 2026',
    last_period_label: '3 Jun 2026 to 5 Jun 2026',
    metrics: [
      {
        label: 'Sessions',
        this_value: 2,
        last_value: 1,
        delta: 1,
        unit: 'sessions',
        direction: 'up',
      },
      {
        label: 'Distance',
        this_value: 0,
        last_value: null,
        delta: null,
        unit: 'km',
        direction: 'flat',
      },
    ],
  }
  const { container, rerender } = render(
    <Comparison
      data={filtered}
      narrative="Cycling · You recorded 2 sessions compared with 1 session."
    />,
  )
  expect(screen.getByRole('heading', { name: 'Cycling comparison' })).toBeVisible()
  expect(screen.getByText('You recorded 2 sessions compared with 1 session.')).toBeVisible()
  expect(screen.queryByText(/^Cycling ·/)).not.toBeInTheDocument()
  expect(screen.getByRole('table', { name: 'Cycling comparison' })).toBeInTheDocument()
  expect(screen.getByRole('columnheader', { name: '6–8 Jun 2026' })).toBeInTheDocument()
  expect(screen.getByRole('columnheader', { name: '3–5 Jun 2026' })).toBeInTheDocument()
  expect(screen.getByText('0 km')).toBeVisible()

  // Visual narrow-width labels are aria-hidden so screen readers rely on the single semantic table.
  const narrowLabels = Array.from(container.querySelectorAll('tbody td [aria-hidden="true"]')).map(
    (node) => node.textContent,
  )
  expect(narrowLabels).toEqual([
    '6–8 Jun 2026',
    '3–5 Jun 2026',
    'Change',
    '6–8 Jun 2026',
    '3–5 Jun 2026',
    'Change',
  ])

  expect(formatComparisonSummary(filtered)).toBe(
    'Cycling: 6–8 Jun 2026 vs 3–5 Jun 2026\n' +
      'Sessions: 2 sessions vs 1 session · +1 session\n' +
      'Distance: 0 km vs No measurement · No comparison\n' +
      'Change is first minus second before rounding.',
  )

  // Unfiltered generated workout comparison gets a concise heading without losing All Activities in copy.
  const unfiltered: ComparisonData = {
    ...filtered,
    title: 'All Activities: 6 Jun 2026 to 8 Jun 2026 vs 3 Jun 2026 to 5 Jun 2026',
  }
  rerender(
    <Comparison
      data={unfiltered}
      narrative="You recorded 2 sessions (6 Jun 2026 to 8 Jun 2026) and 1 session (3 Jun 2026 to 5 Jun 2026)."
    />,
  )
  expect(screen.getByRole('heading', { name: 'All activities comparison' })).toBeVisible()
  expect(formatComparisonSummary(unfiltered).split('\n')[0]).toBe(
    'All Activities: 6–8 Jun 2026 vs 3–5 Jun 2026',
  )

  // Mismatched narrative prefix is not trimmed.
  rerender(
    <Comparison
      data={filtered}
      narrative="Running · You recorded 2 sessions compared with 1 session."
    />,
  )
  expect(
    screen.getByText('Running · You recorded 2 sessions compared with 1 session.'),
  ).toBeVisible()

  // Empty comparisons preserve both activity context and compact periods.
  rerender(<Comparison data={{ ...filtered, metrics: [] }} />)
  expect(
    screen.getByRole('heading', { name: 'Cycling: 6–8 Jun 2026 vs 3–5 Jun 2026' }),
  ).toBeVisible()

  rerender(<Comparison data={{ ...filtered, title: 'Cycling', metrics: [] }} />)
  expect(screen.getByRole('heading', { name: 'Cycling' })).toBeVisible()
  expect(screen.getByText('6–8 Jun 2026 vs 3–5 Jun 2026')).toBeVisible()
})

it('keeps measured metric comparison titles intact', () => {
  const metricComparison: ComparisonData = {
    title: 'Measured metric comparison',
    this_period_label: '8 Jun 2026 to 10 Jun 2026',
    last_period_label: '1 Jun 2026 to 7 Jun 2026',
    metrics: [
      {
        label: 'Resting HR',
        this_value: 52,
        last_value: 54,
        delta: -2,
        unit: 'bpm',
        direction: 'down',
        value_basis: 'observation_mean',
        direction_tone: 'neutral',
      },
    ],
  }
  render(<Comparison data={metricComparison} narrative="Average resting heart rate was 52 bpm." />)
  expect(screen.getByRole('heading', { name: 'Measured metric comparison' })).toBeVisible()
  expect(screen.getByText('Average resting heart rate was 52 bpm.')).toBeVisible()
  expect(formatComparisonSummary(metricComparison).split('\n')[0]).toBe(
    '8–10 Jun 2026 vs 1–7 Jun 2026',
  )
})

const BEFORE_ROUNDING = 'Changes use the first period minus the second, before rounding.'
const DASH_NOTE = 'A dash means a measurement is missing.'
const COVERAGE_NOTE = 'Day counts show days with readings out of days requested.'
const VALID_SUMMARY_HEADING = 'Running: Jun vs May · Jun 2026 vs May 2026'

const makeMetric = (overrides: Partial<ComparisonMetric>): ComparisonMetric => ({
  ...validData.metrics[0]!,
  ...overrides,
})
const isBefore = (a: Node, b: Node) =>
  Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING)
function expectDescribedBy(table: HTMLElement, nodes: HTMLElement[]) {
  const ids = table.getAttribute('aria-describedby')?.split(/\s+/).filter(Boolean) ?? []
  expect(ids.map((id) => document.getElementById(id))).toEqual(nodes)
  expect(table).toHaveAccessibleDescription(nodes.map((node) => node.textContent).join(' '))
}

it.each<[string, Partial<ComparisonMetric>, string | null, string]>([
  ['stale delta', { this_value: null, delta: -12 }, DASH_NOTE, 'No measurement vs 12 sessions'],
  ['missing last', { last_value: null, delta: null }, DASH_NOTE, '14 sessions vs No measurement'],
  ['missing delta', { delta: null }, null, '14 sessions vs 12 sessions'],
  [
    'missing delta with coverage',
    { delta: null, last_observed_days: 2, last_requested_days: 7 },
    COVERAGE_NOTE,
    '14 sessions vs 12 sessions (2/7 days)',
  ],
])('omits the before-rounding cue for %s', (_name, overrides, footer, readings) => {
  const data: ComparisonData = { ...validData, metrics: [makeMetric(overrides)] }
  render(<Comparison data={data} />)
  expect(screen.getByText('No comparison')).toBeVisible()
  expect(screen.queryByText(BEFORE_ROUNDING)).not.toBeInTheDocument()
  expect(Boolean(screen.queryByText('—'))).toBe(footer === DASH_NOTE)
  const table = screen.getByRole('table', { name: data.title })
  if (footer) {
    const footerNode = screen.getByText(footer)
    expect(isBefore(table, footerNode)).toBe(true)
    expectDescribedBy(table, [footerNode])
  } else {
    expect(table).not.toHaveAttribute('aria-describedby')
    expect(table.nextElementSibling).toBeNull()
  }
  const note = footer === COVERAGE_NOTE ? '\nDays with readings / days requested.' : ''
  expect(formatComparisonSummary(data)).toBe(
    `${VALID_SUMMARY_HEADING}\nSessions: ${readings} · No comparison${note}`,
  )
})

it('places the before-rounding cue above the table for mixed rounded rows and orders accessible notes', () => {
  const data: ComparisonData = {
    ...validData,
    metrics: [
      makeMetric({
        label: 'Total Duration',
        this_value: 5.5,
        last_value: 7,
        delta: -1.5,
        unit: 'min',
        direction: 'down',
      }),
      { ...validData.metrics[1]!, last_observed_days: 5, last_requested_days: 7 },
    ],
  }
  render(<Comparison data={data} />)
  for (const text of ['6 min', '7 min', '-2 min', 'No comparison']) {
    expect(screen.getByText(text)).toBeVisible()
  }
  const heading = screen.getByRole('heading', { name: data.title })
  const deltaCue = screen.getByText(BEFORE_ROUNDING)
  const table = screen.getByRole('table', { name: data.title })
  const footer = screen.getByText(`${COVERAGE_NOTE} ${DASH_NOTE}`)
  expect(deltaCue).toBeVisible()
  expect([isBefore(heading, deltaCue), isBefore(deltaCue, table), isBefore(table, footer)]).toEqual(
    [true, true, true],
  )
  expectDescribedBy(table, [deltaCue, footer])
  expect(formatComparisonSummary(data)).toBe(
    `${VALID_SUMMARY_HEADING}\n` +
      'Total Duration: 6 min vs 7 min · -2 min\n' +
      'Distance: No measurement vs 100 km (5/7 days) · No comparison\n' +
      'Days with readings / days requested. Change is first minus second before rounding.',
  )
})

it('wires conditional aria-describedby for step comparisons with and without numeric deltas', () => {
  const withDelta = stepRow({
    label: 'Steps per observed day',
    this_value: 8000,
    last_value: 8000,
    delta: 0,
    this_observed_days: 7,
    this_requested_days: 7,
    last_observed_days: 7,
    last_requested_days: 7,
    value_basis: 'observed_day_mean',
  })
  const { rerender } = render(<Comparison data={withDelta} />)
  const table = screen.getByRole('table', { name: withDelta.title })
  const deltaCue = screen.getByText(BEFORE_ROUNDING)
  const footer = screen.getByText(COVERAGE_NOTE)
  const stepNote = screen.getByText(STEP_COUNTING_NOTE)
  expect([isBefore(deltaCue, table), isBefore(table, footer), isBefore(footer, stepNote)]).toEqual([
    true,
    true,
    true,
  ])
  expectDescribedBy(table, [deltaCue, footer, stepNote])
  expect(screen.getAllByText(STEP_COUNTING_NOTE)).toHaveLength(1)

  const stepOnly = stepRow({
    label: 'Steps per observed day',
    this_value: 5000,
    last_value: 4000,
    delta: null,
  })
  rerender(<Comparison data={stepOnly} />)
  const stepOnlyTable = screen.getByRole('table', { name: stepOnly.title })
  expect(screen.queryByText(BEFORE_ROUNDING)).not.toBeInTheDocument()
  expect(screen.queryByText(DASH_NOTE)).not.toBeInTheDocument()
  const onlyStepNote = screen.getByText(STEP_COUNTING_NOTE)
  expect(isBefore(stepOnlyTable, onlyStepNote)).toBe(true)
  expectDescribedBy(stepOnlyTable, [onlyStepNote])
})

const rowOf = (label: string) => screen.getByRole('rowheader', { name: label }).closest('tr')!

function expectSpokenCell(row: HTMLElement, visible: string, spoken: string) {
  const cell = within(row).getByRole('cell', { name: spoken })
  expect(cell).not.toHaveAttribute('aria-label')
  const visual = within(cell).getByText(visible)
  expect(visual).toHaveAttribute('aria-hidden', 'true')
  expect(visual).toBeVisible()
  expect(visual.parentElement).not.toHaveAttribute('aria-label')
  expect(within(cell).getByText(spoken)).toHaveClass('sr-only')
  expect(cell.querySelectorAll('.sr-only')).toHaveLength(1)
}

function expectPlainCell(row: HTMLElement, text: string) {
  const cell = within(row).getByRole('cell', { name: text })
  expect(cell).not.toHaveAttribute('aria-label')
  expect(within(cell).getByText(text)).not.toHaveAttribute('aria-hidden')
  expect(cell.querySelectorAll('.sr-only')).toHaveLength(0)
}

it('verbalizes anchored threshold readouts and signed deltas while leaving ordinary text intact', () => {
  expect(
    ['<0.01 steps', '<1 ms', 'Up <1 ms', 'Down <0.1 km', 'Up <1 steps/day', 'Down <1 min'].map(
      spokenReadoutValue,
    ),
  ).toEqual([
    'less than 0.01 steps',
    'less than 1 ms',
    'Up by less than 1 ms',
    'Down by less than 0.1 km',
    'Up by less than 1 steps/day',
    'Down by less than 1 min',
  ])

  for (const unchanged of [
    '0 steps',
    '0.01 steps',
    '0 ms',
    '+1 ms',
    '-1 ms',
    '-0.8 km',
    '1 h 16 min',
    'No comparison',
    'Up 1 ms',
    'Down 0.1 km',
    'Up < 1 ms',
    'Down <ms',
    'up <1 ms',
    'down <0.1 km',
    'Delta Up <1 ms',
    'a <1 ms',
    '< 1 ms',
    'Up <-1 ms',
    '<b>1</b>',
  ]) {
    expect(spokenReadoutValue(unchanged)).toBe(unchanged)
  }
})

it('renders tiny averages and upward deltas with spoken readout once and preserves whole/zero', () => {
  const hrv = { label: 'HRV SDNN', unit: 'ms', value_basis: 'observation_mean' } as const
  const rhr = { label: 'Resting HR', unit: 'bpm', value_basis: 'observation_mean' } as const
  const mixed: ComparisonData = {
    ...validData,
    metrics: [
      makeMetric({ ...hrv, this_value: 0.4, last_value: -0, delta: 0.4 }),
      makeMetric({ ...rhr, this_value: 0.2, last_value: null, delta: null }),
      makeMetric({ label: 'Distance', this_value: 0.04, last_value: 0, delta: 0.04, unit: 'km' }),
    ],
  }
  const misleading = 'HRV SDNN readings averaged 0 ms (Jun 2026) and 0 ms (May 2026).'
  const { rerender } = render(<Comparison data={mixed} narrative={misleading} />)
  expect(screen.queryByText(misleading)).not.toBeInTheDocument()

  const hrvRow = rowOf('HRV SDNN')
  expectSpokenCell(hrvRow, '<1 ms', 'less than 1 ms')
  expectPlainCell(hrvRow, '0 ms')
  expectSpokenCell(hrvRow, 'Up <1 ms', 'Up by less than 1 ms')

  const rhrRow = rowOf('Resting HR')
  expectSpokenCell(rhrRow, '<1 bpm', 'less than 1 bpm')
  expectPlainCell(rhrRow, 'No comparison')

  const distanceRow = rowOf('Distance')
  const zeroKmCells = within(distanceRow).getAllByRole('cell', { name: '0 km' })
  expect(zeroKmCells).toHaveLength(2)
  for (const cell of zeroKmCells) {
    expect(cell.querySelectorAll('.sr-only')).toHaveLength(0)
  }
  expectSpokenCell(distanceRow, 'Up <0.1 km', 'Up by less than 0.1 km')

  expect(screen.getAllByText('less than 1 ms')).toHaveLength(1)
  expect(screen.getAllByText('Up by less than 1 ms')).toHaveLength(1)
  expect(screen.getAllByText('Up by less than 0.1 km')).toHaveLength(1)
  expect(screen.getByText(BEFORE_ROUNDING)).toBeVisible()

  const mixedCopy = formatComparisonSummary(mixed)
  expect(mixedCopy).toBe(
    `${VALID_SUMMARY_HEADING}\n` +
      'HRV SDNN: less than 1 ms vs 0 ms · Up by less than 1 ms\n' +
      'Resting HR: less than 1 bpm vs No measurement · No comparison\n' +
      'Distance: 0 km vs 0 km · Up by less than 0.1 km\n' +
      'Change is first minus second before rounding.',
  )
  expect(mixedCopy).not.toContain('<')

  const ordinary = 'HRV stayed near 48 ms in both months.'
  const whole: ComparisonData = {
    ...validData,
    metrics: [makeMetric({ ...hrv, this_value: 48.1, last_value: 48.1, delta: 0 })],
  }
  rerender(<Comparison data={whole} narrative={ordinary} />)
  expect(screen.getByText(ordinary)).toBeVisible()
  expectPlainCell(rowOf('HRV SDNN'), '0 ms')

  const zero: ComparisonData = {
    ...validData,
    metrics: [makeMetric({ ...hrv, this_value: 0, last_value: 0, delta: 0 })],
  }
  rerender(<Comparison data={zero} narrative={ordinary} />)
  expect(screen.getByText(ordinary)).toBeVisible()
  const zeroHrvCells = within(rowOf('HRV SDNN')).getAllByRole('cell', { name: '0 ms' })
  expect(zeroHrvCells).toHaveLength(3)
  for (const cell of zeroHrvCells) {
    expect(cell.querySelectorAll('.sr-only')).toHaveLength(0)
  }
})

it('renders downward tiny deltas with spoken wording and keeps ordinary signed deltas plain', () => {
  const hrv = { label: 'HRV SDNN', unit: 'ms', value_basis: 'observation_mean' } as const
  const rhr = { label: 'Resting HR', unit: 'bpm', value_basis: 'observation_mean' } as const
  const misleading = 'HRV SDNN readings averaged 0 ms (Jun 2026) and 0 ms (May 2026).'
  const downward: ComparisonData = {
    ...validData,
    metrics: [
      makeMetric({ ...hrv, this_value: 0, last_value: 0.4, delta: -0.4, direction: 'down' }),
      makeMetric({
        label: 'Distance',
        this_value: 0,
        last_value: 0.04,
        delta: -0.04,
        unit: 'km',
        direction: 'down',
      }),
      makeMetric({ ...rhr, this_value: 52, last_value: 54, delta: -2, direction: 'down' }),
      makeMetric({ label: 'Sessions', this_value: 14, last_value: 12, delta: 2, unit: 'sessions' }),
    ],
  }
  render(<Comparison data={downward} narrative={misleading} />)
  expect(screen.queryByText(misleading)).not.toBeInTheDocument()

  const hrvRow = rowOf('HRV SDNN')
  expectPlainCell(hrvRow, '0 ms')
  expectSpokenCell(hrvRow, '<1 ms', 'less than 1 ms')
  expectSpokenCell(hrvRow, 'Down <1 ms', 'Down by less than 1 ms')

  const distanceRow = rowOf('Distance')
  expect(within(distanceRow).getAllByRole('cell', { name: '0 km' })).toHaveLength(2)
  expectSpokenCell(distanceRow, 'Down <0.1 km', 'Down by less than 0.1 km')

  const rhrRow = rowOf('Resting HR')
  expectPlainCell(rhrRow, '52 bpm')
  expectPlainCell(rhrRow, '54 bpm')
  expectPlainCell(rhrRow, '-2 bpm')

  const sessionsRow = rowOf('Sessions')
  expectPlainCell(sessionsRow, '14 sessions')
  expectPlainCell(sessionsRow, '12 sessions')
  expectPlainCell(sessionsRow, '+2 sessions')

  expect(screen.getAllByText('Down by less than 1 ms')).toHaveLength(1)
  expect(screen.getAllByText('Down by less than 0.1 km')).toHaveLength(1)

  const downwardCopy = formatComparisonSummary(downward)
  expect(downwardCopy).toBe(
    `${VALID_SUMMARY_HEADING}\n` +
      'HRV SDNN: 0 ms vs less than 1 ms · Down by less than 1 ms\n' +
      'Distance: 0 km vs 0 km · Down by less than 0.1 km\n' +
      'Resting HR: 52 bpm vs 54 bpm · -2 bpm\n' +
      'Sessions: 14 sessions vs 12 sessions · +2 sessions\n' +
      'Change is first minus second before rounding.',
  )
  expect(downwardCopy).not.toContain('<')
})

it('distinguishes measured zero and second-period readings from absent cells while preserving narrow labels', () => {
  const zeroMissing: ComparisonData = {
    title: 'Measured metric comparison',
    this_period_label: '1 Jan 2024',
    last_period_label: '2 Jan 2024',
    metrics: [
      {
        label: 'Steps per observed day',
        this_value: 0,
        last_value: null,
        delta: null,
        unit: 'steps/day',
        direction: 'flat',
        direction_tone: 'neutral',
        this_observed_days: 1,
        this_requested_days: 1,
        last_observed_days: 0,
        last_requested_days: 1,
        value_basis: 'observed_day_mean',
      },
      {
        label: 'Resting HR',
        this_value: null,
        last_value: 105,
        delta: null,
        unit: 'bpm',
        direction: 'flat',
        direction_tone: 'neutral',
        this_observed_days: 0,
        this_requested_days: 1,
        last_observed_days: 1,
        last_requested_days: 1,
        value_basis: 'observation_mean',
      },
      {
        label: 'HRV SDNN',
        this_value: 50,
        last_value: null,
        delta: null,
        unit: 'ms',
        direction: 'flat',
        direction_tone: 'neutral',
        this_observed_days: 1,
        this_requested_days: 1,
        last_observed_days: 0,
        last_requested_days: 1,
        value_basis: 'observation_mean',
      },
    ],
  }
  const narrative =
    'The average was 0 steps per observed day (1 Jan 2024), and step counts were unavailable (2 Jan 2024).'
  expect(isComparisonData(zeroMissing)).toBe(true)
  render(<Comparison data={zeroMissing} narrative={narrative} />)

  expect(screen.getByText(narrative)).toBeVisible()
  expect(screen.queryByText(BEFORE_ROUNDING)).not.toBeInTheDocument()

  const table = screen.getByRole('table', { name: 'Measured metric comparison' })
  expect(table).toHaveClass('tti-comparison-table--measured')
  const firstHeader = screen.getByRole('columnheader', { name: '1 Jan 2024' })
  const secondHeader = screen.getByRole('columnheader', { name: '2 Jan 2024' })
  expect(isBefore(firstHeader, secondHeader)).toBe(true)
  expect(within(firstHeader).queryByText('No data')).not.toBeInTheDocument()
  expect(within(secondHeader).queryByText('No data')).not.toBeInTheDocument()

  const stepsRow = rowOf('Steps per observed day')
  const zeroCell = within(stepsRow).getByRole('cell', { name: '0 steps/day 1/1 days' })
  expect(within(zeroCell).getByText('0 steps/day')).not.toHaveAttribute('aria-hidden')
  expect(within(zeroCell).getByText('1 Jan 2024')).toHaveAttribute('aria-hidden', 'true')
  const stepsMissingCell = within(stepsRow).getByRole('cell', { name: 'No data 0/1 days' })
  expect(within(stepsMissingCell).getByText('—')).toHaveAttribute('aria-hidden', 'true')
  expect(within(stepsMissingCell).getByText('2 Jan 2024')).toHaveAttribute('aria-hidden', 'true')
  expect(within(stepsMissingCell).getByText('No data')).not.toHaveClass(
    'tti-comparison-missing-cue--column',
  )

  const rhrRow = rowOf('Resting HR')
  const rhrMissingCell = within(rhrRow).getByRole('cell', { name: 'No data 0/1 days' })
  expect(within(rhrMissingCell).getByText('—')).toHaveAttribute('aria-hidden', 'true')
  const rhrMeasuredCell = within(rhrRow).getByRole('cell', { name: '105 bpm 1/1 days' })
  expect(within(rhrMeasuredCell).getByText('105 bpm')).not.toHaveAttribute('aria-hidden')

  const hrvRow = rowOf('HRV SDNN')
  expect(within(hrvRow).getByRole('cell', { name: '50 ms 1/1 days' })).toBeVisible()
  expect(within(hrvRow).getByRole('cell', { name: 'No data 0/1 days' })).toBeVisible()

  const footer = screen.getByText(`${COVERAGE_NOTE} ${DASH_NOTE}`)
  const stepNote = screen.getByText(STEP_COUNTING_NOTE)
  expectDescribedBy(table, [footer, stepNote])
})

it('explains a multi-row all-absent measured column once at its header and keeps single-row cues inline', () => {
  const absentPeriod: ComparisonData = {
    title: 'Measured metric comparison',
    this_period_label: '1 Jun 2026 to 7 Jun 2026',
    last_period_label: '25 May 2026 to 31 May 2026',
    metrics: [
      {
        label: 'Steps per observed day',
        this_value: 8593,
        last_value: null,
        delta: null,
        unit: 'steps/day',
        direction: 'flat',
        direction_tone: 'neutral',
        this_observed_days: 7,
        this_requested_days: 7,
        last_observed_days: 0,
        last_requested_days: 7,
        value_basis: 'observed_day_mean',
      },
      {
        label: 'Resting HR',
        this_value: 51,
        last_value: null,
        delta: null,
        unit: 'bpm',
        direction: 'flat',
        direction_tone: 'neutral',
        this_observed_days: 3,
        this_requested_days: 7,
        last_observed_days: 0,
        last_requested_days: 7,
        value_basis: 'observation_mean',
      },
      {
        label: 'HRV SDNN',
        this_value: 49,
        last_value: null,
        delta: null,
        unit: 'ms',
        direction: 'flat',
        direction_tone: 'neutral',
        this_observed_days: 2,
        this_requested_days: 7,
        last_observed_days: 0,
        last_requested_days: 7,
        value_basis: 'observation_mean',
      },
    ],
  }
  expect(isComparisonData(absentPeriod)).toBe(true)
  const { rerender } = render(<Comparison data={absentPeriod} />)

  const firstHeader = screen.getByRole('columnheader', { name: '1–7 Jun 2026' })
  const secondHeader = screen.getByRole('columnheader', { name: '25–31 May 2026' })
  expect(isBefore(firstHeader, secondHeader)).toBe(true)
  expect(within(firstHeader).queryByText('No data')).not.toBeInTheDocument()
  expect(within(secondHeader).getByText('No data')).toHaveAttribute('aria-hidden', 'true')
  expect(screen.queryByText(/outside import/i)).not.toBeInTheDocument()

  for (const label of ['Steps per observed day', 'Resting HR', 'HRV SDNN']) {
    const missingCell = within(rowOf(label)).getByRole('cell', { name: 'No data 0/7 days' })
    expect(within(missingCell).getByText('—')).toHaveAttribute('aria-hidden', 'true')
    expect(within(missingCell).getByText('25–31 May 2026')).toHaveAttribute('aria-hidden', 'true')
    expect(within(missingCell).getByText('No data')).toHaveClass(
      'tti-comparison-missing-cue--column',
    )
  }

  const singleRow: ComparisonData = { ...absentPeriod, metrics: [absentPeriod.metrics[1]!] }
  rerender(<Comparison data={singleRow} />)
  const singleSecondHeader = screen.getByRole('columnheader', { name: '25–31 May 2026' })
  expect(within(singleSecondHeader).queryByText('No data')).not.toBeInTheDocument()
  const singleMissingCell = within(rowOf('Resting HR')).getByRole('cell', {
    name: 'No data 0/7 days',
  })
  expect(within(singleMissingCell).getByText('—')).toHaveAttribute('aria-hidden', 'true')
  expect(within(singleMissingCell).getByText('No data')).not.toHaveClass(
    'tti-comparison-missing-cue--column',
  )
})

it('keeps mixed measured and workout payloads on the standard table layout and disclosures', () => {
  const mixed: ComparisonData = {
    title: 'Measured metric comparison',
    this_period_label: '1 Jun 2026 to 7 Jun 2026',
    last_period_label: '25 May 2026 to 31 May 2026',
    metrics: [
      {
        label: 'Steps per observed day',
        this_value: 8000,
        last_value: null,
        delta: null,
        unit: 'steps/day',
        direction: 'flat',
        direction_tone: 'neutral',
        this_observed_days: 7,
        this_requested_days: 7,
        last_observed_days: 0,
        last_requested_days: 7,
        value_basis: 'observed_day_mean',
      },
      {
        label: 'Distance',
        this_value: 12.5,
        last_value: null,
        delta: null,
        unit: 'km',
        direction: 'flat',
      },
    ],
  }
  expect(isComparisonData(mixed)).toBe(true)
  render(<Comparison data={mixed} />)

  const table = screen.getByRole('table', { name: 'Measured metric comparison' })
  expect(table).not.toHaveClass('tti-comparison-table--measured')
  const secondHeader = screen.getByRole('columnheader', { name: '25–31 May 2026' })
  expect(within(secondHeader).queryByText('No data')).not.toBeInTheDocument()

  const distanceRow = rowOf('Distance')
  expect(within(distanceRow).getByText('—')).toHaveAttribute('aria-label', 'No measurement')
  expect(within(distanceRow).queryByText('No data')).not.toBeInTheDocument()

  const footer = screen.getByText(`${COVERAGE_NOTE} ${DASH_NOTE}`)
  const stepNote = screen.getByText(STEP_COUNTING_NOTE)
  expectDescribedBy(table, [footer, stepNote])
})

it('rejects malformed comparison payloads in the guard and never renders NaN, Infinity, or -0', () => {
  const blankLabel: ComparisonData = {
    title: 'Measured metric comparison',
    this_period_label: '   ',
    last_period_label: '1 Jun 2026 to 7 Jun 2026',
    metrics: [
      {
        label: 'Resting HR',
        this_value: 52,
        last_value: 54,
        delta: -2,
        unit: 'bpm',
        direction: 'down',
        value_basis: 'observation_mean',
      },
    ],
  }
  const outOfRangeCoverage: ComparisonData = {
    title: 'Measured metric comparison',
    this_period_label: '8 Jun 2026 to 10 Jun 2026',
    last_period_label: '1 Jun 2026 to 7 Jun 2026',
    metrics: [
      {
        label: 'Steps per observed day',
        this_value: 8000,
        last_value: 7000,
        delta: 1000,
        unit: 'steps/day',
        direction: 'up',
        this_observed_days: 9,
        this_requested_days: 7,
        last_observed_days: -1,
        last_requested_days: 0,
        value_basis: 'observed_day_mean',
      },
    ],
  }
  const nonFinite: ComparisonData = {
    title: 'Measured metric comparison',
    this_period_label: '8 Jun 2026 to 10 Jun 2026',
    last_period_label: '1 Jun 2026 to 7 Jun 2026',
    metrics: [
      {
        label: 'Steps per observed day',
        this_value: Number.NaN,
        last_value: Number.POSITIVE_INFINITY,
        delta: Number.NaN,
        unit: 'steps/day',
        direction: 'flat',
        direction_tone: 'neutral',
        this_observed_days: 0,
        this_requested_days: 3,
        last_observed_days: 0,
        last_requested_days: 7,
        value_basis: 'observed_day_mean',
      },
      {
        label: 'Resting HR',
        this_value: -0,
        last_value: 0,
        delta: 0,
        unit: 'bpm',
        direction: 'flat',
        direction_tone: 'neutral',
        this_observed_days: 1,
        this_requested_days: 3,
        last_observed_days: 1,
        last_requested_days: 7,
        value_basis: 'observation_mean',
      },
    ],
  }

  expect(isComparisonData(blankLabel)).toBe(false)
  expect(isComparisonData(outOfRangeCoverage)).toBe(false)
  expect(isComparisonData(nonFinite)).toBe(false)

  render(<Comparison data={nonFinite} />)
  expect(screen.queryByText(/NaN|Infinity|∞|-0 bpm/)).not.toBeInTheDocument()

  const stepsRow = rowOf('Steps per observed day')
  expect(within(stepsRow).getByRole('cell', { name: 'No data 0/3 days' })).toBeVisible()
  expect(within(stepsRow).getByRole('cell', { name: 'No data 0/7 days' })).toBeVisible()
  expect(within(stepsRow).getByRole('cell', { name: 'No comparison' })).toBeVisible()

  const rhrRow = rowOf('Resting HR')
  expect(within(rhrRow).getByRole('cell', { name: '0 bpm 1/3 days' })).toBeVisible()
  expect(within(rhrRow).getByRole('cell', { name: '0 bpm 1/7 days' })).toBeVisible()
  expect(within(rhrRow).getByRole('cell', { name: '0 bpm' })).toBeVisible()
})
