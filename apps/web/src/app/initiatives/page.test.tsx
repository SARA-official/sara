import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getAuthHeaders } from '@/lib/auth-utils'
import InitiativesLandingPage from './page'

const router = { replace: vi.fn() }

vi.mock('next/navigation', () => ({ useRouter: () => router }))
vi.mock('@/lib/api-config', () => ({ getApiBaseUrl: () => 'https://api.test' }))
vi.mock('@/lib/auth-utils', () => ({ getAuthHeaders: vi.fn().mockResolvedValue({}) }))

const fetchMock = vi.fn()

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal('fetch', fetchMock)
})

describe('Initiatives landing states', () => {
  it('shows a durable empty state without also showing loading', async () => {
    fetchMock.mockResolvedValueOnce(response([]))

    render(<InitiativesLandingPage />)

    expect(await screen.findByText(/No hats are available yet/)).toBeInTheDocument()
    expect(screen.queryByText(/Loading your default hat initiatives/)).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Manage hats' })).toHaveAttribute('href', '/hats')
  })

  it('selects the default hat and leaves an explicit navigation fallback', async () => {
    fetchMock.mockResolvedValueOnce(
      response([
        { id: 'hat-first', is_default: false },
        { id: 'hat-default', is_default: true },
      ])
    )

    render(<InitiativesLandingPage />)

    const fallback = await screen.findByRole('link', { name: 'Open initiatives' })
    expect(router.replace).toHaveBeenCalledWith('/hats/hat-default/initiatives')
    expect(fallback).toHaveAttribute('href', '/hats/hat-default/initiatives')
    expect(getAuthHeaders).toHaveBeenCalledTimes(1)
  })
})

function response(payload: unknown): Pick<Response, 'ok' | 'json'> {
  return { ok: true, json: async () => payload }
}
