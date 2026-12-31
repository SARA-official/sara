import { readKnowledge } from './knowledgeRead'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { resolveTenantConnection } from '../connection'
import { keysetPage } from '../paging'
import { authorizedMessageRead } from './emailMessage'
import { TENANT_WORKSPACE_KEY } from '../../services/atomic-units/AtomicUnitStoreDomain'
function connection(db: Kysely<Database>, tenantId: string) {
  return db.isTransaction ? db : resolveTenantConnection(tenantId)
}
import type { RawBuilder } from 'kysely'
import { mailboxReadSourcePredicate } from '../../services/MailboxReadAccess'

export function readEmailReferenceUnitsPage(
  db: Kysely<Database>,
  tenantId: string,
  userId: string,
  orderBy: string | undefined,
  lexicalQuery: RawBuilder<unknown>,
  owner: Parameters<typeof authorizedMessageRead>[0]['owner'],
  where: RawBuilder<unknown>,
  effectiveAt: RawBuilder<unknown>,
  after?: string | null,
  /** The mails the caller already named. Only units that belong to them are read. */
  messageIds?: RawBuilder<unknown>
) {
  const authorizedMessages = authorizedMessageRead({ tenantId, owner }, sql`em.*`)
  const rows = sql<{
    id: string
    sent_at: unknown
    received_at: unknown
    unit_id: string
    ref_id: string
    subject_version: number
    subject_hash: string
    source_version: number
    source_hash: string
    unit_sequence: number
    sort_at: unknown
  }>`(
        WITH reference_units AS MATERIALIZED (
          SELECT u.id, u.tenant_id, u.workspace_key, u.primary_scope_object_ref_id, u.subject_object_ref_id, u.value_ciphertext, u.value_json, u.observed_at ${readKnowledge('unit').from} u
          WHERE u.tenant_id=${tenantId}::uuid AND u.workspace_key=${TENANT_WORKSPACE_KEY}::uuid
            AND u.value_ciphertext IS NULL
            ${messageIds ? sql`AND u.primary_scope_object_ref_id=ANY(ARRAY(SELECT named.id FROM public.object_ref named
              WHERE named.tenant_id=${tenantId}::uuid AND named.object_type='email_message' AND named.object_id=ANY(ARRAY(${messageIds}))))` : sql``}
            AND u.value_json #>> '{fields,target,object_type}'='email_message'
            AND (u.valid_from IS NULL OR u.valid_from<=now())
            AND (u.valid_until IS NULL OR u.valid_until>=now())
            AND to_tsvector('simple',u.value_json::text) @@ ${lexicalQuery}
        )
        SELECT em.id,em.sent_at,em.received_at,u.id AS unit_id,ref.id AS ref_id, ${orderBy ? effectiveAt : sql`u.observed_at`} AS sort_at,
          subject.source_version AS subject_version,subject.source_hash AS subject_hash,
          ref.source_version,ref.source_hash,lifecycle.unit_sequence
        FROM (${authorizedMessages}) em
        JOIN public.object_ref ref ON ref.tenant_id=em.tenant_id AND ref.object_type='email_message'
          AND ref.object_id=em.id AND ref.deleted_at IS NULL AND NOT ref.no_ai_usage
          AND ref.visibility_scope IN ('tenant','scope')
        JOIN reference_units u ON u.tenant_id=ref.tenant_id AND u.workspace_key=${TENANT_WORKSPACE_KEY}::uuid
          AND u.primary_scope_object_ref_id=ref.id
          AND u.value_ciphertext IS NULL AND u.value_json #>> '{fields,target,tenant_id}'=em.tenant_id::text
          AND u.value_json #>> '{fields,target,object_type}'='email_message'
          AND u.value_json #>> '{fields,target,object_id}'=em.id::text
        JOIN public.object_ref subject ON subject.tenant_id=u.tenant_id AND subject.id=u.subject_object_ref_id
          AND subject.deleted_at IS NULL AND NOT subject.no_ai_usage AND subject.visibility_scope IN ('tenant','scope')
          AND (subject.id=ref.id OR (subject.object_type='email_thread' AND subject.object_id=em.thread_id
            AND EXISTS (SELECT 1 FROM public.email_thread thread
              WHERE thread.tenant_id=subject.tenant_id AND thread.id=subject.object_id AND thread.deleted_at IS NULL
                AND ${mailboxReadSourcePredicate({ tenantId: 'thread.tenant_id', ownerUserId: 'thread.user_id', sourceAccountId: 'thread.source_account_id' }, userId)})))
        JOIN LATERAL (SELECT unit_sequence,next_state ${readKnowledge('transition').from} t
          WHERE t.tenant_id=u.tenant_id AND t.workspace_key=u.workspace_key AND t.unit_id=u.id
          ORDER BY t.unit_sequence DESC LIMIT 1) lifecycle ON lifecycle.next_state IN ('active','inactive')
        JOIN LATERAL (SELECT support_state ${readKnowledge('assessment').from} a
          WHERE a.tenant_id=u.tenant_id AND a.workspace_key=u.workspace_key AND a.unit_id=u.id
          ORDER BY a.created_at DESC,a.id DESC LIMIT 1) assessment ON assessment.support_state='supported'
        WHERE ${where}
          AND EXISTS (SELECT 1 ${readKnowledge('source').from} d
            WHERE d.tenant_id=u.tenant_id AND d.workspace_key=u.workspace_key AND d.unit_id=u.id)
          AND EXISTS (SELECT 1 ${readKnowledge('evidence').from} e
            WHERE e.tenant_id=u.tenant_id AND e.workspace_key=u.workspace_key AND e.unit_id=u.id)
          AND NOT EXISTS (SELECT 1 ${readKnowledge('source').from} d
            WHERE d.tenant_id=u.tenant_id AND d.workspace_key=u.workspace_key AND d.unit_id=u.id
              AND (d.source_object_ref_id<>ref.id OR d.source_version<>ref.source_version::text
                OR encode(d.source_hash,'hex')<>lower(ref.source_hash)))
          AND NOT EXISTS (SELECT 1 ${readKnowledge('evidence').from} e
            WHERE e.tenant_id=u.tenant_id AND e.workspace_key=u.workspace_key AND e.unit_id=u.id
              AND (e.evidence_object_ref_id<>ref.id OR e.source_version<>ref.source_version::text
                OR encode(e.source_hash,'hex')<>lower(ref.source_hash)))
        ORDER BY ${
          orderBy
            ? sql`${effectiveAt} ${orderBy === 'oldest_first' ? sql`ASC` : sql`DESC`} NULLS LAST`
            : sql`u.observed_at DESC`
        },u.id DESC
      )`
  const query = connection(db, tenantId)
    .selectFrom(rows.as('repository_rows'))
    .select([
      'id',
      'sent_at',
      'received_at',
      'unit_id',
      'ref_id',
      'subject_version',
      'subject_hash',
      'source_version',
      'source_hash',
      'unit_sequence',
      'sort_at',
    ])
  return keysetPage({
    query,
    key: [
      { column: 'sort_at', direction: orderBy === 'oldest_first' ? 'asc' : 'desc' },
      { column: 'unit_id', direction: 'desc' },
    ],
    after,
  })
}
