import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { AnswerActions } from '@/components/answer-actions'
import { TemplateDispatch } from '@/components/template-dispatch'
import { isComparisonData, isPeriodSummaryData } from '@/components/template-guards'
import { formatComparisonSummary } from '@/lib/answer-summary'
import { STEP_COUNTING_NOTE } from '@/lib/step-method'
import { Comparison } from '@/templates/comparison'
import { PeriodSummary } from '@/templates/period-summary'
import type { ChatEnvelope, ComparisonMetric, PeriodMetric } from '@/types/templates'

afterEach(() => vi.restoreAllMocks())

const MILES =
  '1 May 2026 to 31 May 2026 · You recorded 16 workouts totaling 886 min. The 11 with distance data totaled 109.9 mi (176.9 km).'
const NULL_META = {
  this_observed_days: null,
  this_requested_days: null,
  last_observed_days: null,
  last_requested_days: null,
  value_basis: null,
  direction_tone: null,
}
const ms = (v: unknown) => ({ measured_sessions: v })
const cov = (a: unknown, b: unknown) => ({ this_measured_sessions: a, last_measured_sessions: b })
const pm = (label: string, value: number | null, unit: string, extra?: object) =>
  ({ label, value, unit, ...extra }) as PeriodMetric
const cm = (
  label: string,
  this_value: number | null,
  last_value: number | null,
  delta: number | null,
  unit: string,
  extra?: object,
) =>
  ({
    label,
    this_value,
    last_value,
    delta,
    unit,
    direction: delta == null || delta === 0 ? 'flat' : delta > 0 ? 'up' : 'down',
    ...extra,
  }) as ComparisonMetric
const period = (metrics: PeriodMetric[]) => ({
  title: 'May 2026',
  period_start: '2026-05-01',
  period_end: '2026-05-31',
  metrics,
})
const compare = (metrics: ComparisonMetric[], title?: string) => ({
  title: title ?? 'All Activities: 1 May 2026 to 31 May 2026 vs 31 Mar 2026 to 30 Apr 2026',
  this_period_label: '1 May 2026 to 31 May 2026',
  last_period_label: '31 Mar 2026 to 30 Apr 2026',
  metrics,
})
const env = (template_id: string, data: unknown, narrative: string): ChatEnvelope => ({
  template_id,
  data,
  narrative,
  metadata: { api_version: 'v1', provenance: 'deterministic_local', turn_id: 'tr_cov' },
})
const actions = (e: ChatEnvelope) => (
  <AnswerActions envelope={e} busy={false} onFollowUp={vi.fn()} />
)
const see = (...texts: string[]) => texts.forEach((t) => expect(screen.getByText(t)).toBeVisible())

const pSess = pm('Workouts', 16, 'sessions')
const cSess = cm('Workouts', 16, 15, 1, 'sessions')
const pDist = pm('Total Distance', 10, 'km', ms(11))
const partialPeriod = period([
  pSess,
  pm('Total Distance', 176.9, 'km', ms(11)),
  pm('Total Duration', 886, 'min', ms(16)),
  pm('Active Energy', 34810, 'kJ', ms(16)),
])
const partialCompare = compare([
  { ...cSess, ...NULL_META },
  cm('Total Distance', 176.9, 177.7, -0.8, 'km', { ...NULL_META, ...cov(11, 15) }),
  cm('Total Duration', 886, 820, 66, 'min', cov(16, 15)),
  cm('Active Energy', 24500, null, null, 'kJ', cov(12, 0)),
])
const pCase = (dist: object, sess?: object) =>
  period([pm('Workouts', 16, 'sessions', sess), pm('Total Distance', 10, 'km', dist)])
const cCase = (dist: object, sess?: object) =>
  compare([
    cm('Workouts', 16, 15, 1, 'sessions', sess),
    cm('Total Distance', 10, 10, 0, 'km', dist),
  ])

it('renders period partial/complete, uncounted legacy, non-first sessions, zero vs missing, and safe labels', () => {
  const { rerender } = render(<PeriodSummary data={partialPeriod} narrative={MILES} />)
  see('Recorded distance', '176.9 km', '11 of 16 workouts', 'Total Duration', 'Active Energy')
  see(MILES.replace('1 May 2026 to 31 May 2026 · ', ''))
  expect(screen.queryByText('16 of 16 workouts')).not.toBeInTheDocument()

  const legacy = period([pm('Workouts', 7, 'sessions'), pm('Total Distance', 52.4, 'km')])
  rerender(<PeriodSummary data={legacy} />)
  see('Total Distance')
  expect(screen.queryByText(/of 7 workouts/)).not.toBeInTheDocument()

  const edges = period([
    pm('Total Distance', 0, 'km', ms(1)),
    pm('Total Duration', 740, 'min', ms(14)),
    pm('Active Energy', null, 'kJ', ms(0)),
    pm('constructor', 5, 'kJ', ms(2)),
    pm('__proto__', 3, 'kJ', ms(2)),
    pm('Custom Metric', 9, 'kJ', ms(2)),
    pm('Sessions', 16, 'sessions'),
  ])
  rerender(<PeriodSummary data={edges} />)
  see('Recorded distance', '0 km', '1 of 16 workouts', 'Recorded duration', '740 min')
  see('14 of 16 workouts', 'Active Energy', '—', '0 of 16 workouts')
  see('constructor', '__proto__', 'Custom Metric')
})

it('renders comparison partial rows, complete counterpart, singular workout, non-first sessions, and legacy steps', () => {
  const nonFirst = compare([
    cm('Total Distance', 0, 177.7, -177.7, 'km', cov(1, 1)),
    cm('Total Duration', 740, 820, -80, 'min', cov(14, 1)),
    cm('Active Energy', 24500, null, null, 'kJ', cov(12, 0)),
    cm('Sessions', 16, 1, 15, 'sessions'),
  ])
  expect(isComparisonData(nonFirst)).toBe(true)
  const { rerender } = render(<Comparison data={nonFirst} />)
  see('Recorded distance', '0 km', '1 of 16 workouts', 'Recorded duration', '14 of 16 workouts')
  see('Recorded active energy', '12 of 16 workouts', '0 of 1 workout', 'No comparison')
  expect(screen.getAllByText('1 of 1 workout')).toHaveLength(2)

  const stepMeta = {
    this_observed_days: 7,
    this_requested_days: 7,
    last_observed_days: 6,
    last_requested_days: 7,
    value_basis: 'observed_day_mean',
  }
  const steps = compare(
    [cm('Steps per observed day', 8000, 7000, 1000, 'steps/day', stepMeta)],
    'Measured metric comparison',
  )
  expect(isComparisonData(steps)).toBe(true)
  rerender(<Comparison data={steps} />)
  see('7/7 days', STEP_COUNTING_NOTE)
  expect(formatComparisonSummary(steps)).toContain(STEP_COUNTING_NOTE)
})

it.each<[string, boolean, unknown]>([
  ['nullable meta', true, pCase({ ...NULL_META, ...ms(11) }, NULL_META)],
  ['zero sessions', true, pCase({ value: null, ...ms(0) }, { value: 0 })],
  ['wrong-template this', false, pCase({ this_measured_sessions: 11 })],
  ['wrong-template last', false, pCase({ last_measured_sessions: null })],
  ['observed meta on sessions', false, pCase(ms(11), { this_observed_days: 5 })],
  ['value_basis meta', false, pCase({ ...ms(11), value_basis: 'observed_day_mean' })],
  ['missing sessions', false, period([pDist])],
  ['duplicate sessions', false, period([pSess, pSess, pDist])],
  ['counted sessions', false, pCase(ms(11), ms(16))],
  ['fractional denominator', false, pCase(ms(11), { value: 16.5 })],
  ['missing sibling count', false, period([pSess, pDist, pm('Total Duration', 100, 'min')])],
  ['count > total', false, pCase(ms(17))],
  ['fractional count', false, pCase(ms(1.5))],
  ['bool count', false, pCase(ms(true))],
  ['null count', false, pCase(ms(null))],
  ['0 count with 0 value', false, pCase({ value: 0, ...ms(0) })],
  ['positive count with null', false, pCase({ value: null, ...ms(1) })],
])('period coverage guard (%s)', (_name, ok, data) => {
  expect(isPeriodSummaryData(data)).toBe(ok)
})

const OBS_DAYS = { this_observed_days: 7, this_requested_days: 7 }
it.each<[string, boolean, unknown]>([
  ['valid with null meta', true, partialCompare],
  ['wrong-template unsided', false, cCase(ms(11))],
  ['observed meta on sessions', false, cCase(cov(11, 15), OBS_DAYS)],
  ['value_basis mixed', false, cCase({ ...cov(11, 15), value_basis: 'observation_mean' })],
  ['missing sessions', false, compare([cm('Total Distance', 10, 10, 0, 'km', cov(11, 15))])],
  ['one-sided count', false, cCase({ this_measured_sessions: 11 })],
  ['counted sessions', false, cCase(cov(11, 15), cov(16, 15))],
  ['string/nonfinite count', false, cCase(cov('11', Infinity))],
  ['count > total', false, cCase(cov(11, 16))],
  ['0 count with value', false, cCase({ ...cov(0, 15), this_value: 0, delta: -10 })],
  ['missing side with delta', false, cCase({ ...cov(11, 0), last_value: null, delta: 10 })],
])('comparison coverage guard (%s)', (_name, ok, data) => {
  expect(isComparisonData(data)).toBe(ok)
})

it('copies miles, partial energy/missing, and comparison table once (clipboard + manual) and guards malformed', async () => {
  const user = userEvent.setup()
  const write = vi
    .spyOn(navigator.clipboard, 'writeText')
    .mockResolvedValueOnce()
    .mockRejectedValueOnce(new Error('denied'))
    .mockRejectedValueOnce(new Error('denied'))
  const clickCopy = () => user.click(screen.getByRole('button', { name: 'Copy summary' }))
  const copyBox = () => screen.findByRole('textbox', { name: 'Summary to copy' })

  const { rerender } = render(actions(env('period_summary', partialPeriod, MILES)))
  await clickCopy()
  expect(write).toHaveBeenNthCalledWith(1, MILES)

  const energyPeriod = period([
    pSess,
    pm('Total Distance', null, 'km', ms(0)),
    pm('Total Duration', 886, 'min', ms(16)),
    pm('Active Energy', 24500, 'kJ', ms(12)),
  ])
  const expectedPeriod = `${MILES}\nTotal Distance: No measurement (0 of 16 workouts)\nRecorded active energy: 24,500 kJ (12 of 16 workouts)`
  rerender(actions(env('period_summary', energyPeriod, MILES)))
  await clickCopy()
  expect(await copyBox()).toHaveValue(expectedPeriod)

  const expectedCompare = [
    'All Activities: 1–31 May 2026 vs 31 Mar – 30 Apr 2026',
    'Workouts: 16 sessions vs 15 sessions · +1 session',
    'Recorded distance: 176.9 km (11 of 16 workouts) vs 177.7 km (15 of 15 workouts) · -0.8 km',
    'Total Duration: 886 min vs 820 min · +66 min',
    'Recorded active energy: 24,500 kJ (12 of 16 workouts) vs No measurement (0 of 15 workouts) · No comparison',
    'Change is first minus second before rounding.',
  ].join('\n')
  rerender(actions(env('comparison', partialCompare, 'Prose must not duplicate.')))
  await clickCopy()
  expect(await copyBox()).toHaveValue(expectedCompare)

  const badCompare = env('comparison', cCase(ms(11)), 'Unsafe.')
  rerender(actions(badCompare))
  await clickCopy()
  expect(write).toHaveBeenCalledTimes(3)

  for (const bad of [env('period_summary', pCase(ms(17)), MILES), badCompare]) {
    rerender(<TemplateDispatch envelope={bad}>{actions(bad)}</TemplateDispatch>)
    see('Answer unavailable')
    expect(screen.queryByRole('button', { name: 'Copy summary' })).not.toBeInTheDocument()
  }
})
