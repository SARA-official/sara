import { describe, expect, it, vi } from 'vitest'

import type {
  MemoryFirewallAtomicUnitShadowHook,
  MemoryFirewallAtomicUnitShadowPromotion,
} from '../memory/MemoryFirewallService'
import {
  ATOMIC_UNIT_AU7_DECISION_SCHEMA,
  type AtomicUnitAu7Decision,
  type AtomicUnitAu7Scope,
} from './AtomicUnitAu7Governance'
import {
  AtomicUnitDurableMemoryShadowHook,
  GovernedAtomicUnitDurableMemoryRecorder,
  type AtomicUnitDurableMemorySnapshotReader,
} from './AtomicUnitDurableMemoryProductionRuntime'
import type { AtomicUnitDurableMemoryLineageRecord } from './AtomicUnitDurableMemoryLineageService'
import type { AtomicUnitMemoryFirewallShadowResult } from './AtomicUnitMemoryFirewallPilotService'
import type { AtomicUnitCandidateRecord } from './AtomicUnitStore'

const tenantId = '11111111-1111-4111-8111-111111111111'
const candidateId = '22222222-2222-4222-8222-222222222222'
const operationId = '33333333-3333-4333-8333-333333333333'
const unitId = '44444444-4444-4444-8444-444444444444'

function candidate(objectFamily = 'initiative'): AtomicUnitCandidateRecord {
  return {
    id: candidateId,
    tenantId,
    subject: { objectType: objectFamily },
    labelKey: 'user.communication_preference',
  } as AtomicUnitCandidateRecord
}

function promotion(): MemoryFirewallAtomicUnitShadowPromotion {
  return {
    tenantId,
    candidateId,
    promotionIdempotencyKey: 'promotion-1',
    objectRefId: '55555555-5555-4555-8555-555555555555',
    sourceHash: 'aa'.repeat(32),
    sourceRefs: ['object_ref:source'],
    evidenceRefs: ['object_ref:evidence'],
    reviewedBy: '66666666-6666-4666-8666-666666666666',
    reviewedAt: new Date('2026-07-14T08:00:00.000Z'),
    validUntil: null,
    semanticProposal: {} as MemoryFirewallAtomicUnitShadowPromotion['semanticProposal'],
    primary: {
      knowledgeRecordId: '77777777-7777-4777-8777-777777777777',
      completedAt: new Date('2026-07-14T08:01:00.000Z'),
    },
  }
}

function shadow(objectFamily = 'initiative') {
  return {
    status: 'persisted',
    candidate: candidate(objectFamily),
    materialization_operation_id: operationId,
    atomic_unit_id: unitId,
    read_primary: 'legacy',
  } as const satisfies AtomicUnitMemoryFirewallShadowResult
}

function decision(scope: AtomicUnitAu7Scope, enabled: boolean): AtomicUnitAu7Decision {
  return {
    schema: ATOMIC_UNIT_AU7_DECISION_SCHEMA,
    scope,
    stage: enabled ? 'shadow' : 'disabled',
    enabled,
    decisionId: enabled ? '88888888-8888-4888-8888-888888888888' : null,
    decisionRevision: enabled ? '4' : null,
    evidenceHash: enabled ? 'bb'.repeat(32) : null,
    allowedOperations: enabled ? ['durable_memory'] : [],
    decidedBy: 'operator',
  }
}

describe('Atomic Unit durable-memory production runtime', () => {
  it('returns the exact base result and performs no lineage work while default-off', async () => {
    const persisted = shadow()
    const base: MemoryFirewallAtomicUnitShadowHook = {
      afterPrimaryPromotion: vi.fn().mockResolvedValue(persisted),
    }
    const snapshots = { load: vi.fn() } satisfies AtomicUnitDurableMemorySnapshotReader
    const lineage = { record: vi.fn() }
    const recorder = new GovernedAtomicUnitDurableMemoryRecorder(
      { resolve: vi.fn(async (scope) => decision(scope, false)) },
      lineage,
      snapshots
    )
    const hook = new AtomicUnitDurableMemoryShadowHook(base, recorder)

    const result = await hook.afterPrimaryPromotion(promotion())

    expect(result).toBe(persisted)
    expect(snapshots.load).not.toHaveBeenCalled()
    expect(lineage.record).not.toHaveBeenCalled()
  })

  it('records lineage only for the exact enabled family/profile cell', async () => {
    const persisted = shadow()
    const snapshot = { tenantId } as never
    const record = { tenantId } as AtomicUnitDurableMemoryLineageRecord
    const snapshots = {
      load: vi.fn().mockResolvedValue(snapshot),
    } satisfies AtomicUnitDurableMemorySnapshotReader
    const lineage = { record: vi.fn().mockResolvedValue(record) }
    const resolve = vi.fn(async (scope: AtomicUnitAu7Scope) =>
      decision(
        scope,
        scope.objectFamily === 'initiative' &&
          scope.profileId === 'reviewed-memory-v1' &&
          scope.labelKey === 'user.communication_preference'
      )
    )
    const recorder = new GovernedAtomicUnitDurableMemoryRecorder({ resolve }, lineage, snapshots)

    await expect(recorder.record({ promotion: promotion(), shadow: persisted })).resolves.toBe(
      record
    )
    await expect(
      recorder.record({ promotion: promotion(), shadow: shadow('contact') })
    ).resolves.toBeNull()

    expect(lineage.record).toHaveBeenCalledOnce()
    expect(snapshots.load).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: {
          tenantId,
          consumerId: 'memory-firewall',
          objectFamily: 'initiative',
          profileId: 'reviewed-memory-v1',
          labelKey: 'user.communication_preference',
          sourceClass: 'user_confirmed',
          capabilityId: 'atomic-units.memory-firewall-shadow',
          capabilityVersion: '1.0.0',
        },
      })
    )
  })

  it('surfaces a stale lineage decision and retries through the same production hook', async () => {
    const persisted = shadow()
    const lineage = {
      record: vi
        .fn()
        .mockRejectedValueOnce(new Error('stale decision'))
        .mockResolvedValueOnce({ tenantId } as AtomicUnitDurableMemoryLineageRecord),
    }
    const recorder = new GovernedAtomicUnitDurableMemoryRecorder(
      { resolve: vi.fn(async (scope) => decision(scope, true)) },
      lineage,
      { load: vi.fn().mockResolvedValue({ tenantId } as never) }
    )
    const hook = new AtomicUnitDurableMemoryShadowHook(
      { afterPrimaryPromotion: vi.fn().mockResolvedValue(persisted) },
      recorder
    )

    await expect(hook.afterPrimaryPromotion(promotion())).resolves.toMatchObject({
      status: 'failed',
      phase: 'linkage',
    })
    await expect(hook.afterPrimaryPromotion(promotion())).resolves.toBe(persisted)
    expect(lineage.record).toHaveBeenCalledTimes(2)
  })
})
