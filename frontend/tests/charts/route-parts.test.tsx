import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import type { WorkoutDetail as WorkoutDetailData } from '@/api/dashboard'
import { findRepeatedPositionSpans } from '@/charts/route-elapsed'
import RouteExplorer from '@/charts/route-explorer'
import { buildRouteGeoJsonExport, partitionRoute } from '@/charts/route-parts'
import RoutePartsOverview from '@/charts/route-parts-overview'
import {
  computeCumulativeDistances,
  prepareRoute,
  projectRouteOverview,
} from '@/charts/route-projection'
import { computeRouteSplits } from '@/charts/route-splits'
import { WorkoutDetail } from '@/components/workout-detail'

const server = setupServer()
beforeAll(() => server.listen())
afterEach(() => {
  server.resetHandlers()
  vi.restoreAllMocks()
})
afterAll(() => server.close())

type Pt = [number, number]
const pt = (lon: number, lat: number): Pt => [lon, lat]
const ls = (coordinates: unknown) => ({ type: 'LineString', coordinates })
const line = (n: number, lon0 = 103.8, step = 1e-4, lat = 1.35): Pt[] =>
  Array.from({ length: n }, (_, i) => [lon0 + i * step, lat])

const PART1: Pt[] = [pt(103.81, 1.35), pt(103.815, 1.35), pt(103.82, 1.35)]
const PART2: Pt[] = [pt(103.87, 1.36), pt(103.875, 1.36), pt(103.88, 1.36)]
const BOTH: Pt[] = [...PART1, ...PART2]

const makeWorkout = (overrides: Partial<WorkoutDetailData> = {}): WorkoutDetailData => ({
  id: 7,
  activity_type: 'Running',
  date: '2026-06-05T07:00:00+08:00',
  duration_minutes: 32,
  avg_heart_rate: 146,
  max_heart_rate: 174,
  distance_meters: 2300,
  distance_unit: 'm',
  energy_burned_kj: 1120,
  elevation_ascent_meters: 35,
  source_name: 'Apple Watch',
  gps_route: { type: 'LineString', coordinates: BOTH },
  route_segment_starts: [3],
  route_elevations_m: [10, 22, 15, 40, 68, 52],
  route_elapsed_s: [0, 10, 20, 1520, 1530, 1540],
  route_summary: {
    point_count: 420,
    distance_meters: 2224,
    start: BOTH[0]!,
    end: BOTH[BOTH.length - 1]!,
    bounds: {
      min_longitude: 103.81,
      min_latitude: 1.35,
      max_longitude: 103.88,
      max_latitude: 1.36,
    },
  },
  metadata: [{ key: 'HKWeatherTemperature', value: '27 °C' }],
  ...overrides,
})

const readBlob = (blob: Blob) =>
  new Promise<string>((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(String(r.result ?? ''))
    r.onerror = () => reject(r.error ?? new Error('read failed'))
    r.readAsText(blob)
  })

describe('partitionRoute, buildRouteGeoJsonExport, and projectRouteOverview', () => {
  it('partitions multi-part routes, rebases time, preserves single LineString, and handles partial/null series', () => {
    const multi = partitionRoute({
      gpsRoute: ls(BOTH),
      segmentStarts: [3],
      elevations: [0, 0, 0, null as unknown as number, 68, 52],
      elapsedSeconds: [0, 0, 20, 1520, 1530, 1540],
    })
    if (multi.status !== 'ready') throw new Error('expected ready')
    expect(multi.isMultiPart).toBe(true)
    expect(multi.parts).toMatchObject([
      { index: 1, coordinates: PART1, elevations: [0, 0, 0], elapsedSeconds: null },
      { index: 2, coordinates: PART2, elevations: null, elapsedSeconds: [0, 10, 20] },
    ])
    expect([multi.distanceBasis, multi.hasInvalidTrackDistance]).toEqual(['displayed', false])
    expect(buildRouteGeoJsonExport(multi)).toEqual({
      type: 'MultiLineString',
      coordinates: [PART1, PART2],
    })

    const single = partitionRoute({
      gpsRoute: ls(PART1),
      elevations: null,
      elapsedSeconds: [5, 15, 25],
    })
    if (single.status !== 'ready') throw new Error('expected ready')
    expect([single.isMultiPart, single.parts[0]!.elapsedSeconds]).toEqual([false, [5, 15, 25]])
    expect(buildRouteGeoJsonExport(single)).toEqual({ type: 'LineString', coordinates: PART1 })
  })

  it('rejects malformed starts, shapes, coordinates, and >500 multi-part payloads without fallback or export', () => {
    const badStarts: unknown[] = [
      null,
      [],
      '3',
      [1.5],
      [Number.NaN],
      [2, 2],
      [0],
      [-1],
      [6],
      [4, 2],
    ]
    for (const segmentStarts of badStarts) {
      const res = partitionRoute({ gpsRoute: ls(BOTH), segmentStarts })
      expect([res, buildRouteGeoJsonExport(res)]).toEqual([{ status: 'invalid' }, null])
    }
    const badRoutes: [unknown, unknown][] = [
      [null, [1]],
      [ls([]), [1]],
      [{ type: 'MultiLineString', coordinates: [PART1] }, undefined],
      [ls('bad'), undefined],
      [ls([[103.8, 1.35, 12], pt(103.81, 1.36)]), undefined],
      [ls([pt(Number.NaN, 1.35), pt(103.81, 1.36)]), undefined],
      [ls([pt(103.8, -91), pt(103.81, 1.36)]), undefined],
      [ls(line(501)), [250]],
    ]
    for (const [gpsRoute, segmentStarts] of badRoutes) {
      const res = partitionRoute({ gpsRoute, segmentStarts })
      expect([res, buildRouteGeoJsonExport(res)]).toEqual([{ status: 'invalid' }, null])
    }
    expect(projectRouteOverview([{ coordinates: line(501) }])).toBeNull()
    expect(projectRouteOverview([{ coordinates: [pt(Number.NaN, 1.35)] }])).toBeNull()
    expect(
      prepareRoute({ coordinates: [pt(181, 1.35), pt(103.8, 1.35)], elevations: null }),
    ).toBeNull()
  })

  it('blocks export on singleton parts while keeping overview projection bounded and coincident points finite', () => {
    const withSingleton = partitionRoute({
      gpsRoute: ls([...PART1, pt(103.84, 1.355), ...PART2]),
      segmentStarts: [3, 4],
    })
    if (withSingleton.status !== 'ready') throw new Error('expected ready')
    expect(buildRouteGeoJsonExport(withSingleton)).toBeNull()
    for (const p of projectRouteOverview(withSingleton.parts)!.partScreens.flat()) {
      expect(p.x).toBeGreaterThanOrEqual(32 - 1e-6)
      expect(p.x).toBeLessThanOrEqual(608 + 1e-6)
      expect(p.y).toBeGreaterThanOrEqual(20 - 1e-6)
      expect(p.y).toBeLessThanOrEqual(252 + 1e-6)
    }

    const same = pt(103.82, 1.35)
    const flat = partitionRoute({ gpsRoute: ls([same, same, same, same]), segmentStarts: [2] })
    if (flat.status !== 'ready') throw new Error('expected ready')
    expect(projectRouteOverview(flat.parts)).toMatchObject({
      scale: 0,
      combinedEndpoints: true,
      startPoint: { x: 320, y: 136, ground: 136 },
      endPoint: { x: 320, y: 136, ground: 136 },
    })
  })

  it('validates 0.1 m source distances, rejects invalid arrays as a unit, and guards Same position and switchbacks', () => {
    const valid = partitionRoute({
      gpsRoute: ls(BOTH),
      segmentStarts: [3],
      trackDistanceMeters: [0, 740.2, 1480.4, 1480.4, 2120.7, 2860.9],
      summaryDistanceMeters: 2860.9,
    })
    if (valid.status !== 'ready') throw new Error('expected ready')
    expect([valid.distanceBasis, valid.hasInvalidTrackDistance, valid.totalDistance]).toEqual([
      'source',
      false,
      2860.9,
    ])
    expect(valid.parts.map((p) => p.distances)).toEqual([
      [0, 740.2, 1480.4],
      [0, 640.3, 1380.5],
    ])
    expect(buildRouteGeoJsonExport(valid)).toEqual({
      type: 'MultiLineString',
      coordinates: [PART1, PART2],
    })

    // Within 0.1 m rounding chord slack, singleton, and zero-movement are accepted safely.
    const withinSlack = Math.floor(computeCumulativeDistances([PART1[0]!, PART1[1]!])[1]! * 10) / 10
    const pA = pt(103.81, 1.35)
    for (const [coords, dist, sum] of [
      [[PART1[0]!, PART1[1]!], [0, withinSlack], withinSlack],
      [[pA], [0], 0],
      [[pA, pA, pA], [0, 0, 0], 0],
    ] as const) {
      const ok = partitionRoute({
        gpsRoute: ls(coords),
        trackDistanceMeters: [...dist],
        summaryDistanceMeters: sum,
      })
      if (ok.status !== 'ready') throw new Error('expected ready')
      expect(ok.distanceBasis).toBe('source')
    }

    const sparse = Object.assign([] as number[], { 0: 0, 5: 2860.9 })
    for (const [trackDistanceMeters, summaryDistanceMeters] of [
      [null, 2860.9],
      ['bad', 2860.9],
      [[0, 740.2], 2860.9],
      [sparse, 2860.9],
      [[0, Number.NaN, 1480.4, 1480.4, 2120.7, 2860.9], 2860.9],
      [[0.1, 740.2, 1480.4, 1480.4, 2120.7, 2860.9], 2860.9],
      [[0, 740.2, 740.1, 740.1, 2120.7, 2860.9], 2860.9],
      [[0, 740.25, 1480.4, 1480.4, 2120.7, 2860.9], 2860.9],
      [[0, 740.2, 1480.4, 1480.4, 2120.7, 2860.9], 2860.8],
      [[0, 740.2, 1480.4, 1480.4, 2120.7, 2860.9], null],
      [[0, 740.2, 1480.4, 1480.5, 2120.7, 2860.9], 2860.9],
      [[0, 500, 1480.4, 1480.4, 2120.7, 2860.9], 2860.9],
    ] as [unknown, unknown][]) {
      const fb = partitionRoute({
        gpsRoute: ls(BOTH),
        segmentStarts: [3],
        trackDistanceMeters,
        summaryDistanceMeters,
      })
      if (fb.status !== 'ready') throw new Error('expected ready fallback')
      expect([fb.distanceBasis, fb.hasInvalidTrackDistance]).toEqual(['displayed', true])
      expect(fb.totalDistance).toBeCloseTo(2223.2, 0)
    }
    expect(
      partitionRoute({
        gpsRoute: ls(BOTH),
        segmentStarts: [4, 2],
        trackDistanceMeters: [0, 700, 1400, 1400, 2100, 2800],
        summaryDistanceMeters: 2800,
      }),
    ).toEqual({ status: 'invalid' })

    // Same position requires unchanged coords AND unchanged distance; loops and 0.1 m rounded moves are excluded.
    const pTiny = pt(103.8100003, 1.35)
    expect(
      findRepeatedPositionSpans(
        [0, 450, 450, 450, 900],
        [0, 60, 120, 180, 240],
        [pA, pA, pTiny, pTiny, pt(103.815, 1.35)],
      ),
    ).toEqual([{ startIndex: 2, endIndex: 3, startElapsed: 120, endElapsed: 180 }])

    const { unmount } = render(
      <RouteExplorer
        coordinates={[pA, pA]}
        elevations={[10, 50]}
        elapsedSeconds={[0, 120]}
        trackDistances={[0, 1500]}
      />,
    )
    expect(screen.getByText('These points have no horizontal distance to plot.')).toBeVisible()
    expect(screen.queryByText('All recorded GPX heights are equal.')).not.toBeInTheDocument()
    expect(screen.queryByTestId('profile-repeated-span')).not.toBeInTheDocument()
    unmount()

    // Synthetic 4,000-point switchback sampled to 120 points demonstrates section + total chord drift vs source.
    const rawCoords: Pt[] = Array.from({ length: 4000 }, (_, i) => {
      const t = i / 3999
      return [103.8 + t * 0.03, 1.35 + Math.sin(t * Math.PI * 120) * 0.0012]
    })
    const rawCum = computeCumulativeDistances(rawCoords)
    const coords: Pt[] = []
    const trackDist: number[] = []
    const elapsed: number[] = []
    for (let k = 0; k < 120; k += 1) {
      const idx = Math.round((k * 3999) / 119)
      coords.push(rawCoords[idx]!)
      trackDist.push(Math.round(rawCum[idx]! * 10) / 10)
      elapsed.push(k * 25)
    }
    const chords = computeCumulativeDistances(coords)
    const sourceTotal = trackDist.at(-1)!
    expect(sourceTotal - chords.at(-1)!).toBeGreaterThan(5000)
    const chordPrep = prepareRoute({
      coordinates: coords,
      elevations: null,
      elapsedSeconds: elapsed,
    })!
    const sourcePrep = prepareRoute({
      coordinates: coords,
      elevations: null,
      elapsedSeconds: elapsed,
      trackDistances: trackDist,
    })!
    const untimedPrep = prepareRoute({
      coordinates: coords,
      elevations: null,
      elapsedSeconds: null,
      trackDistances: trackDist,
    })!
    const sourceSplits = computeRouteSplits(sourcePrep, coords)
    const first = sourceSplits[0]!
    expect(
      first.distanceMetres - (chords[first.endIndex]! - chords[first.startIndex]!),
    ).toBeGreaterThan(150)
    expect(chordPrep.distanceBasis).toBe('displayed')
    expect([sourcePrep.distanceBasis, untimedPrep.distanceBasis]).toEqual(['source', 'source'])
    expect([sourcePrep.totalDistance, untimedPrep.totalDistance]).toEqual([
      sourceTotal,
      sourceTotal,
    ])
    expect(sourceSplits.length).toBeGreaterThan(computeRouteSplits(chordPrep, coords).length)
    expect(sourceSplits.reduce((s, x) => s + x.distanceMetres, 0)).toBeCloseTo(sourceTotal, 6)
  })
})

describe('RoutePartsOverview', () => {
  it('renders separate polyline strokes, isolated dot, combined endpoints, no controls, and no repeated part count', () => {
    const coords = [
      pt(103.81, 1.35),
      pt(103.82, 1.355),
      pt(103.84, 1.36),
      pt(103.83, 1.352),
      pt(103.81, 1.35),
    ]
    const closed = partitionRoute({ gpsRoute: ls(coords), segmentStarts: [2, 3] })
    if (closed.status !== 'ready') throw new Error('expected ready')

    const { container } = render(<RoutePartsOverview parts={closed.parts} />)
    expect(screen.getAllByTestId('route-part-stroke')).toHaveLength(2)
    expect(container.querySelectorAll('polyline').length).toBeGreaterThanOrEqual(2)
    expect(screen.getAllByTestId('route-isolated-point')).toHaveLength(1)
    expect(screen.getByTestId('route-start-finish-marker')).toBeInTheDocument()
    expect(screen.getByText('Start in Part 1, finish in Part 3')).toBeVisible()
    expect(screen.getByText('North up')).toBeVisible()
    expect(screen.queryByText('3 parts')).not.toBeInTheDocument()
    expect(screen.queryByRole('slider')).not.toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })

  it('labels overview endpoint parts and keeps single or selected route legends unchanged', () => {
    const single = partitionRoute({ gpsRoute: ls(PART1) })
    const two = partitionRoute({ gpsRoute: ls(BOTH), segmentStarts: [3] })
    const manyCoords = [pt(103.8, 1.35), ...line(20, 103.81, 0.001, 1.351), pt(103.84, 1.36)]
    const many = partitionRoute({
      gpsRoute: ls(manyCoords),
      segmentStarts: [1, 3, 5, 7, 9, 11, 13, 15, 17, 19, 21],
    })
    const same = pt(103.81, 1.35)
    const collapsed = partitionRoute({ gpsRoute: ls([same, same]), segmentStarts: [1] })
    if (
      single.status !== 'ready' ||
      two.status !== 'ready' ||
      many.status !== 'ready' ||
      collapsed.status !== 'ready'
    ) {
      throw new Error('expected ready')
    }

    const { rerender, unmount } = render(<RoutePartsOverview parts={two.parts} />)
    expect(screen.getByText('Start · Part 1')).toBeVisible()
    expect(screen.getByText('Finish · Part 2')).toBeVisible()
    expect(screen.getByText('Start · Part 1')).not.toHaveClass('whitespace-nowrap')
    expect(screen.getByText('Finish · Part 2')).not.toHaveClass('whitespace-nowrap')

    rerender(<RoutePartsOverview parts={many.parts} />)
    expect(screen.getAllByTestId('route-isolated-point')).toHaveLength(2)
    expect(screen.getByText('Start · Part 1')).toBeVisible()
    expect(screen.getByText('Finish · Part 12')).toBeVisible()

    rerender(<RoutePartsOverview parts={collapsed.parts} />)
    expect(screen.getByTestId('route-start-finish-marker')).toBeInTheDocument()
    expect(screen.queryByTestId('route-start-marker')).not.toBeInTheDocument()
    expect(screen.queryByTestId('route-finish-marker')).not.toBeInTheDocument()
    const collapsedLabel = screen.getByText('Start in Part 1, finish in Part 2')
    expect(collapsedLabel).toBeVisible()
    expect(collapsedLabel.parentElement).not.toHaveClass('whitespace-nowrap')
    expect(screen.queryByText(/Start · Part|Finish · Part/)).not.toBeInTheDocument()

    rerender(<RoutePartsOverview parts={single.parts} />)
    expect(screen.getByText('Start')).toHaveClass('whitespace-nowrap')
    expect(screen.getByText('Finish')).toHaveClass('whitespace-nowrap')
    expect(screen.queryByText(/Part 1/)).not.toBeInTheDocument()
    unmount()

    const selected = { number: 2, total: 3 }
    const explorer = render(<RouteExplorer coordinates={PART1} elevations={null} />)
    expect(screen.getByText('Start')).toHaveClass('whitespace-nowrap')
    expect(screen.getByText('Finish')).toHaveClass('whitespace-nowrap')
    expect(screen.queryByText(/Part 1/)).not.toBeInTheDocument()

    explorer.rerender(
      <RouteExplorer coordinates={PART2} elevations={null} partContext={selected} />,
    )
    expect(screen.getByTestId('route-part-badge')).toHaveTextContent('Part 2 of 3')
    expect(screen.getByText('Start')).toBeVisible()
    expect(screen.getByText('Finish')).toBeVisible()
    expect(screen.queryByText(/Start · Part|Finish · Part/)).not.toBeInTheDocument()

    const loop: Pt[] = [PART1[0]!, PART1[1]!, PART1[0]!]
    explorer.rerender(<RouteExplorer coordinates={loop} elevations={null} partContext={selected} />)
    expect(screen.getByText('Start and finish')).toBeVisible()
    expect(screen.queryByText(/Start in Part/)).not.toBeInTheDocument()
  })
})

describe('WorkoutDetail multi-part integration', () => {
  it('renders All parts overview, switches parts with rebased 1500s gap and honest Displayed points, keeps focus, and exports all parts', async () => {
    server.use(
      http.get('/api/dashboard/workouts/7', () =>
        HttpResponse.json(
          makeWorkout({
            route_track_distance_m: [0, 820.2, 1640.4, 1640.4, 2460.7, 3280.9],
            route_summary: { ...makeWorkout().route_summary!, distance_meters: 3280.9 },
          }),
        ),
      ),
      http.get('/api/dashboard/workouts/9', () =>
        HttpResponse.json(
          makeWorkout({
            id: 9,
            route_elevations_m: null,
            route_track_distance_m: [0, 820.2, 1640.4, 1700.0, 2460.7, 3280.9], // gap-inconsistent -> fallback
            route_summary: { ...makeWorkout().route_summary!, distance_meters: 9999.9 },
          }),
        ),
      ),
    )
    let blob: Blob | null = null
    vi.spyOn(URL, 'createObjectURL').mockImplementation(
      (obj) => ((blob = obj as Blob), 'blob:route'),
    )
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})

    const user = userEvent.setup()
    const { rerender } = render(<WorkoutDetail workoutId={7} />)

    const overview = await screen.findByTestId('route-parts-overview')
    expect(screen.getAllByTestId('route-part-stroke')).toHaveLength(2)
    expect(screen.getByText('GPS recorded 2 parts. Choose one to explore.')).toBeVisible()
    expect(within(overview).queryByText('2 parts')).not.toBeInTheDocument()
    expect(screen.getAllByText('All parts · simplified 2D')).toHaveLength(1)

    const allFacts = screen.getByLabelText('GPS route summary (all parts)')
    expect(allFacts).toHaveTextContent(/Displayed points6.*3\.3 km.*10–68 m/)
    expect(allFacts).not.toHaveTextContent('420')
    expect(
      screen.getByText(
        'GPS length uses all recorded points within each part. It skips gaps between parts and can differ from the workout distance.',
      ),
    ).toBeVisible()

    const select = screen.getByLabelText('Route view') as HTMLSelectElement
    await user.selectOptions(select, '1')
    expect(await screen.findByTestId('route-part-badge')).toHaveTextContent('Part 2 of 2')
    expect(select).toHaveFocus()
    expect(screen.queryByText(/GPS recorded 2 parts/)).not.toBeInTheDocument()
    expect(screen.getByLabelText('Part 2 route summary')).toHaveTextContent(
      /Displayed points3.*1\.6 km.*40–68 m/,
    )
    expect(screen.getByText(/Length uses all recorded GPS points in this part/)).toBeVisible()
    expect(screen.queryByText(/workout distance/)).not.toBeInTheDocument()

    const slider = screen.getByRole('slider', { name: 'Route point' }) as HTMLInputElement
    expect([slider.min, slider.max]).toEqual(['0', '20'])
    fireEvent.keyDown(slider, { key: 'End' })
    expect(screen.getByTestId('route-readout')).toHaveTextContent(/0:20 elapsed.*1\.6 km/)
    expect(document.body.textContent).not.toMatch(/25:|1,?500|1,?520|1,?540/)
    expect(screen.queryByTestId('profile-repeated-span')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Expand route' }))
    const dialog = screen.getByRole('dialog', { name: 'Route explorer' })
    expect(within(dialog).getByTestId('route-part-badge')).toHaveTextContent('Part 2 of 2')
    expect(within(dialog).queryByLabelText('Route view')).not.toBeInTheDocument()
    await user.click(within(dialog).getByRole('button', { name: 'Measure' }))
    const dialogSlider = within(dialog).getByRole('slider', { name: 'Route point' })
    expect(dialogSlider).toHaveAttribute(
      'aria-valuetext',
      expect.stringContaining('along the recorded GPX track. Select a second point'),
    )
    fireEvent.keyDown(dialogSlider, { key: 'Home' })
    expect(within(dialog).getByTestId('route-segment-readout')).toHaveTextContent('1.6 km')
    expect(dialogSlider).toHaveAttribute(
      'aria-valuetext',
      expect.stringContaining('1.6 km along the recorded GPX track'),
    )
    expect(dialogSlider.getAttribute('aria-valuetext')).not.toMatch(/sampled|displayed points/i)
    await user.keyboard('{Escape}')

    await user.click(screen.getByRole('button', { name: 'Download GeoJSON' }))
    expect(JSON.parse(await readBlob(blob!))).toEqual({
      type: 'MultiLineString',
      coordinates: [PART1, PART2],
    })

    await user.selectOptions(select, '0')
    expect(screen.getByTestId('route-part-badge')).toHaveTextContent('Part 1 of 2')
    expect(screen.getByTestId('route-readout')).toHaveTextContent(/Point 1 of 3.*0:00 elapsed/)
    await user.selectOptions(select, 'all')
    expect(await screen.findByTestId('route-parts-overview')).toBeInTheDocument()
    expect(select).toHaveFocus()

    // Malformed-present multi-part falls back coherently to displayed chords, never mixing summary 10 km.
    rerender(<WorkoutDetail workoutId={9} />)
    expect(await screen.findByTestId('route-parts-overview')).toBeInTheDocument()
    expect(screen.getByLabelText('GPS route summary (all parts)')).toHaveTextContent(/2\.2 km/)
    expect(screen.queryByText('10 km')).not.toBeInTheDocument()
    expect(
      screen.getByText(
        'GPS length is estimated from the displayed points within each part. It skips gaps between parts and can differ from the workout distance.',
      ),
    ).toBeVisible()
    expect(screen.queryByText(/all recorded points/)).not.toBeInTheDocument()
  })

  it('handles many parts, missing height/time, singleton copy, and malformed starts safely', async () => {
    const coordinates: Pt[] = []
    const starts: number[] = []
    for (let p = 0; p < 11; p += 1) {
      if (p > 0) starts.push(coordinates.length)
      coordinates.push(pt(103.8 + p * 0.004, 1.35), pt(103.8 + p * 0.004 + 0.002, 1.351))
    }
    starts.push(coordinates.length)
    coordinates.push(pt(103.85, 1.355))

    server.use(
      http.get('/api/dashboard/workouts/7', () =>
        HttpResponse.json(
          makeWorkout({
            gps_route: { type: 'LineString', coordinates },
            route_segment_starts: starts,
            route_elevations_m: null,
            route_elapsed_s: null,
            route_summary: null,
          }),
        ),
      ),
      http.get('/api/dashboard/workouts/8', () =>
        HttpResponse.json(makeWorkout({ id: 8, route_segment_starts: [3, 2] })),
      ),
    )

    const user = userEvent.setup()
    const { rerender } = render(<WorkoutDetail workoutId={7} />)
    expect(await screen.findByTestId('route-parts-overview')).toBeInTheDocument()
    expect(screen.getAllByTestId('route-part-stroke')).toHaveLength(11)
    expect(screen.getAllByTestId('route-isolated-point')).toHaveLength(1)
    expect(screen.queryByRole('button', { name: 'Download GeoJSON' })).not.toBeInTheDocument()
    expect(
      screen.getByText('GeoJSON unavailable because one part has only one point.'),
    ).toBeVisible()

    const select = screen.getByLabelText('Route view') as HTMLSelectElement
    expect(select.options).toHaveLength(13)
    await user.selectOptions(select, '11')
    expect(await screen.findByTestId('route-part-badge')).toHaveTextContent('Part 12 of 12')
    expect(screen.getByText('One GPX point with no recorded height.')).toBeVisible()

    rerender(<WorkoutDetail workoutId={8} />)
    expect(await screen.findByText('Route could not be read')).toBeVisible()
    expect(screen.queryByLabelText('Route view')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Download GeoJSON' })).not.toBeInTheDocument()
    expect(screen.getByText('32 min')).toBeVisible()
    expect(screen.getByText('Workout metadata')).toBeVisible()
  })

  it('resets selected part on dataset change and cancels active tour/sections across part switches', async () => {
    const rafQueue = new Map<number, FrameRequestCallback>()
    let nextRafId = 1
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      const id = nextRafId++
      rafQueue.set(id, cb)
      return id
    })
    vi.stubGlobal('cancelAnimationFrame', (id: number) => rafQueue.delete(id))

    const p1 = line(5, 103.8, 0.0036)
    const p2 = line(5, p1[4]![0], 0.0036)
    server.use(
      http.get('/api/dashboard/workouts/7', ({ request }) => {
        const dataset = new URL(request.url).searchParams.get('dataset') ?? 'ds_v1'
        return HttpResponse.json(
          makeWorkout({
            gps_route: { type: 'LineString', coordinates: [...p1, ...p2] },
            route_segment_starts: dataset === 'ds_v1' ? [5] : [3, 6],
            route_elevations_m: [10, 20, 35, 28, 18, 18, 30, 42, 36, 25],
            route_elapsed_s: [0, 60, 120, 180, 240, 1740, 1800, 1860, 1920, 1980],
            resource: { dataset_version_id: dataset },
          }),
        )
      }),
    )

    try {
      const user = userEvent.setup()
      const { rerender } = render(<WorkoutDetail workoutId={7} dataset="ds_v1" />)
      expect(await screen.findByTestId('route-parts-overview')).toBeInTheDocument()

      const select = screen.getByLabelText('Route view') as HTMLSelectElement
      await user.selectOptions(select, '0')
      expect(await screen.findByTestId('route-part-badge')).toHaveTextContent('Part 1 of 2')
      await user.click(screen.getByText('Route sections'))
      await user.click(screen.getByRole('button', { name: 'Play route tour' }))
      expect(rafQueue.size).toBeGreaterThan(0)

      await user.selectOptions(select, '1')
      expect(await screen.findByTestId('route-part-badge')).toHaveTextContent('Part 2 of 2')
      expect(rafQueue.size).toBe(0)
      expect(screen.queryByRole('list', { name: 'Route sections' })).not.toBeInTheDocument()
      expect(screen.queryByTestId('profile-repeated-span')).not.toBeInTheDocument()
      expect(select).toHaveFocus()

      rerender(<WorkoutDetail workoutId={7} dataset="ds_v2" />)
      await waitFor(() => expect(screen.getByTestId('route-parts-overview')).toBeInTheDocument())
      expect((screen.getByLabelText('Route view') as HTMLSelectElement).value).toBe('all')
      expect((screen.getByLabelText('Route view') as HTMLSelectElement).options).toHaveLength(4)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
