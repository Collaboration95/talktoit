import type { ReactNode } from 'react'
import { DeferredContent, type ComponentLoader } from '@/components/deferred-content'

/** Keep formatted readings available when a chart fails to load or render. */
export function DeferredChart<P extends object>({
  load,
  chartProps,
  fallback,
}: {
  load: ComponentLoader<P>
  chartProps: P
  fallback: ReactNode
}) {
  return (
    <DeferredContent
      load={load}
      componentProps={chartProps}
      pending={
        <p role="status" className="py-5 text-sm text-gray-500">
          Loading chart…
        </p>
      }
      onFailure={(retry) => (
        <div className="space-y-3 rounded border border-amber-200 bg-amber-50 p-3">
          <p role="alert" className="text-sm text-amber-900">
            Chart could not be loaded. You can still use the data below.
          </p>
          <button
            type="button"
            className="text-sm font-medium text-blue-700 underline"
            onClick={retry}
          >
            Retry chart
          </button>
          {fallback}
        </div>
      )}
    />
  )
}
