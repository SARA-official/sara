import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { renderToString } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import common from '../../../messages/de/common.json'

let token = ''
let welcome: { access?: { eligible: boolean; status: string | null }; settled: boolean; reminder: string | null }
// The card's look is not under test; the real library would be re-read on every "page load" below.
vi.mock('@/design-system', () => ({
  Button: ({ children, onClick, disabled }: { children: string; onClick: () => void; disabled?: boolean }) => (
    <button onClick={onClick} disabled={disabled}>{children}</button>
  ),
  PanelCard: ({ title, description, children }: { title: string; description: string; children: React.ReactNode }) => (
    <section><h2>{title}</h2><p>{description}</p>{children}</section>
  ),
}))
vi.mock('@/lib/supabase/auth-context', () => ({ useAuth: () => ({ session: { access_token: token } }) }))
vi.mock('@/features/onboarding/use-welcome-reminder', () => ({ useWelcomeReminder: () => welcome }))

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1'
const ANDROID = 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Mobile Safari/537.36'
const DESKTOP = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36'
const jwt = (session: string, renewal = 1) => `h.${btoa(JSON.stringify({ session_id: session, exp: renewal }))}.s`

let touch = true
let standalone = false

/** A fresh page load: the module keeps what a tab keeps. */
async function load() {
  vi.resetModules()
  const { PWAInstallPrompt } = await import('./PWAInstallPrompt')
  const tree = (serverOffer?: 'ios') => (
    <NextIntlClientProvider locale="de" messages={{ common }}>
      <PWAInstallPrompt serverOffer={serverOffer} />
    </NextIntlClientProvider>
  )
  return { tree, open: () => { cleanup(); return render(tree()) } }
}
const card = () => screen.queryByRole('heading', { name: 'SARA als App einrichten' })
const agent = (ua: string) => vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(ua)

beforeEach(() => {
  localStorage.clear()
  document.cookie = 'sara_pwa_offer=; Max-Age=0; Path=/'
  token = jwt('first')
  welcome = { access: { eligible: true, status: 'completed' }, settled: true, reminder: null }
  touch = true
  standalone = false
  agent(IPHONE)
  window.matchMedia = vi.fn((query: string) => ({
    matches: query.includes('pointer') ? touch : query.includes('standalone') && standalone,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia
})
afterEach(() => { cleanup(); vi.restoreAllMocks() })

describe('install offer', () => {
  it('does not appear into an open page, and is there when Today opens next', async () => {
    const answer = welcome
    welcome = { settled: false, reminder: null }
    const page = await load()
    const view = page.open()
    welcome = answer
    view.rerender(page.tree())
    expect(card()).toBeNull()
    expect(document.cookie).toContain('sara_pwa_offer=first.ios')
    page.open()
    expect(card()).not.toBeNull()
    expect(screen.getByText(/„Teilen“.*„Zum Home-Bildschirm“/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Installieren' })).toBeNull()
  })

  it('is drawn by the server from the stored decision', async () => {
    const page = await load()
    expect(renderToString(page.tree('ios'))).toContain('SARA als App einrichten')
    expect(renderToString(page.tree())).toBe('')
  })

  it('"Später" holds through token renewal and ends with a new sign-in', async () => {
    let page = await load()
    page.open()
    fireEvent.click(screen.getByRole('button', { name: 'Später' }))
    expect(card()).toBeNull()
    expect(document.cookie).not.toContain('sara_pwa_offer')
    token = jwt('first', 2)
    page = await load()
    page.open()
    expect(card()).toBeNull()
    token = jwt('second')
    page.open()
    expect(card()).not.toBeNull()
  })

  it.each([
    ['desktop', () => { touch = false; agent(DESKTOP) }],
    ['running as an app', () => { standalone = true }],
    ['onboarding not finished', () => { welcome.access = { eligible: true, status: 'in_progress' } }],
    ['setup reminder first', () => { welcome.reminder = 'setup' }],
    ['iOS in-app browser', () => agent('Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 Mobile/15E148 Instagram 300.0')],
  ])('none: %s', async (_name, arrange) => {
    arrange()
    const page = await load()
    page.open()
    page.open()
    expect(card()).toBeNull()
  })

  it('never again once it ran as an app', async () => {
    standalone = true
    const page = await load()
    page.open()
    standalone = false
    token = jwt('second')
    page.open()
    expect(card()).toBeNull()
  })

  it('Android: nothing without the browser offer, "Installieren" opens its window', async () => {
    agent(ANDROID)
    const page = await load()
    page.open()
    expect(card()).toBeNull()
    const prompt = vi.fn(async () => {})
    const event = Object.assign(new Event('beforeinstallprompt', { cancelable: true }), {
      prompt,
      userChoice: Promise.resolve({ outcome: 'accepted' as const }),
    })
    act(() => { window.dispatchEvent(event) })
    expect(event.defaultPrevented).toBe(true)
    expect(card()).toBeNull()
    page.open()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Installieren' })) })
    expect(prompt).toHaveBeenCalled()
    token = jwt('second')
    page.open()
    expect(card()).toBeNull()
  })

  it('blocked storage: once per page load, no error', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota') })
    const page = await load()
    page.open()
    expect(card()).not.toBeNull()
    page.open()
    expect(card()).toBeNull()
  })
})
