import { render, screen } from '@testing-library/react'
import { LazyTrendLine } from '@/charts/lazy-trend-line'

// Stub only the plot. Any access to the series by the wrapper would reintroduce
// the work of formatting and creating the fallback rows on the happy path.
vi.mock('@/charts/trend-line', () => ({
  TrendLine: () => <p>Trend ready</p>,
}))

it('defers fallback row preparation while the chart loads and when it succeeds', async () => {
  const read = vi.fn(() => '2026-06-05')
  const series = [
    {
      get bucket() {
        return read()
      },
      value: 0,
    },
  ]
  const props = { title: 'Steps', metricUnit: 'count', metricLabel: 'Steps', series }
  const { rerender } = render(<LazyTrendLine {...props} />)
  expect(await screen.findByText('Trend ready')).toBeVisible()
  rerender(<LazyTrendLine {...props} title="New chart title" />)
  expect(read).not.toHaveBeenCalled()
})
