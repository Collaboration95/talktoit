import { render, screen } from '@testing-library/react'
import { TemplateDispatch } from '@/components/template-dispatch'
import type { ChatEnvelope } from '@/types/templates'

vi.mock('@/charts/trend-line', () => ({ TrendLine: () => <div data-testid="trend-line" /> }))

type Meta = ChatEnvelope['metadata']
type Patch = Record<string, unknown>

const UNAVAILABLE = [
  'Answer unavailable',
  'This answer could not be displayed.',
  'Try asking your question again with a specific workout, metric, or date range.',
] as const

const coordinate = [103.8, 1.3]
const run = {
  activity_type: 'Running',
  date: '2026-06-05T07:00:00+08:00',
  duration_minutes: 45.5,
  avg_heart_rate: null,
  max_heart_rate: null,
  distance_meters: null,
  distance_unit: 'km',
  energy_burned_kj: null,
  elevation_ascent_meters: null,
}
const row = { rank: 1, label: '2026-06-05', value: 8.5, unit: 'km' }
const point = (bucket: string, value: number | null) => ({ bucket, value })
const week = point('2026-W23', 51)
const metric = { label: 'Workouts', value: 4, unit: 'sessions' }
const change = {
  label: 'Workouts',
  this_value: 14,
  last_value: 12,
  delta: 2,
  unit: 'sessions',
  direction: 'up',
}
const META: Meta = { api_version: 'v1', provenance: 'remote_planned', turn_id: 'turn-secret-42' }

function envelope(
  template_id: string,
  data: unknown,
  narrative = '',
  metadata?: Meta,
): ChatEnvelope {
  return { template_id, data, narrative, ...(metadata && { metadata }) }
}

function template(id: string, defaults: Patch) {
  return (patch: Patch = {}, narrative = '', metadata?: Meta) =>
    envelope(id, { ...defaults, ...patch }, narrative, metadata)
}

const workout = template('workout_card', run)
const ranking = template('ranked_list', { title: 'Top Runs', rows: [row] })
const trend = template('trend_chart', {
  title: 'Weekly heart rate',
  metric_label: 'Heart rate',
  metric_unit: 'bpm',
  granularity: 'week',
  series: [week],
})
const summary = template('period_summary', {
  title: 'June',
  period_start: '2026-06-01',
  period_end: '2026-06-07',
  metrics: [metric],
})
const comparison = template('comparison', {
  title: 'Workout comparison',
  this_period_label: 'June',
  last_period_label: 'May',
  metrics: [change],
})
const fallback = template('fallback', { question: 'My question', table: null, text: 'Safe text' })
const route = (coordinates: unknown, type = 'LineString') => ({ gps_route: { type, coordinates } })
const compareMetric = (patch: Patch) => comparison({ metrics: [{ ...change, ...patch }] })
const daily = (series: unknown) => trend({ granularity: 'day', series })
const tableAnswer = (table: unknown) => fallback({ table, text: null })

const missingHeartRate: Patch = { ...run }
delete missingHeartRate['avg_heart_rate']
const sparseSeries = [week]
sparseSeries.length = 2
const MANY_ROWS = Array.from({ length: 101 }, (_, i) => ({ ...row, rank: i + 1 }))
const UNKNOWN_DATA = {
  question: 'Hidden question',
  text: 'Hidden text',
  message: 'Hidden message',
  table: [{ key: 'Steps', value: '1000' }],
}
const MIXED_TABLE = [null, { key: 'Steps', value: '1000' }, { key: 'Missing' }, 7]
const BAD_JSON = '{"tool_name":"get_trend","arguments":{"metric":"steps"}}'
const BAD_TRACE = 'Traceback (most recent call last):\n  File "app.py", line 12'
const BENIGN = 'Please select an answer from the list.'

const VALID_TRENDS: Array<[string, Patch, boolean]> = [
  ['empty day series', { granularity: 'day', series: [] }, false],
  [
    'empty bounded day series',
    { granularity: 'day', series: [], start_date: '2026-06-05', end_date: '2026-06-09' },
    false,
  ],
  ['all-null gap day', { granularity: 'day', series: [point('2026-06-01', null)] }, false],
  ['explicit null date pair', { start_date: null, end_date: null }, true],
  ['explicit undefined date pair', { start_date: undefined, end_date: undefined }, true],
  ['single undefined date key treated as absent', { start_date: undefined }, true],
  [
    'bounded partial week series',
    {
      start_date: '2026-06-05',
      end_date: '2026-06-09',
      series: [point('2026-W23', 25100), point('2026-W24', 20700)],
    },
    true,
  ],
  [
    'bounded week series with null gap row',
    {
      start_date: '2026-06-05',
      end_date: '2026-06-16',
      series: [point('2026-W23', 51), point('2026-W24', null), point('2026-W25', 49)],
    },
    true,
  ],
  [
    'empty extreme bounded range',
    { granularity: 'day', series: [], start_date: '0001-01-02', end_date: '9999-12-30' },
    false,
  ],
  ['legacy year 0001 week', { series: [point('0001-W01', 51)] }, true],
  ['legacy year 9999 week', { series: [point('9999-W52', 51)] }, true],
  ['53-week ISO zero+gap', { series: [point('2026-W53', 0), point('2026-W52', null)] }, true],
  ['ISO month trend', { granularity: 'month', series: [point('2026-06', 8500)] }, true],
]
const VALID_FALLBACKS: Array<[string, Patch, string?, string?]> = [
  ['Not supported yet', { text: 'Try ranking runs by distance.', reason: 'unsupported' }],
  ['No matching measurements', { text: 'No sleep.', reason: 'no_matching_data' }],
  ['A little more detail needed', { text: BENIGN, reason: 'clarification_needed' }],
  ['Here is what I found', { text: 'Select a workout from June or try another date range.' }],
  [
    'Question provider unavailable',
    { table: [], text: 'Check your provider settings.', reason: 'provider_unavailable' },
  ],
  [
    'Answer unavailable',
    { text: null, message: 'Please rephrase.' },
    'Please rephrase.',
    'Try again.',
  ],
  ['Here is what I found', { table: [{ key: 'Cov', value: '1 Jan 2026' }] }, '1 Jan 2026'],
]
const RAW_ENVELOPES: Array<[string, unknown]> = [
  ['null envelope', null],
  ['object template ID', { ...workout(), template_id: {} }],
  ['object narrative', { ...workout(), narrative: { a: 1 } }],
  ['null narrative', { ...ranking(), narrative: null }],
  ['numeric narrative', { ...fallback(), narrative: 42 }],
]
const MALFORMED: Array<[string, ChatEnvelope]> = [
  ['non-object data', envelope('workout_card', 'raw string', 'raw narrative')],
  [
    'unknown template hides payload & metadata',
    envelope('internal_debug_v2', UNKNOWN_DATA, 'Hidden narrative', META),
  ],
  ['workout rollover date', workout({ date: '2026-02-30T07:00:00+08:00' }, 'Hidden.')],
  ['workout date-only missing time', workout({ date: '2026-06-05' })],
  ['workout invalid hour', workout({ date: '2026-06-05T25:00:00Z' })],
  ['workout missing nullable field', envelope('workout_card', missingHeartRate)],
  ['workout NaN duration', workout({ duration_minutes: Number.NaN })],
  ['workout Infinity distance', workout({ distance_meters: Infinity })],
  ['workout invalid distance_unit', workout({ distance_unit: 'mi' })],
  ['workout empty GPS route', workout(route([]))],
  ['workout bad nested GPS type', workout(route([coordinate], 'Point'))],
  ['workout 3D GPS coord', workout(route([[103.8, 1.3, 25]]))],
  ['workout out-of-bounds longitude after a valid point', workout(route([coordinate, [181, 1.3]]))],
  ['workout bad GPS lat', workout(route([[103.8, -91]]))],
  ['workout undefined gps_route key', workout({ gps_route: undefined })],
  ['workout negative workout_id', workout({ workout_id: -1 })],
  ['workout bad fingerprint', workout({ workout_id: 12, workout_fingerprint: 'a&tab=settings' })],
  ['workout negative min_duration_minutes', workout({ min_duration_minutes: -1 })],
  ['workout NaN min_duration_minutes', workout({ min_duration_minutes: Number.NaN })],
  ['workout Infinity min_duration_minutes', workout({ min_duration_minutes: Infinity })],
  ['workout string min_duration_minutes', workout({ min_duration_minutes: '30' })],
  ['workout boolean min_duration_minutes', workout({ min_duration_minutes: true })],
  ['workout object min_duration_minutes', workout({ min_duration_minutes: {} })],
  ['ranked_list null rows', ranking({ rows: null })],
  ['ranked_list later null row', ranking({ rows: [row, null] })],
  ['ranked_list later NaN row', ranking({ rows: [row, { ...row, rank: 2, value: Number.NaN }] })],
  [
    'ranked_list secondary null unit',
    ranking({ rows: [{ ...row, secondary_value: 45, secondary_unit: null }] }),
  ],
  ['ranked_list 101 rows exceeds 100 cap', ranking({ rows: MANY_ROWS })],
  ['ranked_list rollover period_start', ranking({ period_start: '2026-02-30' })],
  ['ranked_list rollover period_end', ranking({ period_end: '2026-02-29' })],
  ['ranked_list datetime period_start', ranking({ period_start: '2026-06-06T00:00:00+08:00' })],
  ['ranked_list empty period_end', ranking({ period_end: '' })],
  ['ranked_list numeric period_start', ranking({ period_start: 20260606 })],
  [
    'ranked_list reversed period bounds',
    ranking({ period_start: '2026-06-08', period_end: '2026-06-06' }),
  ],
  ['trend rollover day 2nd point', daily([point('2026-06-01', 52), point('2026-02-30', 53)])],
  ['trend invalid 53rd ISO week', trend({ series: [point('2025-W53', 52)] })],
  ['trend invalid week W00', trend({ series: [point('2026-W00', 52)] })],
  ['trend invalid month 13', trend({ granularity: 'month', series: [point('2026-13', 52)] })],
  ['sparse trend series', trend({ series: sparseSeries })],
  ['trend tooltip markup', trend({ metric_unit: '<b>steps</b>' })],
  ['trend granularity mismatch', trend({ series: [point('2026-06-01', 52)] })],
  ['trend null point in series', trend({ series: [week, null] })],
  [
    'trend narrative + bad point',
    trend({ series: [week, point('2026-W24', Infinity)] }, 'Avg 51 bpm.'),
  ],
  ['trend start_date without end_date', trend({ start_date: '2026-06-05' })],
  ['trend end_date without start_date', trend({ end_date: '2026-06-09' })],
  ['trend half-null date pair', trend({ start_date: '2026-06-05', end_date: null })],
  ['trend half-undefined date pair', trend({ start_date: '2026-06-05', end_date: undefined })],
  ['trend reversed date pair', trend({ start_date: '2026-06-09', end_date: '2026-06-05' })],
  ['trend rollover start_date', trend({ start_date: '2026-02-30', end_date: '2026-06-09' })],
  ['trend sentinel min start_date', trend({ start_date: '0001-01-01', end_date: '2026-06-09' })],
  ['trend sentinel max end_date', trend({ start_date: '2026-06-01', end_date: '9999-12-31' })],
  [
    'trend incomplete bounded week window',
    trend({
      start_date: '2026-06-05',
      end_date: '2026-06-09',
      series: [point('2026-W23', 25100)],
    }),
  ],
  [
    'trend duplicate bounded week buckets',
    trend({
      start_date: '2026-06-05',
      end_date: '2026-06-09',
      series: [point('2026-W23', 25100), point('2026-W23', 20700)],
    }),
  ],
  [
    'trend reversed bounded week buckets',
    trend({
      start_date: '2026-06-05',
      end_date: '2026-06-09',
      series: [point('2026-W24', 20700), point('2026-W23', 25100)],
    }),
  ],
  [
    'trend reversed bounded day buckets',
    trend({
      granularity: 'day',
      start_date: '2026-06-05',
      end_date: '2026-06-06',
      series: [point('2026-06-06', 50), point('2026-06-05', 51)],
    }),
  ],
  [
    'trend reversed bounded month buckets',
    trend({
      granularity: 'month',
      start_date: '2026-05-28',
      end_date: '2026-06-03',
      series: [point('2026-06', 50), point('2026-05', 51)],
    }),
  ],
  [
    'trend untrusted extreme range with one point',
    trend({
      granularity: 'day',
      start_date: '0001-01-02',
      end_date: '9999-12-30',
      series: [point('2026-06-05', 51)],
    }),
  ],
  [
    'trend bucket outside requested week bounds',
    trend({
      start_date: '2026-06-08',
      end_date: '2026-06-09',
      series: [point('2026-W23', 51), point('2026-W24', 49)],
    }),
  ],
  [
    'trend day bucket after end_date',
    trend({
      granularity: 'day',
      start_date: '2026-06-05',
      end_date: '2026-06-09',
      series: [point('2026-06-05', 51), point('2026-06-10', 49)],
    }),
  ],
  [
    'trend month bucket outside bounds',
    trend({
      granularity: 'month',
      start_date: '2026-06-05',
      end_date: '2026-06-09',
      series: [point('2026-05', 45800)],
    }),
  ],
  ['period_summary rollover date', summary({ period_start: '2026-02-29' })],
  [
    'period_summary reversed dates',
    summary({ period_start: '2026-06-10', period_end: '2026-06-01' }),
  ],
  [
    'summary narrative + bad metric',
    summary({ metrics: [metric, { ...metric, value: undefined }] }, '4 runs.'),
  ],
  ['comparison invalid direction', compareMetric({ direction: 'higher' })],
  ['comparison invalid direction_tone', compareMetric({ direction_tone: 'positive' })],
  ['comparison invalid value_basis', compareMetric({ value_basis: 'bad' })],
  [
    'comparison observed > requested',
    compareMetric({ this_observed_days: 8, this_requested_days: 7 }),
  ],
  [
    'comparison half-missing coverage',
    compareMetric({ this_observed_days: 4, this_requested_days: null }),
  ],
  [
    'comparison later NaN delta row',
    comparison({ metrics: [change, { ...change, label: 'Runs', delta: Number.NaN }] }),
  ],
  ['fallback mixed valid/malformed table', tableAnswer(MIXED_TABLE)],
  ['fallback object table key/value', tableAnswer([{ key: { a: 1 }, value: { b: 2 } }])],
  ['fallback numeric table value', tableAnswer([{ key: 'Steps', value: 1000 }])],
  ['fallback unsupported reason', fallback({ reason: 'internal_error' })],
  ['fallback text: workout_card', fallback({ text: 'Failed to render workout_card.' })],
  ['fallback narrative: Unknown template', fallback({}, 'Unknown template: future_template')],
  [
    'fallback msg: get_metric_comparison',
    fallback({ text: null, message: 'get_metric_comparison err' }),
  ],
  ['fallback text: SELECT 1', fallback({ text: 'Probe failed: SELECT 1' })],
  ['fallback text: SELECT value FROM records', fallback({ text: 'SELECT value FROM records' })],
  ['fallback text: raw JSON payload', fallback({ text: BAD_JSON })],
  [
    'workout narrative with a quoted query',
    workout({}, 'SELECT duration AS minutes FROM "workouts"'),
  ],
  ['ranked label with a tool name', ranking({ rows: [{ ...row, label: 'get_top_workouts' }] })],
  [
    'ranked title with raw HKWorkoutActivityType',
    ranking({ title: 'Top 2 HKWorkoutActivityTypeRunning by Avg Hr' }),
  ],
  [
    'ranked label with raw HKWorkoutActivityType',
    ranking({ rows: [{ ...row, label: 'HKWorkoutActivityTypeRunning — 2026-06-05' }] }),
  ],
  ['summary title with an embedded JSON array', summary({ title: 'Output: [1,2,3]' })],
  ['fallback text with an embedded JSON object', fallback({ text: 'Output: {"123":"bad"}' })],
  ['fallback message with a stringified object', fallback({ message: '[object Object]' })],
  ['fallback narrative: traceback', fallback({}, BAD_TRACE)],
  [
    'fallback table cell: SQL',
    tableAnswer([{ key: 'Debug', value: 'DELETE FROM turns WHERE id = 1' }]),
  ],
]

const expectText = (...texts: string[]) =>
  texts.forEach((text) => expect(screen.getByText(text)).toBeInTheDocument())
const show = (answer: ChatEnvelope) => render(<TemplateDispatch envelope={answer} />)

function expectUnavailable(container: HTMLElement) {
  expect(container.textContent).toBe(UNAVAILABLE.join(''))
  expect(screen.getAllByRole('heading').map((n) => n.textContent)).toEqual([UNAVAILABLE[0]])
  expectText(UNAVAILABLE[1], UNAVAILABLE[2])
  for (const role of ['table', 'list', 'link'] as const) expect(screen.queryByRole(role)).toBeNull()
  expect(screen.queryByTestId('trend-line')).toBeNull()
}

describe('TemplateDispatch', () => {
  it('dispatches workout_card (legacy, hidden metadata, zeros, single-point GPS, null options)', () => {
    const view = show(workout({}, 'Your last run.', META))
    expectText('Running')
    expect(screen.queryByText('GPS route available')).toBeNull()
    expect(view.container.textContent).not.toMatch(/turn-secret-42|remote_planned/)

    const zero = workout({
      duration_minutes: 0,
      distance_meters: 0,
      distance_unit: 'm',
      workout_id: 12,
      workout_fingerprint: '0123456789abcdef',
      ...route([coordinate]),
    })
    view.rerender(<TemplateDispatch envelope={zero} />)
    expectText('0 min', '0 km', 'GPS route available')
    expect(screen.getByRole('link', { name: 'Open workout details' })).toHaveAttribute(
      'href',
      '?tab=workouts&workout=12&workout_fp=0123456789abcdef',
    )

    const nullOptions = { gps_route: null, workout_id: null, workout_fingerprint: null }
    view.rerender(<TemplateDispatch envelope={workout(nullOptions)} />)
    expectText('Running')
    expect(screen.queryByText('GPS route available')).toBeNull()
    expect(screen.queryByRole('link')).toBeNull()
  })

  it('dispatches ranked_list (empty, true zeros, omitted and nullable secondary fields)', () => {
    const view = show(ranking({ rows: [] }))
    expectText('No data available.')
    const rows = [
      row,
      { ...row, rank: 2, label: 'Zero', value: 0, secondary_value: 0, secondary_unit: 'min' },
      { ...row, rank: 3, label: 'Null', value: 5.5, secondary_value: null, secondary_unit: 'min' },
    ]
    view.rerender(<TemplateDispatch envelope={ranking({ rows }, 'Ranked runs.')} />)
    expectText('0 km', '0 min', '5.5 km')

    view.rerender(
      <TemplateDispatch
        envelope={ranking(
          {
            title: 'Cycling ranked by duration',
            period_start: '2026-06-06',
            period_end: '2026-06-08',
            rows: [row],
          },
          'Cycling ranked by duration · 6 Jun 2026 to 8 Jun 2026 · Top session was 8.5 km.',
        )}
      />,
    )
    expectText('Cycling ranked by duration', '6–8 Jun 2026', 'Top session was 8.5 km.')

    view.rerender(
      <TemplateDispatch
        envelope={ranking({
          title: 'Cycling ranked by duration',
          period_start: '2026-06-06',
          period_end: null,
          rows: [row],
        })}
      />,
    )
    expectText('From 6 Jun 2026')

    view.rerender(
      <TemplateDispatch
        envelope={ranking({
          title: 'Cycling ranked by duration',
          period_start: null,
          period_end: '2026-06-08',
          rows: [row],
        })}
      />,
    )
    expectText('Through 8 Jun 2026')

    view.rerender(
      <TemplateDispatch
        envelope={ranking(
          {
            title: 'Rides by duration',
            period_start: '2026-06-05',
            period_end: '2026-06-08',
            rows: [
              {
                rank: 1,
                label: 'Cycling — 2026-06-08',
                value: 120,
                unit: 'min',
                workout_id: 12,
                workout_fingerprint: '0123456789abcdef',
              },
            ],
          },
          'Rides by duration · 5 Jun 2026 to 8 Jun 2026 · The ride on 8 Jun 2026 lasted 120 min.',
        )}
      />,
    )
    expectText('Rides by duration', '5–8 Jun 2026', '120 min')
    expect(
      screen.getByRole('link', { name: 'Cycling on 8 Jun 2026, rank 1. Open workout details' }),
    ).toHaveAttribute('href', '?tab=workouts&workout=12&workout_fp=0123456789abcdef')
    expect(screen.queryByText(/The ride on 8 Jun 2026 lasted 120 min\./)).toBeNull()
  })

  it.each(VALID_TRENDS)('dispatches trend_chart (%s)', async (_label, patch, expectsChart) => {
    show(trend(patch, 'Note.'))
    expectText('Note.')
    if (expectsChart) expect(await screen.findByTestId('trend-line')).toBeInTheDocument()
    else expectText('No trend data available. Try a wider date range.')
  })

  it('dispatches period_summary (leap-day range, zero/null metrics, empty metrics)', () => {
    const metrics = [
      { ...metric, value: 0 },
      { label: 'Distance', value: null, unit: 'km' },
    ]
    const view = show(summary({ period_start: '2024-02-29', period_end: '2024-02-29', metrics }))
    expectText('0 sessions', '—')
    view.rerender(<TemplateDispatch envelope={summary({ metrics: [] })} />)
    expectText('No data available for this period.')
  })

  it('dispatches comparison (legacy row, coverage fields, zero/null values, neutral tone)', () => {
    const steps = {
      label: 'Steps',
      this_value: 0,
      last_value: 5000,
      delta: -5000,
      unit: 'steps/day',
      direction: 'down',
      this_observed_days: 0,
      this_requested_days: 7,
      last_observed_days: 4,
      last_requested_days: 7,
      value_basis: 'observed_day_mean',
      direction_tone: 'neutral',
    }
    const flat = {
      label: 'HRV',
      this_value: null,
      last_value: 45,
      delta: null,
      unit: 'ms',
      direction: 'flat',
      this_observed_days: null,
      this_requested_days: null,
      last_observed_days: null,
      last_requested_days: null,
      value_basis: null,
      direction_tone: null,
    }
    show(comparison({ metrics: [change, steps, flat] }))
    expectText('0/7 days', '4/7 days', '0 steps/day')
    expect(screen.getByText('-5,000 steps/day')).toHaveClass('text-gray-500')
  })

  it.each(VALID_FALLBACKS)('dispatches valid fallback (%s)', (heading, data, body, narrative) => {
    show(envelope('fallback', data, narrative))
    expect(screen.getByRole('heading', { name: heading })).toBeInTheDocument()
    expectText(body ?? String(data['text'] ?? data['message']))
  })

  it.each(RAW_ENVELOPES)('degrades %s', (_label, raw) =>
    expectUnavailable(show(raw as ChatEnvelope).container),
  )
  it.each(MALFORMED)('degrades %s', (_label, answer) => expectUnavailable(show(answer).container))

  it('dispatches workout_card with valid optional min_duration_minutes values', () => {
    const view = show(workout({ min_duration_minutes: null }, 'Your last run.'))
    expectText('Running', 'Your last run.')
    expect(screen.queryByText(/Duration filter/)).toBeNull()
    for (const [threshold, label] of [
      [0, '0 min'],
      [30, '30 min'],
      [29.5, '29.5 min'],
    ] as const) {
      view.rerender(<TemplateDispatch envelope={workout({ min_duration_minutes: threshold })} />)
      expect(screen.getByText(/Duration filter · At least/)).toHaveTextContent(
        `Duration filter · At least ${label}`,
      )
    }
  })

  it('renders an adjacent known-good answer after rejecting a malformed payload', () => {
    const view = show(ranking({ rows: null }))
    expectUnavailable(view.container)
    view.rerender(<TemplateDispatch envelope={workout({}, 'Your last run.')} />)
    expectText('Running', 'Your last run.')
    expect(screen.queryByRole('heading', { name: 'Answer unavailable' })).toBeNull()
  })

  it('treats malformed sleep record_start_days as absent without rejecting or leaking raw text', () => {
    const raw = 'bad-meta-99; SELECT 1'
    const sleep = { title: 'Sleep coverage', metric_label: 'Sleep', metric_unit: 'hours' }
    const view = show(
      trend({
        ...sleep,
        start_date: '2026-06-01',
        end_date: '2026-06-07',
        series: [{ bucket: '2026-W23', value: 7.5, record_start_days: raw }],
      }),
    )
    expect(screen.queryByRole('heading', { name: 'Answer unavailable' })).toBeNull()
    expectText('7 h 30 min')
    expect(screen.getByText(/Some days may have no records\./)).toBeInTheDocument()
    expect(view.container.textContent).not.toContain(raw)
    expect(view.container.textContent).not.toContain('Count of start dates unavailable.')
  })
})
