import { StrictMode } from 'react'
import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { DeferredView } from '@/components/deferred-content'

it('keeps navigation usable after an import failure, retries and renders the current props', async () => {
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
  const load = vi
    .fn()
    .mockRejectedValueOnce(new Error('unavailable synthetic chunk'))
    .mockResolvedValue({ default: ({ caption }: { caption: string }) => <div>{caption}</div> })
  try {
    render(
      <>
        <nav>Workspace</nav>
        <DeferredView
          load={load}
          componentProps={{ caption: 'Selected workout' }}
          pending="Loading"
        />
      </>,
    )
    expect(screen.getByText('Loading')).toBeVisible()
    expect(await screen.findByRole('alert')).toHaveTextContent('This view could not be loaded.')
    expect(screen.getByRole('navigation')).toBeVisible()
    expect(screen.queryByText('unavailable synthetic chunk')).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Retry view' }))
    expect(await screen.findByText('Selected workout')).toBeVisible()
    expect(load).toHaveBeenCalledTimes(2)
  } finally {
    errors.mockRestore()
  }
})

it('ignores late import completion after the user switches to another view', async () => {
  let finish!: (value: { default: () => React.ReactNode }) => void
  const previous = () =>
    new Promise<{ default: () => React.ReactNode }>((done) => {
      finish = done
    })
  const current = async () => ({ default: () => <div>Current view</div> })
  const { rerender } = render(
    <DeferredView load={previous} componentProps={{}} pending="Pending" />,
  )
  rerender(<DeferredView load={current} componentProps={{}} pending="Next" />)
  expect(await screen.findByText('Current view')).toBeVisible()
  await act(async () => finish({ default: () => <div>Previous view</div> }))
  expect(screen.queryByText('Previous view')).not.toBeInTheDocument()
  expect(screen.getByText('Current view')).toBeVisible()
})

it('recovers a failed view on A/B/A navigation without auto-retrying on rerenders', async () => {
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
  const loadA = vi
    .fn()
    .mockRejectedValueOnce(new Error('first tab A failure'))
    .mockRejectedValueOnce(new Error('retry tab A failure'))
    .mockResolvedValue({ default: ({ label }: { label: string }) => <div>{label}</div> })
  const loadB = vi
    .fn()
    .mockResolvedValue({ default: ({ label }: { label: string }) => <div>{label}</div> })
  try {
    const user = userEvent.setup()
    const view = render(
      <StrictMode>
        <DeferredView load={loadA} componentProps={{ label: 'First A' }} pending="Loading A" />
      </StrictMode>,
    )
    expect(await screen.findByRole('alert')).toHaveTextContent('This view could not be loaded.')
    expect(loadA).toHaveBeenCalledTimes(1)

    view.rerender(
      <StrictMode>
        <DeferredView load={loadA} componentProps={{ label: 'Next A' }} pending="Loading A" />
      </StrictMode>,
    )
    expect(screen.getByRole('alert')).toHaveTextContent('This view could not be loaded.')
    expect(loadA).toHaveBeenCalledTimes(1)

    await user.click(screen.getByRole('button', { name: 'Retry view' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('This view could not be loaded.')
    expect(loadA).toHaveBeenCalledTimes(2)

    view.rerender(
      <StrictMode>
        <DeferredView load={loadA} componentProps={{ label: 'Still A' }} pending="Loading A" />
      </StrictMode>,
    )
    expect(screen.getByRole('alert')).toHaveTextContent('This view could not be loaded.')
    expect(loadA).toHaveBeenCalledTimes(2)

    view.rerender(
      <StrictMode>
        <DeferredView load={loadB} componentProps={{ label: 'Tab B' }} pending="Loading B" />
      </StrictMode>,
    )
    expect(await screen.findByText('Tab B')).toBeVisible()
    expect(loadB).toHaveBeenCalledTimes(1)

    view.rerender(
      <StrictMode>
        <DeferredView load={loadA} componentProps={{ label: 'Back A' }} pending="Loading A" />
      </StrictMode>,
    )
    expect(await screen.findByText('Back A')).toBeVisible()
    expect(loadA).toHaveBeenCalledTimes(3)
  } finally {
    errors.mockRestore()
  }
})

it('lets a fresh mount recover after failure without changing an active failed view', async () => {
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
  const load = vi
    .fn()
    .mockRejectedValueOnce(new Error('first chunk failure'))
    .mockResolvedValue({ default: ({ label }: { label: string }) => <div>{label}</div> })
  try {
    const user = userEvent.setup()
    const first = render(
      <DeferredView load={load} componentProps={{ label: 'First view' }} pending="Loading" />,
    )
    expect(await within(first.container).findByRole('alert')).toHaveTextContent(
      'This view could not be loaded.',
    )
    expect(load).toHaveBeenCalledTimes(1)

    const second = render(
      <DeferredView load={load} componentProps={{ label: 'Fresh view' }} pending="Loading" />,
    )
    expect(await within(second.container).findByText('Fresh view')).toBeVisible()
    expect(load).toHaveBeenCalledTimes(2)
    expect(within(first.container).getByRole('alert')).toHaveTextContent(
      'This view could not be loaded.',
    )

    await user.click(within(first.container).getByRole('button', { name: 'Retry view' }))
    expect(await within(first.container).findByText('First view')).toBeVisible()
    expect(load).toHaveBeenCalledTimes(2)
  } finally {
    errors.mockRestore()
  }
})

it('ignores a late import rejection after switching views and recovers on return', async () => {
  let rejectPrevious!: (reason: Error) => void
  const previous = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise<{ default: () => React.ReactNode }>((_resolve, reject) => {
          rejectPrevious = reject
        }),
    )
    .mockResolvedValue({ default: () => <div>Recovered view</div> })
  const current = async () => ({ default: () => <div>Current view</div> })
  const { rerender } = render(
    <DeferredView load={previous} componentProps={{}} pending="Pending" />,
  )
  rerender(<DeferredView load={current} componentProps={{}} pending="Next" />)
  expect(await screen.findByText('Current view')).toBeVisible()
  await act(async () => rejectPrevious(new Error('late chunk failure')))
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  expect(screen.getByText('Current view')).toBeVisible()
  rerender(<DeferredView load={previous} componentProps={{}} pending="Pending" />)
  expect(await screen.findByText('Recovered view')).toBeVisible()
  expect(previous).toHaveBeenCalledTimes(2)
})
