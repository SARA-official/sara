import { domainToASCII } from 'node:url'
import type {
  ProviderConnectRequest, ProviderConnectResponse, ProviderConnectionPart,
} from '@sara/contracts'
import { discoverDavService, probeDavUrl, isSameProvider, type DavDiscoveryPorts, type DavFinding, type DavService,
  type ProviderAnchor } from './davDiscovery'
import { getMailSetupProviderProfile } from './mailSetupProviderProfiles'
import { classifyMailSetupConnectionError } from './MailSetupConnectionError'
import { CalDavError } from './calendarRecurrence'

/**
 * "Connect my provider": the mailbox by the existing IMAP path first, then calendar and contacts with the
 * same login. A calendar or contacts failure never undoes or hides the connected mailbox.
 *
 * Password rule: a password goes automatically only to hosts of the same provider as the mail address or
 * the mail server. Any other host is answered as `needs_confirmation`; the person confirms by sending that
 * address back.
 */
export interface StoredMailbox {
  id: string
  email: string
  host: string | null
  username: string | null
  /** How far back the person chose to import; signing in again keeps it. */
  importPreferences?: ProviderConnectRequest['import']
}

export interface ExistingDavConnection {
  id: string
  apple: boolean
  username: string
  endpoint?: string
  contactsEndpoint?: string
  calendar: boolean
  contacts: boolean
}

export interface DavLogin { username: string; password: string; endpoint?: string }

export interface ProviderConnectionPorts {
  discoverMail(email: string): Promise<{
    status: 'ready' | 'oauth' | 'manual'
    profile_id: string | null
    oauth_provider: 'google' | 'microsoft' | null
    imap: { host: string; port: number; secure: boolean; username: string } | null
  }>
  /** Mailboxes of the signed-in person only; this is the ownership check for follow-up calls. */
  mailboxes(): Promise<Array<StoredMailbox & { label: string | null; port: number | null; secure: boolean | null }>>
  mailboxPassword(accountId: string): Promise<string>
  connectMailbox(input: {
    existing_account_id?: string
    account_label: string; account_email: string; host: string; port: number; secure: boolean
    username: string; password: string; email_sync_enabled: true
    email?: ProviderConnectRequest['import']
  }): Promise<{ accountId: string }>
  verifyCalendar(login: DavLogin, email: string): Promise<void>
  verifyContacts(login: DavLogin): Promise<void>
  davConnections(email: string): Promise<ExistingDavConnection[]>
  saveDav(input: {
    email: string; username: string; password: string; endpoint?: string; contactsEndpoint?: string
    products: { calendar: boolean; contacts: boolean }
  }): Promise<{ accountId: string }>
  removeDav(accountId: string): Promise<void>
  /** A connection that was verified could not be saved. Gets a code only, never the input. */
  saveFailed(code: string): void
  /** How long calendar and contacts may take before the call answers without them. */
  answerWithinMs?: number
  discovery?: DavDiscoveryPorts
}

export class ProviderMailboxNotFound extends Error {}

const part = (status: ProviderConnectionPart['status'], extra: Partial<ProviderConnectionPart> = {}):
  ProviderConnectionPart => ({ status, ...extra })
const skipped = () => part('skipped')
/** Under the usual 60 second limit of a reverse proxy, counted from the start of the call. */
const ANSWER_WITHIN_MS = 45_000

const domainOf = (email: string) => domainToASCII(email.slice(email.lastIndexOf('@') + 1)).toLowerCase()
const isICloudHost = (host?: string | null) => !!host && /(^|\.)mail\.me\.com\.?$/i.test(host)

function davFailure(error: unknown, url?: string): ProviderConnectionPart {
  if (!(error instanceof CalDavError)) return part('unreachable')
  if (error.code === 'CALDAV_AUTH_FAILED') return part('login_refused', { ...(url && { url }) })
  if (error.code === 'CALDAV_REQUEST_FAILED') return part('unreachable', { code: error.code, ...(url && { url }) })
  return part('not_found', { code: error.code })
}

type Target = { url: string; host: string } | ProviderConnectionPart

/** Where the password for one service would go, or the answer to give instead. */
async function davTarget(
  service: DavService, typed: string | undefined, anchor: ProviderAnchor, ports: DavDiscoveryPorts,
  storedPasswordMayGoTo?: (host: string) => Promise<boolean>,
): Promise<Target> {
  let found: DavFinding
  if (typed) {
    // The person typed or confirmed this address. A redirect away from it is checked like any other host.
    const host = new URL(typed).hostname.toLowerCase()
    const probe = await probeDavUrl(typed, ports)
    if (!probe) return part('not_found')
    const finalHost = probe.url.hostname
    if (finalHost !== host && !isSameProvider(finalHost, anchor)) {
      return part('needs_confirmation', { host: finalHost, url: probe.url.href,
        ...(storedPasswordMayGoTo && { code: 'PASSWORD_NEEDED' }) })
    }
    // The stored password follows an address from the request only where this server can tell on its
    // own that the provider is there. Anything else needs the password from the person.
    if (storedPasswordMayGoTo && !await storedPasswordMayGoTo(finalHost)) {
      return part('needs_confirmation', { host: finalHost, url: probe.url.href, code: 'PASSWORD_NEEDED' })
    }
    return { url: probe.url.href, host: finalHost }
  }
  found = await discoverDavService(service, anchor, ports)
  if (found.status === 'not_found') return part('not_found')
  if (found.status === 'other_host') return part('needs_confirmation', { host: found.host, url: found.url })
  return { url: found.url, host: found.host }
}

const isTarget = (value: Target): value is { url: string; host: string } => !('status' in value)

export async function connectProvider(
  input: ProviderConnectRequest, ports: ProviderConnectionPorts,
): Promise<ProviderConnectResponse> {
  const answerBy = Date.now() + (ports.answerWithinMs ?? ANSWER_WITHIN_MS)
  let email = input.email?.trim().toLowerCase() ?? ''
  let password = input.password ?? ''
  let mail = skipped()
  let mailAccountId: string | null = null
  let mailHost: string | null = input.server?.host ?? null
  let davUser: string | undefined
  let apple = input.provider === 'icloud'

  if (input.mail_account_id) {
    const stored = (await ports.mailboxes()).find(item => item.id === input.mail_account_id)
    if (!stored) throw new ProviderMailboxNotFound()
    email = stored.email.trim().toLowerCase()
    password = await ports.mailboxPassword(stored.id)
    mail = part('connected')
    mailAccountId = stored.id
    mailHost = stored.host
    apple ||= isICloudHost(stored.host)
    davUser = stored.username ?? undefined
  } else {
    const profile = getMailSetupProviderProfile(domainOf(email))
    apple ||= profile?.profile_id === 'icloud' || isICloudHost(input.server?.host)
    if (!input.calendar_only) {
      // With an Apple ID on another domain the mailbox has its own iCloud address. Elsewhere a login
      // with "@" is only a login; the mailbox keeps the address the person entered.
      const address = (apple && input.mail_login?.includes('@') ? input.mail_login : email).trim().toLowerCase()
      const existing = (await ports.mailboxes()).find(item => item.email.trim().toLowerCase() === address)
      let server = input.server ? { ...input.server, username: undefined as string | undefined } : undefined
      if (!server && existing?.host && existing.port) {
        server = { host: existing.host, port: existing.port, secure: existing.secure ?? true,
          username: existing.username ?? undefined }
      }
      if (!server && apple) {
        const icloud = getMailSetupProviderProfile('icloud.com')!.imap!
        server = { ...icloud, username: undefined }
      }
      if (!server) {
        const proposal = await ports.discoverMail(email).catch(() => null)
        if (proposal?.status === 'oauth' && proposal.oauth_provider) {
          return { mail: part('not_found', { code: 'MAIL_SIGN_IN_WITH_PROVIDER', host: proposal.oauth_provider }),
            calendar: skipped(), contacts: skipped(), mail_account_id: null, apple: false }
        }
        if (proposal?.imap) server = proposal.imap
      }
      if (!server) {
        return { mail: part('not_found', { code: 'MAIL_SERVER_NEEDED' }), calendar: skipped(), contacts: skipped(),
          mail_account_id: null, apple }
      }
      mailHost = server.host
      apple ||= isICloudHost(server.host)
      const username = input.mail_login?.trim() || server.username ||
        (existing?.host === server.host ? existing.username : undefined) || address
      try {
        const connected = await ports.connectMailbox({
          // The same mailbox again is a sign-in: what it has imported and chosen stays.
          ...(existing && existing.host === server.host && { existing_account_id: existing.id }),
          account_label: existing?.label || address, account_email: address,
          host: server.host, port: server.port, secure: server.secure, username, password,
          email_sync_enabled: true,
          ...((input.import ?? existing?.importPreferences) && { email: input.import ?? existing?.importPreferences }),
        })
        mail = part('connected')
        mailAccountId = connected.accountId
      } catch (error) {
        const { code, kind } = classifyMailSetupConnectionError(error)
        mail = part(kind === 'authentication' ? 'login_refused' : 'unreachable', { code, host: server.host })
        // A refused password is not tried against further services. Apple is the exception: its mail
        // login may simply need the iCloud address while calendar and contacts take the Apple ID.
        if (kind === 'authentication' && !apple) {
          return { mail, calendar: skipped(), contacts: skipped(), mail_account_id: null, apple }
        }
      }
      davUser = username
    } else if (!apple && !input.calendar_url) {
      mailHost = input.server?.host ?? (await ports.discoverMail(email).catch(() => null))?.imap?.host ?? null
    }
  }

  const username = input.dav_username?.trim() || (apple ? email : davUser ?? email)
  const secret = input.dav_password ?? password
  const anchor: ProviderAnchor = { emailDomain: domainOf(email), mailHost }
  const discovery = ports.discovery ?? {}
  const verified: Partial<Record<DavService, { url?: string; host?: string; username: string }>> = {}
  const answers: Record<DavService, ProviderConnectionPart> = { caldav: skipped(), carddav: skipped() }
  const services: DavService[] = ['caldav', 'carddav']
  const typedUrl = { caldav: input.calendar_url, carddav: input.contacts_url }

  // With the stored mailbox password the request cannot name a new destination by itself.
  const stored = !!input.mail_account_id && !input.dav_password
  let found: Promise<Set<string>> | undefined
  const discoveredHosts = () => found ??= Promise.all(services.map(service => discoverDavService(service, anchor, discovery)))
    .then(results => new Set(results.flatMap(result => result.status === 'not_found' ? [] : [result.host])))
  const storedPasswordMayGoTo = stored
    ? async (host: string) => isSameProvider(host, anchor) || (await discoveredHosts()).has(host)
    : undefined

  const verify = async (service: DavService, target?: { url: string; host: string }, followed = false,
    name = username): Promise<void> => {
    if (Date.now() >= answerBy) return
    const login = { username: name, password: secret, ...(target && { endpoint: target.url }) }
    try {
      if (service === 'caldav') await ports.verifyCalendar(login, email)
      else await ports.verifyContacts(login)
      verified[service] = { url: target?.url, host: target?.host, username: name }
      answers[service] = part('connected')
    } catch (error) {
      // The signed-in server points to another address. The client does not follow it with the
      // password; here the password rule decides.
      const elsewhere = error instanceof CalDavError && error.code === 'CALDAV_TARGET_REJECTED' ? error.host : undefined
      if (target && elsewhere && elsewhere !== target.host) {
        const next = { url: `https://${elsewhere}/.well-known/${service}`, host: elsewhere }
        if (!isSameProvider(elsewhere, anchor)) {
          answers[service] = part('needs_confirmation', { ...next,
            ...(storedPasswordMayGoTo && !await storedPasswordMayGoTo(elsewhere) && { code: 'PASSWORD_NEEDED' }) })
        } else if (!followed) await verify(service, next, true, name)
        else answers[service] = part('not_found', { code: 'CALDAV_TARGET_REJECTED' })
        return
      }
      // A mail login is not always the calendar login: the address is tried where it was refused.
      if (error instanceof CalDavError && error.code === 'CALDAV_AUTH_FAILED' && !apple && !input.dav_username &&
          name !== email) return verify(service, target, followed, email)
      answers[service] = davFailure(error, target?.url)
    }
  }

  const lookAndVerify = async (service: DavService) => {
    if (apple) return verify(service)
    const target = await davTarget(service, typedUrl[service], anchor, discovery, storedPasswordMayGoTo)
    if (isTarget(target)) await verify(service, target)
    else answers[service] = target
  }
  const lookForBoth = async () => {
    await Promise.all(services.map(lookAndVerify))
    // One service connected on a host the password may go to: the other one often lives there too.
    if (apple) return
    for (const service of services) {
      const sibling = verified[service === 'caldav' ? 'carddav' : 'caldav']
      if (verified[service] || !sibling?.host || !['not_found', 'unreachable'].includes(answers[service].status)) continue
      const probe = await probeDavUrl(`https://${sibling.host}/.well-known/${service}`, discovery)
      if (probe?.service && probe.url.hostname === sibling.host) {
        const previous = answers[service]
        await verify(service, { url: probe.url.href, host: sibling.host })
        if (answers[service].status !== 'connected') answers[service] = previous
      }
    }
  }
  // Answer in time with what is there; the mailbox is saved already.
  let timer: NodeJS.Timeout | undefined
  const late = await Promise.race([
    lookForBoth().then(() => false),
    new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(true), Math.max(0, answerBy - Date.now())) }),
  ]).finally(() => clearTimeout(timer))
  if (late) {
    for (const service of services) {
      if (answers[service].status === 'skipped') answers[service] = part('unreachable', { code: 'TIMEOUT' })
    }
  }
  // What still finishes later changes neither what is saved nor what is answered.
  const done = { ...verified }
  const result = { ...answers }
  // One connection has one login. A part that only took another one is not stored under this.
  const login = done.caldav?.username ?? done.carddav?.username ?? username
  if (done.carddav && done.carddav.username !== login) {
    delete done.carddav
    result.carddav = part('login_refused')
  }

  let davAccountId: string | undefined
  if (done.caldav || done.carddav) {
    try {
      const origin = (url?: string) => url ? new URL(url).origin : undefined
      const origins = [origin(done.caldav?.url), origin(done.carddav?.url)]
      // The same login again updates its connection, even if the address was found under another path.
      const existing = (await ports.davConnections(email)).find(item => item.apple === apple &&
        item.username === login && (apple || origins.includes(origin(item.endpoint))))
      const calendarUrl = (existing?.calendar ? existing.endpoint : undefined) ?? done.caldav?.url
      const contactsUrl = done.carddav?.url ?? (existing?.contacts ? existing.contactsEndpoint : undefined)
      const saved = await ports.saveDav({
        email, username: login, password: secret,
        // A server with contacts and no calendar is stored under its contacts address alone.
        endpoint: apple ? undefined : calendarUrl,
        contactsEndpoint: apple ? undefined : contactsUrl,
        products: {
          calendar: !!done.caldav || !!existing?.calendar,
          contacts: !!done.carddav || !!existing?.contacts,
        },
      })
      // A calendar address that turns up after contacts alone moves the connection to a new key.
      if (existing && existing.id !== saved.accountId) await ports.removeDav(existing.id)
      davAccountId = saved.accountId
    } catch (error) {
      const code = (error as { code?: unknown })?.code
      ports.saveFailed(typeof code === 'string' && /^[A-Z0-9_]{1,64}$/.test(code) ? code : 'UNKNOWN')
      for (const service of services) {
        if (done[service]) result[service] = part('unreachable', { code: 'DAV_SAVE_FAILED' })
      }
    }
  }

  return { mail, calendar: result.caldav, contacts: result.carddav, mail_account_id: mailAccountId,
    ...(davAccountId && { dav_account_id: davAccountId }), apple }
}
