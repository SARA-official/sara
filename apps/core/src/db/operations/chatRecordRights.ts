// Which records of a chat may still be named to SARA, at this moment. A stored receipt or source card is no right:
// since then a record can have been deleted, made private or closed to AI, or its mailbox withdrawn. The shared
// list of objects does not know all of that. Many files and drafts have no row there, and deletions of events,
// contacts and notes often stand only in their own table. So every kind is asked where its own reader asks.
// What is not confirmed here is not named. That includes every kind this file does not know.
import { sql, type Kysely, type RawBuilder } from 'kysely'
import type { Database } from '../../config/database'
import { connectorContactAiVisibilityPredicate } from '../../connectors/ConnectorSourceAuthorization'
import { mailboxReadAccountPredicate } from '../../services/MailboxReadAccess'
import { activeContactPredicate } from '../../services/contacts/read/selection/predicate'
import { mailAttachmentAssetAccessPredicate, preparedObjectMailboxOwner } from '../../services/prepared-metadata/PreparedObjectReadService'
import { taskOpenToAi, workspaceObjectAiVisibility } from '../repositories/objectRef'
import { PRIVATE_EVENT_TITLE } from '../repositories/privateCalendarEvents'
import { openChatArtifacts, closedChatObjects } from './chatSeenRecords'
import { readableChatMemoryMessages, readableChatMemoryThreads } from '../repositories/atomicUnitContext'
import type { ChatSourceKey } from './chatSource'

const stored = /^([a-z_]+):([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i
type Scope = Pick<ChatSourceKey, 'tenantId' | 'actorId' | 'threadId'>

/** The references that may be named. The value is a title that has to stand in place of the stored one. */
export async function readNameableRecords(db: Kysely<Database>, { tenantId, actorId, threadId }: Scope, refs: readonly string[],
  use: 'title' | 'embedded' | 'board' | 'history' = 'title'): Promise<Map<string, string | undefined>> {
  const named = new Map<string, string | undefined>()
  if (!refs.length) return named
  const query = await nameableRows(db, { tenantId, actorId, threadId }, refs, use)
  if (!query) return named
  const { rows } = await query.execute(db)
  const closed = new Set(rows.filter(row => row.blocked).map(row => row.ref))
  const found = new Map(rows.filter(row => !row.blocked).map(row => [row.ref, row.redacted]))
  for (const ref of refs) {
    const key = ref.startsWith('artifact:') ? ref : ref.toLowerCase().replace(/^person:/, 'contact:')
    if (closed.has(ref) || !found.has(key)) continue
    named.set(ref, found.get(key) ? PRIVATE_EVENT_TITLE : undefined)
  }
  return named
}

/** The same set decision, also embeddable in a disclosure check. */
export async function nameableRows(db: Kysely<Database>, { tenantId, actorId, threadId }: Scope, refs: readonly string[],
  use: 'title' | 'embedded' | 'board' | 'history' = 'title') {
  const byKind = new Map<string, string[]>()
  const asked = refs.flatMap(ref => {
    const [, kind, id] = stored.exec(ref) ?? []
    // The calendar reader checks its own object references inside the same statement.
    if (!kind || !id || kind === 'calendar_event') return []
    if (!byKind.has(kind)) byKind.set(kind, [])
    byKind.get(kind)!.push(id.toLowerCase())
    return (kind === 'contact' || kind === 'person' ? ['contact', 'person'] : [kind]).map(type => ({ ref, type, id }))
  })
  const ids = (...kinds: string[]) => kinds.flatMap(kind => byKind.get(kind) ?? [])
  const files = refs.flatMap(ref => ref.startsWith('artifact:') ? [ref.slice('artifact:'.length)] : [])
  const here = (alias: string, asked: string[]): RawBuilder<boolean> => sql<boolean>`${sql.ref(`${alias}.tenant_id`)} = ${tenantId}::uuid AND ${sql.ref(`${alias}.id`)} = ANY(${asked}::uuid[])`
  // A shared chat can name ordinary files, but no mail-derived file, draft or mail.
  const alone = sql`(SELECT visibility = 'private' FROM public.chat_threads WHERE id = ${threadId}::uuid AND tenant_id = ${tenantId}::uuid)`
  const noMail = { tenantId, mailboxOwnerUserId: null, hasActiveMailbox: false, use: 'reading' as const }
  // Compose the parent-mail gate only inside the private, readable-mailbox branch below.
  const access = { tenantId, mailboxOwnerUserId: preparedObjectMailboxOwner(actorId), hasActiveMailbox: true, use: 'reading' as const }
  const asset = { tenantId: 'a.tenant_id', assetId: 'a.id' }
  const events = refs.filter(ref => ref.startsWith('calendar_event:') && stored.test(ref))
  const calendar = events.length ? new (await import('../../services/read-adapters/CanonicalCalendarReadGateway')).CanonicalCalendarReadGateway(db)
    .readableEventRows({ tenantId, userId: actorId, refs: events }) : null
  const mails = use === 'title' ? ids('email_message') : []
  const messages = mails.length ? new (await import('../../services/retrieval/EmailRetrievalGatewayService')).EmailRetrievalGatewayService(db)
    .readableSources(tenantId, actorId, mails) : null
  const actor = { tenantId, userId: actorId }
  const threads = use === 'embedded' ? ids('chat_thread') : []
  const chats = use === 'embedded' ? ids('chat_message') : []
  // Archiving removes a record from active lists, not from its owner's history.
  const current = (alias: string) => use === 'history' ? sql`true` : sql`${sql.ref(alias + '.archived_at')} IS NULL`
  const records = [
    ...(byKind.has('task') ? [sql`SELECT 'task:' || t.id AS ref FROM public.task t WHERE ${here('t', ids('task'))} AND t.deleted_at IS NULL AND ${taskOpenToAi('t')}`] : []),
    ...(byKind.has('note') ? [sql`SELECT 'note:' || n.id FROM public.notes n WHERE ${here('n', ids('note'))} AND n.deleted_at IS NULL AND n.status <> 'deleted'
      AND NOT EXISTS (SELECT FROM public.assets body WHERE body.tenant_id = n.tenant_id AND body.id = n.current_asset_id AND body.no_ai_usage)`] : []),
    ...(byKind.has('company') ? [sql`SELECT 'company:' || c.id FROM public.company c WHERE ${here('c', ids('company'))} AND c.deleted_at IS NULL`] : []),
    ...((byKind.has('contact') || byKind.has('person')) ? [sql`SELECT 'contact:' || p.id FROM public.contact p WHERE ${here('p', ids('contact', 'person'))} AND ${activeContactPredicate('p')}
      AND ${connectorContactAiVisibilityPredicate({ tenantIdColumn: 'p.tenant_id', contactIdColumn: 'p.id' })}`] : []),
    ...(byKind.has('asset') ? [sql`SELECT 'asset:' || a.id FROM public.assets a WHERE ${here('a', ids('asset'))} AND a.deleted_at IS NULL AND a.status <> 'deleted' AND NOT a.no_ai_usage
      AND CASE WHEN ${alone} AND EXISTS (
        SELECT FROM public.integration_account ia WHERE ia.tenant_id = a.tenant_id AND ${mailboxReadAccountPredicate('ia', actorId)}
      ) THEN ${mailAttachmentAssetAccessPredicate(asset, access)} ELSE ${mailAttachmentAssetAccessPredicate(asset, noMail)} END`] : []),
    ...(byKind.has('initiative') ? [sql`SELECT 'initiative:' || i.id FROM public.initiative i WHERE ${here('i', ids('initiative'))} AND ${workspaceObjectAiVisibility('initiative', 'i', actorId)}`] : []),
    ...(byKind.has('board') ? [sql`SELECT 'board:' || b.id FROM public.task_board b WHERE ${here('b', ids('board'))} AND ${current('b')}`] : []),
    ...(byKind.has('record_type') ? [sql`SELECT 'record_type:' || k.id FROM public.entity_type_definition k WHERE ${here('k', ids('record_type'))} AND ${current('k')}`] : []),
    ...(byKind.has('custom_entity_record') ? [sql`SELECT 'custom_entity_record:' || r.id FROM public.custom_entity_record r
      JOIN public.entity_type_definition k ON k.id = r.entity_type_id AND k.tenant_id = r.tenant_id AND ${current('k')}
      WHERE ${here('r', ids('custom_entity_record'))} AND ${current('r')}`] : []),
    ...(byKind.has('outbound_draft') ? [sql`SELECT 'outbound_draft:' || d.id FROM public.outbound_draft d WHERE ${here('d', ids('outbound_draft'))} AND ${alone} AND d.user_id = ${actorId}::uuid AND d.state <> 'discarded'
      AND (d.source_account_id IS NULL OR EXISTS (SELECT FROM public.integration_account ia WHERE ia.id = d.source_account_id AND ia.tenant_id = d.tenant_id AND ${mailboxReadAccountPredicate('ia', actorId)}))`] : []),
    ...(files.length ? [sql`${openChatArtifacts(tenantId, actorId, files)}`] : []),
  ]
  const sources = [
    ...(records.length ? [sql`SELECT ref, false AS redacted FROM (${sql.join(records, sql` UNION ALL `)}) records(ref)`] : []),
    ...(calendar ? [sql`SELECT 'calendar_event:' || ce.id AS ref, ce.redacted FROM (${calendar}) ce`] : []),
    ...(messages ? [sql`SELECT 'email_message:' || m.id AS ref, false AS redacted FROM (${messages}) m WHERE ${alone}`] : []),
    ...(threads.length ? [sql`SELECT 'chat_thread:' || t.id AS ref, false AS redacted FROM (${readableChatMemoryThreads(db, actor)
      .select('thread.id').where(sql<boolean>`thread.id = ANY(${threads}::uuid[])`)}) t`] : []),
    ...(chats.length ? [sql`SELECT 'chat_message:' || m.id AS ref, false AS redacted FROM (${readableChatMemoryMessages(db, actor, chats).select('message.id')}) m`] : []),
  ]
  if (!sources.length) return
  return sql<{ ref: string; redacted: boolean; blocked: boolean }>`
    SELECT ref, redacted, false AS blocked FROM (${sql.join(sources, sql` UNION ALL `)}) visible
    ${asked.length ? sql`UNION ALL SELECT ref, false, true FROM (${closedChatObjects(tenantId, actorId, asked)}) blocked` : sql``}
    ORDER BY ref
  `
}
