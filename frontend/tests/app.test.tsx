import { localProvider } from './fixtures'
import { describe, it, expect, vi } from 'vitest'
import { act, createEvent, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import { App } from '../src/app'
import type { Settings } from '../src/api/settings'

const SETTINGS: Settings = {
  dataset: {
    id: 'ds_1',
    content_hash_prefix: 'abc',
    source_size_bytes: 4096,
    parser_version: 'v2',
    schema_version: '1',
    worker_count: 8,
    coverage_start: '2026-01-01',
    coverage_end: '2026-08-31',
    counts: { records: 1234 },
    warnings: [],
    imported_at: '2026-08-05T10:00:00+00:00',
    activated_at: '2026-08-05T10:00:00+00:00',
    status: 'active',
  },
  provider: localProvider,
  storage: {
    app_state_bytes: 8192,
    health_db_bytes: 4096,
    cache: { entries: 0, bytes: 0 },
    conversations: 0,
    saved_views: 0,
    diagnostics_events: 0,
  },
  quality: {
    active: true,
    parser_version: 'v2',
    schema_version: '1',
    coverage_start: '2026-01-01',
    coverage_end: '2026-08-31',
    warnings: [],
    metric_states: {},
    vocabulary: [],
  },
}

const server = setupServer(
  http.get('/api/imports', () => HttpResponse.json([])),
  http.get('/health', () => HttpResponse.json({ status: 'ok' })),
  http.get('/api/conversations', () => HttpResponse.json([])),
  http.get('/api/settings', () => HttpResponse.json(SETTINGS)),
)
beforeAll(() => server.listen())
afterEach(() => {
  server.resetHandlers()
  window.history.replaceState({}, '', window.location.pathname)
})
afterAll(() => server.close())

describe('App', () => {
  it('renders the heading and keeps decorative shell graphics hidden from assistive tech', async () => {
    render(<App />)
    const heading = screen.getByRole('heading', { name: 'Talk to It' })
    expect(heading).toBeInTheDocument()
    expect(screen.getByText('Apple Health explorer')).toBeInTheDocument()
    const header = heading.closest('header')
    expect(header).toBeInstanceOf(HTMLElement)
    if (!header) throw new Error('Expected app shell header')

    const brandMark = header.querySelector('img')
    expect(brandMark).toBeInstanceOf(HTMLImageElement)
    expect(brandMark).toHaveAttribute('alt', '')
    expect(brandMark).toHaveAttribute('aria-hidden', 'true')
    expect(brandMark).toHaveAttribute('draggable', 'false')
    expect(brandMark?.getAttribute('src')).toMatch(/^data:image\/svg\+xml/)
    expect(within(header).queryByRole('img')).not.toBeInTheDocument()

    const nav = within(header).getByRole('navigation', { name: 'Main' })
    const navIcons = nav.querySelectorAll('svg')
    expect(navIcons).toHaveLength(within(nav).getAllByRole('button').length)
    for (const icon of navIcons) {
      expect(icon).toHaveAttribute('aria-hidden', 'true')
    }
    await screen.findByText('Local only')
  })

  it('identifies the active page and avoids duplicate history entries', async () => {
    render(<App />)
    expect(screen.getByRole('link', { name: 'Skip to content' })).toHaveAttribute(
      'href',
      '#content',
    )
    expect(screen.getByRole('main')).toHaveAttribute('id', 'content')
    const chat = screen.getByRole('button', { name: 'Chat', current: 'page' })
    fireEvent.click(chat)
    expect(window.location.search).toBe('')
    expect(await screen.findByText('Imported data · 1 Jan 2026 to 31 Aug 2026')).toBeVisible()
    expect(screen.getByText('Local only')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
    expect(chat).not.toHaveAttribute('aria-current')
    expect(screen.getByRole('button', { name: 'Settings', current: 'page' })).toBeVisible()
    await screen.findByText('Settings & data controls')
  })

  it('keeps the URL tab in sync when switching views', async () => {
    render(<App />)
    expect(screen.getByLabelText('Search local conversations')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
    expect(window.location.search).toBe('?tab=settings')
    await screen.findByText('Settings & data controls')
  })

  it('shows a fallback while loading a code-split tab', async () => {
    server.use(
      http.get('/api/saved-views', () => HttpResponse.json([])),
      http.get('/api/dashboard/summary', () => HttpResponse.json({ days: [] })),
      http.get('/api/dashboard/workouts', () =>
        HttpResponse.json({ workouts: [], next_cursor: null }),
      ),
      http.get('/api/dashboard/volume', () =>
        HttpResponse.json({
          granularity: 'week',
          totals: { sessions: 0, duration_minutes: 0, distance_meters: 0, energy_kj: 0 },
          series: [],
          by_activity: [],
        }),
      ),
      http.get('/api/dashboard/steps', () =>
        HttpResponse.json({
          metric_label: 'Steps',
          metric_unit: 'count',
          granularity: 'day',
          series: [],
        }),
      ),
      http.get('/api/dashboard/heart', () =>
        HttpResponse.json({
          metric_label: 'Heart rate',
          metric_unit: 'bpm',
          granularity: 'week',
          series: [],
        }),
      ),
      http.get('/api/dashboard/sleep', () =>
        HttpResponse.json({
          metric_label: 'Sleep',
          metric_unit: 'hours',
          granularity: 'day',
          series: [],
        }),
      ),
      http.get('/api/dashboard/sleep/stages', () =>
        HttpResponse.json({
          total_asleep_hours: 0,
          stages_hours: {},
          stage_data_available: false,
          message: 'No stage data.',
        }),
      ),
      http.get('/api/dashboard/capabilities', () => HttpResponse.json({ capabilities: [] })),
      http.get('/api/status', () =>
        HttpResponse.json({ readiness: 'no_active_import', dataset: null }),
      ),
    )
    render(<App />)

    fireEvent.click(screen.getByRole('button', { name: 'Dashboard' }))
    expect(await screen.findByTestId('tab-loading')).toBeInTheDocument()
    await screen.findByRole('heading', {
      name: 'Activity Rings (No imported period)',
    })
    expect(screen.queryByText('Latest available day')).not.toBeInTheDocument()
  })

  it('treats the dashboard scope URL as Dashboard and drops stale detail links on tab change', async () => {
    window.history.replaceState(
      {},
      '',
      '?tab=overview&start=2026-06-01&end=2026-06-07&workout=1&workout_fp=0123456789abcdef&workout_ds=ds_alpha',
    )
    server.use(http.get('/api/dashboard/workouts/1', () => HttpResponse.json({}, { status: 404 })))
    render(<App />)
    expect(screen.getByRole('button', { name: 'Dashboard', current: 'page' })).toBeVisible()
    await screen.findByRole('button', { name: /Back to list/ })
    fireEvent.click(screen.getByRole('button', { name: 'Chat' }))
    expect(window.location.search).toBe('?tab=chat&start=2026-06-01&end=2026-06-07')
    expect(screen.getByRole('button', { name: 'Chat', current: 'page' })).toBeVisible()
  })

  it('restores the active tab from the URL on popstate (back/forward)', async () => {
    render(<App />)
    expect(screen.getByLabelText('Search local conversations')).toBeInTheDocument()

    // Browser forward to the settings entry.
    act(() => {
      window.history.pushState({}, '', '?tab=settings')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    await screen.findByText('Settings & data controls')

    // Back to chat (initial entry, no query string).
    act(() => {
      window.history.pushState({}, '', '?tab=chat')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    expect(screen.getByLabelText('Search local conversations')).toBeInTheDocument()

    // Unknown tab resolves to the chat fallback, matching initialTab().
    act(() => {
      window.history.pushState({}, '', '?tab=unknown')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    expect(screen.getByLabelText('Search local conversations')).toBeInTheDocument()
  })

  it('moves focus to main on skip-link activation without fragment navigation', async () => {
    const user = userEvent.setup()
    render(<App />)

    const skipLink = screen.getByRole('link', { name: 'Skip to content' })
    const main = screen.getByRole('main')
    const historyLength = window.history.length

    await user.tab()
    expect(skipLink).toHaveFocus()

    await user.keyboard('{Enter}')
    expect(main).toHaveFocus()
    expect(window.location.hash).toBe('')
    expect(window.history.length).toBe(historyLength)
  })

  it('preserves native skip-link behavior on modifier clicks', () => {
    render(<App />)

    const skipLink = screen.getByRole('link', { name: 'Skip to content' })
    const main = screen.getByRole('main')
    const clickEvent = createEvent.click(skipLink, { metaKey: true })

    fireEvent(skipLink, clickEvent)
    expect(clickEvent.defaultPrevented).toBe(false)
    expect(main).not.toHaveFocus()
  })

  it('tracks active route state and icon emphasis across navigation buttons', async () => {
    render(<App />)
    const nav = screen.getByRole('navigation', { name: 'Main' })
    const buttons = within(nav).getAllByRole('button')
    expect(buttons.map((button) => button.textContent)).toEqual([
      'Chat',
      'Dashboard',
      'Diagnostics',
      'Settings',
    ])
    for (const button of buttons) {
      expect(button).toHaveAttribute('type', 'button')
    }

    const chatButton = within(nav).getByRole('button', { name: 'Chat' })
    const settingsButton = within(nav).getByRole('button', { name: 'Settings' })
    expect(chatButton).toHaveAttribute('aria-current', 'page')
    expect(chatButton).toHaveAttribute('data-active', 'true')
    expect(chatButton.querySelector('svg')).toHaveAttribute('stroke-width', '2')
    expect(settingsButton).not.toHaveAttribute('data-active')
    expect(settingsButton.querySelector('svg')).toHaveAttribute('stroke-width', '1.65')

    fireEvent.click(settingsButton)
    expect(settingsButton).toHaveAttribute('aria-current', 'page')
    expect(settingsButton).toHaveAttribute('data-active', 'true')
    expect(settingsButton.querySelector('svg')).toHaveAttribute('stroke-width', '2')
    expect(chatButton).not.toHaveAttribute('aria-current')
    expect(chatButton).not.toHaveAttribute('data-active')
    expect(chatButton.querySelector('svg')).toHaveAttribute('stroke-width', '1.65')
    await screen.findByText('Settings & data controls')
  })

  it('reserves fixed mobile tab bar footprint and clears it outside fixed mode', async () => {
    let navPosition: 'fixed' | 'static' = 'fixed'
    const originalGetComputedStyle = window.getComputedStyle.bind(window)
    const styleSpy = vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => {
      const style = originalGetComputedStyle(el, pseudo)
      if (el instanceof HTMLElement && el.classList.contains('tti-app-nav')) {
        return new Proxy(style, {
          get(target, prop, receiver) {
            if (prop === 'position') return navPosition
            const value: unknown = Reflect.get(target, prop, receiver)
            return typeof value === 'function' ? value.bind(target) : value
          },
        })
      }
      return style
    })

    try {
      const view = render(<App />)
      const nav = screen.getByRole('navigation', { name: 'Main' })
      vi.spyOn(nav, 'getBoundingClientRect').mockReturnValue({
        x: 0,
        y: 782,
        top: 782,
        left: 0,
        right: 390,
        bottom: 844,
        width: 390,
        height: 61.2,
        toJSON: () => ({}),
      })

      act(() => {
        window.dispatchEvent(new Event('resize'))
      })
      expect(document.documentElement.style.getPropertyValue('--tti-tabbar-footprint')).toBe('62px')

      navPosition = 'static'
      act(() => {
        window.dispatchEvent(new Event('resize'))
      })
      expect(document.documentElement.style.getPropertyValue('--tti-tabbar-footprint')).toBe('')

      navPosition = 'fixed'
      act(() => {
        window.dispatchEvent(new Event('resize'))
      })
      expect(document.documentElement.style.getPropertyValue('--tti-tabbar-footprint')).toBe('62px')

      await screen.findByText('Local only')
      view.unmount()
      expect(document.documentElement.style.getPropertyValue('--tti-tabbar-footprint')).toBe('')
    } finally {
      styleSpy.mockRestore()
    }
  })

  it('switches mobile nav to in-flow fallback at enlarged text or short viewports and clears footprint', async () => {
    const originalWidth = Object.getOwnPropertyDescriptor(window, 'innerWidth')
    const originalHeight = Object.getOwnPropertyDescriptor(window, 'innerHeight')
    const originalGetComputedStyle = window.getComputedStyle.bind(window)
    const setViewport = (width: number, height: number, fontSize: string) => {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: width })
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: height })
      document.documentElement.style.fontSize = fontSize
      act(() => {
        window.dispatchEvent(new Event('resize'))
      })
    }

    const styleSpy = vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => {
      const style = originalGetComputedStyle(el, pseudo)
      if (el instanceof HTMLElement && el.classList.contains('tti-app-nav')) {
        return new Proxy(style, {
          get(target, prop, receiver) {
            if (prop === 'position') {
              return document.documentElement.dataset['ttiNavFlow'] || window.innerWidth >= 640
                ? 'static'
                : 'fixed'
            }
            const value: unknown = Reflect.get(target, prop, receiver)
            return typeof value === 'function' ? value.bind(target) : value
          },
        })
      }
      return style
    })

    try {
      const view = render(<App />)
      const nav = screen.getByRole('navigation', { name: 'Main' })
      vi.spyOn(nav, 'getBoundingClientRect').mockReturnValue({
        x: 0,
        y: 783,
        top: 783,
        left: 0,
        right: 390,
        bottom: 844,
        width: 390,
        height: 61,
        toJSON: () => ({}),
      })

      setViewport(390, 844, '16px')
      expect(document.documentElement.dataset['ttiNavFlow']).toBeUndefined()
      expect(document.documentElement.style.getPropertyValue('--tti-tabbar-footprint')).toBe('61px')

      setViewport(390, 844, '24px')
      expect(document.documentElement.dataset['ttiNavFlow']).toBe('disclosure')
      expect(document.documentElement.style.getPropertyValue('--tti-tabbar-footprint')).toBe('')
      expect(within(nav).getByRole('button', { name: 'Menu', expanded: false })).toBeInTheDocument()
      expect(
        within(nav)
          .getAllByRole('button')
          .map((button) => button.textContent),
      ).toEqual(['Menu'])

      setViewport(320, 568, '32px')
      expect(document.documentElement.dataset['ttiNavFlow']).toBe('disclosure')
      expect(document.documentElement.style.getPropertyValue('--tti-tabbar-footprint')).toBe('')
      expect(within(nav).getByRole('button', { name: 'Menu', expanded: false })).toBeInTheDocument()

      setViewport(568, 320, '16px')
      expect(document.documentElement.dataset['ttiNavFlow']).toBe('row')
      expect(document.documentElement.style.getPropertyValue('--tti-tabbar-footprint')).toBe('')
      expect(within(nav).queryByRole('button', { name: 'Menu' })).not.toBeInTheDocument()
      expect(
        within(nav)
          .getAllByRole('button')
          .map((button) => button.textContent),
      ).toEqual(['Chat', 'Dashboard', 'Diagnostics', 'Settings'])

      setViewport(1024, 768, '16px')
      expect(document.documentElement.dataset['ttiNavFlow']).toBeUndefined()
      expect(document.documentElement.style.getPropertyValue('--tti-tabbar-footprint')).toBe('')

      expect(
        within(nav)
          .getAllByRole('button')
          .map((button) => button.textContent),
      ).toEqual(['Chat', 'Dashboard', 'Diagnostics', 'Settings'])

      await screen.findByText('Local only')
      view.unmount()
      expect(document.documentElement.dataset['ttiNavFlow']).toBeUndefined()
      expect(document.documentElement.style.getPropertyValue('--tti-tabbar-footprint')).toBe('')
    } finally {
      styleSpy.mockRestore()
      document.documentElement.style.fontSize = ''
      delete document.documentElement.dataset['ttiNavFlow']
      document.documentElement.style.removeProperty('--tti-tabbar-footprint')
      if (originalWidth) Object.defineProperty(window, 'innerWidth', originalWidth)
      if (originalHeight) Object.defineProperty(window, 'innerHeight', originalHeight)
    }
  })

  it('observes nav and rem probe, handles font-only up/down with post-commit footprint and focus handback, and cleans up on unmount', async () => {
    const originalWidth = Object.getOwnPropertyDescriptor(window, 'innerWidth')
    const originalHeight = Object.getOwnPropertyDescriptor(window, 'innerHeight')
    const originalResizeObserver = globalThis.ResizeObserver
    const originalRaf = window.requestAnimationFrame
    const originalCancelRaf = window.cancelAnimationFrame
    const originalGetComputedStyle = window.getComputedStyle.bind(window)

    const observedTargets: Element[] = []
    let resizeCallback: ResizeObserverCallback | null = null
    let disconnected = false

    class MockResizeObserver implements ResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        resizeCallback = callback
      }
      observe(target: Element) {
        observedTargets.push(target)
      }
      unobserve() {}
      disconnect() {
        disconnected = true
      }
    }

    let nextFrameId = 1
    const queuedFrames = new Map<number, FrameRequestCallback>()
    const capturedCallbacks: FrameRequestCallback[] = []
    const cancelledFrames: number[] = []
    const flushFrame = (time: number) => {
      const frame = Array.from(queuedFrames.values())[0]
      queuedFrames.clear()
      act(() => {
        frame?.(time)
      })
    }

    vi.stubGlobal('ResizeObserver', MockResizeObserver)
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      const id = nextFrameId++
      queuedFrames.set(id, cb)
      capturedCallbacks.push(cb)
      return id
    })
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      cancelledFrames.push(id)
      queuedFrames.delete(id)
    })

    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 320 })
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 })
    document.documentElement.style.fontSize = '16px'

    const styleSpy = vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => {
      const style = originalGetComputedStyle(el, pseudo)
      if (el instanceof HTMLElement && el.classList.contains('tti-app-nav')) {
        return new Proxy(style, {
          get(target, prop, receiver) {
            if (prop === 'position') {
              return document.documentElement.dataset['ttiNavFlow'] || window.innerWidth >= 640
                ? 'static'
                : 'fixed'
            }
            const value: unknown = Reflect.get(target, prop, receiver)
            return typeof value === 'function' ? value.bind(target) : value
          },
        })
      }
      return style
    })
    const setPropertySpy = vi.spyOn(document.documentElement.style, 'setProperty')
    const removePropertySpy = vi.spyOn(document.documentElement.style, 'removeProperty')

    try {
      const view = render(<App />)
      const nav = screen.getByRole('navigation', { name: 'Main' })
      const remProbe = document.querySelector('.tti-app-rem-probe')
      expect(remProbe).toBeInstanceOf(HTMLElement)
      expect(remProbe).toHaveAttribute('aria-hidden', 'true')
      expect(observedTargets).toEqual([nav, remProbe])
      expect(observedTargets).not.toContain(document.documentElement)

      // Closed disclosure toggle stays 44px; only the committed 4-tab bar measures 61px.
      vi.spyOn(nav, 'getBoundingClientRect').mockImplementation(() => {
        const list = document.getElementById('tti-app-nav-list')
        const hasMenu = Boolean(nav.querySelector('.tti-app-nav-toggle'))
        const height = hasMenu || list?.hasAttribute('hidden') ? 44 : 61
        return {
          x: 0,
          y: 844 - height,
          top: 844 - height,
          left: 0,
          right: 320,
          bottom: 844,
          width: 320,
          height,
          toJSON: () => ({}),
        }
      })

      const notifyObserver = (target: Element) => {
        act(() => {
          resizeCallback?.([{ target } as ResizeObserverEntry], {} as ResizeObserver)
        })
      }

      notifyObserver(nav)
      flushFrame(8)
      expect(document.documentElement.dataset['ttiNavFlow']).toBeUndefined()
      expect(document.documentElement.style.getPropertyValue('--tti-tabbar-footprint')).toBe('61px')

      // Multiple observer callbacks coalesce into one frame and skip unchanged writes.
      setPropertySpy.mockClear()
      removePropertySpy.mockClear()
      notifyObserver(nav)
      if (remProbe) {
        notifyObserver(remProbe)
      }
      expect(queuedFrames.size).toBe(1)
      flushFrame(16)
      expect(setPropertySpy).not.toHaveBeenCalled()
      expect(removePropertySpy).not.toHaveBeenCalled()

      // Font-only scale up (16px -> 32px) at fixed 320x844 without window resize enters
      // disclosure, clears footprint, and hands focus from a tab button to Menu.
      const diagnosticsButton = within(nav).getByRole('button', { name: 'Diagnostics' })
      diagnosticsButton.focus()
      expect(diagnosticsButton).toHaveFocus()

      document.documentElement.style.fontSize = '32px'
      if (!remProbe) throw new Error('Expected rem probe element')
      notifyObserver(remProbe)
      expect(document.documentElement.dataset['ttiNavFlow']).toBeUndefined()
      flushFrame(32)
      expect(document.documentElement.dataset['ttiNavFlow']).toBe('disclosure')
      expect(document.documentElement.style.getPropertyValue('--tti-tabbar-footprint')).toBe('')
      const menuButton = within(nav).getByRole('button', { name: 'Menu', expanded: false })
      expect(menuButton).toHaveFocus()
      expect(document.getElementById('tti-app-nav-list')).toHaveAttribute('hidden')

      // Font-only scale down (32px -> 16px) at fixed 320x844 without window resize fires only
      // the rem probe (closed toggle remains 44px), reveals all 4 tabs, hands focus to the active
      // tab, and measures the post-commit 61px tab bar without writing stale 44px padding.
      setPropertySpy.mockClear()
      document.documentElement.style.fontSize = '16px'
      notifyObserver(remProbe)
      flushFrame(48)
      expect(document.documentElement.dataset['ttiNavFlow']).toBeUndefined()
      expect(within(nav).queryByRole('button', { name: 'Menu' })).not.toBeInTheDocument()
      expect(document.getElementById('tti-app-nav-list')).not.toHaveAttribute('hidden')
      expect(
        within(nav)
          .getAllByRole('button')
          .map((button) => button.textContent),
      ).toEqual(['Chat', 'Dashboard', 'Diagnostics', 'Settings'])
      expect(within(nav).getByRole('button', { name: 'Chat', current: 'page' })).toHaveFocus()
      expect(document.documentElement.style.getPropertyValue('--tti-tabbar-footprint')).toBe('61px')
      expect(setPropertySpy).not.toHaveBeenCalledWith('--tti-tabbar-footprint', '44px')

      // Unmounting disconnects the observer, cancels pending frames, and ignores stale callbacks.
      document.documentElement.style.fontSize = '32px'
      notifyObserver(remProbe)
      const staleId = Array.from(queuedFrames.keys())[0]
      const staleCallback = capturedCallbacks.at(-1)
      expect(staleId).toBeDefined()

      await screen.findByText('Local only')
      view.unmount()
      expect(disconnected).toBe(true)
      expect(cancelledFrames).toContain(staleId)

      act(() => {
        staleCallback?.(64)
      })
      expect(document.documentElement.dataset['ttiNavFlow']).toBeUndefined()
      expect(document.documentElement.style.getPropertyValue('--tti-tabbar-footprint')).toBe('')
    } finally {
      setPropertySpy.mockRestore()
      removePropertySpy.mockRestore()
      styleSpy.mockRestore()
      vi.stubGlobal('ResizeObserver', originalResizeObserver)
      vi.stubGlobal('requestAnimationFrame', originalRaf)
      vi.stubGlobal('cancelAnimationFrame', originalCancelRaf)
      document.documentElement.style.fontSize = ''
      delete document.documentElement.dataset['ttiNavFlow']
      document.documentElement.style.removeProperty('--tti-tabbar-footprint')
      if (originalWidth) Object.defineProperty(window, 'innerWidth', originalWidth)
      if (originalHeight) Object.defineProperty(window, 'innerHeight', originalHeight)
    }
  })

  it('keeps fixed portrait nav in place during text-input keyboard shrink while keeping landscape row fallback', async () => {
    const originalWidth = Object.getOwnPropertyDescriptor(window, 'innerWidth')
    const originalHeight = Object.getOwnPropertyDescriptor(window, 'innerHeight')
    const originalGetComputedStyle = window.getComputedStyle.bind(window)
    const setViewport = (width: number, height: number, fontSize: string) => {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: width })
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: height })
      document.documentElement.style.fontSize = fontSize
      act(() => {
        window.dispatchEvent(new Event('resize'))
      })
    }

    const styleSpy = vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => {
      const style = originalGetComputedStyle(el, pseudo)
      if (el instanceof HTMLElement && el.classList.contains('tti-app-nav')) {
        return new Proxy(style, {
          get(target, prop, receiver) {
            if (prop === 'position') {
              return document.documentElement.dataset['ttiNavFlow'] || window.innerWidth >= 640
                ? 'static'
                : 'fixed'
            }
            const value: unknown = Reflect.get(target, prop, receiver)
            return typeof value === 'function' ? value.bind(target) : value
          },
        })
      }
      return style
    })

    try {
      const view = render(<App />)
      const nav = screen.getByRole('navigation', { name: 'Main' })
      vi.spyOn(nav, 'getBoundingClientRect').mockReturnValue({
        x: 0,
        y: 783,
        top: 783,
        left: 0,
        right: 390,
        bottom: 844,
        width: 390,
        height: 61,
        toJSON: () => ({}),
      })

      setViewport(390, 844, '16px')
      expect(document.documentElement.dataset['ttiNavFlow']).toBeUndefined()
      expect(document.documentElement.style.getPropertyValue('--tti-tabbar-footprint')).toBe('61px')

      const searchInput = screen.getByLabelText('Search local conversations')
      searchInput.focus()
      expect(searchInput).toHaveFocus()

      setViewport(390, 420, '16px')
      expect(document.documentElement.dataset['ttiNavFlow']).toBeUndefined()
      expect(document.documentElement.style.getPropertyValue('--tti-tabbar-footprint')).toBe('61px')

      setViewport(390, 340, '16px')
      expect(document.documentElement.dataset['ttiNavFlow']).toBeUndefined()
      expect(document.documentElement.style.getPropertyValue('--tti-tabbar-footprint')).toBe('61px')

      setViewport(568, 320, '16px')
      expect(document.documentElement.dataset['ttiNavFlow']).toBe('row')
      expect(document.documentElement.style.getPropertyValue('--tti-tabbar-footprint')).toBe('')

      setViewport(390, 844, '16px')
      searchInput.blur()
      setViewport(390, 420, '16px')
      expect(document.documentElement.dataset['ttiNavFlow']).toBe('row')
      expect(document.documentElement.style.getPropertyValue('--tti-tabbar-footprint')).toBe('')

      await screen.findByText('Local only')
      view.unmount()
    } finally {
      styleSpy.mockRestore()
      document.documentElement.style.fontSize = ''
      delete document.documentElement.dataset['ttiNavFlow']
      document.documentElement.style.removeProperty('--tti-tabbar-footprint')
      if (originalWidth) Object.defineProperty(window, 'innerWidth', originalWidth)
      if (originalHeight) Object.defineProperty(window, 'innerHeight', originalHeight)
    }
  })

  it('scrolls to top after pushState on explicit main nav switches only', async () => {
    const originalScrollY = Object.getOwnPropertyDescriptor(window, 'scrollY')
    const originalScrollX = Object.getOwnPropertyDescriptor(window, 'scrollX')
    const setScroll = (y: number, x = 0) => {
      Object.defineProperty(window, 'scrollY', { configurable: true, value: y })
      Object.defineProperty(window, 'scrollX', { configurable: true, value: x })
    }

    const events: string[] = []
    const originalPushState = window.history.pushState.bind(window.history)
    const recordPushState = (state: unknown, unused: string, url?: string | URL | null) => {
      events.push(`pushState:${String(url)}@${window.scrollY}`)
      originalPushState(state, unused, url)
    }
    const recordScrollTo = (x?: number | ScrollToOptions, y?: number) => {
      events.push(`scrollTo:${String(x)},${String(y)}`)
      setScroll(0, 0)
    }
    const pushStateSpy = vi.spyOn(window.history, 'pushState').mockImplementation(recordPushState)
    const scrollToSpy = vi.spyOn(window, 'scrollTo').mockImplementation(recordScrollTo)

    try {
      setScroll(0, 0)
      const view = render(<App />)
      await screen.findByText('Local only')

      // Do not force scroll when already at top.
      fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
      expect(window.location.search).toBe('?tab=settings')
      expect(scrollToSpy).not.toHaveBeenCalled()
      await screen.findByText('Settings & data controls')

      // Same-tab taps while scrolled neither push history nor reset scroll.
      setScroll(640)
      events.length = 0
      fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
      expect(events).toEqual([])
      expect(window.scrollY).toBe(640)

      // Switching tabs via Main nav pushes state before resetting scroll to top.
      fireEvent.click(screen.getByRole('button', { name: 'Chat' }))
      expect(events).toEqual(['pushState:?tab=chat@640', 'scrollTo:0,0'])
      expect(window.scrollY).toBe(0)
      expect(window.location.search).toBe('?tab=chat')

      // Browser history popstate does not force scroll reset.
      setScroll(480)
      scrollToSpy.mockClear()
      act(() => {
        window.history.replaceState({}, '', '?tab=settings')
        window.dispatchEvent(new PopStateEvent('popstate'))
      })
      expect(scrollToSpy).not.toHaveBeenCalled()
      expect(window.scrollY).toBe(480)
      await screen.findByText('Settings & data controls')

      // Explicit in-view actions (such as Import in Settings) do not hijack scroll via nav reset.
      view.unmount()
      window.history.replaceState({}, '', window.location.pathname)
      server.use(
        http.get('/api/settings', () =>
          HttpResponse.json({
            ...SETTINGS,
            dataset: null,
            quality: {
              ...SETTINGS.quality,
              active: false,
              parser_version: null,
              schema_version: null,
              coverage_start: null,
              coverage_end: null,
            },
          }),
        ),
      )
      render(<App />)
      const importButton = await screen.findByRole('button', { name: 'Import in Settings' })
      setScroll(320)
      scrollToSpy.mockClear()
      fireEvent.click(importButton)
      expect(window.location.search).toBe('?tab=settings')
      expect(scrollToSpy).not.toHaveBeenCalled()
      expect(window.scrollY).toBe(320)
      await screen.findByText('Settings & data controls')
    } finally {
      pushStateSpy.mockRestore()
      scrollToSpy.mockRestore()
      if (originalScrollY) Object.defineProperty(window, 'scrollY', originalScrollY)
      if (originalScrollX) Object.defineProperty(window, 'scrollX', originalScrollX)
    }
  })

  it('uses an accessible in-flow disclosure at enlarged text while preserving normal phone nav', async () => {
    const originalWidth = Object.getOwnPropertyDescriptor(window, 'innerWidth')
    const originalHeight = Object.getOwnPropertyDescriptor(window, 'innerHeight')
    const setViewport = (width: number, height: number, fontSize: string) => {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: width })
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: height })
      document.documentElement.style.fontSize = fontSize
      act(() => {
        window.dispatchEvent(new Event('resize'))
      })
    }

    try {
      const user = userEvent.setup()
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 })
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 })
      document.documentElement.style.fontSize = '16px'

      render(<App />)
      await screen.findByText('Local only')

      const nav = screen.getByRole('navigation', { name: 'Main' })
      const main = screen.getByRole('main')

      // Ordinary 320/390/430px phone viewports at 16px root keep the direct 4-button bar.
      for (const [width, height] of [
        [320, 568],
        [390, 844],
        [430, 932],
      ] as const) {
        setViewport(width, height, '16px')
        expect(document.documentElement.dataset['ttiNavFlow']).toBeUndefined()
        expect(within(nav).queryByRole('button', { name: 'Menu' })).not.toBeInTheDocument()
        expect(
          within(nav)
            .getAllByRole('button')
            .map((button) => button.textContent),
        ).toEqual(['Chat', 'Dashboard', 'Diagnostics', 'Settings'])
      }

      // Enlarged text switches the single Main landmark into a closed disclosure row.
      setViewport(390, 844, '24px')
      expect(document.documentElement.dataset['ttiNavFlow']).toBe('disclosure')
      expect(screen.getAllByRole('navigation')).toHaveLength(1)
      expect(within(nav).queryByRole('menu')).not.toBeInTheDocument()

      const menuButton = within(nav).getByRole('button', { name: 'Menu', expanded: false })
      const controlledId = menuButton.getAttribute('aria-controls')
      expect(controlledId).toBe('tti-app-nav-list')
      const list = controlledId ? document.getElementById(controlledId) : null
      expect(list).toBeInstanceOf(HTMLElement)
      expect(list).toHaveAttribute('hidden')
      for (const icon of menuButton.querySelectorAll('svg')) {
        expect(icon).toHaveAttribute('aria-hidden', 'true')
      }

      // Closed tab order skips hidden route buttons and lands directly in main.
      const skipLink = screen.getByRole('link', { name: 'Skip to content' })
      await user.tab()
      expect(skipLink).toHaveFocus()
      await user.tab()
      expect(menuButton).toHaveFocus()
      await user.tab()
      expect(main.contains(document.activeElement)).toBe(true)
      expect(nav.contains(document.activeElement)).toBe(false)

      // Opening with Enter exposes the exact four route buttons in tab order.
      menuButton.focus()
      await user.keyboard('{Enter}')
      expect(menuButton).toHaveAttribute('aria-expanded', 'true')
      expect(list).not.toHaveAttribute('hidden')
      expect(
        within(nav)
          .getAllByRole('button')
          .map((button) => button.textContent),
      ).toEqual(['Menu', 'Chat', 'Dashboard', 'Diagnostics', 'Settings'])
      expect(within(nav).getByRole('button', { name: 'Chat', current: 'page' })).toBeVisible()

      await user.tab()
      expect(within(nav).getByRole('button', { name: 'Chat' })).toHaveFocus()
      await user.tab()
      expect(within(nav).getByRole('button', { name: 'Dashboard' })).toHaveFocus()

      // Escape closes the expanded list and returns focus to Menu.
      await user.keyboard('{Escape}')
      expect(menuButton).toHaveAttribute('aria-expanded', 'false')
      expect(list).toHaveAttribute('hidden')
      expect(menuButton).toHaveFocus()
    } finally {
      document.documentElement.style.fontSize = ''
      delete document.documentElement.dataset['ttiNavFlow']
      document.documentElement.style.removeProperty('--tti-tabbar-footprint')
      if (originalWidth) Object.defineProperty(window, 'innerWidth', originalWidth)
      if (originalHeight) Object.defineProperty(window, 'innerHeight', originalHeight)
    }
  })

  it('guards disclosure Escape while expanded Route Explorer or an open modal owns it', async () => {
    const originalWidth = Object.getOwnPropertyDescriptor(window, 'innerWidth')
    const originalHeight = Object.getOwnPropertyDescriptor(window, 'innerHeight')
    const overlays: HTMLElement[] = []

    try {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 320 })
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 })
      document.documentElement.style.fontSize = '32px'

      render(<App />)
      await screen.findByText('Local only')

      const nav = screen.getByRole('navigation', { name: 'Main' })
      const menuButton = within(nav).getByRole('button', { name: 'Menu', expanded: false })
      const list = document.getElementById('tti-app-nav-list')

      fireEvent.click(menuButton)
      expect(menuButton).toHaveAttribute('aria-expanded', 'true')
      expect(list).not.toHaveAttribute('hidden')

      // Expanded Route Explorer owns Escape even when focus sits inside nav or on document.body.
      const routeExplorer = document.createElement('section')
      routeExplorer.className = 'route-explorer'
      routeExplorer.setAttribute('data-expanded', 'true')
      routeExplorer.setAttribute('role', 'dialog')
      routeExplorer.setAttribute('aria-modal', 'true')
      document.body.appendChild(routeExplorer)
      overlays.push(routeExplorer)

      menuButton.focus()
      const routeEscape = new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      })
      fireEvent(document, routeEscape)
      expect(routeEscape.defaultPrevented).toBe(false)
      expect(menuButton).toHaveAttribute('aria-expanded', 'true')
      expect(list).not.toHaveAttribute('hidden')

      routeExplorer.remove()

      // Native open dialog also owns Escape even when focus falls back to document.body.
      const dialog = document.createElement('dialog')
      dialog.setAttribute('open', '')
      document.body.appendChild(dialog)
      overlays.push(dialog)

      menuButton.blur()
      const modalEscape = new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      })
      fireEvent(document, modalEscape)
      expect(modalEscape.defaultPrevented).toBe(false)
      expect(menuButton).toHaveAttribute('aria-expanded', 'true')
      expect(list).not.toHaveAttribute('hidden')
      expect(menuButton).not.toHaveFocus()

      dialog.remove()

      // Once overlays close, Escape dismisses disclosure and restores focus to Menu.
      const chatButton = within(nav).getByRole('button', { name: 'Chat' })
      chatButton.focus()
      const navEscape = new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      })
      fireEvent(document, navEscape)
      expect(navEscape.defaultPrevented).toBe(true)
      expect(menuButton).toHaveAttribute('aria-expanded', 'false')
      expect(list).toHaveAttribute('hidden')
      expect(menuButton).toHaveFocus()
    } finally {
      for (const el of overlays) el.remove()
      document.documentElement.style.fontSize = ''
      delete document.documentElement.dataset['ttiNavFlow']
      document.documentElement.style.removeProperty('--tti-tabbar-footprint')
      if (originalWidth) Object.defineProperty(window, 'innerWidth', originalWidth)
      if (originalHeight) Object.defineProperty(window, 'innerHeight', originalHeight)
    }
  })

  it('closes disclosure on route change, popstate, and resize without stranding focus and preserves scroll semantics', async () => {
    const originalWidth = Object.getOwnPropertyDescriptor(window, 'innerWidth')
    const originalHeight = Object.getOwnPropertyDescriptor(window, 'innerHeight')
    const originalScrollY = Object.getOwnPropertyDescriptor(window, 'scrollY')
    const originalScrollX = Object.getOwnPropertyDescriptor(window, 'scrollX')
    const setViewport = (width: number, height: number, fontSize: string) => {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: width })
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: height })
      document.documentElement.style.fontSize = fontSize
      act(() => {
        window.dispatchEvent(new Event('resize'))
      })
    }
    const setScroll = (y: number, x = 0) => {
      Object.defineProperty(window, 'scrollY', { configurable: true, value: y })
      Object.defineProperty(window, 'scrollX', { configurable: true, value: x })
    }

    const events: string[] = []
    const originalPushState = window.history.pushState.bind(window.history)
    const recordPushState = (state: unknown, unused: string, url?: string | URL | null) => {
      events.push(`pushState:${String(url)}@${window.scrollY}`)
      originalPushState(state, unused, url)
    }
    const recordScrollTo = (x?: number | ScrollToOptions, y?: number) => {
      events.push(`scrollTo:${String(x)},${String(y)}`)
      setScroll(0, 0)
    }
    const pushStateSpy = vi.spyOn(window.history, 'pushState').mockImplementation(recordPushState)
    const scrollToSpy = vi.spyOn(window, 'scrollTo').mockImplementation(recordScrollTo)

    try {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 320 })
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 568 })
      document.documentElement.style.fontSize = '32px'
      setScroll(480)

      render(<App />)
      await screen.findByText('Local only')

      const nav = screen.getByRole('navigation', { name: 'Main' })
      const menuButton = within(nav).getByRole('button', { name: 'Menu', expanded: false })
      const list = document.getElementById('tti-app-nav-list')
      expect(list).toHaveAttribute('hidden')

      // Switching route from the expanded menu closes it, restores focus to Menu, and scrolls to top.
      fireEvent.click(menuButton)
      const settingsButton = within(nav).getByRole('button', { name: 'Settings' })
      settingsButton.focus()
      fireEvent.click(settingsButton)
      expect(events).toEqual(['pushState:?tab=settings@480', 'scrollTo:0,0'])
      expect(menuButton).toHaveAttribute('aria-expanded', 'false')
      expect(list).toHaveAttribute('hidden')
      expect(menuButton).toHaveFocus()
      await screen.findByText('Settings & data controls')

      // Selecting the already-active route closes the menu without pushing history or scrolling.
      setScroll(240)
      events.length = 0
      fireEvent.click(menuButton)
      const activeSettings = within(nav).getByRole('button', { name: 'Settings', current: 'page' })
      activeSettings.focus()
      fireEvent.click(activeSettings)
      expect(events).toEqual([])
      expect(window.scrollY).toBe(240)
      expect(menuButton).toHaveAttribute('aria-expanded', 'false')
      expect(list).toHaveAttribute('hidden')
      expect(menuButton).toHaveFocus()

      // Browser history popstate closes the disclosure and rescues focus from the hidden list.
      fireEvent.click(menuButton)
      const chatButton = within(nav).getByRole('button', { name: 'Chat' })
      chatButton.focus()
      expect(chatButton).toHaveFocus()
      scrollToSpy.mockClear()
      act(() => {
        window.history.replaceState({}, '', '?tab=chat')
        window.dispatchEvent(new PopStateEvent('popstate'))
      })
      expect(menuButton).toHaveAttribute('aria-expanded', 'false')
      expect(list).toHaveAttribute('hidden')
      expect(menuButton).toHaveFocus()
      expect(scrollToSpy).not.toHaveBeenCalled()

      // Resizing out of disclosure while focused on Menu hands focus to the active route button.
      expect(menuButton).toHaveFocus()
      setViewport(390, 844, '16px')
      expect(document.documentElement.dataset['ttiNavFlow']).toBeUndefined()
      expect(within(nav).queryByRole('button', { name: 'Menu' })).not.toBeInTheDocument()
      expect(within(nav).getByRole('button', { name: 'Chat', current: 'page' })).toHaveFocus()

      // Resizing back into disclosure while focused on a nav button rescues focus to Menu.
      const diagnosticsButton = within(nav).getByRole('button', { name: 'Diagnostics' })
      diagnosticsButton.focus()
      expect(diagnosticsButton).toHaveFocus()
      setViewport(390, 844, '24px')
      expect(document.documentElement.dataset['ttiNavFlow']).toBe('disclosure')
      const reopenedMenu = within(nav).getByRole('button', { name: 'Menu', expanded: false })
      expect(reopenedMenu).toHaveFocus()
      expect(list).toHaveAttribute('hidden')

      // Leaving an expanded disclosure resets open state so re-entering starts closed.
      fireEvent.click(reopenedMenu)
      expect(reopenedMenu).toHaveAttribute('aria-expanded', 'true')
      setViewport(1024, 768, '16px')
      expect(document.documentElement.dataset['ttiNavFlow']).toBeUndefined()
      setViewport(320, 568, '32px')
      expect(within(nav).getByRole('button', { name: 'Menu', expanded: false })).toBeInTheDocument()
      expect(list).toHaveAttribute('hidden')
    } finally {
      pushStateSpy.mockRestore()
      scrollToSpy.mockRestore()
      document.documentElement.style.fontSize = ''
      delete document.documentElement.dataset['ttiNavFlow']
      document.documentElement.style.removeProperty('--tti-tabbar-footprint')
      if (originalWidth) Object.defineProperty(window, 'innerWidth', originalWidth)
      if (originalHeight) Object.defineProperty(window, 'innerHeight', originalHeight)
      if (originalScrollY) Object.defineProperty(window, 'scrollY', originalScrollY)
      if (originalScrollX) Object.defineProperty(window, 'scrollX', originalScrollX)
    }
  })
})
