import {
  isDraftKindSupportedForDays,
  resolveDashboardWeekDraft,
  resolveDashboardWeekWindow,
} from '@/lib/dashboard-week'

const coverage = (start: string, end: string) => ({ start, end })

describe('resolveDashboardWeekWindow calendar bounds', () => {
  it('stops at 9999-12-31 without overflow and clamps year-one defaults to legal calendar days', () => {
    expect(resolveDashboardWeekWindow('9999-12-31', '9999-12-31')).toEqual({
      start: '9999-12-31',
      end: '9999-12-31',
      dates: ['9999-12-31'],
    })
    expect(resolveDashboardWeekWindow(undefined, '9999-12-31')).toEqual({
      start: '9999-12-25',
      end: '9999-12-31',
      dates: [
        '9999-12-25',
        '9999-12-26',
        '9999-12-27',
        '9999-12-28',
        '9999-12-29',
        '9999-12-30',
        '9999-12-31',
      ],
    })
    expect(resolveDashboardWeekWindow(undefined, '0001-01-03')).toEqual({
      start: '0001-01-01',
      end: '0001-01-03',
      dates: ['0001-01-01', '0001-01-02', '0001-01-03'],
    })
    expect(resolveDashboardWeekWindow(undefined, '0001-01-01')).toEqual({
      start: '0001-01-01',
      end: '0001-01-01',
      dates: ['0001-01-01'],
    })
    expect(resolveDashboardWeekWindow('0000-12-31', '0001-01-03')).toBeNull()
    expect(resolveDashboardWeekWindow('2026-06-10', '2026-06-09')).toBeNull()
  })
})

describe('isDraftKindSupportedForDays', () => {
  it('allows 1–7 days for comparison and 2–7 days for average only', () => {
    expect(isDraftKindSupportedForDays('comparison', 0)).toBe(false)
    expect(isDraftKindSupportedForDays('comparison', 1)).toBe(true)
    expect(isDraftKindSupportedForDays('comparison', 7)).toBe(true)
    expect(isDraftKindSupportedForDays('comparison', 8)).toBe(false)
    expect(isDraftKindSupportedForDays('average', 1)).toBe(false)
    expect(isDraftKindSupportedForDays('average', 2)).toBe(true)
    expect(isDraftKindSupportedForDays('average', 7)).toBe(true)
    expect(isDraftKindSupportedForDays('average', 8)).toBe(false)
  })
})

describe('resolveDashboardWeekDraft', () => {
  const june = coverage('2026-03-09', '2026-06-10')
  const tenDayDemo = coverage('2026-06-01', '2026-06-10')

  it.each([
    // Shown window → the same number of days just before it.
    [undefined, '2026-06-10', june, '4 Jun 2026 to 10 Jun 2026 vs 28 May 2026 to 3 Jun 2026'],
    // A 30-day or longer period still compares only the seven days the hero shows.
    ['2026-05-12', '2026-06-10', june, '4 Jun 2026 to 10 Jun 2026 vs 28 May 2026 to 3 Jun 2026'],
    ['2026-06-10', '2026-06-10', june, '10 Jun 2026 to 10 Jun 2026 vs 9 Jun 2026 to 9 Jun 2026'],
    ['2026-06-09', '2026-06-10', june, '9 Jun 2026 to 10 Jun 2026 vs 7 Jun 2026 to 8 Jun 2026'],
    ['2026-06-08', '2026-06-10', june, '8 Jun 2026 to 10 Jun 2026 vs 5 Jun 2026 to 7 Jun 2026'],
    ['2026-06-07', '2026-06-10', june, '7 Jun 2026 to 10 Jun 2026 vs 3 Jun 2026 to 6 Jun 2026'],
    ['2026-06-05', '2026-06-10', june, '5 Jun 2026 to 10 Jun 2026 vs 30 May 2026 to 4 Jun 2026'],
    // Single-day comparison still wins on a short import when the previous day is covered.
    [
      '2026-06-02',
      '2026-06-02',
      tenDayDemo,
      '2 Jun 2026 to 2 Jun 2026 vs 1 Jun 2026 to 1 Jun 2026',
    ],
    // Leap day, September, year-one, and year boundaries.
    [
      '2024-02-29',
      '2024-03-01',
      coverage('2024-02-27', '2024-03-01'),
      '29 Feb 2024 to 1 Mar 2024 vs 27 Feb 2024 to 28 Feb 2024',
    ],
    [
      '2024-03-01',
      '2024-03-07',
      coverage('2024-02-01', '2024-03-31'),
      '1 Mar 2024 to 7 Mar 2024 vs 23 Feb 2024 to 29 Feb 2024',
    ],
    [
      '2026-01-01',
      '2026-01-07',
      coverage('2025-12-01', '2026-01-31'),
      '1 Jan 2026 to 7 Jan 2026 vs 25 Dec 2025 to 31 Dec 2025',
    ],
    [
      '2026-09-01',
      '2026-09-07',
      coverage('2026-08-25', '2026-09-07'),
      '1 Sep 2026 to 7 Sep 2026 vs 25 Aug 2026 to 31 Aug 2026',
    ],
    [
      '0001-01-09',
      '0001-01-15',
      coverage('0001-01-02', '0001-01-31'),
      '9 Jan 0001 to 15 Jan 0001 vs 2 Jan 0001 to 8 Jan 0001',
    ],
    // The earlier period starts exactly at coverage start.
    ['2026-03-16', '2026-03-22', june, '16 Mar 2026 to 22 Mar 2026 vs 9 Mar 2026 to 15 Mar 2026'],
  ])(
    'prefers comparison verbatim for %s..%s when prior coverage is sufficient',
    (start, end, cov, expected) => {
      expect(resolveDashboardWeekDraft(start, end, cov)).toEqual({
        kind: 'comparison',
        question: `Compare steps from ${expected}`,
      })
    },
  )

  it.each([
    // Default 10-day demo shows 4–10 Jun; prior 28 May–3 Jun predates import start.
    [undefined, '2026-06-10', tenDayDemo, 'Average daily steps from 4 Jun 2026 to 10 Jun 2026'],
    // Clipped 10-day explicit selection still uses the shown 7 covered days.
    ['2026-06-01', '2026-06-10', tenDayDemo, 'Average daily steps from 4 Jun 2026 to 10 Jun 2026'],
    // Shorter 2–6 day covered windows whose prior equal range predates import start.
    ['2026-06-02', '2026-06-03', tenDayDemo, 'Average daily steps from 2 Jun 2026 to 3 Jun 2026'],
    ['2026-06-02', '2026-06-05', tenDayDemo, 'Average daily steps from 2 Jun 2026 to 5 Jun 2026'],
    // Prior 7-day comparison starting 1 day before coverage now falls back to daily average.
    ['2026-03-15', '2026-03-21', june, 'Average daily steps from 15 Mar 2026 to 21 Mar 2026'],
    // Leap 2-day, September, and year-one boundaries when prior range predates coverage.
    [
      '2024-02-29',
      '2024-03-01',
      coverage('2024-02-28', '2024-03-01'),
      'Average daily steps from 29 Feb 2024 to 1 Mar 2024',
    ],
    [
      '2026-09-01',
      '2026-09-07',
      coverage('2026-09-01', '2026-09-07'),
      'Average daily steps from 1 Sep 2026 to 7 Sep 2026',
    ],
    [
      '0001-01-09',
      '0001-01-15',
      coverage('0001-01-05', '0001-01-15'),
      'Average daily steps from 9 Jan 0001 to 15 Jan 0001',
    ],
  ])(
    'falls back to daily average for %s..%s when prior coverage is short',
    (start, end, cov, expected) => {
      expect(resolveDashboardWeekDraft(start, end, cov)).toEqual({
        kind: 'average',
        question: expected,
      })
    },
  )

  it.each([
    ['1-day window without prior coverage', '2026-06-01', '2026-06-01', tenDayDemo],
    [
      'short import default display partially before coverage',
      undefined,
      '2026-06-10',
      coverage('2026-06-05', '2026-06-10'),
    ],
    [
      'clipped explicit range still starting before coverage',
      '2026-06-01',
      '2026-06-10',
      coverage('2026-06-05', '2026-06-10'),
    ],
    ['window ending after coverage', '2026-06-08', '2026-06-11', june],
    ['short-import window ending after coverage', '2026-06-05', '2026-06-11', tenDayDemo],
    [
      'first calendar day comparison boundary',
      '0001-01-02',
      '0001-01-02',
      coverage('0001-01-01', '0001-01-31'),
    ],
    [
      'prior shift underflowing into year zero',
      '0001-01-02',
      '0001-01-03',
      coverage('0001-01-01', '0001-01-31'),
    ],
    [
      'prior shift landing on first calendar sentinel',
      '0001-01-03',
      '0001-01-04',
      coverage('0001-01-01', '0001-01-31'),
    ],
    [
      'clamped window starting on first calendar sentinel',
      undefined,
      '0001-01-03',
      coverage('0001-01-01', '0001-01-31'),
    ],
    [
      'single-day window on last calendar sentinel',
      '9999-12-31',
      '9999-12-31',
      coverage('9999-12-01', '9999-12-31'),
    ],
    [
      'window ending on last calendar sentinel',
      '9999-12-25',
      '9999-12-31',
      coverage('9999-12-20', '9999-12-31'),
    ],
    ['reversed coverage', '2026-06-04', '2026-06-10', coverage('2026-06-10', '2026-06-01')],
    ['invalid coverage date', '2026-06-04', '2026-06-10', coverage('2026-02-30', '2026-06-10')],
    ['inverted window endpoints', '2026-06-10', '2026-06-09', tenDayDemo],
    ['invalid window endpoint', '2026-02-30', '2026-06-10', tenDayDemo],
  ])('withholds both drafts for %s', (_label, start, end, cov) => {
    expect(resolveDashboardWeekDraft(start, end, cov)).toBeNull()
  })

  it('withholds a draft without an end date or coverage', () => {
    expect(resolveDashboardWeekDraft(undefined, undefined, june)).toBeNull()
    expect(resolveDashboardWeekDraft(undefined, '2026-06-10', null)).toBeNull()
  })
})
