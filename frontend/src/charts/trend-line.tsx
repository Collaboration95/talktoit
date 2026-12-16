import { memo, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent, PointerEvent } from 'react'
import type { TrendPoint } from '@/types/templates'
import { formatChartBucketFullDate } from '@/lib/format'
import {
  drawTrendCanvas,
  findNearestIndex,
  prepareTrend,
  trendCanvasHeight,
} from '@/charts/trend-canvas'
import type { TrendAxisOptions } from '@/charts/trend-canvas'
import { ReadoutValue } from '@/charts/readout-value'
import '@/templates/answer-surface.css'
import './trend-line.css'
import {
  formatReadout,
  isMeasuredValue,
  readoutOptionsForMetric,
  spokenReadoutValue,
  type DashboardTrendMetric,
} from '@/charts/trend-readout'

export interface TrendPresentation {
  /** Optional requested range label displayed beside the chart title. */
  periodLabel?: string
  /** Optional contextual accessible note displayed below the chart and linked to the slider. */
  note?: string
  /** Optional date label override for readout, aria-valuetext, and table rows. */
  formatDateLabel?: (index: number) => string | null
  /** Optional x-axis tick label override (`compact` falls back on narrow plots). */
  formatAxisLabel?: (index: number, includeYear: boolean, compact?: boolean) => string | null
  /** Optional override for whether the x-axis needs year suffixes (e.g. clipped year crossings). */
  includeYear?: boolean
  /** Optional value formatter (e.g. sleep hours as `7 h 30 min`, or per-bucket logged counts). */
  formatValue?: (value: number | null, missing?: string, index?: number) => string
  /** Optional Chat-scoped secondary line per point (e.g. sleep record-start day counts). */
  formatDetail?: (index: number) => string | null
  /** Optional Chat-scoped CSS layout mode & worst-case reserved readout strings. */
  chatLayout?: {
    reserveDate?: string
    reserveValue?: string
    reserveDetail?: string
    /** When provided, the caller renders the visible title/range header above TrendLine. */
    externalHeaderId?: string | undefined
    /** Optional caller-rendered description element IDs linked to the chart slider. */
    externalDescribedBy?: string | undefined
    /** Optional caller hook notified when TrendLine owns the adjacent hours unit label. */
    onPlotUnitMount?: ((mounted: boolean) => void) | undefined
  }
  /** Optional Dashboard-scoped layout hint for mixed partial/full week date stability. */
  dashboardLayout?: {
    reserveDateHeight?: boolean
  }
}

export interface TrendLineProps {
  series: TrendPoint[]
  metricLabel: string
  metricUnit: string
  title: string
  dashboardMetric?: DashboardTrendMetric | undefined
  presentation?: TrendPresentation | undefined
}

const readDpr = () => Math.max(1, Math.min(window.devicePixelRatio || 1, 3))
const measureWidth = (node: HTMLElement) =>
  Math.round(node.clientWidth || node.getBoundingClientRect().width)

const readRootFontSize = () => {
  if (typeof window === 'undefined' || typeof document === 'undefined') return 16
  const raw = Number.parseFloat(window.getComputedStyle(document.documentElement).fontSize)
  return Number.isFinite(raw) && raw > 0 ? Math.round(raw * 100) / 100 : 16
}

type PointerPos = { x: number; y: number }
type TouchGesture = {
  id: number
  x: number
  y: number
  rect: DOMRect
  gestureVersion: number
  scrubbing: boolean
}

const TOUCH_SCRUB_PX = 8
const TOUCH_HORIZONTAL_RATIO = 1.15
const TOUCH_RECT_TOLERANCE_PX = 0.5
const RECT_KEYS = ['top', 'left', 'width', 'height'] as const

const pointerScroll = {
  refs: 0,
  lastPos: null as PointerPos | null,
  scrolled: false,
  gestureVersion: 0,
  ignoredEvent: null as Event | null,
}

const isStationaryCoords = (prev: PointerPos, x: number, y: number) =>
  Math.abs(x - prev.x) < 1 && Math.abs(y - prev.y) < 1

const isMotionlessMouseHover = (e: {
  type: string
  pointerType?: string
  buttons?: number
  movementX?: number
  movementY?: number
}) =>
  e.type === 'pointermove' &&
  (!e.pointerType || e.pointerType === 'mouse') &&
  (e.buttons || 0) === 0 &&
  (e.movementX || 0) === 0 &&
  (e.movementY || 0) === 0

const finiteXY = (e: { clientX: number; clientY: number }) =>
  Number.isFinite(e.clientX) && Number.isFinite(e.clientY)
const inRect = (r: DOMRect, x: number, y: number) =>
  x >= r.left && x <= r.right && y >= r.top && y <= r.bottom
const classifyPendingTouch = (g: TouchGesture, r: DOMRect, x: number, y: number) => {
  if (
    y < r.top ||
    y > r.bottom ||
    RECT_KEYS.some((k) => Math.abs(r[k] - g.rect[k]) > TOUCH_RECT_TOLERANCE_PX)
  ) {
    return 'reject'
  }
  const dx = Math.abs(x - g.x)
  const dy = Math.abs(y - g.y)
  if (dx >= TOUCH_SCRUB_PX && dx > dy * TOUCH_HORIZONTAL_RATIO) return 'scrub'
  return dx * dx + dy * dy >= TOUCH_SCRUB_PX ** 2 && dx <= dy * TOUCH_HORIZONTAL_RATIO
    ? 'reject'
    : 'pending'
}

function onWindowPointerMove(e: globalThis.PointerEvent) {
  if (e.isPrimary === false) return
  if (!Number.isFinite(e.clientX) || !Number.isFinite(e.clientY)) return
  if (
    pointerScroll.scrolled &&
    pointerScroll.lastPos !== null &&
    isMotionlessMouseHover(e) &&
    isStationaryCoords(pointerScroll.lastPos, e.clientX, e.clientY)
  ) {
    pointerScroll.ignoredEvent = e
    return
  }
  pointerScroll.ignoredEvent = null
  pointerScroll.scrolled = false
  pointerScroll.lastPos = { x: e.clientX, y: e.clientY }
}

function onWindowPointerPress(e: globalThis.PointerEvent) {
  if (e.isPrimary === false) {
    if (e.type === 'pointerdown' && e.pointerType === 'touch') {
      pointerScroll.gestureVersion += 1
    }
    return
  }
  if (!Number.isFinite(e.clientX) || !Number.isFinite(e.clientY)) return
  pointerScroll.ignoredEvent = null
  pointerScroll.scrolled = false
  pointerScroll.lastPos = { x: e.clientX, y: e.clientY }
}

function onWindowWheel(e: WheelEvent) {
  if (!Number.isFinite(e.clientX) || !Number.isFinite(e.clientY)) return
  if (e.clientX === 0 && e.clientY === 0) return
  if (
    pointerScroll.lastPos === null ||
    !isStationaryCoords(pointerScroll.lastPos, e.clientX, e.clientY)
  ) {
    pointerScroll.lastPos = { x: e.clientX, y: e.clientY }
  }
}

function onWindowScroll() {
  pointerScroll.ignoredEvent = null
  pointerScroll.gestureVersion += 1
  if (pointerScroll.lastPos !== null) {
    pointerScroll.scrolled = true
  }
}

function subscribePointerScroll(): () => void {
  if (pointerScroll.refs === 0) {
    const opts = { capture: true, passive: true } as const
    window.addEventListener('pointermove', onWindowPointerMove, opts)
    window.addEventListener('pointerdown', onWindowPointerPress, opts)
    window.addEventListener('pointerup', onWindowPointerPress, opts)
    window.addEventListener('wheel', onWindowWheel, opts)
    window.addEventListener('scroll', onWindowScroll, opts)
  }
  pointerScroll.refs += 1
  return () => {
    pointerScroll.refs = Math.max(0, pointerScroll.refs - 1)
    if (pointerScroll.refs === 0) {
      window.removeEventListener('pointermove', onWindowPointerMove, true)
      window.removeEventListener('pointerdown', onWindowPointerPress, true)
      window.removeEventListener('pointerup', onWindowPointerPress, true)
      window.removeEventListener('wheel', onWindowWheel, true)
      window.removeEventListener('scroll', onWindowScroll, true)
      pointerScroll.lastPos = null
      pointerScroll.scrolled = false
      pointerScroll.ignoredEvent = null
    }
  }
}

const PARTIAL_WEEK_SUFFIX = ' · Partial week'

type DashboardDateParts = {
  isLatest: boolean
  customDate: string | null | undefined
  visibleDatePrefix: string
  slotKind: 'd' | 'w' | 'm' | undefined
  fullDate: string
}

const datePrefixForSlot = (slotKind: 'd' | 'w' | 'm' | undefined) =>
  slotKind === 'w' ? 'Week of' : slotKind === 'm' ? 'Month starting' : ''

function renderDateToken(text: string, sizer: boolean, className?: string) {
  if (sizer) {
    return <span {...(className ? { className } : {})} data-sizer-text={text} />
  }
  return className ? <span className={className}>{text}</span> : text
}

function renderDashboardDatePhrase(
  { customDate, visibleDatePrefix, slotKind, fullDate }: DashboardDateParts,
  sizer: boolean,
) {
  if (customDate != null) {
    if (customDate.endsWith(PARTIAL_WEEK_SUFFIX)) {
      const rangeText = `${customDate.slice(0, -PARTIAL_WEEK_SUFFIX.length)} · `
      return (
        <>
          {renderDateToken(rangeText, sizer)}
          {sizer ? (
            <span data-sizer-qualifier="" data-sizer-text="Partial week" />
          ) : (
            <span className="tti-trend-date-qualifier">Partial week</span>
          )}
        </>
      )
    }
    return renderDateToken(customDate, sizer)
  }
  return (
    <>
      {visibleDatePrefix ? renderDateToken(`${visibleDatePrefix} `, sizer) : null}
      {renderDateToken(fullDate, sizer, slotKind ? 'whitespace-nowrap' : undefined)}
    </>
  )
}

function renderDashboardDateInline(parts: DashboardDateParts, sizer = false, key?: number) {
  return (
    <span
      key={key}
      className={sizer ? 'tti-trend-date-inline tti-trend-date-sizer' : 'tti-trend-date-inline'}
      {...(sizer ? { 'aria-hidden': true } : {})}
    >
      {parts.isLatest ? (
        <>
          {renderDateToken('Latest', sizer, 'tti-trend-date-tag')}
          {sizer ? (
            <span className="tti-trend-date-sep" data-sizer-text=" · " />
          ) : (
            <span className="tti-trend-date-sep" aria-hidden="true">
              {' · '}
            </span>
          )}
        </>
      ) : (
        <>
          {renderDateToken('Selected', sizer, 'tti-trend-date-tag tti-trend-date-tag-muted')}
          {sizer ? null : ' '}
        </>
      )}
      <span className="tti-trend-date-phrase">{renderDashboardDatePhrase(parts, sizer)}</span>
    </span>
  )
}

function sliderName(title: string, metric: string): string {
  const t = title.trim()
  const m = metric.trim()
  if (!m) return t || 'Trend chart'
  return !t || t.toLowerCase().includes(m.toLowerCase()) ? t || m : `${t}, ${m}`
}

function StepButton({
  direction,
  disabled,
  compact,
  dashboard = false,
  chat = false,
  extraClassName,
  onStep,
}: {
  direction: 'prev' | 'next'
  disabled: boolean
  compact: boolean
  dashboard?: boolean
  chat?: boolean
  extraClassName?: string | undefined
  onStep: (fromKeyboard: boolean) => void
}) {
  const buttonClass = dashboard
    ? `tti-trend-step tti-trend-step-${direction} h-[44px] min-h-[44px] w-[44px] min-w-[44px] rounded-[10px] border focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0f766e] ${
        disabled
          ? 'cursor-default border-[#e2e8f0] bg-[#f8fafc] text-slate-400'
          : 'cursor-pointer border-[#b8dcd4] bg-[#eef7f5] text-[#073634] hover:border-[#8cc5b9] hover:bg-[#dff0ec] active:border-[#72b6a8] active:bg-[#cfe8e2]'
      }`
    : chat
      ? `h-11 w-11 rounded-full focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[#0f5c52] ${
          disabled ? 'cursor-default' : 'cursor-pointer'
        }`
      : `h-11 ${compact ? 'w-9' : 'w-10'} rounded-md focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[#0f766e] ${
          disabled
            ? 'cursor-default text-slate-400'
            : 'cursor-pointer text-[#073634] hover:bg-[#e2f2ee] active:bg-[#d2ebe5]'
        }`
  return (
    <button
      type="button"
      aria-label={direction === 'prev' ? 'Previous period' : 'Next period'}
      aria-disabled={disabled}
      tabIndex={disabled ? -1 : 0}
      onClick={(e) => onStep(e.detail === 0)}
      className={`inline-flex shrink-0 items-center justify-center transition-colors ${buttonClass}${extraClassName ? ` ${extraClassName}` : ''}`}
    >
      <svg
        viewBox="0 0 20 20"
        fill="none"
        aria-hidden="true"
        focusable="false"
        className={dashboard ? 'h-5 w-5 max-h-[24px] max-w-[24px]' : 'h-5 w-5'}
      >
        <path
          d={direction === 'prev' ? 'M12.5 4.5 7 10l5.5 5.5' : 'M7.5 4.5 13 10l-5.5 5.5'}
          stroke="currentColor"
          strokeWidth={dashboard ? 2.25 : 2}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </button>
  )
}

/** Native Canvas 2D line chart for trend_chart data. Memoized so unrelated
 * parent re-renders don't rebuild series layout or reset inspection state. */
export const TrendLine = memo(function TrendLine({
  series,
  metricLabel,
  metricUnit,
  title,
  dashboardMetric,
  presentation,
}: TrendLineProps) {
  const titleId = useId()
  const plotRef = useRef<HTMLDivElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const remProbeRef = useRef<HTMLSpanElement | null>(null)
  const xsRef = useRef<number[]>([])
  const drawnDprRef = useRef(0)
  const canvasReadyRef = useRef(false)
  const ignoreHoverRef = useRef<{ series: TrendPoint[]; top: number } | null>(null)
  const touchRef = useRef<TouchGesture | null>(null)

  const isDashboard = dashboardMetric !== undefined
  const chatLayout = !isDashboard ? presentation?.chatLayout : undefined
  const isChat = Boolean(chatLayout)
  const onPlotUnitMount = chatLayout?.onPlotUnitMount
  const isHoursUnit = metricUnit.trim().toLowerCase() === 'hours'
  const yTickSuffix = dashboardMetric === 'sleep' && isHoursUnit ? ' h' : ''
  const showHours = Boolean(!yTickSuffix && isHoursUnit)

  const trend = useMemo(
    () => prepareTrend(series, metricUnit, yTickSuffix ? { yTickSuffix } : undefined),
    [series, metricUnit, yTickSuffix],
  )
  const count = series.length
  const hasPlot = count > 0
  const [selection, setSelection] = useState<{
    series: TrendPoint[]
    index: number
    announce: boolean
  } | null>(null)
  const [width, setWidth] = useState(0)
  const [dprTick, setDprTick] = useState(0)
  const [rootFontSize, setRootFontSize] = useState(() => (isChat ? readRootFontSize() : 16))
  const [useLocalRemProbe, setUseLocalRemProbe] = useState(false)
  const [canvasReady, setCanvasReady] = useState(false)

  const active =
    selection?.series === series
      ? Math.max(0, Math.min(selection.index, count - 1))
      : trend.defaultIndex
  const effectiveRootFontSize = isChat ? rootFontSize : 16
  const scaledRootFontSize = effectiveRootFontSize > 16 ? effectiveRootFontSize : undefined
  const height = trendCanvasHeight(width, scaledRootFontSize)

  useLayoutEffect(() => {
    if (!isChat) {
      setUseLocalRemProbe(false)
      setRootFontSize(16)
    }
    const node = plotRef.current
    if (!node || !hasPlot) return

    const sharedRemProbe = isChat ? document.querySelector<HTMLElement>('.tti-app-rem-probe') : null
    const localRemProbe = isChat ? remProbeRef.current : null
    const remProbe = sharedRemProbe ?? localRemProbe
    if (isChat) {
      if (!sharedRemProbe && !localRemProbe) setUseLocalRemProbe(true)
      else if (sharedRemProbe && useLocalRemProbe) setUseLocalRemProbe(false)
    }

    let disposed = false
    let frameId: number | null = null
    let pendingWidth: number | null = null
    let measureOnSync = false

    const syncWidth = (nextWidth: number) => {
      const rounded = Math.round(nextWidth)
      if (rounded > 0) setWidth((prev) => (prev === rounded ? prev : rounded))
    }
    const syncDpr = () => {
      if (drawnDprRef.current > 0 && readDpr() !== drawnDprRef.current) {
        setDprTick((tick) => tick + 1)
      }
    }
    const syncRootFont = () => {
      const next = readRootFontSize()
      setRootFontSize((prev) => (prev === next ? prev : next))
    }
    const cancelPending = () => {
      if (frameId === null) return
      if (typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(frameId)
      }
      frameId = null
    }

    let mql: MediaQueryList | null = null
    let watchedDpr: number | null = null
    const unwatchDpr = () => {
      if (mql && typeof mql.removeEventListener === 'function') {
        mql.removeEventListener('change', onDprChange)
      }
      mql = null
      watchedDpr = null
    }
    const watchDpr = () => {
      const current = window.devicePixelRatio
      if (typeof window.matchMedia !== 'function' || !Number.isFinite(current) || current <= 0) {
        unwatchDpr()
        return
      }
      if (watchedDpr === current && mql) return
      unwatchDpr()
      const next = window.matchMedia(`(resolution: ${current}dppx)`)
      if (typeof next?.addEventListener === 'function') {
        next.addEventListener('change', onDprChange)
        mql = next
        watchedDpr = current
      }
    }

    const syncObserved = () => {
      cancelPending()
      if (disposed || !node.isConnected) return
      if (pendingWidth !== null) {
        const nextWidth = pendingWidth
        pendingWidth = null
        measureOnSync = false
        syncWidth(nextWidth)
      } else if (measureOnSync) {
        measureOnSync = false
        syncWidth(measureWidth(node))
      }
      watchDpr()
      syncDpr()
      if (isChat) syncRootFont()
    }

    const scheduleSync = () => {
      if (disposed || frameId !== null) return
      if (typeof window.requestAnimationFrame !== 'function') {
        syncObserved()
        return
      }
      frameId = window.requestAnimationFrame(() => {
        frameId = null
        syncObserved()
      })
    }

    function onDprChange() {
      scheduleSync()
    }

    syncWidth(measureWidth(node))
    watchDpr()
    if (isChat) syncRootFont()

    const ro =
      typeof ResizeObserver === 'function'
        ? new ResizeObserver((entries) => {
            for (const entry of entries) {
              if (entry.target === node) pendingWidth = entry.contentRect.width
            }
            scheduleSync()
          })
        : null
    ro?.observe(node)
    if (remProbe) ro?.observe(remProbe)

    const onResize = () => {
      measureOnSync = true
      scheduleSync()
    }
    const unsubscribePointerScroll = subscribePointerScroll()
    window.addEventListener('resize', onResize)
    return () => {
      disposed = true
      cancelPending()
      unsubscribePointerScroll()
      unwatchDpr()
      ro?.disconnect()
      window.removeEventListener('resize', onResize)
    }
  }, [hasPlot, isChat, useLocalRemProbe])

  const axisOptions = useMemo<TrendAxisOptions | undefined>(() => {
    if (
      !presentation?.formatAxisLabel &&
      presentation?.includeYear === undefined &&
      scaledRootFontSize === undefined
    ) {
      return undefined
    }
    return {
      ...(presentation?.includeYear !== undefined ? { includeYear: presentation.includeYear } : {}),
      ...(presentation?.formatAxisLabel ? { formatLabel: presentation.formatAxisLabel } : {}),
      ...(scaledRootFontSize !== undefined ? { rootFontSize: scaledRootFontSize } : {}),
    }
  }, [presentation, scaledRootFontSize])

  useLayoutEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || !hasPlot || width <= 0) return
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('Canvas 2D context is unavailable')
    const dpr = readDpr()
    drawnDprRef.current = dpr
    const pw = Math.max(1, Math.round(width * dpr))
    const ph = Math.max(1, Math.round(height * dpr))
    if (canvas.width !== pw) canvas.width = pw
    if (canvas.height !== ph) canvas.height = ph
    xsRef.current = drawTrendCanvas(ctx, trend, active, width, height, dpr, axisOptions)
    if (showHours && onPlotUnitMount && !canvasReadyRef.current) {
      canvasReadyRef.current = true
      setCanvasReady(true)
      onPlotUnitMount(true)
    }
  }, [trend, active, width, height, dprTick, hasPlot, axisOptions, showHours, onPlotUnitMount])

  useLayoutEffect(() => {
    if (!showHours || !onPlotUnitMount) return
    if (canvasReadyRef.current) onPlotUnitMount(true)
    return () => onPlotUnitMount(false)
  }, [showHours, onPlotUnitMount])

  useLayoutEffect(() => {
    touchRef.current = null
  }, [series, hasPlot])

  const select = (next: number, announce = false) => {
    const clamped = Math.max(0, Math.min(next, count - 1))
    if (clamped !== active) setSelection({ series, index: clamped, announce })
  }

  const stepBy = (delta: -1 | 1, fromKeyboard: boolean) => {
    const next = active + delta
    if (next < 0 || next >= count) return
    touchRef.current = null
    if (!fromKeyboard) {
      ignoreHoverRef.current = null
    } else if (ignoreHoverRef.current?.series !== series && plotRef.current) {
      ignoreHoverRef.current = { series, top: plotRef.current.getBoundingClientRect().top }
    }
    select(next, true)
  }

  const selectAt = (rect: DOMRect, clientX: number) => {
    if (!Number.isFinite(clientX)) return
    const x = rect.width > 0 ? ((clientX - rect.left) / rect.width) * width : clientX - rect.left
    select(findNearestIndex(xsRef.current, x))
  }

  const onPointer = (e: PointerEvent<HTMLDivElement>) => {
    if (e.isPrimary === false || !hasPlot) return
    const rect = e.currentTarget.getBoundingClientRect()
    const guard = ignoreHoverRef.current
    ignoreHoverRef.current = null
    if (pointerScroll.ignoredEvent === e.nativeEvent) return
    if (guard?.series === series) {
      // WebKit reports movementX/Y=0 on a genuine first mouse move as well as on
      // scroll-induced hover events, so only ignore when the plot shifted vertically.
      if (isMotionlessMouseHover(e) && rect.top !== guard.top) {
        return
      }
    }
    touchRef.current = null
    selectAt(rect, e.clientX)
  }

  const activeTouch = (e: PointerEvent<HTMLDivElement>) =>
    e.isPrimary !== false && touchRef.current?.id === e.pointerId ? touchRef.current : null

  const onTouchDown = (e: PointerEvent<HTMLDivElement>) => {
    if (!hasPlot || e.isPrimary === false || !finiteXY(e)) {
      touchRef.current = null
      return
    }
    touchRef.current = {
      id: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      rect: e.currentTarget.getBoundingClientRect(),
      gestureVersion: pointerScroll.gestureVersion,
      scrubbing: false,
    }
  }

  const onTouch = (e: PointerEvent<HTMLDivElement>) => {
    const g = e.pointerType === 'touch' ? activeTouch(e) : null
    if (!g) return
    if (pointerScroll.gestureVersion !== g.gestureVersion) {
      touchRef.current = null
      return
    }
    const isUp = e.type === 'pointerup'
    if (isUp) touchRef.current = null
    if (!hasPlot || !finiteXY(e)) return
    const rect = e.currentTarget.getBoundingClientRect()
    if (!g.scrubbing) {
      const intent = classifyPendingTouch(g, rect, e.clientX, e.clientY)
      if (intent === 'reject') {
        touchRef.current = null
        return
      }
      if (!isUp && intent !== 'scrub') return
      if (isUp && intent === 'pending' && !inRect(rect, e.clientX, e.clientY)) return
      if (!isUp) g.scrubbing = true
      ignoreHoverRef.current = null
    }
    selectAt(rect, e.clientX)
  }

  const clearTouch = (e: PointerEvent<HTMLDivElement>) => {
    if ((!e.pointerType || e.pointerType === 'touch') && activeTouch(e)) touchRef.current = null
  }

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = Math.max(1, Math.round(count / 10))
    const keys: Record<string, number> = {
      ArrowLeft: active - 1,
      ArrowDown: active - 1,
      ArrowRight: active + 1,
      ArrowUp: active + 1,
      PageDown: active - step,
      PageUp: active + step,
      Home: 0,
      End: count - 1,
    }
    const next = keys[e.key]
    if (next === undefined) return
    e.preventDefault()
    touchRef.current = null
    ignoreHoverRef.current = null
    select(next)
  }

  const point = series[active]
  const slotKind = trend.slots[active]?.kind
  const customDate = point ? presentation?.formatDateLabel?.(active) : null
  const fullDate = point && customDate == null ? formatChartBucketFullDate(point.bucket) : ''
  const isGap = !isMeasuredValue(point?.value)
  const latestIndex =
    isDashboard && isMeasuredValue(series[trend.defaultIndex]?.value) ? trend.defaultIndex : -1
  const isLatest = active === latestIndex
  const visibleDatePrefix = datePrefixForSlot(slotKind)
  const accessibleDatePrefix =
    dashboardMetric === 'heart' && slotKind === 'w' ? 'Week beginning' : visibleDatePrefix
  const visibleBaseDate =
    customDate ?? (visibleDatePrefix ? `${visibleDatePrefix} ${fullDate}` : fullDate)
  const accessibleBaseDate =
    customDate ?? (accessibleDatePrefix ? `${accessibleDatePrefix} ${fullDate}` : fullDate)
  const accessibleDateText = isLatest ? `Latest · ${accessibleBaseDate}` : accessibleBaseDate
  const valueText = point
    ? presentation?.formatValue
      ? presentation.formatValue(point.value, undefined, active)
      : formatReadout(
          point.value,
          metricUnit,
          metricLabel,
          'No reading',
          readoutOptionsForMetric(dashboardMetric),
        )
    : ''
  const spokenValueText = spokenReadoutValue(valueText)
  const valueNode = <ReadoutValue value={valueText} />
  const detailText = point && !isGap ? (presentation?.formatDetail?.(active) ?? null) : null
  const valueQualifier = dashboardMetric === 'heart' && slotKind === 'w' ? 'weekly average' : ''
  const summaryValue =
    !isGap && valueQualifier ? `${spokenValueText} ${valueQualifier}` : spokenValueText
  const summaryDetail = detailText ? `. ${detailText}` : ''
  const summaryText = point ? `${accessibleDateText}: ${summaryValue}${summaryDetail}` : ''
  const statusText = selection?.series === series && selection.announce ? summaryText : ''
  const atStart = active <= 0
  const atEnd = active >= count - 1
  const showPlotHours = showHours && (!onPlotUnitMount || canvasReady)
  const externalHeaderId = chatLayout?.externalHeaderId
  const sliderDescribedBy =
    Array.from(
      new Set(
        [
          ...(chatLayout?.externalDescribedBy?.trim().split(/\s+/) ?? []),
          ...(presentation?.note ? [`${titleId}-note`] : []),
        ].filter(Boolean),
      ),
    ).join(' ') || undefined
  const reserveDateHeight = Boolean(
    isDashboard && count > 1 && presentation?.dashboardLayout?.reserveDateHeight,
  )
  const reserveDateSizers = useMemo(() => {
    if (!reserveDateHeight) return []
    const indices = [0, count - 1]
    if (latestIndex > 0 && latestIndex < count - 1) indices.splice(1, 0, latestIndex)
    const entries: { index: number; parts: DashboardDateParts }[] = []
    for (const index of indices) {
      const item = series[index]
      if (!item) continue
      const kind = trend.slots[index]?.kind
      const custom = presentation?.formatDateLabel?.(index)
      entries.push({
        index,
        parts: {
          isLatest: index === latestIndex,
          customDate: custom,
          visibleDatePrefix: datePrefixForSlot(kind),
          slotKind: kind,
          fullDate: custom == null ? formatChartBucketFullDate(item.bucket) : '',
        },
      })
    }
    return entries
  }, [reserveDateHeight, count, latestIndex, series, trend.slots, presentation])
  const isCompact = !chatLayout && width > 0 && width < 220
  const wrapDateTail =
    !chatLayout &&
    !customDate &&
    ((slotKind === 'm' && width > 0 && width < 280) || (slotKind === 'w' && isCompact))
  const figureName = title.trim() || metricLabel.trim() || 'Trend chart'

  const prevButton = (
    <StepButton
      direction="prev"
      disabled={atStart}
      compact={!isDashboard && isCompact}
      dashboard={isDashboard}
      onStep={(fromKeyboard) => stepBy(-1, fromKeyboard)}
    />
  )
  const nextButton = (
    <StepButton
      direction="next"
      disabled={atEnd}
      compact={!isDashboard && isCompact}
      dashboard={isDashboard}
      onStep={(fromKeyboard) => stepBy(1, fromKeyboard)}
    />
  )

  return (
    <figure
      {...(isDashboard
        ? { 'aria-label': figureName }
        : { 'aria-labelledby': externalHeaderId ?? titleId })}
      className={`${chatLayout ? 'tti-chat-trend ' : ''}w-full min-w-0 bg-white text-[#171917]`}
    >
      <figcaption
        className={
          isDashboard
            ? 'mb-2.5'
            : chatLayout
              ? externalHeaderId
                ? 'mb-1.5'
                : 'mb-2 space-y-1.5'
              : 'mb-2.5 space-y-1.5'
        }
      >
        {!isDashboard && !externalHeaderId ? (
          chatLayout ? (
            <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
              <h3 id={titleId} className="tti-answer-title break-words">
                {title}
              </h3>
              {presentation?.periodLabel ? (
                <p className="tti-chat-trend-scope tti-answer-meta">{presentation.periodLabel}</p>
              ) : null}
            </div>
          ) : presentation?.periodLabel ? (
            <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
              <h3
                id={titleId}
                className="break-words text-sm font-semibold leading-snug text-[#073634]"
              >
                {title}
              </h3>
              <p className="text-xs font-medium leading-snug text-slate-600">
                {presentation.periodLabel}
              </p>
            </div>
          ) : (
            <h3
              id={titleId}
              className="break-words text-sm font-semibold leading-snug text-[#073634]"
            >
              {title}
            </h3>
          )
        ) : null}
        {point ? (
          isDashboard ? (
            <div className="tti-trend-inspector grid grid-cols-[minmax(0,1fr)_44px_44px] items-center gap-x-1.5">
              <div className="tti-trend-readout flex min-w-0 flex-col items-start justify-center pr-1 text-left">
                <div
                  className={`tti-trend-value break-words text-xl font-semibold leading-[1.2] tracking-[-0.02em] ${
                    isGap ? 'text-slate-600' : 'tabular-nums text-[#073634]'
                  }`}
                >
                  {valueNode}
                </div>
                <div
                  className={`tti-trend-date mt-0.5 min-w-0 max-w-full break-words text-left text-xs font-medium leading-[1.35] text-slate-600${
                    visibleDatePrefix || customDate ? ' tti-trend-date-prefixed' : ''
                  }${reserveDateSizers.length > 0 ? ' tti-trend-date-reserved' : ''}`}
                >
                  {renderDashboardDateInline({
                    isLatest,
                    customDate,
                    visibleDatePrefix,
                    slotKind,
                    fullDate,
                  })}
                  {reserveDateSizers.map(({ index, parts }) =>
                    renderDashboardDateInline(parts, true, index),
                  )}
                </div>
              </div>
              {prevButton}
              {nextButton}
            </div>
          ) : chatLayout ? (
            <div className="tti-chat-trend-readout">
              <div className="tti-chat-trend-body">
                <div
                  className={`tti-chat-trend-slot tti-chat-trend-date-slot tabular-nums text-[0.8125rem] font-medium leading-[1.125rem] ${
                    isGap
                      ? 'tti-chat-trend-date-gap text-[#3f4440]'
                      : 'tti-chat-trend-date-measured text-[#0f5c52]'
                  }`}
                  data-reserve={chatLayout.reserveDate}
                >
                  <span>{visibleBaseDate}</span>
                </div>
                <div
                  className={`tti-chat-trend-slot tti-chat-trend-value tabular-nums ${
                    isGap
                      ? 'tti-chat-trend-value-gap text-base font-medium leading-6 text-[#5c615d]'
                      : 'tti-chat-trend-value-measured text-[1.25rem] font-semibold leading-7 tracking-[-0.02em] text-[#171917]'
                  }`}
                  data-reserve={chatLayout.reserveValue}
                >
                  <span>{valueNode}</span>
                </div>
                {detailText || chatLayout.reserveDetail ? (
                  <div
                    className="tti-chat-trend-slot tti-chat-trend-detail text-xs font-normal leading-4 text-[#5c615d]"
                    data-reserve={chatLayout.reserveDetail}
                  >
                    <span>{detailText ?? ''}</span>
                  </div>
                ) : null}
              </div>
              <div className="tti-chat-trend-controls">
                <StepButton
                  direction="prev"
                  disabled={atStart}
                  compact={false}
                  chat
                  extraClassName="tti-chat-trend-step tti-chat-trend-step-prev"
                  onStep={(fromKeyboard) => stepBy(-1, fromKeyboard)}
                />
                <StepButton
                  direction="next"
                  disabled={atEnd}
                  compact={false}
                  chat
                  extraClassName="tti-chat-trend-step tti-chat-trend-step-next"
                  onStep={(fromKeyboard) => stepBy(1, fromKeyboard)}
                />
              </div>
            </div>
          ) : (
            <div className="flex min-h-[52px] items-center gap-0 rounded-lg border border-[#d6e9e5] bg-[#f5fbf9]">
              {prevButton}
              <div className="min-w-0 flex-1 py-1 text-center">
                <div
                  className={`break-words text-xs font-medium text-slate-600 ${
                    wrapDateTail ? 'leading-[14px]' : 'leading-4'
                  }`}
                >
                  {wrapDateTail ? (
                    <>
                      {visibleDatePrefix}{' '}
                      <span className="block whitespace-nowrap">{fullDate}</span>
                    </>
                  ) : (
                    visibleBaseDate
                  )}
                </div>
                <div
                  className={`mt-0.5 break-words font-semibold ${
                    isCompact
                      ? 'text-sm leading-5'
                      : wrapDateTail
                        ? 'text-base leading-5'
                        : 'text-base leading-6'
                  } ${isGap ? 'text-slate-600' : 'tabular-nums text-[#073634]'}`}
                >
                  {valueNode}
                </div>
              </div>
              {nextButton}
            </div>
          )
        ) : null}
      </figcaption>
      {!point ? (
        <p className="py-8 text-center text-sm text-slate-600">
          No recorded readings in this period.
        </p>
      ) : (
        <>
          <span role="status" aria-live="polite" aria-atomic="true" className="sr-only">
            {statusText}
          </span>
          {showPlotHours ? (
            <p
              className={
                chatLayout
                  ? 'tti-chat-trend-unit mb-1 text-xs font-normal leading-4 text-[#5c615d]'
                  : 'mb-1.5 text-xs font-medium leading-4 text-slate-600'
              }
            >
              hours
            </p>
          ) : null}
          {isChat && useLocalRemProbe ? (
            <span ref={remProbeRef} aria-hidden="true" className="tti-chat-trend-rem-probe" />
          ) : null}
          <div
            ref={plotRef}
            role="slider"
            tabIndex={0}
            aria-label={sliderName(title, metricLabel)}
            aria-valuemin={0}
            aria-valuemax={Math.max(0, count - 1)}
            aria-valuenow={active}
            aria-valuetext={summaryText}
            aria-orientation="horizontal"
            {...(sliderDescribedBy ? { 'aria-describedby': sliderDescribedBy } : {})}
            onKeyDown={onKeyDown}
            onPointerDown={(e) => (e.pointerType === 'touch' ? onTouchDown(e) : onPointer(e))}
            onPointerMove={(e) => (e.pointerType === 'touch' ? onTouch(e) : onPointer(e))}
            onPointerUp={onTouch}
            onPointerCancel={clearTouch}
            onLostPointerCapture={clearTouch}
            className="relative w-full cursor-crosshair select-none rounded-lg focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0f766e]"
            style={{ touchAction: 'pan-y pinch-zoom' }}
          >
            <canvas
              ref={canvasRef}
              aria-hidden="true"
              className="block w-full"
              style={{ height }}
            />
          </div>
          {presentation?.note ? (
            <p
              id={`${titleId}-note`}
              className="mt-3 border-t border-[#ecebe6] pt-3 text-xs leading-[1.125rem] text-[#5c615d] [overflow-wrap:anywhere]"
            >
              {presentation.note}
            </p>
          ) : null}
        </>
      )}
    </figure>
  )
})
