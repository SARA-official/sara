import { readKnowledge } from './knowledgeRead'
import { randomUUID } from 'node:crypto'
import { sql, type Kysely, type Transaction } from 'kysely'
import { z } from 'zod'

import type { Database } from '../../config/database'
import {
  ATOMIC_UNIT_AU7_DECISION_SCHEMA,
  type AtomicUnitAu7Scope,
} from '../../services/atomic-units/AtomicUnitAu7Governance'
import {
  ATOMIC_UNIT_DURABLE_MEMORY_LINEAGE_SCHEMA,
  type AtomicUnitDurableMemoryLineageRecord,
  type AtomicUnitDurableMemoryLineageStore,
} from '../../services/atomic-units/AtomicUnitDurableMemoryLineageService'
import {
  ATOMIC_UNIT_LEGACY_RETIREMENT_SCHEMA,
  type AtomicUnitLegacyRetirementRecord,
  type AtomicUnitLegacyRetirementStore,
} from '../../services/atomic-units/AtomicUnitLegacyRetirementService'
import { canonicalJson, stableHash } from '../../services/atomic-units/AtomicUnitStoreDomain'

import { resolveTenantConnection } from '../connection'

function connection(db: Kysely<Database>, tenantId: string) {
  return db.isTransaction ? db : resolveTenantConnection(tenantId)
}

type QueryDb = Kysely<Database> | Transaction<Database>

const hashSchema = z.string().regex(/^[a-f0-9]{64}$/)
const scopeSchema = z.object({
  tenantId: z.string().uuid(),
  consumerId: z.string().min(1),
  objectFamily: z.string().min(1),
  profileId: z.string().min(1),
  labelKey: z.string().min(1),
  sourceClass: z.string().min(1),
  capabilityId: z.string().min(1),
  capabilityVersion: z.string().min(1),
})
const addressSchema = z.object({
  tenantId: z.string().uuid(),
  objectRefId: z.string().uuid(),
  sourceVersion: z.string().min(1),
  sourceHash: hashSchema,
  addressHash: hashSchema,
  policyVersion: z.number().int().nonnegative(),
  deleted: z.boolean(),
  noAiUsage: z.boolean(),
})
const rolloutSchema = z.object({
  decisionId: z.string().uuid(),
  decisionRevision: z.string().min(1),
  evidenceHash: hashSchema,
  stage: z.string().min(1),
})
const lineageRecordSchema = z.object({
  schema: z.literal(ATOMIC_UNIT_DURABLE_MEMORY_LINEAGE_SCHEMA),
  operationId: z.string().uuid(),
  lineageHash: hashSchema,
  scope: scopeSchema,
  tenantId: z.string().uuid(),
  preparedMemoryCandidateId: z.string().uuid(),
  legacyKnowledgeRecordId: z.string().uuid(),
  atomicCandidate: z.object({
    id: z.string().uuid(),
    createdAt: z.coerce.date(),
    producerIdempotencyKey: z.string().min(1),
    semanticFingerprint: hashSchema,
    sourceSetHash: hashSchema,
    evidenceSetHash: hashSchema,
    sources: z.array(addressSchema).min(1),
    evidence: z.array(addressSchema).min(1),
  }),
  reviewPolicy: z.object({
    policyId: z.string().min(1),
    policyVersion: z.string().min(1),
    required: z.literal(true),
    outcome: z.literal('accepted'),
    reviewedBy: z.string().min(1),
    reviewedAt: z.coerce.date(),
  }),
  reviewEvents: z.array(
    z.object({
      id: z.string().min(1),
      tenantId: z.string().uuid(),
      candidateId: z.string().uuid(),
      action: z.enum(['proposed', 'accepted', 'promoted']),
      actorUserId: z.string().nullable(),
      occurredAt: z.coerce.date(),
    })
  ),
  materialization: z.object({
    operationId: z.string().uuid(),
    unitId: z.string().uuid(),
    outcome: z.enum(['activated', 'duplicate_merged', 'historical_only', 'no_head']),
  }),
  materializationRollout: rolloutSchema,
  readRollout: rolloutSchema.nullable(),
  readPrimary: z.enum(['legacy', 'atomic']),
  recordedAt: z.coerce.date(),
  governanceDecision: z.object({
    schema: z.literal(ATOMIC_UNIT_AU7_DECISION_SCHEMA),
    scope: scopeSchema,
    stage: z.enum(['disabled', 'shadow', 'canary', 'default']),
    enabled: z.boolean(),
    decisionId: z.string().uuid().nullable(),
    decisionRevision: z.string().nullable(),
    evidenceHash: hashSchema.nullable(),
    allowedOperations: z.array(
      z.enum(['durable_memory', 'relation_candidate', 'governed_update', 'logical_retirement'])
    ),
    decidedBy: z.enum(['operator', 'policy']),
  }),
})

export class KyselyAtomicUnitDurableMemoryLineageStore implements AtomicUnitDurableMemoryLineageStore {
  constructor(private readonly db: Kysely<Database>) {}

  async findByOperation(
    operationId: string,
    tenantId: string
  ): Promise<AtomicUnitDurableMemoryLineageRecord | null> {
    const result = await sql<{ readonly lineage_json: unknown }>`
      SELECT lineage_json
      ${readKnowledge('memory').from}
      WHERE tenant_id = ${tenantId}::uuid AND operation_id = ${operationId}::uuid
      LIMIT 1
    `.execute(connection(this.db, tenantId))
    if (!result.rows[0]) return null
    return lineageRecordSchema.parse(result.rows[0].lineage_json)
  }

  async append(record: AtomicUnitDurableMemoryLineageRecord): Promise<'inserted' | 'exists'> {
    const decisionId = record.governanceDecision.decisionId
    if (!decisionId) throw new Error('Durable memory requires a persisted governance decision.')
    const result = await sql<{ readonly id: string }>`
      INSERT INTO public.atomic_unit_memory_lineage (
        id, tenant_id, workspace_key, operation_id, prepared_memory_candidate_id,
        legacy_knowledge_record_id, atomic_candidate_id, atomic_candidate_created_at,
        atomic_unit_id, governance_decision_id, lineage_hash, lineage_json, recorded_at
      ) VALUES (
        ${randomUUID()}::uuid, ${record.tenantId}::uuid,
        '00000000-0000-0000-0000-000000000000'::uuid, ${record.operationId}::uuid,
        ${record.preparedMemoryCandidateId}::uuid, ${record.legacyKnowledgeRecordId}::uuid,
        ${record.atomicCandidate.id}::uuid, ${record.atomicCandidate.createdAt}::timestamptz,
        ${record.materialization.unitId}::uuid, ${decisionId}::uuid,
        ${record.lineageHash}, ${canonicalJson(record)}::jsonb, ${record.recordedAt}::timestamptz
      )
      ON CONFLICT (tenant_id, operation_id) DO NOTHING
      RETURNING id
    `.execute(connection(this.db, record.tenantId))
    return result.rows.length === 1 ? 'inserted' : 'exists'
  }
}

const inventoryEntrySchema = z.object({
  id: z.string().min(1),
  kind: z.enum([
    'direct_reader',
    'direct_writer',
    'export',
    'deletion',
    'dashboard',
    'failure_injection',
    'fallback_restore',
  ]),
  owner: z.string().min(1),
  path: z.string().min(1),
  status: z.enum(['active', 'migrated', 'logically_retired']),
  directAccessCount: z.number().int().nonnegative(),
  parity: z.enum(['passed', 'failed', 'not_measured']),
  evidenceRef: z.string().min(1),
  verifiedAt: z.coerce.date(),
  restorationAvailable: z.boolean(),
})
const retirementRowSchema = z.object({
  scope_json: scopeSchema,
  state: z.enum(['logically_retired', 'restored']),
  revision: z.coerce.number().int().positive(),
  operation_id: z.string().uuid(),
  inventory_hash: hashSchema,
  inventory_json: z.array(inventoryEntrySchema),
  fallback_available: z.literal(true),
  physical_deletion_performed: z.literal(false),
  reason_code: z.string().min(1),
  actor_id: z.string().min(1),
  retired_at: z.coerce.date().nullable(),
  restored_at: z.coerce.date().nullable(),
  created_at: z.coerce.date(),
})

export class KyselyAtomicUnitLegacyRetirementStore implements AtomicUnitLegacyRetirementStore {
  constructor(private readonly db: Kysely<Database>) {}

  get(
    scope: AtomicUnitAu7Scope,
    db: QueryDb = this.db
  ): Promise<AtomicUnitLegacyRetirementRecord | null> {
    return this.getWith(db, scope)
  }

  compareAndAppend(input: {
    readonly expectedRevision: number
    readonly record: AtomicUnitLegacyRetirementRecord
  }): Promise<AtomicUnitLegacyRetirementRecord | null> {
    return connection(this.db, input.record.scope.tenantId)
      .transaction()
      .execute(async (transaction) => {
        const scopeHash = stableHash('atomic-unit-legacy-retirement-scope-v1', input.record.scope)
        await sql`SELECT pg_advisory_xact_lock(hashtextextended(${scopeHash}, 0))`.execute(
          transaction
        )
        const current = await this.getWith(transaction, input.record.scope)
        if ((current?.revision ?? 0) !== input.expectedRevision) return null
        const inserted = await sql<{ readonly id: string }>`
        INSERT INTO public.atomic_unit_legacy_retirement_transition (
          id, tenant_id, scope_hash, revision, operation_id, action, state,
          inventory_hash, inventory_json, scope_json, fallback_available,
          physical_deletion_performed, reason_code, actor_id, retired_at, restored_at, created_at
        ) VALUES (
          ${randomUUID()}::uuid, ${input.record.scope.tenantId}::uuid, ${scopeHash},
          ${input.record.revision}, ${input.record.operationId}::uuid,
          ${input.record.state === 'restored' ? 'restore' : 'retire'}, ${input.record.state},
          ${input.record.inventoryHash}, ${canonicalJson(input.record.inventory)}::jsonb,
          ${canonicalJson(input.record.scope)}::jsonb, TRUE, FALSE,
          ${input.record.reasonCode}, ${input.record.actorId},
          ${input.record.retiredAt}::timestamptz, ${input.record.restoredAt}::timestamptz,
          ${input.record.createdAt}::timestamptz
        )
        ON CONFLICT DO NOTHING
        RETURNING id
      `.execute(transaction)
        if (inserted.rows.length !== 1) return null
        return this.getWith(transaction, input.record.scope)
      })
  }

  private async getWith(
    db: QueryDb,
    scope: AtomicUnitAu7Scope
  ): Promise<AtomicUnitLegacyRetirementRecord | null> {
    const scopeHash = stableHash('atomic-unit-legacy-retirement-scope-v1', scope)
    const result = await sql<unknown>`
      SELECT scope_json, state, revision, operation_id, inventory_hash, inventory_json,
             fallback_available, physical_deletion_performed, reason_code, actor_id,
             retired_at, restored_at, created_at
      FROM public.atomic_unit_legacy_retirement_transition
      WHERE tenant_id = ${scope.tenantId}::uuid AND scope_hash = ${scopeHash}
      ORDER BY revision DESC
      LIMIT 1
    `.execute(connection(db, scope.tenantId))
    if (!result.rows[0]) return null
    const row = retirementRowSchema.parse(result.rows[0])
    return {
      schema: ATOMIC_UNIT_LEGACY_RETIREMENT_SCHEMA,
      scope: row.scope_json,
      state: row.state,
      revision: row.revision,
      operationId: row.operation_id,
      inventoryHash: row.inventory_hash,
      inventory: row.inventory_json,
      fallbackAvailable: row.fallback_available,
      physicalDeletionPerformed: row.physical_deletion_performed,
      reasonCode: row.reason_code,
      actorId: row.actor_id,
      retiredAt: row.retired_at,
      restoredAt: row.restored_at,
      createdAt: row.created_at,
    }
  }
}
