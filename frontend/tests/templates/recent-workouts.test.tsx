import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { formatDateTime } from '@/lib/format'
import { OpenWorkoutPreview } from '@/lib/workout-navigation'
import { RecentWorkouts } from '@/templates/recent-workouts'
import type { RecentWorkout, RecentWorkoutsData } from '@/types/templates'

const makeWorkout = (overrides: Partial<RecentWorkout> = {}, i = 1): RecentWorkout => ({
  workout_id: 1000 + i,
  workout_fingerprint: i.toString(16).padStart(16, '0'),
  activity_type: 'Running',
  date: `2026-06-${String(Math.max(1, 28 - i)).padStart(2, '0')}T07:00:00+08:00`,
  duration_minutes: 45,
  distance_meters: 8500,
  energy_burned_kj: 2500,
  avg_heart_rate: 148,
  ...overrides,
})

const makeData = (overrides: Partial<RecentWorkoutsData> = {}): RecentWorkoutsData => ({
  title: 'Recent workouts',
  limit: 5,
  has_more: false,
  start_date: null,
  end_date: null,
  workouts: [makeWorkout()],
  ...overrides,
})

const renderList = (overrides: Partial<RecentWorkoutsData> = {}, narrative = '') =>
  render(<RecentWorkouts data={makeData(overrides)} narrative={narrative} />)

const fill = (v: number | null) => ({
  duration_minutes: v,
  distance_meters: v,
  avg_heart_rate: v,
  energy_burned_kj: v,
})

afterEach(() => vi.restoreAllMocks())

describe('RecentWorkouts', () => {
  it('renders 1 workout with rounding and has_more note without disclosure, rank, or IDs', () => {
    const w = makeWorkout({
      workout_id: 4242,
      workout_fingerprint: 'abcdef0123456789',
      date: '2026-06-05T07:00:00+08:00',
      duration_minutes: 45.678,
      distance_meters: 8543.2,
      energy_burned_kj: 2512.7,
    })
    const { container } = renderList({ limit: 1, has_more: true, workouts: [w] }, 'Latest run.')
    expect(screen.getByRole('heading', { name: 'Recent workouts' })).toBeVisible()
    expect(screen.getAllByRole('listitem')).toHaveLength(1)
    const link = screen.getByRole('link')
    const timeEl = within(link).getByText(formatDateTime(w.date))
    expect(timeEl).toBeVisible()
    expect(timeEl.tagName).toBe('TIME')
    expect(timeEl).toHaveAttribute('datetime', w.date)
    expect(within(link).getByText(/Avg HR 148 bpm · 2,513 kJ/)).toBeInTheDocument()
    for (const t of ['46 min', '8.5 km', 'Older matches exist.'])
      expect(screen.getByText(t)).toBeVisible()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
    expect(screen.queryByText('Newest first')).not.toBeInTheDocument()
    expect(container.textContent).not.toMatch(/#1|rank|4242|abcdef0123456789/i)
  })

  it('renders 3 workouts newest-first with timestamps inside links and omits duplicate order cue', () => {
    const names = ['Running', 'Traditional Strength Training', 'Cycling']
    const workouts = names.map((activity_type, i) => makeWorkout({ activity_type }, i + 1))
    const { rerender } = renderList({ workouts }, 'Your last 3 workouts.')
    expect(screen.getByText('Newest first')).toBeVisible()
    const links = screen.getAllByRole('link')
    expect(links).toHaveLength(names.length)
    workouts.forEach((workout, index) => {
      const link = links[index]!
      expect(within(link).getByText(names[index]!)).toBeVisible()
      expect(within(link).getByText(formatDateTime(workout.date))).toBeVisible()
    })
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
    expect(screen.queryByText('Older matches exist.')).not.toBeInTheDocument()

    rerender(<RecentWorkouts data={makeData({ workouts })} narrative="3 runs, newest first." />)
    expect(screen.queryByText('Newest first')).not.toBeInTheDocument()
  })

  it('distinguishes measured zero from missing metrics and formats date scopes', () => {
    const zero = makeWorkout({ date: '2026-06-05T08:00:00+08:00', ...fill(0) }, 1)
    const missing = makeWorkout(
      { activity_type: 'Yoga', date: '2026-06-05T07:00:00+08:00', ...fill(null) },
      2,
    )
    const scope = (
      start_date: string,
      end_date: string,
      workouts: RecentWorkout[],
      has_more = false,
    ) => makeData({ start_date, end_date, workouts, limit: workouts.length, has_more })
    const { rerender } = render(<RecentWorkouts data={scope('2026-06-01', '2026-06-07', [zero])} />)
    expect(screen.getByText('1–7 Jun 2026')).toBeVisible()
    for (const t of ['0 min', '0 km']) expect(screen.getByText(t)).toBeVisible()
    expect(screen.getByText(/Avg HR 0 bpm · 0 kJ/)).toBeInTheDocument()
    expect(screen.queryByText('— Not recorded')).not.toBeInTheDocument()

    rerender(<RecentWorkouts data={scope('2026-06-05', '2026-06-05', [zero, missing], true)} />)
    expect(screen.getByText('5 Jun 2026 · Newest first')).toBeVisible()
    const row = within(screen.getAllByRole('listitem')[1]!)
    expect(row.getAllByText('—')).toHaveLength(2)
    expect(row.getAllByText('Not recorded')).toHaveLength(2)
    for (const label of ['Duration', 'Distance']) expect(row.getByText(label)).toBeInTheDocument()
    expect(screen.getByText('Older matches exist.')).toBeVisible()
    expect(screen.getByText('— Not recorded')).toBeVisible()
    rerender(
      <RecentWorkouts
        data={scope('2026-06-01', '2026-06-07', [zero, missing])}
        narrative="Showing 2 matching workouts from 1 Jun 2026 to 7 Jun 2026, newest first."
      />,
    )
    expect(screen.queryByText('1–7 Jun 2026')).not.toBeInTheDocument()
    expect(screen.getByText(/1 Jun 2026 to 7 Jun 2026/)).toBeVisible()
  })

  it('expands 20 workouts locally without re-fetching, tabs to row 6, and collapses', async () => {
    const user = userEvent.setup()
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const workouts = Array.from({ length: 20 }, (_, i) =>
      makeWorkout({ activity_type: i === 5 ? 'Swimming' : 'Running' }, i + 1),
    )
    renderList({ limit: 20, has_more: false, workouts })
    expect(screen.getAllByRole('link')).toHaveLength(5)
    expect(screen.getByText('5 of 20 workouts')).toBeVisible()
    expect(screen.queryByText('Older matches exist.')).not.toBeInTheDocument()

    const toggle = screen.getByRole('button', { name: 'Show all 20' })
    const extraId = toggle.getAttribute('aria-controls')!
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(document.getElementById(extraId)).toHaveAttribute('hidden')

    toggle.focus()
    await user.keyboard('{Enter}')
    expect(toggle).toHaveFocus()
    expect(toggle).toHaveAccessibleName('Show fewer')
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText('20 of 20 workouts')).toBeVisible()

    const extraList = screen.getByRole('list', { name: 'Additional workouts' })
    expect(extraList).toHaveAttribute('id', extraId)
    expect(extraList).toHaveAttribute('start', '6')
    expect(within(extraList).getAllByRole('listitem')).toHaveLength(15)

    await user.tab()
    const row6 = within(extraList).getAllByRole('link')[0]!
    expect(row6).toHaveFocus()
    expect(within(row6).getByText('Swimming')).toBeVisible()
    expect(within(row6).getByText(formatDateTime(workouts[5]!.date))).toBeVisible()
    await user.tab({ shift: true })
    await user.keyboard(' ')
    expect(toggle).toHaveFocus()
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getAllByRole('link')).toHaveLength(5)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('disambiguates ties by position and opens keyboard preview with real href', async () => {
    const user = userEvent.setup()
    const onPreview = vi.fn()
    const date = '2026-06-05T07:00:00+08:00'
    const workouts = [
      makeWorkout({ workout_id: 77, workout_fingerprint: '0123456789abcdef', date }, 1),
      makeWorkout({ workout_id: 76, workout_fingerprint: 'fedcba9876543210', date }, 2),
    ]
    render(
      <OpenWorkoutPreview.Provider value={onPreview}>
        <RecentWorkouts data={makeData({ workouts })} />
      </OpenWorkoutPreview.Provider>,
    )
    const [first, second] = screen.getAllByRole('link')
    const time = formatDateTime(date)
    expect(first).toHaveAccessibleName(`Running, ${time}, workout 1 of 2. Open workout details`)
    expect(second).toHaveAccessibleName(`Running, ${time}, workout 2 of 2. Open workout details`)
    expect(within(first!).getByText(time)).toBeVisible()
    expect(first).toHaveAttribute('href', '?tab=workouts&workout=77&workout_fp=0123456789abcdef')

    await user.tab()
    await user.keyboard('{Enter}')
    expect(onPreview).toHaveBeenCalledExactlyOnceWith({
      workoutId: 77,
      fingerprint: '0123456789abcdef',
    })
  })
})
