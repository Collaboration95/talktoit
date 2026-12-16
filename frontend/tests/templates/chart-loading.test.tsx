import { render, screen } from '@testing-library/react'
import { TemplateDispatch } from '@/components/template-dispatch'
import type { TrendPoint } from '@/types/templates'

const gate = vi.hoisted(() => ({
  loads: 0,
}))
vi.mock('@/charts/trend-line', () => {
  gate.loads += 1
  return { TrendLine: ({ title }: { title: string }) => <div>{title} canvas</div> }
})

it('defers chart code past empty and single-day answers, preserving text and fallback', async () => {
  const view = render(
    <TemplateDispatch
      envelope={{
        template_id: 'comparison',
        narrative: '',
        data: {
          title: 'Steps comparison',
          this_period_label: 'June',
          last_period_label: 'May',
          metrics: [
            {
              label: 'Steps',
              unit: 'count',
              this_value: null,
              last_value: 4000,
              delta: null,
              direction: 'flat',
              direction_tone: 'neutral',
              this_observed_days: 0,
              this_requested_days: 7,
              last_observed_days: 3,
              last_requested_days: 7,
            },
          ],
        },
      }}
    />,
  )
  expect(gate.loads).toBe(0)
  expect(screen.getByText('0/7 days')).toBeInTheDocument()
  expect(screen.getByText('3/7 days')).toBeInTheDocument()
  const sleep = (series: TrendPoint[]) => ({
    template_id: 'trend_chart' as const,
    narrative: 'Includes awake and in-bed records.',
    data: {
      title: 'Sleep interval coverage',
      metric_label: 'Sleep',
      metric_unit: 'hours',
      granularity: 'day' as const,
      series,
    },
  })
  view.rerender(<TemplateDispatch envelope={sleep([])} />)
  expect(screen.getByText(/Try a wider date range/)).toBeInTheDocument()
  expect(gate.loads).toBe(0)
  view.rerender(
    <>
      <p>Show my sleep on 31 December 2024</p>
      <TemplateDispatch envelope={sleep([{ bucket: '2024-12-31', value: 2.5 }])} />
    </>,
  )
  expect(screen.getByText('Show my sleep on 31 December 2024')).toBeVisible()
  expect(screen.getByText(/Includes awake and in-bed/)).toBeVisible()
  expect(screen.getByText('31 Dec 2024')).toBeVisible()
  expect(screen.getByText('2 h 30 min')).toBeVisible()
  expect(screen.queryByRole('status')).not.toBeInTheDocument()
  expect(screen.queryByText('Sleep records · daily canvas')).not.toBeInTheDocument()
  expect(gate.loads).toBe(0)
  view.rerender(
    <TemplateDispatch
      envelope={{
        template_id: 'trend_chart',
        narrative: 'Steps were recorded in 1 week.',
        data: {
          title: 'Steps Trend',
          metric_label: 'Steps',
          metric_unit: 'count',
          granularity: 'week',
          start_date: '2026-06-05',
          end_date: '2026-06-07',
          series: [{ bucket: '2026-W23', value: 25100 }],
        },
      }}
    />,
  )
  expect(screen.getByText('5–7 Jun 2026')).toBeVisible()
  expect(screen.getByText('25,100 steps')).toBeVisible()
  expect(gate.loads).toBe(0)
  view.rerender(
    <>
      <p>Show my sleep last week</p>
      <TemplateDispatch
        envelope={sleep([
          { bucket: '2024-12-30', value: null },
          { bucket: '2024-12-31', value: 2.5 },
        ])}
      />
    </>,
  )
  expect(screen.getByText('Show my sleep last week')).toBeInTheDocument()
  expect(screen.getByText(/Includes awake and in-bed/)).toBeInTheDocument()
  expect(screen.getByRole('status')).toHaveTextContent('Loading chart')
  expect(await screen.findByText('Sleep records · daily canvas')).toBeInTheDocument()
  view.rerender(
    <TemplateDispatch
      envelope={{ template_id: 'future_type', narrative: 'Unrecognized result', data: {} }}
    />,
  )
  expect(screen.getByText('This answer could not be displayed.')).toBeVisible()
  expect(screen.getByText(/Try asking your question again/)).toBeVisible()
  expect(screen.queryByText(/future_type|Unrecognized result/i)).toBeNull()
  expect(gate.loads).toBe(1)
})
