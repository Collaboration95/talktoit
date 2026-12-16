import {
  clipTrendBucketBounds,
  compactPeriodLabel,
  formatAnswerDistanceKm,
  formatBucketLabel,
  formatCompactDateSpan,
  formatSignedMetricValue,
  formatChartBucketFullDate,
  formatDateOnly,
  formatDateRange,
  formatDateTime,
  formatDurationFilterLine,
  formatDurationHoursMinutes,
  formatDurationMinutes,
  formatExactDurationMinutes,
  formatMeasuredAverage,
  formatMetricValue,
  formatOptionalDateRange,
  formatPlannerDate,
  formatPlannerDateRange,
  formatStepCount,
  formatStepTotal,
  formatStepTotalMagnitude,
  formatWeekday,
  inclusiveCalendarDays,
  inspectSparseTrendBuckets,
  isDateInIsoWeek,
  isFullCalendarMonth,
  isMeasuredValue,
  isValidDateOnly,
  isWeekBucket,
  shiftDateOnly,
  trendBucketDateBounds,
  trendSeriesCoversWindow,
} from '@/lib/format'

describe('format helpers', () => {
  it('validates calendar dates and shifts data days across leap and year boundaries', () => {
    expect(isValidDateOnly('2024-02-29')).toBe(true)
    expect(isValidDateOnly('2023-02-29')).toBe(false)
    expect(isValidDateOnly('2024-02-30')).toBe(false)
    expect(shiftDateOnly('2024-03-01', -1)).toBe('2024-02-29')
    expect(shiftDateOnly('2024-01-03', -6)).toBe('2023-12-28')
  })
  it('shows the local weekday and consistent step units for single days and totals', () => {
    expect(formatWeekday('2026-06-05')).toBe('Fri')
    expect(formatStepCount(1)).toBe('1 step')
    expect(formatStepCount(0, true)).toBe('0 total steps')
    expect(formatStepCount(10200)).toBe('10,200 steps')
    expect(formatStepTotalMagnitude(0.004)).toBe('<0.01')
    expect(formatStepTotalMagnitude(2026.4)).toBe('2,026.4')
    expect(formatStepTotal(0.995, true)).toBe('1 total step')
    expect(formatStepTotal(0.004, true)).toBe('<0.01 total steps')
    expect(isMeasuredValue(0)).toBe(true)
    expect(isMeasuredValue(null)).toBe(false)
    expect(isMeasuredValue(Number.NaN)).toBe(false)
  })

  it('rounds duration to whole minutes', () => {
    expect(formatDurationMinutes(61.051)).toBe('61 min')
  })

  it('formats exact duration thresholds without rounding fractions or dropping zero', () => {
    const valid = [
      [0, '0 min'],
      [-0, '0 min'],
      [30, '30 min'],
      [1200, '1,200 min'],
      [29.5, '29.5 min'],
      [0.4, '0.4 min'],
      [1250.25, '1,250.25 min'],
      [0.00001, '0.00001 min'],
      [1e-7, '0.0000001 min'],
      [0.3333333333333333, '0.3333333333333333 min'],
    ] as const
    for (const [value, expected] of valid) {
      expect(formatExactDurationMinutes(value)).toBe(expected)
      expect(formatDurationFilterLine(value)).toBe(`Duration filter · At least ${expected}`)
    }
    for (const bad of [null, undefined, -1, Number.NaN, Infinity]) {
      expect(formatExactDurationMinutes(bad)).toBeNull()
      expect(formatDurationFilterLine(bad)).toBeNull()
    }
  })

  it('formats metric values with unit-aware precision', () => {
    expect(formatMetricValue(26.46694, 'km')).toBe('26.5 km')
    expect(formatMetricValue(2688.8378, 'kJ')).toBe('2,689 kJ')
  })

  it('keeps a short recorded answer distance distinct from zero and missing', () => {
    for (const [value, unit, expected] of [
      [40, 'm', '<0.1 km'],
      [50, 'm', '0.1 km'],
      [60, 'm', '0.1 km'],
      [5e-324, 'm', '<0.1 km'],
      [0, 'm', '0 km'],
      [124_500, 'm', '124.5 km'],
      [0.04, 'km', '<0.1 km'],
      [0.05, 'km', '0.1 km'],
      [0, 'km', '0 km'],
      [1234.56, 'km', '1,234.6 km'],
    ] as const) {
      expect(formatAnswerDistanceKm(value, unit)).toBe(expected)
    }
    expect(formatAnswerDistanceKm(null, 'm')).toBeNull()
    // Charts and other readings keep their rounding.
    expect(formatMetricValue(0.04, 'km')).toBe('0 km')
  })

  it('formats dates in Singapore time', () => {
    expect(formatDateOnly('2026-06-08')).toContain('2026')
    expect(formatDateTime('2026-06-08T20:08:48+08:00')).toContain('2026')
    expect(formatDateOnly('2026-08-23T23:30:00+00:00')).toContain('24 Aug 2026')
  })
})

describe('trend bucket labels', () => {
  it('formats day buckets as compact month-day labels', () => {
    expect(formatBucketLabel('2026-08-23')).toBe('Aug 23')
    expect(formatBucketLabel('2026-08-23', { includeYear: true })).toBe("Aug 23 '26")
  })

  it('formats week buckets as their Monday date', () => {
    expect(isWeekBucket('2026-W23')).toBe(true)
    expect(isWeekBucket('2026-08-23')).toBe(false)
    expect(isWeekBucket('2026-06')).toBe(false)
    expect(isWeekBucket('2026-W')).toBe(false)
    expect(formatBucketLabel('2026-W23')).toBe('Jun 1')
    expect(formatBucketLabel('2026-W23', { includeYear: true })).toBe("Jun 1 '26")
  })

  it('formats month buckets as month names', () => {
    expect(formatBucketLabel('2026-06')).toBe('Jun')
    expect(formatBucketLabel('2026-06', { includeYear: true })).toBe("Jun '26")
  })

  it('formats full bucket dates for tooltips', () => {
    expect(formatChartBucketFullDate('2026-08-23')).toBe('23 Aug 2026')
    expect(formatChartBucketFullDate('2026-W23')).toBe('1 Jun 2026')
    expect(formatChartBucketFullDate('2026-06')).toBe('1 Jun 2026')
  })

  it('passes through unrecognized labels unchanged', () => {
    expect(formatBucketLabel('not-a-bucket')).toBe('not-a-bucket')
    expect(formatBucketLabel('2026-6-1')).toBe('2026-6-1')
    expect(formatChartBucketFullDate('not-a-bucket')).toBe('not-a-bucket')
  })

  it('disambiguates week buckets across an ISO year boundary', () => {
    // ISO 2026-W52 starts 2026-12-21; ISO 2027-W01 starts 2027-01-04.
    expect(formatBucketLabel('2026-W52')).toBe('Dec 21')
    expect(formatBucketLabel('2026-W52', { includeYear: true })).toBe("Dec 21 '26")
    expect(formatBucketLabel('2027-W01')).toBe('Jan 4')
    expect(formatBucketLabel('2027-W01', { includeYear: true })).toBe("Jan 4 '27")
    expect(formatChartBucketFullDate('2026-W52')).toBe('21 Dec 2026')
    expect(formatChartBucketFullDate('2027-W01')).toBe('4 Jan 2027')
    expect(isDateInIsoWeek('2026-06-05', '2026-W23')).toBe(true)
    expect(isDateInIsoWeek('2026-06-05', '2026-W22')).toBe(false)
    expect(isDateInIsoWeek('2026-06-05', '2026-W24')).toBe(false)
    // 2025-12-29 belongs to ISO 2026-W01 (2025 has 52 ISO weeks).
    expect(isDateInIsoWeek('2025-12-29', '2026-W01')).toBe(true)
    expect(isDateInIsoWeek('2025-12-29', '2025-W52')).toBe(false)
    expect(isDateInIsoWeek('2025-12-29', '2025-W53')).toBe(false)
    // 2026 has 53 ISO weeks: 2026-W53 spans 2026-12-28 through 2027-01-03.
    expect(isDateInIsoWeek('2027-01-03', '2026-W53')).toBe(true)
    expect(isDateInIsoWeek('2027-01-03', '2027-W01')).toBe(false)
    expect(isDateInIsoWeek('2027-01-04', '2026-W53')).toBe(false)
    expect(isDateInIsoWeek('2027-01-04', '2027-W01')).toBe(true)
    expect(isDateInIsoWeek('2026-06-05', '2026-W00')).toBe(false)
    expect(isDateInIsoWeek('2026-06-05', '2026-W54')).toBe(false)
  })

  it('disambiguates month and day buckets across a calendar year boundary', () => {
    expect(formatBucketLabel('2026-12', { includeYear: true })).toBe("Dec '26")
    expect(formatBucketLabel('2027-01', { includeYear: true })).toBe("Jan '27")
    expect(formatBucketLabel('2026-12-31', { includeYear: true })).toBe("Dec 31 '26")
    expect(formatBucketLabel('2027-01-01', { includeYear: true })).toBe("Jan 1 '27")
  })

  it('handles sparse and malformed buckets without throwing', () => {
    expect(formatBucketLabel('')).toBe('')
    expect(formatBucketLabel('2026-W')).toBe('2026-W')
    expect(formatBucketLabel(' 2026-08-23')).toBe(' 2026-08-23')
    expect(formatBucketLabel('2026-13-40')).toBe('2026-13-40')
    expect(formatChartBucketFullDate('')).toBe('')
    expect(formatChartBucketFullDate('2026-13-40')).toBe('2026-13-40')
  })
})

it('formats sleep coverage hours as whole measured minutes by default', () => {
  expect(formatMetricValue(2.5, 'hours')).toBe('150 min')
  expect(formatMetricValue(7, 'hours')).toBe('420 min')
  expect(formatMetricValue(7.5, 'hours')).toBe('450 min')
  expect(formatMetricValue(1 / 60, 'hours')).toBe('1 min')
  expect(formatMetricValue(0, 'hours')).toBe('0 min')
  expect(formatMetricValue(null, 'hours')).toBeNull()
  expect(formatDurationMinutes(90)).toBe('90 min')
})

it('formats opt-in compact hour-minute durations with whole-minute rollover', () => {
  expect(formatDurationHoursMinutes(0)).toBe('0 min')
  expect(formatDurationHoursMinutes(-0.001)).toBe('0 min')
  expect(formatDurationHoursMinutes(0.5)).toBe('30 min')
  expect(formatDurationHoursMinutes(59.4 / 60)).toBe('59 min')
  expect(formatDurationHoursMinutes(59.6 / 60)).toBe('1 h')
  expect(formatDurationHoursMinutes(6 + 59.6 / 60)).toBe('7 h')
  expect(formatDurationHoursMinutes(7)).toBe('7 h')
  expect(formatDurationHoursMinutes(7 + 1 / 60)).toBe('7 h 1 min')
  expect(formatDurationHoursMinutes(7.5)).toBe('7 h 30 min')
  expect(formatDurationHoursMinutes(-59.6 / 60)).toBe('-1 h')
  expect(formatDurationHoursMinutes(-1.5)).toBe('-1 h 30 min')
  expect(formatDurationHoursMinutes(75.708 / 60)).toBe('1 h 16 min')
  expect(formatDurationHoursMinutes(24)).toBe('24 h')
  expect(formatDurationHoursMinutes(-0)).toBe('0 min')
  expect(formatDurationHoursMinutes(null)).toBeNull()
  expect(formatDurationHoursMinutes(Number.NaN)).toBeNull()
  expect(formatDurationHoursMinutes(Number.POSITIVE_INFINITY)).toBeNull()
  expect(formatDurationHoursMinutes(Number.NEGATIVE_INFINITY)).toBeNull()
})

it('keeps date ranges short without inferring year or month across boundaries', () => {
  expect(formatDateRange('2026-06-05', '2026-06-05')).toBe('5 Jun 2026')
  expect(formatDateRange('2026-06-05', '2026-06-06')).toBe('5 Jun 2026 to 6 Jun 2026')
  expect(formatDateOnly('2026-09-09')).toBe('9 Sep 2026')
  expect(formatChartBucketFullDate('2026-09-09')).toBe('9 Sep 2026')
  expect(compactPeriodLabel('1 Jan 2024 to 1 Jan 2024')).toBe('1 Jan 2024')
  expect(compactPeriodLabel('1 Jun 2026 to 7 Jun 2026')).toBe('1–7 Jun 2026')
  expect(compactPeriodLabel('30 Jun 2026 to 2 Jul 2026')).toBe('30 Jun – 2 Jul 2026')
  expect(compactPeriodLabel('30 Dec 2025 to 2 Jan 2026')).toBe('30 Dec 2025 to 2 Jan 2026')
  expect(compactPeriodLabel('06 Jun 2026 to 08 Jun 2026')).toBe('6–8 Jun 2026')
  expect(compactPeriodLabel('01 Jun 2026 to 01 Jun 2026')).toBe('1 Jun 2026')
  expect(compactPeriodLabel('Last month')).toBe('Last month')
})

it('formats optional bounded and one-sided spans and rejects malformed or reversed dates', () => {
  expect(formatOptionalDateRange('2026-06-06', '2026-06-08')).toBe('6 Jun 2026 to 8 Jun 2026')
  expect(formatOptionalDateRange('2026-06-06', '2026-06-06')).toBe('6 Jun 2026')
  expect(formatOptionalDateRange('2026-06-06', null)).toBe('From 6 Jun 2026')
  expect(formatOptionalDateRange(undefined, '2026-06-08')).toBe('Through 8 Jun 2026')
  expect(formatOptionalDateRange(null, null)).toBeNull()
  expect(formatOptionalDateRange('2026-06-08', '2026-06-06')).toBeNull()
  expect(formatOptionalDateRange('2026-02-30', '2026-06-08')).toBeNull()
  expect(formatOptionalDateRange('2026-06-06', '2026-02-30')).toBeNull()
  expect(formatOptionalDateRange('2026-06-06T00:00:00Z', null)).toBeNull()
})

it('detects complete calendar months including leap February without accepting partial spans', () => {
  expect(isFullCalendarMonth('2026-06-01', '2026-06-30')).toBe(true)
  expect(isFullCalendarMonth('2024-02-01', '2024-02-29')).toBe(true)
  expect(isFullCalendarMonth('2026-02-01', '2026-02-28')).toBe(true)
  expect(isFullCalendarMonth('2026-06-06', '2026-06-08')).toBe(false)
  expect(isFullCalendarMonth('2026-06-01', '2026-06-08')).toBe(false)
  expect(isFullCalendarMonth('2024-02-01', '2024-02-28')).toBe(false)
  expect(isFullCalendarMonth('2026-05-01', '2026-06-30')).toBe(false)
  expect(isFullCalendarMonth('2026-02-30', '2026-02-30')).toBe(false)
})

it('uses the singular for one measured session and changes of one session', () => {
  expect(formatMetricValue(0, 'sessions')).toBe('0 sessions')
  expect(formatMetricValue(1, 'sessions')).toBe('1 session')
  expect(formatMetricValue(11, 'sessions')).toBe('11 sessions')
  expect(formatSignedMetricValue(1, 'sessions')).toBe('+1 session')
  expect(formatSignedMetricValue(-1, 'sessions')).toBe('-1 session')
  expect(formatSignedMetricValue(0, 'sessions')).toBe('0 sessions')
})

it('distinguishes small changes, no change and missing values with consistent units', () => {
  expect(formatSignedMetricValue(1.5, 'hours')).toBe('+90 min')
  expect(formatSignedMetricValue(0.03, 'km')).toBe('Up <0.1 km')
  expect(formatSignedMetricValue(-0.2, 'bpm')).toBe('Down <1 bpm')
  expect(formatSignedMetricValue(-0, 'ms')).toBe('0 ms')
  expect(formatSignedMetricValue(null, 'bpm')).toBe('—')
  expect(formatSignedMetricValue(-1234.56, 'kJ')).toBe('-1,235 kJ')
})

it('formats positive measured averages below 0.5 as <1 while preserving zero, null and negatives', () => {
  expect(formatMeasuredAverage(0.4, 'steps/day')).toBe('<1 steps/day')
  expect(formatMeasuredAverage(0.4, 'ms')).toBe('<1 ms')
  expect(formatMeasuredAverage(0.4, '')).toBe('<1')
  expect(formatMeasuredAverage(0.5, 'bpm')).toBe('1 bpm')
  expect(formatMeasuredAverage(0, 'ms')).toBe('0 ms')
  expect(formatMeasuredAverage(-0, 'ms')).toBe('0 ms')
  expect(formatMeasuredAverage(null, 'ms')).toBeNull()
  expect(formatMeasuredAverage(-0.4, 'ms')).toBe(formatMetricValue(-0.4, 'ms'))
  expect(formatMeasuredAverage(-2.6, 'ms')).toBe('-3 ms')
  expect(formatMeasuredAverage(0.4, 'km')).toBe('0.4 km')
  expect(formatMeasuredAverage(0.4, 'hours')).toBe('24 min')
  expect(formatMetricValue(0.4, 'bpm')).toBe('0 bpm')
})

it('resolves exact calendar bounds for day, ISO week, and month buckets including extreme years', () => {
  expect(trendBucketDateBounds('2026-06-05', 'day')).toEqual({
    start: '2026-06-05',
    end: '2026-06-05',
  })
  expect(trendBucketDateBounds('0001-01-02', 'day')).toEqual({
    start: '0001-01-02',
    end: '0001-01-02',
  })
  expect(trendBucketDateBounds('2026-W23', 'week')).toEqual({
    start: '2026-06-01',
    end: '2026-06-07',
  })
  expect(trendBucketDateBounds('2026-W01', 'week')).toEqual({
    start: '2025-12-29',
    end: '2026-01-04',
  })
  expect(trendBucketDateBounds('2026-W53', 'week')).toEqual({
    start: '2026-12-28',
    end: '2027-01-03',
  })
  expect(trendBucketDateBounds('0001-W01', 'week')).toEqual({
    start: '0001-01-01',
    end: '0001-01-07',
  })
  expect(trendBucketDateBounds('0050-W01', 'week')).toEqual({
    start: '0050-01-03',
    end: '0050-01-09',
  })
  expect(trendBucketDateBounds('9999-W52', 'week')).toEqual({
    start: '9999-12-27',
    end: '9999-12-31',
  })
  expect(trendBucketDateBounds('9999-W53', 'week')).toBeNull()
  expect(trendBucketDateBounds('2025-W53', 'week')).toBeNull()
  expect(trendBucketDateBounds('0000-W01', 'week')).toBeNull()
  expect(trendBucketDateBounds('0001-01', 'month')).toEqual({
    start: '0001-01-01',
    end: '0001-01-31',
  })
  expect(trendBucketDateBounds('0004-02', 'month')).toEqual({
    start: '0004-02-01',
    end: '0004-02-29',
  })
  expect(trendBucketDateBounds('0099-02', 'month')).toEqual({
    start: '0099-02-01',
    end: '0099-02-28',
  })
  expect(trendBucketDateBounds('2024-02', 'month')).toEqual({
    start: '2024-02-01',
    end: '2024-02-29',
  })
  expect(trendBucketDateBounds('2026-02', 'month')).toEqual({
    start: '2026-02-01',
    end: '2026-02-28',
  })
  expect(trendBucketDateBounds('2026-06-05', 'week')).toBeNull()
  expect(trendBucketDateBounds('2026-02-30', 'day')).toBeNull()
  expect(trendBucketDateBounds('2026-13', 'month')).toBeNull()
})

it('validates complete ordered bounded windows in O(1) without untrusted range allocation', () => {
  expect(
    trendSeriesCoversWindow(
      [{ bucket: '2020-W53' }, { bucket: '2021-W01' }],
      'week',
      '2020-12-28',
      '2021-01-04',
    ),
  ).toBe(true)
  expect(
    trendSeriesCoversWindow([{ bucket: '0001-W01' }], 'week', '0001-01-02', '0001-01-02'),
  ).toBe(true)
  expect(
    trendSeriesCoversWindow([{ bucket: '9999-W52' }], 'week', '9999-12-27', '9999-12-30'),
  ).toBe(true)
  expect(trendSeriesCoversWindow([], 'day', '0001-01-02', '9999-12-30')).toBe(true)
  // Huge untrusted range rejects non-matching length in O(1) without allocating buckets.
  expect(
    trendSeriesCoversWindow([{ bucket: '2026-06-05' }], 'day', '0001-01-02', '9999-12-30'),
  ).toBe(false)
  expect(
    trendSeriesCoversWindow([{ bucket: '2026-W23' }], 'week', '2026-06-05', '2026-06-09'),
  ).toBe(false)
  expect(
    trendSeriesCoversWindow(
      [{ bucket: '2026-W23' }, { bucket: '2026-W23' }],
      'week',
      '2026-06-05',
      '2026-06-09',
    ),
  ).toBe(false)
  expect(
    trendSeriesCoversWindow(
      [{ bucket: '2026-W24' }, { bucket: '2026-W23' }],
      'week',
      '2026-06-05',
      '2026-06-09',
    ),
  ).toBe(false)
})

it('formats compact axis spans across same-month, cross-month, and cross-year dates', () => {
  expect(formatCompactDateSpan('2026-06-05', '2026-06-05')).toBe('Jun 5')
  expect(formatCompactDateSpan('2026-06-05', '2026-06-07')).toBe('Jun 5–7')
  expect(formatCompactDateSpan('2026-06-08', '2026-06-09', { includeYear: true })).toBe(
    "Jun 8–9 '26",
  )
  expect(formatCompactDateSpan('2026-02-26', '2026-03-01')).toBe('Feb 26–Mar 1')
  expect(formatCompactDateSpan('2026-02-26', '2026-03-01', { includeYear: true })).toBe(
    "Feb 26–Mar 1 '26",
  )
  expect(formatCompactDateSpan('2025-12-30', '2026-01-04')).toBe("Dec 30 '25–Jan 4 '26")
  expect(formatCompactDateSpan('2026-06-09', '2026-06-05')).toBe('2026-06-09')
})

it('counts inclusive calendar days across leap, year, and invalid date edges', () => {
  expect(inclusiveCalendarDays('2026-06-05', '2026-06-05')).toBe(1)
  expect(inclusiveCalendarDays('2026-06-01', '2026-06-07')).toBe(7)
  expect(inclusiveCalendarDays('2024-02-01', '2024-02-29')).toBe(29)
  expect(inclusiveCalendarDays('2026-02-01', '2026-02-28')).toBe(28)
  expect(inclusiveCalendarDays('2025-12-30', '2026-01-04')).toBe(6)
  expect(inclusiveCalendarDays('0001-01-02', '0001-01-07')).toBe(6)
  expect(inclusiveCalendarDays('9999-12-27', '9999-12-30')).toBe(4)
  for (const [a, b] of [
    ['2026-06-07', '2026-06-01'],
    ['2026-02-29', '2026-03-01'],
    ['2026-6-1', '2026-06-07'],
    ['0000-01-01', '0000-01-02'],
  ] as const) {
    expect(inclusiveCalendarDays(a, b)).toBeNull()
  }
})

it('intersects trend buckets with inclusive date bounds and flags partial spans accurately', () => {
  expect(
    clipTrendBucketBounds('2026-W22', 'week', { start: '2026-05-28', end: '2026-06-10' }),
  ).toEqual({ start: '2026-05-28', end: '2026-05-31', partial: true })
  expect(
    clipTrendBucketBounds('2026-W23', 'week', { start: '2026-05-28', end: '2026-06-10' }),
  ).toEqual({ start: '2026-06-01', end: '2026-06-07', partial: false })
  expect(
    clipTrendBucketBounds('2026-W24', 'week', { start: '2026-05-28', end: '2026-06-10' }),
  ).toEqual({ start: '2026-06-08', end: '2026-06-10', partial: true })
  expect(
    clipTrendBucketBounds('2026-W24', 'week', { start: '2026-06-09', end: '2026-06-10' }),
  ).toEqual({ start: '2026-06-09', end: '2026-06-10', partial: true })
  expect(
    clipTrendBucketBounds('2026-W22', 'week', { start: '2026-05-31', end: '2026-06-10' }),
  ).toEqual({ start: '2026-05-31', end: '2026-05-31', partial: true })
  expect(
    clipTrendBucketBounds('2026-W01', 'week', { start: '2025-12-30', end: '2026-01-14' }),
  ).toEqual({ start: '2025-12-30', end: '2026-01-04', partial: true })
  expect(
    clipTrendBucketBounds('2026-W01', 'week', { start: '2026-01-01', end: '2026-01-14' }),
  ).toEqual({ start: '2026-01-01', end: '2026-01-04', partial: true })
  expect(
    clipTrendBucketBounds('2026-W01', 'week', { start: '2025-12-15', end: '2025-12-31' }),
  ).toEqual({ start: '2025-12-29', end: '2025-12-31', partial: true })
  expect(
    clipTrendBucketBounds('2026-W22', 'week', { start: '2026-06-01', end: '2026-06-10' }),
  ).toBeNull()
  expect(clipTrendBucketBounds('2026-W23', 'week', null)).toEqual({
    start: '2026-06-01',
    end: '2026-06-07',
    partial: false,
  })
  expect(
    clipTrendBucketBounds('2025-W53', 'week', { start: '2025-12-29', end: '2026-01-04' }),
  ).toBeNull()
})

it('validates sparse week/month windows in O(n) with leap, ISO-53, gap, and malformed guards', () => {
  const w = (b: readonly string[], g: 'week' | 'month', start: string, end: string) =>
    inspectSparseTrendBuckets(b, g, { start, end })

  expect(w(['2025-W22', '2025-W24'], 'week', '2025-05-28', '2025-06-10')).toEqual({
    totalPeriods: 3,
    hasInteriorGap: true,
    first: { start: '2025-05-28', end: '2025-06-01', partial: true },
    last: { start: '2025-06-09', end: '2025-06-10', partial: true },
  })
  for (const [b, g, s, e, expected] of [
    [['2025-W22', '2025-W23', '2025-W24'], 'week', '2025-05-28', '2025-06-10', [3, false, true]],
    [['2025-W23'], 'week', '2025-05-26', '2025-06-15', [3, false, false]],
    [['2025-01', '2025-12', '2026-01'], 'month', '2025-01-20', '2026-01-10', [13, true, true]],
    [['2024-02'], 'month', '2024-02-01', '2024-02-29', [1, false, false]],
    [['2020-W53', '2021-W01'], 'week', '2020-12-28', '2021-01-05', [2, false, false]],
    [['2026-W53'], 'week', '2026-12-28', '2027-01-03', [1, false, false]],
  ] as const) {
    const res = w(b, g, s, e)
    expect([res?.totalPeriods, res?.hasInteriorGap, res?.first?.partial]).toEqual(expected)
  }
  expect(
    w(['2025-W22', '2025-W24'], 'week', '0002-01-01', '9998-12-31')?.totalPeriods,
  ).toBeGreaterThan(500_000)

  for (const [b, g, s, e] of [
    [['2025-W53'], 'week', '2025-12-29', '2026-01-04'],
    [['2025-W22', '2025-W22'], 'week', '2025-05-26', '2025-06-15'],
    [['2025-W24', '2025-W22'], 'week', '2025-05-26', '2025-06-15'],
    [['2025-06'], 'week', '2025-06-01', '2025-06-30'],
    [['2025-W22'], 'month', '2025-05-26', '2025-06-15'],
    [['2025-W22', '2025-W25'], 'week', '2025-05-28', '2025-06-10'],
    [['2025-W22', '2025-W24'], 'week', '2025-06-10', '2025-05-28'],
    [['2025-W22', '2025-W24'], 'week', '2025-02-30', '2025-06-10'],
    [['2025-W22', '2025-W24'], 'week', '0001-01-01', '2025-06-10'],
  ] as const) {
    expect(w(b, g, s, e)).toBeNull()
  }
  expect(inspectSparseTrendBuckets(['2025-W22', '2025-W24'], 'week', null)).toBeNull()
})

it('formats deterministic English planner dates and preserves equal range endpoints', () => {
  expect(formatPlannerDate('2026-06-04')).toBe('4 Jun 2026')
  expect(formatPlannerDate('0001-01-02')).toBe('2 Jan 0001')
  expect(formatPlannerDate('2024-02-29')).toBe('29 Feb 2024')
  expect(formatPlannerDate('2026-09-01')).toBe('1 Sep 2026')
  expect(formatPlannerDate('9999-12-30')).toBe('30 Dec 9999')
  expect(
    Array.from({ length: 12 }, (_, idx) =>
      formatPlannerDate(`2026-${String(idx + 1).padStart(2, '0')}-01`),
    ),
  ).toEqual([
    '1 Jan 2026',
    '1 Feb 2026',
    '1 Mar 2026',
    '1 Apr 2026',
    '1 May 2026',
    '1 Jun 2026',
    '1 Jul 2026',
    '1 Aug 2026',
    '1 Sep 2026',
    '1 Oct 2026',
    '1 Nov 2026',
    '1 Dec 2026',
  ])
  for (const invalid of ['2026-02-30', '0000-01-01', '2026-6-4', 'not-a-date']) {
    expect(formatPlannerDate(invalid)).toBe(invalid)
  }

  expect(formatPlannerDateRange('2026-06-04', '2026-06-10')).toBe('4 Jun 2026 to 10 Jun 2026')
  expect(formatPlannerDateRange('2026-06-10', '2026-06-10')).toBe('10 Jun 2026 to 10 Jun 2026')
  expect(formatPlannerDateRange('0001-01-02', '0001-01-02')).toBe('2 Jan 0001 to 2 Jan 0001')
  expect(formatPlannerDateRange('2025-12-28', '2026-01-03')).toBe('28 Dec 2025 to 3 Jan 2026')
  expect(formatPlannerDateRange('2024-02-29', '2024-03-06')).toBe('29 Feb 2024 to 6 Mar 2024')
  expect(formatPlannerDateRange('2026-09-01', '2026-09-07')).toBe('1 Sep 2026 to 7 Sep 2026')
  expect(formatPlannerDateRange('2026-02-30', '2026-03-01')).toBe('2026-02-30 to 2026-03-01')
  expect(formatPlannerDateRange('2026-06-10', '2026-06-04')).toBe('2026-06-10 to 2026-06-04')
})
