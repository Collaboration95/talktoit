import { formatDateRange, isValidDateOnly } from '@/lib/format'
import {
  type FocusEvent,
  type RefObject,
  useState,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
} from 'react'
import { askQuestion, ChatApiError } from '@/api/chat'
import {
  archiveConversation,
  createConversation,
  deleteConversation,
  getConversationTurns,
  type Conversation,
} from '@/api/conversations'
import { fetchDatasetStatus } from '@/api/dashboard'
import { ConversationHistory } from '@/components/conversation-history'
import { TemplateDispatch } from '@/components/template-dispatch'
import { parseFallbackData } from '@/components/template-guards'
import { AnswerActions } from '@/components/answer-actions'
import { ChatInput } from '@/components/chat-input'
import { ChatImportWelcome } from '@/components/chat-import-welcome'
import { SeedPrompts } from '@/components/seed-prompts'
import './chat-view.css'
import { useBackendHealth } from '@/lib/use-backend-health'
import { BackendDownBanner } from '@/components/backend-down-banner'
import { fetchChatSettings, type ChatSettings, type ProviderMode } from '@/api/settings'
import {
  activeDatasetFromSettings,
  activeDatasetFromStatus,
  deriveConversationScope,
  isNoActiveImportEnvelope,
  isStaleConversationError,
  needsLegacyStatusCheck,
  readOnlySubtitle,
  resolveHistoryDataset,
  type ActiveDatasetState,
  type ConversationDatasetRef,
  type ConversationScope,
  type StaleSubmitOverride,
} from '@/lib/conversation-scope'
import {
  draftPart,
  heldPart,
  parseStoredTurns,
  readField,
  useChatResume,
  type ChatMemory,
  type ChatTurn,
} from '@/lib/use-chat-resume'
import {
  compactQuestionLabel,
  hasDuplicateQuestion,
  resolveParentLinks,
} from '@/lib/resolved-parent'
import { OpenWorkoutPreview } from '@/lib/workout-navigation'
import { DATASET_ID_PATTERN, TURN_ID_PATTERN } from '@/types/templates'

const READ_ONLY_PRIMARY_ACTION =
  'inline-flex min-h-11 max-w-full items-center justify-center rounded-[10px] bg-[#0f5c52] px-3.5 py-1.5 text-left text-sm font-semibold leading-snug text-white whitespace-normal [overflow-wrap:anywhere] motion-safe:transition-colors hover:bg-[#0b4840] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0f5c52] focus-visible:ring-offset-2 disabled:opacity-50'
const READ_ONLY_SECONDARY_ACTION =
  'inline-flex min-h-11 max-w-full items-center justify-center rounded-[10px] border border-[#e5e4de] bg-white px-3 py-1.5 text-left text-sm font-medium leading-snug text-[#171917] whitespace-normal [overflow-wrap:anywhere] motion-safe:transition-colors hover:border-[#cfcec6] hover:bg-[#f6f6f4] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0f5c52] focus-visible:ring-offset-2 disabled:opacity-50'
const FRESH_SCOPE_LOSS_NOTICE =
  'The answer could not be completed because the active import or conversation is unavailable. Your question was kept.'

/** Return a safe, human-readable message for a failed local request. */
function messageOf(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

/** Return the active fixed mobile tab-bar height published by App, or 0 outside fixed mode. */
function readTabbarFootprint(): number {
  if (typeof window === 'undefined') return 0
  const root = document.documentElement
  const raw =
    root.style.getPropertyValue('--tti-tabbar-footprint') ||
    window.getComputedStyle(root).getPropertyValue('--tti-tabbar-footprint')
  const parsed = Number.parseFloat(raw)
  if (Number.isFinite(parsed) && parsed > 0) return parsed
  if (root.dataset['ttiNavFlow']) return 0
  const nav = document.querySelector<HTMLElement>('.tti-app-nav')
  if (
    nav &&
    !nav.querySelector('.tti-app-nav-toggle') &&
    window.getComputedStyle(nav).position === 'fixed'
  ) {
    const height = Math.ceil(nav.getBoundingClientRect().height)
    if (height > 0) return height
  }
  return 0
}

interface VisualViewportBounds {
  top: number
  bottom: number
  height: number
  width: number
}

/** Return the visible vertical band and width in layout-viewport coordinates. */
function readVisualViewportBounds(): VisualViewportBounds {
  const layoutWidth =
    Number.isFinite(window.innerWidth) && window.innerWidth > 0 ? window.innerWidth : 0
  const viewport = window.visualViewport
  const rawWidth = viewport?.width
  const width =
    typeof rawWidth === 'number' && Number.isFinite(rawWidth) && rawWidth > 0
      ? layoutWidth > 0
        ? Math.min(layoutWidth, rawWidth)
        : rawWidth
      : layoutWidth
  const layoutHeight =
    Number.isFinite(window.innerHeight) && window.innerHeight > 0 ? window.innerHeight : 0
  if (layoutHeight <= 0) return { top: 0, bottom: 0, height: 0, width }
  const rawHeight = viewport?.height
  const height =
    typeof rawHeight === 'number' && Number.isFinite(rawHeight)
      ? Math.max(0, Math.min(layoutHeight, rawHeight))
      : layoutHeight
  if (height <= 0) return { top: 0, bottom: 0, height: 0, width }
  const rawOffsetTop = viewport?.offsetTop
  const top =
    typeof rawOffsetTop === 'number' && Number.isFinite(rawOffsetTop)
      ? Math.min(Math.max(0, rawOffsetTop), Math.max(0, layoutHeight - height))
      : 0
  return { top, bottom: top + height, height, width }
}

interface VisibleBand {
  visibleTop: number
  visibleBottom: number
  bottomLimit: number
}

/** Return the visible vertical band excluding any fixed mobile bottom tab bar. */
function readVisibleBand(): VisibleBand | null {
  const viewport = readVisualViewportBounds()
  if (viewport.height <= 0) return null
  const tabbarInset = readTabbarFootprint()
  const visibleTop = viewport.top
  const visibleBottom = Math.max(visibleTop, viewport.bottom - tabbarInset)
  const clearance = tabbarInset > 0 ? 8 : 0
  const bottomLimit = Math.max(visibleTop, visibleBottom - clearance)
  return { visibleTop, visibleBottom, bottomLimit }
}

/** Reveal a conflict card inside the visible band, plus its adjacent box when both fit. */
function revealConflictRegion(
  card: HTMLElement,
  adjacentForm?: HTMLElement | null,
  adjacentInput?: HTMLElement | null,
) {
  const band = readVisibleBand()
  if (!band) return
  const cardRect = card.getBoundingClientRect()
  if (cardRect.height <= 0) return

  const { visibleTop, bottomLimit } = band
  const available = Math.max(0, bottomLimit - visibleTop)
  const formRect = adjacentForm?.getBoundingClientRect()
  const inputRect = adjacentInput?.getBoundingClientRect()
  const adjacentRect =
    formRect && formRect.height > 0
      ? formRect
      : inputRect && inputRect.height > 0
        ? inputRect
        : null

  let targetTop = cardRect.top
  let targetBottom = cardRect.bottom
  if (adjacentRect) {
    const combinedTop = Math.min(cardRect.top, adjacentRect.top)
    const combinedBottom = Math.max(cardRect.bottom, adjacentRect.bottom)
    if (combinedBottom - combinedTop <= available) {
      targetTop = combinedTop
      targetBottom = combinedBottom
    }
  }

  const targetHeight = targetBottom - targetTop
  if (targetHeight > available) {
    const delta = targetTop - visibleTop
    if (Math.abs(delta) > 0.5) window.scrollBy?.(0, delta)
    return
  }

  if (targetTop >= visibleTop && targetBottom <= bottomLimit) return

  if (targetTop < visibleTop) {
    const topLimit = visibleTop + 8 + targetHeight <= bottomLimit ? visibleTop + 8 : visibleTop
    const delta = targetTop - topLimit
    if (Math.abs(delta) > 0.5) window.scrollBy?.(0, delta)
    return
  }

  const overflow = targetBottom - bottomLimit
  if (overflow > 0.5) {
    const maxScroll = Math.max(0, targetTop - visibleTop)
    const delta = Math.min(overflow, maxScroll)
    if (delta > 0.5) window.scrollBy?.(0, delta)
  }
}

/** Scroll the window just enough to lift an element clear of the fixed mobile bottom tab bar. */
function scrollClearOfTabbar(primary: HTMLElement, fallback: HTMLElement = primary) {
  const tabbarInset = readTabbarFootprint()
  if (tabbarInset <= 0) return
  const viewport = readVisualViewportBounds()
  if (viewport.height <= 0) return
  const topLimit = viewport.top + 8
  const bottomLimit = viewport.bottom - tabbarInset - 8
  const primaryRect = primary.getBoundingClientRect()
  const fallbackRect = fallback.getBoundingClientRect()
  if (primaryRect.height === 0 && fallbackRect.height === 0) return
  const available = Math.max(0, bottomLimit - topLimit)
  const rect =
    primaryRect.height > 0 && (primaryRect.height <= available || fallbackRect.height === 0)
      ? primaryRect
      : fallbackRect
  if (rect.height === 0) return
  if (rect.bottom > bottomLimit) {
    const maxScroll = Math.max(0, rect.top - topLimit)
    const delta = Math.min(rect.bottom - bottomLimit, maxScroll)
    if (delta > 0.5) window.scrollBy?.(0, delta)
  }
}

/** Focus a transcript element and keep it visible clear of sticky composer or fixed mobile nav chrome. */
function revealElementForFocus(
  focusTarget: HTMLElement,
  frameTarget: HTMLElement,
  stickyBar: HTMLElement | null,
  suppressFocusReveal: RefObject<boolean>,
) {
  suppressFocusReveal.current = true
  try {
    focusTarget.focus({ preventScroll: true })
  } finally {
    suppressFocusReveal.current = false
  }
  const viewport = readVisualViewportBounds()
  if (viewport.height <= 0) return
  const tabbarInset = readTabbarFootprint()
  const topLimit = viewport.top + 16
  let bottomLimit = viewport.bottom - tabbarInset - 16
  if (stickyBar) {
    const pos = window.getComputedStyle(stickyBar).position
    if (pos === 'sticky' || pos === 'fixed') {
      const barRect = stickyBar.getBoundingClientRect()
      if (barRect.height > 0 && barRect.top < viewport.bottom && barRect.bottom > viewport.top) {
        bottomLimit = Math.min(bottomLimit, barRect.top - 16)
      }
    }
  }
  const frameRect = frameTarget.getBoundingClientRect()
  const targetRect = focusTarget.getBoundingClientRect()
  if (frameRect.height === 0 && targetRect.height === 0) {
    focusTarget.scrollIntoView?.({ block: 'nearest' })
    return
  }
  const available = Math.max(40, bottomLimit - topLimit)
  const activeRect =
    frameRect.height > 0 && (frameRect.height <= available || targetRect.height === 0)
      ? frameRect
      : targetRect
  if (activeRect.height === 0) return
  const delta =
    activeRect.top < topLimit || activeRect.bottom > bottomLimit ? activeRect.top - topLimit : 0
  if (Math.abs(delta) > 0.5) {
    window.scrollBy?.(0, delta)
  }
}

function JumpContextButton({
  buttonRef,
  direction,
  prefix,
  label,
  onClick,
}: {
  buttonRef?: (node: HTMLButtonElement | null) => void
  direction: 'parent' | 'back'
  prefix: string
  label: string
  onClick: () => void
}) {
  const isBack = direction === 'back'
  return (
    <button
      ref={buttonRef}
      type="button"
      onClick={onClick}
      className={`tti-jump-link group inline-flex min-h-8 max-w-full items-center rounded-md px-1.5 py-1 text-left text-xs leading-snug scroll-mt-4 scroll-mb-40 motion-safe:transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0f5c52] ${
        isBack
          ? 'text-[#0f5c52] hover:bg-[#e1f0ec]'
          : 'text-[#5c615d] hover:bg-[#ecebe6]/75 hover:text-[#171917]'
      }`}
    >
      <span className="flex min-w-0 items-start gap-1.5">
        <svg
          aria-hidden="true"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          className={`mt-0.5 size-3.5 shrink-0 ${
            isBack ? 'text-[#0f5c52]' : 'text-[#0f5c52]/75 group-hover:text-[#0f5c52]'
          }`}
        >
          <path
            d={
              isBack
                ? 'M3.5 4v4.5a2 2 0 0 0 2 2H12m0 0-3-3m3 3-3 3'
                : 'M12.5 12V7.5a2 2 0 0 0-2-2H4m0 0 3-3M4 5.5l3 3'
            }
          />
        </svg>
        <span className="line-clamp-2 min-w-0 [overflow-wrap:anywhere]">
          <span className={isBack ? 'font-medium text-[#0f5c52]' : 'font-normal text-[#5c615d]'}>
            {prefix}
          </span>
          <span
            className={
              isBack
                ? 'font-normal text-[#171917] underline decoration-[#0f5c52]/45 underline-offset-2 group-hover:text-[#0f5c52] group-hover:decoration-[#0f5c52]'
                : 'font-medium text-[#0f5c52] underline decoration-[#0f5c52]/40 underline-offset-2 group-hover:decoration-[#0f5c52]'
            }
          >
            {label}
          </span>
        </span>
      </span>
    </button>
  )
}

type DraftPresence = 'empty' | 'whitespace' | 'text'

function classifyDraft(value: string): DraftPresence {
  if (value.length === 0) return 'empty'
  return value.trim() === '' ? 'whitespace' : 'text'
}

function editableClarificationDatasetId(
  turns: readonly ChatTurn[],
  turn: ChatTurn,
  conversationId: string | undefined,
  effectiveActiveDataset: ActiveDatasetState,
  conversationDataset: ConversationDatasetRef,
): string | null {
  if (turns.length !== 1 || turns[0] !== turn || turn.status !== 'success' || !turn.expanded) {
    return null
  }
  if (!conversationId || turn.conversationId !== conversationId) return null
  if (
    !turn.trustedTurnId ||
    !TURN_ID_PATTERN.test(turn.trustedTurnId) ||
    turn.envelope.metadata?.turn_id !== turn.trustedTurnId
  ) {
    return null
  }
  if (effectiveActiveDataset.kind !== 'active') return null
  const activeId = effectiveActiveDataset.id
  if (
    !DATASET_ID_PATTERN.test(activeId) ||
    conversationDataset.kind !== 'live' ||
    conversationDataset.datasetId !== activeId ||
    turn.envelope.metadata?.dataset_version_id !== activeId
  ) {
    return null
  }
  if (turn.envelope.template_id !== 'fallback') return null
  const fallback = parseFallbackData(turn.envelope.data)
  if (!fallback || fallback.reason !== 'clarification_needed' || fallback.text === null) {
    return null
  }
  if (fallback.question !== turn.question) return null
  const trimmed = turn.question.trim()
  if (trimmed.length === 0 || Array.from(trimmed).length > 2000) return null
  return activeId
}

function PrivacyBadge({ label, isLocal }: { label: string; isLocal: boolean }) {
  return (
    <span
      className={
        isLocal
          ? 'inline-flex max-w-full items-center break-words text-xs font-medium leading-4 text-teal-800'
          : 'inline-flex max-w-full items-center break-words rounded bg-amber-50 px-1.5 py-0.5 text-xs font-medium leading-4 text-amber-800 ring-1 ring-inset ring-amber-700/20'
      }
    >
      {label}
    </span>
  )
}

function FollowUpContext({ question }: { question: string }) {
  const ref = useRef<HTMLDivElement>(null)
  const [overflows, setOverflows] = useState(false)

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return

    const update = () => {
      const next = el.scrollHeight - el.clientHeight > 1
      setOverflows((prev) => (prev === next ? prev : next))
    }

    update()

    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(update) : null
    observer?.observe(el)
    window.addEventListener('resize', update, { passive: true })
    window.visualViewport?.addEventListener('resize', update, { passive: true })
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', update)
      window.visualViewport?.removeEventListener('resize', update)
    }
  }, [question])

  return (
    <div
      ref={ref}
      tabIndex={overflows ? 0 : undefined}
      role={overflows ? 'region' : undefined}
      aria-label={overflows ? 'Follow-up context' : undefined}
      className="tti-parent-context min-w-0 flex-1 overflow-y-auto break-words rounded-sm leading-snug"
    >
      Following up on: {question}
    </div>
  )
}

/** Top-level chat page component: input → loading → template result. */
export function ChatView({
  onOpenSettings,
  memory: appMemory,
}: { onOpenSettings?: () => void; memory?: RefObject<ChatMemory> } = {}) {
  const localMemory = useRef<ChatMemory>({ draft: '' })
  const memory = appMemory ?? localMemory
  const [capabilities, setCapabilities] = useState<ChatSettings | null>(null)
  const [capabilityError, setCapabilityError] = useState(false)
  const [capabilityRetry, setCapabilityRetry] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    let current = true
    setCapabilityError(false)
    fetchChatSettings(controller.signal)
      .then((data) => {
        if (!current) return
        if (
          data?.dataset === null &&
          composer.current &&
          composer.current.value.length === 0 &&
          document.activeElement === composer.current
        ) {
          handoffWelcomeFocus.current = true
        }
        setCapabilities(data)
      })
      .catch(() => {
        if (current) setCapabilityError(true)
      })
    return () => {
      current = false
      controller.abort()
    }
  }, [capabilityRetry])
  const [turns, setTurns] = useState<ChatTurn[]>([])
  const [conversationId, setConversationId] = useState<string>()
  const [conversationDatasetId, setConversationDatasetId] = useState<string | null | undefined>(
    undefined,
  )
  const [conversationDataset, setConversationDataset] = useState<ConversationDatasetRef>({
    kind: 'fresh',
  })
  const [returnJump, setReturnJump] = useState<{
    parentTurnKey: string
    originTurnKey: string
  } | null>(null)
  const [staleOverride, setStaleOverride] = useState<StaleSubmitOverride>(null)
  const [statusOverride, setStatusOverride] = useState<{
    epoch: number
    state: ActiveDatasetState
  } | null>(null)
  const [heldDraft, setHeldDraft] = useState<string | null>(() => memory.current.heldDraft ?? null)
  const [draftConflict, setDraftConflict] = useState<{
    kind: 'new' | 'switch'
    count: number
  } | null>(null)
  const [draftPresence, setDraftPresence] = useState<DraftPresence>(() =>
    classifyDraft(memory.current.draft),
  )
  const [draftMaybeSent, setDraftMaybeSent] = useState<boolean>(() =>
    Boolean(memory.current.draftMaybeSent),
  )
  const [isComposerComposing, setIsComposerComposing] = useState(false)
  const hasDraft = draftPresence !== 'empty'
  const hasTypedDraft = draftPresence === 'text'
  const [removingId, setRemovingId] = useState<string>()
  const [historyOpen, setHistoryOpen] = useState(false)
  const [historyState, setHistoryState] = useState<{
    version: number
    unverifiedIds: ReadonlySet<string> | null
  }>({ version: 0, unverifiedIds: null })
  const [conversationError, setConversationError] = useState<string | null>(null)
  const [submitScopeNotice, setSubmitScopeNotice] = useState<string | null>(null)
  const [deferWelcomeForSelection, setDeferWelcomeForSelection] = useState(false)
  const [parentTurn, setParentTurn] = useState<{ id: string; question: string } | null>(null)
  const parentTurnId = parentTurn?.id
  const heldNoticeId = useId()
  const composer = useRef<HTMLTextAreaElement>(null)
  const fillEmptyDraftRef = useRef<((draft: string) => boolean) | null>(null)
  const heldDraftNoticeRef = useRef<HTMLDivElement>(null)
  const readOnlyBarRef = useRef<HTMLDivElement>(null)
  const pendingReadOnlyFocus = useRef(false)
  const isComposerComposingRef = useRef(false)
  const welcomeCta = useRef<HTMLButtonElement & HTMLAnchorElement>(null)
  const handoffWelcomeFocus = useRef(false)
  const showImportWelcomeRef = useRef(false)
  const showImportWelcomeWithoutHeldRef = useRef(false)
  const showImportWelcomeWithoutSubmitScopeRef = useRef(false)
  const [draftGeneration, setDraftGeneration] = useState(0)
  const backendDown = useBackendHealth()
  const inFlight = useRef(new Map<string, AbortController>())
  const conversationRef = useRef<string | undefined>(undefined)
  const conversationCreation = useRef<{ guard: string | undefined; id: Promise<string> } | null>(
    null,
  )
  const selectionGeneration = useRef(0)
  const mountedRef = useRef(true)
  const pendingFocus = useRef<[number, number] | null>(null)
  const pendingJump = useRef<{ kind: 'parent' | 'origin'; turnKey: string } | null>(null)
  const questionFrameRefs = useRef(new Map<string, HTMLDivElement>())
  const questionFocusRefs = useRef(new Map<string, HTMLParagraphElement>())
  const parentLinkRefs = useRef(new Map<string, HTMLButtonElement>())
  const composerBar = useRef<HTMLDivElement>(null)
  const suppressFocusReveal = useRef(false)
  const revealDraft = useRef(false)
  const revealPrepared = useRef(false)
  const nextTurnId = useRef(0)
  const transcriptEnd = useRef<HTMLDivElement | null>(null)
  const readerIsAtBottom = useRef(true)
  const positionedTurns = useRef(turns)

  const baseActiveDataset = activeDatasetFromSettings(capabilities, capabilityError)
  const effectiveActiveDataset: ActiveDatasetState =
    baseActiveDataset.kind === 'active' || baseActiveDataset.kind === 'none'
      ? baseActiveDataset
      : statusOverride?.epoch === capabilityRetry
        ? statusOverride.state
        : baseActiveDataset
  const conversationScope: ConversationScope = deriveConversationScope(
    effectiveActiveDataset,
    conversationDataset,
    staleOverride,
  )
  const isReadOnly = conversationScope !== 'editable'
  const capabilityRetryRef = useRef(capabilityRetry)
  capabilityRetryRef.current = capabilityRetry
  const effectiveActiveDatasetRef = useRef(effectiveActiveDataset)
  effectiveActiveDatasetRef.current = effectiveActiveDataset
  const isReadOnlyRef = useRef(isReadOnly)
  isReadOnlyRef.current = isReadOnly
  const turnsRef = useRef(turns)
  turnsRef.current = turns

  const shouldCheckLegacyStatus = needsLegacyStatusCheck(
    effectiveActiveDataset,
    conversationDataset,
    staleOverride,
  )
  useEffect(() => {
    if (!shouldCheckLegacyStatus) return
    const epoch = capabilityRetry
    const controller = new AbortController()
    let current = true
    fetchDatasetStatus(controller.signal)
      .then((status) => {
        if (current) setStatusOverride({ epoch, state: activeDatasetFromStatus(status) })
      })
      .catch(() => {
        if (current) setStatusOverride({ epoch, state: { kind: 'unverified' } })
      })
    return () => {
      current = false
      controller.abort()
    }
  }, [shouldCheckLegacyStatus, capabilityRetry])

  const newTurnId = () => {
    nextTurnId.current += 1
    return `local-turn-${nextTurnId.current}`
  }

  const commitConversation = useCallback(
    (
      id: string,
      nextTurns: ChatTurn[],
      nextParent: { id: string; question: string } | null,
      datasetRef: ConversationDatasetRef,
      nextDatasetId?: string | null,
      source: 'resume' | 'selection' = 'resume',
      verifiedActiveId?: string,
    ) => {
      if (source === 'selection') {
        setHistoryOpen(false)
        setDraftConflict(null)
      } else {
        revealDraft.current = Boolean(composer.current?.value || nextParent)
      }
      if (source === 'resume' && document.activeElement === composer.current && composer.current) {
        pendingFocus.current = [composer.current.selectionStart, composer.current.selectionEnd]
      }
      if (verifiedActiveId) {
        setStatusOverride({
          epoch: capabilityRetryRef.current,
          state: { kind: 'active', id: verifiedActiveId },
        })
      }
      pendingJump.current = null
      conversationRef.current = id
      setReturnJump(null)
      setConversationDataset(datasetRef)
      setConversationDatasetId(nextDatasetId)
      setStaleOverride(null)
      setConversationError(null)
      setSubmitScopeNotice(null)
      setConversationId(id)
      setParentTurn(nextParent)
      setTurns(nextTurns)
    },
    [],
  )

  const handleResumeRestore = useCallback(
    (
      id: string,
      nextTurns: ChatTurn[],
      nextParent: { id: string; question: string } | null,
      verifiedDatasetId: string,
    ) => {
      commitConversation(
        id,
        nextTurns,
        nextParent,
        { kind: 'history', datasetId: verifiedDatasetId, hasConflict: false },
        verifiedDatasetId,
        'resume',
        verifiedDatasetId,
      )
    },
    [commitConversation],
  )

  const { isResuming, notice, clearNotice, cancel, onListResult } = useChatResume(
    memory,
    handleResumeRestore,
  )
  const isRemoving = removingId !== undefined && (removingId === conversationId || isResuming)

  useEffect(() => {
    if (isReadOnly) {
      setParentTurn(null)
      memory.current.parentTurnId = null
      if (conversationId) {
        memory.current.conversationId = null
        memory.current.datasetVersionId = null
      }
      return
    }
    if (
      conversationId &&
      conversationDataset.kind === 'history' &&
      typeof conversationDataset.datasetId === 'string' &&
      memory.current.conversationId !== conversationId
    ) {
      memory.current.conversationId = conversationId
      memory.current.datasetVersionId = conversationDataset.datasetId
    }
  }, [conversationDataset, conversationId, isReadOnly, memory])

  /** Invalidate any pending manual load or restoration so a late response cannot land. */
  const invalidatePendingLoads = useCallback(() => {
    selectionGeneration.current += 1
    setDeferWelcomeForSelection(false)
    cancel()
    return selectionGeneration.current
  }, [cancel])

  const notifyDraftConflict = useCallback((kind: 'new' | 'switch', held: string) => {
    setHeldDraft(held)
    setHistoryOpen(false)
    setDraftConflict((current) => ({ kind, count: (current?.count ?? 0) + 1 }))
  }, [])

  const handleDraftChange = useCallback(
    (next: string) => {
      const previous = memory.current.draft
      memory.current.draft = next
      // Edits keep a prepared draft's import guard; only clearing the box drops it.
      if (next === '') {
        memory.current.draftDatasetId = null
      }
      const textChanged = next.trim() !== previous.trim()
      if (memory.current.draftMaybeSent && (next === '' || textChanged)) {
        memory.current.draftMaybeSent = false
        setDraftMaybeSent(false)
      }
      if (textChanged) {
        setSubmitScopeNotice(null)
      }
      const presence = classifyDraft(next)
      if (presence !== 'text') setDraftConflict(null)
      if (
        next.length === 0 &&
        effectiveActiveDatasetRef.current.kind === 'none' &&
        composer.current &&
        document.activeElement === composer.current
      ) {
        handoffWelcomeFocus.current = true
      }
      setDraftPresence(presence)
      invalidatePendingLoads()
    },
    [invalidatePendingLoads, memory],
  )

  const isLoading = turns.some((turn) => turn.status === 'loading')

  /** Abort live turns and reset to the idle transcript of a new conversation. */
  const resetToNewChat = useCallback(
    (
      nextDraft = '',
      focusEnd = false,
      keepHeldDraft = true,
      nextDraftMeta?: { draftDatasetId?: string | null; draftMaybeSent?: boolean },
    ) => {
      clearNotice()
      invalidatePendingLoads()
      pendingFocus.current = focusEnd ? [nextDraft.length, nextDraft.length] : null
      pendingJump.current = null
      revealDraft.current = false
      conversationRef.current = undefined
      conversationCreation.current = null
      for (const controller of inFlight.current.values()) controller.abort()
      inFlight.current.clear()
      const nextDraftDatasetId = nextDraftMeta?.draftDatasetId ?? null
      const nextDraftMaybeSent = Boolean(nextDraftMeta?.draftMaybeSent)
      memory.current = {
        draft: nextDraft,
        ...(nextDraftDatasetId ? { draftDatasetId: nextDraftDatasetId } : {}),
        ...(nextDraftMaybeSent ? { draftMaybeSent: true } : {}),
        ...(keepHeldDraft ? heldPart(memory.current) : {}),
      }
      if (!keepHeldDraft) setHeldDraft(null)
      setDraftPresence(classifyDraft(nextDraft))
      setDraftMaybeSent(nextDraftMaybeSent)
      setDraftConflict(null)
      setHistoryOpen(false)
      setReturnJump(null)
      setConversationError(null)
      setSubmitScopeNotice(null)
      setConversationId(undefined)
      setConversationDatasetId(undefined)
      setConversationDataset({ kind: 'fresh' })
      setStaleOverride(null)
      setParentTurn(null)
      setDraftGeneration((value) => value + 1)
      setTurns([])
    },
    [clearNotice, invalidatePendingLoads, memory],
  )

  const resetTranscript = useCallback(() => resetToNewChat('', false, true), [resetToNewChat])

  const openParkedOrEmptyNewChat = useCallback(
    (focusParked = true) => {
      const parkedDraft = memory.current.draft
      if (parkedDraft.trim() !== '') {
        resetToNewChat(parkedDraft, focusParked, true, {
          draftDatasetId: memory.current.draftDatasetId ?? null,
          draftMaybeSent: Boolean(memory.current.draftMaybeSent),
        })
        return
      }
      resetToNewChat('', false, true)
    },
    [memory, resetToNewChat],
  )

  const handleNewConversation = useCallback(() => {
    if (isReadOnlyRef.current) {
      openParkedOrEmptyNewChat(true)
      return
    }
    const currentDraft = memory.current.draft
    const hasEditableTextDraft = currentDraft.trim() !== ''
    const existingHeld = memory.current.heldDraft?.trim() ? memory.current.heldDraft : null
    if (hasEditableTextDraft && existingHeld) {
      notifyDraftConflict('new', existingHeld)
      return
    }
    if (hasEditableTextDraft) {
      const guarded = Boolean(memory.current.draftDatasetId)
      const maybeSent = Boolean(memory.current.draftMaybeSent)
      memory.current.heldDraft = currentDraft
      memory.current.heldDraftGuarded = guarded
      memory.current.heldDraftMaybeSent = maybeSent
      setHeldDraft(currentDraft)
    }
    resetToNewChat('', false, true)
  }, [memory, notifyDraftConflict, openParkedOrEmptyNewChat, resetToNewChat])

  const useHeldDraftInNewChat = useCallback(() => {
    if (isRemoving || inFlight.current.size) return
    const draft = memory.current.heldDraft ?? heldDraft
    if (!draft) return
    if (
      (!isReadOnlyRef.current && isComposerComposingRef.current) ||
      memory.current.draft.trim() !== ''
    ) {
      return
    }
    // Restoring is a deliberate move to the import Chat shows; a guarded question keeps a guard
    // for that import, so it waits until Chat knows it.
    const active = effectiveActiveDatasetRef.current
    const pin = active.kind === 'active' ? active.id : null
    const guarded = Boolean(memory.current.heldDraftGuarded)
    if (guarded && !pin) return
    const maybeSent = Boolean(memory.current.heldDraftMaybeSent)
    resetToNewChat(draft, true, false, {
      ...(guarded ? { draftDatasetId: pin } : {}),
      ...(maybeSent ? { draftMaybeSent: true } : {}),
    })
  }, [heldDraft, isRemoving, memory, resetToNewChat])

  const discardHeldDraft = useCallback(() => {
    setDraftConflict(null)
    if (isReadOnlyRef.current && memory.current.draft.trim() !== '') {
      // Discarding in read-only dual-slot state clears only the earlier held draft and promotes
      // the parked draft into the held slot without losing its guard or dispatch uncertainty.
      const parkedDraft = memory.current.draft
      const guarded = Boolean(memory.current.draftDatasetId)
      const maybeSent = Boolean(memory.current.draftMaybeSent)
      memory.current.draft = ''
      memory.current.draftDatasetId = null
      memory.current.draftMaybeSent = false
      memory.current.heldDraft = parkedDraft
      memory.current.heldDraftGuarded = guarded
      memory.current.heldDraftMaybeSent = maybeSent
      setDraftPresence('empty')
      setDraftMaybeSent(false)
      setHeldDraft(parkedDraft)
      pendingReadOnlyFocus.current = true
      return
    }
    memory.current.heldDraft = null
    memory.current.heldDraftGuarded = false
    memory.current.heldDraftMaybeSent = false
    setHeldDraft(null)
    if (isReadOnlyRef.current) {
      pendingReadOnlyFocus.current = true
      return
    }
    if (showImportWelcomeWithoutHeldRef.current) {
      handoffWelcomeFocus.current = true
      return
    }
    const end = memory.current.draft.length
    pendingFocus.current = [end, end]
  }, [memory])

  const dismissSubmitScopeNotice = useCallback(() => {
    setSubmitScopeNotice(null)
    if (showImportWelcomeWithoutSubmitScopeRef.current) {
      handoffWelcomeFocus.current = true
      return
    }
    if (isReadOnlyRef.current) return
    const end = memory.current.draft.length
    pendingFocus.current = [end, end]
  }, [memory])

  const reuseQuestionInNewChat = useCallback(
    (question: string) => {
      if (isRemoving || memory.current.heldDraft?.trim()) return
      if (memory.current.draft.trim() !== '') return
      resetToNewChat(question, true, true)
    },
    [isRemoving, memory, resetToNewChat],
  )

  const handleEditClarification = useCallback(
    (
      turn: ChatTurn,
      expectedConversationId: string,
      expectedDatasetId: string,
      expectedSelectionGeneration: number,
    ) => {
      if (
        !mountedRef.current ||
        inFlight.current.size > 0 ||
        isRemoving ||
        deferWelcomeForSelection ||
        isResuming ||
        isReadOnlyRef.current ||
        selectionGeneration.current !== expectedSelectionGeneration ||
        turnsRef.current.length !== 1 ||
        turnsRef.current[0] !== turn ||
        conversationRef.current !== expectedConversationId ||
        effectiveActiveDatasetRef.current.kind !== 'active' ||
        effectiveActiveDatasetRef.current.id !== expectedDatasetId ||
        !DATASET_ID_PATTERN.test(expectedDatasetId) ||
        memory.current.conversationId !== expectedConversationId ||
        memory.current.datasetVersionId !== expectedDatasetId ||
        memory.current.heldDraft ||
        memory.current.parentTurnId ||
        parentTurn !== null ||
        heldDraft !== null ||
        memory.current.draft !== '' ||
        memory.current.draftDatasetId
      ) {
        return
      }
      fillEmptyDraftRef.current?.(turn.question)
    },
    [deferWelcomeForSelection, heldDraft, isRemoving, isResuming, memory, parentTurn],
  )

  useLayoutEffect(() => {
    isComposerComposingRef.current = false
    setIsComposerComposing(false)
  }, [draftGeneration, isLoading, isReadOnly, isRemoving])

  useLayoutEffect(() => {
    if (memory.current.focusDraft) {
      // A Dashboard-prepared draft takes focus once, on the first Chat mount after it.
      memory.current.focusDraft = false
      pendingFocus.current = [memory.current.draft.length, memory.current.draft.length]
      revealPrepared.current = true
    }
    const range = pendingFocus.current
    if (!range || isReadOnly || isLoading || isRemoving || !composer.current) return
    pendingFocus.current = null
    composer.current.focus()
    composer.current.setSelectionRange(...range)
  }, [
    draftGeneration,
    heldDraft,
    isLoading,
    isReadOnly,
    isRemoving,
    memory,
    submitScopeNotice,
    turns.length,
  ])

  useLayoutEffect(() => {
    if (!pendingReadOnlyFocus.current) return
    pendingReadOnlyFocus.current = false
    if (!isReadOnly || isRemoving) return
    const bar = readOnlyBarRef.current
    if (!bar) return
    const nextControl = bar.querySelector<HTMLElement>('button:not(:disabled), a[href]')
    if (!nextControl) return
    suppressFocusReveal.current = true
    try {
      nextControl.focus({ preventScroll: true })
    } finally {
      suppressFocusReveal.current = false
    }
    scrollClearOfTabbar(bar, nextControl)
  }, [draftPresence, heldDraft, isReadOnly, isRemoving])

  // A pending creation or conversation load must never commit after leaving Chat.
  useEffect(() => {
    mountedRef.current = true
    const requests = inFlight.current
    return () => {
      mountedRef.current = false
      selectionGeneration.current += 1
      for (const controller of requests.values()) controller.abort()
      requests.clear()
    }
  }, [])

  // Without a chat to reopen, leaving drops the transcript. Its failed or interrupted question
  // stays visible to App (so a Dashboard draft cannot replace it) and is held on leave.
  useLayoutEffect(() => {
    const last = turns.at(-1)
    memory.current.openQuestion =
      (last?.status === 'error' || last?.status === 'loading') &&
      !last.replyTo &&
      !isReadOnly &&
      !memory.current.conversationId
        ? {
            text: last.question,
            guarded: Boolean(last.expectedDatasetId),
            ...(last.expectedDatasetId ? { expectedDatasetId: last.expectedDatasetId } : {}),
            ...(last.maybeSent ? { maybeSent: true } : {}),
          }
        : null
  }, [isReadOnly, memory, turns])
  useEffect(
    () => () => {
      const open = memory.current.openQuestion
      memory.current.openQuestion = null
      // An answer may have landed after the last render; then the chat reopens instead.
      if (!open || memory.current.conversationId) return
      // Once its chat exists (or from an earlier dispatch) the question may have been saved.
      const maybeSent = Boolean(open.maybeSent) || conversationRef.current !== undefined
      if (!memory.current.heldDraft) {
        memory.current.heldDraft = open.text
        memory.current.heldDraftGuarded = open.guarded
        memory.current.heldDraftMaybeSent = maybeSent
      } else if (memory.current.draft.trim() === '') {
        memory.current.draft = open.text
        memory.current.draftDatasetId = open.expectedDatasetId ?? null
        memory.current.draftMaybeSent = maybeSent
      }
    },
    [memory],
  )

  useEffect(() => {
    const updateScrollAnchor = () => {
      const root = document.documentElement
      readerIsAtBottom.current = window.innerHeight + window.scrollY >= root.scrollHeight - 96
    }
    updateScrollAnchor()
    window.addEventListener('scroll', updateScrollAnchor, { passive: true })
    return () => window.removeEventListener('scroll', updateScrollAnchor)
  }, [])

  const revealComposer = useCallback((target?: HTMLElement | null) => {
    const input = composer.current
    const bar = target ?? composerBar.current ?? input?.form ?? null
    if (!bar || !input) return

    const revealOverTall = (
      visibleTop: number,
      visibleBottom: number,
      barRect: DOMRect,
      inputRect: DOMRect,
    ) => {
      const topLimit = Math.min(visibleTop + 8, visibleBottom)
      const overTallBottom = Math.max(topLimit, visibleBottom - 8)
      const focusRect = inputRect.height > 0 ? inputRect : barRect
      const firstChoice = bar.querySelector('[role="group"] button')?.getBoundingClientRect()
      const targetBottom =
        firstChoice && firstChoice.height > 0
          ? Math.max(focusRect.bottom, firstChoice.bottom)
          : focusRect.bottom
      if (focusRect.top < visibleTop) {
        const delta = focusRect.top - topLimit
        if (Math.abs(delta) > 0.5) window.scrollBy?.(0, delta)
      } else if (targetBottom > overTallBottom) {
        const maxScroll = Math.max(0, focusRect.top - topLimit)
        const delta = Math.min(targetBottom - overTallBottom, maxScroll)
        if (delta > 0.5) window.scrollBy?.(0, delta)
      }
    }

    const initialBand = readVisibleBand()
    if (!initialBand) return
    const barRect = bar.getBoundingClientRect()
    const inputRect = input.getBoundingClientRect()

    if (barRect.height === 0 && inputRect.height === 0) {
      bar.scrollIntoView?.({ block: 'nearest' })
      input.scrollIntoView?.({ block: 'nearest' })
      return
    }

    if (barRect.height > initialBand.bottomLimit - initialBand.visibleTop) {
      revealOverTall(initialBand.visibleTop, initialBand.visibleBottom, barRect, inputRect)
      return
    }

    const activeRect = barRect.height > 0 ? barRect : inputRect
    const inputVisible =
      inputRect.height === 0 ||
      (inputRect.top >= initialBand.visibleTop && inputRect.bottom <= initialBand.bottomLimit)
    if (
      activeRect.top >= initialBand.visibleTop &&
      activeRect.bottom <= initialBand.bottomLimit &&
      inputVisible
    ) {
      return
    }

    const scrolledIntoView = initialBand.visibleTop === 0
    if (scrolledIntoView) {
      bar.scrollIntoView?.({ block: 'nearest' })
      input.scrollIntoView?.({ block: 'nearest' })
    }

    const band = scrolledIntoView ? readVisibleBand() : initialBand
    if (!band) return
    const nextBarRect = scrolledIntoView ? bar.getBoundingClientRect() : barRect
    const nextInputRect = scrolledIntoView ? input.getBoundingClientRect() : inputRect
    if (nextBarRect.height > band.bottomLimit - band.visibleTop) {
      revealOverTall(band.visibleTop, band.visibleBottom, nextBarRect, nextInputRect)
      return
    }
    const nextBarVisible =
      nextBarRect.height > 0 &&
      nextBarRect.top >= band.visibleTop &&
      nextBarRect.bottom <= band.bottomLimit
    const revealRect =
      nextBarRect.height > 0 && (!nextBarVisible || nextInputRect.height === 0)
        ? nextBarRect
        : nextInputRect
    if (revealRect.height === 0) return

    if (revealRect.top < band.visibleTop) {
      const topLimit =
        band.visibleTop + 8 + revealRect.height <= band.bottomLimit
          ? band.visibleTop + 8
          : band.visibleTop
      const delta = revealRect.top - topLimit
      if (Math.abs(delta) > 0.5) window.scrollBy?.(0, delta)
      return
    }

    const overflow = revealRect.bottom - band.bottomLimit
    if (overflow > 0.5) {
      const maxScroll = Math.max(0, revealRect.top - band.visibleTop)
      const delta = Math.min(overflow, maxScroll)
      if (delta > 0.5) window.scrollBy?.(0, delta)
    }
  }, [])

  const handleChatFocus = useCallback((event: FocusEvent<HTMLDivElement>) => {
    if (suppressFocusReveal.current) return
    const target = event.target
    if (!(target instanceof HTMLElement)) return
    const container =
      target.closest<HTMLElement>('.tti-composer-bar') ??
      target.closest<HTMLElement>('form') ??
      target
    scrollClearOfTabbar(container, target)
  }, [])

  const handleRevealElement = useCallback((element: HTMLElement) => {
    scrollClearOfTabbar(element)
  }, [])

  const scrollFocusedComposer = useCallback(() => {
    if (composer.current && document.activeElement === composer.current) revealComposer()
  }, [revealComposer])

  // Coverage details load above the composer after mount. Once they settle, show the whole
  // focused composer with a prepared draft.
  const settled = capabilities !== null || capabilityError
  useLayoutEffect(() => {
    if (!settled || !revealPrepared.current) return
    revealPrepared.current = false
    const input = composer.current
    if (input && input === document.activeElement) revealComposer(input.form)
  }, [settled, revealComposer])

  // Position the new layout before a queued scroll event measures the taller transcript.
  useLayoutEffect(() => {
    if (!turns.length) {
      positionedTurns.current = turns
      return
    }
    if (historyOpen) return
    const turnsChanged = positionedTurns.current !== turns
    positionedTurns.current = turns
    if (pendingJump.current) return
    if (revealDraft.current) {
      // On phones the composer follows the transcript, outside the sticky desktop layout.
      revealDraft.current = false
      revealComposer()
    } else if (turnsChanged && readerIsAtBottom.current) {
      transcriptEnd.current?.scrollIntoView?.({ block: 'end' })
    }
  }, [turns, historyOpen, revealComposer])

  useLayoutEffect(() => {
    const jump = pendingJump.current
    if (!jump || historyOpen) return
    pendingJump.current = null
    const focusTarget =
      jump.kind === 'parent'
        ? questionFocusRefs.current.get(jump.turnKey)
        : (parentLinkRefs.current.get(jump.turnKey) ?? questionFocusRefs.current.get(jump.turnKey))
    const frameTarget = questionFrameRefs.current.get(jump.turnKey) ?? focusTarget
    if (focusTarget && frameTarget) {
      revealElementForFocus(focusTarget, frameTarget, composerBar.current, suppressFocusReveal)
    }
  }, [turns, returnJump, historyOpen])

  // Tap handlers focus immediately for mobile keyboards. Reveal the field again
  // after adding or removing follow-up context changes its position.
  useLayoutEffect(() => {
    scrollFocusedComposer()
  }, [parentTurn, scrollFocusedComposer])

  // A keyboard, orientation change, or re-anchored mobile tab bar can cover a focused composer.
  useEffect(() => {
    const viewport = window.visualViewport
    const initial = readVisualViewportBounds()
    let active = true
    let frameId: number | null = null
    let previousHeight = initial.height
    let previousWidth = initial.width
    let previousTabbarInset = readTabbarFootprint()

    const applyViewportChange = () => {
      if (!active) return
      const next = readVisualViewportBounds()
      if (next.height <= 0) return
      const nextTabbarInset = readTabbarFootprint()
      const heightShrunk = previousHeight > 0 && next.height < previousHeight
      const widthNarrowed = next.width > 0 && previousWidth > 0 && next.width < previousWidth
      const tabbarGrew = nextTabbarInset > previousTabbarInset
      previousHeight = next.height
      if (next.width > 0) previousWidth = next.width
      previousTabbarInset = nextTabbarInset
      if (heightShrunk || widthNarrowed || tabbarGrew) scrollFocusedComposer()
    }

    const scheduleViewportCheck = () => {
      if (!active || frameId !== null) return
      if (typeof window.requestAnimationFrame !== 'function') {
        applyViewportChange()
        return
      }
      frameId = window.requestAnimationFrame(() => {
        frameId = null
        applyViewportChange()
      })
    }

    const handleVisualViewportResize = () => {
      if (!active || frameId !== null) return
      const next = readVisualViewportBounds()
      if (next.height <= 0) return
      const widthChanged =
        next.width > 0 && previousWidth > 0 && Math.abs(next.width - previousWidth) >= 1
      if (widthChanged) {
        scheduleViewportCheck()
        return
      }
      applyViewportChange()
    }

    let navObserver: ResizeObserver | null = null
    const detachNavObserver = () => {
      navObserver?.disconnect()
      navObserver = null
    }
    const attachNavObserver = () => {
      if (!active || navObserver || typeof ResizeObserver !== 'function') return
      const input = composer.current
      if (!input || document.activeElement !== input) return
      const nav = document.querySelector<HTMLElement>('.tti-app-nav')
      if (!nav) return
      previousTabbarInset = readTabbarFootprint()
      navObserver = new ResizeObserver(scheduleViewportCheck)
      navObserver.observe(nav)
    }
    const handleFocusCapture = (event: Event) => {
      if (event.target === composer.current) attachNavObserver()
    }
    const handleBlurCapture = (event: Event) => {
      if (event.target === composer.current) detachNavObserver()
    }
    attachNavObserver()
    document.addEventListener('focus', handleFocusCapture, true)
    document.addEventListener('blur', handleBlurCapture, true)
    window.addEventListener('resize', scheduleViewportCheck, { passive: true })
    viewport?.addEventListener('resize', handleVisualViewportResize, { passive: true })
    return () => {
      active = false
      if (frameId !== null) window.cancelAnimationFrame?.(frameId)
      detachNavObserver()
      document.removeEventListener('focus', handleFocusCapture, true)
      document.removeEventListener('blur', handleBlurCapture, true)
      window.removeEventListener('resize', scheduleViewportCheck)
      viewport?.removeEventListener('resize', handleVisualViewportResize)
    }
  }, [scrollFocusedComposer])

  const handleRecentValidated = useCallback((validatedVersion: number) => {
    setHistoryState((current) =>
      current.unverifiedIds && validatedVersion >= current.version
        ? { version: current.version, unverifiedIds: null }
        : current,
    )
  }, [])

  const handleMidSubmitScopeLoss = useCallback(
    (
      turnId: string,
      hadPriorTurns: boolean,
      reason: 'unavailable' | 'no_active_import',
      draftToHold: { text: string; maybeSent: boolean },
      affectedConversationId?: string | undefined,
      expectedDatasetId?: string | undefined,
    ) => {
      const guarded = Boolean(expectedDatasetId)
      const nextEpoch = capabilityRetryRef.current + 1
      pendingJump.current = null
      setReturnJump(null)
      setParentTurn(null)
      memory.current.parentTurnId = null
      memory.current.conversationId = null
      memory.current.datasetVersionId = null
      const existingHeld = memory.current.heldDraft?.trim() ? memory.current.heldDraft : null
      if (existingHeld) {
        // Keep the earlier held question and all of its flags untouched; park this text in draft.
        memory.current.draft = draftToHold.text
        memory.current.draftDatasetId = expectedDatasetId ?? null
        memory.current.draftMaybeSent = draftToHold.maybeSent
        setDraftPresence(classifyDraft(draftToHold.text))
        setDraftMaybeSent(draftToHold.maybeSent)
        setDraftConflict(null)
        setHeldDraft(existingHeld)
      } else {
        // A guarded question is held as such; text typed since it was sent stays in the box.
        if (!guarded) {
          memory.current.draft = ''
          memory.current.draftDatasetId = null
          memory.current.draftMaybeSent = false
          setDraftPresence('empty')
          setDraftMaybeSent(false)
          setDraftConflict(null)
        }
        memory.current.heldDraft = draftToHold.text
        memory.current.heldDraftGuarded = guarded
        memory.current.heldDraftMaybeSent = draftToHold.maybeSent
        setHeldDraft(draftToHold.text)
      }
      setCapabilities(null)
      setCapabilityRetry(nextEpoch)
      if (reason === 'no_active_import') {
        setStatusOverride({ epoch: nextEpoch, state: { kind: 'none' } })
      } else {
        setHistoryState((current) => ({
          version: current.version + 1,
          unverifiedIds: affectedConversationId
            ? new Set(current.unverifiedIds).add(affectedConversationId)
            : current.unverifiedIds,
        }))
      }
      setSubmitScopeNotice(
        !hadPriorTurns && reason === 'unavailable' && Boolean(existingHeld)
          ? FRESH_SCOPE_LOSS_NOTICE
          : null,
      )
      if (hadPriorTurns) {
        setStaleOverride(reason)
        setTurns((current) => current.filter((turn) => turn.id !== turnId))
      } else {
        conversationRef.current = undefined
        conversationCreation.current = null
        setConversationId(undefined)
        setConversationDatasetId(undefined)
        setConversationDataset({ kind: 'fresh' })
        setStaleOverride(null)
        setDraftGeneration((value) => value + 1)
        setTurns([])
      }
    },
    [memory],
  )

  const handleQuestion = useCallback(
    async (
      question: string,
      replyTo: string | null = parentTurnId ?? null,
      options: {
        source: 'composer' | 'seed' | 'retry'
        rawDraft: string
        expectedDatasetId?: string | undefined
        maybeSent?: boolean | undefined
      } = {
        source: 'composer',
        rawDraft: question,
      },
    ) => {
      if (
        inFlight.current.size ||
        isRemoving ||
        isReadOnlyRef.current ||
        effectiveActiveDatasetRef.current.kind === 'none' ||
        // A prepared question never retries into a chat started after it failed.
        (options.expectedDatasetId && (conversationRef.current ?? conversationId))
      ) {
        return
      }
      clearNotice()
      setSubmitScopeNotice(null)
      invalidatePendingLoads()
      pendingJump.current = null
      setReturnJump(null)
      const clearDraft = options.source !== 'retry'
      let activeConversation = conversationRef.current ?? conversationId
      // A prepared draft (even after edits) or its retry may only start a chat on its own import.
      const expectedDatasetId = activeConversation
        ? undefined
        : options.source === 'composer'
          ? (memory.current.draftDatasetId ?? undefined)
          : options.expectedDatasetId
      const guard = expectedDatasetId ? { expectedDatasetId } : {}
      const priorMaybeSent =
        options.source === 'composer'
          ? Boolean(memory.current.draftMaybeSent) && memory.current.draft.trim() === question
          : options.source === 'retry'
            ? Boolean(options.maybeSent)
            : false
      const priorSend = priorMaybeSent ? { maybeSent: true } : {}
      // A guarded question starts its own chat; earlier turns are only its local failures.
      const hadPriorTurns = turnsRef.current.length > 0 && !expectedDatasetId
      if (clearDraft) {
        memory.current.draft = ''
        memory.current.draftDatasetId = null
        memory.current.draftMaybeSent = false
        setDraftPresence('empty')
        setDraftMaybeSent(false)
        setDraftConflict(null)
      }
      if (replyTo && memory.current.parentTurnId === replyTo) memory.current.parentTurnId = null
      const turnId = newTurnId()
      setTurns((current) => [
        ...current,
        { id: turnId, status: 'loading', question, replyTo, ...guard, ...priorSend },
      ])
      const controller = new AbortController()
      inFlight.current.set(turnId, controller)
      // An ordinary retry recovers newer composer text and flag; a guarded question is held itself.
      const draftToRecover = () =>
        options.source === 'retry' && !expectedDatasetId && memory.current.draft.trim() !== ''
          ? { text: memory.current.draft, maybeSent: Boolean(memory.current.draftMaybeSent) }
          : { text: options.rawDraft, maybeSent: priorMaybeSent }
      try {
        if (!activeConversation) {
          // Resolve the conversation inside the handled block so a create
          // failure becomes a visible turn error instead of a stray rejection.
          // Reuse a still-pending creation only under the same import guard.
          if (conversationCreation.current?.guard !== expectedDatasetId) {
            conversationCreation.current = null
          }
          conversationCreation.current ??= {
            guard: expectedDatasetId,
            id: createConversation(Array.from(question).slice(0, 80).join(''), expectedDatasetId),
          }
          const creation = conversationCreation.current
          try {
            activeConversation = await creation.id
          } finally {
            if (conversationCreation.current === creation) conversationCreation.current = null
          }
          if (controller.signal.aborted || !mountedRef.current) return
          conversationRef.current = activeConversation
          setConversationId(activeConversation)
          setConversationDataset({
            kind: 'live',
            datasetId:
              effectiveActiveDatasetRef.current.kind === 'active'
                ? effectiveActiveDatasetRef.current.id
                : null,
          })
          setHistoryState((current) => ({ ...current, version: current.version + 1 }))
        }
        const resolvedConversation = activeConversation
        const envelope = await askQuestion(question, {
          conversationId: resolvedConversation,
          ...(replyTo ? { parentTurnId: replyTo } : {}),
          signal: controller.signal,
        })
        if (controller.signal.aborted || !mountedRef.current) return
        if (isNoActiveImportEnvelope(envelope)) {
          handleMidSubmitScopeLoss(
            turnId,
            hadPriorTurns,
            'no_active_import',
            draftToRecover(),
            undefined,
            expectedDatasetId,
          )
          return
        }
        if (replyTo) setParentTurn((current) => (current?.id === replyTo ? null : current))
        memory.current.conversationId = resolvedConversation
        const datasetId = readField(envelope.metadata, 'dataset_version_id')
        if (datasetId) {
          memory.current.datasetVersionId = datasetId
          setConversationDataset((current) =>
            current.kind === 'live' ? { kind: 'live', datasetId } : current,
          )
        }
        const metaTurnId = envelope.metadata?.turn_id
        const trustedTurnId =
          typeof metaTurnId === 'string' && TURN_ID_PATTERN.test(metaTurnId)
            ? metaTurnId
            : undefined
        setTurns((current) =>
          current.map((turn) =>
            turn.id === turnId
              ? {
                  id: turnId,
                  status: 'success' as const,
                  question,
                  envelope,
                  expanded: true,
                  conversationId: resolvedConversation,
                  ...(trustedTurnId ? { trustedTurnId } : {}),
                }
              : turn,
          ),
        )
      } catch (err) {
        if (!mountedRef.current) return
        if (!controller.signal.aborted && isStaleConversationError(err)) {
          // Without a conversation (a guarded create was refused) there is no transcript to keep.
          handleMidSubmitScopeLoss(
            turnId,
            hadPriorTurns && activeConversation !== undefined,
            'unavailable',
            draftToRecover(),
            activeConversation,
            expectedDatasetId,
          )
          return
        }
        const message = controller.signal.aborted
          ? 'This request was cancelled.'
          : err instanceof ChatApiError
            ? messageOf(err, 'The answer could not be completed. Please try again.')
            : messageOf(err, 'Something went wrong. Please try again.')
        const errorSend =
          priorMaybeSent || activeConversation !== undefined ? { maybeSent: true } : {}
        setTurns((current) =>
          current.some((turn) => turn.id === turnId && turn.status === 'loading')
            ? current.map((turn) =>
                turn.id === turnId
                  ? {
                      id: turnId,
                      status: 'error' as const,
                      question,
                      message,
                      replyTo,
                      ...guard,
                      ...errorSend,
                    }
                  : turn,
              )
            : current,
        )
      } finally {
        inFlight.current.delete(turnId)
      }
    },
    [
      clearNotice,
      conversationId,
      handleMidSubmitScopeLoss,
      invalidatePendingLoads,
      isRemoving,
      memory,
      parentTurnId,
    ],
  )

  const handleComposerSubmit = useCallback(
    (question: string) => {
      const rawDraft =
        composer.current && composer.current.value.trim() === question
          ? composer.current.value
          : memory.current.draft.trim() === question
            ? memory.current.draft
            : question
      void handleQuestion(question, parentTurnId ?? null, { source: 'composer', rawDraft })
    },
    [handleQuestion, memory, parentTurnId],
  )

  const starterDatasetId = baseActiveDataset.kind === 'active' ? baseActiveDataset.id : undefined
  const handleSeedSelect = useCallback(
    (question: string) => {
      if (
        isComposerComposingRef.current ||
        memory.current.draft.trim() !== '' ||
        heldDraft ||
        memory.current.heldDraft
      ) {
        return
      }
      const hasConversation = Boolean(conversationRef.current ?? conversationId)
      void handleQuestion(question, null, {
        source: 'seed',
        rawDraft: question,
        ...(hasConversation || !starterDatasetId ? {} : { expectedDatasetId: starterDatasetId }),
      })
    },
    [conversationId, handleQuestion, heldDraft, memory, starterDatasetId],
  )

  const handleFollowUp = useCallback(
    (id: string, question: string) => {
      if (isReadOnlyRef.current || inFlight.current.size || isRemoving) return
      clearNotice()
      setSubmitScopeNotice(null)
      invalidatePendingLoads()
      setParentTurn({ id, question })
      memory.current.parentTurnId = id
      composer.current?.focus()
    },
    [clearNotice, invalidatePendingLoads, isRemoving, memory],
  )

  const handleRetryTurn = useCallback(
    (turn: Extract<ChatTurn, { status: 'error' }>) => {
      if (isReadOnlyRef.current) return
      void handleQuestion(turn.question, turn.replyTo, {
        source: 'retry',
        rawDraft: turn.question,
        expectedDatasetId: turn.expectedDatasetId,
        maybeSent: turn.maybeSent,
      })
    },
    [handleQuestion],
  )

  const cancelActiveRequest = useCallback(
    (reveal = false) => {
      if (reveal && inFlight.current.size > 0) {
        const end = composer.current?.value.length ?? 0
        pendingFocus.current = [end, end]
        revealDraft.current = true
        if (parentTurnId) memory.current.parentTurnId = parentTurnId
      }
      for (const controller of inFlight.current.values()) controller.abort()
      inFlight.current.clear()
      const dispatched = conversationRef.current !== undefined
      setTurns((current) =>
        current.some((turn) => turn.status === 'loading')
          ? current.map((turn) =>
              turn.status === 'loading'
                ? {
                    ...turn,
                    status: 'error' as const,
                    message: 'This request was cancelled.',
                    ...(turn.maybeSent || dispatched ? { maybeSent: true } : {}),
                  }
                : turn,
            )
          : current,
      )
    },
    [memory, parentTurnId],
  )

  const handleUserCancel = useCallback(() => cancelActiveRequest(true), [cancelActiveRequest])

  const selectConversation = useCallback(
    async (conversation: Conversation) => {
      const { id } = conversation
      if (conversation.archived) return
      const existingHeldAtStart = memory.current.heldDraft?.trim() ? memory.current.heldDraft : null
      if (
        conversationRef.current !== id &&
        existingHeldAtStart &&
        memory.current.draft.trim() !== ''
      ) {
        notifyDraftConflict('switch', existingHeldAtStart)
        return
      }
      setDraftConflict(null)
      clearNotice()
      setConversationError(null)
      setSubmitScopeNotice(null)
      const generation = invalidatePendingLoads()
      pendingFocus.current = null
      revealDraft.current = false
      cancelActiveRequest()
      conversationCreation.current = null
      let parsed: ReturnType<typeof parseStoredTurns>
      if (!showImportWelcomeRef.current) setDeferWelcomeForSelection(true)
      try {
        parsed = parseStoredTurns(await getConversationTurns(id), id)
      } catch (err) {
        if (generation === selectionGeneration.current && mountedRef.current) {
          setConversationError(messageOf(err, 'Could not load that conversation.'))
        }
        return
      } finally {
        if (generation === selectionGeneration.current && mountedRef.current) {
          setDeferWelcomeForSelection(false)
        }
      }
      if (generation !== selectionGeneration.current || !mountedRef.current) return
      if (!parsed.ok) return setConversationError('Could not load that conversation.')
      const switched = conversationRef.current !== id
      const existingHeld = memory.current.heldDraft?.trim() ? memory.current.heldDraft : null
      const currentDraft = memory.current.draft
      const hasTextDraft = currentDraft.trim() !== ''
      if (switched && existingHeld && hasTextDraft) {
        notifyDraftConflict('switch', existingHeld)
        return
      }
      if (switched) setDraftGeneration((value) => value + 1)
      const historyDataset = resolveHistoryDataset(conversation, parsed.turns)
      const hasConversationDataset =
        'dataset_version_id' in conversation && conversation.dataset_version_id !== undefined
      const nextConversationDatasetId = hasConversationDataset
        ? typeof conversation.dataset_version_id === 'string'
          ? conversation.dataset_version_id
          : null
        : undefined
      const editableNow =
        deriveConversationScope(effectiveActiveDatasetRef.current, historyDataset) === 'editable'
      const nextHeld = existingHeld ?? (switched && hasTextDraft ? currentDraft : null)
      const nextDraft = switched ? '' : currentDraft
      // Switching away from an editable or parked draft holds it; guard and uncertainty stay intact.
      const held = existingHeld
        ? heldPart(memory.current)
        : nextHeld
          ? {
              heldDraft: nextHeld,
              ...(memory.current.draftDatasetId ? { heldDraftGuarded: true } : {}),
              ...(memory.current.draftMaybeSent ? { heldDraftMaybeSent: true } : {}),
            }
          : {}
      const draftMemory = switched ? { draft: '' } : draftPart(memory.current)
      memory.current = editableNow
        ? {
            ...draftMemory,
            ...held,
            conversationId: id,
            datasetVersionId: historyDataset.datasetId ?? null,
          }
        : { ...draftMemory, ...held }
      setHeldDraft(nextHeld)
      setDraftPresence(classifyDraft(nextDraft))
      if (switched) setDraftMaybeSent(false)
      commitConversation(
        id,
        parsed.turns,
        null,
        historyDataset,
        nextConversationDatasetId,
        'selection',
      )
    },
    [
      cancelActiveRequest,
      clearNotice,
      commitConversation,
      invalidatePendingLoads,
      memory,
      notifyDraftConflict,
    ],
  )

  const handleRemove = useCallback(
    async (id: string, kind: 'archive' | 'delete') => {
      // Prevent a pending manual selection from opening this row. The current
      // chat, draft and follow-up stay intact until the server confirms removal.
      selectionGeneration.current += 1
      setConversationError(null)
      const isActive = () => conversationRef.current === id || memory.current.conversationId === id
      if (isActive()) setRemovingId(id)
      try {
        if (kind === 'delete') await deleteConversation(id)
        else await archiveConversation(id)
      } finally {
        setRemovingId((current) => (current === id ? undefined : current))
      }
      // The user may have moved to a different chat while this request was in flight.
      if (mountedRef.current && isActive()) {
        if (isReadOnlyRef.current) openParkedOrEmptyNewChat(false)
        else resetTranscript()
      }
    },
    [memory, openParkedOrEmptyNewChat, resetTranscript],
  )

  const toggleTurnDetails = useCallback((turnId: string) => {
    setTurns((current) =>
      current.map((turn) =>
        turn.id === turnId && turn.status === 'success'
          ? { ...turn, expanded: !turn.expanded }
          : turn,
      ),
    )
  }, [])

  const parentLinks = useMemo(
    () => resolveParentLinks(turns, { conversationId, conversationDatasetId }),
    [turns, conversationId, conversationDatasetId],
  )

  const activeReturnJump = useMemo(() => {
    if (!returnJump) return null
    if (parentLinks.get(returnJump.originTurnKey)?.parentTurnKey !== returnJump.parentTurnKey) {
      return null
    }
    const originIndex = turns.findIndex((turn) => turn.id === returnJump.originTurnKey)
    const originTurn = originIndex >= 0 ? turns[originIndex] : undefined
    if (!originTurn) return null
    const originLabel = compactQuestionLabel(originTurn.question)
    return {
      ...returnJump,
      originLabel,
      originOrdinal: originIndex + 1,
      duplicateOriginQuestion: originLabel ? hasDuplicateQuestion(turns, originLabel) : false,
    }
  }, [parentLinks, returnJump, turns])

  const jumpToParent = useCallback((originTurnKey: string, parentTurnKey: string) => {
    readerIsAtBottom.current = false
    pendingJump.current = { kind: 'parent', turnKey: parentTurnKey }
    setReturnJump({ parentTurnKey, originTurnKey })
    setTurns((current) =>
      current.map((candidate) =>
        candidate.id === parentTurnKey && candidate.status === 'success' && !candidate.expanded
          ? { ...candidate, expanded: true }
          : candidate,
      ),
    )
  }, [])

  const returnToOrigin = useCallback((originTurnKey: string) => {
    readerIsAtBottom.current = false
    pendingJump.current = { kind: 'origin', turnKey: originTurnKey }
    setReturnJump(null)
  }, [])

  const dataset = capabilities?.dataset
  const hostedBlocked =
    capabilities?.provider?.provider === 'groq' &&
    capabilities.provider.hosted_endpoint_blocked === true
  const rawProviderMode = capabilities?.provider?.mode
  const privacyMode: ProviderMode | undefined =
    capabilities?.provider?.provider === 'local' || hostedBlocked
      ? 'local_only'
      : rawProviderMode === 'local_only' ||
          rawProviderMode === 'remote_planning' ||
          rawProviderMode === 'remote_planning_and_narration'
        ? rawProviderMode
        : undefined
  const coverageText =
    isValidDateOnly(dataset?.coverage_start) &&
    isValidDateOnly(dataset?.coverage_end) &&
    dataset.coverage_start <= dataset.coverage_end
      ? formatDateRange(dataset.coverage_start, dataset.coverage_end)
      : null
  const privacyLabel = hostedBlocked
    ? 'Hosted access blocked'
    : privacyMode === 'local_only'
      ? 'Local only'
      : privacyMode === 'remote_planning'
        ? 'Remote planning'
        : privacyMode === 'remote_planning_and_narration'
          ? 'Remote planning and narration'
          : null

  const resumeNotice = isResuming ? (
    <p role="status" className="text-xs text-[#5c615d]">
      Checking your previous chat. Sending now starts a new one.
    </p>
  ) : notice ? (
    <div
      role="status"
      className="flex min-w-0 flex-wrap items-start justify-between gap-2 rounded-[12px] border border-amber-200/90 bg-amber-50/90 px-3.5 py-2.5 text-sm text-amber-950"
    >
      <p className="min-w-0 flex-1">{notice}</p>
      <button
        type="button"
        onClick={clearNotice}
        className="inline-flex min-h-10 shrink-0 items-center rounded-md px-2 py-1 text-xs font-medium text-amber-900 hover:bg-amber-100"
      >
        Dismiss
      </button>
    </div>
  ) : null

  const submitScopeBanner = submitScopeNotice ? (
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-[12px] border border-amber-200/90 bg-amber-50/90 px-3.5 py-2.5 text-sm text-amber-950">
      <p
        role="status"
        className="min-w-0 flex-1 basis-[min(12rem,100%)] leading-snug [overflow-wrap:anywhere]"
      >
        {submitScopeNotice}
      </p>
      <button
        type="button"
        onClick={dismissSubmitScopeNotice}
        className="inline-flex min-h-11 max-w-full shrink-0 items-center justify-center rounded-[10px] px-2.5 py-1.5 text-left text-xs font-medium leading-snug text-amber-900 whitespace-normal [overflow-wrap:anywhere] motion-safe:transition-colors hover:bg-amber-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0f5c52] focus-visible:ring-offset-2"
      >
        Dismiss
      </button>
    </div>
  ) : null

  const activeDatasetId =
    effectiveActiveDataset.kind === 'active'
      ? effectiveActiveDataset.id
      : conversationDataset.kind === 'live'
        ? conversationDataset.datasetId
        : null
  const selectedTurn =
    !isReadOnly && parentTurnId && activeDatasetId
      ? turns.find(
          (turn) =>
            turn.status === 'success' &&
            turn.envelope.metadata?.turn_id === parentTurnId &&
            readField(turn.envelope.metadata, 'dataset_version_id') === activeDatasetId,
        )
      : undefined
  const followupSuggestions =
    selectedTurn?.status === 'success'
      ? selectedTurn.envelope.metadata?.followup_suggestions
      : undefined

  const noActiveImport = effectiveActiveDataset.kind === 'none'
  const showConversationShell = turns.length > 0 || isReadOnly
  const showImportWelcomeBase =
    !capabilityError &&
    capabilities?.dataset === null &&
    turns.length === 0 &&
    conversationId === undefined &&
    !isReadOnly &&
    !isResuming &&
    !deferWelcomeForSelection &&
    !isRemoving &&
    !hasDraft &&
    notice === null
  const showImportWelcomeWithoutHeld = showImportWelcomeBase && submitScopeNotice === null
  const showImportWelcomeWithoutSubmitScope = showImportWelcomeBase && !heldDraft
  const showImportWelcome = showImportWelcomeWithoutHeld && !heldDraft
  showImportWelcomeRef.current = showImportWelcome
  showImportWelcomeWithoutHeldRef.current = showImportWelcomeWithoutHeld
  showImportWelcomeWithoutSubmitScopeRef.current = showImportWelcomeWithoutSubmitScope

  useLayoutEffect(() => {
    if (!handoffWelcomeFocus.current) return
    handoffWelcomeFocus.current = false
    if (showImportWelcome) welcomeCta.current?.focus()
  }, [showImportWelcome])
  const conversationSubtitle = isReadOnly
    ? readOnlySubtitle(conversationScope)
    : coverageText
      ? `Imported data · ${coverageText}`
      : null
  // A question dispatched before it failed may have been saved, so it is not called unsent.
  const heldLead = memory.current.heldDraftMaybeSent
    ? 'Your last question is still available. It may already be saved in History.'
    : 'Your unsent draft is still available.'
  // A guarded question is restored only onto an import Chat knows and shows.
  const restoreWait =
    heldDraft && memory.current.heldDraftGuarded && effectiveActiveDataset.kind !== 'active'
      ? effectiveActiveDataset.kind === 'none'
        ? 'No active import is loaded.'
        : effectiveActiveDataset.kind === 'loading' || shouldCheckLegacyStatus
          ? 'Checking the active import…'
          : 'Couldn’t check the active import.'
      : null
  const restoreWaitNote = restoreWait ? (
    <span className="tti-held-draft-wait">{restoreWait}</span>
  ) : null
  const readOnlyEarlierLead = memory.current.heldDraftMaybeSent
    ? 'Your earlier question is still available. It may already be saved in History.'
    : 'Your earlier draft is still available.'
  const readOnlyMessage = heldDraft
    ? hasTypedDraft
      ? `${readOnlyEarlierLead} ${
          draftMaybeSent
            ? 'Your newer question is also kept and may already be saved in History.'
            : 'Your newer draft is also kept.'
        } Choose Start new chat to review both.`
      : heldLead
    : conversationScope === 'earlier_import'
      ? 'This conversation belongs to an earlier import.'
      : conversationScope === 'no_active_import'
        ? 'No active import is loaded.'
        : conversationScope === 'unavailable'
          ? 'This conversation can no longer be updated.'
          : conversationScope === 'checking'
            ? 'Checking whether this conversation matches your active import…'
            : 'Could not verify whether this conversation matches your active import.'

  const activeDraftConflict =
    draftConflict && heldDraft && hasTypedDraft && !isReadOnly ? draftConflict : null
  const activeReadOnlyConflict =
    draftConflict && heldDraft && hasTypedDraft && isReadOnly ? draftConflict : null

  useLayoutEffect(() => {
    const conflict = activeDraftConflict ?? activeReadOnlyConflict
    if (!conflict) return
    const targetEl = activeDraftConflict ? heldDraftNoticeRef.current : readOnlyBarRef.current
    if (!targetEl) return
    suppressFocusReveal.current = true
    try {
      targetEl.focus({ preventScroll: true })
    } finally {
      suppressFocusReveal.current = false
    }
    revealConflictRegion(
      targetEl,
      activeDraftConflict ? composer.current?.form : null,
      activeDraftConflict ? composer.current : null,
    )
  }, [activeDraftConflict, activeReadOnlyConflict])

  const heldStatusId = `${heldNoticeId}-status`
  const heldDiscardScopeId = `${heldNoticeId}-discard-scope`
  const heldComposeNoteId = `${heldNoticeId}-compose-note`
  const readOnlyWaitId = `${heldNoticeId}-ro-wait`
  const readOnlyDiscardScopeId = `${heldNoticeId}-ro-discard-scope`
  const heldTitle = memory.current.heldDraftMaybeSent ? 'Earlier question' : 'Earlier draft'
  const heldNoticeStatus = hasTypedDraft
    ? memory.current.heldDraftMaybeSent
      ? 'Your earlier question is available once the question box is empty. It may already be saved in History.'
      : 'Your earlier draft is available once the question box is empty.'
    : heldLead
  const heldDiscardScope = memory.current.heldDraftMaybeSent
    ? 'Discard draft clears only the earlier question. The question box stays untouched.'
    : 'Discard draft clears only the earlier draft. The question box stays untouched.'
  const readOnlyDiscardScope = memory.current.heldDraftMaybeSent
    ? draftMaybeSent
      ? 'Discard draft clears only the earlier question (which may already be saved in History). Your newer question stays kept.'
      : 'Discard draft clears only the earlier question (which may already be saved in History). Your newer draft stays kept.'
    : draftMaybeSent
      ? 'Discard draft clears only the earlier draft. Your newer question stays kept.'
      : 'Discard draft clears only the earlier draft. Your newer draft stays kept.'
  const showComposeRestoreNote =
    isComposerComposing && !hasTypedDraft && !isLoading && !isRemoving && restoreWait === null
  const heldRestoreDescribedBy =
    hasTypedDraft || restoreWait !== null
      ? heldStatusId
      : showComposeRestoreNote
        ? heldComposeNoteId
        : undefined

  const heldDraftNotice = heldDraft ? (
    <div
      ref={heldDraftNoticeRef}
      tabIndex={activeDraftConflict ? -1 : undefined}
      data-dual={hasTypedDraft ? 'true' : undefined}
      className="tti-held-draft-notice"
    >
      <div className="tti-held-draft-body">
        <p className="tti-held-draft-eyebrow">{heldTitle}</p>
        <p role="status" id={heldStatusId} className="tti-held-draft-status">
          {heldNoticeStatus}
          {hasTypedDraft && draftMaybeSent
            ? ' The question in the box may already be saved in History.'
            : null}
          {restoreWaitNote}
        </p>
        {activeDraftConflict ? (
          <p role="alert" className="tti-held-draft-alert">
            {activeDraftConflict.kind === 'new'
              ? 'Didn’t start a new conversation. Choose Discard draft or clear the question box.'
              : 'Didn’t switch conversations. Choose Discard draft or clear the question box.'}
          </p>
        ) : null}
      </div>
      <div className="tti-held-draft-actions">
        <button
          type="button"
          disabled={
            isLoading || isRemoving || hasTypedDraft || isComposerComposing || restoreWait !== null
          }
          aria-describedby={heldRestoreDescribedBy}
          onClick={useHeldDraftInNewChat}
          className="tti-held-draft-restore min-h-11 max-w-full whitespace-normal"
        >
          Restore draft
        </button>
        <button
          type="button"
          disabled={isLoading || isRemoving}
          aria-describedby={hasTypedDraft ? heldDiscardScopeId : undefined}
          onClick={discardHeldDraft}
          className="tti-held-draft-discard min-h-11 max-w-full whitespace-normal"
        >
          Discard draft
        </button>
      </div>
      {hasTypedDraft ? (
        <p id={heldDiscardScopeId} className="tti-held-draft-scope">
          {heldDiscardScope}
        </p>
      ) : showComposeRestoreNote ? (
        <p id={heldComposeNoteId} className="tti-held-draft-scope">
          Finish composing in the question box to restore it.
        </p>
      ) : null}
    </div>
  ) : hasTypedDraft && draftMaybeSent ? (
    <div className="tti-held-draft-notice">
      <p role="status" className="tti-held-draft-status">
        The question in the box may already be saved in History.
      </p>
    </div>
  ) : null

  const renderedSelectionGeneration = selectionGeneration.current
  const canEditClarification =
    !isRemoving &&
    !deferWelcomeForSelection &&
    !isResuming &&
    !isLoading &&
    !isReadOnly &&
    parentTurn === null &&
    !heldDraft &&
    !hasDraft &&
    !memory.current.heldDraft &&
    !memory.current.draftDatasetId

  const questionInput = (
    <ChatInput
      key={draftGeneration}
      inputRef={composer}
      fillEmptyDraftRef={fillEmptyDraftRef}
      initialDraft={memory.current.draft}
      fitDraft={Boolean(memory.current.draftDatasetId)}
      onDraftRefit={scrollFocusedComposer}
      onDraftChange={handleDraftChange}
      onSubmit={handleComposerSubmit}
      onCancel={handleUserCancel}
      isLoading={isLoading}
      isRemoving={isRemoving}
      isFollowUp={turns.length > 0 && parentTurn !== null}
      submitDisabledReason={
        noActiveImport ? 'Import Apple Health data in Settings to ask questions.' : null
      }
      followupSuggestions={followupSuggestions}
      onSuggestionsReveal={scrollFocusedComposer}
    />
  )

  return (
    <div className="tti-chat-shell">
      {backendDown ? (
        <div className="mx-auto mb-2.5 w-full max-w-6xl sm:mb-4">
          <BackendDownBanner />
        </div>
      ) : null}
      <div
        className="tti-chat-grid mx-auto w-full max-w-6xl"
        onFocus={handleChatFocus}
        onBlur={(event) => {
          if (
            event.target instanceof HTMLTextAreaElement &&
            event.target === composer.current &&
            isComposerComposingRef.current
          ) {
            isComposerComposingRef.current = false
            setIsComposerComposing(false)
          }
        }}
        onCompositionStart={(event) => {
          if (event.target instanceof HTMLTextAreaElement && event.target === composer.current) {
            isComposerComposingRef.current = true
            setIsComposerComposing(true)
            invalidatePendingLoads()
          }
        }}
        onCompositionEnd={(event) => {
          if (event.target instanceof HTMLTextAreaElement && event.target === composer.current) {
            isComposerComposingRef.current = false
            setIsComposerComposing(false)
          }
        }}
      >
        <ConversationHistory
          open={historyOpen}
          onOpenChange={setHistoryOpen}
          activeConversationId={conversationId}
          listVersion={historyState.version}
          unverifiedIds={historyState.unverifiedIds}
          onRecentValidated={handleRecentValidated}
          onListResult={onListResult}
          onCancelResume={cancel}
          onNewConversation={handleNewConversation}
          onSelect={selectConversation}
          error={conversationError}
          onRemove={handleRemove}
          onRevealElement={handleRevealElement}
        />

        <section
          className="tti-chat-main min-w-0"
          data-follow-up={!isReadOnly && parentTurn ? true : undefined}
          aria-label="Chat"
        >
          {showImportWelcome ? (
            <ChatImportWelcome
              ctaRef={welcomeCta}
              onOpenSettings={onOpenSettings}
              privacyMode={privacyMode ?? null}
              privacyLabel={privacyLabel}
              hostedBlocked={hostedBlocked}
            />
          ) : !showConversationShell ? (
            <>
              <header className="space-y-1">
                <h2 className="min-w-0 text-[1.75rem] font-bold leading-[2.125rem] tracking-[-0.025em] text-[#171917]">
                  Ask a question
                </h2>
                {coverageText || privacyLabel ? (
                  <div className="tti-chat-meta flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs leading-4 text-[#5c615d]">
                    {coverageText ? (
                      <p className="min-w-0 tabular-nums">Imported data · {coverageText}</p>
                    ) : null}
                    {coverageText && privacyLabel ? (
                      <span aria-hidden="true" className="tti-chat-meta-sep text-[#b8b7af]">
                        ·
                      </span>
                    ) : null}
                    {privacyLabel ? (
                      <PrivacyBadge
                        label={privacyLabel}
                        isLocal={privacyMode === 'local_only' && !hostedBlocked}
                      />
                    ) : null}
                  </div>
                ) : null}
              </header>
              {resumeNotice}
              {submitScopeBanner}
              {capabilityError ? (
                <div className="text-sm text-[#5c615d]">
                  <p>Could not load available questions. You can still type a specific question.</p>
                  <button
                    type="button"
                    className="mt-1.5 inline-flex min-h-10 items-center rounded-md font-medium text-[#0f5c52] hover:underline"
                    onClick={() => setCapabilityRetry((value) => value + 1)}
                  >
                    Retry available questions
                  </button>
                </div>
              ) : capabilities ? (
                capabilities.dataset ? (
                  <SeedPrompts
                    onSelect={handleSeedSelect}
                    disabled={
                      isLoading ||
                      isRemoving ||
                      hasTypedDraft ||
                      isComposerComposing ||
                      Boolean(heldDraft)
                    }
                    metricStates={capabilities.quality.metric_states}
                    metricCoverage={capabilities.quality.metric_coverage}
                    workoutCount={capabilities.dataset.counts['workouts'] ?? 0}
                    coverageStart={capabilities.dataset.coverage_start}
                    coverageEnd={capabilities.dataset.coverage_end}
                  />
                ) : capabilities.dataset === null ? (
                  <div className="rounded-[14px] border border-[#e5e4de] bg-white p-5 text-sm leading-relaxed text-[#5c615d]">
                    <h3 className="text-base font-semibold text-[#171917]">
                      Import Apple Health data to get started
                    </h3>
                    <ol className="my-3 list-decimal space-y-1 pl-5 text-[#171917]">
                      <li>
                        Open Health on your iPhone, tap your profile and select{' '}
                        <strong>Export All Health Data</strong>.
                      </li>
                      <li>Transfer the ZIP to the computer running Talk to It.</li>
                      <li>
                        In Settings, choose the ZIP or an unpacked <code>export.xml</code>. To
                        include GPS routes, use the ZIP.
                      </li>
                    </ol>
                    <p>
                      Imported data is stored on the computer running Talk to It. Supported
                      questions work without a model.
                    </p>
                    {onOpenSettings ? (
                      <button
                        type="button"
                        className="mt-4 max-w-full rounded-[10px] bg-[#0f5c52] px-4 py-2.5 text-left font-medium text-white motion-safe:transition-colors hover:bg-[#0b4840]"
                        onClick={onOpenSettings}
                      >
                        Open Settings to import
                      </button>
                    ) : (
                      <a
                        className="mt-2 inline-flex min-h-10 items-center font-medium text-[#0f5c52] hover:underline"
                        href="?tab=settings"
                      >
                        Open Settings to import
                      </a>
                    )}
                  </div>
                ) : null
              ) : (
                <p role="status" className="text-xs text-[#666b66]">
                  Loading available questions…
                </p>
              )}
              <div className="tti-presubmit-composer space-y-2.5">
                {heldDraftNotice}
                {questionInput}
              </div>
            </>
          ) : (
            <header className="tti-chat-header-active space-y-0.5 pb-2 sm:space-y-1 sm:pb-3">
              <h2 className="min-w-0 text-[0.875rem] font-semibold leading-[1.125rem] tracking-[-0.01em] text-[#5c615d] sm:text-[1.75rem] sm:font-bold sm:leading-[2.125rem] sm:tracking-[-0.025em] sm:text-[#171917]">
                Conversation
              </h2>
              {conversationSubtitle || privacyLabel ? (
                <div className="tti-chat-meta flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs leading-4 text-[#5c615d]">
                  {conversationSubtitle ? (
                    <p className="min-w-0 tabular-nums">{conversationSubtitle}</p>
                  ) : null}
                  {conversationSubtitle && privacyLabel ? (
                    <span aria-hidden="true" className="tti-chat-meta-sep text-[#b8b7af]">
                      ·
                    </span>
                  ) : null}
                  {privacyLabel ? (
                    <PrivacyBadge
                      label={privacyLabel}
                      isLocal={privacyMode === 'local_only' && !hostedBlocked}
                    />
                  ) : null}
                </div>
              ) : null}
            </header>
          )}
          {showConversationShell ? (
            <div className="space-y-6">
              {isReadOnly && turns.length === 0 ? (
                <p className="text-sm text-[#5c615d]">No saved messages in this conversation.</p>
              ) : null}
              {turns.map((turn, index) => {
                const parentLink = parentLinks.get(turn.id)
                const isJumpTarget = activeReturnJump?.parentTurnKey === turn.id
                return (
                  <div
                    key={turn.id}
                    className={`relative flex min-w-0 flex-col gap-2 ${
                      index > 0 ? 'border-t border-[#ecebe6] pt-4 sm:pt-5' : ''
                    }`}
                  >
                    <div
                      ref={(node) => {
                        if (node) questionFrameRefs.current.set(turn.id, node)
                        else questionFrameRefs.current.delete(turn.id)
                      }}
                      data-parent-jump-target={isJumpTarget ? 'true' : undefined}
                      className={`rounded-xl scroll-mt-4 scroll-mb-40 ${
                        isJumpTarget
                          ? 'bg-[#edf5f3] px-3 py-2 ring-1 ring-[#0f5c52]/30'
                          : 'px-0 py-0'
                      }`}
                    >
                      <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1">
                        <p
                          ref={(node) => {
                            if (node) questionFocusRefs.current.set(turn.id, node)
                            else questionFocusRefs.current.delete(turn.id)
                          }}
                          tabIndex={-1}
                          className="min-w-0 flex-1 basis-[8rem] whitespace-pre-wrap rounded-md py-1 text-[1.0625rem] font-semibold leading-[1.375rem] tracking-[-0.015em] text-[#171917] [overflow-wrap:anywhere] focus:outline focus:outline-2 focus:outline-offset-2 focus:outline-[#0f5c52]"
                        >
                          {turn.question}
                        </p>
                        {turn.status === 'success' ? (
                          <button
                            type="button"
                            className="ml-auto inline-flex min-h-11 shrink-0 items-center gap-1 rounded-lg px-2 text-[0.8125rem] font-medium leading-[1.125rem] text-[#5c615d] motion-safe:transition-colors hover:bg-[#171917]/[0.04] hover:text-[#171917] active:bg-[#171917]/[0.08] focus-visible:outline-2 focus-visible:outline-[#0f5c52]"
                            onClick={() => toggleTurnDetails(turn.id)}
                            aria-expanded={turn.expanded}
                            aria-label={
                              turn.expanded ? 'Hide answer details' : 'Show answer details'
                            }
                          >
                            {turn.expanded ? 'Hide' : 'Show'}
                            <svg
                              aria-hidden="true"
                              viewBox="0 0 16 16"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="1.5"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                              className={
                                turn.expanded ? 'size-3.5 shrink-0 rotate-180' : 'size-3.5 shrink-0'
                              }
                            >
                              <path d="m4 6 4 4 4-4" />
                            </svg>
                          </button>
                        ) : null}
                      </div>
                      {parentLink || (isJumpTarget && activeReturnJump) ? (
                        <div className="mt-1 border-t border-[#ecebe6] pt-1">
                          <div className="tti-jump-links -mx-1.5 flex flex-wrap items-center gap-x-2 gap-y-1">
                            {parentLink ? (
                              <JumpContextButton
                                buttonRef={(node) => {
                                  if (node) parentLinkRefs.current.set(turn.id, node)
                                  else parentLinkRefs.current.delete(turn.id)
                                }}
                                direction="parent"
                                prefix={
                                  parentLink.duplicateQuestion
                                    ? `Follow-up to question ${parentLink.parentOrdinal}: `
                                    : 'Follow-up to: '
                                }
                                label={parentLink.label}
                                onClick={() => jumpToParent(turn.id, parentLink.parentTurnKey)}
                              />
                            ) : null}
                            {isJumpTarget && activeReturnJump ? (
                              <JumpContextButton
                                direction="back"
                                prefix={
                                  activeReturnJump.duplicateOriginQuestion
                                    ? `Back to follow-up (question ${activeReturnJump.originOrdinal}): `
                                    : 'Back to follow-up: '
                                }
                                label={activeReturnJump.originLabel}
                                onClick={() => returnToOrigin(activeReturnJump.originTurnKey)}
                              />
                            ) : null}
                          </div>
                        </div>
                      ) : null}
                    </div>
                    {turn.status === 'loading' ? (
                      <p role="status" className="text-sm text-[#5c615d]">
                        Thinking about your question…
                      </p>
                    ) : null}
                    {turn.status === 'pending' ? (
                      <p role="status" className="text-sm text-[#5c615d]">
                        This request is still in progress.
                      </p>
                    ) : null}
                    {turn.status === 'success' && turn.expanded
                      ? (() => {
                          const turnDatasetId = readField(
                            turn.envelope.metadata,
                            'dataset_version_id',
                          )
                          const disableWorkoutLinks =
                            isReadOnly ||
                            Boolean(
                              activeDatasetId && turnDatasetId && turnDatasetId !== activeDatasetId,
                            )
                          const clarificationDatasetId = canEditClarification
                            ? editableClarificationDatasetId(
                                turns,
                                turn,
                                conversationId,
                                effectiveActiveDataset,
                                conversationDataset,
                              )
                            : null
                          const answer = (
                            <TemplateDispatch envelope={turn.envelope}>
                              <div className="tti-answer-actions">
                                <AnswerActions
                                  envelope={turn.envelope}
                                  busy={isLoading || isRemoving}
                                  onFollowUp={
                                    isReadOnly
                                      ? undefined
                                      : (id) => handleFollowUp(id, turn.question)
                                  }
                                  onEditQuestion={
                                    clarificationDatasetId && conversationId
                                      ? () =>
                                          handleEditClarification(
                                            turn,
                                            conversationId,
                                            clarificationDatasetId,
                                            renderedSelectionGeneration,
                                          )
                                      : undefined
                                  }
                                  onReuseQuestion={
                                    conversationScope === 'earlier_import' &&
                                    !heldDraft &&
                                    turn.question.trim() !== ''
                                      ? () => reuseQuestionInNewChat(turn.question)
                                      : undefined
                                  }
                                />
                              </div>
                            </TemplateDispatch>
                          )
                          return disableWorkoutLinks ? (
                            <OpenWorkoutPreview.Provider value="disabled">
                              {answer}
                            </OpenWorkoutPreview.Provider>
                          ) : (
                            answer
                          )
                        })()
                      : null}
                    {turn.status === 'error' ? (
                      <div role="alert" className="flex min-w-0 flex-wrap items-center gap-3">
                        <p className="min-w-0 text-sm text-red-700">{turn.message}</p>
                        {!isReadOnly && !(turn.expectedDatasetId && conversationId) ? (
                          <button
                            type="button"
                            className="min-h-11 text-sm font-medium text-[#0f5c52] hover:underline disabled:opacity-50"
                            disabled={isLoading || isRemoving}
                            onClick={() => handleRetryTurn(turn)}
                          >
                            Retry
                          </button>
                        ) : null}
                      </div>
                    ) : null}
                    {index === turns.length - 1 ? (
                      /* Follow the pending composer to the bottom. For a tall answer, keep the
                         question in view and reserve space for the sticky desktop composer. */
                      <div
                        ref={transcriptEnd}
                        aria-hidden="true"
                        className={`pointer-events-none absolute inset-0 w-0 ${
                          turn.status === 'loading'
                            ? 'scroll-mb-[100dvh]'
                            : 'tti-transcript-end scroll-mb-4'
                        }`}
                      />
                    ) : null}
                  </div>
                )
              })}
            </div>
          ) : null}

          {showConversationShell ? (
            <div
              ref={composerBar}
              data-testid="composer-bar"
              className="tti-composer-bar scroll-mb-2 space-y-2"
            >
              {isReadOnly ? (
                <div
                  ref={readOnlyBarRef}
                  tabIndex={activeReadOnlyConflict ? -1 : undefined}
                  role="region"
                  aria-label="Read-only conversation"
                  className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-[14px] border border-[#e5e4de] bg-white px-3.5 py-2.5 text-sm text-[#5c615d] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#0f5c52] focus-visible:ring-offset-2"
                >
                  <div className="min-w-0 flex-1 basis-[min(12rem,100%)] space-y-1 leading-snug [overflow-wrap:anywhere]">
                    <p>
                      {readOnlyMessage}
                      {restoreWait ? (
                        <span id={readOnlyWaitId} role="status" className="block text-xs">
                          {restoreWait}
                        </span>
                      ) : null}
                    </p>
                    {heldDraft && hasTypedDraft ? (
                      <p id={readOnlyDiscardScopeId} className="text-xs text-[#5c615d]">
                        {readOnlyDiscardScope}
                      </p>
                    ) : null}
                    {activeReadOnlyConflict ? (
                      <p role="alert" className="text-xs font-medium text-amber-950">
                        To switch conversations, choose Discard draft (clears only the earlier one)
                        or Start new chat to review both.
                      </p>
                    ) : null}
                  </div>
                  <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
                    {heldDraft && !hasTypedDraft ? (
                      <button
                        type="button"
                        disabled={isRemoving || restoreWait !== null}
                        aria-describedby={restoreWait !== null ? readOnlyWaitId : undefined}
                        onClick={useHeldDraftInNewChat}
                        className={READ_ONLY_PRIMARY_ACTION}
                      >
                        Use draft in new chat
                      </button>
                    ) : null}
                    {heldDraft && restoreWait && !hasTypedDraft ? (
                      <button
                        type="button"
                        disabled={isRemoving}
                        onClick={discardHeldDraft}
                        className={READ_ONLY_SECONDARY_ACTION}
                      >
                        Discard draft
                      </button>
                    ) : null}
                    {conversationScope === 'no_active_import' ? (
                      onOpenSettings ? (
                        <button
                          type="button"
                          disabled={isRemoving}
                          onClick={onOpenSettings}
                          className={
                            heldDraft && !hasTypedDraft
                              ? READ_ONLY_SECONDARY_ACTION
                              : READ_ONLY_PRIMARY_ACTION
                          }
                        >
                          Open Settings to import
                        </button>
                      ) : (
                        <a
                          href="?tab=settings"
                          className={
                            heldDraft && !hasTypedDraft
                              ? READ_ONLY_SECONDARY_ACTION
                              : READ_ONLY_PRIMARY_ACTION
                          }
                        >
                          Open Settings to import
                        </a>
                      )
                    ) : null}
                    {conversationScope === 'unverified' && capabilityError ? (
                      <button
                        type="button"
                        disabled={isRemoving}
                        onClick={() => setCapabilityRetry((value) => value + 1)}
                        className={READ_ONLY_SECONDARY_ACTION}
                      >
                        Retry check
                      </button>
                    ) : null}
                    {!heldDraft || hasTypedDraft ? (
                      <button
                        type="button"
                        disabled={isRemoving}
                        onClick={() => openParkedOrEmptyNewChat(true)}
                        className={
                          conversationScope === 'no_active_import'
                            ? READ_ONLY_SECONDARY_ACTION
                            : READ_ONLY_PRIMARY_ACTION
                        }
                      >
                        Start new chat
                      </button>
                    ) : null}
                    {heldDraft && hasTypedDraft ? (
                      <button
                        type="button"
                        disabled={isRemoving}
                        aria-describedby={readOnlyDiscardScopeId}
                        onClick={discardHeldDraft}
                        className={READ_ONLY_SECONDARY_ACTION}
                      >
                        Discard draft
                      </button>
                    ) : null}
                  </div>
                </div>
              ) : (
                <>
                  {parentTurn ? (
                    <div className="flex items-center justify-between gap-2 rounded-[10px] border border-[#0f5c52]/15 bg-[#edf5f3] px-3 py-1 text-sm text-[#171917]">
                      <FollowUpContext key={parentTurn.id} question={parentTurn.question} />
                      <button
                        type="button"
                        className="min-h-11 shrink-0 font-medium text-[#0f5c52] hover:underline disabled:opacity-50"
                        disabled={isLoading || isRemoving}
                        onClick={() => {
                          invalidatePendingLoads()
                          setParentTurn(null)
                          memory.current.parentTurnId = null
                          composer.current?.focus()
                        }}
                      >
                        Clear
                      </button>
                    </div>
                  ) : null}
                  {resumeNotice}
                  {heldDraftNotice}
                  {questionInput}
                </>
              )}
            </div>
          ) : null}
        </section>
      </div>
    </div>
  )
}
