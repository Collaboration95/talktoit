import { memo, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { PointerEvent } from 'react'
import { formatNumber } from '@/lib/format'
import { buildRouteDepth, frontSampleAt } from './route-depth'
import {
  buildCurtainPath,
  buildElevationRibsPath,
  buildPointTokens,
  clientToSvgPoint,
  diamondPoints,
  findNearestRouteSample,
  fmtCoord,
  normalizeAngle,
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
import { RouteEndpointMarkers, RouteInstrumentBar, RouteSvgBackdrop } from './route-hud'
import {
  COS_PITCH,
  VIEWBOX_HEIGHT,
  VIEWBOX_WIDTH,
  type PreparedRoute,
  type ScreenPoint,
} from './route-projection'
import { buildTrailPath, findOutboundDirectionCue, sliceTrailPath } from './route-trail'

export interface RouteSceneProps {
  routeKey?: PreparedRoute | object
  screen: readonly ScreenPoint[]
  tilted: boolean
  tiltedScreenRadius?: number
  exaggeration: number
  autoExaggeration?: number
  rotation: number
  northAngle: number
  scale: number
  totalDistance: number
  combinedEndpoints: boolean
  selectedIndex: number
  expanded?: boolean
  anchorIndex?: number | null
  onRotate: (nextAngle: number) => void
  onSelectSample: (index: number) => void
  onToggleNaturalHeight?: () => void
}

interface SceneViewBox {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

const TILTED_VIEWBOX: SceneViewBox = { x: 100, y: 0, width: 440, height: VIEWBOX_HEIGHT }
const EXPANDED_TILTED_MIN_WIDTH = 300
const EXPANDED_TILTED_SIDE_PAD = 22
const OVERHEAD_VIEWBOX: SceneViewBox = {
  x: 0,
  y: 0,
  width: VIEWBOX_WIDTH,
  height: VIEWBOX_HEIGHT,
}

function getExpandedTiltedViewBox(tiltedScreenRadius?: number): SceneViewBox {
  if (
    tiltedScreenRadius === undefined ||
    !Number.isFinite(tiltedScreenRadius) ||
    tiltedScreenRadius <= 0
  ) {
    return TILTED_VIEWBOX
  }
  const fittedWidth = Math.ceil(tiltedScreenRadius + EXPANDED_TILTED_SIDE_PAD) * 2
  const width = Math.max(EXPANDED_TILTED_MIN_WIDTH, Math.min(TILTED_VIEWBOX.width, fittedWidth))
  return {
    x: (VIEWBOX_WIDTH - width) / 2,
    y: 0,
    width,
    height: VIEWBOX_HEIGHT,
  }
}

const ENDPOINT_OVERLAP_PX = 4
const OUTBOUND_CUE_CLEARANCE = 24
const OUTBOUND_CUE_STEM_CLEARANCE = 8
const OUTBOUND_CUE_GROUND_CLEARANCE = 11
const OUTBOUND_CHEVRON_PATH = 'M-3.5,-4.5 L2.5,0 L-3.5,4.5'

function isOutboundCueClear(
  cue: { readonly x: number; readonly y: number },
  selected: ScreenPoint,
  tilted: boolean,
): boolean {
  const dx = cue.x - selected.x
  const startDist = Math.hypot(dx, cue.y - selected.y)
  if (!Number.isFinite(startDist) || startDist < OUTBOUND_CUE_CLEARANCE) return false
  if (!tilted) return true
  if (!Number.isFinite(selected.ground)) return false
  const loY = Math.min(selected.y, selected.ground)
  const hiY = Math.max(selected.y, selected.ground)
  const stemY = Math.max(loY, Math.min(hiY, cue.y))
  return (
    Math.hypot(dx, cue.y - stemY) >= OUTBOUND_CUE_STEM_CLEARANCE &&
    Math.hypot(dx, cue.y - selected.ground) >= OUTBOUND_CUE_GROUND_CLEARANCE
  )
}

function clientToScenePoint(
  svg: SVGSVGElement,
  clientX: number,
  clientY: number,
  viewBox: SceneViewBox,
): { x: number; y: number } | null {
  try {
    const ctm = svg.getScreenCTM?.()
    if (ctm && Math.abs(ctm.a * ctm.d - ctm.b * ctm.c) > 1e-9) {
      const inv = ctm.inverse()
      const x = clientX * inv.a + clientY * inv.c + inv.e
      const y = clientX * inv.b + clientY * inv.d + inv.f
      if (Number.isFinite(x) && Number.isFinite(y)) return { x, y }
    }
  } catch {
    // Fall back to bounding-rect mapping when CTM is unavailable or singular.
  }

  const point = clientToSvgPoint(svg, clientX, clientY, viewBox.width, viewBox.height)
  return point && { x: viewBox.x + point.x, y: viewBox.y + point.y }
}

export const RouteScene = memo(function RouteScene({
  routeKey,
  screen,
  tilted,
  tiltedScreenRadius,
  exaggeration,
  autoExaggeration = exaggeration,
  rotation,
  northAngle,
  scale,
  totalDistance,
  combinedEndpoints,
  selectedIndex,
  expanded = false,
  anchorIndex = null,
  onRotate,
  onSelectSample,
  onToggleNaturalHeight,
}: RouteSceneProps) {
  const id = useId()
  const svgRef = useRef<SVGSVGElement | null>(null)
  const gestureRef = useRef<SvgGesture | null>(null)
  const [isDragging, setIsDragging] = useState(false)

  useLayoutEffect(() => {
    if (resetSvgGesture(gestureRef, svgRef.current)) setIsDragging(false)
  }, [tilted, expanded, exaggeration, routeKey])

  const viewBox = !tilted
    ? OVERHEAD_VIEWBOX
    : expanded
      ? getExpandedTiltedViewBox(tiltedScreenRadius)
      : TILTED_VIEWBOX

  // Path construction is memoized purely on projection geometry, never on sample selection.
  const geometry = useMemo(() => {
    const { trailTokens, groundTokens } = buildPointTokens(screen)
    let minY = VIEWBOX_HEIGHT
    let maxY = 0
    if (tilted) {
      for (const p of screen) {
        if (p.y < minY) minY = p.y
        if (p.ground > maxY) maxY = p.ground
      }
    }
    if (minY >= maxY) {
      minY = 0
      maxY = VIEWBOX_HEIGHT
    }
    const depth = tilted ? buildRouteDepth(screen) : null
    const trail = buildTrailPath(screen, trailTokens, depth?.gaps ?? [])
    return {
      trail,
      fullGroundPoints: tilted ? groundTokens.join(' ') : '',
      curtainPath: tilted ? buildCurtainPath(screen) : '',
      ribsPath: tilted ? buildElevationRibsPath(screen, 16) : '',
      depth,
      minY,
      maxY,
    }
  }, [screen, tilted])

  const cue = useMemo(
    () =>
      combinedEndpoints &&
      screen.length > 2 &&
      Math.hypot(
        screen[screen.length - 1]!.x - screen[0]!.x,
        screen[screen.length - 1]!.y - screen[0]!.y,
      ) < ENDPOINT_OVERLAP_PX
        ? findOutboundDirectionCue(screen, geometry.depth?.gaps ?? [])
        : null,
    [combinedEndpoints, screen, geometry.depth],
  )

  const selected = screen[selectedIndex] ?? screen[0]!
  const start = screen[0]!
  const end = screen[screen.length - 1]!
  const hasEnd = screen.length > 1
  const overlapsEndpoint = (pt: ScreenPoint, px = ENDPOINT_OVERLAP_PX) =>
    Math.hypot(pt.x - start.x, pt.y - start.y) < px ||
    (hasEnd && Math.hypot(pt.x - end.x, pt.y - end.y) < px)
  const selectedOverlapsEndpoint = overlapsEndpoint(selected)

  const anchor = anchorIndex !== null ? (screen[anchorIndex] ?? null) : null
  const anchorAtEndpoint = anchor !== null && overlapsEndpoint(anchor, 9)
  const anchorAtSelected =
    anchor !== null && Math.hypot(anchor.x - selected.x, anchor.y - selected.y) < 6
  const anchorOutline = anchorAtEndpoint || anchorAtSelected
  const anchorRadius = anchorAtEndpoint ? 15 : anchorAtSelected ? 12.5 : 5.2

  const traversedTrail = sliceTrailPath(
    geometry.trail,
    screen,
    anchor !== null && anchorIndex !== null ? anchorIndex : 0,
    selectedIndex,
  )
  const outboundTransform =
    combinedEndpoints &&
    selectedIndex === 0 &&
    anchorIndex === null &&
    !traversedTrail &&
    cue &&
    isOutboundCueClear(cue, selected, tilted)
      ? `translate(${fmtCoord(cue.x)} ${fmtCoord(cue.y)}) rotate(${fmtCoord(cue.angleDeg)})`
      : null

  const sx = fmtCoord(selected.x)
  const sy = fmtCoord(selected.y)
  const sg = fmtCoord(selected.ground)

  function handlePointerDown(e: PointerEvent<SVGSVGElement>) {
    const wasDragging = gestureRef.current?.phase === 'dragging'
    const res = beginSvgGesture(gestureRef, e, false, rotation)
    if (wasDragging && res !== 'ignore' && res !== 'drag') setIsDragging(false)
  }

  function handlePointerMove(e: PointerEvent<SVGSVGElement>) {
    const move = moveSvgGesture(gestureRef, e, tilted)
    if (move === 'ended-drag') {
      setIsDragging(false)
      return
    }
    if (move !== 'drag-start' && move !== 'drag') return
    if (move === 'drag-start') setIsDragging(true)

    const gesture = gestureRef.current
    if (!gesture) return
    const rectWidth = e.currentTarget.getBoundingClientRect().width
    const degreesPerPixel = 180 / Math.max(240, rectWidth || VIEWBOX_WIDTH)
    onRotate(normalizeAngle(gesture.originValue + (e.clientX - gesture.startX) * degreesPerPixel))
  }

  function handlePointerUp(e: PointerEvent<SVGSVGElement>) {
    const end = endSvgGesture(gestureRef, e)
    if (end === 'ended-drag') {
      setIsDragging(false)
      return
    }
    if (end !== 'tap') return

    const rect = e.currentTarget.getBoundingClientRect()
    if (
      rect.width > 0 &&
      rect.height > 0 &&
      (e.clientX < rect.left ||
        e.clientX > rect.right ||
        e.clientY < rect.top ||
        e.clientY > rect.bottom)
    ) {
      return
    }
    const pt = clientToScenePoint(e.currentTarget, e.clientX, e.clientY, viewBox)
    if (!pt) return
    const liveScale =
      rect.width > 0 && rect.height > 0
        ? Math.min(rect.width / viewBox.width, rect.height / viewBox.height)
        : 1
    const hit =
      (geometry.depth ? frontSampleAt(geometry.depth, pt.x, pt.y) : null) ??
      findNearestRouteSample(screen, pt.x, pt.y, Math.max(24, Math.min(44, 28 / liveScale)))
    if (hit !== null) onSelectSample(hit)
  }

  function handlePointerCancel(e: PointerEvent<SVGSVGElement>) {
    if (cancelSvgGesture(gestureRef, e)) setIsDragging(false)
  }

  function handleLostPointerCapture(e: PointerEvent<SVGSVGElement>) {
    if (loseSvgGestureCapture(gestureRef, e)) setIsDragging(false)
  }

  const trailCap = geometry.depth?.gaps.length ? 'butt' : 'round'
  const cursorClass = tilted ? (isDragging ? 'cursor-grabbing' : 'cursor-grab') : 'cursor-crosshair'
  const aspectClass = tilted
    ? 'aspect-[33/20] sm:aspect-[2/1] lg:aspect-[9/4]'
    : 'aspect-[9/5] sm:aspect-[40/17]'
  const canToggleHeight = tilted && autoExaggeration > 1 && onToggleNaturalHeight !== undefined
  const isNaturalHeight = canToggleHeight && exaggeration === 1
  const heightText = tilted ? `Height ×${formatNumber(exaggeration)}` : ''
  const heightToggleLabel = canToggleHeight
    ? isNaturalHeight
      ? `${heightText}. Exaggerate height ${formatNumber(autoExaggeration)} times`
      : `${heightText}. Use equal height and distance scales`
    : ''

  return (
    <div>
      {/* Unobstructed route plot area; all HUD chrome lives in the instrument row below */}
      <div className={`overflow-hidden bg-slate-950 ${aspectClass}`}>
        <svg
          ref={svgRef}
          role="img"
          aria-label={
            tilted ? 'Tilted route with measured GPX elevation' : 'Overhead route, north up'
          }
          viewBox={`${viewBox.x} ${viewBox.y} ${viewBox.width} ${viewBox.height}`}
          preserveAspectRatio="xMidYMid meet"
          className={`block h-full w-full select-none ${
            tilted ? 'touch-pan-y touch-pinch-zoom' : 'touch-auto'
          } ${cursorClass}`}
          style={{ touchAction: tilted ? 'pan-y pinch-zoom' : 'auto' }}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerCancel}
          onLostPointerCapture={handleLostPointerCapture}
        >
          <RouteSvgBackdrop
            id={id}
            gridTransform={
              tilted
                ? `translate(320 136) scale(1 ${COS_PITCH.toFixed(4)}) rotate(${-rotation})`
                : undefined
            }
          >
            <linearGradient
              id={`${id}curtain`}
              gradientUnits="userSpaceOnUse"
              x1="0"
              y1={fmtCoord(geometry.minY)}
              x2="0"
              y2={fmtCoord(geometry.maxY)}
            >
              <stop offset="0%" stopColor="#5eead4" stopOpacity="0.25" />
              <stop offset="55%" stopColor="#14b8a6" stopOpacity="0.12" />
              <stop offset="100%" stopColor="#0f766e" stopOpacity="0.02" />
            </linearGradient>
          </RouteSvgBackdrop>

          {tilted && hasEnd && (
            <g data-testid="route-elevation-curtain" fill="none" strokeLinejoin="round">
              <polyline
                points={geometry.fullGroundPoints}
                stroke="#020617"
                strokeOpacity="0.55"
                strokeWidth="4.5"
              />
              <polyline
                points={geometry.fullGroundPoints}
                stroke="#4c6e89"
                strokeDasharray="4 4"
                strokeWidth="1.6"
              />
              {geometry.curtainPath && (
                <path
                  d={geometry.curtainPath}
                  fill={`url(#${id}curtain)`}
                  fillRule="nonzero"
                  stroke="none"
                />
              )}
              {geometry.ribsPath && (
                <path d={geometry.ribsPath} stroke="#5eead4" strokeOpacity="0.17" strokeWidth="1" />
              )}
            </g>
          )}

          {geometry.trail.full && (
            <g fill="none" strokeLinecap={trailCap} strokeLinejoin="round">
              <path d={geometry.trail.full} stroke="#030d19" strokeWidth="8.5" />
              <path
                d={geometry.trail.full}
                stroke={`url(#${id}trail)`}
                strokeOpacity="0.22"
                strokeWidth="7.5"
              />
              <path d={geometry.trail.full} stroke={`url(#${id}trail)`} strokeWidth="3.4" />
            </g>
          )}

          {outboundTransform && (
            <g
              data-testid="route-outbound-chevron"
              aria-hidden="true"
              pointerEvents="none"
              transform={outboundTransform}
              fill="none"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path
                d={OUTBOUND_CHEVRON_PATH}
                stroke="#030d19"
                strokeOpacity="0.55"
                strokeWidth="3.8"
              />
              <path d={OUTBOUND_CHEVRON_PATH} stroke="#99f6e4" strokeWidth="2.1" />
            </g>
          )}

          {traversedTrail && (
            <g
              data-testid="route-active-track"
              fill="none"
              strokeLinecap={trailCap}
              strokeLinejoin="round"
            >
              <path d={traversedTrail} stroke="#f59e0b" strokeOpacity="0.38" strokeWidth="8" />
              <path d={traversedTrail} stroke="#fde68a" strokeOpacity="0.96" strokeWidth="3.8" />
            </g>
          )}

          {anchor && (
            <polygon
              data-testid="route-anchor-point"
              pointerEvents="none"
              points={diamondPoints(anchor.x, anchor.y, anchorRadius)}
              fill={anchorOutline ? 'none' : '#c4b5fd'}
              stroke={anchorOutline ? '#c4b5fd' : '#04101d'}
              strokeWidth={anchorOutline ? '1.75' : '1.6'}
              strokeLinejoin="round"
            />
          )}

          <g data-testid="route-selected-point">
            {tilted && (
              <>
                <line
                  x1={sx}
                  y1={sg}
                  x2={sx}
                  y2={sy}
                  stroke="#f8fafc"
                  strokeOpacity="0.88"
                  strokeWidth="1.6"
                  strokeDasharray="3 3"
                />
                <circle cx={sx} cy={sg} r="3.2" fill="#fde68a" stroke="#04101d" strokeWidth="1.4" />
              </>
            )}
            <circle
              cx={sx}
              cy={sy}
              r={selectedOverlapsEndpoint ? '15.5' : '13'}
              fill="#fde68a"
              fillOpacity="0.22"
            />
            <circle
              cx={sx}
              cy={sy}
              r={selectedOverlapsEndpoint ? '11.2' : '8.5'}
              fill="none"
              stroke="#ffffff"
              strokeWidth="2.4"
            />
            {!selectedOverlapsEndpoint && (
              <circle
                data-testid="route-selected-center-dot"
                cx={sx}
                cy={sy}
                r="3.2"
                fill="#ffffff"
                stroke="#04101d"
                strokeWidth="1.3"
              />
            )}
          </g>

          <RouteEndpointMarkers
            start={start}
            end={end}
            hasEnd={hasEnd}
            combinedEndpoints={combinedEndpoints}
          />
        </svg>
      </div>

      {/* Fixed-px spacing matches measured scale and 44px compass; flex-wraps as fallback */}
      <RouteInstrumentBar
        svgRef={svgRef}
        measureKey={expanded}
        viewBoxWidth={viewBox.width}
        viewBoxHeight={viewBox.height}
        scale={scale}
        distance={totalDistance}
        northAngle={northAngle}
        center={
          canToggleHeight ? (
            <button
              type="button"
              aria-label={heightToggleLabel}
              title={heightToggleLabel}
              onClick={onToggleNaturalHeight}
              className={`inline-flex min-h-[max(36px,calc(2lh+8px))] w-[clamp(76px,4.75rem,86px)] items-center justify-center gap-[4px] rounded-lg border px-[4px] py-[3px] text-center text-[0.6875rem] font-medium leading-[1.2] tabular-nums transition-colors motion-reduce:transition-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-300 sm:w-[clamp(90px,5.625rem,104px)] md:min-h-[36px] md:w-[max(90px,5.625rem)] ${
                isNaturalHeight
                  ? 'border-slate-600/90 bg-slate-900 text-slate-100 hover:border-teal-400/70 hover:text-white active:bg-slate-800'
                  : 'border-teal-600/80 bg-teal-950/80 text-teal-100 hover:border-teal-400/80 hover:bg-teal-950 hover:text-white active:bg-teal-900/70'
              }`}
            >
              <svg
                viewBox="0 0 12 12"
                className="route-height-icon hidden h-[10px] w-[10px] shrink-0 opacity-80 sm:block"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
                focusable="false"
              >
                <path d="M6 1.75v8.5M3.75 4 6 1.75 8.25 4M3.75 8 6 10.25 8.25 8" />
              </svg>
              <span>{heightText}</span>
            </button>
          ) : tilted ? (
            <span className="inline-block max-w-[86px] rounded-md border border-teal-800/70 bg-teal-950/70 px-[5px] py-0.5 text-center text-[0.6875rem] font-medium leading-[1.2] tabular-nums text-teal-200 sm:max-w-[104px] md:max-w-none">
              {heightText}
            </span>
          ) : (
            <span className="inline-block max-w-[86px] text-center text-[0.6875rem] font-medium leading-[1.2] text-slate-300 sm:max-w-none">
              North up
            </span>
          )
        }
      />
    </div>
  )
})
