import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { AuthGuard } from './AuthGuard'

const authState = vi.hoisted(() => ({ loading: true, session: null as object | null }))
const replace = vi.hoisted(() => vi.fn())

vi.mock('@/lib/supabase/auth-context', () => ({ useAuth: () => authState }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace }) }))

describe('AuthGuard', () => {
  it('keeps the shell mounted and renders no competing body loader during session resolution', () => {
    render(
      <div data-testid="shell">
        Shell
        <AuthGuard>
          <div>Protected body</div>
        </AuthGuard>
      </div>
    )

    expect(screen.getByTestId('shell')).toBeInTheDocument()
    expect(screen.queryByText('Protected body')).not.toBeInTheDocument()
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    expect(document.querySelector('.animate-spin')).toBeNull()
  })
})
