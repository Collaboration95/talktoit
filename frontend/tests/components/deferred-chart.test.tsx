import { useState } from 'react'
import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { DeferredChart } from '@/components/deferred-chart'

// A delayed/rejected import must leave surrounding answers usable; retry needs a fresh lazy type.
it('isolates a rejected chart import, preserves answer text and retries the loader', async () => {
  let reject!: (reason: Error) => void
  const load = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise((_resolve, fail) => {
          reject = fail
        }),
    )
    .mockResolvedValue({ default: ({ title }: { title: string }) => <div>{title} chart</div> })
  const user = userEvent.setup()
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    render(
      <>
        <p>Show my measured sleep</p>
        <DeferredChart load={load} chartProps={{ title: 'Sleep' }} fallback={<p>150 min</p>} />
        <p>Another answer is available</p>
      </>,
    )
    expect(screen.getByRole('status')).toHaveTextContent('Loading chart')
    expect(screen.getByText('Show my measured sleep')).toBeInTheDocument()
    await act(async () =>
      reject(new Error('Failed to fetch dynamically imported module: private-url')),
    )
    expect(await screen.findByRole('alert')).toHaveTextContent('Chart could not be loaded.')
    expect(screen.queryByText(/private-url/)).not.toBeInTheDocument()
    expect(screen.getByText('150 min')).toBeInTheDocument()
    expect(screen.getByText('Show my measured sleep')).toBeInTheDocument()
    expect(screen.getByText('Another answer is available')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Retry chart' }))
    expect(await screen.findByText('Sleep chart')).toBeInTheDocument()
    expect(load).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  } finally {
    errors.mockRestore()
  }
})

it('keeps recovery usable when a retry still fails or a renderer throws', async () => {
  const load = vi.fn().mockResolvedValue({
    default: () => {
      throw new Error('render failure')
    },
  })
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    const user = userEvent.setup()
    render(<DeferredChart load={load} chartProps={{}} fallback={<p>Download GeoJSON</p>} />)
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Retry chart' }))
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(screen.getByText('Download GeoJSON')).toBeInTheDocument()
    expect(load).toHaveBeenCalledTimes(2)
  } finally {
    errors.mockRestore()
  }
})

it('reuses a resolved chart across instances and cached navigation without suspending again', async () => {
  const load = vi
    .fn()
    .mockResolvedValue({ default: ({ title }: { title: string }) => <p>{title}</p> })
  const first = render(
    <DeferredChart load={load} chartProps={{ title: 'First chart' }} fallback={null} />,
  )
  expect(await screen.findByText('First chart')).toBeInTheDocument()
  first.unmount()
  render(<DeferredChart load={load} chartProps={{ title: 'Cached chart' }} fallback={null} />)
  expect(screen.queryByRole('status')).not.toBeInTheDocument()
  expect(screen.getByText('Cached chart')).toBeInTheDocument()
  expect(load).toHaveBeenCalledTimes(1)
})

it('keeps the current chart and props when an older import resolves after a loader change', async () => {
  let resolveOld!: (value: { default: ({ title }: { title: string }) => React.ReactNode }) => void
  const oldLoad = vi.fn(
    () =>
      new Promise<{ default: ({ title }: { title: string }) => React.ReactNode }>((resolve) => {
        resolveOld = resolve
      }),
  )
  const newLoad = vi
    .fn()
    .mockResolvedValue({ default: ({ title }: { title: string }) => <p>{title}</p> })
  const view = render(
    <DeferredChart load={oldLoad} chartProps={{ title: 'Old chart' }} fallback={null} />,
  )
  view.rerender(
    <DeferredChart load={newLoad} chartProps={{ title: 'Current chart' }} fallback={null} />,
  )
  expect(await screen.findByText('Current chart')).toBeInTheDocument()
  await act(async () => resolveOld({ default: () => <p>Stale imported chart</p> }))
  expect(screen.getByText('Current chart')).toBeInTheDocument()
  expect(screen.queryByText('Stale imported chart')).not.toBeInTheDocument()
  view.unmount()
})

it('shares a pending import and uses current props after another chart unmounts', async () => {
  let resolve!: (value: { default: ({ title }: { title: string }) => React.ReactNode }) => void
  const load = vi.fn(
    () =>
      new Promise<{ default: ({ title }: { title: string }) => React.ReactNode }>((done) => {
        resolve = done
      }),
  )
  const first = render(
    <DeferredChart load={load} chartProps={{ title: 'Unmounted chart' }} fallback={null} />,
  )
  const second = render(
    <DeferredChart load={load} chartProps={{ title: 'Initial title' }} fallback={null} />,
  )
  expect(load).toHaveBeenCalledTimes(1)
  first.unmount()
  second.rerender(
    <DeferredChart load={load} chartProps={{ title: 'Latest title' }} fallback={null} />,
  )
  await act(async () => resolve({ default: ({ title }) => <p>{title}</p> }))
  expect(screen.getByText('Latest title')).toBeInTheDocument()
  expect(screen.queryByText('Unmounted chart')).not.toBeInTheDocument()
  expect(screen.queryByText('Initial title')).not.toBeInTheDocument()
})

it('contains a synchronous loader failure and offers a new import attempt', async () => {
  const load = vi
    .fn()
    .mockImplementationOnce(() => {
      throw new Error('loader unavailable')
    })
    .mockResolvedValue({ default: () => <p>Recovered chart</p> })
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    const user = userEvent.setup()
    render(<DeferredChart load={load} chartProps={{}} fallback={<p>Formatted values</p>} />)
    expect(await screen.findByRole('alert')).toHaveTextContent('Chart could not be loaded.')
    expect(screen.getByText('Formatted values')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Retry chart' }))
    expect(await screen.findByText('Recovered chart')).toBeInTheDocument()
  } finally {
    errors.mockRestore()
  }
})

it('shares a pending import and synchronizes retries across mounted sibling charts', async () => {
  let rejectFirst!: (reason: Error) => void
  let resolveRetry!: (value: { default: ({ title }: { title: string }) => React.ReactNode }) => void
  const load = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise<{ default: ({ title }: { title: string }) => React.ReactNode }>(
          (_resolve, reject) => {
            rejectFirst = reject
          },
        ),
    )
    .mockImplementationOnce(
      () =>
        new Promise<{ default: ({ title }: { title: string }) => React.ReactNode }>((resolve) => {
          resolveRetry = resolve
        }),
    )
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    const user = userEvent.setup()
    const first = render(
      <DeferredChart load={load} chartProps={{ title: 'First' }} fallback={<p>Fallback A</p>} />,
    )
    const second = render(
      <DeferredChart load={load} chartProps={{ title: 'Second' }} fallback={<p>Fallback B</p>} />,
    )
    expect(load).toHaveBeenCalledTimes(1)
    expect(within(first.container).getByRole('status')).toHaveTextContent('Loading chart')
    expect(within(second.container).getByRole('status')).toHaveTextContent('Loading chart')

    await act(async () => rejectFirst(new Error('chunk unavailable')))
    expect(await within(first.container).findByRole('alert')).toBeInTheDocument()
    expect(await within(second.container).findByRole('alert')).toBeInTheDocument()

    await user.click(within(first.container).getByRole('button', { name: 'Retry chart' }))
    expect(load).toHaveBeenCalledTimes(2)
    expect(within(first.container).getByRole('status')).toHaveTextContent('Loading chart')
    expect(within(second.container).getByRole('alert')).toBeInTheDocument()

    await user.click(within(second.container).getByRole('button', { name: 'Retry chart' }))
    expect(load).toHaveBeenCalledTimes(2)
    expect(within(second.container).getByRole('status')).toHaveTextContent('Loading chart')

    await act(async () => resolveRetry({ default: ({ title }) => <p>{title} chart</p> }))
    expect(await within(first.container).findByText('First chart')).toBeInTheDocument()
    expect(await within(second.container).findByText('Second chart')).toBeInTheDocument()
  } finally {
    errors.mockRestore()
  }
})

it('preserves a ready chart focus and selected state when a failed sibling retries', async () => {
  function InteractiveChart({ range }: { range: string }) {
    const [selectedDay, setSelectedDay] = useState('Mon')
    return (
      <div>
        <p>{`${range}: ${selectedDay}`}</p>
        <button type="button" onClick={() => setSelectedDay('Tue')}>
          Select Tue
        </button>
      </div>
    )
  }

  const load = vi
    .fn()
    .mockRejectedValueOnce(new Error('offline chunk'))
    .mockResolvedValue({ default: InteractiveChart })
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    const user = userEvent.setup()
    const first = render(
      <DeferredChart load={load} chartProps={{ range: 'History A' }} fallback={<p>Table A</p>} />,
    )
    const second = render(
      <DeferredChart load={load} chartProps={{ range: 'History B' }} fallback={<p>Table B</p>} />,
    )
    expect(await within(first.container).findByRole('alert')).toBeInTheDocument()
    expect(await within(second.container).findByRole('alert')).toBeInTheDocument()
    expect(load).toHaveBeenCalledTimes(1)

    await user.click(within(first.container).getByRole('button', { name: 'Retry chart' }))
    expect(await within(first.container).findByText('History A: Mon')).toBeInTheDocument()
    expect(load).toHaveBeenCalledTimes(2)
    expect(within(second.container).getByRole('alert')).toBeInTheDocument()

    const ready = render(
      <DeferredChart load={load} chartProps={{ range: '7d' }} fallback={<p>Dashboard</p>} />,
    )
    expect(within(ready.container).getByText('7d: Mon')).toBeInTheDocument()
    expect(load).toHaveBeenCalledTimes(2)

    const selectTue = within(ready.container).getByRole('button', { name: 'Select Tue' })
    await user.click(selectTue)
    expect(within(ready.container).getByText('7d: Tue')).toBeInTheDocument()

    await user.click(within(second.container).getByRole('button', { name: 'Retry chart' }))
    expect(await within(second.container).findByText('History B: Mon')).toBeInTheDocument()
    expect(load).toHaveBeenCalledTimes(2)

    selectTue.focus()
    expect(selectTue).toHaveFocus()
    ready.rerender(
      <DeferredChart load={load} chartProps={{ range: '30d' }} fallback={<p>Dashboard</p>} />,
    )
    expect(within(ready.container).getByText('30d: Tue')).toBeInTheDocument()
    expect(selectTue).toHaveFocus()
    expect(within(ready.container).getByRole('button', { name: 'Select Tue' })).toBe(selectTue)
  } finally {
    errors.mockRestore()
  }
})

it('isolates a failed render-error retry without disturbing a mounted ready chart', async () => {
  function MaybeBrokenChart({ range, broken = false }: { range: string; broken?: boolean }) {
    const [selectedDay, setSelectedDay] = useState('Mon')
    if (broken) throw new Error('render failure')
    return (
      <div>
        <p>{`${range}: ${selectedDay}`}</p>
        <button type="button" onClick={() => setSelectedDay('Wed')}>
          Select Wed
        </button>
      </div>
    )
  }

  const load = vi
    .fn()
    .mockResolvedValueOnce({ default: MaybeBrokenChart })
    .mockRejectedValueOnce(new Error('retry chunk unavailable'))
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    const user = userEvent.setup()
    const ready = render(
      <DeferredChart load={load} chartProps={{ range: '7d' }} fallback={<p>Dashboard</p>} />,
    )
    const broken = render(
      <DeferredChart
        load={load}
        chartProps={{ range: 'Detail', broken: true }}
        fallback={<p>Detail table</p>}
      />,
    )
    expect(await within(ready.container).findByText('7d: Mon')).toBeInTheDocument()
    expect(await within(broken.container).findByRole('alert')).toBeInTheDocument()
    expect(load).toHaveBeenCalledTimes(1)

    const selectWed = within(ready.container).getByRole('button', { name: 'Select Wed' })
    await user.click(selectWed)
    expect(within(ready.container).getByText('7d: Wed')).toBeInTheDocument()

    await user.click(within(broken.container).getByRole('button', { name: 'Retry chart' }))
    expect(await within(broken.container).findByRole('alert')).toBeInTheDocument()
    expect(within(broken.container).getByText('Detail table')).toBeInTheDocument()
    expect(load).toHaveBeenCalledTimes(2)

    selectWed.focus()
    expect(selectWed).toHaveFocus()
    ready.rerender(
      <DeferredChart load={load} chartProps={{ range: '30d' }} fallback={<p>Dashboard</p>} />,
    )
    expect(within(ready.container).getByText('30d: Wed')).toBeInTheDocument()
    expect(selectWed).toHaveFocus()

    const third = render(
      <DeferredChart load={load} chartProps={{ range: '90d' }} fallback={<p>Archive</p>} />,
    )
    expect(within(third.container).queryByRole('status')).not.toBeInTheDocument()
    expect(within(third.container).getByText('90d: Mon')).toBeInTheDocument()
    expect(load).toHaveBeenCalledTimes(2)
  } finally {
    errors.mockRestore()
  }
})
