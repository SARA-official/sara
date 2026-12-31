import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { getDatabase } from '../config/database'
import { requireAuth } from '../middleware/auth'
import { providerConnectRequestSchema, type ProviderConnectRequest } from '@sara/contracts'
import { CalDavClient, CalDavError, calendarEndpoint } from '../services/CalDavClient'
import { CardDavClient, contactsEndpoint } from '../services/CardDavClient'
import { integrationAccountService } from '../services/IntegrationAccountService'
import { imapMailboxService } from '../services/ImapMailboxService'
import { mailDiscoveryService } from '../services/MailDiscoveryService'
import { connectProvider, ProviderMailboxNotFound, type DavLogin, type ProviderConnectionPorts } from '../services/ProviderConnectionService'
import { connectImapMailbox, reconnectImapMailbox, unfinishedImapConnect } from './integrations-imap'

const connectSchema = z.union([z.object({
  apple_id: z.string().trim().email(),
  app_password: z.string().trim().min(1),
}).strict(), z.object({
  endpoint: z.string().trim().url(),
  username: z.string().trim().min(1).refine(value => !value.includes(':')),
  password: z.string().min(1),
  email: z.string().trim().email(),
}).strict()])

type Scope = { tenantId: string; userId: string }
type CalDavConnectionStatus = {
  account_id: string | null
  connected: boolean
  sync_status: 'pending' | 'syncing' | 'synced' | 'failed' | null
  contacts_status?: 'pending' | 'syncing' | 'synced' | 'failed'
  last_synced_at: string | null
}

function authenticatedScope(request: FastifyRequest): Scope | null {
  const tenantId = request.tenantId
  const userId = request.user?.id
  return tenantId && userId ? { tenantId, userId } : null
}

async function connectionStatus(scope: Scope, accountId?: string): Promise<CalDavConnectionStatus> {
  const db = getDatabase()
  let accounts = db.selectFrom('integration_account').select(['id', 'status', 'last_heartbeat_error', 'enabled_products'])
    .where('tenant_id', '=', scope.tenantId).where('user_id', '=', scope.userId)
    .where('provider', '=', 'caldav').where('deleted_at', 'is', null)
    .where('status', 'in', ['active', 'error'])
  if (accountId) accounts = accounts.where('id', '=', accountId)
  const account = await accounts.orderBy('is_primary', 'desc').orderBy('created_at', 'asc')
    .limit(1).executeTakeFirst()
  if (!account) return { account_id: null, connected: false, sync_status: null, last_synced_at: null }

  const runsOf = (product: 'calendar' | 'contacts') => db.selectFrom('sync_run').select(['finished_at', 'status'])
    .where('tenant_id', '=', scope.tenantId).where('user_id', '=', scope.userId)
    .where('integration_account_id', '=', account.id).where('product', '=', product)
    .orderBy('started_at', 'desc').limit(1)
  const read = async (product: 'calendar' | 'contacts') => {
    const [last, success] = await Promise.all([
      runsOf(product).executeTakeFirst(),
      runsOf(product).where('status', '=', 'success').where('finished_at', 'is not', null).executeTakeFirst(),
    ])
    return { last, success }
  }
  const [calendar, contacts] = await Promise.all([read('calendar'), read('contacts')])
  // Each part speaks for itself. The account-wide error only counts before anything has run.
  const stateOf = ({ last }: typeof calendar): NonNullable<CalDavConnectionStatus['sync_status']> => {
    if (account.status === 'error') return 'failed'
    if (last && !last.finished_at) return 'syncing'
    if (last) return last.status === 'success' ? 'synced' : 'failed'
    return account.last_heartbeat_error && !calendar.last && !contacts.last ? 'failed' : 'pending'
  }
  const enabled = account.enabled_products as { calendar?: boolean; contacts?: boolean } | null
  const main = enabled?.calendar === false && enabled.contacts ? contacts : calendar
  return {
    account_id: account.id,
    connected: account.status === 'active',
    sync_status: stateOf(main),
    contacts_status: stateOf(contacts),
    last_synced_at: main.success?.finished_at ? new Date(main.success.finished_at).toISOString() : null,
  }
}

/** A calendar address of the person's own must answer with calendars that belong to the address. */
async function verifyCalendarLogin(login: DavLogin, email: string) {
  const endpoint = login.endpoint && calendarEndpoint(login.endpoint)
  const client = new CalDavClient({ username: login.username, password: login.password, endpoint })
  if (!endpoint) return client.verifyCredentials()
  const calendars = await client.discoverCalendars()
  if (!calendars.length) throw new CalDavError('CALDAV_CALENDAR_MISSING')
  if (calendars.some(item => item.addresses?.length) &&
      !calendars.some(item => item.addresses?.includes(email)))
    throw new CalDavError('CALDAV_IDENTITY_MISMATCH')
}

async function saveDavConnection(scope: Scope, input: {
  email: string; username: string; password: string; endpoint?: string; contactsEndpoint?: string
  products: { calendar: boolean; contacts: boolean }
}) {
  const endpoint = input.endpoint && calendarEndpoint(input.endpoint)
  const contacts = input.contactsEndpoint && contactsEndpoint(input.contactsEndpoint)
  const server = endpoint || contacts
  const { account } = await integrationAccountService.upsertCaldavAccount({ ...scope,
    appleId: input.email, appPassword: input.password, products: input.products,
    ...(contacts && { contactsEndpoint: contacts }),
    ...(endpoint && { endpoint }),
    ...(server && { username: input.username, accountLabel: new URL(server).hostname + ' · ' + input.username }) })
  // The scheduler picks the due account up using its usual lease and connector queue.
  // Avoid clearing an active lease when a repeated request finds the account already enabled.
  const wanted = [...(input.products.calendar ? ['calendar' as const] : []),
    ...(input.products.contacts ? ['contacts' as const] : [])]
  if (!account.heartbeat_sync_enabled || account.next_retry_at ||
      wanted.some(product => !account.auto_sync_products?.includes(product))) {
    await integrationAccountService.updateAccountAutoSyncProducts({
      ...scope, provider: 'caldav', accountId: account.id, products: wanted,
    })
  }
  return account
}

function providerPorts(scope: Scope, log: FastifyRequest['log']): ProviderConnectionPorts {
  return {
    saveFailed: code => log.error({ code: 'DAV_SAVE_FAILED', reason: code }, 'Verified calendar and contacts could not be saved'),
    discoverMail: email => mailDiscoveryService.discover(email),
    async mailboxes() {
      const accounts = await integrationAccountService.getActiveAccounts(scope.tenantId, scope.userId, 'imap')
      const metadata = await integrationAccountService.getImapSafeMetadata(accounts.map(account => account.id))
      return accounts.map(account => ({ id: account.id, email: account.account_email ?? '',
        label: account.account_label ?? null, host: metadata.get(account.id)?.host ?? null,
        port: metadata.get(account.id)?.port ?? null, secure: metadata.get(account.id)?.secure ?? null,
        username: metadata.get(account.id)?.username ?? null,
        importPreferences: account.capabilities?.mail_import_preferences as ProviderConnectRequest['import'] }))
    },
    mailboxPassword: async accountId => (await integrationAccountService.getImapSecret(accountId)).password,
    async connectMailbox({ existing_account_id: existingId, ...input }) {
      if (existingId) {
        const current = (await integrationAccountService.getActiveAccounts(scope.tenantId, scope.userId, 'imap'))
          .find(account => account.id === existingId)
        if (current) {
          const finish = await unfinishedImapConnect(scope.tenantId, scope.userId, current.id)
          const { account } = await reconnectImapMailbox(scope.tenantId, scope.userId, current, input)
          await finish?.()
          return { accountId: account.id }
        }
      }
      const result = await connectImapMailbox(scope.tenantId, scope.userId, input)
      return { accountId: result.accountResult.account.id }
    },
    verifyCalendar: verifyCalendarLogin,
    verifyContacts: async login => {
      const client = new CardDavClient({ ...login, endpoint: login.endpoint && contactsEndpoint(login.endpoint) })
      if (!(await client.discoverAddressBooks()).length) throw new CalDavError('CALDAV_ADDRESS_BOOK_MISSING')
    },
    async davConnections(email) {
      const accounts = await getDatabase().selectFrom('integration_account')
        .select(['id', 'provider_account_id', 'account_email', 'user_id', 'tenant_id', 'enabled_products'])
        .where('tenant_id', '=', scope.tenantId).where('user_id', '=', scope.userId)
        // A refused password leaves the connection in 'error'; signing in again must find it.
        .where('provider', '=', 'caldav').where('deleted_at', 'is', null).where('status', 'in', ['active', 'error'])
        .where('account_email', '=', email).execute()
      // A row without its key or owner belongs to no login and matches none.
      const owned = accounts.flatMap(({ provider_account_id, user_id, ...account }) =>
        provider_account_id && user_id ? [{ ...account, provider_account_id, user_id }] : [])
      return Promise.all(owned.map(async account => {
        const stored = await integrationAccountService.getCalendarCredentials(account)
        const products = account.enabled_products as { calendar?: boolean; contacts?: boolean } | null
        return { id: account.id, apple: !account.provider_account_id.startsWith('dav:'), username: stored.username,
          endpoint: stored.endpoint, contactsEndpoint: stored.contactsEndpoint,
          calendar: products?.calendar === true, contacts: products?.contacts === true }
      }))
    },
    async saveDav(input) {
      return { accountId: (await saveDavConnection(scope, input)).id }
    },
    removeDav: accountId => integrationAccountService.disconnectAccount(scope.tenantId, scope.userId, 'caldav', accountId),
  }
}

export async function registerCalDavIntegrationRoutes(fastify: FastifyInstance) {
  fastify.post('/api/integrations/connect-provider', { preHandler: [requireAuth] }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    const scope = authenticatedScope(request)
    if (!scope) return reply.status(401).send({ error: 'Unauthorized' })
    const body = providerConnectRequestSchema.safeParse(request.body)
    if (!body.success) return reply.status(400).send({ error: 'Invalid payload', code: 'PROVIDER_INVALID_INPUT' })
    try {
      return reply.send({ data: await connectProvider(body.data, providerPorts(scope, request.log)) })
    } catch (error) {
      if (error instanceof ProviderMailboxNotFound)
        return reply.status(404).send({ error: 'Mailbox not found', code: 'PROVIDER_MAILBOX_NOT_FOUND' })
      // Never the exception itself: it may carry the request, the address or a provider response.
      request.log.error({ code: 'PROVIDER_CONNECT_FAILED' }, 'Provider connection failed')
      return reply.status(500).send({ error: 'The provider could not be connected.', code: 'PROVIDER_CONNECT_FAILED' })
    }
  })

  fastify.post('/api/integrations/caldav/connect', { preHandler: [requireAuth] }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    const scope = authenticatedScope(request)
    if (!scope) return reply.status(401).send({ error: 'Unauthorized' })
    const body = connectSchema.safeParse(request.body)
    if (!body.success) {
      return reply.status(400).send({ error: 'Invalid payload', code: 'CALDAV_INVALID_INPUT' })
    }

    const appleId = ('apple_id' in body.data ? body.data.apple_id : body.data.email).toLowerCase()
    const appPassword = 'app_password' in body.data ? body.data.app_password : body.data.password
    const username = 'username' in body.data ? body.data.username : appleId
    let endpoint: string | undefined
    try {
      if ('endpoint' in body.data) endpoint = calendarEndpoint(body.data.endpoint)
      await verifyCalendarLogin({ username, password: appPassword, endpoint }, appleId)
    } catch (error) {
      if (error instanceof CalDavError && ['CALDAV_TARGET_REJECTED', 'CALDAV_IDENTITY_MISMATCH', 'CALDAV_CALENDAR_MISSING'].includes(error.code))
        return reply.status(400).send({ error: 'Check the calendar endpoint and account address.', code: error.code })
      const rejected = error instanceof CalDavError && error.code === 'CALDAV_AUTH_FAILED'
      request.log.warn({ code: rejected ? 'CALDAV_AUTH_FAILED' : 'CALDAV_PROVIDER_UNAVAILABLE' }, 'CalDAV connection verification failed')
      return reply.status(rejected ? 400 : 502).send(rejected
        ? { error: 'CalDAV did not accept the username and password.', code: 'CALDAV_AUTH_FAILED' }
        : { error: 'CalDAV could not be reached to verify the connection.', code: 'CALDAV_PROVIDER_UNAVAILABLE' })
    }

    try {
      const { account } = await integrationAccountService.upsertCaldavAccount({ ...scope, appleId, appPassword,
        ...(endpoint && { endpoint, username, accountLabel: new URL(endpoint).hostname + ' · ' + username }) })
      // The scheduler picks the due account up using its usual lease and connector queue.
      // Avoid clearing an active lease when a repeated request finds the account already enabled.
      if (!account.heartbeat_sync_enabled || account.next_retry_at) {
        await integrationAccountService.updateAccountAutoSyncProducts({
          ...scope, provider: 'caldav', accountId: account.id, products: ['calendar'],
        })
      }
      return reply.send({ data: await connectionStatus(scope, account.id) })
    } catch {
      request.log.error({ code: 'CALDAV_CONNECT_FAILED' }, 'CalDAV connection could not be saved or scheduled')
      return reply.status(500).send({ error: 'The CalDAV connection could not be prepared.', code: 'CALDAV_CONNECT_FAILED' })
    }
  })

  fastify.get('/api/integrations/caldav/status', { preHandler: [requireAuth] }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    const scope = authenticatedScope(request)
    if (!scope) return reply.status(401).send({ error: 'Unauthorized' })
    try {
      const accounts = await getDatabase().selectFrom('integration_account')
        .select(['id', 'account_email', 'account_label', 'provider_account_id', 'is_primary', 'enabled_products'])
        .where('tenant_id', '=', scope.tenantId).where('user_id', '=', scope.userId)
        .where('provider', '=', 'caldav').where('deleted_at', 'is', null).where('status', 'in', ['active', 'error'])
        .orderBy('is_primary', 'desc').orderBy('created_at', 'asc').execute()
      const statuses = await Promise.all(accounts.map(async account => ({
        ...await connectionStatus(scope, account.id), label: account.account_label, email: account.account_email,
        apple: account.provider_account_id !== null && !account.provider_account_id.startsWith('dav:'),
        products: {
          calendar: (account.enabled_products as { calendar?: boolean } | null)?.calendar === true,
          contacts: (account.enabled_products as { contacts?: boolean } | null)?.contacts === true,
        },
      })))
      return reply.send({ data: statuses[0] ?? await connectionStatus(scope), accounts: statuses })
    } catch {
      request.log.error({ code: 'CALDAV_STATUS_UNAVAILABLE' }, 'CalDAV connection status could not be read')
      return reply.status(500).send({ error: 'The CalDAV connection status is unavailable.', code: 'CALDAV_STATUS_UNAVAILABLE' })
    }
  })

  // Calendar and contacts of one login share a connection; either part can be taken off on its own.
  fastify.delete('/api/integrations/caldav/accounts/:id', { preHandler: [requireAuth] }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    const scope = authenticatedScope(request)
    if (!scope) return reply.status(401).send({ error: 'Unauthorized' })
    const params = z.object({ id: z.string().uuid() }).safeParse(request.params)
    const query = z.object({ part: z.enum(['calendar', 'contacts']).optional() }).safeParse(request.query)
    if (!params.success || !query.success) return reply.status(400).send({ error: 'Invalid request' })
    const account = await getDatabase().selectFrom('integration_account').select(['id', 'enabled_products'])
      .where('tenant_id', '=', scope.tenantId).where('user_id', '=', scope.userId)
      .where('provider', '=', 'caldav').where('id', '=', params.data.id)
      .where('deleted_at', 'is', null).where('status', 'in', ['active', 'error']).executeTakeFirst()
    if (!account) return reply.status(404).send({ error: 'Calendar connection not found' })
    const enabled = account.enabled_products as { calendar?: boolean; contacts?: boolean } | null
    const kept = query.data.part === 'calendar' ? (enabled?.contacts ? 'contacts' : null)
      : query.data.part === 'contacts' ? (enabled?.calendar ? 'calendar' : null) : null
    if (!kept) {
      await integrationAccountService.disconnectAccount(scope.tenantId, scope.userId, 'caldav', account.id)
      return reply.send({ success: true })
    }
    // One transaction, also for a connection that is waiting for a new sign-in.
    await integrationAccountService.keepCaldavProduct(scope.tenantId, scope.userId, account.id, kept)
    return reply.send({ success: true })
  })
}
