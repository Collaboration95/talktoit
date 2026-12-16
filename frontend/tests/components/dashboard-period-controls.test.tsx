import { useState } from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { DashboardScope } from '@/api/dashboard'
import { DashboardPeriodControls } from '@/components/dashboard-period-controls'

describe('DashboardPeriodControls', () => {
  const coverage = { start: '2024-01-01', end: '2024-12-31' }

  it('renders compact presets with full accessible names, Custom mobile toggle, and no numeric inputMode', async () => {
    const onChange = vi.fn()
    const user = userEvent.setup()

    render(
      <DashboardPeriodControls
        scope={{}}
        coverage={coverage}
        loading={false}
        onChange={onChange}
      />,
    )

    const btn7 = screen.getByRole('button', { name: 'Latest 7 data days' })
    const btn30 = screen.getByRole('button', { name: 'Latest 30 data days' })
    const btnAll = screen.getByRole('button', { name: 'All available data' })
    const customToggle = screen.getByRole('button', { name: 'Custom' })

    expect(btn7).toHaveTextContent('7d')
    expect(btn30).toHaveTextContent('30d')
    expect(btnAll).toHaveTextContent('All')
    expect(customToggle).toHaveAttribute('aria-expanded', 'false')

    const startInput = screen.getByLabelText('Period start')
    const endInput = screen.getByLabelText('Period end')
    expect(screen.getByText('Start').closest('label')).toContainElement(startInput)
    expect(screen.getByText('End').closest('label')).toContainElement(endInput)
    expect(startInput).not.toHaveAttribute('inputmode', 'numeric')
    expect(endInput).not.toHaveAttribute('inputmode', 'numeric')

    const customForm = startInput.closest('form')
    expect(customForm).toHaveAttribute('id', customToggle.getAttribute('aria-controls'))

    await user.click(customToggle)
    expect(customToggle).toHaveAttribute('aria-expanded', 'true')
    expect(startInput).toBeVisible()
    expect(endInput).toBeVisible()

    await user.click(customToggle)
    expect(customToggle).toHaveAttribute('aria-expanded', 'false')

    // Pressing 7d immediately expands the custom date editor so fields are fillable on mobile.
    await user.click(btn7)
    expect(customToggle).toHaveAttribute('aria-expanded', 'true')
    expect(startInput).toHaveValue('2024-12-25')
    expect(endInput).toHaveValue('2024-12-31')
    expect(onChange).toHaveBeenLastCalledWith({ start: '2024-12-25', end: '2024-12-31' })

    await user.click(btn30)
    expect(onChange).toHaveBeenLastCalledWith({ start: '2024-12-02', end: '2024-12-31' })

    await user.click(btnAll)
    expect(onChange).toHaveBeenLastCalledWith({ start: '2024-01-01', end: '2024-12-31' })
  })

  it('distinguishes loading, failed coverage, and missing coverage states honestly', () => {
    const { rerender } = render(
      <DashboardPeriodControls scope={{}} coverage={null} loading={true} onChange={vi.fn()} />,
    )

    expect(screen.getByRole('status')).toHaveTextContent('Loading imported coverage…')
    expect(screen.getByRole('button', { name: 'Latest 7 data days' })).toBeDisabled()

    rerender(
      <DashboardPeriodControls
        scope={{}}
        coverage={null}
        loading={false}
        coverageFailed={true}
        onChange={vi.fn()}
      />,
    )

    expect(screen.getByRole('status')).toHaveTextContent(/Imported coverage could not be loaded/i)
    expect(screen.queryByText(/import data to choose a period/i)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Latest 7 data days' })).toBeDisabled()

    rerender(
      <DashboardPeriodControls
        scope={{}}
        coverage={null}
        loading={false}
        coverageFailed={false}
        onChange={vi.fn()}
      />,
    )

    expect(screen.getByRole('status')).toHaveTextContent(
      'Import data to choose a period. Coverage is unavailable.',
    )
    expect(screen.getByRole('button', { name: 'Latest 7 data days' })).toBeDisabled()
  })

  it('validates custom dates and submits valid manual ranges even when coverage is unavailable', async () => {
    const onChange = vi.fn()
    const user = userEvent.setup()

    render(
      <DashboardPeriodControls
        scope={{ source: 'Apple Watch' }}
        coverage={null}
        loading={false}
        coverageFailed={true}
        onChange={onChange}
      />,
    )

    const startInput = screen.getByLabelText('Period start')
    const endInput = screen.getByLabelText('Period end')
    const submit = screen.getByRole('button', { name: 'Apply custom period' })

    fireEvent.change(startInput, { target: { value: '2024-02-30' } })
    fireEvent.change(endInput, { target: { value: '2024-03-01' } })
    await user.click(submit)

    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent(/valid calendar dates/i)
    expect(startInput).toHaveAttribute('aria-invalid', 'true')
    expect(endInput).toHaveAttribute('aria-describedby', alert.id)
    expect(onChange).not.toHaveBeenCalled()

    fireEvent.change(startInput, { target: { value: '2024-03-10' } })
    await user.click(submit)
    expect(screen.getByRole('alert')).toHaveTextContent(/start.*end/i)
    expect(onChange).not.toHaveBeenCalled()

    fireEvent.change(startInput, { target: { value: '2024-02-01' } })
    fireEvent.change(endInput, { target: { value: '2024-02-29' } })
    await user.click(submit)

    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(onChange).toHaveBeenCalledWith({
      source: 'Apple Watch',
      start: '2024-02-01',
      end: '2024-02-29',
    })
  })

  it('clears invalid drafts on same-date resets and when reapplying an already active preset', async () => {
    const onChange = vi.fn()
    const user = userEvent.setup()

    const { rerender } = render(
      <DashboardPeriodControls
        scope={{}}
        coverage={coverage}
        loading={false}
        resetToken={0}
        onChange={onChange}
      />,
    )

    const startInput = screen.getByLabelText('Period start')
    const endInput = screen.getByLabelText('Period end')
    const submit = screen.getByRole('button', { name: 'Apply custom period' })

    // Invalid draft while on default empty scope
    fireEvent.change(startInput, { target: { value: '2024-02-30' } })
    fireEvent.change(endInput, { target: { value: '2024-03-01' } })
    await user.click(submit)
    expect(screen.getByRole('alert')).toBeInTheDocument()

    // Reset with unchanged empty scope dates still clears the draft and alert
    rerender(
      <DashboardPeriodControls
        scope={{}}
        coverage={coverage}
        loading={false}
        resetToken={1}
        onChange={onChange}
      />,
    )
    expect(startInput).toHaveValue('')
    expect(endInput).toHaveValue('')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Custom' })).toHaveAttribute('aria-expanded', 'false')

    // Reapplying an already-active preset clears an invalid draft even when scope dates are unchanged
    const activeScope: DashboardScope = { start: '2024-12-25', end: '2024-12-31' }
    rerender(
      <DashboardPeriodControls
        scope={activeScope}
        coverage={coverage}
        loading={false}
        resetToken={1}
        onChange={onChange}
      />,
    )
    fireEvent.change(startInput, { target: { value: 'invalid-date' } })
    await user.click(submit)
    expect(screen.getByRole('alert')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Latest 7 data days' }))
    expect(startInput).toHaveValue('2024-12-25')
    expect(endInput).toHaveValue('2024-12-31')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('keeps only one preset aria-pressed when 7d and All match identical coverage and prefers last clicked', async () => {
    const sevenDayCoverage = { start: '2026-06-04', end: '2026-06-10' }
    const user = userEvent.setup()

    function Harness({ initialScope = {} }: { initialScope?: DashboardScope }) {
      const [scope, setScope] = useState<DashboardScope>(initialScope)
      return (
        <DashboardPeriodControls
          scope={scope}
          coverage={sevenDayCoverage}
          loading={false}
          onChange={setScope}
        />
      )
    }

    const { unmount } = render(<Harness />)
    const btn7 = screen.getByRole('button', { name: 'Latest 7 data days' })
    const btn30 = screen.getByRole('button', { name: 'Latest 30 data days' })
    const btnAll = screen.getByRole('button', { name: 'All available data' })

    await user.click(btnAll)
    expect(btnAll).toHaveAttribute('aria-pressed', 'true')
    expect(btn7).toHaveAttribute('aria-pressed', 'false')
    expect(btn30).toHaveAttribute('aria-pressed', 'false')

    await user.click(btn7)
    expect(btn7).toHaveAttribute('aria-pressed', 'true')
    expect(btnAll).toHaveAttribute('aria-pressed', 'false')
    expect(btn30).toHaveAttribute('aria-pressed', 'false')

    unmount()

    // Deep-linked identical range must also mark only a single preset pressed
    render(<Harness initialScope={{ start: '2026-06-04', end: '2026-06-10' }} />)
    const pressedButtons = [
      screen.getByRole('button', { name: 'Latest 7 data days' }),
      screen.getByRole('button', { name: 'Latest 30 data days' }),
      screen.getByRole('button', { name: 'All available data' }),
    ].filter((button) => button.getAttribute('aria-pressed') === 'true')
    expect(pressedButtons).toHaveLength(1)
  })

  it('lets keyboard users correct a custom period without losing workout filters', async () => {
    const user = userEvent.setup()
    const onScopeApplied = vi.fn()
    const filters = { activityType: 'Running', source: 'Apple Watch' }
    render(
      <DashboardPeriodControls
        scope={filters}
        coverage={coverage}
        loading={false}
        onChange={onScopeApplied}
      />,
    )

    const customToggle = screen.getByRole('button', { name: 'Custom' })
    const startInput = screen.getByLabelText('Period start')
    const endInput = screen.getByLabelText('Period end')
    const applyButton = screen.getByRole('button', { name: 'Apply custom period' })

    customToggle.focus()
    await user.keyboard('{Enter}')
    expect(customToggle).toHaveAttribute('aria-expanded', 'true')

    await user.tab()
    expect(startInput).toHaveFocus()
    await user.keyboard('2024-06-15')

    await user.tab()
    expect(endInput).toHaveFocus()
    await user.keyboard('2024-06-01{Enter}')

    expect(endInput).toHaveAccessibleDescription(/start date must be on or before the end date/i)
    expect(onScopeApplied).not.toHaveBeenCalled()

    await user.tab({ shift: true })
    expect(startInput).toHaveFocus()
    await user.clear(startInput)
    await user.keyboard('2024-05-30')
    await user.tab()

    await user.tab()
    expect(applyButton).toHaveFocus()
    await user.keyboard('{Enter}')

    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(onScopeApplied).toHaveBeenCalledTimes(1)
    expect(onScopeApplied).toHaveBeenCalledWith({
      ...filters,
      start: '2024-05-30',
      end: '2024-06-01',
    })
  })

  it('reports pending draft or validation state and keeps idle Apply live and non-disabled', async () => {
    const user = userEvent.setup()
    const onDraftStateChange = vi.fn()

    function Harness() {
      const [scope, setScope] = useState<DashboardScope>({})
      return (
        <DashboardPeriodControls
          scope={scope}
          coverage={coverage}
          loading={false}
          onDraftStateChange={onDraftStateChange}
          onChange={setScope}
        />
      )
    }

    render(<Harness />)

    const defaultButton = screen.getByRole('button', { name: 'Default panel periods' })
    const startInput = screen.getByLabelText('Period start')
    const endInput = screen.getByLabelText('Period end')
    const applyButton = screen.getByRole('button', { name: 'Apply custom period' })

    expect(defaultButton).toHaveAttribute('aria-pressed', 'true')
    expect(applyButton).toBeEnabled()
    expect(applyButton).toHaveAttribute('data-prominent', 'false')
    expect(applyButton).toHaveTextContent('Apply')
    expect(onDraftStateChange).toHaveBeenLastCalledWith(false)

    // Submitting empty dates still validates and marks pending reset work.
    await user.click(applyButton)
    expect(screen.getByRole('alert')).toHaveTextContent(/valid calendar dates/i)
    expect(onDraftStateChange).toHaveBeenLastCalledWith(true)

    // Returning to Default clears the error and pending draft state.
    await user.click(defaultButton)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(onDraftStateChange).toHaveBeenLastCalledWith(false)

    // Typing dates promotes Apply and marks pending draft until applied.
    fireEvent.change(startInput, { target: { value: '2024-06-01' } })
    fireEvent.change(endInput, { target: { value: '2024-06-07' } })
    expect(applyButton).toHaveAttribute('data-prominent', 'true')
    expect(onDraftStateChange).toHaveBeenLastCalledWith(true)

    await user.click(applyButton)
    expect(applyButton).toHaveAttribute('data-prominent', 'false')
    expect(onDraftStateChange).toHaveBeenLastCalledWith(false)
  })
})
