import { fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { TrendResponse } from '@/api/dashboard'
import { DashboardWeek } from '@/components/dashboard-week'
import { STEP_COUNTING_NOTE } from '@/lib/step-method'

function makeSteps(points: Array<{ bucket: string; value: number | null }>): TrendResponse {
  return {
    metric_label: 'Steps',
    metric_unit: 'count',
    granularity: 'day',
    series: points,
  }
}

describe('DashboardWeek', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('renders only the last 7 calendar days ending at anchor, labels the total, and avoids duplicate live announcements', () => {
    const steps = makeSteps([
      { bucket: '2024-12-01', value: 25000 },
      { bucket: '2024-12-24', value: 18000 },
      { bucket: '2024-12-29', value: 8420 },
      { bucket: '2024-12-25', value: 4100 },
      { bucket: '2024-12-28', value: 10250 },
      { bucket: '2024-12-26', value: 6300 },
      { bucket: '2024-12-27', value: 0 },
      { bucket: '2024-12-30', value: null },
    ])

    render(<DashboardWeek steps={steps} end="2024-12-31" loading={false} failed={false} />)

    const region = screen.getByRole('region', { name: 'Steps' })
    expect(within(region).getByText('25–31 Dec 2024')).toBeVisible()
    // 4100 + 6300 + 0 + 10250 + 8420 = 29,070 (excludes Dec 1 and Dec 24)
    const total = within(region).getByLabelText('29,070 total steps')
    expect(within(total).getByText('29,070')).toBeVisible()
    expect(within(total).getByText('total')).toBeVisible()
    expect(within(region).getByText('5 of 7 days recorded')).toBeVisible()

    const buttons = within(region).getAllByRole('button')
    expect(buttons).toHaveLength(7)
    expect(buttons.map((b) => b.getAttribute('aria-label'))).toEqual([
      '25 Dec 2024: 4,100 steps',
      '26 Dec 2024: 6,300 steps',
      '27 Dec 2024: 0 steps',
      '28 Dec 2024: 10,250 steps',
      '29 Dec 2024: 8,420 steps',
      '30 Dec 2024: no reading',
      '31 Dec 2024: no reading',
    ])

    // Default inspector points to most recent recorded day (29 Dec), not last bucket (31 Dec),
    // and omits aria-live so button focus does not trigger duplicate announcements
    const inspector = within(region).getByLabelText('Selected day steps')
    expect(inspector).not.toHaveAttribute('aria-live')
    expect(inspector).toHaveTextContent('29 Dec 2024')
    expect(inspector).toHaveTextContent('8,420 steps')
    expect(buttons[4]).toHaveAttribute('aria-pressed', 'true')
    expect(buttons[6]).toHaveAttribute('aria-pressed', 'false')

    const notes = within(region).getAllByText(STEP_COUNTING_NOTE)
    expect(notes).toHaveLength(1)
    const group = within(region).getByRole('group', { name: 'Daily steps in this window' })
    expect(
      Boolean(group.compareDocumentPosition(notes[0]!) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true)
    expect(notes[0]!.closest('[role="status"], [role="alert"], [aria-live], button')).toBeNull()
  })

  it('scales very small vs large positive bars faithfully and renders visible 0 vs dash markers', () => {
    const steps = makeSteps([
      { bucket: '2024-12-25', value: 50 },
      { bucket: '2024-12-26', value: 0 },
      { bucket: '2024-12-27', value: 10000 },
      { bucket: '2024-12-28', value: null },
    ])

    render(
      <DashboardWeek
        steps={steps}
        end="2024-12-28"
        start="2024-12-25"
        loading={false}
        failed={false}
      />,
    )

    const buttons = screen.getAllByRole('button')
    const tinyBar = buttons[0]!.querySelector('[data-bar="steps"]') as HTMLElement | null
    const maxBar = buttons[2]!.querySelector('[data-bar="steps"]') as HTMLElement | null

    expect(tinyBar).toBeTruthy()
    expect(maxBar).toBeTruthy()
    // 50 / 10000 = 0.5%, not inflated to an artificial floor like 12%
    expect(tinyBar!.style.height).toBe('0.5%')
    expect(maxBar!.style.height).toBe('100%')

    // Recorded zero shows a legible '0' baseline rather than a bar
    expect(buttons[1]).toHaveAttribute('data-state', 'zero')
    expect(buttons[1]!.querySelector('[data-bar="steps"]')).toBeNull()
    expect(within(buttons[1]!).getByText('0')).toBeVisible()

    // Missing day shows a contrasting dash rather than a bar
    expect(buttons[3]).toHaveAttribute('data-state', 'missing')
    expect(buttons[3]!.querySelector('[data-bar="steps"]')).toBeNull()
    expect(within(buttons[3]!).getByText('—')).toBeVisible()
  })

  it('uses a single tab stop via roving tabindex with accessible guidance and arrow/Home/End navigation', async () => {
    const user = userEvent.setup()
    const steps = makeSteps([
      { bucket: '2024-12-25', value: 5200 },
      { bucket: '2024-12-27', value: 0 },
      { bucket: '2024-12-29', value: 7800 },
      { bucket: '2024-12-30', value: null },
    ])

    render(
      <>
        <button type="button">Before</button>
        <DashboardWeek steps={steps} end="2024-12-31" loading={false} failed={false} />
        <button type="button">After</button>
      </>,
    )

    const group = screen.getByRole('group', { name: 'Daily steps in this window' })
    expect(group).toHaveAccessibleDescription(/arrow keys.*Home.*End/i)

    const buttons = within(group).getAllByRole('button')
    // Only the initial newest-measured day (29 Dec, index 4) is in the tab order
    expect(buttons.map((b) => b.tabIndex)).toEqual([-1, -1, -1, -1, 0, -1, -1])

    const before = screen.getByRole('button', { name: 'Before' })
    const after = screen.getByRole('button', { name: 'After' })
    before.focus()

    // One Tab enters the group on the active day; the next Tab leaves the group
    await user.tab()
    expect(buttons[4]).toHaveFocus()
    await user.tab()
    expect(after).toHaveFocus()

    // Click recorded zero day -> moves tab stop to index 2
    await user.click(buttons[2]!)
    const inspector = screen.getByLabelText('Selected day steps')
    expect(buttons[2]).toHaveAttribute('aria-pressed', 'true')
    expect(buttons.map((b) => b.tabIndex)).toEqual([-1, -1, 0, -1, -1, -1, -1])
    expect(inspector).toHaveTextContent('27 Dec 2024')
    expect(inspector).toHaveTextContent('0 steps')

    // ArrowLeft -> missing day (26 Dec)
    await user.keyboard('{ArrowLeft}')
    expect(buttons[1]).toHaveFocus()
    expect(buttons[1]).toHaveAttribute('aria-pressed', 'true')
    expect(buttons[1]!.tabIndex).toBe(0)
    expect(buttons[2]!.tabIndex).toBe(-1)
    expect(inspector).toHaveTextContent('26 Dec 2024')
    expect(inspector).toHaveTextContent('No reading')

    // Home -> first day (25 Dec)
    await user.keyboard('{Home}')
    expect(
      within(group).getByRole('button', { name: '25 Dec 2024: 5,200 steps', pressed: true }),
    ).toHaveFocus()
    expect(inspector).toHaveTextContent('25 Dec 2024')
    expect(inspector).toHaveTextContent('5,200 steps')

    // End -> last day (31 Dec)
    await user.keyboard('{End}')
    expect(
      within(group).getByRole('button', { name: '31 Dec 2024: no reading', pressed: true }),
    ).toHaveFocus()
    expect(inspector).toHaveTextContent('31 Dec 2024')
    expect(inspector).toHaveTextContent('No reading')

    // ArrowLeft then ArrowRight
    await user.keyboard('{ArrowLeft}{ArrowLeft}')
    expect(buttons[4]).toHaveFocus()
    expect(inspector).toHaveTextContent('29 Dec 2024')
    await user.keyboard('{ArrowRight}')
    expect(buttons[5]).toHaveFocus()
    expect(inspector).toHaveTextContent('30 Dec 2024')
  })

  it('shows recorded 0 total cleanly when all recorded days are zero', () => {
    const steps = makeSteps([
      { bucket: '2024-12-28', value: 0 },
      { bucket: '2024-12-30', value: 0 },
    ])

    render(<DashboardWeek steps={steps} end="2024-12-31" loading={false} failed={false} />)

    expect(screen.getByLabelText('0 total steps')).toHaveTextContent('0')
    expect(screen.getByText('2 of 7 days recorded')).toBeVisible()
    const inspector = screen.getByLabelText('Selected day steps')
    expect(inspector).toHaveTextContent('30 Dec 2024')
    expect(inspector).toHaveTextContent('0 steps')
    expect(screen.getAllByText(STEP_COUNTING_NOTE)).toHaveLength(1)
  })

  it('uses fewer bars for shorter explicit ranges and caps wider scopes to 7 days', () => {
    const steps = makeSteps([
      { bucket: '2024-12-10', value: 9000 },
      { bucket: '2024-12-29', value: 3200 },
      { bucket: '2024-12-31', value: 4800 },
    ])

    const { rerender } = render(
      <DashboardWeek
        steps={steps}
        start="2024-12-29"
        end="2024-12-31"
        loading={false}
        failed={false}
      />,
    )

    expect(screen.getByText('29–31 Dec 2024')).toBeVisible()
    expect(screen.getByText('8,000')).toBeVisible()
    expect(screen.getByText('2 of 3 days recorded')).toBeVisible()
    expect(screen.getAllByRole('button')).toHaveLength(3)

    // 1-day explicit range
    rerender(
      <DashboardWeek
        steps={steps}
        start="2024-12-31"
        end="2024-12-31"
        loading={false}
        failed={false}
      />,
    )
    expect(screen.getByText('4,800')).toBeVisible()
    expect(screen.getByText('1 of 1 day recorded')).toBeVisible()
    expect(screen.getAllByRole('button')).toHaveLength(1)

    // 30-day explicit range clamps to 7 days ending at scope.end
    rerender(
      <DashboardWeek
        steps={steps}
        start="2024-12-02"
        end="2024-12-31"
        loading={false}
        failed={false}
      />,
    )
    expect(screen.getByText('25–31 Dec 2024')).toBeVisible()
    expect(screen.getByText('8,000')).toBeVisible()
    expect(screen.getAllByRole('button')).toHaveLength(7)
  })

  it('labels the 7-day cap only when an explicit scope exceeds seven days without altering range text, totals, or Draft description', () => {
    const onDraft = vi.fn()
    const steps = makeSteps([
      { bucket: '2026-06-01', value: 15000 },
      { bucket: '2026-06-04', value: 4000 },
      { bucket: '2026-06-06', value: 0 },
      { bucket: '2026-06-08', value: null },
      { bucket: '2026-06-09', value: 6000 },
      { bucket: '2026-06-10', value: 2500 },
    ])

    // Default scope (no explicit start) is not clipped.
    const { rerender } = render(
      <DashboardWeek
        steps={steps}
        end="2026-06-10"
        loading={false}
        failed={false}
        draftAction={{ kind: 'average', onClick: onDraft }}
      />,
    )
    const region = screen.getByRole('region', { name: 'Steps' })
    expect(within(region).getByText('4–10 Jun 2026')).toBeVisible()
    expect(within(region).queryByText('Last 7 days in range')).toBeNull()

    // Explicit 7d scope is not clipped.
    rerender(
      <DashboardWeek
        steps={steps}
        start="2026-06-04"
        end="2026-06-10"
        loading={false}
        failed={false}
        draftAction={{ kind: 'average', onClick: onDraft }}
      />,
    )
    expect(within(region).getByText('4–10 Jun 2026')).toBeVisible()
    expect(within(region).queryByText('Last 7 days in range')).toBeNull()

    // Shorter explicit custom ranges (4 days and 1 day) are not clipped.
    rerender(
      <DashboardWeek
        steps={steps}
        start="2026-06-07"
        end="2026-06-10"
        loading={false}
        failed={false}
        draftAction={{ kind: 'average', onClick: onDraft }}
      />,
    )
    expect(within(region).getByText('7–10 Jun 2026')).toBeVisible()
    expect(within(region).queryByText('Last 7 days in range')).toBeNull()

    rerender(
      <DashboardWeek
        steps={steps}
        start="2026-06-10"
        end="2026-06-10"
        loading={false}
        failed={false}
      />,
    )
    const header = region.querySelector<HTMLElement>('.tti-week-header')
    expect(header).not.toBeNull()
    expect(within(header!).getByText('10 Jun 2026')).toBeVisible()
    const inspector = within(region).getByLabelText('Selected day steps')
    expect(inspector).toHaveTextContent('10 Jun 2026')
    expect(inspector).toHaveTextContent('2,500 steps')
    expect(within(region).queryByText('Last 7 days in range')).toBeNull()

    // Explicit 8-day custom scope is clipped.
    rerender(
      <DashboardWeek
        steps={steps}
        start="2026-06-03"
        end="2026-06-10"
        loading={false}
        failed={false}
      />,
    )
    expect(within(region).getByText('4–10 Jun 2026')).toBeVisible()
    expect(within(region).getByText('Last 7 days in range')).toBeVisible()

    // Wider All (>7 days) scope keeps exact date paragraph, total, zero/missing states, caveat, and Draft aria-describedby.
    rerender(
      <DashboardWeek
        steps={steps}
        start="2026-06-01"
        end="2026-06-10"
        loading={false}
        failed={false}
        draftAction={{ kind: 'average', onClick: onDraft }}
      />,
    )
    const rangeParagraph = within(region).getByText('4–10 Jun 2026')
    expect(rangeParagraph.tagName).toBe('P')
    expect(rangeParagraph).toHaveTextContent('4–10 Jun 2026')
    expect(within(region).getByText('Last 7 days in range')).toBeVisible()
    expect(within(region).getByLabelText('12,500 total steps')).toBeVisible()
    expect(within(region).getByText('4 of 7 days recorded')).toBeVisible()
    expect(within(region).getByText(STEP_COUNTING_NOTE)).toBeVisible()
    expect(within(region).getByRole('button', { name: '6 Jun 2026: 0 steps' })).toHaveAttribute(
      'data-state',
      'zero',
    )
    expect(within(region).getByRole('button', { name: '8 Jun 2026: no reading' })).toHaveAttribute(
      'data-state',
      'missing',
    )
    const draftButton = within(region).getByRole('button', { name: /^Draft in Chat/ })
    expect(draftButton).toHaveAccessibleDescription(
      '4–10 Jun 2026 Opens Chat with an editable question. Nothing is sent until you select Ask.',
    )

    // 30d explicit scope is clipped.
    rerender(
      <DashboardWeek
        steps={steps}
        start="2026-05-12"
        end="2026-06-10"
        loading={false}
        failed={false}
      />,
    )
    expect(within(region).getByText('4–10 Jun 2026')).toBeVisible()
    expect(within(region).getByText('Last 7 days in range')).toBeVisible()

    // Invalid reversed range does not show the clipped label.
    rerender(
      <DashboardWeek
        steps={steps}
        start="2026-06-10"
        end="2026-06-01"
        loading={false}
        failed={false}
      />,
    )
    expect(within(region).queryByText('Last 7 days in range')).toBeNull()
  })

  it('resets selected day when period changes and handles leap and year boundaries', async () => {
    const user = userEvent.setup()
    const febSteps = makeSteps([
      { bucket: '2024-02-26', value: 4000 },
      { bucket: '2024-02-29', value: 9100 },
    ])
    const newYearSteps = makeSteps([
      { bucket: '2024-12-31', value: 6500 },
      { bucket: '2025-01-02', value: 5100 },
    ])

    const { rerender } = render(
      <DashboardWeek
        steps={febSteps}
        start="2024-02-01"
        end="2024-03-02"
        loading={false}
        failed={false}
      />,
    )

    expect(screen.getByText('25 Feb – 2 Mar 2024')).toBeVisible()
    const febButtons = screen.getAllByRole('button')
    expect(
      febButtons.some((b) => b.getAttribute('aria-label') === '29 Feb 2024: 9,100 steps'),
    ).toBe(true)

    // User selects an earlier day in Feb window
    await user.click(febButtons[1]!)
    expect(screen.getByLabelText('Selected day steps')).toHaveTextContent('26 Feb 2024')

    // Period switches across calendar year boundary -> selection resets to latest recorded day
    rerender(<DashboardWeek steps={newYearSteps} end="2025-01-02" loading={false} failed={false} />)
    expect(screen.getByText('27 Dec 2024 to 2 Jan 2025')).toBeVisible()
    expect(screen.getByLabelText('Selected day steps')).toHaveTextContent('2 Jan 2025')
    expect(screen.getByLabelText('Selected day steps')).toHaveTextContent('5,100 steps')

    // Round-trip back to Feb window -> defaults cleanly to latest recorded day (29 Feb), not stale 26 Feb
    rerender(
      <DashboardWeek
        steps={febSteps}
        start="2024-02-01"
        end="2024-03-02"
        loading={false}
        failed={false}
      />,
    )
    expect(screen.getByLabelText('Selected day steps')).toHaveTextContent('29 Feb 2024')
  })

  it('uses the same count in the day label, inspector and single-step total', () => {
    const steps = makeSteps([{ bucket: '2025-12-31', value: 1 }])
    render(<DashboardWeek steps={steps} end="2026-01-04" loading={false} failed={false} />)

    expect(screen.getByLabelText('1 total step')).toBeVisible()
    expect(screen.getByRole('button', { name: '31 Dec 2025: 1 step' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    expect(screen.getByLabelText('Selected day steps')).toHaveTextContent(/1 step$/)
  })

  it('leaves the selected window empty when only older readings exist', () => {
    const oldOnly = makeSteps([
      { bucket: '2024-11-01', value: 11000 },
      { bucket: '2024-12-24', value: 9500 },
    ])

    const { rerender } = render(
      <DashboardWeek steps={oldOnly} end="2024-12-31" loading={false} failed={false} />,
    )

    expect(screen.getByText('25–31 Dec 2024')).toBeVisible()
    expect(screen.getByText('0 of 7 days with values')).toBeVisible()
    expect(screen.getByText('—')).toBeVisible()
    expect(screen.getByText('No step readings to show for this period.')).toBeVisible()
    expect(screen.getByRole('region', { name: 'Steps' }).textContent).not.toMatch(/recorded/i)
    expect(screen.queryByText('No data')).not.toBeInTheDocument()
    expect(screen.queryByText('9,500')).not.toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
    expect(screen.queryByText(STEP_COUNTING_NOTE)).not.toBeInTheDocument()

    // Also handles null steps cleanly
    rerender(<DashboardWeek steps={null} end="2024-12-31" loading={false} failed={false} />)
    expect(screen.getByText('No step readings to show for this period.')).toBeVisible()
    expect(screen.getByRole('region', { name: 'Steps' }).textContent).not.toMatch(/recorded/i)
    expect(screen.queryByText('No data')).not.toBeInTheDocument()
    expect(screen.queryByText(STEP_COUNTING_NOTE)).not.toBeInTheDocument()

    // Excluded-only and missing days never claim recorded while a measured zero counts
    const excludedOnly = makeSteps([
      { bucket: '2024-12-29', value: -250 },
      { bucket: '2024-12-30', value: Number.NaN },
      { bucket: '2024-12-31', value: null },
    ])
    rerender(<DashboardWeek steps={excludedOnly} end="2024-12-31" loading={false} failed={false} />)
    expect(screen.getByText('0 of 7 days with values')).toBeVisible()
    expect(screen.getByText('No step readings to show for this period.')).toBeVisible()
    expect(screen.getByRole('region', { name: 'Steps' }).textContent).not.toMatch(/recorded/i)
    expect(screen.queryByText(STEP_COUNTING_NOTE)).not.toBeInTheDocument()

    const measuredZero = makeSteps([
      { bucket: '2024-12-29', value: -250 },
      { bucket: '2024-12-31', value: 0 },
    ])
    rerender(<DashboardWeek steps={measuredZero} end="2024-12-31" loading={false} failed={false} />)
    expect(screen.getByText('1 of 7 days recorded')).toBeVisible()
    expect(screen.getByLabelText('Selected day steps')).toHaveTextContent(/0 steps$/)
    expect(screen.getByText(STEP_COUNTING_NOTE)).toBeVisible()
    expect(screen.queryByText('No step readings to show for this period.')).not.toBeInTheDocument()
  })

  it('renders neutral loading, failed, absent-coverage, and invalid-period states respectfully', () => {
    const sample = makeSteps([{ bucket: '2024-12-31', value: 7000 }])

    const { rerender } = render(
      <DashboardWeek steps={sample} end="2024-12-31" loading={true} failed={false} />,
    )

    const region = screen.getByRole('region', { name: 'Steps' })
    expect(region).toHaveAttribute('aria-busy', 'true')
    expect(within(region).getByRole('status')).toHaveTextContent(/Loading weekly steps/i)
    expect(within(region).queryByRole('button')).not.toBeInTheDocument()
    // Neutral loading placeholder: no invented step bars
    expect(region.querySelector('[data-bar="steps"]')).toBeNull()
    expect(region.querySelector('[style*="height"]')).toBeNull()

    rerender(<DashboardWeek steps={null} end="2024-12-31" loading={false} failed={true} />)
    expect(region).not.toHaveAttribute('aria-busy')
    expect(within(region).getByRole('alert')).toHaveTextContent(/Weekly steps are unavailable/i)
    expect(screen.queryByText('No data')).not.toBeInTheDocument()

    // Absent end (coverage not available) does not assume missing import or missing records
    rerender(<DashboardWeek steps={sample} loading={false} failed={false} />)
    const absentCoverage = within(region).getByRole('status')
    expect(absentCoverage).toHaveTextContent(/coverage is not available/i)
    expect(absentCoverage.textContent).not.toMatch(/import/i)
    expect(absentCoverage.textContent).not.toMatch(/No step readings to show|No steps recorded/i)
    expect(within(region).queryByText('7,000')).not.toBeInTheDocument()

    // Invalid calendar date anchor
    rerender(<DashboardWeek steps={sample} end="2024-02-30" loading={false} failed={false} />)
    expect(within(region).getByRole('status')).toHaveTextContent(/choose a valid period/i)
    expect(within(region).getByRole('status').textContent).not.toMatch(/import/i)

    // Reversed start > end
    rerender(
      <DashboardWeek
        steps={sample}
        start="2024-12-31"
        end="2024-12-25"
        loading={false}
        failed={false}
      />,
    )
    expect(within(region).getByRole('status')).toHaveTextContent(/choose a valid period/i)
    expect(screen.queryByText(STEP_COUNTING_NOTE)).not.toBeInTheDocument()

    // Contradictory non-step identity never renders the step note
    rerender(
      <DashboardWeek
        steps={{ ...sample, metric_label: 'Resting HR', metric_unit: 'bpm' }}
        end="2024-12-31"
        loading={false}
        failed={false}
      />,
    )
    expect(screen.queryByText(STEP_COUNTING_NOTE)).not.toBeInTheDocument()
  })

  it('offers a Chat draft only with measured days, including a recorded zero, and sends nothing', async () => {
    const user = userEvent.setup()
    const onDraftComparison = vi.fn()
    const week = (points: Array<{ bucket: string; value: number | null }>, start?: string) => (
      <DashboardWeek
        steps={makeSteps(points)}
        {...(start ? { start } : {})}
        end="2026-06-10"
        loading={false}
        failed={false}
        draftAction={{ kind: 'comparison', onClick: onDraftComparison }}
      />
    )
    const { rerender } = render(week([{ bucket: '2026-06-05', value: 0 }]))
    const assertDescribedBy = (button: HTMLElement, rangeLabel: string) => {
      expect(button).toHaveAccessibleDescription(
        `${rangeLabel} Opens Chat with an editable question. Nothing is sent until you select Ask.`,
      )
      const ids = (button.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean)
      expect(ids).toHaveLength(2)
      expect(new Set(ids).size).toBe(2)
      const rangeParagraph = document.getElementById(ids[0]!)
      expect(rangeParagraph).toBeVisible()
      expect(rangeParagraph?.tagName).toBe('P')
      expect(rangeParagraph).toHaveTextContent(rangeLabel)
      for (const id of ids) {
        expect(document.getElementById(id)).not.toBeNull()
        expect(
          Array.from(document.querySelectorAll('[id]')).filter((el) => el.id === id),
        ).toHaveLength(1)
      }
      const allIds = Array.from(document.querySelectorAll('[id]'), (el) => el.id)
      expect(new Set(allIds).size).toBe(allIds.length)
    }

    const action = screen.getByRole('button', { name: /^Draft in Chat/ })
    expect(action).toHaveAccessibleName(
      'Draft in Chat Average steps per recorded day vs prior 7 days',
    )
    assertDescribedBy(action, '4–10 Jun 2026')
    await user.click(action)
    expect(onDraftComparison).toHaveBeenCalledOnce()

    rerender(week([{ bucket: '2026-06-10', value: 4200 }], '2026-06-10'))
    const updatedAction = screen.getByRole('button', { name: /^Draft in Chat/ })
    expect(updatedAction).toHaveAccessibleName(
      'Draft in Chat Average steps per recorded day vs prior 1 day',
    )
    assertDescribedBy(updatedAction, '10 Jun 2026')
    // No measured day in the window: nothing to compare, so no action.
    rerender(week([{ bucket: '2026-06-05', value: null }]))
    expect(screen.getByText('No step readings to show for this period.')).toBeVisible()
    expect(screen.queryByRole('button', { name: /^Draft in Chat/ })).toBeNull()
  })

  it('renders the daily-average fallback via shared aria-describedby for 2–7 days only and handles calendar extremes safely', async () => {
    const user = userEvent.setup()
    const onDraftAverage = vi.fn()
    const assertAverageDescribedBy = (button: HTMLElement, rangeLabel: string) => {
      expect(button).not.toHaveAttribute('aria-label')
      expect(button).toHaveAccessibleName(
        'Draft in Chat Average steps per day with usable readings',
      )
      expect(button).toHaveAccessibleDescription(
        `${rangeLabel} Opens Chat with an editable question. Nothing is sent until you select Ask.`,
      )
      const ids = (button.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean)
      expect(ids).toHaveLength(2)
      expect(new Set(ids).size).toBe(2)
      const rangeParagraph = document.getElementById(ids[0]!)
      expect(rangeParagraph).toBeVisible()
      expect(rangeParagraph?.tagName).toBe('P')
      expect(rangeParagraph).toHaveTextContent(rangeLabel)
      const hint = document.getElementById(ids[1]!)
      expect(hint).toHaveTextContent(
        'Opens Chat with an editable question. Nothing is sent until you select Ask.',
      )
    }

    const { rerender } = render(
      <DashboardWeek
        steps={makeSteps([{ bucket: '2026-06-05', value: 0 }])}
        end="2026-06-10"
        loading={false}
        failed={false}
        draftAction={{ kind: 'average', onClick: onDraftAverage }}
      />,
    )

    const action = screen.getByRole('button', { name: /^Draft in Chat/ })
    assertAverageDescribedBy(action, '4–10 Jun 2026')
    expect(action).toHaveTextContent('Average steps per day with usable readings')
    expect(action.textContent).not.toContain('4 Jun 2026')
    expect(action.textContent).not.toContain('4–10 Jun 2026')
    expect(onDraftAverage).not.toHaveBeenCalled()
    await user.click(action)
    expect(onDraftAverage).toHaveBeenCalledOnce()

    // Shorter 2–6 day covered sparse window links its displayed hero range via aria-describedby.
    rerender(
      <DashboardWeek
        steps={makeSteps([
          { bucket: '2026-06-02', value: 5400 },
          { bucket: '2026-06-04', value: 0 },
        ])}
        start="2026-06-02"
        end="2026-06-05"
        loading={false}
        failed={false}
        draftAction={{ kind: 'average', onClick: onDraftAverage }}
      />,
    )
    expect(screen.getByText('2 of 4 days recorded')).toBeVisible()
    assertAverageDescribedBy(screen.getByRole('button', { name: /^Draft in Chat/ }), '2–5 Jun 2026')

    // Never offer a synthetic 1-day average, even if a caller passes an average descriptor.
    rerender(
      <DashboardWeek
        steps={makeSteps([{ bucket: '2026-06-10', value: 4200 }])}
        start="2026-06-10"
        end="2026-06-10"
        loading={false}
        failed={false}
        draftAction={{ kind: 'average', onClick: onDraftAverage }}
      />,
    )
    expect(screen.queryByRole('button', { name: /^Draft in Chat/ })).toBeNull()

    // Calendar extremes render safely without hanging or inventing year-zero slots.
    rerender(
      <DashboardWeek
        steps={makeSteps([{ bucket: '9999-12-31', value: 1200 }])}
        start="9999-12-31"
        end="9999-12-31"
        loading={false}
        failed={false}
      />,
    )
    const region = screen.getByRole('region', { name: 'Steps' })
    expect(within(region).getByText('1 of 1 day recorded')).toBeVisible()
    expect(within(region).getAllByRole('button')).toHaveLength(1)

    rerender(
      <DashboardWeek
        steps={makeSteps([{ bucket: '0001-01-03', value: 1500 }])}
        end="0001-01-03"
        loading={false}
        failed={false}
      />,
    )
    expect(within(region).getByText('1 of 3 days recorded')).toBeVisible()
    expect(within(region).getAllByRole('button')).toHaveLength(3)
  })

  it('preserves tiny and fractional step totals alongside zero, missing, and overflow days', async () => {
    const user = userEvent.setup()
    const tiny = makeSteps([
      { bucket: '2026-06-07', value: -5 },
      { bucket: '2026-06-08', value: null },
      { bucket: '2026-06-09', value: 0 },
      { bucket: '2026-06-10', value: 0.004 },
    ])
    const { rerender } = render(
      <DashboardWeek
        steps={tiny}
        start="2026-06-07"
        end="2026-06-10"
        loading={false}
        failed={false}
      />,
    )

    const region = screen.getByRole('region', { name: 'Steps' })
    const total = within(region).getByLabelText('less than 0.01 total steps')
    expect(within(total).getByText('<0.01')).toBeVisible()
    expect(within(total).getByText('total')).toBeVisible()
    expect(within(region).getByText('2 of 4 days recorded')).toBeVisible()

    const selected = within(region).getByLabelText('Selected day steps')
    expect(within(selected).getByText('<0.01 steps')).toHaveAttribute('aria-hidden', 'true')
    expect(within(selected).getByText('less than 0.01 steps')).toHaveClass('sr-only')
    expect(
      within(region).getByRole('button', { name: '10 Jun 2026: less than 0.01 steps' }),
    ).toHaveAttribute('data-state', 'positive')
    const zeroBtn = within(region).getByRole('button', { name: '9 Jun 2026: 0 steps' })
    expect(zeroBtn).toHaveAttribute('data-state', 'zero')
    expect(within(region).getByRole('button', { name: '8 Jun 2026: no reading' })).toHaveAttribute(
      'data-state',
      'missing',
    )
    expect(within(region).getByRole('button', { name: '7 Jun 2026: no reading' })).toHaveAttribute(
      'data-state',
      'missing',
    )
    expect(within(region).getByText(STEP_COUNTING_NOTE)).toBeVisible()

    await user.click(zeroBtn)
    expect(within(selected).getByText('0 steps')).toBeVisible()
    expect(within(selected).queryByText(/less than/i)).toBeNull()

    rerender(
      <DashboardWeek
        steps={makeSteps([
          { bucket: '2026-06-09', value: 0.004 },
          { bucket: '2026-06-10', value: 2026.4 },
        ])}
        start="2026-06-09"
        end="2026-06-10"
        loading={false}
        failed={false}
      />,
    )
    const fractionalTotal = within(region).getByLabelText('2,026.4 total steps')
    expect(within(fractionalTotal).getByText('2,026.4')).toBeVisible()
    expect(within(region).getByLabelText('Selected day steps')).toHaveTextContent('2,026.4 steps')
    expect(within(region).getByRole('button', { name: '10 Jun 2026: 2,026.4 steps' })).toBeVisible()

    rerender(
      <DashboardWeek
        steps={makeSteps([{ bucket: '2026-06-10', value: 0.995 }])}
        start="2026-06-10"
        end="2026-06-10"
        loading={false}
        failed={false}
      />,
    )
    expect(within(region).getByLabelText('1 total step')).toBeVisible()

    rerender(
      <DashboardWeek
        steps={makeSteps([
          { bucket: '2026-06-09', value: 1e308 },
          { bucket: '2026-06-10', value: 1e308 },
        ])}
        start="2026-06-09"
        end="2026-06-10"
        loading={false}
        failed={false}
      />,
    )
    const overflowTotal = within(region).getByLabelText('Total steps unavailable')
    expect(within(overflowTotal).getByText('—')).toBeVisible()
    expect(region.textContent).not.toMatch(/Infinity|∞/)
  })

  it('presents exact full weekly total without duplicated units, shows honest scale, and reserves inspector slots', () => {
    const steps = makeSteps([
      { bucket: '2026-06-04', value: 8100 },
      { bucket: '2026-06-05', value: 11200 },
      { bucket: '2026-06-06', value: 7400 },
      { bucket: '2026-06-07', value: 5800 },
      { bucket: '2026-06-08', value: 10800 },
      { bucket: '2026-06-09', value: 11821 },
      { bucket: '2026-06-10', value: 10100 },
    ])
    const onDraft = vi.fn()

    render(
      <DashboardWeek
        steps={steps}
        end="2026-06-10"
        loading={false}
        failed={false}
        draftAction={{ kind: 'average', onClick: onDraft }}
      />,
    )

    const region = screen.getByRole('region', { name: 'Steps' })
    expect(within(region).getByText('4–10 Jun 2026')).toBeVisible()
    expect(within(region).getByText('7 of 7 days recorded')).toBeVisible()

    const total = within(region).getByLabelText('65,221 total steps')
    expect(within(total).getByText('65,221')).toBeVisible()
    expect(within(total).getByText('total')).toBeVisible()
    expect(total.textContent).not.toMatch(/steps/i)

    const scale = within(region).getByText('Scale 0–11,821')
    expect(scale).toHaveAttribute('aria-hidden', 'true')

    const inspector = within(region).getByLabelText('Selected day steps')
    expect(inspector).toHaveTextContent('10 Jun 2026')
    expect(inspector).toHaveTextContent('10,100 steps')
    expect(inspector.textContent).toBe('10 Jun 202610,100 steps')
    const dateSizers = Array.from(
      inspector.querySelectorAll<HTMLElement>('.tti-week-selected-date [data-sizer-text]'),
    )
    const valueSizers = Array.from(
      inspector.querySelectorAll<HTMLElement>('.tti-week-selected-value [data-sizer-text]'),
    )
    expect(dateSizers).toHaveLength(7)
    expect(valueSizers).toHaveLength(7)
    expect(
      dateSizers.every((el) => el.getAttribute('aria-hidden') === 'true' && el.textContent === ''),
    ).toBe(true)
    expect(
      valueSizers.every((el) => el.getAttribute('aria-hidden') === 'true' && el.textContent === ''),
    ).toBe(true)
    expect(dateSizers.map((el) => el.getAttribute('data-sizer-text'))).toContain('10 Jun 2026')
    expect(valueSizers.map((el) => el.getAttribute('data-sizer-text'))).toContain('11,200 steps')
    expect(within(region).getByText(STEP_COUNTING_NOTE)).toBeVisible()
    expect(
      within(region).getByRole('button', {
        name: 'Draft in Chat Average steps per day with usable readings',
      }),
    ).toBeVisible()
  })

  it('keeps the compact week span with the Steps heading, groups coverage with weekly total above the selected day, and connects plot scale to the grid', async () => {
    const user = userEvent.setup()
    const steps = makeSteps([
      { bucket: '2026-06-04', value: 9321 },
      { bucket: '2026-06-05', value: 12100 },
      { bucket: '2026-06-06', value: 7600 },
      { bucket: '2026-06-07', value: 5400 },
      { bucket: '2026-06-08', value: 11800 },
      { bucket: '2026-06-09', value: 8900 },
      { bucket: '2026-06-10', value: 10100 },
    ])

    render(<DashboardWeek steps={steps} end="2026-06-10" loading={false} failed={false} />)

    const region = screen.getByRole('region', { name: 'Steps' })
    const header = region.querySelector<HTMLElement>('.tti-week-header')
    const hero = region.querySelector<HTMLElement>('.tti-week-hero')
    const summary = region.querySelector<HTMLElement>('.tti-week-summary')
    const group = within(region).getByRole('group', { name: 'Daily steps in this window' })

    expect(header).not.toBeNull()
    expect(hero).not.toBeNull()
    expect(summary).not.toBeNull()

    const heading = within(header!).getByRole('heading', { level: 2, name: 'Steps' })
    const ranges = within(region).getAllByText('4–10 Jun 2026')
    expect(ranges).toHaveLength(1)
    expect(heading.nextElementSibling).toBe(ranges[0])
    expect(region.textContent).not.toContain('2026-06-04')

    const total = within(summary!).getByLabelText('65,221 total steps')
    const coverage = within(summary!).getByText('7 of 7 days recorded')
    const inspector = within(hero!).getByLabelText('Selected day steps')
    expect(hero!.children).toHaveLength(2)
    expect(hero!.firstElementChild).toBe(summary)
    expect(hero!.lastElementChild).toBe(inspector)
    expect(within(summary!).queryByText('Scale 0–12,100')).toBeNull()
    expect(within(inspector).queryByText('7 of 7 days recorded')).toBeNull()
    expect(
      Boolean(coverage.compareDocumentPosition(inspector) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true)

    const scale = within(region).getByText('Scale 0–12,100')
    expect(scale).toHaveAttribute('aria-hidden', 'true')
    expect(scale.nextElementSibling).toBe(group)
    expect(Boolean(hero!.compareDocumentPosition(scale) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(
      true,
    )

    await user.click(within(group).getByRole('button', { name: '4 Jun 2026: 9,321 steps' }))
    expect(inspector).toHaveTextContent('4 Jun 2026')
    expect(inspector).toHaveTextContent('9,321 steps')
    expect(total).toHaveTextContent('65,221total')
    expect(coverage).toHaveTextContent('7 of 7 days recorded')
    expect(scale).toHaveTextContent('Scale 0–12,100')
    expect(within(region).getAllByText('4–10 Jun 2026')).toHaveLength(1)
  })

  it('reserves proportional widest date and value labels and formats edge-case scale labels honestly', () => {
    const { rerender } = render(
      <DashboardWeek
        steps={makeSteps([
          { bucket: '2026-05-28', value: 950 },
          { bucket: '2026-05-31', value: null },
          { bucket: '2026-06-01', value: 420 },
        ])}
        start="2026-05-28"
        end="2026-06-03"
        loading={false}
        failed={false}
      />,
    )

    const region = screen.getByRole('region', { name: 'Steps' })
    const inspector = within(region).getByLabelText('Selected day steps')
    const dateSizers = Array.from(
      inspector.querySelectorAll<HTMLElement>('.tti-week-selected-date [data-sizer-text]'),
    )
    const valueSizers = Array.from(
      inspector.querySelectorAll<HTMLElement>('.tti-week-selected-value [data-sizer-text]'),
    )
    // Renders inert CSS-only sizers for all unique in-window date and value labels (<=7 each) with no extra DOM text.
    expect(dateSizers.map((el) => el.getAttribute('data-sizer-text'))).toEqual([
      '28 May 2026',
      '29 May 2026',
      '30 May 2026',
      '31 May 2026',
      '1 Jun 2026',
      '2 Jun 2026',
      '3 Jun 2026',
    ])
    expect(valueSizers.map((el) => el.getAttribute('data-sizer-text'))).toEqual([
      '950 steps',
      'No reading',
      '420 steps',
    ])
    expect(
      [...dateSizers, ...valueSizers].every(
        (el) => el.getAttribute('aria-hidden') === 'true' && el.textContent === '',
      ),
    ).toBe(true)
    expect(inspector.textContent).toBe('1 Jun 2026420 steps')
    expect(within(region).getByText('Scale 0–950')).toHaveAttribute('aria-hidden', 'true')

    // Tiny positive peak uses "Scale 0 to <0.01" rather than an awkward dash before "<".
    rerender(
      <DashboardWeek
        steps={makeSteps([{ bucket: '2026-06-10', value: 0.004 }])}
        start="2026-06-10"
        end="2026-06-10"
        loading={false}
        failed={false}
      />,
    )
    expect(within(region).getByText('Scale 0 to <0.01')).toHaveAttribute('aria-hidden', 'true')

    // All-zero recorded days omit the positive bar scale label.
    rerender(
      <DashboardWeek
        steps={makeSteps([{ bucket: '2026-06-10', value: 0 }])}
        start="2026-06-10"
        end="2026-06-10"
        loading={false}
        failed={false}
      />,
    )
    expect(within(region).queryByText(/^Scale 0/)).toBeNull()
  })

  it('supports horizontal touch scrubbing with pointer capture and ignores stale trailing clicks', async () => {
    const user = userEvent.setup()
    const steps = makeSteps([
      { bucket: '2024-12-25', value: 4100 },
      { bucket: '2024-12-26', value: 50 },
      { bucket: '2024-12-27', value: 0 },
      { bucket: '2024-12-28', value: 10250 },
      { bucket: '2024-12-29', value: 8420 },
      { bucket: '2024-12-30', value: null },
    ])

    render(<DashboardWeek steps={steps} end="2024-12-31" loading={false} failed={false} />)

    const group = screen.getByRole('group', { name: 'Daily steps in this window' })
    const buttons = within(group).getAllByRole('button')
    const inspector = screen.getByLabelText('Selected day steps')
    const { setPointerCapture, releasePointerCapture } = mockGridPointerSurface(group, 350)

    // Initial selection is newest recorded day (29 Dec, index 4).
    expect(buttons[4]).toHaveAttribute('aria-pressed', 'true')

    // Touch down on day 0 does not jump selection or capture before horizontal intent.
    touch(buttons[0]!, 'pointerdown', { id: 1, x: 25, y: 80 })
    expect(setPointerCapture).not.toHaveBeenCalled()
    expect(group).not.toHaveAttribute('data-scrubbing')
    expect(inspector).toHaveTextContent('29 Dec 2024')

    // Horizontal move past threshold engages scrubbing and captures the pointer.
    touch(group, 'pointermove', { id: 1, x: 38, y: 81 })
    expect(setPointerCapture).toHaveBeenCalledWith(1)
    expect(group).toHaveAttribute('data-scrubbing', 'true')
    expect(inspector).toHaveTextContent('25 Dec 2024')
    expect(inspector).toHaveTextContent('4,100 steps')
    expect(buttons[0]).toHaveAttribute('aria-pressed', 'true')
    expect(buttons[0]!.tabIndex).toBe(0)
    expect(buttons[4]!.tabIndex).toBe(-1)

    // Scrub through measured zero (index 2), missing (index 5), and normal (index 3).
    touch(group, 'pointermove', { id: 1, x: 125, y: 82 })
    expect(inspector).toHaveTextContent('27 Dec 2024')
    expect(inspector).toHaveTextContent('0 steps')
    expect(buttons[2]).toHaveAttribute('aria-pressed', 'true')

    touch(group, 'pointermove', { id: 1, x: 275, y: 80 })
    expect(inspector).toHaveTextContent('30 Dec 2024')
    expect(inspector).toHaveTextContent('No reading')
    expect(buttons[5]).toHaveAttribute('aria-pressed', 'true')

    touch(group, 'pointerup', { id: 1, x: 175, y: 82 })
    expect(releasePointerCapture).toHaveBeenCalledWith(1)
    expect(group).not.toHaveAttribute('data-scrubbing')
    expect(inspector).toHaveTextContent('28 Dec 2024')
    expect(inspector).toHaveTextContent('10,250 steps')
    expect(buttons[3]).toHaveAttribute('aria-pressed', 'true')
    expect(buttons.map((button) => button.tabIndex)).toEqual([-1, -1, -1, 0, -1, -1, -1])

    // A stale synthetic click on the original pointerdown target must not override scrub selection.
    fireEvent.click(buttons[0]!)
    expect(inspector).toHaveTextContent('28 Dec 2024')
    expect(buttons[3]).toHaveAttribute('aria-pressed', 'true')

    // A subsequent genuine tap/click selects normally.
    await user.click(buttons[0]!)
    expect(inspector).toHaveTextContent('25 Dec 2024')
    expect(buttons[0]).toHaveAttribute('aria-pressed', 'true')
  })

  it('yields vertical touch gestures to native scrolling and handles pointercancel cleanly', () => {
    const steps = makeSteps([
      { bucket: '2024-12-25', value: 4100 },
      { bucket: '2024-12-27', value: 0 },
      { bucket: '2024-12-29', value: 8420 },
    ])

    render(<DashboardWeek steps={steps} end="2024-12-31" loading={false} failed={false} />)

    const group = screen.getByRole('group', { name: 'Daily steps in this window' })
    const buttons = within(group).getAllByRole('button')
    const inspector = screen.getByLabelText('Selected day steps')
    const { setPointerCapture, releasePointerCapture } = mockGridPointerSurface(group, 350)

    expect(inspector).toHaveTextContent('29 Dec 2024')

    // Vertical drag yields to native pan-y scrolling without capturing or changing selection.
    touch(buttons[0]!, 'pointerdown', { id: 2, x: 25, y: 80 })
    touch(group, 'pointermove', { id: 2, x: 28, y: 98 })
    touch(group, 'pointerup', { id: 2, x: 28, y: 98 })
    fireEvent.click(buttons[0]!)
    expect(setPointerCapture).not.toHaveBeenCalled()
    expect(group).not.toHaveAttribute('data-scrubbing')
    expect(inspector).toHaveTextContent('29 Dec 2024')
    expect(buttons[4]).toHaveAttribute('aria-pressed', 'true')

    // Browser pointercancel before horizontal scrub leaves selection untouched.
    touch(buttons[1]!, 'pointerdown', { id: 3, x: 75, y: 80 })
    touch(group, 'pointercancel', { id: 3, x: 75, y: 92 })
    expect(inspector).toHaveTextContent('29 Dec 2024')

    // Browser pointercancel mid-scrub releases capture, clears scrubbing, and does not falsely suppress later clicks.
    touch(buttons[0]!, 'pointerdown', { id: 4, x: 25, y: 80 })
    touch(group, 'pointermove', { id: 4, x: 125, y: 81 })
    expect(setPointerCapture).toHaveBeenCalledWith(4)
    expect(group).toHaveAttribute('data-scrubbing', 'true')
    expect(inspector).toHaveTextContent('27 Dec 2024')

    touch(group, 'pointercancel', { id: 4, x: 125, y: 81 })
    expect(releasePointerCapture).toHaveBeenCalledWith(4)
    expect(group).not.toHaveAttribute('data-scrubbing')
    expect(inspector).toHaveTextContent('27 Dec 2024')
    fireEvent.click(buttons[0]!)
    expect(inspector).toHaveTextContent('25 Dec 2024')

    // External lostpointercapture mid-scrub clears scrubbing cleanly.
    touch(buttons[0]!, 'pointerdown', { id: 5, x: 25, y: 80 })
    touch(group, 'pointermove', { id: 5, x: 225, y: 80 })
    expect(group).toHaveAttribute('data-scrubbing', 'true')
    expect(inspector).toHaveTextContent('29 Dec 2024')
    touch(group, 'lostpointercapture', { id: 5, x: 225, y: 80 })
    expect(group).not.toHaveAttribute('data-scrubbing')
    fireEvent.click(buttons[0]!)
    expect(inspector).toHaveTextContent('29 Dec 2024')
  })

  it('supports mouse drag scrubbing while ignoring non-primary mouse buttons', () => {
    const steps = makeSteps([
      { bucket: '2024-12-25', value: 4100 },
      { bucket: '2024-12-28', value: 10250 },
      { bucket: '2024-12-29', value: 8420 },
    ])

    render(<DashboardWeek steps={steps} end="2024-12-31" loading={false} failed={false} />)

    const group = screen.getByRole('group', { name: 'Daily steps in this window' })
    const buttons = within(group).getAllByRole('button')
    const inspector = screen.getByLabelText('Selected day steps')
    const { setPointerCapture, releasePointerCapture } = mockGridPointerSurface(group, 350)

    // Right-click is ignored.
    mouse(buttons[0]!, 'pointerdown', { id: 10, x: 25, y: 60, button: 2 })
    expect(inspector).toHaveTextContent('29 Dec 2024')

    // Primary mouse down selects immediately, then horizontal drag captures and scrubs.
    mouse(buttons[0]!, 'pointerdown', { id: 11, x: 25, y: 60, button: 0, buttons: 1 })
    expect(inspector).toHaveTextContent('25 Dec 2024')

    mouse(group, 'pointermove', { id: 11, x: 175, y: 62, buttons: 1 })
    expect(setPointerCapture).toHaveBeenCalledWith(11)
    expect(group).toHaveAttribute('data-scrubbing', 'true')
    expect(inspector).toHaveTextContent('28 Dec 2024')

    mouse(group, 'pointerup', { id: 11, x: 175, y: 62 })
    expect(releasePointerCapture).toHaveBeenCalledWith(11)
    expect(group).not.toHaveAttribute('data-scrubbing')

    // Stale click on original target does not snap back to day 0.
    fireEvent.click(buttons[0]!)
    expect(inspector).toHaveTextContent('28 Dec 2024')
  })

  it('cleans up mouse gestures released outside, on blur, or with buttons=0 without hover-scrubbing', () => {
    const steps = makeSteps([
      { bucket: '2024-12-25', value: 4100 },
      { bucket: '2024-12-28', value: 10250 },
      { bucket: '2024-12-29', value: 8420 },
    ])

    const addSpy = vi.spyOn(window, 'addEventListener')
    const removeSpy = vi.spyOn(window, 'removeEventListener')
    const { unmount } = render(
      <DashboardWeek steps={steps} end="2024-12-31" loading={false} failed={false} />,
    )

    // No long-lived window listeners while idle.
    const gestureEventNames = new Set(['pointerup', 'pointercancel', 'blur'])
    const addedGestureCalls = () =>
      addSpy.mock.calls.filter(([name]) => gestureEventNames.has(name)).length
    const removedGestureCalls = () =>
      removeSpy.mock.calls.filter(([name]) => gestureEventNames.has(name)).length
    expect(addedGestureCalls()).toBe(0)

    const group = screen.getByRole('group', { name: 'Daily steps in this window' })
    const buttons = within(group).getAllByRole('button')
    const inspector = screen.getByLabelText('Selected day steps')
    const { setPointerCapture, releasePointerCapture } = mockGridPointerSurface(group, 350)

    // Press mouse on day 0, drift vertically off-grid (<4px horizontal), release on window, then hover back.
    mouse(buttons[0]!, 'pointerdown', { id: 1, x: 25, y: 60, button: 0, buttons: 1 })
    expect(inspector).toHaveTextContent('25 Dec 2024')
    mouse(window, 'pointerup', { id: 1, x: 26, y: 180, button: 0, buttons: 0 })
    mouse(group, 'pointermove', { id: 1, x: 225, y: 60, buttons: 0 })
    expect(setPointerCapture).not.toHaveBeenCalled()
    expect(group).not.toHaveAttribute('data-scrubbing')
    expect(inspector).toHaveTextContent('25 Dec 2024')
    expect(removedGestureCalls()).toBe(addedGestureCalls())

    // Even if an outside pointerup was missed, hovering back with buttons=0 ends the stale mouse gesture.
    mouse(buttons[0]!, 'pointerdown', { id: 1, x: 25, y: 60, button: 0, buttons: 1 })
    mouse(group, 'pointermove', { id: 1, x: 225, y: 60, buttons: 0 })
    expect(setPointerCapture).not.toHaveBeenCalled()
    expect(group).not.toHaveAttribute('data-scrubbing')
    expect(inspector).toHaveTextContent('25 Dec 2024')
    expect(removedGestureCalls()).toBe(addedGestureCalls())

    // Window blur mid-scrub releases capture, clears scrubbing, and detaches listeners.
    mouse(buttons[0]!, 'pointerdown', { id: 12, x: 25, y: 60, button: 0, buttons: 1 })
    mouse(group, 'pointermove', { id: 12, x: 175, y: 60, buttons: 1 })
    expect(setPointerCapture).toHaveBeenCalledWith(12)
    expect(group).toHaveAttribute('data-scrubbing', 'true')
    fireEvent(window, new Event('blur'))
    expect(releasePointerCapture).toHaveBeenCalledWith(12)
    expect(group).not.toHaveAttribute('data-scrubbing')
    expect(removedGestureCalls()).toBe(addedGestureCalls())

    // A fresh pointerdown cleans up any stuck prior gesture and releases its capture.
    mouse(buttons[0]!, 'pointerdown', { id: 13, x: 25, y: 60, button: 0, buttons: 1 })
    mouse(group, 'pointermove', { id: 13, x: 175, y: 60, buttons: 1 })
    expect(group).toHaveAttribute('data-scrubbing', 'true')
    mouse(buttons[0]!, 'pointerdown', { id: 14, x: 25, y: 60, button: 0, buttons: 1 })
    expect(releasePointerCapture).toHaveBeenCalledWith(13)
    expect(group).not.toHaveAttribute('data-scrubbing')

    unmount()
    expect(removedGestureCalls()).toBe(addedGestureCalls())
    addSpy.mockRestore()
    removeSpy.mockRestore()
  })

  it('suppresses delayed synthetic touch clicks within 350ms without blocking later or pointer-initiated clicks', () => {
    let now = 10_000
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now)
    try {
      const steps = makeSteps([
        { bucket: '2024-12-25', value: 4100 },
        { bucket: '2024-12-28', value: 10250 },
        { bucket: '2024-12-29', value: 8420 },
      ])

      render(<DashboardWeek steps={steps} end="2024-12-31" loading={false} failed={false} />)
      const group = screen.getByRole('group', { name: 'Daily steps in this window' })
      const buttons = within(group).getAllByRole('button')
      const inspector = screen.getByLabelText('Selected day steps')
      mockGridPointerSurface(group, 350)

      // Touch scrub ends, then a delayed synthetic click arrives 180ms later -> still suppressed.
      touch(buttons[0]!, 'pointerdown', { id: 30, x: 25, y: 80 })
      touch(group, 'pointermove', { id: 30, x: 175, y: 81 })
      touch(group, 'pointerup', { id: 30, x: 175, y: 81 })
      expect(inspector).toHaveTextContent('28 Dec 2024')

      now += 180
      fireEvent.click(buttons[0]!)
      expect(inspector).toHaveTextContent('28 Dec 2024')

      // Vertical scroll abort suppresses delayed click within 350ms, then allows clicks after window expires.
      touch(buttons[0]!, 'pointerdown', { id: 31, x: 25, y: 80 })
      touch(group, 'pointermove', { id: 31, x: 26, y: 110 })
      touch(group, 'pointerup', { id: 31, x: 26, y: 110 })
      now += 200
      fireEvent.click(buttons[0]!)
      expect(inspector).toHaveTextContent('28 Dec 2024')

      // Arm again and let the 350ms window expire -> standalone click is allowed.
      touch(buttons[0]!, 'pointerdown', { id: 32, x: 25, y: 80 })
      touch(group, 'pointermove', { id: 32, x: 26, y: 110 })
      touch(group, 'pointerup', { id: 32, x: 26, y: 110 })
      now += 400
      fireEvent.click(buttons[0]!)
      expect(inspector).toHaveTextContent('25 Dec 2024')
    } finally {
      nowSpy.mockRestore()
    }
  })

  it('adapts keyboard navigation and horizontal scrubbing for RTL layouts', async () => {
    const user = userEvent.setup()
    const steps = makeSteps([
      { bucket: '2024-12-25', value: 4100 },
      { bucket: '2024-12-27', value: 0 },
      { bucket: '2024-12-29', value: 8420 },
    ])

    render(
      <div dir="rtl">
        <DashboardWeek steps={steps} end="2024-12-31" loading={false} failed={false} />
      </div>,
    )

    const group = screen.getByRole('group', { name: 'Daily steps in this window' })
    const buttons = within(group).getAllByRole('button')
    const inspector = screen.getByLabelText('Selected day steps')
    mockGridPointerSurface(group, 350)

    buttons[4]!.focus()
    expect(buttons[4]).toHaveFocus()

    // In RTL, ArrowLeft advances chronologically (index 4 -> 5) and ArrowRight moves back (5 -> 4).
    await user.keyboard('{ArrowLeft}')
    expect(buttons[5]).toHaveFocus()
    expect(buttons[5]).toHaveAttribute('aria-pressed', 'true')
    expect(inspector).toHaveTextContent('30 Dec 2024')

    await user.keyboard('{ArrowRight}')
    expect(buttons[4]).toHaveFocus()
    expect(buttons[4]).toHaveAttribute('aria-pressed', 'true')
    expect(inspector).toHaveTextContent('29 Dec 2024')

    await user.keyboard('{Home}')
    expect(buttons[0]).toHaveFocus()
    expect(inspector).toHaveTextContent('25 Dec 2024')

    await user.keyboard('{End}')
    expect(buttons[6]).toHaveFocus()
    expect(inspector).toHaveTextContent('31 Dec 2024')

    // In RTL, scrubbing near the right edge maps to day 0 and near the left edge maps to day 6.
    touch(buttons[6]!, 'pointerdown', { id: 20, x: 25, y: 70 })
    touch(group, 'pointermove', { id: 20, x: 325, y: 71 })
    expect(inspector).toHaveTextContent('25 Dec 2024')
    expect(buttons[0]).toHaveAttribute('aria-pressed', 'true')

    touch(group, 'pointerup', { id: 20, x: 25, y: 71 })
    expect(inspector).toHaveTextContent('31 Dec 2024')
    expect(buttons[6]).toHaveAttribute('aria-pressed', 'true')
  })

  it('ignores bubbled descendant lostpointercapture during touch capture handoff while keeping grid-origin cleanup', () => {
    const steps = makeSteps([
      { bucket: '2024-12-25', value: 4100 },
      { bucket: '2024-12-27', value: 0 },
      { bucket: '2024-12-28', value: 10250 },
      { bucket: '2024-12-29', value: 8420 },
    ])

    render(<DashboardWeek steps={steps} end="2024-12-31" loading={false} failed={false} />)

    const group = screen.getByRole('group', { name: 'Daily steps in this window' })
    const buttons = within(group).getAllByRole('button')
    const inspector = screen.getByLabelText('Selected day steps')
    const { setPointerCapture, releasePointerCapture } = mockGridPointerSurface(group, 350)

    touch(buttons[0]!, 'pointerdown', { id: 31, x: 25, y: 80 })
    touch(group, 'pointermove', { id: 31, x: 40, y: 80 })
    expect(setPointerCapture).toHaveBeenCalledWith(31)
    expect(group).toHaveAttribute('data-scrubbing', 'true')
    expect(inspector).toHaveTextContent('25 Dec 2024')

    // Releasing the child button's implicit touch capture fires lostpointercapture on the button,
    // which bubbles to the grid and must NOT abort the grid's active scrub.
    touch(buttons[0]!, 'lostpointercapture', { id: 31, x: 40, y: 80 })
    expect(group).toHaveAttribute('data-scrubbing', 'true')
    expect(releasePointerCapture).not.toHaveBeenCalled()

    // Scrubbing continues across days uninterrupted.
    touch(group, 'pointermove', { id: 31, x: 175, y: 81 })
    expect(inspector).toHaveTextContent('28 Dec 2024')
    expect(buttons[3]).toHaveAttribute('aria-pressed', 'true')

    // Grid-origin lostpointercapture still aborts and cleans up cleanly.
    touch(group, 'lostpointercapture', { id: 31, x: 175, y: 81 })
    expect(group).not.toHaveAttribute('data-scrubbing')
    fireEvent.click(buttons[0]!)
    expect(inspector).toHaveTextContent('28 Dec 2024')
  })

  it('honors computed LTR direction nested inside an RTL ancestor for keyboard and scrubbing', async () => {
    const user = userEvent.setup()
    const steps = makeSteps([
      { bucket: '2024-12-25', value: 4100 },
      { bucket: '2024-12-28', value: 10250 },
      { bucket: '2024-12-29', value: 8420 },
    ])

    const { unmount } = render(
      <div dir="rtl">
        <style>{'.tti-week-grid { direction: ltr; }'}</style>
        <DashboardWeek steps={steps} end="2024-12-31" loading={false} failed={false} />
      </div>,
    )

    const group = screen.getByRole('group', { name: 'Daily steps in this window' })
    expect(group.style.direction).toBe('')
    expect(window.getComputedStyle(group).direction).toBe('ltr')
    const buttons = within(group).getAllByRole('button')
    const inspector = screen.getByLabelText('Selected day steps')
    mockGridPointerSurface(group, 350)

    buttons[4]!.focus()
    await user.keyboard('{ArrowRight}')
    expect(buttons[5]).toHaveFocus()
    expect(inspector).toHaveTextContent('30 Dec 2024')

    await user.keyboard('{ArrowLeft}')
    expect(buttons[4]).toHaveFocus()
    expect(inspector).toHaveTextContent('29 Dec 2024')

    // In computed LTR, left edge maps to day 0 and right edge maps to day 6.
    touch(buttons[0]!, 'pointerdown', { id: 32, x: 25, y: 70 })
    touch(group, 'pointermove', { id: 32, x: 325, y: 71 })
    expect(inspector).toHaveTextContent('31 Dec 2024')
    expect(buttons[6]).toHaveAttribute('aria-pressed', 'true')

    unmount()

    // Also honors an intermediate inline LTR wrapper nested inside an RTL ancestor.
    render(
      <div dir="rtl">
        <div style={{ direction: 'ltr' }}>
          <DashboardWeek steps={steps} end="2024-12-31" loading={false} failed={false} />
        </div>
      </div>,
    )
    const nestedButtons = within(
      screen.getByRole('group', { name: 'Daily steps in this window' }),
    ).getAllByRole('button')
    nestedButtons[4]!.focus()
    await user.keyboard('{ArrowRight}')
    expect(nestedButtons[5]).toHaveFocus()
  })
})

type PointerEventType =
  | 'pointerdown'
  | 'pointermove'
  | 'pointerup'
  | 'pointercancel'
  | 'lostpointercapture'

type PointerPoint = { id: number; x: number; y: number }

function touch(target: Element | Window, type: PointerEventType, { id, x, y }: PointerPoint) {
  firePointer(target, type, { pointerId: id, pointerType: 'touch', clientX: x, clientY: y })
}

function mouse(
  target: Element | Window,
  type: PointerEventType,
  { id, x, y, ...rest }: PointerPoint & { button?: number; buttons?: number },
) {
  firePointer(target, type, {
    pointerId: id,
    pointerType: 'mouse',
    clientX: x,
    clientY: y,
    ...rest,
  })
}

function firePointer(
  target: Element | Window,
  type: PointerEventType,
  opts: {
    pointerId?: number
    pointerType?: string
    clientX?: number
    clientY?: number
    button?: number
    buttons?: number
    isPrimary?: boolean
  } = {},
) {
  const button = opts.button ?? 0
  const defaultButtons =
    type === 'pointerdown' || type === 'pointermove' ? (button === 2 ? 2 : 1) : 0
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: opts.clientX ?? 0,
    clientY: opts.clientY ?? 0,
    button,
    buttons: opts.buttons ?? defaultButtons,
  })
  Object.defineProperties(event, {
    pointerId: { value: opts.pointerId ?? 1 },
    pointerType: { value: opts.pointerType ?? 'mouse' },
    isPrimary: { value: opts.isPrimary ?? true },
  })
  fireEvent(target, event)
}

function mockGridPointerSurface(group: HTMLElement, width: number) {
  vi.spyOn(group, 'getBoundingClientRect').mockReturnValue({
    x: 0,
    y: 0,
    left: 0,
    top: 0,
    width,
    height: 160,
    right: width,
    bottom: 160,
    toJSON: () => ({}),
  })
  let capturedId: number | null = null
  const setPointerCapture = vi.fn((id: number) => {
    capturedId = id
  })
  const releasePointerCapture = vi.fn((id: number) => {
    if (capturedId === id) capturedId = null
  })
  const hasPointerCapture = vi.fn((id: number) => capturedId === id)
  Object.defineProperties(group, {
    setPointerCapture: { configurable: true, value: setPointerCapture },
    releasePointerCapture: { configurable: true, value: releasePointerCapture },
    hasPointerCapture: { configurable: true, value: hasPointerCapture },
  })
  return { setPointerCapture, releasePointerCapture, hasPointerCapture }
}
