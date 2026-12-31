import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { useQuery } from '@tanstack/react-query'
import { SupportLevelCard } from './SupportLevelCard'

vi.mock('@tanstack/react-query', () => ({ useQuery: vi.fn() }))

function mockQuery(overrides: Partial<ReturnType<typeof useQuery>>) {
  vi.mocked(useQuery).mockReturnValue({
    data: undefined,
    error: null,
    isLoading: false,
    ...overrides,
  } as never)
}

describe('SupportLevelCard', () => {
  it('renders a loading skeleton while the query is in flight', () => {
    mockQuery({ isLoading: true })
    render(<SupportLevelCard />)
    const loading = screen.getByRole('status', { name: 'Support Level' })
    expect(loading.querySelectorAll('span[aria-hidden="true"]').length).toBeGreaterThan(0)
  })

  it('renders an empty state with no items', () => {
    mockQuery({
      data: {
        summary: {
          tasks_needing_support: 0,
          elevated_support_count: 0,
          most_common_friction_reason: null,
        },
        items: [],
      },
    })
    render(<SupportLevelCard />)
    expect(screen.getByText('Nothing has needed extra support recently.')).toBeInTheDocument()
  })

  it('renders resolved items as links with support level and reason', () => {
    mockQuery({
      data: {
        summary: {
          tasks_needing_support: 3,
          elevated_support_count: 1,
          most_common_friction_reason: 'too_big',
        },
        items: [
          {
            object_type: 'task',
            object_id: '9a12',
            title: 'Untangle the migration plan',
            href: '/tasks?task=9a12',
            support_level: 4,
            friction_reason: 'too_big',
            last_friction_check_at: '2026-09-18T08:12:00.000Z',
          },
        ],
      },
    })
    render(<SupportLevelCard />)
    expect(screen.getByText('3')).toBeInTheDocument()
    expect(screen.getByText('1')).toBeInTheDocument()
    const link = screen.getByRole('link', { name: /Untangle the migration plan/ })
    expect(link).toHaveAttribute('href', '/tasks?task=9a12')
    expect(screen.getByText('Level 4')).toBeInTheDocument()
  })

  it('renders an error state when the query fails', () => {
    mockQuery({ error: new Error('boom') })
    render(<SupportLevelCard />)
    expect(screen.getByText('Support level could not be loaded.')).toBeInTheDocument()
  })
})
