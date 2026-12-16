import { Fragment, useCallback, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent, PointerEvent } from 'react'
import { formatNumber } from '@/lib/format'
import { RouteElevationProfile } from './route-elevation-profile'
import { useExpandedRouteModal } from './route-explorer-modal'
import { formatPointReadout, formatSegmentReadout } from './route-format'
import { RouteEndpointLegend } from './route-hud'
import {
  nearestSample,
  prepareRoute,
  projectPreparedRoute,
  type PreparedRoute,
  type RouteProps,
} from './route-projection'
import { RouteScene } from './route-scene'
import { RouteSections } from './route-sections'
import { computeRouteSplits, type RouteSplit } from './route-splits'
import { useRouteTour } from './route-tour'
import { RouteTourControls } from './route-tour-controls'
import './route-explorer.css'

const DEFAULT_ROTATION = 25
const ROTATE_ARROW_STEP = 5
const ROTATE_PAGE_STEP = 30
const ENDPOINT_OVERLAP_PX = 4
const VIEW_MODES = [
  { label: 'Overhead', compact: '2D' },
  { label: '3D elevation', compact: '3D' },
] as const

function ExpandToggleIcon({ expanded, back }: { expanded: boolean; back?: boolean }) {
  return (
    <svg
      viewBox="0 0 20 20"
      className="h-[20px] w-[20px] shrink-0"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path
        d={
          back
            ? 'M12.25 4.75 7 10l5.25 5.25'
            : expanded
              ? 'M16.5 8.5h-5v-5M17 3l-5.5 5.5M3.5 11.5h5v5M3 17l5.5-5.5'
              : 'M12 3h5v5M17 3l-5.5 5.5M8 17H3v-5M3 17l5.5-5.5'
        }
      />
    </svg>
  )
}

function handleRangeKeyDown(
  e: KeyboardEvent<HTMLInputElement>,
  value: number,
  min: number,
  max: number,
  step: number,
  pageStep: number,
  onChangeValue: (next: number) => void,
) {
  if (max <= min) return
  const targets: Record<string, number> = {
    ArrowRight: value + step,
    ArrowUp: value + step,
    ArrowLeft: value - step,
    ArrowDown: value - step,
    PageUp: value + pageStep,
    PageDown: value - pageStep,
    Home: min,
    End: max,
  }
  const next = targets[e.key]
  if (next === undefined) return
  e.preventDefault()
  onChangeValue(Math.max(min, Math.min(max, next)))
}

function routeGuidance(
  { distances, heights, elapsedSeconds, totalDistance, canTilt, overheadScale }: PreparedRoute,
  tilted: boolean,
  exaggeration: number,
) {
  if (tilted) {
    if (exaggeration === 1) {
      return 'Drag to rotate. Height is at true scale.'
    }
    return elapsedSeconds
      ? 'Drag to rotate. Dashed line shows lowest height.'
      : 'Drag to rotate. The dashed line shows the GPX track at its lowest elevation.'
  }
  if (canTilt) {
    return elapsedSeconds
      ? 'Tap route to inspect GPX height.'
      : 'Tap the route to inspect a recorded GPX height.'
  }
  if (distances.length === 1) {
    return heights ? 'One recorded GPX point.' : 'One GPX point with no recorded height.'
  }
  if (!heights) {
    return elapsedSeconds && totalDistance > 0
      ? '3D view needs a GPX height at every point.'
      : 'The profile and 3D view need a recorded GPX height at every point.'
  }
  if (!totalDistance || overheadScale <= 0) {
    return 'These points have no horizontal distance to plot.'
  }
  return 'All recorded GPX heights are equal.'
}

export default function RouteExplorer({
  coordinates,
  elevations,
  elapsedSeconds = null,
  trackDistances = null,
  partContext = null,
}: RouteProps) {
  const traceInputId = useId()
  const tourNoteId = useId()
  const surfaceRef = useRef<HTMLElement>(null)
  const headerRef = useRef<HTMLDivElement>(null)
  const toggleButtonRef = useRef<HTMLButtonElement>(null)
  const traceInputRef = useRef<HTMLInputElement>(null)
  const sectionsListRef = useRef<HTMLDivElement>(null)
  const [rotation, setRotation] = useState(DEFAULT_ROTATION)
  const [overhead, setOverhead] = useState(false)
  const [naturalHeightRoute, setNaturalHeightRoute] = useState<PreparedRoute | null>(null)
  const [anchor, setAnchor] = useState<{
    route: PreparedRoute
    index: number
    fromSection?: boolean
    section?: { number: number; total: number; endIndex: number }
  } | null>(null)

  const prepared = useMemo(
    () => prepareRoute({ coordinates, elevations, elapsedSeconds, trackDistances }),
    [coordinates, elevations, elapsedSeconds, trackDistances],
  )
  const naturalHeight =
    prepared !== null && prepared.exaggeration > 1 && naturalHeightRoute === prepared
  if (naturalHeightRoute && naturalHeightRoute !== prepared) setNaturalHeightRoute(null)

  const {
    canTour,
    selectedIndex: index,
    isPlaying,
    isAtEnd,
    progressRingRef,
    togglePlayPause,
    resetTour,
    pauseTour,
    selectManualSample,
  } = useRouteTour(prepared)

  const projected = useMemo(
    () =>
      prepared ? projectPreparedRoute(prepared, overhead ? null : rotation, naturalHeight) : null,
    [prepared, overhead, rotation, naturalHeight],
  )

  const canExpand = canTour && projected !== null && projected.scale > 0

  const { isExpanded, placeholderHeight, fromSection, toggleExpanded, expandFromSection } =
    useExpandedRouteModal({
      enabled: canExpand,
      routeKey: prepared,
      surfaceRef,
      toggleButtonRef,
      scrollTargetRef: sectionsListRef,
    })

  const splits = useMemo(
    () => (canExpand ? computeRouteSplits(prepared, coordinates) : []),
    [canExpand, prepared, coordinates],
  )

  const handleSelectSection = useCallback(
    (split: RouteSplit, sectionNumber: number, trigger: HTMLButtonElement) => {
      if (!prepared || !canExpand) return
      selectManualSample(split.endIndex)
      setAnchor({
        route: prepared,
        index: split.startIndex,
        fromSection: true,
        section: { number: sectionNumber, total: splits.length, endIndex: split.endIndex },
      })
      expandFromSection(trigger)
    },
    [prepared, canExpand, splits.length, selectManualSample, expandFromSection],
  )

  const clearAnchorSection = useCallback(() => {
    setAnchor((prev) =>
      prev?.section ? { route: prev.route, index: prev.index, fromSection: true } : prev,
    )
  }, [])

  const handleSelectManualSample = useCallback(
    (nextIndex: number) => {
      selectManualSample(nextIndex)
      setAnchor((prev) =>
        prev?.section && prev.section.endIndex !== nextIndex
          ? { route: prev.route, index: prev.index, fromSection: true }
          : prev,
      )
    },
    [selectManualSample],
  )

  const handleTogglePlay = useCallback(() => {
    clearAnchorSection()
    togglePlayPause()
  }, [clearAnchorSection, togglePlayPause])

  const handleResetTour = useCallback(() => {
    clearAnchorSection()
    resetTour()
  }, [clearAnchorSection, resetTour])

  const handleToggleNaturalHeight = useCallback(() => {
    setNaturalHeightRoute((prev) => (prev === prepared ? null : prepared))
  }, [prepared])

  const handleRotateScene = useCallback(
    (nextAngle: number) => {
      pauseTour()
      setRotation(nextAngle)
    },
    [pauseTour],
  )

  const anchorIndex = isExpanded && anchor?.route === prepared ? anchor.index : null
  const sectionAnchor = anchorIndex !== null && Boolean(anchor?.fromSection)
  const activeSection =
    anchorIndex !== null && anchor?.section && !isPlaying && index === anchor.section.endIndex
      ? anchor.section
      : null
  const sectionLabel = activeSection
    ? `Section ${formatNumber(activeSection.number)} of ${formatNumber(activeSection.total)}`
    : null
  if (anchor && anchorIndex === null) setAnchor(null)

  // Focus after the slider has its new description and the readout has reflowed.
  useLayoutEffect(() => {
    if (anchorIndex !== null && !sectionAnchor) traceInputRef.current?.focus()
  }, [anchorIndex, sectionAnchor])

  const hasSurface = prepared !== null && projected !== null

  // Keep sticky scene offsets and focus scroll margins synced to the actual header block-size.
  useLayoutEffect(() => {
    const surface = surfaceRef.current
    const header = headerRef.current
    if (!surface) return
    if (!isExpanded || !hasSurface || !header) {
      surface.style.removeProperty('--re-header-h')
      return
    }

    let lastHeight = 0
    const syncHeaderHeight = (entry?: ResizeObserverEntry) => {
      const borderBlock = entry?.borderBoxSize?.[0]?.blockSize
      const rectHeight = header.getBoundingClientRect().height
      const raw =
        borderBlock !== undefined && Number.isFinite(borderBlock) && borderBlock > 0
          ? borderBlock
          : Number.isFinite(rectHeight) && rectHeight > 0
            ? rectHeight
            : (entry?.contentRect?.height ?? 0)
      if (!Number.isFinite(raw) || raw <= 0) return
      const nextHeight = Math.ceil(raw)
      if (nextHeight === lastHeight) return
      lastHeight = nextHeight
      surface.style.setProperty('--re-header-h', `${nextHeight}px`)
    }

    syncHeaderHeight()
    if (typeof ResizeObserver === 'undefined') {
      return () => surface.style.removeProperty('--re-header-h')
    }
    const observer = new ResizeObserver((entries) => {
      syncHeaderHeight(entries[entries.length - 1])
    })
    try {
      observer.observe(header, { box: 'border-box' })
    } catch {
      observer.observe(header)
    }
    return () => {
      observer.disconnect()
      surface.style.removeProperty('--re-header-h')
    }
  }, [isExpanded, hasSurface])

  function handleMeasureToggle() {
    if (anchorIndex !== null) {
      setAnchor(null)
      return
    }
    if (!prepared) return
    if (isPlaying) pauseTour()
    setAnchor({ route: prepared, index })
  }

  function handleGesturePointerDown(e: PointerEvent<HTMLElement>) {
    if (!isPlaying || e.isPrimary === false || (e.pointerType === 'mouse' && e.button !== 0)) return
    if (e.target instanceof Element && e.target.closest('button')) return
    pauseTour()
  }

  function handleChartPointerDown(e: PointerEvent<HTMLElement>) {
    if (e.pointerType === 'touch') return
    handleGesturePointerDown(e)
  }

  if (!prepared || !projected) {
    return <p className="text-sm text-slate-600">No route available</p>
  }

  const { screen, tilted, exaggeration, northAngle, scale } = projected
  const {
    distances,
    totalDistance,
    heights,
    elapsedSeconds: validElapsedSeconds,
    low,
    high,
    canTilt,
  } = prepared
  const maxIndex = screen.length - 1
  const totalElapsed = validElapsedSeconds ? validElapsedSeconds[maxIndex]! : null

  const firstCoord = coordinates[0]!
  const lastCoord = coordinates[coordinates.length - 1]!
  const startPoint = screen[0]!
  const endPoint = screen[screen.length - 1]!
  const combinedEndpoints =
    screen.length > 1 &&
    Math.abs(firstCoord[0] - lastCoord[0]) < 1e-6 &&
    Math.abs(firstCoord[1] - lastCoord[1]) < 1e-6 &&
    Math.hypot(endPoint.x - startPoint.x, endPoint.y - startPoint.y) < ENDPOINT_OVERLAP_PX

  const showProfile =
    (heights !== null || validElapsedSeconds !== null) && screen.length > 1 && totalDistance > 0
  const point = formatPointReadout(prepared, index)
  const segment =
    anchorIndex !== null
      ? formatSegmentReadout(prepared, anchorIndex, index, activeSection !== null, sectionLabel)
      : null
  const readout = segment ?? point
  const toggleLabel = fromSection
    ? 'Back to route sections'
    : isExpanded
      ? 'Collapse route'
      : 'Expand route'

  const scene = (
    <div
      className="route-explorer-shell"
      style={
        isExpanded && placeholderHeight !== null
          ? { minHeight: `${placeholderHeight}px` }
          : undefined
      }
    >
      <section
        ref={surfaceRef}
        role={isExpanded ? 'dialog' : undefined}
        aria-modal={isExpanded ? true : undefined}
        aria-label="Route explorer"
        data-expanded={isExpanded ? 'true' : undefined}
        data-has-profile={showProfile ? 'true' : 'false'}
        data-timed={validElapsedSeconds ? 'true' : undefined}
        tabIndex={isExpanded ? -1 : undefined}
        className={`route-explorer overflow-hidden bg-slate-950 text-white focus:outline-none ${
          isExpanded ? '' : 'rounded-2xl border border-slate-800/90 shadow-sm'
        }`}
      >
        {/* Instrument header: optional part indicator + endpoint legend + view mode toggle + expand control */}
        <div
          ref={headerRef}
          className="route-explorer-header flex flex-wrap items-center justify-between gap-x-1.5 gap-y-2 border-b border-slate-800/80 px-2.5 py-2 text-xs sm:gap-2 sm:px-4"
        >
          <div className="route-explorer-legend flex min-w-[4.5rem] flex-1 flex-wrap items-center gap-x-2.5 gap-y-0.5 font-medium leading-tight text-slate-200 sm:gap-x-3">
            {partContext && (
              <span
                data-testid="route-part-badge"
                className="route-explorer-part-badge inline-flex shrink-0 items-center whitespace-nowrap rounded-md border border-slate-700/80 bg-slate-900 px-1.5 py-0.5 text-[11px] font-semibold tabular-nums text-teal-200"
              >
                Part {formatNumber(partContext.number)} of {formatNumber(partContext.total)}
              </span>
            )}
            <RouteEndpointLegend combinedEndpoints={combinedEndpoints} hasEnd={screen.length > 1} />
          </div>

          {(canTilt || canExpand) && (
            <div className="route-explorer-header-actions ml-auto flex max-w-full shrink-0 flex-wrap items-center justify-end gap-1 sm:gap-2">
              {canTilt && (
                <div className="route-explorer-mode-group flex max-w-full flex-wrap rounded-lg bg-slate-900 p-0.5 ring-1 ring-slate-800">
                  {VIEW_MODES.map(({ label, compact }, i) => (
                    <button
                      type="button"
                      key={label}
                      aria-label={label}
                      title={label}
                      aria-pressed={tilted === (i === 1)}
                      onClick={() => setOverhead(i === 0)}
                      className="route-explorer-mode-btn min-h-[36px] rounded-md px-2 text-xs font-medium text-slate-300 transition-colors hover:text-white aria-pressed:bg-teal-300 aria-pressed:text-slate-950 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-300 sm:px-3"
                    >
                      <span className="route-explorer-mode-full" aria-hidden="true">
                        {label}
                      </span>
                      <span className="route-explorer-mode-compact" aria-hidden="true">
                        {compact}
                      </span>
                    </button>
                  ))}
                </div>
              )}

              {canExpand && (
                <button
                  ref={toggleButtonRef}
                  type="button"
                  aria-expanded={isExpanded}
                  aria-label={toggleLabel}
                  title={toggleLabel}
                  onClick={toggleExpanded}
                  className={`route-explorer-toggle-btn inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center gap-1.5 rounded-lg border bg-slate-900 text-xs font-medium transition-colors motion-reduce:transition-none hover:text-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-300 ${
                    fromSection
                      ? 'border-teal-400/55 px-2 text-teal-100 hover:border-teal-300 sm:px-2.5'
                      : `border-slate-700/90 text-slate-200 hover:border-teal-400/70 ${
                          canTilt ? 'px-0 sm:px-2.5' : 'px-2.5'
                        }`
                  }`}
                >
                  <ExpandToggleIcon expanded={isExpanded} back={fromSection} />
                  <span
                    aria-hidden="true"
                    className={fromSection || !canTilt ? 'inline' : 'hidden sm:inline'}
                  >
                    {fromSection ? 'Sections' : isExpanded ? 'Collapse' : 'Expand'}
                  </span>
                </button>
              )}
            </div>
          )}
        </div>

        {/* Unobstructed 3D / Overhead Route Scene + fixed-height instrument bar */}
        <div className="route-explorer-scene" onPointerDownCapture={handleChartPointerDown}>
          <RouteScene
            routeKey={prepared}
            expanded={isExpanded}
            screen={screen}
            tilted={tilted}
            tiltedScreenRadius={prepared.tiltedScreenRadius}
            exaggeration={exaggeration}
            autoExaggeration={prepared.exaggeration}
            rotation={rotation}
            northAngle={northAngle}
            scale={scale}
            totalDistance={totalDistance}
            combinedEndpoints={combinedEndpoints}
            selectedIndex={index}
            anchorIndex={anchorIndex}
            onRotate={handleRotateScene}
            onSelectSample={handleSelectManualSample}
            onToggleNaturalHeight={handleToggleNaturalHeight}
          />
        </div>

        {/* Stable dedicated current-point or segment readout directly above the elevation profile */}
        <div className="route-explorer-readout border-t border-slate-800/80 bg-slate-900/75 px-3 py-2 sm:px-4">
          {isExpanded ? (
            <>
              <div
                data-testid={segment ? 'route-segment-readout' : 'route-readout'}
                className="flex min-w-0 flex-col tabular-nums"
              >
                <span
                  className={`route-explorer-readout-meta flex min-w-0 items-start gap-1.5 ${
                    segment ? 'text-violet-200' : 'text-slate-300'
                  }`}
                >
                  {segment && (
                    <span
                      aria-hidden="true"
                      className="mt-[0.4em] inline-block h-[0.48em] w-[0.48em] shrink-0 rotate-45 rounded-[1px] bg-violet-300"
                    />
                  )}
                  <span className="min-w-0">{readout.label}</span>
                </span>{' '}
                <span className="route-explorer-readout-value min-w-0 font-medium text-white">
                  {readout.value.map((part, i) => (
                    <Fragment key={i}>
                      {i > 0 && ' · '}
                      <span className="inline-block max-w-full">{part}</span>
                    </Fragment>
                  ))}
                </span>
              </div>
              <button
                type="button"
                onClick={handleMeasureToggle}
                title={segment ? 'Clear segment measurement' : 'Measure segment from current point'}
                className={`route-explorer-measure-btn inline-flex min-h-9 shrink-0 items-center justify-center rounded-lg border px-2 text-xs font-medium focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-300 ${
                  segment
                    ? 'border-violet-400/70 bg-violet-950/60 text-violet-100 hover:border-violet-300 hover:text-white'
                    : 'border-slate-700/90 bg-slate-950/70 text-slate-200 hover:border-teal-400/70 hover:text-white'
                }`}
              >
                {segment ? 'Clear' : 'Measure'}
              </button>
            </>
          ) : (
            <p
              data-testid="route-readout"
              className="min-h-5 text-xs font-medium leading-5 tabular-nums text-white"
            >
              {point.accessible}
            </p>
          )}
        </div>

        {/* Linked measured elevation or elapsed-time profile */}
        {showProfile && (
          <div className="route-explorer-profile" onPointerDownCapture={handleChartPointerDown}>
            <RouteElevationProfile
              expanded={isExpanded}
              distances={distances}
              totalDistance={totalDistance}
              heights={heights}
              elapsedSeconds={validElapsedSeconds}
              coordinates={coordinates}
              low={low}
              high={high}
              selectedIndex={index}
              anchorIndex={anchorIndex}
              onSelectSample={handleSelectManualSample}
            />
          </div>
        )}

        {/* Compact accessible controls and concise guidance */}
        <div className="route-explorer-controls space-y-2 border-t border-slate-800/80 bg-slate-900 px-3 py-2.5 text-xs text-slate-300 sm:px-4">
          {screen.length > 1 && (
            <div className={tilted ? 'route-explorer-sliders grid grid-cols-1 gap-1.5' : undefined}>
              <div className="route-explorer-trace flex h-9 min-w-0 items-center gap-2">
                <label
                  htmlFor={traceInputId}
                  className={
                    canTour
                      ? isExpanded
                        ? 'sr-only font-medium text-slate-200'
                        : 'sr-only font-medium text-slate-200 sm:not-sr-only sm:w-[4.5rem] sm:shrink-0 md:w-auto'
                      : 'w-[4.5rem] shrink-0 font-medium text-slate-200 md:w-auto'
                  }
                >
                  Trace route
                </label>
                {canTour && (
                  <RouteTourControls
                    isPlaying={isPlaying}
                    isAtEnd={isAtEnd}
                    progressRingRef={progressRingRef}
                    descriptionId={tourNoteId}
                    onTogglePlay={handleTogglePlay}
                    onReset={handleResetTour}
                  />
                )}
                <input
                  ref={traceInputRef}
                  id={traceInputId}
                  aria-label="Route point"
                  className="h-9 min-w-0 flex-1 cursor-pointer accent-teal-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-300"
                  type="range"
                  min={0}
                  max={totalElapsed ?? maxIndex}
                  step={totalElapsed !== null ? 'any' : 1}
                  value={validElapsedSeconds ? validElapsedSeconds[index]! : index}
                  aria-valuetext={
                    segment ? `${point.accessible}. ${segment.accessible}` : point.accessible
                  }
                  onPointerDown={handleGesturePointerDown}
                  onChange={(e) => {
                    const raw = e.currentTarget.valueAsNumber
                    if (!Number.isFinite(raw)) return
                    handleSelectManualSample(
                      validElapsedSeconds ? nearestSample(validElapsedSeconds, raw) : raw,
                    )
                  }}
                  onKeyDown={(e) =>
                    handleRangeKeyDown(
                      e,
                      index,
                      0,
                      maxIndex,
                      1,
                      Math.max(1, Math.round(maxIndex / 10)),
                      handleSelectManualSample,
                    )
                  }
                />
              </div>

              {tilted && (
                <label className="route-explorer-rotate flex h-9 min-w-0 items-center gap-2">
                  <span
                    className={
                      isExpanded
                        ? 'shrink-0 font-medium text-slate-200'
                        : 'w-[72px] shrink-0 font-medium text-slate-200 md:w-auto'
                    }
                  >
                    Rotate
                  </span>
                  <input
                    className="h-full min-w-0 flex-1 cursor-pointer accent-teal-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-300"
                    type="range"
                    min={-180}
                    max={180}
                    step={1}
                    value={rotation}
                    onChange={(e) => setRotation(e.currentTarget.valueAsNumber)}
                    onKeyDown={(e) =>
                      handleRangeKeyDown(
                        e,
                        rotation,
                        -180,
                        180,
                        ROTATE_ARROW_STEP,
                        ROTATE_PAGE_STEP,
                        setRotation,
                      )
                    }
                    aria-label="Rotate route"
                    aria-valuetext={`${formatNumber(rotation)}°`}
                  />
                  <span
                    data-testid="route-rotation-readout"
                    className="w-10 shrink-0 text-right font-medium tabular-nums text-slate-200"
                  >
                    {formatNumber(rotation)}°
                  </span>
                </label>
              )}
            </div>
          )}

          <div className="route-explorer-guidance flex flex-wrap gap-x-3 gap-y-0.5 text-xs leading-snug text-slate-400">
            {canTour && (
              <p id={tourNoteId}>
                {validElapsedSeconds
                  ? '20 s tour · Follows recorded time'
                  : 'Tour by distance. Timing is illustrative.'}
              </p>
            )}
            <p className="route-explorer-hint">{routeGuidance(prepared, tilted, exaggeration)}</p>
          </div>
        </div>
      </section>
    </div>
  )

  return (
    <>
      {scene}
      {splits.length >= 2 && (
        <RouteSections
          splits={splits}
          onSelectSection={handleSelectSection}
          listRef={sectionsListRef}
        />
      )}
    </>
  )
}
