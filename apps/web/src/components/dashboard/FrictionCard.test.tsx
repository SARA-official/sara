import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { useQuery } from '@tanstack/react-query'
import { FrictionCard } from './FrictionCard'

vi.mock('@tanstack/react-query', () => ({ useQuery: vi.fn() }))

function mockQuery(overrides: Partial<ReturnType<typeof useQuery>>) {
  vi.mocked(useQuery).mockReturnValue({
    data: undefined,
    error: null,
    isLoading: false,
    ...overrides,
  } as never)
}

function metric(overrides: Record<string, unknown> = {}) {
  return {
    metric_date: '2026-09-18T00:00:00.000Z',
    task_blocked_count: 0,
    task_postponed_count: 0,
    task_reopened_count: 0,
    sara_suggestion_rejected_count: 0,
    permission_denied_count: 0,
    tool_execution_failed_count: 0,
    ...overrides,
  }
}

describe('FrictionCard', () => {
  it('renders a loading skeleton while the query is in flight', () => {
    mockQuery({ isLoading: true })
    render(<FrictionCard />)
    const loading = screen.getByRole('status', { name: 'Friction' })
    expect(loading.querySelectorAll('span[aria-hidden="true"]').length).toBeGreaterThan(0)
  })

  it('renders an empty state with no days', () => {
    mockQuery({ data: [] })
    render(<FrictionCard />)
    expect(screen.getByText('No friction signals recorded yet.')).toBeInTheDocument()
  })

  it('renders resolved days with summed friction counts', () => {
    mockQuery({
      data: [
        metric({
          metric_date: '2026-09-18T00:00:00.000Z',
          task_blocked_count: 2,
          task_postponed_count: 1,
          task_reopened_count: 1,
          sara_suggestion_rejected_count: 1,
          permission_denied_count: 0,
          tool_execution_failed_count: 0,
        }),
        metric({ metric_date: '2026-09-17T00:00:00.000Z' }),
      ],
    })
    render(<FrictionCard />)
    expect(screen.getAllByText('2').length).toBeGreaterThan(0)
    expect(screen.getByText('5 friction events')).toBeInTheDocument()
    expect(screen.getByText('0 friction events')).toBeInTheDocument()
    expect(screen.getByText('2 blocked')).toBeInTheDocument()
    expect(screen.getByText('0 blocked')).toBeInTheDocument()
  })

  it('renders an error state when the query fails', () => {
    mockQuery({ error: new Error('boom') })
    render(<FrictionCard />)
    expect(screen.getByText('Friction signals could not be loaded.')).toBeInTheDocument()
  })
})
