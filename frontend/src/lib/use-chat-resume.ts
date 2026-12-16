import { type RefObject, useCallback, useEffect, useRef, useState } from 'react'
import { checkedFetch } from '@/api/checked-fetch'
import type { Conversation } from '@/api/conversations'
import { fetchDatasetStatus } from '@/api/dashboard'
import { decodeChatEnvelope, recoveryChatEnvelope } from '@/api/decode-chat-envelope'
import { isRecord, isValidAnswerEnvelope } from '@/components/template-guards'
import { TURN_ID_PATTERN, type ChatEnvelope } from '@/types/templates'

export interface ChatMemory {
  draft: string
  heldDraft?: string | null
  /** The held draft came from a guarded question: Restore re-pins it to the import Chat shows. */
  heldDraftGuarded?: boolean
  /** The held question was dispatched and may have been saved, so it is not called unsent. */
  heldDraftMaybeSent?: boolean
  /** The open transcript's failed or interrupted question, without a chat to reopen. */
  openQuestion?: {
    text: string
    guarded: boolean
    expectedDatasetId?: string
    maybeSent?: boolean
  } | null
  conversationId?: string | null
  parentTurnId?: string | null
  datasetVersionId?: string | null
  /** The import a Dashboard-prepared draft was written for; kept through edits until cleared. */
  draftDatasetId?: string | null
  /** The local draft was dispatched and may have been saved, so it is not called unsent. */
  draftMaybeSent?: boolean
  /** Focus the prepared draft on the next Chat mount only. */
  focusDraft?: boolean
}

/** The local draft and its guard or dispatch metadata, carried over a memory reset. */
export function draftPart({ draft, draftDatasetId, draftMaybeSent }: ChatMemory) {
  return {
    draft,
    ...(draftDatasetId ? { draftDatasetId } : {}),
    ...(draftMaybeSent ? { draftMaybeSent } : {}),
  }
}

/** The held draft and what Restore must know about it, carried over a memory reset. */
export function heldPart({ heldDraft, heldDraftGuarded, heldDraftMaybeSent }: ChatMemory) {
  return heldDraft
    ? {
        heldDraft,
        ...(heldDraftGuarded ? { heldDraftGuarded } : {}),
        ...(heldDraftMaybeSent ? { heldDraftMaybeSent } : {}),
      }
    : {}
}

/** Retryable turn metadata: an optional import guard and earlier-dispatch uncertainty. */
type TurnMeta = { expectedDatasetId?: string; maybeSent?: boolean }

export type ChatTurn =
  | ({ id: string; status: 'loading'; question: string; replyTo: string | null } & TurnMeta)
  | { id: string; status: 'pending'; question: string }
  | {
      id: string
      status: 'success'
      question: string
      envelope: ChatEnvelope
      expanded: boolean
      conversationId?: string
      trustedTurnId?: string
    }
  | ({
      id: string
      status: 'error'
      question: string
      message: string
      replyTo: string | null
    } & TurnMeta)

type ParentTurn = { id: string; question: string }
type FailReason = 'dataset' | 'unavailable'

const nonEmpty = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null)
export const readField = (v: unknown, key: string) => (isRecord(v) ? nonEmpty(v[key]) : null)

const noticeFor = (reason: FailReason | 'parent', draft?: string) => {
  if (reason === 'parent') {
    return `The answer you were following up on is unavailable.${draft?.trim() ? ' Your draft was kept.' : ''}`
  }
  const base =
    reason === 'dataset' ? 'This chat uses a different import.' : 'Couldn’t reopen this chat.'
  return draft?.trim() ? `${base} Your draft was kept as a new question.` : base
}

const decodeStored = (raw: unknown) => {
  try {
    return typeof raw === 'string' ? decodeChatEnvelope(JSON.parse(raw)) : null
  } catch {
    return null
  }
}

/** Validate and map backend turn rows once for both manual selection and restoration. */
export function parseStoredTurns(
  stored: unknown,
  conversationId: string,
  activeDatasetId?: string,
  parentTurnId?: string | null,
) {
  const fail = (reason: FailReason) => ({ ok: false as const, reason })
  if (!Array.isArray(stored)) return fail('unavailable')
  const wanted = parentTurnId && TURN_ID_PATTERN.test(parentTurnId) ? parentTurnId : null
  const turns: ChatTurn[] = []
  const seen = new Set<string>()
  let parentTurn: ParentTurn | null = null

  for (const [i, raw] of stored.entries()) {
    if (!isRecord(raw)) return fail('unavailable')
    const id = nonEmpty(raw['id'])
    const question = raw['question']
    const state = raw['state']
    if (!id || seen.has(id) || typeof question !== 'string' || typeof state !== 'string')
      return fail('unavailable')
    if ('conversation_id' in raw && raw['conversation_id'] !== conversationId)
      return fail('unavailable')
    seen.add(id)
    if (state === 'completed') {
      const env = decodeStored(raw['response_json'])
      const datasetId = readField(env?.metadata, 'dataset_version_id')
      if (activeDatasetId && datasetId && datasetId !== activeDatasetId) return fail('dataset')
      if (
        wanted === id &&
        activeDatasetId &&
        datasetId === activeDatasetId &&
        nonEmpty(question) &&
        isValidAnswerEnvelope(env) &&
        env.template_id !== 'metric_average'
      ) {
        parentTurn = { id, question }
      }
      const exactRowId =
        typeof raw['id'] === 'string' && raw['id'] === id && TURN_ID_PATTERN.test(id) ? id : null
      const trustedTurnId =
        exactRowId !== null && env?.metadata?.turn_id === exactRowId ? exactRowId : undefined
      // The transcript row owns follow-up identity even for cached responses,
      // while parent attribution requires the saved row ID to match response metadata.
      if (env?.metadata) {
        if (env.metadata.turn_id !== id) delete env.metadata.followup_suggestions
        if (!trustedTurnId) delete env.metadata.resolved_parent_turn_id
        env.metadata.turn_id = id
      }
      turns.push({
        id,
        status: 'success',
        question,
        envelope: env ?? recoveryChatEnvelope(question),
        expanded: i === stored.length - 1,
        conversationId,
        ...(trustedTurnId ? { trustedTurnId } : {}),
      })
    } else if (state === 'pending') {
      turns.push({ id, status: 'pending', question })
    } else if (state === 'failed' || state === 'cancelled') {
      const message =
        typeof raw['error_message'] === 'string'
          ? raw['error_message']
          : `This request ${state === 'cancelled' ? 'was cancelled.' : 'could not be completed.'}`
      turns.push({ id, status: 'error', question, replyTo: null, message, maybeSent: true })
    } else return fail('unavailable')
  }
  return { ok: true as const, turns, parentTurn }
}

/** Verify and restore a remembered same-dataset chat once the fresh unfiltered list arrives. */
export function useChatResume(
  memory: RefObject<ChatMemory>,
  onRestore: (
    id: string,
    turns: ChatTurn[],
    parentTurn: ParentTurn | null,
    datasetVersionId: string,
  ) => void,
) {
  // Only the selection present when this Chat view opened can trigger a restore.
  const candidateRef = useRef(memory.current.conversationId ? memory.current : null)
  const abortRef = useRef<AbortController | null>(null)
  const [isResuming, setIsResuming] = useState(() => candidateRef.current !== null)
  const [notice, setNotice] = useState<string | null>(null)

  useEffect(() => () => abortRef.current?.abort(), [])

  const finish = useCallback(
    (
      nextNotice: string | null,
      next?: { conversationId: string; parentTurnId: string | null; datasetVersionId: string },
    ) => {
      candidateRef.current = null
      abortRef.current = null
      setIsResuming(false)
      setNotice(nextNotice)
      memory.current = { ...draftPart(memory.current), ...heldPart(memory.current), ...next }
    },
    [memory],
  )

  const clearNotice = useCallback(() => setNotice(null), [])
  const cancel = useCallback(() => {
    if (!candidateRef.current) return
    abortRef.current?.abort()
    finish(null)
  }, [finish])

  const onListResult = useCallback(
    async (items: Conversation[] | null) => {
      const candidate = candidateRef.current
      const id = candidate?.conversationId
      if (!id || abortRef.current) return
      const controller = new AbortController()
      abortRef.current = controller
      const fail = (reason: FailReason) => {
        if (!controller.signal.aborted) finish(noticeFor(reason, memory.current.draft))
      }

      const row: unknown = items?.find((item) => item.id === id)
      if (!isRecord(row) || row['archived']) return fail('unavailable')
      const conversationDatasetId = readField(row, 'dataset_version_id')
      if (!conversationDatasetId || !candidate.datasetVersionId) return fail('unavailable')
      if (candidate.datasetVersionId !== conversationDatasetId) return fail('dataset')
      try {
        const status = await fetchDatasetStatus(controller.signal)
        if (controller.signal.aborted) return
        const activeDatasetId =
          status?.readiness === 'ready' ? readField(status.dataset, 'id') : null
        if (!activeDatasetId) return fail('unavailable')
        if (activeDatasetId !== conversationDatasetId) return fail('dataset')
        // The manual history client has no abort signal. This automatic read must end on leave.
        const response = await checkedFetch(`/api/conversations/${encodeURIComponent(id)}/turns`, {
          signal: controller.signal,
        })
        const stored: unknown = await response.json()
        if (controller.signal.aborted) return
        const parsed = parseStoredTurns(stored, id, activeDatasetId, candidate.parentTurnId)
        if (!parsed.ok) return fail(parsed.reason)
        if (!parsed.turns.length) return fail('unavailable')
        const parentTurnId = parsed.parentTurn?.id ?? null
        const parentNotice =
          candidate.parentTurnId && !parentTurnId ? noticeFor('parent', memory.current.draft) : null
        finish(parentNotice, {
          conversationId: id,
          parentTurnId,
          datasetVersionId: activeDatasetId,
        })
        onRestore(id, parsed.turns, parsed.parentTurn, activeDatasetId)
      } catch {
        fail('unavailable')
      }
    },
    [finish, memory, onRestore],
  )

  return { isResuming, notice, clearNotice, cancel, onListResult }
}
