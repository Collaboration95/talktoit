import { ChatApiError } from '@/api/chat'
import {
  activeDatasetFromSettings,
  activeDatasetFromStatus,
  deriveConversationScope,
  isNoActiveImportEnvelope,
  isStaleConversationError,
  needsLegacyStatusCheck,
  readOnlySubtitle,
  resolveHistoryDataset,
} from '@/lib/conversation-scope'
import type { Conversation } from '@/api/conversations'
import type { ChatSettings } from '@/api/settings'
import type { ChatTurn } from '@/lib/use-chat-resume'
import type { ChatEnvelope } from '@/types/templates'

const COV = { coverage_start: '2026-01-01', coverage_end: '2026-06-01' }
const META = { api_version: 'v1' as const, provenance: 'deterministic_local' as const }

const baseSettings = (dataset: ChatSettings['dataset']): ChatSettings => ({
  dataset,
  provider: { provider: 'local', mode: 'local_only' },
  quality: { metric_states: {} },
})

const makeConv = (patch: Partial<Conversation> = {}): Conversation => ({
  id: 'cv_1',
  title: 'Runs',
  created_at: '2026-06-01T00:00:00Z',
  updated_at: '2026-06-01T00:00:00Z',
  ...patch,
})

const hist = (datasetId: string | null | undefined, hasConflict = false) => ({
  kind: 'history' as const,
  datasetId,
  hasConflict,
})

const successTurn = (id: string, datasetVersionId?: string | null): ChatTurn => ({
  id,
  status: 'success',
  question: 'Show my last run',
  expanded: true,
  envelope: {
    template_id: 'workout_card',
    data: {},
    narrative: 'Last run.',
    metadata: {
      ...META,
      ...(datasetVersionId !== undefined ? { dataset_version_id: datasetVersionId } : {}),
    },
  },
})

const fallbackEnvelope = (
  metadata?: ChatEnvelope['metadata'],
  reason: 'no_matching_data' | 'unsupported' = 'no_matching_data',
): ChatEnvelope => ({
  template_id: 'fallback',
  data: {
    question: 'last run',
    table: null,
    text: 'Import your Apple Health export in Settings.',
    reason,
  },
  narrative: 'Import your Apple Health export in Settings.',
  ...(metadata ? { metadata } : {}),
})

describe('conversation-scope', () => {
  it('classifies active dataset identity from ChatSettings without inferring from dates', () => {
    expect(activeDatasetFromSettings(null, false)).toEqual({ kind: 'loading' })
    expect(activeDatasetFromSettings(null, true)).toEqual({ kind: 'unverified' })
    expect(activeDatasetFromSettings(baseSettings(null), false)).toEqual({ kind: 'none' })
    expect(
      activeDatasetFromSettings(baseSettings({ id: 'ds_active', ...COV, counts: {} }), false),
    ).toEqual({ kind: 'active', id: 'ds_active' })
    expect(activeDatasetFromSettings(baseSettings({ ...COV, counts: {} }), false)).toEqual({
      kind: 'legacy_unidentified',
    })
  })

  it('classifies bounded /api/status fallback results safely', () => {
    expect(activeDatasetFromStatus(null)).toEqual({ kind: 'unverified' })
    expect(activeDatasetFromStatus({ readiness: 'no_active_import', dataset: null })).toEqual({
      kind: 'none',
    })
    expect(
      activeDatasetFromStatus({
        readiness: 'ready',
        dataset: { id: 'ds_status', coverage_start: null, coverage_end: null },
      }),
    ).toEqual({ kind: 'active', id: 'ds_status' })
    expect(activeDatasetFromStatus({ readiness: 'ready', dataset: COV })).toEqual({
      kind: 'unverified',
    })
  })

  it('resolves history dataset identity from conversation metadata and turns', () => {
    expect(
      resolveHistoryDataset(makeConv({ dataset_version_id: 'ds_a' }), [successTurn('t1', 'ds_a')]),
    ).toEqual(hist('ds_a'))
    expect(
      resolveHistoryDataset(makeConv({ dataset_version_id: 'ds_a' }), [successTurn('t1', 'ds_b')]),
    ).toEqual(hist('ds_a', true))
    expect(
      resolveHistoryDataset(makeConv({ dataset_version_id: null }), [successTurn('t1', 'ds_a')]),
    ).toEqual(hist(null))
    expect(resolveHistoryDataset(makeConv(), [successTurn('t1', 'ds_a')])).toEqual(hist('ds_a'))
    expect(
      resolveHistoryDataset(makeConv(), [successTurn('t1', 'ds_a'), successTurn('t2', 'ds_b')]),
    ).toEqual(hist(null, true))
    expect(resolveHistoryDataset(makeConv(), [])).toEqual(hist(undefined))
  })

  it('limits legacy /api/status fallback strictly to legacy settings with identified history', () => {
    const identified = hist('ds_a')
    expect(needsLegacyStatusCheck({ kind: 'legacy_unidentified' }, identified)).toBe(true)
    expect(needsLegacyStatusCheck({ kind: 'active', id: 'ds_a' }, identified)).toBe(false)
    expect(needsLegacyStatusCheck({ kind: 'none' }, identified)).toBe(false)
    expect(needsLegacyStatusCheck({ kind: 'legacy_unidentified' }, { kind: 'fresh' })).toBe(false)
    expect(needsLegacyStatusCheck({ kind: 'legacy_unidentified' }, hist(null))).toBe(false)
    expect(needsLegacyStatusCheck({ kind: 'legacy_unidentified' }, hist(undefined))).toBe(false)
  })

  it('derives read-only and editable scopes accurately across all combinations', () => {
    const activeA = { kind: 'active' as const, id: 'ds_a' }
    const histA = hist('ds_a')

    expect(deriveConversationScope({ kind: 'none' }, { kind: 'fresh' })).toBe('editable')
    expect(deriveConversationScope({ kind: 'loading' }, { kind: 'fresh' })).toBe('editable')
    expect(deriveConversationScope(activeA, { kind: 'live', datasetId: 'ds_a' })).toBe('editable')
    expect(deriveConversationScope(activeA, histA)).toBe('editable')
    expect(deriveConversationScope(activeA, hist('ds_b'))).toBe('earlier_import')
    expect(deriveConversationScope(activeA, hist('ds_a', true))).toBe('earlier_import')
    expect(deriveConversationScope(activeA, hist(null))).toBe('unverified')
    expect(deriveConversationScope(activeA, hist(undefined))).toBe('unverified')
    expect(deriveConversationScope({ kind: 'none' }, histA)).toBe('no_active_import')
    expect(deriveConversationScope({ kind: 'loading' }, histA)).toBe('checking')
    expect(deriveConversationScope({ kind: 'legacy_unidentified' }, histA)).toBe('checking')
    expect(deriveConversationScope({ kind: 'legacy_unidentified' }, hist(null))).toBe('unverified')
    expect(deriveConversationScope({ kind: 'unverified' }, histA)).toBe('unverified')
  })

  it('formats distinct read-only subtitles without coverage dates or IDs', () => {
    expect(readOnlySubtitle('earlier_import')).toBe('Earlier import · Read-only')
    expect(readOnlySubtitle('no_active_import')).toBe('No active import · Read-only')
    expect(readOnlySubtitle('unavailable')).toBe('Conversation unavailable · Read-only')
    expect(readOnlySubtitle('checking')).toBe('Checking import · Read-only')
    expect(readOnlySubtitle('unverified')).toBe('Unverified import · Read-only')
  })

  it('distinguishes 409 data_unavailable from plain busy 409 and 503 data_unavailable', () => {
    expect(isStaleConversationError(new ChatApiError(409, 'Stale', 'data_unavailable'))).toBe(true)
    expect(isStaleConversationError(new ChatApiError(409, 'Database busy'))).toBe(false)
    expect(isStaleConversationError(new ChatApiError(409, 'Conflict', 'conflict'))).toBe(false)
    expect(isStaleConversationError(new ChatApiError(503, 'Unavailable', 'data_unavailable'))).toBe(
      false,
    )
    expect(isStaleConversationError(new Error('network'))).toBe(false)
  })

  it('matches mid-submit no-active-import fallback only when both IDs are explicitly null', () => {
    expect(
      isNoActiveImportEnvelope(
        fallbackEnvelope({ ...META, dataset_version_id: null, turn_id: null }),
      ),
    ).toBe(true)
    expect(isNoActiveImportEnvelope(fallbackEnvelope(META))).toBe(false)
    expect(isNoActiveImportEnvelope(fallbackEnvelope({ ...META, dataset_version_id: null }))).toBe(
      false,
    )
    expect(isNoActiveImportEnvelope(fallbackEnvelope({ ...META, turn_id: null }))).toBe(false)
    expect(
      isNoActiveImportEnvelope(
        fallbackEnvelope({ ...META, dataset_version_id: 'ds_a', turn_id: 'tr_1' }),
      ),
    ).toBe(false)
    expect(isNoActiveImportEnvelope(fallbackEnvelope(undefined))).toBe(false)
    expect(
      isNoActiveImportEnvelope(
        fallbackEnvelope({ ...META, dataset_version_id: null, turn_id: null }, 'unsupported'),
      ),
    ).toBe(false)
  })

  it('uses neutral unavailable copy after 409 until mismatch or no-data is independently verified', () => {
    const histA = hist('ds_a')
    const liveA = { kind: 'live' as const, datasetId: 'ds_a' }
    expect(deriveConversationScope({ kind: 'loading' }, histA, 'unavailable')).toBe('unavailable')
    expect(deriveConversationScope({ kind: 'active', id: 'ds_a' }, histA, 'unavailable')).toBe(
      'unavailable',
    )
    expect(deriveConversationScope({ kind: 'active', id: 'ds_b' }, histA, 'unavailable')).toBe(
      'earlier_import',
    )
    expect(deriveConversationScope({ kind: 'active', id: 'ds_b' }, liveA, 'unavailable')).toBe(
      'earlier_import',
    )
    expect(deriveConversationScope({ kind: 'active', id: 'ds_a' }, liveA, 'unavailable')).toBe(
      'unavailable',
    )
    expect(deriveConversationScope({ kind: 'none' }, histA, 'unavailable')).toBe('no_active_import')
    expect(deriveConversationScope({ kind: 'loading' }, histA, 'no_active_import')).toBe(
      'no_active_import',
    )
  })
})
