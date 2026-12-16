import { Component, useEffect, useState } from 'react'
import type { ComponentType, ReactNode } from 'react'

export type ComponentLoader<P extends object> = () => Promise<{ default: ComponentType<P> }>
type ModuleState<P extends object> =
  | { status: 'loading' }
  | { status: 'ready'; View: ComponentType<P> }
  | { status: 'failed'; error: unknown }

interface ModuleResource<P extends object> {
  id: number
  state: ModuleState<P>
  settled: Promise<ModuleState<P>>
}

// Share pending imports and resolved components, never rejected attempts, props, or health data.
// A loader's identity fixes its component props type.
const resources = new WeakMap<() => Promise<unknown>, unknown>()
let nextResourceId = 0

function createResource<P extends object>(
  load: ComponentLoader<P>,
  share: boolean,
): ModuleResource<P> {
  let request: ReturnType<ComponentLoader<P>>
  try {
    request = load()
  } catch (error) {
    request = Promise.reject(error)
  }
  const resource: ModuleResource<P> = {
    id: nextResourceId++,
    state: { status: 'loading' },
    settled: Promise.resolve(request).then(
      ({ default: View }): ModuleState<P> => {
        const ready: ModuleState<P> = { status: 'ready', View }
        resource.state = ready
        return ready
      },
      (error: unknown): ModuleState<P> => {
        const failed: ModuleState<P> = { status: 'failed', error }
        resource.state = failed
        if (share && resources.get(load) === resource) {
          resources.delete(load)
        }
        return failed
      },
    ),
  }
  if (share) {
    resources.set(load, resource)
  }
  return resource
}

function acquireResource<P extends object>(load: ComponentLoader<P>): ModuleResource<P> {
  const cached = resources.get(load) as ModuleResource<P> | undefined
  if (cached && cached.state.status !== 'failed') return cached
  return createResource(load, true)
}

function retryResource<P extends object>(
  load: ComponentLoader<P>,
  current: ModuleResource<P>,
): ModuleResource<P> {
  if (current.state.status === 'failed') {
    return acquireResource(load)
  }
  // A render failure occurred after import succeeded: run an isolated retry so manual
  // retry still invokes the loader without replacing or invalidating the shared module.
  return createResource(load, false)
}

function LoadedContent<P extends object>({
  resource,
  componentProps,
  pending,
}: {
  resource: ModuleResource<P>
  componentProps: P
  pending: ReactNode
}) {
  const [state, setState] = useState(resource.state)
  useEffect(() => {
    if (resource.state.status !== 'loading') {
      setState((current) => (current === resource.state ? current : resource.state))
      return
    }
    let active = true
    void resource.settled.then((result) => {
      if (active) setState(result)
    })
    return () => {
      active = false
    }
  }, [resource])

  if (state.status === 'failed') throw state.error
  if (state.status === 'ready') {
    const View = state.View
    return <View {...componentProps} />
  }
  return pending
}

interface BoundaryProps {
  children: ReactNode
  fallback: () => ReactNode
}

class LoadBoundary extends Component<BoundaryProps, { failed: boolean }> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  render() {
    return this.state.failed ? this.props.fallback() : this.props.children
  }
}

interface DeferredContentProps<P extends object> {
  load: ComponentLoader<P>
  componentProps: P
  pending: ReactNode
  onFailure: (retry: () => void) => ReactNode
}

/** Reveal an imported component as soon as it resolves, without delaying the first data request. */
export function DeferredContent<P extends object>({
  load,
  componentProps,
  pending,
  onFailure,
}: DeferredContentProps<P>) {
  const [active, setActive] = useState<{
    load: ComponentLoader<P>
    resource: ModuleResource<P>
  }>(() => ({ load, resource: acquireResource(load) }))

  let current = active
  if (active.load !== load) {
    current = { load, resource: acquireResource(load) }
    setActive(current)
  }

  return (
    <LoadBoundary
      key={current.resource.id}
      fallback={() =>
        onFailure(() => setActive({ load, resource: retryResource(load, current.resource) }))
      }
    >
      <LoadedContent
        resource={current.resource}
        componentProps={componentProps}
        pending={pending}
      />
    </LoadBoundary>
  )
}

/** A failed tab stays recoverable without losing the application navigation. */
export function DeferredView<P extends object>(props: Omit<DeferredContentProps<P>, 'onFailure'>) {
  return (
    <DeferredContent
      {...props}
      onFailure={(retry) => (
        <div className="mx-auto max-w-xl space-y-3 p-6">
          <p role="alert" className="text-sm text-slate-800">
            This view could not be loaded.
          </p>
          <button
            type="button"
            onClick={retry}
            className="min-h-11 text-sm font-medium text-teal-700 hover:underline"
          >
            Retry view
          </button>
        </div>
      )}
    />
  )
}
