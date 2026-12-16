export const GESTURE_DEADBAND_PX = 6

export interface SvgPointerLike {
  readonly pointerId?: number
  readonly pointerType?: string
  readonly isPrimary?: boolean
  readonly button: number
  readonly buttons: number
  readonly clientX: number
  readonly clientY: number
  readonly target: EventTarget | null
  readonly currentTarget: SVGSVGElement
}

export interface SvgGesture {
  readonly pointerId: number
  readonly touch: boolean
  readonly startX: number
  readonly startY: number
  readonly hadButtons: boolean
  readonly originValue: number
  phase: 'pending' | 'dragging'
  captured: boolean
}

export interface GestureSlot {
  current: SvgGesture | null
}

function tryCapture(svg: SVGSVGElement, gesture: SvgGesture): void {
  if (typeof svg.setPointerCapture !== 'function') return
  gesture.captured = true
  try {
    svg.setPointerCapture(gesture.pointerId)
  } catch {
    gesture.captured = false
  }
}

function clear(slot: GestureSlot, svg: SVGSVGElement | null, release = true): boolean {
  const gesture = slot.current
  if (!gesture) return false
  const wasDragging = gesture.phase === 'dragging'
  const hadCapture = gesture.captured
  gesture.captured = false
  slot.current = null
  if (release && svg && hadCapture) {
    try {
      if (svg.hasPointerCapture?.(gesture.pointerId) !== false) {
        svg.releasePointerCapture?.(gesture.pointerId)
      }
    } catch {
      // Ignore release errors when pointer capture was already dropped.
    }
  }
  return wasDragging
}

export function beginSvgGesture(
  slot: GestureSlot,
  e: SvgPointerLike,
  immediateDrag: boolean,
  originValue = 0,
): 'ignore' | 'aborted-drag' | 'pending' | 'drag' {
  const touch = e.pointerType === 'touch'
  const active = slot.current

  if (e.isPrimary === false) {
    if (touch && active?.touch) {
      return clear(slot, e.currentTarget) ? 'aborted-drag' : 'ignore'
    }
    return 'ignore'
  }
  if (!touch && e.pointerType === 'mouse' && e.button !== 0) return 'ignore'
  if (!Number.isFinite(e.clientX) || !Number.isFinite(e.clientY)) return 'ignore'

  if (active) clear(slot, e.currentTarget)

  const gesture: SvgGesture = {
    pointerId: e.pointerId ?? 0,
    touch,
    startX: e.clientX,
    startY: e.clientY,
    hadButtons: (e.buttons & 1) === 1,
    originValue,
    phase: !touch && immediateDrag ? 'dragging' : 'pending',
    captured: false,
  }
  slot.current = gesture
  if (!touch) tryCapture(e.currentTarget, gesture)
  return gesture.phase === 'dragging' ? 'drag' : 'pending'
}

export function moveSvgGesture(
  slot: GestureSlot,
  e: SvgPointerLike,
  canHorizontalDrag: boolean,
): 'ignore' | 'ended-drag' | 'drag-start' | 'drag' {
  const gesture = slot.current
  if (!gesture || gesture.pointerId !== (e.pointerId ?? 0)) return 'ignore'

  if (!gesture.touch && e.pointerType === 'mouse' && gesture.hadButtons && (e.buttons & 1) === 0) {
    return clear(slot, e.currentTarget) ? 'ended-drag' : 'ignore'
  }
  if (!Number.isFinite(e.clientX) || !Number.isFinite(e.clientY)) return 'ignore'
  if (gesture.phase === 'dragging') return 'drag'

  const dx = e.clientX - gesture.startX
  const dy = e.clientY - gesture.startY
  const absX = Math.abs(dx)
  const absY = Math.abs(dy)

  if (gesture.touch) {
    if (!canHorizontalDrag) {
      if (Math.hypot(dx, dy) >= GESTURE_DEADBAND_PX) slot.current = null
      return 'ignore'
    }
    if (absY >= GESTURE_DEADBAND_PX && absY >= absX) {
      slot.current = null
      return 'ignore'
    }
    if (absX < GESTURE_DEADBAND_PX) return 'ignore'
    gesture.phase = 'dragging'
    tryCapture(e.currentTarget, gesture)
    return 'drag-start'
  }

  if (!canHorizontalDrag || absX < GESTURE_DEADBAND_PX || absX < absY) return 'ignore'
  gesture.phase = 'dragging'
  return 'drag-start'
}

export function endSvgGesture(
  slot: GestureSlot,
  e: SvgPointerLike,
): 'ignore' | 'ended-drag' | 'tap' {
  const gesture = slot.current
  if (!gesture || (e.pointerId !== undefined && gesture.pointerId !== e.pointerId)) return 'ignore'
  if (clear(slot, e.currentTarget)) return 'ended-drag'
  if (!gesture.touch) return 'tap'
  if (!Number.isFinite(e.clientX) || !Number.isFinite(e.clientY)) return 'ignore'
  return Math.hypot(e.clientX - gesture.startX, e.clientY - gesture.startY) < GESTURE_DEADBAND_PX
    ? 'tap'
    : 'ignore'
}

export function cancelSvgGesture(slot: GestureSlot, e: SvgPointerLike): boolean {
  const gesture = slot.current
  if (!gesture || (e.pointerId !== undefined && gesture.pointerId !== e.pointerId)) return false
  return clear(slot, e.currentTarget)
}

export function loseSvgGestureCapture(slot: GestureSlot, e: SvgPointerLike): boolean {
  const gesture = slot.current
  if (!gesture || (e.pointerId !== undefined && gesture.pointerId !== e.pointerId)) return false
  // Mobile browsers implicitly capture touch on nested SVG children (<path>, <text>, <use>).
  // Moving explicit capture to the parent <svg> dispatches a bubbling lostpointercapture from
  // that child; ignore descendant capture loss so the first horizontal move does not end drag.
  if (e.target !== null && e.target !== e.currentTarget) return false
  return clear(slot, null, false)
}

export function resetSvgGesture(slot: GestureSlot, svg: SVGSVGElement | null): boolean {
  return clear(slot, svg)
}
