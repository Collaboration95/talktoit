import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { SeedPrompts } from '@/components/seed-prompts'
import {
  buildStarterPrompts,
  resolveMetricWindow,
  type StarterPromptInputs,
} from '@/components/seed-prompt-starters'

const ALL_METRICS: Record<string, string> = {
  steps: 'available',
  sleep: 'available',
  resting_hr: 'available',
  hrv: 'available',
  active_energy: 'available',
}

interface RenderStartersOptions extends StarterPromptInputs {
  disabled?: boolean
}

function renderStarters({
  disabled = false,
  metricStates = {},
  metricCoverage,
  workoutCount = 0,
  coverageStart = '2026-06-01',
  coverageEnd = '2026-06-10',
}: RenderStartersOptions = {}) {
  const onSelect = vi.fn<(prompt: string) => void>()
  return {
    onSelect,
    ...render(
      <SeedPrompts
        onSelect={onSelect}
        disabled={disabled}
        metricStates={metricStates}
        metricCoverage={metricCoverage}
        workoutCount={workoutCount}
        coverageStart={coverageStart}
        coverageEnd={coverageEnd}
      />,
    ),
  }
}

describe('SeedPrompts', () => {
  it('renders all available starters in priority order directly without disclosure toggles', () => {
    const { container } = renderStarters({ metricStates: ALL_METRICS, workoutCount: 5 })
    const expected = [
      'Show my last workout',
      'Show my daily steps this month',
      'Show my daily sleep coverage this month',
      'Show my daily resting heart rate this month',
      'Show my daily HRV this month',
      'Show my daily active energy this month',
    ]

    const buttons = within(screen.getByRole('list')).getAllByRole('button')
    expect(buttons.map((button) => button.textContent)).toEqual(expected)
    for (const [index, button] of buttons.entries()) {
      expect(button).toHaveAccessibleName(expected[index] ?? '')
    }
    expect(
      screen.queryByRole('button', { name: /show .* more|show fewer/i }),
    ).not.toBeInTheDocument()
    expect(screen.queryByText(/^Available:/i)).not.toBeInTheDocument()
    for (const svg of container.querySelectorAll('svg')) {
      expect(svg).toHaveAttribute('aria-hidden', 'true')
    }
  })

  it('supports keyboard tab-through from first to last and submits exact visible and accessible text', async () => {
    const user = userEvent.setup()
    const { onSelect } = renderStarters({
      metricStates: ALL_METRICS,
      workoutCount: 2,
      coverageStart: '2026-05-25',
      coverageEnd: '2026-06-10',
    })
    const expected = [
      'Show my last workout',
      'Show my daily steps from 25 May 2026 to 10 Jun 2026',
      'Show my daily sleep coverage from 25 May 2026 to 10 Jun 2026',
      'Show my daily resting heart rate from 25 May 2026 to 10 Jun 2026',
      'Show my daily HRV from 25 May 2026 to 10 Jun 2026',
      'Show my daily active energy from 25 May 2026 to 10 Jun 2026',
    ]

    const buttons = within(screen.getByRole('list')).getAllByRole('button')
    expect(buttons).toHaveLength(expected.length)
    const endpointGroups = Array.from(
      buttons[1]?.querySelectorAll('span.inline-block.max-w-full') ?? [],
    )
    expect(endpointGroups.map((span) => span.textContent)).toEqual(['25 May 2026', '10 Jun 2026'])
    for (const span of endpointGroups) {
      expect(span).not.toHaveClass('whitespace-nowrap')
    }

    for (const [index, button] of buttons.entries()) {
      const label = expected[index] ?? ''
      await user.tab()
      expect(button).toHaveFocus()
      expect(button.textContent).toBe(label)
      expect(button).toHaveAccessibleName(label)
      expect(button).not.toHaveAttribute('aria-describedby')
      if (index === 0) {
        await user.keyboard('{Enter}')
      } else if (index === 1) {
        await user.keyboard(' ')
      } else if (index === buttons.length - 1) {
        await user.keyboard('{Enter}')
      }
    }

    await user.click(screen.getByRole('button', { name: expected[2] ?? '' }))
    expect(onSelect.mock.calls).toEqual([
      [expected[0]],
      [expected[1]],
      [expected[5]],
      [expected[2]],
    ])
    expect(screen.queryByText(/^This (month|year)\s*·/)).not.toBeInTheDocument()
  })

  it('disables all starter buttons when disabled=true and ignores activation', async () => {
    const user = userEvent.setup()
    const { onSelect } = renderStarters({
      metricStates: ALL_METRICS,
      workoutCount: 2,
      disabled: true,
    })

    const buttons = screen.getAllByRole('button')
    expect(buttons).toHaveLength(6)
    for (const button of buttons) {
      expect(button).toBeDisabled()
      await user.click(button)
    }
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('excludes unavailable, missing, malformed, and unsupported sources with concise empty copy', () => {
    renderStarters({
      metricStates: {
        steps: 'malformed',
        sleep: 'unavailable',
        resting_hr: 'missing',
        hrv: 'partial',
        active_energy: '',
        distance: 'available',
        workouts: 'available',
      },
      workoutCount: 0,
    })

    expect(
      screen.getByText(
        /No supported starter questions for this dataset yet\. Ask a specific question in the question box or check available data in Settings\./,
      ),
    ).toBeInTheDocument()
    expect(screen.queryByText(/Activity Rings/i)).not.toBeInTheDocument()
    expect(screen.queryAllByRole('button')).toHaveLength(0)
    expect(screen.queryByText(/^Available:/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/^This (month|year)\s*·/)).not.toBeInTheDocument()
  })

  it('directs empty starter lists with available activity rings to Dashboard without adding controls', () => {
    renderStarters({
      metricStates: {
        steps: 'out_of_range',
        active_energy: 'out_of_range',
        distance: 'out_of_range',
        resting_hr: 'out_of_range',
        hrv: 'out_of_range',
        sleep: 'out_of_range',
        activity_rings: 'available',
        workouts: 'out_of_range',
      },
      metricCoverage: {},
      workoutCount: 0,
      coverageStart: '2026-06-01',
      coverageEnd: '2026-06-10',
    })

    expect(
      screen.getByText(
        'No starter questions for this import. To see your Activity Rings, open Dashboard. Try a wider date range if the dates you want are missing.',
      ),
    ).toBeInTheDocument()
    expect(screen.queryByText(/No supported starter questions/i)).not.toBeInTheDocument()
    expect(screen.queryAllByRole('button')).toHaveLength(0)
    expect(screen.queryAllByRole('link')).toHaveLength(0)
    expect(screen.queryByText(/^This (month|year)\s*·/)).not.toBeInTheDocument()
  })

  it.each([
    ['omitted', undefined],
    ['unavailable', 'unavailable'],
    ['out_of_range', 'out_of_range'],
    ['malformed', 'malformed'],
    ['stale', 'stale'],
    ['missing', 'missing'],
    ['empty', ''],
  ])('keeps the generic empty fallback when activity_rings is %s', (_label, activityRingsState) => {
    renderStarters({
      metricStates: activityRingsState === undefined ? {} : { activity_rings: activityRingsState },
      workoutCount: 0,
    })

    expect(
      screen.getByText(
        'No supported starter questions for this dataset yet. Ask a specific question in the question box or check available data in Settings.',
      ),
    ).toBeInTheDocument()
    expect(screen.queryByText(/Activity Rings/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/^This (month|year)\s*·/)).not.toBeInTheDocument()
  })

  it('renders real starters normally when activity_rings is also available', () => {
    renderStarters({
      metricStates: { steps: 'available', activity_rings: 'available' },
      workoutCount: 1,
    })

    expect(
      within(screen.getByRole('list'))
        .getAllByRole('button')
        .map((b) => b.textContent),
    ).toEqual(['Show my last workout', 'Show my daily steps this month'])
    expect(screen.queryByText(/Activity Rings/i)).not.toBeInTheDocument()
    expect(
      screen.queryByText(/No starter questions|No supported starter questions/i),
    ).not.toBeInTheDocument()
  })

  it('renders sparse single-source and partial-source datasets cleanly', () => {
    const sleepView = renderStarters({ metricStates: { sleep: 'available' } })
    expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual([
      'Show my daily sleep coverage this month',
    ])
    expect(screen.queryByText(/asleep/i)).not.toBeInTheDocument()
    sleepView.unmount()

    const workoutView = renderStarters({ workoutCount: 3 })
    expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual([
      'Show my last workout',
    ])
    expect(screen.queryByText(/^This (month|year)\s*·/)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Show my last workout' })).not.toHaveAttribute(
      'aria-describedby',
    )
    workoutView.unmount()

    renderStarters({
      metricStates: { hrv: 'available', active_energy: 'available' },
      coverageStart: '2026-03-10',
      coverageEnd: '2026-06-10',
    })
    expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual([
      'Show my weekly HRV from 10 Mar 2026 to 10 Jun 2026',
      'Show my weekly active energy from 10 Mar 2026 to 10 Jun 2026',
    ])
    expect(screen.queryByText(/^This (month|year)\s*·/)).not.toBeInTheDocument()
  })

  it('deduplicates one visible month note, links relative buttons via aria-describedby, and submits exact question text by keyboard', async () => {
    const user = userEvent.setup()
    const { onSelect } = renderStarters({
      metricStates: ALL_METRICS,
      metricCoverage: {
        steps: { start: '2026-06-01', end: '2026-06-10' },
        sleep: { start: '2026-06-01', end: '2026-06-10' },
        resting_hr: { start: '2026-06-01', end: '2026-06-10' },
        hrv: { start: '2026-06-01', end: '2026-06-10' },
        active_energy: { start: '2026-06-01', end: '2026-06-10' },
      },
      workoutCount: 5,
      coverageStart: '2026-06-01',
      coverageEnd: '2026-06-10',
    })

    const region = screen.getByRole('region', { name: 'Try asking' })
    expect(within(region).getByRole('heading', { level: 2, name: 'Try asking' })).toBeVisible()

    const notes = within(region).getAllByText('This month · 1–10 Jun 2026')
    expect(notes).toHaveLength(1)
    const note = notes[0]!
    expect(note).toBeVisible()
    expect(note.id).not.toBe('')
    expect(within(region).queryByText(/^This year\s*·/)).not.toBeInTheDocument()

    const workoutButton = within(region).getByRole('button', { name: 'Show my last workout' })
    expect(workoutButton).not.toHaveAttribute('aria-describedby')

    const relativeQuestions = [
      'Show my daily steps this month',
      'Show my daily sleep coverage this month',
      'Show my daily resting heart rate this month',
      'Show my daily HRV this month',
      'Show my daily active energy this month',
    ]
    for (const question of relativeQuestions) {
      const button = within(region).getByRole('button', { name: question })
      expect(button.textContent).toBe(question)
      expect(button).toHaveAttribute('aria-describedby', note.id)
      expect(button).toHaveAccessibleDescription('This month · 1–10 Jun 2026')
    }

    await user.tab()
    expect(workoutButton).toHaveFocus()
    await user.tab()
    const stepsButton = within(region).getByRole('button', {
      name: 'Show my daily steps this month',
    })
    expect(stepsButton).toHaveFocus()
    await user.keyboard('{Enter}')
    await user.keyboard(' ')
    expect(onSelect.mock.calls).toEqual([
      ['Show my daily steps this month'],
      ['Show my daily steps this month'],
    ])
  })

  it('shows the imported year and dates on a stale import rather than the current clock', () => {
    renderStarters({
      metricStates: { steps: 'available' },
      metricCoverage: { steps: { start: '2025-06-01', end: '2025-06-10' } },
      coverageStart: '2025-06-01',
      coverageEnd: '2025-06-10',
    })

    const note = screen.getByText('This month · 1–10 Jun 2025')
    expect(note).toBeVisible()
    const button = screen.getByRole('button', { name: 'Show my daily steps this month' })
    expect(button).toHaveAttribute('aria-describedby', note.id)
    expect(button).toHaveAccessibleDescription('This month · 1–10 Jun 2025')
  })

  it('keeps full two-year-stamped endpoints with to on a year note spanning months', () => {
    renderStarters({
      metricStates: { resting_hr: 'available' },
      metricCoverage: { resting_hr: { start: '2026-01-01', end: '2026-06-10' } },
      coverageStart: '2026-01-01',
      coverageEnd: '2026-06-10',
    })

    const yearNote = screen.getByText('This year · 1 Jan 2026 to 10 Jun 2026')
    expect(yearNote).toBeVisible()
    expect(screen.queryByText(/1 Jan\s*–\s*10 Jun 2026/)).not.toBeInTheDocument()
    expect(screen.queryByText(/^This month\s*·/)).not.toBeInTheDocument()

    const button = screen.getByRole('button', {
      name: 'Show my weekly resting heart rate this year',
    })
    expect(button).toHaveAttribute('aria-describedby', yearNote.id)
    expect(button).toHaveAccessibleDescription('This year · 1 Jan 2026 to 10 Jun 2026')
  })

  it('orders month then year on mixed coverage and omits notes on workout, sparse, and absolute rows', () => {
    renderStarters({
      coverageStart: '2023-12-23',
      coverageEnd: '2026-06-10',
      workoutCount: 3,
      metricStates: ALL_METRICS,
      metricCoverage: {
        steps: { start: '2025-01-01', end: '2025-12-31' },
        sleep: { start: '2026-05-01', end: '2026-05-06' },
        resting_hr: { start: '2026-01-01', end: '2026-06-10' },
        hrv: { start: '2026-06-01', end: '2026-06-09' },
        active_energy: { start: '2026-06-01', end: '2026-06-10' },
      },
    })

    const region = screen.getByRole('region', { name: 'Try asking' })
    const monthNote = within(region).getByText('This month · 1–10 Jun 2026')
    const yearNote = within(region).getByText('This year · 1 Jan 2026 to 10 Jun 2026')
    expect(monthNote).toBeVisible()
    expect(yearNote).toBeVisible()
    expect(monthNote.compareDocumentPosition(yearNote) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(
      0,
    )

    expect(
      within(region).getByRole('button', { name: 'Show my daily active energy this month' }),
    ).toHaveAttribute('aria-describedby', monthNote.id)
    expect(
      within(region).getByRole('button', {
        name: 'Show my weekly resting heart rate this year',
      }),
    ).toHaveAttribute('aria-describedby', yearNote.id)

    for (const nonRelative of [
      'Show my last workout',
      'Show my monthly steps from 1 Jan 2025 to 31 Dec 2025',
      'Show my daily sleep coverage from 1–6 May 2026',
      'Show my daily HRV from 1–9 June 2026',
    ]) {
      expect(within(region).getByRole('button', { name: nonRelative })).not.toHaveAttribute(
        'aria-describedby',
      )
    }
    const shortRangeButton = within(region).getByRole('button', {
      name: 'Show my daily sleep coverage from 1–6 May 2026',
    })
    expect(
      Array.from(shortRangeButton.querySelectorAll('span.whitespace-nowrap')).map(
        (span) => span.textContent,
      ),
    ).toEqual(['1–6'])
    expect(shortRangeButton.querySelectorAll('span.inline-block.max-w-full')).toHaveLength(0)
  })

  it('omits relative period notes on valid singleton days including first of month', () => {
    const juneSingleton = renderStarters({
      metricStates: { steps: 'available' },
      metricCoverage: { steps: { start: '2026-06-01', end: '2026-06-01' } },
      coverageStart: '2026-06-01',
      coverageEnd: '2026-06-01',
    })
    const juneButton = screen.getByRole('button', { name: 'Show my daily steps on 1 June 2026' })
    expect(juneButton).not.toHaveAttribute('aria-describedby')
    expect(screen.queryByText(/^This (month|year)\s*·/)).not.toBeInTheDocument()
    juneSingleton.unmount()

    renderStarters({
      metricStates: { steps: 'available' },
      metricCoverage: { steps: { start: '2026-01-01', end: '2026-01-01' } },
      coverageStart: '2026-01-01',
      coverageEnd: '2026-01-01',
    })
    const janButton = screen.getByRole('button', { name: 'Show my daily steps on 1 January 2026' })
    expect(janButton).not.toHaveAttribute('aria-describedby')
    expect(screen.queryByText(/^This (month|year)\s*·/)).not.toBeInTheDocument()
  })

  it('omits notes for legacy invalid or omitted bounds and keeps incomplete coverage maps suppressed', () => {
    const cases: Array<[string, StarterPromptInputs]> = [
      [
        'omitted dates',
        { metricStates: { steps: 'available' }, coverageStart: null, coverageEnd: null },
      ],
      [
        'invalid calendar date',
        {
          metricStates: { steps: 'available' },
          coverageStart: '2026-02-30',
          coverageEnd: '2026-03-05',
        },
      ],
      [
        'reversed dates',
        {
          metricStates: { steps: 'available' },
          coverageStart: '2026-06-10',
          coverageEnd: '2026-06-01',
        },
      ],
    ]
    for (const [, inputs] of cases) {
      const view = renderStarters(inputs)
      const button = screen.getByRole('button', { name: 'Show my daily steps this month' })
      expect(button).not.toHaveAttribute('aria-describedby')
      expect(screen.queryByText(/^This (month|year)\s*·/)).not.toBeInTheDocument()
      view.unmount()
    }

    // Current map omits steps while sleep uses its own real bounds, never whole import bounds.
    const partialMapView = renderStarters({
      metricStates: { steps: 'available', sleep: 'available' },
      metricCoverage: { sleep: { start: '2026-06-01', end: '2026-06-10' } },
      coverageStart: '2026-01-01',
      coverageEnd: '2026-06-10',
    })
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual([
      'Show my daily sleep coverage this month',
    ])
    expect(screen.getByText('This month · 1–10 Jun 2026')).toBeVisible()
    expect(screen.queryByText(/^This year\s*·/)).not.toBeInTheDocument()
    partialMapView.unmount()

    // Missing datasetEnd prevents treating a metric span as ending at datasetEnd.
    renderStarters({
      metricStates: { steps: 'available' },
      metricCoverage: { steps: { start: '2026-06-01', end: '2026-06-10' } },
      coverageStart: '2026-06-01',
      coverageEnd: null,
    })
    const absoluteButton = screen.getByRole('button', {
      name: 'Show my daily steps from 1–10 June 2026',
    })
    expect(absoluteButton).not.toHaveAttribute('aria-describedby')
    expect(screen.queryByText(/^This (month|year)\s*·/)).not.toBeInTheDocument()
  })

  it('updates and clears notes cleanly when rerendered with replacement coverage and isolates IDs per region', () => {
    const onSelect = vi.fn<(prompt: string) => void>()
    const { rerender } = render(
      <SeedPrompts
        onSelect={onSelect}
        disabled={false}
        metricStates={{ steps: 'available' }}
        metricCoverage={{ steps: { start: '2026-06-01', end: '2026-06-10' } }}
        coverageStart="2026-06-01"
        coverageEnd="2026-06-10"
      />,
    )
    const monthNote = screen.getByText('This month · 1–10 Jun 2026')
    expect(screen.getByRole('button', { name: 'Show my daily steps this month' })).toHaveAttribute(
      'aria-describedby',
      monthNote.id,
    )

    rerender(
      <SeedPrompts
        onSelect={onSelect}
        disabled={false}
        metricStates={{ steps: 'available' }}
        metricCoverage={{ steps: { start: '2026-01-01', end: '2026-05-20' } }}
        coverageStart="2026-01-01"
        coverageEnd="2026-05-20"
      />,
    )
    expect(screen.queryByText('This month · 1–10 Jun 2026')).not.toBeInTheDocument()
    const yearNote = screen.getByText('This year · 1 Jan 2026 to 20 May 2026')
    expect(screen.getByRole('button', { name: 'Show my weekly steps this year' })).toHaveAttribute(
      'aria-describedby',
      yearNote.id,
    )

    rerender(
      <SeedPrompts
        onSelect={onSelect}
        disabled={false}
        metricStates={{ steps: 'available' }}
        metricCoverage={{ steps: { start: '2026-05-10', end: '2026-06-10' } }}
        coverageStart="2026-05-10"
        coverageEnd="2026-06-10"
      />,
    )
    expect(screen.queryByText(/^This (month|year)\s*·/)).not.toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: 'Show my weekly steps from 10 May 2026 to 10 Jun 2026' }),
    ).not.toHaveAttribute('aria-describedby')

    rerender(
      <>
        <SeedPrompts
          onSelect={onSelect}
          disabled={false}
          metricStates={{ steps: 'available' }}
          metricCoverage={{ steps: { start: '2026-06-01', end: '2026-06-10' } }}
          coverageStart="2026-06-01"
          coverageEnd="2026-06-10"
        />
        <SeedPrompts
          onSelect={onSelect}
          disabled={false}
          metricStates={{ steps: 'available' }}
          metricCoverage={{ steps: { start: '2026-06-01', end: '2026-06-10' } }}
          coverageStart="2026-06-01"
          coverageEnd="2026-06-10"
        />
      </>,
    )
    const twoNotes = screen.getAllByText('This month · 1–10 Jun 2026')
    expect(twoNotes).toHaveLength(2)
    expect(twoNotes[0]!.id).not.toBe(twoNotes[1]!.id)
  })
})

describe('resolveMetricWindow and buildStarterPrompts', () => {
  it('chooses a grain and an exact period per metric without shifting older windows to the import end', () => {
    const prompts = buildStarterPrompts({
      coverageStart: '2023-12-23',
      coverageEnd: '2026-06-10',
      workoutCount: 3,
      metricStates: ALL_METRICS,
      metricCoverage: {
        steps: { start: '2025-01-01', end: '2025-12-31' },
        sleep: { start: '2026-05-01', end: '2026-05-06' },
        hrv: { start: '2026-06-01', end: '2026-06-09' },
        resting_hr: { start: '2026-01-01', end: '2026-06-10' },
        active_energy: { start: '2026-06-01', end: '2026-06-10' },
      },
    })
    expect(prompts.map(({ question }) => question)).toEqual([
      'Show my last workout',
      'Show my monthly steps from 1 Jan 2025 to 31 Dec 2025',
      'Show my daily sleep coverage from 1–6 May 2026',
      'Show my weekly resting heart rate this year',
      'Show my daily HRV from 1–9 June 2026',
      'Show my daily active energy this month',
    ])
    expect(prompts.map(({ relativePeriod }) => relativePeriod)).toEqual([
      undefined,
      undefined,
      undefined,
      { unit: 'year', start: '2026-01-01', end: '2026-06-10' },
      undefined,
      { unit: 'month', start: '2026-06-01', end: '2026-06-10' },
    ])
  })

  it('hides unsupported, missing, invalid or out-of-import metric dates when the server supplies coverage', () => {
    const inputs = {
      coverageStart: '2024-01-01',
      coverageEnd: '2026-06-10',
      metricStates: { ...ALL_METRICS, hrv: 'malformed' },
    }
    expect(buildStarterPrompts({ ...inputs, metricCoverage: {} })).toEqual([])
    expect(
      buildStarterPrompts({
        ...inputs,
        metricCoverage: {
          steps: { start: '2023-12-31', end: '2026-01-01' },
          sleep: { start: '2024-02-30', end: '2024-03-10' },
          hrv: { start: '2026-06-09', end: '2026-06-10' },
          resting_hr: { start: '2026-06-07', end: '2026-06-06' },
          active_energy: { start: '2026-06-07', end: '2026-06-11' },
        },
      }),
    ).toEqual([])
    // Older servers only send metric_states. Keep the dataset-wide fallback.
    expect(buildStarterPrompts(inputs)).toHaveLength(4)
  })

  it.each([
    ['first-of-month short window', '2026-06-01', '2026-06-10', 'daily', 'this month'],
    ['single day on first of month', '2026-06-01', '2026-06-01', 'daily', 'on 1 June 2026'],
    ['same-month mid-month range', '2026-06-03', '2026-06-12', 'daily', 'from 3–12 June 2026'],
    ['single mid-month day', '2026-06-15', '2026-06-15', 'daily', 'on 15 June 2026'],
    ['31-day same-month boundary', '2026-01-01', '2026-01-31', 'daily', 'this month'],
    [
      '31-day cross-month boundary',
      '2026-06-01',
      '2026-07-01',
      'daily',
      'from 1 Jun 2026 to 1 Jul 2026',
    ],
    [
      '32-day cross-month boundary',
      '2026-06-01',
      '2026-07-02',
      'weekly',
      'from 1 Jun 2026 to 2 Jul 2026',
    ],
    ['32-day year-to-date boundary', '2026-01-01', '2026-02-01', 'weekly', 'this year'],
    ['180-day year-to-date boundary', '2026-01-01', '2026-06-29', 'weekly', 'this year'],
    ['181-day year-to-date boundary', '2026-01-01', '2026-06-30', 'monthly', 'this year'],
    [
      '180-day cross-month boundary',
      '2026-03-01',
      '2026-08-27',
      'weekly',
      'from 1 Mar 2026 to 27 Aug 2026',
    ],
    [
      '181-day cross-month boundary',
      '2026-03-01',
      '2026-08-28',
      'monthly',
      'from 1 Mar 2026 to 28 Aug 2026',
    ],
    [
      'cross-year short window',
      '2025-12-26',
      '2026-01-04',
      'daily',
      'from 26 Dec 2025 to 4 Jan 2026',
    ],
    [
      'cross-year medium window',
      '2025-11-01',
      '2026-02-15',
      'weekly',
      'from 1 Nov 2025 to 15 Feb 2026',
    ],
    [
      'cross-year long window',
      '2025-06-01',
      '2026-06-10',
      'monthly',
      'from 1 Jun 2025 to 10 Jun 2026',
    ],
    [
      'leap-day cross-month window',
      '2024-02-29',
      '2024-04-15',
      'weekly',
      'from 29 Feb 2024 to 15 Apr 2024',
    ],
    [
      'september cross-month window',
      '2025-09-01',
      '2025-10-15',
      'weekly',
      'from 1 Sep 2025 to 15 Oct 2025',
    ],
    [
      'year-one cross-month window',
      '0001-01-02',
      '0001-02-15',
      'weekly',
      'from 2 Jan 0001 to 15 Feb 0001',
    ],
    ['null dates', null, null, 'daily', 'this month'],
    ['missing end date', '2026-06-01', null, 'daily', 'this month'],
    ['undefined dates', undefined, undefined, 'daily', 'this month'],
    ['reversed dates', '2026-06-10', '2026-06-01', 'daily', 'this month'],
    ['malformed calendar date', '2026-02-30', '2026-03-05', 'daily', 'this month'],
    ['non-date string', 'not-a-date', '2026-06-10', 'daily', 'this month'],
  ])('resolves %s', (_label, start, end, granularity, scope) => {
    expect(resolveMetricWindow(start, end)).toEqual({ granularity, scope })
  })

  it('rejects non-finite and negative workout counts', () => {
    expect(buildStarterPrompts({ workoutCount: -2 })).toEqual([])
    expect(buildStarterPrompts({ workoutCount: Number.NaN })).toEqual([])
    expect(buildStarterPrompts({ workoutCount: Number.POSITIVE_INFINITY })).toEqual([])
  })
})
