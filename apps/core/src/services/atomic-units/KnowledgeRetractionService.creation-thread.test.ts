import { describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ creation: vi.fn(), execute: vi.fn() }))
vi.mock('../../db/repositories/atomicUnitReads', () => ({
  readRetractionSubject: vi.fn(async () => ({ rows: [{ object_type: 'user', object_id: 'user' }] })),
  readOwnedUnitCreationThread: mocks.creation,
  readRetractionHeads: vi.fn(async () => ({ rows: [{ head_key_hash: 'head', head_version: 1 }] })),
}))
vi.mock('../TenantAccessService', () => ({ TenantAccessService: class {
  resolveTenantContextFresh = async () => ({ tenantId: 'tenant', memberships: [{ tenant_id: 'tenant', role: 'user' }] })
} }))
vi.mock('./AtomicUnitProductionRuntime', () => ({ getAtomicUnitProductionRuntime: () => ({
  rollout: { getEffectiveRollout: async () => ({ state: 'decision_applied', enabled: true }) },
}) }))
vi.mock('./AtomicUnitGovernedSemanticAdapter', () => ({ readAtomicUnitGovernedFence: async () => ({ labelKey: 'user.style_preference', policyRevision: 1 }) }))
vi.mock('./AtomicUnitGovernedActionFactory', () => ({ createAtomicUnitGovernedActionCoordinator: () => ({ execute: mocks.execute }) }))

import { KnowledgeRetractionService } from './KnowledgeRetractionService'

describe('retraction through the owned creation chat', () => {
  it('uses the actual preference subject and rejects another chat', async () => {
    mocks.creation.mockImplementation(async (_db, input) => input.threadId === 'origin' ? { thread_id: 'origin' } : undefined)
    mocks.execute.mockResolvedValue({ state: 'completed' })
    const service = new KnowledgeRetractionService({} as never)
    const target = { tenantId: 'tenant', userId: 'user', unitId: 'unit', objectType: 'chat_thread', objectId: 'origin' }
    const prepared = await service.prepare(target)
    expect(prepared.subject).toMatchObject({ object_type: 'user', object_id: 'user' })
    await expect(service.retract({ ...target, requestId: 'request', expectedHeadVersions: prepared.expected_head_versions! }))
      .resolves.toMatchObject({ state: 'completed' })
    expect(mocks.execute).toHaveBeenCalledWith(expect.objectContaining({ scope: expect.objectContaining({ objectFamily: 'user' }) }))
    await expect(service.prepare({ ...target, objectId: 'other' })).rejects.toMatchObject({ statusCode: 404 })
    await expect(service.retract({ ...target, objectId: 'other', requestId: 'other', expectedHeadVersions: {} }))
      .rejects.toMatchObject({ statusCode: 404 })
  })
})
