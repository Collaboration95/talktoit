import { isRecord, isSafeString, isValidAnswerEnvelope } from '@/components/template-guards'
import type { ChatTurn } from '@/lib/use-chat-resume'
import { DATASET_ID_PATTERN, TURN_ID_PATTERN, type ChatEnvelope } from '@/types/templates'

const PARENT_PROVENANCES: ReadonlySet<string> = new Set([
  'deterministic_local',
  'cached',
  'semantic_cached',
  'remote_planned',
])

const CHILD_PROVENANCES: ReadonlySet<string> = new Set([
  'deterministic_local',
  'cached',
  'semantic_cached',
])

export interface ParentLinkScope {
  conversationId: string | undefined
  /**
   * Dataset version ID supplied by the conversation record when known.
   * - `undefined`: conversation record did not declare a dataset (endpoints must still match each other)
   * - `null` or malformed string: conversation dataset is missing/invalid (all parent links rejected)
   * - valid `ds_*`: both endpoints must also match this dataset ID
   */
  conversationDatasetId?: string | null | undefined
}

export interface ResolvedParentLink {
  parentTurnKey: string
  parentTurnId: string
  parentOrdinal: number
  label: string
  duplicateQuestion: boolean
}

type SuccessTurn = Extract<ChatTurn, { status: 'success' }>

/** Collapse whitespace in an in-memory question for compact inline reference labels. */
export function compactQuestionLabel(question: string): string {
  return question.replace(/\s+/g, ' ').trim()
}

/** Return true when more than one loaded turn shares the same normalized question text. */
export function hasDuplicateQuestion(turns: readonly ChatTurn[], label: string): boolean {
  const normalized = label.toLowerCase()
  let matches = 0
  for (const turn of turns) {
    if (
      typeof turn.question === 'string' &&
      compactQuestionLabel(turn.question).toLowerCase() === normalized
    ) {
      matches += 1
      if (matches > 1) return true
    }
  }
  return false
}

function readValidDatasetId(
  envelope: ChatEnvelope,
  allowedProvenances: ReadonlySet<string>,
): string | null {
  if (!isRecord(envelope)) return null
  const meta = envelope.metadata
  if (!isRecord(meta) || meta.api_version !== 'v1') return null
  if (typeof meta.provenance !== 'string' || !allowedProvenances.has(meta.provenance)) return null
  if (typeof meta.turn_id !== 'string' || !TURN_ID_PATTERN.test(meta.turn_id)) return null
  if (
    typeof meta.dataset_version_id !== 'string' ||
    !DATASET_ID_PATTERN.test(meta.dataset_version_id)
  ) {
    return null
  }
  return meta.dataset_version_id
}

function collectTurnIdCounts(turns: readonly ChatTurn[]): Map<string, number> {
  const counts = new Map<string, number>()
  const addId = (claimed: Set<string>, id: unknown) => {
    if (typeof id === 'string' && TURN_ID_PATTERN.test(id)) claimed.add(id)
  }
  for (const turn of turns) {
    const claimed = new Set<string>()
    addId(claimed, turn.id)
    if (turn.status === 'success') {
      addId(claimed, turn.trustedTurnId)
      addId(claimed, isRecord(turn.envelope) ? turn.envelope.metadata?.turn_id : undefined)
    }
    for (const id of claimed) counts.set(id, (counts.get(id) ?? 0) + 1)
  }
  return counts
}

function collectQuestionCounts(turns: readonly ChatTurn[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const turn of turns) {
    const { question } = turn
    if (typeof question !== 'string') continue
    const normalized = compactQuestionLabel(question).toLowerCase()
    if (normalized) counts.set(normalized, (counts.get(normalized) ?? 0) + 1)
  }
  return counts
}

/**
 * Resolve server-attributed follow-up links strictly against earlier already-loaded
 * completed successful turns within the same dataset and conversation.
 */
export function resolveParentLinks(
  turns: readonly ChatTurn[],
  scope: ParentLinkScope,
): Map<string, ResolvedParentLink> {
  const links = new Map<string, ResolvedParentLink>()
  if (!scope.conversationId || scope.conversationId.trim() === '') return links
  if (
    scope.conversationDatasetId !== undefined &&
    (typeof scope.conversationDatasetId !== 'string' ||
      !DATASET_ID_PATTERN.test(scope.conversationDatasetId))
  ) {
    return links
  }

  const hasCandidateLink = turns.some(
    (turn) =>
      turn.status === 'success' &&
      isRecord(turn.envelope) &&
      turn.envelope.template_id !== 'metric_average' &&
      typeof turn.envelope.metadata?.resolved_parent_turn_id === 'string' &&
      TURN_ID_PATTERN.test(turn.envelope.metadata.resolved_parent_turn_id),
  )
  if (!hasCandidateLink) return links

  const turnIdCounts = collectTurnIdCounts(turns)
  const questionCounts = collectQuestionCounts(turns)
  const payloadValid = new Map<SuccessTurn, boolean>()
  const hasValidPayload = (turn: SuccessTurn) => {
    let valid = payloadValid.get(turn)
    if (valid === undefined) {
      valid = isValidAnswerEnvelope(turn.envelope)
      payloadValid.set(turn, valid)
    }
    return valid
  }

  const priorTurns = new Map<string, { turn: SuccessTurn; ordinal: number }>()

  for (const [index, turn] of turns.entries()) {
    if (turn.status !== 'success' || turn.conversationId !== scope.conversationId) continue
    if (!isRecord(turn.envelope) || turn.envelope.template_id === 'metric_average') continue

    const trustedId = turn.trustedTurnId
    if (
      typeof trustedId !== 'string' ||
      !TURN_ID_PATTERN.test(trustedId) ||
      turn.envelope.metadata?.turn_id !== trustedId ||
      turnIdCounts.get(trustedId) !== 1
    ) {
      continue
    }

    const resolvedParentId = turn.envelope.metadata.resolved_parent_turn_id
    if (
      typeof resolvedParentId === 'string' &&
      TURN_ID_PATTERN.test(resolvedParentId) &&
      resolvedParentId !== trustedId
    ) {
      const parent = priorTurns.get(resolvedParentId)
      const childDatasetId = parent ? readValidDatasetId(turn.envelope, CHILD_PROVENANCES) : null
      const parentDatasetId =
        parent && childDatasetId
          ? readValidDatasetId(parent.turn.envelope, PARENT_PROVENANCES)
          : null
      const label =
        parent && isSafeString(parent.turn.question)
          ? compactQuestionLabel(parent.turn.question)
          : ''

      if (
        parent &&
        childDatasetId &&
        parentDatasetId === childDatasetId &&
        (scope.conversationDatasetId === undefined ||
          childDatasetId === scope.conversationDatasetId) &&
        label &&
        hasValidPayload(turn) &&
        hasValidPayload(parent.turn)
      ) {
        links.set(turn.id, {
          parentTurnKey: parent.turn.id,
          parentTurnId: resolvedParentId,
          parentOrdinal: parent.ordinal,
          label,
          duplicateQuestion: (questionCounts.get(label.toLowerCase()) ?? 0) > 1,
        })
      }
    }

    priorTurns.set(trustedId, { turn, ordinal: index + 1 })
  }

  return links
}
