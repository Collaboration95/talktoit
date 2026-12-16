import type { ChatEnvelope } from '@/types/templates'
import { decodeChatEnvelope } from '@/api/decode-chat-envelope'

export interface ChatRequest {
  question: string
  request_id?: string
  conversation_id?: string
  parent_turn_id?: string
  cache_mode?: 'default' | 'fresh'
}

export class ChatApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly code?: string,
    public readonly requestId?: string,
  ) {
    super(message)
    this.name = 'ChatApiError'
  }
}

/** Read a failed response's error; only a problem-detail object can carry a code. */
export async function readChatApiError(response: Response, fallback: string) {
  const payload = (await response.json().catch(() => null)) as {
    detail?: { code?: string; message?: string; request_id?: string } | string
  } | null
  const detail = payload?.detail
  if (typeof detail === 'object' && detail !== null) {
    return new ChatApiError(
      response.status,
      detail.message ?? fallback,
      detail.code,
      detail.request_id,
    )
  }
  return new ChatApiError(response.status, typeof detail === 'string' ? detail : fallback)
}

export async function askQuestion(
  question: string,
  options: {
    conversationId?: string
    parentTurnId?: string
    cacheMode?: 'default' | 'fresh'
    signal?: AbortSignal
  } = {},
): Promise<ChatEnvelope> {
  const response = await fetch('/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      question,
      ...(options.conversationId ? { conversation_id: options.conversationId } : {}),
      ...(options.parentTurnId ? { parent_turn_id: options.parentTurnId } : {}),
      ...(options.cacheMode ? { cache_mode: options.cacheMode } : {}),
    } satisfies ChatRequest),
    ...(options.signal ? { signal: options.signal } : {}),
  })
  if (!response.ok) {
    throw await readChatApiError(response, `Chat request failed: ${response.status}`)
  }
  const payload = await response.json().catch(() => null)
  const envelope = decodeChatEnvelope(payload)
  if (!envelope) {
    throw new ChatApiError(
      response.status,
      'The server returned an answer in an unsupported format. Please try again.',
      'invalid_envelope',
    )
  }
  return envelope
}
