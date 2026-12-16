import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import {
  listConversations,
  renameConversation,
  restoreConversation,
  type Conversation,
} from '@/api/conversations'

type HistoryScope = 'recent' | 'archived'

interface ConversationHistoryProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  activeConversationId: string | undefined
  listVersion: number
  unverifiedIds?: ReadonlySet<string> | null
  onRecentValidated?: (listVersion: number) => void
  onListResult: (items: Conversation[] | null) => void | Promise<void>
  onCancelResume: () => void
  onNewConversation: () => void
  onSelect: (conversation: Conversation) => void | Promise<void>
  error: string | null
  onRemove: (id: string, kind: 'archive' | 'delete') => Promise<void>
  onRevealElement?: ((element: HTMLElement) => void) | undefined
}

const MAX_TITLE = 160
const DELETE_CONFIRM =
  'Permanently delete this local conversation? This cannot be undone. Your imported health data will not be affected.'
const INSET = 'focus-visible:outline-offset-[-2px]'
const BTN_ROW = `min-h-10 sm:min-h-8 rounded-md px-2 py-1 font-medium motion-safe:transition-colors ${INSET} disabled:opacity-50`
const RENAME_INIT = { title: '', error: null as string | null, saving: false }

const messageOf = (err: unknown, fallback: string) =>
  err instanceof Error && err.message ? err.message : fallback
const isVisible = (el: HTMLElement | null): el is HTMLElement =>
  Boolean(el && el.isConnected && window.getComputedStyle(el).display !== 'none')
const canReturnFocus = (container: HTMLElement | null) =>
  document.activeElement === document.body || container?.contains(document.activeElement) === true
const titleError = (trimmed: string, allowEmpty = false): string | null => {
  const len = Array.from(trimmed).length
  if (len === 0) return allowEmpty ? null : 'Enter a conversation title.'
  return len > MAX_TITLE
    ? `Title must be ${MAX_TITLE} characters or fewer (${len}/${MAX_TITLE}).`
    : null
}

/** Local conversation history sidebar with Recent/Archived scopes and on-demand row actions. */
export function ConversationHistory({
  open,
  onOpenChange,
  activeConversationId,
  listVersion,
  unverifiedIds,
  onRecentValidated,
  onListResult,
  onCancelResume,
  onNewConversation,
  onSelect,
  error,
  onRemove,
  onRevealElement,
}: ConversationHistoryProps) {
  const idPrefix = useId()
  const renameErrorId = `${idPrefix}-rename-error`

  const [scope, setScope] = useState<HistoryScope>('recent')
  const [search, setSearch] = useState('')
  const [conversations, setConversations] = useState<Conversation[] | null>(null)
  const [listError, setListError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [status, setStatus] = useState<string | null>(null)
  const [reloadCount, setReloadCount] = useState(0)
  const [expanded, setExpanded] = useState<{ id: string; mode: 'actions' | 'rename' } | null>(null)
  const [rename, setRename] = useState(RENAME_INIT)
  const [pendingIds, setPendingIds] = useState<ReadonlySet<string>>(() => new Set())

  const toggleRef = useRef<HTMLButtonElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const latestRecent = useRef(0)
  const activeScopeRef = useRef<HTMLButtonElement>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const expandedRef = useRef<HTMLElement | null>(null)
  const renameInputRef = useRef<HTMLInputElement>(null)
  const prevOpenRef = useRef(open)
  const isArchived = scope === 'archived'
  const hasSearch = search.trim().length > 0
  const recentListVersion = isArchived ? 0 : listVersion
  const expandedRowMissing =
    expanded !== null &&
    (Boolean(listError) ||
      (!isArchived && Boolean(unverifiedIds?.has(expanded.id))) ||
      (conversations !== null && !conversations.some((c) => c.id === expanded.id)))
  const expandedError = expanded?.mode === 'rename' ? rename.error : null

  // Opening Archived can replace the visible list while the initial Recent
  // request is still verifying the remembered chat.
  useEffect(() => {
    let current = true
    const recent = !isArchived && !hasSearch ? ++latestRecent.current : null
    const canResume = () => recent === latestRecent.current && toggleRef.current !== null
    const timer = window.setTimeout(
      async () => {
        if (!current && !canResume()) return
        try {
          const items = await listConversations(search, isArchived)
          if (!current && !canResume()) return
          if (
            !Array.isArray(items) ||
            items.some((c) => !c || typeof c.id !== 'string' || typeof c.title !== 'string')
          ) {
            throw new Error('Could not load conversations.')
          }
          const visible = items.filter(
            (c) => c.archived === undefined || Boolean(c.archived) === isArchived,
          )
          if (current) {
            setConversations(visible)
            setListError(null)
            if (!isArchived) onRecentValidated?.(recentListVersion)
          }
          if (canResume()) void onListResult(visible)
        } catch (err) {
          if (current) setListError(messageOf(err, 'Could not load conversations.'))
          if (canResume()) void onListResult(null)
        }
      },
      hasSearch ? 200 : 0,
    )
    return () => {
      current = false
      if (!canResume()) window.clearTimeout(timer)
    }
  }, [
    search,
    hasSearch,
    isArchived,
    recentListVersion,
    reloadCount,
    onListResult,
    onRecentValidated,
  ])

  useLayoutEffect(() => {
    const wasOpen = prevOpenRef.current
    prevOpenRef.current = open
    if (wasOpen && !open) {
      setExpanded(null)
      if (isVisible(toggleRef.current)) toggleRef.current.focus()
    }
  }, [open])

  useLayoutEffect(() => {
    const node = expandedRef.current
    if (!node) return
    node.scrollIntoView?.({ block: 'nearest' })
    onRevealElement?.(node)
  }, [expanded, expandedError, onRevealElement])

  useEffect(() => {
    if (!expandedRowMissing) return
    setExpanded(null)
    setRename(RENAME_INIT)
  }, [expandedRowMissing])

  const closeRowPanel = (returnFocus = false) => {
    setExpanded(null)
    setRename(RENAME_INIT)
    if (returnFocus && triggerRef.current?.isConnected) triggerRef.current.focus()
  }

  const selectScope = (next: HistoryScope) => {
    if (next === scope) return
    closeRowPanel()
    setScope(next)
    setConversations(null)
    setListError(null)
    setActionError(null)
    setStatus(null)
  }

  const openRename = (c: Conversation) => {
    setStatus(null)
    setExpanded({ id: c.id, mode: 'rename' })
    setRename({ title: c.title, error: null, saving: false })
  }

  const submitRename = async (id: string) => {
    const input = renameInputRef.current
    if (!input || rename.saving) return
    const title = rename.title.trim()
    const validationError = titleError(title)
    if (validationError) {
      setRename({ ...rename, error: validationError })
      input.focus()
      return
    }
    setRename({ ...rename, saving: true, error: null })
    try {
      await renameConversation(id, title)
    } catch {
      if (input.isConnected) {
        setRename({ ...rename, error: 'Could not save the new title. Try again.' })
        if (canReturnFocus(input.form)) input.focus()
      }
      return
    }
    // Saving can finish after the user has moved to another row or back to the composer.
    if (input.isConnected) {
      const returnFocus = canReturnFocus(input.form)
      // The renamed row can disappear from a filtered result.
      if (returnFocus && hasSearch) searchRef.current?.focus()
      closeRowPanel(returnFocus && !hasSearch)
    }
    setConversations(
      (rows) => rows?.map((row) => (row.id === id ? { ...row, title } : row)) ?? null,
    )
    setReloadCount((n) => n + 1)
  }

  const runMutation = async (
    button: HTMLButtonElement,
    id: string,
    kind: 'archive' | 'delete' | 'restore',
  ) => {
    if (pendingIds.has(id)) return
    if (kind === 'delete' && !window.confirm(DELETE_CONFIRM)) return
    const row = button.closest('li')
    setPendingIds((pending) => new Set(pending).add(id))
    setActionError(null)
    setStatus(null)
    try {
      if (kind === 'restore') await restoreConversation(id)
      else await onRemove(id, kind)
    } catch {
      if (row?.isConnected) setActionError(`Could not ${kind} this conversation. Try again.`)
      return
    } finally {
      setPendingIds((pending) => {
        const next = new Set(pending)
        next.delete(id)
        return next
      })
    }
    if (row?.isConnected) {
      if (kind === 'restore') setStatus('Restored to Recent.')
      if (canReturnFocus(row)) {
        const adjacent = row.nextElementSibling ?? row.previousElementSibling
        const next = adjacent?.querySelector<HTMLButtonElement>('button:not(:disabled)')
        const target = next ?? activeScopeRef.current
        target?.focus()
      }
    }
    // A scope round-trip can remount the old row while the request is pending.
    // Remove it before enabling controls, even if its replacement list is still loading.
    setExpanded((cur) => (cur?.id === id ? null : cur))
    setConversations((rows) => rows?.filter((r) => r.id !== id) ?? null)
    setReloadCount((n) => n + 1)
  }

  const handlePanelKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
    if (expanded && !expandedRowMissing) {
      event.preventDefault()
      event.stopPropagation()
      closeRowPanel(true)
    } else if (open && isVisible(toggleRef.current)) {
      event.preventDefault()
      event.stopPropagation()
      onOpenChange(false)
    }
  }

  const setExpandedNode = (node: HTMLElement | null) => {
    expandedRef.current = node
  }
  const emptyMessage = isArchived
    ? hasSearch
      ? 'No matching archived conversations.'
      : 'No archived conversations.'
    : hasSearch
      ? 'No matching conversations.'
      : 'Your conversations will appear here.'
  const displayedError = actionError ?? (isArchived ? null : error)

  const renderRow = (c: Conversation, index: number) => {
    const isBusy = pendingIds.has(c.id)
    if (isArchived) {
      return (
        <li key={c.id} className="flex flex-wrap items-center justify-between gap-2 py-1.5">
          <span
            title={c.title}
            className="min-w-0 flex-1 basis-[8rem] px-2 py-1 text-sm font-medium text-[#5c615d] [overflow-wrap:anywhere]"
          >
            {c.title}
          </span>
          <button
            type="button"
            aria-disabled={isBusy}
            aria-label={`Restore ${c.title}`}
            onClick={(event) => void runMutation(event.currentTarget, c.id, 'restore')}
            className={`min-h-10 sm:min-h-8 shrink-0 rounded-md border border-[#0f5c52]/20 bg-[#edf5f3] px-2.5 py-1 text-xs font-semibold text-[#0f5c52] motion-safe:transition-colors hover:border-[#0f5c52]/35 hover:bg-[#e1f0ec] ${INSET} aria-disabled:opacity-50`}
          >
            Restore
          </button>
        </li>
      )
    }
    const isUnverified = Boolean(unverifiedIds?.has(c.id))
    const isRowLocked = isBusy || isUnverified
    const isActions = !isUnverified && expanded?.id === c.id && expanded.mode === 'actions'
    const isRenaming = !isUnverified && expanded?.id === c.id && expanded.mode === 'rename'
    const panelId = `${idPrefix}-actions-${index}`
    return (
      <li key={c.id} className="py-1">
        <div className="flex items-start gap-1">
          <button
            type="button"
            title={c.title}
            disabled={isRowLocked}
            onClick={() => {
              closeRowPanel()
              setStatus(null)
              void onSelect(c)
            }}
            aria-current={activeConversationId === c.id ? 'true' : undefined}
            className={`min-h-9 min-w-0 flex-1 rounded-lg px-2 py-1.5 text-left text-sm font-medium text-[#171917] [overflow-wrap:anywhere] motion-safe:transition-colors hover:bg-[#f6f6f4] ${INSET} disabled:opacity-50 aria-[current=true]:bg-[#edf5f3] aria-[current=true]:text-[#0f5c52] aria-[current=true]:ring-1 aria-[current=true]:ring-inset aria-[current=true]:ring-[#0f5c52]/20`}
          >
            {c.title}
          </button>
          <button
            type="button"
            disabled={isRowLocked}
            aria-expanded={isActions}
            aria-controls={isActions ? panelId : undefined}
            aria-label={`Actions for ${c.title}`}
            onClick={(event) => {
              triggerRef.current = event.currentTarget
              setActionError(null)
              setExpanded(isActions ? null : { id: c.id, mode: 'actions' })
            }}
            className={`flex size-10 shrink-0 items-center justify-center rounded-lg text-[#666b66] motion-safe:transition-colors hover:bg-[#f6f6f4] hover:text-[#171917] sm:size-9 ${INSET} disabled:opacity-50 ${
              isActions ? 'bg-[#edf5f3] text-[#0f5c52] ring-1 ring-inset ring-[#0f5c52]/20' : ''
            }`}
          >
            <svg aria-hidden="true" viewBox="0 0 16 16" fill="currentColor" className="size-4">
              <circle cx="3.5" cy="8" r="1.25" />
              <circle cx="8" cy="8" r="1.25" />
              <circle cx="12.5" cy="8" r="1.25" />
            </svg>
          </button>
        </div>
        {isActions ? (
          <div
            ref={setExpandedNode}
            id={panelId}
            className="mt-1 flex scroll-my-1.5 flex-wrap items-center gap-1 rounded-lg border border-[#e5e4de] bg-[#f6f6f4] p-1 text-xs"
          >
            {(['Rename', 'Archive', 'Delete'] as const).map((label) => (
              <button
                key={label}
                type="button"
                disabled={isBusy}
                aria-label={`${label} ${c.title}`}
                onClick={(event) => {
                  if (label === 'Rename') openRename(c)
                  else
                    void runMutation(
                      event.currentTarget,
                      c.id,
                      label === 'Archive' ? 'archive' : 'delete',
                    )
                }}
                className={`${BTN_ROW} ${label === 'Delete' ? 'text-red-700 hover:bg-red-50 hover:text-red-800' : 'text-[#5c615d] hover:bg-white hover:text-[#0f5c52]'}`}
              >
                {label}
              </button>
            ))}
          </div>
        ) : null}
        {isRenaming ? (
          <form
            ref={setExpandedNode}
            noValidate
            className="mt-1.5 scroll-my-1.5 space-y-1.5 rounded-lg border border-[#0f5c52]/20 bg-[#edf5f3]/60 p-2 text-sm"
            onSubmit={(event) => {
              event.preventDefault()
              void submitRename(c.id)
            }}
          >
            <input
              ref={renameInputRef}
              autoFocus
              type="text"
              value={rename.title}
              readOnly={rename.saving}
              onChange={(e) => {
                const title = e.target.value
                setRename({ ...rename, title, error: titleError(title.trim(), true) })
              }}
              aria-label="New conversation title"
              aria-invalid={Boolean(rename.error)}
              aria-describedby={rename.error ? renameErrorId : undefined}
              className={`w-full rounded-lg border bg-white px-2.5 py-1.5 text-base text-[#171917] ${INSET} sm:text-sm ${
                rename.error
                  ? 'border-red-400 focus:border-red-600'
                  : 'border-[#e5e4de] focus:border-[#0f5c52]'
              }`}
            />
            {rename.error ? (
              <p id={renameErrorId} role="alert" className="text-xs leading-snug text-red-700">
                {rename.error}
              </p>
            ) : null}
            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              <button
                type="submit"
                disabled={rename.saving}
                className="min-h-10 sm:min-h-8 rounded-md bg-[#0f5c52] px-2.5 py-1 font-semibold text-white motion-safe:transition-colors hover:bg-[#0b4840] focus-visible:outline-offset-1 disabled:opacity-50"
              >
                Save
              </button>
              <button
                type="button"
                disabled={rename.saving}
                onClick={() => closeRowPanel(true)}
                className={`${BTN_ROW} text-[#5c615d] hover:bg-white hover:text-[#171917]`}
              >
                Cancel rename
              </button>
            </div>
          </form>
        ) : null}
      </li>
    )
  }

  return (
    <aside
      onKeyDown={handlePanelKeyDown}
      aria-label="Chat history"
      className="tti-chat-aside min-w-0"
    >
      <div className="tti-chat-aside-bar flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
        <h2 className="tti-chat-aside-heading hidden text-xs font-semibold uppercase tracking-[0.06em] text-[#666b66]">
          Conversations
        </h2>
        <button
          ref={toggleRef}
          type="button"
          aria-expanded={open}
          aria-controls="history"
          onClick={() => onOpenChange(!open)}
          className="tti-chat-history-toggle inline-flex max-w-full items-center gap-1.5 rounded-lg text-[0.8125rem] font-medium motion-safe:transition-colors"
        >
          <span>History</span>
          <svg
            aria-hidden="true"
            viewBox="0 0 16 16"
            className={open ? 'size-3.5 shrink-0 rotate-180' : 'size-3.5 shrink-0'}
          >
            <path
              d="m4 6 4 4 4-4"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </button>
        <button
          type="button"
          onClick={() => {
            closeRowPanel()
            setActionError(null)
            setStatus(null)
            onNewConversation()
          }}
          className="tti-new-conversation inline-flex max-w-full items-center justify-center gap-1.5 rounded-lg text-left text-[0.8125rem] font-medium leading-snug motion-safe:transition-colors sm:text-sm"
        >
          <svg aria-hidden="true" viewBox="0 0 16 16" className="size-3.5 shrink-0 sm:size-4">
            <path
              d="M8 2.5v11M2.5 8h11"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
            />
          </svg>
          <span className="min-w-0 break-words">New conversation</span>
        </button>
      </div>

      <div
        id="history"
        className={`tti-chat-history-panel space-y-2.5 ${open ? 'block' : 'hidden'}`}
      >
        <div
          role="group"
          aria-label="Conversation scope"
          className="flex flex-wrap rounded-lg border border-[#e5e4de] bg-[#f6f6f4] p-0.5"
        >
          {(['recent', 'archived'] as const).map((item) => {
            const active = scope === item
            return (
              <button
                key={item}
                ref={active ? activeScopeRef : undefined}
                type="button"
                aria-pressed={active}
                onClick={() => selectScope(item)}
                className={`min-h-10 sm:min-h-8 flex-1 rounded-md px-1 py-1 text-xs font-semibold motion-safe:transition-colors ${
                  active
                    ? 'bg-[#0f5c52] text-white'
                    : 'text-[#5c615d] hover:bg-white/80 hover:text-[#171917]'
                }`}
              >
                {item === 'recent' ? 'Recent' : 'Archived'}
              </button>
            )
          })}
        </div>

        <input
          ref={searchRef}
          type="search"
          value={search}
          onChange={(e) => {
            if (!isArchived && e.target.value.trim()) onCancelResume()
            closeRowPanel()
            setStatus(null)
            setConversations(null)
            setListError(null)
            setActionError(null)
            setSearch(e.target.value)
          }}
          aria-label="Search local conversations"
          placeholder="Search"
          className="w-full min-w-0 text-ellipsis rounded-lg border border-[#e5e4de] bg-[#f6f6f4] px-3 py-1.5 text-base text-[#171917] placeholder:text-[#666b66] focus:border-[#0f5c52] focus:bg-white sm:text-sm"
        />

        {status ? (
          <p role="status" className="px-1 text-xs font-medium text-[#0f5c52]">
            {status}
          </p>
        ) : null}

        {listError ? (
          <div
            role="alert"
            className="rounded-lg border border-red-200/80 bg-red-50/60 p-2.5 text-sm text-red-700"
          >
            <p>{listError}</p>
            <button
              type="button"
              className="mt-1.5 inline-flex min-h-10 items-center font-semibold text-[#0f5c52] hover:underline"
              onClick={() => {
                setListError(null)
                setConversations(null)
                setReloadCount((n) => n + 1)
              }}
            >
              Reload history
            </button>
          </div>
        ) : !conversations ? (
          <p role="status" className="px-1 text-sm text-[#666b66]">
            {isArchived ? 'Loading archived conversations…' : 'Loading history…'}
          </p>
        ) : conversations.length === 0 ? (
          <p className="px-1 text-sm text-[#666b66]">{emptyMessage}</p>
        ) : (
          <ul
            className="tti-chat-history-list max-h-[40dvh] divide-y divide-[#ecebe6] overflow-y-auto px-0.5 py-0.5"
            aria-label={isArchived ? 'Archived local conversations' : 'Local conversations'}
          >
            {conversations.map(renderRow)}
          </ul>
        )}
      </div>

      {displayedError ? (
        <p role="alert" className="mt-2 text-sm text-red-700">
          {displayedError}
        </p>
      ) : null}
    </aside>
  )
}
