import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from 'react'

const CONTROLS = 'button:not(:disabled), input:not(:disabled):not([type="hidden"])'

function measureSurfaceHeight(surfaceRef: RefObject<HTMLElement | null>): number {
  const measured = surfaceRef.current?.getBoundingClientRect().height ?? 0
  return Number.isFinite(measured) && measured > 0 ? Math.ceil(measured) : 0
}

export function useExpandedRouteModal({
  enabled,
  routeKey = null,
  surfaceRef,
  toggleButtonRef,
  scrollTargetRef,
}: {
  enabled: boolean
  routeKey?: unknown
  surfaceRef: RefObject<HTMLElement | null>
  toggleButtonRef: RefObject<HTMLButtonElement | null>
  scrollTargetRef?: RefObject<HTMLElement | null>
}) {
  const [modal, setModal] = useState<{ height: number; origin: unknown } | null>(null)
  const wasExpandedRef = useRef(false)
  const returnTargetRef = useRef<HTMLElement | null>(null)
  if (!enabled && modal !== null) setModal(null)
  else if (modal?.origin != null && modal.origin !== routeKey) {
    setModal({ height: modal.height, origin: null })
  }

  const isExpanded = enabled && modal !== null
  const placeholderHeight = isExpanded && modal.height > 0 ? modal.height : null
  const fromSection = isExpanded && modal.origin != null && modal.origin === routeKey

  function toggleExpanded() {
    if (!enabled) return
    if (modal !== null) return setModal(null)
    returnTargetRef.current = null
    setModal({ height: measureSurfaceHeight(surfaceRef), origin: null })
  }

  const expandFromSection = useCallback(
    (returnTarget: HTMLElement | null) => {
      if (!enabled || routeKey == null) return
      returnTargetRef.current = returnTarget
      const height = measureSurfaceHeight(surfaceRef)
      setModal((prev) => ({ height: prev?.height ?? height, origin: routeKey }))
    },
    [enabled, routeKey, surfaceRef],
  )

  useLayoutEffect(() => {
    if (!isExpanded) {
      if (!wasExpandedRef.current) return
      wasExpandedRef.current = false
      const ret = returnTargetRef.current
      returnTargetRef.current = null
      // Focus after React has restored selection, even when a tap never focused the trigger.
      const focusTarget = ret?.isConnected ? ret : toggleButtonRef.current
      if (focusTarget?.isConnected) focusTarget.focus({ preventScroll: true })
      return
    }
    const surface = surfaceRef.current
    if (!surface) return
    wasExpandedRef.current = true
    if (!fromSection) returnTargetRef.current = null

    const parentDialog = surface.closest('dialog')
    const root =
      document.scrollingElement instanceof HTMLElement
        ? document.scrollingElement
        : document.documentElement
    const targets = [root, parentDialog, scrollTargetRef?.current]
      .filter((el): el is HTMLElement => Boolean(el))
      .map((el) => ({
        el,
        overflow: el.style.overflow,
        top: el.scrollTop,
        left: el.scrollLeft,
      }))
    for (const { el } of targets) el.style.overflow = 'hidden'
    surface.scrollTop = surface.scrollLeft = 0
    const toggle = toggleButtonRef.current ?? surface
    toggle.focus({ preventScroll: true })

    const controls = () => Array.from(surface.querySelectorAll<HTMLElement>(CONTROLS))

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.altKey && !event.ctrlKey && !event.metaKey) {
        event.preventDefault()
        event.stopPropagation()
        return setModal(null)
      }
      if (event.key !== 'Tab') return
      const list = controls()
      const first = list[0] ?? surface
      const last = list.at(-1) ?? surface
      const boundary = event.shiftKey ? first : last
      const active = document.activeElement
      if (surface.contains(active) && active !== surface && active !== boundary) return
      event.preventDefault()
      // The target may be below the fold at large text sizes.
      const target = event.shiftKey ? last : first
      target.focus()
    }

    const onFocusIn = (event: FocusEvent) => {
      if (event.target instanceof Node && surface.contains(event.target)) return
      toggle.focus({ preventScroll: true })
    }

    const onParentCancel = (event: Event) => {
      if (event.target !== parentDialog) return
      event.preventDefault()
      event.stopPropagation()
      setModal(null)
    }

    document.addEventListener('keydown', onKeyDown, true)
    document.addEventListener('focusin', onFocusIn)
    if (parentDialog) document.addEventListener('cancel', onParentCancel, true)
    return () => {
      document.removeEventListener('keydown', onKeyDown, true)
      document.removeEventListener('focusin', onFocusIn)
      if (parentDialog) document.removeEventListener('cancel', onParentCancel, true)
      surface.scrollTop = surface.scrollLeft = 0
      for (const { el, overflow, top, left } of targets) {
        el.style.overflow = overflow
        if (el.isConnected) Object.assign(el, { scrollTop: top, scrollLeft: left })
      }
    }
  }, [isExpanded, fromSection, surfaceRef, toggleButtonRef, scrollTargetRef])

  return { isExpanded, placeholderHeight, fromSection, toggleExpanded, expandFromSection }
}
