import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { LazyTrendLine as TrendLine } from '@/charts/lazy-trend-line'
import type { TrendPresentation } from '@/charts/trend-line'
import { ReadoutValue } from '@/charts/readout-value'
import {
  formatReadout,
  isMeasuredValue,
  readoutOptionsForMetric,
  type DashboardTrendMetric,
} from '@/charts/trend-readout'
import { GaugeRings } from '@/charts/gauge-rings'
import { WorkoutDetail } from '@/components/workout-detail'
import {
  ChevronIcon,
  FOCUS_RING,
  NoData,
  PanelError,
  PanelSkeleton,
  Section,
} from '@/components/dashboard-panel'
import { TrainingVolumePanel } from '@/components/training-volume-panel'
import { DashboardWeek } from '@/components/dashboard-week'
import {
  getResponseDatasetGeneration,
  getStatusDatasetGeneration,
  type ActivityRingDay,
  type CapabilityFlag,
  type DashboardScope,
  type SleepStagesResponse,
  type TrendResponse,
  type WorkoutSummary,
} from '@/api/dashboard'
import { decodeDashboardQuery, encodeDashboardQuery, isDatasetPin } from '@/lib/dashboard-query'
import { hasDashboardWeekSteps, resolveDashboardWeekDraft } from '@/lib/dashboard-week'
import type { DashboardQuery } from '@/lib/dashboard-query'
import { normalizeDashboardScope, sameScope, useDashboardData } from '@/lib/use-dashboard-data'
import { createSavedView, listSavedViews } from '@/api/saved-views'
import type { SavedView } from '@/api/saved-views'
import {
  clipTrendBucketBounds,
  compactPeriodLabel,
  formatBucketLabel,
  formatCompactDateSpan,
  formatActivityType,
  formatDateOnly,
  formatDateRange,
  formatNumber,
  isDateInIsoWeek,
  isValidDateOnly,
  shiftDateOnly,
  trendSeriesCoversWindow,
} from '@/lib/format'
import { isStepTrendIdentity, STEP_COUNTING_NOTE } from '@/lib/step-method'
import { useBackendHealth } from '@/lib/use-backend-health'
import { BackendDownBanner } from '@/components/backend-down-banner'
import { DashboardPeriodControls } from '@/components/dashboard-period-controls'
import { isEligibleMetricState } from '@/lib/reading-eligibility'
import { ReadingEligibilityNote } from '@/components/reading-eligibility-note'

import { DashboardActivityJournal } from '@/components/dashboard-activity-journal'
import {
  buildObservedDays,
  resolveCalendarRange,
  resolveObservationsStatus,
} from '@/components/dashboard-activity-summary'
import './dashboard-view.css'

type DashboardViewMode =
  | { view: 'list' }
  | {
      view: 'detail'
      workoutId: number
      fingerprint?: string
      dataset?: string
      /** Opened from an address (reload, bookmark, history), not a row on screen. */
      fromUrl?: boolean
      /** One per navigation, so a choice made for one entry never carries to another. */
      entry: number
    }

let detailEntries = 0

const RING_DATE_DIRECT_LIMIT = 90

const JOURNAL_FILTER_SELECTOR = '[data-workout-filters] :is(button, select)'

const HEADER_ACTION_BASE = `relative inline-flex min-h-[34px] max-w-full cursor-pointer items-center justify-center gap-1 rounded-[10px] border px-2.5 py-1.5 text-[0.8125rem] font-medium leading-tight motion-safe:transition-[background-color,border-color,color,box-shadow] before:absolute before:inset-x-0 before:-top-[5px] before:-bottom-[3px] before:content-[''] sm:gap-1.5 sm:px-3 sm:text-sm ${FOCUS_RING}`
const HEADER_ACTION_CLASS = `${HEADER_ACTION_BASE} border-black/[0.09] bg-white text-[#171917] shadow-[0_1px_1px_rgba(23,25,23,0.03)] hover:border-black/[0.15] hover:bg-[#fafaf8] active:bg-[#efefec]`
const HEADER_RESET_QUIET_CLASS = `${HEADER_ACTION_BASE} border-transparent bg-transparent text-[#525a57] shadow-none hover:bg-black/[0.05] hover:text-[#171917] active:bg-black/[0.08]`
const HEADER_RESET_ACTIVE_CLASS = `${HEADER_ACTION_BASE} border-[#0f5c52]/25 bg-white text-[#0f5c52] shadow-[0_1px_2px_rgba(15,92,82,0.08)] hover:border-[#0f5c52]/40 hover:bg-[#f2f7f5] active:bg-[#e6f0ec]`

function modeFromQuery(
  query: Pick<
    DashboardQuery,
    'selectedWorkout' | 'selectedWorkoutFingerprint' | 'selectedWorkoutDataset'
  >,
): DashboardViewMode {
  if (!query.selectedWorkout) return { view: 'list' }
  return {
    view: 'detail',
    workoutId: query.selectedWorkout,
    ...(query.selectedWorkoutFingerprint ? { fingerprint: query.selectedWorkoutFingerprint } : {}),
    ...(query.selectedWorkoutDataset ? { dataset: query.selectedWorkoutDataset } : {}),
    fromUrl: true,
    entry: ++detailEntries,
  }
}

function sameMode(left: DashboardViewMode, right: DashboardViewMode): boolean {
  if (left.view === 'list' || right.view === 'list') return left.view === right.view
  return left.entry === right.entry
}

function journalFilterPosition(target: EventTarget | null) {
  if (!(target instanceof Element)) return null
  const control = target.closest<HTMLElement>(JOURNAL_FILTER_SELECTOR)
  if (!control) return null
  const { top, bottom } = control.getBoundingClientRect()
  return bottom > 0 && top < window.innerHeight ? { control, top } : null
}

function DashboardHealthBanner({ hidden = false }: { hidden?: boolean }) {
  const backendDown = useBackendHealth()
  if (hidden || !backendDown) return null
  return <BackendDownBanner />
}

function CloseIcon({ className = 'size-3.5' }: { className?: string }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M4 4l8 8M12 4l-8 8" />
    </svg>
  )
}

function BookmarkIcon({ className = 'size-4' }: { className?: string }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={`${className} shrink-0`}
    >
      <path d="M4 2.5h8a.75.75 0 0 1 .75.75v10.5L8 10.75l-4.75 3V3.25A.75.75 0 0 1 4 2.5Z" />
    </svg>
  )
}

function RotateCcwIcon({ className = 'size-4' }: { className?: string }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={`${className} shrink-0`}
    >
      <path d="M2.75 6.25V3h3.25" />
      <path d="M3.15 6.25A5.25 5.25 0 1 1 3.7 11" />
    </svg>
  )
}

function sortActivityRingDaysDescending(days: ActivityRingDay[]): ActivityRingDay[] {
  const valid = days.filter((day) => typeof day?.date === 'string' && isValidDateOnly(day.date))
  if (valid.length <= 1) return valid
  valid.sort((left, right) => right.date.localeCompare(left.date))
  const seen = new Set<string>()
  return valid.filter((day) => {
    if (seen.has(day.date)) return false
    seen.add(day.date)
    return true
  })
}

function ActivityRingsPanel({
  day,
  hasUnusableDates = false,
}: {
  day: ActivityRingDay | null
  hasUnusableDates?: boolean
}) {
  if (!day) {
    return hasUnusableDates ? (
      <div
        role="status"
        className="min-w-0 w-full rounded-2xl border border-dashed border-black/[0.1] bg-[#f6f6f4] px-3.5 py-4 text-center [overflow-wrap:anywhere] sm:px-4"
      >
        <p className="text-sm font-medium text-[#2c3330]">Activity rings unavailable</p>
        <p className="mt-1 text-xs text-[#606865]">
          Activity ring records in this period did not include usable dates.
        </p>
      </div>
    ) : (
      <NoData hint="No activity ring data to display." compact />
    )
  }
  return (
    <div className="flex w-full flex-1 items-center justify-center lg:items-stretch">
      <GaugeRings
        energy={{ current: day.energy_kj, goal: day.energy_goal_kj }}
        exercise={{ current: day.exercise_min, goal: day.exercise_goal_min }}
        stand={{ current: day.stand_hours, goal: day.stand_goal_hours }}
      />
    </div>
  )
}

const stageNames = new Map([
  ['core', 'Core'],
  ['deep', 'Deep'],
  ['rem', 'REM'],
])

function SleepStagesPanel({ stages }: { stages: SleepStagesResponse | null }) {
  if (!stages) return <NoData hint="No sleep stage records in this period." />
  // v1 keeps zero as a placeholder when empty. Older servers have no explicit state.
  const state = stages.resource?.state
  const measured =
    state === undefined
      ? stages.stage_data_available || stages.total_asleep_hours > 0
      : state === 'success'
  if (!measured) {
    return (
      <div
        role="status"
        className="min-w-0 rounded-2xl border border-dashed border-black/[0.1] bg-[#f6f6f4] px-3.5 py-4 text-sm text-[#5c6360] [overflow-wrap:anywhere] sm:px-4 sm:py-5"
      >
        {stages.message}
      </div>
    )
  }
  const entries = stages.stage_data_available
    ? Object.entries(stages.stages_hours).sort(([left], [right]) => left.localeCompare(right))
    : []
  return (
    <div className="min-w-0 space-y-2.5 text-sm">
      <p className="min-w-0 border-b border-black/[0.07] pb-2.5 font-medium tabular-nums text-[#171917] [overflow-wrap:anywhere]">
        Measured asleep time: {formatNumber(stages.total_asleep_hours, 2)} h
      </p>
      {entries.length > 0 && (
        <dl aria-label="Measured sleep stage durations" className="divide-y divide-black/[0.06]">
          {entries.map(([stage, hours]) => (
            <div
              key={stage}
              className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-1 py-2 sm:py-2.5"
            >
              <dt className="min-w-0 text-[#5c6360] [overflow-wrap:anywhere]">
                {stageNames.get(stage.toLowerCase()) ?? stage}
              </dt>
              <dd className="min-w-0 font-semibold tabular-nums text-[#171917]">
                {formatNumber(hours, 2)} h
              </dd>
            </div>
          ))}
        </dl>
      )}
      <p
        role="status"
        className="min-w-0 text-xs leading-relaxed text-[#5c6360] [overflow-wrap:anywhere] sm:text-[0.8125rem]"
      >
        {stages.message}
      </p>
    </div>
  )
}

function SavedViewsPanel({
  views,
  onApply,
}: {
  views: SavedView[]
  onApply: (query: DashboardQuery) => void
}) {
  if (!views.length) return null
  return (
    <div role="group" className="min-w-0 space-y-1.5" aria-label="Saved dashboard views">
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        {views.map((view) => (
          <button
            key={view.id}
            type="button"
            title={view.title}
            className={`max-w-full min-w-0 rounded-full bg-[#f3f3ef] px-3 py-1.5 text-left text-xs font-medium text-[#0d3b32] ring-1 ring-black/[0.06] [overflow-wrap:anywhere] motion-safe:transition-colors hover:bg-[#e8f2ef] hover:ring-[#0d3b32]/25 ${FOCUS_RING}`}
            onClick={() => onApply(view.query)}
          >
            {view.title}
          </button>
        ))}
      </div>
    </div>
  )
}

function trendGranularity(granularity: string, kind: DashboardTrendMetric): string {
  return granularity.trim().toLowerCase() || (kind === 'heart' ? 'week' : 'day')
}

function trendBucketUnit(granularity: string, kind: DashboardTrendMetric, total: number): string {
  const resolved = trendGranularity(granularity, kind)
  if (resolved === 'week') return total === 1 ? 'week' : 'weeks'
  if (resolved === 'month') return total === 1 ? 'month' : 'months'
  return total === 1 ? 'day' : 'days'
}

function resolveSingleDayTrendValue(
  trend: TrendResponse | null,
  kind: DashboardTrendMetric,
  exactSingleDay: string | null,
): string | null {
  if (!exactSingleDay || !trend || trend.series.length !== 1) return null
  const point = trend.series[0]
  if (!point || !isMeasuredValue(point.value)) return null
  const granularity = trendGranularity(trend.granularity, kind)
  const bucketMatches =
    kind === 'heart'
      ? (granularity === 'week' && isDateInIsoWeek(exactSingleDay, point.bucket)) ||
        (granularity === 'day' && point.bucket === exactSingleDay)
      : granularity === 'day' && point.bucket === exactSingleDay
  if (!bucketMatches) return null
  return (
    formatReadout(
      point.value,
      trend.metric_unit,
      trend.metric_label,
      '',
      readoutOptionsForMetric(kind),
    ) || null
  )
}

function summarizeTrendSeries(
  trend: TrendResponse | null,
  kind: DashboardTrendMetric,
  exactSingleDay: string | null,
): { recorded: number; contextText: string; singleDayValue: string | null } {
  if (!trend || trend.series.length === 0) {
    return { recorded: 0, contextText: '', singleDayValue: null }
  }
  const total = trend.series.length
  let recorded = 0
  for (const point of trend.series) {
    if (isMeasuredValue(point.value)) recorded += 1
  }
  if (recorded === 0) return { recorded: 0, contextText: '', singleDayValue: null }
  const singleDayValue = resolveSingleDayTrendValue(trend, kind, exactSingleDay)
  if (singleDayValue !== null) {
    return { recorded, contextText: '', singleDayValue }
  }
  const unit = trendBucketUnit(trend.granularity, kind, total)
  const countText = `${formatNumber(recorded)} of ${formatNumber(total)} ${unit} recorded`
  const isWeeklyHeart = kind === 'heart' && trendGranularity(trend.granularity, kind) === 'week'
  return {
    recorded,
    contextText: isWeeklyHeart ? `Weekly average · ${countText}` : countText,
    singleDayValue: null,
  }
}

function SingleDayTrendReading({
  value,
  secondaryLabel,
}: {
  value: string
  secondaryLabel?: string | null
}) {
  return (
    <div className="tti-trend-single-day min-w-0 text-left">
      <p className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 text-left">
        <span className="tti-trend-value min-w-0 break-words text-xl font-semibold leading-[1.2] tracking-[-0.02em] tabular-nums text-[#171917]">
          <ReadoutValue value={value} />
        </span>
        {secondaryLabel ? (
          <>
            {' '}
            <span className="min-w-0 text-xs font-medium leading-5 text-[#5c6360] [overflow-wrap:anywhere]">
              {secondaryLabel}
            </span>
          </>
        ) : null}
      </p>
    </div>
  )
}

type PartialEndpoint = { start: string; end: string; dateLabel: string }

function buildDashboardWeeklyPresentation(
  trend: TrendResponse | null,
  kind: DashboardTrendMetric,
  range: { start: string; end: string } | null,
): TrendPresentation | undefined {
  if (
    kind !== 'heart' ||
    !trend ||
    !range ||
    trendGranularity(trend.granularity, kind) !== 'week'
  ) {
    return undefined
  }
  const { series } = trend
  const n = series.length
  if (n === 0 || !trendSeriesCoversWindow(series, 'week', range.start, range.end)) return undefined

  // In a contiguous weekly window, only the first and last buckets can be clipped.
  const firstClipped = clipTrendBucketBounds(series[0]!.bucket, 'week', range)
  const lastClipped =
    n > 1 ? clipTrendBucketBounds(series[n - 1]!.bucket, 'week', range) : firstClipped
  if (!firstClipped?.partial && !lastClipped?.partial) return undefined

  const toEndpoint = (clipped: typeof firstClipped): PartialEndpoint | null =>
    clipped?.partial
      ? {
          start: clipped.start,
          end: clipped.end,
          dateLabel: `${compactPeriodLabel(formatDateRange(clipped.start, clipped.end))} · Partial week`,
        }
      : null
  const first = toEndpoint(firstClipped)
  const last = n > 1 ? toEndpoint(lastClipped) : first
  const endpointAt = (i: number) => (i === 0 ? first : i === n - 1 ? last : null)

  const years = new Set<string>()
  for (const clipped of n === 1 ? [firstClipped] : [firstClipped, lastClipped]) {
    if (!clipped) continue
    years.add(clipped.start.slice(0, 4))
    if (clipped.partial) years.add(clipped.end.slice(0, 4))
  }
  const includeYear = years.size > 0 ? years.size > 1 : undefined

  return {
    ...(includeYear !== undefined ? { includeYear } : {}),
    ...(n > 1 ? { dashboardLayout: { reserveDateHeight: true } } : {}),
    formatDateLabel: (i: number) => endpointAt(i)?.dateLabel ?? null,
    formatAxisLabel: (i: number, withYear: boolean, compact = false) => {
      const ep = endpointAt(i)
      if (!ep) return null
      return compact
        ? formatBucketLabel(ep.start, { includeYear: withYear })
        : formatCompactDateSpan(ep.start, ep.end, { includeYear: withYear })
    },
  }
}

const WEEKLY_HEART_NOTE = 'Averages individual readings in each week.'

const TrendPanel = memo(function TrendPanel({
  trend,
  recorded,
  singleDayValue,
  title,
  kind,
  rangeStart,
  rangeEnd,
  showStepNote = false,
}: {
  trend: TrendResponse | null
  recorded: number
  singleDayValue: string | null
  title: string
  kind: DashboardTrendMetric
  rangeStart?: string | undefined
  rangeEnd?: string | undefined
  showStepNote?: boolean
}) {
  const presentation = useMemo(
    () =>
      buildDashboardWeeklyPresentation(
        trend,
        kind,
        rangeStart && rangeEnd ? { start: rangeStart, end: rangeEnd } : null,
      ),
    [trend, kind, rangeStart, rangeEnd],
  )
  if (!trend || recorded === 0) {
    return <NoData hint="No readings to show for this period." />
  }
  const renderStepNote =
    kind === 'steps' && showStepNote && isStepTrendIdentity(trend.metric_label, trend.metric_unit)
  if (singleDayValue !== null) {
    return (
      <div className="min-w-0">
        <SingleDayTrendReading
          value={singleDayValue}
          secondaryLabel={kind === 'heart' ? 'Daily average' : null}
        />
        {renderStepNote ? (
          <p className="mt-2.5 border-t border-black/[0.07] pt-2 text-xs leading-relaxed text-[#5c6360] [overflow-wrap:anywhere]">
            {STEP_COUNTING_NOTE}
          </p>
        ) : null}
      </div>
    )
  }
  const footerNote = renderStepNote
    ? STEP_COUNTING_NOTE
    : kind === 'heart' && trendGranularity(trend.granularity, kind) === 'week'
      ? WEEKLY_HEART_NOTE
      : null
  return (
    <div className="min-w-0">
      <TrendLine
        series={trend.series}
        metricLabel={trend.metric_label}
        metricUnit={trend.metric_unit}
        title={title}
        dashboardMetric={kind}
        {...(presentation ? { presentation } : {})}
      />
      {footerNote ? (
        <p className="mt-2.5 border-t border-black/[0.07] pt-2 text-xs leading-relaxed text-[#5c6360] [overflow-wrap:anywhere]">
          {footerNote}
        </p>
      ) : null}
    </div>
  )
})

type MetricState = NonNullable<CapabilityFlag['state']> | 'unknown'

const METRIC_LABELS = new Map<string, string>([
  ['steps', 'Steps'],
  ['resting_hr', 'Resting HR'],
  ['hrv', 'HRV (SDNN)'],
  ['active_energy', 'Active Energy'],
  ['activity_rings', 'Activity Rings'],
  ['sleep', 'Sleep'],
  ['distance', 'Walking, running or cycling distance (records)'],
  ['workouts', 'Workouts'],
])

const METRIC_STATE_LABELS: Readonly<Record<MetricState, string>> = {
  available: 'Available',
  unavailable: 'Unavailable',
  out_of_range: 'Out of range',
  malformed: 'Malformed',
  unsupported: 'Unsupported',
  unknown: 'Unknown',
}

function resolveCapabilityState(flag: CapabilityFlag): MetricState {
  const raw: unknown = flag.state
  if (raw === undefined || raw === null) {
    const present: unknown = flag.present
    return present === true ? 'available' : present === false ? 'unavailable' : 'unknown'
  }
  return typeof raw === 'string' && Object.hasOwn(METRIC_STATE_LABELS, raw)
    ? (raw as MetricState)
    : 'unknown'
}

function CapabilitiesPanel({ caps, filtered }: { caps: CapabilityFlag[]; filtered: boolean }) {
  if (caps.length === 0) return <NoData hint="No tracked metrics reported." />
  return (
    <ul className="flex min-w-0 flex-wrap gap-1.5" aria-label="Metric availability">
      {caps.map((c) => {
        const state = resolveCapabilityState(c)
        const label =
          c.name === 'workouts' && filtered
            ? 'Workouts (before filtering)'
            : (METRIC_LABELS.get(c.name) ?? c.name.replaceAll('_', ' '))
        return (
          <li
            key={c.name}
            className={`relative inline-block max-w-full min-w-0 rounded-2xl border px-[10px] py-0.5 text-xs font-medium leading-snug [overflow-wrap:anywhere] ${
              state === 'available'
                ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                : state === 'out_of_range'
                  ? 'border-amber-200 bg-amber-50 text-amber-800'
                  : state === 'malformed'
                    ? 'border-rose-200 bg-rose-50 text-rose-800'
                    : 'border-slate-200 bg-slate-100 text-slate-600'
            }`}
          >
            {label}{' '}
            {state === 'available' ? (
              <>
                <span aria-hidden="true">✓</span> <span className="sr-only">Available</span>
              </>
            ) : (
              METRIC_STATE_LABELS[state]
            )}
          </li>
        )
      })}
    </ul>
  )
}

export function DashboardView({
  onDraftInChat,
}: {
  /** Present only while Chat has nothing a prepared draft could replace. */
  onDraftInChat?: (question: string, datasetId: string) => void
} = {}) {
  const [initialQuery] = useState(() => decodeDashboardQuery(window.location.search))
  const [mode, setMode] = useState<DashboardViewMode>(() => modeFromQuery(initialQuery))
  // A direct workout link needs only one workout. Once opened, keep the list
  // and its pagination in memory for subsequent in-dashboard trips to detail.
  const [listRequested, setListRequested] = useState(!initialQuery.selectedWorkout)
  const [scope, setScope] = useState<DashboardScope>(() => normalizeDashboardScope(initialQuery))
  const [volumeGranularity, setVolumeGranularity] = useState<'week' | 'month'>('week')
  const [selectedDay, setSelectedDay] = useState<string | null>(null)
  const dashboard = useDashboardData({
    enabled: listRequested,
    scope,
    volumeGranularity,
    selectedDay,
  })
  // A refused row means the visible list belongs to an import that is no longer
  // active; the next return to the list refetches it instead of offering it again.
  const refusedListImport = useRef(false)
  const refreshDashboard = dashboard.refresh
  const refreshRefusedList = useCallback(() => {
    if (!refusedListImport.current) return
    refusedListImport.current = false
    refreshDashboard()
  }, [refreshDashboard])
  const [pendingFocusWorkoutId, setPendingFocusWorkoutId] = useState<number | null>(null)
  const workoutsSectionRef = useRef<HTMLDivElement | null>(null)
  const detailContainerRef = useRef<HTMLDivElement | null>(null)
  const [selectedRingDate, setSelectedRingDate] = useState<string | null>(null)
  const savedViewsDisclosureRef = useRef<HTMLDetailsElement | null>(null)
  const savedViewsSummaryRef = useRef<HTMLElement | null>(null)
  const filterScrollAnchorRef = useRef<ReturnType<typeof journalFilterPosition>>(null)
  const [savedViews, setSavedViews] = useState<SavedView[]>([])
  const [savedViewTitle, setSavedViewTitle] = useState('')
  const [saveError, setSaveError] = useState<string | null>(null)
  const saveErrorId = useId()
  const [periodResetToken, setPeriodResetToken] = useState(0)
  const [hasPendingPeriodDraft, setHasPendingPeriodDraft] = useState(false)

  const applyMode = useCallback((nextMode: DashboardViewMode) => {
    setMode((current) => (sameMode(current, nextMode) ? current : nextMode))
  }, [])

  const cancelFilterScrollAnchor = useCallback(() => {
    filterScrollAnchorRef.current = null
  }, [])

  const reloadSavedViews = () => {
    listSavedViews()
      .then(setSavedViews)
      .catch(() => setSavedViews([]))
  }

  const closeSavedViews = useCallback((restoreFocus = false) => {
    if (savedViewsDisclosureRef.current) {
      savedViewsDisclosureRef.current.open = false
    }
    if (restoreFocus) {
      savedViewsSummaryRef.current?.focus()
    }
  }, [])

  useEffect(() => {
    // The native details.toggle event is asynchronous. Check open synchronously
    // so Escape and outside clicks work immediately after opening the disclosure.
    const dismissOutside = (event: Event) => {
      const target = event.target
      const disclosure = savedViewsDisclosureRef.current
      if (disclosure?.open) {
        const insideDisclosure =
          target instanceof Node &&
          (disclosure.contains(target) ||
            // WebKit moves focus to an enclosing focusable ancestor (e.g. <main tabIndex={-1}>)
            // after pointerdown inside Saved views, before click fires.
            (event.type === 'focusin' && target.contains(disclosure)))
        if (!insideDisclosure) {
          closeSavedViews()
        }
      }
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      if (savedViewsDisclosureRef.current?.open) {
        event.preventDefault()
        closeSavedViews(true)
      }
    }
    document.addEventListener('pointerdown', dismissOutside)
    document.addEventListener('keydown', handleKeyDown)
    document.addEventListener('focusin', dismissOutside)
    return () => {
      document.removeEventListener('pointerdown', dismissOutside)
      document.removeEventListener('keydown', handleKeyDown)
      document.removeEventListener('focusin', dismissOutside)
    }
  }, [closeSavedViews])

  useEffect(() => {
    if (listRequested) reloadSavedViews()
  }, [listRequested])

  // Activity rings are date-scoped; preserve the chosen ring day across workout filter edits.
  useEffect(() => {
    setSelectedRingDate(null)
  }, [dashboard.dateScopeKey])

  // Clear journal day selection when an active import resets the dataset generation.
  useEffect(() => {
    if (dashboard.datasetResetCount > 0) {
      cancelFilterScrollAnchor()
      setSelectedDay(null)
    }
  }, [cancelFilterScrollAnchor, dashboard.datasetResetCount])

  useEffect(() => {
    const restore = () => {
      cancelFilterScrollAnchor()
      const query = decodeDashboardQuery(window.location.search)
      const nextMode = modeFromQuery(query)
      if (nextMode.view === 'list') {
        const nextScope = normalizeDashboardScope(query)
        if (!sameScope(scope, nextScope)) {
          setSelectedDay(null)
          setPeriodResetToken((value) => value + 1)
          setScope(nextScope)
        }
        if (mode.view === 'detail') {
          setPendingFocusWorkoutId(mode.workoutId)
        }
        refreshRefusedList()
        setListRequested(true)
      }
      applyMode(nextMode)
    }
    window.addEventListener('popstate', restore)
    return () => window.removeEventListener('popstate', restore)
  }, [applyMode, cancelFilterScrollAnchor, mode, refreshRefusedList, scope])

  useEffect(() => {
    if (mode.view !== 'detail') return
    detailContainerRef.current?.focus()
  }, [mode])

  const applyScopeUpdate = (nextScope: DashboardScope) => {
    setSelectedDay(null)
    setPendingFocusWorkoutId(null)
    const normalized = normalizeDashboardScope(nextScope)
    // Build the URL from the fresh scope instead of merging over the previous
    // query string: collapsing scope (e.g. resetting source to "All sources")
    // must not leave stale filter params like `source=…` in the URL. Preserve
    // only non-filter URL state such as the selected workout detail.
    const query = decodeDashboardQuery(window.location.search)
    const nextSearch = `?${encodeDashboardQuery({
      tab: 'workouts',
      ...normalized,
      ...(query.selectedWorkout ? { selectedWorkout: query.selectedWorkout } : {}),
      ...(query.selectedWorkoutFingerprint
        ? { selectedWorkoutFingerprint: query.selectedWorkoutFingerprint }
        : {}),
      ...(query.selectedWorkoutDataset
        ? { selectedWorkoutDataset: query.selectedWorkoutDataset }
        : {}),
    })}`
    if (window.location.search !== nextSearch) {
      window.history.pushState({}, '', nextSearch)
    }
    setScope((current) => (sameScope(current, normalized) ? current : normalized))
  }

  const updateWorkoutScope = (nextScope: DashboardScope) => {
    cancelFilterScrollAnchor()
    applyScopeUpdate(nextScope)
  }

  const handleJournalScopeChange = (nextScope: DashboardScope) => {
    if (sameScope(scope, nextScope)) cancelFilterScrollAnchor()
    applyScopeUpdate(nextScope)
  }

  const handleSelectDay = useCallback(
    (day: string | null) => {
      cancelFilterScrollAnchor()
      setSelectedDay(day)
    },
    [cancelFilterScrollAnchor],
  )

  // Visible rows all come from the dashboard's current import; a link to one names it.
  const listGeneration = dashboard.dayWorkouts?.generation ?? dashboard.workouts.generation
  const listDataset = isDatasetPin(listGeneration) ? listGeneration : undefined
  const selectWorkout = useCallback(
    (workout: WorkoutSummary) => {
      cancelFilterScrollAnchor()
      const { selectedWorkoutDataset: _previous, ...query } = decodeDashboardQuery(
        window.location.search,
      )
      window.history.pushState(
        {},
        '',
        `?${encodeDashboardQuery({
          ...query,
          tab: 'workouts',
          selectedWorkout: workout.id,
          selectedWorkoutFingerprint: workout.fingerprint,
          ...(listDataset ? { selectedWorkoutDataset: listDataset } : {}),
        })}`,
      )
      applyMode({
        view: 'detail',
        workoutId: workout.id,
        fingerprint: workout.fingerprint,
        ...(listDataset ? { dataset: listDataset } : {}),
        entry: ++detailEntries,
      })
    },
    [applyMode, cancelFilterScrollAnchor, listDataset],
  )

  const returnToWorkoutList = () => {
    cancelFilterScrollAnchor()
    const returningWorkoutId = mode.view === 'detail' ? mode.workoutId : null
    const {
      selectedWorkout: _selectedWorkout,
      selectedWorkoutFingerprint: _selectedWorkoutFingerprint,
      selectedWorkoutDataset: _selectedWorkoutDataset,
      ...query
    } = decodeDashboardQuery(window.location.search)
    window.history.pushState({}, '', `?${encodeDashboardQuery(query)}`)
    const nextScope = normalizeDashboardScope(query)
    if (!sameScope(scope, nextScope)) {
      setSelectedDay(null)
      setPeriodResetToken((value) => value + 1)
      setScope(nextScope)
    }
    setPendingFocusWorkoutId(returningWorkoutId)
    refreshRefusedList()
    setListRequested(true)
    applyMode({ view: 'list' })
  }

  const applySavedView = (savedQuery: DashboardQuery) => {
    cancelFilterScrollAnchor()
    const query = decodeDashboardQuery(encodeDashboardQuery(savedQuery))
    const nextQuery = { ...query, tab: 'workouts' as const }
    const nextMode = modeFromQuery(nextQuery)
    closeSavedViews(nextMode.view === 'list')
    setPendingFocusWorkoutId(null)
    const nextSearch = `?${encodeDashboardQuery(nextQuery)}`
    if (window.location.search !== nextSearch) {
      window.history.pushState({}, '', nextSearch)
    }
    if (nextMode.view === 'list') {
      const nextScope = normalizeDashboardScope(nextQuery)
      setSelectedDay(null)
      setListRequested(true)
      setPeriodResetToken((value) => value + 1)
      setScope((current) => (sameScope(current, nextScope) ? current : nextScope))
    }
    applyMode(nextMode)
  }

  const saveCurrentView = () => {
    const title = savedViewTitle.trim()
    if (!title) {
      setSaveError('Enter a name for this view.')
      return
    }
    setSaveError(null)
    // An absent period restores the existing per-panel defaults on the active dataset.
    createSavedView(title, { tab: 'workouts', ...scope })
      .then(() => {
        setSavedViewTitle('')
        reloadSavedViews()
      })
      .catch((error: unknown) =>
        setSaveError(error instanceof Error ? error.message : 'Could not save this view.'),
      )
  }

  const clearWorkoutFilters = () => {
    const { activityType: _activityType, source: _source, ...withoutFilters } = scope
    updateWorkoutScope(withoutFilters)
  }

  const unavailablePanels = dashboard.unavailablePanels
  const hasImport = dashboard.datasetStatus.data?.readiness === 'ready'
  const dataset = hasImport ? dashboard.datasetStatus.data?.dataset : null
  const coverage = useMemo(
    () =>
      isValidDateOnly(dataset?.coverage_start) &&
      isValidDateOnly(dataset?.coverage_end) &&
      dataset.coverage_start <= dataset.coverage_end
        ? { start: dataset.coverage_start, end: dataset.coverage_end }
        : null,
    [dataset?.coverage_start, dataset?.coverage_end],
  )
  const calendarRange = useMemo(() => resolveCalendarRange(scope, coverage), [scope, coverage])
  const observedDays = useMemo(
    () => buildObservedDays(dashboard.steps.data, dashboard.sleep.data, dashboard.summary.data),
    [dashboard.steps.data, dashboard.sleep.data, dashboard.summary.data],
  )
  const observationsStatus = resolveObservationsStatus({
    scopePending: dashboard.steps.stale || dashboard.sleep.stale || dashboard.summary.stale,
    stepsLoading: dashboard.steps.loading,
    sleepLoading: dashboard.sleep.loading,
    summaryLoading: dashboard.summary.loading,
    stepsFailed: dashboard.steps.failed,
    sleepFailed: dashboard.sleep.failed,
    summaryFailed: dashboard.summary.failed,
  })
  const explicitRange = useMemo(
    () =>
      isValidDateOnly(scope.start) && isValidDateOnly(scope.end) && scope.start <= scope.end
        ? { start: scope.start, end: scope.end }
        : null,
    [scope.start, scope.end],
  )
  const explicitPeriod = explicitRange
    ? formatDateRange(explicitRange.start, explicitRange.end)
    : null
  const exactSingleDay =
    explicitRange && explicitRange.start === explicitRange.end ? explicitRange.start : null

  const datasetStatusLoading = dashboard.datasetStatus.loading
  const summaryLoading = dashboard.summary.loading
  const workoutsLoading = dashboard.workouts.loading
  const volumeLoading = dashboard.volume.loading
  const stepsLoading = dashboard.steps.loading
  const heartLoading = dashboard.heart.loading
  const sleepLoading = dashboard.sleep.loading
  const sleepStagesLoading = dashboard.sleepStages.loading
  const capabilitiesLoading = dashboard.capabilities.loading

  const datasetStatusFailed = dashboard.datasetStatus.failed
  const summaryFailed = dashboard.summary.failed
  const workoutsFailed = dashboard.workouts.failed
  const volumeFailed = dashboard.volume.failed
  const stepsFailed = dashboard.steps.failed
  const heartFailed = dashboard.heart.failed
  const sleepFailed = dashboard.sleep.failed
  const sleepStagesFailed = dashboard.sleepStages.failed
  const capabilitiesFailed = dashboard.capabilities.failed
  const showReadingNote =
    hasImport &&
    !dashboard.capabilities.stale &&
    dashboard.capabilities.data.some((c) =>
      isEligibleMetricState(c.name, resolveCapabilityState(c)),
    )

  const stepsSummary = useMemo(
    () =>
      !stepsLoading && !stepsFailed
        ? summarizeTrendSeries(dashboard.steps.data, 'steps', exactSingleDay)
        : null,
    [stepsLoading, stepsFailed, dashboard.steps.data, exactSingleDay],
  )
  const heartRange = useMemo(() => {
    if (explicitRange) return explicitRange
    if (!coverage) return null
    const start = shiftDateOnly(coverage.end, 1 - 90)
    return isValidDateOnly(start) && start <= coverage.end ? { start, end: coverage.end } : null
  }, [explicitRange, coverage])
  const heartSummary = useMemo(
    () =>
      !heartLoading && !heartFailed
        ? summarizeTrendSeries(dashboard.heart.data, 'heart', exactSingleDay)
        : null,
    [heartLoading, heartFailed, dashboard.heart.data, exactSingleDay],
  )
  const sleepSummary = useMemo(
    () =>
      !sleepLoading && !sleepFailed
        ? summarizeTrendSeries(dashboard.sleep.data, 'sleep', exactSingleDay)
        : null,
    [sleepLoading, sleepFailed, dashboard.sleep.data, exactSingleDay],
  )

  const periodLabel = (days: number) =>
    explicitPeriod ??
    (days === 90 && heartRange
      ? formatDateRange(heartRange.start, heartRange.end)
      : coverage
        ? formatDateRange(shiftDateOnly(coverage.end, 1 - days), coverage.end)
        : datasetStatusLoading
          ? 'Loading period…'
          : datasetStatusFailed || hasImport
            ? 'Period unavailable'
            : 'No imported period')

  const sortedRingDays = useMemo(
    () => sortActivityRingDaysDescending(dashboard.summary.data),
    [dashboard.summary.data],
  )
  const latestRingDay = sortedRingDays[0] ?? null
  const activeRingDay =
    (selectedRingDate ? sortedRingDays.find((day) => day.date === selectedRingDate) : undefined) ??
    latestRingDay
  const isLatestRingDay = Boolean(
    activeRingDay && latestRingDay && activeRingDay.date === latestRingDay.date,
  )
  const useRingMonthFilter = sortedRingDays.length > RING_DATE_DIRECT_LIMIT
  const ringMonths = useMemo(() => {
    if (!useRingMonthFilter) return []
    const months: string[] = []
    for (const day of sortedRingDays) {
      const month = day.date.slice(0, 7)
      if (months[months.length - 1] !== month) months.push(month)
    }
    return months
  }, [useRingMonthFilter, sortedRingDays])
  const activeRingMonth = activeRingDay ? activeRingDay.date.slice(0, 7) : ''
  const visibleRingDays = useMemo(() => {
    if (!useRingMonthFilter) return sortedRingDays
    return sortedRingDays.filter((day) => day.date.startsWith(activeRingMonth))
  }, [useRingMonthFilter, sortedRingDays, activeRingMonth])
  const ringStatusSubtitle =
    !summaryLoading && !summaryFailed && activeRingDay
      ? isLatestRingDay
        ? explicitPeriod || coverage
          ? 'Latest available day'
          : 'Recorded day'
        : 'Selected day'
      : undefined

  const activeWorkoutFilters = [
    scope.activityType ? formatActivityType(scope.activityType) : null,
    scope.source ?? null,
  ].filter((value): value is string => Boolean(value))
  const volumeGeneration = getResponseDatasetGeneration(dashboard.volume.data)
  const statusGeneration = dashboard.datasetStatus.data
    ? getStatusDatasetGeneration(dashboard.datasetStatus.data)
    : undefined
  const volumeRange =
    volumeGeneration !== undefined &&
    statusGeneration !== undefined &&
    volumeGeneration !== statusGeneration
      ? null
      : (explicitRange ?? heartRange)
  const hasSavedViewsAccess = savedViews.length > 0 || Boolean(explicitPeriod) || Boolean(coverage)
  const weekEnd = scope.end ?? coverage?.end
  const heroLoading = stepsLoading || (!scope.end && datasetStatusLoading)
  const heroStepsVisible = useMemo(
    () =>
      !heroLoading &&
      !stepsFailed &&
      hasDashboardWeekSteps(dashboard.steps.data, scope.start, weekEnd),
    [heroLoading, stepsFailed, dashboard.steps.data, scope.start, weekEnd],
  )
  // Draft only from unfiltered hero steps and coverage of one active import generation.
  const heroDatasetId =
    dashboard.datasetStatus.data && getStatusDatasetGeneration(dashboard.datasetStatus.data)
  const heroSteps = dashboard.steps.data
  const heroDraft =
    heroStepsVisible &&
    !scope.source &&
    !scope.activityType &&
    heroDatasetId &&
    heroSteps?.granularity === 'day' &&
    heroSteps.resource?.state === 'success' &&
    getResponseDatasetGeneration(heroSteps) === heroDatasetId
      ? resolveDashboardWeekDraft(scope.start, weekEnd, coverage)
      : null

  // The journal removes its summary and calendar while masking old workouts.
  // Hold the triggering control in place on both layout changes, unless the user moves away.
  useLayoutEffect(() => {
    const anchor = filterScrollAnchorRef.current
    if (!anchor) return
    if (mode.view !== 'list' || !anchor.control.isConnected) {
      cancelFilterScrollAnchor()
      return
    }
    const delta = anchor.control.getBoundingClientRect().top - anchor.top
    if (Math.abs(delta) > 0.5) window.scrollBy(0, delta)
    if (!workoutsLoading) {
      cancelFilterScrollAnchor()
      return
    }
    const controller = new AbortController()
    const onInteraction = (event: Event) => {
      if (event instanceof KeyboardEvent && event.key === 'Tab') return
      if (event.type === 'focusin' && filterScrollAnchorRef.current) {
        filterScrollAnchorRef.current = journalFilterPosition(event.target)
        return
      }
      cancelFilterScrollAnchor()
    }
    for (const type of ['wheel', 'touchmove', 'pointerdown', 'keydown', 'focusin']) {
      window.addEventListener(type, onInteraction, {
        capture: true,
        passive: true,
        signal: controller.signal,
      })
    }
    return () => controller.abort()
  }, [cancelFilterScrollAnchor, mode.view, scope, workoutsLoading])

  const dayWorkoutsLoading = dashboard.dayWorkouts?.loading ?? false
  const dayWorkoutsList = dashboard.dayWorkouts?.workouts
  useEffect(() => {
    if (mode.view !== 'list' || pendingFocusWorkoutId === null) return
    if (workoutsLoading || dayWorkoutsLoading) return
    const button = workoutsSectionRef.current?.querySelector<HTMLButtonElement>(
      `button[data-workout-id="${pendingFocusWorkoutId}"]`,
    )
    if (button) {
      button.focus()
    }
    setPendingFocusWorkoutId(null)
  }, [
    mode.view,
    pendingFocusWorkoutId,
    workoutsLoading,
    dayWorkoutsLoading,
    dashboard.workouts.workouts,
    dayWorkoutsList,
    selectedDay,
  ])

  // Workout detail view (R1-09)
  if (mode.view === 'detail') {
    return (
      <div
        ref={detailContainerRef}
        tabIndex={-1}
        className="mx-auto max-w-4xl px-4 py-6 outline-none sm:px-6"
      >
        {listRequested ? <DashboardHealthBanner hidden /> : null}
        <WorkoutDetail
          key={mode.entry}
          workoutId={mode.workoutId}
          {...(mode.fingerprint ? { fingerprint: mode.fingerprint } : {})}
          {...(mode.dataset ? { dataset: mode.dataset } : {})}
          confirmUnpinned={mode.fromUrl === true}
          onOtherImport={() => {
            refusedListImport.current = true
          }}
          onBack={returnToWorkoutList}
        />
      </div>
    )
  }

  const ringPeriod = periodLabel(7)
  const ringPeriodDisplay = ringPeriod.includes(' to ')
    ? `Period: ${compactPeriodLabel(ringPeriod)}`
    : ringPeriod
  const hasResetWork =
    Boolean(scope.start || scope.end || scope.activityType || scope.source || selectedDay) ||
    hasPendingPeriodDraft

  return (
    <div className="tti-dashboard-view mx-auto max-w-6xl min-w-0 space-y-2.5 px-[16px] pt-2 pb-4 sm:space-y-4 sm:px-6 sm:pt-5 sm:pb-8">
      {listRequested ? <DashboardHealthBanner /> : null}

      <div className="min-w-0 space-y-1.5 sm:space-y-2.5">
        <div className="tti-dashboard-header relative z-30 flex min-w-0 flex-col gap-1.5 sm:gap-1">
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-1.5">
            <h2 className="tti-dashboard-title min-w-0 font-bold leading-[1.1] tracking-[-0.025em] text-[#171917]">
              Dashboard
            </h2>
            <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5 sm:gap-2">
              {hasSavedViewsAccess ? (
                <details ref={savedViewsDisclosureRef} className="group max-w-full">
                  <summary
                    ref={savedViewsSummaryRef}
                    title="Saved views"
                    className={`tti-saved-views-trigger list-none [&::-webkit-details-marker]:hidden ${HEADER_ACTION_CLASS}`}
                  >
                    <BookmarkIcon className="size-3.5 text-[#4a514e] sm:size-[15px]" />
                    <span className="tti-saved-views-label min-w-0">Saved views</span>
                    {savedViews.length > 0 ? (
                      <span className="shrink-0 rounded-full bg-black/[0.06] px-1.5 py-0.5 text-[0.6875rem] font-semibold leading-none tabular-nums text-[#3f4643]">
                        {savedViews.length}
                      </span>
                    ) : null}
                    <ChevronIcon className="size-3.5" />
                  </summary>
                  <div className="absolute right-0 top-full z-30 mt-2 w-full max-w-sm space-y-3 rounded-[20px] border border-black/[0.08] bg-white p-3.5 shadow-[0_14px_34px_-10px_rgba(23,25,23,0.16),0_2px_6px_rgba(23,25,23,0.06)] sm:p-4">
                    <div className="flex min-w-0 items-center justify-between gap-2">
                      <span className="min-w-0 text-xs font-semibold uppercase tracking-wide text-[#606865]">
                        Saved views
                      </span>
                      <button
                        type="button"
                        aria-label="Close saved views"
                        onClick={() => closeSavedViews(true)}
                        className={`inline-flex size-7 shrink-0 items-center justify-center rounded-full text-[#5c6360] motion-safe:transition-colors hover:bg-black/[0.06] hover:text-[#171917] ${FOCUS_RING}`}
                      >
                        <CloseIcon />
                      </button>
                    </div>
                    <SavedViewsPanel views={savedViews} onApply={applySavedView} />
                    {explicitPeriod || coverage ? (
                      <form
                        aria-label="Save current dashboard view"
                        className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center"
                        onSubmit={(event) => {
                          event.preventDefault()
                          saveCurrentView()
                        }}
                      >
                        <input
                          value={savedViewTitle}
                          onChange={(event) => setSavedViewTitle(event.target.value)}
                          placeholder="View name"
                          aria-label="Saved view name"
                          aria-invalid={Boolean(saveError)}
                          aria-describedby={saveError ? saveErrorId : undefined}
                          className={`h-9 w-full min-w-0 rounded-[10px] border bg-white px-2.5 text-base text-[#171917] placeholder:text-[#6a726f] sm:h-9 sm:min-w-[min(10rem,100%)] sm:flex-1 sm:text-sm ${
                            saveError ? 'border-red-300' : 'border-black/[0.12]'
                          } ${FOCUS_RING}`}
                        />
                        <button
                          type="submit"
                          className={`min-h-9 w-full max-w-full shrink-0 rounded-[10px] bg-[#0f5c52] px-3 py-1.5 text-sm font-medium text-white motion-safe:transition-colors hover:bg-[#0b4941] sm:w-auto ${FOCUS_RING}`}
                        >
                          Save view
                        </button>
                        {saveError ? (
                          <p id={saveErrorId} role="alert" className="w-full text-xs text-red-700">
                            {saveError}
                          </p>
                        ) : null}
                      </form>
                    ) : null}
                  </div>
                </details>
              ) : null}
              <button
                type="button"
                title="Reset"
                data-active={hasResetWork ? 'true' : 'false'}
                onClick={() => {
                  setPeriodResetToken((value) => value + 1)
                  updateWorkoutScope({})
                }}
                className={hasResetWork ? HEADER_RESET_ACTIVE_CLASS : HEADER_RESET_QUIET_CLASS}
              >
                <RotateCcwIcon className="size-3.5 sm:size-[15px]" />
                <span>Reset</span>
              </button>
            </div>
          </div>
          <div className="flex min-w-0 flex-col gap-y-[2px] text-xs leading-[1.25] sm:flex-row sm:flex-wrap sm:items-baseline sm:gap-x-1.5 sm:gap-y-0.5 sm:text-[0.8125rem] sm:leading-[1.385]">
            {coverage ? (
              <p
                className="min-w-0 tabular-nums text-[#5c6360] [overflow-wrap:anywhere]"
                aria-label="Imported data coverage"
              >
                Imported coverage: {formatDateRange(coverage.start, coverage.end)}
              </p>
            ) : null}
            {coverage ? (
              <span aria-hidden="true" className="hidden text-[#c5c9c6] sm:inline">
                ·
              </span>
            ) : null}
            {explicitPeriod ? (
              <p
                className="min-w-0 font-medium tabular-nums text-[#171917] [overflow-wrap:anywhere]"
                aria-label="Active dashboard scope"
              >
                Showing {explicitPeriod}
              </p>
            ) : (
              <p
                className="min-w-0 tabular-nums text-[#5c6360] [overflow-wrap:anywhere]"
                aria-label="Active dashboard scope"
              >
                Default panel periods: 7, 30 or 90 days
              </p>
            )}
          </div>
        </div>

        <DashboardPeriodControls
          scope={scope}
          coverage={coverage}
          loading={datasetStatusLoading}
          coverageFailed={datasetStatusFailed}
          hasImport={hasImport}
          resetToken={periodResetToken}
          onDraftStateChange={setHasPendingPeriodDraft}
          onChange={updateWorkoutScope}
        />
      </div>

      {unavailablePanels.length > 0 ? (
        <div
          role="alert"
          className="flex min-w-0 flex-col gap-2 rounded-[18px] border border-amber-200/90 bg-amber-50/90 px-3.5 py-2.5 text-xs text-amber-950 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between sm:px-4 sm:text-sm"
        >
          <span className="min-w-[min(12rem,100%)] flex-1 [overflow-wrap:anywhere]">
            Could not load: {unavailablePanels.join(', ')}.
          </span>
          <button
            type="button"
            className={`max-w-full self-start rounded-full border border-amber-300/90 bg-white px-3 py-1.5 text-xs font-medium text-[#0d3b32] motion-safe:transition-colors hover:bg-amber-50 sm:self-auto sm:text-sm ${FOCUS_RING}`}
            onClick={dashboard.retryUnavailablePanels}
          >
            Retry unavailable panels
          </button>
        </div>
      ) : null}

      <div className="grid grid-cols-1 gap-x-4 gap-y-2.5 sm:gap-y-4 lg:grid-cols-12">
        <div className="min-w-0 lg:col-span-7">
          <DashboardWeek
            steps={dashboard.steps.data}
            {...(scope.start ? { start: scope.start } : {})}
            {...(weekEnd ? { end: weekEnd } : {})}
            loading={heroLoading}
            failed={stepsFailed}
            draftAction={
              onDraftInChat && heroDraft && heroDatasetId
                ? {
                    kind: heroDraft.kind,
                    onClick: () => onDraftInChat(heroDraft.question, heroDatasetId),
                  }
                : undefined
            }
          />
        </div>

        <Section
          title="Activity Rings"
          period={ringPeriod}
          periodDisplay={ringPeriodDisplay}
          loading={summaryLoading}
          compact
          className="tti-rings-card flex h-full flex-col lg:col-span-5"
          action={
            !summaryLoading && !summaryFailed && activeRingDay ? (
              <div
                className={`tti-rings-day-control flex max-w-full flex-col gap-[3px] ${
                  useRingMonthFilter ? 'items-start sm:items-end' : 'items-end'
                }`}
              >
                {sortedRingDays.length > 1 ? (
                  <div className="flex max-w-full flex-wrap items-center justify-start gap-1.5 sm:justify-end">
                    {useRingMonthFilter ? (
                      <div className="tti-rings-select-wrap relative inline-flex max-w-full items-center">
                        <select
                          aria-label="Activity rings month"
                          value={activeRingMonth}
                          onChange={(event) => {
                            const nextMonth = event.target.value
                            const latestInMonth = sortedRingDays.find((day) =>
                              day.date.startsWith(nextMonth),
                            )
                            if (latestInMonth) setSelectedRingDate(latestInMonth.date)
                          }}
                          className={`tti-rings-select min-h-[44px] min-w-0 max-w-full cursor-pointer appearance-none rounded-[10px] border border-black/[0.09] bg-[#f6f6f4] text-[0.8125rem] font-medium leading-[1.25] tabular-nums text-[#171917] motion-safe:transition-[background-color,border-color] ${FOCUS_RING}`}
                        >
                          {ringMonths.map((month) => (
                            <option key={month} value={month}>
                              {formatBucketLabel(month, { includeYear: true })}
                            </option>
                          ))}
                        </select>
                        <span
                          aria-hidden="true"
                          className="tti-rings-select-chevron pointer-events-none absolute flex items-center"
                        >
                          <ChevronIcon className="size-[14px]" />
                        </span>
                      </div>
                    ) : null}
                    <div className="tti-rings-select-wrap relative inline-flex max-w-full items-center">
                      <select
                        aria-label="Activity rings date"
                        value={activeRingDay.date}
                        onChange={(event) => setSelectedRingDate(event.target.value)}
                        className={`tti-rings-select min-h-[44px] min-w-0 max-w-full cursor-pointer appearance-none rounded-[10px] border border-black/[0.09] bg-[#f6f6f4] text-[0.8125rem] font-medium leading-[1.25] tabular-nums text-[#171917] motion-safe:transition-[background-color,border-color] ${FOCUS_RING}`}
                      >
                        {visibleRingDays.map((day) => (
                          <option key={day.date} value={day.date}>
                            {formatDateOnly(day.date)}
                          </option>
                        ))}
                      </select>
                      <span
                        aria-hidden="true"
                        className="tti-rings-select-chevron pointer-events-none absolute flex items-center"
                      >
                        <ChevronIcon className="size-[14px]" />
                      </span>
                    </div>
                  </div>
                ) : (
                  <span
                    aria-label="Activity rings recorded date"
                    className="tti-rings-date-badge inline-flex min-h-[30px] max-w-full items-center rounded-[10px] border border-black/[0.08] bg-[#f6f6f4] text-[0.8125rem] font-medium leading-[1.25] tabular-nums text-[#3f4643]"
                  >
                    {formatDateOnly(activeRingDay.date)}
                  </span>
                )}
                {ringStatusSubtitle ? (
                  <p className="text-xs font-medium leading-[1.333] text-[#5c6360]">
                    {ringStatusSubtitle}
                  </p>
                ) : null}
              </div>
            ) : null
          }
        >
          {summaryLoading ? (
            <div className="flex flex-1 items-center">
              <PanelSkeleton panel="summary" compact />
            </div>
          ) : summaryFailed ? (
            <div className="flex flex-1 items-center">
              <PanelError panel="summary" compact />
            </div>
          ) : (
            <ActivityRingsPanel
              day={activeRingDay}
              hasUnusableDates={dashboard.summary.data.length > 0 && sortedRingDays.length === 0}
            />
          )}
        </Section>
      </div>

      {activeWorkoutFilters.length > 0 ? (
        <div
          role="status"
          aria-label="Active workout and training volume filters"
          className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-[16px] border border-[#0f5c52]/15 bg-[#f2f7f5] px-3.5 py-2.5 text-xs text-[#171917] sm:px-4"
        >
          <p className="min-w-[min(14rem,100%)] flex-1 [overflow-wrap:anywhere]">
            <span className="font-semibold text-[#0f5c52]">Filtered scope:</span>{' '}
            <span className="font-medium">{activeWorkoutFilters.join(' · ')}</span>
            <span className="text-[#4a514e]">
              {' '}
              — applies to Training Volume and Recent Workouts; other panels include all activities
              and sources.
            </span>
          </p>
          <button
            type="button"
            onClick={clearWorkoutFilters}
            className={`max-w-full shrink-0 rounded-full border border-[#0f5c52]/20 bg-white px-3 py-1.5 text-left text-xs font-medium text-[#0f5c52] shadow-[0_1px_1px_rgba(15,92,82,0.06)] [overflow-wrap:anywhere] motion-safe:transition-colors hover:bg-[#eaf3ef] ${FOCUS_RING}`}
          >
            Clear workout filters
          </button>
        </div>
      ) : null}

      <div
        ref={workoutsSectionRef}
        onClickCapture={(event) => {
          if (event.target instanceof HTMLSelectElement) return
          filterScrollAnchorRef.current = journalFilterPosition(event.target)
        }}
        onChangeCapture={(event) => {
          filterScrollAnchorRef.current = journalFilterPosition(event.target)
        }}
      >
        <Section title="Recent Workouts" period={periodLabel(30)} loading={workoutsLoading}>
          <DashboardActivityJournal
            workouts={dashboard.workouts.workouts}
            filters={dashboard.workouts.filters}
            availableTypes={dashboard.workouts.availableTypes}
            availableSources={dashboard.workouts.availableSources}
            loading={workoutsLoading}
            failed={workoutsFailed}
            nextWorkoutCursor={dashboard.workouts.nextCursor}
            loadMoreError={dashboard.workouts.loadMoreError}
            loadingMore={dashboard.workouts.loadingMore}
            scope={scope}
            coverage={coverage}
            calendarRange={calendarRange}
            observedDays={observedDays}
            observationsStatus={observationsStatus}
            selectedDay={selectedDay}
            dayWorkouts={dashboard.dayWorkouts}
            onLoadDay={dashboard.loadSelectedDay}
            onSelectDay={handleSelectDay}
            onScopeChange={handleJournalScopeChange}
            onSelect={selectWorkout}
            onLoadMore={dashboard.workouts.loadMore}
          />
        </Section>
      </div>

      <Section
        title="Training Volume"
        period={periodLabel(90)}
        loading={volumeLoading}
        action={
          <div
            className="inline-flex max-w-full flex-wrap gap-[2px] rounded-[10px] bg-[#eaeae6] p-[3px] shadow-[inset_0_1px_1px_rgba(23,25,23,0.045)]"
            role="group"
            aria-label="Training volume granularity"
          >
            {(['week', 'month'] as const).map((option) => (
              <button
                key={option}
                type="button"
                aria-pressed={volumeGranularity === option}
                onClick={() => setVolumeGranularity(option)}
                className={`min-h-[30px] min-w-[3.5rem] rounded-[7px] px-2.5 py-1 text-[0.8125rem] capitalize motion-safe:transition-[background-color,color,box-shadow] motion-safe:duration-150 sm:min-w-16 sm:px-3 sm:text-sm ${FOCUS_RING} ${
                  volumeGranularity === option
                    ? 'bg-white font-semibold text-[#171917] shadow-[0_1px_2px_rgba(23,25,23,0.10)]'
                    : 'font-medium text-[#4e5552] hover:text-[#171917]'
                }`}
              >
                {option}
              </button>
            ))}
          </div>
        }
      >
        <TrainingVolumePanel
          key={dashboard.datasetResetCount}
          volume={dashboard.volume.data}
          loading={volumeLoading}
          failed={volumeFailed}
          onRetry={dashboard.retryVolume}
          granularity={volumeGranularity}
          rangeStart={volumeRange?.start}
          rangeEnd={volumeRange?.end}
          hasFilters={activeWorkoutFilters.length > 0}
        />
      </Section>

      <div className="grid grid-cols-1 gap-x-4 gap-y-[14px] sm:gap-y-4 lg:grid-cols-2">
        <Section
          title="Daily Steps"
          period={periodLabel(30)}
          {...(stepsSummary?.contextText ? { metadata: stepsSummary.contextText } : {})}
          loading={stepsLoading}
        >
          {stepsLoading ? (
            <PanelSkeleton panel="steps" />
          ) : stepsFailed ? (
            <PanelError panel="steps" />
          ) : (
            <TrendPanel
              trend={dashboard.steps.data}
              recorded={stepsSummary?.recorded ?? 0}
              singleDayValue={stepsSummary?.singleDayValue ?? null}
              title="Steps"
              kind="steps"
              showStepNote={!heroStepsVisible}
            />
          )}
        </Section>

        <Section
          title="Resting Heart Rate"
          period={periodLabel(90)}
          {...(heartSummary?.contextText ? { metadata: heartSummary.contextText } : {})}
          loading={heartLoading}
        >
          {heartLoading ? (
            <PanelSkeleton panel="heart" />
          ) : heartFailed ? (
            <PanelError panel="heart" />
          ) : (
            <TrendPanel
              trend={dashboard.heart.data}
              recorded={heartSummary?.recorded ?? 0}
              singleDayValue={heartSummary?.singleDayValue ?? null}
              title="Resting HR"
              kind="heart"
              rangeStart={heartRange?.start}
              rangeEnd={heartRange?.end}
            />
          )}
        </Section>
      </div>

      <div className="grid grid-cols-1 gap-x-4 gap-y-[14px] sm:gap-y-4 lg:grid-cols-12">
        <Section
          title="Sleep Interval Coverage"
          period={periodLabel(30)}
          subtitle="Whole intervals count on their start date. Includes awake and in-bed records."
          {...(sleepSummary?.contextText ? { metadata: sleepSummary.contextText } : {})}
          loading={sleepLoading}
          className="lg:col-span-7"
        >
          {sleepLoading ? (
            <PanelSkeleton panel="sleep" />
          ) : sleepFailed ? (
            <PanelError panel="sleep" />
          ) : (
            <TrendPanel
              trend={dashboard.sleep.data}
              recorded={sleepSummary?.recorded ?? 0}
              singleDayValue={sleepSummary?.singleDayValue ?? null}
              title="Sleep interval coverage"
              kind="sleep"
            />
          )}
        </Section>

        <Section
          title="Measured Sleep Stages"
          period={periodLabel(30)}
          subtitle="Total time asleep for the selected period."
          loading={sleepStagesLoading}
          className="lg:col-span-5"
        >
          {sleepStagesLoading ? (
            <PanelSkeleton panel="sleepStages" />
          ) : sleepStagesFailed ? (
            <PanelError panel="sleepStages" />
          ) : (
            <SleepStagesPanel stages={dashboard.sleepStages.data} />
          )}
        </Section>
      </div>

      <Section
        title="Metric Availability"
        period={explicitPeriod ?? 'All imported data'}
        loading={capabilitiesLoading}
      >
        {capabilitiesLoading ? (
          <PanelSkeleton panel="capabilities" />
        ) : capabilitiesFailed ? (
          <PanelError panel="capabilities" />
        ) : (
          <>
            <CapabilitiesPanel
              caps={dashboard.capabilities.data}
              filtered={activeWorkoutFilters.length > 0}
            />
            {showReadingNote ? <ReadingEligibilityNote className="mt-2.5" /> : null}
          </>
        )}
      </Section>
    </div>
  )
}
