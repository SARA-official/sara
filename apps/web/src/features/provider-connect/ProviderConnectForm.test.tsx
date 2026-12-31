import { cleanup, configure, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ProviderConnectResponse, ProviderConnectionPart } from '@sara/contracts'
import { connectedLine } from './line'
import { ProviderConnectForm, type ProviderConnectFormProps } from './ProviderConnectForm'

const part = (status: ProviderConnectionPart['status'], extra: Partial<ProviderConnectionPart> = {}) => ({ status, ...extra })
const answer = (values: Partial<ProviderConnectResponse> = {}): ProviderConnectResponse => ({
  mail: part('connected'), calendar: part('connected'), contacts: part('connected'), mail_account_id: 'mail-1', apple: false, ...values,
})

function setup(answers: ProviderConnectResponse[], props: Partial<ProviderConnectFormProps> = {}) {
  const connect = vi.fn()
  for (const value of answers) connect.mockResolvedValueOnce(value)
  const onDone = vi.fn()
  render(<ProviderConnectForm provider="other" locale="en" connect={connect} onDone={onDone} {...props} />)
  return { connect, onDone }
}
const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } })
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
function signIn() {
  type('Email address', 'jo@example.de')
  type('Password', 'typed-secret')
  press('Connect')
}

// Radix Checkbox measures itself; jsdom has no layout.
vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
// A loaded host renders slowly.
configure({ asyncUtilTimeout: 5000 })
afterEach(cleanup)

describe('one provider form', () => {
  it('goes on by itself once everything is connected', async () => {
    const { connect, onDone } = setup([answer()])
    expect(screen.queryByLabelText('Mail server')).toBeNull()
    signIn()
    await waitFor(() => expect(onDone).toHaveBeenCalledWith(answer()))
    expect(connect).toHaveBeenCalledWith({ provider: 'other', email: 'jo@example.de', password: 'typed-secret' })
    expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull()
  })

  it('does not stop for missing contacts alone', async () => {
    const { onDone } = setup([answer({ contacts: part('not_found') })])
    signIn()
    await waitFor(() => expect(onDone).toHaveBeenCalledOnce())
  })

  it('stays while a question is open and goes on with Later', async () => {
    const { onDone } = setup([answer({ calendar: part('not_found'), contacts: part('not_found') })])
    signIn()
    await screen.findByLabelText('Address of calendar or contacts')
    expect(onDone).not.toHaveBeenCalled()
    press('Later')
    expect(onDone).toHaveBeenCalledWith(expect.objectContaining({ mail: { status: 'connected' } }))
  })

  it('names only what is really connected', () => {
    expect(connectedLine('de', 'other', { mail: true, calendar: true, contacts: true }))
      .toBe('Anderer Anbieter · E-Mail, Kalender und Kontakte · Verbunden')
    expect(connectedLine('de', 'icloud', { mail: true, calendar: true, contacts: false })).toBe('iCloud · E-Mail und Kalender · Verbunden')
    expect(connectedLine('en', 'other', { mail: false, calendar: false, contacts: false })).toBeNull()
  })

  it('asks before the password goes to another provider, without asking for it again', async () => {
    const { connect } = setup([
      answer({ calendar: part('needs_confirmation', { host: 'dav.stranger.com', url: 'https://dav.stranger.com/cal/' }) }),
      answer(),
    ])
    signIn()
    await screen.findByText(/Found at dav\.stranger\.com/)
    expect(screen.queryByLabelText('Password')).toBeNull()
    press('Yes, connect')
    await waitFor(() => expect(connect).toHaveBeenCalledTimes(2))
    expect(connect).toHaveBeenLastCalledWith(
      { provider: 'other', mail_account_id: 'mail-1', calendar_url: 'https://dav.stranger.com/cal/' })
  })

  it('counts one yes only for the host that was named', async () => {
    const one = part('needs_confirmation', { host: 'cal.one.example', url: 'https://cal.one.example/' })
    const two = part('needs_confirmation', { host: 'cards.two.example', url: 'https://cards.two.example/' })
    const { connect } = setup([answer({ calendar: one, contacts: two }), answer({ contacts: two }), answer()])
    signIn()
    await screen.findByText(/Found at cal\.one\.example/)
    press('Yes, connect')
    await screen.findByText(/Found at cards\.two\.example/)
    expect(connect).toHaveBeenLastCalledWith({ provider: 'other', mail_account_id: 'mail-1', calendar_url: 'https://cal.one.example/' })
    press('Yes, connect')
    await waitFor(() => expect(connect).toHaveBeenLastCalledWith({ provider: 'other', mail_account_id: 'mail-1',
      calendar_url: 'https://cal.one.example/', contacts_url: 'https://cards.two.example/' }))
  })

  it('asks for the password with the reason where the stored one may not go', async () => {
    const { connect } = setup([answer({ calendar: part('needs_confirmation',
      { host: 'dav.elsewhere.example', url: 'https://dav.elsewhere.example/', code: 'PASSWORD_NEEDED' }) }), answer()])
    signIn()
    await screen.findByText(/saved password does not go there by itself/)
    type('Password', 'typed-again')
    press('Yes, connect')
    await waitFor(() => expect(connect).toHaveBeenLastCalledWith({ provider: 'other', mail_account_id: 'mail-1',
      dav_password: 'typed-again', calendar_url: 'https://dav.elsewhere.example/' }))
  })

  it('forgets confirmed addresses when the sign-in is filled in again', async () => {
    const refused = { mail: part('unreachable'), mail_account_id: null }
    const { connect } = setup([
      answer({ ...refused, calendar: part('needs_confirmation', { host: 'x.example', url: 'https://x.example/' }) }),
      answer({ ...refused, contacts: part('not_found') }),
      answer(),
    ])
    signIn()
    await screen.findByText(/Found at x\.example/)
    press('Yes, connect')
    await screen.findByRole('button', { name: 'Server details' })
    press('Server details')
    type('Email address', 'jo@other.example')
    type('Password', 'another-secret')
    press('Connect')
    await waitFor(() => expect(connect).toHaveBeenLastCalledWith(
      { provider: 'other', email: 'jo@other.example', password: 'another-secret' }))
  })

  it('signs a calendar without mailbox in again without asking for a mailbox', async () => {
    const { connect } = setup([answer({ mail: part('skipped'), mail_account_id: null })], { onlyCalendar: true })
    signIn()
    await waitFor(() => expect(connect).toHaveBeenCalledWith(expect.objectContaining({ calendar_only: true })))
  })

  it('offers the address next to trying again after a timeout', async () => {
    const slow = answer({ calendar: part('unreachable', { code: 'TIMEOUT' }) })
    const { connect } = setup([slow, slow, answer()])
    signIn()
    await screen.findByText('Not everything answered in time. Please try again.')
    press('Try again')
    await waitFor(() => expect(connect).toHaveBeenLastCalledWith({ provider: 'other', mail_account_id: 'mail-1' }))
    type('Address of calendar or contacts', 'cloud.example.de')
    fireEvent.click(await screen.findByRole('button', { name: 'Connect' }))
    await waitFor(() => expect(connect).toHaveBeenLastCalledWith(
      { provider: 'other', mail_account_id: 'mail-1', calendar_url: 'https://cloud.example.de/' }))
  })

  it('names what refused the sign-in', async () => {
    setup([answer({ contacts: part('login_refused') })])
    signIn()
    await screen.findByText(/^The contacts refused this sign-in/)
  })

  it('says why an address cannot be used', async () => {
    const { connect } = setup([answer({ calendar: part('not_found') })])
    signIn()
    await screen.findByLabelText('Address of calendar or contacts')
    type('Address of calendar or contacts', 'http://cloud.example.de:8443')
    press('Connect')
    await screen.findByText('Only https addresses without a port can be used.')
    expect(connect).toHaveBeenCalledOnce()
  })

  it('takes an own calendar sign-in after a refusal', async () => {
    const { connect } = setup([
      answer({ calendar: part('login_refused', { url: 'https://example.de/cal/' }) }), answer(),
    ])
    signIn()
    await screen.findByLabelText('User name')
    type('User name', 'jo')
    type('Password', 'other-secret')
    press('Connect')
    await waitFor(() => expect(connect).toHaveBeenCalledTimes(2))
    expect(connect).toHaveBeenLastCalledWith({ provider: 'other', mail_account_id: 'mail-1',
      dav_username: 'jo', dav_password: 'other-secret', calendar_url: 'https://example.de/cal/' })
  })

  it('stays on the form when the sign-in is refused', async () => {
    setup([answer({ mail: part('login_refused'), calendar: part('skipped'), contacts: part('skipped'), mail_account_id: null })])
    signIn()
    await screen.findByText(/The sign-in was refused/)
    expect(screen.getByLabelText('Password')).toHaveValue('typed-secret')
  })

  it('shows the server fields only when the server was not found', async () => {
    const { connect } = setup([
      answer({ mail: part('not_found', { code: 'MAIL_SERVER_NEEDED' }), calendar: part('skipped'),
        contacts: part('skipped'), mail_account_id: null }),
      answer(),
    ])
    signIn()
    await screen.findByLabelText('Mail server')
    type('Mail server', 'mail.example.de')
    press('Connect')
    await waitFor(() => expect(connect).toHaveBeenLastCalledWith(expect.objectContaining(
      { server: { host: 'mail.example.de', port: 993, secure: true } })))
  })

  it('asks for the iCloud address only after the mail login was refused', async () => {
    const { connect } = setup([
      answer({ mail: part('login_refused'), mail_account_id: null, apple: true }), answer({ apple: true }),
    ], { provider: 'icloud' })
    expect(screen.queryByLabelText('iCloud email address')).toBeNull()
    expect(screen.getByRole('link', { name: 'How to create one at Apple' }).getAttribute('href')).toBe('https://support.apple.com/102654')
    type('Apple ID', 'jo@example.de')
    type('App password', 'app-secret')
    press('Connect')
    fireEvent.change(await screen.findByLabelText('iCloud email address'), { target: { value: 'jo@icloud.com' } })
    fireEvent.submit(screen.getByLabelText('iCloud email address').closest('form')!)
    await waitFor(() => expect(connect).toHaveBeenLastCalledWith(
      { provider: 'icloud', email: 'jo@example.de', password: 'app-secret', mail_login: 'jo@icloud.com' }))
  })

  it('reports a failed request and keeps what was typed', async () => {
    const connect = vi.fn().mockRejectedValue(new Error('network'))
    setup([], { connect })
    signIn()
    await screen.findByText('That did not work. Please try again.')
    expect(screen.getByLabelText('Email address')).toHaveValue('jo@example.de')
  })
})
