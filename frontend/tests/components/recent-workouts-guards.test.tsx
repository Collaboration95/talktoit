import { render, screen } from '@testing-library/react'
import { TemplateDispatch } from '@/components/template-dispatch'
import { parseStoredTurns } from '@/lib/use-chat-resume'
import type { ChatEnvelope } from '@/types/templates'

type Patch = Record<string, unknown>
const Q = 'Show my recent workouts'
const T = '2026-06-05T07:00:00+08:00'

const fp = (id: number) => id.toString(16).padStart(16, '0')
const href = (id: number) => `?tab=workouts&workout=${id}&workout_fp=${fp(id)}`
const sgt = (t: string) => `2026-06-05T${t}+08:00`
const omit = (o: Patch, k: string) => Object.fromEntries(Object.entries(o).filter(([x]) => x !== k))

const row = (id = 100, date = T, patch: Patch = {}) => ({
  workout_id: id,
  workout_fingerprint: fp(id),
  activity_type: 'Running',
  date,
  duration_minutes: 42.5,
  distance_meters: 8200,
  energy_burned_kj: 2100.5,
  avg_heart_rate: 152,
  ...patch,
})
const rows = (n: number) =>
  Array.from({ length: n }, (_, i) =>
    row(200 - i, `2026-06-${String(25 - i).padStart(2, '0')}T07:00:00+08:00`),
  )
const payload = (patch: Patch = {}) => ({
  title: 'Recent workouts',
  limit: 5,
  has_more: false,
  start_date: null,
  end_date: null,
  workouts: [row(102, sgt('07:30:00')), row(101, '2026-06-04T07:30:00+08:00')],
  ...patch,
})
const recent = (patch: Patch = {}, narrative = 'Two runs.'): ChatEnvelope => ({
  template_id: 'recent_workouts',
  data: payload(patch),
  narrative,
})
const list = (...workouts: unknown[]) => recent({ workouts })
const one = (patch: Patch) => list(row(1, T, patch))
const scoped = (start_date: string | null, end_date: string | null, extra: Patch = {}) =>
  recent({ start_date, end_date, ...extra })
const june5 = (date: string) => scoped('2026-06-05', '2026-06-05', { workouts: [row(1, date)] })
const show = (answer: ChatEnvelope) =>
  render(
    <TemplateDispatch envelope={answer}>
      <div data-testid="answer-actions">Actions</div>
    </TemplateDispatch>,
  )
const expectCard = (ids: number[], dataset?: string) => {
  expect(screen.getByRole('heading', { name: 'Recent workouts' })).toBeInTheDocument()
  const links = screen.getAllByRole('link').map((a) => a.getAttribute('href'))
  // An answer's links name the import it was computed from.
  expect(links).toEqual(ids.map((id) => href(id) + (dataset ? `&workout_ds=${dataset}` : '')))
  expect(screen.getByTestId('answer-actions')).toBeInTheDocument()
}
const expectUnavailable = (container: HTMLElement) => {
  expect(screen.getByRole('heading', { name: 'Answer unavailable' })).toBeVisible()
  expect(screen.getByText(/Try asking your question again/)).toBeVisible()
  expect(container).not.toHaveTextContent(/Two runs|recent_workouts|SQL|Watch|HKWorkout/)
  expect(container.querySelector('canvas')).toBeNull()
  expect(screen.queryByRole('link')).toBeNull()
  expect(screen.queryByTestId('answer-actions')).toBeNull()
}

const late = rows(12)
const lateGps = [...late.slice(0, 11), { ...late[11]!, gps_route: null }]
const leap = [
  row(2, '2024-02-29T23:59:59.999999+08:00', { duration_minutes: 0, energy_burned_kj: 0 }),
  row(1, '2024-02-29T00:00:00+08:00', { distance_meters: null, avg_heart_rate: null }),
]
const frac = [
  row(30, sgt('07:00:00.5')),
  row(29, sgt('07:00:00.500000')),
  row(5, sgt('07:00:00.123457')),
  row(99, sgt('07:00:00.123456')),
]
const fallbackLeak = { question: Q, table: null, text: 'Error in recent_workouts.' }
// 23:45 on 1 June locally, expressed on the fixed +08:00 wire.
const historical = [row(9, '1981-06-02T00:15:00+08:00')]
const VALID: Array<[string, ChatEnvelope, number[]]> = [
  ['unscoped default', recent(), [102, 101]],
  ['historical local day', scoped('1981-06-01', '1981-06-01', { workouts: historical }), [9]],
  ['leap-day scope + zeroes/nulls', scoped('2024-02-29', '2024-02-29', { workouts: leap }), [2, 1]],
  ['sub-ms order + equivalent fraction ties', list(...frac), [30, 29, 5, 99]],
  [
    'max limit 20 with has_more',
    recent({ limit: 20, has_more: true, workouts: rows(20) }),
    [200, 199, 198, 197, 196],
  ],
  ['min limit 1 with has_more', recent({ limit: 1, has_more: true, workouts: [row(1)] }), [1]],
]
const INVALID: Array<[string, ChatEnvelope]> = [
  ['missing data field', { ...recent(), data: omit(payload(), 'has_more') }],
  ['missing row field', list(omit(row(), 'avg_heart_rate'))],
  ['extra data provider field', recent({ provider: 'apple_watch' })],
  ['extra undefined data field', recent({ extra: undefined })],
  ['extra row provider field', one({ source_name: 'Watch' })],
  ['extra row gps_route', one({ gps_route: null })],
  ['empty workouts', list()],
  ['count exceeds limit', recent({ limit: 1, workouts: rows(2) })],
  ['limit below 1', recent({ limit: 0 })],
  ['fractional limit', recent({ limit: 2.5 })],
  ['limit above 20', recent({ limit: 21, workouts: rows(20) })],
  ['non-boolean has_more', recent({ has_more: 0 })],
  ['has_more with fewer rows', recent({ limit: 5, has_more: true, workouts: rows(3) })],
  ['sparse workouts', recent({ workouts: Object.assign([row()], { length: 2 }) })],
  ['half-null scope', scoped('2026-06-01', null)],
  ['reversed scope', scoped('2026-06-06', '2026-06-05')],
  ['rollover scope date', scoped('2026-02-29', '2026-03-01')],
  ['before start_date', june5('2026-06-04T23:59:59.999+08:00')],
  ['after end_date', june5('2026-06-06T00:00:00+08:00')],
  ['wire day outside local day', scoped('1981-06-02', '1981-06-02', { workouts: historical })],
  ['non-representable lower bound', scoped('0001-01-01', '2026-06-30')],
  ['non-representable upper bound', scoped('2026-01-01', '9999-12-31')],
  ['missing seconds', list(row(1, sgt('07:00')))],
  ['beyond microseconds', list(row(1, sgt('07:00:00.1234567')))],
  ['Z offset', list(row(1, '2026-06-05T07:00:00Z'))],
  ['non-Singapore offset', list(row(1, '2026-06-05T07:00:00-08:00'))],
  ['missing offset', list(row(1, '2026-06-05T07:00:00'))],
  ['rollover row date', list(row(1, '2026-02-29T07:00:00+08:00'))],
  ['ascending timestamps', list(row(2, '2026-06-04T07:00:00+08:00'), row(1, T))],
  ['sub-ms ascending', list(row(20, sgt('07:00:00.123456')), row(10, sgt('07:00:00.123457')))],
  ['tie ascending ID', list(row(10, T), row(20, T))],
  ['frac tie ascending ID', list(row(10, sgt('07:00:00.5')), row(20, sgt('07:00:00.500000')))],
  ['duplicate ID', list(row(10, sgt('08:00:00')), row(10, T, { workout_fingerprint: fp(11) }))],
  ['non-positive ID', list(row(0))],
  ['uppercase fingerprint', one({ workout_fingerprint: '0123456789ABCDEF' })],
  ['short fingerprint', one({ workout_fingerprint: '0123456789abcde' })],
  ['NaN distance', one({ distance_meters: Number.NaN })],
  ['Infinity energy', one({ energy_burned_kj: Infinity })],
  ['non-integer avg_heart_rate', one({ avg_heart_rate: 151.5 })],
  ['raw HKWorkout activity', one({ activity_type: 'HKWorkoutActivityTypeRunning' })],
  ['unsafe title', recent({ title: 'recent_workouts dump' })],
  ['unsafe narrative', recent({}, 'Rendered recent_workouts from SQL')],
  ['unsafe fallback text', { template_id: 'fallback', data: fallbackLeak, narrative: '' }],
  ['late row gps_route', recent({ limit: 12, workouts: lateGps })],
  ['late row out of scope', scoped('2026-06-15', '2026-06-30', { limit: 12, workouts: late })],
]

describe('recent_workouts guard and dispatch', () => {
  it.each(VALID)('renders real card, links, and actions for %s', (_label, answer, ids) => {
    show(answer)
    expectCard(ids)
  })
  it.each(INVALID)('degrades %s to standard fallback without actions', (_label, bad) => {
    expectUnavailable(show(bad).container)
  })
  it.each([
    ['valid same-dataset turn', recent(), true],
    ['extra provider field', one({ source_name: 'Watch' }), false],
    ['has_more count mismatch', recent({ limit: 5, has_more: true, workouts: rows(2) }), false],
    ['unsafe narrative', recent({}, 'Failed in recent_workouts'), false],
  ])('retains question and gates parentTurn for %s', (_label, answer, valid) => {
    const metadata = {
      api_version: 'v1',
      provenance: 'deterministic_local',
      dataset_version_id: 'ds_1',
    }
    const response_json = JSON.stringify({ ...answer, metadata })
    const parsed = parseStoredTurns(
      [{ id: 'tr_1', conversation_id: 'c1', question: Q, state: 'completed', response_json }],
      'c1',
      'ds_1',
      'tr_1',
    )
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.parentTurn).toEqual(valid ? { id: 'tr_1', question: Q } : null)
    const turn = parsed.turns[0]!
    expect(turn.question).toBe(Q)
    if (turn.status !== 'success') throw new Error('expected completed turn')
    const { container } = show(turn.envelope)
    if (valid) expectCard([102, 101], 'ds_1')
    else expectUnavailable(container)
  })
})
