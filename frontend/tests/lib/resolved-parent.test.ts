import { compactQuestionLabel, resolveParentLinks } from '@/lib/resolved-parent'
import type { ChatTurn } from '@/lib/use-chat-resume'
import type { ChatEnvelope } from '@/types/templates'

function stepsEnvelope(overrides: Partial<ChatEnvelope> = {}): ChatEnvelope {
  return {
    template_id: 'trend_chart',
    data: {
      title: 'Daily steps',
      metric_label: 'Steps',
      metric_unit: 'steps',
      granularity: 'day',
      series: [{ bucket: '2026-06-06', value: 8200 }],
    },
    narrative: 'Steps were recorded.',
    metadata: {
      api_version: 'v1',
      provenance: 'deterministic_local',
      dataset_version_id: 'ds_1',
      turn_id: 'tr_1',
    },
    ...overrides,
  }
}

function successTurn(
  id: string,
  question: string,
  meta: Partial<NonNullable<ChatEnvelope['metadata']>> = {},
  extras: {
    conversationId?: string
    trustedTurnId?: string | undefined
    envelope?: Partial<ChatEnvelope>
  } = {},
): ChatTurn {
  const turnId = meta.turn_id !== undefined ? meta.turn_id : id
  const base = stepsEnvelope(extras.envelope)
  const envelope: ChatEnvelope = {
    ...base,
    ...(extras.envelope && 'metadata' in extras.envelope
      ? { metadata: extras.envelope.metadata }
      : {
          metadata: {
            ...base.metadata!,
            turn_id: turnId,
            ...meta,
          },
        }),
  }
  const trusted =
    'trustedTurnId' in extras
      ? extras.trustedTurnId
      : typeof turnId === 'string'
        ? turnId
        : undefined
  return {
    id,
    status: 'success',
    question,
    envelope,
    expanded: true,
    conversationId: 'conversationId' in extras ? extras.conversationId : 'cv_1',
    ...(trusted !== undefined ? { trustedTurnId: trusted } : {}),
  }
}

describe('resolveParentLinks', () => {
  it('resolves the four-question live flow using trusted server turn_id, never client turn IDs', () => {
    const turns: ChatTurn[] = [
      successTurn('local-turn-1', 'Show my last 2 workouts from 2026-06-05 to 2026-06-08', {
        turn_id: 'tr_1',
      }),
      successTurn('local-turn-2', 'Show daily steps from 2026-06-06 to 2026-06-08', {
        turn_id: 'tr_2',
        provenance: 'remote_planned',
      }),
      successTurn('local-turn-3', 'Only rides', {
        turn_id: 'tr_3',
        provenance: 'cached',
        resolved_parent_turn_id: 'tr_1',
      }),
      successTurn('local-turn-4', 'Compare to previous period', {
        turn_id: 'tr_4',
        provenance: 'semantic_cached',
        resolved_parent_turn_id: 'tr_2',
      }),
    ]

    const links = resolveParentLinks(turns, {
      conversationId: 'cv_1',
      conversationDatasetId: 'ds_1',
    })

    expect([...links.entries()]).toEqual([
      [
        'local-turn-3',
        {
          parentTurnKey: 'local-turn-1',
          parentTurnId: 'tr_1',
          parentOrdinal: 1,
          label: 'Show my last 2 workouts from 2026-06-05 to 2026-06-08',
          duplicateQuestion: false,
        },
      ],
      [
        'local-turn-4',
        {
          parentTurnKey: 'local-turn-2',
          parentTurnId: 'tr_2',
          parentOrdinal: 2,
          label: 'Show daily steps from 2026-06-06 to 2026-06-08',
          duplicateQuestion: false,
        },
      ],
    ])
  })

  it('marks duplicate question labels and compacts whitespace in memory', () => {
    expect(compactQuestionLabel('  Steps\n\t daily  ')).toBe('Steps daily')
    const turns: ChatTurn[] = [
      successTurn('tr_1', 'Steps'),
      successTurn('tr_2', '  steps\n'),
      successTurn('tr_3', 'By week', { resolved_parent_turn_id: 'tr_2' }),
    ]
    const links = resolveParentLinks(turns, { conversationId: 'cv_1' })
    expect(links.get('tr_3')).toEqual({
      parentTurnKey: 'tr_2',
      parentTurnId: 'tr_2',
      parentOrdinal: 2,
      label: 'steps',
      duplicateQuestion: true,
    })
  })

  it('rejects self, future, unknown, and client-generated ID references', () => {
    const turns: ChatTurn[] = [
      successTurn('local-turn-1', 'Q1', {
        turn_id: 'tr_1',
        resolved_parent_turn_id: 'tr_2', // future reference
      }),
      successTurn('local-turn-2', 'Q2', {
        turn_id: 'tr_2',
        resolved_parent_turn_id: 'tr_2', // self reference
      }),
      successTurn('local-turn-3', 'Q3', {
        turn_id: 'tr_3',
        resolved_parent_turn_id: 'local-turn-1', // client-generated ID
      }),
      successTurn('local-turn-4', 'Q4', {
        turn_id: 'tr_4',
        resolved_parent_turn_id: 'tr_unknown', // unknown ID
      }),
      successTurn(
        'local-turn-5',
        'Q5',
        { turn_id: 'tr_5', resolved_parent_turn_id: 'tr_untrusted' },
        { trustedTurnId: undefined },
      ),
    ]
    const links = resolveParentLinks(turns, { conversationId: 'cv_1' })
    expect(links.size).toBe(0)
  })

  it('rejects duplicate parent or child turn IDs anywhere in the loaded transcript', () => {
    const duplicateEarlier = resolveParentLinks(
      [
        successTurn('local-1', 'Q1', { turn_id: 'tr_1' }),
        successTurn('local-2', 'Q1 copy', { turn_id: 'tr_1' }),
        successTurn('local-3', 'Only rides', { turn_id: 'tr_3', resolved_parent_turn_id: 'tr_1' }),
      ],
      { conversationId: 'cv_1' },
    )
    expect(duplicateEarlier.size).toBe(0)

    const duplicateLater = resolveParentLinks(
      [
        successTurn('local-1', 'Q1', { turn_id: 'tr_1' }),
        successTurn('local-2', 'Only rides', { turn_id: 'tr_2', resolved_parent_turn_id: 'tr_1' }),
        successTurn('local-3', 'Later duplicate', { turn_id: 'tr_1' }),
      ],
      { conversationId: 'cv_1' },
    )
    expect(duplicateLater.size).toBe(0)

    const duplicateWithFailed = resolveParentLinks(
      [
        { id: 'tr_1', status: 'error', question: 'Failed', message: 'Boom', replyTo: null },
        successTurn('local-2', 'Q1', { turn_id: 'tr_1' }),
        successTurn('local-3', 'Only rides', { turn_id: 'tr_3', resolved_parent_turn_id: 'tr_1' }),
      ],
      { conversationId: 'cv_1' },
    )
    expect(duplicateWithFailed.size).toBe(0)
  })

  it('rejects failed, pending, loading, fallback, invalid payload, and untrusted endpoints', () => {
    const turns: ChatTurn[] = [
      { id: 'tr_err', status: 'error', question: 'Failed Q', message: 'Error', replyTo: null },
      { id: 'tr_pend', status: 'pending', question: 'Pending Q' },
      { id: 'tr_load', status: 'loading', question: 'Loading Q', replyTo: null },
      successTurn(
        'tr_fb',
        'Fallback Q',
        { turn_id: 'tr_fb' },
        {
          envelope: {
            template_id: 'fallback',
            data: { question: 'Fallback Q', table: null, text: 'Try again.' },
          },
        },
      ),
      successTurn(
        'tr_bad_data',
        'Bad data Q',
        { turn_id: 'tr_bad_data' },
        { envelope: { data: { broken: true } } },
      ),
      successTurn(
        'tr_untrusted_parent',
        'Row mismatch Q',
        { turn_id: 'tr_untrusted_parent' },
        { trustedTurnId: undefined },
      ),
      successTurn('tr_blank_q', '   ', { turn_id: 'tr_blank_q' }),
      successTurn('tr_ok_parent', 'Valid parent', { turn_id: 'tr_ok_parent' }),
      // Children pointing to each bad parent:
      successTurn('tr_c1', 'Child 1', { turn_id: 'tr_c1', resolved_parent_turn_id: 'tr_err' }),
      successTurn('tr_c2', 'Child 2', { turn_id: 'tr_c2', resolved_parent_turn_id: 'tr_pend' }),
      successTurn('tr_c3', 'Child 3', { turn_id: 'tr_c3', resolved_parent_turn_id: 'tr_load' }),
      successTurn('tr_c4', 'Child 4', { turn_id: 'tr_c4', resolved_parent_turn_id: 'tr_fb' }),
      successTurn('tr_c5', 'Child 5', {
        turn_id: 'tr_c5',
        resolved_parent_turn_id: 'tr_bad_data',
      }),
      successTurn('tr_c6', 'Child 6', {
        turn_id: 'tr_c6',
        resolved_parent_turn_id: 'tr_untrusted_parent',
      }),
      successTurn('tr_c7', 'Child 7', {
        turn_id: 'tr_c7',
        resolved_parent_turn_id: 'tr_blank_q',
      }),
      // Bad children pointing to valid parent:
      successTurn('tr_c8', 'Remote child', {
        turn_id: 'tr_c8',
        provenance: 'remote_planned',
        resolved_parent_turn_id: 'tr_ok_parent',
      }),
      successTurn(
        'tr_c9',
        'Fallback child',
        { turn_id: 'tr_c9', resolved_parent_turn_id: 'tr_ok_parent' },
        {
          envelope: {
            template_id: 'fallback',
            data: { question: 'Fallback child', table: null, text: 'No.' },
          },
        },
      ),
      successTurn(
        'tr_c10',
        'Bad data child',
        { turn_id: 'tr_c10', resolved_parent_turn_id: 'tr_ok_parent' },
        { envelope: { data: { broken: true } } },
      ),
      successTurn(
        'tr_c11',
        'Untrusted child',
        { turn_id: 'tr_c11', resolved_parent_turn_id: 'tr_ok_parent' },
        { trustedTurnId: undefined },
      ),
    ]

    const links = resolveParentLinks(turns, {
      conversationId: 'cv_1',
      conversationDatasetId: 'ds_1',
    })
    expect(links.size).toBe(0)
  })

  it('rejects cross-dataset, invalid-conversation-dataset, and cross-conversation links', () => {
    const crossDataset = resolveParentLinks(
      [
        successTurn('tr_1', 'Q1', { turn_id: 'tr_1', dataset_version_id: 'ds_1' }),
        successTurn('tr_2', 'Q2', {
          turn_id: 'tr_2',
          dataset_version_id: 'ds_2',
          resolved_parent_turn_id: 'tr_1',
        }),
      ],
      { conversationId: 'cv_1' },
    )
    expect(crossDataset.size).toBe(0)

    const mismatchConvDataset = resolveParentLinks(
      [
        successTurn('tr_1', 'Q1', { turn_id: 'tr_1', dataset_version_id: 'ds_1' }),
        successTurn('tr_2', 'Q2', {
          turn_id: 'tr_2',
          dataset_version_id: 'ds_1',
          resolved_parent_turn_id: 'tr_1',
        }),
      ],
      { conversationId: 'cv_1', conversationDatasetId: 'ds_other' },
    )
    expect(mismatchConvDataset.size).toBe(0)

    const nullConvDataset = resolveParentLinks(
      [
        successTurn('tr_1', 'Q1', { turn_id: 'tr_1', dataset_version_id: 'ds_1' }),
        successTurn('tr_2', 'Q2', {
          turn_id: 'tr_2',
          dataset_version_id: 'ds_1',
          resolved_parent_turn_id: 'tr_1',
        }),
      ],
      { conversationId: 'cv_1', conversationDatasetId: null },
    )
    expect(nullConvDataset.size).toBe(0)

    const crossConversation = resolveParentLinks(
      [
        successTurn('tr_1', 'Q1', { turn_id: 'tr_1' }, { conversationId: 'cv_other' }),
        successTurn(
          'tr_2',
          'Q2',
          { turn_id: 'tr_2', resolved_parent_turn_id: 'tr_1' },
          { conversationId: 'cv_1' },
        ),
      ],
      { conversationId: 'cv_1' },
    )
    expect(crossConversation.size).toBe(0)

    const missingConversation = resolveParentLinks(
      [
        successTurn('tr_1', 'Q1', { turn_id: 'tr_1' }),
        successTurn('tr_2', 'Q2', { turn_id: 'tr_2', resolved_parent_turn_id: 'tr_1' }),
      ],
      { conversationId: undefined },
    )
    expect(missingConversation.size).toBe(0)
  })

  it('skips payload validation when no links exist and validates chained turns at most once', () => {
    const countReads = (turn: ChatTurn) => {
      let reads = 0
      if (turn.status !== 'success') throw new Error('expected success turn')
      const data = turn.envelope.data
      Object.defineProperty(turn.envelope, 'data', {
        configurable: true,
        enumerable: true,
        get() {
          reads += 1
          return data
        },
      })
      return () => reads
    }

    const plainTurns = [successTurn('tr_1', 'Q1'), successTurn('tr_2', 'Q2')]
    const plainReads = plainTurns.map(countReads)
    expect(resolveParentLinks(plainTurns, { conversationId: 'cv_1' }).size).toBe(0)
    expect(plainReads.map((fn) => fn())).toEqual([0, 0])

    const chainedTurns = [
      successTurn('tr_1', 'Q1'),
      successTurn('tr_2', 'Q2', { resolved_parent_turn_id: 'tr_1' }),
      successTurn('tr_3', 'Q3', { resolved_parent_turn_id: 'tr_2' }),
      successTurn('tr_4', 'Unrelated Q4'),
    ]
    const chainedReads = chainedTurns.map(countReads)
    const links = resolveParentLinks(chainedTurns, { conversationId: 'cv_1' })
    expect(links.get('tr_2')?.parentTurnKey).toBe('tr_1')
    expect(links.get('tr_3')?.parentTurnKey).toBe('tr_2')
    // tr_1..tr_3 validated once each even though tr_2 is both child and parent; unrelated tr_4 skipped.
    expect(chainedReads.map((fn) => fn())).toEqual([1, 1, 1, 0])
  })

  it('indexes normalized questions once per resolution and still flags later mixed-case duplicates', () => {
    const countQuestionReads = (turn: ChatTurn) => {
      let reads = 0
      const question = turn.question
      Object.defineProperty(turn, 'question', {
        configurable: true,
        enumerable: true,
        get() {
          reads += 1
          return question
        },
      })
      return () => reads
    }

    const plainTurns = Array.from({ length: 20 }, (_, index) =>
      successTurn(`tr_${index + 1}`, `Distinct plain question ${index + 1}`),
    )
    const plainReads = plainTurns.map(countQuestionReads)
    expect(resolveParentLinks(plainTurns, { conversationId: 'cv_1' }).size).toBe(0)
    expect(plainReads.reduce((sum, fn) => sum + fn(), 0)).toBe(0)

    const linkedTurns = Array.from({ length: 20 }, (_, index) =>
      successTurn(
        `tr_${index + 1}`,
        `Distinct linked question ${index + 1}`,
        index === 0 ? {} : { resolved_parent_turn_id: `tr_${index}` },
      ),
    )
    const linkedReads = linkedTurns.map(countQuestionReads)
    const links = resolveParentLinks(linkedTurns, { conversationId: 'cv_1' })
    expect(links.size).toBe(19)
    expect([...links.values()].every((link) => !link.duplicateQuestion)).toBe(true)
    const totalReads = linkedReads.reduce((sum, fn) => sum + fn(), 0)
    expect(totalReads).toBe(58)
    expect(linkedReads.every((fn) => fn() <= 3)).toBe(true)

    const laterDuplicateLinks = resolveParentLinks(
      [
        successTurn('tr_1', 'Daily   Steps'),
        successTurn('tr_2', 'Only weekdays', { resolved_parent_turn_id: 'tr_1' }),
        successTurn('tr_3', '  daily\n\tsteps  '),
        successTurn('tr_4', 'By month', { resolved_parent_turn_id: 'tr_2' }),
      ],
      { conversationId: 'cv_1' },
    )
    expect(laterDuplicateLinks.get('tr_2')).toEqual({
      parentTurnKey: 'tr_1',
      parentTurnId: 'tr_1',
      parentOrdinal: 1,
      label: 'Daily Steps',
      duplicateQuestion: true,
    })
    expect(laterDuplicateLinks.get('tr_4')).toEqual({
      parentTurnKey: 'tr_2',
      parentTurnId: 'tr_2',
      parentOrdinal: 2,
      label: 'Only weekdays',
      duplicateQuestion: false,
    })
  })
})
