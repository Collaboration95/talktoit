import { useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { formatNumber } from '@/lib/format'
import { computeScaleBar, fmtCoord } from './route-format'
import type { ScreenPoint } from './route-projection'

const COMPASS_SIZE = 44
const COMPASS_CENTER = COMPASS_SIZE / 2
const COMPASS_LABEL_RADIUS = 14.5
const DEFAULT_BAR_PAD_INLINE = 24
const DEFAULT_BAR_GAP = 8
const FALLBACK_CENTER_WIDTH = 86

interface HudMetrics {
  width: number
  height: number
  barWidth: number
  centerWidth: number
  padInline: number
  gap: number
  isGrid: boolean
  rootFontPx: number
}

function readRootFontPx(): number {
  if (typeof window === 'undefined' || typeof getComputedStyle !== 'function') return 16
  const parsed = Number.parseFloat(getComputedStyle(document.documentElement).fontSize)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 16
}

function readBarLayout(barEl: HTMLDivElement | null): {
  padInline: number
  gap: number
  isGrid: boolean
} {
  if (!barEl || typeof getComputedStyle !== 'function') {
    return { padInline: DEFAULT_BAR_PAD_INLINE, gap: DEFAULT_BAR_GAP, isGrid: false }
  }
  const style = getComputedStyle(barEl)
  const padLeft = Number.parseFloat(style.paddingLeft)
  const padRight = Number.parseFloat(style.paddingRight)
  const colGap = Number.parseFloat(style.columnGap)
  const padInline =
    Number.isFinite(padLeft) && Number.isFinite(padRight)
      ? padLeft + padRight
      : DEFAULT_BAR_PAD_INLINE
  const gap = Number.isFinite(colGap) ? colGap : DEFAULT_BAR_GAP
  const isGrid = style.display === 'grid' || style.display === 'inline-grid'
  return { padInline, gap, isGrid }
}

function readElementInlineSize(el: Element | null, entry: ResizeObserverEntry | undefined): number {
  const borderInline = entry?.borderBoxSize?.[0]?.inlineSize
  if (borderInline !== undefined && Number.isFinite(borderInline) && borderInline > 0) {
    return borderInline
  }
  const rectWidth = el?.getBoundingClientRect().width ?? 0
  if (Number.isFinite(rectWidth) && rectWidth > 0) return rectWidth
  const contentWidth = entry?.contentRect?.width ?? 0
  return Number.isFinite(contentWidth) && contentWidth > 0 ? contentWidth : 0
}

function observeBorderBox(observer: ResizeObserver, el: Element | null) {
  if (!el) return
  try {
    observer.observe(el, { box: 'border-box' })
  } catch {
    observer.observe(el)
  }
}

function useMeasuredHudMetrics(
  ref: RefObject<SVGSVGElement | null>,
  barRef: RefObject<HTMLDivElement | null>,
  centerRef: RefObject<HTMLDivElement | null>,
  resetDep: unknown,
) {
  const [metrics, setMetrics] = useState<HudMetrics>({
    width: 0,
    height: 0,
    barWidth: 0,
    centerWidth: 0,
    padInline: DEFAULT_BAR_PAD_INLINE,
    gap: DEFAULT_BAR_GAP,
    isGrid: false,
    rootFontPx: 16,
  })

  useLayoutEffect(() => {
    const svg = ref.current
    if (!svg) return

    const update = (
      svgEntry: ResizeObserverEntry | undefined,
      barEntry: ResizeObserverEntry | undefined,
      centerEntry: ResizeObserverEntry | undefined,
      resetStale: boolean,
    ) => {
      const barEl = barRef.current
      const centerEl = centerRef.current
      const svgRect = svgEntry ? svgEntry.contentRect : svg.getBoundingClientRect()
      const measuredBar = readElementInlineSize(barEl, barEntry)
      const measuredCenter = readElementInlineSize(centerEl, centerEntry)
      const { padInline, gap, isGrid } = readBarLayout(barEl)
      const rootFontPx = readRootFontPx()

      setMetrics((prev) => {
        const width = svgRect.width > 0 ? svgRect.width : resetStale ? 0 : prev.width
        const height = svgRect.height > 0 ? svgRect.height : resetStale ? 0 : prev.height
        if (width <= 0 || height <= 0) return prev
        const barWidth = measuredBar > 0 ? measuredBar : resetStale || barEntry ? 0 : prev.barWidth
        const centerWidth =
          measuredCenter > 0 ? measuredCenter : resetStale || centerEntry ? 0 : prev.centerWidth
        if (
          Math.abs(prev.width - width) < 0.5 &&
          Math.abs(prev.height - height) < 0.5 &&
          Math.abs(prev.barWidth - barWidth) < 0.5 &&
          Math.abs(prev.centerWidth - centerWidth) < 0.5 &&
          Math.abs(prev.padInline - padInline) < 0.5 &&
          Math.abs(prev.gap - gap) < 0.5 &&
          prev.isGrid === isGrid &&
          Math.abs(prev.rootFontPx - rootFontPx) < 0.5
        ) {
          return prev
        }
        return { width, height, barWidth, centerWidth, padInline, gap, isGrid, rootFontPx }
      })
    }

    update(undefined, undefined, undefined, true)
    if (typeof ResizeObserver === 'undefined') return
    const barEl = barRef.current
    const centerEl = centerRef.current
    const observer = new ResizeObserver((entries) => {
      let svgEntry: ResizeObserverEntry | undefined
      let barEntry: ResizeObserverEntry | undefined
      let centerEntry: ResizeObserverEntry | undefined
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        const entry = entries[i]
        if (!entry) continue
        if (!svgEntry && entry.target === svg) svgEntry = entry
        else if (!barEntry && barEl && entry.target === barEl) barEntry = entry
        else if (!centerEntry && centerEl && entry.target === centerEl) centerEntry = entry
      }
      if (svgEntry || barEntry || centerEntry) {
        update(svgEntry, barEntry, centerEntry, false)
      }
    })
    observer.observe(svg)
    observeBorderBox(observer, barEl)
    observeBorderBox(observer, centerEl)
    return () => observer.disconnect()
  }, [ref, barRef, centerRef, resetDep])

  return metrics
}

export function RouteEndpointLegend({
  combinedEndpoints,
  hasEnd = true,
  partCount,
}: {
  combinedEndpoints: boolean
  hasEnd?: boolean
  partCount?: number | undefined
}) {
  const multiPart =
    partCount !== undefined && Number.isInteger(partCount) && partCount > 1
      ? { first: formatNumber(1), last: formatNumber(partCount) }
      : null

  if (combinedEndpoints) {
    return (
      <span className="inline-flex min-w-0 items-center gap-[6px]">
        <span
          aria-hidden="true"
          className="inline-flex h-[12px] w-[12px] shrink-0 items-center justify-center rounded-full bg-teal-300"
        >
          <span className="h-[6px] w-[6px] rounded-[1px] bg-amber-300" />
        </span>
        <span>
          {multiPart
            ? `Start in Part ${multiPart.first}, finish in Part ${multiPart.last}`
            : 'Start and finish'}
        </span>
      </span>
    )
  }
  const itemClass = multiPart
    ? 'inline-flex min-w-0 items-center gap-[6px]'
    : 'inline-flex items-center gap-[6px] whitespace-nowrap'
  return (
    <>
      <span className={itemClass}>
        <span aria-hidden="true" className="h-[10px] w-[10px] shrink-0 rounded-full bg-teal-300" />
        {multiPart ? `Start · Part ${multiPart.first}` : 'Start'}
      </span>
      {hasEnd && (
        <span className={itemClass}>
          <span
            aria-hidden="true"
            className="h-[10px] w-[10px] shrink-0 rounded-[2px] bg-amber-300"
          />
          {multiPart ? `Finish · Part ${multiPart.last}` : 'Finish'}
        </span>
      )}
    </>
  )
}

export function RouteSvgBackdrop({
  id,
  gridTransform,
  children,
}: {
  id: string
  gridTransform?: string | undefined
  children?: ReactNode
}) {
  return (
    <>
      <defs>
        <radialGradient id={`${id}bg`} gradientUnits="userSpaceOnUse" cx="320" cy="128" r="340">
          <stop offset="0%" stopColor="#0c2033" />
          <stop offset="65%" stopColor="#05101d" />
          <stop offset="100%" stopColor="#020617" />
        </radialGradient>
        <pattern
          id={`${id}grid`}
          width="32"
          height="32"
          patternUnits="userSpaceOnUse"
          patternTransform={gridTransform}
        >
          <path d="M32 0H0V32" fill="none" stroke="#183047" strokeOpacity="0.65" strokeWidth="1" />
        </pattern>
        {children}
        <linearGradient
          id={`${id}trail`}
          gradientUnits="userSpaceOnUse"
          x1="40"
          y1="0"
          x2="600"
          y2="0"
        >
          <stop offset="0%" stopColor="#67e8f9" />
          <stop offset="52%" stopColor="#2dd4bf" />
          <stop offset="100%" stopColor="#6ee7b7" />
        </linearGradient>
      </defs>
      <rect x="-320" y="-200" width="1280" height="672" fill={`url(#${id}bg)`} />
      <rect x="-320" y="-200" width="1280" height="672" fill={`url(#${id}grid)`} />
    </>
  )
}

export function RouteEndpointMarkers({
  start,
  end,
  hasEnd = true,
  combinedEndpoints,
}: {
  start: ScreenPoint
  end: ScreenPoint
  hasEnd?: boolean
  combinedEndpoints: boolean
}) {
  const sx = fmtCoord(start.x)
  const sy = fmtCoord(start.y)
  if (combinedEndpoints) {
    return (
      <g data-testid="route-start-finish-marker">
        <circle cx={sx} cy={sy} r="7.8" fill="#5eead4" stroke="#04101d" strokeWidth="2.4" />
        <rect
          x={fmtCoord(start.x - 3.5)}
          y={fmtCoord(start.y - 3.5)}
          width="7"
          height="7"
          rx="1.3"
          fill="#fcd34d"
          stroke="#04101d"
          strokeWidth="1.2"
        />
      </g>
    )
  }
  return (
    <g>
      <circle
        data-testid="route-start-marker"
        cx={sx}
        cy={sy}
        r="6.5"
        fill="#5eead4"
        stroke="#04101d"
        strokeWidth="2.4"
      />
      {hasEnd && (
        <rect
          data-testid="route-finish-marker"
          x={fmtCoord(end.x - 5.5)}
          y={fmtCoord(end.y - 5.5)}
          width="11"
          height="11"
          rx="2"
          fill="#fcd34d"
          stroke="#04101d"
          strokeWidth="2.4"
        />
      )}
    </g>
  )
}

interface RouteInstrumentBarProps {
  svgRef: RefObject<SVGSVGElement | null>
  measureKey: unknown
  viewBoxWidth: number
  viewBoxHeight: number
  scale: number
  distance: number
  northAngle?: number
  center: ReactNode
}

export function RouteInstrumentBar({
  svgRef,
  measureKey,
  viewBoxWidth,
  viewBoxHeight,
  scale,
  distance,
  northAngle = 0,
  center,
}: RouteInstrumentBarProps) {
  const barRef = useRef<HTMLDivElement | null>(null)
  const centerRef = useRef<HTMLDivElement | null>(null)
  const { width, height, barWidth, centerWidth, padInline, gap, isGrid, rootFontPx } =
    useMeasuredHudMetrics(svgRef, barRef, centerRef, measureKey)
  const cssPerSvgUnit =
    width > 0 && height > 0 ? Math.min(width / viewBoxWidth, height / viewBoxHeight) : 1
  const effectiveBarWidth = barWidth > 0 ? barWidth : width
  const fallbackCenterWidth =
    FALLBACK_CENTER_WIDTH + Math.max(0, Math.round((rootFontPx / 16 - 1) * 64))
  const effectiveCenterWidth =
    centerWidth > 0 && centerWidth < effectiveBarWidth - padInline
      ? centerWidth
      : fallbackCenterWidth
  const remaining = effectiveBarWidth - padInline - gap * 2 - effectiveCenterWidth
  const availableScalePx = isGrid
    ? Math.min(remaining / 2, remaining - COMPASS_SIZE) - 2
    : remaining - COMPASS_SIZE - 2
  const maxScaleBarPx =
    effectiveBarWidth > 0 ? Math.min(112, Math.max(48, Math.floor(availableScalePx))) : 80
  const scaleBar = useMemo(
    () => computeScaleBar(scale * cssPerSvgUnit, distance, maxScaleBarPx),
    [scale, cssPerSvgUnit, distance, maxScaleBarPx],
  )
  const northRad = (northAngle * Math.PI) / 180
  const northDeg = fmtCoord(northAngle)

  return (
    <div
      ref={barRef}
      data-testid="route-instrument-bar"
      className="route-instrument-bar flex min-h-[52px] flex-wrap items-center justify-between gap-[8px] border-t border-slate-800/80 bg-slate-950 px-[12px] py-[3px] sm:grid sm:grid-cols-[1fr_auto_1fr] sm:px-[16px]"
    >
      <div className="flex shrink-0 items-center sm:justify-self-start">
        {scaleBar ? (
          <div data-testid="route-scale-bar" aria-hidden="true" className="select-none">
            <div className="whitespace-nowrap text-[0.6875rem] font-semibold leading-[1.25] tabular-nums text-slate-200">
              {scaleBar.label}
            </div>
            <svg
              width={Math.ceil(scaleBar.widthPx) + 2}
              height="6"
              className="mt-[4px] block overflow-visible"
              aria-hidden="true"
            >
              <path
                d={`M1 0V5H${fmtCoord(1 + scaleBar.widthPx)}V0`}
                fill="none"
                stroke="#cbd5e1"
                strokeWidth="1.5"
                strokeLinecap="square"
              />
            </svg>
          </div>
        ) : (
          <span aria-hidden="true" className="w-[44px] shrink-0" />
        )}
      </div>

      <div
        ref={centerRef}
        className="route-instrument-center flex max-w-full shrink-0 items-center sm:justify-self-center"
      >
        {center}
      </div>

      <div
        data-testid="north-compass"
        data-north-angle={northDeg}
        aria-hidden="true"
        className="shrink-0 select-none sm:justify-self-end"
      >
        <svg
          width={COMPASS_SIZE}
          height={COMPASS_SIZE}
          viewBox={`0 0 ${COMPASS_SIZE} ${COMPASS_SIZE}`}
          className="block"
          aria-hidden="true"
        >
          <circle
            cx={COMPASS_CENTER}
            cy={COMPASS_CENTER}
            r="20.5"
            fill="#0b1728"
            fillOpacity="0.9"
            stroke="#334155"
            strokeWidth="1.2"
          />
          <circle
            cx={COMPASS_CENTER}
            cy={COMPASS_CENTER}
            r="9"
            fill="none"
            stroke="#1e293b"
            strokeWidth="1"
          />
          <g transform={`translate(${COMPASS_CENTER} ${COMPASS_CENTER}) rotate(${northDeg})`}>
            <polygon points="0,-8.5 2.8,0 0,-1.6 -2.8,0" fill="#5eead4" />
            <polygon points="0,7.5 2.3,0 0,1.4 -2.3,0" fill="#475569" />
            <circle cx="0" cy="0" r="1.5" fill="#f8fafc" />
          </g>
          <text
            x={fmtCoord(COMPASS_CENTER + Math.sin(northRad) * COMPASS_LABEL_RADIUS)}
            y={fmtCoord(COMPASS_CENTER - Math.cos(northRad) * COMPASS_LABEL_RADIUS)}
            textAnchor="middle"
            dominantBaseline="central"
            fill="#67e8f9"
            fontSize="11"
            fontWeight="700"
            letterSpacing="0.02em"
          >
            N
          </text>
        </svg>
      </div>
    </div>
  )
}
