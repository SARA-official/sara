import { readKnowledge } from './knowledgeRead'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { resolveTenantConnection } from '../connection'
import { keysetPage } from '../paging'
import { connectorContactAiVisibilityPredicate } from '../../connectors/ConnectorSourceAuthorization'
import { mailboxReadSourcePredicate } from '../../services/MailboxReadAccess'
import { OBJECT_WIKI_WORKSPACE_KEY } from '../../services/semantic-memory/wiki/ObjectWikiProjectionContracts'
import { TENANT_WORKSPACE_KEY } from '../../services/atomic-units/AtomicUnitStore'

function connection(db: Kysely<Database>, tenantId: string) {
  return db.isTransaction ? db : resolveTenantConnection(tenantId)
}

export function readRetractionSubject(db: Kysely<Database>, input: {
  tenantId: string; userId: string; unitId: string; agreementThreadId?: string
}) {
  return sql<{ object_type: string; object_id: string; trashed: boolean }>`
      SELECT ref.object_type, ref.object_id::text,
        COALESCE(contact_source.deleted_at IS NOT NULL, false) AS trashed
      ${readKnowledge('unit').from} unit
      JOIN public.object_ref ref ON ref.tenant_id=unit.tenant_id AND ref.id=unit.subject_object_ref_id
      LEFT JOIN public.contact contact_source ON ref.object_type='contact'
        AND contact_source.tenant_id=ref.tenant_id AND contact_source.id=ref.object_id
      WHERE unit.tenant_id=${input.tenantId}::uuid AND unit.workspace_key=${OBJECT_WIKI_WORKSPACE_KEY}::uuid
        AND unit.id=${input.unitId}::uuid AND ref.deleted_at IS NULL AND NOT ref.no_ai_usage
        AND ref.visibility_scope IN ('tenant','scope')
        AND (ref.object_type IN ('contact','initiative','company','user','tenant','chat_thread','email_thread')
          ${input.agreementThreadId ? sql`OR (ref.object_type='task'
            AND unit.label_key='chat.confirmed_decision'
            AND EXISTS (SELECT 1 FROM public.chat_threads thread
              WHERE thread.tenant_id=ref.tenant_id AND thread.id=${input.agreementThreadId}::uuid
                AND thread.owner_user_id=${input.userId}::uuid AND NOT thread.is_archived
                AND thread.context_type='task' AND thread.context_id=ref.object_id))` : sql``})
        AND (ref.object_type<>'chat_thread' OR EXISTS (SELECT 1 FROM public.chat_threads thread
          WHERE thread.tenant_id=ref.tenant_id AND thread.id=ref.object_id
            AND thread.owner_user_id=${input.userId}::uuid AND (thread.visibility='private' OR unit.label_key='sara.chat_note'
              ${input.agreementThreadId ? sql`OR (unit.label_key='chat.confirmed_decision'
                AND thread.id=${input.agreementThreadId}::uuid)` : sql``})))
        AND (ref.object_type<>'email_thread' OR EXISTS (SELECT 1 FROM public.email_thread mail
          WHERE mail.tenant_id=ref.tenant_id AND mail.id=ref.object_id AND
            ${mailboxReadSourcePredicate({tenantId:'mail.tenant_id',ownerUserId:'mail.user_id',sourceAccountId:'mail.source_account_id'}, input.userId)}))
        AND (ref.object_type<>'user' OR ref.object_id=${input.userId}::uuid)
        AND (ref.object_type<>'tenant' OR ref.object_id=${input.tenantId}::uuid)
        AND (ref.object_type<>'contact' OR (contact_source.id IS NOT NULL AND
          ${connectorContactAiVisibilityPredicate({ tenantIdColumn: 'contact_source.tenant_id', contactIdColumn: 'contact_source.id' })}))
    `.execute(connection(db, input.tenantId))
}

export function readUnitCreationTurn(db: Kysely<Database>, input: { tenantId: string; unitId: string }) {
  return readKnowledge('transition').select(connection(db, input.tenantId)).select('origin_turn_id')
      .where('tenant_id', '=', input.tenantId).where('workspace_key', '=', OBJECT_WIKI_WORKSPACE_KEY)
      .where('unit_id', '=', input.unitId).orderBy('unit_sequence', 'asc').executeTakeFirst()
}

/** Complete lineage of one already authorized feedback message, using the original creation transition. */
export function readFeedbackRetractionUnits(db: Kysely<Database>, input: {
  tenantId: string; turnId: string | null; feedbackMessageId: string
}) {
  return sql<{ unit_id: string }>`
    WITH feedback_ref AS (
      SELECT id FROM public.object_ref
      WHERE tenant_id=${input.tenantId}::uuid AND object_type='chat_message'
        AND object_id=${input.feedbackMessageId}::uuid
    )
    SELECT creation.unit_id ${readKnowledge('transition').from} creation
    WHERE creation.tenant_id=${input.tenantId}::uuid AND creation.workspace_key=${OBJECT_WIKI_WORKSPACE_KEY}::uuid
      AND creation.origin_turn_id=${input.turnId}::uuid
      AND NOT EXISTS (
        SELECT 1 ${readKnowledge('transition').from} earlier
        WHERE earlier.tenant_id=creation.tenant_id AND earlier.workspace_key=creation.workspace_key
          AND earlier.unit_id=creation.unit_id AND earlier.unit_sequence < creation.unit_sequence
      )
    UNION
    SELECT evidence.unit_id ${readKnowledge('evidence').from} evidence
    JOIN feedback_ref ON feedback_ref.id=evidence.evidence_object_ref_id
    WHERE evidence.tenant_id=${input.tenantId}::uuid AND evidence.workspace_key=${OBJECT_WIKI_WORKSPACE_KEY}::uuid
    UNION
    SELECT source.unit_id ${readKnowledge('source').from} source
    JOIN feedback_ref ON feedback_ref.id=source.source_object_ref_id
    WHERE source.tenant_id=${input.tenantId}::uuid AND source.workspace_key=${OBJECT_WIKI_WORKSPACE_KEY}::uuid
    ORDER BY unit_id
  `.execute(connection(db, input.tenantId))
}

export function readOwnedUnitCreationThread(db: Kysely<Database>, input: { tenantId: string; unitId: string; threadId: string; userId: string }) {
  return readKnowledge('transition').selectAs(connection(db, input.tenantId), 'creation')
          .innerJoin('chat_turn as turn', join => join.onRef('turn.tenant_id', '=', 'creation.tenant_id')
            .onRef('turn.id', '=', 'creation.origin_turn_id'))
          .innerJoin('agent_session_run as run', join => join.onRef('run.tenant_id', '=', 'creation.tenant_id')
            .onRef('run.id', '=', 'creation.origin_run_id').onRef('run.chat_turn_id', '=', 'turn.id')
            .onRef('run.session_id', '=', 'turn.agent_session_id'))
          .innerJoin('chat_threads as thread', join => join.onRef('thread.tenant_id', '=', 'turn.tenant_id')
            .onRef('thread.id', '=', 'turn.thread_id'))
          .select('turn.thread_id').where('creation.tenant_id', '=', input.tenantId)
          .where('creation.workspace_key', '=', OBJECT_WIKI_WORKSPACE_KEY)
          .where('creation.unit_id', '=', input.unitId).where('creation.transition_type', '=', 'created')
          .where('turn.thread_id', '=', input.threadId).where('turn.requested_by_user_id', '=', input.userId)
          .where('thread.owner_user_id', '=', input.userId).where('thread.visibility', '=', 'private')
          .where('thread.is_archived', '=', false).executeTakeFirst()
}

export async function readRetractionHeads(db: Kysely<Database>, input: { tenantId: string; unitId: string }) {
  const query = readKnowledge('head').select(connection(db, input.tenantId))
    .where('tenant_id', '=', input.tenantId)
    .select([sql<string>`encode(head_key_hash, 'hex')`.as('head_key_hash'), 'head_version'])
    .where('workspace_key', '=', OBJECT_WIKI_WORKSPACE_KEY)
    .where('current_unit_id', '=', input.unitId)
  const pageQuery = connection(db, input.tenantId).selectFrom(query.as('unit_heads'))
    .select(['head_key_hash', 'head_version'])
  return keysetPage({ query: pageQuery, key: 'head_key_hash', size: 33 })
}

export function readRetractionLifecycle(db: Kysely<Database>, input: { tenantId: string; unitId: string }) {
  return sql<{ unit_sequence: string | number; next_state: string }>`
        SELECT (SELECT max(t.unit_sequence) ${readKnowledge('transition').from} t
          WHERE t.tenant_id=${input.tenantId}::uuid AND t.workspace_key=${OBJECT_WIKI_WORKSPACE_KEY}::uuid
            AND t.unit_id=${input.unitId}::uuid) AS unit_sequence, next_state ${readKnowledge('transition').from}
        WHERE tenant_id=${input.tenantId}::uuid AND workspace_key=${OBJECT_WIKI_WORKSPACE_KEY}::uuid
          AND unit_id=${input.unitId}::uuid AND affected_head_key IS NULL
        ORDER BY unit_sequence DESC LIMIT 1
      `.execute(connection(db, input.tenantId))
}

export function readRestorableUnitTrash(db: Kysely<Database>, input: { tenantId: string; unitId: string }) {
  return sql<{ heads_json: Array<{head_key_hash: string; head_version: number}> }>`
        SELECT heads_json ${readKnowledge('trash').from} WHERE tenant_id=${input.tenantId}::uuid
          AND workspace_key=${OBJECT_WIKI_WORKSPACE_KEY}::uuid AND unit_id=${input.unitId}::uuid
          AND deleted_at IS NOT NULL AND purge_at > NOW()
      `.execute(connection(db, input.tenantId))
}

export function readRetractionRevision(db: Kysely<Database>, input: { tenantId: string; unitId: string }) {
  return sql<{ revision: string }>`SELECT max(unit_sequence)::text AS revision
        ${readKnowledge('transition').from} WHERE tenant_id=${input.tenantId}::uuid
          AND workspace_key=${OBJECT_WIKI_WORKSPACE_KEY}::uuid AND unit_id=${input.unitId}::uuid`.execute(connection(db, input.tenantId))
}

export function readReceiptMetadataPage(db: Kysely<Database>, input: { tenantId: string }, requestedIds: readonly string[], after?: string | null) {
  const query = readKnowledge('unit').select(connection(db, input.tenantId)).select(['id', 'subject_object_ref_id', 'label_key'])
      .where('tenant_id', '=', input.tenantId).where('workspace_key', '=', OBJECT_WIKI_WORKSPACE_KEY)
      .where(sql<boolean>`atomic_unit.id = ANY(${requestedIds}::uuid[])`)
      // AU4 never hydrates a trashed unit. Reject that same metadata here before paging
      // its entire subject timeline for a statement the reader cannot return.
      .where(sql<boolean>`NOT EXISTS (SELECT 1 ${readKnowledge('trash').from} trash
        WHERE trash.tenant_id=atomic_unit.tenant_id AND trash.workspace_key=atomic_unit.workspace_key
          AND trash.unit_id=atomic_unit.id AND trash.deleted_at IS NOT NULL)`)
  return keysetPage({ query, key: 'id', after })
}

export function readPriorOwnerDecision(db: Kysely<Database>, input: { tenantId: string; userId: string; value: string }) {
  return readKnowledge('unit').selectAs(connection(db, input.tenantId), 'unit')
      .innerJoin('object_ref as subject', join => join.onRef('subject.id', '=', 'unit.subject_object_ref_id').onRef('subject.tenant_id', '=', 'unit.tenant_id'))
      .innerJoin(readKnowledge('transition').as('transition'), join => join.onRef('transition.unit_id', '=', 'unit.id').onRef('transition.tenant_id', '=', 'unit.tenant_id'))
      .select('transition.created_at').where('unit.tenant_id', '=', input.tenantId)
      .where('subject.object_type', '=', 'user').where('subject.object_id', '=', input.userId)
      .where('transition.transition_type', 'in', ['user_retract', 'user_correct', 'user_relink'])
      .where(sql<boolean>`lower(regexp_replace(coalesce(unit.value_json ->> 'value', ''), '\\s+', ' ', 'g')) = ${input.value.normalize('NFC').replace(/\s+/gu, ' ').trim().toLocaleLowerCase()}`)
      .orderBy('transition.created_at', 'desc').executeTakeFirst()
}

export function readUnitOwnerDecision(db: Kysely<Database>, input: { tenantId: string; unitId: string }) {
  return readKnowledge('transition').select(connection(db, input.tenantId)).select('id')
      .where('tenant_id','=',input.tenantId).where('unit_id','=',input.unitId)
      .where('transition_type','in',['user_retract','user_correct','user_relink']).executeTakeFirst()
}

export function readReplacementSubject(db: Kysely<Database>, input: { tenantId: string; unitId: string }) {
  return readKnowledge('unit').selectAs(connection(db, input.tenantId), 'replacement_target')
        .innerJoin('object_ref as replacement_subject', join => join
          .onRef('replacement_subject.id', '=', 'replacement_target.subject_object_ref_id')
          .onRef('replacement_subject.tenant_id', '=', 'replacement_target.tenant_id'))
        .select(['replacement_subject.object_type', 'replacement_subject.object_id'])
        .where('replacement_target.tenant_id', '=', input.tenantId).where('replacement_target.workspace_key', '=', TENANT_WORKSPACE_KEY)
        .where('replacement_target.id', '=', input.unitId).where('replacement_subject.deleted_at', 'is', null)
        .where('replacement_subject.no_ai_usage', '=', false).executeTakeFirst()
}

export function readReplacementObjectLink(db: Kysely<Database>, input: { tenantId: string; unitId: string; objectType: string; objectId: string }) {
  return readKnowledge('link').selectAs(connection(db, input.tenantId), 'replacement_link')
            .innerJoin('object_ref as linked_object', join => join
              .onRef('linked_object.id', '=', 'replacement_link.object_ref_id')
              .onRef('linked_object.tenant_id', '=', 'replacement_link.tenant_id'))
            .select('replacement_link.unit_id').where('replacement_link.tenant_id', '=', input.tenantId)
            .where('replacement_link.workspace_key', '=', TENANT_WORKSPACE_KEY).where('replacement_link.unit_id', '=', input.unitId)
            .where('linked_object.object_type', '=', input.objectType).where('linked_object.object_id', '=', input.objectId)
            .where('linked_object.deleted_at', 'is', null).where('linked_object.no_ai_usage', '=', false).executeTakeFirst()
}

export function readStoredMemoryScope(db: Kysely<Database>, tenantId: string, unitId: string) {
  return readKnowledge('unit').selectAs(connection(db, tenantId), 'unit').innerJoin('object_ref as scope',join=>join
      .onRef('scope.id','=','unit.primary_scope_object_ref_id').onRef('scope.tenant_id','=','unit.tenant_id'))
      .select('scope.object_type').where('unit.tenant_id','=',tenantId).where('unit.id','=',unitId).executeTakeFirstOrThrow()
}
