import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { AnswerActions } from '@/components/answer-actions'
import { TemplateDispatch } from '@/components/template-dispatch'
import { formatTrendSummary } from '@/lib/answer-summary'
import { STEP_COUNTING_NOTE } from '@/lib/step-method'
import type {
  ChatEnvelope,
  ComparisonData,
  ComparisonMetric,
  TrendChartData,
} from '@/types/templates'

const answer: ChatEnvelope = {
  template_id: 'workout_card',
  data: { gps_route: { coordinates: [[0, 0]] }, other: 'fixture only' },
  narrative: '  Your last workout lasted 46 minutes.  ',
  metadata: {
    api_version: 'v1',
    provenance: 'deterministic_local',
    dataset_version_id: 'ds_local',
    turn_id: 'tr_local',
  },
}

afterEach(() => vi.restoreAllMocks())

it('omits corrupt identifiers without hiding the source or its valid coverage', async () => {
  const user = userEvent.setup()
  const envelope = {
    ...answer,
    metadata: {
      ...answer.metadata!,
      dataset_version_id: 'ds_invalid/private-path',
      turn_id: 'bad id',
      coverage_start: '2026-01-05',
      coverage_end: '2026-02-03',
    },
  }
  render(<AnswerActions envelope={envelope} busy={false} onFollowUp={vi.fn()} />)
  await user.click(screen.getByText('Calculated locally'))
  expect(screen.getByText(/Data coverage/)).toBeVisible()
  expect(screen.queryByText(/Import ID|private-path/)).toBeNull()
  expect(screen.queryByRole('button', { name: 'Ask about this answer' })).toBeNull()
})

it.each([
  ['deterministic_local', 'Calculated locally'],
  ['cached', 'Cached answer'],
  ['semantic_cached', 'Matching answer from history'],
  ['remote_planned', 'Model-assisted answer'],
  ['unknown', 'Source unavailable'],
] as const)('identifies %s without inferring current provider permissions', (provenance, label) => {
  const envelope = { ...answer, metadata: { api_version: 'v1' as const, provenance } }
  render(<AnswerActions envelope={envelope} busy={false} onFollowUp={vi.fn()} />)
  expect(screen.getByText(label)).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Ask about this answer' })).not.toBeInTheDocument()
})

it('copies only the displayed summary and acknowledges a successful write', async () => {
  const user = userEvent.setup()
  const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue()
  render(<AnswerActions envelope={answer} busy={false} onFollowUp={vi.fn()} />)
  await user.click(screen.getByRole('button', { name: 'Copy summary' }))
  expect(await screen.findByText('Copied')).toBeVisible()
  expect(write).toHaveBeenCalledExactlyOnceWith('Your last workout lasted 46 minutes.')
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
})

it.each([
  ['Steps', 'count', 8900, 'Steps were recorded on 1 day.', `8,900 steps\n${STEP_COUNTING_NOTE}`],
  ['Steps', 'count', 0, 'Steps were recorded on 1 day.', `0 steps\n${STEP_COUNTING_NOTE}`],
  ['Steps', 'count', 1, '', `1 step\n${STEP_COUNTING_NOTE}`],
  [
    'Steps',
    'count',
    0.004,
    'Steps were recorded on 1 day.',
    `less than 0.01 steps\n${STEP_COUNTING_NOTE}`,
  ],
  ['Steps', 'count', 1.5, 'You recorded 2 steps.', `1.5 steps\n${STEP_COUNTING_NOTE}`],
  ['Steps', 'count', 2026.4, 'You took 2026 steps.', `2,026.4 steps\n${STEP_COUNTING_NOTE}`],
  [
    'Steps',
    'count',
    0.995,
    'Morning walk only.',
    `1 step\nMorning walk only.\n${STEP_COUNTING_NOTE}`,
  ],
  ['Steps', 'count', -0, '', `0 steps\n${STEP_COUNTING_NOTE}`],
  ['Steps', 'Count', 0.004, '', `less than 0.01 steps\n${STEP_COUNTING_NOTE}`],
  ['Steps', 'steps', 4200, '', `4,200 steps\n${STEP_COUNTING_NOTE}`],
  ['Step-ups', 'count', 0.004, 'Warmup drill.', 'Step-ups · 0\nWarmup drill.'],
  ['Flights climbed', 'count', 14, '', 'Flights climbed · 14'],
  ['Flights climbed', 'count', 0.2, 'Upstairs trips.', 'Flights climbed · 0\nUpstairs trips.'],
  [
    'Resting Heart Rate',
    'bpm',
    53.6,
    'Resting Heart Rate was recorded on 1 day.',
    'Resting Heart Rate · 54 bpm',
  ],
  [
    'Resting HR',
    'bpm',
    0.3,
    'Morning readings only on 9 Jun 2026.',
    'Resting HR · less than 1 bpm',
  ],
  [
    'Resting HR',
    'bpm',
    0.5,
    'Morning readings only on 9 Jun 2026.',
    'Resting HR · 1 bpm\nMorning readings only on 9 Jun 2026.',
  ],
  ['Workout HR', 'bpm', 0.3, 'Cooldown reading.', 'Workout HR · 0 bpm\nCooldown reading.'],
  ['HRV SDNN', 'ms', 0.2, '', 'HRV SDNN · less than 1 ms'],
  ['HRV (SDNN)', 'ms', 0.2, '', 'HRV (SDNN) · less than 1 ms'],
  ['Active Energy', 'kJ', 0.4, '', 'Active Energy · less than 1 kJ'],
  ['Active Energy', 'kJ', 0.5, '', 'Active Energy · 1 kJ'],
  ['Weight', 'kg', 70.37, '', 'Weight · 70.4 kg'],
] as const)(
  'copies the day and measured %s reading (%s, %s) without raw fields',
  async (metric_label, metric_unit, value, narrative, expected) => {
    const user = userEvent.setup()
    const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue()
    const envelope = {
      ...answer,
      template_id: 'trend_chart',
      narrative,
      data: {
        title: 'Trend',
        metric_label,
        metric_unit,
        granularity: 'day',
        series: [{ bucket: '2026-06-09', value }],
        question: 'private question',
        gps_route: { coordinates: [[0, 0]] },
      },
    }
    render(<AnswerActions envelope={envelope} busy={false} onFollowUp={vi.fn()} />)
    await user.click(screen.getByRole('button', { name: 'Copy summary' }))
    expect(write).toHaveBeenCalledExactlyOnceWith(`9 Jun 2026 · ${expected}`)
  },
)

it('keeps the measured sleep context when a single-day answer needs manual copying', async () => {
  const user = userEvent.setup()
  const write = vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('denied'))
  const envelope = {
    ...answer,
    template_id: 'trend_chart',
    data: {
      title: 'Sleep interval coverage',
      metric_label: 'Sleep',
      metric_unit: 'hours',
      granularity: 'day',
      series: [{ bucket: '2026-06-05', value: 7.5 }],
    },
    narrative: 'Interval coverage includes awake and in-bed records.',
  }
  const expected =
    '5 Jun 2026 · Sleep records · 7 h 30 min\nInterval coverage includes awake and in-bed records.'
  render(<AnswerActions envelope={envelope} busy={false} onFollowUp={vi.fn()} />)
  await user.click(screen.getByRole('button', { name: 'Copy summary' }))
  expect(write).toHaveBeenCalledExactlyOnceWith(expected)
  expect(await screen.findByRole('textbox', { name: 'Summary to copy' })).toHaveValue(expected)
})

it.each([
  ['week', [{ bucket: '2026-W23', value: 0 }]],
  ['day', [{ bucket: '2026-06-05', value: null }]],
  [
    'day',
    [
      { bucket: '2026-06-05', value: null },
      { bucket: '2026-06-06', value: 452 },
    ],
  ],
] as const)('keeps the summary for grouped or incomplete %s data', async (granularity, series) => {
  const user = userEvent.setup()
  const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue()
  const envelope = {
    template_id: 'trend_chart',
    data: { title: 'Steps', metric_label: 'Steps', metric_unit: 'count', granularity, series },
    narrative: 'Coverage for the selected range.',
  }
  render(<AnswerActions envelope={envelope} busy={false} onFollowUp={vi.fn()} />)
  await user.click(screen.getByRole('button', { name: 'Copy summary' }))
  const measured = series.some((point) => point.value !== null)
  expect(write).toHaveBeenCalledExactlyOnceWith(
    measured ? `${envelope.narrative}\n${STEP_COUNTING_NOTE}` : envelope.narrative,
  )
})

const SLEEP_CAVEAT =
  'Measured sleep interval coverage includes awake and in-bed records. It does not measure time asleep. Missing periods have no matching records.'
const SLEEP_SINGLE_DAY_NOTE =
  'Records are grouped by start date and can include time awake or in bed. This does not measure time asleep.'
const SLEEP_MULTI_DAY_NOTE = `${SLEEP_SINGLE_DAY_NOTE} Some days may have no records.`
const sleepTrend = (
  granularity: 'day' | 'week' | 'month',
  series: Array<{ bucket: string; value: number | null; record_start_days?: unknown }>,
  start_date?: string,
  end_date?: string,
) => ({
  title: 'Sleep interval coverage',
  metric_label: 'Sleep',
  metric_unit: 'hours',
  granularity,
  ...(start_date && end_date ? { start_date, end_date } : {}),
  series,
})

const LONG_22_WEEKS = Array.from({ length: 22 }, (_, i) => ({
  bucket: `2026-W${String(i + 3).padStart(2, '0')}`,
  value: i === 21 ? 20700 : 50000 + i * 100,
}))
const sleepPoint = (bucket: string, value: number | null, d?: unknown) => ({
  bucket,
  value,
  ...(d !== undefined ? { record_start_days: d } : {}),
})
const longSleepWeeks = (lastCount?: number, earlierCount: number | null = 6) =>
  Array.from({ length: 7 }, (_, i) =>
    sleepPoint(
      `2026-W${18 + i}`,
      i === 6 ? 7.5 : 40,
      i === 6 ? lastCount : (earlierCount ?? undefined),
    ),
  )

it.each<[string, Record<string, unknown>, string, string]>([
  [
    'short partial weekly steps',
    {
      title: 'Steps Trend',
      metric_label: 'Steps',
      metric_unit: 'count',
      granularity: 'week',
      start_date: '2026-06-05',
      end_date: '2026-06-09',
      series: [
        { bucket: '2026-W23', value: 25100 },
        { bucket: '2026-W24', value: 20700 },
      ],
      question: 'By week',
    },
    'Steps were recorded in all 2 weeks.',
    `Steps Trend: 5–9 Jun 2026\n5–7 Jun 2026: 25,100 steps\n8–9 Jun 2026: 20,700 steps\n${STEP_COUNTING_NOTE}`,
  ],
  [
    'short partial weekly sleep with caveat',
    {
      title: 'Sleep interval coverage',
      metric_label: 'Sleep',
      metric_unit: 'hours',
      granularity: 'week',
      start_date: '2026-06-05',
      end_date: '2026-06-09',
      series: [
        { bucket: '2026-W23', value: 7.5 },
        { bucket: '2026-W24', value: 7 },
      ],
    },
    SLEEP_CAVEAT,
    `Sleep records · weekly totals: 5–9 Jun 2026\n5–7 Jun 2026 · partial week: 7 h 30 min\n8–9 Jun 2026 · partial week: 7 h\n${SLEEP_MULTI_DAY_NOTE}`,
  ],
  [
    'single partial month concise without redundant date',
    {
      title: 'Steps Trend',
      metric_label: 'Steps',
      metric_unit: 'count',
      granularity: 'month',
      start_date: '2026-06-05',
      end_date: '2026-06-09',
      series: [{ bucket: '2026-06', value: 45800 }],
    },
    'Steps were recorded in 1 month.',
    `5–9 Jun 2026 · 45,800 steps\n${STEP_COUNTING_NOTE}`,
  ],
  [
    'single partial week when title already includes scope',
    {
      title: 'Steps Trend: 5–7 Jun 2026',
      metric_label: 'Steps',
      metric_unit: 'count',
      granularity: 'week',
      start_date: '2026-06-05',
      end_date: '2026-06-07',
      series: [{ bucket: '2026-W23', value: 25100 }],
    },
    'Steps were recorded in 1 week.',
    `5–7 Jun 2026 · 25,100 steps\n${STEP_COUNTING_NOTE}`,
  ],
  [
    'single partial sleep week keeps metric label and caveat',
    {
      title: 'Sleep interval coverage',
      metric_label: 'Sleep',
      metric_unit: 'hours',
      granularity: 'week',
      start_date: '2026-06-05',
      end_date: '2026-06-07',
      series: [{ bucket: '2026-W23', value: 7.5 }],
    },
    SLEEP_CAVEAT,
    `5–7 Jun 2026 · partial week · Sleep records · total · 7 h 30 min\n${SLEEP_MULTI_DAY_NOTE}`,
  ],
  [
    'single full sleep week uses compact total fact summary',
    sleepTrend('week', [{ bucket: '2026-W23', value: 7.5 }], '2026-06-01', '2026-06-07'),
    SLEEP_CAVEAT,
    `1–7 Jun 2026 · Sleep records · total · 7 h 30 min\n${SLEEP_MULTI_DAY_NOTE}`,
  ],
  [
    'single full sleep month uses exact span total summary',
    sleepTrend('month', [{ bucket: '2026-05', value: 197.5 }], '2026-05-01', '2026-05-31'),
    SLEEP_CAVEAT,
    `1–31 May 2026 · Sleep records · total · 197 h 30 min\n${SLEEP_MULTI_DAY_NOTE}`,
  ],
  [
    'single-day sleep omits multi-day missing sentence',
    sleepTrend('day', [{ bucket: '2026-06-05', value: 7.5 }], '2026-06-05', '2026-06-05'),
    SLEEP_CAVEAT,
    `5 Jun 2026 · Sleep records · 7 h 30 min\n${SLEEP_SINGLE_DAY_NOTE}`,
  ],
  [
    'weekly sleep series mixes partial, full, and gap weeks',
    sleepTrend(
      'week',
      [
        { bucket: '2026-W18', value: 22 },
        { bucket: '2026-W19', value: null },
        { bucket: '2026-W20', value: 51 },
      ],
      '2026-05-01',
      '2026-05-17',
    ),
    SLEEP_CAVEAT,
    `Sleep records · weekly totals: 1–17 May 2026\n1–3 May 2026 · partial week: 22 h\n4–10 May 2026: No records\n11–17 May 2026: 51 h\n${SLEEP_MULTI_DAY_NOTE}`,
  ],
  [
    'legacy sleep without dates keeps narrative-only copy',
    sleepTrend('week', [{ bucket: '2026-W23', value: 7.5 }]),
    SLEEP_CAVEAT,
    SLEEP_CAVEAT,
  ],
  [
    'single genuine full week keeps heading and week label',
    {
      title: 'Steps Trend',
      metric_label: 'Steps',
      metric_unit: 'count',
      granularity: 'week',
      start_date: '2026-06-01',
      end_date: '2026-06-07',
      series: [{ bucket: '2026-W23', value: 60154 }],
    },
    'Steps were recorded in 1 week.',
    `Steps Trend: 1–7 Jun 2026\nWeek of 1 Jun 2026: 60,154 steps\n${STEP_COUNTING_NOTE}`,
  ],
  [
    'cross-year partial weeks with empty narrative',
    {
      title: 'Steps Trend',
      metric_label: 'Steps',
      metric_unit: 'count',
      granularity: 'week',
      start_date: '2025-12-30',
      end_date: '2026-01-06',
      series: [
        { bucket: '2026-W01', value: 52485 },
        { bucket: '2026-W02', value: 16031 },
      ],
    },
    '',
    `Steps Trend: 30 Dec 2025 to 6 Jan 2026\n30 Dec 2025 to 4 Jan 2026: 52,485 steps\n5–6 Jan 2026: 16,031 steps\n${STEP_COUNTING_NOTE}`,
  ],
  [
    'short grouped weeks with missing gap',
    {
      title: 'Resting HR Trend',
      metric_label: 'Resting HR',
      metric_unit: 'bpm',
      granularity: 'week',
      start_date: '2026-06-05',
      end_date: '2026-06-09',
      series: [
        { bucket: '2026-W23', value: 51 },
        { bucket: '2026-W24', value: null },
      ],
    },
    'Resting HR was recorded in 1 of 2 weeks.',
    'Resting HR Trend: 5–9 Jun 2026\n5–7 Jun 2026: 51 bpm\n8–9 Jun 2026: No reading',
  ],
  [
    'daily RHR with sparse missing days',
    {
      title: 'Resting HR Trend',
      metric_label: 'Resting HR',
      metric_unit: 'bpm',
      granularity: 'day',
      start_date: '2026-06-05',
      end_date: '2026-06-09',
      series: [
        { bucket: '2026-06-05', value: 51 },
        { bucket: '2026-06-06', value: null },
        { bucket: '2026-06-07', value: null },
        { bucket: '2026-06-08', value: 49 },
        { bucket: '2026-06-09', value: null },
      ],
    },
    'Resting HR was recorded on 2 of 5 days.',
    'Resting HR Trend: 5–9 Jun 2026\nLatest (8 Jun 2026): 49 bpm\nResting HR was recorded on 2 of 5 days.',
  ],
  [
    'long 22-week bounded series stays concise',
    {
      title: 'Steps Trend',
      metric_label: 'Steps',
      metric_unit: 'count',
      granularity: 'week',
      start_date: '2026-01-15',
      end_date: '2026-06-09',
      series: LONG_22_WEEKS,
    },
    'Steps were recorded in all 22 weeks.',
    `Steps Trend: 15 Jan – 9 Jun 2026\nLatest (8–9 Jun 2026): 20,700 steps\nSteps were recorded in all 22 weeks.\n${STEP_COUNTING_NOTE}`,
  ],
  [
    'bounded all-null series preserves scope',
    {
      title: 'Resting HR Trend',
      metric_label: 'Resting HR',
      metric_unit: 'bpm',
      granularity: 'day',
      start_date: '2026-06-05',
      end_date: '2026-06-09',
      series: [
        { bucket: '2026-06-05', value: null },
        { bucket: '2026-06-06', value: null },
        { bucket: '2026-06-07', value: null },
        { bucket: '2026-06-08', value: null },
        { bucket: '2026-06-09', value: null },
      ],
    },
    '',
    'Resting HR Trend: 5–9 Jun 2026\nNo recorded readings in this period.',
  ],
  [
    'bounded empty series preserves scope',
    {
      title: 'Resting HR Trend',
      metric_label: 'Resting HR',
      metric_unit: 'bpm',
      granularity: 'week',
      start_date: '2026-06-05',
      end_date: '2026-06-09',
      series: [],
    },
    '',
    'Resting HR Trend: 5–9 Jun 2026\nNo recorded readings in this period.',
  ],
  [
    'legacy explicit null date pair keeps narrative-only copy',
    {
      title: 'Steps Trend',
      metric_label: 'Steps',
      metric_unit: 'count',
      granularity: 'week',
      start_date: null,
      end_date: null,
      series: [
        { bucket: '2026-W23', value: 25100 },
        { bucket: '2026-W24', value: 20700 },
      ],
    },
    'Steps were recorded in all 2 weeks.',
    `Steps were recorded in all 2 weeks.\n${STEP_COUNTING_NOTE}`,
  ],
  [
    'bounded all-null steps omits step note',
    {
      title: 'Steps Trend',
      metric_label: 'Steps',
      metric_unit: 'count',
      granularity: 'day',
      start_date: '2026-06-05',
      end_date: '2026-06-05',
      series: [{ bucket: '2026-06-05', value: null }],
    },
    '',
    'Steps Trend: 5 Jun 2026\nNo recorded readings in this period.',
  ],
  [
    'cached narrative avoids duplicating step note',
    {
      title: 'Steps Trend',
      metric_label: 'Steps',
      metric_unit: 'count',
      granularity: 'week',
      series: [{ bucket: '2026-W23', value: 25100 }],
    },
    `Cached summary.\n${STEP_COUNTING_NOTE}`,
    `Cached summary.\n${STEP_COUNTING_NOTE}`,
  ],
  [
    'single counted sleep week',
    sleepTrend('week', [sleepPoint('2026-W23', 7.5, 1)], '2026-06-01', '2026-06-07'),
    SLEEP_CAVEAT,
    `1–7 Jun 2026 · Sleep records · total · 7 h 30 min\nRecords started on 1 of 7 days.\n${SLEEP_SINGLE_DAY_NOTE}`,
  ],
  [
    'single counted sleep month',
    sleepTrend('month', [sleepPoint('2026-05', 197.5, 27)], '2026-05-01', '2026-05-31'),
    SLEEP_CAVEAT,
    `1–31 May 2026 · Sleep records · total · 197 h 30 min\nRecords started on 27 of 31 days.\n${SLEEP_SINGLE_DAY_NOTE}`,
  ],
  [
    'single malformed sleep week treated as absent',
    sleepTrend('week', [sleepPoint('2026-W23', 7.5, '99; DROP TABLE')], '2026-06-01', '2026-06-07'),
    SLEEP_CAVEAT,
    `1–7 Jun 2026 · Sleep records · total · 7 h 30 min\n${SLEEP_MULTI_DAY_NOTE}`,
  ],
  [
    'short counted weekly sleep with partial 4/4 and gap',
    sleepTrend(
      'week',
      [sleepPoint('2026-W22', 29.5, 4), sleepPoint('2026-W23', null)],
      '2026-05-28',
      '2026-06-03',
    ),
    SLEEP_CAVEAT,
    `Sleep records · weekly totals: 28 May – 3 Jun 2026\n28–31 May 2026 · partial week: 29 h 30 min · Records started on 4 of 4 days.\n1–3 Jun 2026 · partial week: No records\n${SLEEP_SINGLE_DAY_NOTE}`,
  ],
  [
    'short mixed weekly sleep with clipped 1-day zero, gap, and unknown',
    sleepTrend(
      'week',
      [sleepPoint('2026-W23', 0, 1), sleepPoint('2026-W24', null), sleepPoint('2026-W25', 42)],
      '2026-06-07',
      '2026-06-21',
    ),
    SLEEP_CAVEAT,
    `Sleep records · weekly totals: 7–21 Jun 2026\n7 Jun 2026 · partial week: 0 min · Records started on 1 of 1 day.\n8–14 Jun 2026: No records\n15–21 Jun 2026: 42 h · Count of start dates unavailable.\n${SLEEP_MULTI_DAY_NOTE}`,
  ],
  [
    'long counted weekly sleep latest',
    sleepTrend('week', longSleepWeeks(1), '2026-04-27', '2026-06-14'),
    SLEEP_CAVEAT,
    `Sleep records · weekly totals: 27 Apr – 14 Jun 2026\nLatest (8–14 Jun 2026): 7 h 30 min · Records started on 1 of 7 days.\n${SLEEP_SINGLE_DAY_NOTE}`,
  ],
  [
    'long mixed weekly sleep unknown latest',
    sleepTrend('week', longSleepWeeks(), '2026-04-27', '2026-06-14'),
    SLEEP_CAVEAT,
    `Sleep records · weekly totals: 27 Apr – 14 Jun 2026\nLatest (8–14 Jun 2026): 7 h 30 min · Count of start dates unavailable.\n${SLEEP_MULTI_DAY_NOTE}`,
  ],
  [
    'long legacy weekly sleep without any counts stays plain',
    sleepTrend('week', longSleepWeeks(undefined, null), '2026-04-27', '2026-06-14'),
    SLEEP_CAVEAT,
    `Sleep records · weekly totals: 27 Apr – 14 Jun 2026\nLatest (8–14 Jun 2026): 7 h 30 min\n${SLEEP_MULTI_DAY_NOTE}`,
  ],
  [
    'single-day sub-minute sleep uses human-readable wording',
    sleepTrend('day', [{ bucket: '2026-06-05', value: 29 / 3600 }], '2026-06-05', '2026-06-05'),
    SLEEP_CAVEAT,
    `5 Jun 2026 · Sleep records · less than 1 min\n${SLEEP_SINGLE_DAY_NOTE}`,
  ],
  [
    'legacy Sleep interval coverage label uses sub-minute wording',
    {
      ...sleepTrend(
        'day',
        [{ bucket: '2026-06-05', value: 29 / 3600 }],
        '2026-06-05',
        '2026-06-05',
      ),
      metric_label: 'Sleep interval coverage',
    },
    'You slept 0 min.',
    `5 Jun 2026 · Sleep records · less than 1 min\n${SLEEP_SINGLE_DAY_NOTE}`,
  ],
  [
    'short grouped weekly steps keep tiny wording, singular, gap, and one note',
    {
      title: 'Steps Trend',
      metric_label: 'Steps',
      metric_unit: 'count',
      granularity: 'week',
      start_date: '2026-06-01',
      end_date: '2026-06-21',
      series: [
        { bucket: '2026-W23', value: 1e-10 },
        { bucket: '2026-W24', value: 1 },
        { bucket: '2026-W25', value: null },
      ],
    },
    'Steps were recorded in 2 of 3 weeks.',
    `Steps Trend: 1–21 Jun 2026\nWeek of 1 Jun 2026: less than 0.01 steps\nWeek of 8 Jun 2026: 1 step\nWeek of 15 Jun 2026: No reading\n${STEP_COUNTING_NOTE}`,
  ],
  [
    'short grouped weekly sleep separates sub-minute, 30s, and zero',
    sleepTrend(
      'week',
      [
        sleepPoint('2026-W23', 29 / 3600),
        sleepPoint('2026-W24', 30 / 3600),
        sleepPoint('2026-W25', 0),
      ],
      '2026-06-01',
      '2026-06-21',
    ),
    SLEEP_CAVEAT,
    `Sleep records · weekly totals: 1–21 Jun 2026\n1–7 Jun 2026: less than 1 min\n8–14 Jun 2026: 1 min\n15–21 Jun 2026: 0 min\n${SLEEP_MULTI_DAY_NOTE}`,
  ],
  [
    'Latest summary suppresses untrusted prose while keeping coverage',
    {
      title: 'Resting HR Trend',
      metric_label: 'Resting HR',
      metric_unit: 'bpm',
      granularity: 'day',
      start_date: '2026-06-05',
      end_date: '2026-06-07',
      series: [
        { bucket: '2026-06-05', value: 54 },
        { bucket: '2026-06-06', value: null },
        { bucket: '2026-06-07', value: 0.3 },
      ],
    },
    'Latest resting heart rate was 0 bpm on 7 Jun 2026.',
    'Resting HR Trend: 5–7 Jun 2026\nLatest (7 Jun 2026): less than 1 bpm\n2 of 3 days with readings.',
  ],
  [
    'bounded trend with tiny value only at unstated point 5 of 9 keeps custom prose',
    {
      title: 'Resting HR Trend',
      metric_label: 'Resting HR',
      metric_unit: 'bpm',
      granularity: 'day',
      start_date: '2026-06-01',
      end_date: '2026-06-09',
      series: Array.from({ length: 9 }, (_, i) => ({
        bucket: `2026-06-0${i + 1}`,
        value: i === 4 ? 0.3 : 54,
      })),
    },
    'Resting HR stayed near 54 bpm.',
    'Resting HR Trend: 1–9 Jun 2026\nLatest (9 Jun 2026): 54 bpm\nResting HR stayed near 54 bpm.',
  ],
  [
    'reversed legacy no-range trend uses clearly labelled recorded bucket without Latest',
    {
      title: 'Resting HR Trend',
      metric_label: 'Resting HR',
      metric_unit: 'bpm',
      granularity: 'day',
      series: [
        { bucket: '2026-06-06', value: 54 },
        { bucket: '2026-06-05', value: 0.3 },
      ],
    },
    'Resting HR dropped to 0 bpm on 5 Jun 2026.',
    'Resting HR Trend\nRecorded (5 Jun 2026): less than 1 bpm',
  ],
  [
    'chronological legacy no-range trend suppresses untrusted prose without implying Latest',
    {
      title: 'Resting HR Trend',
      metric_label: 'Resting HR',
      metric_unit: 'bpm',
      granularity: 'day',
      series: [
        { bucket: '2026-06-05', value: 54 },
        { bucket: '2026-06-06', value: 0.3 },
      ],
    },
    'Resting HR dropped to 0 bpm on 6 Jun 2026.',
    'Resting HR Trend\nRecorded (6 Jun 2026): less than 1 bpm',
  ],
  [
    'legacy no-range unaffected trend retains custom prose fallback',
    {
      title: 'Resting HR Trend',
      metric_label: 'Resting HR',
      metric_unit: 'bpm',
      granularity: 'day',
      series: [
        { bucket: '2026-06-05', value: 54 },
        { bucket: '2026-06-06', value: 0.5 },
      ],
    },
    'Morning check-ins only during travel.',
    'Morning check-ins only during travel.',
  ],
  [
    'legacy no-range at-risk trend keeps canonical coverage sentence',
    {
      title: 'Resting HR Trend',
      metric_label: 'Resting HR',
      metric_unit: 'bpm',
      granularity: 'day',
      series: [
        { bucket: '2026-06-05', value: 54 },
        { bucket: '2026-06-06', value: 0.3 },
      ],
    },
    'Resting HR was recorded on all 2 days.',
    'Resting HR was recorded on all 2 days.',
  ],
  [
    'sparse bounded daily sleep includes known 2 of 10 count and single-day caveat',
    sleepTrend(
      'day',
      [
        { bucket: '2026-06-01', value: null },
        { bucket: '2026-06-02', value: null },
        { bucket: '2026-06-03', value: null },
        { bucket: '2026-06-04', value: null },
        { bucket: '2026-06-05', value: 7.5 },
        { bucket: '2026-06-06', value: null },
        { bucket: '2026-06-07', value: null },
        { bucket: '2026-06-08', value: 7 },
        { bucket: '2026-06-09', value: null },
        { bucket: '2026-06-10', value: null },
      ],
      '2026-06-01',
      '2026-06-10',
    ),
    SLEEP_CAVEAT,
    `Sleep records · daily: 1–10 Jun 2026\nLatest (8 Jun 2026): 7 h\nRecords started on 2 of 10 days.\n${SLEEP_SINGLE_DAY_NOTE}`,
  ],
  [
    'sparse bounded daily sleep with blank narrative keeps known count and caveat',
    sleepTrend(
      'day',
      [
        { bucket: '2026-06-01', value: null },
        { bucket: '2026-06-02', value: null },
        { bucket: '2026-06-03', value: null },
        { bucket: '2026-06-04', value: null },
        { bucket: '2026-06-05', value: 7.5 },
        { bucket: '2026-06-06', value: null },
        { bucket: '2026-06-07', value: null },
        { bucket: '2026-06-08', value: 7 },
        { bucket: '2026-06-09', value: null },
        { bucket: '2026-06-10', value: null },
      ],
      '2026-06-01',
      '2026-06-10',
    ),
    '',
    `Sleep records · daily: 1–10 Jun 2026\nLatest (8 Jun 2026): 7 h\nRecords started on 2 of 10 days.\n${SLEEP_SINGLE_DAY_NOTE}`,
  ],
  [
    'bounded daily sleep counts zero as recorded day and null as absent',
    sleepTrend(
      'day',
      [
        { bucket: '2026-06-08', value: 0 },
        { bucket: '2026-06-09', value: null },
        { bucket: '2026-06-10', value: 7 },
      ],
      '2026-06-08',
      '2026-06-10',
    ),
    SLEEP_CAVEAT,
    `Sleep records · daily: 8–10 Jun 2026\nLatest (10 Jun 2026): 7 h\nRecords started on 2 of 3 days.\n${SLEEP_SINGLE_DAY_NOTE}`,
  ],
  [
    'bounded daily sleep keeps custom non-duplicate safe narrative intact',
    sleepTrend(
      'day',
      [
        { bucket: '2026-06-08', value: 0 },
        { bucket: '2026-06-09', value: null },
        { bucket: '2026-06-10', value: 7 },
      ],
      '2026-06-08',
      '2026-06-10',
    ),
    'Travel week with later bedtimes.',
    'Sleep records · daily: 8–10 Jun 2026\nLatest (10 Jun 2026): 7 h\nRecords started on 2 of 3 days.\nTravel week with later bedtimes.',
  ],
  [
    'bounded daily sleep does not duplicate known count already in custom narrative',
    sleepTrend(
      'day',
      [
        { bucket: '2026-06-08', value: 0 },
        { bucket: '2026-06-09', value: null },
        { bucket: '2026-06-10', value: 7 },
      ],
      '2026-06-08',
      '2026-06-10',
    ),
    'Records started on 2 of 3 days. Travel week.',
    'Sleep records · daily: 8–10 Jun 2026\nLatest (10 Jun 2026): 7 h\nRecords started on 2 of 3 days. Travel week.',
  ],
  [
    'bounded daily sleep with negative value falls back to multi-day caveat',
    sleepTrend(
      'day',
      [
        { bucket: '2026-06-08', value: -1 },
        { bucket: '2026-06-09', value: null },
        { bucket: '2026-06-10', value: 7 },
      ],
      '2026-06-08',
      '2026-06-10',
    ),
    SLEEP_CAVEAT,
    `Sleep records · daily: 8–10 Jun 2026\nLatest (10 Jun 2026): 7 h\n${SLEEP_MULTI_DAY_NOTE}`,
  ],
  [
    'unbounded multi-day daily sleep keeps narrative-only copy without count',
    sleepTrend('day', [
      { bucket: '2026-06-05', value: 7.5 },
      { bucket: '2026-06-08', value: 7 },
    ]),
    SLEEP_CAVEAT,
    SLEEP_CAVEAT,
  ],
  [
    'all-null bounded daily sleep keeps empty fallback without count',
    sleepTrend(
      'day',
      [
        { bucket: '2026-06-08', value: null },
        { bucket: '2026-06-09', value: null },
      ],
      '2026-06-08',
      '2026-06-09',
    ),
    '',
    'Sleep records · daily: 8–9 Jun 2026\nNo recorded readings in this period.',
  ],
])('copies bounded trend summary cleanly (%s)', async (_label, data, narrative, expected) => {
  const write = await copySummary({
    ...answer,
    template_id: 'trend_chart',
    data,
    narrative,
  })
  expect(write).toHaveBeenCalledExactlyOnceWith(expected)
})

it('offers selectable text after a clipboard rejection and allows trying again', async () => {
  const user = userEvent.setup()
  const write = vi
    .spyOn(navigator.clipboard, 'writeText')
    .mockRejectedValueOnce(new Error('private path'))
  render(<AnswerActions envelope={answer} busy={false} onFollowUp={vi.fn()} />)
  await user.click(screen.getByRole('button', { name: 'Copy summary' }))
  const input = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Summary to copy' })
  expect(input).toHaveAccessibleDescription(/Clipboard access is unavailable/)
  expect(input).toHaveValue(answer.narrative.trim())
  expect(input.readOnly).toBe(true)
  expect(input.selectionEnd - input.selectionStart).toBe(input.value.length)
  expect(screen.queryByText(/private path/)).not.toBeInTheDocument()
  await user.click(screen.getByRole('button', { name: 'Close' }))
  expect(input).not.toBeInTheDocument()
  write.mockResolvedValueOnce()
  await user.click(screen.getByRole('button', { name: 'Copy summary' }))
  expect(await screen.findByText('Copied')).toBeVisible()
})

it('copies explicit guidance, hides follow-up and never copies a blank answer', async () => {
  const user = userEvent.setup()
  const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue()
  const guidance = {
    ...answer,
    template_id: 'fallback',
    data: { text: 'Choose two dates.', question: 'private question' },
    narrative: '',
  }
  const { rerender } = render(
    <AnswerActions envelope={guidance} busy={false} onFollowUp={vi.fn()} />,
  )
  expect(screen.getByText('Guidance')).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Ask about this answer' })).not.toBeInTheDocument()
  await user.click(screen.getByRole('button', { name: 'Copy summary' }))
  expect(write).toHaveBeenCalledExactlyOnceWith('Choose two dates.')
  rerender(
    <AnswerActions
      envelope={{ ...guidance, data: { text: null } }}
      busy={false}
      onFollowUp={vi.fn()}
    />,
  )
  expect(screen.queryByRole('button', { name: 'Copy summary' })).not.toBeInTheDocument()
})

it('prevents a second follow-up selection during a pending request', async () => {
  const user = userEvent.setup()
  const onFollowUp = vi.fn()
  const { rerender } = render(<AnswerActions envelope={answer} busy onFollowUp={onFollowUp} />)
  const button = screen.getByRole('button', { name: 'Ask about this answer' })
  expect(button).toBeDisabled()
  await user.click(button)
  expect(onFollowUp).not.toHaveBeenCalled()
  rerender(<AnswerActions envelope={answer} busy={false} onFollowUp={onFollowUp} />)
  await user.click(button)
  expect(onFollowUp).toHaveBeenCalledExactlyOnceWith('tr_local')
})

const NOTE = 'Change is first minus second before rounding.'
const DAYS_NOTE = `Days with readings / days requested. ${NOTE}`
const UNAVAILABLE = /could not be displayed/

const metric = (
  label: string,
  this_value: number | null,
  last_value: number | null,
  delta: number | null,
  unit: string,
  extra: Partial<ComparisonMetric> = {},
): ComparisonMetric => ({
  label,
  this_value,
  last_value,
  delta,
  unit,
  direction: delta == null || delta === 0 ? 'flat' : delta > 0 ? 'up' : 'down',
  ...extra,
})
const sessionRow = metric('Sessions', 1, 0, 1, 'sessions')
const stepsRow = metric(
  'Steps per observed day',
  30800 / 3,
  60154 / 7,
  30800 / 3 - 60154 / 7,
  'steps/day',
  {
    direction_tone: 'neutral',
    this_observed_days: 3,
    this_requested_days: 3,
    last_observed_days: 7,
    last_requested_days: 7,
    value_basis: 'observed_day_mean',
  },
)
const hrvRow: ComparisonMetric = {
  ...stepsRow,
  ...metric('HRV SDNN', 38.9, 48.65, 38.9 - 48.65, 'ms', {
    this_observed_days: 1,
    last_observed_days: 2,
    value_basis: 'observation_mean',
  }),
}
const comparison: ComparisonData = {
  title: 'Measured metric comparison',
  this_period_label: '8 Jun 2026 to 10 Jun 2026',
  last_period_label: '1 Jun 2026 to 7 Jun 2026',
  metrics: [stepsRow, hrvRow],
}
const compare = (
  data: Record<string, unknown> = {},
  narrative = '',
  metadata: ChatEnvelope['metadata'] = answer.metadata,
): ChatEnvelope => ({
  template_id: 'comparison',
  data: { ...comparison, ...data },
  narrative,
  ...(metadata ? { metadata } : {}),
})

async function copySummary(envelope: ChatEnvelope) {
  const user = userEvent.setup()
  const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue()
  render(<AnswerActions envelope={envelope} busy={false} onFollowUp={vi.fn()} />)
  expect(write).not.toHaveBeenCalled()
  await user.click(screen.getByRole('button', { name: 'Copy summary' }))
  return write
}

it('copies compact comparison facts only on click without narrative, metadata or raw fields', async () => {
  const write = await copySummary(
    compare(
      {
        question: 'private question',
        extra_note: 'debug-extra',
        workout_id: 987654,
        workout_fingerprint: 'a1b2c3d4e5f60718',
        gps_route: { type: 'LineString', coordinates: [[103.8198, 1.3521]] },
        metrics: [{ ...stepsRow, raw_extra: 'hidden-raw' }, hrvRow],
      },
      'Your recovery improved dramatically.',
      {
        ...answer.metadata!,
        provenance: 'remote_planned',
        dataset_version_id: 'ds_priv',
        turn_id: 'tr_priv',
      },
    ),
  )
  expect(await screen.findByText('Copied')).toBeVisible()
  expect(write).toHaveBeenCalledExactlyOnceWith(
    `8–10 Jun 2026 vs 1–7 Jun 2026\n` +
      `Steps per observed day: 10,267 steps/day (3/3 days) vs 8,593 steps/day (7/7 days) · +1,673 steps/day\n` +
      `HRV SDNN: 39 ms (1/3 days) vs 49 ms (2/7 days) · -10 ms\n${DAYS_NOTE}\n${STEP_COUNTING_NOTE}`,
  )
})

it('omits the step note in comparison copy when observed_days is 0 only', async () => {
  const zeroRow = metric('Steps per observed day', 0, null, null, 'steps/day', {
    this_observed_days: 0,
    this_requested_days: 7,
    last_observed_days: 0,
    last_requested_days: 7,
    value_basis: 'observed_day_mean',
  })
  const write = await copySummary(compare({ metrics: [zeroRow] }))
  expect(write).toHaveBeenCalledExactlyOnceWith(
    '8–10 Jun 2026 vs 1–7 Jun 2026\n' +
      'Steps per observed day: 0 steps/day (0/7 days) vs No measurement (0/7 days) · No comparison\n' +
      'Days with readings / days requested.',
  )
})

it('compacts workout dates once with singular sessions, small deltas and no invented days', async () => {
  const write = await copySummary(
    compare({
      title: `Running: ${comparison.this_period_label} vs ${comparison.last_period_label}`,
      metrics: [sessionRow, metric('Distance', 26.46, 26.43, 0.03, 'km')],
    }),
  )
  expect(write).toHaveBeenCalledExactlyOnceWith(
    `Running: 8–10 Jun 2026 vs 1–7 Jun 2026\n` +
      `Sessions: 1 session vs 0 sessions · +1 session\n` +
      `Distance: 26.5 km vs 26.4 km · Up by less than 0.1 km\n${NOTE}`,
  )
})

it('expands small negative distance deltas to spoken wording when copying', async () => {
  const write = await copySummary(
    compare({
      metrics: [metric('Distance', 26.43, 26.46, -0.03, 'km')],
    }),
  )
  expect(write).toHaveBeenCalledExactlyOnceWith(
    `8–10 Jun 2026 vs 1–7 Jun 2026\n` +
      `Distance: 26.4 km vs 26.5 km · Down by less than 0.1 km\n${NOTE}`,
  )
})

it('normalizes -0, keeps zero observed days and suppresses stale deltas on missing sides', async () => {
  const write = await copySummary(
    compare({
      metrics: [
        metric('Heart Rate', -0, 0, -0, 'bpm'),
        { ...hrvRow, ...metric('HRV SDNN', 0, null, null, 'ms', { last_observed_days: 0 }) },
        metric('Distance', null, 12.5, -12.5, 'km'),
      ],
    }),
  )
  expect(write).toHaveBeenCalledExactlyOnceWith(
    `8–10 Jun 2026 vs 1–7 Jun 2026\n` +
      `Heart Rate: 0 bpm vs 0 bpm · 0 bpm\n` +
      `HRV SDNN: 0 ms (1/3 days) vs No measurement (0/7 days) · No comparison\n` +
      `Distance: No measurement vs 12.5 km · No comparison\n${DAYS_NOTE}`,
  )
})

it('preserves cross-year dates and reports only the coverage and change supplied', async () => {
  const write = await copySummary(
    compare({
      this_period_label: '30 Dec 2025 to 2 Jan 2026',
      metrics: [
        metric('Resting HR', 49, 51, null, 'bpm', {
          last_observed_days: 2,
          last_requested_days: 7,
        }),
      ],
    }),
  )
  expect(write).toHaveBeenCalledExactlyOnceWith(
    '30 Dec 2025 to 2 Jan 2026 vs 1–7 Jun 2026\n' +
      'Resting HR: 49 bpm vs 51 bpm (2/7 days) · No comparison\nDays with readings / days requested.',
  )
})

it('defers trend row validation until click and rejects tampered bounded rows on copy', async () => {
  const user = userEvent.setup()
  const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue()
  const dtfSpy = vi.spyOn(
    Intl.DateTimeFormat.prototype as unknown as { format: unknown },
    'format',
    'get',
  )
  const read = vi.fn(() => ({ bucket: '2026-W23', value: 25100 }))
  const series = [
    { bucket: '2026-W23', value: 25100 },
    { bucket: '2026-W24', value: 20700 },
  ]
  Object.defineProperty(series, 0, { get: read })
  const envelope: ChatEnvelope = {
    ...answer,
    template_id: 'trend_chart',
    narrative: '',
    data: {
      title: 'Steps Trend',
      metric_label: 'Steps',
      metric_unit: 'count',
      granularity: 'week',
      start_date: '2026-06-05',
      end_date: '2026-06-09',
      series,
    },
  }
  const { rerender } = render(<AnswerActions envelope={envelope} busy onFollowUp={vi.fn()} />)
  rerender(<AnswerActions envelope={envelope} busy={false} onFollowUp={vi.fn()} />)
  expect(screen.getByRole('button', { name: 'Copy summary' })).toBeVisible()
  expect(read).not.toHaveBeenCalled()
  expect(dtfSpy).not.toHaveBeenCalled()

  // Tamper a later row to duplicate the first bucket; copy must validate and refuse.
  series[1] = { bucket: '2026-W23', value: 20700 }
  await user.click(screen.getByRole('button', { name: 'Copy summary' }))
  expect(read).toHaveBeenCalled()
  expect(write).not.toHaveBeenCalled()
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
})

it('defers row access to the click and refuses a partial copy if a later row is invalid', async () => {
  const user = userEvent.setup()
  const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue()
  const read = vi.fn(() => stepsRow)
  const metrics = [stepsRow, hrvRow]
  Object.defineProperty(metrics, 0, { get: read })
  const envelope = compare({ metrics }, 'Do not substitute this narrative.')
  const { rerender } = render(<AnswerActions envelope={envelope} busy onFollowUp={vi.fn()} />)
  rerender(<AnswerActions envelope={envelope} busy={false} onFollowUp={vi.fn()} />)
  expect(read).not.toHaveBeenCalled()
  metrics[1] = { ...hrvRow, delta: Number.NaN }
  await user.click(screen.getByRole('button', { name: 'Copy summary' }))
  expect(read).toHaveBeenCalled()
  expect(write).not.toHaveBeenCalled()
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
})

it('returns focus after manual Close and ignores stale manual or late denial on same-turn switch', async () => {
  const user = userEvent.setup()
  let rejectPending!: (reason?: unknown) => void
  const pending = new Promise<void>((_, reject) => {
    rejectPending = reject
  })
  const write = vi
    .spyOn(navigator.clipboard, 'writeText')
    .mockRejectedValueOnce(new Error('denied'))
    .mockResolvedValueOnce()
    .mockRejectedValueOnce(new Error('denied again'))
    .mockReturnValueOnce(pending)
    .mockResolvedValueOnce()
  const first = compare({ metrics: [sessionRow] })
  const second = compare({ title: 'Cycling', metrics: [metric('Sessions', 4, 2, 2, 'sessions')] })
  const copyBtn = () => screen.getByRole('button', { name: 'Copy summary' })
  const box = () => screen.queryByRole('textbox', { name: 'Summary to copy' })
  const findBox = () => screen.findByRole('textbox', { name: 'Summary to copy' })

  const { rerender } = render(<AnswerActions envelope={first} busy={false} onFollowUp={vi.fn()} />)
  await user.click(copyBtn())
  expect(await findBox()).toHaveValue(write.mock.calls[0]?.[0])
  await user.click(screen.getByRole('button', { name: 'Close' }))
  expect(box()).not.toBeInTheDocument()
  expect(copyBtn()).toHaveFocus()
  await user.click(copyBtn())
  expect(await screen.findByText('Copied')).toBeVisible()

  await user.click(copyBtn())
  expect(await findBox()).toBeVisible()
  rerender(<AnswerActions envelope={second} busy={false} onFollowUp={vi.fn()} />)
  expect(box()).not.toBeInTheDocument()

  await user.click(copyBtn())
  rerender(<AnswerActions envelope={first} busy={false} onFollowUp={vi.fn()} />)
  await act(async () => {
    rejectPending(new Error('late denial'))
    await pending.catch(() => undefined)
  })
  expect(box()).not.toBeInTheDocument()
  expect(copyBtn()).toBeEnabled()
  await user.click(copyBtn())
  expect(await screen.findByText('Copied')).toBeVisible()
  expect(write).toHaveBeenLastCalledWith(
    `8–10 Jun 2026 vs 1–7 Jun 2026\nSessions: 1 session vs 0 sessions · +1 session\n${NOTE}`,
  )
})

it.each([
  ['period_summary', { title: 'H', metrics: [{ label: 'Steps', value: 42000 }] }, '  Period.  '],
  ['ranked_list', { title: 'H', rows: [{ rank: 1, label: 'Run', value: 15.2 }] }, '  Ranked.  '],
  ['recent_workouts', { title: 'H', limit: 5, has_more: false, workouts: [] }, '  Recent.  '],
] as const)('keeps %s narrative-only', async (template_id, data, narrative) => {
  const write = await copySummary({ ...answer, template_id, data, narrative })
  expect(write).toHaveBeenCalledExactlyOnceWith(narrative.trim())
})

const bad = (patch: Record<string, unknown>) => compare(patch, 'Safe.')
const unknownEnv: ChatEnvelope = {
  ...answer,
  template_id: 'unknown_x',
  data: comparison,
  narrative: 'Safe.',
}
it.each([
  ['empty comparison', bad({ metrics: [] }), /No measurements to compare/],
  ['invalid coverage', bad({ metrics: [{ ...stepsRow, this_observed_days: 9 }] }), UNAVAILABLE],
  ['NaN reading', bad({ metrics: [{ ...stepsRow, this_value: Number.NaN }] }), UNAVAILABLE],
  ['unsafe title', bad({ title: 'SELECT * FROM workouts' }), UNAVAILABLE],
  ['unknown template', unknownEnv, UNAVAILABLE],
] as const)('blocks copy for %s via TemplateDispatch', (_name, env, text) => {
  userEvent.setup()
  const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue()
  render(
    <TemplateDispatch envelope={env}>
      <AnswerActions envelope={env} busy={false} onFollowUp={vi.fn()} />
    </TemplateDispatch>,
  )
  expect(screen.getByText(text)).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Copy summary' })).not.toBeInTheDocument()
  expect(write).not.toHaveBeenCalled()
})

it('hides follow-up and offers explicit question reuse in read-only mode while keeping provenance and copy', async () => {
  const user = userEvent.setup()
  const onReuseQuestion = vi.fn()
  const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue()
  const { rerender } = render(
    <AnswerActions envelope={answer} busy={false} onReuseQuestion={onReuseQuestion} />,
  )

  expect(screen.getByText('Calculated locally')).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Ask about this answer' })).not.toBeInTheDocument()
  await user.click(screen.getByRole('button', { name: 'Copy summary' }))
  expect(write).toHaveBeenCalledExactlyOnceWith('Your last workout lasted 46 minutes.')
  await user.click(screen.getByRole('button', { name: 'Edit question in new chat' }))
  expect(onReuseQuestion).toHaveBeenCalledOnce()

  rerender(<AnswerActions envelope={answer} busy onReuseQuestion={onReuseQuestion} />)
  expect(screen.getByRole('button', { name: 'Edit question in new chat' })).toBeDisabled()

  rerender(<AnswerActions envelope={answer} busy={false} />)
  expect(screen.queryByRole('button', { name: 'Ask about this answer' })).not.toBeInTheDocument()
  expect(
    screen.queryByRole('button', { name: 'Edit question in new chat' }),
  ).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Copy summary' })).toBeEnabled()
})

const WORKOUT_NARRATIVE = 'Running on 8 Jun 2026 lasted 46 min and covered 8.5 km.'
const workoutCard = (extra?: Record<string, unknown>) => ({
  activity_type: 'Running',
  date: '2026-06-08T06:30:00+08:00',
  duration_minutes: 46,
  avg_heart_rate: 151,
  max_heart_rate: 174,
  distance_meters: 8500,
  distance_unit: 'm',
  energy_burned_kj: 2350,
  elevation_ascent_meters: 64,
  ...extra,
})

it.each([
  ['ordinary', workoutCard(), WORKOUT_NARRATIVE, ''],
  ['null', workoutCard({ min_duration_minutes: null }), WORKOUT_NARRATIVE, ''],
  ['30 min', workoutCard({ min_duration_minutes: 30 }), WORKOUT_NARRATIVE, '30 min'],
  ['0 min', workoutCard({ min_duration_minutes: 0 }), WORKOUT_NARRATIVE, '0 min'],
  ['29.5 min', workoutCard({ min_duration_minutes: 29.5 }), WORKOUT_NARRATIVE, '29.5 min'],
  [
    'deduped cue',
    workoutCard({ min_duration_minutes: 30 }),
    `${WORKOUT_NARRATIVE}\nDuration filter · At least 30 min`,
    '',
  ],
  ['negative', workoutCard({ min_duration_minutes: -5 }), WORKOUT_NARRATIVE, ''],
  ['string', workoutCard({ min_duration_minutes: '30' }), WORKOUT_NARRATIVE, ''],
  ['partial', { min_duration_minutes: 30 }, WORKOUT_NARRATIVE, ''],
] as const)('copies workout_card summary safely (%s)', async (_label, data, narrative, cue) => {
  const expected = cue ? `${narrative}\nDuration filter · At least ${cue}` : narrative
  const write = await copySummary({ ...answer, data, narrative })
  expect(write).toHaveBeenCalledExactlyOnceWith(expected)
})

it('hides copy behind TemplateDispatch when workout_card min_duration_minutes is malformed', () => {
  const envelope = {
    ...answer,
    data: workoutCard({ min_duration_minutes: -5 }),
    narrative: WORKOUT_NARRATIVE,
  }
  render(
    <TemplateDispatch envelope={envelope}>
      <AnswerActions envelope={envelope} busy={false} onFollowUp={vi.fn()} />
    </TemplateDispatch>,
  )
  expect(screen.queryByRole('button', { name: 'Copy summary' })).not.toBeInTheDocument()
})

it.each([
  {
    name: 'clean no-match guidance',
    question: 'Show my last ride on 2026-05-18',
    reason: 'no_matching_data' as const,
    text: 'No matching cycling workout found. Try a wider date range or another workout type.',
    heading: 'No matching measurements',
    canCopy: true,
  },
  {
    name: 'clean unsupported workout guidance',
    question: 'What was the weather like during my last run?',
    reason: 'unsupported' as const,
    text: "I can't answer that workout question. Try “Show my last run” for a summary.",
    heading: 'Not supported yet',
    canCopy: true,
  },
  {
    name: 'legacy raw HK no-match suppression',
    question: 'Show my last ride on 2026-05-18',
    reason: 'no_matching_data' as const,
    text: 'No matching HKWorkoutActivityTypeCycling found. Try a wider date range or another workout type.',
    heading: 'Answer unavailable',
    canCopy: false,
  },
])(
  'handles $name behind TemplateDispatch and AnswerActions',
  async ({ question, reason, text, heading, canCopy }) => {
    const user = userEvent.setup()
    const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue()
    const envelope: ChatEnvelope = {
      ...answer,
      template_id: 'fallback',
      data: { question, table: null, text, reason },
      narrative: '',
      metadata: { api_version: 'v1', provenance: 'fallback', turn_id: 'tr_local' },
    }
    render(
      <TemplateDispatch envelope={envelope}>
        <AnswerActions envelope={envelope} busy={false} onFollowUp={vi.fn()} />
      </TemplateDispatch>,
    )
    expect(screen.getByRole('heading', { name: heading })).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Ask about this answer' })).not.toBeInTheDocument()
    if (canCopy) {
      expect(screen.getByText('Guidance')).toBeVisible()
      await user.click(screen.getByRole('button', { name: 'Copy summary' }))
      expect(write).toHaveBeenLastCalledWith(text)
    } else {
      expect(screen.queryByRole('button', { name: 'Copy summary' })).not.toBeInTheDocument()
    }
  },
)

it('groups 44px answer actions and keeps manual copy full width in the footer', async () => {
  const user = userEvent.setup()
  vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('denied'))
  const { container } = render(
    <AnswerActions envelope={answer} busy={false} onFollowUp={vi.fn()} />,
  )

  const footer = container.querySelector('.tti-answer-footer')!
  const group = footer.querySelector('.tti-answer-footer-actions')!
  const copyButton = screen.getByRole('button', { name: 'Copy summary' })
  const followUpButton = screen.getByRole('button', { name: 'Ask about this answer' })

  expect(group).toContainElement(copyButton)
  expect(group).toContainElement(followUpButton)
  expect(copyButton).toHaveClass('min-h-11', 'min-w-11')
  expect(followUpButton).toHaveClass('min-h-11')
  expect(copyButton.querySelector('.tti-answer-copy-suffix')).toHaveTextContent('summary')

  await user.click(copyButton)
  const manualBox = await screen.findByRole('textbox', { name: 'Summary to copy' })
  expect(footer).toContainElement(manualBox)
  expect(group).not.toContainElement(manualBox)
})

it('omits daily sleep coverage in formatTrendSummary for malformed inputs', () => {
  const duplicateDay: TrendChartData = {
    title: 'Sleep interval coverage',
    metric_label: 'Sleep',
    metric_unit: 'hours',
    granularity: 'day',
    start_date: '2026-06-01',
    end_date: '2026-06-04',
    series: [
      { bucket: '2026-06-01', value: 7.5 },
      { bucket: '2026-06-02', value: null },
      { bucket: '2026-06-02', value: null },
      { bucket: '2026-06-04', value: 7 },
    ],
  }
  expect(formatTrendSummary(duplicateDay, SLEEP_CAVEAT)).toBe('')
  expect(
    formatTrendSummary(duplicateDay, SLEEP_CAVEAT, { start: '2026-06-01', end: '2026-06-04' }),
  ).toBe(`Sleep records · daily: 1–4 Jun 2026\nLatest (4 Jun 2026): 7 h\n${SLEEP_MULTI_DAY_NOTE}`)

  const contradictory: TrendChartData = {
    title: 'Sleep interval coverage',
    metric_label: 'Sleep',
    metric_unit: 'hours',
    granularity: 'day',
    start_date: '2026-06-01',
    end_date: '2026-06-03',
    series: [
      { bucket: '2026-06-01', value: 7.5 },
      { bucket: '2026-06-02', value: null },
    ],
  }
  expect(
    formatTrendSummary(contradictory, SLEEP_CAVEAT, { start: '2026-06-01', end: '2026-06-02' }),
  ).toBe(
    `Sleep records · daily: 1–2 Jun 2026\nLatest (1 Jun 2026): 7 h 30 min\n${SLEEP_MULTI_DAY_NOTE}`,
  )

  const invalidNan: TrendChartData = {
    title: 'Sleep interval coverage',
    metric_label: 'Sleep',
    metric_unit: 'hours',
    granularity: 'day',
    start_date: '2026-06-08',
    end_date: '2026-06-10',
    series: [
      { bucket: '2026-06-08', value: Number.NaN },
      { bucket: '2026-06-09', value: null },
      { bucket: '2026-06-10', value: 7 },
    ],
  }
  expect(
    formatTrendSummary(invalidNan, SLEEP_CAVEAT, { start: '2026-06-08', end: '2026-06-10' }),
  ).toBe(`Sleep records · daily: 8–10 Jun 2026\nLatest (10 Jun 2026): 7 h\n${SLEEP_MULTI_DAY_NOTE}`)

  const unbounded: TrendChartData = {
    title: 'Sleep interval coverage',
    metric_label: 'Sleep',
    metric_unit: 'hours',
    granularity: 'day',
    series: [
      { bucket: '2026-06-08', value: 0 },
      { bucket: '2026-06-09', value: null },
    ],
  }
  expect(
    formatTrendSummary(unbounded, SLEEP_CAVEAT, { start: '2026-06-08', end: '2026-06-09' }),
  ).toBe(`Sleep records · daily: 8–9 Jun 2026\nLatest (8 Jun 2026): 0 min\n${SLEEP_MULTI_DAY_NOTE}`)
})
