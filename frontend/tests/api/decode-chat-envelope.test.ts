import { decodeChatEnvelope, recoveryChatEnvelope } from '@/api/decode-chat-envelope'

describe('decodeChatEnvelope', () => {
  it('accepts an unknown template so the template dispatcher can safely fall back', () => {
    expect(
      decodeChatEnvelope({
        template_id: 'future_template',
        data: { value: 1 },
        narrative: 'Test.',
      }),
    ).toEqual({ template_id: 'future_template', data: { value: 1 }, narrative: 'Test.' })
  })

  it('rejects malformed envelope and metadata contracts', () => {
    expect(decodeChatEnvelope({ template_id: 'fallback', data: {} })).toBeNull()
    expect(
      decodeChatEnvelope({
        template_id: 'fallback',
        data: {},
        narrative: 'Test.',
        metadata: { api_version: 'v1', provenance: 'not-a-real-source' },
      }),
    ).toBeNull()
  })

  it('creates a safe recovered answer with the original question', () => {
    expect(recoveryChatEnvelope('How many steps?')).toMatchObject({
      template_id: 'fallback',
      data: { question: 'How many steps?' },
    })
  })
})

it('preserves additive comparison coverage and legacy workout rows', () => {
  for (const metric of [
    {
      label: 'Sessions',
      unit: 'sessions',
      this_value: 2,
      last_value: 1,
      delta: 1,
      direction: 'up',
    },
    {
      label: 'Steps per observed day',
      unit: 'steps/day',
      this_value: 8000,
      last_value: null,
      delta: null,
      direction: 'flat',
      direction_tone: 'neutral',
      this_observed_days: 4,
      this_requested_days: 7,
      last_observed_days: 0,
      last_requested_days: 3,
      value_basis: 'observed_day_mean',
    },
  ]) {
    const envelope = {
      template_id: 'comparison',
      data: {
        title: 'Comparison',
        this_period_label: '1–7 Jun 2026',
        last_period_label: '25–27 May 2026',
        metrics: [metric],
      },
      narrative: 'Measured comparison.',
    }
    expect(decodeChatEnvelope(envelope)).toEqual(envelope)
  }
})

describe('decodeChatEnvelope followup_suggestions', () => {
  const env = (meta: Record<string, unknown> = {}, template_id = 'trend_chart') => ({
    template_id,
    data: {},
    narrative: 'Measured daily steps.',
    metadata: {
      api_version: 'v1',
      provenance: 'deterministic_local',
      dataset_version_id: 'ds_1',
      turn_id: 'tr_1',
      ...meta,
    },
  })

  it.each<[string, string, string[]]>([
    ['period_summary', 'deterministic_local', ['Compare to previous period']],
    ['ranked_list', 'semantic_cached', ['Only rides', 'Only strength workouts', 'Only runs']],
    ['trend_chart', 'remote_planned', ['By month', 'By day']],
    ['trend_chart', 'cached', ['By week']],
  ])('keeps %s suggestions from %s in server order', (template, provenance, hints) => {
    const input = [...hints]
    const decoded = decodeChatEnvelope(env({ provenance, followup_suggestions: input }, template))
    input.push('By week')
    expect(decoded?.metadata?.followup_suggestions).toEqual(hints)
  })

  it('still rejects an invalid envelope when suggestions are present', () => {
    for (const meta of [{ api_version: 'v2' }, { provenance: 'bogus' }, { turn_id: 123 }]) {
      expect(decodeChatEnvelope(env({ ...meta, followup_suggestions: ['By week'] }))).toBeNull()
    }
  })

  it.each<unknown>([
    null,
    [],
    'By week',
    ['By day', 'By week', 'By month', 'Only runs'],
    ['By week', 'By week'],
    ['By week', 'By year'],
    ['By week', 123],
    ['toString'],
    [' By week'],
    ['by week'],
    Object.assign([], { 1: 'By week' }),
  ])('ignores invalid suggestions (case %#) and preserves the answer', (bad) => {
    const decoded = decodeChatEnvelope(env({ followup_suggestions: bad }))
    expect(decoded).toStrictEqual(env())
  })

  it.each<[Record<string, unknown>, string?]>([
    [{}, 'fallback'],
    [{}, 'future_template'],
    [{}, 'toString'],
    [{ provenance: 'unknown' }],
    [{ provenance: 'fallback' }],
    [{ turn_id: undefined }],
    [{ turn_id: 'cv_1' }],
    [{ turn_id: `tr_${'a'.repeat(126)}` }],
    [{ dataset_version_id: undefined }],
    [{ dataset_version_id: 'other_1' }],
    [{ dataset_version_id: 'ds_a/b' }],
  ])('omits suggestions for ineligible metadata %j or template %s', (meta, template) => {
    const input = env({ followup_suggestions: ['By week'], ...meta }, template)
    const decoded = decodeChatEnvelope(input)
    expect(decoded).toEqual(env(meta, template))
    expect(decoded?.metadata).not.toHaveProperty('followup_suggestions')
  })
})

describe('decodeChatEnvelope resolved_parent_turn_id', () => {
  const env = (meta: Record<string, unknown> = {}, template_id = 'comparison') => ({
    template_id,
    data: {},
    narrative: 'Measured comparison.',
    metadata: {
      api_version: 'v1',
      provenance: 'deterministic_local',
      dataset_version_id: 'ds_1',
      turn_id: 'tr_2',
      ...meta,
    },
  })

  it.each<[string, string]>([
    ['comparison', 'deterministic_local'],
    ['recent_workouts', 'cached'],
    ['trend_chart', 'semantic_cached'],
  ])('preserves valid resolved_parent_turn_id for %s from %s', (template, provenance) => {
    const decoded = decodeChatEnvelope(
      env({ provenance, resolved_parent_turn_id: 'tr_1' }, template),
    )
    expect(decoded?.metadata?.resolved_parent_turn_id).toBe('tr_1')
  })

  it('still rejects an invalid envelope when resolved_parent_turn_id is present', () => {
    for (const meta of [{ api_version: 'v2' }, { provenance: 'bogus' }, { turn_id: 123 }]) {
      expect(decodeChatEnvelope(env({ ...meta, resolved_parent_turn_id: 'tr_1' }))).toBeNull()
    }
  })

  it.each<unknown>([
    null,
    undefined,
    '',
    ' ',
    123,
    {},
    ['tr_1'],
    ' tr_1',
    'tr_1 ',
    'local-turn-1',
    'cv_1',
    'tr_a/b',
    `tr_${'a'.repeat(126)}`,
    'tr_2', // self-reference
  ])('ignores malformed or self-referencing resolved_parent_turn_id (case %#)', (bad) => {
    const decoded = decodeChatEnvelope(env({ resolved_parent_turn_id: bad }))
    expect(decoded).toStrictEqual(env())
    expect(decoded?.metadata).not.toHaveProperty('resolved_parent_turn_id')
  })

  it.each<[Record<string, unknown>, string?]>([
    [{}, 'fallback'],
    [{}, 'future_template'],
    [{}, 'toString'],
    [{ provenance: 'remote_planned' }],
    [{ provenance: 'unknown' }],
    [{ provenance: 'fallback' }],
    [{ turn_id: undefined }],
    [{ turn_id: null }],
    [{ turn_id: 'cv_2' }],
    [{ dataset_version_id: undefined }],
    [{ dataset_version_id: null }],
    [{ dataset_version_id: 'other_1' }],
  ])(
    'omits resolved_parent_turn_id for ineligible metadata %j or template %s',
    (meta, template) => {
      const input = env({ resolved_parent_turn_id: 'tr_1', ...meta }, template)
      const decoded = decodeChatEnvelope(input)
      expect(decoded).toEqual(env(meta, template))
      expect(decoded?.metadata).not.toHaveProperty('resolved_parent_turn_id')
    },
  )
})
