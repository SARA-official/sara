// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const signIn = vi.hoisted(() => vi.fn())
const auth = vi.hoisted(() => ({ user: null as { id: string } | null }))
const router = vi.hoisted(() => ({ replace: vi.fn(), refresh: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => router }))
vi.mock('@/lib/supabase/auth-context', () => ({ useAuth: () => ({ signIn, user: auth.user }) }))
vi.mock('@/features/chat/panes/conversation/ChatLeadIn', () => ({ ChatLeadIn: () => null }))

import { WelcomeEntry } from './WelcomeEntry'

const state = {
  step: 'create-owner', locale: 'en', name: 'Mara', canLeave: false,
  turns: [{ id: 'setup-name', role: 'user', content: 'Mara' }, { id: 'greeting', role: 'assistant', content: 'Hello Mara' }],
}
const location = { replace: vi.fn(), reload: vi.fn() }
let answer: () => Response

function show() {
  render(<QueryClientProvider client={new QueryClient()}>
    <WelcomeEntry mode="foss" returnHref="/today" signInHref="/login?returnUrl=%2Fwelcome" browserLocale="en" />
  </QueryClientProvider>)
}

async function createAccount() {
  show()
  fireEvent.change(await screen.findByLabelText(/^E-?mail/iu), { target: { value: 'Mara@example.test' } })
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'Some-Password-1' } })
  fireEvent.click(screen.getByRole('button', { name: 'Create account' }))
}

describe('the first account', () => {
  beforeEach(() => {
    Element.prototype.scrollIntoView = () => undefined
    answer = () => Response.json({ data: { eligible: true, state, handoff: 'sign-in' } })
    vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) =>
      init?.method === 'POST' ? answer() : Response.json({ data: { eligible: true, state } }))
    vi.stubGlobal('location', location)
    auth.user = null
    for (const mock of [signIn, router.replace, location.replace, location.reload]) mock.mockReset()
  })
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  it('is signed in at once and goes on in the conversation', async () => {
    await createAccount()
    await waitFor(() => expect(location.reload).toHaveBeenCalled())
    expect(signIn).toHaveBeenCalledWith('mara@example.test', 'Some-Password-1')
    expect(location.replace).not.toHaveBeenCalled()
  })

  it('leads to the sign-in page with "your account is ready" when the automatic sign-in fails', async () => {
    signIn.mockRejectedValue(new Error('service restarting'))
    await createAccount()
    await waitFor(() => expect(location.replace).toHaveBeenCalledWith('/login?returnUrl=%2Fwelcome&registered=true'))
  })

  it('gets in when an earlier try created the account and its answer was lost', async () => {
    answer = () => Response.json({ error: { code: 'FOSS_SETUP_UNAVAILABLE' } }, { status: 404 })
    await createAccount()
    await waitFor(() => expect(location.reload).toHaveBeenCalled())
    expect(signIn).toHaveBeenCalledOnce()
  })

  it('says that no mail comes, and what to do when setup began with another address', async () => {
    answer = () => Response.json({ error: { code: 'FOSS_SETUP_OWNER_CONFLICT' } }, { status: 409 })
    await createAccount()
    expect((await screen.findByRole('alert')).textContent).toMatch(/has to be that same one. Reload the page/u)
    expect(screen.getByLabelText(/^E-?mail/iu).getAttribute('aria-describedby')).toBe(screen.getByText(/No confirmation email is sent/u).id)
  })

  it('goes on when signing in mounted the page anew after setup closed, and asks a stranger to sign in', async () => {
    vi.stubGlobal('fetch', async () => Response.json({ error: { code: 'FOSS_SETUP_UNAVAILABLE' } }, { status: 404 }))
    auth.user = { id: 'owner' }
    show()
    await waitFor(() => expect(location.reload).toHaveBeenCalledOnce())
    expect(router.replace).not.toHaveBeenCalled()
    cleanup()
    auth.user = null
    show()
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/login?returnUrl=%2Fwelcome'))
  })
})
