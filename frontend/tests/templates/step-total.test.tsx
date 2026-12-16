import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { decodeChatEnvelope } from '@/api/decode-chat-envelope'
import { AnswerActions } from '@/components/answer-actions'
import { TemplateDispatch } from '@/components/template-dispatch'
import { isValidAnswerEnvelope } from '@/components/template-guards'
import { formatStepTotalSummary } from '@/lib/answer-summary'
import { formatStepTotal } from '@/lib/format'
import { resolveParentLinks } from '@/lib/resolved-parent'
import { STEP_COUNTING_NOTE } from '@/lib/step-method'
import { parseStoredTurns } from '@/lib/use-chat-resume'
import type { ChatEnvelope, StepTotalData } from '@/types/templates'

type Patch = Record<string, unknown>
const Q_MAY = 'How many steps did I take in May 2026?'
const GAP_NOTE = 'Days without step data are not estimated.'
const MAY_NARRATIVE =
  '1 May 2026 to 31 May 2026 · 300,868 steps recorded on 29 of 31 days. Days without step data are not estimated.'
const WEEK_NARRATIVE = '1 Jun 2026 to 7 Jun 2026 · 60,154 steps recorded on all 7 days.'

const makeStepTotal = (
  startDate: string,
  endDate: string,
  totalSteps: number,
  observedDays: number,
  requestedDays: number,
): StepTotalData => ({
  title: 'Step total',
  start_date: startDate,
  end_date: endDate,
  total_steps: totalSteps,
  observed_days: observedDays,
  requested_days: requestedDays,
})

const MAY = makeStepTotal('2026-05-01', '2026-05-31', 300868, 29, 31)
const ROLLING = makeStepTotal('2026-06-04', '2026-06-10', 65221, 7, 7)
const WEEK = makeStepTotal('2026-06-01', '2026-06-07', 60154, 7, 7)
const ZERO = makeStepTotal('2024-02-28', '2024-02-29', 0, 1, 2)
const LEAP = makeStepTotal('2024-01-01', '2024-12-31', 3650000, 366, 366)
const LONG = makeStepTotal('2025-12-28', '2026-01-03', 12345678.955, 5, 7)
const TINY = makeStepTotal('2026-06-01', '2026-06-07', 0.004, 5, 7)
const HUNDREDTH = makeStepTotal('2026-06-01', '2026-06-07', 0.01, 7, 7)
type Meta = NonNullable<ChatEnvelope['metadata']>
const META: Meta = {
  api_version: 'v1',
  provenance: 'deterministic_local',
  dataset_version_id: 'ds_active',
  turn_id: 'tr_1',
  followup_suggestions: ['By day', 'By week'],
}

const makeEnvelope = (patch: object = {}, narrative = '', meta: Patch = {}): ChatEnvelope => ({
  template_id: 'step_total',
  data: { ...MAY, ...patch },
  narrative,
  metadata: { ...META, ...meta } as Meta,
})

const makeSpanEnvelope = (
  startDate: string,
  endDate: string,
  observedDays: number,
  requestedDays: number,
) =>
  makeEnvelope({
    start_date: startDate,
    end_date: endDate,
    observed_days: observedDays,
    requested_days: requestedDays,
  })

const MAY_WEEKLY_TREND_CHILD: ChatEnvelope = {
  template_id: 'trend_chart',
  data: {
    title: 'Steps by week',
    metric_label: 'Steps',
    metric_unit: 'count',
    granularity: 'week',
    start_date: '2026-05-01',
    end_date: '2026-05-31',
    series: [
      { bucket: '2026-W18', value: 28410 },
      { bucket: '2026-W19', value: 68120 },
      { bucket: '2026-W20', value: 71340 },
      { bucket: '2026-W21', value: 64988 },
      { bucket: '2026-W22', value: 68010 },
    ],
  },
  narrative: 'Weekly steps from 1 May 2026 to 31 May 2026.',
  metadata: {
    api_version: 'v1',
    provenance: 'deterministic_local',
    dataset_version_id: 'ds_active',
    turn_id: 'tr_2',
    resolved_parent_turn_id: 'tr_1',
    followup_suggestions: ['By day'],
  },
}

const renderCard = (
  envelope: ChatEnvelope,
  actions: { onFollowUp?: ((id: string) => void) | undefined; onReuseQuestion?: () => void } = {
    onFollowUp: vi.fn(),
  },
) =>
  render(
    <TemplateDispatch envelope={envelope}>
      <AnswerActions envelope={envelope} busy={false} {...actions} />
    </TemplateDispatch>,
  )

describe('step_total formatting policy', () => {
  it.each<[number, string]>([
    [0, '0 steps'],
    [-0, '0 steps'],
    [0.004, '<0.01 steps'],
    [0.00999, '<0.01 steps'],
    [0.01, '0.01 steps'],
    [0.995, '1 step'],
    [1, '1 step'],
    [1.004, '1 step'],
    [1.005, '1.01 steps'],
    [1.5, '1.5 steps'],
    [2.675, '2.68 steps'],
    [300868, '300,868 steps'],
    [12345678.955, '12,345,678.96 steps'],
  ])('formats %s as %s', (raw, expected) => expect(formatStepTotal(raw)).toBe(expected))
})

describe('step_total UI, dispatch, and structured copy', () => {
  afterEach(() => vi.restoreAllMocks())

  it.each<[StepTotalData, string, string, string, string, string]>([
    [
      MAY,
      MAY_NARRATIVE,
      '1–31 May 2026',
      '300,868 steps',
      '29 of 31 days recorded',
      `1–31 May 2026 · 300,868 steps\n29 of 31 days recorded. ${GAP_NOTE}\n${STEP_COUNTING_NOTE}`,
    ],
    [
      ROLLING,
      'Server narrative that must not render or copy.',
      '4–10 Jun 2026',
      '65,221 steps',
      '7 of 7 days recorded',
      `4–10 Jun 2026 · 65,221 steps\n7 of 7 days recorded\n${STEP_COUNTING_NOTE}`,
    ],
    [
      WEEK,
      WEEK_NARRATIVE,
      '1–7 Jun 2026',
      '60,154 steps',
      '7 of 7 days recorded',
      `1–7 Jun 2026 · 60,154 steps\n7 of 7 days recorded\n${STEP_COUNTING_NOTE}`,
    ],
    [
      ZERO,
      'Server narrative that must not render or copy.',
      '28–29 Feb 2024',
      '0 steps',
      '1 of 2 days recorded',
      `28–29 Feb 2024 · 0 steps\n1 of 2 days recorded. ${GAP_NOTE}\n${STEP_COUNTING_NOTE}`,
    ],
    [
      LEAP,
      'Server narrative that must not render or copy.',
      '1 Jan – 31 Dec 2024',
      '3,650,000 steps',
      '366 of 366 days recorded',
      `1 Jan – 31 Dec 2024 · 3,650,000 steps\n366 of 366 days recorded\n${STEP_COUNTING_NOTE}`,
    ],
    [
      LONG,
      'Server narrative that must not render or copy.',
      '28 Dec 2025 to 3 Jan 2026',
      '12,345,678.96 steps',
      '5 of 7 days recorded',
      `28 Dec 2025 to 3 Jan 2026 · 12,345,678.96 steps\n5 of 7 days recorded. ${GAP_NOTE}\n${STEP_COUNTING_NOTE}`,
    ],
  ])(
    'renders card without narrative repetition and copies structured summary (%#)',
    async (data, narrative, dateText, totalText, coverageText, expectedCopy) => {
      const user = userEvent.setup()
      const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue()
      const payload = { ...data }
      const { container } = renderCard({
        template_id: 'step_total',
        data: payload,
        narrative,
        metadata: META,
      })

      expect(screen.getByRole('term')).toHaveTextContent(`Step total ${dateText}`)
      expect(screen.getByRole('definition')).toHaveTextContent(totalText)
      const notes = screen.getAllByText(STEP_COUNTING_NOTE)
      expect(notes).toHaveLength(1)
      const elementsInOrder = [
        screen.getByText(dateText),
        screen.getByText(totalText),
        screen.getByText(coverageText),
        notes[0]!,
      ]
      for (const el of elementsInOrder) {
        expect(el).toBeVisible()
      }
      for (let i = 0; i < elementsInOrder.length - 1; i += 1) {
        expect(
          elementsInOrder[i]!.compareDocumentPosition(elementsInOrder[i + 1]!) & 4,
        ).toBeTruthy()
      }
      expect(container.textContent).not.toContain(narrative)
      expect(container.textContent).not.toContain(GAP_NOTE)
      expect(container.textContent).not.toContain(data.start_date)
      expect(container.querySelector('canvas')).toBeNull()

      await user.click(screen.getByRole('button', { name: 'Copy summary' }))
      expect(write).toHaveBeenCalledExactlyOnceWith(expectedCopy)
      expect(formatStepTotalSummary(data)).toBe(expectedCopy)
      expect(Object.is(payload.total_steps, data.total_steps)).toBe(true)
    },
  )

  it('renders tiny step_total with spoken readout, verbalizes copy, and resets for controls', async () => {
    const user = userEvent.setup()
    const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue()
    const expectedTinyCopy = `1–7 Jun 2026 · less than 0.01 steps\n5 of 7 days recorded. ${GAP_NOTE}\n${STEP_COUNTING_NOTE}`
    const { rerender } = renderCard({
      template_id: 'step_total',
      data: { ...TINY },
      narrative: 'Server narrative that must not render or copy.',
      metadata: META,
    })

    expect(screen.getByRole('term')).toHaveTextContent('Step total 1–7 Jun 2026')
    const dd = screen.getByRole('definition')
    expect(dd).not.toHaveAttribute('aria-label')
    const visual = within(dd).getByText('<0.01 steps')
    expect(visual).toHaveAttribute('aria-hidden', 'true')
    expect(visual).toBeVisible()
    expect(within(dd).getByText('less than 0.01 steps')).toHaveClass('sr-only')
    expect(dd.querySelectorAll('[aria-hidden="true"]')).toHaveLength(1)
    expect(dd.querySelectorAll('.sr-only')).toHaveLength(1)
    expect(screen.getAllByText('less than 0.01 steps')).toHaveLength(1)

    await user.click(screen.getByRole('button', { name: 'Copy summary' }))
    expect(write).toHaveBeenCalledExactlyOnceWith(expectedTinyCopy)
    expect(expectedTinyCopy).not.toContain('<')
    expect(formatStepTotalSummary(TINY)).toBe(expectedTinyCopy)

    for (const [control, expectedText, expectedCopy] of [
      [
        HUNDREDTH,
        '0.01 steps',
        `1–7 Jun 2026 · 0.01 steps\n7 of 7 days recorded\n${STEP_COUNTING_NOTE}`,
      ],
      [
        ZERO,
        '0 steps',
        `28–29 Feb 2024 · 0 steps\n1 of 2 days recorded. ${GAP_NOTE}\n${STEP_COUNTING_NOTE}`,
      ],
    ] as const) {
      write.mockClear()
      const controlEnvelope: ChatEnvelope = {
        template_id: 'step_total',
        data: { ...control },
        narrative: '',
        metadata: META,
      }
      rerender(
        <TemplateDispatch envelope={controlEnvelope}>
          <AnswerActions envelope={controlEnvelope} busy={false} onFollowUp={vi.fn()} />
        </TemplateDispatch>,
      )
      const controlDd = screen.getByRole('definition')
      expect(controlDd).toHaveTextContent(expectedText)
      expect(controlDd.querySelectorAll('[aria-hidden="true"]')).toHaveLength(0)
      expect(controlDd.querySelectorAll('.sr-only')).toHaveLength(0)
      await user.click(screen.getByRole('button', { name: 'Copy summary' }))
      expect(write).toHaveBeenCalledExactlyOnceWith(expectedCopy)
      expect(formatStepTotalSummary(control)).toBe(expectedCopy)
    }
  })

  it.each<[string, StepTotalData, string]>([
    [
      'partial coverage',
      MAY,
      `1–31 May 2026 · 300,868 steps\n29 of 31 days recorded. ${GAP_NOTE}\n${STEP_COUNTING_NOTE}`,
    ],
    [
      'full coverage',
      WEEK,
      `1–7 Jun 2026 · 60,154 steps\n7 of 7 days recorded\n${STEP_COUNTING_NOTE}`,
    ],
  ])(
    'supports manual copy fallback for %s on blank narrative and blocks copy after invalid mutation',
    async (_label, fixture, expectedCopy) => {
      const user = userEvent.setup()
      const write = vi
        .spyOn(navigator.clipboard, 'writeText')
        .mockRejectedValueOnce(new Error('nope'))
      const mutable: Patch = { ...fixture }
      renderCard({ template_id: 'step_total', data: mutable, narrative: '', metadata: META })

      await user.click(screen.getByRole('button', { name: 'Copy summary' }))
      expect(await screen.findByRole('textbox', { name: 'Summary to copy' })).toHaveValue(
        expectedCopy,
      )

      await user.click(screen.getByRole('button', { name: 'Close' }))
      mutable['total_steps'] = Number.NaN
      await user.click(screen.getByRole('button', { name: 'Copy summary' }))
      expect(write).toHaveBeenCalledTimes(1)
      expect(screen.queryByRole('textbox')).toBeNull()
    },
  )
})

describe('step_total strict guard and fail-closed degradation', () => {
  const INVALID: Array<[string, ChatEnvelope]> = [
    ...(Object.keys(MAY) as Array<keyof StepTotalData>).map((k): [string, ChatEnvelope] => {
      const data = { ...MAY } as Patch
      delete data[k]
      return [`missing ${k}`, { ...makeEnvelope(), data }]
    }),
    ['extra key', makeEnvelope({ extra: true })],
    ['extra undefined', makeEnvelope({ extra: undefined })],
    ['wrong title', makeEnvelope({ title: 'Step Total' })],
    ['NaN total', makeEnvelope({ total_steps: Number.NaN })],
    ['Infinity total', makeEnvelope({ total_steps: Infinity })],
    ['negative total', makeEnvelope({ total_steps: -0.01 })],
    ['string total', makeEnvelope({ total_steps: '300868' })],
    ['rollover start', makeSpanEnvelope('2026-02-29', '2026-03-02', 1, 2)],
    ['rollover end', makeSpanEnvelope('2026-04-29', '2026-04-31', 2, 3)],
    ['datetime string', makeEnvelope({ start_date: '2026-05-01T00:00:00+08:00' })],
    ['unpadded date', makeEnvelope({ start_date: '2026-5-01' })],
    ['reversed dates', makeEnvelope({ start_date: '2026-05-31', end_date: '2026-05-01' })],
    ['1-day span', makeSpanEnvelope('2026-05-01', '2026-05-01', 1, 1)],
    ['367-day span', makeSpanEnvelope('2024-01-01', '2025-01-01', 300, 367)],
    ['non-leap 366', makeSpanEnvelope('2025-01-01', '2025-12-31', 300, 366)],
    ['requested mismatch', makeEnvelope({ requested_days: 30 })],
    ['zero observed', makeEnvelope({ observed_days: 0 })],
    ['observed > requested', makeEnvelope({ observed_days: 32 })],
    ['fractional observed', makeEnvelope({ observed_days: 29.5 })],
    ['sentinel min', makeSpanEnvelope('0001-01-01', '0001-01-02', 1, 2)],
    ['sentinel max', makeSpanEnvelope('9999-12-30', '9999-12-31', 1, 2)],
    ['unsafe narrative', makeEnvelope({}, 'Rendered step_total via SQL')],
    [
      'fallback leaking step_total',
      {
        template_id: 'fallback',
        data: { question: Q_MAY, table: null, text: 'Bad step_total.' },
        narrative: '',
      },
    ],
  ]

  it.each(INVALID)('rejects %s without leaking data or actions', (_label, bad) => {
    expect(isValidAnswerEnvelope(bad)).toBe(false)
    const { container } = renderCard(bad)
    expect(screen.getByRole('heading', { name: 'Answer unavailable' })).toBeVisible()
    expect(container.textContent).not.toMatch(/300,868|step_total|days recorded|SELECT/)
    expect(screen.queryByRole('button', { name: 'Copy summary' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Ask about this answer' })).toBeNull()
  })
})

describe('step_total suggestions, history replay, and read-only actions', () => {
  it('preserves authoritative server hint subsets in order and strips disallowed hints', () => {
    for (const [data, hints] of [
      [MAY, ['By day', 'By week']],
      [WEEK, ['By day']],
      [LEAP, ['By day', 'By week', 'By month']],
      [MAY, ['By week', 'By day']],
    ] as const) {
      const decoded = decodeChatEnvelope(
        makeEnvelope(data, '', { followup_suggestions: [...hints] }),
      )
      expect(decoded?.metadata?.followup_suggestions).toEqual(hints)
    }
    for (const disallowed of [
      ['Compare to previous period'],
      ['By day', 'Compare to previous period'],
      ['Only runs'],
      ['Only rides'],
      ['Only strength workouts'],
    ]) {
      const decoded = decodeChatEnvelope(makeEnvelope({}, '', { followup_suggestions: disallowed }))
      expect(decoded?.template_id).toBe('step_total')
      expect(decoded?.metadata).not.toHaveProperty('followup_suggestions')
    }
  })

  it('replays history with parent links, strips stale hints, gates invalid parents, and preserves read-only actions', () => {
    const makeRow = (id: string, question: string, payload: ChatEnvelope) => ({
      id,
      conversation_id: 'cv_1',
      question,
      state: 'completed',
      response_json: JSON.stringify(payload),
    })
    const stale = makeEnvelope({}, MAY_NARRATIVE, {
      followup_suggestions: ['By day', 'Compare to previous period'],
    })
    const invalidChild = makeEnvelope({ observed_days: 0 }, '', {
      turn_id: 'tr_3',
      resolved_parent_turn_id: 'tr_1',
    })

    const parsed = parseStoredTurns(
      [
        makeRow('tr_1', Q_MAY, stale),
        makeRow('tr_2', 'By week', MAY_WEEKLY_TREND_CHILD),
        makeRow('tr_3', 'Bad', invalidChild),
      ],
      'cv_1',
      'ds_active',
      'tr_1',
    )
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.parentTurn).toEqual({ id: 'tr_1', question: Q_MAY })
    expect(
      parsed.turns[0]?.status === 'success' && parsed.turns[0].envelope.metadata,
    ).not.toHaveProperty('followup_suggestions')

    const links = resolveParentLinks(parsed.turns, {
      conversationId: 'cv_1',
      conversationDatasetId: 'ds_active',
    })
    expect(links.get('tr_2')).toMatchObject({ parentTurnKey: 'tr_1', label: Q_MAY })
    expect(links.has('tr_3')).toBe(false)

    const badParent = parseStoredTurns(
      [makeRow('tr_3', 'Bad', invalidChild)],
      'cv_1',
      'ds_active',
      'tr_3',
    )
    expect(badParent.ok && badParent.parentTurn).toBeNull()

    renderCard(
      makeEnvelope({}, MAY_NARRATIVE, { dataset_version_id: 'ds_prior', turn_id: 'tr_old' }),
      {
        onFollowUp: undefined,
        onReuseQuestion: vi.fn(),
      },
    )
    expect(screen.getByRole('button', { name: 'Copy summary' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Edit question in new chat' })).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Ask about this answer' })).toBeNull()
  })
})
