import { resolveTenantConnection } from '../connection'
import { randomUUID } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import { z } from 'zod'

import type { Database } from '../../config/database'
import {
  type AtomicUnitGovernedActionInput,
  type AtomicUnitGovernedActionRecord,
  type AtomicUnitGovernedActionStore,
  type AtomicUnitGovernedTransitionState,
} from '../../services/atomic-units/AtomicUnitGovernedActionCoordinator'
import { canonicalJson, stableHash } from '../../services/atomic-units/AtomicUnitStoreDomain'

type QueryDb = Kysely<Database>

const transitionStateSchema = z.enum([
  'requested',
  'semantic_applied',
  'proposal_created',
  'proposal_pending_confirmation',
  'completed',
  'rejected',
  'compensated',
])
const actionRowSchema = z.object({
  id: z.string().uuid(),
  operation_id: z.string().uuid(),
  tenant_id: z.string().uuid(),
  payload_hash: z.string().regex(/^[a-f0-9]{64}$/),
  transition_sequence: z.coerce.number().int().positive(),
  state: transitionStateSchema,
  result_json: z.record(z.string(), z.unknown()),
  core_proposal_id: z.string().uuid().nullable(),
})

export class KyselyAtomicUnitGovernedActionStore implements AtomicUnitGovernedActionStore {
  constructor(private readonly db: Kysely<Database>) {}

  private write<T>(tenantId: string, operation: (db: QueryDb) => Promise<T>): Promise<T> {
    return this.db.isTransaction ? operation(this.db)
      : resolveTenantConnection(tenantId).transaction().execute(operation)
  }

  begin(input: {
    readonly operationId: string
    readonly payloadHash: string
    readonly governanceDecisionId: string
    readonly action: AtomicUnitGovernedActionInput
  }): Promise<{ readonly record: AtomicUnitGovernedActionRecord; readonly inserted: boolean }> {
    return this.write(input.action.tenantId, async (transaction) => {
        await lock(transaction, `${input.action.tenantId}:${input.action.requestId}`)
        const resume = async (existing: AtomicUnitGovernedActionRecord) => {
          // A resumed or completed action can bypass semantic.apply, including explicit proposal confirmation.
          if (existing.payloadHash === input.payloadHash && existing.latestState !== 'requested' &&
              existing.latestState !== 'rejected' && existing.latestState !== 'compensated') {
            const { assertGovernedTargetReadable } = await import('./atomicUnitGovernance')
            await assertGovernedTargetReadable(transaction, input.action)
          }
          return { record: existing, inserted: false }
        }

        const existing = await readAction(transaction, input.action.tenantId, input.operationId)
        if (existing) return resume(existing)

        const id = randomUUID()
        const auditPayload = {
          ...(input.action.agentOrigin ? { agent_origin: input.action.agentOrigin } : {}),
          ...(input.action.reasonMessageId ? { reason_message_id: input.action.reasonMessageId } : {}),
          canonical_candidate_ref:
            input.action.targetKind === 'candidate'
              ? {
                  candidate_id: input.action.targetId,
                  authority: 'memory_firewall',
                }
              : null,
          correction_text_hash: input.action.correctionText
            ? stableHash('atomic-unit-correction-text-v1', input.action.correctionText)
            : null,
          proposed_scope: input.action.proposedScope,
          canonical_update_hash: input.action.canonicalUpdate
            ? stableHash('atomic-unit-canonical-update-request-v1', input.action.canonicalUpdate)
            : null,
        }
        const inserted = await sql<{ readonly id: string }>`
        INSERT INTO public.atomic_unit_governed_action (
          id, tenant_id, operation_id, request_id, action, target_kind, target_id,
          actor_user_id, governance_decision_id, expected_revision,
          expected_policy_revision, expected_head_versions, scope_json,
          payload_json, payload_hash
        ) VALUES (
          ${id}::uuid, ${input.action.tenantId}::uuid, ${input.operationId}::uuid,
          ${input.action.requestId}, ${input.action.action}, ${input.action.targetKind},
          ${input.action.targetId}::uuid, ${input.action.actorUserId}::uuid,
          ${input.governanceDecisionId}::uuid, ${input.action.expectedRevision},
          ${input.action.expectedPolicyRevision},
          ${canonicalJson(input.action.expectedHeadVersions)}::jsonb,
          ${canonicalJson(input.action.scope)}::jsonb, ${canonicalJson(auditPayload)}::jsonb,
          ${input.payloadHash}
        )
        ON CONFLICT (tenant_id, request_id) DO NOTHING
        RETURNING id
      `.execute(transaction)
        if (inserted.rows.length !== 1) {
          const raced = await readAction(transaction, input.action.tenantId, input.operationId)
          if (!raced) throw new Error('Governed action idempotency race was not observable.')
          return resume(raced)
        }
        await insertTransition(transaction, {
          tenantId: input.action.tenantId,
          actionId: id,
          sequence: 1,
          state: 'requested',
          result: {},
          compensation: {},
          coreProposalId: null,
        })
        const record = await readAction(transaction, input.action.tenantId, input.operationId)
        if (!record) throw new Error('Governed action insert was not observable.')
        return { record, inserted: true }
      })
  }

  append(input: {
    readonly action: AtomicUnitGovernedActionRecord
    readonly expectedSequence: number
    readonly state: AtomicUnitGovernedTransitionState
    readonly result: Readonly<Record<string, unknown>>
    readonly compensation: Readonly<Record<string, unknown>>
    readonly coreProposalId: string | null
  }): Promise<AtomicUnitGovernedActionRecord | null> {
    return this.write(input.action.tenantId, async (transaction) => {
        await lock(transaction, input.action.id)
        const current = await readAction(
          transaction,
          input.action.tenantId,
          input.action.operationId
        )
        if (!current || current.latestSequence !== input.expectedSequence) return null
        await insertTransition(transaction, {
          tenantId: input.action.tenantId,
          actionId: input.action.id,
          sequence: input.expectedSequence + 1,
          state: input.state,
          result: input.result,
          compensation: input.compensation,
          coreProposalId: input.coreProposalId,
        })
        return readAction(transaction, input.action.tenantId, input.action.operationId)
      })
  }
}

/** Recover the original CAS fence for an exact agreement correction replay. */
export async function readAgreementCorrectionReplayFence(db: QueryDb, input: {
  tenantId: string; userId: string; unitId: string; requestId: string; reasonMessageId: string
}) {
  const result = await sql<unknown>`
    SELECT expected_revision, expected_head_versions
    FROM public.atomic_unit_governed_action
    WHERE tenant_id = ${input.tenantId}::uuid AND request_id = ${input.requestId}
      AND target_id = ${input.unitId}::uuid AND actor_user_id = ${input.userId}::uuid
      AND target_kind = 'unit' AND action = 'correct'
      AND payload_json->>'reason_message_id' = ${input.reasonMessageId}
  `.execute(db)
  if (!result.rows.length) return null
  return z.object({
    expected_revision: z.coerce.number().int().positive().nullable(),
    expected_head_versions: z.record(z.string(), z.number().int().positive()),
  }).parse(result.rows[0])
}

async function readAction(
  db: QueryDb,
  tenantId: string,
  operationId: string
): Promise<AtomicUnitGovernedActionRecord | null> {
  const result = await sql<unknown>`
    SELECT action.id, action.operation_id, action.tenant_id, action.payload_hash,
           transition.transition_sequence, transition.state, transition.result_json,
           transition.core_proposal_id
    FROM public.atomic_unit_governed_action AS action
    JOIN LATERAL (
      SELECT transition_sequence, state, result_json, core_proposal_id
      FROM public.atomic_unit_governed_action_transition
      WHERE tenant_id = action.tenant_id AND action_id = action.id
      ORDER BY transition_sequence DESC
      LIMIT 1
    ) AS transition ON TRUE
    WHERE action.tenant_id = ${tenantId}::uuid AND action.operation_id = ${operationId}::uuid
    LIMIT 1
  `.execute(db)
  if (!result.rows[0]) return null
  const row = actionRowSchema.parse(result.rows[0])
  return {
    id: row.id,
    operationId: row.operation_id,
    tenantId: row.tenant_id,
    payloadHash: row.payload_hash,
    latestSequence: row.transition_sequence,
    latestState: row.state,
    result: row.result_json,
    coreProposalId: row.core_proposal_id,
  }
}

async function insertTransition(
  db: QueryDb,
  input: {
    readonly tenantId: string
    readonly actionId: string
    readonly sequence: number
    readonly state: AtomicUnitGovernedTransitionState
    readonly result: Readonly<Record<string, unknown>>
    readonly compensation: Readonly<Record<string, unknown>>
    readonly coreProposalId: string | null
  }
): Promise<void> {
  const transitionHash = stableHash('atomic-unit-governed-action-transition-v1', input)
  await sql`
    INSERT INTO public.atomic_unit_governed_action_transition (
      id, tenant_id, action_id, transition_sequence, state, transition_hash,
      result_json, compensation_json, core_proposal_id
    ) VALUES (
      ${randomUUID()}::uuid, ${input.tenantId}::uuid, ${input.actionId}::uuid,
      ${input.sequence}, ${input.state}, ${transitionHash}, ${canonicalJson(input.result)}::jsonb,
      ${canonicalJson(input.compensation)}::jsonb, ${input.coreProposalId}::uuid
    )
  `.execute(db)
}

async function lock(db: QueryDb, key: string): Promise<void> {
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`.execute(db)
}
