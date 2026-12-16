const HEALTH_TIME_ZONE = 'Asia/Singapore'
const HEALTH_LOCALE = 'en-SG'

/** Return a cached value, building and caching it on first request. */
function cached<K, T>(cache: Map<K, T>, key: K, make: () => T): T {
  const hit = cache.get(key)
  if (hit !== undefined) return hit
  const value = make()
  cache.set(key, value)
  return value
}

// Intl construction is comparatively expensive and chart label loops call these
// once per bucket per render. Memoize by the exact options that change output.
const _numberFormatCache = new Map<number, Intl.NumberFormat>()
const _dateTimeCache = new Map<string, Intl.DateTimeFormat>()
const _mediumDateCache = new Map<string, Intl.DateTimeFormat>()
const _monthPartsCache = new Map<string, Intl.DateTimeFormat>()
const _monthDayPartsCache = new Map<string, Intl.DateTimeFormat>()

function createNumberFormatter(fractionDigits: number): Intl.NumberFormat {
  return cached(
    _numberFormatCache,
    fractionDigits,
    () =>
      new Intl.NumberFormat(HEALTH_LOCALE, {
        maximumFractionDigits: fractionDigits,
        minimumFractionDigits: 0,
      }),
  )
}

export function formatNumber(value: number, fractionDigits = 0): string {
  return createNumberFormatter(fractionDigits).format(value)
}

export function formatActivityType(activityType: string | null | undefined): string {
  const cleaned = (activityType ?? '')
    .trim()
    .replace(/^HKWorkoutActivityType/, '')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .trim()
  return cleaned || 'Workout'
}

export function formatStepCount(value: number, total = false): string {
  const count = formatNumber(value)
  return `${count}${total ? ' total' : ''} ${count === '1' ? 'step' : 'steps'}`
}

/** Return whether a trend bucket holds a finite measured reading (including zero). */
export function isMeasuredValue(value: number | null | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

/**
 * Format the numeric magnitude of a validated non-negative step total.
 * Shows `<0.01` for positive values below 0.01, otherwise groups integers and trims up
 * to 2 fractional digits via Intl halfExpand.
 */
export function formatStepTotalMagnitude(value: number): string {
  const normalized = value === 0 ? 0 : value
  if (normalized > 0 && normalized < 0.01) return '<0.01'
  return formatNumber(normalized, 2)
}

/**
 * Format a validated non-negative step total for UI and Copy output.
 * Groups integers without decimals, trims up to 2 fractional digits via Intl halfExpand,
 * shows `<0.01 steps` for positive values below 0.01, normalizes `-0` to `0 steps`,
 * and uses singular `step` when the displayed value is `1`.
 */
export function formatStepTotal(value: number, total = false): string {
  const count = formatStepTotalMagnitude(value)
  return `${count}${total ? ' total' : ''} ${count === '1' ? 'step' : 'steps'}`
}

function metricUnit(unit: string, magnitude: string): string {
  return unit === 'sessions' && magnitude === '1' ? 'session' : unit
}

export function formatMetricValue(value: number | null, unit: string): string | null {
  if (value === null) return null
  if (unit === 'hours') return formatDurationMinutes(value * 60)
  const displayValue = formatNumber(value, unit === 'km' ? 1 : 0)
  return `${displayValue} ${metricUnit(unit, displayValue)}`
}

export function formatSignedMetricValue(value: number | null, unit: string): string {
  if (value === null) return '—'
  const displayValue = unit === 'hours' ? value * 60 : value
  const displayUnit = unit === 'hours' ? 'min' : unit
  const magnitude = formatNumber(Math.abs(displayValue), displayUnit === 'km' ? 1 : 0)
  if (displayValue !== 0 && magnitude === '0') {
    const threshold = displayUnit === 'km' ? '0.1' : '1'
    return `${displayValue > 0 ? 'Up' : 'Down'} <${threshold} ${displayUnit}`
  }
  const sign = displayValue > 0 ? '+' : displayValue < 0 ? '-' : ''
  return `${sign}${magnitude} ${metricUnit(displayUnit, magnitude)}`
}

/** Format a measured comparison average; positive values below 0.5 show `<1`, and `-0` normalizes to `0`. */
export function formatMeasuredAverage(value: number | null, unit: string): string | null {
  if (value === null) return null
  const normalized = value === 0 ? 0 : value
  const trimmed = unit.trim()
  if (trimmed !== 'hours' && trimmed !== 'km' && normalized > 0 && normalized < 0.5) {
    return trimmed ? `<1 ${trimmed}` : '<1'
  }
  return formatMetricValue(normalized, unit)
}

export function formatDistanceKm(distanceMeters: number | null): string | null {
  if (distanceMeters === null) return null
  return `${formatNumber(distanceMeters / 1000, 1)} km`
}

/**
 * Format a workout answer's recorded distance, given in metres or as a km total. A
 * positive distance that would round to 0 km reads "<0.1 km", never a recorded zero.
 * Charts, comparisons and rankings keep their own conventions.
 */
export function formatAnswerDistanceKm(value: number | null, unit: 'm' | 'km'): string | null {
  if (value === null) return null
  const km = formatNumber(unit === 'm' ? value / 1000 : value, 1)
  return value > 0 && km === '0' ? '<0.1 km' : `${km} km`
}

export function formatDurationMinutes(minutes: number | null): string | null {
  if (minutes === null) return null
  return `${formatNumber(minutes, 0)} min`
}

const _exactNumberFormat = new Intl.NumberFormat(HEALTH_LOCALE, { maximumSignificantDigits: 17 })

/** Format an applied non-negative minute threshold without rounding fractions. */
export function formatExactDurationMinutes(minutes: number | null | undefined): string | null {
  if (typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes < 0) return null
  const normalized = minutes === 0 ? 0 : minutes
  return Number.isInteger(normalized)
    ? formatDurationMinutes(normalized)
    : `${_exactNumberFormat.format(normalized)} min`
}

/** Format the applied minimum-duration cue shared across workout card and copy output. */
export function formatDurationFilterLine(minutes: number | null | undefined): string | null {
  const formatted = formatExactDurationMinutes(minutes)
  return formatted === null ? null : `Duration filter · At least ${formatted}`
}

/**
 * Format a duration given in hours to whole measured minutes with rollover,
 * e.g. `7.017` → `7 h 1 min`, `6.995` → `7 h`, `0.5` → `30 min`, `0` → `0 min`.
 */
export function formatDurationHoursMinutes(hours: number | null): string | null {
  if (hours === null || !Number.isFinite(hours)) return null
  const roundedMinutes = Math.round(hours * 60)
  const totalMinutes = roundedMinutes === 0 ? 0 : roundedMinutes
  const sign = totalMinutes < 0 ? '-' : ''
  const absMinutes = Math.abs(totalMinutes)
  const wholeHours = Math.floor(absMinutes / 60)
  const remainingMinutes = absMinutes % 60
  if (wholeHours === 0) return `${sign}${formatNumber(remainingMinutes, 0)} min`
  if (remainingMinutes === 0) return `${sign}${formatNumber(wholeHours, 0)} h`
  return `${sign}${formatNumber(wholeHours, 0)} h ${formatNumber(remainingMinutes, 0)} min`
}

function formatMediumDate(date: Date): string {
  const formatter = cached(
    _mediumDateCache,
    'medium',
    () =>
      new Intl.DateTimeFormat(HEALTH_LOCALE, {
        dateStyle: 'medium',
        timeZone: HEALTH_TIME_ZONE,
      }),
  )
  // Some en-SG runtimes spell the month "Sept". Match the short dates used in local answers.
  return formatter.format(date).replace(/\bSept\b/, 'Sep')
}

export function formatDateTime(isoDateTime: string): string {
  return cached(
    _dateTimeCache,
    'medium+short',
    () =>
      new Intl.DateTimeFormat(HEALTH_LOCALE, {
        dateStyle: 'medium',
        timeStyle: 'short',
        timeZone: HEALTH_TIME_ZONE,
      }),
  ).format(new Date(isoDateTime))
}

const weekdayFormatter = new Intl.DateTimeFormat(HEALTH_LOCALE, {
  weekday: 'short',
  timeZone: HEALTH_TIME_ZONE,
})

export function formatWeekday(isoDate: string): string {
  return weekdayFormatter.format(new Date(`${isoDate}T12:00:00+08:00`))
}

export function formatDateOnly(isoDate: string): string {
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(isoDate)
  return formatMediumDate(dateOnly ? new Date(`${isoDate}T12:00:00+08:00`) : new Date(isoDate))
}

export function formatDateRange(startDate: string, endDate: string): string {
  if (startDate === endDate) return formatDateOnly(startDate)
  return `${formatDateOnly(startDate)} to ${formatDateOnly(endDate)}`
}

/** Format an optional bounded or one-sided calendar day span using the shared date format. */
export function formatOptionalDateRange(
  startDate?: string | null,
  endDate?: string | null,
): string | null {
  if (startDate != null && !isValidDateOnly(startDate)) return null
  if (endDate != null && !isValidDateOnly(endDate)) return null
  if (startDate && endDate) {
    return startDate <= endDate ? formatDateRange(startDate, endDate) : null
  }
  if (startDate) return `From ${formatDateOnly(startDate)}`
  if (endDate) return `Through ${formatDateOnly(endDate)}`
  return null
}

/** Return true only when both ISO days span a complete calendar month from the 1st to its last day. */
export function isFullCalendarMonth(startDate: string, endDate: string): boolean {
  if (!isValidDateOnly(startDate) || !isValidDateOnly(endDate)) return false
  const startYear = Number(startDate.slice(0, 4))
  const startMonth = Number(startDate.slice(5, 7))
  const startDay = Number(startDate.slice(8, 10))
  const endYear = Number(endDate.slice(0, 4))
  const endMonth = Number(endDate.slice(5, 7))
  const endDay = Number(endDate.slice(8, 10))
  if (startYear !== endYear || startMonth !== endMonth || startDay !== 1) return false
  return endDay === new Date(Date.UTC(startYear, startMonth, 0)).getUTCDate()
}

/** Shorten repeated parts of an already-localized period, leaving arbitrary labels intact. */
export function compactPeriodLabel(label: string): string {
  const match = /^(\d{1,2}) ([A-Za-z]{3,4}) (\d{4}) to (\d{1,2}) ([A-Za-z]{3,4}) (\d{4})$/.exec(
    label,
  )
  if (!match || match[3] !== match[6]) return label
  const [, rawStart, month, year, rawEnd, endMonth] = match
  const start = rawStart!.replace(/^0(?=[1-9]$)/, '')
  const end = rawEnd!.replace(/^0(?=[1-9]$)/, '')
  if (month !== endMonth) return `${start} ${month} – ${end} ${endMonth} ${year}`
  const days = start === end ? start : `${start}–${end}`
  return `${days} ${month} ${year}`
}

/** Validate an ISO calendar day without allowing JavaScript's date rollover. */
export function isValidDateOnly(value: string | null | undefined): value is string {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000-')) return false
  const date = new Date(`${value}T00:00:00Z`)
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value
}

/** Fixed English month names accepted by `backend/app/llm/local_planner.py`. */
export const PLANNER_MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const

/**
 * Format a validated ISO `YYYY-MM-DD` date as deterministic English `D Mon YYYY`
 * (e.g. `4 Jun 2026`, `2 Jan 0001`, `1 Sep 2026`) for planner-parsed questions,
 * without timezone or locale drift. Returns invalid inputs unchanged.
 */
export function formatPlannerDate(isoDate: string): string {
  if (!isValidDateOnly(isoDate)) return isoDate
  const month = PLANNER_MONTHS[Number(isoDate.slice(5, 7)) - 1]
  if (!month) return isoDate
  return `${Number(isoDate.slice(8, 10))} ${month.slice(0, 3)} ${isoDate.slice(0, 4)}`
}

/**
 * Format an inclusive ISO `YYYY-MM-DD` range as `D Mon YYYY to D Mon YYYY` for
 * planner-parsed questions. Always preserves both endpoints, including equal dates,
 * so single-day ranges cannot collapse.
 */
export function formatPlannerDateRange(startDate: string, endDate: string): string {
  if (!isValidDateOnly(startDate) || !isValidDateOnly(endDate) || startDate > endDate) {
    return `${startDate} to ${endDate}`
  }
  return `${formatPlannerDate(startDate)} to ${formatPlannerDate(endDate)}`
}

const sgDatePartsFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: HEALTH_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})

/** A timestamp's Singapore calendar day, including historical offset changes. */
export function localHealthDay(parsed: Date): string {
  if (!Number.isFinite(parsed.getTime())) return ''
  const parts = sgDatePartsFormatter.formatToParts(parsed)
  const year = parts.find((part) => part.type === 'year')?.value
  const month = parts.find((part) => part.type === 'month')?.value
  const day = parts.find((part) => part.type === 'day')?.value
  if (!year || !month || !day) return ''

  const result = `${year.padStart(4, '0')}-${month}-${day}`
  return isValidDateOnly(result) ? result : ''
}

/** Shift a validated calendar day independently of the computer clock or timezone. */
export function shiftDateOnly(value: string, days: number): string {
  const date = new Date(`${value}T00:00:00Z`)
  date.setUTCDate(date.getUTCDate() + days)
  return date.toISOString().slice(0, 10)
}

const ISO_DAY_BUCKET = /^(\d{4})-(\d{2})-(\d{2})$/
const ISO_MONTH_BUCKET = /^(\d{4})-(\d{2})$/
const ISO_WEEK_BUCKET = /^(\d{4})-W(\d{2})$/

/** Return whether a bucket identifier is an ISO week like `2026-W23`. */
export function isWeekBucket(bucket: string): boolean {
  return ISO_WEEK_BUCKET.test(bucket)
}

const pad2 = (n: number) => String(n).padStart(2, '0')
const formatCivil = (y: number, m: number, d: number) =>
  `${String(y).padStart(4, '0')}-${pad2(m)}-${pad2(d)}`
const weekdayOrd = (ord: number) => (((ord + 3) % 7) + 7) % 7 // 0 = Monday .. 6 = Sunday

function daysInMonth(year: number, month: number): number {
  if (month === 2) return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31
}

function daysFromCivil(year: number, month: number, day: number): number {
  const y = month <= 2 ? year - 1 : year
  const era = Math.floor(y / 400)
  const yoe = y - era * 400
  const doy = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1
  return era * 146_097 + yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy - 719_468
}

function civilFromDays(ord: number): [number, number, number] {
  const z = ord + 719_468
  const era = Math.floor(z / 146_097)
  const doe = z - era * 146_097
  const yoe = Math.floor(
    (doe - Math.floor(doe / 1460) + Math.floor(doe / 36_524) - Math.floor(doe / 146_096)) / 365,
  )
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100))
  const mp = Math.floor((5 * doy + 2) / 153)
  const month = mp + (mp < 10 ? 3 : -9)
  return [yoe + era * 400 + (month <= 2 ? 1 : 0), month, doy - Math.floor((153 * mp + 2) / 5) + 1]
}

const MAX_ISO_DAY_ORD = daysFromCivil(9999, 12, 31)

export function parseIsoDayOrd(value: string): number | null {
  const m = ISO_DAY_BUCKET.exec(value)
  if (!m?.[1] || !m[2] || !m[3]) return null
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])]
  return year >= 1 && month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month)
    ? daysFromCivil(year, month, day)
    : null
}

/** Inclusive count of calendar days between two validated ISO `YYYY-MM-DD` dates, or null. */
export function inclusiveCalendarDays(start: string, end: string): number | null {
  const startOrd = parseIsoDayOrd(start)
  const endOrd = parseIsoDayOrd(end)
  return startOrd !== null && endOrd !== null && startOrd <= endOrd ? endOrd - startOrd + 1 : null
}

function isoWeekMondayOrd(year: number, week: number): number | null {
  if (year < 1 || year > 9999 || week < 1 || week > 53) return null
  const jan4 = daysFromCivil(year, 1, 4)
  const monday = jan4 - weekdayOrd(jan4) + (week - 1) * 7
  return civilFromDays(monday + 3)[0] === year ? monday : null
}

function toIsoWeekFromMondayOrd(mondayOrd: number): string {
  const [isoYear] = civilFromDays(mondayOrd + 3)
  const jan4 = daysFromCivil(isoYear, 1, 4)
  const week = Math.floor((mondayOrd - (jan4 - weekdayOrd(jan4))) / 7) + 1
  return `${String(isoYear).padStart(4, '0')}-W${pad2(week)}`
}

/** Monday of an ISO week bucket like `2026-W23`, as a UTC-date instant. */
function isoWeekMonday(isoWeek: string): Date {
  const match = ISO_WEEK_BUCKET.exec(isoWeek)
  if (!match) return new Date(Number.NaN)
  const year = Number(match[1])
  const week = Number(match[2])
  // ISO week 1 contains January 4; snap to its Monday, then advance by weeks.
  const jan4 = Date.UTC(year, 0, 4)
  const jan4Dow = (new Date(jan4).getUTCDay() + 6) % 7
  const mondayOfWeek1 = jan4 - jan4Dow * 86_400_000
  return new Date(mondayOfWeek1 + (week - 1) * 7 * 86_400_000)
}

/** Return whether a validated calendar day falls within an ISO week bucket like `2026-W23`. */
export function isDateInIsoWeek(isoDate: string, isoWeek: string): boolean {
  if (!isValidDateOnly(isoDate)) return false
  const match = ISO_WEEK_BUCKET.exec(isoWeek)
  if (!match) return false
  const year = Number(match[1])
  const week = Number(match[2])
  if (week < 1 || week > 53) return false
  const mondayMs = isoWeekMonday(isoWeek).getTime()
  if (!Number.isFinite(mondayMs)) return false
  // An ISO week belongs to the calendar year containing its Thursday (rejects e.g. 2025-W53).
  if (new Date(mondayMs + 3 * 86_400_000).getUTCFullYear() !== year) return false
  const dayMs = Date.parse(`${isoDate}T00:00:00Z`)
  return dayMs >= mondayMs && dayMs < mondayMs + 7 * 86_400_000
}

/** Inclusive ISO calendar bounds for `YYYY-MM-DD`, `YYYY-Www`, or `YYYY-MM` (years 0001–9999). */
export function trendBucketDateBounds(
  bucket: string,
  granularity?: 'day' | 'week' | 'month',
): { start: string; end: string } | null {
  if ((!granularity || granularity === 'day') && ISO_DAY_BUCKET.test(bucket)) {
    return parseIsoDayOrd(bucket) !== null ? { start: bucket, end: bucket } : null
  }
  if (!granularity || granularity === 'week') {
    const m = ISO_WEEK_BUCKET.exec(bucket)
    if (m?.[1] && m[2]) {
      const mon = isoWeekMondayOrd(Number(m[1]), Number(m[2]))
      if (mon === null) return null
      const [sy, sm, sd] = civilFromDays(mon)
      const [ey, em, ed] = civilFromDays(Math.min(mon + 6, MAX_ISO_DAY_ORD))
      return { start: formatCivil(sy, sm, sd), end: formatCivil(ey, em, ed) }
    }
  }
  if (!granularity || granularity === 'month') {
    const m = ISO_MONTH_BUCKET.exec(bucket)
    if (m?.[1] && m[2]) {
      const [year, month] = [Number(m[1]), Number(m[2])]
      if (year < 1 || month < 1 || month > 12) return null
      return {
        start: `${m[1]}-${m[2]}-01`,
        end: `${m[1]}-${m[2]}-${pad2(daysInMonth(year, month))}`,
      }
    }
  }
  return null
}

/** Verify `series` covers `[start, end]` with ordered, unique, adjacent canonical buckets (empty ok). */
export function trendSeriesCoversWindow(
  series: readonly unknown[],
  granularity: 'day' | 'week' | 'month',
  start: string,
  end: string,
  checkRow?: (row: unknown, expectedBucket: string) => boolean,
): boolean {
  const startOrd = parseIsoDayOrd(start)
  const endOrd = parseIsoDayOrd(end)
  if (
    startOrd === null ||
    endOrd === null ||
    startOrd > endOrd ||
    start === '0001-01-01' ||
    end === '9999-12-31'
  ) {
    return false
  }
  const n = series.length
  if (n === 0) return true
  const ok =
    checkRow ??
    ((row: unknown, expected: string) =>
      typeof row === 'object' && row !== null && (row as { bucket?: unknown }).bucket === expected)

  if (granularity === 'day') {
    if (n !== endOrd - startOrd + 1) return false
    let [y, m, d] = civilFromDays(startOrd)
    let dim = daysInMonth(y, m)
    for (let i = 0; i < n; i += 1) {
      if (!ok(series[i], formatCivil(y, m, d))) return false
      if (++d > dim) {
        d = 1
        if (++m > 12) {
          m = 1
          y += 1
        }
        dim = daysInMonth(y, m)
      }
    }
    return true
  }
  if (granularity === 'week') {
    const firstMon = startOrd - weekdayOrd(startOrd)
    const lastMon = endOrd - weekdayOrd(endOrd)
    if (n !== Math.floor((lastMon - firstMon) / 7) + 1) return false
    for (let i = 0; i < n; i += 1) {
      if (!ok(series[i], toIsoWeekFromMondayOrd(firstMon + i * 7))) return false
    }
    return true
  }
  const startYm = Number(start.slice(0, 4)) * 12 + (Number(start.slice(5, 7)) - 1)
  const endYm = Number(end.slice(0, 4)) * 12 + (Number(end.slice(5, 7)) - 1)
  if (n !== endYm - startYm + 1) return false
  for (let i = 0; i < n; i += 1) {
    const ym = startYm + i
    if (!ok(series[i], `${String(Math.floor(ym / 12)).padStart(4, '0')}-${pad2((ym % 12) + 1)}`)) {
      return false
    }
  }
  return true
}

function parseBucketDate(bucket: string): Date | null {
  if (ISO_DAY_BUCKET.test(bucket)) return new Date(`${bucket}T12:00:00+08:00`)
  if (ISO_MONTH_BUCKET.test(bucket)) return new Date(`${bucket}-01T12:00:00+08:00`)
  if (ISO_WEEK_BUCKET.test(bucket)) return isoWeekMonday(bucket)
  return null
}

function monthPartsFormatter(includeYear: boolean): Intl.DateTimeFormat {
  return cached(
    _monthPartsCache,
    includeYear ? 'yr' : 'no',
    () =>
      new Intl.DateTimeFormat('en-US', {
        month: 'short',
        ...(includeYear ? { year: '2-digit' } : {}),
        timeZone: HEALTH_TIME_ZONE,
      }),
  )
}

function formatMonthCompact(date: Date, includeYear: boolean): string {
  const parts = monthPartsFormatter(includeYear).formatToParts(date)
  const month = parts.find((part) => part.type === 'month')?.value ?? ''
  const year = parts.find((part) => part.type === 'year')?.value ?? ''
  return includeYear ? `${month} '${year}` : month
}

function monthDayPartsFormatter(includeYear: boolean): Intl.DateTimeFormat {
  return cached(
    _monthDayPartsCache,
    includeYear ? 'yr' : 'no',
    () =>
      new Intl.DateTimeFormat('en-US', {
        month: 'short',
        day: 'numeric',
        ...(includeYear ? { year: '2-digit' } : {}),
        timeZone: HEALTH_TIME_ZONE,
      }),
  )
}

function formatMonthDayCompact(date: Date, includeYear: boolean): string {
  const parts = monthDayPartsFormatter(includeYear).formatToParts(date)
  const month = parts.find((part) => part.type === 'month')?.value ?? ''
  const day = parts.find((part) => part.type === 'day')?.value ?? ''
  const year = parts.find((part) => part.type === 'year')?.value ?? ''
  return includeYear ? `${month} ${day} '${year}` : `${month} ${day}`
}

/**
 * Compact x-axis label for a trend bucket, e.g. `2026-08-23` → `Aug 23`,
 * `2026-W23` → `Jun 1` (that week's Monday), `2026-06` → `Jun`. Set
 * `includeYear` to disambiguate ranges that span calendar years.
 */
export function formatBucketLabel(bucket: string, options: { includeYear?: boolean } = {}): string {
  const includeYear = options.includeYear ?? false
  const date = parseBucketDate(bucket)
  if (!date || Number.isNaN(date.getTime())) return bucket
  if (ISO_MONTH_BUCKET.test(bucket)) return formatMonthCompact(date, includeYear)
  return formatMonthDayCompact(date, includeYear)
}

/** Full readable date for a trend bucket, e.g. `2026-08-23` → `23 Aug 2026`. */
export function formatChartBucketFullDate(bucket: string): string {
  const date = parseBucketDate(bucket)
  if (!date || Number.isNaN(date.getTime())) return bucket
  return formatMediumDate(date)
}

/**
 * Compact x-axis label for a clipped inclusive ISO date span, e.g.
 * `2026-06-05..2026-06-07` → `Jun 5–7`, `2026-02-26..2026-03-01` → `Feb 26–Mar 1`,
 * `2025-12-30..2026-01-04` → `Dec 30 '25–Jan 4 '26`.
 */
export function formatCompactDateSpan(
  startDate: string,
  endDate: string,
  options: { includeYear?: boolean } = {},
): string {
  if (!isValidDateOnly(startDate) || !isValidDateOnly(endDate) || startDate > endDate) {
    return startDate
  }
  const includeYear = options.includeYear ?? false
  if (startDate === endDate) return formatBucketLabel(startDate, { includeYear })

  const startObj = new Date(`${startDate}T12:00:00+08:00`)
  const endObj = new Date(`${endDate}T12:00:00+08:00`)
  const startYear = startDate.slice(0, 4)
  const endYear = endDate.slice(0, 4)
  if (startYear !== endYear) {
    return `${formatMonthDayCompact(startObj, true)}–${formatMonthDayCompact(endObj, true)}`
  }
  if (startDate.slice(0, 7) === endDate.slice(0, 7)) {
    const endDay = Number(endDate.slice(8, 10))
    const startParts = monthDayPartsFormatter(includeYear).formatToParts(startObj)
    const month = startParts.find((part) => part.type === 'month')?.value ?? ''
    const startDay = startParts.find((part) => part.type === 'day')?.value ?? ''
    const year = startParts.find((part) => part.type === 'year')?.value ?? ''
    const span = `${month} ${startDay}–${endDay}`
    return includeYear ? `${span} '${year}` : span
  }
  return `${formatMonthDayCompact(startObj, false)}–${formatMonthDayCompact(endObj, includeYear)}`
}

export interface ClippedTrendBucket {
  start: string
  end: string
  partial: boolean
}

/** Intersect a calendar bucket with an inclusive ISO date range, marking partial overlap. */
export function clipTrendBucketBounds(
  bucket: string,
  granularity: 'day' | 'week' | 'month',
  range: { start: string; end: string } | null,
): ClippedTrendBucket | null {
  const bounds = trendBucketDateBounds(bucket, granularity)
  if (!bounds) return null
  if (!range) return { start: bounds.start, end: bounds.end, partial: false }
  const start = bounds.start < range.start ? range.start : bounds.start
  const end = bounds.end > range.end ? range.end : bounds.end
  if (start > end) return null
  return { start, end, partial: start !== bounds.start || end !== bounds.end }
}

export interface SparseTrendWindow {
  totalPeriods: number
  hasInteriorGap: boolean
  first: ClippedTrendBucket | null
  last: ClippedTrendBucket | null
}

function parseSparsePeriodOrd(bucket: string, granularity: 'week' | 'month'): number | null {
  if (granularity === 'week') {
    const m = ISO_WEEK_BUCKET.exec(bucket)
    const mon = m?.[1] && m[2] ? isoWeekMondayOrd(Number(m[1]), Number(m[2])) : null
    return mon === null ? null : (mon + 3) / 7
  }
  const m = ISO_MONTH_BUCKET.exec(bucket)
  if (!m?.[1] || !m[2]) return null
  const [year, month] = [Number(m[1]), Number(m[2])]
  return year >= 1 && month >= 1 && month <= 12 ? year * 12 + (month - 1) : null
}

/**
 * Validate strictly increasing canonical week/month buckets inside a bounded inclusive
 * window in O(n) time / O(1) space, returning intersecting period count, interior-gap
 * flag, and clipped endpoint bounds.
 */
export function inspectSparseTrendBuckets(
  buckets: readonly string[],
  granularity: 'week' | 'month',
  range: { start: string; end: string } | null,
): SparseTrendWindow | null {
  if ((granularity !== 'week' && granularity !== 'month') || !range) return null
  if (range.start === '0001-01-01' || range.end === '9999-12-31') return null
  const startOrd = parseIsoDayOrd(range.start)
  const endOrd = parseIsoDayOrd(range.end)
  if (startOrd === null || endOrd === null || startOrd > endOrd) return null

  const periodOrd = (iso: string, dayOrd: number) =>
    granularity === 'week'
      ? (dayOrd - weekdayOrd(dayOrd) + 3) / 7
      : Number(iso.slice(0, 4)) * 12 + (Number(iso.slice(5, 7)) - 1)
  const rangeFirstOrd = periodOrd(range.start, startOrd)
  const rangeLastOrd = periodOrd(range.end, endOrd)

  let prevOrd = -Infinity
  let hasInteriorGap = false
  for (let i = 0; i < buckets.length; i += 1) {
    const ord = parseSparsePeriodOrd(buckets[i]!, granularity)
    if (ord === null || ord <= prevOrd || ord < rangeFirstOrd || ord > rangeLastOrd) return null
    if (i > 0 && ord - prevOrd > 1) hasInteriorGap = true
    prevOrd = ord
  }

  const totalPeriods = rangeLastOrd - rangeFirstOrd + 1
  if (buckets.length === 0) return { totalPeriods, hasInteriorGap: false, first: null, last: null }
  const first = clipTrendBucketBounds(buckets[0]!, granularity, range)
  const last =
    buckets.length > 1
      ? clipTrendBucketBounds(buckets[buckets.length - 1]!, granularity, range)
      : first
  return first && last ? { totalPeriods, hasInteriorGap, first, last } : null
}
