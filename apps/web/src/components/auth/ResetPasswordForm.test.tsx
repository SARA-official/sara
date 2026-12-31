import '@testing-library/jest-dom/vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { NextIntlClientProvider } from 'next-intl'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import authMessages from '../../../messages/en/auth.json'
import { ResetPasswordForm } from './ResetPasswordForm'

const auth = vi.hoisted(() => ({
  setSession: vi.fn(),
  exchangeCodeForSession: vi.fn(),
  getSession: vi.fn(),
  updateUser: vi.fn(),
  signOut: vi.fn(),
  push: vi.fn(),
  replace: vi.fn(),
}))
// One object, as the real router: the page prepares the form once.
const router = vi.hoisted(() => ({ push: (path: string) => auth.push(path), replace: (path: string) => auth.replace(path) }))

vi.mock('next/navigation', () => ({ useRouter: () => router }))
vi.mock('@/lib/supabase/client', () => ({
  getSupabaseClient: () => ({
    auth: {
      setSession: auth.setSession,
      exchangeCodeForSession: auth.exchangeCodeForSession,
      getSession: auth.getSession,
      updateUser: auth.updateUser,
      signOut: auth.signOut,
    },
  }),
}))

const renderForm = () =>
  render(
    <NextIntlClientProvider locale="en" timeZone="UTC" messages={{ auth: authMessages }}>
      <ResetPasswordForm />
    </NextIntlClientProvider>
  )

describe('ResetPasswordForm', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    window.history.replaceState(null, '', '/reset-password')
    auth.getSession.mockResolvedValue({ data: { session: null }, error: null })
    auth.updateUser.mockResolvedValue({ data: { user: {} }, error: null })
    auth.signOut.mockResolvedValue({ error: null })
  })

  it('imports a fragment recovery session, removes tokens from the URL, and updates the password', async () => {
    window.history.replaceState(
      null,
      '',
      '/reset-password#access_token=access-secret&refresh_token=refresh-secret&type=recovery'
    )
    auth.setSession.mockResolvedValue({
      data: { session: { user: { id: 'user-1' } } },
      error: null,
    })
    const user = userEvent.setup()

    renderForm()

    await waitFor(() =>
      expect(auth.setSession).toHaveBeenCalledWith({
        access_token: 'access-secret',
        refresh_token: 'refresh-secret',
      })
    )
    expect(window.location.hash).toBe('')

    await user.type(screen.getByLabelText('New password'), 'new-password-123')
    await user.type(screen.getByLabelText('Confirm new password'), 'new-password-123')
    await user.click(screen.getByRole('button', { name: 'Update password' }))

    await waitFor(() =>
      expect(auth.updateUser).toHaveBeenCalledWith({ password: 'new-password-123' })
    )
    expect(auth.signOut).toHaveBeenCalledWith({ scope: 'local' })
    expect(await screen.findByText('Password reset')).toBeTruthy()
  })

  const token = (method: string) => `x.${btoa(JSON.stringify({ sub: 'user-1', amr: [{ method, timestamp: 1 }] }))}.x`
  const signedIn = (method: string) => ({ data: { session: { access_token: token(method), user: { id: 'user-1' } } }, error: null })

  it('leads to requesting a link without one, signed in or not', async () => {
    renderForm()
    await waitFor(() => expect(auth.replace).toHaveBeenCalledWith('/forgot-password'))
    auth.replace.mockClear()
    auth.getSession.mockResolvedValue(signedIn('password'))
    renderForm()
    await waitFor(() => expect(auth.replace).toHaveBeenCalledWith('/forgot-password'))
    for (const button of screen.getAllByRole('button', { name: 'Update password' })) expect(button).toBeDisabled()
  })

  it.each(['?code=', '?code', '?code=&code=bogus'])('an empty code (%s) does not open the form for whoever is signed in', async address => {
    window.history.replaceState(null, '', `/reset-password${address}`)
    auth.getSession.mockResolvedValue(signedIn('password'))
    renderForm()
    await waitFor(() => expect(auth.replace).toHaveBeenCalledWith('/forgot-password'))
    expect(screen.getByLabelText('New password')).toBeDisabled()
    expect(auth.exchangeCodeForSession).not.toHaveBeenCalled()
  })

  it('stays open after a reload once a link was accepted', async () => {
    auth.getSession.mockResolvedValue(signedIn('recovery'))
    renderForm()
    await waitFor(() => expect(screen.getByLabelText('New password')).toBeEnabled())
    expect(auth.replace).not.toHaveBeenCalled()
  })

  const other = { data: { session: { user: { id: 'somebody-else' } } }, error: null }
  const refused = async () => {
    expect(await screen.findByText('This password reset link is invalid or expired.')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Update password' })).toBeDisabled()
    expect(window.location.search).toBe('?error=link')
    expect(screen.getByRole('link', { name: 'Request a new link' })).toHaveAttribute('href', '/forgot-password')
    expect(auth.replace).not.toHaveBeenCalled()
  }

  it('uses the code that the library has already redeemed, and does not redeem it twice', async () => {
    window.history.replaceState(null, '', '/reset-password?code=fresh')
    auth.getSession.mockImplementation(async () => {
      window.history.replaceState(null, '', '/reset-password')
      return { data: { session: { user: { id: 'user-1' } } }, error: null }
    })
    renderForm()
    await waitFor(() => expect(auth.getSession).toHaveBeenCalled())
    const user = userEvent.setup()
    await user.type(screen.getByLabelText('New password'), 'new-password-123')
    await user.type(screen.getByLabelText('Confirm new password'), 'new-password-123')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Update password' })).toBeEnabled())
    expect(auth.exchangeCodeForSession).not.toHaveBeenCalled()
  })

  it('refuses a code that nobody accepts, also while somebody else is signed in', async () => {
    window.history.replaceState(null, '', '/reset-password?code=used')
    auth.getSession.mockResolvedValue(other)
    auth.exchangeCodeForSession.mockResolvedValue({ data: { session: null }, error: new Error('used') })
    renderForm()
    await refused()
  })

  it.each(['?error=access_denied&error_code=otp_expired', '#error=access_denied&error_code=otp_expired', '?error=link'])(
    'refuses an expired link (%s), also while somebody else is signed in', async address => {
      window.history.replaceState(null, '', `/reset-password${address}`)
      auth.getSession.mockResolvedValue(other)
      renderForm()
      await refused()
    })
})
