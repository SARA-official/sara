import { describe, expect, it, vi } from 'vitest'
import { getDatabase } from '../../config/database'
import {
  PUBLIC_WEB_SEARCH_READINESS_LABEL,
  PUBLIC_WEB_SEARCH_READINESS_PROBE_ID,
} from '../../services/SearchService'
import type { SearchProviderReadiness } from '../../services/SearchService'
import type {
  UconnectorActivationSummary,
  UconnectorConnection,
  UconnectorResource,
} from '../../services/uconnector/types'
import type { ToolBrokerRolloutCapabilityRef } from '../rollout/ToolBrokerRolloutService'
import type { ToolBrokerEffectiveRollout } from '../rollout/types'
import { hashToolBrokerAdapterManifest } from '../adapters/AdapterManifest'
import { defaultToolBrokerRuntimeAdapters } from '../adapters/MocoInvoiceAdapter'
import { hashCapabilityGraphValue } from './CapabilityGraphContracts'
import { CapabilityGraphService } from './CapabilityGraphService'

function emailIntelligenceCoverage() {
  return {
    getCoverageSnapshot: vi.fn(async () => ({
      schema: 'sara.email-intelligence.coverage.v1' as const,
      available: true,
      measurement_status: 'measured' as const,
      message_count: 12,
      rspamd_scanned_count: 11,
      gate_completed_count: 10,
      semantic_completed_count: 9,
      prepared_signal_count: 8,
      configured_mailbox_count: 2,
      active_owned_reply_identity_count: 2,
      unavailable_reason: null,
    })),
  }
}

function sourceChainCoverage() {
  return {
    getCoverageSnapshot: vi.fn(async () => ({
      schema: 'sara.source-chain.coverage.v1' as const,
      available: true,
      measurement_status: 'measured' as const,
      prepared_chain_count: 7,
      deterministic_edge_count: 18,
      probabilistic_edge_count: 2,
      visual_page_available_count: 1,
      visual_page_pending_count: 3,
      unavailable_reason: null,
    })),
  }
}

function emailRetrievalCoverage() {
  return {
    getCoverageSnapshot: vi.fn(async () => ({
      schema: 'sara.retrieval-gateway.email.coverage.v1' as const,
      available: true,
      measurement_status: 'measured' as const,
      message_count: 12,
      prepared_signal_count: 8,
      configured_mailbox_count: 2,
      metadata_candidate_retrieval_available: true as const,
      unavailable_reason: null,
    })),
  }
}

function caseResearchReadiness() {
  return vi.fn(async () => ({
    probe_status: 'determined' as const,
    probe_error: null,
    feature_enabled: false,
    schema_ready: false,
    ready: false,
    unavailable_reason: 'Case research fixture is disabled.',
  }))
}

function memoryFirewallReadiness() {
  return vi.fn(async () => ({
    probe_status: 'determined' as const,
    probe_error: null,
    feature_enabled: true,
    worker_enabled: true,
    schema_ready: true,
    ready: true,
    unavailable_reason: null,
  }))
}

function toolBrokerBriefReadiness() {
  return vi.fn(async (_db: unknown) => ({
    probe_status: 'determined' as const,
    probe_error: null,
    feature_enabled: true,
    worker_queue_enabled: true,
    broker_schema_ready: true,
    workplanner_schema_ready: true,
    schema_ready: true,
    ready: true,
    unavailable_reason: null,
  }))
}

type PublicWebReadinessPole = 'providers' | 'empty' | 'undetermined'

function publicWebSearchReadiness(pole: PublicWebReadinessPole = 'providers') {
  return {
    getProviderReadiness: vi.fn(async (): Promise<SearchProviderReadiness> => {
      if (pole === 'undetermined') {
        return {
          probe_id: PUBLIC_WEB_SEARCH_READINESS_PROBE_ID,
          label: PUBLIC_WEB_SEARCH_READINESS_LABEL,
          probe_status: 'undetermined',
          providers: null,
        }
      }
      return {
        probe_id: PUBLIC_WEB_SEARCH_READINESS_PROBE_ID,
        label: PUBLIC_WEB_SEARCH_READINESS_LABEL,
        probe_status: 'determined',
        providers: pole === 'providers' ? ['brave'] : [],
      }
    }),
  }
}

function rolloutState(
  overrides: Record<
    string,
    Partial<{
      managed: boolean
      stage: 'disabled' | 'shadow' | 'canary' | 'preferred' | 'default' | null
      execution_allowed: boolean
      emergency_disabled: boolean
      decision_id: string | null
      reason: string | null
    }>
  > = {}
) {
  return {
    getEffectiveRollouts: vi.fn(
      async (
        _tenantId: string,
        capabilities: ToolBrokerRolloutCapabilityRef[]
      ): Promise<ToolBrokerEffectiveRollout[]> =>
        capabilities.map((capability) => ({
          capability_id: capability.capabilityId,
          capability_version: capability.capabilityVersion,
          managed: false,
          stage: null,
          execution_allowed: true,
          emergency_disabled: false,
          decision_id: null,
          reason: null,
          ...(overrides[`${capability.capabilityId}@${capability.capabilityVersion}`] ?? {}),
        }))
    ),
  }
}

function connection(status: UconnectorConnection['status'] = 'connected'): UconnectorConnection {
  return {
    id: 'moco-1',
    tenant_id: 'tenant-1',
    display_name: 'MOCO',
    base_url: 'https://tenant.mocoapp.com/api/v1',
    auth_mode: 'api_key_header',
    auth_header_name: 'Authorization',
    auth_query_param_name: null,
    credential_api_key_id: 'secret-ref',
    credential_present: true,
    credential_revision: 1,
    overall_status: 'connected',
    health: {
      auth_state: 'verified',
      verified_revision: 1,
      verified_at: '2026-07-09T10:00:00.000Z',
      stale_at: null,
      checked_at: '2026-07-09T10:00:00.000Z',
      probe: {
        method: 'GET',
        path: '/invoices',
        authenticated_status: 200,
        anonymous_status: 401,
      },
      safe_error: null,
      safe_message: null,
    },
    write_access: {
      enabled: false,
      revision: 0,
      enabled_at: null,
      enabled_by: null,
    },
    openapi_url: null,
    postman_url: null,
    docs_url: null,
    status,
    status_message: null,
    last_tested_at: null,
    last_discovered_at: null,
    last_error_json: null,
    metadata_json: {},
    created_at: '2026-07-09T10:00:00.000Z',
    updated_at: '2026-07-09T10:00:00.000Z',
    hat_ids: [],
  }
}

function resource(path = '/invoices'): UconnectorResource {
  return {
    id: 'resource-1',
    tenant_id: 'tenant-1',
    connection_id: 'moco-1',
    discovery_run_id: 'discovery-1',
    resource_key: 'invoices',
    display_name: 'Invoices',
    description: null,
    source_type: 'openapi',
    sample_path: path,
    operations_json: [{ method: 'GET', path }],
    schema_json: {},
    raw_json: {},
    created_at: '2026-07-09T10:00:00.000Z',
    updated_at: '2026-07-09T10:00:00.000Z',
  }
}

function publicWebGraphService(input: {
  readiness: PublicWebReadinessPole
  rolloutOverrides?: Parameters<typeof rolloutState>[0]
}) {
  return new CapabilityGraphService(
    undefined as any,
    {
      listConnections: vi.fn(async () => []),
      listResources: vi.fn(async () => []),
      listActivationSummaries: vi.fn(async () => []),
    },
    [],
    undefined,
    emailIntelligenceCoverage() as any,
    sourceChainCoverage() as any,
    emailRetrievalCoverage() as any,
    caseResearchReadiness(),
    memoryFirewallReadiness(),
    rolloutState(input.rolloutOverrides) as any,
    toolBrokerBriefReadiness(),
    publicWebSearchReadiness(input.readiness)
  )
}

describe('CapabilityGraphService', () => {
  it('binds callable connector disclosure to protected-read, adapter, and schema revisions', async () => {
    const adapter = defaultToolBrokerRuntimeAdapters().find(
      (candidate) => candidate.capability_card.id === 'moco.invoice.latest_n'
    )!
    const discovered = {
      ...resource(),
      schema_json: { type: 'object', properties: { id: { type: 'string' } } },
    }
    const service = new CapabilityGraphService(
      undefined as any,
      {
        listConnections: vi.fn(async () => [connection()]),
        listResources: vi.fn(async () => [discovered]),
        listActivationSummaries: vi.fn(async () => []),
      },
      [adapter],
      vi.fn(async () => ({
        cached_record_count: 0,
        latest_sync_status: null,
        latest_sync_completed_at: null,
      })),
      emailIntelligenceCoverage() as any,
      sourceChainCoverage() as any,
      emailRetrievalCoverage() as any,
      caseResearchReadiness(),
      memoryFirewallReadiness(),
      rolloutState() as any,
      toolBrokerBriefReadiness(),
      publicWebSearchReadiness()
    )

    const snapshot = await service.getSnapshot('tenant-1')
    const manifest = service.toModelManifest(snapshot)

    expect(manifest.capabilities[0]).toMatchObject({
      available: true,
      binding: {
        capability_id: adapter.capability_card.id,
        capability_version: adapter.capability_card.version,
        adapter_id: adapter.adapter_id,
        adapter_version: adapter.adapter_version,
        adapter_manifest_version: adapter.adapter_manifest.manifest.adapter.manifest_version,
        adapter_manifest_hash: adapter.adapter_manifest.manifest_hash,
        credential_revision: 1,
        credential_verified_revision: 1,
        credential_verified_at: '2026-07-09T10:00:00.000Z',
        credential_stale_at: null,
        normalized_schema_version: adapter.capability_card.normalized_schema_version,
        resource_schema_hash: hashCapabilityGraphValue({
          source_type: discovered.source_type,
          operations: discovered.operations_json,
          schema: discovered.schema_json,
        }),
      },
    })
  })

  it('rejects connected status for rotated or malformed protected-read proof', async () => {
    const invalidConnections = [
      {
        ...connection(),
        credential_revision: 2,
        health: { ...connection().health!, verified_revision: 1 },
      },
      {
        ...connection(),
        health: { ...connection().health!, verified_at: 'not-an-instant' },
      },
    ]

    for (const invalidConnection of invalidConnections) {
      const service = new CapabilityGraphService(
        undefined as any,
        {
          listConnections: vi.fn(async () => [invalidConnection]),
          listResources: vi.fn(async () => [resource()]),
          listActivationSummaries: vi.fn(async () => []),
        },
        undefined,
        vi.fn(async () => ({
          cached_record_count: 0,
          latest_sync_status: null,
          latest_sync_completed_at: null,
        })),
        emailIntelligenceCoverage() as any,
        sourceChainCoverage() as any,
        emailRetrievalCoverage() as any,
        caseResearchReadiness(),
        memoryFirewallReadiness(),
        rolloutState() as any,
        toolBrokerBriefReadiness(),
        publicWebSearchReadiness()
      )

      const snapshot = await service.getSnapshot('tenant-1')
      const manifest = service.toModelManifest(snapshot)

      expect(snapshot.capabilities[0]).toMatchObject({
        available: false,
        unavailable_reason: 'The connection has no current protected-read credential proof.',
      })
      expect(manifest.capabilities[0]).toMatchObject({ available: false, binding: null })
    }
  })

  it('withholds a connector whose active adapter manifest no longer matches its binding', async () => {
    const adapter = defaultToolBrokerRuntimeAdapters().find(
      (candidate) => candidate.capability_card.id === 'moco.invoice.latest_n'
    )!
    const mismatchedManifest = {
      ...adapter.adapter_manifest.manifest,
      capability: {
        ...adapter.adapter_manifest.manifest.capability,
        version: 'stale-capability-version',
      },
    }
    const mismatchedAdapter = Object.create(adapter) as typeof adapter
    Object.defineProperty(mismatchedAdapter, 'adapter_manifest', {
      value: {
        manifest: mismatchedManifest,
        manifest_hash: hashToolBrokerAdapterManifest(mismatchedManifest),
      },
    })
    const service = new CapabilityGraphService(
      undefined as any,
      {
        listConnections: vi.fn(async () => [connection()]),
        listResources: vi.fn(async () => [resource()]),
        listActivationSummaries: vi.fn(async () => []),
      },
      [mismatchedAdapter],
      vi.fn(async () => ({
        cached_record_count: 0,
        latest_sync_status: null,
        latest_sync_completed_at: null,
      })),
      emailIntelligenceCoverage() as any,
      sourceChainCoverage() as any,
      emailRetrievalCoverage() as any,
      caseResearchReadiness(),
      memoryFirewallReadiness(),
      rolloutState() as any,
      toolBrokerBriefReadiness(),
      publicWebSearchReadiness()
    )

    const snapshot = await service.getSnapshot('tenant-1')
    const manifest = service.toModelManifest(snapshot)

    expect(snapshot.capabilities).toContainEqual(
      expect.objectContaining({
        available: false,
        unavailable_reason:
          'The active adapter implementation does not match its declared capability binding.',
      })
    )
    expect(manifest.capabilities[0]).toMatchObject({ available: false, binding: null })
  })

  it('withholds internal reads that have no matching executor registration', async () => {
    const service = new CapabilityGraphService(
      undefined as any,
      {
        listConnections: vi.fn(async () => []),
        listResources: vi.fn(async () => []),
        listActivationSummaries: vi.fn(async () => []),
      },
      [],
      undefined,
      emailIntelligenceCoverage() as any,
      sourceChainCoverage() as any,
      emailRetrievalCoverage() as any,
      caseResearchReadiness(),
      memoryFirewallReadiness(),
      rolloutState() as any,
      toolBrokerBriefReadiness(),
      publicWebSearchReadiness(),
      [
        { capability_id: 'sara.task.retrieval', capability_version: '9.9.9' },
        { capability_id: 'sara.document.retrieval', capability_version: '9.9.9' },
        { capability_id: 'sara.note.retrieval', capability_version: '9.9.9' },
        { capability_id: 'workspace.read', capability_version: '9.9.9' },
      ] as any
    )

    const snapshot = await service.getSnapshot('tenant-1')

    for (const capability of [
      snapshot.atomic_context_read,
      snapshot.public_web,
      snapshot.task_retrieval,
      snapshot.document_retrieval,
      snapshot.note_retrieval,
      snapshot.workspace_read,
    ]) {
      expect(capability).toMatchObject({
        available: false,
        unavailable_reason:
          'No matching internal Tool Broker executor is registered in this runtime.',
      })
    }
  })

  it('withholds all remaining internal reads when executor registration is empty', async () => {
    const service = new CapabilityGraphService(
      undefined as any,
      {
        listConnections: vi.fn(async () => []),
        listResources: vi.fn(async () => []),
        listActivationSummaries: vi.fn(async () => []),
      },
      [],
      undefined,
      emailIntelligenceCoverage() as any,
      sourceChainCoverage() as any,
      emailRetrievalCoverage() as any,
      caseResearchReadiness(),
      memoryFirewallReadiness(),
      rolloutState() as any,
      toolBrokerBriefReadiness(),
      publicWebSearchReadiness(),
      []
    )
    const snapshot = await service.getSnapshot('tenant-1')
    for (const capability of [
      snapshot.task_retrieval,
      snapshot.document_retrieval,
      snapshot.note_retrieval,
      snapshot.workspace_read,
    ]) {
      expect(capability).toMatchObject({
        available: false,
        unavailable_reason:
          'No matching internal Tool Broker executor is registered in this runtime.',
      })
    }
  })

  it.each([
    ['sara.task.retrieval', 'task_retrieval'],
    ['sara.document.retrieval', 'document_retrieval'],
    ['sara.note.retrieval', 'note_retrieval'],
    ['workspace.read', 'workspace_read'],
  ] as const)('keeps a bound %s callable while disclosing unknown readiness', async (id, key) => {
    const registered = [
      ['sara.task.retrieval', '1.0.0'],
      ['sara.document.retrieval', '1.0.0'],
      ['sara.note.retrieval', '1.0.0'],
      ['workspace.read', '2.0.0'],
    ].map(([capability_id, capability_version]) => ({ capability_id, capability_version }))
    const service = new CapabilityGraphService(
      undefined as any,
      {
        listConnections: vi.fn(async () => []),
        listResources: vi.fn(async () => []),
        listActivationSummaries: vi.fn(async () => []),
      },
      [],
      undefined,
      emailIntelligenceCoverage() as any,
      sourceChainCoverage() as any,
      emailRetrievalCoverage() as any,
      caseResearchReadiness(),
      memoryFirewallReadiness(),
      rolloutState() as any,
      toolBrokerBriefReadiness(),
      publicWebSearchReadiness(),
      registered as any
    )

    const snapshot = await service.getSnapshot('tenant-1')

    expect((snapshot as any)[key]).toMatchObject({
      available: true,
      unavailable_reason: null,
      readiness: { status: 'unknown', reason: 'not_measured' },
      rollout: { execution_allowed: true },
    })
    expect((snapshot as any)[key].id).toBe(id)
  })

  it.each([
    ['sara.task.retrieval', 'task_retrieval', '1.0.0'],
    ['sara.document.retrieval', 'document_retrieval', '1.0.0'],
    ['sara.note.retrieval', 'note_retrieval', '1.0.0'],
    ['workspace.read', 'workspace_read', '2.0.0'],
  ] as const)(
    'keeps %s unavailable when its rollout denies execution',
    async (id, key, version) => {
      const service = new CapabilityGraphService(
        undefined as any,
        {
          listConnections: vi.fn(async () => []),
          listResources: vi.fn(async () => []),
          listActivationSummaries: vi.fn(async () => []),
        },
        [],
        undefined,
        emailIntelligenceCoverage() as any,
        sourceChainCoverage() as any,
        emailRetrievalCoverage() as any,
        caseResearchReadiness(),
        memoryFirewallReadiness(),
        rolloutState({
          [`${id}@${version}`]: {
            execution_allowed: false,
            stage: 'shadow',
            reason: 'Evaluation only.',
          },
        }) as any,
        toolBrokerBriefReadiness(),
        publicWebSearchReadiness(),
        [{ capability_id: id, capability_version: version }] as any
      )

      const snapshot = await service.getSnapshot('tenant-1')

      expect((snapshot as any)[key]).toMatchObject({
        available: false,
        unavailable_reason: 'The capability is restricted to evaluation-only shadow runs.',
        readiness: { status: 'unknown', reason: 'not_measured' },
        rollout: { execution_allowed: false, stage: 'shadow' },
      })
    }
  )

  it('loads the email-intelligence coverage once per build and hands it to the retrieval gateway', async () => {
    // Acceptance criterion 1, in the only form that stays true after the measurement
    // is forgotten. Before the fix this build loaded the prepared email-intelligence coverage
    // twice — `pg_stat_statements` counted 923 intelligence-coverage calls against 449 gateway
    // calls, an exact 2:1 — and the second one's `email_qualification` leg averaged 1,728 ms for
    // three counts the gateway discards. If the second argument at the call site is ever dropped,
    // the ratio silently returns to 2:1; the two assertions below are what make that go red.
    const intelligence = emailIntelligenceCoverage()
    const retrieval = emailRetrievalCoverage()
    const service = new CapabilityGraphService(
      undefined as any,
      {
        listConnections: vi.fn(async () => []),
        listResources: vi.fn(async () => []),
        listActivationSummaries: vi.fn(async () => []),
      },
      [],
      undefined,
      intelligence as any,
      sourceChainCoverage() as any,
      retrieval as any,
      caseResearchReadiness(),
      memoryFirewallReadiness(),
      rolloutState() as any,
      toolBrokerBriefReadiness(),
      publicWebSearchReadiness()
    )

    await service.getSnapshot('tenant-1')

    expect(intelligence.getCoverageSnapshot).toHaveBeenCalledTimes(1)
    expect(retrieval.getCoverageSnapshot).toHaveBeenCalledWith(
      'tenant-1',
      expect.objectContaining({ prepared_signal_count: 8, configured_mailbox_count: 2 })
    )
  })

  it('preserves partial email coverage instead of upgrading it to measured', async () => {
    const service = new CapabilityGraphService(
      undefined as any,
      {
        listConnections: vi.fn(async () => []),
        listResources: vi.fn(async () => []),
        listActivationSummaries: vi.fn(async () => []),
      },
      [],
      undefined,
      emailIntelligenceCoverage() as any,
      sourceChainCoverage() as any,
      {
        getCoverageSnapshot: vi.fn(async () => ({
          schema: 'sara.retrieval-gateway.email.coverage.v1' as const,
          available: true,
          measurement_status: 'partial' as const,
          message_count: 0,
          prepared_signal_count: null,
          configured_mailbox_count: null,
          metadata_candidate_retrieval_available: true as const,
          unavailable_reason: null,
        })),
      } as any,
      caseResearchReadiness(),
      memoryFirewallReadiness(),
      rolloutState() as any,
      toolBrokerBriefReadiness(),
      publicWebSearchReadiness()
    )

    const snapshot = await service.getSnapshot('tenant-1')

    expect(snapshot.opportunity_research.coverage).toMatchObject({
      measurement_status: 'partial',
      coverage_loaded: true,
      message_count: 0,
      prepared_signal_count: null,
    })
  })

  it('keeps failed coverage loads undetermined and nullable through dependent capabilities', async () => {
    const rawFailure = 'raw database table and credential detail'
    const rejectingCoverage = { getCoverageSnapshot: vi.fn(async () => Promise.reject(rawFailure)) }
    const service = new CapabilityGraphService(
      undefined as any,
      {
        listConnections: vi.fn(async () => []),
        listResources: vi.fn(async () => []),
        listActivationSummaries: vi.fn(async () => []),
      },
      [],
      undefined,
      rejectingCoverage as any,
      rejectingCoverage as any,
      rejectingCoverage as any,
      vi.fn(async () => {
        throw rawFailure
      }),
      vi.fn(async () => {
        throw rawFailure
      }),
      rolloutState() as any,
      toolBrokerBriefReadiness(),
      publicWebSearchReadiness()
    )

    const snapshot = await service.getSnapshot('tenant-1')

    expect(snapshot.email_intelligence.coverage).toMatchObject({
      measurement_status: 'undetermined',
      message_count: null,
      prepared_signal_count: null,
    })
    expect(snapshot.opportunity_research.coverage).toMatchObject({
      measurement_status: 'undetermined',
      coverage_loaded: false,
      message_count: null,
    })
    expect(snapshot.source_chain.coverage).toMatchObject({
      measurement_status: 'undetermined',
      prepared_chain_count: null,
    })
    expect(snapshot.evidence_dossier_create.coverage).toMatchObject({
      measurement_status: 'undetermined',
      visual_page_available_count: null,
    })
    for (const capability of [
      snapshot.opportunity_research,
      snapshot.evidence_dossier_create,
      snapshot.memory_firewall,
    ]) {
      expect(capability).toMatchObject({
        available: false,
        readiness: { probe_status: 'undetermined' },
      })
    }
    expect(JSON.stringify(snapshot)).not.toContain(rawFailure)
  })

  it('emits a provider-neutral governed-write capability only for active authorized bindings', async () => {
    const writable: UconnectorConnection = {
      ...connection(),
      write_access: {
        enabled: true,
        revision: 4,
        enabled_at: '2026-07-13T08:00:00.000Z',
        enabled_by: 'operator-1',
      },
    }
    const agenda: UconnectorResource = {
      ...resource('/agendaevents'),
      resource_key: 'agendaevents',
      display_name: 'Agenda events',
      operations_json: [
        { method: 'GET', path: '/agendaevents' },
        { method: 'POST', path: '/agendaevents' },
        { method: 'DELETE', path: '/agendaevents/{id}' },
      ],
    }
    const getResourceActivation = vi.fn(async () => ({
      activation: { status: 'active' },
      operation_bindings: [
        { operation_role: 'create' as const, method: 'POST', enabled: true },
        { operation_role: 'delete' as const, method: 'DELETE', enabled: true },
      ],
      field_maps: [],
      sync_profile: null,
    }))
    const connector = {
      listConnections: vi.fn(async () => [writable]),
      listResources: vi.fn(async () => [agenda]),
      listActivationSummaries: vi.fn(
        async (): Promise<UconnectorActivationSummary[]> => [
          {
            resource_key: 'agendaevents',
            status: 'active',
            enabled_operations: ['create', 'delete'],
          },
        ]
      ),
      getResourceActivation,
    }
    const service = new CapabilityGraphService(
      getDatabase(),
      connector,
      [],
      vi.fn(async () => ({
        cached_record_count: 0,
        latest_sync_status: null,
        latest_sync_completed_at: null,
      })),
      emailIntelligenceCoverage(),
      sourceChainCoverage(),
      emailRetrievalCoverage(),
      caseResearchReadiness(),
      memoryFirewallReadiness(),
      rolloutState({
        'uconnector.governed-write@1.0.0': {
          managed: true,
          stage: 'canary',
          execution_allowed: true,
          decision_id: 'decision-1',
        },
      }),
      toolBrokerBriefReadiness(),
      publicWebSearchReadiness()
    )

    const snapshot = await service.getSnapshot('tenant-1')

    expect(snapshot.capabilities).toEqual([
      expect.objectContaining({
        available: true,
        supported_operations: ['create', 'delete'],
        card: expect.objectContaining({
          id: 'uconnector.governed-write',
          version: '1.0.0',
          provider: 'uconnector',
          operations: ['create', 'update', 'comment', 'delete'],
          risk: 'governed_write',
        }),
        connection: expect.objectContaining({ id: 'moco-1' }),
        resource: expect.objectContaining({ resource_key: 'agendaevents' }),
        rollout: expect.objectContaining({ execution_allowed: true }),
      }),
    ])
    expect(connector.listActivationSummaries).toHaveBeenCalledOnce()
    expect(getResourceActivation).not.toHaveBeenCalled()
  })

  it('fails governed writes closed and reports a batch activation discovery failure', async () => {
    const writable: UconnectorConnection = {
      ...connection(),
      write_access: {
        enabled: true,
        revision: 4,
        enabled_at: '2026-07-13T08:00:00.000Z',
        enabled_by: 'operator-1',
      },
    }
    const connector = {
      listConnections: vi.fn(async () => [writable]),
      listResources: vi.fn(async () => [resource('/agendaevents')]),
      listActivationSummaries: vi.fn(async () => {
        throw new Error('activation query failed')
      }),
    }
    const service = new CapabilityGraphService(
      getDatabase(),
      connector,
      [],
      vi.fn(async () => ({
        cached_record_count: 0,
        latest_sync_status: null,
        latest_sync_completed_at: null,
      })),
      emailIntelligenceCoverage(),
      sourceChainCoverage(),
      emailRetrievalCoverage(),
      caseResearchReadiness(),
      memoryFirewallReadiness(),
      rolloutState(),
      toolBrokerBriefReadiness(),
      publicWebSearchReadiness()
    )

    const snapshot = await service.getSnapshot('tenant-1')

    expect(snapshot.capabilities).toEqual([])
    expect(snapshot.graph_errors).toContainEqual({
      code: 'ACTIVATION_DISCOVERY_FAILED',
      connection_id: 'moco-1',
      message: 'Connected resource activation state could not be loaded.',
    })
  })

  it('projects a dynamically discovered MOCO invoice capability with explicit coverage', async () => {
    const connector = {
      listConnections: vi.fn(async () => [connection()]),
      listResources: vi.fn(async () => [resource()]),
      listActivationSummaries: vi.fn(async () => []),
    }
    const coverageLoader = vi.fn(async () => ({
      cached_record_count: 0,
      latest_sync_status: null,
      latest_sync_completed_at: null,
    }))
    const service = new CapabilityGraphService(
      undefined as any,
      connector as any,
      undefined,
      coverageLoader,
      emailIntelligenceCoverage() as any,
      sourceChainCoverage() as any,
      emailRetrievalCoverage() as any,
      caseResearchReadiness(),
      memoryFirewallReadiness(),
      rolloutState() as any,
      toolBrokerBriefReadiness(),
      publicWebSearchReadiness()
    )

    const snapshot = await service.getSnapshot('tenant-1')

    expect(snapshot.capabilities).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          available: true,
          unavailable_reason: null,
          source_modes: ['live'],
          card: expect.objectContaining({
            id: 'moco.invoice.semantic',
            provider: 'moco',
            entities: ['invoice'],
            modes: expect.arrayContaining(['latest_n', 'aggregate']),
          }),
          connection: expect.objectContaining({ id: 'moco-1', base_host: 'tenant.mocoapp.com' }),
          resource: expect.objectContaining({ resource_key: 'invoices' }),
          coverage: expect.objectContaining({ cached_record_count: 0 }),
          rollout: expect.objectContaining({ managed: false, execution_allowed: true }),
        }),
      ])
    )
    expect(snapshot.connector_catalog).toEqual([
      expect.objectContaining({
        id: 'moco-1',
        status: 'connected',
        resources: [
          expect.objectContaining({
            id: 'resource-1',
            resource_key: 'invoices',
            operations: [expect.objectContaining({ method: 'GET', path: '/invoices' })],
          }),
        ],
      }),
    ])
    expect(snapshot.graph_errors).toEqual([])
    expect(snapshot.email_intelligence).toMatchObject({
      available: true,
      tool: 'email_classification_read',
      coverage: { measurement_status: 'measured', prepared_signal_count: 8 },
    })
    expect(snapshot.source_chain).toMatchObject({
      available: true,
      tool: 'source_chain_trace',
      coverage: {
        measurement_status: 'measured',
        prepared_chain_count: 7,
        deterministic_edge_count: 18,
      },
    })
    expect(snapshot.public_web).toMatchObject({
      id: 'sara.web.research',
      available: true,
      tool: 'connected_system_read',
      operations: ['read'],
      modes: ['search', 'page_read'],
      constraints: { raw_native_web_tools_exposed_to_chat: false },
      rollout: { managed: false, execution_allowed: true },
    })
    expect(snapshot.document_retrieval).toMatchObject({
      id: 'sara.document.retrieval',
      available: true,
      tool: 'connected_system_read',
      operations: ['read'],
      modes: ['search'],
      constraints: {
        asset_type: 'document',
        sort_fields: ['created_at'],
        sort_directions: ['desc'],
        no_ai_usage_excluded: true,
        raw_user_text_routing: false,
      },
      coverage: {
        read_model: 'asset-service.list.v1',
        content_read_included: false,
      },
      readiness: { status: 'unknown', reason: 'not_measured' },
      unavailable_reason: null,
      rollout: { managed: false, execution_allowed: true },
    })
    expect(snapshot.opportunity_research).toMatchObject({
      available: true,
      tool: 'opportunity_research',
      profiles: ['missed_unanswered_inbound_requests'],
      coverage: {
        measurement_status: 'measured',
        coverage_loaded: true,
        prepared_signal_count: 8,
      },
      rollout: { managed: false, execution_allowed: true },
    })
    expect(snapshot.evidence_dossier_create).toMatchObject({
      available: false,
      tool: 'evidence_dossier_create',
      profiles: ['forensic_evidence'],
      coverage: {
        measurement_status: 'measured',
        source_chain_ready: true,
        dossier_store_ready: false,
      },
    })
    expect(snapshot.source_summary_create).toMatchObject({
      available: true,
      tool: 'source_summary_create',
      source_kinds: ['email_retrieval', 'semantic_connector_read'],
      budget_profiles: ['fast', 'balanced', 'deep'],
      result_modes: ['preview', 'summary'],
      coverage: {
        broker_schema_ready: true,
        workplanner_schema_ready: true,
        worker_queue_enabled: true,
      },
    })
    expect(snapshot.memory_firewall).toMatchObject({
      available: true,
      tools: [
        'item_find_by_name',
        'relationship_propose',
        'knowledge_entry_propose',
        'pending_proposals_read',
      ],
      policies: { model_can_propose: true, model_can_promote: false },
    })
    expect(coverageLoader).toHaveBeenCalledWith('tenant-1', 'moco-1', 'invoices')

    const manifest = service.toModelManifest(snapshot)
    expect(manifest).not.toHaveProperty('tenant_id')
    expect(manifest.capabilities[0]).not.toHaveProperty('adapter')
    expect(manifest.opportunity_research).toMatchObject({ tool: 'opportunity_research' })
    expect(manifest.evidence_dossier_create).toMatchObject({ tool: 'evidence_dossier_create', available: false })
    expect(manifest.source_summary_create).toMatchObject({
      tool: 'source_summary_create',
      available: true,
    })
    expect(manifest.memory_firewall).toMatchObject({
      id: 'memory.firewall',
      available: true,
    })
    expect(manifest.document_retrieval).toMatchObject({
      id: 'sara.document.retrieval',
      available: true,
    })
    expect(manifest.connector_catalog).toEqual([
      expect.objectContaining({
        id: 'moco-1',
        resources: [
          expect.objectContaining({
            resource_key: 'invoices',
            read_operation_count: 1,
            semantic_capability_available: true,
          }),
        ],
      }),
    ])
  })

  it('keeps dynamically discovered unpromoted resources visible without treating them as callable tools', async () => {
    const pipedrive: UconnectorConnection = {
      ...connection(),
      id: 'pipedrive-1',
      display_name: 'Pipedrive',
      base_url: 'https://api.pipedrive.test/v1',
      health: undefined,
    }
    const notes: UconnectorResource = {
      ...resource(),
      id: 'resource-notes',
      connection_id: 'pipedrive-1',
      resource_key: 'notes',
      display_name: 'Notes',
      operations_json: [
        { method: 'GET', path: '/notes', operation_id: 'getNotes', summary: 'List notes' },
        { method: 'POST', path: '/notes', operation_id: 'createNote', summary: 'Create note' },
      ],
    }
    let active = 0
    let peak = 0
    const connector = {
      listConnections: vi.fn(async () => [connection(), pipedrive]),
      listResources: vi.fn(async (_tenantId: string, connectionId: string) =>
        connectionId === 'pipedrive-1' ? [notes] : [resource()]
      ),
      listActivationSummaries: vi.fn(async () => {
        peak = Math.max(peak, ++active)
        await new Promise<void>(resolve => setImmediate(resolve))
        active--
        return []
      }),
    }
    const service = new CapabilityGraphService(
      undefined as any,
      connector as any,
      undefined,
      vi.fn(async () => ({
        cached_record_count: 0,
        latest_sync_status: null,
        latest_sync_completed_at: null,
      })),
      emailIntelligenceCoverage() as any,
      sourceChainCoverage() as any,
      emailRetrievalCoverage() as any,
      caseResearchReadiness(),
      memoryFirewallReadiness(),
      rolloutState() as any,
      toolBrokerBriefReadiness(),
      publicWebSearchReadiness()
    )

    const snapshot = await service.getSnapshot('tenant-1')
    const manifest = service.toModelManifest(snapshot)
    const pipedriveCatalog = manifest.connector_catalog.find((entry) => entry.id === 'pipedrive-1')

    expect(snapshot.capabilities).toHaveLength(1)
    expect(snapshot.connector_catalog).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'pipedrive-1',
          resources: [
            expect.objectContaining({
              resource_key: 'notes',
              operations: expect.arrayContaining([
                expect.objectContaining({ method: 'GET', path: '/notes' }),
                expect.objectContaining({ method: 'POST', path: '/notes' }),
              ]),
            }),
          ],
        }),
      ])
    )
    expect(snapshot.connector_catalog.find((entry) => entry.id === 'pipedrive-1')).not.toHaveProperty(
      'health'
    )
    expect(snapshot.connector_catalog.find((entry) => entry.id === 'moco-1')?.health).toEqual({
      auth_state: 'verified', verified_at: '2026-07-09T10:00:00.000Z',
      checked_at: '2026-07-09T10:00:00.000Z', stale_at: null,
    })
    expect(pipedriveCatalog).toMatchObject({
      resources: [
        {
          resource_key: 'notes',
          read_operation_count: 1,
          operation_count: 2,
          semantic_capability_available: false,
        },
      ],
    })
    expect(JSON.stringify(pipedriveCatalog)).not.toContain('/notes')

    const mocoEntry = { status: 'loaded' as const, resources: [resource()] }
    const pipedriveEntry = { status: 'loaded' as const, resources: [notes] }
    const batch = new Map([['pipedrive-1', pipedriveEntry], ['moco-1', mocoEntry]])
    const shared = vi.fn(async () => batch)
    const batched = await service.getSnapshot('tenant-1', shared)
    expect(shared).toHaveBeenCalledOnce()
    expect(shared).toHaveBeenCalledWith(['moco-1', 'pipedrive-1'])
    expect(connector.listResources).toHaveBeenCalledTimes(2)
    expect(batched).toEqual({ ...snapshot, generated_at: batched.generated_at })
    expect(peak).toBe(2)

    const fresh = vi.fn(async () => batch)
    Object.assign(connector, { listResourceStructures: fresh })
    const afterMismatch = await service.getSnapshot('tenant-1', async () => undefined)
    expect(fresh).toHaveBeenCalledWith('tenant-1', ['moco-1', 'pipedrive-1'])
    expect(afterMismatch).toEqual({ ...batched, generated_at: afterMismatch.generated_at })

    const missing = await service.getSnapshot('tenant-1', async () => new Map([['moco-1', mocoEntry]]))
    expect(missing.connector_catalog.map(item => item.id)).toEqual(['moco-1', 'pipedrive-1'])
    expect(missing.graph_errors).toContainEqual(expect.objectContaining({
      code: 'RESOURCE_DISCOVERY_FAILED', connection_id: 'pipedrive-1',
    }))

  })

  it('does not promote a lookalike operation as the invoices list capability', async () => {
    const connector = {
      listConnections: vi.fn(async () => [connection()]),
      listResources: vi.fn(async () => [resource('/invoices/locked')]),
      listActivationSummaries: vi.fn(async () => []),
    }
    const service = new CapabilityGraphService(
      undefined as any,
      connector as any,
      undefined,
      vi.fn(),
      emailIntelligenceCoverage() as any,
      sourceChainCoverage() as any,
      emailRetrievalCoverage() as any,
      caseResearchReadiness(),
      memoryFirewallReadiness(),
      rolloutState() as any,
      toolBrokerBriefReadiness(),
      publicWebSearchReadiness()
    )

    const snapshot = await service.getSnapshot('tenant-1')

    expect(snapshot.capabilities[0]).toMatchObject({
      available: false,
      resource: null,
      unavailable_reason: 'The required provider resource or read operation was not discovered.',
    })
    expect(connector.listActivationSummaries).toHaveBeenCalledOnce()
  })

  it.each([
    ['authentication_failed', 'rejected'],
    ['verification_stale', 'verified'],
    ['verification_required', 'verified'],
  ] as const)(
    'does not admit a connection with %s revisioned health',
    async (overallStatus, authState) => {
      const unhealthy = {
        ...connection(),
        status: overallStatus === 'authentication_failed' ? ('error' as const) : ('draft' as const),
        overall_status: overallStatus,
        health: {
          ...connection().health!,
          auth_state: authState,
          verified_revision: overallStatus === 'verification_required' ? 0 : 1,
          stale_at: overallStatus === 'verification_stale' ? '2026-07-09T10:00:00.000Z' : null,
        },
      }
      const connector = {
        listConnections: vi.fn(async () => [unhealthy]),
        listResources: vi.fn(async () => [resource()]),
        listActivationSummaries: vi.fn(async () => []),
      }
      const service = new CapabilityGraphService(
        undefined as any,
        connector as any,
        undefined,
        vi.fn(),
        emailIntelligenceCoverage() as any,
        sourceChainCoverage() as any,
        emailRetrievalCoverage() as any,
        caseResearchReadiness(),
        memoryFirewallReadiness(),
        rolloutState() as any,
        toolBrokerBriefReadiness(),
        publicWebSearchReadiness()
      )

      const snapshot = await service.getSnapshot('tenant-1')

      expect(snapshot.capabilities[0]).toMatchObject({
        available: false,
        unavailable_reason: expect.stringContaining('Connection verification status is'),
      })
    }
  )

  it('reports graph loading failures instead of silently presenting an empty connector state', async () => {
    const connector = {
      listConnections: vi.fn(async () => {
        throw new Error('connection catalog unavailable')
      }),
    }
    const service = new CapabilityGraphService(
      undefined as any,
      connector as any,
      undefined,
      undefined,
      emailIntelligenceCoverage() as any,
      sourceChainCoverage() as any,
      emailRetrievalCoverage() as any,
      caseResearchReadiness(),
      memoryFirewallReadiness(),
      rolloutState() as any,
      toolBrokerBriefReadiness(),
      publicWebSearchReadiness()
    )

    const snapshot = await service.getSnapshot('tenant-1')

    expect(snapshot.capabilities).toEqual([])
    expect(snapshot.graph_errors).toEqual([
      expect.objectContaining({
        code: 'CONNECTOR_DISCOVERY_FAILED',
        message: 'Connected capability catalog could not be loaded.',
      }),
    ])
  })

  it('keeps disabled and shadow capabilities out of the user-visible execution surface', async () => {
    const connector = {
      listConnections: vi.fn(async () => [connection()]),
      listResources: vi.fn(async () => [resource()]),
      listActivationSummaries: vi.fn(async () => []),
    }
    const service = new CapabilityGraphService(
      undefined as any,
      connector as any,
      undefined,
      vi.fn(async () => ({
        cached_record_count: 0,
        latest_sync_status: null,
        latest_sync_completed_at: null,
      })),
      emailIntelligenceCoverage() as any,
      sourceChainCoverage() as any,
      emailRetrievalCoverage() as any,
      caseResearchReadiness(),
      memoryFirewallReadiness(),
      rolloutState({
        'moco.invoice.semantic@2.0.0': {
          managed: true,
          stage: 'disabled',
          execution_allowed: false,
          emergency_disabled: true,
          decision_id: 'decision-disable',
          reason: 'Incident response.',
        },
        'opportunity.research@1.0.0': {
          managed: true,
          stage: 'shadow',
          execution_allowed: false,
          decision_id: 'decision-shadow',
          reason: 'Evaluation only.',
        },
      }) as any,
      toolBrokerBriefReadiness(),
      publicWebSearchReadiness()
    )

    const snapshot = await service.getSnapshot('tenant-1')
    const manifest = service.toModelManifest(snapshot)

    expect(snapshot.capabilities[0]).toMatchObject({
      available: false,
      unavailable_reason: 'The capability is emergency-disabled by an applied rollout decision.',
      rollout: {
        stage: 'disabled',
        emergency_disabled: true,
        execution_allowed: false,
      },
    })
    expect(snapshot.opportunity_research).toMatchObject({
      available: false,
      unavailable_reason: 'The capability is restricted to evaluation-only shadow runs.',
      rollout: { stage: 'shadow', execution_allowed: false },
    })
    expect(manifest.capabilities[0].available).toBe(false)
    expect(manifest.opportunity_research.available).toBe(false)
  })

  it.each([
    ['empty', ['page_read'], false, 'unavailable'],
    ['providers', ['search', 'page_read'], true, 'available'],
    ['undetermined', ['search', 'page_read'], true, 'available_unverified'],
  ] as const)(
    'derives the %s tenant-scoped public-web readiness pole before disclosure',
    async (readiness, modes, advertisedSearch, decision) => {
      const snapshot = await publicWebGraphService({ readiness }).getSnapshot('tenant-1')

      expect(snapshot.public_web).toMatchObject({
        available: true,
        modes: [...modes],
        readiness: {
          probe_id: PUBLIC_WEB_SEARCH_READINESS_PROBE_ID,
          label: PUBLIC_WEB_SEARCH_READINESS_LABEL,
          probe_status: readiness === 'undetermined' ? 'undetermined' : 'determined',
          decision,
        },
        coverage: {
          search_provider_resolution: 'tenant_runtime',
          search_available: advertisedSearch,
          page_read_available: true,
        },
      })
    }
  )

  it.each([
    ['providers', ['search', 'page_read'], 'available'],
    ['empty', ['page_read'], 'unavailable'],
    ['undetermined', ['search', 'page_read'], 'available_unverified'],
  ] as const)(
    'keeps web rollout denial authoritative for the %s readiness pole',
    async (readiness, modes, decision) => {
      const snapshot = await publicWebGraphService({
        readiness,
        rolloutOverrides: {
          'sara.web.research@1.0.0': {
            managed: true,
            stage: 'shadow',
            execution_allowed: false,
            decision_id: 'web-shadow',
            reason: 'Evaluation only.',
          },
        },
      }).getSnapshot('tenant-1')

      expect(snapshot.public_web).toMatchObject({
        available: false,
        modes: [...modes],
        readiness: { decision },
        unavailable_reason: 'The capability is restricted to evaluation-only shadow runs.',
        rollout: { stage: 'shadow', execution_allowed: false },
      })
    }
  )
})
