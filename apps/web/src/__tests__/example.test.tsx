import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import LoginPage from '../app/login/page'

vi.mock('next-intl/server', () => ({
  getTranslations: async () => (key: string) =>
    ({
      brand: 'SARA',
      tagline: 'Executive Assistance',
      loadingForm: 'Loading login form…',
    })[key] ?? key,
}))

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) => key,
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: vi.fn(),
    replace: vi.fn(),
    prefetch: vi.fn(),
    back: vi.fn(),
    forward: vi.fn(),
    refresh: vi.fn(),
  }),
  useSearchParams: () => new URLSearchParams(),
}))

vi.mock('../lib/supabase/auth-context', () => ({
  useAuth: () => ({
    user: null,
    loading: false,
    signIn: vi.fn(),
    signOut: vi.fn(),
  }),
}))

describe('Web Frontend', () => {
  it('should render the unauthenticated product shell', async () => {
    render(await LoginPage())
    expect(screen.getByText(/^SARA$/i)).toBeInTheDocument()
    expect(screen.getByText(/Executive Assistance/i)).toBeInTheDocument()
  })

  // TODO: Add actual component tests
  // describe('Navigation', () => {
  //   it('should render navigation links', () => {
  //     // Test navigation component
  //   });
  // });
})
