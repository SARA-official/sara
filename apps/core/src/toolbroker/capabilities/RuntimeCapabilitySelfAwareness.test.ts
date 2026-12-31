import { describe, expect, it, vi } from 'vitest'

import { RuntimeCapabilitySelfAwarenessService } from './RuntimeCapabilitySelfAwareness'

const tenantId = '11111111-1111-4111-8111-111111111111'
const graphReference = {
  id: '22222222-2222-4222-8222-222222222222',
  schema: 'sara.toolbroker.capability-graph.v1' as const,
  graph_hash: 'a'.repeat(64),
  manifest_hash: 'b'.repeat(64),
  source_fingerprint: 'c'.repeat(64),
  generated_at: '2026-07-12T14:11:00.000Z',
}

describe('RuntimeCapabilitySelfAwarenessService', () => {
  it('distinguishes a fresh envelope from its reused immutable graph snapshot', async () => {
    const service = new RuntimeCapabilitySelfAwarenessService({} as any, {
      buildMetadata: () => ({
        service_version: '2.0.0',
        build_commit: 'd'.repeat(40),
        build_time: '2026-07-13T02:50:00.000Z',
        build_dirty: false,
        capability_registry_digest: 'e'.repeat(64),
        metadata_source: 'bundle_manifest',
      }),
      rollout: { getEffectiveRollouts: vi.fn().mockResolvedValue([]) },
      capabilityOwners: () => [],
    })

    const snapshot = await service.getSnapshot({
      tenantId,
      envelopeGeneratedAt: '2026-07-13T02:54:00.000Z',
      graphRequested: true,
      graphReference,
    })

    expect(snapshot.runtime_build).toMatchObject({
      build_commit: 'd'.repeat(40),
      build_state: 'clean',
      metadata_source: 'bundle_manifest',
    })
    expect(snapshot.snapshot_timing).toEqual({
      envelope_generated_at: '2026-07-13T02:54:00.000Z',
      capability_graph: {
        status: 'reused_immutable_snapshot',
        snapshot_id: graphReference.id,
        snapshot_generated_at: '2026-07-12T14:11:00.000Z',
        note: expect.stringContaining('fresh runtime envelope'),
      },
    })
  })

  it('reports the AU2 and governed Memory shadow producers with exact non-callable rollout status', async () => {
    const rollout = {
      getEffectiveRollouts: vi.fn().mockImplementation(async (_tenantId, capabilities) =>
        capabilities.map((capability: any) => ({
          capability_id: capability.capabilityId,
          capability_version: capability.capabilityVersion,
          managed: true,
          stage:
            capability.capabilityId === 'atomic-units.memory-firewall-shadow' ? 'canary' : 'shadow',
          execution_allowed: false,
          emergency_disabled: false,
          decision_id: '33333333-3333-4333-8333-333333333333',
          reason: 'AU2 bounded shadow pilot.',
        }))
      ),
    }
    const service = new RuntimeCapabilitySelfAwarenessService({} as any, {
      buildMetadata: () => ({
        service_version: '2.0.0',
        build_commit: 'd'.repeat(40),
        build_time: '2026-07-13T02:50:00.000Z',
        build_dirty: true,
        capability_registry_digest: 'e'.repeat(64),
        metadata_source: 'bundle_manifest',
      }),
      rollout,
    })

    const snapshot = await service.getSnapshot({
      tenantId,
      envelopeGeneratedAt: '2026-07-13T02:54:00.000Z',
      graphRequested: true,
      graphReference,
    })

    expect(snapshot.runtime_build.build_state).toBe('dirty')
    expect(snapshot.shadow_only).toHaveLength(4)
    expect(snapshot.shadow_only.map((feature) => feature.id).sort()).toEqual([
      'atomic-units.chat-explicit-shadow',
      'atomic-units.dam-document-shadow',
      'atomic-units.initiative-shadow',
      'atomic-units.memory-firewall-shadow',
    ])
    expect(snapshot.shadow_only).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          status: 'active_shadow',
          rollout_stage: 'shadow',
          callable: false,
          consumer_reads: false,
          mutation_authority: 'none',
          canonical_business_writes: false,
        }),
      ])
    )
    expect(snapshot.shadow_only).toContainEqual(
      expect.objectContaining({
        id: 'atomic-units.memory-firewall-shadow',
        version: '1.0.0',
        status: 'registered_non_callable',
        rollout_stage: 'canary',
        callable: false,
        consumer_reads: false,
        mutation_authority: 'none',
        canonical_business_writes: false,
      })
    )
    expect(rollout.getEffectiveRollouts).toHaveBeenCalledWith(
      tenantId,
      expect.arrayContaining([
        { capabilityId: 'atomic-units.memory-firewall-shadow', capabilityVersion: '1.0.0' },
      ])
    )
    expect(snapshot.limits).toEqual({
      shadow_feature_count: 4,
      shadow_feature_omitted_count: 0,
      shadow_feature_limit: 8,
    })
    const serialized = JSON.stringify(snapshot)
    expect(Buffer.byteLength(serialized, 'utf8')).toBeLessThan(12 * 1024)
    expect(serialized).not.toContain('owner_module')
    expect(serialized).not.toContain('execution_entrypoints')
    expect(serialized).not.toContain('33333333-3333-4333-8333-333333333333')

    rollout.getEffectiveRollouts.mockRejectedValueOnce(new Error('rollout read unavailable'))
    const unavailable = await service.getSnapshot({
      tenantId,
      envelopeGeneratedAt: '2026-07-13T02:55:00.000Z',
      graphRequested: false,
      graphReference: null,
    })
    expect(unavailable.shadow_only).toContainEqual(
      expect.objectContaining({
        id: 'atomic-units.memory-firewall-shadow',
        status: 'unknown',
        rollout_stage: null,
        callable: false,
        consumer_reads: false,
        mutation_authority: 'none',
        canonical_business_writes: false,
      })
    )
    expect(unavailable.limits).toEqual({
      shadow_feature_count: 4,
      shadow_feature_omitted_count: 0,
      shadow_feature_limit: 8,
    })
  })
})
