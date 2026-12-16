import { act, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import RouteExplorer from '@/charts/route-explorer'
import type { RouteProps } from '@/charts/route-projection'

const hillyLoop: RouteProps = {
  coordinates: Array.from({ length: 6 }, (_, i) => [103 + i * 0.004, 1 + (i % 2) * 0.003]),
  elevations: [12, 48, 95, 62, 34, 12],
}
const flatRoute: RouteProps = {
  coordinates: hillyLoop.coordinates.slice(0, 3),
  elevations: [15, 15, 15],
}

const btn = (name: string | RegExp) => screen.getByRole('button', { name })
const slider = (name: string) => screen.getByRole('slider', { name }) as HTMLInputElement
const routeDialog = () => screen.queryByRole('dialog', { name: 'Route explorer' })
const scrollState = (el: HTMLElement) => [el.style.overflow, el.scrollTop, el.scrollLeft]
const duplicateIds = (root: ParentNode) => {
  const ids = Array.from(root.querySelectorAll('[id]'), (el) => el.id).filter(Boolean)
  return ids.filter((id, i) => ids.indexOf(id) !== i)
}
const send = (target: EventTarget, event: Event) => {
  act(() => void target.dispatchEvent(event))
  return event
}
const keyDown = (target: EventTarget, init: KeyboardEventInit) =>
  send(target, new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }))
const cancelOn = (target: EventTarget) =>
  send(target, new Event('cancel', { bubbles: false, cancelable: true }))

function inWorkoutDialog(route: RouteProps, onClose = vi.fn(), onKey = vi.fn(), siblings = false) {
  return (
    <div onKeyDown={(e) => onKey('outer', e.key)}>
      <dialog
        open
        tabIndex={-1}
        aria-label="Workout details"
        onKeyDown={(e) => {
          onKey('dialog', e.key)
          if (e.key === 'Escape') e.stopPropagation()
        }}
        onCancel={(e) => {
          e.preventDefault()
          onClose()
        }}
      >
        {siblings && <button type="button">Before</button>}
        <RouteExplorer {...route} />
        {siblings && <button type="button">After</button>}
      </dialog>
    </div>
  )
}

afterEach(() => {
  document.documentElement.style.cssText = ''
  Object.assign(document.documentElement, { scrollTop: 0, scrollLeft: 0 })
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('promotes the same explorer DOM nodes to a modal dialog without duplicate IDs', () => {
  const { container } = render(<RouteExplorer {...hillyLoop} />)
  const nodes = () => [
    container.querySelector('section[aria-label="Route explorer"]'),
    screen.getByRole('img'),
    screen.getByTestId('elevation-profile-svg'),
    slider('Route point'),
    slider('Rotate route'),
    btn('Play route tour').querySelector('circle'),
    btn(/^(Expand|Collapse) route$/),
  ]

  const initial = nodes()
  const expectSameNodes = () => nodes().forEach((node, i) => expect(node).toBe(initial[i]))
  expect(routeDialog()).toBeNull()
  expect(btn('Overhead').parentElement).not.toContainElement(btn('Expand route'))
  expect(duplicateIds(container)).toEqual([])

  fireEvent.click(btn('Expand route'))
  expect(routeDialog()).toBe(initial[0])
  expect(routeDialog()).toHaveAttribute('aria-modal', 'true')
  expectSameNodes()
  expect(duplicateIds(container)).toEqual([])

  fireEvent.click(btn('Collapse route'))
  expect(routeDialog()).toBeNull()
  expectSameNodes()
  expect(duplicateIds(container)).toEqual([])
})

it('measures the profile and map scale before the first tap after expanding or collapsing', () => {
  // WebKit can report the first tap before delivering the resize notification.
  vi.stubGlobal('ResizeObserver', undefined)
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement,
  ) {
    const expanded = this.closest('[data-expanded="true"]') !== null
    return new DOMRect(0, 0, expanded ? 374 : 342, 132)
  })
  vi.spyOn(SVGElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: SVGElement,
  ) {
    return this.closest('[data-expanded="true"]')
      ? new DOMRect(0, 0, 390, 425)
      : new DOMRect(0, 0, 358, 155)
  })
  render(<RouteExplorer {...hillyLoop} />)
  const profile = screen.getByTestId('elevation-profile-svg')
  const scale = () => screen.getByTestId('route-scale-bar').querySelector('path')?.getAttribute('d')
  const initialScale = scale()
  expect(profile).toHaveAttribute('viewBox', '0 0 342 132')
  fireEvent.click(btn('Expand route'))
  expect(profile).toHaveAttribute('viewBox', '0 0 374 132')
  expect(scale()).not.toEqual(initialScale)
  fireEvent.click(btn('Collapse route'))
  expect(profile).toHaveAttribute('viewBox', '0 0 342 132')
  expect(scale()).toEqual(initialScale)
})

it('contains focus, scrolls wrapped Tab targets, and returns focus to toggle after touch taps', async () => {
  const user = userEvent.setup()
  const focusSpy = vi.spyOn(HTMLElement.prototype, 'focus')
  render(inWorkoutDialog(hillyLoop, undefined, undefined, true))
  const parentDialog = screen.getByRole('dialog', { name: 'Workout details' })
  const expandBtn = btn('Expand route')

  // WebKit touch: parent dialog keeps focus when Expand route is tapped without focusing it.
  parentDialog.focus()
  fireEvent.click(expandBtn)
  expect(btn('Collapse route')).toHaveFocus()
  expect(focusSpy).toHaveBeenLastCalledWith({ preventScroll: true })

  // Tab and Shift+Tab wraps must not suppress scrolling offscreen controls into view.
  slider('Rotate route').focus()
  await user.tab()
  expect(btn('Overhead')).toHaveFocus()
  expect(focusSpy).toHaveBeenLastCalledWith()

  await user.tab({ shift: true })
  expect(slider('Rotate route')).toHaveFocus()
  expect(focusSpy).toHaveBeenLastCalledWith()

  fireEvent.click(btn('Overhead'))
  slider('Route point').focus()
  await user.tab()
  expect(btn('Overhead')).toHaveFocus()
  act(() => btn('After').focus())
  expect(routeDialog()!.contains(document.activeElement)).toBe(true)

  // Both Escape and Collapse return focus to toggle with preventScroll, never parent dialog.
  await user.keyboard('{Escape}')
  expect(expandBtn).toHaveFocus()
  expect(focusSpy).toHaveBeenLastCalledWith({ preventScroll: true })

  parentDialog.focus()
  fireEvent.click(expandBtn)
  fireEvent.click(btn('Collapse route'))
  expect(expandBtn).toHaveFocus()
  expect(focusSpy).toHaveBeenLastCalledWith({ preventScroll: true })
})

it('consumes first Escape and parent cancel while expanded without blocking native zoom', () => {
  const onClose = vi.fn()
  const onKey = vi.fn()
  render(inWorkoutDialog(hillyLoop, onClose, onKey))
  const parentDialog = screen.getByRole('dialog', { name: 'Workout details' })

  fireEvent.click(btn('Expand route'))
  expect(keyDown(document.activeElement!, { key: '+', ctrlKey: true }).defaultPrevented).toBe(false)
  expect(onKey).toHaveBeenCalledWith('outer', '+')

  slider('Route point').focus()
  expect(keyDown(slider('Route point'), { key: 'Escape' }).defaultPrevented).toBe(true)
  expect(onKey).not.toHaveBeenCalledWith(expect.anything(), 'Escape')
  expect(onClose).not.toHaveBeenCalled()
  cancelOn(parentDialog)
  expect(onClose).toHaveBeenCalledTimes(1)

  onClose.mockClear()
  fireEvent.click(btn('Expand route'))
  expect(cancelOn(parentDialog).defaultPrevented).toBe(true)
  expect(onClose).not.toHaveBeenCalled()
  cancelOn(parentDialog)
  expect(onClose).toHaveBeenCalledTimes(1)
})

it('restores styles, scroll offsets, and inline height across collapse, route loss, and unmount', () => {
  const onClose = vi.fn()
  const docEl = document.documentElement
  Object.assign(docEl.style, { overflow: 'auto', colorScheme: 'dark' })
  Object.assign(docEl, { scrollTop: 320, scrollLeft: 12 })

  const { container, rerender, unmount } = render(inWorkoutDialog(hillyLoop, onClose))
  const parentDialog = screen.getByRole('dialog', { name: 'Workout details' })
  Object.assign(parentDialog, { scrollTop: 185, scrollLeft: 4 })
  const section = container.querySelector('section[aria-label="Route explorer"]') as HTMLElement
  vi.spyOn(section, 'getBoundingClientRect').mockReturnValue({ height: 460 } as DOMRect)
  const expectRestored = () => {
    expect(docEl.style.colorScheme).toBe('dark')
    expect(scrollState(docEl)).toEqual(['auto', 320, 12])
    expect(scrollState(parentDialog)).toEqual(['', 185, 4])
  }

  fireEvent.click(btn('Expand route'))
  expect(section.parentElement!.style.minHeight).toBe('460px')
  expect([docEl.style.overflow, parentDialog.style.overflow]).toEqual(['hidden', 'hidden'])

  section.scrollTop = 90
  Object.assign(docEl, { scrollTop: 0, scrollLeft: 0 })
  Object.assign(parentDialog, { scrollTop: 0, scrollLeft: 0 })
  fireEvent.click(btn('Collapse route'))
  expect([section.parentElement!.style.minHeight, section.scrollTop]).toEqual(['', 0])
  expectRestored()

  // Route disappearance cleans up; a later valid route starts inline (opt-in).
  fireEvent.click(btn('Expand route'))
  parentDialog.scrollTop = 10
  rerender(inWorkoutDialog({ coordinates: [], elevations: null }, onClose))
  expect(screen.getByText('No route available')).toBeVisible()
  expectRestored()
  cancelOn(parentDialog)
  expect(onClose).toHaveBeenCalledTimes(1)

  rerender(inWorkoutDialog(hillyLoop, onClose))
  expect(routeDialog()).toBeNull()

  fireEvent.click(btn('Expand route'))
  docEl.scrollTop = 0
  unmount()
  expect(scrollState(docEl)).toEqual(['auto', 320, 12])
})

it('preserves tour continuity, view state, and reduced-motion inspection', () => {
  let now = 1000
  let id = 1
  const q = new Map<number, FrameRequestCallback>()
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    q.set(id, cb)
    return id++
  })
  vi.stubGlobal('cancelAnimationFrame', (n: number) => void q.delete(n))
  vi.spyOn(performance, 'now').mockImplementation(() => now)
  const step = (n: number) => {
    for (let i = 0; i < n; i += 1) {
      now += 100
      act(() => {
        for (const [k, cb] of Array.from(q)) {
          q.delete(k)
          cb(now)
        }
      })
    }
  }

  const { unmount } = render(<RouteExplorer {...hillyLoop} />)
  fireEvent.change(slider('Rotate route'), { target: { value: '60' } })
  fireEvent.click(btn('Play route tour'))
  step(45)
  const before = slider('Route point').valueAsNumber
  expect(before).toBeGreaterThanOrEqual(1)

  fireEvent.click(btn('Expand route'))
  expect(btn('Pause route tour')).toBeInTheDocument()
  expect(slider('Rotate route')).toHaveValue('60')
  expect(screen.getByText('Tour by distance. Timing is illustrative.')).toBeVisible()
  step(45)
  const during = slider('Route point').valueAsNumber
  expect(during).toBeGreaterThanOrEqual(before)

  fireEvent.click(btn('Overhead'))
  keyDown(document, { key: 'Escape' })
  expect(btn('Pause route tour')).toBeInTheDocument()
  expect(screen.getByRole('img')).toHaveAccessibleName(/north up/i)
  expect(slider('Route point').valueAsNumber).toBe(during)
  fireEvent.click(btn('3D elevation'))
  expect(slider('Rotate route')).toHaveValue('60')
  unmount()

  vi.stubGlobal('matchMedia', (media: string) => ({
    matches: media.includes('reduce'),
    media,
    addEventListener: () => {},
    removeEventListener: () => {},
  }))
  render(<RouteExplorer {...hillyLoop} />)
  fireEvent.keyDown(slider('Route point'), { key: 'ArrowRight' })
  fireEvent.click(btn('Expand route'))
  fireEvent.click(btn('Collapse route'))
  expect(slider('Route point')).toHaveValue('1')
})

it('supports flat/elevationless routes and omits expand on degenerate or empty routes', () => {
  const { rerender } = render(<RouteExplorer {...flatRoute} />)
  fireEvent.click(btn('Expand route'))
  expect(screen.getByTestId('elevation-profile-svg')).toBeInTheDocument()
  fireEvent.click(btn('Collapse route'))

  rerender(<RouteExplorer coordinates={flatRoute.coordinates} elevations={null} />)
  fireEvent.click(btn('Expand route'))
  expect(routeDialog()).toBeInTheDocument()
  expect(screen.queryByTestId('elevation-profile-svg')).toBeNull()

  const pt: [number, number] = [103, 1]
  for (const route of [
    { coordinates: [pt], elevations: [12] },
    { coordinates: [pt, pt], elevations: [10, 15] },
    { coordinates: [], elevations: null },
  ] satisfies RouteProps[]) {
    rerender(<RouteExplorer {...route} />)
    expect(routeDialog()).toBeNull()
    expect(screen.queryByRole('button', { name: /^(Expand|Collapse) route$/ })).toBeNull()
    expect(document.documentElement.style.overflow).toBe('')
  }
  expect(screen.getByText('No route available')).toBeVisible()
})

it('pairs compact 2D/3D labels with full mode names and keeps one persistent exit', () => {
  const { container } = render(<RouteExplorer {...hillyLoop} />)
  const overhead = btn('Overhead')
  const tilted = btn('3D elevation')

  expect(overhead).toHaveAttribute('aria-label', 'Overhead')
  expect(overhead).toHaveAttribute('title', 'Overhead')
  expect(overhead.querySelector('.route-explorer-mode-full')).toHaveTextContent('Overhead')
  expect(overhead.querySelector('.route-explorer-mode-compact')).toHaveTextContent('2D')
  expect(overhead.querySelector('.route-explorer-mode-compact')).toHaveAttribute(
    'aria-hidden',
    'true',
  )

  expect(tilted).toHaveAttribute('aria-label', '3D elevation')
  expect(tilted).toHaveAttribute('title', '3D elevation')
  expect(tilted.querySelector('.route-explorer-mode-full')).toHaveTextContent('3D elevation')
  expect(tilted.querySelector('.route-explorer-mode-compact')).toHaveTextContent('3D')
  expect(tilted.querySelector('.route-explorer-mode-compact')).toHaveAttribute(
    'aria-hidden',
    'true',
  )

  fireEvent.click(btn('Expand route'))
  const collapseButtons = screen.getAllByRole('button', { name: 'Collapse route' })
  expect(collapseButtons).toHaveLength(1)
  expect(container.querySelector('.route-explorer-header')).toContainElement(collapseButtons[0]!)
  expect(collapseButtons[0]).toHaveClass('route-explorer-toggle-btn')

  fireEvent.click(overhead)
  expect(overhead).toHaveAttribute('aria-pressed', 'true')
  expect(tilted).toHaveAttribute('aria-pressed', 'false')

  fireEvent.click(tilted)
  expect(tilted).toHaveAttribute('aria-pressed', 'true')
  expect(overhead).toHaveAttribute('aria-pressed', 'false')

  fireEvent.click(collapseButtons[0]!)
  expect(routeDialog()).toBeNull()
})

it('syncs --re-header-h from measured expanded header height and cleans it up on collapse', () => {
  const originalRO = globalThis.ResizeObserver
  const observers = new Map<Element, (entry: Partial<ResizeObserverEntry>) => void>()
  globalThis.ResizeObserver = class MockResizeObserver {
    private readonly callback: ResizeObserverCallback
    constructor(callback: ResizeObserverCallback) {
      this.callback = callback
    }
    observe(target: Element) {
      observers.set(target, (entry) =>
        this.callback([{ target, ...entry } as ResizeObserverEntry], this),
      )
    }
    unobserve(target: Element) {
      observers.delete(target)
    }
    disconnect() {}
  }

  try {
    const { container } = render(<RouteExplorer {...hillyLoop} />)
    const section = container.querySelector('section[aria-label="Route explorer"]') as HTMLElement
    const header = container.querySelector('.route-explorer-header') as HTMLElement
    const rectSpy = vi
      .spyOn(header, 'getBoundingClientRect')
      .mockReturnValue(new DOMRect(0, 0, 568, 53))

    expect(section.style.getPropertyValue('--re-header-h')).toBe('')

    fireEvent.click(btn('Expand route'))
    expect(section.style.getPropertyValue('--re-header-h')).toBe('53px')

    // Wrapped legend or safe-area inset updates borderBoxSize without hardcoded header heights.
    rectSpy.mockReturnValue(new DOMRect(0, 0, 568, 67))
    act(() => {
      observers.get(header)!({
        contentRect: new DOMRect(0, 0, 548, 62),
        borderBoxSize: [{ blockSize: 66.4, inlineSize: 568 }],
      })
    })
    expect(section.style.getPropertyValue('--re-header-h')).toBe('67px')

    fireEvent.click(btn('Collapse route'))
    expect(section.style.getPropertyValue('--re-header-h')).toBe('')
  } finally {
    globalThis.ResizeObserver = originalRO
  }
})
