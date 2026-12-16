import { memo, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { PointerEvent } from 'react'
import {
  computeDistanceAxis,
  computeDistanceLandmarks,
  computeElapsedTicks,
  findRepeatedPositionSpans,
  formatRouteElapsed,
} from './route-elapsed'
import {
  clientToSvgPoint,
  computeDistanceTicks,
  computeElevationAxis,
  diamondPoints,
  fmtCoord,
} from './route-format'
import {
  beginSvgGesture,
  cancelSvgGesture,
  endSvgGesture,
  loseSvgGestureCapture,
  moveSvgGesture,
  resetSvgGesture,
  type SvgGesture,
} from './route-gesture'
import { formatElevation, formatElevationRange, formatRouteDistance } from './route-metrics'
import { nearestSample } from './route-projection'

export interface RouteElevationProfileProps {
  distances: number[]
  totalDistance: number
  heights: readonly number[] | null
  elapsedSeconds?: readonly number[] | null
  coordinates?: readonly [number, number][] | null
  low: number
  high: number
  selectedIndex: number
  expanded?: boolean
  anchorIndex?: number | null
  onSelectSample: (index: number) => void
}

const DEFAULT_WIDTH = 640
const MIN_WIDTH = 120
const PROFILE_HEIGHT = 132
const BASE_PAD_TOP = 14
const LANDMARK_PAD_TOP = 24
const PAD_BOTTOM = 26
const PAD_RIGHT = 14
const PLOT_BOTTOM = PROFILE_HEIGHT - PAD_BOTTOM
const AXIS_FONT_SIZE = 11.5
const LANDMARK_FONT_SIZE = 11
const LANDMARK_LABEL_OFFSET = 12
const LANDMARK_CHAR_WIDTH = 6.5
const DISTANCE_AXIS_X = 4
const DISTANCE_AXIS_GAP = 10
const DISTANCE_AXIS_CANDIDATES = ['Distance', 'Dist.'] as const

function selectDistanceAxisLabel(firstLandmarkLabelLeft: number): string | null {
  if (!Number.isFinite(firstLandmarkLabelLeft)) return null
  for (const candidate of DISTANCE_AXIS_CANDIDATES) {
    const minLeft = DISTANCE_AXIS_X + candidate.length * LANDMARK_CHAR_WIDTH + DISTANCE_AXIS_GAP
    if (firstLandmarkLabelLeft >= minLeft) return candidate
  }
  return null
}

export const RouteElevationProfile = memo(function RouteElevationProfile({
  distances,
  totalDistance,
  heights,
  elapsedSeconds = null,
  coordinates = null,
  low,
  high,
  selectedIndex,
  expanded = false,
  anchorIndex = null,
  onSelectSample,
}: RouteElevationProfileProps) {
  const id = useId()
  const containerRef = useRef<HTMLDivElement>(null)
  const svgRef = useRef<SVGSVGElement>(null)
  const gestureRef = useRef<SvgGesture | null>(null)
  const [width, setWidth] = useState(DEFAULT_WIDTH)

  // Expanding keeps this node mounted. Measure the new layout immediately,
  // since a tap can reach WebKit before the first ResizeObserver callback.
  useLayoutEffect(() => {
    const el = containerRef.current
    if (!el) return

    const update = (next: number) => {
      if (!Number.isFinite(next) || next <= 0) return
      const measured = Math.max(MIN_WIDTH, Math.floor(next))
      setWidth((prev) => (prev === measured ? prev : measured))
    }

    update(el.getBoundingClientRect().width)

    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1]
      if (entry) update(entry.contentRect.width)
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [expanded])

  useLayoutEffect(() => {
    resetSvgGesture(gestureRef, svgRef.current)
  }, [expanded, distances, heights, elapsedSeconds, totalDistance])

  const timed = elapsedSeconds !== null
  const hasHeights = heights !== null
  const flatHeights = hasHeights && high <= low
  const plotElevation = hasHeights && (!timed || !flatHeights)
  const xValues: readonly number[] = elapsedSeconds ?? distances
  const yValues: readonly number[] = plotElevation && heights ? heights : distances
  const count = Math.min(distances.length, xValues.length, yValues.length)

  const geometry = useMemo(() => {
    if (count < 2 || (!timed && !hasHeights)) return null

    const xSpan = timed ? xValues[count - 1]! : totalDistance
    if (!Number.isFinite(xSpan) || xSpan <= 0) return null

    const axis = plotElevation
      ? computeElevationAxis(low, high)
      : computeDistanceAxis(totalDistance)

    const yLabels = axis.ticks.map((tick) =>
      plotElevation
        ? (formatElevation(tick) ?? '—')
        : formatRouteDistance(tick, axis.max || totalDistance),
    )
    const maxYLabelLen = yLabels.reduce((max, label) => Math.max(max, label.length), 0)
    const padLeft = Math.min(
      Math.floor(width * 0.45),
      Math.max(46, Math.ceil(maxYLabelLen * 7.5) + 12),
    )
    const plotWidth = Math.max(1, width - padLeft - PAD_RIGHT)
    const plotRight = padLeft + plotWidth
    const xForValue = (value: number) => padLeft + (value / xSpan) * plotWidth

    let firstLandmarkLabelLeft = Infinity
    const distanceLandmarks =
      timed && plotElevation && elapsedSeconds && totalDistance > 0
        ? computeDistanceLandmarks(distances, elapsedSeconds, totalDistance, xSpan, plotWidth).map(
            (lm) => {
              const xNum = xForValue(lm.elapsed)
              if (lm.label !== null) {
                firstLandmarkLabelLeft = Math.min(
                  firstLandmarkLabelLeft,
                  xNum - (lm.label.length * LANDMARK_CHAR_WIDTH) / 2,
                )
              }
              return {
                distance: lm.distance,
                x: fmtCoord(xNum),
                label: lm.label,
              }
            },
          )
        : []

    const distanceAxisLabel = selectDistanceAxisLabel(firstLandmarkLabelLeft)

    const padTop = distanceLandmarks.length > 0 ? LANDMARK_PAD_TOP : BASE_PAD_TOP
    const plotHeight = PLOT_BOTTOM - padTop
    const yRange = axis.max - axis.min
    const yForPrimary = (value: number) =>
      axis.flat
        ? padTop + plotHeight * 0.5
        : PLOT_BOTTOM - ((value - axis.min) / yRange) * plotHeight

    const yTicks = axis.ticks.map((tick, idx) => ({
      value: tick,
      y: fmtCoord(yForPrimary(tick)),
      label: yLabels[idx]!,
    }))

    const segments: string[] = []
    for (let i = 0; i < count; i += 1) {
      segments.push(
        `${i === 0 ? 'M' : 'L'}${fmtCoord(xForValue(xValues[i]!))} ${fmtCoord(yForPrimary(yValues[i]!))}`,
      )
    }
    const linePath = segments.join('')
    const firstX = fmtCoord(xForValue(xValues[0]!))
    const lastX = fmtCoord(xForValue(xValues[count - 1]!))
    const areaPath = `${linePath}L${lastX} ${PLOT_BOTTOM}L${firstX} ${PLOT_BOTTOM}Z`

    const rawXTicks = timed
      ? computeElapsedTicks(xSpan, plotWidth)
      : computeDistanceTicks(totalDistance, plotWidth)
    const xTicks = rawXTicks.map((tick, idx) => ({
      value: tick,
      x: fmtCoord(xForValue(tick)),
      label: timed ? formatRouteElapsed(tick) : formatRouteDistance(tick, totalDistance),
      anchor:
        idx === 0
          ? ('start' as const)
          : idx === rawXTicks.length - 1
            ? ('end' as const)
            : ('middle' as const),
    }))

    const repeatedSpans = elapsedSeconds
      ? findRepeatedPositionSpans(distances, elapsedSeconds, coordinates).map((span) => {
          const start = xForValue(span.startElapsed)
          return {
            key: `${span.startIndex}-${span.endIndex}`,
            x: fmtCoord(start),
            width: fmtCoord(xForValue(span.endElapsed) - start),
          }
        })
      : []

    return {
      padTop,
      plotHeight,
      padLeft,
      plotWidth,
      plotRight,
      xSpan,
      xForValue,
      yForPrimary,
      linePath,
      areaPath,
      distanceLandmarks,
      distanceAxisLabel,
      repeatedSpans,
      yTicks,
      xTicks,
    }
  }, [
    count,
    timed,
    hasHeights,
    plotElevation,
    xValues,
    yValues,
    distances,
    totalDistance,
    elapsedSeconds,
    coordinates,
    low,
    high,
    width,
  ])

  if (!geometry) return null

  const safeIndex = Math.max(0, Math.min(selectedIndex, count - 1))
  const selectedX = geometry.xForValue(xValues[safeIndex]!)
  const selectedY = geometry.yForPrimary(yValues[safeIndex]!)
  const sx = fmtCoord(selectedX)
  const sy = fmtCoord(selectedY)
  const anchor =
    anchorIndex !== null && anchorIndex >= 0 && anchorIndex < count
      ? {
          x: geometry.xForValue(xValues[anchorIndex]!),
          y: geometry.yForPrimary(yValues[anchorIndex]!),
        }
      : null
  const clipX = anchor ? Math.min(anchor.x, selectedX) : 0
  const clipWidth = anchor
    ? Math.abs(selectedX - anchor.x)
    : safeIndex === count - 1
      ? width
      : selectedX
  const showActiveTrack = anchor ? clipWidth > 0 : safeIndex > 0
  const anchorCoincides =
    anchor !== null && Math.hypot(anchor.x - selectedX, anchor.y - selectedY) < 6

  function scrubToClientX(svg: SVGSVGElement, clientX: number) {
    if (!geometry || !Number.isFinite(clientX)) return
    const pt = clientToSvgPoint(svg, clientX, 0, width, PROFILE_HEIGHT)
    if (!pt) return
    const ratio = Math.max(0, Math.min(1, (pt.x - geometry.padLeft) / geometry.plotWidth))
    const rawIndex = nearestSample(xValues, ratio * geometry.xSpan)
    onSelectSample(Math.max(0, Math.min(count - 1, rawIndex)))
  }

  function handlePointerDown(e: PointerEvent<SVGSVGElement>) {
    if (beginSvgGesture(gestureRef, e, true) === 'drag') {
      scrubToClientX(e.currentTarget, e.clientX)
    }
  }

  function handlePointerMove(e: PointerEvent<SVGSVGElement>) {
    const move = moveSvgGesture(gestureRef, e, true)
    if (move === 'drag-start' || move === 'drag') {
      scrubToClientX(e.currentTarget, e.clientX)
    }
  }

  function handlePointerUp(e: PointerEvent<SVGSVGElement>) {
    if (endSvgGesture(gestureRef, e) === 'tap') {
      scrubToClientX(e.currentTarget, e.clientX)
    }
  }

  function handlePointerCancel(e: PointerEvent<SVGSVGElement>) {
    cancelSvgGesture(gestureRef, e)
  }

  function handleLostPointerCapture(e: PointerEvent<SVGSVGElement>) {
    loseSvgGestureCapture(gestureRef, e)
  }

  const hasRepeats = geometry.repeatedSpans.length > 0
  const elevationRangeLabel = hasHeights
    ? formatElevationRange(low, high) + (flatHeights ? ' flat' : '')
    : null
  const flatSummary = timed && !plotElevation && flatHeights ? elevationRangeLabel : null

  const totalDistanceLabel = formatRouteDistance(totalDistance)
  const summaryDistanceLabel = totalDistanceLabel.endsWith(' m')
    ? `${totalDistanceLabel} route`
    : totalDistanceLabel

  const summaryLabel = plotElevation
    ? timed
      ? `${elevationRangeLabel} · ${summaryDistanceLabel}`
      : elevationRangeLabel
    : `${totalDistanceLabel} · ${elevationRangeLabel ?? formatRouteElapsed(geometry.xSpan)}`

  const regionAriaLabel = !timed
    ? 'Measured elevation profile'
    : plotElevation
      ? 'Measured elevation over elapsed time'
      : 'Measured cumulative distance over elapsed time'

  const svgAriaLabel = !timed
    ? 'Distance-scaled measured elevation profile'
    : plotElevation
      ? 'Elapsed-time measured elevation profile'
      : 'Elapsed-time cumulative distance profile'

  const headingLabel = !timed
    ? 'Elevation profile'
    : plotElevation
      ? 'Elevation over time'
      : 'Distance over time'

  const lineId = `${id}line`
  const areaId = `${id}area`
  const clipId = `${id}clip`
  const areaGradId = `${id}areaGrad`
  const activeAreaGradId = `${id}activeAreaGrad`
  const lineGradId = `${id}lineGrad`
  const hatchId = `${id}hatch`
  const hintId = `${id}hint`
  const repeatKeyId = `${id}repeatKey`

  return (
    <div
      role="region"
      aria-label={regionAriaLabel}
      data-has-repeats={hasRepeats ? 'true' : undefined}
      className="route-profile flex flex-wrap content-start items-center gap-x-2 border-t border-slate-800/80 bg-slate-950/90 px-2 pt-2.5 pb-1.5 sm:px-3"
    >
      <div className="route-profile-header mb-1 flex w-full flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 px-1 text-[11px] text-slate-400">
        <span className="font-medium tracking-wide text-slate-300">{headingLabel}</span>
        {flatSummary ? (
          <span className="tabular-nums text-slate-400">
            <span className="route-profile-summary">{totalDistanceLabel} · </span>
            <span>{flatSummary}</span>
          </span>
        ) : (
          <span className="route-profile-summary tabular-nums text-slate-400">{summaryLabel}</span>
        )}
      </div>
      <div
        ref={containerRef}
        className="route-profile-plot w-full"
        style={{ height: PROFILE_HEIGHT }}
      >
        <svg
          ref={svgRef}
          data-testid="elevation-profile-svg"
          aria-label={svgAriaLabel}
          aria-describedby={hasRepeats ? `${hintId} ${repeatKeyId}` : hintId}
          viewBox={`0 0 ${width} ${PROFILE_HEIGHT}`}
          className="block h-full w-full touch-pan-y touch-pinch-zoom cursor-ew-resize select-none"
          style={{ touchAction: 'pan-y pinch-zoom' }}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerCancel}
          onLostPointerCapture={handleLostPointerCapture}
        >
          <defs>
            <path id={lineId} d={geometry.linePath} />
            <path id={areaId} d={geometry.areaPath} />
            <clipPath id={clipId}>
              <rect x={fmtCoord(clipX)} y="0" width={fmtCoord(clipWidth)} height={PROFILE_HEIGHT} />
            </clipPath>
            <linearGradient
              id={areaGradId}
              x1="0"
              y1={geometry.padTop}
              x2="0"
              y2={PLOT_BOTTOM}
              gradientUnits="userSpaceOnUse"
            >
              <stop offset="0%" stopColor="#2dd4bf" stopOpacity="0.28" />
              <stop offset="100%" stopColor="#0f172a" stopOpacity="0.02" />
            </linearGradient>
            <linearGradient
              id={activeAreaGradId}
              x1="0"
              y1={geometry.padTop}
              x2="0"
              y2={PLOT_BOTTOM}
              gradientUnits="userSpaceOnUse"
            >
              <stop offset="0%" stopColor="#fde68a" stopOpacity="0.32" />
              <stop offset="100%" stopColor="#f59e0b" stopOpacity="0.03" />
            </linearGradient>
            <linearGradient
              id={lineGradId}
              x1={geometry.padLeft}
              y1="0"
              x2={geometry.plotRight}
              y2="0"
              gradientUnits="userSpaceOnUse"
            >
              <stop offset="0%" stopColor="#67e8f9" />
              <stop offset="100%" stopColor="#6ee7b7" />
            </linearGradient>
            {hasRepeats && (
              <pattern
                id={hatchId}
                width="6"
                height="6"
                patternUnits="userSpaceOnUse"
                patternTransform="rotate(45)"
              >
                <line
                  x1="0"
                  y1="0"
                  x2="0"
                  y2="6"
                  stroke="#94a3b8"
                  strokeOpacity="0.2"
                  strokeWidth="1.2"
                />
              </pattern>
            )}
          </defs>

          {/* Quiet repeated-position spans when consecutive samples share coordinates */}
          {geometry.repeatedSpans.map((span) => (
            <g key={span.key} data-testid="profile-repeated-span" pointerEvents="none">
              <rect
                x={span.x}
                y={geometry.padTop}
                width={span.width}
                height={geometry.plotHeight}
                fill="#94a3b8"
                fillOpacity="0.1"
              />
              <rect
                x={span.x}
                y={geometry.padTop}
                width={span.width}
                height={geometry.plotHeight}
                fill={`url(#${hatchId})`}
              />
              <rect
                x={span.x}
                y={PLOT_BOTTOM - 2}
                width={span.width}
                height="2"
                fill="#94a3b8"
                fillOpacity="0.55"
              />
            </g>
          ))}

          {/* Top measured distance landmarks across timed hilly elevation profiles */}
          {geometry.distanceAxisLabel && (
            <text
              data-testid="profile-distance-axis-label"
              pointerEvents="none"
              x={DISTANCE_AXIS_X}
              y={geometry.padTop - LANDMARK_LABEL_OFFSET}
              textAnchor="start"
              fill="#93c5fd"
              fillOpacity="0.85"
              fontSize={LANDMARK_FONT_SIZE}
            >
              {geometry.distanceAxisLabel}
            </text>
          )}
          {geometry.distanceLandmarks.length > 0 && (
            <g data-testid="profile-distance-landmarks" pointerEvents="none">
              <line
                x1={geometry.padLeft}
                y1={geometry.padTop}
                x2={geometry.plotRight}
                y2={geometry.padTop}
                stroke="#1e293b"
                strokeWidth="1"
              />
              {geometry.distanceLandmarks.map((lm) => (
                <g key={lm.distance}>
                  <line
                    x1={lm.x}
                    y1={lm.label ? geometry.padTop - 6 : geometry.padTop - 3.5}
                    x2={lm.x}
                    y2={geometry.padTop}
                    stroke="#93c5fd"
                    strokeOpacity={lm.label ? '0.85' : '0.45'}
                    strokeWidth="1"
                  />
                  {lm.label && (
                    <text
                      x={lm.x}
                      y={geometry.padTop - LANDMARK_LABEL_OFFSET}
                      textAnchor="middle"
                      fill="#93c5fd"
                      fontSize={LANDMARK_FONT_SIZE}
                      className="tabular-nums"
                    >
                      {lm.label}
                    </text>
                  )}
                </g>
              ))}
            </g>
          )}

          {/* Horizontal gridlines and y-axis ticks */}
          {geometry.yTicks.map((tick) => (
            <g key={tick.value}>
              <line
                x1={geometry.padLeft}
                y1={tick.y}
                x2={geometry.plotRight}
                y2={tick.y}
                stroke="#1e293b"
                strokeDasharray="3 4"
                strokeWidth="1"
              />
              <text
                x={geometry.padLeft - 8}
                y={tick.y}
                textAnchor="end"
                dominantBaseline="central"
                fill="#94a3b8"
                fontSize={AXIS_FONT_SIZE}
                className="tabular-nums"
              >
                {tick.label}
              </text>
            </g>
          ))}

          {/* Baseline axis and x-axis ticks */}
          <line
            x1={geometry.padLeft}
            y1={PLOT_BOTTOM}
            x2={geometry.plotRight}
            y2={PLOT_BOTTOM}
            stroke="#334155"
            strokeWidth="1"
          />
          {geometry.xTicks.map((tick) => (
            <g key={tick.value}>
              <line
                x1={tick.x}
                y1={PLOT_BOTTOM}
                x2={tick.x}
                y2={PLOT_BOTTOM + 4}
                stroke="#475569"
                strokeWidth="1"
              />
              <text
                x={tick.x}
                y={PLOT_BOTTOM + 18}
                textAnchor={tick.anchor}
                fill="#94a3b8"
                fontSize={AXIS_FONT_SIZE}
                className="tabular-nums"
              >
                {tick.label}
              </text>
            </g>
          ))}

          {/* Full primary area + curve */}
          <use href={`#${areaId}`} fill={`url(#${areaGradId})`} />
          <use
            href={`#${lineId}`}
            fill="none"
            stroke={`url(#${lineGradId})`}
            strokeWidth="2.2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />

          {/* Traversed or measured segment clipped via SVG clipPath without reslicing */}
          {showActiveTrack && (
            <g clipPath={`url(#${clipId})`}>
              <use href={`#${areaId}`} fill={`url(#${activeAreaGradId})`} />
              <use
                data-testid="profile-active-track"
                href={`#${lineId}`}
                fill="none"
                stroke="#fde68a"
                strokeWidth="2.6"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </g>
          )}

          {/* Stationary segment anchor marker, rendered behind current crosshair */}
          {anchor && (
            <polygon
              data-testid="profile-anchor"
              pointerEvents="none"
              points={diamondPoints(anchor.x, anchor.y, anchorCoincides ? 10 : 4.8)}
              fill={anchorCoincides ? 'none' : '#c4b5fd'}
              stroke={anchorCoincides ? '#c4b5fd' : '#04101d'}
              strokeWidth="1.5"
              strokeLinejoin="round"
            />
          )}

          {/* Linked crosshair and inspected sample touch handle */}
          <g data-testid="profile-crosshair" pointerEvents="none">
            <line
              x1={sx}
              y1={geometry.padTop}
              x2={sx}
              y2={PLOT_BOTTOM}
              stroke="#e2e8f0"
              strokeOpacity="0.7"
              strokeWidth="1.25"
              strokeDasharray="3 3"
            />
            <line
              x1={geometry.padLeft}
              y1={sy}
              x2={sx}
              y2={sy}
              stroke="#fde68a"
              strokeOpacity="0.38"
              strokeWidth="1"
              strokeDasharray="2 3"
            />
            <rect
              x={fmtCoord(selectedX - 4)}
              y={PLOT_BOTTOM - 1.5}
              width="8"
              height="3"
              rx="1.5"
              fill="#fde68a"
            />
            <circle
              cx={sx}
              cy={sy}
              r="9"
              fill="#fbbf24"
              fillOpacity="0.16"
              stroke="#fde68a"
              strokeOpacity="0.55"
              strokeWidth="1.25"
            />
            <circle cx={sx} cy={sy} r="4.4" fill="#ffffff" stroke="#04101d" strokeWidth="1.8" />
          </g>
        </svg>
      </div>
      <p id={hintId} className="mt-0.5 pl-1 text-[11px] text-slate-400">
        <span className="text-teal-300/90">Scrub or tap</span> to inspect
      </p>
      {hasRepeats && (
        <span
          id={repeatKeyId}
          className="route-profile-repeat-key mt-0.5 inline-flex items-center gap-1.5 whitespace-nowrap px-1 text-[11px] text-slate-300/90"
        >
          <span
            aria-hidden="true"
            className="inline-block h-2.5 w-3 shrink-0 rounded-[1px] border-b border-slate-400/80 bg-slate-400/20"
            style={{
              backgroundImage:
                'repeating-linear-gradient(135deg, rgba(148,163,184,0.35) 0 1px, transparent 1px 3px)',
            }}
          />
          Same position
        </span>
      )}
    </div>
  )
})
