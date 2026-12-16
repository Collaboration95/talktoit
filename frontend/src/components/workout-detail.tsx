import { formatActivityType, formatNumber } from '@/lib/format'
import { useEffect, useEffectEvent, useId, useMemo, useState, type ReactNode } from 'react'
import { fetchWorkoutDetail, getResponseDatasetGeneration } from '@/api/dashboard'
import type { WorkoutDetail as WorkoutDetailType } from '@/api/dashboard'
import { buildRouteGeoJsonExport, partitionRoute } from '@/charts/route-parts'
import { DeferredChart } from '@/components/deferred-chart'
import {
  buildPrimaryMetrics,
  buildRouteFacts,
  buildRouteFactsScope,
  buildSecondaryMetrics,
  buildWorkoutAttribution,
  classifyWorkoutError,
  OTHER_IMPORT_ERROR,
  UNVERIFIED_IMPORT_ERROR,
  type MetricItem,
  type WorkoutAttribution,
  type WorkoutLoadErrorCopy,
} from '@/components/workout-detail-helpers'
import { isDatasetPin } from '@/lib/dashboard-query'
import { pinWorkoutLink } from '@/lib/workout-navigation'
import './workout-detail.css'

const loadRouteChart = () => import('@/charts/route-explorer')
const loadRouteOverview = () => import('@/charts/route-parts-overview')

const CARD =
  'rounded-xl border border-black/[0.08] bg-white shadow-[0_1px_2px_rgba(23,25,23,0.04)] sm:rounded-2xl'
const SECTION_PAD =
  'border-t border-black/[0.08] px-4 py-3.5 [@container_workout-detail_(width<16rem)]:px-[12px] sm:px-6 sm:py-4'
const FOCUS_RING =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0f5c52] focus-visible:ring-offset-2'
const ACTION_BTN = `tti-workout-action inline-flex min-h-11 items-center rounded-lg border bg-white font-medium text-[#0f5c52] transition-colors ${FOCUS_RING}`

interface WorkoutDetailProps {
  workoutId: number
  fingerprint?: string
  /** The import the link names; the server refuses it once another import is active. */
  dataset?: string
  /** A link that names no import loads nothing until the reader picks the current data. */
  confirmUnpinned?: boolean
  /** Called when the link's import is refused, so a list from that import can refresh. */
  onOtherImport?: () => void
  onBack?: () => void
}

/** `null` waits for the reader; `{}` loads whichever import is active now. */
type DetailRequest = { dataset?: string } | null

function Icon({
  className = 'size-4 shrink-0',
  children,
}: {
  className?: string
  children: ReactNode
}) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      {children}
    </svg>
  )
}

function BackButton({ onBack, compact = false }: { onBack: () => void; compact?: boolean }) {
  return (
    <button
      type="button"
      onClick={onBack}
      className={`tti-workout-action-quiet inline-flex min-h-[44px] items-center rounded-md px-1.5 -ml-1.5 text-xs font-medium text-[#0f5c52] transition-colors sm:min-h-10 sm:text-sm ${
        compact
          ? 'mb-1 max-w-full scroll-my-2 text-left [@container_workout-detail_(width<16rem)]:ml-0'
          : 'mb-2'
      } ${FOCUS_RING}`}
    >
      ← Back to list
    </button>
  )
}

function AttributionLine({ attribution }: { attribution: WorkoutAttribution }) {
  const { dateLabel, dateTimeAttr, sourceLabel } = attribution
  return (
    <p className="mt-0.5 text-xs leading-4 text-[#5b615e] [overflow-wrap:anywhere] sm:mt-1 sm:text-sm sm:leading-5">
      {dateLabel && dateTimeAttr ? (
        <time dateTime={dateTimeAttr}>{dateLabel}</time>
      ) : (
        <span>{sourceLabel ? 'Date not available' : 'Date and source not available'}</span>
      )}
      {dateLabel || sourceLabel ? (
        <>
          {' · '}
          {sourceLabel ? <span>via {sourceLabel}</span> : <span>Source not available</span>}
        </>
      ) : null}
    </p>
  )
}

function MetricGrid({
  items,
  ariaLabel,
  prominent = false,
  wideLastValue = false,
  className = '',
}: {
  items: MetricItem[]
  ariaLabel?: string
  prominent?: boolean
  wideLastValue?: boolean
  className?: string
}) {
  return (
    <dl
      aria-label={ariaLabel}
      className={`grid grid-cols-1 gap-y-2.5 [@container_workout-detail_(min-width:16rem)]:gap-y-0 ${
        wideLastValue
          ? '[@container_workout-detail_(min-width:16rem)]:grid-cols-2 [@container_workout-detail_(min-width:16rem)]:gap-x-4 [@container_workout-detail_(min-width:21rem)]:grid-cols-[minmax(0,0.85fr)_minmax(0,1.1fr)_minmax(0,1.15fr)] [@container_workout-detail_(min-width:21rem)]:gap-x-3 [@container_workout-detail_(min-width:34rem)]:grid-cols-3 [@container_workout-detail_(min-width:34rem)]:gap-x-6'
          : '[@container_workout-detail_(min-width:16rem)]:grid-cols-3 [@container_workout-detail_(min-width:16rem)]:gap-x-3 [@container_workout-detail_(min-width:34rem)]:gap-x-6 [@container_workout-detail_(min-width:46rem)]:gap-x-7'
      } ${className}`}
    >
      {items.map((item, index) => {
        const missing = item.value === null
        const secondary = item.secondary === true
        const spanLast = wideLastValue && index === items.length - 1
        return (
          <div
            key={item.label}
            className={`flex min-w-0 flex-col [@container_workout-detail_(min-width:16rem)]:grid [@container_workout-detail_(min-width:16rem)]:row-span-2 [@container_workout-detail_(min-width:16rem)]:grid-rows-subgrid ${
              spanLast
                ? '[@container_workout-detail_(min-width:16rem)]:col-span-2 [@container_workout-detail_(min-width:16rem)]:mt-2.5 [@container_workout-detail_(min-width:21rem)]:col-span-1 [@container_workout-detail_(min-width:21rem)]:mt-0'
                : ''
            }`}
          >
            <dt
              className={`self-start [@container_workout-detail_(min-width:16rem)]:self-end text-xs leading-4 text-[#5b615e] [overflow-wrap:anywhere] ${
                secondary ? 'font-normal' : 'font-medium'
              }`}
            >
              {item.label}
            </dt>
            <dd
              className={`mt-0.5 self-baseline tabular-nums [overflow-wrap:anywhere] ${
                prominent
                  ? 'text-base leading-5 tracking-tight sm:text-xl sm:leading-6'
                  : 'text-[0.9375rem] leading-5 sm:text-base sm:leading-snug'
              } ${
                missing
                  ? 'font-normal text-[#5b615e]'
                  : secondary
                    ? 'font-normal text-[#171917]'
                    : 'font-semibold text-[#171917]'
              }`}
            >
              {item.value ?? (
                <>
                  <span aria-hidden="true">—</span>
                  <span className="sr-only">Not available</span>
                </>
              )}
            </dd>
          </div>
        )
      })}
    </dl>
  )
}

// A new target must never paint the old workout or expose its download,
// even for the frame before a request effect starts.
export function WorkoutDetail(props: WorkoutDetailProps) {
  return (
    <WorkoutRequest
      key={`${props.workoutId}:${props.fingerprint ?? ''}:${props.dataset ?? ''}`}
      {...props}
    />
  )
}

function WorkoutRequest({
  workoutId,
  fingerprint,
  dataset,
  confirmUnpinned = false,
  onOtherImport,
  onBack,
}: WorkoutDetailProps) {
  const [request, setRequest] = useState<DetailRequest>(() =>
    dataset ? { dataset } : confirmUnpinned ? null : {},
  )
  const [data, setData] = useState<WorkoutDetailType | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<WorkoutLoadErrorCopy | null>(null)
  const [retryCount, setRetryCount] = useState(0)
  const [routeView, setRouteView] = useState<{
    route: WorkoutDetailType
    partIndex: number | null
  } | null>(null)

  const reportOtherImport = useEffectEvent(() => onOtherImport?.())
  const routeHeadingId = useId()
  const routeViewSelectId = useId()
  const downloadCueId = useId()
  const secondaryHeadingId = useId()

  const serverRouteState = data?.route?.state
  const partitionedRoute = useMemo(
    () =>
      !data || (serverRouteState && serverRouteState !== 'available')
        ? null
        : partitionRoute({
            gpsRoute: data.gps_route,
            segmentStarts: data.route_segment_starts,
            elevations: data.route_elevations_m,
            elapsedSeconds: data.route_elapsed_s,
            trackDistanceMeters: data.route_track_distance_m,
            summaryDistanceMeters: data.route_summary?.distance_meters,
          }),
    [data, serverRouteState],
  )

  useEffect(() => {
    if (!request) return
    const controller = new AbortController()
    let active = true
    setLoading(true)
    setError(null)
    setData(null)
    fetchWorkoutDetail(workoutId, fingerprint, controller.signal, request.dataset)
      .then((value) => {
        if (!active) return
        const served = getResponseDatasetGeneration(value)
        // A pinned link paints only a response naming that same import; never a
        // response that omits, garbles or changes it.
        if (request.dataset && served !== request.dataset) {
          throw new Error(
            served === null || isDatasetPin(served) ? OTHER_IMPORT_ERROR : UNVERIFIED_IMPORT_ERROR,
          )
        }
        setData(value)
        if (!request.dataset) {
          pinWorkoutLink(workoutId, fingerprint, typeof served === 'string' ? served : undefined)
        }
      })
      .catch((err: unknown) => {
        if (
          !active ||
          controller.signal.aborted ||
          (err instanceof Error && err.name === 'AbortError')
        ) {
          return
        }
        const copy = classifyWorkoutError(err)
        setError(copy)
        if (copy.otherImport) reportOtherImport()
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
      controller.abort()
    }
  }, [fingerprint, request, retryCount, workoutId])

  function downloadRoute(geojson: NonNullable<ReturnType<typeof buildRouteGeoJsonExport>>) {
    if (!data) return
    const blob = new Blob([JSON.stringify(geojson, null, 2)], {
      type: 'application/geo+json',
    })
    const url = URL.createObjectURL(blob)
    try {
      const link = document.createElement('a')
      link.href = url
      link.download = `workout-${data.id}-route.geojson`
      link.click()
    } finally {
      URL.revokeObjectURL(url)
    }
  }

  const openCurrentImport = (
    <button
      type="button"
      onClick={() => setRequest({})}
      className={`mt-3 border-black/[0.16] px-3.5 text-sm ${ACTION_BTN}`}
    >
      Open in current data
    </button>
  )

  if (!request) {
    return (
      <section aria-label="Workout details" className={`${CARD} p-4 sm:p-6`}>
        {onBack ? <BackButton onBack={onBack} /> : null}
        <div className="rounded-xl border border-black/[0.08] bg-[#f6f6f4] p-4 text-[#171917]">
          <h2 className="text-sm font-semibold">Confirm workout link</h2>
          <p className="mt-1 text-sm leading-relaxed text-[#5b615e]">
            This link doesn’t say which import it came from, so it can’t be checked against your
            current data. Nothing has been loaded yet.
          </p>
          {openCurrentImport}
        </div>
      </section>
    )
  }

  if (loading) {
    return (
      <section
        aria-busy="true"
        aria-label="Workout details"
        className={`${CARD} px-4 pb-4 pt-2 sm:px-6 sm:pb-6 sm:pt-5`}
      >
        {onBack ? <BackButton onBack={onBack} /> : null}
        <div role="status" aria-live="polite" data-testid="loading" className="space-y-4">
          <p className="text-sm font-medium text-[#5b615e]">Loading workout…</p>
          <div aria-hidden="true" className="space-y-3">
            <div className="h-6 w-40 rounded-md bg-black/[0.07]" />
            <div className="h-3.5 w-56 max-w-full rounded bg-black/[0.04]" />
            <div className="grid grid-cols-3 gap-3 border-y border-black/[0.06] py-3">
              {[0, 1, 2].map((slot) => (
                <div key={slot} className="space-y-1.5">
                  <div className="h-3 w-14 rounded bg-black/[0.04]" />
                  <div className="h-5 w-16 rounded bg-black/[0.07]" />
                </div>
              ))}
            </div>
            <div className="h-56 rounded-2xl bg-black/[0.04] sm:h-72" />
          </div>
        </div>
      </section>
    )
  }

  if (error || !data) {
    const activeError = error ?? classifyWorkoutError(null)
    const tone = !activeError.canRetry
      ? { box: 'border-amber-200 bg-amber-50/70 text-amber-950', body: 'text-amber-900' }
      : { box: 'border-red-200 bg-red-50/70 text-red-900', body: 'text-red-800' }

    return (
      <section aria-label="Workout details" className={`${CARD} p-4 sm:p-6`}>
        {onBack ? <BackButton onBack={onBack} /> : null}
        <div role="alert" className={`rounded-xl border p-4 ${tone.box}`}>
          <h2 className="text-sm font-semibold">{activeError.title}</h2>
          <p className={`mt-1 text-sm leading-relaxed ${tone.body}`}>{activeError.message}</p>
          {activeError.otherImport ? openCurrentImport : null}
          {activeError.canRetry ? (
            <button
              type="button"
              onClick={() => setRetryCount((count) => count + 1)}
              className={`mt-3 border-red-300 px-3.5 text-sm ${ACTION_BTN}`}
            >
              Retry workout
            </button>
          ) : null}
        </div>
      </section>
    )
  }

  const activityName = formatActivityType(data.activity_type)
  const attribution = buildWorkoutAttribution(data.date, data.source_name)
  const primaryMetrics = buildPrimaryMetrics(data)
  const secondaryMetrics = buildSecondaryMetrics(data)
  const hasSecondaryMeasurement = secondaryMetrics.some((item) => item.value !== null)
  const hasPrimaryMeasurement = primaryMetrics.some((item) => item.value !== null)
  const serverInvalidRoute = serverRouteState === 'invalid'
  const excluded = serverRouteState === 'excluded'
  const isInvalidRoute = serverInvalidRoute || partitionedRoute?.status === 'invalid'
  const readyRoute = partitionedRoute?.status === 'ready' ? partitionedRoute : null
  const hasRoute = readyRoute !== null
  const exportGeoJson = readyRoute ? buildRouteGeoJsonExport(readyRoute) : null
  const activePart =
    readyRoute?.isMultiPart && routeView?.route === data && routeView.partIndex !== null
      ? (readyRoute.parts[routeView.partIndex] ?? null)
      : null
  const activePartIndex = activePart ? activePart.index - 1 : null
  const routeFacts = readyRoute ? buildRouteFacts(data, readyRoute, activePartIndex) : null

  const routeNotice = isInvalidRoute
    ? {
        box: 'border-amber-200/90 bg-amber-50/70 text-amber-950',
        iconClass: 'text-amber-700',
        bodyClass: 'text-amber-900',
        title: 'Route could not be read',
        body: serverInvalidRoute
          ? 'The companion route file is unreadable or has no usable track points. Check the GPX file in the original export before reimporting.'
          : 'The recorded route data is invalid or incomplete and cannot be displayed or downloaded.',
        glyph: (
          <>
            <path d="M10 3.25 17.25 16H2.75L10 3.25Z" />
            <path d="M10 8v3.5" />
            <path d="M10 14h.01" />
          </>
        ),
      }
    : {
        box: 'border-dashed border-black/[0.12] bg-[#f6f6f4] text-[#171917]',
        iconClass: 'text-[#5b615e]',
        bodyClass: 'text-[#5b615e]',
        title: excluded ? 'GPS routes excluded' : 'No route available',
        body: excluded
          ? 'GPS tracks weren’t saved with this import. To see recorded routes, import the original ZIP again with “Include GPS routes” selected in Settings.'
          : 'XML uploads do not include companion GPX files. If a route was recorded, import the original ZIP with “Include GPS routes” selected in Settings.',
        glyph: (
          <>
            <circle cx="5.5" cy="5.5" r="2" />
            <circle cx="14.5" cy="14.5" r="2" />
            <path d="M7.5 5.5h3a2.5 2.5 0 0 1 0 5h-1a2.5 2.5 0 0 0 0 5h3" />
          </>
        ),
      }

  const routeChartFallback = exportGeoJson ? (
    <p className="text-sm text-[#5b615e]">Download GeoJSON to view the route in another app.</p>
  ) : null

  const isSourceDistance = readyRoute?.distanceBasis === 'source'
  const downloadCue = !readyRoute
    ? null
    : readyRoute.isMultiPart
      ? 'All parts · simplified 2D'
      : isSourceDistance
        ? 'Simplified 2D'
        : null
  const selectedSourceDistances =
    readyRoute && isSourceDistance
      ? (activePart?.distances ?? readyRoute.parts[0]!.distances)
      : null

  const routeFactsAriaLabel =
    readyRoute?.isMultiPart && activePart
      ? `Part ${formatNumber(activePart.index)} route summary`
      : readyRoute?.isMultiPart
        ? 'GPS route summary (all parts)'
        : 'GPS route summary'

  const routeFactsScope = readyRoute
    ? buildRouteFactsScope(readyRoute.parts.length, activePart?.index ?? null)
    : null

  const routeFactsNote = !routeFacts?.hasLength
    ? null
    : isSourceDistance
      ? readyRoute?.isMultiPart && activePart
        ? 'Length uses all recorded GPS points in this part. GPS jitter can add extra distance.'
        : readyRoute?.isMultiPart
          ? 'GPS length uses all recorded points within each part. It skips gaps between parts and can differ from the workout distance.'
          : 'GPS length uses all recorded points. GPS jitter can make it differ from the workout distance.'
      : readyRoute?.isMultiPart && activePart
        ? 'Length is estimated from the displayed points in this part. GPS jitter can affect the estimate.'
        : readyRoute?.isMultiPart
          ? 'GPS length is estimated from the displayed points within each part. It skips gaps between parts and can differ from the workout distance.'
          : 'GPS length is estimated from the displayed points. GPS jitter can make it differ from the workout distance.'

  const partContext =
    readyRoute && activePart ? { number: activePart.index, total: readyRoute.parts.length } : null

  const secondarySection =
    hasPrimaryMeasurement && hasSecondaryMeasurement ? (
      <section aria-labelledby={secondaryHeadingId} className={SECTION_PAD}>
        <h3 id={secondaryHeadingId} className="text-sm font-semibold tracking-tight text-[#171917]">
          Additional workout metrics
        </h3>
        <MetricGrid items={secondaryMetrics} className="mt-2.5" />
      </section>
    ) : null

  return (
    <article className={`tti-workout-detail overflow-hidden ${CARD}`}>
      <header
        className={`px-4 pb-0 [@container_workout-detail_(width<16rem)]:px-[12px] sm:px-6 [@container_workout-detail_(min-width:34rem)]:pb-4 ${
          onBack ? 'pt-1.5 sm:pt-3.5' : 'pt-3 sm:pt-5'
        }`}
      >
        {onBack ? <BackButton onBack={onBack} compact /> : null}
        <div className="flex flex-col [@container_workout-detail_(min-width:34rem)]:flex-row [@container_workout-detail_(min-width:34rem)]:flex-wrap [@container_workout-detail_(min-width:34rem)]:items-end [@container_workout-detail_(min-width:34rem)]:justify-between [@container_workout-detail_(min-width:34rem)]:gap-x-6 [@container_workout-detail_(min-width:34rem)]:gap-y-3">
          <div className="min-w-0 flex-1 [@container_workout-detail_(min-width:34rem)]:min-w-[12rem]">
            <h2 className="text-xl font-semibold leading-6 tracking-tight text-[#171917] [overflow-wrap:anywhere] sm:text-2xl sm:leading-tight">
              {activityName}
            </h2>
            <AttributionLine attribution={attribution} />
          </div>
          {hasPrimaryMeasurement || hasSecondaryMeasurement ? (
            <MetricGrid
              items={hasPrimaryMeasurement ? primaryMetrics : secondaryMetrics}
              ariaLabel="Primary workout metrics"
              prominent
              className={`mt-1.5 min-w-0 max-w-full border-t border-black/[0.08] [@container_workout-detail_(width<16rem)]:py-2.5 [@container_workout-detail_(min-width:34rem)]:mt-0 [@container_workout-detail_(min-width:34rem)]:border-t-0 [@container_workout-detail_(min-width:34rem)]:py-0 ${
                hasRoute ? 'py-2' : 'py-2.5'
              }`}
            />
          ) : (
            <p
              className={`mt-1.5 max-w-full border-t border-black/[0.08] text-sm text-[#5b615e] [@container_workout-detail_(min-width:34rem)]:mt-0 [@container_workout-detail_(min-width:34rem)]:border-t-0 [@container_workout-detail_(min-width:34rem)]:py-0 [@container_workout-detail_(min-width:34rem)]:text-right ${
                hasRoute ? 'py-2' : 'py-2.5'
              }`}
            >
              No workout measurements available.
            </p>
          )}
        </div>
      </header>

      {readyRoute ? (
        <>
          <section aria-labelledby={routeHeadingId} className="border-t border-black/[0.08]">
            <div className="px-4 pb-2.5 pt-3 [@container_workout-detail_(width<16rem)]:px-[12px] sm:px-6 sm:pt-3.5">
              <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
                <h3
                  id={routeHeadingId}
                  className="text-sm font-semibold tracking-tight text-[#171917]"
                >
                  GPS Route
                </h3>
                {readyRoute.isMultiPart ? (
                  <div className="flex min-w-0 max-w-full flex-wrap items-center gap-x-2 gap-y-1">
                    <label
                      htmlFor={routeViewSelectId}
                      className="text-xs font-medium text-[#5b615e] sm:text-sm"
                    >
                      Route view
                    </label>
                    <select
                      id={routeViewSelectId}
                      value={activePartIndex === null ? 'all' : String(activePartIndex)}
                      onChange={(event) => {
                        const raw = event.currentTarget.value
                        const next = raw === 'all' ? null : Number(raw)
                        setRouteView({
                          route: data,
                          partIndex: next !== null && readyRoute.parts[next] ? next : null,
                        })
                      }}
                      className={`tti-workout-select min-h-11 max-w-full rounded-lg border border-black/[0.14] bg-white px-3 py-2 text-sm font-medium text-[#171917] transition-colors ${FOCUS_RING}`}
                    >
                      <option value="all">All parts</option>
                      {readyRoute.parts.map((part, idx) => (
                        <option key={part.index} value={String(idx)}>
                          Part {formatNumber(part.index)}
                        </option>
                      ))}
                    </select>
                  </div>
                ) : null}
              </div>
              {readyRoute.isMultiPart && !activePart ? (
                <p className="mt-1.5 min-w-0 text-xs leading-relaxed text-[#5b615e] [overflow-wrap:anywhere] sm:text-sm">
                  GPS recorded {formatNumber(readyRoute.parts.length)} parts. Choose one to explore.
                </p>
              ) : null}
            </div>

            <div className="px-1.5 pb-3 sm:px-6">
              {readyRoute.isMultiPart && !activePart ? (
                <DeferredChart
                  key="overview"
                  load={loadRouteOverview}
                  chartProps={{ parts: readyRoute.parts }}
                  fallback={routeChartFallback}
                />
              ) : (
                <DeferredChart
                  key={activePart ? `part-${activePart.index}` : 'single'}
                  load={loadRouteChart}
                  chartProps={{
                    coordinates: activePart ? activePart.coordinates : readyRoute.coordinates,
                    elevations: activePart
                      ? activePart.elevations
                      : (data.route_elevations_m ?? null),
                    elapsedSeconds: activePart
                      ? activePart.elapsedSeconds
                      : (data.route_elapsed_s ?? null),
                    ...(selectedSourceDistances ? { trackDistances: selectedSourceDistances } : {}),
                    ...(partContext ? { partContext } : {}),
                  }}
                  fallback={routeChartFallback}
                />
              )}
            </div>

            {routeFacts ? (
              <div className="px-4 pb-3 [@container_workout-detail_(width<16rem)]:px-[12px] sm:px-6 sm:pb-3.5">
                {routeFactsScope ? (
                  <p className="mb-2 text-xs font-medium leading-4 text-[#5b615e] [overflow-wrap:anywhere]">
                    {routeFactsScope}
                  </p>
                ) : null}
                <MetricGrid
                  items={routeFacts.items}
                  ariaLabel={routeFactsAriaLabel}
                  wideLastValue
                />
                {routeFactsNote ? (
                  <p className="mt-2.5 text-xs leading-relaxed text-[#5b615e] [overflow-wrap:anywhere]">
                    {routeFactsNote}
                  </p>
                ) : null}
              </div>
            ) : null}

            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-black/[0.07] px-4 py-1.5 [@container_workout-detail_(width<16rem)]:px-[12px] sm:px-6">
              {exportGeoJson ? (
                <>
                  <button
                    type="button"
                    onClick={() => downloadRoute(exportGeoJson)}
                    aria-describedby={downloadCue ? downloadCueId : undefined}
                    className={`tti-workout-action-quiet -ml-2 inline-flex min-h-11 min-w-0 max-w-full scroll-my-2 items-center gap-1.5 rounded-lg px-2 py-1.5 text-left text-xs font-medium leading-snug text-[#0f5c52] transition-colors [@container_workout-detail_(width<16rem)]:ml-0 sm:text-sm ${FOCUS_RING}`}
                  >
                    <Icon>
                      <path d="M10 3.5v8.75" />
                      <path d="M6.75 9.25 10 12.5l3.25-3.25" />
                      <path d="M3.75 14.25v1.25A1.25 1.25 0 0 0 5 16.75h10a1.25 1.25 0 0 0 1.25-1.25v-1.25" />
                    </Icon>
                    <span className="min-w-0 [overflow-wrap:anywhere]">Download GeoJSON</span>
                  </button>
                  {downloadCue ? (
                    <span
                      id={downloadCueId}
                      className="py-1 text-xs leading-snug text-[#5b615e] [overflow-wrap:anywhere]"
                    >
                      {downloadCue}
                    </span>
                  ) : null}
                </>
              ) : (
                <p className="min-w-0 py-1.5 text-xs leading-snug text-[#5b615e] [overflow-wrap:anywhere]">
                  {readyRoute.isMultiPart
                    ? 'GeoJSON unavailable because one part has only one point.'
                    : 'Single-point routes cannot be exported as GeoJSON.'}
                </p>
              )}
            </div>
          </section>
          {secondarySection}
        </>
      ) : (
        <>
          {secondarySection}
          <section aria-labelledby={routeHeadingId} className={SECTION_PAD}>
            <div
              className={`flex items-start gap-2.5 rounded-xl border px-3.5 py-3 text-sm [@container_workout-detail_(width<16rem)]:flex-col [@container_workout-detail_(width<16rem)]:gap-1.5 [@container_workout-detail_(width<16rem)]:px-[12px] [@container_workout-detail_(width<16rem)]:py-2.5 ${routeNotice.box}`}
            >
              <Icon className={`mt-0.5 size-4 shrink-0 ${routeNotice.iconClass}`}>
                {routeNotice.glyph}
              </Icon>
              <div className="min-w-0 space-y-1">
                <h3 id={routeHeadingId} className="font-semibold">
                  {routeNotice.title}
                </h3>
                <p className={`text-xs leading-relaxed sm:text-sm ${routeNotice.bodyClass}`}>
                  {routeNotice.body}
                </p>
              </div>
            </div>
          </section>
        </>
      )}

      {data.metadata.length > 0 ? (
        <div className="border-t border-black/[0.08] px-4 py-3 [@container_workout-detail_(width<16rem)]:px-[12px] sm:px-6 sm:py-4">
          <details className="group">
            <summary
              className={`tti-workout-metadata-summary flex min-h-10 scroll-my-2 cursor-pointer list-none items-center justify-between gap-2 rounded-lg py-1.5 text-sm font-medium text-[#5b615e] transition-colors [&::-webkit-details-marker]:hidden ${FOCUS_RING}`}
            >
              Workout metadata
              <Icon className="size-4 shrink-0 text-[#5b615e] transition-transform group-open:rotate-180">
                <path d="m5.5 7.75 4.5 4.5 4.5-4.5" />
              </Icon>
            </summary>
            <div className="relative mt-2 overflow-hidden rounded-lg border border-black/[0.08]">
              <table className="tti-workout-metadata-table w-full table-fixed border-collapse text-left text-xs sm:text-sm">
                <caption className="sr-only">Metadata keys and values</caption>
                <thead className="sr-only">
                  <tr>
                    <th scope="col">Key</th>
                    <th scope="col">Value</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-black/[0.06]">
                  {data.metadata.map((entry, index) => (
                    <tr key={`${entry.key}-${index}`}>
                      <th
                        scope="row"
                        className="w-[46%] bg-[#f6f6f4] px-3 py-2 align-top font-medium text-[#5b615e] [overflow-wrap:anywhere] sm:w-2/5"
                      >
                        {entry.key.trim() || '—'}
                      </th>
                      <td className="px-3 py-2 align-top text-[#171917] [overflow-wrap:anywhere]">
                        {entry.value.trim() || '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        </div>
      ) : null}
    </article>
  )
}
