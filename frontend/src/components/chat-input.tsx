import {
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import type { FollowupSuggestion } from '@/types/templates'

interface ChatInputProps {
  inputRef?: RefObject<HTMLTextAreaElement | null>
  fillEmptyDraftRef?: RefObject<((draft: string) => boolean) | null>
  initialDraft?: string
  onDraftChange?: (draft: string) => void
  onSubmit: (question: string) => void
  onCancel?: () => void
  isLoading: boolean
  isRemoving?: boolean
  isFollowUp?: boolean
  submitDisabledReason?: string | null
  /** Grow to show a prepared draft in full (up to 8 lines) instead of two rows. */
  fitDraft?: boolean
  onDraftRefit?: () => void
  followupSuggestions?: readonly FollowupSuggestion[] | undefined
  onSuggestionsReveal?: () => void
}

function fitDraftHeight(field: HTMLTextAreaElement): boolean {
  const previousHeight = Number.parseFloat(field.style.height) || field.clientHeight
  field.style.height = ''
  // The two-row height measured here caps growth at eight rows.
  const baseHeight = field.clientHeight
  const contentHeight = baseHeight > 0 ? field.scrollHeight : 0
  const nextHeight =
    contentHeight > baseHeight ? Math.min(contentHeight, baseHeight * 4) : baseHeight
  if (nextHeight > baseHeight) {
    field.style.height = `${nextHeight}px`
  }
  return nextHeight > previousHeight
}

/**
 * Mobile-first question composer with accessible submit and cancel actions.
 * Submits on Enter (without Shift or active IME composition) or button click,
 * and supports Escape cancellation while a request is in flight.
 */
export function ChatInput({
  initialDraft = '',
  onDraftChange,
  onSubmit,
  onCancel,
  isLoading,
  isRemoving = false,
  isFollowUp = false,
  submitDisabledReason = null,
  inputRef,
  fillEmptyDraftRef,
  fitDraft = false,
  onDraftRefit,
  followupSuggestions,
  onSuggestionsReveal,
}: ChatInputProps) {
  const [value, setValue] = useState(initialDraft)
  const [isComposing, setIsComposing] = useState(false)
  const isComposingRef = useRef(false)
  const pendingCaretRef = useRef<string | null>(null)
  const onDraftRefitRef = useRef(onDraftRefit)
  const localRef = useRef<HTMLTextAreaElement>(null)
  const fieldRef = inputRef ?? localRef
  const hintId = useId()
  const suggestionsHintId = useId()

  const trimmedValue = value.trim()
  const excess = Array.from(trimmedValue).length - 2000
  const submitBlocked = Boolean(submitDisabledReason)
  const canSubmit =
    !isLoading && !isRemoving && !submitBlocked && trimmedValue.length > 0 && excess <= 0
  const showSuggestions =
    !isLoading &&
    !isRemoving &&
    !isComposing &&
    value === '' &&
    Boolean(followupSuggestions?.length)

  useLayoutEffect(() => {
    if (showSuggestions) onSuggestionsReveal?.()
  }, [showSuggestions, onSuggestionsReveal])

  useLayoutEffect(() => {
    const pending = pendingCaretRef.current
    if (pending === null) return
    pendingCaretRef.current = null
    const field = fieldRef.current
    if (!field || !field.isConnected || field.disabled || value !== pending) return
    if (document.activeElement !== field) field.focus()
    field.setSelectionRange(value.length, value.length)
  }, [fieldRef, value])

  useImperativeHandle(fillEmptyDraftRef, () => (draft: string) => {
    const field = fieldRef.current
    if (
      !field ||
      !field.isConnected ||
      field.disabled ||
      isLoading ||
      isRemoving ||
      submitBlocked ||
      isComposingRef.current ||
      field.value !== '' ||
      value !== '' ||
      draft.trim() === ''
    ) {
      return false
    }
    pendingCaretRef.current = draft
    setValue(draft)
    onDraftChange?.(draft)
    field.focus()
    return true
  })

  useLayoutEffect(() => {
    onDraftRefitRef.current = onDraftRefit
  }, [onDraftRefit])

  useLayoutEffect(() => {
    const field = fieldRef.current
    if (!field || (!fitDraft && !field.style.height)) return
    if (fitDraft) fitDraftHeight(field)
    else field.style.height = ''
  }, [fieldRef, fitDraft, value])

  useLayoutEffect(() => {
    const field = fieldRef.current
    if (!field || !fitDraft) return

    let active = true
    let frameId: number | null = null
    const initialWidth = field.getBoundingClientRect().width
    let lastWidth = Number.isFinite(initialWidth) && initialWidth > 0 ? initialWidth : 0
    const changedWidth = (entry?: ResizeObserverEntry) => {
      if (!active || !field.isConnected || fieldRef.current !== field) return 0
      const w = entry?.borderBoxSize?.[0]?.inlineSize || field.getBoundingClientRect().width
      return Number.isFinite(w) && w > 0 && Math.abs(w - lastWidth) >= 1 ? w : 0
    }
    const scheduleRefit = (entry?: ResizeObserverEntry) => {
      if (frameId !== null || !changedWidth(entry)) return
      frameId = window.requestAnimationFrame(() => {
        frameId = null
        const nextWidth = changedWidth()
        if (!nextWidth) return
        lastWidth = nextWidth
        if (fitDraftHeight(field)) onDraftRefitRef.current?.()
      })
    }

    let detach: () => void
    if (typeof ResizeObserver === 'function') {
      const observer = new ResizeObserver((entries) => {
        const entry = entries.at(-1)
        if (!entry || entry.target === field) scheduleRefit(entry)
      })
      try {
        observer.observe(field, { box: 'border-box' })
      } catch {
        observer.observe(field)
      }
      detach = () => observer.disconnect()
    } else {
      const onResize = () => scheduleRefit()
      window.addEventListener('resize', onResize, { passive: true })
      detach = () => window.removeEventListener('resize', onResize)
    }
    return () => {
      active = false
      if (frameId !== null) window.cancelAnimationFrame(frameId)
      detach()
    }
  }, [fieldRef, fitDraft])

  useEffect(() => {
    if (!isLoading || !onCancel) return

    function handleWindowKeyDown(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return
      if (event.target instanceof HTMLInputElement) return
      event.preventDefault()
      onCancel?.()
    }

    window.addEventListener('keydown', handleWindowKeyDown)
    return () => window.removeEventListener('keydown', handleWindowKeyDown)
  }, [isLoading, onCancel])

  function isImeCompositionEvent(event: ReactKeyboardEvent<HTMLTextAreaElement>): boolean {
    return (
      isComposingRef.current ||
      event.nativeEvent.isComposing ||
      event.key === 'Process' ||
      event.keyCode === 229 ||
      event.nativeEvent.keyCode === 229
    )
  }

  function applySuggestion(suggestion: FollowupSuggestion) {
    if (isLoading || isRemoving || isComposingRef.current || value !== '') return
    setValue(suggestion)
    onDraftChange?.(suggestion)
    fieldRef.current?.focus()
  }

  function submitQuestion() {
    if (!canSubmit) return
    onSubmit(trimmedValue)
    setValue('')
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    submitQuestion()
  }

  function handleKeyDown(event: ReactKeyboardEvent<HTMLTextAreaElement>) {
    const composing = isImeCompositionEvent(event)

    if (event.key === 'Escape' && isLoading && !composing) {
      event.preventDefault()
      onCancel?.()
      return
    }

    if (event.key === 'Enter' && !event.shiftKey) {
      if (composing) return
      event.preventDefault()
      if (event.repeat) return
      submitQuestion()
    }
  }

  const isIdleKeyboardHint = !isRemoving && excess <= 0 && !isLoading && !submitDisabledReason

  return (
    <form onSubmit={handleSubmit} className="w-full min-w-0">
      <div className="tti-composer-surface w-full min-w-0 overflow-hidden rounded-[14px] border border-[#e5e4de] bg-white">
        <div className="tti-composer-row flex flex-wrap items-end gap-x-2 gap-y-2 px-3 py-2 sm:px-3.5 sm:py-2.5">
          <textarea
            ref={fieldRef}
            autoComplete="off"
            aria-describedby={showSuggestions ? `${hintId} ${suggestionsHintId}` : hintId}
            aria-invalid={excess > 0}
            rows={2}
            value={value}
            onChange={(event) => {
              const next = event.target.value
              setValue(next)
              onDraftChange?.(next)
            }}
            onCompositionStart={() => {
              isComposingRef.current = true
              setIsComposing(true)
            }}
            onCompositionEnd={() => {
              isComposingRef.current = false
              setIsComposing(false)
            }}
            onKeyDown={handleKeyDown}
            aria-label="Ask a question about your health data"
            placeholder={isFollowUp ? 'Ask a follow-up…' : 'Ask about your health data…'}
            disabled={isLoading || isRemoving}
            className="tti-question-input block min-h-[2.75rem] min-w-0 flex-1 basis-[min(12rem,100%)] scroll-my-2 resize-none bg-transparent py-1 text-base leading-[1.375] text-[#171917] placeholder:text-[#666b66] focus:outline-none focus-visible:outline-none disabled:cursor-not-allowed disabled:text-[#666b66]"
          />

          <div className="tti-composer-actions ml-auto flex min-w-0 max-w-full flex-wrap items-center justify-end gap-2">
            {isLoading ? (
              <button
                type="button"
                onClick={onCancel}
                className="inline-flex min-h-11 max-w-full items-center justify-center gap-1.5 whitespace-nowrap rounded-[10px] border border-[#e5e4de] bg-white px-3 py-1.5 text-sm font-medium text-[#171917] motion-safe:transition-colors hover:border-[#cfcec6] hover:bg-[#f6f6f4] active:bg-[#ecebe6] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0f5c52] focus-visible:ring-offset-1"
              >
                <svg
                  aria-hidden="true"
                  viewBox="0 0 16 16"
                  fill="none"
                  className="h-3.5 w-3.5 shrink-0"
                >
                  <path
                    d="M4.5 4.5 11.5 11.5M11.5 4.5 4.5 11.5"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinecap="round"
                  />
                </svg>
                <span>Cancel</span>
              </button>
            ) : null}

            <button
              type="submit"
              disabled={!canSubmit}
              className="tti-ask-button inline-flex min-h-11 max-w-full items-center justify-center gap-1.5 whitespace-nowrap rounded-[10px] bg-[#0f5c52] px-3.5 py-1.5 text-sm font-semibold text-white hover:bg-[#0b4840] active:enabled:bg-[#083831] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0f5c52] focus-visible:ring-offset-1 disabled:cursor-not-allowed disabled:bg-[#e8efed] disabled:text-[#4b6863] disabled:hover:bg-[#e8efed]"
            >
              {isLoading ? (
                <>
                  <svg
                    aria-hidden="true"
                    viewBox="0 0 16 16"
                    fill="none"
                    className="h-4 w-4 shrink-0 motion-safe:animate-spin"
                  >
                    <circle
                      cx="8"
                      cy="8"
                      r="6"
                      stroke="currentColor"
                      strokeOpacity="0.25"
                      strokeWidth="2"
                    />
                    <path
                      d="M14 8a6 6 0 0 0-6-6"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                    />
                  </svg>
                  <span>Thinking…</span>
                </>
              ) : (
                <>
                  <span>Ask</span>
                  <svg
                    aria-hidden="true"
                    viewBox="0 0 16 16"
                    fill="none"
                    className="tti-ask-arrow h-3.5 w-3.5 shrink-0"
                  >
                    <path
                      d="M3.5 8h9m0 0L8.75 4.25M12.5 8l-3.75 3.75"
                      stroke="currentColor"
                      strokeWidth="1.5"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                </>
              )}
            </button>
          </div>
        </div>

        {showSuggestions && followupSuggestions ? (
          <>
            <span id={suggestionsHintId} className="sr-only">
              Press Tab to choose an editable follow-up draft.
            </span>
            <div
              role="group"
              aria-label="Follow-up suggestions"
              className="flex flex-wrap items-center gap-1.5 border-t border-[#ecebe6] px-3 py-2 sm:px-3.5"
            >
              {followupSuggestions.map((suggestion) => (
                <button
                  key={suggestion}
                  type="button"
                  onClick={() => applySuggestion(suggestion)}
                  className="inline-flex min-h-11 max-w-full items-center whitespace-normal rounded-lg border border-[#e5e4de] bg-[#f6f6f4] px-2.5 py-1.5 text-left text-[0.8125rem] font-medium leading-tight text-[#171917] [overflow-wrap:anywhere] motion-safe:transition-colors hover:border-[#0f5c52]/30 hover:bg-[#edf5f3] hover:text-[#0f5c52] active:bg-[#e1f0ec] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0f5c52] focus-visible:ring-offset-1"
                >
                  {suggestion}
                </button>
              ))}
            </div>
          </>
        ) : null}
      </div>

      <p
        id={hintId}
        className={
          isIdleKeyboardHint
            ? 'tti-composer-hint-desktop px-1 text-xs leading-4 text-[#666b66]'
            : `mt-1.5 px-1 text-xs leading-snug [overflow-wrap:anywhere] ${
                excess > 0 ? 'font-medium text-red-800' : 'text-[#5c615d]'
              }`
        }
      >
        {isRemoving
          ? 'Updating conversation…'
          : excess > 0
            ? `Remove ${excess} more ${excess === 1 ? 'character' : 'characters'} to send.`
            : isLoading
              ? 'Press Esc or Cancel to stop'
              : (submitDisabledReason ?? 'Enter to send · Shift+Enter for a new line')}
      </p>
    </form>
  )
}
