import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { useQuery } from '@tanstack/react-query'
import { RecentActivityCard } from './RecentActivityCard'

vi.mock('@tanstack/react-query', () => ({ useQuery: vi.fn() }))

function mockQuery(overrides: Partial<ReturnType<typeof useQuery>>) {
  vi.mocked(useQuery).mockReturnValue({
    data: undefined,
    error: null,
    isLoading: false,
    ...overrides,
  } as never)
}

describe('RecentActivityCard', () => {
  it('renders a loading skeleton while the query is in flight', () => {
    mockQuery({ isLoading: true })
    render(<RecentActivityCard />)
    const loading = screen.getByRole('status', { name: 'Recently Worked On' })
    expect(loading.querySelectorAll('span[aria-hidden="true"]').length).toBeGreaterThan(0)
  })

  it('renders an empty state with no items', () => {
    mockQuery({ data: [] })
    render(<RecentActivityCard />)
    expect(screen.getByText('Nothing opened yet.')).toBeInTheDocument()
  })

  it('renders resolved items as links to their href', () => {
    mockQuery({
      data: [
        {
          object_type: 'contact',
          object_id: '9a12',
          title: 'Jamie Lee',
          href: '/contacts/9a12',
          last_opened_at: '2026-09-18T08:12:00.000Z',
        },
      ],
    })
    render(<RecentActivityCard />)
    const link = screen.getByRole('link', { name: /Jamie Lee/ })
    expect(link).toHaveAttribute('href', '/contacts/9a12')
  })

  it('renders modern approvals as links to their canonical destination', () => {
    mockQuery({
      data: [
        {
          object_type: 'approval',
          object_id: 'approval-42',
          title: 'Approve supplier renewal',
          href: '/approvals?approval=approval-42',
          last_opened_at: '2026-09-18T08:12:00.000Z',
        },
      ],
    })
    render(<RecentActivityCard />)
    expect(screen.getByRole('link', { name: /Approve supplier renewal/ })).toHaveAttribute(
      'href',
      '/approvals?approval=approval-42'
    )
  })

  it('renders an error state when the query fails', () => {
    mockQuery({ error: new Error('boom') })
    render(<RecentActivityCard />)
    expect(screen.getByText('Recent activity could not be loaded.')).toBeInTheDocument()
  })
})
