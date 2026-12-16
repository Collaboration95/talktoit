import { readChatApiError } from '@/api/chat'
import { checkedFetch } from '@/api/checked-fetch'

export interface Conversation {
  id: string
  title: string
  dataset_version_id?: string | null
  archived?: 0 | 1 | boolean
  created_at: string
  updated_at: string
}

export interface StoredTurn {
  id: string
  question: string
  state: 'completed' | 'failed' | 'cancelled'
  response_json: string | null
  error_message: string | null
}

const CREATE_FAILED = 'Could not start this chat. Please try again.'
const CONVERSATION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/
const UNSAFE_CONVERSATION_IDS = new Set(['__proto__', 'constructor', 'prototype'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function readCreatedConversationId(response: Response): Promise<string> {
  const payload: unknown = await response.json().catch(() => null)
  if (!isRecord(payload) || !Object.hasOwn(payload, 'id')) {
    throw new Error(CREATE_FAILED)
  }
  const id = payload['id']
  if (
    typeof id !== 'string' ||
    !CONVERSATION_ID_PATTERN.test(id) ||
    UNSAFE_CONVERSATION_IDS.has(id)
  ) {
    throw new Error(CREATE_FAILED)
  }
  return id
}

/**
 * Create a conversation. With `expectedDatasetVersionId`, the server creates it only while
 * that import is active; a changed import rejects with a 409 `data_unavailable` ChatApiError.
 */
export async function createConversation(
  title = 'New conversation',
  expectedDatasetVersionId?: string,
): Promise<string> {
  const init = (body: object): RequestInit => ({
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  let response: Response
  if (expectedDatasetVersionId === undefined) {
    response = await checkedFetch('/api/conversations', init({ title }))
  } else {
    response = await fetch(
      '/api/conversations',
      init({ title, expected_dataset_version_id: expectedDatasetVersionId }),
    ).catch(() => {
      throw new Error(CREATE_FAILED)
    })
    if (!response.ok) throw await readChatApiError(response, CREATE_FAILED)
  }
  return readCreatedConversationId(response)
}

/** Search one local history list, defaulting to recent conversations. */
export async function listConversations(search = '', archived = false): Promise<Conversation[]> {
  const params: string[] = []
  if (archived) params.push('archived=true')
  const trimmed = search.trim()
  if (trimmed) params.push(`search=${encodeURIComponent(trimmed)}`)
  const query = params.length ? `?${params.join('&')}` : ''
  const response = await checkedFetch(
    `/api/conversations${query}`,
    undefined,
    'Could not load conversations',
  )
  return response.json() as Promise<Conversation[]>
}

export async function getConversationTurns(id: string): Promise<StoredTurn[]> {
  const response = await checkedFetch(`/api/conversations/${encodeURIComponent(id)}/turns`)
  return response.json() as Promise<StoredTurn[]>
}

export async function renameConversation(id: string, title: string): Promise<void> {
  await checkedFetch(`/api/conversations/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title }),
  })
}

export async function deleteConversation(id: string): Promise<void> {
  await checkedFetch(`/api/conversations/${encodeURIComponent(id)}`, { method: 'DELETE' })
}

export async function archiveConversation(id: string): Promise<void> {
  await checkedFetch(`/api/conversations/${encodeURIComponent(id)}/archive`, {
    method: 'POST',
  })
}

/** Return a conversation to Recent without fetching its transcript. */
export async function restoreConversation(id: string): Promise<void> {
  await checkedFetch(`/api/conversations/${encodeURIComponent(id)}/restore`, {
    method: 'POST',
  })
}
