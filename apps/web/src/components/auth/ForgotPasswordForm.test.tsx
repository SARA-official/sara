// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { afterEach, expect, it, vi } from 'vitest'
import auth from '../../../messages/en/auth.json'

vi.mock('@/lib/supabase/auth-context', () => ({ useAuth: () => ({ resetPassword: vi.fn() }) }))
import { ForgotPasswordForm } from './ForgotPasswordForm'

afterEach(cleanup)

it('names the command on the server only in a self-hosted installation', () => {
  const show = (selfHosted?: boolean) => render(
    <NextIntlClientProvider locale="en" messages={{ auth }}><ForgotPasswordForm selfHosted={selfHosted} /></NextIntlClientProvider>,
  )
  show(true)
  expect(screen.getByText('scripts/foss/start reset-password').tagName).toBe('CODE')
  cleanup()
  show()
  expect(screen.queryByText(/reset-password/u)).toBeNull()
})
