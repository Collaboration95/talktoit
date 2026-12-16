import { useId, useMemo, useRef } from 'react'
import { formatNumber } from '@/lib/format'
import { fmtCoord } from './route-format'
import {
  RouteEndpointLegend,
  RouteEndpointMarkers,
  RouteInstrumentBar,
  RouteSvgBackdrop,
} from './route-hud'
import type { RoutePart } from './route-parts'
import {
  projectRouteOverview,
  VIEWBOX_HEIGHT,
  VIEWBOX_WIDTH,
  type ScreenPoint,
} from './route-projection'

export interface RoutePartsOverviewProps {
  readonly parts: readonly RoutePart[]
}

export default function RoutePartsOverview({ parts }: RoutePartsOverviewProps) {
  const id = useId()
  const svgRef = useRef<SVGSVGElement | null>(null)

  const scene = useMemo(() => {
    const overview = projectRouteOverview(parts)
    if (!overview) return null
    const strokes: { key: number; points: string }[] = []
    const dots: { key: number; point: ScreenPoint }[] = []

    overview.partScreens.forEach((pts, key) => {
      const first = pts[0]
      if (!first) return
      if (pts.length >= 2 && pts.some((p) => Math.hypot(p.x - first.x, p.y - first.y) > 1e-9)) {
        strokes.push({ key, points: pts.map((p) => `${fmtCoord(p.x)},${fmtCoord(p.y)}`).join(' ') })
      } else {
        dots.push({ key, point: first })
      }
    })
    return { overview, strokes, dots }
  }, [parts])

  if (!scene) return <p className="text-sm text-slate-600">No route available</p>

  const { overview, strokes, dots } = scene
  return (
    <section
      aria-label="Route overview"
      data-testid="route-parts-overview"
      className="overflow-hidden rounded-2xl border border-slate-800/90 bg-slate-950 text-white shadow-sm"
    >
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 border-b border-slate-800/80 px-2.5 py-2 text-xs font-medium leading-tight tabular-nums text-slate-200 sm:gap-x-3 sm:px-4">
        <RouteEndpointLegend
          combinedEndpoints={overview.combinedEndpoints}
          partCount={parts.length}
        />
      </div>

      <div className="aspect-[9/5] overflow-hidden bg-slate-950 sm:aspect-[40/17]">
        <svg
          ref={svgRef}
          role="img"
          aria-label={`Overhead overview of ${formatNumber(parts.length)} parts, north up`}
          viewBox={`0 0 ${VIEWBOX_WIDTH} ${VIEWBOX_HEIGHT}`}
          preserveAspectRatio="xMidYMid meet"
          className="block h-full w-full select-none"
        >
          <RouteSvgBackdrop id={id} />
          {strokes.map(({ key, points }) => (
            <g
              key={key}
              data-testid="route-part-stroke"
              fill="none"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <polyline points={points} stroke="#030d19" strokeWidth="8.5" />
              <polyline
                points={points}
                stroke={`url(#${id}trail)`}
                strokeOpacity="0.22"
                strokeWidth="7.5"
              />
              <polyline points={points} stroke={`url(#${id}trail)`} strokeWidth="3.4" />
            </g>
          ))}
          {dots.map(({ key, point }) => (
            <circle
              key={key}
              data-testid="route-isolated-point"
              cx={fmtCoord(point.x)}
              cy={fmtCoord(point.y)}
              r="4.5"
              fill="#2dd4bf"
              stroke="#04101d"
              strokeWidth="2"
            />
          ))}
          <RouteEndpointMarkers
            start={overview.startPoint}
            end={overview.endPoint}
            combinedEndpoints={overview.combinedEndpoints}
          />
        </svg>
      </div>

      <RouteInstrumentBar
        svgRef={svgRef}
        measureKey={overview}
        viewBoxWidth={VIEWBOX_WIDTH}
        viewBoxHeight={VIEWBOX_HEIGHT}
        scale={overview.scale}
        distance={overview.spatialSpan}
        center={<span className="text-[11px] font-medium text-slate-300">North up</span>}
      />
    </section>
  )
}
