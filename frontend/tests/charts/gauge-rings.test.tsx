import { render, screen, within } from '@testing-library/react'
import { GaugeRings } from '@/charts/gauge-rings'

interface DrawnArc {
  radius: number
  start: number
  end: number
  strokeStyle: string
  lineWidth: number
  lineCap: string
}

function stubCanvas2d() {
  const clearRect = vi.fn()
  const frames: DrawnArc[][] = []
  let currentFrame: DrawnArc[] = []
  let strokeStyle = ''
  let lineWidth = 0
  let lineCap = 'butt'
  let pendingArc: { radius: number; start: number; end: number } | null = null

  const ctx = {
    clearRect: vi.fn((...args: number[]) => {
      clearRect(...args)
      currentFrame = []
      frames.push(currentFrame)
    }),
    save: vi.fn(),
    restore: vi.fn(),
    beginPath: vi.fn(),
    arc: vi.fn((_x: number, _y: number, radius: number, start: number, end: number) => {
      pendingArc = { radius, start, end }
    }),
    stroke: vi.fn(() => {
      if (pendingArc) {
        currentFrame.push({ ...pendingArc, strokeStyle, lineWidth, lineCap })
        pendingArc = null
      }
    }),
    get strokeStyle() {
      return strokeStyle
    },
    set strokeStyle(value: string) {
      strokeStyle = value
    },
    get lineWidth() {
      return lineWidth
    },
    set lineWidth(value: number) {
      lineWidth = value
    },
    get lineCap() {
      return lineCap
    },
    set lineCap(value: string) {
      lineCap = value
    },
  }

  vi.stubGlobal('CanvasRenderingContext2D', function CanvasRenderingContext2D() {})
  const getContextSpy = vi
    .spyOn(HTMLCanvasElement.prototype, 'getContext')
    .mockReturnValue(ctx as unknown as CanvasRenderingContext2D)

  return { clearRect, frames, getContextSpy }
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const RING_LABELS = ['Energy', 'Exercise', 'Stand'] as const
type RingLabelName = (typeof RING_LABELS)[number]

function expectRingReading(label: RingLabelName, visible: string, spoken: string | null = null) {
  const dd = screen.getByText(label).nextElementSibling as HTMLElement
  const visual = dd.querySelector<HTMLElement>(':scope > span[aria-hidden="true"]')
  const accessible = dd.querySelector<HTMLElement>(':scope > span.sr-only')
  expect(visual).not.toBeNull()
  expect(visual).toBeVisible()
  expect(visual).toHaveAttribute('aria-hidden', 'true')
  expect(visual!.textContent).toBe(visible)
  expect(visual!.children).toHaveLength(2)
  expect(accessible).not.toBeNull()
  expect(accessible).toHaveClass('sr-only')
  expect(accessible!.textContent).toBe(spoken ?? visible)
  return { dd, visual: visual!, accessible: accessible! }
}

describe('GaugeRings', () => {
  it('renders authoritative ring readings and positive-dimension canvas quietly without 2D canvas support', () => {
    const { container, rerender } = render(
      <GaugeRings
        energy={{ current: 2345.67, goal: 2500 }}
        exercise={{ current: 0, goal: 30 }}
        stand={{ current: null, goal: null }}
      />,
    )

    expectRingReading('Energy', '2,346 / 2,500 kJ')
    expectRingReading('Exercise', '0 / 30 min')
    expectRingReading('Stand', '— / — h', 'unavailable, goal unavailable')
    expect(screen.getByText('Recorded / goal · A dash means unavailable.')).toBeVisible()

    const list = screen.getByLabelText('Activity ring readings')
    expect(within(list).getByText('Energy')).toBeVisible()
    expect(within(list).getByText('Exercise')).toBeVisible()
    expect(within(list).getByText('Stand')).toBeVisible()

    const canvas = container.querySelector('canvas')
    expect(canvas).toBeTruthy()
    expect(canvas!.width).toBeGreaterThan(0)
    expect(canvas!.height).toBeGreaterThan(0)
    expect(canvas!.closest('[aria-hidden="true"]')).toBeTruthy()

    // Omit the dash explainer when every ring has a finite reading and goal
    rerender(
      <GaugeRings
        energy={{ current: 2400, goal: 2500 }}
        exercise={{ current: 30, goal: 30 }}
        stand={{ current: 11, goal: 12 }}
      />,
    )
    expect(screen.getByText('Recorded / goal')).toBeVisible()
    expect(screen.queryByText(/A dash means unavailable/)).not.toBeInTheDocument()
  })

  it('falls back quietly when 2D context returns null', () => {
    vi.stubGlobal('CanvasRenderingContext2D', function CanvasRenderingContext2D() {})
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)

    render(
      <GaugeRings
        energy={{ current: 1800, goal: 2500 }}
        exercise={{ current: 20, goal: 30 }}
        stand={{ current: 10, goal: 12 }}
      />,
    )

    expectRingReading('Energy', '1,800 / 2,500 kJ')
    expectRingReading('Exercise', '20 / 30 min')
    expectRingReading('Stand', '10 / 12 h')
  })

  it('draws concentric tracks, distinguishes known zero from unknown, and keeps near-goal partial rings visibly open', () => {
    const { clearRect, frames } = stubCanvas2d()

    render(
      <GaugeRings
        energy={{ current: 2400, goal: 2500 }}
        exercise={{ current: 0, goal: 30 }}
        stand={{ current: 11, goal: 12 }}
      />,
    )

    expect(clearRect).toHaveBeenCalledTimes(1)
    const frame = frames.at(-1)!
    // 3 tracks + 2 progress arcs (Energy 96%, Stand 11/12; Exercise is known 0)
    expect(frame).toHaveLength(5)

    const [energyTrack, energyArc, exerciseTrack, standTrack, standArc] = frame
    expect(energyTrack!.radius).toBeGreaterThan(exerciseTrack!.radius)
    expect(exerciseTrack!.radius).toBeGreaterThan(standTrack!.radius)

    // Round caps on partial rings must not close the remaining gap for 96% energy or 11/12 stand
    for (const [arc, expectedMinGap] of [
      [energyArc!, 0.2],
      [standArc!, 0.45],
    ] as const) {
      expect(arc.lineCap).toBe('round')
      const capAngle = Math.asin(arc.lineWidth / (2 * arc.radius))
      const visualCoverage = arc.end - arc.start + 2 * capAngle
      expect(Math.PI * 2 - visualCoverage).toBeGreaterThan(expectedMinGap)
    }
  })

  it('handles over-goal, zero-goal, and missing values truthfully and clears previous arcs on redraw', () => {
    const { clearRect, frames } = stubCanvas2d()

    const { rerender } = render(
      <GaugeRings
        energy={{ current: 3200, goal: 2500 }}
        exercise={{ current: 20, goal: 0 }}
        stand={{ current: null, goal: 12 }}
      />,
    )

    expectRingReading('Energy', '3,200 / 2,500 kJ')
    expectRingReading('Exercise', '20 / 0 min')
    expectRingReading('Stand', '— / 12 h', 'unavailable, goal 12 h')
    expect(screen.getByText('Recorded / goal · A dash means unavailable.')).toBeVisible()

    const firstFrame = frames.at(-1)!
    // Over-goal Energy closes at full circle; zero-goal Exercise and missing Stand draw tracks only
    expect(firstFrame).toHaveLength(4)
    const [energyTrack, energyArc, exerciseUnknownTrack, standUnknownTrack] = firstFrame
    expect(energyArc!.end - energyArc!.start).toBeCloseTo(Math.PI * 2)
    expect(exerciseUnknownTrack!.strokeStyle).toBe(standUnknownTrack!.strokeStyle)
    expect(energyTrack!.strokeStyle).not.toBe(standUnknownTrack!.strokeStyle)

    // Switch to missing Energy, known-zero Exercise, and full Stand -> clears stale Energy arc
    rerender(
      <GaugeRings
        energy={{ current: null, goal: 2500 }}
        exercise={{ current: 0, goal: 30 }}
        stand={{ current: 12, goal: 12 }}
      />,
    )

    expect(clearRect).toHaveBeenCalledTimes(2)
    const secondFrame = frames.at(-1)!
    // 3 tracks + 1 progress arc (Stand 12/12 only; Energy & Exercise have no progress arc)
    expect(secondFrame).toHaveLength(4)
    const [energyMissingTrack, exerciseZeroTrack, standFullTrack, standFullArc] = secondFrame
    expect(energyMissingTrack!.strokeStyle).toBe(standUnknownTrack!.strokeStyle)
    expect(exerciseZeroTrack!.strokeStyle).not.toBe(energyMissingTrack!.strokeStyle)
    expect(standFullArc!.radius).toBe(standFullTrack!.radius)
    expect(standFullArc!.end - standFullArc!.start).toBeCloseTo(Math.PI * 2)
    expectRingReading('Energy', '— / 2,500 kJ', 'unavailable, goal 2,500 kJ')
    expectRingReading('Exercise', '0 / 30 min')
    expectRingReading('Stand', '12 / 12 h')
  })

  it('keeps missing, partial-goal, zero, and zero-goal energy free of spurious progress', () => {
    const { frames } = stubCanvas2d()
    const other = { exercise: { current: 20, goal: 30 }, stand: { current: 9, goal: 12 } }
    const { rerender } = render(<GaugeRings energy={{ current: null, goal: null }} {...other} />)

    const unknownTrack = frames.at(-1)![0]!.strokeStyle
    expectRingReading('Energy', '— / — kJ', 'unavailable, goal unavailable')
    expect(screen.getByText('Recorded / goal · A dash means unavailable.')).toBeVisible()
    expect(frames.at(-1)!).toHaveLength(5)

    for (const [energy, label, spoken, hasDash, tintedTrack] of [
      [{ current: 0, goal: 2092 }, '0 / 2,092 kJ', null, false, true],
      [{ current: 2092, goal: null }, '2,092 / — kJ', '2,092 kJ, goal unavailable', true, false],
      [{ current: 0, goal: 0 }, '0 / 0 kJ', null, false, false],
    ] as const) {
      rerender(<GaugeRings energy={energy} {...other} />)
      expectRingReading('Energy', label, spoken)
      expect(
        screen.getByText(
          hasDash ? 'Recorded / goal · A dash means unavailable.' : 'Recorded / goal',
        ),
      ).toBeVisible()
      expect(frames.at(-1)!).toHaveLength(5)
      if (tintedTrack) {
        expect(frames.at(-1)![0]!.strokeStyle).not.toBe(unknownTrack)
      } else {
        expect(frames.at(-1)![0]!.strokeStyle).toBe(unknownTrack)
      }
    }
  })

  it('avoids false zero or false completion on rounded energy and clears cues on date changes', () => {
    const { frames } = stubCanvas2d()
    const other = { exercise: { current: 25, goal: 30 }, stand: { current: 10, goal: 12 } }
    const { rerender } = render(<GaugeRings energy={{ current: 0.4184, goal: 2500 }} {...other} />)

    // Sub-1 kJ positive energy reads <1 with accessible wording and draws a progress arc
    expectRingReading('Energy', '<1 / 2,500 kJ', 'less than 1 of 2,500 kJ')
    expect(screen.queryByText('Below goal')).not.toBeInTheDocument()
    expect(frames.at(-1)!).toHaveLength(6)
    expectRingReading('Exercise', '25 / 30 min')
    expectRingReading('Stand', '10 / 12 h')

    // Actual zero against sub-1 kJ goal keeps 0 distinct from <1 without progress arc
    rerender(<GaugeRings energy={{ current: 0, goal: 0.4184 }} {...other} />)
    expectRingReading('Energy', '0 / <1 kJ', '0 of less than 1 kJ')
    expect(screen.queryByText('Below goal')).not.toBeInTheDocument()
    expect(frames.at(-1)!).toHaveLength(5)

    // Sub-1 kJ with missing goal shows <1 / — without percentage or Below goal
    rerender(<GaugeRings energy={{ current: 0.4184, goal: null }} {...other} />)
    expectRingReading('Energy', '<1 / — kJ', 'less than 1 kJ, goal unavailable')
    expect(screen.queryByText('Below goal')).not.toBeInTheDocument()
    expect(frames.at(-1)!).toHaveLength(5)

    // Unequal positive readings with equal rounded display show Below goal and open ring
    for (const [energy, label, spoken] of [
      [{ current: 0.2, goal: 0.4 }, '<1 / <1 kJ', 'less than 1 of less than 1 kJ'],
      [{ current: 2499.6, goal: 2500 }, '2,500 / 2,500 kJ', null],
      [{ current: 2510.35816, goal: 2510.4 }, '2,510 / 2,510 kJ', null],
    ] as const) {
      rerender(<GaugeRings energy={energy} {...other} />)
      expectRingReading('Energy', label, spoken)
      expect(screen.getByText('Below goal')).toBeVisible()
      const energyArc = frames.at(-1)![1]!
      const capAngle = Math.asin(energyArc.lineWidth / (2 * energyArc.radius))
      expect(Math.PI * 2 - (energyArc.end - energyArc.start + 2 * capAngle)).toBeGreaterThan(0.15)
    }

    // Switching to exact-met days clears Below goal and closes the energy ring
    for (const [energy, label, spoken] of [
      [{ current: 2510.4, goal: 2510.4 }, '2,510 / 2,510 kJ', null],
      [{ current: 0.4, goal: 0.4 }, '<1 / <1 kJ', 'less than 1 of less than 1 kJ'],
    ] as const) {
      rerender(<GaugeRings energy={energy} {...other} />)
      expectRingReading('Energy', label, spoken)
      expect(screen.queryByText('Below goal')).not.toBeInTheDocument()
      const metArc = frames.at(-1)![1]!
      expect(metArc.end - metArc.start).toBeCloseTo(Math.PI * 2)
    }

    // Switching to an exact-zero day clears <1 and spoken sub-unit text
    rerender(<GaugeRings energy={{ current: 0, goal: 2500 }} {...other} />)
    expectRingReading('Energy', '0 / 2,500 kJ')
    expect(screen.queryByText(/less than 1/)).not.toBeInTheDocument()
    expect(screen.queryByText('Below goal')).not.toBeInTheDocument()
    expect(frames.at(-1)!).toHaveLength(5)
  })

  const ddOf = (i: number) =>
    within(screen.getByText(RING_LABELS[i]!).nextElementSibling as HTMLElement)
  const pair = (r: readonly [number, number, ...unknown[]]) => ({ current: r[0], goal: r[1] })

  it.each([
    ...([0.02, 0.5, 0.99] as const).map(
      (v) =>
        [
          `positive subunit ${v}`,
          [v, 2500, '<1 / 2,500 kJ', 'less than 1 of 2,500 kJ', null, false],
          [v, 30, '<1 / 30 min', 'less than 1 of 30 min', null, false],
          [v, 12, '<1 / 12 h', 'less than 1 of 12 h', null, false],
        ] as const,
    ),
    [
      'mixed rounded above/below/exact',
      [2500.2, 2500, '2,500 / 2,500 kJ', null, 'Above goal', true],
      [29.6, 30, '30 / 30 min', null, 'Below goal', false],
      [12, 12, '12 / 12 h', null, null, true],
    ],
    [
      'exact 30/30 and ordinary values',
      [3200, 2500, '3,200 / 2,500 kJ', null, null, true],
      [30, 30, '30 / 30 min', null, null, true],
      [10, 12, '10 / 12 h', null, null, false],
    ],
    [
      'mixed 0.45/0.4 vs 0.2/0.4 and 30.2/30',
      [0.45, 0.4, '<1 / <1 kJ', 'less than 1 of less than 1 kJ', 'Above goal', true],
      [30.2, 30, '30 / 30 min', null, 'Above goal', true],
      [0.2, 0.4, '<1 / <1 h', 'less than 1 of less than 1 h', 'Below goal', false],
    ],
  ] as const)('scopes labels, notes, and arcs per row (%s)', (_case, e, ex, s) => {
    const { frames } = stubCanvas2d()
    render(<GaugeRings energy={pair(e)} exercise={pair(ex)} stand={pair(s)} />)
    const frame = frames.at(-1)!
    expect(frame).toHaveLength(6)
    ;([e, ex, s] as const).forEach(([, , text, spoken, note, closed], i) => {
      expectRingReading(RING_LABELS[i]!, text, spoken)
      const dd = ddOf(i)
      expect(dd.queryByText(/Below goal|Above goal/)?.textContent ?? null).toBe(note)
      const arc = frame[i * 2 + 1]!
      if (closed) expect(arc.end - arc.start).toBeCloseTo(Math.PI * 2)
      else {
        expect(arc.lineCap).toBe('round')
        const cap = Math.asin(arc.lineWidth / (2 * arc.radius))
        expect(Math.PI * 2 - (arc.end - arc.start + 2 * cap)).toBeGreaterThan(0.15)
      }
    })
  })

  it.each([
    [
      'invalid counterparts',
      [-5, 2500, '— / 2,500 kJ', 'unavailable, goal 2,500 kJ', false],
      [20, -30, '20 / — min', '20 min, goal unavailable', false],
      [NaN, Infinity, '— / — h', 'unavailable, goal unavailable', false],
    ],
    [
      'sub-unit negative, 0/0, and -0',
      [-0.2, 2500, '— / 2,500 kJ', 'unavailable, goal 2,500 kJ', false],
      [0, 0, '0 / 0 min', null, false],
      [-0, 12, '0 / 12 h', null, true],
    ],
  ] as const)('handles %s without arcs', (_case, e, ex, s) => {
    const { frames } = stubCanvas2d()
    render(<GaugeRings energy={pair(e)} exercise={pair(ex)} stand={pair(s)} />)
    const tracks = frames.at(-1)!
    expect(tracks).toHaveLength(3)
    ;([e, ex, s] as const).forEach(([, , text, spoken, tinted], i) => {
      expectRingReading(RING_LABELS[i]!, text, spoken)
      expect(tracks[i]!.strokeStyle === tracks[0]!.strokeStyle).toBe(!tinted)
    })
    expect(screen.getByText('Recorded / goal · A dash means unavailable.')).toBeVisible()
    expect(screen.queryByText(/Below goal|Above goal|-0/)).toBeNull()
  })

  it('exposes CSS grid hooks without width estimates for contrast, notes, and long values', () => {
    const { container, rerender } = render(
      <GaugeRings
        energy={{ current: 2400, goal: 2500 }}
        exercise={{ current: 30, goal: 30 }}
        stand={{ current: 11, goal: 12 }}
      />,
    )

    const panel = container.querySelector<HTMLElement>('.tti-rings-panel')
    const layout = container.querySelector<HTMLElement>('.tti-rings-layout')
    const readings = container.querySelector<HTMLElement>('.tti-rings-readings')
    const grid = container.querySelector<HTMLElement>('.tti-rings-grid')
    const list = screen.getByLabelText('Activity ring readings')
    expect(panel).not.toBeNull()
    expect(layout).not.toBeNull()
    expect(readings).not.toBeNull()
    expect(grid).not.toBeNull()
    expect(readings!.contains(grid)).toBe(true)
    expect(grid!.contains(list)).toBe(true)
    expect(panel).not.toHaveAttribute('data-align-slash')
    expect(panel!.style.getPropertyValue('--tti-ring-denom-w')).toBe('')
    expect(layout).not.toHaveClass('lg:flex-col')
    expect(list).toHaveClass('tti-rings-list')
    expect(list.querySelectorAll('.tti-ring-row')).toHaveLength(3)
    expect(list.querySelectorAll('dt.tti-ring-label')).toHaveLength(3)
    expect(list.querySelectorAll('dd.tti-ring-dd')).toHaveLength(3)

    const energy = expectRingReading('Energy', '2,400 / 2,500 kJ')
    expectRingReading('Exercise', '30 / 30 min')
    expectRingReading('Stand', '11 / 12 h')

    const currentSpan = energy.visual.children[0] as HTMLElement
    const denomSpan = energy.visual.children[1] as HTMLElement
    expect(currentSpan).toHaveClass('tti-ring-current', 'font-semibold')
    expect(denomSpan).toHaveClass('tti-ring-denom', 'font-normal')
    expect(energy.visual).toHaveClass('tti-ring-value', 'text-right')

    const accessibleCaption = screen.getByText('Recorded / goal')
    const caption = accessibleCaption.closest('p')
    expect(caption).not.toBeNull()
    expect(grid!.contains(caption)).toBe(true)
    expect(caption).toHaveClass('tti-rings-caption', 'tti-rings-caption-aligned', 'text-right')
    expect(accessibleCaption).toHaveClass('sr-only', 'select-none')
    const captionVisual = caption!.querySelector<HTMLElement>(':scope > span[aria-hidden="true"]')
    expect(captionVisual).not.toBeNull()
    expect(captionVisual).toBeVisible()
    expect(captionVisual).toHaveClass('tti-rings-caption-visual')
    expect(captionVisual!.textContent).toBe('Recorded / goal')
    expect(captionVisual!.children).toHaveLength(2)
    const captionRecorded = captionVisual!.children[0] as HTMLElement
    const captionGoal = captionVisual!.children[1] as HTMLElement
    expect(captionRecorded).toHaveClass('tti-rings-caption-recorded')
    expect(captionRecorded.textContent).toBe('Recorded')
    expect(captionGoal).toHaveClass('tti-rings-caption-goal')
    expect(captionGoal.textContent).toBe(' / goal')

    rerender(
      <GaugeRings
        energy={{ current: 1234567, goal: 2500000 }}
        exercise={{ current: 29.6, goal: 30 }}
        stand={{ current: null, goal: 12 }}
      />,
    )

    expectRingReading('Energy', '1,234,567 / 2,500,000 kJ')
    expectRingReading('Exercise', '30 / 30 min')
    expectRingReading('Stand', '— / 12 h', 'unavailable, goal 12 h')
    expect(screen.getByText('Below goal')).toHaveClass('tti-ring-note')
    const missingCaption = screen.getByText('Recorded / goal · A dash means unavailable.')
    expect(missingCaption).toHaveClass('tti-rings-caption', 'text-right')
    expect(missingCaption).not.toHaveClass('tti-rings-caption-aligned')
    expect(missingCaption.querySelector('.tti-rings-caption-visual')).toBeNull()
  })
})
