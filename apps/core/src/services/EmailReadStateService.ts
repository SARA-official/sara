import * as emailMessageSync from '../db/repositories/emailMessage'
import { randomUUID } from 'node:crypto'
import { sql, type Kysely, type Transaction } from 'kysely'
import type { Queue } from 'bullmq'
import { RetryHandlerOptions } from '@microsoft/microsoft-graph-client'
import { getDatabase, type Database } from '../config/database'
import { resolveTenantConnection } from '../db/connection'
import { OperationError } from '../utils/errors'
import { emailMessageCorrespondencePredicate, emailMessageProviderStateSql } from './MailIdentityService'
import { requireHumanMailOpen, runWithHumanMailOpen } from './mailHumanOpen'
import { getDatabaseTenantContext, runWithDatabaseTenantContext } from './DatabaseTenantContext'
import { getCapturedRuntimeEnvironmentIfPresent, getCapturedRootManagedRuntimeIdentity } from '../config/runtimeEnvironment'
import { integrationAccountService } from './IntegrationAccountService'
import { isOAuthGrantRevoked } from './OAuthReconnectRequired'
import { isTransientProviderSyncError, transientProviderNextRetryAt } from '../heartbeat/backoff'
import { emailIsReadSql, emailFolderRoleSql } from './EmailReadState'
import { auditLogService } from './logging/AuditLogService'
import type { GmailReadStateLabelDiff } from './GmailService'

type ContainerAction = 'archive' | 'trash' | 'restore' | 'move'
type LabelAction = 'label_add' | 'label_remove'
type CommandAction = 'set_read' | 'set_flag' | ContainerAction | LabelAction
type FolderRole = 'inbox' | 'sent' | 'drafts' | 'trash' | 'spam' | 'archive' | 'other'
type ContainerResult = { flags: Record<string, unknown>; raw?: Record<string, unknown>; sourceObjectId?: string;
  locator?: ImapLocator; folderRole: string; evidence: Record<string, unknown> }

type Open = { tenantId: string; userId: string; accountId: string; messageId: string; requestId: string }

// Only the owner tenant's explicitly marked TEST mail may reach provider writes.
const TEST_TENANT = '00000000-0000-4000-8000-000000000001'
const MAX_COMMAND_ATTEMPTS = 4
const COMMAND_LEASE_MS = 120_000
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const IMAP_KEYWORD = /^[^\x00-\x20(){%*"\\\]]{1,128}$/
// Gmail keeps exactly one of these folder labels; the move action swaps it.
const GOOGLE_FOLDER_LABELS = ['INBOX', 'SPAM', 'TRASH', 'SENT']

type ImapLocator = { folder: string; uid: number; uidvalidity: string }
/** Only the locator explicitly stored by ingestion is authority; never infer one from Message-ID. */
function storedImapLocator(raw: unknown): ImapLocator | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const value = raw as Record<string, unknown>
  const positiveUid = (item: unknown): number | null => {
    if (typeof item !== 'number' && !(typeof item === 'string' && /^[1-9][0-9]*$/.test(item))) return null
    const n = Number(item)
    return Number.isSafeInteger(n) && n > 0 && n <= 4294967295 ? n : null
  }
  const uid = positiveUid(value.uid), validity = positiveUid(value.uidvalidity)
  return typeof value.folder === 'string' && value.folder.length > 0 && !value.folder.includes('\0') && uid && validity
    ? { folder: value.folder, uid, uidvalidity: String(validity) } : null
}

function commandConsumerEnabled(): boolean {
  return getCapturedRuntimeEnvironmentIfPresent() === 'demo' &&
    getCapturedRootManagedRuntimeIdentity().processName === 'sara-core-worker-demo'
}

export class EmailReadStateService {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  /** Owner-authorized Demo acceptance rule: active owned Google/Microsoft/IMAP
   * account with case-sensitive account_label LIKE 'TEST%' OR subject LIKE 'TEST%'.
   * Command IDs grant no authority. Ordinary mail in an ordinary account stays held
   * until real-mail read-flag writes are separately authorized by the owner.
   */
  private async admittedTestCommand(command: { id: string; tenant_id: string; user_id: string;
    source_account_id: string; message_id: string; source_provider: string },
    db: Kysely<Database> | Transaction<Database> = this.db): Promise<boolean> {
    if (command.tenant_id !== TEST_TENANT) return false
    if (!['google', 'microsoft', 'imap'].includes(command.source_provider)) return false
    const row = await emailMessageSync.readAdmittedTestCommand(command, db.isTransaction ? db as Transaction<Database> : undefined)
    return Boolean(row)
  }

  /** One owner-scoped projection for the selected-mail status; no provider/locator data escapes. */
  async readState(input: Omit<Open, 'requestId'>) {
    const message = await emailMessageSync.readOwnerMessageState(input)
    if (!message) throw new OperationError('Owner message unavailable.', 'MAILBOX_NOT_FOUND', 404)
    const command = await emailMessageSync.readLatestOwnerCommand(input)
    return { message_id: message.id, is_read: message.is_read,
      command: command ? { ...command, updated_at: command.updated_at.toISOString() } : null }
  }

  /** Existing connector heartbeat discovers durable commands; Redis only carries wake-ups. */
  async enqueueDueCommands(queue: Pick<Queue, 'add'>, workerId: string) {
    const result = { due: 0, enqueued: 0, held: 0, errors: 0 }
    if (!commandConsumerEnabled()) return result
    const tenantContext = { tenantId: TEST_TENANT, userId: null, tenantRole: 'worker', isPlatformAdmin: false }
    // The command RLS remains owner-only: discover actors from their existing account rows first.
    const actors = await runWithDatabaseTenantContext(tenantContext, () => this.db
      .selectFrom('integration_account').select('user_id').distinct()
      .where('tenant_id', '=', TEST_TENANT).execute())
    for (const actor of actors) {
      await runWithDatabaseTenantContext({ ...tenantContext, userId: actor.user_id }, async () => {
        const due = await emailMessageSync.collectEmailMessagePages(after => emailMessageSync.readDueOwnerCommandsPage(TEST_TENANT,actor,after))
        result.due += due.length
        for (const command of due) {
          if (!await this.admittedTestCommand(command)) { result.held++; continue }
          try {
            await queue.add('mail.action_command', {
              tenant_id: command.tenant_id, user_id: command.user_id, account_id: command.source_account_id,
              mail_action_command_id: command.id, worker_id: workerId, origin: 'acceptance',
            }, { jobId: `mail-action-${command.id}-${command.attempt_count}-${command.status}`,
              attempts: 1, removeOnComplete: true, removeOnFail: true })
            result.enqueued++
          } catch { result.errors++ }
        }
      })
    }
    return result
  }

  /** Consume only a stored, human-authorized command in the existing connector worker. */
  async consumeCommand(input: { tenantId: string; userId: string; accountId: string; commandId: string }) {
    const context = getDatabaseTenantContext()
    if (!commandConsumerEnabled() || input.tenantId !== TEST_TENANT ||
        context?.tenantId !== input.tenantId || context.userId !== input.userId || context.tenantRole !== 'worker' ||
        context.canonicalAgentOperation) throw new OperationError('Mail command scope is not admitted.', 'MAIL_ACTION_SCOPE_DENIED', 403)
    const leaseOwner = randomUUID()
    let exhausted = false
    const command = await this.db.transaction().execute(async trx => {
      const row = await emailMessageSync.lockDueOwnerCommand(input,trx)
      if (!row) return null
      if (!await this.admittedTestCommand(row, trx)) throw new OperationError('Mail command scope is not admitted.', 'MAIL_ACTION_SCOPE_DENIED', 403)
      if (row.attempt_count >= MAX_COMMAND_ATTEMPTS) {
        exhausted = true
        await emailMessageSync.exhaustOwnerCommand(input,row,trx)
        return null
      }
      return emailMessageSync.claimOwnerCommand(input,row,leaseOwner,trx)
    })
    if (!command) {
      if (exhausted) console.info('MAIL_ACTION_COMMAND ' + JSON.stringify({ ts: new Date().toISOString(),
        command_id: input.commandId, status: 'failed', last_error_code: 'MAIL_ACTION_ATTEMPTS_EXHAUSTED' }))
      return { status: exhausted ? 'failed' : 'not_claimed' }
    }
    let leaseLost = false
    const renew = async () => {
      const row = await emailMessageSync.renewOwnerCommand(input,command,leaseOwner)
      if (!row) throw new Error('MAIL_ACTION_LEASE_LOST')
    }
    let renewal: Promise<void> = Promise.resolve()
    const timer = setInterval(() => {
      renewal = renewal.then(renew).catch(() => { leaseLost = true })
    }, 30_000)
    timer.unref()
    const human = { tenantId: command.tenant_id, userId: command.user_id, accountId: command.source_account_id,
      messageId: command.message_id, requestId: command.request_id }
    const containerObservation: { result: ContainerResult | null } = { result: null }
    let providerConfirmed = false
    let providerLabelDiff: GmailReadStateLabelDiff | Record<string, unknown> | null = null
    try {
      const message = await emailMessageSync.readCommandMessage(command)
      if (!message || message.source_provider !== command.source_provider || message.source_object_id !== command.source_object_id ||
          !['set_read', 'set_flag', 'archive', 'trash', 'restore', 'move', 'label_add', 'label_remove'].includes(command.action)) throw new OperationError('Mail identity changed.', 'MAIL_ACTION_IDENTITY_CHANGED', 409)
      if (!await this.admittedTestCommand(command)) throw new OperationError('Only the authorized TEST accounts or messages may be written.', 'MAIL_ACTION_TEST_SCOPE_REQUIRED', 403)
      // Refuse missing IMAP identity before looking up a secret or opening a connection.
      let locator = storedImapLocator(command.imap_locator)
      if (command.source_provider === 'imap') {
        const current = storedImapLocator(message.raw)
        if (!locator || !current) throw new OperationError('Stored IMAP identity is incomplete.', 'IMAP_IDENTITY_UNAVAILABLE', 409)
        if (locator.folder !== current.folder || locator.uid !== current.uid || locator.uidvalidity !== current.uidvalidity)
          throw new OperationError('Stored IMAP identity changed after command acceptance.', 'IMAP_IDENTITY_CHANGED', 409)
      }
      const account = (await integrationAccountService.getActiveAccounts(command.tenant_id, command.user_id))
        .find(row => row.id === command.source_account_id && row.provider === command.source_provider)
      if (!account) throw new OperationError('Owner mailbox unavailable.', 'MAILBOX_NOT_FOUND', 404)
      const patch = await runWithHumanMailOpen(human, async () => {
        const beforeWrite = async () => {
          if (leaseLost) throw new Error('MAIL_ACTION_LEASE_LOST')
          await renew()
          if (!await this.admittedTestCommand(command)) throw new OperationError('Mail no longer matches the authorized TEST rule.', 'MAIL_ACTION_TEST_SCOPE_REQUIRED', 403)
          requireHumanMailOpen(human)
        }
        if (command.action === 'set_flag') {
          if (typeof command.params.flagged !== 'boolean')
            throw new OperationError('The stored flag intent is invalid.', 'MAIL_ACTION_PARAMS_INVALID', 409)
          const common = { sourceObjectId: command.source_object_id, flagged: command.params.flagged,
            identity: human, beforeWrite }
          if (command.source_provider === 'google' || command.source_provider === 'microsoft') {
            const accessToken = await integrationAccountService.getValidAccessToken(account)
            const result = command.source_provider === 'google'
              ? await (await import('./mail/adapters/google/keywordActions')).applyGoogleKeywordAction({ ...common, accessToken })
              : await (await import('./mail/adapters/microsoft/keywordActions')).applyMicrosoftKeywordAction({ ...common, accessToken })
            providerLabelDiff = result.evidence
            return result.flags
          }
          const secret = await integrationAccountService.getImapSecret(account.id)
          const { imapMailboxService } = await import('./ImapMailboxService')
          const client = await imapMailboxService.createClient({ host: String(secret.metadata.host),
            port: Number(secret.metadata.port || 993), secure: secret.metadata.secure !== false,
            username: String(secret.metadata.username || account.account_email), password: secret.password })
          try {
            await client.connect()
            const { applyImapKeywordAction } = await import('./mail/adapters/imap/keywordActions')
            const result = await applyImapKeywordAction({ ...common, client, locator: locator! })
            providerLabelDiff = result.evidence
            return result.flags
          } finally { await client.logout().catch(() => client.close()) }
        }
        if (command.action === 'label_add' || command.action === 'label_remove') {
          const label = typeof command.params.label === 'string' ? command.params.label : ''
          if (!label) throw new OperationError('The stored label intent is invalid.', 'MAIL_ACTION_PARAMS_INVALID', 409)
          const common = { sourceObjectId: command.source_object_id, label,
            add: command.action === 'label_add', identity: human, beforeWrite }
          if (command.source_provider === 'google') {
            const labelId = typeof command.params.label_id === 'string' ? command.params.label_id : ''
            if (!labelId) throw new OperationError('The stored label is unknown for this account.', 'MAIL_ACTION_PARAMS_INVALID', 409)
            const { applyGoogleLabelAction } = await import('./mail/adapters/google/labelActions')
            const result = await applyGoogleLabelAction({ ...common, labelId,
              accessToken: await integrationAccountService.getValidAccessToken(account) })
            providerLabelDiff = result.evidence
            return result.flags
          }
          if (command.source_provider === 'microsoft') {
            const { applyMicrosoftLabelAction } = await import('./mail/adapters/microsoft/labelActions')
            const result = await applyMicrosoftLabelAction({ ...common,
              accessToken: await integrationAccountService.getValidAccessToken(account) })
            providerLabelDiff = result.evidence
            return result.flags
          }
          const secret = await integrationAccountService.getImapSecret(account.id)
          const { imapMailboxService } = await import('./ImapMailboxService')
          const client = await imapMailboxService.createClient({ host: String(secret.metadata.host),
            port: Number(secret.metadata.port || 993), secure: secret.metadata.secure !== false,
            username: String(secret.metadata.username || account.account_email), password: secret.password })
          try {
            await client.connect()
            const { applyImapLabelAction } = await import('./mail/adapters/imap/labelActions')
            const result = await applyImapLabelAction({ ...common, client, locator: locator! })
            providerLabelDiff = result.evidence
            return result.flags
          } finally { await client.logout().catch(() => client.close()) }
        }
        if (command.action !== 'set_read') {
          const checkpoint = async (update: { sourceObjectId?: string; locator?: ImapLocator; params?: Record<string, unknown> }) => {
            await renew()
            const nextParams = update.params ? { ...command.params, ...update.params } : command.params
            const previousObjectId = command.source_object_id
            await this.db.transaction().execute(async trx => {
              await emailMessageSync.lockCheckpointMessage(command,trx)
              const changed = await emailMessageSync.checkpointOwnerCommand(command,nextParams,update,leaseOwner,trx)
              if (!changed) throw new Error('MAIL_ACTION_LEASE_LOST')
              if (update.sourceObjectId || update.locator) {
                const messageUpdated = await emailMessageSync.checkpointMessageIdentity(command,update,previousObjectId,trx)
                if (!messageUpdated) throw new Error('MAIL_ACTION_IDENTITY_CHANGED')
                // Already accepted later commands follow this same stored message identity.
                await emailMessageSync.propagateQueuedMessageIdentity(command,update,previousObjectId,trx)
              }
            })
            command.params = nextParams
            if (update.sourceObjectId) command.source_object_id = update.sourceObjectId
            if (update.locator) { command.imap_locator = update.locator; locator = update.locator }
          }
          if (command.action === 'restore' && command.attempt_count === 1) {
            const previous = await emailMessageSync.readPreviousContainerCommand(command)
            if (previous) await checkpoint({ params: Object.fromEntries(Object.entries(previous.params)
              .filter(([key]) => key.startsWith('origin_'))) })
          }
          if (command.source_provider === 'google') {
            if (command.action === 'move') {
              const { applyGoogleMoveAction } = await import('./mail/adapters/google/moveActions')
              containerObservation.result = await applyGoogleMoveAction({
                accessToken: await integrationAccountService.getValidAccessToken(account),
                sourceObjectId: command.source_object_id,
                targetLabelId: typeof command.params.target_container === 'string' ? command.params.target_container : '',
                targetName: typeof command.params.target_name === 'string' ? command.params.target_name : null,
                targetFolderRole: typeof command.params.target_folder_role === 'string' ? command.params.target_folder_role : null,
                params: command.params, identity: human, beforeWrite, checkpoint })
            } else {
              const { applyGoogleContainerAction } = await import('./mail/adapters/google/containerActions')
              containerObservation.result = await applyGoogleContainerAction({ accessToken: await integrationAccountService.getValidAccessToken(account),
                action: command.action as 'archive' | 'trash' | 'restore', sourceObjectId: command.source_object_id,
                params: command.params, identity: human, beforeWrite, checkpoint })
            }
          } else if (command.source_provider === 'microsoft') {
            if (command.action === 'move') {
              const { applyMicrosoftMoveAction } = await import('./mail/adapters/microsoft/moveActions')
              containerObservation.result = await applyMicrosoftMoveAction({
                accessToken: await integrationAccountService.getValidAccessToken(account),
                sourceObjectId: command.source_object_id,
                targetContainerId: typeof command.params.target_container === 'string' ? command.params.target_container : '',
                targetFolderRole: typeof command.params.target_folder_role === 'string' ? command.params.target_folder_role : null,
                params: command.params, identity: human, beforeWrite, checkpoint })
            } else {
              const { applyMicrosoftContainerAction } = await import('./mail/adapters/microsoft/containerActions')
              containerObservation.result = await applyMicrosoftContainerAction({ accessToken: await integrationAccountService.getValidAccessToken(account),
                action: command.action as 'archive' | 'trash' | 'restore', sourceObjectId: command.source_object_id,
                params: command.params, identity: human, beforeWrite, checkpoint })
            }
          } else {
            const secret = await integrationAccountService.getImapSecret(account.id)
            const { imapMailboxService } = await import('./ImapMailboxService')
            const { applyImapContainerAction } = await import('./mail/adapters/imap/containerActions')
            const client = await imapMailboxService.createClient({ host: String(secret.metadata.host),
              port: Number(secret.metadata.port || 993), secure: secret.metadata.secure !== false,
              username: String(secret.metadata.username || account.account_email), password: secret.password })
            try {
              await client.connect()
              const { applyImapMoveAction } = await import('./mail/adapters/imap/moveActions')
              containerObservation.result = command.action === 'move'
                ? await applyImapMoveAction({ client, locator: locator!,
                  targetPath: typeof command.params.target_path === 'string' ? command.params.target_path : '',
                  targetFolderRole: typeof command.params.target_folder_role === 'string' ? command.params.target_folder_role : null,
                  params: command.params, identity: human, beforeWrite, checkpoint })
                : await applyImapContainerAction({ client, action: command.action as 'archive' | 'trash' | 'restore', locator: locator!,
                  params: command.params, identity: human, beforeWrite, checkpoint })
            } finally { await client.logout().catch(() => client.close()) }
          }
          providerLabelDiff = containerObservation.result.evidence
          return containerObservation.result.flags
        }
        if (command.source_provider === 'google') {
          const token = await integrationAccountService.getValidAccessToken(account)
          const { GmailService } = await import('./GmailService')
          const result = await new GmailService().markMessageRead(token, command.source_object_id, human, command.desired_is_read!, beforeWrite)
          providerLabelDiff = result.labelDiff
          // Keep observation evidence in the command journal, not in provider flags.
          return { labels: result.labels }
        }
        if (command.source_provider === 'microsoft') {
          const token = await integrationAccountService.getValidAccessToken(account)
          const { createMicrosoftGraphClient } = await import('./MicrosoftEmailService')
          const client = createMicrosoftGraphClient(token)
          const path = `/me/messages/${encodeURIComponent(command.source_object_id)}`
          const before = await client.api(path).select('id,isRead,parentFolderId,categories').get()
          const beforeAt = new Date().toISOString()
          const snapshot = (row: Record<string, any>) => ({
            isRead: typeof row.isRead === 'boolean' ? row.isRead : null,
            parentFolderId: typeof row.parentFolderId === 'string' ? row.parentFolderId : null,
            categories: Array.isArray(row.categories) ? [...new Set<string>(row.categories)].sort() : null,
          })
          const beforeState = snapshot(before)
          const requestBody = { isRead: command.desired_is_read }
          const correlation = { command_id: command.id, account_id: command.source_account_id,
            message_id: command.message_id, request_id: command.request_id }
          await beforeWrite()
          console.info('MAIL_ACTION_GRAPH_PATCH ' + JSON.stringify({ ts: new Date().toISOString(),
            phase: 'request', ...correlation, method: 'PATCH', endpoint: '/me/messages/{id}',
            request_body: requestBody, before: beforeState }))
          // Ledger owns mutation retries; disable the SDK's second retry owner for this request.
          await client.api(path).middlewareOptions([new RetryHandlerOptions(0, 0)]).patch(requestBody)
          const actual = await client.api(path).select('id,isRead,parentFolderId,categories').get()
          const afterState = snapshot(actual)
          const changed = (['isRead', 'parentFolderId', 'categories'] as const)
            .filter(key => JSON.stringify(beforeState[key]) !== JSON.stringify(afterState[key]))
          const complete = Object.values(beforeState).every(value => value !== null)
            && Object.values(afterState).every(value => value !== null)
          providerLabelDiff = { provider: 'microsoft', method: 'PATCH', endpoint: '/me/messages/{id}',
            request_body: requestBody, before: beforeState, after: afterState, changed_fields: changed,
            only_is_read_changed: complete ? changed.every(key => key === 'isRead') : null,
            observed_before_at: beforeAt, observed_after_at: new Date().toISOString() }
          console.info('MAIL_ACTION_GRAPH_PATCH ' + JSON.stringify({ ts: new Date().toISOString(),
            phase: actual.isRead === command.desired_is_read ? 'confirmed' : 'readback_mismatch',
            ...correlation, provider_label_diff: providerLabelDiff }))
          if (actual.isRead !== command.desired_is_read) throw new Error('MAIL_ACTION_READBACK_MISMATCH')
          return { isRead: actual.isRead }
        }
        const secret = await integrationAccountService.getImapSecret(account.id)
        const { imapMailboxService } = await import('./ImapMailboxService')
        const client = await imapMailboxService.createClient({ host: String(secret.metadata.host),
          port: Number(secret.metadata.port || 993), secure: secret.metadata.secure !== false,
          username: String(secret.metadata.username || account.account_email), password: secret.password })
        try {
          await client.connect()
          const lock = await client.getMailboxLock(String(locator!.folder), { readOnly: false })
          try {
            if (!client.mailbox || String(client.mailbox.uidValidity) !== String(locator!.uidvalidity))
              throw new OperationError('IMAP UID validity changed.', 'IMAP_IDENTITY_CHANGED', 409)
            const uid = Number(locator!.uid)
            const before = await client.fetchOne(uid, { uid: true, flags: true }, { uid: true })
            if (!before) throw new OperationError('Provider message is unavailable.', 'MAIL_NOT_FOUND', 404)
            const beforeAt = new Date().toISOString()
            const beforeFlags = before.flags ? [...before.flags].sort() : null
            const seenFlag = '\\Seen'
            // ImapFlow STORE uses +FLAGS/-FLAGS (not replacement FLAGS or .SILENT).
            const request = { command: 'UID STORE', uid,
              operation: command.desired_is_read ? '+FLAGS' : '-FLAGS', flags: [seenFlag] }
            const correlation = { command_id: command.id, account_id: command.source_account_id,
              message_id: command.message_id, request_id: command.request_id,
              folder: locator!.folder, uidvalidity: locator!.uidvalidity }
            await beforeWrite()
            console.info('MAIL_ACTION_IMAP_STORE ' + JSON.stringify({ ts: new Date().toISOString(),
              phase: 'request', ...correlation, request, before_flags: beforeFlags }))
            const stored = command.desired_is_read
              ? await client.messageFlagsAdd(uid, request.flags, { uid: true })
              : await client.messageFlagsRemove(uid, request.flags, { uid: true })
            const actual = await client.fetchOne(uid, { uid: true, flags: true }, { uid: true })
            const afterFlags = actual && actual.flags ? [...actual.flags].sort() : null
            const added = beforeFlags && afterFlags ? afterFlags.filter(flag => !beforeFlags.includes(flag)) : null
            const removed = beforeFlags && afterFlags ? beforeFlags.filter(flag => !afterFlags.includes(flag)) : null
            providerLabelDiff = { provider: 'imap', request, store_result: stored,
              folder: locator!.folder, uidvalidity: locator!.uidvalidity,
              before_flags: beforeFlags, after_flags: afterFlags, added_flags: added, removed_flags: removed,
              only_seen_changed: added && removed ? [...added, ...removed].every(flag => flag === seenFlag) : null,
              observed_before_at: beforeAt, observed_after_at: new Date().toISOString() }
            console.info('MAIL_ACTION_IMAP_STORE ' + JSON.stringify({ ts: new Date().toISOString(),
              phase: actual && actual.flags?.has(seenFlag) === command.desired_is_read ? 'confirmed' : 'readback_mismatch',
              ...correlation, provider_label_diff: providerLabelDiff }))
            if (!actual || actual.flags?.has(seenFlag) !== command.desired_is_read) throw new Error('MAIL_ACTION_READBACK_MISMATCH')
            return { seen: command.desired_is_read }
          } finally { lock.release() }
        } finally { await client.logout().catch(() => client.close()) }
      })
      providerConfirmed = true
      await renewal
      if (leaseLost) throw new Error('MAIL_ACTION_LEASE_LOST')
      await this.db.transaction().execute(async trx => {
        await emailMessageSync.lockSettlementMessage(command,trx)
        const settled = await emailMessageSync.settleOwnerCommand(command,leaseOwner,trx)
        if (!settled) throw new Error('MAIL_ACTION_LEASE_LOST')
        const updated = await emailMessageSync.settleOwnerMessage(command,containerObservation,patch,trx)
        if (!updated) throw new Error('MAIL_ACTION_IDENTITY_CHANGED')
        await auditLogService.logMutation(trx, { tenantId: command.tenant_id, actorType: 'user',
          actorId: command.user_id, traceId: command.request_id, source: 'email.action_consumer' }, {
          action: 'update', entityType: 'email_action_command', entityId: command.id,
          revisions: [{ tableName: 'email_action_command', recordPk: command.id, op: 'U',
            before: { status: 'processing' }, after: { status: 'succeeded', attempt_count: command.attempt_count,
              ...(providerLabelDiff ? { provider_label_diff: providerLabelDiff } : {}) } }],
        })
      })
      console.info('MAIL_ACTION_COMMAND ' + JSON.stringify({ ts: new Date().toISOString(), command_id: command.id,
        account_id: command.source_account_id, provider: command.source_provider, status: 'succeeded', attempt: command.attempt_count,
        ...(providerLabelDiff ? { provider_label_diff: providerLabelDiff } : {}) }))
      return { status: 'succeeded' }
    } catch (error) {
      await renewal
      const e = (error && typeof error === 'object' ? error : { message: String(error) }) as { code?: unknown; statusCode?: unknown; status?: unknown; response?: { status?: unknown }; message?: unknown }
      const http = Number(e.statusCode ?? e.status ?? e.response?.status ?? e.code)
      const credential = isOAuthGrantRevoked(error) || http === 401 || (http === 403 && !(error instanceof OperationError))
      const normalized = new Error(`${typeof e.message === 'string' ? e.message : ''} ${Number.isFinite(http) ? `HTTP ${http}` : ''} ${typeof e.code === 'string' ? e.code : ''}`)
      const retry = !credential && command.attempt_count < MAX_COMMAND_ATTEMPTS &&
        (providerConfirmed || leaseLost || e.message === 'MAIL_ACTION_LEASE_LOST' ||
          isTransientProviderSyncError(normalized) || e.message === 'MAIL_ACTION_READBACK_MISMATCH')
      const code = providerConfirmed ? 'MAIL_ACTION_SETTLEMENT_FAILED' : credential ? 'OAUTH_RECONNECT_REQUIRED' : error instanceof OperationError ? error.code :
        Number.isFinite(http) ? `MAIL_ACTION_HTTP_${http}` : e.message === 'MAIL_ACTION_READBACK_MISMATCH'
          ? 'MAIL_ACTION_READBACK_MISMATCH' : leaseLost || e.message === 'MAIL_ACTION_LEASE_LOST'
            ? 'MAIL_ACTION_LEASE_LOST' : isTransientProviderSyncError(normalized) ? 'MAIL_ACTION_TRANSIENT' : 'MAIL_ACTION_PROVIDER_ERROR'
      const status = retry ? 'queued' as const : 'failed' as const
      const changed = await emailMessageSync.recordOwnerCommandFailure(command,status,code,retry,leaseOwner)
      console.info('MAIL_ACTION_COMMAND ' + JSON.stringify({ ts: new Date().toISOString(), command_id: command.id,
        account_id: command.source_account_id, provider: command.source_provider,
        status: changed ? status : 'lease_lost', attempt: command.attempt_count, last_error_code: code }))
      return { status: changed ? status : 'lease_lost' }
    } finally {
      clearInterval(timer)
      await renewal
    }
  }

  /** One authenticated human action records intent; provider execution never runs in this request. */
  async open(input: Open) { return this.storeCommand(input, 'set_read', true) }

  async action(input: Open, action: CommandAction, desired?: boolean, request?: Record<string, unknown>) {
    return this.storeCommand(input, action, desired, request)
  }

  private async storeCommand(input: Open, action: CommandAction, desired?: boolean, request?: Record<string, unknown>) {
    requireHumanMailOpen(input)
    if ((action === 'set_read' || action === 'set_flag') && typeof desired !== 'boolean')
      throw new OperationError('A mail flag intent must be boolean.', 'MAIL_ACTION_PARAMS_INVALID', 400)
    if (action === 'move' && !UUID.test(typeof request?.external_container === 'string' ? request.external_container : ''))
      throw new OperationError('A destination folder is required.', 'MAIL_ACTION_PARAMS_INVALID', 400)
    const label = typeof request?.label === 'string' ? request.label.trim() : ''
    if ((action === 'label_add' || action === 'label_remove') &&
        (!label || label.length > 128 || /[\u0000-\u001f\u007f]/.test(label)))
      throw new OperationError('A label name is required.', 'MAIL_ACTION_PARAMS_INVALID', 400)
    return this.db.transaction().execute(async trx => {
      const row = await emailMessageSync.lockOwnedActionMessage(input,trx)
      if (!row || !['google', 'microsoft', 'imap'].includes(row.source_provider)) {
        throw new OperationError('Message or writable owner mailbox is unavailable.', 'MAILBOX_NOT_FOUND', 404)
      }
      const existing = await emailMessageSync.readOwnerCommandRequest(input,trx)
      if (!existing && action !== 'restore' && (row.provider_state === 'deleted' || row.effective_folder_role === 'trash'))
        throw new OperationError('Only restore is available for this message.', 'MAILBOX_NOT_FOUND', 404)
      requireHumanMailOpen(input)
      const locator = row.source_provider === 'imap' ? storedImapLocator(row.raw) : null
      const missingLocator = row.source_provider === 'imap' && !locator
      let params: Record<string, unknown> = action === 'set_read' ? {} : action === 'set_flag' ? { flagged: desired } :
        action === 'label_add' || action === 'label_remove' ? { label } : {
        origin_folder_role: row.effective_folder_role ?? row.folder_role ?? 'inbox',
        ...(locator ? { origin_folder: locator.folder } : {}),
      }
      if (action === 'restore') {
        const origin = await emailMessageSync.readRestoreOriginCommand(input,trx)
        params = origin ? Object.fromEntries(Object.entries(origin.params).filter(([key]) => key.startsWith('origin_'))) : { origin_folder_role: 'inbox' }
      }
      if (action === 'move') params = { ...params, ...await this.readMoveTarget(trx, input, row,
        String(request!.external_container)) }
      if (action === 'label_add' || action === 'label_remove') {
        if (row.source_provider === 'google') {
          // Gmail labels are sent by name from the stored label containers; the provider id is durable.
          const stored = await trx.selectFrom('external_container')
            .select(['source_container_id', 'name'])
            .where('tenant_id', '=', input.tenantId).where('user_id', '=', input.userId)
            .where('source_account_id', '=', input.accountId).where('source_provider', '=', 'google')
            .where('product', '=', 'mail').where('container_type', '=', 'label')
            .where('deleted_at', 'is', null).where('name', '=', label)
            .executeTakeFirst()
          if (!stored) throw new OperationError('This label is not stored for the account.', 'MAIL_ACTION_LABEL_UNKNOWN', 409)
          params = { label, label_id: stored.source_container_id }
        } else if (row.source_provider === 'imap') {
          if (!IMAP_KEYWORD.test(label))
            throw new OperationError('The label is not a valid IMAP keyword.', 'MAIL_ACTION_PARAMS_INVALID', 400)
        }
      }
      const inserted = await emailMessageSync.insertOwnerCommand(input,row,action,desired,params,locator,missingLocator,trx)
      const command = inserted ?? await emailMessageSync.readStoredOwnerCommand(input,trx)
      if (command.source_account_id !== input.accountId || command.message_id !== input.messageId ||
          command.action !== action || (action === 'set_read' && command.desired_is_read !== desired) ||
          (action === 'set_flag' && command.params.flagged !== desired) ||
          (action === 'move' && command.params.target_container !== params.target_container) ||
          ((action === 'label_add' || action === 'label_remove') && command.params.label !== params.label)) {
        throw new OperationError('Request ID belongs to a different mail action.', 'MAIL_ACTION_REQUEST_CONFLICT', 409)
      }
      if (inserted) {
        await auditLogService.logMutation(trx, {
          tenantId: input.tenantId, actorType: 'user', actorId: input.userId,
          traceId: input.requestId, source: action === 'set_read' && desired === true ? 'email.human_open' : 'email.human_action',
        }, {
          action: 'create', entityType: 'email_action_command', entityId: command.id,
          revisions: [{ tableName: 'email_action_command', recordPk: command.id, op: 'I',
            after: { message_id: input.messageId, source_account_id: input.accountId,
              action, desired_is_read: command.desired_is_read, params: command.params, status: command.status,
              imap_locator: command.imap_locator, last_error_code: command.last_error_code } }],
        })
      }
      // Queued intent is the local read projection; provider flags remain honest until confirmed.
      return { message_id: input.messageId, action, is_read: action !== 'set_read' ? row.is_read : command.status === 'failed' || command.status === 'cancelled' ? row.is_read : command.desired_is_read,
        command_id: command.id, request_id: command.request_id, command_status: command.status,
        last_error_code: command.last_error_code, updated_at: command.updated_at.toISOString(),
        provider_write: command.status === 'succeeded' ? 'confirmed' as const :
          command.status === 'failed' || command.status === 'cancelled' ? 'failed' as const : 'queued' as const }
    })
  }

  /** The move destination is one stored container of this account, never a free provider path. */
  private async readMoveTarget(trx: Transaction<Database>, input: Open,
    row: { source_provider: string; effective_folder_role?: string | null; folder_role?: string | null },
    containerId: string) {
    const provider = row.source_provider as 'google' | 'microsoft' | 'imap'
    const base = trx.selectFrom('external_container')
      .select(['id', 'source_container_id', 'name', 'attributes'])
      .where('tenant_id', '=', input.tenantId).where('user_id', '=', input.userId)
      .where('source_account_id', '=', input.accountId)
      .where('source_provider', '=', provider)
      .where('product', '=', 'mail').where('deleted_at', 'is', null)
      .where('id', '=', containerId)
    const container = provider === 'google'
      ? await base.where('container_type', '=', 'label').executeTakeFirst()
      : await base.where('container_type', '=', 'folder').executeTakeFirst()
    if (!container) throw new OperationError('The destination folder is not stored for the account.',
      'MAIL_ACTION_TARGET_UNKNOWN', 409)
    if (provider === 'google' && !GOOGLE_FOLDER_LABELS.includes(container.source_container_id))
      throw new OperationError('The destination is not a Gmail folder.', 'MAIL_ACTION_TARGET_UNKNOWN', 409)
    const attributes = container.attributes && typeof container.attributes === 'object'
      ? container.attributes as Record<string, unknown> : {}
    const path = typeof attributes.path === 'string' && attributes.path ? attributes.path : container.source_container_id
    return { external_container: container.id, target_container: container.source_container_id,
      target_path: path, target_name: container.name,
      target_folder_role: typeof attributes.role === 'string' ? attributes.role : null }
  }

  /** Move targets and label choices of one account; provider label reads happen only on request. */
  async readActionOptions(input: Omit<Open, 'requestId'> & { includeLabels: boolean }) {
    const db = resolveTenantConnection(input.tenantId)
    const message = await db.selectFrom('email_message')
      .select(['source_provider', 'source_account_id', 'raw', 'provider_flags', 'folder_role'])
      .where('tenant_id', '=', input.tenantId).where('user_id', '=', input.userId)
      .where('source_account_id', '=', input.accountId).where('id', '=', input.messageId)
      .where('deleted_at', 'is', null).executeTakeFirst()
    if (!message) throw new OperationError('Owner message unavailable.', 'MAILBOX_NOT_FOUND', 404)
    const provider = message.source_provider
    if (!['google', 'microsoft', 'imap'].includes(provider))
      throw new OperationError('This mailbox does not accept mail actions.', 'MAIL_ACTION_UNAVAILABLE', 409)
    const rows = await db.selectFrom('external_container')
      .select(['id', 'source_container_id', 'name', 'attributes'])
      .where('tenant_id', '=', input.tenantId).where('user_id', '=', input.userId)
      .where('source_account_id', '=', input.accountId)
      .where('source_provider', '=', provider as 'google' | 'microsoft' | 'imap')
      .where('product', '=', 'mail').where('deleted_at', 'is', null)
      .where('container_type', '=', provider === 'google' ? 'label' : 'folder')
      .orderBy('name').execute()
    const attributesOf = (row: { attributes: Record<string, any> }) =>
      row.attributes && typeof row.attributes === 'object' ? row.attributes as Record<string, unknown> : {}
    const moveTargets = rows
      .filter(row => provider === 'google'
        ? GOOGLE_FOLDER_LABELS.includes(row.source_container_id)
        : attributesOf(row).selectable !== false)
      .map(row => ({ id: row.id, name: row.name,
        role: typeof attributesOf(row).role === 'string' ? String(attributesOf(row).role) : null }))
    const flags = message.provider_flags as { labels?: string[]; categories?: string[] } | null
    const raw = {
      ...(message.raw && typeof message.raw === 'object' ? message.raw : {}),
      ...(Array.isArray(flags?.labels) ? { labelIds: flags.labels } : {}),
      ...(Array.isArray(flags?.categories) ? { categories: flags.categories } : {}),
    }
    const active = this.readActiveLabels(provider, raw, rows)
    let labels: { available: boolean; reason: string | null; items: { name: string; active: boolean }[] } =
      { available: true, reason: null, items: [] }
    if (provider === 'google') {
      labels.items = rows.filter(row => attributesOf(row).type === 'user')
        .map(row => ({ name: row.name, active: active.has(row.name) }))
    } else if (provider === 'microsoft' && input.includeLabels) {
      labels.items = (await this.readMicrosoftCategories(input.tenantId, input.userId, input.accountId))
        .map(name => ({ name, active: active.has(name) }))
    } else if (provider === 'imap' && input.includeLabels) {
      labels = await this.readImapLabelOptions(input, message)
    }
    return { message_id: input.messageId, provider, move_targets: moveTargets, labels }
  }

  private readActiveLabels(provider: string, raw: unknown,
    rows: { source_container_id: string; name: string }[]): Set<string> {
    const value = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {}
    if (provider === 'google') {
      const ids = Array.isArray(value.labelIds) ? value.labelIds.filter((id): id is string => typeof id === 'string') : []
      return new Set(rows.filter(row => ids.includes(row.source_container_id)).map(row => row.name))
    }
    if (provider === 'microsoft')
      return new Set(Array.isArray(value.categories) ? value.categories.filter((name): name is string => typeof name === 'string') : [])
    const flags = Array.isArray(value.flags) ? value.flags.filter((flag): flag is string => typeof flag === 'string') : []
    return new Set(flags.filter(flag => !flag.startsWith('\\')))
  }

  /** Microsoft categories live at the mailbox, not in a shared store; one cheap read on demand. */
  private async readMicrosoftCategories(tenantId: string, userId: string, accountId: string): Promise<string[]> {
    const account = (await integrationAccountService.getActiveAccounts(tenantId, userId))
      .find(row => row.id === accountId && row.provider === 'microsoft')
    if (!account) throw new OperationError('Owner mailbox unavailable.', 'MAILBOX_NOT_FOUND', 404)
    const { createMicrosoftGraphClient } = await import('./MicrosoftEmailService')
    const client = createMicrosoftGraphClient(await integrationAccountService.getValidAccessToken(account))
    const names: string[] = []
    let next: string | undefined = '/me/outlook/masterCategories'
    while (next) {
      const page = await client.api(next).get()
      for (const row of page.value) names.push(row.displayName)
      next = page['@odata.nextLink']
    }
    return names
  }

  /** IMAP keywords exist only where the selected mailbox advertises PERMANENTFLAGS \\*. */
  private async readImapLabelOptions(input: Omit<Open, 'requestId'>, message: { raw: unknown }) {
    const account = (await integrationAccountService.getActiveAccounts(input.tenantId, input.userId))
      .find(row => row.id === input.accountId && row.provider === 'imap')
    const locator = storedImapLocator(message.raw)
    if (!account || !locator)
      return { available: false, reason: 'IMAP_IDENTITY_UNAVAILABLE', items: [] }
    const secret = await integrationAccountService.getImapSecret(account.id)
    const { imapMailboxService } = await import('./ImapMailboxService')
    const client = await imapMailboxService.createClient({ host: String(secret.metadata.host),
      port: Number(secret.metadata.port || 993), secure: secret.metadata.secure !== false,
      username: String(secret.metadata.username || account.account_email), password: secret.password })
    try {
      await client.connect()
      const lock = await client.getMailboxLock(locator.folder, { readOnly: true })
      try {
        const mailbox = client.mailbox
        if (!mailbox || String(mailbox.uidValidity) !== locator.uidvalidity)
          return { available: false, reason: 'IMAP_IDENTITY_UNAVAILABLE', items: [] }
        const permanent = new Set(mailbox.permanentFlags)
        if (!permanent.has('\\*'))
          return { available: false, reason: 'IMAP_KEYWORDS_UNAVAILABLE', items: [] }
        const row = await client.fetchOne(locator.uid, { uid: true, flags: true }, { uid: true })
        if (!row || row.uid !== locator.uid || !row.flags)
          return { available: false, reason: 'IMAP_IDENTITY_UNAVAILABLE', items: [] }
        const active = row.flags
        const keywords = new Set([...mailbox.flags, ...permanent, ...active].filter(flag => IMAP_KEYWORD.test(flag)))
        return { available: true, reason: null,
          items: [...keywords].sort().map(name => ({ name, active: active.has(name) })) }
      } finally { lock.release() }
    } finally { await client.logout().catch(() => client.close()) }
  }
}
export const emailReadStateService = new EmailReadStateService()
