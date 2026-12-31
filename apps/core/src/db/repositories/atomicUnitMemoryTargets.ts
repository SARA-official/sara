import { readKnowledge } from './knowledgeRead'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import type { ChatMemoryPassSource } from '../../services/chat/memory-pass/ChatMemoryPassTrigger'
import type { ChatMemoryPassCandidates } from '../../services/chat/memory-pass/ChatMemoryPassCandidateBlock'
import { TENANT_WORKSPACE_KEY } from '../../services/atomic-units/AtomicUnitStoreDomain'
import { resolveTenantConnection } from '../connection'
import { keysetPage } from '../paging'

function connection(db: Kysely<Database>, tenantId: string) {
  return db.isTransaction ? db : resolveTenantConnection(tenantId)
}

/** Discover only active decisions in the owned thread's primary binding. AU4 admits their values. */
export function readThreadDecisionTargetsPage(
  db: Kysely<Database>, source: ChatMemoryPassSource, after?: string | null,
  exact?: { unitId: string } | { factMessageId: string },
) {
  const tenantDb = connection(db, source.tenantId)
  const unitId = exact && 'unitId' in exact ? exact.unitId : undefined
  const factMessageId = exact && 'factMessageId' in exact ? exact.factMessageId : undefined
  const query = tenantDb.selectFrom('chat_threads as thread')
    .innerJoin('object_ref as scope', join => join.onRef('scope.tenant_id', '=', 'thread.tenant_id')
      .onRef('scope.object_id', '=', 'thread.id').on('scope.object_type', '=', 'chat_thread'))
    .innerJoin(readKnowledge('unit').as('unit'), join => join.onRef('unit.tenant_id', '=', 'scope.tenant_id')
      .onRef('unit.primary_scope_object_ref_id', '=', 'scope.id'))
    .innerJoin('object_ref as subject', join => join.onRef('subject.tenant_id', '=', 'unit.tenant_id')
      .onRef('subject.id', '=', 'unit.subject_object_ref_id'))
    .innerJoin(readKnowledge('head').as('head'), join => join.onRef('head.tenant_id', '=', 'unit.tenant_id')
      .onRef('head.workspace_key', '=', 'unit.workspace_key').onRef('head.current_unit_id', '=', 'unit.id'))
    .innerJoin(readKnowledge('assessment').as('assessment'), join => join.onRef('assessment.tenant_id', '=', 'head.tenant_id')
      .onRef('assessment.workspace_key', '=', 'head.workspace_key').onRef('assessment.id', '=', 'head.current_assessment_id')
      .onRef('assessment.unit_id', '=', 'unit.id'))
    .where('thread.tenant_id', '=', source.tenantId).where('thread.id', '=', source.threadId)
    .where('thread.owner_user_id', '=', source.requestedByUserId).where('thread.is_archived', '=', false)
    .where('scope.deleted_at', 'is', null).where('scope.no_ai_usage', '=', false)
    .where('subject.deleted_at', 'is', null).where('subject.no_ai_usage', '=', false)
    .where('unit.workspace_key', '=', TENANT_WORKSPACE_KEY).where('head.exposure_state', '=', 'active')
    .where(eb => eb.or([
      eb.and([eb('unit.label_key', '=', 'chat.confirmed_decision'), eb('unit.label_schema_version', '=', 2),
        eb('assessment.resolved_authority_class', 'in', ['user_confirmed', 'user_attributed'])]),
      eb.and([eb('unit.label_key', '=', 'chat.source_fact'),
        eb('assessment.resolved_authority_class', '=', 'user_explicit')]),
    ]))
    .$if(unitId !== undefined, qb => qb.where('unit.id', '=', unitId!))
    .$if(factMessageId !== undefined, qb => qb.where('unit.label_key', '=', 'chat.source_fact')
      .where(eb => eb.exists(eb.selectFrom(readKnowledge('evidence').as('evidence'))
        .innerJoin('object_ref as original', join => join.onRef('original.tenant_id', '=', 'evidence.tenant_id')
          .onRef('original.id', '=', 'evidence.evidence_object_ref_id'))
        .select('evidence.id').whereRef('evidence.tenant_id', '=', 'unit.tenant_id')
        .whereRef('evidence.workspace_key', '=', 'unit.workspace_key').whereRef('evidence.unit_id', '=', 'unit.id')
        .where('original.object_type', '=', 'chat_message').where('original.object_id', '=', factMessageId!)
        .where('original.deleted_at', 'is', null).where('original.no_ai_usage', '=', false)
        .where(sql<boolean>`original.source_version::text=evidence.source_version and original.source_hash=encode(evidence.source_hash,'hex')`))))
    .select(['unit.id as unit_id', 'unit.label_key', 'subject.object_type as subject_type', 'subject.object_id as subject_id'])
    .distinct()
  const pageQuery = tenantDb.selectFrom(query.as('decision_targets')).selectAll()
  return keysetPage({ query: pageQuery, key: 'unit_id', after })
}

type RuleMessageEvidence = { objectRefId: string; version: string; hash: string }

/** Enumerate rule head IDs bound to both originals. AU4 still decides which assertions may be read. */
export function readAgreementRuleTargetsPage(
  db: Kysely<Database>, source: ChatMemoryPassSource,
  confirmation: RuleMessageEvidence, proposal: RuleMessageEvidence, after: string | null,
) {
  const tenantDb = connection(db, source.tenantId)
  const query = readKnowledge('evidence').selectAs(tenantDb, 'confirmation')
    .innerJoin(readKnowledge('evidence').as('proposal'), join => join.onRef('proposal.tenant_id', '=', 'confirmation.tenant_id')
      .onRef('proposal.workspace_key', '=', 'confirmation.workspace_key').onRef('proposal.unit_id', '=', 'confirmation.unit_id'))
    .innerJoin(readKnowledge('head').as('head'), join => join.onRef('head.tenant_id', '=', 'confirmation.tenant_id')
      .onRef('head.workspace_key', '=', 'confirmation.workspace_key').onRef('head.current_unit_id', '=', 'confirmation.unit_id'))
    .innerJoin('object_ref as scope', join => join.onRef('scope.tenant_id', '=', 'head.tenant_id')
      .onRef('scope.id', '=', 'head.primary_scope_object_ref_id').onRef('scope.id', '=', 'head.subject_object_ref_id'))
    .where('confirmation.tenant_id', '=', source.tenantId).where('confirmation.workspace_key', '=', TENANT_WORKSPACE_KEY)
    .where('confirmation.evidence_role', '=', 'independent_confirmation')
    .where('confirmation.evidence_object_ref_id', '=', confirmation.objectRefId)
    .where('confirmation.source_version', '=', confirmation.version).where('confirmation.source_hash', '=', Buffer.from(confirmation.hash, 'hex'))
    .where('proposal.evidence_role', '=', 'contextual').where('proposal.evidence_object_ref_id', '=', proposal.objectRefId)
    .where('proposal.source_version', '=', proposal.version).where('proposal.source_hash', '=', Buffer.from(proposal.hash, 'hex'))
    .where('head.label_key', '=', 'chat.stable_constraint').where('head.exposure_state', '=', 'active')
    .where(eb => eb.or([
      eb.and([eb('scope.object_type', '=', 'user'), eb('scope.object_id', '=', source.requestedByUserId)]),
      eb.and([eb('scope.object_type', '=', 'chat_thread'), eb('scope.object_id', '=', source.threadId)]),
    ]))
    .select('confirmation.unit_id').distinct()
  return keysetPage({ query: tenantDb.selectFrom(query.as('bound_rules')).selectAll(), key: 'unit_id', after })
}

export function readPreviousMemoryTargetsPage(
  db: Kysely<Database>,
  source: ChatMemoryPassSource,
  previousMessageId: string,
  after?: string | null
) {
  const tenantDb = connection(db, source.tenantId)
  const scopedDb = tenantDb
    .with(
      (cte) => cte('authorized_turns').materialized(),
      (qb) =>
        qb
          .selectFrom('chat_turn as turn')
          .innerJoin('chat_threads as thread', (join) =>
            join
              .onRef('thread.tenant_id', '=', 'turn.tenant_id')
              .onRef('thread.id', '=', 'turn.thread_id')
          )
          .select(['turn.tenant_id', 'turn.id'])
          .where('turn.tenant_id', '=', source.tenantId)
          .where('turn.thread_id', '=', source.threadId)
          .where('turn.requested_by_user_id', '=', source.requestedByUserId)
          .where('turn.user_message_id', '=', previousMessageId)
          .where('thread.owner_user_id', '=', source.requestedByUserId)
          .where('thread.is_archived', '=', false)
    )
    .with(
      (cte) => cte('target_creations').materialized(),
      (qb) =>
        qb
          .selectFrom('authorized_turns as turn')
          .crossJoinLateral((eb) =>
            eb
              .selectFrom(readKnowledge('transition').as('creation'))
              .select([
                'creation.tenant_id',
                'creation.workspace_key',
                'creation.unit_id',
                'creation.id',
              ])
              .whereRef('creation.tenant_id', '=', 'turn.tenant_id')
              .whereRef('creation.origin_turn_id', '=', 'turn.id')
              .where('creation.tenant_id', '=', source.tenantId)
              .where('creation.workspace_key', '=', TENANT_WORKSPACE_KEY)
              .where('creation.transition_type', '=', 'created')
              // Keep the transition lookup driven by the authorized turn under RLS.
              .offset(sql.lit(0))
              .as('creation')
          )
          .selectAll('creation')
    )
  const pageQuery = scopedDb
    .selectFrom((eb) =>
      eb
        .selectFrom('target_creations as creation')
        .innerJoin(readKnowledge('unit').as('unit'), (join) =>
          join
            .onRef('unit.tenant_id', '=', 'creation.tenant_id')
            .onRef('unit.workspace_key', '=', 'creation.workspace_key')
            .onRef('unit.id', '=', 'creation.unit_id')
        )
        .innerJoin(readKnowledge('head').as('head'), (join) =>
          join
            .onRef('head.tenant_id', '=', 'creation.tenant_id')
            .onRef('head.current_unit_id', '=', 'creation.unit_id')
        )
        .select(['creation.unit_id', 'creation.id as creation_id', 'head.id as head_id'])
        .where('head.workspace_key', '=', TENANT_WORKSPACE_KEY)
        .where('head.exposure_state', '=', 'active')
        .where('unit.label_key', '!=', 'sara.chat_note')
        .as('memory_targets')
    )
    .select(['unit_id', 'creation_id', 'head_id'])
  return keysetPage({ query: pageQuery, key: ['creation_id', 'head_id'], after })
}

const objectType = (type: ChatMemoryPassCandidates['objects'][number]['type']) =>
  type === 'person' ? 'contact' : type === 'topic' ? 'initiative' : 'company'

/**
 * The entries a memory pass may compare with, best match first, as identities only. Known are the current entries
 * about the user, the thread and the objects of the turn, and those linked to these objects. The order fuses words
 * with nearness in one statement, so the pass opens the first ones instead of every entry of a person.
 * AU4 still decides which of them may be read.
 */
export async function readMemoryCandidateOrder(db: Kysely<Database>, source: ChatMemoryPassSource, input: {
  objects: ChatMemoryPassCandidates['objects']; labels: readonly string[]; question: string
}) {
  const { rows } = await sql<{ unit_id: string; words: number }>`
    WITH named AS MATERIALIZED (
      SELECT ref.id, ref.object_type FROM public.object_ref AS ref
      WHERE ref.tenant_id = ${source.tenantId}::uuid AND ref.deleted_at IS NULL AND NOT ref.no_ai_usage
        AND (ref.object_type, ref.object_id) IN (${sql.join([
          sql`('user', ${source.requestedByUserId}::uuid)`, sql`('chat_thread', ${source.threadId}::uuid)`,
          ...input.objects.map(object => sql`(${objectType(object.type)}, ${object.id}::uuid)`),
        ])})
    ), ids AS MATERIALIZED (
      SELECT head.current_unit_id AS id FROM named
      ${readKnowledge('head').join} AS head ON head.tenant_id = ${source.tenantId}::uuid AND head.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
        AND head.subject_object_ref_id = named.id AND head.exposure_state = 'active' AND head.label_key = ANY(${[...input.labels]}::text[])
      UNION
      SELECT link.unit_id FROM named
      ${readKnowledge('link').join} AS link ON link.tenant_id = ${source.tenantId}::uuid AND link.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
        AND link.object_ref_id = named.id
      WHERE named.object_type NOT IN ('user', 'chat_thread')
    ), asked AS MATERIALIZED (
      SELECT tsvector_to_array(to_tsvector('simple', ${input.question})) AS words
    )
    SELECT unit.id::text AS unit_id, cardinality(ARRAY(
      SELECT unnest(tsvector_to_array(unit.search_tsv)) INTERSECT SELECT unnest(asked.words)))::int AS words
    FROM asked CROSS JOIN ids
    ${readKnowledge('unit').join} AS unit ON unit.tenant_id = ${source.tenantId}::uuid AND unit.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid AND unit.id = ids.id
    ${readKnowledge('head').join} AS current ON current.tenant_id = unit.tenant_id AND current.workspace_key = unit.workspace_key
      AND current.current_unit_id = unit.id AND current.exposure_state = 'active'
    WHERE unit.label_key <> 'sara.chat_note'
    GROUP BY unit.id, unit.search_tsv, unit.observed_at, asked.words
    ORDER BY words DESC, unit.observed_at DESC, unit.id
  `.execute(connection(db, source.tenantId))
  return rows
}

export function readMissingMemoryTargetMetadataPage(
  db: Kysely<Database>,
  source: ChatMemoryPassSource,
  missing: string[],
  after?: string | null
) {
  const query = readKnowledge('unit').selectAs(connection(db, source.tenantId), 'unit')
    .where('unit.tenant_id', '=', source.tenantId)
    .innerJoin('object_ref as scope', (join) =>
      join
        .onRef('scope.tenant_id', '=', 'unit.tenant_id')
        .onRef('scope.id', '=', 'unit.primary_scope_object_ref_id')
    )
    .innerJoin('object_ref as subject', (join) =>
      join
        .onRef('subject.tenant_id', '=', 'unit.tenant_id')
        .onRef('subject.id', '=', 'unit.subject_object_ref_id')
    )
    .select(['unit.id', 'scope.object_type as scope_type', 'subject.object_type as subject_type'])
    .where('unit.workspace_key', '=', TENANT_WORKSPACE_KEY)
    .where('unit.id', 'in', missing)
  const pageQuery = connection(db, source.tenantId)
    .selectFrom(query.as('memory_targets'))
    .select(['id', 'scope_type', 'subject_type'])
  return keysetPage({ query: pageQuery, key: 'id', after })
}

export function readMemoryTargetAuthorityPage(
  db: Kysely<Database>,
  source: ChatMemoryPassSource,
  unitIds: string[],
  after?: string | null
) {
  const query = readKnowledge('head').selectAs(connection(db, source.tenantId), 'head')
    .where('head.tenant_id', '=', source.tenantId)
    .innerJoin(readKnowledge('assessment').as('assessment'), (join) =>
      join
        .onRef('assessment.tenant_id', '=', 'head.tenant_id')
        .onRef('assessment.id', '=', 'head.current_assessment_id')
        .onRef('assessment.workspace_key', '=', 'head.workspace_key')
        .onRef('assessment.unit_id', '=', 'head.current_unit_id')
    )
    .select(['head.id', 'head.current_unit_id as unit_id', 'assessment.resolved_authority_class'])
    .where('head.workspace_key', '=', TENANT_WORKSPACE_KEY)
    .where('head.exposure_state', '=', 'active')
    .where('head.current_unit_id', 'in', unitIds)
  const pageQuery = connection(db, source.tenantId)
    .selectFrom(query.as('memory_targets'))
    .select(['id', 'unit_id', 'resolved_authority_class'])
  return keysetPage({ query: pageQuery, key: 'id', after })
}

export function readMemoryOwnerDecisionsPage(
  db: Kysely<Database>,
  source: ChatMemoryPassSource,
  after?: string | null
) {
  const query = readKnowledge('transition').selectAs(connection(db, source.tenantId), 'decision')
    .where('decision.tenant_id', '=', source.tenantId)
    .innerJoin(readKnowledge('unit').as('unit'), (join) =>
      join
        .onRef('unit.id', '=', 'decision.unit_id')
        .onRef('unit.tenant_id', '=', 'decision.tenant_id')
        .onRef('unit.workspace_key', '=', 'decision.workspace_key')
    )
    .innerJoin('object_ref as subject', (join) =>
      join
        .onRef('subject.id', '=', 'unit.subject_object_ref_id')
        .onRef('subject.tenant_id', '=', 'unit.tenant_id')
    )
    .select(['decision.id', 'decision.unit_id', 'decision.transition_type', 'decision.created_at'])
    .where('subject.object_type', '=', 'user')
    .where('subject.object_id', '=', source.requestedByUserId)
    .where('decision.transition_type', 'in', ['user_retract', 'user_correct', 'user_relink'])
    .orderBy('decision.created_at', 'desc')
  const pageQuery = connection(db, source.tenantId)
    .selectFrom(query.as('memory_targets'))
    .select(['id', 'unit_id', 'transition_type', 'created_at'])
  return keysetPage({
    query: pageQuery,
    key: [{ column: 'created_at', direction: 'desc' }, 'id'],
    after,
  })
}
