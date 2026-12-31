import { describe, expect, it } from 'vitest'
import {
  buildCanonicalAgentRawConnectorFallbackPolicy,
  resolveCanonicalAgentRawConnectorCallAccess,
  shouldExposeCanonicalAgentRawConnectorTool,
} from './fallbackPolicy'

function capability(input: {
  id?: string
  version?: string
  connectionId?: string
  resourceKey?: string
  stage?: 'disabled' | 'shadow' | 'canary' | 'preferred' | 'default' | null
}) {
  const id = input.id ?? 'pipedrive.interaction.semantic'
  const version = input.version ?? '1.0.0'
  return {
    card: { id, version },
    connection: { id: input.connectionId ?? 'pipedrive-1' },
    resource: { resource_key: input.resourceKey ?? 'notes' },
    rollout: {
      capability_id: id,
      capability_version: version,
      stage: input.stage === undefined ? 'default' : input.stage,
    },
  } as any
}

describe('Canonical agent runtime raw connector fallback policy', () => {
  it('keeps a default-stage fallback active without an explicit retirement decision', () => {
    const policy = buildCanonicalAgentRawConnectorFallbackPolicy({
      hasConnectedSystems: true,
      graphSnapshotId: 'snapshot-1',
      capabilities: [capability({})],
      retirementStates: [],
    })

    expect(policy).toMatchObject({
      status: 'guarded',
      graph_snapshot_id: 'snapshot-1',
      bindings: [
        {
          capability_id: 'pipedrive.interaction.semantic',
          capability_version: '1.0.0',
          fallback_capability_id: 'pipedrive.interaction.search',
          fallback_capability_version: 'legacy-baseline',
          connection_id: 'pipedrive-1',
          resource_key: 'notes',
          rollout_stage: 'default',
          lifecycle: 'active',
          model_visible: false,
        },
      ],
    })
  })

  it('binds retirement by exact semantic and fallback capability versions', () => {
    const policy = buildCanonicalAgentRawConnectorFallbackPolicy({
      hasConnectedSystems: true,
      graphSnapshotId: 'snapshot-1',
      capabilities: [capability({})],
      retirementStates: [
        {
          capability_id: 'pipedrive.interaction.semantic',
          capability_version: '1.0.0',
          fallback_capability_id: 'pipedrive.interaction.search',
          fallback_capability_version: 'legacy-baseline',
          decision_id: 'retirement-1',
          action: 'retire',
        },
      ],
    })

    expect(
      resolveCanonicalAgentRawConnectorCallAccess({
        policy,
        connectionId: 'pipedrive-1',
        resourceKey: 'notes',
      })
    ).toMatchObject({
      allowed: false,
      reason: 'capability_local_fallback_logically_retired',
    })
  })

  it('does not infer fallback identity from provider or resource names', () => {
    const policy = buildCanonicalAgentRawConnectorFallbackPolicy({
      hasConnectedSystems: true,
      graphSnapshotId: 'snapshot-1',
      capabilities: [
        capability({
          id: 'pipedrive.interaction.semantic',
          version: '2.0.0',
        }),
      ],
      retirementStates: [
        {
          capability_id: 'pipedrive.interaction.semantic',
          capability_version: '2.0.0',
          fallback_capability_id: 'pipedrive.interaction.search',
          fallback_capability_version: 'legacy-baseline',
          decision_id: 'retirement-other-version',
          action: 'retire',
        },
      ],
    })

    expect(policy).toMatchObject({ status: 'guarded', bindings: [] })
    expect(
      resolveCanonicalAgentRawConnectorCallAccess({
        policy,
        connectionId: 'pipedrive-1',
        resourceKey: 'notes',
      })
    ).toEqual({
      allowed: true,
      reason: 'unmodeled_dynamic_resource',
      binding: null,
    })
  })

  it('fails closed when a connected runtime cannot pin the capability graph', () => {
    const policy = buildCanonicalAgentRawConnectorFallbackPolicy({
      hasConnectedSystems: true,
      graphSnapshotId: null,
      capabilities: null,
      retirementStates: [],
    })

    expect(policy).toMatchObject({
      status: 'blocked',
      reason: 'capability_graph_unavailable',
    })
    expect(shouldExposeCanonicalAgentRawConnectorTool({ policy, hasConnectedSystems: true })).toBe(
      false
    )
    expect(
      resolveCanonicalAgentRawConnectorCallAccess({
        policy,
        connectionId: 'pipedrive-1',
        resourceKey: 'notes',
      }).allowed
    ).toBe(false)
  })

  it('fails closed when explicit retirement state cannot be loaded', () => {
    const policy = buildCanonicalAgentRawConnectorFallbackPolicy({
      hasConnectedSystems: true,
      graphSnapshotId: 'snapshot-1',
      capabilities: [capability({})],
      retirementStates: null,
    })

    expect(policy).toMatchObject({
      status: 'blocked',
      reason: 'fallback_retirement_state_unavailable',
    })
  })

  it('ignores a retirement decision for a different fallback version', () => {
    const policy = buildCanonicalAgentRawConnectorFallbackPolicy({
      hasConnectedSystems: true,
      graphSnapshotId: 'snapshot-1',
      capabilities: [capability({})],
      retirementStates: [
        {
          capability_id: 'pipedrive.interaction.semantic',
          capability_version: '1.0.0',
          fallback_capability_id: 'pipedrive.interaction.search',
          fallback_capability_version: 'other-version',
          decision_id: 'unrelated-retirement',
          action: 'retire',
        },
      ],
    })

    expect(policy.bindings[0]).toMatchObject({
      lifecycle: 'active',
      retirement_decision_id: null,
    })
  })

  it('fails closed on duplicate exact connection and resource bindings', () => {
    const duplicate = capability({})
    const policy = buildCanonicalAgentRawConnectorFallbackPolicy({
      hasConnectedSystems: true,
      graphSnapshotId: 'snapshot-1',
      capabilities: [duplicate, duplicate],
      retirementStates: [],
    })

    expect(policy).toMatchObject({
      status: 'blocked',
      reason: 'duplicate_fallback_binding',
    })
  })

  it('keeps the shared raw tool available for graph-guarded dynamic resources', () => {
    const policy = buildCanonicalAgentRawConnectorFallbackPolicy({
      hasConnectedSystems: true,
      graphSnapshotId: 'snapshot-1',
      capabilities: [capability({})],
      retirementStates: [],
    })

    expect(shouldExposeCanonicalAgentRawConnectorTool({ policy, hasConnectedSystems: true })).toBe(
      true
    )
    expect(
      resolveCanonicalAgentRawConnectorCallAccess({
        policy,
        connectionId: 'pipedrive-1',
        resourceKey: 'deal_changelog',
      })
    ).toEqual({
      allowed: true,
      reason: 'unmodeled_dynamic_resource',
      binding: null,
    })
  })
})
