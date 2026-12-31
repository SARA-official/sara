import { describe, expect, it, vi } from 'vitest'
import { connectProvider, ProviderMailboxNotFound, type ProviderConnectionPorts } from './ProviderConnectionService'
import { CalDavError } from './calendarRecurrence'

const none = async (): Promise<never> => { throw new Error('ENOTFOUND') }
function ports(overrides: Partial<ProviderConnectionPorts> = {}, pages: Record<string, string | number> = {
  'https://example.de/.well-known/caldav': 401, 'https://example.de/.well-known/carddav': 401,
}): ProviderConnectionPorts {
  return {
    discoverMail: vi.fn(async (email: string) => ({ status: 'ready' as const, profile_id: null, oauth_provider: null,
      imap: { host: 'imap.example.de', port: 993, secure: true, username: email } })),
    mailboxes: vi.fn(async () => []),
    mailboxPassword: vi.fn(async () => 'stored-secret'),
    connectMailbox: vi.fn(async () => ({ accountId: 'mail-1' })),
    verifyCalendar: vi.fn(async () => undefined),
    verifyContacts: vi.fn(async () => undefined),
    davConnections: vi.fn(async () => []),
    saveDav: vi.fn(async () => ({ accountId: 'dav-1' })),
    removeDav: vi.fn(async () => undefined),
    saveFailed: vi.fn(),
    discovery: { srv: none, txt: none, get: async url => {
      const page = pages[url]
      return typeof page === 'string' ? { status: 301, location: page } : { status: page ?? 404, location: null }
    } },
    ...overrides,
  }
}
const stored = (values: Partial<{ username: string }> = {}) => ({ mailboxes: vi.fn(async () => [{ id: 'mail-1',
  email: 'jo@example.de', host: 'imap.example.de', username: 'jo@example.de', label: 'Jo', port: 993, secure: true, ...values }]) })
const followUp = { provider: 'other' as const, mail_account_id: 'mail-1' }
const request = { provider: 'other' as const, email: 'jo@example.de', password: 'typed-secret' }

describe('connect provider', () => {
  it('connects mailbox, calendar and contacts with one login', async () => {
    const used = ports()
    await expect(connectProvider(request, used)).resolves.toMatchObject({
      mail: { status: 'connected' }, calendar: { status: 'connected' }, contacts: { status: 'connected' },
      mail_account_id: 'mail-1', dav_account_id: 'dav-1' })
    expect(used.saveDav).toHaveBeenCalledWith(expect.objectContaining({ email: 'jo@example.de', username: 'jo@example.de',
      endpoint: 'https://example.de/.well-known/caldav', contactsEndpoint: 'https://example.de/.well-known/carddav',
      products: { calendar: true, contacts: true } }))
  })

  it('never sends the password to a foreign host before the person says yes', async () => {
    const used = ports({}, {
      'https://example.de/.well-known/caldav': 'https://dav.stranger.com/cal/',
      'https://dav.stranger.com/cal/': 401,
    })
    const answer = await connectProvider(request, used)
    expect(answer.calendar).toEqual({ status: 'needs_confirmation', host: 'dav.stranger.com', url: 'https://dav.stranger.com/cal/' })
    expect(answer.mail.status).toBe('connected')
    expect(used.verifyCalendar).not.toHaveBeenCalled()
    expect(used.saveDav).not.toHaveBeenCalled()

    const confirmed = await connectProvider({ ...request, calendar_url: answer.calendar.url }, used)
    expect(confirmed.calendar.status).toBe('connected')
    expect(used.verifyCalendar).toHaveBeenCalledWith(
      expect.objectContaining({ endpoint: 'https://dav.stranger.com/cal/' }), 'jo@example.de')
  })

  it('asks again when a confirmed address redirects to yet another host', async () => {
    const used = ports({}, { 'https://dav.stranger.com/cal/': 'https://third.org/cal/' })
    const answer = await connectProvider({ ...request, calendar_url: 'https://dav.stranger.com/cal/' }, used)
    expect(answer.calendar).toMatchObject({ status: 'needs_confirmation', host: 'third.org' })
    expect(used.verifyCalendar).not.toHaveBeenCalled()
  })

  it('applies the rule to a host the signed-in server points to', async () => {
    const verifyCalendar = vi.fn(async () => { throw new CalDavError('CALDAV_TARGET_REJECTED', undefined, 'p1.stranger.com') })
    const answer = await connectProvider(request, ports({ verifyCalendar }))
    expect(answer.calendar).toMatchObject({ status: 'needs_confirmation', host: 'p1.stranger.com' })
    expect(verifyCalendar).toHaveBeenCalledTimes(1)
  })

  it('keeps the mailbox when calendar and contacts fail', async () => {
    const used = ports({
      verifyCalendar: vi.fn(async () => { throw new CalDavError('CALDAV_AUTH_FAILED', 401) }),
      verifyContacts: vi.fn(async () => { throw new CalDavError('CALDAV_REQUEST_FAILED') }),
    })
    await expect(connectProvider(request, used)).resolves.toMatchObject({
      mail: { status: 'connected' }, calendar: { status: 'login_refused' }, contacts: { status: 'unreachable' } })
    expect(used.saveDav).not.toHaveBeenCalled()
  })

  it('keeps the mailbox when saving the calendar fails', async () => {
    const answer = await connectProvider(request, ports({ saveDav: vi.fn(async () => { throw new Error('database') }) }))
    expect(answer.mail.status).toBe('connected')
    expect(answer.calendar).toEqual({ status: 'unreachable', code: 'DAV_SAVE_FAILED' })
  })

  it('refuses a mailbox that is not the signed-in person\'s', async () => {
    const used = ports()
    await expect(connectProvider({ provider: 'other', mail_account_id: '11111111-1111-4111-8111-111111111111' }, used))
      .rejects.toBeInstanceOf(ProviderMailboxNotFound)
    expect(used.mailboxPassword).not.toHaveBeenCalled()
  })

  it('reuses the stored password of the own mailbox for a follow-up', async () => {
    const used = ports({ mailboxes: vi.fn(async () => [{ id: 'mail-1', email: 'jo@example.de', host: 'imap.example.de',
      username: 'jo@example.de', label: 'Jo', port: 993, secure: true }]) })
    const answer = await connectProvider({ provider: 'other', mail_account_id: 'mail-1' }, used)
    expect(answer).toMatchObject({ mail: { status: 'connected' }, calendar: { status: 'connected' } })
    expect(used.connectMailbox).not.toHaveBeenCalled()
    expect(used.saveDav).toHaveBeenCalledWith(expect.objectContaining({ password: 'stored-secret' }))
    expect(JSON.stringify(answer)).not.toContain('stored-secret')
  })

  it('keeps server, label and import period when the same mailbox signs in again', async () => {
    const importPreferences = { range_mode: 'all' as const, months_back: null }
    const used = ports({ mailboxes: vi.fn(async () => [{ id: 'mail-1', email: 'jo@example.de', host: 'imap.example.de',
      username: 'jo-login', label: 'Office', port: 993, secure: true, importPreferences }]) })
    await connectProvider(request, used)
    expect(used.discoverMail).not.toHaveBeenCalled()
    expect(used.connectMailbox).toHaveBeenCalledWith(expect.objectContaining(
      { existing_account_id: 'mail-1', host: 'imap.example.de', username: 'jo-login', account_label: 'Office', email: importPreferences }))
  })

  it('updates the connection of the same login instead of adding one', async () => {
    const used = ports({ davConnections: vi.fn(async () => [{ id: 'dav-1', apple: false, username: 'jo@example.de',
      endpoint: 'https://example.de/remote/dav/', calendar: true, contacts: false }]) })
    await connectProvider(request, used)
    expect(used.saveDav).toHaveBeenCalledWith(expect.objectContaining({ endpoint: 'https://example.de/remote/dav/' }))
    expect(used.removeDav).not.toHaveBeenCalled()
  })

  it('sends the stored password only to a foreign host this server discovers itself', async () => {
    const used = ports(stored(), { 'https://example.de/.well-known/caldav': 'https://dav.stranger.com/cal/', 'https://dav.stranger.com/cal/': 401 })
    const typed = await connectProvider({ ...followUp, calendar_url: 'https://attacker.invalid/x' }, used)
    expect(typed.calendar).toMatchObject({ status: 'needs_confirmation', host: 'attacker.invalid', code: 'PASSWORD_NEEDED' })
    expect(used.verifyCalendar).not.toHaveBeenCalled()

    const discovered = await connectProvider({ ...followUp, calendar_url: 'https://dav.stranger.com/cal/' }, used)
    expect(discovered.calendar.status).toBe('connected')

    await connectProvider({ ...followUp, calendar_url: 'https://attacker.invalid/x', dav_password: 'typed-again' }, used)
    expect(used.verifyCalendar).toHaveBeenLastCalledWith(
      expect.objectContaining({ endpoint: 'https://attacker.invalid/x', password: 'typed-again' }), 'jo@example.de')
  })

  it('takes a typed address of the same provider without the password again', async () => {
    const used = ports(stored())
    const answer = await connectProvider({ ...followUp, calendar_url: 'https://cloud.example.de/dav/' }, used)
    expect(answer.calendar.status).toBe('connected')
  })

  it('asks for the password where the signed-in server points to a host it did not discover', async () => {
    const verifyCalendar = vi.fn(async () => { throw new CalDavError('CALDAV_TARGET_REJECTED', undefined, 'p1.stranger.com') })
    const answer = await connectProvider(followUp, ports({ ...stored(), verifyCalendar }))
    expect(answer.calendar).toMatchObject({ status: 'needs_confirmation', host: 'p1.stranger.com', code: 'PASSWORD_NEEDED' })
  })

  it('signs calendar in with the hoster login in the follow-up too', async () => {
    const used = ports(stored({ username: 'w0123' }))
    await connectProvider(followUp, used)
    expect(used.saveDav).toHaveBeenCalledWith(expect.objectContaining({ username: 'w0123', email: 'jo@example.de' }))
  })

  it('signs calendar in with the login as typed and takes the address only where that is refused', async () => {
    const accepts = (name: string) => vi.fn(async (login: { username: string }) => {
      if (login.username !== name) throw new CalDavError('CALDAV_AUTH_FAILED', 401)
    })
    for (const name of ['jo', 'jo@example.de']) {
      const used = ports({ verifyCalendar: accepts(name), verifyContacts: accepts(name) })
      const answer = await connectProvider({ ...request, mail_login: 'jo' }, used)
      expect(answer).toMatchObject({ calendar: { status: 'connected' }, contacts: { status: 'connected' } })
      expect(vi.mocked(used.verifyCalendar).mock.calls.map(([login]) => [login.username, login.endpoint]))
        .toEqual(name === 'jo' ? [['jo', 'https://example.de/.well-known/caldav']]
          : [['jo', 'https://example.de/.well-known/caldav'], ['jo@example.de', 'https://example.de/.well-known/caldav']])
      expect(used.saveDav).toHaveBeenCalledWith(expect.objectContaining({ username: name }))
    }
  })

  it('uses the stored login of an existing mailbox from the start', async () => {
    const used = ports(stored({ username: 'w0123' }))
    await connectProvider({ ...request, server: { host: 'imap.example.de', port: 993, secure: true } }, used)
    expect(used.connectMailbox).toHaveBeenCalledWith(expect.objectContaining({ username: 'w0123' }))
    expect(used.saveDav).toHaveBeenCalledWith(expect.objectContaining({ username: 'w0123' }))
  })

  it('keeps the entered address as the mailbox address when the login has an @', async () => {
    const used = ports()
    await connectProvider({ ...request, mail_login: 'fabian@example.de' }, used)
    expect(used.connectMailbox).toHaveBeenCalledWith(expect.objectContaining({ account_email: 'jo@example.de', username: 'fabian@example.de' }))
    expect(used.saveDav).toHaveBeenCalledWith(expect.objectContaining({ email: 'jo@example.de', username: 'fabian@example.de' }))
  })

  it('answers in time with the mailbox when calendar or contacts hang, and saves what finished', async () => {
    const used = ports({ answerWithinMs: 100, verifyContacts: vi.fn(() => new Promise<void>(() => undefined)) })
    await expect(connectProvider(request, used)).resolves.toMatchObject({
      mail: { status: 'connected' }, calendar: { status: 'connected' }, contacts: { status: 'unreachable', code: 'TIMEOUT' } })
    expect(used.saveDav).toHaveBeenCalledWith(expect.objectContaining({ products: { calendar: true, contacts: false } }))
  })

  it('logs a failed save by code only', async () => {
    const used = ports({ saveDav: vi.fn(async () => { throw Object.assign(new Error('typed-secret'), { code: '23505' }) }) })
    await connectProvider(request, used)
    expect(used.saveFailed).toHaveBeenCalledWith('23505')
  })

  it('takes calendar and contacts of an Apple ID even when mail wants the iCloud address', async () => {
    const used = ports({ connectMailbox: vi.fn(async () => {
      throw Object.assign(new Error('no'), { authenticationFailed: true, responseStatus: 'NO' })
    }) })
    await expect(connectProvider({ provider: 'icloud', email: 'jo@example.de', password: 'app' }, used)).resolves.toMatchObject({
      mail: { status: 'login_refused' }, calendar: { status: 'connected' }, contacts: { status: 'connected' }, apple: true })
    expect(used.saveDav).toHaveBeenCalledWith(expect.objectContaining({ endpoint: undefined, contactsEndpoint: undefined }))
  })

  it('does not try a refused password against further services of another provider', async () => {
    const used = ports({ connectMailbox: vi.fn(async () => {
      throw Object.assign(new Error('no'), { authenticationFailed: true, responseStatus: 'NO' })
    }) })
    await expect(connectProvider(request, used)).resolves.toMatchObject(
      { mail: { status: 'login_refused' }, calendar: { status: 'skipped' }, mail_account_id: null })
    expect(used.verifyCalendar).not.toHaveBeenCalled()
  })

  it('asks for the server when none is found, and connects only the calendar on request', async () => {
    const unknown = vi.fn(async () => ({ status: 'manual' as const, profile_id: null, oauth_provider: null, imap: null }))
    const used = ports({ discoverMail: unknown })
    await expect(connectProvider(request, used)).resolves.toMatchObject({ mail: { status: 'not_found', code: 'MAIL_SERVER_NEEDED' } })
    const only = await connectProvider({ ...request, calendar_only: true }, used)
    expect(only).toMatchObject({ mail: { status: 'skipped' }, calendar: { status: 'connected' }, mail_account_id: null })
    expect(used.connectMailbox).not.toHaveBeenCalled()
  })
})
