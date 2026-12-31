import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'

import type { AtomicUnitCandidateV1 } from '../atomic-units/AtomicUnitTypes'
import {
  MEMORY_FIREWALL_ATOMIC_UNIT_CAPABILITY_VERSION,
  MEMORY_FIREWALL_ATOMIC_UNIT_PROFILE_ID,
  MemoryFirewallAtomicUnitShadowRuntime,
} from './MemoryFirewallAtomicUnitShadowRuntime'
import type {
  MemoryFirewallAtomicUnitCanonicalPromotion,
  MemoryFirewallAtomicUnitShadowPromotion,
} from './MemoryFirewallService'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const USER_ID = '22222222-2222-4222-8222-222222222222'

function proposal(): AtomicUnitCandidateV1 {
  const user = { tenant_id: TENANT_ID, object_type: 'user' as const, object_id: USER_ID }
  const evidence = {
    object: {
      tenant_id: TENANT_ID,
      object_type: 'chat_message' as const,
      object_id: 'message-1',
    },
    source_version: '1',
    source_hash: 'a'.repeat(64),
    locator: { type: 'structured_field' as const, field_path: ['content'] },
    role: 'supporting' as const,
    observed_at: '2026-07-12T10:00:00.000Z',
    visibility_scope: 'tenant' as const,
    sensitivity: 'normal' as const,
    trust_tier: 'first_party' as const,
    allowed_use: ['candidate_generation' as const, 'memory' as const],
  }
  return {
    id: randomUUID(),
    tenant_id: TENANT_ID,
    state: 'pending',
    meaning: {
      subject: user,
      label: { key: 'user.communication_preference', version: 1 },
      unit_type: 'preference',
      value: {
        type: 'structured',
        schema_id: 'preference.v1',
        fields: { dimension: 'communication', preference: 'Use concise status updates' },
      },
      qualifiers: {
        schema_id: 'preference.v1',
        schema_version: 1,
        fields: { dimension: 'communication' },
      },
      observed_at: '2026-07-12T10:00:00.000Z',
    },
    scopes: { primary: { class: 'user', ref: user }, additional: [] },
    source_refs: [evidence],
    evidence_refs: [evidence],
    contradiction_refs: [],
    proposed_support: 'supported',
    confidence: { kind: 'model_self_assessment', value: 0.9 },
    persistence_intent: 'thread_scoped',
    origin: {
      kind: 'model',
      key: 'untrusted-model-envelope',
      version: '1',
      model_provider: 'test',
      model_name: 'test',
      prompt_version: '1',
    },
    semantic_fingerprint: 'b'.repeat(64),
    idempotency_key: 'untrusted-model-key',
    reason_code: 'model_extraction',
    limitations: [],
  }
}

function promotion(): MemoryFirewallAtomicUnitShadowPromotion {
  return {
    tenantId: TENANT_ID,
    candidateId: randomUUID(),
    promotionIdempotencyKey: 'reviewed-promotion-key',
    objectRefId: randomUUID(),
    sourceHash: 'c'.repeat(64),
    sourceRefs: [`object_ref:${randomUUID()}`],
    evidenceRefs: [`object_ref:${randomUUID()}`],
    reviewedBy: USER_ID,
    reviewedAt: new Date('2026-07-12T11:00:00.000Z'),
    validUntil: new Date('2026-08-12T11:00:00.000Z'),
    semanticProposal: proposal(),
    primary: {
      knowledgeRecordId: randomUUID(),
      completedAt: new Date('2026-07-12T11:01:00.000Z'),
    },
  }
}

function canonicalPromotion(): MemoryFirewallAtomicUnitCanonicalPromotion {
  const { primary: _primary, ...input } = promotion()
  return input
}

describe('MemoryFirewallAtomicUnitShadowRuntime', () => {
  it('uses a server-owned capability/profile and replaces the model envelope after primary success', async () => {
    const runtime = new MemoryFirewallAtomicUnitShadowRuntime({} as never)
    const afterPrimaryWrite = vi
      .fn()
      .mockResolvedValue({ status: 'skipped', reason: 'rollout_not_shadow' })
    ;(runtime as unknown as { pilot: { afterPrimaryWrite: typeof afterPrimaryWrite } }).pilot = {
      afterPrimaryWrite,
    }
    const input = promotion()

    await runtime.afterPrimaryPromotion(input)

    expect(afterPrimaryWrite).toHaveBeenCalledWith(
      expect.objectContaining({
        capability_version: MEMORY_FIREWALL_ATOMIC_UNIT_CAPABILITY_VERSION,
        profile_id: MEMORY_FIREWALL_ATOMIC_UNIT_PROFILE_ID,
        primary_idempotency_key: input.promotionIdempotencyKey,
        reviewed_output: expect.objectContaining({
          tenant_id: TENANT_ID,
          lifecycle_state: 'accepted',
          reviewed_by: USER_ID,
          semantic_proposal: expect.objectContaining({
            state: 'pending',
            persistence_intent: 'cross_scope_candidate',
            origin: expect.objectContaining({ kind: 'memory_firewall' }),
            idempotency_key: input.promotionIdempotencyKey,
            reason_code: 'memory_firewall_promotion',
          }),
          provenance: expect.objectContaining({
            candidate_id: input.candidateId,
            promotion_idempotency_key: input.promotionIdempotencyKey,
            source_hash: input.sourceHash,
            policy_state: 'accepted',
          }),
        }),
      })
    )
  })

  it('materializes reviewed memory as the current Atomic Unit without a legacy primary', async () => {
    const runtime = new MemoryFirewallAtomicUnitShadowRuntime({} as never)
    const candidate = { id: randomUUID() }
    const materializeReviewed = vi.fn().mockResolvedValue({ status: 'persisted', candidate })
    const operationId = randomUUID()
    const unitId = randomUUID()
    const materialized = {
      operationId,
      unitId,
      disposition: 'accepted',
      outcome: 'activated',
      reasonCode: 'ACTIVATED',
      head: { currentUnitId: unitId, exposureState: 'active' },
    }
    const reconcileCandidate = vi.fn().mockResolvedValue(materialized)
    ;(
      runtime as unknown as {
        pilot: { materializeReviewed: typeof materializeReviewed }
      }
    ).pilot = {
      materializeReviewed,
    }
    ;(
      runtime as unknown as {
        reconcileCandidate: typeof reconcileCandidate
      }
    ).reconcileCandidate = reconcileCandidate
    const input = canonicalPromotion()

    const result = await runtime.promoteCanonical(input)

    expect(materializeReviewed).toHaveBeenCalledWith(
      expect.objectContaining({
        primary_idempotency_key: input.promotionIdempotencyKey,
        reviewed_output: expect.objectContaining({
          reviewed_at: input.reviewedAt,
          semantic_proposal: expect.objectContaining({
            idempotency_key: input.promotionIdempotencyKey,
            origin: expect.objectContaining({ kind: 'memory_firewall' }),
          }),
        }),
        candidate_record: expect.objectContaining({
          createdAt: input.reviewedAt,
          inheritedPolicy: { schema: 'sara.memory-firewall.atomic-unit-primary.v1' },
        }),
      })
    )
    expect(reconcileCandidate).toHaveBeenCalledWith(candidate)
    expect(result).toEqual({
      status: 'persisted',
      candidate,
      materialization_operation_id: materialized.operationId,
      atomic_unit_id: materialized.unitId,
    })
  })

  it('fails visibly before candidate persistence when materialization rollout is disabled', async () => {
    const runtime = new MemoryFirewallAtomicUnitShadowRuntime({} as never)
    const materializeReviewed = vi.fn().mockResolvedValue({
      status: 'failed',
      phase: 'rollout',
      error: new Error('POLICY_BLOCKED: Atomic Unit memory materialization is disabled.'),
    })
    const reconcileCandidate = vi.fn()
    ;(
      runtime as unknown as {
        pilot: { materializeReviewed: typeof materializeReviewed }
      }
    ).pilot = {
      materializeReviewed,
    }
    ;(runtime as unknown as { reconcileCandidate: typeof reconcileCandidate }).reconcileCandidate =
      reconcileCandidate

    const result = await runtime.promoteCanonical(canonicalPromotion())

    expect(result).toMatchObject({ status: 'failed', phase: 'rollout' })
    expect(materializeReviewed).toHaveBeenCalledTimes(1)
    expect(reconcileCandidate).not.toHaveBeenCalled()
  })
})
