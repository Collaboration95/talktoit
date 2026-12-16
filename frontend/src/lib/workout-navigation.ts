import { createContext } from 'react'
import { decodeDashboardQuery, encodeDashboardQuery, isDatasetPin } from '@/lib/dashboard-query'

export interface WorkoutTarget {
  workoutId: number
  fingerprint: string
  /** The import the link came from. Re-imports reuse IDs and fingerprints. */
  dataset?: string
}

export type WorkoutPreviewContext = ((target: WorkoutTarget) => void) | 'disabled' | null

/**
 * A card outside the workspace, or opened in another tab, keeps its ordinary deep link (`null`).
 * Historical read-only transcripts provide `'disabled'` so saved facts never open live details.
 */
export const OpenWorkoutPreview = createContext<WorkoutPreviewContext>(null)

/** The import an answer was computed from, so its workout links name it. */
export const WorkoutLinkDataset = createContext<string | undefined>(undefined)

export function workoutLink(target: WorkoutTarget) {
  const query = encodeDashboardQuery({
    tab: 'workouts',
    selectedWorkout: target.workoutId,
    selectedWorkoutFingerprint: target.fingerprint,
    ...(target.dataset ? { selectedWorkoutDataset: target.dataset } : {}),
  })
  return `?${query}`
}

/**
 * After the reader chose the current import's workout, record that import in this
 * history entry so a reload, bookmark or Back/Forward cannot drift to a later one.
 * Only `workout_ds` changes; an unknown import removes a pin that no longer applies.
 */
export function pinWorkoutLink(
  workoutId: number,
  fingerprint: string | undefined,
  dataset: string | undefined,
) {
  const query = decodeDashboardQuery(window.location.search)
  if (query.selectedWorkout !== workoutId || query.selectedWorkoutFingerprint !== fingerprint)
    return
  const params = new URLSearchParams(window.location.search)
  if (isDatasetPin(dataset)) params.set('workout_ds', dataset)
  else params.delete('workout_ds')
  const search = `?${params.toString()}`
  if (search !== window.location.search) {
    window.history.replaceState(window.history.state, '', `${search}${window.location.hash}`)
  }
}
