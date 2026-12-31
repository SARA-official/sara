import { createHash } from 'node:crypto'

import { sql, type Kysely } from 'kysely'
import { z } from 'zod'

import type { Database, PreparedJobPriorityClass } from '../../config/database'
import { getPreparationLaneOperationalPolicy } from './PreparationLaneRegistry'
import { mailKnowledgePolicyCheckpoint } from './PreparedWorkAdmissionService'
import { PreparedWorkLedgerService, type PreparedWorkEnvelopeV1 } from './PreparedWorkLedgerService'

export const PREPARED_SEMANTIC_SOURCE_POLICY_VERSION = 'semantic-source-policy.v1' as const
export const PREPARED_SEMANTIC_SOURCE_POLICY_JOB_SCHEMA =
  'sara.prepared-semantic-source-policy-job.v1' as const

export const SemanticSourcePolicyChangeKindSchema = z.enum([
  'contraction',
  'expansion',
  'profile_change',
])
export type SemanticSourcePolicyChangeKind = z.infer<typeof SemanticSourcePolicyChangeKindSchema>

const PolicyIdentitySchema = z
  .object({
    revision: z
      .string()
      .min(1)
      .max(200)
      .regex(/^[a-z0-9][a-z0-9._:-]*$/),
    hash: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict()

export const PreparedSemanticSourcePolicyJobMetadataSchema = z
  .object({
    schema: z.literal(PREPARED_SEMANTIC_SOURCE_POLICY_JOB_SCHEMA),
    checkpoint_id: z.string().uuid(),
    source_family: z.enum(['chat', 'email_message', 'email_thread', 'email_attachment']),
    policy: PolicyIdentitySchema,
    change_kind: SemanticSourcePolicyChangeKindSchema,
    requested_operation_id: z.string().uuid().nullable(),
    cursor_object_ref_id: z.string().uuid().nullable(),
  })
  .strict()

export type PreparedSemanticSourcePolicyJobMetadata = z.infer<
  typeof PreparedSemanticSourcePolicyJobMetadataSchema
>

interface OutstandingCheckpointRow {
  id: string
  tenant_id: string
  source_family: string
  admission_policy_revision: string
  admission_policy_hash: string
  policy_change_kind: SemanticSourcePolicyChangeKind
}

interface PreparedWorkEnsurer {
  ensure(input: Parameters<PreparedWorkLedgerService['ensure']>[0]): Promise<PreparedWorkEnvelopeV1>
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
      .join(',')}}`
  }
  return JSON.stringify(value)
}

export function semanticSourcePolicyJobIdentity(input: {
  tenantId: string
  checkpointId: string
  policyRevision: string
  policyHash: string
  changeKind: SemanticSourcePolicyChangeKind
  requestedOperationId?: string | null
  cursorObjectRefId?: string | null
}): { sourceHash: string; idempotencyKey: string } {
  const policy = PolicyIdentitySchema.parse({
    revision: input.policyRevision,
    hash: input.policyHash.toLowerCase(),
  })
  const requestedOperationId = input.requestedOperationId ?? null
  const sourceHash = createHash('sha256')
    .update(
      stableJson({
        schema: PREPARED_SEMANTIC_SOURCE_POLICY_JOB_SCHEMA,
        checkpoint_id: input.checkpointId,
        policy,
        change_kind: input.changeKind,
        requested_operation_id: requestedOperationId,
        cursor_object_ref_id: input.cursorObjectRefId ?? null,
      })
    )
    .digest('hex')
  return {
    sourceHash,
    idempotencyKey: [
      'prepared',
      'prepared.refresh',
      input.tenantId,
      PREPARED_SEMANTIC_SOURCE_POLICY_VERSION,
      input.checkpointId,
      policy.hash,
      input.changeKind,
      requestedOperationId ?? 'automatic',
      input.cursorObjectRefId ?? 'start',
    ].join(':'),
  }
}

/**
 * Schedules semantic source policy work into the canonical Prepared Work ledger.
 *
 * The admission checkpoint remains the coverage owner. This service creates no queue, cursor,
 * retry policy or status row of its own.
 */
export class PreparedSemanticSourcePolicySchedule {
  private readonly ledger: PreparedWorkEnsurer

  constructor(
    private readonly db: Kysely<Database>,
    ledger?: PreparedWorkEnsurer
  ) {
    this.ledger = ledger ?? new PreparedWorkLedgerService(db)
  }

  async ensureCheckpoint(input: {
    tenantId: string
    checkpointId: string
    sourceFamily: string
    policyRevision: string
    policyHash: string
    changeKind: SemanticSourcePolicyChangeKind
    requestedOperationId?: string | null
    cursorObjectRefId?: string | null
    priorityClass?: PreparedJobPriorityClass
    runAfter?: Date
  }): Promise<PreparedWorkEnvelopeV1> {
    const metadata = PreparedSemanticSourcePolicyJobMetadataSchema.parse({
      schema: PREPARED_SEMANTIC_SOURCE_POLICY_JOB_SCHEMA,
      checkpoint_id: input.checkpointId,
      source_family: input.sourceFamily,
      policy: {
        revision: input.policyRevision,
        hash: input.policyHash.toLowerCase(),
      },
      change_kind: input.changeKind,
      requested_operation_id: input.requestedOperationId ?? null,
      cursor_object_ref_id: input.cursorObjectRefId ?? null,
    })
    const identity = semanticSourcePolicyJobIdentity({
      tenantId: input.tenantId,
      checkpointId: input.checkpointId,
      policyRevision: metadata.policy.revision,
      policyHash: metadata.policy.hash,
      changeKind: metadata.change_kind,
      requestedOperationId: metadata.requested_operation_id,
      cursorObjectRefId: metadata.cursor_object_ref_id,
    })
    const policy = getPreparationLaneOperationalPolicy('prepared.refresh')
    return this.ledger.ensure({
      tenantId: input.tenantId,
      sourceJobTable: 'semantic_source_admission_checkpoint',
      sourceJobId: input.checkpointId,
      lane: 'prepared.refresh',
      requirementKey: null,
      sourceHash: identity.sourceHash,
      admissionPolicyRevision: metadata.policy.revision,
      admissionPolicyHash: metadata.policy.hash,
      jobVersion: PREPARED_SEMANTIC_SOURCE_POLICY_VERSION,
      idempotencyKey: identity.idempotencyKey,
      priorityClass: input.priorityClass ?? 'p4',
      maxAttempts: policy.retry.maxAttempts,
      runAfter: input.runAfter,
      metrics: { semantic_source_policy: metadata },
    })
  }

  async recoverOutstanding(input: {
    tenantIds?: readonly string[] | null
    limit: number
    sourceCutoffAt?: Date
  }): Promise<readonly PreparedWorkEnvelopeV1[]> {
    if (input.tenantIds?.length === 0) return []
    const limit = Math.max(1, Math.min(input.limit, 100))
    const tenantFilter = input.tenantIds?.length
      ? sql`AND checkpoint.tenant_id IN (${sql.join(
          input.tenantIds.map((tenantId) => sql`${tenantId}::uuid`)
        )})`
      : sql``
    const sourceCutoffFilter = input.sourceCutoffAt
      ? sql`AND (checkpoint.scan_floor_at >= ${input.sourceCutoffAt} OR ${mailKnowledgePolicyCheckpoint()})`
      : sql``
    const result = await sql<OutstandingCheckpointRow>`
      SELECT
        checkpoint.id::text,
        checkpoint.tenant_id::text,
        checkpoint.source_family,
        checkpoint.admission_policy_revision,
        checkpoint.admission_policy_hash,
        checkpoint.policy_change_kind
      FROM public.semantic_source_admission_checkpoint AS checkpoint
      WHERE checkpoint.scope_kind = 'tenant'
        AND checkpoint.owner_user_id IS NULL
        AND checkpoint.control_state = 'active'
        AND checkpoint.policy_change_kind IN ('contraction', 'expansion', 'profile_change')
        AND checkpoint.coverage_state IN (
          'invalidating', 'coverage_expanding', 'stale_reprocess_required'
        )
        ${tenantFilter}
        ${sourceCutoffFilter}
        AND NOT EXISTS (
          SELECT 1
          FROM public.prepared_job AS job
          WHERE job.tenant_id = checkpoint.tenant_id
            AND job.source_job_table = 'semantic_source_admission_checkpoint'
            AND job.source_job_id = checkpoint.id::text
            AND job.job_version = ${PREPARED_SEMANTIC_SOURCE_POLICY_VERSION}
            AND job.admission_policy_revision = checkpoint.admission_policy_revision
            AND job.admission_policy_hash = checkpoint.admission_policy_hash
            AND job.metrics_json #>> '{semantic_source_policy,change_kind}' =
                checkpoint.policy_change_kind
        )
      ORDER BY checkpoint.updated_at ASC, checkpoint.id ASC
      LIMIT ${limit}
    `.execute(this.db)

    const scheduled: PreparedWorkEnvelopeV1[] = []
    for (const checkpoint of result.rows) {
      scheduled.push(
        await this.ensureCheckpoint({
          tenantId: checkpoint.tenant_id,
          checkpointId: checkpoint.id,
          sourceFamily: checkpoint.source_family,
          policyRevision: checkpoint.admission_policy_revision,
          policyHash: checkpoint.admission_policy_hash,
          changeKind: checkpoint.policy_change_kind,
        })
      )
    }
    return scheduled
  }
}
