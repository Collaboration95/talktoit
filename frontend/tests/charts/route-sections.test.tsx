import { act, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { formatRouteElapsed } from '@/charts/route-elapsed'
import RouteExplorer from '@/charts/route-explorer'
import { formatSegmentReadout } from '@/charts/route-format'
import { prepareRoute, type RouteProps } from '@/charts/route-projection'
import { computeRouteSplits } from '@/charts/route-splits'
import { formatMetricValue, formatSignedMetricValue } from '@/lib/format'

const DEG_PER_M = 180 / (Math.PI * 6_371_008.8)
const route = (
  d: readonly number[],
  t: number[] | null,
  e: number[] | null = null,
): RouteProps => ({
  coordinates: d.map((m) => [103 + m * DEG_PER_M, 1]),
  elevations: e,
  elapsedSeconds: t,
})

// Produces >1 km (1,020 m), <1 km with pause (975 m), and partial tail (505 m) splits.
const timedRun = route(
  [0, 500, 1020, 1500, 1995, 1995, 2500],
  [0, 155, 318, 470, 625, 745, 905],
  [12, 24, 30, 18, 22, 22, 16],
)
const prepared = prepareRoute(timedRun)!
const splits = computeRouteSplits(prepared, timedRun.coordinates)
const secondRun = route([0, 500, 1000, 1500, 2100], [0, 140, 285, 430, 610])
const longRide = route(
  Array.from({ length: 21 }, (_, i) => i * 500),
  Array.from({ length: 21 }, (_, i) => i * 110),
)

const btn = (name: string | RegExp) => screen.getByRole('button', { name })
const slider = () => screen.getByRole('slider', { name: 'Route point' }) as HTMLInputElement
const summaryEl = (c: HTMLElement) => c.querySelector<HTMLElement>('.route-sections summary')
const listRows = () =>
  within(screen.getByRole('list', { name: 'Route sections' })).getAllByRole('button')
const inDialog = (props: RouteProps, onClose = vi.fn()) => (
  <dialog
    open
    tabIndex={-1}
    aria-label="Workout details"
    onCancel={(e) => {
      e.preventDefault()
      onClose()
    }}
  >
    <RouteExplorer {...props} />
  </dialog>
)

afterEach(() => {
  document.documentElement.style.cssText = ''
  document.documentElement.scrollTop = 0
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('renders whole-metre sections lazily outside explorer and omits elevation when absent', async () => {
  const user = userEvent.setup()
  const { container, rerender } = render(<RouteExplorer {...timedRun} />)
  const summary = summaryEl(container)!
  const explorer = container.querySelector('section[aria-label="Route explorer"]')
  expect(explorer).not.toContainElement(summary)
  expect(summary).toHaveTextContent(/Route sections\s*·\s*3/)
  expect(screen.queryByRole('list', { name: 'Route sections' })).toBeNull()

  await user.click(summary)
  expect(screen.getByText(/Recorded points mark roughly 1 km sections\./)).toBeVisible()
  const rows = listRows()
  expect(rows[0]).toHaveTextContent('1,020 m')
  expect(rows[0]!.textContent).not.toContain('1 km')
  splits.forEach((s, i) => {
    expect(rows[i]).toHaveAccessibleName(
      `Inspect section ${i + 1} on route: ${formatMetricValue(s.distanceMetres, 'm')}, ${formatRouteElapsed(s.elapsedSeconds)} elapsed, ${formatSignedMetricValue(s.netElevationMetres, 'm')} net elevation`,
    )
  })

  rerender(<RouteExplorer {...timedRun} elevations={null} />)
  await user.click(summaryEl(container)!)
  expect(screen.queryByText('Net elev.')).toBeNull()
  expect(listRows()[0]).toHaveAccessibleName(
    `Inspect section 1 on route: ${formatMetricValue(splits[0]!.distanceMetres, 'm')}, ${formatRouteElapsed(splits[0]!.elapsedSeconds)} elapsed`,
  )
})

it('pauses active playback, measures exact split bounds, and restores focus and scroll on return', async () => {
  const user = userEvent.setup()
  let raf: FrameRequestCallback | null = null
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    raf = cb
    return 1
  })
  vi.stubGlobal('cancelAnimationFrame', () => {
    raf = null
  })

  const docEl = document.documentElement
  docEl.scrollTop = 210
  const onClose = vi.fn()
  const { container } = render(inDialog(timedRun, onClose))
  const parentDialog = screen.getByRole('dialog', { name: 'Workout details' })
  parentDialog.scrollTop = 140

  fireEvent.click(btn('Play route tour'))
  act(() => raf?.(1200))
  expect(btn('Pause route tour')).toBeInTheDocument()

  await user.click(summaryEl(container)!)
  const listBox = container.querySelector<HTMLElement>('.route-sections-list')!
  listBox.scrollTop = 84
  const rows = listRows()
  const focusSpy = vi.spyOn(HTMLElement.prototype, 'focus')

  for (const [idx, via] of [
    [0, 'back'],
    [2, 'escape'],
  ] as const) {
    const split = splits[idx]!
    const sectionLabel = `Section ${idx + 1} of ${splits.length}`
    const expected = formatSegmentReadout(
      prepared,
      split.startIndex,
      split.endIndex,
      true,
      sectionLabel,
    )
    await user.click(rows[idx]!)
    expect(btn(/^(Play|Replay) route tour$/)).toBeInTheDocument()
    expect(raf).toBeNull()
    expect(btn('Back to route sections')).toHaveFocus()
    expect(focusSpy).toHaveBeenLastCalledWith({ preventScroll: true })
    expect(slider().valueAsNumber).toBe(prepared.elapsedSeconds![split.endIndex])
    const readout = screen.getByTestId('route-segment-readout')
    expect(readout).toHaveTextContent(expected.label)
    expect(readout).toHaveTextContent(sectionLabel)
    expect(readout.textContent).not.toContain('GPX track')
    expect(readout.textContent).not.toMatch(/reverse/i)
    for (const part of expected.value) expect(readout).toHaveTextContent(part)
    if (idx === 0) {
      expect(readout).toHaveTextContent('1,020 m')
      expect(readout.textContent).not.toContain('1 km')
      expect(slider()).toHaveAttribute(
        'aria-valuetext',
        expect.stringContaining(`${sectionLabel}, segment`),
      )
      expect(slider()).toHaveAttribute(
        'aria-valuetext',
        expect.stringContaining('1,020 m estimated from displayed points'),
      )
      // Manual adjustment clears the section label and stays GPX track even if returned to endIndex.
      fireEvent.keyDown(slider(), { key: 'ArrowRight' })
      expect(screen.getByTestId('route-segment-readout')).toHaveTextContent('GPX track')
      expect(screen.getByTestId('route-segment-readout').textContent).not.toContain(sectionLabel)
      expect(screen.getByTestId('route-segment-readout').textContent).not.toMatch(/reverse/i)
      fireEvent.keyDown(slider(), { key: 'ArrowLeft' })
      expect(screen.getByTestId('route-segment-readout')).toHaveTextContent('GPX track')
      expect(screen.getByTestId('route-segment-readout')).toHaveTextContent('1 km')
      expect(screen.getByTestId('route-segment-readout').textContent).not.toContain(sectionLabel)
      expect(screen.getByTestId('route-segment-readout').textContent).not.toMatch(/reverse/i)
      await user.click(btn('Clear'))
      await user.click(btn('Measure'))
      expect(slider()).toHaveFocus()
      fireEvent.keyDown(slider(), { key: 'Home' })
      expect(screen.getByTestId('route-segment-readout')).toHaveTextContent(
        'measured in reverse · GPX track',
      )
      expect(screen.getByTestId('route-segment-readout')).toHaveTextContent('1 km')
      expect(screen.getByTestId('route-segment-readout').textContent).not.toContain(sectionLabel)
    } else {
      // Starting the tour clears the section label without losing the GPX track context.
      await user.click(btn(/^(Play|Replay) route tour$/))
      expect(screen.getByTestId('route-segment-readout')).toHaveTextContent('GPX track')
      expect(screen.getByTestId('route-segment-readout').textContent).not.toContain(sectionLabel)
    }

    docEl.scrollTop = parentDialog.scrollTop = listBox.scrollTop = 0
    if (via === 'back') await user.click(btn('Back to route sections'))
    else await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog', { name: 'Route explorer' })).toBeNull()
    expect(onClose).not.toHaveBeenCalled()
    expect(rows[idx]).toHaveFocus()
    expect(focusSpy).toHaveBeenLastCalledWith({ preventScroll: true })
    expect([docEl.scrollTop, parentDialog.scrollTop, listBox.scrollTop]).toEqual([210, 140, 84])
  }
})

it('hides disclosure for invalid data, resets on route switch, and exits long lists via keyboard', async () => {
  const user = userEvent.setup()
  const invalid: RouteProps[] = [
    { ...timedRun, elapsedSeconds: null },
    route([0, 400, 900], [0, 120, 270]),
    { ...timedRun, coordinates: timedRun.coordinates.map(([lon, lat]) => [lon + 100, lat]) },
    { coordinates: [], elevations: null, elapsedSeconds: null },
  ]
  const { container, rerender } = render(<RouteExplorer {...invalid[0]!} />)
  for (const r of invalid) {
    rerender(<RouteExplorer {...r} />)
    expect(summaryEl(container)).toBeNull()
  }

  rerender(<RouteExplorer {...timedRun} />)
  await user.click(summaryEl(container)!)
  await user.click(listRows()[0]!)
  expect(btn('Back to route sections')).toBeInTheDocument()

  rerender(<RouteExplorer {...secondRun} />)
  expect(screen.queryByRole('button', { name: 'Back to route sections' })).toBeNull()
  expect(screen.queryByTestId('route-segment-readout')).toBeNull()
  expect(screen.queryByRole('list', { name: 'Route sections' })).toBeNull()
  await user.click(btn('Collapse route'))
  expect(btn('Expand route')).toHaveFocus()

  const onClose = vi.fn()
  rerender(inDialog(longRide, onClose))
  const summary = summaryEl(container)!
  await user.click(summary)
  expect(btn('Skip route sections')).toBeInTheDocument()
  listRows()[5]!.focus()
  await user.keyboard('{Escape}')
  expect(onClose).not.toHaveBeenCalled()
  expect(screen.queryByRole('list', { name: 'Route sections' })).toBeNull()
  expect(summary).toHaveFocus()
})
