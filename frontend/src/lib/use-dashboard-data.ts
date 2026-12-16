import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react'
import { workoutDay } from '@/components/activity-calendar-dates'
import type {
  ActivityRingDay,
  CapabilityFlag,
  DashboardDateScope,
  DashboardResource,
  DashboardResourceObserver,
  DashboardScope,
  DatasetGeneration,
  DatasetStatus,
  SleepStagesResponse,
  TrainingVolumeResponse,
  TrendResponse,
  WorkoutFilters,
  WorkoutsPage,
  WorkoutSummary,
} from '@/api/dashboard'
import {
  fetchCapabilities,
  fetchDatasetStatus,
  fetchSleepStages,
  fetchSummary,
  fetchTrainingVolume,
  fetchTrend,
  fetchWorkouts,
  getResourceDatasetGeneration,
  getResponseDatasetGeneration,
  getStatusDatasetGeneration,
} from '@/api/dashboard'

export const PANEL_LABELS = {
  summary: 'activity rings',
  workouts: 'workouts',
  volume: 'training volume',
  steps: 'steps',
  heart: 'heart rate',
  sleep: 'sleep',
  sleepStages: 'sleep stages',
  capabilities: 'metric availability',
  datasetStatus: 'import status',
} as const

export type PanelKey = keyof typeof PANEL_LABELS

const BANNER_PANELS = (Object.keys(PANEL_LABELS) as PanelKey[]).filter((key) => key !== 'volume')

const EMPTY_RING_DAYS: ActivityRingDay[] = []
const EMPTY_CAPABILITIES: CapabilityFlag[] = []
const EMPTY_WORKOUTS: WorkoutSummary[] = []
const EMPTY_STRINGS: string[] = []

type PanelStatus = 'idle' | 'loading' | 'ready' | 'error'
type GenerationOutcome = 'ok' | 'invalidated' | 'conflict'

interface GenerationGuard {
  epoch: number
  isEpochCurrent: (epoch: number) => boolean
  reconcile: (observed: DatasetGeneration | undefined, epoch: number) => GenerationOutcome
}

interface WorkoutVocabulary {
  epoch: number
  types: string[]
  sources: string[]
}

interface WorkoutsExtraState {
  key: string
  workouts: WorkoutSummary[]
  nextCursor: string | null
  loadMoreError: string | null
  loadingMore: boolean
}

interface WorkoutsSeed {
  workouts: readonly WorkoutSummary[]
  nextCursor: string
  filters: WorkoutFilters | null
}

const isAbortError = (error: unknown): boolean =>
  error instanceof Error && error.name === 'AbortError'

export function normalizeDashboardScope(source: Partial<DashboardScope>): DashboardScope {
  return {
    ...(source.start && source.end ? { start: source.start, end: source.end } : {}),
    ...(source.activityType ? { activityType: source.activityType } : {}),
    ...(source.source ? { source: source.source } : {}),
  }
}

export function sameScope(left: DashboardScope, right: DashboardScope): boolean {
  return (
    left.start === right.start &&
    left.end === right.end &&
    left.activityType === right.activityType &&
    left.source === right.source
  )
}

function appendUnique(existing: string[], incoming: readonly string[]): string[] {
  let next: string[] | null = null
  const seen = new Set(existing)
  for (const value of incoming) {
    if (seen.has(value)) continue
    seen.add(value)
    if (!next) next = [...existing]
    next.push(value)
  }
  return next ?? existing
}

function mergeVocabulary(
  current: WorkoutVocabulary,
  epoch: number,
  workouts: readonly WorkoutSummary[],
): WorkoutVocabulary {
  const base =
    current.epoch === epoch ? current : { epoch, types: EMPTY_STRINGS, sources: EMPTY_STRINGS }
  if (workouts.length === 0) return base
  const types = appendUnique(
    base.types,
    workouts.map((w) => w.activity_type),
  )
  const sources = appendUnique(
    base.sources,
    workouts.map((w) => w.source_name),
  )
  return types === base.types && sources === base.sources ? base : { epoch, types, sources }
}

function usePanelQuery<T>(
  enabled: boolean,
  requestKey: string,
  emptyValue: T,
  fetcher: (signal: AbortSignal, onResource: DashboardResourceObserver) => Promise<T>,
  guard: GenerationGuard,
  readGeneration: (data: T) => DatasetGeneration | undefined = getResponseDatasetGeneration,
  onSuccess?: (data: T) => void,
) {
  const { epoch, isEpochCurrent, reconcile } = guard
  const [state, setState] = useState<{ key: string | null; status: PanelStatus; data: T }>(() => ({
    key: null,
    status: 'idle',
    data: emptyValue,
  }))
  const readCallbacks = useEffectEvent(() => ({ fetcher, readGeneration, onSuccess }))

  useEffect(() => {
    if (!enabled) return
    const {
      fetcher: runFetch,
      readGeneration: extractGeneration,
      onSuccess: handleSuccess,
    } = readCallbacks()
    const controller = new AbortController()
    let observedResource: DashboardResource | null | undefined
    let hasObservedResource = false
    const onResource: DashboardResourceObserver = (resource) => {
      observedResource = resource
      hasObservedResource = true
    }

    setState({ key: requestKey, status: 'loading', data: emptyValue })

    void runFetch(controller.signal, onResource).then(
      (data) => {
        if (controller.signal.aborted || !isEpochCurrent(epoch)) return
        const observed = hasObservedResource
          ? getResourceDatasetGeneration(observedResource)
          : extractGeneration(data)
        const outcome = reconcile(observed, epoch)
        if (outcome === 'invalidated') return
        setState((current) =>
          controller.signal.aborted || !isEpochCurrent(epoch) || current.key !== requestKey
            ? current
            : outcome === 'conflict'
              ? { key: requestKey, status: 'error', data: emptyValue }
              : { key: requestKey, status: 'ready', data },
        )
        if (outcome === 'ok' && !controller.signal.aborted && isEpochCurrent(epoch)) {
          handleSuccess?.(data)
        }
      },
      (error: unknown) => {
        if (controller.signal.aborted || isAbortError(error) || !isEpochCurrent(epoch)) return
        setState((current) =>
          controller.signal.aborted || !isEpochCurrent(epoch) || current.key !== requestKey
            ? current
            : { key: requestKey, status: 'error', data: emptyValue },
        )
      },
    )

    return () => controller.abort()
  }, [enabled, requestKey, epoch, emptyValue, isEpochCurrent, reconcile])

  const stale = !enabled || state.key !== requestKey
  const loading = stale || state.status === 'loading' || state.status === 'idle'
  const failed = !stale && state.status === 'error'
  const data = stale || state.status !== 'ready' ? emptyValue : state.data
  return { data, loading, failed, stale }
}

function useWorkoutsQuery(
  enabled: boolean,
  requestKey: string,
  scope: DashboardScope,
  guard: GenerationGuard,
  armInvalidation: () => void,
  isDay = false,
  seed: WorkoutsSeed | null = null,
) {
  const { epoch, isEpochCurrent, reconcile } = guard
  const pageControllerRef = useRef<AbortController | null>(null)
  const [vocabulary, setVocabulary] = useState<WorkoutVocabulary>({
    epoch: 0,
    types: EMPTY_STRINGS,
    sources: EMPTY_STRINGS,
  })
  const [extra, setExtra] = useState<WorkoutsExtraState | null>(null)

  const base = usePanelQuery<WorkoutsPage | null>(
    enabled,
    requestKey,
    null,
    async (signal) => {
      const page = await fetchWorkouts(scope, seed?.nextCursor, signal)
      if (!seed) return page
      return {
        ...page,
        workouts: [...seed.workouts, ...page.workouts],
        filters: page.filters ?? seed.filters,
      }
    },
    guard,
    getResponseDatasetGeneration,
    (page) => {
      if (isDay || !page) return
      setVocabulary((current) => {
        if (!isEpochCurrent(epoch)) return current
        if (page.filters) {
          return {
            epoch,
            types: Object.keys(page.filters.activity_counts),
            sources: page.filters.sources,
          }
        }
        return mergeVocabulary(current, epoch, page.workouts)
      })
    },
  )

  useEffect(() => {
    // A later visit to the same filters starts from a fresh first page.
    setExtra(null)
    return () => {
      pageControllerRef.current?.abort()
      pageControllerRef.current = null
    }
  }, [enabled, requestKey])

  const paged = !base.stale && extra?.key === requestKey ? extra : null
  const workouts = paged ? paged.workouts : (base.data?.workouts ?? EMPTY_WORKOUTS)
  const nextCursor = paged ? paged.nextCursor : (base.data?.next_cursor ?? null)
  const loadMoreError = paged ? paged.loadMoreError : null
  const vocabStale = vocabulary.epoch !== epoch

  const loadMore = () => {
    if (!enabled || base.stale || !base.data || !nextCursor || !isEpochCurrent(epoch)) return
    if (pageControllerRef.current) return
    armInvalidation()
    const controller = new AbortController()
    pageControllerRef.current = controller
    const pending: WorkoutsExtraState = {
      key: requestKey,
      workouts,
      nextCursor,
      loadingMore: true,
      loadMoreError: null,
    }
    setExtra(pending)
    const finishPage = (patch: Partial<WorkoutsExtraState>) =>
      setExtra((current) =>
        current === pending && !controller.signal.aborted && isEpochCurrent(epoch)
          ? { ...pending, ...patch, loadingMore: false }
          : current,
      )

    void fetchWorkouts(scope, nextCursor, controller.signal).then(
      (page) => {
        if (pageControllerRef.current === controller) pageControllerRef.current = null
        if (controller.signal.aborted || !isEpochCurrent(epoch)) return
        const outcome = reconcile(getResponseDatasetGeneration(page), epoch)
        if (outcome === 'invalidated') return
        if (outcome === 'conflict') {
          finishPage({
            loadMoreError: isDay
              ? 'Could not load more workouts for this day because the active dataset changed.'
              : 'Could not load more workouts because the active dataset changed.',
          })
          return
        }
        finishPage({
          workouts: [...workouts, ...page.workouts],
          nextCursor: page.next_cursor ?? null,
        })
        // Legacy servers only expose choices found in the rows we have loaded.
        if (!isDay && !base.data?.filters) {
          setVocabulary((current) =>
            controller.signal.aborted || !isEpochCurrent(epoch)
              ? current
              : mergeVocabulary(current, epoch, page.workouts),
          )
        }
      },
      (error: unknown) => {
        if (pageControllerRef.current === controller) pageControllerRef.current = null
        if (controller.signal.aborted || !isEpochCurrent(epoch)) return
        finishPage({
          loadMoreError: isAbortError(error)
            ? null
            : isDay
              ? 'Could not load more workouts for this day. Try again.'
              : error instanceof Error
                ? error.message
                : 'Could not load more workouts.',
        })
      },
    )
  }

  return {
    workouts,
    /** The import these rows came from; later pages that disagree are rejected. */
    generation: getResponseDatasetGeneration(base.data),
    nextCursor,
    pageSize: base.data?.next_cursor ? base.data.workouts.length : 0,
    seededCount: seed?.workouts.length ?? 0,
    filters: base.data?.filters ?? null,
    availableTypes: vocabStale ? EMPTY_STRINGS : vocabulary.types,
    availableSources: vocabStale ? EMPTY_STRINGS : vocabulary.sources,
    loading: base.loading,
    failed: base.failed,
    stale: base.stale,
    loadMoreError,
    loadingMore: paged?.loadingMore ?? false,
    loadMore,
  }
}

export type WorkoutsQuery = ReturnType<typeof useWorkoutsQuery>

// Period pages are newest-first, so nextCursor only aligns with selectedDay when the
// tail workout is on that day (all newer rows for the day are already loaded).
function buildDaySeed(
  selectedDay: string,
  scope: DashboardScope,
  workouts: WorkoutsQuery,
  periodDayWorkouts?: readonly WorkoutSummary[],
): WorkoutsSeed | null {
  if (workouts.loading || workouts.failed || workouts.stale || !workouts.nextCursor) return null
  const lastWorkout = workouts.workouts[workouts.workouts.length - 1]
  if (!lastWorkout || workoutDay(lastWorkout.date) !== selectedDay) return null
  const dayRows =
    periodDayWorkouts ??
    workouts.workouts.filter((workout) => workoutDay(workout.date) === selectedDay)
  const matchesSingleDayPeriod = scope.start === selectedDay && scope.end === selectedDay
  if (!matchesSingleDayPeriod && (workouts.pageSize <= 0 || dayRows.length < workouts.pageSize)) {
    return null
  }
  return {
    workouts: dayRows,
    nextCursor: workouts.nextCursor,
    filters: matchesSingleDayPeriod ? workouts.filters : null,
  }
}

/**
 * Own mounted dashboard panel lifecycles with per-dependency keys and active-dataset coherence:
 * - datasetStatus is mount-scoped (refreshes on remount, explicit retry, or dataset change).
 * - summary, steps, heart, sleep, sleepStages, and capabilities depend on dates + dataset epoch.
 * - workouts and volume honor workout filters (and volume granularity independently) + epoch.
 */
export function useDashboardData({
  enabled,
  scope,
  volumeGranularity,
  selectedDay = null,
}: {
  enabled: boolean
  scope: DashboardScope
  volumeGranularity: 'week' | 'month'
  selectedDay?: string | null
}) {
  const workoutScope = normalizeDashboardScope(scope)
  const { start: rangeStart, end: rangeEnd, activityType, source } = workoutScope

  const [datasetResetCount, setDatasetResetCount] = useState(0)
  const [retryCounts, setRetryCounts] = useState<Partial<Record<PanelKey, number>>>({})
  const datasetRef = useRef<{
    epoch: number
    generation: DatasetGeneration | undefined
    canInvalidate: boolean
    hadConflict: boolean
  }>({ epoch: 0, generation: undefined, canInvalidate: true, hadConflict: false })

  const isEpochCurrent = useCallback((epoch: number) => datasetRef.current.epoch === epoch, [])
  const armInvalidation = useCallback(() => {
    datasetRef.current.canInvalidate = true
  }, [])
  // A new epoch drops every panel's rows and refetches them from the active import.
  const startEpoch = useCallback(() => {
    const tracker = datasetRef.current
    tracker.epoch += 1
    tracker.generation = undefined
    tracker.canInvalidate = false
    tracker.hadConflict = false
    setDatasetResetCount(tracker.epoch)
  }, [])
  const reconcile = useCallback(
    (observed: DatasetGeneration | undefined, epoch: number): GenerationOutcome => {
      const tracker = datasetRef.current
      if (tracker.epoch !== epoch) return 'invalidated'
      if (observed === undefined) return 'ok'
      if (tracker.generation === undefined) {
        tracker.generation = observed
        return 'ok'
      }
      if (tracker.generation === observed) return 'ok'
      if (tracker.canInvalidate) {
        startEpoch()
        return 'invalidated'
      }
      tracker.hadConflict = true
      return 'conflict'
    },
    [startEpoch],
  )

  const guard: GenerationGuard = { epoch: datasetResetCount, isEpochCurrent, reconcile }
  const dateScope: DashboardDateScope =
    rangeStart && rangeEnd ? { start: rangeStart, end: rangeEnd } : {}

  const dateInputKey = JSON.stringify([rangeStart ?? null, rangeEnd ?? null])
  const workoutInputKey = JSON.stringify([dateInputKey, activityType ?? null, source ?? null])
  const userInputKey = JSON.stringify([workoutInputKey, volumeGranularity])
  const prevUserInputKeyRef = useRef(userInputKey)
  useEffect(() => {
    if (prevUserInputKeyRef.current === userInputKey) return
    prevUserInputKeyRef.current = userInputKey
    datasetRef.current.canInvalidate = true
  }, [userInputKey])

  const dateScopeKey = `${datasetResetCount}:${dateInputKey}`
  const keyFor = (inputKey: string, panel: PanelKey) =>
    `${datasetResetCount}:${inputKey}#${retryCounts[panel] ?? 0}`

  const datasetStatus = usePanelQuery<DatasetStatus | null>(
    enabled,
    keyFor('status', 'datasetStatus'),
    null,
    (signal) => fetchDatasetStatus(signal),
    guard,
    (data) => (data ? getStatusDatasetGeneration(data) : undefined),
  )
  const summary = usePanelQuery<ActivityRingDay[]>(
    enabled,
    keyFor(dateInputKey, 'summary'),
    EMPTY_RING_DAYS,
    (signal, onResource) => fetchSummary(dateScope, signal, onResource),
    guard,
  )
  const workoutsKey = keyFor(workoutInputKey, 'workouts')
  const workouts = useWorkoutsQuery(enabled, workoutsKey, workoutScope, guard, armInvalidation)
  const [dayRequest, setDayRequest] = useState<{
    parentKey: string
    day: string
    seq: number
    seed: WorkoutsSeed | null
  } | null>(null)
  // Monotonic sequence keys ensure retries and re-opened day lookups get a fresh
  // requestKey so usePanelQuery never replays a prior attempt's cached state.
  const daySeqRef = useRef(0)
  const dayActive =
    enabled &&
    selectedDay !== null &&
    dayRequest !== null &&
    dayRequest.parentKey === workoutsKey &&
    dayRequest.day === selectedDay
  if (dayRequest !== null && !dayActive) {
    setDayRequest(null)
  }
  const dayScope: DashboardScope =
    dayActive && selectedDay ? { ...workoutScope, start: selectedDay, end: selectedDay } : {}
  const dayQuery = useWorkoutsQuery(
    dayActive,
    dayActive && dayRequest ? `${workoutsKey}:day:${dayRequest.day}#${dayRequest.seq}` : 'idle',
    dayScope,
    guard,
    armInvalidation,
    true,
    dayActive ? dayRequest.seed : null,
  )
  const loadSelectedDay = (periodDayWorkouts?: readonly WorkoutSummary[]) => {
    if (!enabled || !selectedDay) return
    if (dayActive && !dayQuery.failed) return
    armInvalidation()
    daySeqRef.current += 1
    setDayRequest({
      parentKey: workoutsKey,
      day: selectedDay,
      seq: daySeqRef.current,
      seed: buildDaySeed(selectedDay, workoutScope, workouts, periodDayWorkouts),
    })
  }
  const volume = usePanelQuery<TrainingVolumeResponse | null>(
    enabled,
    keyFor(userInputKey, 'volume'),
    null,
    (signal) => fetchTrainingVolume(workoutScope, volumeGranularity, signal),
    guard,
  )
  const steps = usePanelQuery<TrendResponse | null>(
    enabled,
    keyFor(dateInputKey, 'steps'),
    null,
    (signal) => fetchTrend('steps', 'day', dateScope, signal),
    guard,
  )
  const heart = usePanelQuery<TrendResponse | null>(
    enabled,
    keyFor(dateInputKey, 'heart'),
    null,
    (signal) => fetchTrend('heart', 'week', dateScope, signal),
    guard,
  )
  const sleep = usePanelQuery<TrendResponse | null>(
    enabled,
    keyFor(dateInputKey, 'sleep'),
    null,
    (signal) => fetchTrend('sleep', 'day', dateScope, signal),
    guard,
  )
  const sleepStages = usePanelQuery<SleepStagesResponse | null>(
    enabled,
    keyFor(dateInputKey, 'sleepStages'),
    null,
    (signal) => fetchSleepStages(dateScope, signal),
    guard,
  )
  const capabilities = usePanelQuery<CapabilityFlag[]>(
    enabled,
    keyFor(dateInputKey, 'capabilities'),
    EMPTY_CAPABILITIES,
    (signal, onResource) => fetchCapabilities(dateScope, signal, onResource),
    guard,
  )

  const panels = {
    summary,
    workouts,
    volume,
    steps,
    heart,
    sleep,
    sleepStages,
    capabilities,
    datasetStatus,
  }
  const anyLoading = Object.values(panels).some((panel) => panel.loading)

  useEffect(() => {
    if (!enabled || anyLoading) return
    const tracker = datasetRef.current
    if (tracker.epoch === datasetResetCount && !tracker.hadConflict) {
      tracker.canInvalidate = true
    }
  }, [enabled, anyLoading, datasetResetCount])

  const failedBannerKeys = BANNER_PANELS.filter((key) => panels[key].failed)
  const unavailablePanels = failedBannerKeys.map((key) => PANEL_LABELS[key])

  const retryUnavailablePanels = () => {
    if (failedBannerKeys.length === 0) return
    armInvalidation()
    setRetryCounts((current) => {
      const next = { ...current }
      for (const key of failedBannerKeys) next[key] = (next[key] ?? 0) + 1
      return next
    })
  }

  const retryVolume = () => {
    if (!volume.failed) return
    armInvalidation()
    setRetryCounts((current) => ({ ...current, volume: (current.volume ?? 0) + 1 }))
  }

  return {
    dateScopeKey,
    datasetResetCount,
    ...panels,
    dayWorkouts: dayActive ? dayQuery : null,
    loadSelectedDay,
    unavailablePanels,
    retryUnavailablePanels,
    retryVolume,
    /** Refetch every panel, e.g. after a listed workout's import was refused. */
    refresh: startEpoch,
  }
}
