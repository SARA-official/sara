import { describe, expect, it, vi } from 'vitest'

const proposeIdentityCandidate = vi.fn().mockResolvedValue({ candidate: { id: 'candidate-1' } })

vi.mock('../memory/MemoryFirewallService', () => ({
  MemoryFirewallService: class {
    proposeIdentityCandidate = proposeIdentityCandidate
  },
}))

import { AssetDocumentObjectIntelligenceWriteService } from './ObjectIntelligenceServices'

describe('ObjectIntelligenceServices deterministic relationships', () => {
  it('proposes exact source relationships through the Memory Firewall instead of mutating canonical edges', async () => {
    const service = new AssetDocumentObjectIntelligenceWriteService({} as any)

    await (service as any).upsertExactRelationships(
      { tenant_id: 'tenant-1', object_ref_id: 'source-1' },
      [
        {
          targetObjectRefId: 'target-1',
          relationshipType: 'concerns_company',
          relationshipLabel: 'Task concerns company',
          confidenceScore: 95,
          evidenceRefs: [{ managed_by: 'db_int_08', source_object_ref_id: 'source-1' }],
        },
      ]
    )

    expect(proposeIdentityCandidate).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant-1',
        sourceObjectRefId: 'source-1',
        targetObjectRefId: 'target-1',
        relationType: 'concerns_company',
        resolutionTier: 'deterministic',
        candidateSource: 'deterministic',
        evidenceRefs: ['object_ref:source-1', 'object_ref:target-1'],
        evidenceMetadata: expect.objectContaining({ managed_by: 'db_int_08_exact' }),
      })
    )
  })
})
