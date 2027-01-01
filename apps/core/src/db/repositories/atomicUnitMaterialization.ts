import { readKnowledge } from './knowledgeRead'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import type { ChatAtomicUnitMaterializationSource } from '../../services/prepared-work/PreparedAtomicUnitChatMaterializationPipelineService'
import { TENANT_WORKSPACE_KEY } from '../../services/atomic-units/AtomicUnitStore'
import { resolveTenantConnection } from '../connection'
import { keysetPage } from '../paging'

function materializationConnection(db: Kysely<Database>, tenantId: string) {
  return db.isTransaction ? db : resolveTenantConnection(tenantId)
}

export async function readSavedAtomicSubjectLabelsPage(
  db: Kysely<Database>,
  source: Pick<ChatAtomicUnitMaterializationSource, 'tenantId' | 'requestedByUserId' | 'threadId'>,
  candidateUnitIds?: readonly string[],
  after?: string | null
) {
  const connection = materializationConnection(db, source.tenantId)
  const matched = readKnowledge('unit').selectAs(connection, 'unit')
    .innerJoin(readKnowledge('head').as('head'), (join) =>
      join
        .onRef('head.tenant_id', '=', 'unit.tenant_id')
        .onRef('head.workspace_key', '=', 'unit.workspace_key')
        .onRef('head.current_unit_id', '=', 'unit.id')
    )
    .innerJoin('object_ref as subject_ref', (join) =>
      join
        .onRef('subject_ref.tenant_id', '=', 'unit.tenant_id')
        .onRef('subject_ref.id', '=', 'unit.subject_object_ref_id')
    )
    .innerJoin('object_ref as primary_ref', (join) =>
      join
        .onRef('primary_ref.tenant_id', '=', 'unit.tenant_id')
        .onRef('primary_ref.id', '=', 'unit.primary_scope_object_ref_id')
    )
    .select(['unit.label_key', 'subject_ref.id as subject_ref_id'])
    .distinct()
    .where('unit.tenant_id', '=', source.tenantId)
    .where('unit.workspace_key', '=', TENANT_WORKSPACE_KEY)
    .where('head.exposure_state', '=', 'active')
    .where((eb) =>
      candidateUnitIds
        ? eb('unit.id', 'in', [...candidateUnitIds])
        : eb.or([
            eb.and([
              eb('subject_ref.object_type', '=', 'user'),
              eb('subject_ref.object_id', '=', source.requestedByUserId),
            ]),
            eb.and([
              eb('primary_ref.object_type', '=', 'chat_thread'),
              eb('primary_ref.object_id', '=', source.threadId),
            ]),
            eb.exists(
              eb
                .selectFrom(readKnowledge('evidence').as('evidence'))
                .innerJoin('object_ref as message_ref', (join) =>
                  join
                    .onRef('message_ref.tenant_id', '=', 'evidence.tenant_id')
                    .onRef('message_ref.id', '=', 'evidence.evidence_object_ref_id')
                )
                .innerJoin('chat_messages as message', 'message.id', 'message_ref.object_id')
                .innerJoin('chat_threads as thread', 'thread.id', 'message.thread_id')
                .select('evidence.id')
                .whereRef('evidence.tenant_id', '=', 'unit.tenant_id')
                .whereRef('evidence.workspace_key', '=', 'unit.workspace_key')
                .whereRef('evidence.unit_id', '=', 'unit.id')
                .where('thread.tenant_id', '=', source.tenantId)
                .where('thread.id', '=', source.threadId)
                .where('message_ref.object_type', '=', 'chat_message')
                .where('message.deleted_at', 'is', null)
            ),
          ])
    )
  const query = connection.selectFrom(matched.as('matched')).select(['subject_ref_id', 'label_key'])
  const page = await keysetPage({ query, key: ['subject_ref_id', 'label_key'], after })
  return page
}

export async function readAtomicConceptSubjectsPage(
  db: Kysely<Database>,
  source: Pick<ChatAtomicUnitMaterializationSource, 'tenantId'>,
  after?: string | null
) {
  const connection = materializationConnection(db, source.tenantId)
  const matched = readKnowledge('unit').selectAs(connection, 'unit')
    .innerJoin(readKnowledge('head').as('head'), (join) =>
      join
        .onRef('head.tenant_id', '=', 'unit.tenant_id')
        .onRef('head.workspace_key', '=', 'unit.workspace_key')
        .onRef('head.current_unit_id', '=', 'unit.id')
    )
    .select('unit.subject_object_ref_id')
    .distinct()
    .where('unit.tenant_id', '=', source.tenantId)
    .where('unit.workspace_key', '=', TENANT_WORKSPACE_KEY)
    .where('unit.label_key', '=', 'chat.source_fact')
    .where('unit.label_schema_version', '=', 3)
    .where('head.exposure_state', '=', 'active')
  const query = connection.selectFrom(matched.as('matched')).select(['subject_object_ref_id'])
  const page = await keysetPage({ query, key: 'subject_object_ref_id', after })
  return page
}

export async function readAtomicWholeSourceCandidatesPage(
  db: Kysely<Database>,
  source: Pick<ChatAtomicUnitMaterializationSource, 'tenantId' | 'userMessageId'>,
  sourceHash: Buffer,
  sourceVersion: string,
  after?: string | null
) {
  const connection = materializationConnection(db, source.tenantId)
  const matched = readKnowledge('unit').selectAs(connection, 'unit')
    .innerJoin('object_ref as subject_ref', (join) =>
      join
        .onRef('subject_ref.tenant_id', '=', 'unit.tenant_id')
        .onRef('subject_ref.id', '=', 'unit.subject_object_ref_id')
    )
    .innerJoin(readKnowledge('source').as('derivation'), (join) =>
      join
        .onRef('derivation.tenant_id', '=', 'unit.tenant_id')
        .onRef('derivation.workspace_key', '=', 'unit.workspace_key')
        .onRef('derivation.unit_id', '=', 'unit.id')
    )
    .innerJoin(readKnowledge('evidence').as('evidence'), (join) =>
      join
        .onRef('evidence.tenant_id', '=', 'unit.tenant_id')
        .onRef('evidence.workspace_key', '=', 'unit.workspace_key')
        .onRef('evidence.unit_id', '=', 'unit.id')
        .onRef('evidence.evidence_object_ref_id', '=', 'derivation.source_object_ref_id')
    )
    .innerJoin('object_ref as source_ref', (join) =>
      join
        .onRef('source_ref.tenant_id', '=', 'unit.tenant_id')
        .onRef('source_ref.id', '=', 'evidence.evidence_object_ref_id')
    )
    .innerJoin(readKnowledge('transition').as('transition'), (join) =>
      join
        .onRef('transition.tenant_id', '=', 'unit.tenant_id')
        .onRef('transition.workspace_key', '=', 'unit.workspace_key')
        .onRef('transition.unit_id', '=', 'unit.id')
    )
    .select(['unit.id as unit_id', 'unit.label_key', 'subject_ref.id as subject_ref_id'])
    .distinct()
    .where('unit.tenant_id', '=', source.tenantId)
    .where('unit.workspace_key', '=', TENANT_WORKSPACE_KEY)
    .where('unit.label_key', '=', 'chat.source_fact')
    .where('source_ref.object_type', '=', 'chat_message')
    .where('source_ref.object_id', '=', source.userMessageId)
    .where('derivation.source_version', '=', sourceVersion)
    .where('derivation.source_hash', '=', sourceHash)
    .where('evidence.source_version', '=', sourceVersion)
    .where('evidence.source_hash', '=', sourceHash)
    .where('evidence.locator_type', '=', 'text_span')
    .where('transition.next_state', 'in', ['inactive', 'active'])
    .where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom(readKnowledge('transition').as('later_transition'))
            .select('later_transition.id')
            .whereRef('later_transition.tenant_id', '=', 'transition.tenant_id')
            .whereRef('later_transition.workspace_key', '=', 'transition.workspace_key')
            .whereRef('later_transition.unit_id', '=', 'transition.unit_id')
            .whereRef('later_transition.unit_sequence', '>', 'transition.unit_sequence')
        )
      )
    )

  const query = connection
    .selectFrom(matched.as('matched'))
    .select(['unit_id', 'label_key', 'subject_ref_id'])
  const page = await keysetPage({ query, key: 'unit_id', after })
  return page
}

export async function readAtomicExplicitTurnMaterializationsPage(
  db: Kysely<Database>,
  source: Pick<ChatAtomicUnitMaterializationSource, 'tenantId' | 'turnId' | 'runId'>,
  subjectRefId: string,
  after?: string | null
) {
  const connection = materializationConnection(db, source.tenantId)
  const matched = connection
    .selectFrom('atomic_unit_candidate as explicit')
    .innerJoin(readKnowledge('operation').as('operation'), (join) =>
      join
        .onRef('operation.tenant_id', '=', 'explicit.tenant_id')
        .onRef('operation.workspace_key', '=', 'explicit.workspace_key')
        .onRef('operation.candidate_id', '=', 'explicit.id')
        .onRef('operation.candidate_created_at', '=', 'explicit.created_at')
    )
    .select([
      'operation.operation_id',
      'operation.unit_id',
      'explicit.id as candidate_id',
      sql<string>`explicit.created_at::text`.as('candidate_created_at'),
    ])
    .where('explicit.tenant_id', '=', source.tenantId)
    .where('explicit.workspace_key', '=', TENANT_WORKSPACE_KEY)
    .where('explicit.subject_object_ref_id', '=', subjectRefId)
    .where('explicit.origin_turn_id', '=', source.turnId)
    .where('explicit.origin_run_id', '=', source.runId)
    .where('explicit.label_key', '=', 'chat.source_fact')
    .where('explicit.label_schema_version', '=', 3)
    .where('operation.outcome', 'in', ['activated', 'duplicate_merged'])

  const query = connection
    .selectFrom(matched.as('matched'))
    .select(['operation_id', 'unit_id', 'candidate_id', 'candidate_created_at'])
  const rows: Array<{ unit_id: string | null; inherited_policy_json: Record<string, unknown> }> = []
  const page = await keysetPage({ query, key: ['operation_id'], after })
  if (page.rows.length) {
    // Detail of exactly the candidates admitted by this page; never one query per row.
    const details = await connection
      .selectFrom('atomic_unit_candidate')
      .where('tenant_id', '=', source.tenantId)
      .where('workspace_key', '=', TENANT_WORKSPACE_KEY)
      .where((eb) =>
        eb.or(
          page.rows.map((row) =>
            eb.and([
              eb('id', '=', row.candidate_id),
              sql<boolean>`created_at = ${row.candidate_created_at}::timestamptz`,
            ])
          )
        )
      )
      .select(['id', sql<string>`created_at::text`.as('created_at_text'), 'inherited_policy_json'])
      .execute()
    const policies = new Map(
      details.map((row) => [row.id + ':' + row.created_at_text, row.inherited_policy_json])
    )
    for (const row of page.rows) {
      const policy = policies.get(row.candidate_id + ':' + row.candidate_created_at)
      if (policy) rows.push({ unit_id: row.unit_id, inherited_policy_json: policy })
    }
  }
  return { rows, next: page.next }
}

export async function readAtomicCreatedInTurnPage(
  db: Kysely<Database>,
  source: Pick<ChatAtomicUnitMaterializationSource, 'tenantId' | 'turnId'>,
  after?: string | null
) {
  const connection = materializationConnection(db, source.tenantId)
  const query = readKnowledge('transition').select(connection)
    .select(['id', 'unit_id'])
    .where('tenant_id', '=', source.tenantId)
    .where('origin_turn_id', '=', source.turnId)
    .where('transition_type', '=', 'created')
  const page = await keysetPage({ query, key: 'id', after })
  return { rows: page.rows.map(({ id: _id, ...row }) => row), next: page.next }
}

export async function readAtomicClassicUpdateHead(
  db: Kysely<Database>,
  input: {
    tenantId: string
    unitId: string
    subjectRefId: string
    primaryScopeRefId: string
    labelKey: string
    labelMajorVersion: number
  }
) {
  const connection = materializationConnection(db, input.tenantId)
  return readKnowledge('head').select(connection)
    .select(['head_key_hash', 'cardinality_key'])
    .where('tenant_id', '=', input.tenantId)
    .where('workspace_key', '=', TENANT_WORKSPACE_KEY)
    .where('current_unit_id', '=', input.unitId)
    .where('exposure_state', '=', 'active')
    .where('subject_object_ref_id', '=', input.subjectRefId)
    .where('primary_scope_object_ref_id', '=', input.primaryScopeRefId)
    .where('label_key', '=', input.labelKey)
    .where('label_semantic_major_version', '=', input.labelMajorVersion)
    .forUpdate()
    .executeTakeFirst()
}

export async function readActiveAtomicRelationHead(
  db: Kysely<Database>,
  input: {
    tenantId: string
    unitId: string
    subjectRefId: string
    primaryScopeRefId: string
    labelKey: string
  }
) {
  return readKnowledge('head').select(materializationConnection(db, input.tenantId))
    .where('tenant_id', '=', input.tenantId)
    .where('workspace_key', '=', TENANT_WORKSPACE_KEY)
    .where('current_unit_id', '=', input.unitId)
    .where('subject_object_ref_id', '=', input.subjectRefId)
    .where('primary_scope_object_ref_id', '=', input.primaryScopeRefId)
    .where('label_key', '=', input.labelKey)
    .where('exposure_state', '=', 'active')
    .select(['head_key_hash', 'cardinality_key', 'head_version'])
    .forUpdate()
    .executeTakeFirst()
}

export async function readAtomicUnitSubject(
  db: Kysely<Database>,
  tenantId: string,
  unitId: string
) {
  return readKnowledge('unit').select(materializationConnection(db, tenantId))
    .where('tenant_id', '=', tenantId)
    .where('workspace_key', '=', TENANT_WORKSPACE_KEY)
    .where('id', '=', unitId)
    .select('subject_object_ref_id')
    .executeTakeFirst()
}

export async function readAtomicAssessmentAuthority(
  db: Kysely<Database>,
  tenantId: string,
  workspaceKey: string,
  unitId: string,
  assessmentId: string
) {
  return readKnowledge('assessment').select(materializationConnection(db, tenantId))
    .where('tenant_id', '=', tenantId)
    .where('workspace_key', '=', workspaceKey)
    .where('unit_id', '=', unitId)
    .where('id', '=', assessmentId)
    .select('resolved_authority_class')
    .executeTakeFirst()
}

export async function readRetractedAtomicAssertion(
  db: Kysely<Database>,
  tenantId: string,
  subjectRefId: string,
  labelKey: string,
  normalizedStatement: string,
  evidenceAddress: string,
  semanticFingerprint: string,
  additionalSemanticFingerprint?: string | readonly string[],
  additionalNormalizedStatement?: string
) {
  const connection = materializationConnection(db, tenantId)
  const additionalFingerprints =
    additionalSemanticFingerprint === undefined
      ? []
      : typeof additionalSemanticFingerprint === 'string'
        ? [additionalSemanticFingerprint]
        : additionalSemanticFingerprint
  const fingerprintMatches = sql`encode(unit.semantic_fingerprint, 'hex') IN (${sql.join(
    [semanticFingerprint, ...additionalFingerprints].map((value) => sql`${value}`)
  )})`
  const normalizedStatements =
    additionalNormalizedStatement === undefined
      ? [normalizedStatement]
      : [normalizedStatement, additionalNormalizedStatement]
  const normalizedMatches =
    normalizedStatements.length === 1
      ? sql`lower(btrim(regexp_replace(coalesce(unit.value_json->>'value', ''), ${'\\s+'}, ' ', 'g'))) = ${normalizedStatement}`
      : sql`lower(btrim(regexp_replace(coalesce(unit.value_json->>'value', ''), ${'\\s+'}, ' ', 'g'))) IN (${sql.join(
          normalizedStatements.map((value) => sql`${value}`)
        )})`
  return readKnowledge('transition').selectAs(connection, 'transition')
    .innerJoin(readKnowledge('unit').as('unit'), (join) =>
      join
        .onRef('unit.tenant_id', '=', 'transition.tenant_id')
        .onRef('unit.id', '=', 'transition.unit_id')
        .onRef('unit.workspace_key', '=', 'transition.workspace_key')
    )
    .select('unit.id')
    .where('unit.tenant_id', '=', tenantId)
    .where('unit.workspace_key', '=', TENANT_WORKSPACE_KEY)
    .where('unit.subject_object_ref_id', '=', subjectRefId)
    .where('unit.label_key', '=', labelKey)
    .where('transition.transition_type', '=', 'user_retract')
    .where(
      sql<boolean>`(
      ${fingerprintMatches}
      OR ${normalizedMatches}
      OR EXISTS (SELECT 1 ${readKnowledge('evidence', 'local').from} evidence
        WHERE evidence.tenant_id=unit.tenant_id AND evidence.workspace_key=unit.workspace_key AND evidence.unit_id=unit.id
          AND evidence.evidence_role='supporting'
          AND encode(evidence.canonical_address_hash, 'hex')=${evidenceAddress})
    )`
    )
    .limit(1)
    .executeTakeFirst()
}
