import { fmtCoord } from './route-format'
import type { ScreenPoint } from './route-projection'

const EPS = 1e-9
const cut = (a: ScreenPoint, dx: number, dy: number, t: number) =>
  `${fmtCoord(a.x + t * dx)},${fmtCoord(a.y + t * dy)}`

/**
 * Walk sorted, merged gaps once. Explicit subpaths keep the same breaks in the
 * full route and every traced prefix, including when the cursor is inside a gap.
 */
export function buildTrailPath(
  screen: readonly ScreenPoint[],
  tokens: readonly string[],
  gaps: readonly (readonly [number, number])[],
): { full: string; ends: number[] } {
  const n = Math.min(screen.length, tokens.length)
  if (n < 2) return { full: '', ends: n === 1 ? [0] : [] }

  const parts: string[] = []
  const ends: number[] = [0]
  let outLen = 0
  let arc = 0
  let g = 0
  let open = false

  for (let i = 1; i < n; i += 1) {
    const a = screen[i - 1]!
    const b = screen[i]!
    const dx = b.x - a.x
    const dy = b.y - a.y
    const len = Math.hypot(dx, dy)
    if (!Number.isFinite(len) || len <= EPS) {
      if (Number.isFinite(len)) arc += len
      else open = false
      ends.push(outLen)
      continue
    }

    const segStart = arc
    const segEnd = segStart + len
    arc = segEnd
    let pos = segStart
    const at = (s: number) => cut(a, dx, dy, (s - segStart) / len)
    const push = (to: string) => {
      const s = open ? `L${to}` : `M${pos === segStart ? tokens[i - 1]! : at(pos)}L${to}`
      parts.push(s)
      outLen += s.length
      open = true
    }

    while (g < gaps.length) {
      const [gStart, gEnd] = gaps[g]!
      if (gEnd > pos + EPS && gEnd > gStart + EPS) {
        if (gStart >= segEnd - EPS) break
        if (gStart > pos + EPS) push(at(gStart))
        pos = Math.min(segEnd, gEnd)
        open = false
        if (gEnd > segEnd + EPS) break
      }
      g += 1
    }

    if (segEnd > pos + EPS) push(tokens[i]!)
    ends.push(outLen)
  }

  return { full: parts.join(''), ends }
}

/**
 * Slice a prebuilt trail between two sample indices in either direction,
 * preserving crossing gaps and returning `''` when the interval has no visible span.
 */
export function sliceTrailPath(
  trail: { readonly full: string; readonly ends: readonly number[] },
  screen: readonly ScreenPoint[],
  fromIndex: number,
  toIndex: number,
): string {
  const lo = Math.min(fromIndex, toIndex)
  const hi = Math.max(fromIndex, toIndex)
  const span = trail.full.slice(trail.ends[lo] ?? 0, trail.ends[hi] ?? 0)
  if (!span.startsWith('L')) return span
  const start = screen[lo]!
  return `M${fmtCoord(start.x)},${fmtCoord(start.y)}${span}`
}

export interface OutboundDirectionCue {
  readonly x: number
  readonly y: number
  readonly angleDeg: number
}

const CUE = {
  arc: 68,
  half: 8,
  minArc: 260,
  endClr: 24,
  excl: 20,
  clr: 14,
  straight: 0.85,
} as const

/** Find one steady, unobstructed screen-space outbound chevron, or `null` when ambiguous. */
export function findOutboundDirectionCue(
  screen: readonly ScreenPoint[],
  gaps: readonly (readonly [number, number])[] = [],
): OutboundDirectionCue | null {
  const n = screen.length
  if (n < 3) return null
  const [start, end] = [screen[0]!, screen[n - 1]!]
  if (!Number.isFinite(start.x) || !Number.isFinite(start.y)) return null

  const { arc, half, minArc, endClr, excl, clr, straight } = CUE
  const arcs = new Float64Array(n)
  let total = 0
  for (let i = 1; i < n; i += 1) {
    const [a, b] = [screen[i - 1]!, screen[i]!]
    if (!Number.isFinite(b.x) || !Number.isFinite(b.y)) return null
    total += Math.hypot(b.x - a.x, b.y - a.y)
    arcs[i] = total
  }
  if (!Number.isFinite(total) || total < minArc) return null

  for (const [g0, g1] of gaps) {
    if (Number.isFinite(g1 - g0) && g1 > g0 + EPS && g1 > EPS && g0 <= arc + clr) {
      return null
    }
  }

  const sample = (target: number) => {
    for (let i = 1; i < n; i += 1) {
      const seg = arcs[i]! - arcs[i - 1]!
      if (seg <= EPS || arcs[i]! < target) continue
      const [a, b] = [screen[i - 1]!, screen[i]!]
      const t = Math.max(0, Math.min(1, (target - arcs[i - 1]!) / seg))
      return { x: a.x + t * (b.x - a.x), y: a.y + t * (b.y - a.y) }
    }
    return end
  }
  const [pBack, pMid, pFwd] = [sample(arc - half), sample(arc), sample(arc + half)]
  const [dx, dy, minHalf] = [pFwd.x - pBack.x, pFwd.y - pBack.y, half * straight]
  if (
    Math.hypot(pMid.x - start.x, pMid.y - start.y) < endClr ||
    Math.hypot(pMid.x - end.x, pMid.y - end.y) < endClr ||
    Math.hypot(dx, dy) < minHalf * 2 ||
    Math.hypot(pMid.x - pBack.x, pMid.y - pBack.y) < minHalf ||
    Math.hypot(pFwd.x - pMid.x, pFwd.y - pMid.y) < minHalf
  ) {
    return null
  }

  const [loExcl, hiExcl, minSq] = [arc - excl, arc + excl, clr * clr]
  const near = (ax: number, ay: number, bx: number, by: number) => {
    const [sx, sy] = [bx - ax, by - ay]
    const lenSq = sx * sx + sy * sy
    const proj = lenSq > EPS ? ((pMid.x - ax) * sx + (pMid.y - ay) * sy) / lenSq : 0
    const t = Math.max(0, Math.min(1, proj))
    return (pMid.x - (ax + t * sx)) ** 2 + (pMid.y - (ay + t * sy)) ** 2 < minSq
  }
  for (let i = 1; i < n; i += 1) {
    const [s0, s1] = [arcs[i - 1]!, arcs[i]!]
    const seg = s1 - s0
    if (seg <= EPS) continue
    const [a, b] = [screen[i - 1]!, screen[i]!]
    const [sx, sy] = [b.x - a.x, b.y - a.y]
    if (s0 < loExcl) {
      const t = s1 <= loExcl ? 1 : (loExcl - s0) / seg
      if (near(a.x, a.y, a.x + t * sx, a.y + t * sy)) return null
    }
    if (s1 > hiExcl) {
      const t = s0 >= hiExcl ? 0 : (hiExcl - s0) / seg
      if (near(a.x + t * sx, a.y + t * sy, b.x, b.y)) return null
    }
  }

  const angleDeg = (Math.atan2(dy, dx) * 180) / Math.PI
  return Number.isFinite(angleDeg) ? { x: pMid.x, y: pMid.y, angleDeg } : null
}
