import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { decodeChatEnvelope } from '@/api/decode-chat-envelope'
import { AnswerActions } from '@/components/answer-actions'
import { TemplateDispatch } from '@/components/template-dispatch'
import {
  isMetricAverageEnvelope,
  isSafeString,
  isValidAnswerEnvelope,
} from '@/components/template-guards'
import { formatMetricAverageSummary } from '@/lib/answer-summary'
import { resolveParentLinks } from '@/lib/resolved-parent'
import { STEP_COUNTING_NOTE } from '@/lib/step-method'
import { parseStoredTurns, type ChatTurn } from '@/lib/use-chat-resume'
import type { ChatEnvelope, MetricAverageData } from '@/types/templates'

type Patch = Record<string, unknown>
type Meta = NonNullable<ChatEnvelope['metadata']>
type Case = [string, ChatEnvelope]

const WEEK = {
  start_date: '2026-06-01',
  end_date: '2026-06-07',
  observed_days: 7,
  requested_days: 7,
}
const LEAP = { start_date: '2024-01-01', end_date: '2024-12-31', requested_days: 366 }
const D2 = { start_date: '2026-06-01', end_date: '2026-06-02', observed_days: 1, requested_days: 2 }
const FEB_ZERO = {
  start_date: '2024-02-28',
  end_date: '2024-02-29',
  requested_days: 2,
  observed_days: 1,
  total_steps: 0,
  zero_days: 1,
  mean: 0,
}
const STEPS = {
  ...WEEK,
  metric_id: 'steps' as const,
  value_basis: 'observed_day_mean' as const,
  observed_days: 5,
  total_steps: 30000,
  zero_days: 2,
  mean: 6000,
} satisfies MetricAverageData
const HRV = {
  metric_id: 'hrv' as 'hrv' | 'resting_hr',
  value_basis: 'observation_mean' as const,
  start_date: '2026-05-16',
  end_date: '2026-06-14',
  observed_days: 2,
  requested_days: 30,
  measurement_count: 4,
  mean: 50,
} satisfies MetricAverageData
const HRV_2D = { ...HRV, ...D2, measurement_count: 1 } satisfies MetricAverageData
const BASE_META: Meta = {
  api_version: 'v1',
  provenance: 'deterministic_local',
  dataset_version_id: 'ds_active',
  turn_id: 'tr_avg',
}

function stepsAvg(p: Partial<typeof STEPS> = {}) {
  const obs = p.observed_days ?? STEPS.observed_days
  const total = p.total_steps ?? STEPS.total_steps
  return { ...STEPS, ...p, mean: 'mean' in p ? p.mean! : total / obs }
}
const readingAvg = (p: Partial<typeof HRV> = {}) => ({ ...HRV, ...p })
const hrvSpan = (start_date: string, end_date: string) => ({ ...HRV_2D, start_date, end_date })

function makeEnv(data: unknown = STEPS, meta: Patch | null = {}, narrative = ''): ChatEnvelope {
  const metadata = meta === null ? {} : { metadata: { ...BASE_META, ...meta } as Meta }
  return { template_id: 'metric_average', data, narrative, ...metadata }
}

const renderCard = (envelope: ChatEnvelope, onReuseQuestion?: () => void) =>
  render(
    <TemplateDispatch envelope={envelope}>
      <AnswerActions
        envelope={envelope}
        busy={false}
        onFollowUp={onReuseQuestion ? undefined : vi.fn()}
        onReuseQuestion={onReuseQuestion}
      />
    </TemplateDispatch>,
  )

function textWithout(root: Node, excludeSelector: string): string {
  let out = ''
  for (const child of root.childNodes) {
    if (child.nodeType === Node.TEXT_NODE) out += child.textContent ?? ''
    else if (child instanceof Element && !child.matches(excludeSelector)) {
      out += textWithout(child, excludeSelector)
    }
  }
  return out
}
const visibleText = (el: Element) => textWithout(el, '.sr-only')
const accessibleText = (el: Element) => textWithout(el, '[aria-hidden="true"]')

describe('metric_average UI, accessibility, provenance, and structured copy', () => {
  afterEach(() => vi.restoreAllMocks())

  interface ValidCardCase {
    label: string
    data: MetricAverageData
    provenance: 'deterministic_local' | 'cached' | 'semantic_cached'
    sourceLabel: string
    visiblePrimary: string
    visibleDetail: string
    expectedCopy: string
    compactTokens: string[]
    spokenTokens: string[]
    narrative?: string
  }

  const VALID_CASES: ValidCardCase[] = [
    {
      label: 'full-week steps from exact 60154 / 7 mean',
      data: stepsAvg({ observed_days: 7, total_steps: 60154, zero_days: 0, mean: 60154 / 7 }),
      provenance: 'deterministic_local',
      sourceLabel: 'Calculated locally',
      visiblePrimary: '8,593 steps per day with usable readings',
      visibleDetail: '60,154 steps in total. Based on 7 of 7 days.',
      expectedCopy: `Average daily steps · 1–7 Jun 2026\n8,593 steps per day with usable readings\n60,154 steps in total. Based on 7 of 7 days.\n${STEP_COUNTING_NOTE}`,
      compactTokens: [],
      spokenTokens: [],
    },
    {
      label: 'steps with gap, zero days, and ignored benign narrative',
      data: STEPS,
      provenance: 'deterministic_local',
      sourceLabel: 'Calculated locally',
      visiblePrimary: '6,000 steps per day with usable readings',
      visibleDetail:
        '30,000 steps in total. Based on 5 of 7 days, including 2 days with 0 steps. Days without usable step readings are excluded.',
      expectedCopy: `Average daily steps · 1–7 Jun 2026\n6,000 steps per day with usable readings\n30,000 steps in total. Based on 5 of 7 days, including 2 days with 0 steps. Days without usable step readings are excluded.\n${STEP_COUNTING_NOTE}`,
      compactTokens: [],
      spokenTokens: [],
      narrative: 'Ignored prose with <1 and <0.01 steps.',
    },
    {
      label: 'semantic_cached tiny steps with compact visible and spoken less-than',
      data: stepsAvg({ observed_days: 7, total_steps: 0.004, zero_days: 0 }),
      provenance: 'semantic_cached',
      sourceLabel: 'Matching answer from history',
      visiblePrimary: '<1 step per day with usable readings',
      visibleDetail: '<0.01 steps in total. Based on 7 of 7 days.',
      expectedCopy: `Average daily steps · 1–7 Jun 2026\nless than 1 step per day with usable readings\nless than 0.01 steps in total. Based on 7 of 7 days.\n${STEP_COUNTING_NOTE}`,
      compactTokens: ['<1 step', '<0.01 steps'],
      spokenTokens: ['less than 1 step', 'less than 0.01 steps'],
    },
    {
      label: 'cached cross-month HRV with missing days',
      data: HRV,
      provenance: 'cached',
      sourceLabel: 'Cached answer',
      visiblePrimary: '50 ms',
      visibleDetail: '4 readings on 2 of 30 days. Each reading counts equally.',
      expectedCopy:
        'Average HRV (SDNN) · 16 May – 14 Jun 2026\n50 ms\n4 readings on 2 of 30 days. Each reading counts equally.',
      compactTokens: [],
      spokenTokens: [],
    },
    {
      label: 'resting_hr half-up tie over full week',
      data: readingAvg({ ...WEEK, metric_id: 'resting_hr', measurement_count: 7, mean: 66.5 }),
      provenance: 'deterministic_local',
      sourceLabel: 'Calculated locally',
      visiblePrimary: '67 bpm',
      visibleDetail: '7 readings on 7 of 7 days. Each reading counts equally.',
      expectedCopy:
        'Average resting heart rate · 1–7 Jun 2026\n67 bpm\n7 readings on 7 of 7 days. Each reading counts equally.',
      compactTokens: [],
      spokenTokens: [],
    },
    {
      label: 'semantic_cached tiny single-reading HRV',
      data: readingAvg({ observed_days: 1, measurement_count: 1, mean: 0.499 }),
      provenance: 'semantic_cached',
      sourceLabel: 'Matching answer from history',
      visiblePrimary: '<1 ms',
      visibleDetail: '1 reading on 1 of 30 days. Each reading counts equally.',
      expectedCopy:
        'Average HRV (SDNN) · 16 May – 14 Jun 2026\nless than 1 ms\n1 reading on 1 of 30 days. Each reading counts equally.',
      compactTokens: ['<1 ms'],
      spokenTokens: ['less than 1 ms'],
    },
  ]

  it.each(VALID_CASES)(
    'renders accessible card and copies structured text: $label',
    async ({
      data,
      provenance,
      sourceLabel,
      visiblePrimary,
      visibleDetail,
      expectedCopy,
      compactTokens,
      spokenTokens,
      narrative = '',
    }) => {
      const user = userEvent.setup()
      const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue()
      const { container } = renderCard(makeEnv({ ...data }, { provenance }, narrative))
      const [header, copyPrimary, copyDetail] = expectedCopy.split('\n')
      const [heading, dateText] = header!.split(' · ')
      const card = container.firstElementChild!
      const h = screen.getByRole('heading', { name: heading! })
      const [dateEl, primaryEl, detailEl] = card.querySelectorAll('p')
      expect(h.compareDocumentPosition(dateEl!) & 4).toBeTruthy()
      expect(dateEl!.compareDocumentPosition(primaryEl!) & 4).toBeTruthy()
      expect(primaryEl!.compareDocumentPosition(detailEl!) & 4).toBeTruthy()
      expect(visibleText(dateEl!)).toBe(dateText)
      expect(visibleText(primaryEl!)).toBe(visiblePrimary)
      expect(accessibleText(primaryEl!)).toBe(copyPrimary)
      expect(visibleText(detailEl!)).toBe(visibleDetail)
      expect(accessibleText(detailEl!)).toBe(copyDetail)
      expect(card.querySelector('canvas')).toBeNull()
      const srNodes = Array.from(card.querySelectorAll('.sr-only'))
      const hiddenNodes = Array.from(card.querySelectorAll('[aria-hidden="true"]'))
      expect(srNodes.map((n) => n.textContent)).toEqual(spokenTokens)
      expect(hiddenNodes.map((n) => n.textContent)).toEqual(compactTokens)
      expect(screen.getByText(sourceLabel)).toBeVisible()
      if (narrative) expect(container.textContent).not.toContain(narrative)
      expect(screen.queryAllByText(STEP_COUNTING_NOTE)).toHaveLength(
        data.metric_id === 'steps' ? 1 : 0,
      )
      expect(
        screen.queryByRole('button', { name: /Ask about this answer|Edit question/ }),
      ).toBeNull()
      await user.click(screen.getByRole('button', { name: 'Copy summary' }))
      expect(write).toHaveBeenCalledExactlyOnceWith(expectedCopy)
      expect(expectedCopy).not.toContain('<')
      expect(expectedCopy.match(/less than /g) ?? []).toHaveLength(spokenTokens.length)
      expect(formatMetricAverageSummary(data)).toBe(expectedCopy)
    },
  )

  it('supports keyboard manual copy, selection, Close focus return, and revalidation', async () => {
    const user = userEvent.setup()
    const write = vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValueOnce(new Error('no'))
    const mutable: Patch = { ...HRV }
    const env = makeEnv(mutable, {}, 'Benign narrative must never copy.')
    renderCard(env)
    const btn = screen.getByRole('button', { name: 'Copy summary' })
    btn.focus()
    await user.keyboard('{Enter}')
    const box = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Summary to copy' })
    expect([box.readOnly, box.selectionStart, box.selectionEnd]).toEqual([
      true,
      0,
      box.value.length,
    ])
    expect(box).toHaveValue(formatMetricAverageSummary(HRV))
    await user.click(screen.getByRole('button', { name: 'Close' }))
    expect(btn).toHaveFocus()
    mutable['mean'] = Number.NaN
    await user.click(btn)
    mutable['mean'] = -0
    await user.click(btn)
    mutable['mean'] = HRV.mean
    env.metadata!.provenance = 'remote_planned'
    await user.click(btn)
    env.metadata!.provenance = 'deterministic_local'
    env.narrative = '<b>bad</b>'
    await user.click(btn)
    expect(write).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('textbox')).toBeNull()
  })
})

describe('metric_average strict guard, boundaries, and fallback safety', () => {
  const MIN = Number.MIN_VALUE
  const BIG = Number.MAX_SAFE_INTEGER + 1
  const ULP = 3.333333333333333
  const omit = (obj: object, key: string) =>
    Object.fromEntries(Object.entries(obj).filter(([k]) => k !== key))
  const bad = (l: string, d: unknown, m: Patch | null = {}, n = ''): Case => [l, makeEnv(d, m, n)]
  const BAD_PROVS = ['remote_planned', 'unknown', 'fallback'] as const
  const BAD_HTML = ['<b>6,000</b>', '</b>', '<svg/onload=1>', '<!--x-->', '<?xml?>']
  const BAD_TOKENS = [
    'metric_average',
    'get_metric_average',
    'observed_day_mean',
    'semantic_cached',
    'SELECT *',
  ]

  it('rejects machine tokens in central isSafeString and all invalid v1 envelopes', () => {
    expect(60154 / 7).toBe(8593.42857142857)
    expect(isSafeString('metric_average')).toBe(false)
    expect(isSafeString('get_metric_average')).toBe(false)
    expect(isSafeString('Ignored prose with <1 and <0.01 steps.')).toBe(true)

    const invalid: Case[] = [
      ...Object.keys(STEPS).map((k) => bad(`missing ${k}`, omit(STEPS, k))),
      bad('missing measurement_count', omit(HRV, 'measurement_count')),
      ...[Number.NaN, Infinity, -0.1, '50', true].map((m) => bad(`mean ${m}`, { ...HRV, mean: m })),
      bad('negative zero step mean', { ...STEPS, ...FEB_ZERO, mean: -0, total_steps: 0 }),
      bad('negative zero step total', { ...STEPS, ...FEB_ZERO, mean: 0, total_steps: -0 }),
      bad('negative zero zero_days', { ...STEPS, zero_days: -0 }),
      bad('negative zero observation mean', { ...HRV, mean: -0 }),
      ...[true, 1.5, 0, 31].map((o) => bad(`obs ${o}`, { ...HRV, observed_days: o })),
      ...[true, 1.5, 1, BIG].map((c) => bad(`cnt ${c}`, { ...HRV, measurement_count: c })),
      bad('extra title', { ...STEPS, title: 'Average daily steps' }),
      bad('extra undefined', { ...HRV, extra: undefined }),
      bad('steps cross key', { ...STEPS, measurement_count: null }),
      bad('hrv cross key', { ...HRV, total_steps: null }),
      bad('wrong metric_id', { ...HRV, metric_id: 'sleep' }),
      bad('wrong steps basis', { ...STEPS, value_basis: 'observation_mean' }),
      bad('wrong reading basis', { ...HRV, value_basis: 'observed_day_mean' }),
      bad('1-ULP mean', stepsAvg({ observed_days: 3, total_steps: 10, zero_days: 0, mean: ULP })),
      bad(
        '1-ULP high 60154/7 mean',
        stepsAvg({
          observed_days: 7,
          total_steps: 60154,
          zero_days: 0,
          mean: 60154 / 7 + 2 ** -39,
        }),
      ),
      bad(
        '1-ULP low 60154/7 mean',
        stepsAvg({
          observed_days: 7,
          total_steps: 60154,
          zero_days: 0,
          mean: 60154 / 7 - 2 ** -39,
        }),
      ),
      bad('all zero nonzero', { ...STEPS, zero_days: 5 }),
      bad('partial zero zero', { ...STEPS, total_steps: 0, mean: 0, zero_days: 4 }),
      bad('subnormal 0', { ...STEPS, total_steps: MIN, zero_days: 0, mean: 0 }),
      bad('subnormal eq', { ...STEPS, total_steps: MIN, zero_days: 0, mean: MIN }),
      bad('sentinel min', hrvSpan('0001-01-01', '0001-01-02')),
      bad('sentinel max', hrvSpan('9999-12-30', '9999-12-31')),
      bad('non-leap Feb 29', hrvSpan('2026-02-28', '2026-02-29')),
      bad('1-day span', { ...HRV_2D, end_date: '2026-06-01', requested_days: 1 }),
      bad('367-day span', { ...HRV_2D, ...LEAP, end_date: '2025-01-01', requested_days: 367 }),
      bad('missing metadata', STEPS, null),
      bad('bad api_version', STEPS, { api_version: 'v2' }),
      ...BAD_PROVS.map((p) => bad(`prov ${p}`, STEPS, { provenance: p })),
      ...[...BAD_HTML, ...BAD_TOKENS].map((n) => bad(`text ${n}`, STEPS, {}, n)),
    ]

    for (const [label, env] of invalid) {
      expect([label, isMetricAverageEnvelope(env) || isValidAnswerEnvelope(env)]).toEqual([
        label,
        false,
      ])
    }
  })

  it.each<Case>([
    bad('negative zero step total', { ...STEPS, ...FEB_ZERO, mean: 0, total_steps: -0 }),
    bad('negative zero observation mean', { ...HRV, mean: -0 }),
    bad('remote_planned origin', STEPS, { provenance: 'remote_planned' }),
    bad('missing metadata', STEPS, null),
    bad('machine token narrative', STEPS, {}, 'metric_average'),
    ['unknown template', { template_id: 'future_v2', data: { mean: 50 }, narrative: 'Hi.' }],
  ])('renders safe unavailable fallback without actions or leak (%s)', (_label, env) => {
    const { container } = renderCard(env)
    expect(screen.getByRole('heading', { name: 'Answer unavailable' })).toBeVisible()
    expect(container.textContent).not.toMatch(/6,000|50 ms|metric_average|observed_day_mean/)
    expect(screen.queryByRole('button', { name: /Copy summary|Ask about this answer/ })).toBeNull()
  })

  it('keeps no_matching_data guidance fallback distinct from Answer unavailable', () => {
    const env: ChatEnvelope = {
      template_id: 'fallback',
      data: {
        question: 'Average steps last week',
        table: null,
        text: 'No step records found for that range.',
        reason: 'no_matching_data',
      },
      narrative: 'No step records found for that range.',
      metadata: { ...BASE_META, provenance: 'fallback' },
    }
    expect(isValidAnswerEnvelope(env)).toBe(false)
    renderCard(env)
    expect(screen.queryByRole('heading', { name: 'Answer unavailable' })).toBeNull()
    expect(screen.getByText('Guidance')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Ask about this answer' })).toBeNull()
  })

  it('accepts boundary dates, +0, .5 tie, leap/cross-year, and semantic_cached', () => {
    const leap = stepsAvg({ ...LEAP, observed_days: 366, total_steps: 3660000000.5, zero_days: 0 })
    const xYear = readingAvg({
      start_date: '2025-12-28',
      end_date: '2026-01-03',
      requested_days: 7,
    })
    const exact: Array<[MetricAverageData, string]> = [
      [
        stepsAvg({ observed_days: 2, total_steps: 1, zero_days: 0 }),
        `Average daily steps · 1–7 Jun 2026\n1 step per day with usable readings\n1 step in total. Based on 2 of 7 days. Days without usable step readings are excluded.\n${STEP_COUNTING_NOTE}`,
      ],
      [
        stepsAvg({ observed_days: 3, total_steps: 12000, zero_days: 1 }),
        `Average daily steps · 1–7 Jun 2026\n4,000 steps per day with usable readings\n12,000 steps in total. Based on 3 of 7 days, including 1 day with 0 steps. Days without usable step readings are excluded.\n${STEP_COUNTING_NOTE}`,
      ],
      [
        stepsAvg(FEB_ZERO),
        `Average daily steps · 28–29 Feb 2024\n0 steps per day with usable readings\n0 steps in total. Based on 1 of 2 days, including 1 day with 0 steps. Days without usable step readings are excluded.\n${STEP_COUNTING_NOTE}`,
      ],
      [
        stepsAvg({ observed_days: 7, total_steps: 2, zero_days: 0 }),
        `Average daily steps · 1–7 Jun 2026\nless than 1 step per day with usable readings\n2 steps in total. Based on 7 of 7 days.\n${STEP_COUNTING_NOTE}`,
      ],
      [
        readingAvg({ mean: 0 }),
        'Average HRV (SDNN) · 16 May – 14 Jun 2026\n0 ms\n4 readings on 2 of 30 days. Each reading counts equally.',
      ],
    ]
    for (const [d, expected] of exact) {
      expect(isMetricAverageEnvelope(makeEnv(d, { provenance: 'semantic_cached' }))).toBe(true)
      expect(formatMetricAverageSummary(d)).toBe(expected)
    }
    const min = hrvSpan('0001-01-02', '0001-01-03')
    const max = hrvSpan('9999-12-29', '9999-12-30')
    expect([leap, xYear, min, max].every((d) => isMetricAverageEnvelope(makeEnv(d)))).toBe(true)
    expect(formatMetricAverageSummary(leap)).toContain('1 Jan – 31 Dec 2024\n10,000,000 steps')
    expect(formatMetricAverageSummary(xYear)).toContain('28 Dec 2025 to 3 Jan 2026')
  })
})

describe('metric_average decode, history, parent links, and read-only actions', () => {
  afterEach(() => vi.restoreAllMocks())

  const RIDES: NonNullable<Meta['followup_suggestions']> = ['Only rides']
  const RANK = { title: 'Runs', rows: [{ rank: 1, label: 'Jun 5', value: 8, unit: 'km' }] }
  const TURN = { status: 'success' as const, expanded: false, conversationId: 'cv_1' }
  const ROW = { conversation_id: 'cv_1', state: 'completed' }
  const rankedEnv = (turn_id: string, parent?: string): ChatEnvelope => ({
    template_id: 'ranked_list',
    data: RANK,
    narrative: 'Runs.',
    metadata: parent
      ? { ...BASE_META, turn_id, resolved_parent_turn_id: parent }
      : { ...BASE_META, turn_id, followup_suggestions: RIDES },
  })
  const rowOf = (id: string, payload: unknown) => ({
    ...ROW,
    id,
    question: id,
    response_json: JSON.stringify(payload),
  })
  const turnOf = (id: string, envelope: ChatEnvelope, trustedTurnId = id): ChatTurn => ({
    ...TURN,
    id,
    question: id,
    envelope,
    trustedTurnId,
  })
  const forgedMeta = (provenance: 'cached' | 'semantic_cached') => ({
    provenance,
    turn_id: 'tr_orig',
    resolved_parent_turn_id: 'tr_1',
    followup_suggestions: ['By day'],
  })
  const historyRows = () => [
    rowOf('tr_1', rankedEnv('tr_1')),
    rowOf('tr_2', makeEnv(STEPS, forgedMeta('cached'))),
    rowOf('tr_2s', makeEnv(HRV, forgedMeta('semantic_cached'))),
    rowOf('tr_3', makeEnv({ ...STEPS, mean: -1 }, { turn_id: 'tr_3' })),
    rowOf('tr_4', { template_id: 'future_v2', data: { ok: 1 }, narrative: 'Hi.' }),
    rowOf('tr_legacy', { template_id: 'ranked_list', data: RANK, narrative: 'Legacy.' }),
    rowOf('tr_5', rankedEnv('tr_5', 'tr_1')),
  ]

  it('strips follow-up metadata, restores stale cached/semantic IDs, and keeps neighbors', () => {
    const expectMeta = (provenance: 'cached' | 'semantic_cached', turn_id: string) => ({
      ...BASE_META,
      provenance,
      turn_id,
    })
    expect(decodeChatEnvelope(makeEnv(STEPS, forgedMeta('cached')))?.metadata).toEqual(
      expectMeta('cached', 'tr_orig'),
    )
    expect(decodeChatEnvelope(makeEnv(HRV, forgedMeta('semantic_cached')))?.metadata).toEqual(
      expectMeta('semantic_cached', 'tr_orig'),
    )

    const parsed = parseStoredTurns(historyRows(), 'cv_1', 'ds_active', 'tr_2s')
    expect(parsed.ok && parsed.parentTurn).toBeNull()
    if (!parsed.ok) return
    for (const [idx, prov, rowId] of [
      [1, 'cached', 'tr_2'],
      [2, 'semantic_cached', 'tr_2s'],
    ] as const) {
      const restored = parsed.turns[idx]
      if (restored?.status !== 'success') throw new Error(`expected restored ${prov}`)
      expect(restored.trustedTurnId).toBeUndefined()
      expect(restored.envelope.metadata).toEqual(expectMeta(prov, rowId))
      expect(isMetricAverageEnvelope(restored.envelope)).toBe(true)
    }
    const t0 = parsed.turns[0]
    expect(t0?.status === 'success' && t0.envelope.metadata?.followup_suggestions).toEqual(RIDES)
    const legacy = parsed.turns[5]
    expect(legacy?.status === 'success' && isValidAnswerEnvelope(legacy.envelope)).toBe(true)
    const other = rowOf('tr_2', makeEnv(STEPS, { dataset_version_id: 'ds_other' }))
    expect(parseStoredTurns([other], 'cv_1', 'ds_active')).toEqual({ ok: false, reason: 'dataset' })
  })

  it('excludes metric_average from parent links on both sides and keeps duplicate-ID guard', () => {
    const scope = { conversationId: 'cv_1', conversationDatasetId: 'ds_active' }
    const parsed = parseStoredTurns(historyRows(), 'cv_1', 'ds_active')
    if (!parsed.ok) throw new Error('expected valid history')
    const trustedAvg = turnOf(
      'tr_2b',
      makeEnv(STEPS, { provenance: 'semantic_cached', turn_id: 'tr_2b' }),
    )
    const tr6 = turnOf('tr_6', rankedEnv('tr_6', 'tr_2b'))
    const tr7 = turnOf(
      'tr_7',
      makeEnv(HRV, {
        provenance: 'semantic_cached',
        turn_id: 'tr_7',
        resolved_parent_turn_id: 'tr_1',
      }),
    )
    const links = resolveParentLinks([...parsed.turns, trustedAvg, tr6, tr7], scope)
    expect(links.get('tr_5')).toMatchObject({ parentTurnKey: 'tr_1', parentOrdinal: 1 })
    expect(links.has('tr_6') || links.has('tr_7')).toBe(false)
    const dup = turnOf('dup_avg', makeEnv(STEPS, { turn_id: 'tr_1' }), 'tr_1')
    expect(resolveParentLinks([parsed.turns[0]!, dup, parsed.turns[6]!], scope).size).toBe(0)
  })

  it('decodes, restores, speaks, and copies JSON DTOs across all 3 provenances', async () => {
    const user = userEvent.setup()
    const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue()
    const dtoCases = [
      {
        id: 'tr_dto_steps',
        raw: JSON.stringify({
          template_id: 'metric_average',
          data: {
            metric_id: 'steps',
            start_date: '2026-06-01',
            end_date: '2026-06-07',
            mean: 8593.42857142857,
            value_basis: 'observed_day_mean',
            observed_days: 7,
            requested_days: 7,
            total_steps: 60154,
            zero_days: 0,
          },
          narrative: 'Average daily steps · 1 Jun 2026 to 7 Jun 2026 · 8,593 steps.',
          metadata: {
            api_version: 'v1',
            provenance: 'deterministic_local',
            dataset_version_id: 'ds_active',
            turn_id: 'tr_dto_steps',
            followup_suggestions: [],
          },
        }),
        sourceLabel: 'Calculated locally',
        visiblePrimary: '8,593 steps per day with usable readings',
        spokenPrimary: '8,593 steps per day with usable readings',
        visibleDetail: '60,154 steps in total. Based on 7 of 7 days.',
        spokenDetail: '60,154 steps in total. Based on 7 of 7 days.',
        expectedCopy: `Average daily steps · 1–7 Jun 2026\n8,593 steps per day with usable readings\n60,154 steps in total. Based on 7 of 7 days.\n${STEP_COUNTING_NOTE}`,
      },
      {
        id: 'tr_dto_rhr',
        raw: JSON.stringify({
          template_id: 'metric_average',
          data: {
            metric_id: 'resting_hr',
            start_date: '2026-06-01',
            end_date: '2026-06-07',
            mean: 66.5,
            value_basis: 'observation_mean',
            observed_days: 7,
            requested_days: 7,
            measurement_count: 7,
          },
          narrative: 'Average resting heart rate · 1 Jun 2026 to 7 Jun 2026 · 67 bpm.',
          metadata: {
            api_version: 'v1',
            provenance: 'cached',
            dataset_version_id: 'ds_active',
            turn_id: 'tr_dto_rhr',
          },
        }),
        sourceLabel: 'Cached answer',
        visiblePrimary: '67 bpm',
        spokenPrimary: '67 bpm',
        visibleDetail: '7 readings on 7 of 7 days. Each reading counts equally.',
        spokenDetail: '7 readings on 7 of 7 days. Each reading counts equally.',
        expectedCopy:
          'Average resting heart rate · 1–7 Jun 2026\n67 bpm\n7 readings on 7 of 7 days. Each reading counts equally.',
      },
      {
        id: 'tr_dto_hrv',
        raw: JSON.stringify({
          template_id: 'metric_average',
          data: {
            metric_id: 'hrv',
            start_date: '2026-05-16',
            end_date: '2026-06-14',
            mean: 0.499,
            value_basis: 'observation_mean',
            observed_days: 1,
            requested_days: 30,
            measurement_count: 1,
          },
          narrative: 'Average HRV (SDNN) · 16 May 2026 to 14 Jun 2026 · <1 ms.',
          metadata: {
            api_version: 'v1',
            provenance: 'semantic_cached',
            dataset_version_id: 'ds_active',
            turn_id: 'tr_dto_hrv',
          },
        }),
        sourceLabel: 'Matching answer from history',
        visiblePrimary: '<1 ms',
        spokenPrimary: 'less than 1 ms',
        visibleDetail: '1 reading on 1 of 30 days. Each reading counts equally.',
        spokenDetail: '1 reading on 1 of 30 days. Each reading counts equally.',
        expectedCopy:
          'Average HRV (SDNN) · 16 May – 14 Jun 2026\nless than 1 ms\n1 reading on 1 of 30 days. Each reading counts equally.',
      },
    ] as const

    const storedRows = dtoCases.map((c) => ({
      ...ROW,
      id: c.id,
      question: c.id,
      response_json: c.raw,
    }))
    const parsed = parseStoredTurns(storedRows, 'cv_1', 'ds_active')
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return

    for (const [idx, item] of dtoCases.entries()) {
      const decoded = decodeChatEnvelope(JSON.parse(item.raw))
      expect(decoded).not.toBeNull()
      const restored = parsed.turns[idx]
      if (!decoded || restored?.status !== 'success') throw new Error(`expected ${item.id}`)
      for (const envelope of [decoded, restored.envelope]) {
        expect(isMetricAverageEnvelope(envelope)).toBe(true)
        write.mockClear()
        const { container, unmount } = renderCard(envelope)
        const card = container.firstElementChild!
        const [, primaryEl, detailEl] = card.querySelectorAll('p')
        expect(visibleText(primaryEl!)).toBe(item.visiblePrimary)
        expect(accessibleText(primaryEl!)).toBe(item.spokenPrimary)
        expect(visibleText(detailEl!)).toBe(item.visibleDetail)
        expect(accessibleText(detailEl!)).toBe(item.spokenDetail)
        expect(screen.getByText(item.sourceLabel)).toBeVisible()
        expect(screen.queryByRole('button', { name: 'Ask about this answer' })).toBeNull()
        await user.click(screen.getByRole('button', { name: 'Copy summary' }))
        expect(write).toHaveBeenCalledExactlyOnceWith(item.expectedCopy)
        unmount()
      }
    }
  })

  it('preserves Copy summary and Edit question in new chat on read-only cards', async () => {
    const user = userEvent.setup()
    const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue()
    const onReuse = vi.fn()
    renderCard(
      makeEnv(STEPS, {
        provenance: 'semantic_cached',
        dataset_version_id: 'ds_prior',
        turn_id: 'tr_old',
      }),
      onReuse,
    )
    await user.click(screen.getByRole('button', { name: 'Copy summary' }))
    expect(write).toHaveBeenCalledExactlyOnceWith(formatMetricAverageSummary(STEPS))
    await user.click(screen.getByRole('button', { name: 'Edit question in new chat' }))
    expect(onReuse).toHaveBeenCalledOnce()
    expect(screen.queryByRole('button', { name: 'Ask about this answer' })).toBeNull()
  })
})
