import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { useQuery } from '@tanstack/react-query'
import { DailyActivityMetricsCard } from './DailyActivityMetricsCard'

vi.mock('@tanstack/react-query', () => ({ useQuery: vi.fn() }))

function mockQuery(overrides: Partial<ReturnType<typeof useQuery>>) {
  vi.mocked(useQuery).mockReturnValue({
    data: undefined,
    error: null,
    isLoading: false,
    ...overrides,
  } as never)
}

describe('DailyActivityMetricsCard', () => {
  it('renders a loading skeleton while the query is in flight', () => {
    mockQuery({ isLoading: true })
    render(<DailyActivityMetricsCard />)
    const loading = screen.getByRole('status', { name: 'Daily Activity' })
    expect(loading.querySelectorAll('span[aria-hidden="true"]').length).toBeGreaterThan(0)
  })

  it('renders an empty state with no days', () => {
    mockQuery({ data: [] })
    render(<DailyActivityMetricsCard />)
    expect(screen.getByText('No activity recorded yet.')).toBeInTheDocument()
  })

  it('renders resolved days with formatted active time and task counts', () => {
    mockQuery({
      data: [
        {
          metric_date: '2026-09-18T00:00:00.000Z',
          total_active_ms: '5400000',
          task_completed_count: 3,
          sara_suggestion_accepted_count: 2,
        },
        {
          metric_date: '2026-09-17T00:00:00.000Z',
          total_active_ms: '1800000',
          task_completed_count: 1,
          sara_suggestion_accepted_count: 0,
        },
      ],
    })
    render(<DailyActivityMetricsCard />)
    expect(screen.getByText('1h 30m active')).toBeInTheDocument()
    expect(screen.getByText('30m active')).toBeInTheDocument()
    expect(screen.getAllByText('3 tasks').length).toBeGreaterThan(0)
  })

  // Both poles. An unmeasurable duration and a measured zero must not render the same, or the
  // card states a number it does not have and nobody outside can tell the difference.
  it('separates an unmeasured duration from a measured zero', () => {
    mockQuery({
      data: [
        {
          metric_date: '2026-09-18T00:00:00.000Z',
          total_active_ms: null,
          task_completed_count: 3,
          sara_suggestion_accepted_count: 2,
        },
        {
          metric_date: '2026-09-17T00:00:00.000Z',
          total_active_ms: '0',
          task_completed_count: 1,
          sara_suggestion_accepted_count: 0,
        },
      ],
    })
    render(<DailyActivityMetricsCard />)
    expect(screen.getByText('n/a active')).toBeInTheDocument()
    expect(screen.getByText('0m active')).toBeInTheDocument()
  })

  it('renders an error state when the query fails', () => {
    mockQuery({ error: new Error('boom') })
    render(<DailyActivityMetricsCard />)
    expect(screen.getByText('Daily activity metrics could not be loaded.')).toBeInTheDocument()
  })
})
