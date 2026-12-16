import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { nearestSample, type PreparedRoute } from './route-projection'

// Fixed 20 s presentation duration: compressed GPX elapsed time when valid, else cumulative distance.
const TOUR_DURATION_MS = 20_000
const MAX_FRAME_DELTA_MS = 100
const REDUCED_MOTION_STEP_MS = 1_000
const END_EPSILON = 1e-9

function getTourBasis(prepared: PreparedRoute) {
  const series = prepared.elapsedSeconds ?? prepared.distances
  return { series, total: series[series.length - 1]! }
}

export function useRouteTour(prepared: PreparedRoute | null) {
  const canTour =
    prepared !== null &&
    prepared.distances.length > 1 &&
    Number.isFinite(prepared.totalDistance) &&
    prepared.totalDistance > 0

  const [state, setState] = useState({
    route: prepared,
    index: 0,
    playing: false,
    atEnd: false,
  })

  const current = state.route === prepared
  const selectedIndex = current ? state.index : 0
  const isPlaying = current && canTour && state.playing
  const isAtEnd = current && canTour && !isPlaying && state.atEnd
  // The ring can advance between measured points without rendering the route on each frame.
  const cursor = useRef({ progress: 0, index: 0 })
  const progressRingRef = useRef<SVGCircleElement>(null)
  const moveTo = useCallback((progress: number, index: number) => {
    const ring = progressRingRef.current
    if (ring) {
      ring.setAttribute('stroke-dashoffset', (1 - progress).toFixed(4))
      if (progress === 0 || cursor.current.progress === 0) {
        ring.setAttribute('stroke-opacity', progress > 0 ? '1' : '0')
      }
    }
    cursor.current.progress = progress
    cursor.current.index = index
  }, [])

  const pauseTour = useCallback(() => {
    setState((prev) => (prev.playing ? { ...prev, playing: false } : prev))
  }, [])

  const resetTour = useCallback(() => {
    moveTo(0, 0)
    setState({ route: prepared, index: 0, playing: false, atEnd: false })
  }, [prepared, moveTo])

  const selectManualSample = useCallback(
    (nextIndex: number) => {
      if (!prepared || !Number.isFinite(nextIndex)) return
      const last = prepared.distances.length - 1
      const clamped = Math.max(0, Math.min(Math.round(nextIndex), last))
      const { series, total } = getTourBasis(prepared)
      moveTo(canTour && total > 0 ? series[clamped]! / total : 0, clamped)
      setState({ route: prepared, index: clamped, playing: false, atEnd: clamped === last })
    },
    [prepared, canTour, moveTo],
  )

  const togglePlayPause = useCallback(() => {
    if (!prepared || !canTour) return
    if (isPlaying) return pauseTour()
    if (document.hidden || typeof requestAnimationFrame !== 'function') return
    if (isAtEnd) moveTo(0, 0)
    setState({ route: prepared, index: cursor.current.index, playing: true, atEnd: false })
  }, [prepared, canTour, isPlaying, isAtEnd, pauseTour, moveTo])

  useLayoutEffect(() => {
    if (!current) resetTour()
  }, [current, resetTour])

  useEffect(() => {
    if (!isPlaying || !prepared) return

    const { series, total } = getTourBasis(prepared)
    const last = series.length - 1
    const query = window.matchMedia?.('(prefers-reduced-motion: reduce)')

    let active = true
    let rafId: number
    let lastTimestamp: number | null = null
    let reducedElapsed = 0

    const onVisibility = () => {
      if (document.hidden || document.visibilityState === 'hidden') pauseTour()
    }
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('blur', pauseTour)
    query?.addEventListener('change', pauseTour)

    const tick = (timestamp: number) => {
      if (!active) return
      const delta = timestamp - (lastTimestamp ?? timestamp)
      lastTimestamp = timestamp
      let stepMs = Math.max(0, Math.min(delta, MAX_FRAME_DELTA_MS))
      if (query?.matches) {
        reducedElapsed += stepMs
        if (reducedElapsed < REDUCED_MOTION_STEP_MS) {
          rafId = requestAnimationFrame(tick)
          return
        }
        stepMs = REDUCED_MOTION_STEP_MS
        reducedElapsed -= stepMs
      }

      if (stepMs > 0) {
        const progress = cursor.current.progress + stepMs / TOUR_DURATION_MS
        // On a long final leg, the last sample can be nearest well before the tour ends.
        if (progress >= 1 - END_EPSILON) {
          moveTo(1, last)
          setState({ route: prepared, index: last, playing: false, atEnd: true })
          return
        }
        // Resuming within a group of coincident points must never rewind the selection.
        const prevIndex = cursor.current.index
        const nextIndex = Math.max(prevIndex, nearestSample(series, progress * total))
        moveTo(progress, nextIndex)
        if (nextIndex !== prevIndex) {
          setState((prev) =>
            prev.playing && prev.route === prepared ? { ...prev, index: nextIndex } : prev,
          )
        }
      }

      rafId = requestAnimationFrame(tick)
    }

    rafId = requestAnimationFrame(tick)

    return () => {
      active = false
      cancelAnimationFrame(rafId)
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('blur', pauseTour)
      query?.removeEventListener('change', pauseTour)
    }
  }, [isPlaying, prepared, pauseTour, moveTo])

  return {
    canTour,
    selectedIndex,
    isPlaying,
    isAtEnd,
    progressRingRef,
    togglePlayPause,
    resetTour,
    pauseTour,
    selectManualSample,
  }
}
