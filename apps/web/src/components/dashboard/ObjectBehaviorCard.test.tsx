import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { useQuery } from '@tanstack/react-query'
import { ObjectBehaviorCard } from './ObjectBehaviorCard'

vi.mock('@tanstack/react-query', () => ({ useQuery: vi.fn() }))

interface QueryState {
  data?: unknown
  error?: Error | null
  isLoading?: boolean
}

function mockQueries(recents: QueryState, behavior?: QueryState) {
  vi.mocked(useQuery).mockImplementation((options: unknown) => {
    const key = (options as { queryKey: unknown[] }).queryKey[0]
    const state = key === 'object-behavior' ? (behavior ?? {}) : recents
    return {
      data: undefined,
      error: null,
      isLoading: false,
      ...state,
    } as never
  })
}

describe('ObjectBehaviorCard', () => {
  it('renders a loading skeleton while the recents query is in flight', () => {
    mockQueries({ isLoading: true })
    render(<ObjectBehaviorCard />)
    const loading = screen.getByRole('status', { name: 'Object Behavior' })
    expect(loading.querySelectorAll('span[aria-hidden="true"]').length).toBeGreaterThan(0)
  })

  it('renders an empty state with no recent object', () => {
    mockQueries({ data: [] })
    render(<ObjectBehaviorCard />)
    expect(screen.getByText('No object activity recorded yet.')).toBeInTheDocument()
  })

  it('renders resolved behavior stats for the most recent object', () => {
    mockQueries(
      {
        data: [
          {
            object_type: 'contact',
            object_id: '9a12',
            title: 'Jamie Lee',
            href: '/contacts/9a12',
            last_opened_at: '2026-09-18T08:12:00.000Z',
          },
        ],
      },
      {
        data: {
          view_count: 5,
          update_count: 2,
          total_active_duration_ms: '5400000',
          completed_count: 1,
          postponed_count: 3,
          blocked_count: 0,
          reopened_count: 1,
        },
      }
    )
    render(<ObjectBehaviorCard />)
    const link = screen.getByRole('link', { name: /Jamie Lee/ })
    expect(link).toHaveAttribute('href', '/contacts/9a12')
    expect(screen.getByText('1h 30m')).toBeInTheDocument()
    expect(screen.getByText('3 postponed')).toBeInTheDocument()
  })

  // Both poles, same reason as the daily card: `null` is "not measured", `0` is "measured as
  // nothing". Rendering both as `0m` invents a measurement.
  it('separates an unmeasured active duration from a measured zero', () => {
    const recents = {
      data: [
        {
          object_type: 'contact',
          object_id: '9a12',
          title: 'Jamie Lee',
          href: '/contacts/9a12',
          last_opened_at: '2026-09-18T08:12:00.000Z',
        },
      ],
    }
    const behavior = {
      view_count: 5,
      update_count: 2,
      completed_count: 1,
      postponed_count: 3,
      blocked_count: 0,
      reopened_count: 1,
    }

    mockQueries(recents, { data: { ...behavior, total_active_duration_ms: null } })
    const unmeasured = render(<ObjectBehaviorCard />)
    expect(screen.getByText('n/a')).toBeInTheDocument()
    unmeasured.unmount()

    mockQueries(recents, { data: { ...behavior, total_active_duration_ms: '0' } })
    render(<ObjectBehaviorCard />)
    expect(screen.getByText('0m')).toBeInTheDocument()
  })

  it('renders an error state when the recents query fails', () => {
    mockQueries({ error: new Error('boom') })
    render(<ObjectBehaviorCard />)
    expect(screen.getByText('Object behavior could not be loaded.')).toBeInTheDocument()
  })

  it('renders an error state when the behavior query fails', () => {
    mockQueries(
      {
        data: [
          {
            object_type: 'contact',
            object_id: '9a12',
            title: 'Jamie Lee',
            href: '/contacts/9a12',
            last_opened_at: '2026-09-18T08:12:00.000Z',
          },
        ],
      },
      { error: new Error('boom') }
    )
    render(<ObjectBehaviorCard />)
    expect(screen.getByText('Object behavior could not be loaded.')).toBeInTheDocument()
  })
})
