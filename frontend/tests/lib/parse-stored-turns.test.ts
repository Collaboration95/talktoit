import { parseStoredTurns } from '@/lib/use-chat-resume'

const row = (id: string, meta: Record<string, unknown> = {}) => ({
  id,
  conversation_id: 'cv_1',
  question: 'Longest runs',
  state: 'completed',
  response_json: JSON.stringify({
    template_id: 'ranked_list',
    data: { title: 'Runs', rows: [{ rank: 1, label: 'Jun 5', value: 8, unit: 'km' }] },
    narrative: 'Longest run was 8 km.',
    metadata: {
      api_version: 'v1',
      provenance: 'deterministic_local',
      dataset_version_id: 'ds_1',
      turn_id: 'tr_1',
      followup_suggestions: ['Only rides', 'Only strength workouts'],
      ...meta,
    },
  }),
})

it('retains stored suggestions only when the envelope already belongs to that turn', () => {
  const parsed = parseStoredTurns(
    [
      row('tr_1'),
      row('tr_2', { provenance: 'cached', turn_id: 'tr_stale' }),
      row('tr_3', { turn_id: null }),
      row('legacy_1', { turn_id: 'legacy_1' }),
    ],
    'cv_1',
    'ds_1',
    'tr_2',
  )
  expect(parsed.ok && parsed.parentTurn).toEqual({ id: 'tr_2', question: 'Longest runs' })
  if (!parsed.ok) return
  const meta = parsed.turns.map((t) => (t.status === 'success' ? t.envelope.metadata : null))
  expect(meta.map((m) => [m?.turn_id, m?.followup_suggestions])).toEqual([
    ['tr_1', ['Only rides', 'Only strength workouts']],
    ['tr_2', undefined],
    ['tr_3', undefined],
    ['legacy_1', undefined],
  ])
  expect(meta[1]).not.toHaveProperty('followup_suggestions')
})

it('keeps trustedTurnId and resolved_parent_turn_id only when saved row ID matches response turn_id', () => {
  const parsed = parseStoredTurns(
    [
      row('tr_1', { turn_id: 'tr_1' }),
      row('tr_2', { turn_id: 'tr_2', resolved_parent_turn_id: 'tr_1' }),
      row('tr_3', { provenance: 'cached', turn_id: 'tr_stale', resolved_parent_turn_id: 'tr_1' }),
      row('tr_4', { turn_id: null, resolved_parent_turn_id: 'tr_1' }),
      row(' tr_5 ', { turn_id: 'tr_5', resolved_parent_turn_id: 'tr_1' }),
      row('legacy_1', { turn_id: 'legacy_1', resolved_parent_turn_id: 'tr_1' }),
    ],
    'cv_1',
    'ds_1',
  )
  expect(parsed.ok).toBe(true)
  if (!parsed.ok) return
  const summary = parsed.turns.map((turn) =>
    turn.status === 'success'
      ? {
          id: turn.id,
          conversationId: turn.conversationId,
          trustedTurnId: turn.trustedTurnId,
          resolvedParent: turn.envelope.metadata?.resolved_parent_turn_id,
        }
      : null,
  )
  expect(summary).toEqual([
    { id: 'tr_1', conversationId: 'cv_1', trustedTurnId: 'tr_1', resolvedParent: undefined },
    { id: 'tr_2', conversationId: 'cv_1', trustedTurnId: 'tr_2', resolvedParent: 'tr_1' },
    { id: 'tr_3', conversationId: 'cv_1', trustedTurnId: undefined, resolvedParent: undefined },
    { id: 'tr_4', conversationId: 'cv_1', trustedTurnId: undefined, resolvedParent: undefined },
    { id: 'tr_5', conversationId: 'cv_1', trustedTurnId: undefined, resolvedParent: undefined },
    { id: 'legacy_1', conversationId: 'cv_1', trustedTurnId: undefined, resolvedParent: undefined },
  ])
})
