import { useLayoutEffect, useRef } from 'react'
import type { WorkoutTarget } from '@/lib/workout-navigation'
import { DeferredView } from '@/components/deferred-content'

const loadWorkoutDetail = () =>
  import('@/components/workout-detail').then(({ WorkoutDetail }) => ({ default: WorkoutDetail }))

interface WorkoutPreviewProps extends WorkoutTarget {
  onClose: () => void
  onShowList: () => void
}

/** Keep the conversation, draft and scroll position in memory while reading one workout. */
export function WorkoutPreview({ onClose, onShowList, ...target }: WorkoutPreviewProps) {
  const dialog = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const panel = dialog.current
    if (!panel) return
    panel.showModal()
    return () => panel.close()
  }, [])

  return (
    <dialog
      ref={dialog}
      aria-label="Workout details"
      className="workout-preview m-auto h-dvh max-h-full w-full max-w-4xl overscroll-contain bg-slate-50 text-slate-900 shadow-xl backdrop:bg-slate-950/50 sm:h-fit sm:max-h-[92dvh] sm:w-[94%] sm:rounded-2xl"
      onKeyDown={(event) => {
        // The underlying composer may have its own Escape shortcut.
        if (event.key === 'Escape') event.stopPropagation()
      }}
      onCancel={(event) => {
        event.preventDefault()
        onClose()
      }}
    >
      <div className="sticky top-0 z-10 flex items-center justify-between gap-3 border-b border-slate-200 bg-white px-4 py-2 sm:px-6">
        <button
          type="button"
          className="min-h-11 text-sm font-medium text-teal-800 hover:underline"
          onClick={onClose}
        >
          <span aria-hidden="true">← </span>Back to chat
        </button>
        <button
          type="button"
          className="min-h-11 text-sm font-medium text-slate-600 hover:underline"
          onClick={onShowList}
        >
          All workouts
        </button>
      </div>
      <div className="p-2 sm:p-4">
        <DeferredView
          load={loadWorkoutDetail}
          componentProps={{ ...target, confirmUnpinned: true }}
          pending={
            <p role="status" className="p-6 text-slate-600">
              Loading workout…
            </p>
          }
        />
      </div>
    </dialog>
  )
}
