import { fireEvent, render, screen } from '@testing-library/react'
import RouteExplorer from '@/charts/route-explorer'
import type { RouteProps } from '@/charts/route-projection'

const walk: RouteProps = {
  coordinates: [
    [0, 0],
    [0.01, 0],
    [0.01, 0.01],
    [0, 0],
  ],
  elevations: [20, 80, 130, 50],
}
const edgeWalk: RouteProps = {
  coordinates: [
    [0, 0],
    [0.000002, 0],
    [0.000002, 0],
    [0.01, 0],
  ],
  elevations: [-0, 0.2, 25.2, 25.2],
}

const slider = () => screen.getByRole('slider', { name: 'Route point' }) as HTMLInputElement
const seg = () => screen.getByTestId('route-segment-readout')
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
const setPoint = (i: number) => fireEvent.change(slider(), { target: { value: String(i) } })
const pin = (at: number, to?: number) => {
  setPoint(at)
  click('Measure')
  if (to !== undefined) setPoint(to)
}

function expectSegment(direction: string, distance: string, elevation?: string, reverse = false) {
  const text = seg().textContent ?? ''
  expect(text).toContain(`${direction}${reverse ? ' · measured in reverse' : ''} · GPX track`)
  if (!reverse) expect(text).not.toMatch(/reverse/i)
  expect(text).toContain(distance)
  expect(text).not.toMatch(/\b(?:NaN|Infinity|undefined)\b|(?<!\d)[-−]0(?:\.0+)?\s*(?:m|km)\b/)
  if (elevation === undefined) return expect(text).not.toMatch(/\bnet\b|[+−-]\d+|\b(?:Up|Down)\b/i)
  expect(text).toContain(elevation)
  expect(text).toMatch(/\bnet elevation\b/i)
}

function expectCleared() {
  expect(screen.queryByRole('button', { name: 'Clear' })).toBeNull()
  for (const id of ['route-segment-readout', 'route-anchor-point', 'profile-anchor']) {
    expect(screen.queryByTestId(id)).toBeNull()
  }
}

it('exposes Measure only when expanded, pins a nonzero point, updates direction/sign, and clears in place', () => {
  render(<RouteExplorer {...walk} />)
  expect(screen.queryByRole('button', { name: 'Measure' })).toBeNull()
  expectCleared()

  click('Expand route')
  pin(1)
  expect(slider()).toHaveFocus()
  expect(screen.queryByRole('button', { name: 'Measure' })).toBeNull()
  expect(screen.queryByTestId('route-readout')).toBeNull()
  expect(screen.getByRole('button', { name: 'Clear' })).toBeEnabled()
  expect(screen.getByTestId('route-anchor-point')).toBeInTheDocument()
  expect(screen.getByTestId('profile-anchor')).toBeInTheDocument()
  expect(seg().closest('[aria-live], [role="status"], [role="alert"], [role="log"]')).toBeNull()
  expect(seg()).toHaveTextContent(/From Point 2 · GPX track.*Select a second point/)
  expect(seg().textContent).not.toMatch(/reverse/i)
  expect(seg().textContent).not.toMatch(/\b0\s*(?:m|km)\b/)
  expect(slider()).toHaveAttribute(
    'aria-valuetext',
    'Point 2 of 4 · 1.1 km · 80 m. Measuring from Point 2 along the GPX track. Select a second point',
  )

  fireEvent.keyDown(slider(), { key: 'ArrowRight' })
  expectSegment('Point 2 → 3', '1.1 km', '+50 m')
  expect(slider()).toHaveAttribute(
    'aria-valuetext',
    expect.stringMatching(
      /^Point 3 of 4 · 2\.2 km · 130 m\..*from Point 2 to Point 3.*1\.1 km estimated from displayed points.*\+50 m net elevation/i,
    ),
  )
  expect(slider().getAttribute('aria-valuetext')).not.toMatch(/sampled/i)
  fireEvent.keyDown(slider(), { key: 'End' })
  expectSegment('Point 2 → 4', '2.7 km', '-30 m')
  fireEvent.keyDown(slider(), { key: 'Home' })
  expectSegment('Point 2 → 1', '1.1 km', '-60 m', true)
  expect(slider()).toHaveAttribute(
    'aria-valuetext',
    'Point 1 of 4 · 0 km · 20 m. Segment measured in reverse from Point 2 to Point 1, 1.1 km estimated from displayed points, -60 m net elevation',
  )

  click('Clear')
  pin(3, 1)
  expectSegment('Point 4 → 2', '2.7 km', '+30 m', true)
  expect(slider()).toHaveAttribute(
    'aria-valuetext',
    'Point 2 of 4 · 1.1 km · 80 m. Segment measured in reverse from Point 4 to Point 2, 2.7 km estimated from displayed points, +30 m net elevation',
  )
  click('Clear')
  expectCleared()
  expect(screen.getByRole('button', { name: 'Measure' })).toBeEnabled()
  expect(slider().valueAsNumber).toBe(1)
  expect(screen.getByTestId('route-readout')).toHaveTextContent('Point 2 of 4')
  expect(slider()).toHaveAttribute('aria-valuetext', 'Point 2 of 4 · 1.1 km · 80 m')
  click('Collapse route')
  expect(screen.queryByRole('button', { name: 'Measure' })).toBeNull()
})

it('measures full track on coincident endpoints, zero track on duplicates, and sub-metre deltas without -0', () => {
  const { rerender } = render(<RouteExplorer {...walk} />)
  click('Expand route')
  pin(0, 3)
  expectSegment('Point 1 → 4', '3.8 km', '+30 m')
  expect(seg().textContent).not.toMatch(/\b0\s*(?:m|km)\b/)

  rerender(<RouteExplorer {...edgeWalk} />)
  expect(screen.getByTestId('route-readout')).toHaveTextContent('0 m')
  expect(screen.getByTestId('route-readout').textContent).not.toMatch(/(?<!\d)[-−]0/)

  pin(0, 1)
  expectSegment('Point 1 → 2', '<1 m', 'Up <1 m')
  expect(seg().textContent).toMatch(/<1 m.*Up <1 m/)
  click('Clear')
  pin(1, 0)
  expectSegment('Point 2 → 1', '<1 m', 'Down <1 m', true)
  expect(seg().textContent).toMatch(/<1 m.*Down <1 m/)
  setPoint(2)
  expectSegment('Point 2 → 3', '0 m', '+25 m')
  click('Clear')
  pin(2, 1)
  expectSegment('Point 3 → 2', '0 m', '-25 m', true)
  expect(slider()).toHaveAttribute(
    'aria-valuetext',
    'Point 2 of 4 · <1 m · 0 m. Segment measured in reverse from Point 3 to Point 2, 0 m estimated from displayed points, -25 m net elevation',
  )
})

it.each<[string, number[] | null, string | undefined]>([
  ['absent', null, undefined],
  ['NaN', [20, Number.NaN, 130, 50], undefined],
  ['mismatched', [20, 80], undefined],
  ['flat', [20, 20, 20, 20], '0 m'],
])('handles %s heights cleanly', (_label, elevations, expectedElev) => {
  render(<RouteExplorer coordinates={walk.coordinates} elevations={elevations} />)
  click('Expand route')
  pin(1, 3)
  expect(screen.getByTestId('route-anchor-point')).toBeInTheDocument()
  expect(Boolean(screen.queryByTestId('profile-anchor'))).toBe(expectedElev !== undefined)
  expectSegment('Point 2 → 4', '2.7 km', expectedElev)
  if (expectedElev) {
    expect(seg().textContent).not.toMatch(/[+−-]0\s*m/)
    expect(slider().getAttribute('aria-valuetext')).toContain(`${expectedElev} net elevation`)
  } else {
    expect(slider().getAttribute('aria-valuetext')).not.toMatch(/net elevation/i)
  }
  click('Clear')
  pin(3, 1)
  expectSegment('Point 4 → 2', '2.7 km', expectedElev, true)
  expect(slider().getAttribute('aria-valuetext')).toContain(
    'Segment measured in reverse from Point 4 to Point 2, 2.7 km estimated from displayed points',
  )
  if (expectedElev) {
    expect(seg().textContent).not.toMatch(/[+−-]0\s*m/)
    expect(slider().getAttribute('aria-valuetext')).toContain(`${expectedElev} net elevation`)
  } else {
    expect(slider().getAttribute('aria-valuetext')).not.toMatch(/net elevation/i)
  }
})

it('clears on single Escape, collapse, and route replacement even when anchor index stays valid', () => {
  const { rerender } = render(<RouteExplorer {...walk} />)
  click('Expand route')
  pin(1, 3)
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(screen.queryByRole('dialog', { name: 'Route explorer' })).toBeNull()
  expectCleared()
  click('Expand route')
  expect(screen.getByRole('button', { name: 'Measure' })).toBeEnabled()
  expectCleared()

  pin(1, 2)
  click('Collapse route')
  click('Expand route')
  expectCleared()

  pin(1, 2)
  rerender(<RouteExplorer {...edgeWalk} />)
  expect(screen.getByRole('dialog', { name: 'Route explorer' })).toBeInTheDocument()
  expect(slider().valueAsNumber).toBe(0)
  expect(screen.getByRole('button', { name: 'Measure' })).toBeEnabled()
  expectCleared()
})

it('announces recorded track basis for valid trackDistances and falls back on invalid arrays', () => {
  const { rerender } = render(<RouteExplorer {...walk} trackDistances={[0, 1200, 2600, 4400]} />)
  click('Expand route')
  pin(1)
  expect(slider()).toHaveAttribute(
    'aria-valuetext',
    'Point 2 of 4 · 1.2 km · 80 m. Measuring from Point 2 along the recorded GPX track. Select a second point',
  )
  setPoint(2)
  expect(slider()).toHaveAttribute(
    'aria-valuetext',
    'Point 3 of 4 · 2.6 km · 130 m. Segment from Point 2 to Point 3, 1.4 km along the recorded GPX track, +50 m net elevation',
  )
  click('Clear')
  pin(2, 1)
  expect(slider()).toHaveAttribute(
    'aria-valuetext',
    'Point 2 of 4 · 1.2 km · 80 m. Segment measured in reverse from Point 3 to Point 2, 1.4 km along the recorded GPX track, -50 m net elevation',
  )

  // Measured zero preserves recorded track basis when trackDistances is valid.
  rerender(<RouteExplorer {...edgeWalk} trackDistances={[0, 0.3, 0.3, 1200]} />)
  pin(1, 2)
  expect(slider()).toHaveAttribute(
    'aria-valuetext',
    'Point 3 of 4 · <1 m · 25 m. Segment from Point 2 to Point 3, 0 m along the recorded GPX track, +25 m net elevation',
  )
  click('Clear')
  pin(2, 1)
  expect(slider()).toHaveAttribute(
    'aria-valuetext',
    'Point 2 of 4 · <1 m · 0 m. Segment measured in reverse from Point 3 to Point 2, 0 m along the recorded GPX track, -25 m net elevation',
  )

  // Chord-violating trackDistances falls back cleanly to displayed points.
  rerender(<RouteExplorer {...walk} trackDistances={[0, 500, 1000, 1500]} />)
  pin(1)
  expect(slider()).toHaveAttribute(
    'aria-valuetext',
    'Point 2 of 4 · 1.1 km · 80 m. Measuring from Point 2 along the GPX track. Select a second point',
  )
  setPoint(2)
  expect(slider()).toHaveAttribute(
    'aria-valuetext',
    'Point 3 of 4 · 2.2 km · 130 m. Segment from Point 2 to Point 3, 1.1 km estimated from displayed points, +50 m net elevation',
  )
  click('Clear')
  pin(2, 1)
  expect(slider()).toHaveAttribute(
    'aria-valuetext',
    'Point 2 of 4 · 1.1 km · 80 m. Segment measured in reverse from Point 3 to Point 2, 1.1 km estimated from displayed points, -50 m net elevation',
  )
})

it('omits the outbound loop chevron during forward or reverse measurements and restores it at rest', () => {
  render(<RouteExplorer coordinates={walk.coordinates} elevations={null} />)
  expect(screen.getAllByTestId('route-outbound-chevron')).toHaveLength(1)

  click('Expand route')
  expect(screen.getAllByTestId('route-outbound-chevron')).toHaveLength(1)

  pin(0)
  expect(screen.queryByTestId('route-outbound-chevron')).toBeNull()

  setPoint(2)
  expect(screen.queryByTestId('route-outbound-chevron')).toBeNull()

  click('Clear')
  pin(2, 1)
  expectSegment('Point 3 → 2', '1.1 km', undefined, true)
  expect(screen.queryByTestId('route-outbound-chevron')).toBeNull()

  click('Clear')
  expect(screen.queryByTestId('route-outbound-chevron')).toBeNull()

  fireEvent.keyDown(slider(), { key: 'Home' })
  expect(screen.getAllByTestId('route-outbound-chevron')).toHaveLength(1)
})
