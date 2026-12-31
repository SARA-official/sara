import { readKnowledge, withKnowledgeReadMode } from './knowledgeRead'
import { sql, type Kysely, type RawBuilder } from 'kysely'
import type { Database } from '../../config/database'
import type { ExactMailSource } from '../../services/atomic-units/ExactMailContextSource'
import { exactMailUnitPredicate } from './atomicUnitExactMail'
import { TENANT_WORKSPACE_KEY } from '../../services/atomic-units/AtomicUnitStoreDomain'
import { resolveTenantConnection } from '../connection'
import { keysetPage } from '../paging'
function connection(db: Kysely<Database>, tenantId: string) {
  return db.isTransaction ? db : resolveTenantConnection(tenantId)
}

export function readLearningEvidencePage(
  db: Kysely<Database>,
  tenantId: string,
  unitId: string,
  after?: string | null
) {
  const query = readKnowledge('evidence').select(connection(db, tenantId))
    .select(['id', 'locator_json'])
    .where('tenant_id', '=', tenantId)
    .where('workspace_key', '=', '00000000-0000-0000-0000-000000000000')
    .where('unit_id', '=', unitId)
    .where('locator_type', '=', 'text_span')
  return keysetPage({ query: query, key: 'id', after })
}

export function readExactMailSubjectsPage(
  db: Kysely<Database>,
  tenantId: string,
  exactSources: readonly ExactMailSource[],
  after?: string | null
) {
  const query = readKnowledge('unit').select(connection(db, tenantId))
    .select('subject_object_ref_id')
    .distinct()
    .where('tenant_id', '=', tenantId)
    .where(
      exactMailUnitPredicate(
        sql.ref('atomic_unit.id'),
        exactSources,
        sql.ref('atomic_unit.tenant_id'),
        sql.ref('atomic_unit.workspace_key')
      )
    )
  return keysetPage({ query: query, key: 'subject_object_ref_id', after })
}

export function readChatNoteInventoryPage(
  db: Kysely<Database>,
  tenantId: string,
  threadId: string,
  after?: string | null
) {
  const query = readKnowledge('unit').selectAs(connection(db, tenantId), 'unit')
    .innerJoin('object_ref as subject', (join) =>
      join
        .onRef('subject.tenant_id', '=', 'unit.tenant_id')
        .onRef('subject.id', '=', 'unit.subject_object_ref_id')
    )
    .innerJoin(readKnowledge('head').as('head'), (join) =>
      join
        .onRef('head.tenant_id', '=', 'unit.tenant_id')
        .onRef('head.workspace_key', '=', 'unit.workspace_key')
        .onRef('head.current_unit_id', '=', 'unit.id')
    )
    .select('unit.id')
    .distinct()
    .where('unit.tenant_id', '=', tenantId)
    .where('unit.workspace_key', '=', TENANT_WORKSPACE_KEY)
    .where('unit.label_key', '=', 'sara.chat_note')
    .where('subject.object_type', '=', 'chat_thread')
    .where('subject.object_id', '=', threadId)
    .where('head.exposure_state', 'in', ['active', 'contested'])
  const pageQuery = connection(db, tenantId).selectFrom(query.as('inventory')).select(['id'])
  return keysetPage({ query: pageQuery, key: 'id', after })
}

function preferenceHeads(db: Kysely<Database>, tenantId: string, subjectId: string, userId: string, labels: readonly string[]) {
  return readKnowledge('head').select(db)
    .where('tenant_id', '=', tenantId)
    .where('workspace_key', '=', TENANT_WORKSPACE_KEY)
    .where('subject_object_ref_id', '=', subjectId)
    .where('subject_object_ref_id', 'in', eb => eb.selectFrom('object_ref')
      .select('id').where('tenant_id', '=', tenantId).where('object_type', '=', 'user')
      .where('object_id', '=', userId).where('deleted_at', 'is', null).where('no_ai_usage', '=', false))
    .where('label_key', 'in', [...labels])
    .where('exposure_state', 'in', ['active', 'contested'])
}

function preferencePage(trx: Kysely<Database>, tenantId: string, subjectId: string, userId: string,
  labels: readonly string[], after?: string | null) {
  const query = preferenceHeads(trx, tenantId, subjectId, userId, labels)
    .select(['id', 'current_unit_id', 'current_assessment_id', 'head_version', 'label_key', 'exposure_state'])
  return keysetPage({ query, key: 'id', after })
}

export function readPreferenceHeadsPage(db: Kysely<Database>, tenantId: string, subjectId: string, userId: string,
  labels: readonly string[], after?: string | null) {
  return withKnowledgeReadMode(connection(db, tenantId), 'point', trx =>
    preferencePage(trx, tenantId, subjectId, userId, labels, after))
}

export function readPreferenceHeads(db: Kysely<Database>, tenantId: string, subjectId: string, userId: string,
  labels: readonly string[]) {
  return withKnowledgeReadMode(connection(db, tenantId), 'point', async trx => {
    const rows = []
    let after: string | null = null
    do {
      const page = await preferencePage(trx, tenantId, subjectId, userId, labels, after)
      rows.push(...page.rows)
      after = page.next
    } while (after)
    return rows
  })
}

export function readPreferenceHead(db: Kysely<Database>, tenantId: string, subjectId: string, userId: string,
  labels: readonly string[]) {
  return withKnowledgeReadMode(connection(db, tenantId), 'point', trx =>
    preferenceHeads(trx, tenantId, subjectId, userId, labels).select('head_key_hash').executeTakeFirst())
}

export function countChatNoteHeads(db: Kysely<Database>, tenantId: string, subjectId: string) {
  return chatNoteHeadCountQuery(connection(db, tenantId), tenantId, subjectId).executeTakeFirst()
}

export function chatNoteHeadCountQuery(db: Kysely<Database>, tenantId: string, subjectId: string | RawBuilder<string>) {
  return readKnowledge('head').select(db)
    .select((eb) => eb.fn.countAll<string>().as('count'))
    .where('tenant_id', '=', tenantId)
    .where('workspace_key', '=', TENANT_WORKSPACE_KEY)
    .where('label_key', '=', 'sara.chat_note')
    .where('subject_object_ref_id', '=', subjectId)
    .where('exposure_state', 'in', ['active', 'contested'])
}
