import { uncategorizedChatThread } from '../ProactivePrivacy'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { emailMessageCorrespondencePredicate } from '../MailIdentityService'
import {
  preparedObjectMailboxAccessPredicate,
  type PreparedObjectMailboxAccess,
} from '../prepared-metadata/PreparedObjectReadService'

/** Shared by catch-up discovery and the final read, including the writer's locked read. */
export function currentPreparedChatMessages(db: Kysely<Database>, tenantId: string, userId: string) {
  return db
    .selectFrom('chat_messages as message')
    .innerJoin('chat_threads as thread', 'thread.id', 'message.thread_id')
    .where('thread.tenant_id', '=', tenantId)
    .where(uncategorizedChatThread('thread'))
    .where('message.role', 'in', ['user', 'assistant'])
    .where(sql<boolean>`message.deleted_at IS NULL`)
    .where('message.superseded_by_message_id', 'is', null)
    .where('message.ai_context_enabled', '=', true)
    .where(
      sql<boolean>`(
        thread.owner_user_id = ${userId}::uuid OR thread.visibility = 'tenant'
      )`
    )
    .where(
      sql<boolean>`EXISTS (
        SELECT 1 FROM user_roles membership
        WHERE membership.tenant_id = thread.tenant_id
          AND membership.user_id = ${userId}::uuid
          AND membership.role IN ('admin', 'user')
      )`
    )
}

/** Check the whole candidate page against live state. The pipeline still verifies identity before work. */
export async function availableEmbeddingSources(
  db: Kysely<Database>, member: { tenantId: string; userId: string }, ids: string[]
) {
  if (!ids.length) return []
  const messages = currentPreparedChatMessages(db, member.tenantId, member.userId)
    .select('message.id')
    .where(sql<boolean>`message.id = ref.object_id`)
  const rows = await db.selectFrom('object_ref as ref')
    .select('ref.id')
    .where('ref.tenant_id', '=', member.tenantId)
    .where('ref.id', 'in', ids)
    .where('ref.deleted_at', 'is', null)
    .where('ref.no_ai_usage', '=', false)
    .where(sql<boolean>`(ref.object_type <> 'chat_message'
      OR (ref.source_provider = 'sara-chat' AND EXISTS (${messages})))`)
    .execute()
  const available = new Set(rows.map(row => row.id))
  return ids.filter(id => available.has(id))
}

interface SourceReference {
  tenantId: string
  objectRefId: string
}

function sourceReference(db: Kysely<Database>, input: SourceReference) {
  return db
    .selectFrom('object_ref as ref')
    .select('ref.id')
    .where('ref.tenant_id', '=', input.tenantId)
    .where('ref.id', '=', input.objectRefId)
    .where('ref.deleted_at', 'is', null)
    .where('ref.no_ai_usage', '=', false)
}

/** The source type is persisted metadata, never supplied by a client. Recheck it in SQL. */
export function preparedSourceAuthorizationQuery(
  db: Kysely<Database>,
  input: SourceReference & {
    sourceHash: string
    objectType: string
    access: PreparedObjectMailboxAccess
  }
) {
  const base = sourceReference(db, input)
    .where('ref.source_hash', '=', input.sourceHash)
    .where('ref.object_type', '=', input.objectType)
    .where(
      preparedObjectMailboxAccessPredicate(
        {
          tenantId: 'ref.tenant_id',
          objectType: 'ref.object_type',
          objectId: 'ref.object_id',
          objectRefId: 'ref.id',
          sourceProvider: 'ref.source_provider',
        },
        input.access,
        [input.objectType]
      )
    )
  switch (input.objectType) {
    case 'email_message':
      return base
        .innerJoin('email_message as message', (join) =>
          join
            .onRef('message.tenant_id', '=', 'ref.tenant_id')
            .on(sql<boolean>`message.id = ref.object_id::uuid`)
        )
        .where(emailMessageCorrespondencePredicate('message'))
    case 'asset':
      return base
        .innerJoin('assets as asset', (join) =>
          join
            .onRef('asset.tenant_id', '=', 'ref.tenant_id')
            .on(sql<boolean>`asset.id = ref.object_id::uuid`)
        )
        .where('asset.deleted_at', 'is', null)
        .where('asset.status', '!=', 'deleted')
        .where('asset.no_ai_usage', '=', false)
    case 'asset_version':
      return base
        .innerJoin('asset_versions as version', (join) =>
          join.on(sql<boolean>`version.id = ref.object_id::uuid`)
        )
        .innerJoin('assets as asset', (join) =>
          join
            .onRef('asset.id', '=', 'version.asset_id')
            .onRef('asset.tenant_id', '=', 'ref.tenant_id')
        )
        .where('version.deleted_at', 'is', null)
        .where('version.status', '!=', 'deleted')
        .whereRef('version.version_number', '=', 'asset.current_version')
        .where('asset.deleted_at', 'is', null)
        .where('asset.status', '!=', 'deleted')
        .where('asset.no_ai_usage', '=', false)
    case 'email_attachment':
      return base
        .innerJoin('email_attachment as attachment', (join) =>
          join
            .onRef('attachment.tenant_id', '=', 'ref.tenant_id')
            .on(sql<boolean>`attachment.id = ref.object_id::uuid`)
        )
        .innerJoin('email_message as message', (join) =>
          join
            .onRef('message.id', '=', 'attachment.email_message_id')
            .onRef('message.tenant_id', '=', 'attachment.tenant_id')
        )
        .where('attachment.deleted_at', 'is', null)
        .where(emailMessageCorrespondencePredicate('message'))
    default:
      return base
  }
}

/** Each source family has one equality join; unrelated families never execute their functions. */
export function preparedNativeTextQuery(
  db: Kysely<Database>,
  input: SourceReference & { assetVersionId?: string }
) {
  const email = sourceReference(db, input)
    .where('ref.object_type', '=', 'email_message')
    .innerJoin('email_message as message', (join) =>
      join
        .onRef('message.tenant_id', '=', 'ref.tenant_id')
        .on(sql<boolean>`message.id = ref.object_id::uuid`)
    )
    .where(emailMessageCorrespondencePredicate('message'))
    .where(
      sql<boolean>`NULLIF(BTRIM(COALESCE(NULLIF(BTRIM(message.body_clean_text), ''), message.body_text)), '') IS NOT NULL`
    )
  const chat = sourceReference(db, input)
    .where('ref.object_type', '=', 'chat_message')
    .innerJoin('chat_messages as message', (join) =>
      join.on(sql<boolean>`message.id = ref.object_id::uuid`)
    )
    .innerJoin('chat_threads as thread', (join) =>
      join
        .onRef('thread.id', '=', 'message.thread_id')
        .onRef('thread.tenant_id', '=', 'ref.tenant_id')
    )
    .where(uncategorizedChatThread('thread'))
    .where('message.role', 'in', ['user', 'assistant'])
    .where(sql<boolean>`message.ai_context_enabled IS NOT FALSE`)
    .where('message.deleted_at', 'is', null)
    .where('message.superseded_by_message_id', 'is', null)
    .where(sql<boolean>`NULLIF(BTRIM(message.content), '') IS NOT NULL`)
  let asset = sourceReference(db, input)
    .where('ref.object_type', '=', 'asset')
    .innerJoin('assets as asset', (join) =>
      join
        .onRef('asset.tenant_id', '=', 'ref.tenant_id')
        .on(sql<boolean>`asset.id = ref.object_id::uuid`)
    )
    .innerJoin('asset_versions as version', (join) =>
      join
        .onRef('version.asset_id', '=', 'asset.id')
        .onRef('version.version_number', '=', 'asset.current_version')
    )
    .innerJoin('asset_text as text', 'text.asset_version_id', 'version.id')
    .where('asset.deleted_at', 'is', null)
    .where('asset.status', '!=', 'deleted')
    .where('asset.no_ai_usage', '=', false)
    .where('version.deleted_at', 'is', null)
    .where('version.status', '!=', 'deleted')
    .where(sql<boolean>`NULLIF(BTRIM(text.text_plain), '') IS NOT NULL`)
  if (input.assetVersionId) asset = asset.where('version.id', '=', input.assetVersionId)
  return email.unionAll(chat).unionAll(asset)
}

/** A cancelled policy read is denied once; a caller's write transaction stays usable. */
export async function withPreparedSourceStatementTimeout<T>(
  db: Kysely<Database>,
  input: SourceReference & {
    check: 'source_current' | 'native_text'
  },
  work: (scopedDb: Kysely<Database>) => Promise<T>
): Promise<T | null> {
  try {
    if (!db.isTransaction) {
      return await db.transaction().execute(async (trx) => {
        await sql`SET LOCAL statement_timeout = '5s'`.execute(trx)
        return work(trx)
      })
    }
    // Read-only work: rolling back this savepoint restores the caller's prior timeout
    // on success as well as after a PostgreSQL cancellation. No nested transaction.
    await sql`SAVEPOINT prepared_source_visibility`.execute(db)
    try {
      await sql`SET LOCAL statement_timeout = '5s'`.execute(db)
      return await work(db)
    } finally {
      await sql`ROLLBACK TO SAVEPOINT prepared_source_visibility`.execute(db)
      await sql`RELEASE SAVEPOINT prepared_source_visibility`.execute(db)
    }
  } catch (error) {
    if ((error as { code?: string })?.code !== '57014') throw error
    console.warn('[prepared-work] Source visibility check denied', {
      code: 'PREPARED_SOURCE_VISIBILITY_TIMEOUT',
      database_code: '57014',
      tenant_id: input.tenantId,
      object_ref_id: input.objectRefId,
      check: input.check,
    })
    return null
  }
}
