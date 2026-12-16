import type { TrendPoint } from '@/types/templates'
import { isMeasuredValue } from '@/charts/trend-readout'
import { formatBucketLabel, formatNumber, isValidDateOnly } from '@/lib/format'

type Slot = { kind: 'd' | 'w' | 'm'; ord: number; year: number } | null
type Scale = { min: number; max: number; ticks: { value: number; label: string }[] }

export interface PreparedTrend {
  series: TrendPoint[]
  slots: Slot[]
  calendar: boolean
  includeYear: boolean
  defaultIndex: number
  yScale: Scale | null
}

export interface TrendAxisOptions {
  includeYear?: boolean
  formatLabel?: (index: number, includeYear: boolean, compact?: boolean) => string | null
  /** Optional root font size in CSS px; values above 16 scale Chat axis labels proportionally. */
  rootFontSize?: number
}

const DAY = 86_400_000
const AXIS_FONT_FAMILY = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif'
const clean = (v: number) => (Math.abs(v) < 1e-9 ? 0 : Number(v.toPrecision(10)))
const axisFont = (px: number) => `${px}px ${AXIS_FONT_FAMILY}`

function axisMetrics(px: number) {
  if (px <= 12) return { top: 12, bottomPad: 26, labelGap: 9, minYLabel: 8 }
  const labelGap = Math.max(10, Math.round(px * 0.65))
  return {
    top: Math.ceil(px * 0.75) + 2,
    labelGap,
    bottomPad: labelGap + Math.ceil(px * 1.25) + 4,
    minYLabel: Math.ceil(px * 0.6),
  }
}

function maxAxisFontPx(width: number, rootFontSize?: number): number {
  if (!rootFontSize || !Number.isFinite(rootFontSize) || rootFontSize <= 16 || width <= 0) return 12
  const rootTarget = Math.min(20, Math.round(12 * (rootFontSize / 16)))
  const widthCap = Math.min(20, Math.max(12, Math.floor(width / 14)))
  return Math.max(12, Math.min(rootTarget, widthCap))
}

/** Return canvas CSS height, reserving extra axis chrome when scaled labels are active. */
export function trendCanvasHeight(width: number, rootFontSize?: number): number {
  const base = width > 0 && width < 360 ? 200 : 232
  const maxFont = maxAxisFontPx(width, rootFontSize)
  if (maxFont <= 12) return base
  const m = axisMetrics(maxFont)
  return base + Math.max(0, m.top + m.bottomPad - 38)
}

function parseSlot(bucket: string): Slot {
  if (isValidDateOnly(bucket)) {
    return {
      kind: 'd',
      ord: Math.round(Date.parse(`${bucket}T00:00:00Z`) / DAY),
      year: Number(bucket.slice(0, 4)),
    }
  }
  const weekMatch = /^(\d{4})-W(\d{2})$/.exec(bucket)
  if (weekMatch) {
    const year = Number(weekMatch[1])
    const week = Number(weekMatch[2])
    const jan4 = Date.UTC(year, 0, 4)
    const mon = jan4 - ((new Date(jan4).getUTCDay() + 6) % 7) * DAY + (week - 1) * 7 * DAY
    if (year > 0 && week >= 1 && week <= 53 && new Date(mon + 3 * DAY).getUTCFullYear() === year) {
      return {
        kind: 'w',
        ord: Math.round((mon - Date.UTC(1970, 0, 5)) / (7 * DAY)),
        year: new Date(mon).getUTCFullYear(),
      }
    }
  }
  const monthMatch = /^(\d{4})-(\d{2})$/.exec(bucket)
  if (monthMatch) {
    const year = Number(monthMatch[1])
    const month = Number(monthMatch[2])
    if (year > 0 && month >= 1 && month <= 12) {
      return { kind: 'm', ord: year * 12 + (month - 1), year }
    }
  }
  return null
}

function buildYScale(rawMin: number, rawMax: number, unit: string, yTickSuffix = ''): Scale {
  const key = unit.trim().toLowerCase()
  const frac = /^(km|kg|hours)$/.test(key)
  const minStep = frac ? 0.1 : 1
  const zero = /^(steps|count|km|m|minutes?|min|hours|kj|sessions)$/.test(key) && rawMin >= 0
  const pad = (rawMax - rawMin) * 0.08 || Math.max(Math.abs(rawMin) * 0.08, frac ? 0.5 : 1)
  const lo = zero ? 0 : rawMin >= 0 ? Math.max(0, rawMin - pad) : rawMin - pad
  const hi = zero ? rawMax || 1 : rawMax + pad
  const rawStep = rawMin === 0 && rawMax === 0 ? 1 : Math.max(minStep, (hi - lo) / (zero ? 5 : 4))
  const mag = 10 ** Math.floor(Math.log10(rawStep))
  const norm = rawStep / mag
  const step = Math.max(
    minStep,
    clean((norm <= 1.001 ? 1 : norm <= 2.001 ? 2 : norm <= 5.001 ? 5 : 10) * mag),
  )
  const min = Math.max(rawMin >= 0 ? 0 : -Infinity, clean(Math.floor(lo / step + 1e-9) * step))
  const max = Math.max(clean(min + step), clean(Math.ceil(hi / step - 1e-9) * step))
  const ticks = Array.from({ length: Math.round((max - min) / step) + 1 }, (_, i) => {
    const value = clean(min + i * step)
    return { value, label: `${formatNumber(value, frac ? 1 : 0)}${yTickSuffix}` }
  })
  return { min, max, ticks }
}

/** Memoize calendar ordinal slots, year hint, default index, and y-scale for a series. */
export function prepareTrend(
  series: TrendPoint[],
  unit: string,
  options?: { yTickSuffix?: string | undefined },
): PreparedTrend {
  const slots = series.map((pt) => parseSlot(pt.bucket))
  const years = new Set<number>()
  let rawMin = Infinity
  let rawMax = -Infinity
  let last = -1
  let calendar = series.length > 1
  for (let i = 0; i < series.length; i += 1) {
    const s = slots[i]
    const prev = i > 0 ? slots[i - 1] : null
    if (!s || (prev && (prev.kind !== s.kind || s.ord <= prev.ord))) calendar = false
    if (s) years.add(s.year)
    const v = series[i]!.value
    if (isMeasuredValue(v)) {
      if (v < rawMin) rawMin = v
      if (v > rawMax) rawMax = v
      last = i
    }
  }
  return {
    series,
    slots,
    calendar,
    includeYear: years.size > 1,
    defaultIndex: last >= 0 ? last : Math.max(0, series.length - 1),
    yScale: last >= 0 ? buildYScale(rawMin, rawMax, unit, options?.yTickSuffix ?? '') : null,
  }
}

/** Return the index whose x-coordinate is closest to targetX. */
export function findNearestIndex(xs: readonly number[], targetX: number): number {
  let best = 0
  for (let i = 1; i < xs.length; i += 1) {
    if (Math.abs(xs[i]! - targetX) < Math.abs(xs[best]! - targetX)) best = i
  }
  return best
}

function selectVisibleYTicks(
  ticks: Scale['ticks'],
  toY: (v: number) => number,
  minGap: number,
): Scale['ticks'] {
  const last = ticks.length - 1
  if (last <= 1) return ticks
  const topY = toY(ticks[last]!.value)
  const botY = toY(ticks[0]!.value)
  if ((botY - topY) / last >= minGap) return ticks

  const zeroIdx = ticks.findIndex((t, i) => i > 0 && i < last && t.value === 0)
  const anchors =
    zeroIdx > 0 && botY - toY(0) >= minGap && toY(0) - topY >= minGap
      ? [0, zeroIdx, last]
      : [0, last]
  const kept = new Set<number>(anchors)
  for (let a = 0; a < anchors.length - 1; a += 1) {
    let prevY = toY(ticks[anchors[a]!]!.value)
    const endY = toY(ticks[anchors[a + 1]!]!.value)
    for (let i = anchors[a]! + 1; i < anchors[a + 1]!; i += 1) {
      const y = toY(ticks[i]!.value)
      if (prevY - y >= minGap && y - endY >= minGap) {
        kept.add(i)
        prevY = y
      }
    }
  }
  return ticks.filter((_, i) => kept.has(i))
}

/** Paint the trend plot onto a DPR-scaled Canvas 2D context and return point x-positions. */
export function drawTrendCanvas(
  ctx: CanvasRenderingContext2D,
  trend: PreparedTrend,
  active: number,
  width: number,
  height: number,
  dpr: number,
  axisOptions?: TrendAxisOptions,
): number[] {
  const { series, slots, calendar, includeYear, yScale } = trend
  const n = series.length
  const fit = (text: string, maxW: number) => {
    if (ctx.measureText(text).width <= maxW) return text
    let end = text.length
    while (end > 0 && ctx.measureText(`${text.slice(0, end)}…`).width > maxW) end -= 1
    return end > 0 ? `${text.slice(0, end)}…` : '…'
  }
  const dot = (x: number, y: number, r: number, fill: string, stroke?: string, lw = 1.5) => {
    ctx.beginPath()
    ctx.arc(x, y, r, 0, Math.PI * 2)
    ctx.fillStyle = fill
    ctx.fill()
    if (stroke) {
      ctx.lineWidth = lw
      ctx.strokeStyle = stroke
      ctx.stroke()
    }
  }

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.setLineDash([])
  ctx.lineJoin = 'miter'
  ctx.lineCap = 'butt'
  ctx.textAlign = 'left'
  ctx.textBaseline = 'alphabetic'
  ctx.clearRect(0, 0, width, height)
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, width, height)

  const right = width - 10
  const fullLeft = 4
  const fullRight = width - 4
  const fullW = Math.max(0, fullRight - fullLeft)
  const effectiveIncludeYear = axisOptions?.includeYear ?? includeYear
  const label = (i: number) =>
    axisOptions?.formatLabel?.(i, effectiveIncludeYear, false) ??
    formatBucketLabel(series[i]!.bucket, { includeYear: effectiveIncludeYear })
  const compactLabel = (i: number) =>
    axisOptions?.formatLabel?.(i, effectiveIncludeYear, true) ?? label(i)
  const firstRaw = n > 0 ? label(0) : ''
  const lastRaw = n > 1 ? label(n - 1) : ''
  const compactEndpoints = n > 0 && Boolean(slots[0] && slots[n - 1])

  const maxFont = maxAxisFontPx(width, axisOptions?.rootFontSize)
  let fontPx = 12
  if (maxFont > 12) {
    const maxLeft = Math.floor(width * 0.42)
    const minComfortablePw = Math.max(40, Math.min(120, Math.floor(width * 0.52)))
    for (let candidate = maxFont; candidate > 12; candidate -= 1) {
      ctx.font = axisFont(candidate)
      const candMaxYW = yScale
        ? Math.max(...yScale.ticks.map((t) => ctx.measureText(t.label).width))
        : 0
      const candLeft = yScale ? Math.ceil(candMaxYW) + 12 : 10
      const candPw = right - candLeft
      if (yScale && (candLeft > maxLeft || candPw < minComfortablePw)) continue
      if (!yScale && ctx.measureText('No recorded readings').width > candPw) continue
      if (n > 0) {
        const candGap = Math.max(12, Math.round(candidate * 0.75))
        const candFw = ctx.measureText(firstRaw).width
        if (n === 1 || firstRaw === lastRaw) {
          if (candFw > fullW) continue
        } else {
          const candLw = ctx.measureText(lastRaw).width
          const fitsX = compactEndpoints
            ? candFw + candGap + candLw <= fullW
            : candFw + candGap + candLw <= candPw
          if (!fitsX) continue
        }
      }
      fontPx = candidate
      break
    }
  }
  ctx.font = axisFont(fontPx)

  let { top, bottomPad, labelGap, minYLabel } = axisMetrics(fontPx)
  let yGlyphH = fontPx
  if (fontPx > 12) {
    const box = (s: string) => {
      if (!s) return null
      const m = ctx.measureText(s)
      const a = Math.max(0, m.actualBoundingBoxAscent ?? 0)
      const d = Math.max(0, m.actualBoundingBoxDescent ?? 0)
      return Number.isFinite(a + d) && a + d > 0 ? ([a, d] as const) : null
    }
    ctx.textBaseline = 'middle'
    const topBox = box(yScale?.ticks[yScale.ticks.length - 1]?.label ?? '')
    const botBox = box(yScale?.ticks[0]?.label ?? '')
    if (topBox) {
      const above = Math.ceil(Math.max(topBox[0], (topBox[0] + topBox[1]) / 2))
      top = Math.max(top, above + 2)
      minYLabel = Math.max(minYLabel, above + 2)
      yGlyphH = Math.max(yGlyphH, Math.ceil(topBox[0] + topBox[1]))
    }
    if (botBox) {
      const below = Math.ceil(Math.max(botBox[1], (botBox[0] + botBox[1]) / 2))
      labelGap = Math.max(labelGap, below + 4)
      yGlyphH = Math.max(yGlyphH, Math.ceil(botBox[0] + botBox[1]))
    }
    ctx.textBaseline = 'top'
    const xExtent = Math.max(
      ...[firstRaw, lastRaw].map((s) => {
        const b = box(s)
        return b ? Math.ceil(Math.max(b[1], b[0] + b[1])) : 0
      }),
      Math.ceil(fontPx * 1.15),
    )
    bottomPad = Math.max(bottomPad, labelGap + xExtent + 4)
  }

  const bottom = height - bottomPad
  const ph = Math.max(40, bottom - top)
  const maxYW = yScale ? Math.max(...yScale.ticks.map((t) => ctx.measureText(t.label).width)) : 0
  const left = yScale ? Math.min(Math.ceil(maxYW) + 12, Math.floor(width * 0.42)) : 10
  const pw = Math.max(40, right - left)
  const yMin = yScale?.min ?? 0
  const ySpan = yScale ? yScale.max - yScale.min || 1 : 1
  const toY = (v: number) => bottom - ((v - yMin) / ySpan) * ph

  // Gridlines + y-axis labels (keep extremes and zero clear of neighbors when cramped).
  const allYTicks = yScale?.ticks ?? [{ value: 0, label: '' }]
  const visibleYTicks =
    yScale && fontPx > 12
      ? selectVisibleYTicks(allYTicks, toY, Math.max(Math.ceil(fontPx * 1.3), yGlyphH + 4))
      : allYTicks

  ctx.lineWidth = 1
  ctx.textBaseline = 'middle'
  for (const t of visibleYTicks) {
    const y = yScale ? toY(t.value) : bottom
    const gy = Math.round(y) + 0.5
    ctx.strokeStyle = t.value === 0 ? '#cbd5e1' : '#e2e8f0'
    ctx.beginPath()
    ctx.moveTo(left, gy)
    ctx.lineTo(right, gy)
    ctx.stroke()
    if (t.label) {
      ctx.textAlign = 'right'
      ctx.fillStyle = '#475569'
      ctx.fillText(
        fit(t.label, Math.max(20, left - 10)),
        left - 8,
        Math.max(minYLabel, Math.min(bottom, y)),
      )
    }
  }
  if (!yScale) {
    ctx.fillStyle = '#64748b'
    ctx.textAlign = 'center'
    ctx.fillText('No recorded readings', (left + right) / 2, (top + bottom) / 2)
  }

  const minOrd = calendar ? slots[0]!.ord : 0
  const span = calendar ? slots[n - 1]!.ord - minOrd : Math.max(1, n - 1)
  const xs = series.map((_, i) => {
    const r = n <= 1 ? 0.5 : calendar ? (slots[i]!.ord - minOrd) / span : i / (n - 1)
    return left + r * pw
  })
  const ys = series.map((pt) => (yScale && isMeasuredValue(pt.value) ? toY(pt.value) : null))

  // X-axis endpoints plus 1-3 spaced intermediates when room allows; never ellipsize
  // calendar endpoints or emit duplicate clipped prefixes.
  ctx.fillStyle = '#475569'
  ctx.textBaseline = 'top'
  if (n > 0) {
    const fw = ctx.measureText(firstRaw).width
    const lw = lastRaw ? ctx.measureText(lastRaw).width : 0
    const gap = fontPx <= 12 ? 12 : Math.max(12, Math.round(fontPx * 0.75))
    const midGap = fontPx <= 12 ? 14 : Math.max(14, fontPx)
    const midStepPad = fontPx <= 12 ? 16 : Math.max(16, Math.round(fontPx * 1.15))
    const labelY = bottom + labelGap

    if (n === 1) {
      const single = fw <= fullW ? firstRaw : compactLabel(0)
      const sw = single === firstRaw ? fw : ctx.measureText(single).width
      if (sw <= fullW) {
        const cx = Math.max(fullLeft + sw / 2, Math.min(fullRight - sw / 2, xs[0]!))
        ctx.textAlign = 'center'
        ctx.fillText(single, cx, labelY)
      }
    } else if (firstRaw !== lastRaw && fw + gap + lw <= pw) {
      ctx.textAlign = 'left'
      ctx.fillText(firstRaw, left, labelY)
      ctx.textAlign = 'right'
      ctx.fillText(lastRaw, right, labelY)
      const sample = Math.max(fw, lw, ctx.measureText(label(Math.floor(n / 2))).width)
      const extras = Math.min(3, Math.floor((pw - fw - lw - midGap) / (sample + midStepPad)))
      const used = new Set([firstRaw, lastRaw])
      ctx.textAlign = 'center'
      for (let k = 1, prevR = left + fw; k <= extras; k += 1) {
        const idx = findNearestIndex(xs, left + (k / (extras + 1)) * pw)
        const text = idx > 0 && idx < n - 1 ? label(idx) : ''
        const half = text ? ctx.measureText(text).width / 2 : 0
        const cx = xs[idx]!
        if (
          text &&
          !used.has(text) &&
          cx - half >= prevR + midGap &&
          cx + half <= right - lw - midGap
        ) {
          ctx.fillText(text, cx, labelY)
          used.add(text)
          prevR = cx + half
        }
      }
    } else if (compactEndpoints && firstRaw !== lastRaw && fw + gap + lw <= fullW) {
      const endX = right - fullLeft >= fw + gap + lw ? right : fullRight
      const startX = Math.max(fullLeft, Math.min(left, endX - lw - gap - fw))
      ctx.textAlign = 'left'
      ctx.fillText(firstRaw, startX, labelY)
      ctx.textAlign = 'right'
      ctx.fillText(lastRaw, endX, labelY)
    } else {
      const compactFirst = axisOptions?.formatLabel ? compactLabel(0) : firstRaw
      const compactLast = axisOptions?.formatLabel ? compactLabel(n - 1) : lastRaw
      const cfw = compactFirst === firstRaw ? fw : ctx.measureText(compactFirst).width
      const clw = compactLast === lastRaw ? lw : ctx.measureText(compactLast).width
      if (
        (compactFirst !== firstRaw || compactLast !== lastRaw) &&
        compactEndpoints &&
        compactFirst !== compactLast &&
        cfw + gap + clw <= fullW
      ) {
        const endX = right - fullLeft >= cfw + gap + clw ? right : fullRight
        const startX = Math.max(fullLeft, Math.min(left, endX - clw - gap - cfw))
        ctx.textAlign = 'left'
        ctx.fillText(compactFirst, startX, labelY)
        ctx.textAlign = 'right'
        ctx.fillText(compactLast, endX, labelY)
      } else {
        const fallbackFirst = fw <= fullW ? firstRaw : compactFirst
        const ffw = fallbackFirst === firstRaw ? fw : cfw
        if (ffw <= fullW) {
          const startX =
            left + ffw <= right ? left : Math.max(fullLeft, Math.min(left, fullRight - ffw))
          ctx.textAlign = 'left'
          ctx.fillText(fallbackFirst, startX, labelY)
        }
      }
    }
  }

  // Connect adjacent measured calendar buckets; mark sparse/isolated points.
  const adjacent = (i: number) => {
    const a = slots[i - 1]
    const b = slots[i]
    return Boolean(
      a && b && a.kind === b.kind && b.ord - a.ord === 1 && ys[i - 1] != null && ys[i] != null,
    )
  }
  if (yScale) {
    const density = pw / Math.max(1, n)
    ctx.strokeStyle = '#0f766e'
    ctx.lineWidth = density < 0.8 ? 1 : density < 2.5 ? 1.5 : 2
    ctx.lineJoin = 'round'
    ctx.lineCap = 'round'
    ctx.beginPath()
    for (let i = 1, pen = false; i < n; i += 1) {
      if (adjacent(i)) {
        if (!pen) ctx.moveTo(xs[i - 1]!, ys[i - 1]!)
        ctx.lineTo(xs[i]!, ys[i]!)
        pen = true
      } else pen = false
    }
    ctx.stroke()
    for (let i = 0; i < n; i += 1) {
      const y = ys[i]
      if (y == null || i === active) continue
      const isolated = !adjacent(i) && !adjacent(i + 1)
      if (n <= 24 || isolated) dot(xs[i]!, y, isolated ? 3.5 : 3, '#0f766e', '#ffffff')
    }
  }

  // Selected dashed vertical guide; dark ring + mint halo only for measured points.
  const sx = xs[active]
  const sy = ys[active]
  if (sx !== undefined) {
    const gx = Math.round(sx) + 0.5
    ctx.save()
    ctx.strokeStyle = 'rgba(7, 54, 52, 0.45)'
    ctx.lineWidth = 1.25
    ctx.setLineDash([3, 3])
    ctx.beginPath()
    ctx.moveTo(gx, top)
    ctx.lineTo(gx, bottom)
    ctx.stroke()
    ctx.restore()
    if (sy != null) {
      dot(sx, sy, 9, 'rgba(45, 212, 191, 0.28)')
      dot(sx, sy, 5.5, '#ffffff', '#073634', 2)
      dot(sx, sy, 2.5, '#0f766e')
    }
  }
  return xs
}
