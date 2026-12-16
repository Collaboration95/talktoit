import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from 'react'
import { DeferredView } from '@/components/deferred-content'
import { ChatView } from '@/components/chat-view'
import { BrandMark } from '@/components/brand-relief'
import { WorkoutPreview } from '@/components/workout-preview'
import { OpenWorkoutPreview, workoutLink, type WorkoutTarget } from '@/lib/workout-navigation'
import { decodeDashboardQuery } from '@/lib/dashboard-query'
import type { ChatMemory } from '@/lib/use-chat-resume'

const tabLoaders = {
  dashboard: () =>
    import('@/components/dashboard-view').then(({ DashboardView }) => ({ default: DashboardView })),
  diagnostics: () =>
    import('@/components/diagnostics-view').then(({ DiagnosticsView }) => ({
      default: DiagnosticsView,
    })),
  settings: () =>
    import('@/components/settings-view').then(({ SettingsView }) => ({ default: SettingsView })),
}

function TabFallback() {
  return (
    <div
      className="mx-auto flex min-h-64 max-w-4xl items-center justify-center px-4 py-6 text-[#5b615e]"
      data-testid="tab-loading"
      role="status"
    >
      Loading view…
    </div>
  )
}

const tabs = [
  { id: 'chat', label: 'Chat' },
  { id: 'dashboard', label: 'Dashboard' },
  { id: 'diagnostics', label: 'Diagnostics' },
  { id: 'settings', label: 'Settings' },
] as const
const NAV_LIST_ID = 'tti-app-nav-list'
const MODAL_ESCAPE_OWNER =
  'dialog[open], [aria-modal="true"]:not([hidden]), .route-explorer[data-expanded="true"]'
type Tab = (typeof tabs)[number]['id']
type NavFlow = 'disclosure' | 'row'
type PendingFocusTarget = 'menu' | 'active-tab' | null

/** Sync --tti-tabbar-footprint to the active fixed bottom tab bar height, or clear it. */
function syncTabbarFootprint(nav: HTMLElement) {
  const root = document.documentElement
  let nextFootprint = ''
  if (!root.dataset['ttiNavFlow'] && window.getComputedStyle(nav).position === 'fixed') {
    const navHeight = Math.ceil(nav.getBoundingClientRect().height)
    if (navHeight > 0) {
      nextFootprint = `${navHeight}px`
    }
  }
  const currentFootprint = root.style.getPropertyValue('--tti-tabbar-footprint')
  if (nextFootprint !== currentFootprint) {
    if (nextFootprint) {
      root.style.setProperty('--tti-tabbar-footprint', nextFootprint)
    } else {
      root.style.removeProperty('--tti-tabbar-footprint')
    }
  }
}

const NON_TEXT_INPUT_TYPES = new Set([
  'button',
  'checkbox',
  'color',
  'file',
  'hidden',
  'image',
  'radio',
  'range',
  'reset',
  'submit',
])

/** True when a text-entry control that can raise an on-screen keyboard holds focus. */
function isTextEntryFocused(): boolean {
  const active = document.activeElement
  if (!(active instanceof HTMLElement)) return false
  if (active.isContentEditable) return true
  if (active instanceof HTMLTextAreaElement) return !active.readOnly && !active.disabled
  if (active instanceof HTMLInputElement) {
    return !active.readOnly && !active.disabled && !NON_TEXT_INPUT_TYPES.has(active.type)
  }
  return false
}

function TabIcon({ id, active }: { id: Tab; active: boolean }) {
  const strokeWidth = active ? 2 : 1.65
  const activeFill = active ? 'currentColor' : 'none'
  const activeFillOpacity = active ? 0.14 : 0
  const knobFillOpacity = active ? 0.22 : 0

  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className="tti-app-nav-icon shrink-0"
    >
      {id === 'chat' ? (
        <>
          <path
            d="M5.25 4.75H18.75A2.25 2.25 0 0 1 21 7v7.75A2.25 2.25 0 0 1 18.75 17H9.75L5.5 20.25V17h-.25A2.25 2.25 0 0 1 3 14.75V7a2.25 2.25 0 0 1 2.25-2.25Z"
            fill={activeFill}
            fillOpacity={activeFillOpacity}
          />
          <path d="M8 9.5h8M8 12.75h5" />
        </>
      ) : id === 'dashboard' ? (
        <>
          <rect
            x="3.5"
            y="3.5"
            width="7.25"
            height="9.25"
            rx="2"
            fill={activeFill}
            fillOpacity={activeFillOpacity}
          />
          <rect
            x="13.25"
            y="3.5"
            width="7.25"
            height="5.25"
            rx="2"
            fill={activeFill}
            fillOpacity={activeFillOpacity}
          />
          <rect
            x="3.5"
            y="15.25"
            width="7.25"
            height="5.25"
            rx="2"
            fill={activeFill}
            fillOpacity={activeFillOpacity}
          />
          <rect
            x="13.25"
            y="11.25"
            width="7.25"
            height="9.25"
            rx="2"
            fill={activeFill}
            fillOpacity={activeFillOpacity}
          />
        </>
      ) : id === 'diagnostics' ? (
        <>
          {active ? (
            <path
              d="M6.75 12 9.25 5l4 14 2.75-9 1.25 2Z"
              fill="currentColor"
              fillOpacity={0.14}
              stroke="none"
            />
          ) : null}
          <path d="M3 12h3.75L9.25 5l4 14 2.75-9 1.25 2H21" />
        </>
      ) : (
        <>
          <path d="M4 7.5h3.75M12.75 7.5H20M4 16.5h7.75M16.75 16.5H20" />
          <circle cx="10.25" cy="7.5" r="2.5" fill={activeFill} fillOpacity={knobFillOpacity} />
          <circle cx="14.25" cy="16.5" r="2.5" fill={activeFill} fillOpacity={knobFillOpacity} />
        </>
      )}
    </svg>
  )
}

function MenuIcon() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      className="tti-app-nav-toggle-icon shrink-0"
    >
      <path d="M4 7h16M4 12h16M4 17h16" />
    </svg>
  )
}

function ChevronIcon() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      className="tti-app-nav-toggle-chevron shrink-0"
    >
      <path d="m6 9 6 6 6-6" />
    </svg>
  )
}

/** Resolve the top-level view from the URL on first load (backwards compatible). */
function initialTab(): Tab {
  const tab = new URLSearchParams(window.location.search).get('tab')
  if (tab === 'workouts' || tab === 'dashboard' || tab === 'overview') return 'dashboard'
  if (tab === 'diagnostics') return 'diagnostics'
  if (tab === 'settings') return 'settings'
  return 'chat'
}

/** Keep the URL tab in sync with the visible view without dropping dashboard state. */
function pushTab(tab: Tab) {
  const params = new URLSearchParams(window.location.search)
  params.set('tab', tab)
  params.delete('workout')
  params.delete('workout_fp')
  params.delete('workout_ds')
  window.history.pushState({}, '', `?${params.toString()}`)
}

/** Focus and scroll to #content on ordinary activation without adding a #content history entry. */
function skipToContent(event: MouseEvent<HTMLAnchorElement>) {
  if (
    event.defaultPrevented ||
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey
  ) {
    return
  }
  const target = document.getElementById('content')
  if (!target) return
  event.preventDefault()
  target.focus({ preventScroll: true })
  if (typeof target.scrollIntoView === 'function') {
    target.scrollIntoView({ block: 'start' })
  }
}

let previewEntries = 0

export function App() {
  // `entry` gives each preview navigation its own detail, so an earlier choice never carries over.
  const [{ tab, preview, entry }, setRoute] = useState<{
    tab: Tab
    preview?: WorkoutTarget
    entry?: number
  }>(() => ({ tab: initialTab() }))
  const [isDisclosure, setIsDisclosure] = useState(false)
  const [navOpen, setNavOpen] = useState(false)
  const chatMemory = useRef<ChatMemory>({ draft: '' })
  const navRef = useRef<HTMLElement>(null)
  const navListRef = useRef<HTMLDivElement>(null)
  const menuButtonRef = useRef<HTMLButtonElement>(null)
  const remProbeRef = useRef<HTMLSpanElement>(null)
  const committedDisclosure = useRef(false)
  const pendingNavScrollTop = useRef(false)
  const pendingFocusTarget = useRef<PendingFocusTarget>(null)

  // Keep mobile nav flow mode, reserved bottom space, and scroll-padding synced to the real
  // root font scale and rendered bottom tab bar height whenever fixed-bar layout is active.
  useLayoutEffect(() => {
    const nav = navRef.current
    if (!nav || typeof window === 'undefined') return

    const root = document.documentElement
    const remProbe = remProbeRef.current
    let disposed = false
    let frameId: number | null = null
    let lastWidth = 0
    let wasFixedPortrait = false

    const cancelPendingSync = () => {
      if (frameId === null) return
      if (typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(frameId)
      }
      frameId = null
    }

    const syncNavLayout = () => {
      cancelPendingSync()
      if (disposed || !nav.isConnected) return

      const width = window.innerWidth
      const height = window.innerHeight
      const rawFont = Number.parseFloat(window.getComputedStyle(root).fontSize)
      const fontSize = Number.isFinite(rawFont) && rawFont > 0 ? rawFont : 16

      let nextFlow: NavFlow | undefined
      if (width > 0 && width < 640) {
        const widthRem = width / fontSize
        const heightRem = height / fontSize
        const keyboardPortraitShrink =
          isTextEntryFocused() && (height >= width || (wasFixedPortrait && width === lastWidth))
        if (widthRem < 20) {
          nextFlow = 'disclosure'
        } else if (heightRem < 31 && !keyboardPortraitShrink) {
          nextFlow = 'row'
        }
      }

      if (width !== lastWidth) {
        wasFixedPortrait = !nextFlow && width > 0 && width < 640 && height >= width
      } else if (!nextFlow && width > 0 && width < 640 && height >= width) {
        wasFixedPortrait = true
      } else if (nextFlow) {
        wasFixedPortrait = false
      }
      lastWidth = width

      const currentFlow = root.dataset['ttiNavFlow']
      const nextDisclosure = nextFlow === 'disclosure'
      if (nextFlow !== currentFlow) {
        const active = document.activeElement
        if (nextDisclosure) {
          pendingFocusTarget.current =
            active && navListRef.current?.contains(active) ? 'menu' : null
        } else if (committedDisclosure.current) {
          pendingFocusTarget.current =
            active && active === menuButtonRef.current ? 'active-tab' : null
        }

        if (nextFlow) {
          root.dataset['ttiNavFlow'] = nextFlow
        } else {
          delete root.dataset['ttiNavFlow']
        }

        setIsDisclosure(nextDisclosure)
        if (!nextDisclosure) {
          setNavOpen(false)
        }
      }

      // Wait for React to commit the restored four-tab bar before measuring fixed height.
      if (!committedDisclosure.current || nextDisclosure) {
        syncTabbarFootprint(nav)
      }
    }

    const scheduleSync = () => {
      if (disposed || frameId !== null) return
      if (typeof window.requestAnimationFrame !== 'function') {
        syncNavLayout()
        return
      }
      frameId = window.requestAnimationFrame(() => {
        frameId = null
        if (disposed) return
        syncNavLayout()
      })
    }

    syncNavLayout()

    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(scheduleSync) : null
    observer?.observe(nav)
    if (remProbe) {
      observer?.observe(remProbe)
    }
    window.addEventListener('resize', syncNavLayout)

    return () => {
      disposed = true
      cancelPendingSync()
      observer?.disconnect()
      window.removeEventListener('resize', syncNavLayout)
      delete root.dataset['ttiNavFlow']
      root.style.removeProperty('--tti-tabbar-footprint')
    }
  }, [])

  // Sync post-commit tab bar footprint and keep keyboard focus on a visible control.
  useLayoutEffect(() => {
    const prevDisclosure = committedDisclosure.current
    committedDisclosure.current = isDisclosure

    if (prevDisclosure && !isDisclosure && navRef.current?.isConnected) {
      syncTabbarFootprint(navRef.current)
    }

    const target = pendingFocusTarget.current
    pendingFocusTarget.current = null
    if (target === 'menu' && isDisclosure) {
      menuButtonRef.current?.focus({ preventScroll: true })
      return
    }
    if (target === 'active-tab' && !isDisclosure) {
      navListRef.current
        ?.querySelector<HTMLButtonElement>('[aria-current="page"]')
        ?.focus({ preventScroll: true })
      return
    }
    if (isDisclosure && !navOpen) {
      const active = document.activeElement
      if (active && navListRef.current?.contains(active)) {
        menuButtonRef.current?.focus({ preventScroll: true })
      }
    }
  }, [isDisclosure, navOpen])

  // Escape closes the expanded disclosure unless a modal or expanded Route Explorer owns it.
  useEffect(() => {
    if (!isDisclosure || !navOpen) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        event.defaultPrevented ||
        event.isComposing ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey
      ) {
        return
      }
      if (document.querySelector(MODAL_ESCAPE_OWNER)) return
      const active = document.activeElement
      const inNav = Boolean(active && navRef.current?.contains(active))
      const onDocument = !active || active === document.body || active === document.documentElement
      if (!inNav && !onDocument) return
      event.preventDefault()
      menuButtonRef.current?.focus({ preventScroll: true })
      setNavOpen(false)
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [isDisclosure, navOpen])

  // Explicit main nav switches start the newly selected tab at the top when scrolled,
  // without forcing scroll at top or interfering with history and programmatic actions.
  useLayoutEffect(() => {
    if (!pendingNavScrollTop.current) return
    pendingNavScrollTop.current = false
    const scrolled =
      window.scrollY > 0 ||
      window.scrollX > 0 ||
      document.documentElement.scrollTop > 0 ||
      document.documentElement.scrollLeft > 0
    if (scrolled && typeof window.scrollTo === 'function') {
      window.scrollTo(0, 0)
    }
  }, [tab])

  // Browser Back/Forward re-navigates the URL tab; re-derive the view from the
  // query string so the address bar and the visible tab never diverge.
  useEffect(() => {
    const onPopState = (event: PopStateEvent) => {
      pendingNavScrollTop.current = false
      const active = document.activeElement
      if (active && navListRef.current?.contains(active) && menuButtonRef.current) {
        menuButtonRef.current.focus({ preventScroll: true })
      }
      setNavOpen(false)
      const next = initialTab()
      const { selectedWorkout, selectedWorkoutFingerprint, selectedWorkoutDataset } =
        decodeDashboardQuery(window.location.search)
      const target =
        event.state?.workoutPreview === true &&
        next === 'dashboard' &&
        selectedWorkout &&
        selectedWorkoutFingerprint
          ? {
              workoutId: selectedWorkout,
              fingerprint: selectedWorkoutFingerprint,
              ...(selectedWorkoutDataset ? { dataset: selectedWorkoutDataset } : {}),
            }
          : null
      // Forward can reopen a preview over its original, still-mounted conversation.
      // Reloads and independently opened links always get a standalone detail page.
      setRoute((current) =>
        target && current.tab === 'chat'
          ? { tab: 'chat', preview: target, entry: ++previewEntries }
          : { tab: next },
      )
    }
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [])

  const closeDisclosure = (restoreFocus = false) => {
    const active = document.activeElement
    const focusInList = Boolean(active && navListRef.current?.contains(active))
    if (restoreFocus || focusInList) {
      menuButtonRef.current?.focus({ preventScroll: true })
    }
    setNavOpen(false)
  }

  const selectTab = (next: Tab, fromMainNav = false) => {
    if (isDisclosure && navOpen) {
      closeDisclosure(fromMainNav)
    }
    if (next === tab) return
    pendingNavScrollTop.current = fromMainNav
    pushTab(next)
    setRoute({ tab: next })
  }

  const openWorkout = (target: WorkoutTarget) => {
    if (isDisclosure && navOpen) {
      closeDisclosure()
    }
    pendingNavScrollTop.current = false
    window.history.pushState({ workoutPreview: true }, '', workoutLink(target))
    setRoute({ tab: 'chat', preview: target, entry: ++previewEntries })
  }

  // Chat keeps only this memory while another tab is open. A prepared draft may use it only
  // when there is no draft, held draft, failed question, chat to reopen or follow-up to replace.
  const chatIsEmpty = () => {
    const { draft, heldDraft, openQuestion, conversationId, parentTurnId } = chatMemory.current
    return draft === '' && !heldDraft && !openQuestion && !conversationId && !parentTurnId
  }
  const draftInChat = (question: string, datasetId: string) => {
    if (!chatIsEmpty()) return
    chatMemory.current = { draft: question, draftDatasetId: datasetId, focusDraft: true }
    selectTab('chat')
  }

  return (
    <div className="tti-app-shell text-[#181a19] antialiased">
      <a
        href="#content"
        onClick={skipToContent}
        className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:max-w-[calc(100%-2rem)] focus:rounded-lg focus:bg-[#fcfcfa] focus:px-3.5 focus:py-2.5 focus:text-sm focus:font-medium focus:text-[#181a19] focus:shadow-md focus:ring-1 focus:ring-[#181a19]/10"
      >
        Skip to content
      </a>
      <header className="tti-app-header">
        <div className="tti-app-header-inner mx-auto max-w-6xl">
          <div className="tti-app-brand flex min-w-0 max-w-full flex-wrap items-center gap-x-2.5 gap-y-1">
            <div className="flex min-w-0 max-w-full items-center gap-2">
              <BrandMark className="tti-app-brand-mark size-7 shrink-0" />
              <h1 className="tti-app-title min-w-0 text-[1.0625rem] font-semibold tracking-[-0.022em] text-[#181a19] [overflow-wrap:anywhere]">
                Talk to It
              </h1>
            </div>
            <span className="tti-app-tagline min-w-0 border-l border-[#181a19]/10 pl-2.5 text-[0.8125rem] leading-snug text-[#5b615e] [overflow-wrap:anywhere]">
              Apple Health explorer
            </span>
          </div>
          <nav ref={navRef} aria-label="Main" className="tti-app-nav">
            {isDisclosure ? (
              <button
                ref={menuButtonRef}
                type="button"
                aria-expanded={navOpen}
                aria-controls={NAV_LIST_ID}
                onClick={() => {
                  if (navOpen) {
                    closeDisclosure()
                  } else {
                    setNavOpen(true)
                  }
                }}
                className="tti-app-nav-toggle"
              >
                <span className="tti-app-nav-toggle-lead">
                  <MenuIcon />
                  <span className="tti-app-nav-toggle-label">Menu</span>
                </span>
                <ChevronIcon />
              </button>
            ) : null}
            <div
              ref={navListRef}
              id={NAV_LIST_ID}
              className="tti-app-nav-list"
              hidden={isDisclosure && !navOpen}
            >
              {tabs.map(({ id, label }) => {
                const active = tab === id
                return (
                  <button
                    key={id}
                    type="button"
                    onClick={() => selectTab(id, true)}
                    aria-current={active ? 'page' : undefined}
                    data-active={active ? 'true' : undefined}
                    className="tti-app-nav-item"
                  >
                    <TabIcon id={id} active={active} />
                    <span className="tti-app-nav-label">{label}</span>
                  </button>
                )
              })}
            </div>
          </nav>
        </div>
      </header>
      <main
        id="content"
        tabIndex={-1}
        className={
          tab === 'chat'
            ? 'flex flex-1 flex-col'
            : tab === 'settings' || tab === 'diagnostics'
              ? 'mx-auto w-full max-w-4xl px-4 py-4 sm:px-6 sm:py-6'
              : 'w-full'
        }
      >
        {tab === 'chat' ? (
          <OpenWorkoutPreview.Provider value={openWorkout}>
            <ChatView onOpenSettings={() => selectTab('settings')} memory={chatMemory} />
            {preview ? (
              <WorkoutPreview
                key={entry}
                {...preview}
                onClose={() => window.history.back()}
                onShowList={() => {
                  if (isDisclosure && navOpen) {
                    closeDisclosure()
                  }
                  pendingNavScrollTop.current = false
                  window.history.replaceState({}, '', '?tab=workouts')
                  setRoute({ tab: 'dashboard' })
                }}
              />
            ) : null}
          </OpenWorkoutPreview.Provider>
        ) : tab === 'dashboard' ? (
          <DeferredView
            load={tabLoaders.dashboard}
            componentProps={chatIsEmpty() ? { onDraftInChat: draftInChat } : {}}
            pending={<TabFallback />}
          />
        ) : (
          <DeferredView load={tabLoaders[tab]} componentProps={{}} pending={<TabFallback />} />
        )}
      </main>
      <span ref={remProbeRef} aria-hidden="true" className="tti-app-rem-probe" />
    </div>
  )
}
