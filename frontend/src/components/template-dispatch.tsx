import type { ReactNode } from 'react'
import type { ChatEnvelope } from '@/types/templates'
import '@/templates/answer-surface.css'
import { isDatasetPin } from '@/lib/dashboard-query'
import { WorkoutLinkDataset } from '@/lib/workout-navigation'
import { WorkoutCard } from '@/templates/workout-card'
import { RecentWorkouts } from '@/templates/recent-workouts'
import { RankedList } from '@/templates/ranked-list'
import { TrendChart } from '@/templates/trend-chart'
import { PeriodSummary } from '@/templates/period-summary'
import { Comparison } from '@/templates/comparison'
import { StepTotal } from '@/templates/step-total'
import { MetricAverage } from '@/templates/metric-average'
import { Fallback } from '@/templates/fallback'
import {
  isComparisonData,
  isMetricAverageEnvelope,
  isPeriodSummaryData,
  isRankedListData,
  isRecentWorkoutsData,
  isRecord,
  isSafeString,
  isStepTotalData,
  isTrendChartData,
  isWorkoutCardData,
  parseFallbackData,
} from './template-guards'

interface TemplateDispatchProps {
  envelope: ChatEnvelope
  children?: ReactNode
}

const UNAVAILABLE_FALLBACK = (
  <Fallback
    data={{
      question: '',
      table: null,
      text: 'Try asking your question again with a specific workout, metric, or date range.',
      reason: 'unavailable',
    }}
    narrative="This answer could not be displayed."
  />
)

/** Keep answer actions behind the same validation as the visible content. */
export function TemplateDispatch({ envelope, children }: TemplateDispatchProps) {
  const content = renderAnswer(envelope)
  // Workout links name the import this answer was computed from.
  const dataset = isRecord(envelope) ? envelope.metadata?.dataset_version_id : undefined
  return content ? (
    <WorkoutLinkDataset.Provider value={isDatasetPin(dataset) ? dataset : undefined}>
      {content}
      {children}
    </WorkoutLinkDataset.Provider>
  ) : (
    UNAVAILABLE_FALLBACK
  )
}

function renderAnswer(envelope: ChatEnvelope) {
  if (!isRecord(envelope)) return null
  const { template_id: id, data, narrative } = envelope
  if (!isSafeString(narrative)) return null

  if (id === 'workout_card' && isWorkoutCardData(data)) {
    return <WorkoutCard data={data} narrative={narrative} />
  }
  if (id === 'recent_workouts' && isRecentWorkoutsData(data)) {
    return <RecentWorkouts data={data} narrative={narrative} />
  }
  if (id === 'ranked_list' && isRankedListData(data)) {
    return <RankedList data={data} narrative={narrative} />
  }
  if (id === 'trend_chart' && isTrendChartData(data)) {
    return <TrendChart data={data} narrative={narrative} />
  }
  if (id === 'period_summary' && isPeriodSummaryData(data)) {
    return <PeriodSummary data={data} narrative={narrative} />
  }
  if (id === 'comparison' && isComparisonData(data)) {
    return <Comparison data={data} narrative={narrative} />
  }
  if (id === 'step_total' && isStepTotalData(data)) {
    return <StepTotal data={data} />
  }
  if (isMetricAverageEnvelope(envelope)) {
    return <MetricAverage data={envelope.data} />
  }
  if (id === 'fallback') {
    const fallback = parseFallbackData(data)
    if (fallback) return <Fallback data={fallback} narrative={narrative} />
  }
  return null
}
