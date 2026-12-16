import { memo, useEffect, useRef } from 'react'
import { formatNumber } from '@/lib/format'

interface RingMetric {
  current: number | null
  goal: number | null
}

interface GaugeRingsProps {
  energy: RingMetric
  exercise: RingMetric
  stand: RingMetric
}

const CANVAS_SIZE = 360
const CENTER = CANVAS_SIZE / 2
const STROKE_WIDTH = 30
const RING_GAP = 12
const OUTER_RADIUS = CENTER - STROKE_WIDTH / 2 - 4
const MIN_PARTIAL_GAP_RAD = 0.18
const MIN_DOT_SWEEP_RAD = 0.001
const UNKNOWN_TRACK_COLOR = '#efefeb'

const RING_SPECS = [
  { color: '#f43f5e', track: '#fde7ec' },
  { color: '#16b364', track: '#e2f7ec' },
  { color: '#1d9bf0', track: '#e2f1fe' },
] as const

function getCanvasContext(canvas: HTMLCanvasElement): CanvasRenderingContext2D | null {
  if (typeof CanvasRenderingContext2D === 'undefined' || typeof canvas.getContext !== 'function') {
    return null
  }
  try {
    return canvas.getContext('2d')
  } catch {
    return null
  }
}

function drawRings(
  ctx: CanvasRenderingContext2D,
  progresses: readonly [number | null, number | null, number | null],
): void {
  ctx.clearRect(0, 0, CANVAS_SIZE, CANVAS_SIZE)
  ctx.save()

  RING_SPECS.forEach((spec, index) => {
    const radius = OUTER_RADIUS - index * (STROKE_WIDTH + RING_GAP)
    const progress = progresses[index] ?? null

    ctx.beginPath()
    ctx.arc(CENTER, CENTER, radius, 0, Math.PI * 2)
    ctx.strokeStyle = progress === null ? UNKNOWN_TRACK_COLOR : spec.track
    ctx.lineWidth = STROKE_WIDTH
    ctx.lineCap = 'butt'
    ctx.stroke()

    if (progress === null || progress <= 0) return

    ctx.beginPath()
    ctx.strokeStyle = spec.color
    ctx.lineWidth = STROKE_WIDTH

    if (progress >= 100) {
      ctx.arc(CENTER, CENTER, radius, 0, Math.PI * 2)
      ctx.lineCap = 'butt'
    } else {
      // Inset semicircular round caps so partial rings start at 12 o'clock and
      // preserve a visible gap even near goal (e.g. 96% energy or 11/12 stand).
      const capAngle = Math.asin(Math.min(0.99, STROKE_WIDTH / (2 * radius)))
      const rawSweep = Math.PI * 2 * (progress / 100)
      const visualSweep = Math.min(rawSweep, Math.PI * 2 - MIN_PARTIAL_GAP_RAD)
      const startAngle = -Math.PI / 2 + capAngle
      const endAngle = startAngle + Math.max(MIN_DOT_SWEEP_RAD, visualSweep - 2 * capAngle)
      ctx.arc(CENTER, CENTER, radius, startAngle, endAngle)
      ctx.lineCap = 'round'
    }
    ctx.stroke()
  })

  ctx.restore()
}

function areRingPropsEqual(prev: GaugeRingsProps, next: GaugeRingsProps): boolean {
  return (
    Object.is(prev.energy.current, next.energy.current) &&
    Object.is(prev.energy.goal, next.energy.goal) &&
    Object.is(prev.exercise.current, next.exercise.current) &&
    Object.is(prev.exercise.goal, next.exercise.goal) &&
    Object.is(prev.stand.current, next.stand.current) &&
    Object.is(prev.stand.goal, next.stand.goal)
  )
}

/** Concentric activity rings rendered on a lightweight native canvas (R1-04).
 * Memoized on the six ring primitives so fresh parent object literals don't
 * force unnecessary redraws. */
export const GaugeRings = memo(function GaugeRings({ energy, exercise, stand }: GaugeRingsProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const energyProgress = getRingProgress(energy)
  const exerciseProgress = getRingProgress(exercise)
  const standProgress = getRingProgress(stand)

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = getCanvasContext(canvas)
    if (!ctx) return
    drawRings(ctx, [energyProgress, exerciseProgress, standProgress])
  }, [energyProgress, exerciseProgress, standProgress])

  const hasMissingReading =
    !isValidRingValue(energy.current) ||
    !isValidRingValue(energy.goal) ||
    !isValidRingValue(exercise.current) ||
    !isValidRingValue(exercise.goal) ||
    !isValidRingValue(stand.current) ||
    !isValidRingValue(stand.goal)

  const energyDisplay = fmtRingDisplay(energy, 'kJ')
  const exerciseDisplay = fmtRingDisplay(exercise, 'min')
  const standDisplay = fmtRingDisplay(stand, 'h')

  return (
    <div className="tti-rings-panel flex min-w-0 w-full flex-1 flex-col justify-center">
      <div className="tti-rings-layout flex min-w-0 flex-wrap items-center justify-center gap-x-4 gap-y-2.5 sm:gap-x-5">
        <canvas
          ref={canvasRef}
          width={CANVAS_SIZE}
          height={CANVAS_SIZE}
          aria-hidden="true"
          className="tti-rings-canvas size-[104px] shrink-0"
        />
        <div className="tti-rings-readings min-w-[min(10.5rem,100%)] flex-1">
          <div className="tti-rings-grid">
            <dl
              aria-label="Activity ring readings"
              className="tti-rings-list divide-y divide-black/[0.06] text-[0.8125rem] sm:text-sm"
            >
              <RingLabel
                color={RING_SPECS[0].color}
                label="Energy"
                display={energyDisplay}
                unknown={isUnknown(energy)}
              />
              <RingLabel
                color={RING_SPECS[1].color}
                label="Exercise"
                display={exerciseDisplay}
                unknown={isUnknown(exercise)}
              />
              <RingLabel
                color={RING_SPECS[2].color}
                label="Stand"
                display={standDisplay}
                unknown={isUnknown(stand)}
              />
            </dl>
            <p
              className={`tti-rings-caption relative mt-1.5 text-right text-xs leading-[1.333] text-[#606865] sm:mt-2${
                hasMissingReading ? '' : ' tti-rings-caption-aligned'
              }`}
            >
              {hasMissingReading ? (
                'Recorded / goal · A dash means unavailable.'
              ) : (
                <>
                  <span aria-hidden="true" className="tti-rings-caption-visual">
                    <span className="tti-rings-caption-recorded">Recorded</span>
                    <span className="tti-rings-caption-goal"> / goal</span>
                  </span>
                  <span className="sr-only select-none">Recorded / goal</span>
                </>
              )}
            </p>
          </div>
        </div>
      </div>
    </div>
  )
}, areRingPropsEqual)

interface RingDisplay {
  current: string
  denominator: string
  accessibleValue?: string
  note?: string
}

function RingLabel({
  color,
  label,
  display,
  unknown,
}: {
  color: string
  label: string
  display: RingDisplay
  unknown: boolean
}) {
  const combinedValue = `${display.current}${display.denominator}`
  const valueContent = (
    <>
      <span
        className={`tti-ring-current ${
          unknown
            ? 'text-[0.9375rem] font-medium text-[#606865]'
            : 'text-[0.9375rem] font-semibold tracking-[-0.015em] text-[#171917] sm:text-base'
        }`}
      >
        {display.current}
      </span>
      <span className="tti-ring-denom text-xs font-normal text-[#606865] sm:text-[0.8125rem]">
        {display.denominator}
      </span>
    </>
  )
  return (
    <div className="tti-ring-row flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 py-[7px] first:pt-0.5 last:pb-0.5">
      <dt className="tti-ring-label flex min-w-0 items-center gap-2 text-[0.8125rem] font-medium text-[#4a514e] sm:text-sm">
        <span
          aria-hidden="true"
          className="h-3.5 w-[3.5px] shrink-0 rounded-full"
          style={{ backgroundColor: color }}
        />
        {label}
      </dt>
      <dd
        className={`tti-ring-dd ml-auto flex min-w-0 max-w-full flex-col items-end text-right [overflow-wrap:anywhere] ${
          unknown ? 'text-[#606865]' : 'text-[#171917]'
        }`}
      >
        <span aria-hidden="true" className="tti-ring-value text-right tabular-nums leading-snug">
          {valueContent}
        </span>
        <span className="sr-only select-none">{display.accessibleValue ?? combinedValue}</span>
        {display.note ? (
          <>
            {' '}
            <span className="tti-ring-note text-[0.75rem] font-medium leading-tight text-[#5c6360]">
              {display.note}
            </span>
          </>
        ) : null}
      </dd>
    </div>
  )
}

function isValidRingValue(value: number | null): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function isUnknown(ring: RingMetric): boolean {
  return !isValidRingValue(ring.current) && !isValidRingValue(ring.goal)
}

function getRingProgress(ring: RingMetric): number | null {
  if (!isValidRingValue(ring.current) || !isValidRingValue(ring.goal) || ring.goal <= 0) {
    return null
  }
  if (ring.current === 0) return 0
  if (ring.current >= ring.goal) return 100
  return Math.max(1e-6, Math.min(99.9999, (ring.current / ring.goal) * 100))
}

function formatRingPart(value: number | null): {
  display: string
  spoken: string
  subUnit: boolean
  valid: boolean
} {
  if (!isValidRingValue(value)) {
    return { display: '—', spoken: 'unavailable', subUnit: false, valid: false }
  }
  if (value === 0) {
    return { display: '0', spoken: '0', subUnit: false, valid: true }
  }
  if (value < 1) {
    return { display: '<1', spoken: 'less than 1', subUnit: true, valid: true }
  }
  const formatted = formatNumber(value)
  return { display: formatted, spoken: formatted, subUnit: false, valid: true }
}

function fmtRingDisplay(ring: RingMetric, unit: string): RingDisplay {
  const current = formatRingPart(ring.current)
  const goal = formatRingPart(ring.goal)
  const denominator = ` / ${goal.display} ${unit}`

  let note: 'Below goal' | 'Above goal' | undefined
  if (
    isValidRingValue(ring.current) &&
    isValidRingValue(ring.goal) &&
    ring.goal > 0 &&
    current.display === goal.display
  ) {
    if (ring.current < ring.goal) {
      note = 'Below goal'
    } else if (ring.current > ring.goal) {
      note = 'Above goal'
    }
  }

  let accessibleValue: string | undefined
  if (current.subUnit || goal.subUnit || !current.valid || !goal.valid) {
    if (!current.valid && !goal.valid) {
      accessibleValue = 'unavailable, goal unavailable'
    } else if (!goal.valid) {
      accessibleValue = `${current.spoken} ${unit}, goal unavailable`
    } else if (!current.valid) {
      accessibleValue = `unavailable, goal ${goal.spoken} ${unit}`
    } else {
      accessibleValue = `${current.spoken} of ${goal.spoken} ${unit}`
    }
  }

  return {
    current: current.display,
    denominator,
    ...(accessibleValue ? { accessibleValue } : {}),
    ...(note ? { note } : {}),
  }
}
