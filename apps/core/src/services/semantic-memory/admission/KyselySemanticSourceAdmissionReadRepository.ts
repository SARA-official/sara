import { chatObjectThread } from '../../../db/repositories/chatObjectThread'
import { readOncePerSnapshot, snapshotReadKey } from '../../atomic-units/snapshotReadOnce'
import { OwnerFormSourceAdapter, OWNER_FORM_OBJECT_TYPE } from '../../atomic-units/OwnerFormSourceAdapter'
import { emailMessageCorrespondencePredicate, emailMessageProviderStateSql } from '../../MailIdentityService'
import { mailboxReadSourcePredicate } from '../../MailboxReadAccess'
import { sql, type Kysely } from 'kysely'

import { OperationError } from '../../../utils/errors'
import type { Database } from '../../../config/database'
import type { SemanticSourceAdmissionDatabase } from './SemanticSourceAdmissionRuleContracts'
import { SemanticSourceAdmissionRuleService } from './SemanticSourceAdmissionRuleService'
import type {
  SemanticSourceAdmissionChatSnapshot,
  SemanticSourceAdmissionEmailFamily,
  SemanticSourceAdmissionEmailSnapshot,
  SemanticSourceAdmissionReadRepository,
} from './SemanticSourceAdmissionReadContracts'

const objectSnapshotColumns = [
  'id', 'object_type', 'object_id', 'source_version', 'source_hash',
  'visibility_scope', 'deleted_at', 'no_ai_usage', 'owner_user_id',
  'source_provider', 'source_account_id', 'updated_at',
  sql<string | null>`object_ref.privacy_flags ->> 'ai_context_enabled'`.as('ai_context_enabled'),
  sql<string | null>`object_ref.work_capture_owner_id`.as('work_capture_owner_id'),
] as const

/** One exact object population, reusable only inside the caller's registered read snapshot. */
export function readSourceAdmissionObjectSnapshots(
  db: Kysely<Database>, tenantId: string, objectRefIds: readonly string[]
) {
  const ids = [...new Set(objectRefIds.map(id => id.toLowerCase()))].sort()
  return readOncePerSnapshot(db, snapshotReadKey('sourceAdmission.objects', { tenantId, ids }), async () => {
    if (!ids.length) return []
    return db.selectFrom('object_ref').select(objectSnapshotColumns)
      .where('tenant_id', '=', tenantId).where(sql<boolean>`id = ANY(${ids}::uuid[])`).execute()
  })
}

/** Which of these private chat objects belong to a chat that was opened to the workspace later. Asked only when a
 * reader meets private objects of somebody else, so ordinary use never pays for it. */
export async function readOpenedChatObjects(db: Kysely<Database>, tenantId: string, objectRefIds: readonly string[]): Promise<ReadonlySet<string>> {
  if (!objectRefIds.length) return new Set()
  const ids = [...new Set(objectRefIds.map(id => id.toLowerCase()))].sort()
  const { rows } = await sql<{ id: string }>`
    SELECT ref.id FROM public.object_ref ref
    ${chatObjectThread}
    WHERE ref.tenant_id = ${tenantId}::uuid AND ref.id = ANY(${ids}::uuid[])
      AND thread.visibility = 'tenant'
      AND ref.object_type IN ('chat_thread', 'chat_message', 'chat_turn', 'chat_run')`.execute(db)
  return new Set(rows.map(row => row.id.toLowerCase()))
}

export type AdmissionObjectRow = Omit<Awaited<ReturnType<typeof readSourceAdmissionObjectSnapshots>>[number], 'updated_at'>

export function admissionObjectSnapshot(row: AdmissionObjectRow) {
  return {
    objectRefId: row.id,
    objectType: row.object_type,
    objectId: row.object_id,
    sourceVersion: String(row.source_version),
    sourceHash: row.source_hash.toLowerCase(),
    visibilityScope: row.visibility_scope,
    deleted: row.deleted_at !== null,
    noAiUsage: row.no_ai_usage,
    ownerUserId: row.owner_user_id,
    aiContextEnabled: row.ai_context_enabled === null ? null : row.ai_context_enabled === 'true',
    workCaptureOwnerId: row.work_capture_owner_id,
    sourceProvider: row.source_provider,
    sourceAccountId: row.source_account_id,
  }
}

const chatSnapshotColumns = [
  'chat_messages.role', 'chat_messages.ai_context_enabled', 'chat_messages.created_at',
  'chat_threads.owner_user_id',
  sql<boolean>`chat_messages.deleted_at IS NOT NULL`.as('deleted'),
] as const

export function createKyselySemanticSourceAdmissionReadRepository(
  db: Kysely<Database>,
  batch?: {
    tenantId: string
    objectRefIds: readonly string[]
    programLineage?: readonly unknown[]
    wakeMessageIds?: readonly string[]
  }
): SemanticSourceAdmissionReadRepository {
  const ruleService = new SemanticSourceAdmissionRuleService(
    db as unknown as Kysely<SemanticSourceAdmissionDatabase>
  )
  // A direct read already knows its complete lineage. Batch that exact population on the
  // caller's transaction. Only snapshot-bound source projections can cross batches.
  const loadBatch = async () => {
    if (!batch!.objectRefIds.length) return { objects: new Map(), chats: new Map(), emails: new Map() }
    const objects = readSourceAdmissionObjectSnapshots(db, batch!.tenantId, batch!.objectRefIds)
      .then(rows => new Map(rows.map(row => [row.id, row])))
    const chats = objects.then(async rows => {
      const ids = [...rows.values()].filter(row => row.object_type === 'chat_message').map(row => row.object_id)
      if (!ids.length) return new Map<string, SemanticSourceAdmissionChatSnapshot>()
      const messages = await db.selectFrom('chat_messages')
        .innerJoin('chat_threads', 'chat_threads.id', 'chat_messages.thread_id')
        .select('chat_messages.id')
        .select(chatSnapshotColumns)
        .where('chat_threads.tenant_id', '=', batch!.tenantId).where(sql<boolean>`chat_messages.id = ANY(${ids}::uuid[])`)
        .execute()
      return new Map(messages.map(row => [row.id, chatSnapshot(row)]))
    })
    const emails = objects.then(rows => readEmailMessageSnapshots(db, batch!.tenantId,
      [...rows.values()].filter(row => row.object_type === 'email_message')
        .map(row => ({ objectRefId: row.id, objectId: row.object_id }))))
    const [objectRows, chatRows, emailRows] = await Promise.all([objects, chats, emails])
    return { objects: objectRows, chats: chatRows, emails: emailRows }
  }
  let snapshot: ReturnType<typeof loadBatch> | undefined
  const currentBatch = () => snapshot ??= loadBatch()
  let rules: ReturnType<SemanticSourceAdmissionRuleService['readCurrentForTenant']> | undefined
  let threadOwners: Promise<Map<string, string>> | undefined

  const loadThreadOwners = async () => {
    const objects = (await currentBatch()).objects
    const ids = [...new Set([...objects.values()]
      .filter(row => row.object_type === 'chat_thread').map(row => row.object_id))]
    if (!ids.length) return new Map()
    const threads = await db.selectFrom('chat_threads')
      .select(['id', 'owner_user_id'])
      .where('tenant_id', '=', batch!.tenantId)
      .where(sql<boolean>`id = ANY(${ids}::uuid[])`)
      .execute()
    return new Map(threads.map(thread => [thread.id, thread.owner_user_id]))
  }

  let programs: ReturnType<typeof import('../../../ai-employees/canonical/runtime/chatMemoryPassWire').createProgramLineageReader> | undefined
  const wakePages = new Map<string, Promise<Map<string, string>>>()
  const loadWakeQuotes = async (tenantId: string, userId: string, ids: string[]) => {
    const texts = new Map<string, string>()
    if (!ids.length) return texts
    const { readableChatMemoryMessages } = await import('../../../db/repositories/atomicUnitContext')
    const messages = await readableChatMemoryMessages(db, { tenantId, userId }, ids)
      .where('thread.owner_user_id', '=', userId)
      .where('thread.visibility', '=', 'private')
      .where('thread.is_archived', '=', false)
      .where('message.role', '=', 'system')
      .where('message.semantic_type', '=', 'system_notice')
      .where('message.message_key', '=', 'chat.runtime.proactiveWake')
      .where(sql<boolean>`NOT EXISTS (
        SELECT 1 FROM object_ref withheld WHERE withheld.tenant_id=thread.tenant_id
          AND ((withheld.object_type='chat_thread' AND withheld.object_id=thread.id)
            OR (withheld.object_type='chat_turn' AND withheld.object_id=message.chat_turn_id)
            OR (withheld.object_type='chat_message' AND withheld.object_id=message.id))
          AND (withheld.no_ai_usage OR withheld.deleted_at IS NOT NULL OR withheld.visibility_scope IN ('restricted','audit_only'))
      )`)
      .select(['thread.id as thread_id', 'message.id']).execute()
    const { proactiveWakeDisclosurePage } = await import('../../ProactivePolicy')
    const byThread = new Map<string, string[]>()
    for (const row of messages) {
      const group = byThread.get(row.thread_id) ?? []
      group.push(row.id)
      byThread.set(row.thread_id, group)
    }
    for (const [thread, messageIds] of byThread) {
      try {
        const current = await proactiveWakeDisclosurePage(db, tenantId, thread, userId, messageIds)
        for (const [id, text] of current) texts.set(id, text)
      } catch (error) {
        if (!(error instanceof OperationError && ['NOT_FOUND', 'PROACTIVE_BINDING_INVALID'].includes(error.code))) throw error
      }
    }
    return texts
  }
  // Exact hydration batches can overlap inside the same read-only snapshot. A message
  // has one thread in that snapshot. Share only its disclosed text, never a span verdict.
  const readWakePage = async (tenantId: string, userId: string, ids: readonly string[]) => {
    const byMessage = await readOncePerSnapshot(db, snapshotReadKey('wake.disclosedText', [tenantId, userId]),
      async () => new Map<string, ReturnType<typeof loadWakeQuotes>>())
    const unique = [...new Set(ids)]
    const missing = unique.filter(id => !byMessage.has(id))
    if (missing.length) {
      const page = loadWakeQuotes(tenantId, userId, missing).catch(error => {
        for (const id of missing) byMessage.delete(id)
        throw error
      })
      for (const id of missing) byMessage.set(id, page)
    }
    const pages = new Set(unique.map(id => byMessage.get(id)!))
    const result = new Map<string, string>()
    const requested = new Set(unique)
    for (const page of await Promise.all(pages)) {
      for (const [id, text] of page) if (requested.has(id)) result.set(id, text)
    }
    return result
  }
  const forms = new OwnerFormSourceAdapter(db)
  const loadForms = async () => forms.readMany(batch!.tenantId, [...(await currentBatch()).objects.values()]
    .filter(row => row.object_type === OWNER_FORM_OBJECT_TYPE).map(row => row.id))
  let formPage: ReturnType<typeof loadForms> | undefined
  const loadThreads = async () => readEmailThreadSnapshots(db, batch!.tenantId,
    [...(await currentBatch()).objects.values()].filter(row => row.object_type === 'email_thread')
      .map(row => ({ objectId: row.object_id, objectRefId: row.id })))
  let mailThreads: ReturnType<typeof loadThreads> | undefined
  const missingMail = new Map<string, Promise<Set<string>>>()

  return {
    readOwnerFormSource: async input => {
      const capture = batch && input.tenantId === batch.tenantId
        ? (await (formPage ??= loadForms())).get(input.objectRefId)
        : await forms.read(input.tenantId, input.objectRefId)
      return capture ? { sourceVersion: String(capture.revision), sourceHash: capture.sourceHash } : undefined
    },
    readObject: async (input) => {
      const row = batch && input.tenantId === batch.tenantId
        ? (await currentBatch()).objects.get(input.objectRefId)
        : (await readSourceAdmissionObjectSnapshots(db, input.tenantId, [input.objectRefId]))[0]
      return row ? admissionObjectSnapshot(row) : undefined
    },
    readChatSource: async (input) => {
      if (batch && input.tenantId === batch.tenantId) return (await currentBatch()).chats.get(input.messageId)
      const row = await db
        .selectFrom('chat_messages')
        .innerJoin('chat_threads', 'chat_threads.id', 'chat_messages.thread_id')
        .select(chatSnapshotColumns)
        .where('chat_threads.tenant_id', '=', input.tenantId)
        .where('chat_messages.id', '=', input.messageId)
        .executeTakeFirst()
      return row ? chatSnapshot(row) : undefined
    },
    admitsProactiveWakeQuotes: async ({ tenantId, userId, messageId, quotes }) => {
      const scoped = batch?.tenantId === tenantId ? batch.wakeMessageIds : undefined
      let page = scoped ? wakePages.get(userId) : undefined
      if (!page) {
        page = scoped ? readWakePage(tenantId, userId, scoped) : loadWakeQuotes(tenantId, userId, [messageId])
        if (scoped) wakePages.set(userId, page)
      }
      const text = (await page).get(messageId)
      return !!text && quotes.length > 0 && quotes.every(quote => !!quote.trim() && text.includes(quote))
    },
    readChatProgramLineage: async (input) => {
      const { readChatProgramMemoryLineage, createProgramLineageReader } = await import('../../../ai-employees/canonical/runtime/chatMemoryPassWire')
      if (batch?.programLineage && batch.tenantId === input.tenantId)
        return (programs ??= createProgramLineageReader(db, batch.programLineage))(input)
      return readChatProgramMemoryLineage(db, input)
    },
    readChatThreadOwner: async (input) => {
      if (batch && input.tenantId === batch.tenantId) {
        return (await (threadOwners ??= loadThreadOwners())).get(input.threadId)
      }
      const thread = await db.selectFrom('chat_threads').select('owner_user_id')
        .where('tenant_id', '=', input.tenantId).where('id', '=', input.threadId)
        .executeTakeFirst()
      return thread?.owner_user_id
    },
    readEmailSource: async (input) => {
      if (batch && input.tenantId === batch.tenantId && input.sourceFamily === 'email_message') {
        const snapshot = (await currentBatch()).emails.get(input.objectRefId)
        return snapshot?.messageId === input.objectId ? snapshot.value : undefined
      }
      if (batch && input.tenantId === batch.tenantId && input.sourceFamily === 'email_thread') {
        const snapshot = (await (mailThreads ??= loadThreads())).get(input.objectRefId)
        return snapshot?.threadId === input.objectId ? snapshot.value : undefined
      }
      return readEmailSourceSnapshot(db, input)
    },
    allowsMissingEmailSource: async input => {
      const scoped = batch && batch.tenantId === input.tenantId
      const key = JSON.stringify([input.userId, input.sourceFamily])
      let allowed = scoped ? missingMail.get(key) : undefined
      if (!allowed) {
        const ids = scoped ? batch.objectRefIds : [input.objectRefId]
        if (!ids.length) return false
        allowed = db.selectFrom('object_ref as ref')
          .select('ref.id')
          .where(sql<boolean>`ref.id = ANY(${ids}::uuid[])`)
          .where('ref.tenant_id', '=', input.tenantId)
          .where('ref.object_type', '=', input.sourceFamily)
          .where(({ not, exists, selectFrom }) => not(exists(
              selectFrom(input.sourceFamily === 'email_message' ? 'email_message as native' : 'email_thread as native')
                .select('native.id')
                .whereRef('native.id', '=', 'ref.object_id')
                .whereRef('native.tenant_id', '=', 'ref.tenant_id')
            )))
          .where(mailboxReadSourcePredicate({
              tenantId: 'ref.tenant_id', ownerUserId: 'ref.owner_user_id', sourceAccountId: 'ref.source_account_id',
            }, input.userId, false))
          .execute().then(rows => new Set(rows.map(row => row.id)))
        if (scoped) missingMail.set(key, allowed)
      }
      return (await allowed).has(input.objectRefId)
    },
    // The tenant's rules are the same for every source of one batch: read them once per batch.
    readCurrentRules: (input) => {
      if (!batch || input.tenantId !== batch.tenantId) return ruleService.readCurrentForTenant(input)
      return (rules ??= ruleService.readCurrentForTenant(input))
    },
  }
}

function chatSnapshot(row: {
  role: SemanticSourceAdmissionChatSnapshot['role']
  ai_context_enabled: boolean
  created_at: Date
  owner_user_id: string
  deleted: boolean
}): SemanticSourceAdmissionChatSnapshot {
  return {
    role: row.role,
    aiContextEnabled: row.ai_context_enabled,
    occurredAt: row.created_at,
    ownerUserId: row.owner_user_id,
    deleted: row.deleted,
  }
}

async function readEmailSourceSnapshot(
  db: Kysely<Database>,
  input: {
    tenantId: string
    objectRefId: string
    objectId: string
    sourceFamily: SemanticSourceAdmissionEmailFamily
  }
): Promise<SemanticSourceAdmissionEmailSnapshot | undefined> {
  if (input.sourceFamily === 'email_thread') {
    return (await readEmailThreadSnapshots(db, input.tenantId, [input])).get(input.objectRefId)?.value
  }
  if (input.sourceFamily === 'email_attachment') {
    return readEmailAttachmentSnapshot(db, { ...input, sourceFamily: 'email_attachment' })
  }
  return readEmailMessageSnapshot(db, { ...input, sourceFamily: 'email_message' })
}

async function readEmailMessageSnapshot(
  db: Kysely<Database>,
  input: {
    tenantId: string
    objectRefId: string
    objectId: string
    sourceFamily: 'email_message'
  }
): Promise<SemanticSourceAdmissionEmailSnapshot | undefined> {
  return (await readEmailMessageSnapshots(db, input.tenantId, [input])).get(input.objectRefId)?.value
}

async function readEmailMessageSnapshots(
  db: Kysely<Database>, tenantId: string,
  sources: readonly { objectRefId: string; objectId: string }[]
): Promise<Map<string, { messageId: string; value: SemanticSourceAdmissionEmailSnapshot }>> {
  if (!sources.length) return new Map()
  const messages = await db
    .selectFrom('email_message as message')
    .innerJoin('integration_account as account', (join) =>
      join
        .onRef('account.id', '=', 'message.source_account_id')
        .onRef('account.tenant_id', '=', 'message.tenant_id')
    )
    .select([
      'message.id',
      'message.source_account_id',
      'message.direction',
      'message.sent_at',
      'message.received_at',
      'message.ingested_at',
      'message.from_email_norm',
      'message.to_emails_norm',
      'message.cc_emails_norm',
      'message.bcc_emails_norm',
      'message.deleted_at',
      'message.sync_state',
      'account.status as account_status',
      'account.user_id as account_user_id',
      sql<boolean>`(account.deleted_at IS NOT NULL OR coalesce(account.capabilities, '{}'::jsonb) ? 'mail_archive')`.as('account_gone'),
      'account.account_email',
      emailMessageCorrespondencePredicate('message', { includeDeleted: true }).as('content_available'),
      emailMessageProviderStateSql('message').as('provider_state'),
    ])
    .where('message.tenant_id', '=', tenantId)
    .where(sql<boolean>`message.id = ANY(${sources.map(source => source.objectId)}::uuid[])`)
    .execute()
  const accountIds = [...new Set(messages.map(message => message.source_account_id))]
  if (!messages.length) return new Map()
  const [containers, identities] = await Promise.all([
    sql<{ message_id: string; id: string; source_account_id: string }>`
      SELECT link.email_message_id AS message_id, container.id, container.source_account_id
      FROM unnest(${messages.map(message => message.id)}::uuid[]) requested(message_id)
      CROSS JOIN LATERAL (
        SELECT stored_link.email_message_id, stored_link.external_container_id
        FROM email_message_container stored_link
        WHERE stored_link.email_message_id = requested.message_id OFFSET 0
      ) link
      JOIN external_container container ON container.id = link.external_container_id
      WHERE container.tenant_id = ${tenantId}::uuid AND container.source_account_id = ANY(${accountIds}::uuid[])
        AND container.product = 'mail' AND container.deleted_at IS NULL
    `.execute(db).then(result => result.rows),
    db.selectFrom('mailbox_identity_profile').select(['source_account_id', 'identity_email_norm'])
      .where('tenant_id', '=', tenantId).where(sql<boolean>`source_account_id = ANY(${accountIds}::uuid[])`)
      .where('is_owned_reply_identity', '=', true).execute(),
  ])
  const byId = new Map(messages.map(message => [message.id, message]))
  const snapshots = new Map<string, { messageId: string; value: SemanticSourceAdmissionEmailSnapshot }>()
  for (const source of sources) {
    const message = byId.get(source.objectId)
    if (!message) continue
    const nativeDeleted = message.deleted_at !== null || message.provider_state === 'deleted'
    const value: SemanticSourceAdmissionEmailSnapshot = {
      tenantId,
      sourceFamily: 'email_message',
      sourceObjectRefId: source.objectRefId,
      sourceAccountId: message.source_account_id,
      externalContainerIds: [...new Set(containers.filter(row => row.message_id === message.id
        && row.source_account_id === message.source_account_id).map(row => row.id))].sort(),
      direction: message.direction,
      occurredAt: message.sent_at ?? message.received_at ?? message.ingested_at,
      senderEmailNorms: normalizedEmailList(message.from_email_norm),
      recipientEmailNorms: normalizedEmailList([
        ...arrayValue(message.to_emails_norm),
        ...arrayValue(message.cc_emails_norm),
        ...arrayValue(message.bcc_emails_norm),
      ]),
      mailboxOwnedEmailNorms: normalizedEmailList([message.account_email,
        ...identities.filter(row => row.source_account_id === message.source_account_id).map(row => row.identity_email_norm)]),
      sourceDeleted: nativeDeleted || message.sync_state === 'tombstoned',
      sourceNoAiUsage: false,
      contentUnavailable: !message.content_available,
      excludedFromLiveCorrespondence: !message.content_available || nativeDeleted,
      accountStatus: message.account_status, accountOwnerUserId: message.account_user_id, accountGone: message.account_gone,
      attachment: null,
    }
    snapshots.set(source.objectRefId, { messageId: message.id, value })
  }
  return snapshots
}

async function readEmailThreadSnapshots(db: Kysely<Database>, tenantId: string,
  sources: readonly { objectRefId: string; objectId: string }[]) {
  const result = new Map<string, { threadId: string; value: SemanticSourceAdmissionEmailSnapshot }>()
  if (!sources.length) return result
  const threads = await db
    .selectFrom('email_thread as thread')
    .innerJoin('integration_account as account', (join) =>
      join
        .onRef('account.id', '=', 'thread.source_account_id')
        .onRef('account.tenant_id', '=', 'thread.tenant_id')
    )
    .select([
      'thread.id',
      'thread.source_account_id',
      'thread.last_direction',
      'thread.last_message_at',
      'thread.last_sender',
      'thread.deleted_at',
      'thread.sync_state',
      'account.status as account_status',
      'account.user_id as account_user_id',
      sql<boolean>`(account.deleted_at IS NOT NULL OR coalesce(account.capabilities, '{}'::jsonb) ? 'mail_archive')`.as('account_gone'),
      'account.account_email',
    ])
    .where('thread.tenant_id', '=', tenantId)
    .where(sql<boolean>`thread.id = ANY(${sources.map(source => source.objectId)}::uuid[])`).execute()
  if (!threads.length) return result
  const ids = threads.map(thread => thread.id)
  const [participants, containers, identities] = await Promise.all([
    db.selectFrom('thread_participant').select(['thread_id', 'email_norm', 'role'])
      .where(sql<boolean>`thread_id = ANY(${ids}::uuid[])`).execute(),
    db.selectFrom('email_message as m')
      .innerJoin('email_message_container as link', 'link.email_message_id', 'm.id')
      .innerJoin('external_container as c', 'c.id', 'link.external_container_id')
      .select(['m.thread_id', 'm.source_account_id', 'c.id'])
      .where('m.tenant_id', '=', tenantId).where(sql<boolean>`m.thread_id = ANY(${ids}::uuid[])`)
      .whereRef('c.source_account_id', '=', 'm.source_account_id').where('c.tenant_id', '=', tenantId)
      .where('c.product', '=', 'mail').where('c.deleted_at', 'is', null).distinct().execute(),
    db.selectFrom('mailbox_identity_profile').select(['source_account_id', 'identity_email_norm'])
      .where('tenant_id', '=', tenantId).where(sql<boolean>`source_account_id = ANY(${threads.map(t => t.source_account_id)}::uuid[])`)
      .where('is_owned_reply_identity', '=', true).execute(),
  ])
  const byId = new Map(threads.map(thread => [thread.id, thread]))
  for (const source of sources) {
    const thread = byId.get(source.objectId)
    if (!thread) continue
    const people = participants.filter(row => row.thread_id === thread.id)
    result.set(source.objectRefId, { threadId: thread.id, value: {
      tenantId, sourceFamily: 'email_thread', sourceObjectRefId: source.objectRefId,
      sourceAccountId: thread.source_account_id,
      externalContainerIds: containers.filter(row => row.thread_id === thread.id && row.source_account_id === thread.source_account_id)
        .map(row => row.id).sort(),
      direction: thread.last_direction, occurredAt: thread.last_message_at,
      senderEmailNorms: normalizedEmailList([thread.last_sender, ...people.filter(p => p.role === 'sender').map(p => p.email_norm)]),
      recipientEmailNorms: normalizedEmailList(people.filter(p => p.role !== 'sender').map(p => p.email_norm)),
      mailboxOwnedEmailNorms: normalizedEmailList([thread.account_email, ...identities
        .filter(row => row.source_account_id === thread.source_account_id).map(row => row.identity_email_norm)]),
      sourceDeleted: thread.deleted_at !== null || thread.sync_state === 'tombstoned',
      sourceNoAiUsage: false, accountStatus: thread.account_status, attachment: null,
      accountOwnerUserId: thread.account_user_id, accountGone: thread.account_gone,
    } })
  }
  return result
}

async function readEmailAttachmentSnapshot(
  db: Kysely<Database>,
  input: {
    tenantId: string
    objectRefId: string
    objectId: string
    sourceFamily: 'email_attachment'
  }
): Promise<SemanticSourceAdmissionEmailSnapshot | undefined> {
  const attachment = await db
    .selectFrom('email_attachment as attachment')
    .innerJoin('email_message as message', (join) =>
      join
        .onRef('message.id', '=', 'attachment.email_message_id')
        .onRef('message.tenant_id', '=', 'attachment.tenant_id')
        .onRef('message.source_account_id', '=', 'attachment.source_account_id')
    )
    .innerJoin('integration_account as account', (join) =>
      join
        .onRef('account.id', '=', 'attachment.source_account_id')
        .onRef('account.tenant_id', '=', 'attachment.tenant_id')
    )
    .select([
      'attachment.id',
      'attachment.source_account_id',
      'attachment.mime_type',
      'attachment.size_bytes',
      'attachment.deleted_at',
      'attachment.sync_state',
      'message.id as message_id',
      'message.direction',
      'message.sent_at',
      'message.received_at',
      'message.ingested_at',
      'message.from_email_norm',
      'message.to_emails_norm',
      'message.cc_emails_norm',
      'message.bcc_emails_norm',
      'message.deleted_at as message_deleted_at',
      'message.sync_state as message_sync_state',
      emailMessageProviderStateSql('message').as('message_provider_state'),
      'account.status as account_status',
      'account.user_id as account_user_id',
      sql<boolean>`(account.deleted_at IS NOT NULL OR coalesce(account.capabilities, '{}'::jsonb) ? 'mail_archive')`.as('account_gone'),
      'account.account_email',
    ])
    .where(emailMessageCorrespondencePredicate('message', { includeDeleted: true }))
    .where('attachment.tenant_id', '=', input.tenantId)
    .where('attachment.id', '=', input.objectId)
    .executeTakeFirst()
  if (!attachment) return undefined

  const [externalContainerIds, mailboxOwnedEmailNorms, parentObject] = await Promise.all([
    readMessageContainerIds(
      db,
      input.tenantId,
      attachment.message_id,
      attachment.source_account_id
    ),
    readMailboxOwnedEmailNorms(
      db,
      input.tenantId,
      attachment.source_account_id,
      attachment.account_email
    ),
    db
      .selectFrom('object_ref')
      .select(['id', 'deleted_at', 'no_ai_usage'])
      .where('tenant_id', '=', input.tenantId)
      .where('object_type', '=', 'email_message')
      .where('object_id', '=', attachment.message_id)
      .executeTakeFirst(),
  ])
  const nativeMessageDeleted = attachment.message_deleted_at !== null ||
    attachment.message_provider_state === 'deleted'
  return {
    tenantId: input.tenantId,
    sourceFamily: 'email_attachment',
    sourceObjectRefId: input.objectRefId,
    sourceAccountId: attachment.source_account_id,
    externalContainerIds,
    direction: attachment.direction,
    occurredAt: attachment.sent_at ?? attachment.received_at ?? attachment.ingested_at,
    senderEmailNorms: normalizedEmailList(attachment.from_email_norm),
    recipientEmailNorms: normalizedEmailList([
      ...arrayValue(attachment.to_emails_norm),
      ...arrayValue(attachment.cc_emails_norm),
      ...arrayValue(attachment.bcc_emails_norm),
    ]),
    mailboxOwnedEmailNorms,
    sourceDeleted:
      attachment.deleted_at !== null ||
      attachment.sync_state === 'tombstoned' ||
      nativeMessageDeleted ||
      attachment.message_sync_state === 'tombstoned' ||
      (parentObject ? parentObject.deleted_at !== null : false),
    sourceNoAiUsage: parentObject?.no_ai_usage ?? false,
    excludedFromLiveCorrespondence: nativeMessageDeleted,
    accountStatus: attachment.account_status, accountOwnerUserId: attachment.account_user_id, accountGone: attachment.account_gone,
    attachment: {
      parentMessageId: attachment.message_id,
      parentMessageObjectRefId: parentObject?.id ?? null,
      mimeType: attachment.mime_type?.trim().toLowerCase() || null,
      sizeBytes: attachment.size_bytes,
    },
  }
}

async function readMessageContainerIds(
  db: Kysely<Database>,
  tenantId: string,
  messageId: string,
  sourceAccountId: string
): Promise<string[]> {
  const rows = await db
    .selectFrom('email_message_container as link')
    .innerJoin('external_container as container', 'container.id', 'link.external_container_id')
    .select('container.id')
    .where('link.email_message_id', '=', messageId)
    .where('container.tenant_id', '=', tenantId)
    .where('container.source_account_id', '=', sourceAccountId)
    .where('container.product', '=', 'mail')
    .where('container.deleted_at', 'is', null)
    .execute()
  return [...new Set(rows.map((row) => row.id))].sort()
}

async function readMailboxOwnedEmailNorms(
  db: Kysely<Database>,
  tenantId: string,
  sourceAccountId: string,
  accountEmail: string | null
): Promise<string[]> {
  const rows = await db
    .selectFrom('mailbox_identity_profile')
    .select('identity_email_norm')
    .where('tenant_id', '=', tenantId)
    .where('source_account_id', '=', sourceAccountId)
    .where('is_owned_reply_identity', '=', true)
    .execute()
  return normalizedEmailList([accountEmail, ...rows.map((row) => row.identity_email_norm)])
}

function normalizedEmailList(value: unknown): string[] {
  return [...new Set(arrayValue(value).flatMap(normalizedEmail))].sort()
}

function normalizedEmail(value: unknown): string[] {
  if (typeof value !== 'string') return []
  const email = value.trim().toLowerCase()
  return email.includes('@') && !email.startsWith('@') && !email.endsWith('@') ? [email] : []
}

function arrayValue(value: unknown): unknown[] {
  return Array.isArray(value) ? value : value === null || value === undefined ? [] : [value]
}
