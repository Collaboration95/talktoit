import { ChatApiError } from '@/api/chat'
import type { Conversation } from '@/api/conversations'
import type { DatasetStatus } from '@/api/dashboard'
import type { ChatSettings } from '@/api/settings'
import { isRecord } from '@/components/template-guards'
import { readField, type ChatTurn } from '@/lib/use-chat-resume'
import type { ChatEnvelope } from '@/types/templates'

export type ActiveDatasetState =
  | { kind: 'loading' }
  | { kind: 'none' }
  | { kind: 'active'; id: string }
  | { kind: 'legacy_unidentified' }
  | { kind: 'unverified' }

export type ConversationDatasetRef =
  | { kind: 'fresh' }
  | { kind: 'live'; datasetId: string | null }
  | { kind: 'history'; datasetId: string | null | undefined; hasConflict: boolean }

export type ConversationScope =
  | 'editable'
  | 'earlier_import'
  | 'no_active_import'
  | 'unavailable'
  | 'checking'
  | 'unverified'

export type StaleSubmitOverride = 'unavailable' | 'no_active_import' | null

/** Derive active dataset identity from GET /api/settings?view=chat. Never infer from dates. */
export function activeDatasetFromSettings(
  settings: ChatSettings | null,
  error: boolean,
): ActiveDatasetState {
  if (settings === null) return error ? { kind: 'unverified' } : { kind: 'loading' }
  if (settings.dataset === null) return { kind: 'none' }
  const id = readField(settings.dataset, 'id')
  return id ? { kind: 'active', id } : { kind: 'legacy_unidentified' }
}

/** Derive active dataset identity from GET /api/status (bounded legacy fallback only). */
export function activeDatasetFromStatus(
  status: DatasetStatus | null | undefined,
): ActiveDatasetState {
  if (!status) return { kind: 'unverified' }
  if (status.readiness === 'no_active_import' || status.dataset === null) return { kind: 'none' }
  const id = readField(status.dataset, 'id')
  return id ? { kind: 'active', id } : { kind: 'unverified' }
}

/** Resolve a selected history conversation's dataset identity without trusting active memory. */
export function resolveHistoryDataset(
  conversation: Conversation,
  turns: readonly ChatTurn[],
): Extract<ConversationDatasetRef, { kind: 'history' }> {
  const hasExplicitKey =
    Object.hasOwn(conversation, 'dataset_version_id') &&
    conversation.dataset_version_id !== undefined
  const convId = readField(conversation, 'dataset_version_id')

  const turnIds = new Set<string>()
  for (const turn of turns) {
    if (turn.status !== 'success') continue
    const turnDatasetId = readField(turn.envelope.metadata, 'dataset_version_id')
    if (turnDatasetId) turnIds.add(turnDatasetId)
  }

  if (convId !== null) {
    const hasConflict = Array.from(turnIds).some((id) => id !== convId)
    return { kind: 'history', datasetId: convId, hasConflict }
  }

  if (hasExplicitKey) {
    return { kind: 'history', datasetId: null, hasConflict: false }
  }

  if (turnIds.size === 1) {
    const [singleId] = turnIds
    return { kind: 'history', datasetId: singleId, hasConflict: false }
  }

  if (turnIds.size > 1) {
    return { kind: 'history', datasetId: null, hasConflict: true }
  }

  return { kind: 'history', datasetId: undefined, hasConflict: false }
}

/** True only when legacy active settings omitted dataset.id and an identified conversation is open. */
export function needsLegacyStatusCheck(
  active: ActiveDatasetState,
  conversation: ConversationDatasetRef,
  staleOverride: StaleSubmitOverride = null,
): boolean {
  if (active.kind !== 'legacy_unidentified') return false
  if (conversation.kind === 'history') {
    return typeof conversation.datasetId === 'string' && !conversation.hasConflict
  }
  return (
    staleOverride !== null &&
    conversation.kind === 'live' &&
    typeof conversation.datasetId === 'string'
  )
}

/** Derive whether the open conversation is editable or read-only. */
export function deriveConversationScope(
  active: ActiveDatasetState,
  conversation: ConversationDatasetRef,
  staleOverride: StaleSubmitOverride = null,
): ConversationScope {
  if (conversation.kind === 'fresh') return 'editable'
  if (staleOverride !== null) {
    if (active.kind === 'none') return 'no_active_import'
    if (active.kind === 'active') {
      if (conversation.kind === 'history') {
        if (
          conversation.hasConflict ||
          (typeof conversation.datasetId === 'string' && conversation.datasetId !== active.id)
        ) {
          return 'earlier_import'
        }
      } else if (
        conversation.kind === 'live' &&
        conversation.datasetId !== null &&
        conversation.datasetId !== active.id
      ) {
        return 'earlier_import'
      }
      return 'unavailable'
    }
    return staleOverride
  }
  if (conversation.kind === 'live') return 'editable'
  if (active.kind === 'none') return 'no_active_import'
  if (active.kind === 'loading' || needsLegacyStatusCheck(active, conversation)) return 'checking'
  if (active.kind === 'unverified' || active.kind === 'legacy_unidentified') return 'unverified'
  if (conversation.hasConflict) return 'earlier_import'
  if (typeof conversation.datasetId !== 'string') return 'unverified'
  return conversation.datasetId === active.id ? 'editable' : 'earlier_import'
}

/** Match only 409 data_unavailable (never plain busy 409 or 503 data_unavailable). */
export function isStaleConversationError(error: unknown): boolean {
  return error instanceof ChatApiError && error.status === 409 && error.code === 'data_unavailable'
}

/**
 * Match only the backend's unstored no-active-dataset fallback: HTTP 200 fallback with
 * reason === 'no_matching_data' and BOTH metadata.dataset_version_id === null and
 * metadata.turn_id === null explicitly present.
 */
export function isNoActiveImportEnvelope(envelope: ChatEnvelope): boolean {
  if (envelope.template_id !== 'fallback') return false
  if (!isRecord(envelope.data) || envelope.data['reason'] !== 'no_matching_data') return false
  const meta = envelope.metadata
  if (!meta) return false
  return meta.dataset_version_id === null && meta.turn_id === null
}

export function readOnlySubtitle(scope: Exclude<ConversationScope, 'editable'>): string {
  switch (scope) {
    case 'earlier_import':
      return 'Earlier import · Read-only'
    case 'no_active_import':
      return 'No active import · Read-only'
    case 'unavailable':
      return 'Conversation unavailable · Read-only'
    case 'checking':
      return 'Checking import · Read-only'
    case 'unverified':
      return 'Unverified import · Read-only'
  }
}
