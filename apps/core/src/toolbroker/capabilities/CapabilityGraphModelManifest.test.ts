import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ToolBrokerCapabilityOwner } from '../governance/CapabilityOwnershipRegistry'

const capabilityOwnerOverride = vi.hoisted(() => ({
  resolve: null as
    | null
    | ((capabilityId: string, capabilityVersion: string) => ToolBrokerCapabilityOwner | null),
}))

vi.mock('../governance/CapabilityOwnershipRegistry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../governance/CapabilityOwnershipRegistry')>()
  return {
    ...actual,
    getToolBrokerCapabilityOwner: (capabilityId: string, capabilityVersion: string) =>
      capabilityOwnerOverride.resolve
        ? capabilityOwnerOverride.resolve(capabilityId, capabilityVersion)
        : actual.getToolBrokerCapabilityOwner(capabilityId, capabilityVersion),
  }
})

import { defaultSemanticConnectorAdapters } from '../adapters/SemanticConnectorAdapters'
import { buildModelGuidedChatToolIntentResolution } from '../harness/ChatToolIntentResolver'
import {
  CapabilityManifestCursorError,
  MAX_TOOL_BROKER_MODEL_MANIFEST_BYTES,
  modelManifestByteLength,
  openCapabilityManifestCursor,
  openCapabilityOpaqueCursor,
  sealCapabilityManifestCursor,
  sealCapabilityOpaqueCursor,
  type ToolBrokerCapabilityCardV2,
} from './CapabilityGraphContracts'
import {
  applyRuntimeGateToManifest,
  applyCapabilityProbeReadinessToManifest,
  buildBoundedToolBrokerModelManifest,
  buildCompleteToolBrokerModelManifest,
  hasCurrentInternalCapabilitySnapshotShape,
  INTERNAL_CAPABILITY_SNAPSHOT_KEYS,
  RUNTIME_CONNECTOR_READS_DISABLED_REASON,
  stableSnapshotInput,
} from './CapabilityGraphSnapshotService'

const persistedInternalCapabilitySnapshot = {
  email_retrieval: null,
  email_intelligence: null,
  source_summary_create: null,
  atomic_context_read: null,
  public_web: null,
  task_retrieval: null,
  document_retrieval: null,
  note_retrieval: null,
  opportunity_research: null,
  source_chain: null,
  evidence_dossier_create: null,
  memory_firewall: null,
}

afterEach(() => {
  capabilityOwnerOverride.resolve = null
})

describe('capability manifest cursor', () => {
  const scope = { tenantId: 'tenant-a', principalId: 'agent:agent-a:' }
  const binding = { snapshot: 'snapshot-a', inventory: 'inventory-a', request: 'request-a' }

  it('binds the cursor to tenant, principal, snapshot, inventory, request, and expiry', () => {
    const token = sealCapabilityManifestCursor({ scope, binding, offset: 19, now: 1_000 })

    expect(openCapabilityManifestCursor({ token, scope, binding, now: 1_001 })).toBe(19)
    for (const changed of [
      { scope: { ...scope, tenantId: 'tenant-b' }, binding },
      { scope: { ...scope, principalId: 'agent:agent-b:' }, binding },
      { scope, binding: { ...binding, snapshot: 'snapshot-b' } },
      { scope, binding: { ...binding, inventory: 'inventory-b' } },
      { scope, binding: { ...binding, request: 'request-b' } },
    ]) {
      expect(() => openCapabilityManifestCursor({ token, ...changed, now: 1_001 })).toThrow(
        CapabilityManifestCursorError
      )
    }
    expect(() => openCapabilityManifestCursor({ token, scope, binding, now: 3_601_000 })).toThrow(
      expect.objectContaining({ reason: 'expired' })
    )
  })

  it('rejects a modified cursor before reading its position', () => {
    const token = sealCapabilityManifestCursor({ scope, binding, offset: 7 })
    // Flip the first signature character: every bit of it is significant. The last character of a
    // 32-byte base64url MAC carries padding bits, so flipping it could yield a non-canonical
    // encoding that is refused as malformed before the MAC is ever checked.
    const signatureStart = token.lastIndexOf('.') + 1
    const replacement = token[signatureStart] === 'A' ? 'B' : 'A'
    const tampered = `${token.slice(0, signatureStart)}${replacement}${token.slice(signatureStart + 1)}`

    expect(() => openCapabilityManifestCursor({ token: tampered, scope, binding })).toThrow(
      expect.objectContaining({ reason: 'unverified' })
    )
  })

  it('binds opaque connector positions to actor, source snapshot, inventory, request, and expiry', () => {
    const token = sealCapabilityOpaqueCursor({
      scope,
      binding,
      cursor: 'provider-cursor-2',
      now: 1_000,
    })

    expect(openCapabilityOpaqueCursor({ token, scope, binding, now: 1_001 })).toBe(
      'provider-cursor-2'
    )
    for (const changed of [
      { scope: { ...scope, tenantId: 'tenant-b' }, binding },
      { scope: { ...scope, principalId: 'agent:agent-b:' }, binding },
      { scope, binding: { ...binding, snapshot: 'snapshot-b' } },
      { scope, binding: { ...binding, inventory: 'inventory-b' } },
      { scope, binding: { ...binding, request: 'request-b' } },
    ]) {
      expect(() => openCapabilityOpaqueCursor({ token, ...changed, now: 1_001 })).toThrow(
        CapabilityManifestCursorError
      )
    }
    expect(
      () => openCapabilityOpaqueCursor({ token, scope, binding, now: 3_601_000 })
    ).toThrow(expect.objectContaining({ reason: 'expired' }))
  })
})

describe('persisted internal capability snapshot compatibility', () => {
  it('invalidates persisted heads that predate workspace.read or Evidence Research', () => {
    expect(hasCurrentInternalCapabilitySnapshotShape(persistedInternalCapabilitySnapshot)).toBe(
      false
    )
    expect(
      hasCurrentInternalCapabilitySnapshotShape({
        ...persistedInternalCapabilitySnapshot,
        workspace_read: null,
        evidence_research: null,
      })
    ).toBe(true)
  })

  /**
   * The two lists are a belt and a buckle for the same fact, and they were fastened on one side
   * only: a key disclosed to the model but absent from the fingerprint input leaves every
   * persisted head fingerprint-identical while its `snapshot_json` no longer carries that key, and
   * the unchanged-fingerprint branch serves the stale row forever. This is the check that stops
   * the two lists from drifting apart in the first place.
   */
  it('keeps every disclosed internal capability inside the snapshot fingerprint', () => {
    const fingerprintKeys = new Set(Object.keys(stableSnapshotInput({} as never)))
    const missing = INTERNAL_CAPABILITY_SNAPSHOT_KEYS.filter((key) => !fingerprintKeys.has(key))

    expect(missing).toEqual([])
  })

  it('moves the fingerprint input when the disclosure list moves', () => {
    expect(stableSnapshotInput({} as never).internal_capability_snapshot_keys).toEqual([
      ...INTERNAL_CAPABILITY_SNAPSHOT_KEYS,
    ])
  })
})

function internalCard(index: number): ToolBrokerCapabilityCardV2 {
  return {
    schema: 'sara.toolbroker.capability-card.v2',
    id: `sara.internal.${index}`,
    version: '1.0.0',
    name: `Internal capability ${index}`,
    provider: 'sara',
    purpose: 'Expose one bounded internal capability to the model runtime.',
    when_to_use: 'Use only when the matching internal research workflow is required.',
    when_not_to_use: 'Do not use as an external connector read.',
    operations: ['read'],
    entities: [],
    modes: ['search'],
    profiles: [],
    required_prepared_data: [],
    optional_prepared_data: [],
    coverage_requirements: ['Return explicit coverage.'],
    result_levels: ['preview'],
    risk: 'read_only',
    risk_class: 'low',
    latency_class: 'fast',
    cost_class: 'low',
    normalized_schema_version: 'internal.preview.v1',
    output_artifact: 'record_preview',
    fallbacks: [],
    eval_gate: 'internal_eval',
    adapter: {
      id: `sara.internal.${index}`,
      version: '1.0.0',
      manifest_version: 'sara.internal.v1',
    },
  }
}

function capability(
  card: ToolBrokerCapabilityCardV2,
  connectionId: string,
  resourceKey: string | null,
  available: boolean
) {
  return {
    id: card.id,
    version: card.version,
    provider: card.provider,
    purpose: card.purpose,
    when_to_use: card.when_to_use,
    when_not_to_use: card.when_not_to_use,
    entities: card.entities,
    modes: card.modes,
    risk: card.risk,
    available,
    unavailable_reason: available ? null : 'The required resource is unavailable.',
    source_modes: ['live'],
    connection: {
      id: connectionId,
      display_name: `${card.provider} ${connectionId}`,
      base_host: `${card.provider}.example.test`,
      status: available ? 'connected' : 'draft',
    },
    resource: resourceKey
      ? {
          id: `${connectionId}-${resourceKey}`,
          resource_key: resourceKey,
          display_name: resourceKey,
        }
      : null,
    coverage: {
      cached_record_count: 0,
      latest_sync_status: null,
      latest_sync_completed_at: null,
    },
    rollout: { stage: 'default', execution_allowed: available, emergency_disabled: false },
    binding: available
      ? {
          capability_id: card.id,
          capability_version: card.version,
          provider: card.provider,
          adapter_id: card.adapter.id,
          adapter_version: card.adapter.version,
          adapter_manifest_version: card.adapter.manifest_version,
          adapter_manifest_hash: 'a'.repeat(64),
          credential_revision: 3,
          credential_verified_revision: 3,
          credential_verified_at: '2026-09-24T20:00:00.000Z',
          credential_stale_at: null,
          normalized_schema_version: card.normalized_schema_version,
          resource_schema_hash: 'b'.repeat(64),
          connection_id: connectionId,
          resource_id: `${connectionId}-${resourceKey}`,
        }
      : null,
  }
}

describe('internal read admission disclosure', () => {
  it.each(['determined', 'undetermined'] as const)(
    'preserves graph %s knowledge and rollout denial when the lightweight probe succeeds',
    (graphStatus) => {
      const card = {
        id: 'case.research',
        available: false,
        rollout: { execution_allowed: false },
        readiness: { probe_status: graphStatus },
      }
      const manifest = applyCapabilityProbeReadinessToManifest(
        { evidence_dossier_create: card, internal_capabilities: [card] },
        { 'case.research': { probe_status: 'determined' } }
      )
      expect(manifest.evidence_dossier_create).toEqual(card)
      expect(manifest.internal_capabilities).toEqual([card])
    }
  )

  it.each([
    ['opportunity_research', 'opportunity.research'],
    ['evidence_dossier_create', 'case.research'],
    ['memory_firewall', 'memory.firewall'],
  ])('retains %s probe uncertainty in the bounded model surface', (key, id) => {
    const internal = {
      ...internalCard(0),
      id,
      available: false,
      readiness: { probe_status: 'undetermined', raw_exception: 'secret' },
    }
    const reducedCatalog = Array.from({ length: 100 }, (_, index) => ({
      id: `connection-${index}-${'x'.repeat(180)}`,
      display_name: `Connection ${index} ${'n'.repeat(220)}`,
      base_host: `${'h'.repeat(180)}.example.test`,
      status: 'connected',
      resources: [],
    }))
    for (const [catalog, reduced] of [
      [[], false],
      [reducedCatalog, true],
    ] as const) {
      const manifest = buildBoundedToolBrokerModelManifest(
        { capabilities: [], connector_catalog: catalog, [key]: internal, errors: [] },
        [{ ...internalCard(0), id }]
      )
      expect(manifest.capability_surface_reduced === true).toBe(reduced)
      const disclosed = (manifest.internal_capabilities as Array<Record<string, unknown>>).find(
        (entry) => entry.id === id
      )
      expect(disclosed).toMatchObject({
        available: false,
        readiness: { probe_status: 'undetermined' },
      })
      expect(JSON.stringify(disclosed)).not.toContain('secret')
    }
  })

  it.each([
    ['providers', 'determined', ['brave'], 'available', ['search', 'page_read']],
    ['empty', 'determined', [], 'unavailable', ['page_read']],
    ['undetermined', 'undetermined', null, 'available_unverified', ['search', 'page_read']],
  ] as const)(
    'preserves Public Web %s readiness exactly on full and reduced manifests',
    (_pole, probeStatus, providers, decision, modes) => {
      const card = {
        ...internalCard(0),
        id: 'sara.web.research',
        version: '1.0.0',
        entities: ['web'],
        modes: [...modes],
        adapter: {
          id: 'sara.public-web',
          version: '1.0.0',
          manifest_version: 'sara.public-web-capability.v1',
        },
      }
      const publicWeb = {
        id: 'sara.web.research',
        version: '1.0.0',
        provider: 'sara',
        purpose: 'Public web research.',
        when_to_use: 'Use for current public facts.',
        when_not_to_use: 'Do not use for private workspace data.',
        operations: ['read'],
        modes: [...modes],
        available: true,
        unavailable_reason: null,
        coverage: { search_available: decision !== 'unavailable', page_read_available: true },
        readiness: {
          probe_id: 'public_web_search_provider_readiness',
          label: 'Public Web Search',
          probe_status: probeStatus,
          providers,
          decision,
          raw_exception: 'credential key=raw-secret provider=brave',
        },
        rollout: { stage: 'default', execution_allowed: true, emergency_disabled: false },
      }
      const build = (connector_catalog: Record<string, unknown>[] = []) =>
        buildBoundedToolBrokerModelManifest(
          {
            capabilities: [],
            connector_catalog,
            public_web: publicWeb,
            errors: [],
          },
          [card]
        )
      const reducedCatalog = Array.from({ length: 100 }, (_, index) => ({
        id: `connection-${index}-${'x'.repeat(180)}`,
        display_name: `Connection ${index} ${'n'.repeat(220)}`,
        base_host: `${'h'.repeat(180)}.example.test`,
        status: 'connected',
        resources: [],
      }))

      for (const [manifest, reduced] of [
        [build(), false],
        [build(reducedCatalog), true],
      ] as const) {
        expect(manifest.capability_surface_reduced === true).toBe(reduced)
        const disclosed = (manifest.capabilities as Array<Record<string, unknown>>).find(
          (entry) => entry.id === 'sara.web.research'
        )
        expect(disclosed).toMatchObject({
          id: 'sara.web.research',
          modes: [...modes],
          readiness: {
            probe_id: 'public_web_search_provider_readiness',
            label: 'Public Web Search',
            probe_status: probeStatus,
            providers,
            decision,
          },
        })
        expect(JSON.stringify(disclosed)).not.toContain('raw-secret')
        expect(JSON.stringify(disclosed)).not.toContain('raw_exception')
      }
    }
  )

  it.each([
    ['task_retrieval', 'sara.task.retrieval'],
    ['document_retrieval', 'sara.document.retrieval'],
    ['note_retrieval', 'sara.note.retrieval'],
    ['workspace_read', 'workspace.read'],
    ['evidence_research', 'workspace.evidence-research'],
  ] as const)('preserves callable %s with explicit unknown readiness', (snapshotKey, id) => {
    const version =
      id === 'workspace.read' || id === 'workspace.evidence-research' ? '2.0.0' : '1.0.0'
    const modes = id === 'workspace.evidence-research' ? ['research'] : ['read']
    const card = {
      ...internalCard(0),
      id,
      version,
      modes,
      adapter: {
        id,
        version,
        manifest_version: 'sara.internal.v1',
      },
    }
    const internal = {
      id: card.id,
      version: card.version,
      available: true,
      unavailable_reason: null,
      readiness: { status: 'unknown', reason: 'not_measured' },
      modes: card.modes,
      coverage: {},
      rollout: { stage: 'default', execution_allowed: true, emergency_disabled: false },
    }
    const manifest = buildBoundedToolBrokerModelManifest(
      {
        capabilities: [],
        connector_catalog: Array.from({ length: 100 }, (_, index) => ({
          id: `connection-${index}-${'x'.repeat(180)}`,
          display_name: `Connection ${index} ${'n'.repeat(220)}`,
          base_host: `${'h'.repeat(180)}.example.test`,
          status: 'connected',
          resources: [],
        })),
        [snapshotKey]: internal,
        errors: [],
      },
      [card]
    )
    const disclosed = (manifest.capabilities as Array<Record<string, unknown>>).find(
      (candidate) => candidate.id === id
    )

    expect(manifest.capability_surface_reduced).toBe(true)
    expect(disclosed).toMatchObject({
      id,
      version: card.version,
      provider: 'sara',
      modes: card.modes,
      available: true,
      unavailable_reason: null,
      readiness: { status: 'unknown', reason: 'not_measured' },
      rollout: { execution_allowed: true },
    })
    expect(disclosed).toHaveProperty('invocation')
    expect(disclosed).toHaveProperty('readiness', {
      status: 'unknown',
      reason: 'not_measured',
    })
    if (id === 'workspace.evidence-research') {
      expect(disclosed).toMatchObject({
        call_shape: expect.stringContaining('question=<question>'),
        invocation: {
          tool: 'connected_system_read',
          capability_id: 'workspace.evidence-research',
          capability_version: '2.0.0',
        },
      })
      expect(disclosed.call_shape).toEqual(
        expect.stringContaining('queued durable WorkPlanner handoff')
      )
    }
  })

  it.each([
    ['task_retrieval', 'sara.task.retrieval'],
    ['document_retrieval', 'sara.document.retrieval'],
    ['note_retrieval', 'sara.note.retrieval'],
    ['workspace_read', 'workspace.read'],
    ['evidence_research', 'workspace.evidence-research'],
  ] as const)('preserves %s denial while retaining readiness disclosure', (snapshotKey, id) => {
    const version =
      id === 'workspace.read' || id === 'workspace.evidence-research' ? '2.0.0' : '1.0.0'
    const manifest = buildBoundedToolBrokerModelManifest(
      {
        capabilities: [],
        connector_catalog: [],
        [snapshotKey]: {
          id,
          version,
          available: false,
          unavailable_reason:
            'No matching internal Tool Broker executor is registered in this runtime.',
          readiness: { status: 'unknown', reason: 'not_measured' },
          modes: ['read'],
          coverage: {},
          rollout: { stage: 'default', execution_allowed: true, emergency_disabled: false },
        },
        errors: [],
      },
      []
    )
    const disclosed = (manifest.capabilities as Array<Record<string, unknown>>).find(
      (candidate) => candidate.id === id
    )

    expect(disclosed).toMatchObject({
      id,
      available: false,
      unavailable_reason:
        'No matching internal Tool Broker executor is registered in this runtime.',
      readiness: { status: 'unknown', reason: 'not_measured' },
    })
    expect(disclosed).not.toHaveProperty('invocation')
  })

  it('retains admitted unknown readiness on the reduced internal surface', () => {
    const id = 'sara.source_chain.trace'
    const readiness = { status: 'unknown', reason: 'not_measured' }
    const manifest = buildBoundedToolBrokerModelManifest(
      {
        capabilities: [],
        connector_catalog: Array.from({ length: 100 }, (_, index) => ({
          id: `connection-${index}-${'x'.repeat(180)}`,
          display_name: `Connection ${index} ${'n'.repeat(220)}`,
          base_host: `${'h'.repeat(180)}.example.test`,
          status: 'connected',
          resources: [],
        })),
        source_chain: {
          id,
          version: '1.0.0',
          provider: 'sara',
          available: true,
          unavailable_reason: null,
          tool: 'source_chain_trace',
          tools: ['source_chain_trace'],
          modes: ['read'],
          readiness,
          coverage: {},
          rollout: { stage: 'default', execution_allowed: true, emergency_disabled: false },
        },
        errors: [],
      },
      []
    )
    const reduced = (manifest.internal_capabilities as Array<Record<string, unknown>>).find(
      (candidate) => candidate.id === id
    )

    expect(manifest.capability_surface_reduced).toBe(true)
    expect(reduced).toMatchObject({ id, readiness })
  })

  it('uses tool-only invocation objects for admitted native capabilities', () => {
    const workspaceCard = {
      ...internalCard(0),
      id: 'workspace.read',
      version: '2.0.0',
      modes: ['read'],
      adapter: {
        id: 'sara.workspace-read',
        version: '2.0.0',
        manifest_version: 'sara.read-adapter.v1',
      },
    }
    const manifest = buildBoundedToolBrokerModelManifest(
      {
        capabilities: [],
        connector_catalog: [],
        workspace_read: {
          id: 'workspace.read',
          version: '2.0.0',
          available: true,
          unavailable_reason: null,
          modes: ['read'],
          rollout: { stage: 'default', execution_allowed: true, emergency_disabled: false },
        },
        source_summary_create: {
          id: 'toolbroker.brief',
          version: '1.0.0',
          provider: 'sara',
          modes: ['brief'],
          available: true,
          tool: 'source_summary_create',
          rollout: { stage: 'default', execution_allowed: true, emergency_disabled: false },
        },
        errors: [],
      },
      [workspaceCard]
    )
    const workspace = (manifest.capabilities as Array<Record<string, unknown>>).find(
      (candidate) => candidate.id === 'workspace.read'
    )

    expect(workspace?.invocation).toEqual({ tool: 'workspace_read' })
    expect(manifest.source_summary_create).toMatchObject({
      provider: 'sara',
      modes: ['brief'],
      rollout: { stage: 'default', execution_allowed: true, emergency_disabled: false },
      invocation: { tool: 'source_summary_create' },
    })
  })

  it('retains unavailable Broker brief identity without exposing an invocation contract', () => {
    const manifest = buildBoundedToolBrokerModelManifest(
      {
        capabilities: [],
        connector_catalog: [],
        source_summary_create: {
          id: 'toolbroker.brief',
          version: '1.0.0',
          provider: 'sara',
          modes: ['brief'],
          available: false,
          unavailable_reason: 'WorkPlanner readiness is unavailable.',
          tool: 'source_summary_create',
          rollout: { stage: 'shadow', execution_allowed: false, emergency_disabled: false },
          invocation: { tool: 'source_summary_create' },
        },
        errors: [],
      },
      []
    )

    expect(manifest.source_summary_create).toMatchObject({
      id: 'toolbroker.brief',
      version: '1.0.0',
      provider: 'sara',
      modes: ['brief'],
      available: false,
      rollout: { stage: 'shadow', execution_allowed: false, emergency_disabled: false },
      unavailable_reason: 'WorkPlanner readiness is unavailable.',
    })
    expect(manifest.source_summary_create).not.toHaveProperty('tool')
    expect(manifest.source_summary_create).not.toHaveProperty('invocation')
    expect(manifest.source_summary_create).not.toHaveProperty('call_shape')
    expect(manifest.source_summary_create).not.toHaveProperty('request_parameters')
  })

  it('emits exact version-bound native invocations for admitted Chat research capabilities', () => {
    const researchCards = [
      { id: 'opportunity.research', tool: 'opportunity_research' },
      { id: 'case.research', tool: 'evidence_dossier_create' },
    ].map(({ id }) => ({
      ...internalCard(0),
      id,
      version: '1.0.0',
      provider: 'sara',
      modes: ['search'],
      adapter: { id, version: '1.0.0', manifest_version: 'sara.internal.v1' },
    }))
    const manifest = buildBoundedToolBrokerModelManifest(
      {
        capabilities: [],
        connector_catalog: [],
        opportunity_research: {
          id: 'opportunity.research',
          version: '1.0.0',
          provider: 'sara',
          available: true,
          tool: 'opportunity_research',
          rollout: { stage: 'default', execution_allowed: true, emergency_disabled: false },
        },
        evidence_dossier_create: {
          id: 'case.research',
          version: '1.0.0',
          provider: 'sara',
          available: true,
          tool: 'evidence_dossier_create',
          rollout: { stage: 'default', execution_allowed: true, emergency_disabled: false },
        },
        errors: [],
      },
      researchCards
    )
    const internal = manifest.internal_capabilities as Array<Record<string, unknown>>

    expect(internal.find((entry) => entry.id === 'opportunity.research')).toMatchObject({
      available: true,
      rollout: { execution_allowed: true },
      invocation: {
        tool: 'opportunity_research',
        capability_id: 'opportunity.research',
        capability_version: '1.0.0',
      },
    })
    expect(internal.find((entry) => entry.id === 'case.research')).toMatchObject({
      available: true,
      rollout: { execution_allowed: true },
      invocation: {
        tool: 'evidence_dossier_create',
        capability_id: 'case.research',
        capability_version: '1.0.0',
      },
    })
    expect(internal.find((entry) => entry.id === 'opportunity.research')).not.toHaveProperty(
      'tools'
    )
    expect(internal.find((entry) => entry.id === 'case.research')).not.toHaveProperty('tools')
  })

  it.each([
    {
      caseName: 'rollout execution is not allowed',
      capability: {
        id: 'opportunity.research',
        version: '1.0.0',
        provider: 'sara',
        available: true,
        tool: 'opportunity_research',
        rollout: { stage: 'shadow', execution_allowed: false, emergency_disabled: false },
      },
    },
    {
      caseName: 'the capability version mismatches',
      capability: {
        id: 'opportunity.research',
        version: '2.0.0',
        provider: 'sara',
        available: true,
        tool: 'opportunity_research',
        rollout: { stage: 'default', execution_allowed: true, emergency_disabled: false },
      },
    },
    {
      caseName: 'a retired compatibility tool is substituted',
      capability: {
        id: 'opportunity.research',
        version: '1.0.0',
        provider: 'sara',
        available: true,
        tool: 'evidence_research_start',
        rollout: { stage: 'default', execution_allowed: true, emergency_disabled: false },
      },
    },
    {
      caseName: 'the provider is not the canonical SARA owner',
      capability: {
        id: 'opportunity.research',
        version: '1.0.0',
        provider: 'compatibility-provider',
        available: true,
        tool: 'opportunity_research',
        rollout: { stage: 'default', execution_allowed: true, emergency_disabled: false },
      },
    },
  ])('retains research identity but no call metadata when $caseName', ({ capability }) => {
    const card = {
      ...internalCard(0),
      id: 'opportunity.research',
      version: '1.0.0',
      provider: 'sara',
      adapter: {
        id: 'opportunity.research',
        version: '1.0.0',
        manifest_version: 'sara.internal.v1',
      },
    }
    const manifest = buildBoundedToolBrokerModelManifest(
      {
        capabilities: [],
        connector_catalog: [],
        opportunity_research: capability,
        errors: [],
      },
      [card]
    )
    const projected = (manifest.internal_capabilities as Array<Record<string, unknown>>).find(
      (entry) => entry.id === 'opportunity.research'
    )!

    expect(projected.id).toBe('opportunity.research')
    expect(projected.version).toBe(capability.version)
    expect(projected.available).toBe(false)
    for (const field of ['tools', 'invocation', 'call_shape', 'binding', 'request_parameters']) {
      expect(projected).not.toHaveProperty(field)
    }
  })

  it.each([
    {
      caseName: 'the runtime owner module is not canonical',
      ownerModule: 'apps/core/src/toolbroker/CaseResearchBrokerService.ts',
      executionEntrypoints: ['opportunity_research'],
    },
    {
      caseName: 'the owner registers an extra compatibility entrypoint',
      ownerModule: 'apps/core/src/toolbroker/OpportunityResearchBrokerService.ts',
      executionEntrypoints: ['opportunity_research', 'retired_research'],
    },
  ])(
    'withholds native research invocation when $caseName',
    ({ ownerModule, executionEntrypoints }) => {
      capabilityOwnerOverride.resolve = () => ({
        capability_id: 'opportunity.research',
        capability_version: '1.0.0',
        owner_module: ownerModule,
        execution_entrypoints: executionEntrypoints,
        governance: 'legacy_compatibility',
        authorization: 'legacy_compatibility',
        exposure: 'runtime',
        fixture_keys: ['missed-email-opportunity'],
        baseline_exception: null,
      })
      const card = {
        ...internalCard(0),
        id: 'opportunity.research',
        version: '1.0.0',
        provider: 'sara',
      }
      const manifest = buildBoundedToolBrokerModelManifest(
        {
          capabilities: [],
          connector_catalog: [],
          opportunity_research: {
            id: 'opportunity.research',
            version: '1.0.0',
            provider: 'sara',
            available: true,
            tool: 'opportunity_research',
            rollout: { stage: 'default', execution_allowed: true, emergency_disabled: false },
          },
          errors: [],
        },
        [card]
      )
      const projected = (manifest.internal_capabilities as Array<Record<string, unknown>>).find(
        (entry) => entry.id === 'opportunity.research'
      )!

      expect(projected.available).toBe(false)
      expect(projected.unavailable_reason).toBe(
        'No exact active runtime capability owner/executor binding is registered for this capability.'
      )
      expect(projected).not.toHaveProperty('invocation')
    }
  )

  it.each([
    {
      caseName: 'the registered owner is missing',
      owner: null,
    },
    {
      caseName: 'the registered owner module mismatches the executor',
      owner: {
        capability_id: 'toolbroker.brief',
        capability_version: '1.0.0',
        owner_module: 'apps/core/src/toolbroker/CaseResearchBrokerService.ts',
        execution_entrypoints: ['source_summary_create'],
        governance: 'legacy_compatibility',
        authorization: 'legacy_compatibility',
        exposure: 'runtime',
        fixture_keys: [],
        baseline_exception: 'Test-only mismatched owner.',
      } as ToolBrokerCapabilityOwner,
    },
  ])('withholds the Broker brief invocation when $caseName', ({ owner }) => {
    capabilityOwnerOverride.resolve = () => owner
    const manifest = buildBoundedToolBrokerModelManifest(
      {
        capabilities: [],
        connector_catalog: [],
        source_summary_create: {
          id: 'toolbroker.brief',
          version: '1.0.0',
          provider: 'sara',
          modes: ['brief'],
          available: true,
          unavailable_reason: null,
          tool: 'source_summary_create',
          rollout: { stage: 'default', execution_allowed: true, emergency_disabled: false },
        },
        errors: [],
      },
      []
    )

    expect(manifest.source_summary_create).toMatchObject({
      id: 'toolbroker.brief',
      version: '1.0.0',
      provider: 'sara',
      modes: ['brief'],
      available: false,
      unavailable_reason:
        'The Broker brief has no admitted native tool binding in this capability graph.',
    })
    expect(manifest.source_summary_create).not.toHaveProperty('tool')
    expect(manifest.source_summary_create).not.toHaveProperty('invocation')
    expect(manifest.source_summary_create).not.toHaveProperty('call_shape')
    expect(manifest.source_summary_create).not.toHaveProperty('request_parameters')
  })

  it('withholds an available named-tail capability without an exact active runtime binding', () => {
    const id = 'sara.unbound.named-tail'
    const version = '1.0.0'
    const modes = ['inspect', 'search']
    const card = {
      ...internalCard(0),
      id,
      version,
      provider: 'sara',
      modes,
      adapter: { id, version, manifest_version: 'sara.internal.v1' },
    }
    const manifest = buildBoundedToolBrokerModelManifest(
      {
        capabilities: [],
        connector_catalog: [],
        email_intelligence: {
          id,
          version,
          provider: 'sara',
          modes,
          available: true,
          unavailable_reason: null,
          tool: 'unregistered_internal_tool',
          rollout: { stage: 'default', execution_allowed: true, emergency_disabled: false },
        },
        errors: [],
      },
      [card]
    )
    const projected = (manifest.internal_capabilities as Array<Record<string, unknown>>)[0]

    expect(projected).toMatchObject({
      id,
      version,
      provider: 'sara',
      modes,
      available: false,
      unavailable_reason:
        'No exact active runtime capability owner/executor binding is registered for this capability.',
    })
    expect(projected).not.toHaveProperty('tools')
    expect(projected).not.toHaveProperty('invocation')
    expect(projected).not.toHaveProperty('call_shape')
    expect(projected).not.toHaveProperty('request_parameters')
  })

  it('retains exact unavailable tail identity on full and reduced surfaces without call metadata', () => {
    const id = `sara.internal.${'identity'.repeat(20)}`
    const version = `version-${'v'.repeat(96)}`
    const modes = [`mode-${'m'.repeat(96)}`, 'inspect']
    const unavailableReason = `Unavailable because ${'measured evidence is absent. '.repeat(20)}`
    const card = {
      ...internalCard(0),
      id,
      version,
      modes,
      adapter: { id, version, manifest_version: 'sara.internal.v1' },
    }
    const unavailable = {
      id,
      version,
      provider: 'sara',
      modes,
      available: false,
      unavailable_reason: unavailableReason,
      coverage: {
        measurement_status: 'undetermined',
        raw_exception: 'database password and prepared_object_signal',
      },
      tools: ['should_not_be_disclosed'],
      invocation: { tool: 'should_not_be_disclosed' },
      call_shape: 'should_not_be_disclosed()',
      request_parameters: { secret: true },
    }
    const build = (connector_catalog: Record<string, unknown>[] = []) =>
      buildBoundedToolBrokerModelManifest(
        {
          capabilities: [],
          connector_catalog,
          email_intelligence: unavailable,
          errors: [],
        },
        [card]
      )
    const bulkyCatalog = Array.from({ length: 100 }, (_, index) => ({
      id: `connection-${index}-${'i'.repeat(180)}`,
      display_name: `Connection ${index} ${'n'.repeat(220)}`,
      base_host: `${'h'.repeat(180)}.example.test`,
      status: `status-${'s'.repeat(100)}`,
      resources: [],
    }))
    const full = build()
    const reduced = build(bulkyCatalog)

    expect(full.capability_surface_reduced).not.toBe(true)
    expect(reduced.capability_surface_reduced).toBe(true)
    for (const manifest of [full, reduced]) {
      const projected = (manifest.internal_capabilities as Array<Record<string, unknown>>)[0]
      expect(projected).toMatchObject({
        id,
        version,
        provider: 'sara',
        modes,
        available: false,
        unavailable_reason: unavailableReason,
      })
      expect(projected).not.toHaveProperty('tools')
      expect(projected).not.toHaveProperty('invocation')
      expect(projected).toMatchObject({
        coverage: { measurement_status: 'undetermined' },
      })
      expect(JSON.stringify(projected)).not.toMatch(
        /database password|prepared_object_signal|raw_exception/i
      )
      expect(projected).not.toHaveProperty('call_shape')
      expect(projected).not.toHaveProperty('request_parameters')
    }
  })
})

describe('bounded Tool Broker model manifest', () => {
  it('admits a connected read only with exact rollout and binding facts', () => {
    const card = defaultSemanticConnectorAdapters().find(
      (adapter) => adapter.capability_card.id === 'pipedrive.interaction.semantic'
    )!.capability_card as ToolBrokerCapabilityCardV2
    const admitted = capability(card, 'pipedrive-1', 'notes', true)
    const project = (candidate: Record<string, unknown>) => {
      const manifest = buildBoundedToolBrokerModelManifest(
        { capabilities: [candidate], connector_catalog: [], errors: [] },
        [card]
      )
      return (manifest.capabilities as Array<Record<string, unknown>>).find(
        (entry) => entry.id === card.id
      )!
    }

    const callable = project(admitted)
    expect(callable).toMatchObject({
      id: card.id,
      version: card.version,
      provider: card.provider,
      modes: card.modes,
      available: true,
      binding: admitted.binding,
      invocation: {
        tool: 'connected_system_read',
        capability_id: card.id,
        capability_version: card.version,
        modes: card.modes,
      },
    })

    const denied = [
      { ...admitted, available: false, unavailable_reason: 'Graph unavailable.' },
      {
        ...admitted,
        rollout: { ...admitted.rollout, execution_allowed: false },
      },
      {
        ...admitted,
        binding: {
          ...(admitted.binding as Record<string, unknown>),
          capability_version: 'mismatched-version',
        },
      },
      {
        ...admitted,
        binding: {
          ...(admitted.binding as Record<string, unknown>),
          credential_verified_at: 'not-an-instant',
        },
      },
      {
        ...admitted,
        binding: {
          ...(admitted.binding as Record<string, unknown>),
          credential_stale_at: '2020-01-01T00:00:00.000Z',
        },
      },
      {
        ...admitted,
        binding: {
          ...(admitted.binding as Record<string, unknown>),
          adapter_manifest_hash: 'not-a-sha256',
        },
      },
      {
        ...admitted,
        binding: {
          ...(admitted.binding as Record<string, unknown>),
          resource_schema_hash: 'A'.repeat(64),
        },
      },
      { ...admitted, binding: null },
    ].map(project)
    for (const capability of denied) {
      expect(capability.available).toBe(false)
      expect(capability).not.toHaveProperty('binding')
      expect(capability).not.toHaveProperty('invocation')
      expect(capability).not.toHaveProperty('call_shape')
      expect(capability).not.toHaveProperty('request_parameters')
    }
  })

  it('keeps every current callable provider visible before unavailable duplicates', () => {
    const externalCards = defaultSemanticConnectorAdapters().map(
      (adapter) => adapter.capability_card as ToolBrokerCapabilityCardV2
    )
    const card = (id: string) => externalCards.find((candidate) => candidate.id === id)!
    const available = [
      capability(card('moco.invoice.semantic'), 'moco-1', 'invoices', true),
      capability(card('dolibarr.invoice.semantic'), 'dolibarr-1', 'invoices', true),
      capability(card('dolibarr.customer.semantic'), 'dolibarr-1', 'thirdparties', true),
      capability(card('dolibarr.invoice.semantic'), 'dolibarr-2', 'invoices', true),
      capability(card('dolibarr.customer.semantic'), 'dolibarr-2', 'thirdparties', true),
      capability(card('pipedrive.interaction.semantic'), 'pipedrive-1', 'notes', true),
    ]
    // Raised from 24 on 2026-08-20: the manifest no longer describes every internal capability
    // twice (`internal_capability_cards` merged into `internal_capabilities`), so 24 duplicates no
    // longer reach the byte cliff and the truncation assertion below would pass vacuously.
    const unavailable = Array.from({ length: 60 }, (_, index) =>
      capability(card('dolibarr.invoice.semantic'), `dolibarr-unavailable-${index}`, null, false)
    )
    const connectedSystems = Array.from({ length: 7 }, (_, connectionIndex) => ({
      id: `connection-${connectionIndex}`,
      display_name: `Connected system ${connectionIndex}`,
      base_host: `system-${connectionIndex}.example.test`,
      status: 'connected',
      resources: Array.from({ length: 48 }, (_, resourceIndex) => ({
        id: `resource-${connectionIndex}-${resourceIndex}`,
        resource_key: `resource_${resourceIndex}`,
        display_name: `Resource ${resourceIndex}`,
        source_type: 'openapi',
        read_operation_count: 1,
        operation_count: 2,
        semantic_capability_available: false,
      })),
    }))
    const internalCards = Array.from({ length: 7 }, (_, index) => internalCard(index))
    const internalCapabilities = Object.fromEntries(
      internalCards.map((item, index) => [
        `internal_${index}`,
        {
          id: item.id,
          version: item.version,
          available: true,
          profiles: [],
          coverage: { ready: true },
        },
      ])
    )

    const sourceManifest = {
      schema: 'sara.toolbroker.capability-snapshot.v1',
      capabilities: [...unavailable, ...available],
      connector_catalog: connectedSystems,
      email_intelligence: internalCapabilities.internal_0,
      email_retrieval: internalCapabilities.internal_1,
      opportunity_research: internalCapabilities.internal_2,
      source_chain: internalCapabilities.internal_3,
      evidence_dossier_create: internalCapabilities.internal_4,
      source_summary_create: internalCapabilities.internal_5,
      memory_firewall: internalCapabilities.internal_6,
      errors: [],
    }
    const cards = [...externalCards, ...internalCards]
    const manifest = buildBoundedToolBrokerModelManifest(sourceManifest, cards)
    const completeManifest = buildCompleteToolBrokerModelManifest(sourceManifest, cards)
    const visible = manifest.capabilities as Array<Record<string, unknown>>
    // The first entry is the capability directory: it states what the budget withheld, so it is
    // pinned ahead of everything the budget can withhold. The connected capabilities follow it.
    expect(visible[0]?.id).toBe('sara.capability-directory')
    expect(visible[0]?.invocation).toEqual({ tool: 'connected_system_operations_list' })
    const connected = visible.slice(1)
    const visibleAvailable = connected.filter((item) => item.available === true)

    expect(modelManifestByteLength(manifest)).toBeLessThanOrEqual(
      MAX_TOOL_BROKER_MODEL_MANIFEST_BYTES
    )
    expect(manifest).toMatchObject({
      available_capability_count: available.length,
      omitted_available_capability_count: 0,
      manifest_truncated: true,
    })
    const completeConnected = (
      completeManifest.capabilities as Array<Record<string, unknown>>
    ).filter((item) => ['dolibarr', 'moco', 'pipedrive'].includes(String(item.provider)))
    expect(completeConnected).toHaveLength(available.length + unavailable.length)
    expect(completeManifest).toMatchObject({
      omitted_capability_count: 0,
      omitted_available_capability_count: 0,
      manifest_truncated: false,
    })
    expect(visibleAvailable).toHaveLength(available.length)
    expect(connected.slice(0, available.length).every((item) => item.available === true)).toBe(true)
    expect(visibleAvailable.map((item) => item.provider)).toEqual(
      expect.arrayContaining(['dolibarr', 'moco', 'pipedrive'])
    )
    expect(visibleAvailable[0]).toMatchObject({
      invocation: {
        tool: 'connected_system_read',
        capability_id: expect.any(String),
        capability_version: expect.any(String),
        modes: expect.any(Array),
      },
    })
    expect(Object.keys(visibleAvailable[0]!.invocation as Record<string, unknown>).sort()).toEqual([
      'capability_id',
      'capability_version',
      'modes',
      'tool',
    ])
    expect(
      connected
        .filter((item) => item.available === false)
        .every((item) => !Object.hasOwn(item, 'invocation'))
    ).toBe(true)
    expect(visible.some((item) => Object.hasOwn(item, 'card'))).toBe(false)
    // Whatever the budget evicted must be named, not only counted.
    expect(Number(manifest.omitted_capability_count)).toBeGreaterThan(0)
    expect(manifest.omitted_capability_ids).toHaveLength(
      Number(manifest.omitted_distinct_capability_count)
    )
    expect(manifest.omitted_capability_ids).toContain('dolibarr.invoice.semantic')

    const runtimePlan = buildModelGuidedChatToolIntentResolution({
      tenantId: 'tenant-1',
      chatThreadId: 'thread-1',
      sourceMessageId: 'message-1',
      userText: 'Use the connected CRM.',
      selectedToolHints: [],
      availableNativeToolNames: ['connected_system_read', 'uconnector_connection_action'],
      modelManifest: manifest,
      capabilityGraphSnapshotId: 'snapshot-1',
    })
    expect(runtimePlan.capability_refs).toContainEqual({
      id: 'pipedrive.interaction.semantic',
      version: '1.0.0',
      provider: 'pipedrive',
      connection_id: 'pipedrive-1',
      adapter_id: 'pipedrive.interaction.semantic',
      adapter_version: '1.0.0',
      resource_id: 'pipedrive-1-notes',
    })
  })
})

describe('one runtime gate over the model manifest', () => {
  const persistedManifest = {
    schema: 'sara.toolbroker.model-manifest.v1',
    capabilities: [
      {
        id: 'workspace.read',
        version: '2.0.0',
        tool: 'workspace_read',
        capability_class: 'core',
        available: true,
        unavailable_reason: null,
        invocation: { tool: 'workspace_read' },
      },
      {
        id: 'sara.web.research',
        version: '1.0.0',
        tool: 'connected_system_read',
        capability_class: 'core',
        available: true,
        unavailable_reason: null,
        invocation: { tool: 'connected_system_read' },
      },
      {
        id: 'pipedrive.interaction.semantic',
        version: '1.0.0',
        available: true,
        unavailable_reason: null,
        invocation: { tool: 'connected_system_read' },
      },
    ],
  }

  /**
   * The two call sites, written the way each consumer writes them. `context.ts` adds its own
   * top-level keys after the gate and `capabilityTools.ts` adds `snapshot_ref` before it; neither
   * of those may reach `capabilities[]`, which is the array both hand to the model.
   */
  const promptBlockManifest = (brokerReady: boolean) => ({
    ...applyRuntimeGateToManifest(persistedManifest, { brokerReady }),
    snapshot_ref: { id: 'snapshot-1' },
    runtime_connector_reads_enabled: brokerReady,
    runtime_controlled_write_proposals_enabled: false,
  })
  const getMyCapabilitiesManifest = (brokerReady: boolean) =>
    applyRuntimeGateToManifest(
      { ...persistedManifest, snapshot_ref: { id: 'snapshot-1' } },
      { brokerReady }
    )

  it('produces byte-identical capabilities for both consumers when the Broker is down', () => {
    expect(JSON.stringify(getMyCapabilitiesManifest(false).capabilities)).toBe(
      JSON.stringify(promptBlockManifest(false).capabilities)
    )
  })

  it('produces byte-identical capabilities for both consumers when the Broker is up', () => {
    expect(JSON.stringify(getMyCapabilitiesManifest(true).capabilities)).toBe(
      JSON.stringify(promptBlockManifest(true).capabilities)
    )
  })

  it('takes down what needs the connector runtime and leaves the typed workspace door alone', () => {
    const gated = applyRuntimeGateToManifest(persistedManifest, { brokerReady: false })
    const byId = new Map(
      (gated.capabilities as Array<Record<string, unknown>>).map((entry) => [entry.id, entry])
    )

    // `workspace_read` executes through the Broker's internal branch, which never consults
    // connector readiness. Calling it unavailable here would be a second false claim, not a fix.
    expect(byId.get('workspace.read')).toMatchObject({ available: true, unavailable_reason: null })
    expect(byId.get('sara.web.research')).toMatchObject({
      available: false,
      unavailable_reason: RUNTIME_CONNECTOR_READS_DISABLED_REASON,
    })
    expect(byId.get('sara.web.research')).not.toHaveProperty('invocation')
    expect(byId.get('pipedrive.interaction.semantic')).toMatchObject({
      available: false,
      unavailable_reason: RUNTIME_CONNECTOR_READS_DISABLED_REASON,
    })
    expect(byId.get('pipedrive.interaction.semantic')).not.toHaveProperty('invocation')
    expect((gated as Record<string, unknown>).runtime_connector_reads_enabled).toBe(false)
  })

  it('leaves every capability untouched while the Broker is up', () => {
    const gated = applyRuntimeGateToManifest(persistedManifest, { brokerReady: true })
    expect(gated.capabilities).toEqual(persistedManifest.capabilities)
    expect((gated as Record<string, unknown>).runtime_connector_reads_enabled).toBe(true)
  })
})


it('preserves provider filter requirements through bounded model card projection without truncation', () => {
  const card = defaultSemanticConnectorAdapters().find(item => item.adapter_id === 'moco.invoice.semantic')!.capability_card
  const filter_contract = { ...card.filter_contract, long_enum: 'allowed: '+Array.from({ length: 80 }, (_, i) => 'option_'+i).join(', ') }
  const entry = { ...capability(card, 'moco-one', 'invoices', true), filter_contract }
  const result = buildBoundedToolBrokerModelManifest({ capabilities: [entry] }, [card])
  const delivered = (result.capabilities as Array<Record<string, any>>).find(item => item.id === card.id)
  expect(delivered).toHaveProperty('filter_contract', filter_contract)
  expect(delivered?.filter_contract?.status).toContain('partially_paid')
})
