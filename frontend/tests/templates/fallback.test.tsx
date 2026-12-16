import { render, screen } from '@testing-library/react'
import { Fallback } from '@/templates/fallback'
import type { FallbackData } from '@/types/templates'

describe('Fallback', () => {
  it('renders a helpful empty state without exposing the raw question', () => {
    const data: FallbackData = { question: 'test question', table: null, text: null }
    render(<Fallback data={data} />)
    expect(screen.getByText(/No answer is available yet/i)).toBeInTheDocument()
    expect(screen.queryByText(/Question:/i)).not.toBeInTheDocument()
  })

  it('renders text when provided', () => {
    const data: FallbackData = { question: 'q', table: null, text: 'Some answer' }
    render(<Fallback data={data} />)
    expect(screen.getByText('Some answer')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Here is what I found' })).toBeInTheDocument()
  })

  it('renders table when provided', () => {
    const data: FallbackData = {
      question: 'q',
      table: [{ key: 'Tip', value: 'Morning runs are best' }],
      text: null,
    }
    render(<Fallback data={data} />)
    expect(screen.getByText('Tip')).toBeInTheDocument()
    expect(screen.getByText('Morning runs are best')).toBeInTheDocument()
  })

  it('renders empty state when both text and table are null', () => {
    const data: FallbackData = { question: 'q', table: null, text: null }
    render(<Fallback data={data} />)
    expect(screen.getByText(/Try rephrasing/i)).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Answer unavailable' })).toBeInTheDocument()
  })
})

it('shows one relevant instruction without generic filler when given recovery guidance', () => {
  const advice = 'Give the start and end dates of both periods.'
  const data: FallbackData = {
    question: 'private',
    reason: 'clarification_needed',
    text: advice,
    message: '  ' + advice,
    table: null,
  }
  render(<Fallback data={data} narrative={advice} />)
  expect(screen.getByRole('heading', { name: 'A little more detail needed' })).toBeVisible()
  expect(screen.getAllByText(advice)).toHaveLength(1)
  expect(
    screen.queryByText(/Try a specific workout|Try rephrasing|private/),
  ).not.toBeInTheDocument()
})

it('keeps distinct guidance, and shows the empty state only for genuinely empty answers', () => {
  const data: FallbackData = {
    question: 'q',
    text: '   ',
    table: [],
    message: 'Try a longer period.',
  }
  const { rerender } = render(<Fallback data={data} narrative="No dates matched." />)
  expect(screen.getByText('No dates matched.')).toBeVisible()
  expect(screen.getByText('Try a longer period.')).toBeVisible()
  expect(screen.queryByText(/Try rephrasing/)).not.toBeInTheDocument()
  rerender(<Fallback data={{ ...data, message: '  ' }} narrative="   " />)
  expect(screen.getByText(/Try rephrasing/)).toBeVisible()
})

it('renders prose fallback unboxed and table fallback boxed without dead containment', () => {
  const { container, rerender } = render(
    <Fallback
      data={{
        question: 'q',
        reason: 'no_matching_data',
        text: 'No matching records.',
        table: null,
      }}
    />,
  )
  expect(container.firstElementChild).not.toHaveClass('tti-answer-card')
  expect(container.firstElementChild).not.toHaveClass('[container-type:inline-size]')

  rerender(
    <Fallback
      data={{
        question: 'q',
        text: 'Recorded values.',
        table: [{ key: 'Date', value: '5 Jun 2026' }],
      }}
    />,
  )
  expect(container.firstElementChild).toHaveClass('tti-answer-card')
  expect(container.firstElementChild).not.toHaveClass('[container-type:inline-size]')
})
