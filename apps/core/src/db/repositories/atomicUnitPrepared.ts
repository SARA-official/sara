import { readKnowledge } from './knowledgeRead'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import type { PreparedAtomicRepresentationInput } from '../../services/prepared-work/PreparedAtomicUnitRepresentationService'
import type { AtomicUnitRepresentationBindingRow } from '../../services/atomic-units/AtomicUnitRepresentationStore'
import { TENANT_WORKSPACE_KEY } from '../../services/atomic-units/AtomicUnitStoreDomain'
import { currentExplicitCorrection, currentCorrectionSource } from './atomicUnitCorrectionSelectors'
import { resolveTenantConnection } from '../connection'
import { keysetPage } from '../paging'
function connection(db: Kysely<Database>, tenantId: string) {
  return db.isTransaction ? db : resolveTenantConnection(tenantId)
}

export const DOOR_REPRESENTATION_DELIVERY = 'knowledge-door.representation-delivery.v1'

export async function requireKnowledgeDoorMembership(db: Kysely<Database>, tenantId: string, userId: string) {
  const roles = await db.selectFrom('user_roles').select('role').where('tenant_id', '=', tenantId)
    .where('user_id', '=', userId).where('role', 'in', ['admin', 'user']).execute()
  if (roles.length !== 1) throw new Error('KNOWLEDGE_DOOR_ACTOR_UNAVAILABLE')
  return roles[0]!.role
}

export async function requireDoorDeliverySource(
  db: Kysely<Database>, tenantId: string, operationId: string, objectRefId: string
) {
  const event = await db.selectFrom('atomic_unit_outbox as event')
    .innerJoin(readKnowledge('operation').as('op'), join => join
      .onRef('op.tenant_id', '=', 'event.tenant_id')
      .onRef('op.workspace_key', '=', 'event.workspace_key')
      .onRef('op.operation_id', '=', 'event.operation_id'))
    .select('op.unit_id')
    .where('event.tenant_id', '=', tenantId)
    .where('event.workspace_key', '=', TENANT_WORKSPACE_KEY)
    .where('event.operation_id', '=', operationId)
    .where(sql<boolean>`${objectRefId}::uuid = ANY(event.source_object_ref_ids)`)
    .executeTakeFirst()
  if (!event?.unit_id) throw new Error('KNOWLEDGE_DOOR_DELIVERY_OPERATION_INVALID')
}

export interface OwnerRow {
  id: string
  unit_id: string
  subject_ref: string
  workspace_key: string
  head_key: string | null
  head_version: string | null
  sensitivity: 'public' | 'internal' | 'confidential' | 'sensitive' | 'restricted'
}

export function readAtomicRepresentationGeneration(
  db: Kysely<Database>,
  input: Pick<PreparedAtomicRepresentationInput, 'tenantId' | 'objectRefId' | 'correctionUnitId'>,
  sourceHash: string
) {
  return sql<{ generation: string; count: string }>`
      SELECT count(*)::text AS count,
        md5(COALESCE(string_agg(head.id::text || ':' || head.head_version::text || ':' || head.current_unit_id::text,
          ',' ORDER BY head.id), '')) AS generation
      ${readKnowledge('head').from} head
      WHERE head.tenant_id=${input.tenantId}::uuid AND head.workspace_key=${TENANT_WORKSPACE_KEY}::uuid
        AND head.exposure_state='active' AND head.current_unit_id IS NOT NULL
        ${
          input.correctionUnitId
            ? sql`AND head.current_unit_id::text=${input.correctionUnitId}
          AND ${currentExplicitCorrection(sql`${input.tenantId}::uuid`, sql`${input.correctionUnitId}`)}
          AND ${currentCorrectionSource(
            sql`${input.tenantId}::uuid`,
            sql`${input.correctionUnitId}`,
            sql`${input.objectRefId}::uuid`,
            sql`${sourceHash}`
          )}`
            : sql``
        }
        AND EXISTS (SELECT 1 ${readKnowledge('source').from} lineage
          WHERE lineage.tenant_id=head.tenant_id AND lineage.workspace_key=head.workspace_key
            AND lineage.unit_id=head.current_unit_id AND lineage.source_object_ref_id=${input.objectRefId}::uuid
            AND encode(lineage.source_hash,'hex')=${sourceHash})
    `.execute(connection(db, input.tenantId))
}

export function readAtomicCorrectionActor(
  db: Kysely<Database>,
  input: Pick<PreparedAtomicRepresentationInput, 'tenantId' | 'correctionUnitId'>
) {
  return sql<{ user_id: string }>`
      SELECT actor.user_id ${readKnowledge('unit').from} AS corrected
      JOIN public.user_profiles AS actor ON actor.tenant_id=corrected.tenant_id
        AND actor.user_id=corrected.creation_origin_ref
      WHERE corrected.tenant_id=${input.tenantId}::uuid AND corrected.id::text=${input.correctionUnitId}
        AND ${currentExplicitCorrection(sql`${input.tenantId}::uuid`, sql`${input.correctionUnitId}`)}
    `.execute(connection(db, input.tenantId))
}

export function readAtomicRepresentationOwnersPage(
  db: Kysely<Database>,
  input: Pick<PreparedAtomicRepresentationInput, 'tenantId' | 'objectRefId' | 'correctionUnitId'>,
  sourceHash: string,
  after: string | null
) {
  const rows = sql<OwnerRow>`(
          SELECT head.id, unit.id AS unit_id, head.subject_object_ref_id AS subject_ref,
            head.workspace_key, encode(head.head_key_hash,'hex') AS head_key,
            head.head_version::text AS head_version, unit.sensitivity
          ${readKnowledge('head').from} head ${readKnowledge('unit').join} unit
            ON unit.tenant_id=head.tenant_id AND unit.workspace_key=head.workspace_key AND unit.id=head.current_unit_id
          WHERE head.tenant_id=${input.tenantId}::uuid AND head.workspace_key=${TENANT_WORKSPACE_KEY}::uuid
            AND head.exposure_state='active'
            ${
              input.correctionUnitId
                ? sql`AND unit.id::text=${input.correctionUnitId}
              AND ${currentExplicitCorrection(sql`${input.tenantId}::uuid`, sql`${input.correctionUnitId}`)}`
                : sql``
            }
            AND EXISTS (SELECT 1 ${readKnowledge('source').from} lineage
              WHERE lineage.tenant_id=unit.tenant_id AND lineage.workspace_key=unit.workspace_key AND lineage.unit_id=unit.id
                AND lineage.source_object_ref_id=${input.objectRefId}::uuid AND encode(lineage.source_hash,'hex')=${sourceHash})
        )`
  const query = connection(db, input.tenantId)
    .selectFrom(rows.as('owners'))
    .select([
      'id',
      'unit_id',
      'subject_ref',
      'workspace_key',
      'head_key',
      'head_version',
      'sensitivity',
    ])
  return keysetPage({ query, key: 'id', after, size: 25 })
}

type DevelopmentRepresentationInput = Pick<PreparedAtomicRepresentationInput, 'tenantId' | 'objectRefId'>

export interface DevelopmentRepresentationOwnerRow extends OwnerRow {
  label_key: string
  unit_type: string
  value_json: unknown
  semantic_fingerprint: string
  canonical_meaning_hash: string
  source_version: string | null
}

function developmentRepresentationUnits(input: DevelopmentRepresentationInput) {
  return sql<{ id: string }>`
    SELECT DISTINCT unit.id
    ${readKnowledge('source').from} AS lineage
    ${readKnowledge('unit').join} AS unit
      ON unit.tenant_id = lineage.tenant_id AND unit.workspace_key = lineage.workspace_key
      AND unit.id = lineage.unit_id
    WHERE lineage.tenant_id = ${input.tenantId}::uuid
      AND lineage.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
      AND lineage.source_object_ref_id = ${input.objectRefId}::uuid
      AND unit.label_key LIKE 'dev.%'
  `
}

export function readDevelopmentRepresentationGeneration(
  db: Kysely<Database>,
  input: DevelopmentRepresentationInput
) {
  return sql<{ generation: string; count: string }>`
    SELECT count(*)::text AS count,
      md5(COALESCE(string_agg(id::text, ',' ORDER BY id), '')) AS generation
    FROM (${developmentRepresentationUnits(input)}) AS units
  `.execute(connection(db, input.tenantId))
}

function developmentRepresentationOwners(
  db: Kysely<Database>,
  input: DevelopmentRepresentationInput,
  sourceHash: string,
  userId: string,
  unitId?: string
) {
  const rows = sql<DevelopmentRepresentationOwnerRow>`(
    SELECT unit.id, unit.id AS unit_id, unit.subject_object_ref_id AS subject_ref, unit.workspace_key,
      encode(head.head_key_hash, 'hex') AS head_key, head.head_version::text AS head_version,
      unit.label_key, unit.unit_type, unit.value_json, unit.sensitivity,
      encode(unit.semantic_fingerprint, 'hex') AS semantic_fingerprint,
      encode(unit.canonical_meaning_hash, 'hex') AS canonical_meaning_hash,
      CASE WHEN NOT EXISTS (
        SELECT 1 ${readKnowledge('trash').from} AS trash
        WHERE trash.tenant_id = unit.tenant_id AND trash.workspace_key = unit.workspace_key
          AND trash.unit_id = unit.id AND trash.deleted_at IS NOT NULL
      ) AND NOT EXISTS (
        SELECT 1 FROM public.object_ref AS policy
        WHERE policy.tenant_id = unit.tenant_id AND policy.object_type = 'atomic_unit'
          AND policy.object_id = unit.id
          AND (policy.no_ai_usage OR policy.deleted_at IS NOT NULL
            OR (policy.visibility_scope <> 'tenant' AND policy.owner_user_id IS DISTINCT FROM ${userId}::uuid))
      ) AND NOT EXISTS (
        SELECT 1 ${readKnowledge('source').from} AS derivation
        LEFT JOIN public.object_ref AS ref
          ON ref.tenant_id = derivation.tenant_id AND ref.id = derivation.source_object_ref_id
        WHERE derivation.tenant_id = unit.tenant_id AND derivation.workspace_key = unit.workspace_key
          AND derivation.unit_id = unit.id
          AND (ref.id IS NULL OR ref.no_ai_usage OR ref.deleted_at IS NOT NULL
            OR (ref.visibility_scope <> 'tenant' AND ref.owner_user_id IS DISTINCT FROM ${userId}::uuid)
            OR ref.source_version::text IS DISTINCT FROM derivation.source_version
            OR ref.source_hash IS DISTINCT FROM encode(derivation.source_hash, 'hex'))
      ) THEN source.source_version::text END AS source_version
    FROM (${developmentRepresentationUnits(input)}) AS units
    ${readKnowledge('unit').join} AS unit
      ON unit.tenant_id = ${input.tenantId}::uuid AND unit.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
      AND unit.id = units.id
    JOIN public.object_ref AS source
      ON source.tenant_id = unit.tenant_id AND source.id = ${input.objectRefId}::uuid
      AND source.object_type = 'dev_ledger_event' AND source.source_hash = ${sourceHash}
    LEFT JOIN LATERAL (
      SELECT h.head_key_hash, h.head_version
      ${readKnowledge('head').from} AS h
      WHERE h.tenant_id = unit.tenant_id AND h.workspace_key = unit.workspace_key
        AND h.current_unit_id = unit.id AND h.exposure_state = 'active'
      ORDER BY h.id
      LIMIT 1
    ) AS head ON TRUE
    ${unitId ? sql`WHERE unit.id = ${unitId}::uuid` : sql``}
  )`
  return connection(db, input.tenantId).selectFrom(rows.as('owners')).selectAll()
}

export function readDevelopmentRepresentationOwnersPage(
  db: Kysely<Database>,
  input: DevelopmentRepresentationInput,
  sourceHash: string,
  userId: string,
  after: string | null
) {
  const query = developmentRepresentationOwners(db, input, sourceHash, userId)
  return keysetPage({ query, key: 'id', after, size: 25 })
}

export function readDevelopmentRepresentationOwner(
  db: Kysely<Database>,
  input: DevelopmentRepresentationInput,
  sourceHash: string,
  userId: string,
  unitId: string
) {
  return developmentRepresentationOwners(db, input, sourceHash, userId, unitId).executeTakeFirst()
}

export function lockAtomicRepresentationOwner(
  db: Kysely<Database>,
  tenantId: string,
  owner: OwnerRow
) {
  if (owner.head_key === null || owner.head_version === null) return undefined
  return readKnowledge('head').select(connection(db, tenantId))
    .select('id')
    .where('tenant_id', '=', tenantId)
    .where('id', '=', owner.id)
    .where('workspace_key', '=', owner.workspace_key)
    .where('current_unit_id', '=', owner.unit_id)
    .where('exposure_state', '=', 'active')
    .where('head_version', '=', owner.head_version)
    .where(sql<boolean>`encode(head_key_hash,'hex')=${owner.head_key}`)
    .forShare()
    .executeTakeFirst()
}

export function readAtomicRepresentationBindingCas(
  db: Kysely<Database>,
  binding: Pick<AtomicUnitRepresentationBindingRow, 'id' | 'tenant_id'> &
    Partial<Pick<AtomicUnitRepresentationBindingRow, 'owner_generation_hash' | 'binding_version'>>
) {
  if (!binding.owner_generation_hash || binding.binding_version === undefined)
    throw new Error('ATOMIC_REPRESENTATION_ACTIVATION_IDENTITY_MISSING')
  return connection(db, binding.tenant_id)
    .selectFrom('atomic_unit_representation_binding')
    .select('artifact_rag_chunk_id')
    .where('tenant_id', '=', binding.tenant_id)
    .where('id', '=', binding.id)
    .where('owner_generation_hash', '=', binding.owner_generation_hash)
    .where('binding_version', '=', binding.binding_version)
    .executeTakeFirst()
}
