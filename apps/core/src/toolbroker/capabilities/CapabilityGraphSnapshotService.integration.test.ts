import { applyReadSummary, readSummaryHash } from '../../ai-employees/canonical/runtime/readWorkingSummary'
import { exposedToolSchemas } from '../../ai-employees/canonical/tools/schemas'
import { buildModelGuidedChatToolIntentResolution } from '../harness/ChatToolIntentResolver'
import { SaraAssetTextReadInternalExecutor } from '../internal/InternalCapabilityExecutors'
import { randomUUID } from 'node:crypto'
import { env } from '../../config/env'
import {
  createChatConnectorResourceReader, loadChatUserContextConnectorCatalog,
} from '../../ai-employees/canonical/sources/chat/ChatUserContextPackage'
import { loadRuntimeConfigurationRevision } from '../../ai-runtime/RuntimeConfigurationRevision'
import pg from 'pg'
import { Kysely, PostgresDialect, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import { UniversalConnectorService } from '../../services/uconnector/UniversalConnectorService'
import { createTestDb } from '../../tests/heartbeat/test-fixtures'
import { ToolBrokerRunService } from '../ToolBrokerRunService'
import { MocoInvoiceAdapter } from '../adapters/MocoInvoiceAdapter'
import {
  MAX_TOOL_BROKER_MODEL_MANIFEST_BYTES,
  TOOL_BROKER_MODEL_MANIFEST_BUILDER_VERSION,
  hashToolBrokerCapabilityGraph,
  hashCapabilityGraphValue,
  modelManifestByteLength,
} from './CapabilityGraphContracts'
import {
  CapabilityGraphSnapshotService,
  buildCompleteToolBrokerModelManifest,
  awaitPendingCapabilityGraphPersists,
} from './CapabilityGraphSnapshotService'
import { buildBoundedToolBrokerModelManifest } from './CapabilityGraphSnapshotService'
import { CapabilityGraphService } from './CapabilityGraphService'
import type { ToolBrokerCapabilityAvailability } from '../types'
import {
  buildAtomicContextReadCapability,
  buildAssetTextReadCapability,
  buildDocumentRetrievalCapability,
  buildNoteRetrievalCapability,
  buildPublicWebResearchCapability,
  buildTaskRetrievalCapability,
  buildWorkspaceReadCapability,
} from './InternalCapabilityCards'

const tenantA = randomUUID()
const tenantB = randomUUID()
const tenantC = randomUUID()
const tenantD = randomUUID()
const tenantE = randomUUID()
const tenantF = randomUUID()
const tenantG = randomUUID()
const tenantH = randomUUID()
const tenantI = randomUUID()
const db = createTestDb()
const runs = new ToolBrokerRunService(db as any)
const adminPool = new pg.Pool({
  connectionString:
    process.env.SARA_TEST_ADMIN_DATABASE_URL ||
    process.env.SARA_MIGRATION_DATABASE_URL ||
    process.env.ADMIN_DATABASE_URL ||
    process.env.SARA_TEST_ADMIN_DATABASE_URL!,
  max: 1,
})

const rollout = {
  capability_id: 'moco.invoice.latest_n',
  capability_version: '1.0.0',
  managed: false,
  stage: null,
  execution_allowed: true,
  emergency_disabled: false,
  decision_id: null,
  reason: null,
}

function syntheticSnapshot(tenantId: string, recordCount: number) {
  const card = new MocoInvoiceAdapter().capability_card
  return {
    schema: 'sara.toolbroker.capability-snapshot.v1' as const,
    generated_at: '2026-07-10T12:00:00.000Z',
    tenant_id: tenantId,
    capabilities: [
      {
        card,
        available: true,
        unavailable_reason: null,
        connection: {
          id: 'connection-moco',
          display_name: 'Synthetic MOCO',
          base_host: 'example.moco.test',
          status: 'connected',
        },
        resource: {
          id: 'resource-invoices',
          resource_key: 'invoices',
          display_name: 'Invoices',
        },
        source_modes: ['live'] as const,
        binding_evidence: {
          credential_revision: 1, credential_verified_revision: 1,
          credential_verified_at: '2026-07-01T00:00:00.000Z', credential_stale_at: null,
          adapter_manifest_version: card.adapter.manifest_version,
          adapter_manifest_hash: 'a'.repeat(64),
          normalized_schema_version: card.normalized_schema_version,
          resource_schema_hash: 'b'.repeat(64),
        },
        coverage: {
          cached_record_count: recordCount,
          latest_sync_status: null,
          latest_sync_completed_at: null,
        },
        rollout,
      },
    ],
    connector_catalog: [
      {
        id: 'connection-moco',
        display_name: 'Synthetic MOCO',
        base_host: 'example.moco.test',
        status: 'connected',
        resources: [
          {
            id: 'resource-invoices',
            resource_key: 'invoices',
            display_name: 'Invoices',
            source_type: 'openapi',
            operations: [
              {
                method: 'GET',
                path: '/invoices',
                operation_id: 'listInvoices',
                summary: 'List invoices',
              },
            ],
          },
        ],
      },
    ],
    email_intelligence: {
      id: 'sara.email_intelligence.signals' as const,
      version: '1.0.0' as const,
      available: false,
      purpose: 'Synthetic prepared email signal coverage.',
      when_to_use: 'Use when source-backed email signals matter.',
      when_not_to_use: 'Do not use for raw email bodies.',
      tool: 'email_classification_read' as const,
      coverage: {
        measurement_status: 'undetermined' as const,
        message_count: null,
        rspamd_scanned_count: null,
        gate_completed_count: null,
        semantic_completed_count: null,
        prepared_signal_count: null,
        configured_mailbox_count: null,
        active_owned_reply_identity_count: null,
      },
      unavailable_reason: 'Synthetic test coverage only.',
      rollout: { ...rollout, capability_id: 'sara.email_intelligence.signals' },
    },
    public_web: {
      ...buildPublicWebResearchCapability({
        readiness: {
          probe_id: 'public_web_search_provider_readiness',
          label: 'Public Web Search',
          probe_status: 'undetermined',
          providers: null,
        },
      }),
      rollout: { ...rollout, capability_id: 'sara.web.research' },
    },
    task_retrieval: {
      ...buildTaskRetrievalCapability(),
      rollout: { ...rollout, capability_id: 'sara.task.retrieval' },
    },
    document_retrieval: {
      ...buildDocumentRetrievalCapability(),
      rollout: { ...rollout, capability_id: 'sara.document.retrieval' },
    },
    note_retrieval: {
      ...buildNoteRetrievalCapability(),
      rollout: { ...rollout, capability_id: 'sara.note.retrieval' },
    },
    workspace_read: {
      ...buildWorkspaceReadCapability(),
      rollout: { ...rollout, capability_id: 'workspace.read' },
    },
    opportunity_research: {
      readiness: { probe_status: 'undetermined' },
      id: 'opportunity.research' as const,
      version: '1.0.0' as const,
      available: false,
      purpose: 'Synthetic opportunity research.',
      when_to_use: 'Use for missed opportunity research.',
      when_not_to_use: 'Do not use as a complete reply proof.',
      tool: 'opportunity_research' as const,
      profiles: ['missed_unanswered_inbound_requests'] as const,
      coverage: {
        measurement_status: 'undetermined' as const,
        coverage_loaded: false,
        message_count: null,
        prepared_signal_count: null,
        configured_mailbox_count: null,
        metadata_candidate_retrieval_available: false,
      },
      unavailable_reason: 'Synthetic test coverage only.',
      rollout: { ...rollout, capability_id: 'opportunity.research' },
    },
    source_chain: {
      id: 'sara.source_chain.trace' as const,
      version: '1.0.0' as const,
      available: false,
      purpose: 'Synthetic source-chain tracing.',
      when_to_use: 'Use for evidence provenance.',
      when_not_to_use: 'Do not use as a document conclusion.',
      tool: 'source_chain_trace' as const,
      coverage: {
        measurement_status: 'undetermined' as const,
        prepared_chain_count: null,
        deterministic_edge_count: null,
        probabilistic_edge_count: null,
        visual_page_available_count: null,
        visual_page_pending_count: null,
      },
      unavailable_reason: 'Synthetic test coverage only.',
      rollout: { ...rollout, capability_id: 'sara.source_chain.trace' },
    },
    evidence_dossier_create: {
      readiness: { probe_status: 'undetermined' },
      id: 'case.research' as const,
      version: '1.0.0' as const,
      available: false,
      purpose: 'Synthetic evidence case research.',
      when_to_use: 'Use for source-backed evidence cases.',
      when_not_to_use: 'Do not use as a shortcut around missing evidence.',
      tool: 'evidence_dossier_create' as const,
      profiles: ['forensic_evidence'] as const,
      budget_profiles: ['balanced', 'deep', 'forensic'] as const,
      coverage: {
        measurement_status: 'undetermined' as const,
        workplanner_ready: false,
        source_chain_ready: false,
        dossier_store_ready: false,
        visual_page_available_count: null,
        visual_page_pending_count: null,
      },
      unavailable_reason: 'Synthetic test coverage only.',
      rollout: { ...rollout, capability_id: 'case.research' },
    },
    source_summary_create: {
      id: 'toolbroker.brief' as const,
      version: '1.0.0' as const,
      available: true,
      purpose: 'Synthetic multi-source brief.',
      when_to_use: 'Use for a synthetic subject across independent sources.',
      when_not_to_use: 'Do not use for one source or a write.',
      tool: 'source_summary_create' as const,
      source_kinds: ['email_retrieval', 'semantic_connector_read'] as const,
      budget_profiles: ['fast', 'balanced', 'deep'] as const,
      result_modes: ['preview', 'summary'] as const,
      constraints: {
        min_sources: 2 as const,
        max_sources: 8 as const,
        normalized_previews_only: true as const,
        raw_provider_payloads_allowed: false as const,
      },
      coverage: {
        broker_schema_ready: true,
        workplanner_schema_ready: true,
        worker_queue_enabled: true,
      },
      unavailable_reason: null,
      rollout: { ...rollout, capability_id: 'toolbroker.brief' },
    },
    memory_firewall: {
      readiness: { probe_status: 'undetermined' },
      id: 'memory.firewall' as const,
      version: '1.0.0' as const,
      available: false,
      purpose: 'Synthetic memory firewall capability.',
      when_to_use: 'Use for proposed memory changes.',
      when_not_to_use: 'Do not use to promote memory directly.',
      tools: [
        'item_find_by_name',
        'relationship_propose',
        'knowledge_entry_propose',
        'pending_proposals_read',
      ] as const,
      policies: {
        model_can_propose: true,
        model_can_promote: false,
        deterministic_auto_accept_only: true,
        sensitive_memory_requires_human_review: true,
      },
      unavailable_reason: 'Synthetic test coverage only.',
      rollout: { ...rollout, capability_id: 'memory.firewall' },
    },
    atomic_context_read: {
      ...buildAtomicContextReadCapability({
        available: false,
        unavailableReason: 'Synthetic test coverage only.',
      }),
      rollout: { ...rollout, capability_id: 'atomic-context.read' },
    },
    evidence_research: null,
    document_compare: null,
    asset_text_read: null,
    youtube_transcript: null,
    graph_errors: [],
  }
}

async function withTenant<T>(tenantId: string, work: () => Promise<T>): Promise<T> {
  return runWithDatabaseTenantContext(
    { tenantId, userId: null, tenantRole: 'admin', isPlatformAdmin: false },
    work
  )
}

async function withExpiredVerificationClock<T>(work: () => Promise<T>): Promise<T> {
  const currentTime = Date.now()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(currentTime + env.CAPABILITY_GRAPH_SNAPSHOT_VERIFICATION_TTL_MS + 1))
  try {
    return await work()
  } finally {
    vi.useRealTimers()
  }
}

it('publishes the authorized asset read example in the model schema with server-managed paging', () => {
  const card = buildAssetTextReadCapability()
  const manifest = buildCompleteToolBrokerModelManifest({
    asset_text_read: { ...card, rollout: { ...rollout, capability_id: card.id } },
  }, [])
  const scope = { tenantId: tenantA, userId: randomUUID(), threadId: randomUUID(), sessionId: randomUUID() }
  const resolution = buildModelGuidedChatToolIntentResolution({
    tenantId: scope.tenantId, userId: scope.userId, chatThreadId: scope.threadId, sourceMessageId: randomUUID(),
    userText: '', selectedToolHints: [], availableNativeToolNames: [card.tool], modelManifest: manifest,
  })
  const entry = (manifest.capabilities as Array<{ id: string; call_shape: string }>).find(item => item.id === card.id)!
  const example = entry.call_shape.replace('<exact attached asset UUID>', randomUUID())
    .replace('<exact attached version UUID>', randomUUID())
  const args = Object.fromEntries(example.match(/^connected_system_read\(([^)]+)\)/)![1]!.split(', ').map(pair => {
    const [key, value] = pair.split('=')
    return [key, key === 'max_chars' ? Number(value) : value]
  }))
  const schema = exposedToolSchemas.connected_system_read
  const parsed = schema.parse(args)
  expect(resolution.capability_refs).toContainEqual(expect.objectContaining({ id: parsed.capability_id, version: parsed.capability_version }))
  expect(parsed.coverage_goal).toBe('exhaustive')
  expect(example).toContain('page=next')
  expect(schema.safeParse({ ...args, page: 'next' }).success).toBe(true)
  expect(schema.safeParse({ ...args, asset_text_cursor: 'untrusted' }).success).toBe(false)
  const executor = new SaraAssetTextReadInternalExecutor(db)
  // The actual manifest example must round-trip through the summary with the same binding.
  const tool = card.tool
  const original = { capability: { id: card.id, version: card.version }, result: { records: [] } }
  const id = randomUUID()
  for (const request of [args, { ...args, page: 'next' }]) {
    const summary = applyReadSummary({ id, tool, request, original, wrapper: {} }, {
      id, scope, step_id: randomUUID(), run_id: randomUUID(), tool_call_id: id, tool, request,
      original_hash: readSummaryHash(original), sources: [{
        ref: `asset_version:${parsed.asset_version_id}`,
        snapshot: { id: parsed.asset_id, version_id: parsed.asset_version_id },
      }],
    }, [], undefined, resolution) as any
    const reads = summary.result.working_summary.reread.source_reads
    expect(reads).toEqual([{ tool, request }])
    for (const form of [request, reads[0].request]) {
      const intent = { ...schema.parse(form), operation: 'read' } as Parameters<typeof executor.validateIntent>[0]
      expect(executor.validateIntent(intent)).toMatchObject(request)
    }
  }
})

describe('CapabilityGraphSnapshotService DB persistence', () => {
  it('round-trips unknown and Public Web undetermined readiness through persistence', async () => {
    const raw = syntheticSnapshot(tenantD, 1) as any
    const readiness = { status: 'unknown', reason: 'not_measured' }
    for (const key of [
      'task_retrieval',
      'document_retrieval',
      'note_retrieval',
      'workspace_read',
    ]) {
      raw[key].available = true
      raw[key].unavailable_reason = null
      raw[key].readiness = readiness
      raw[key].rollout.execution_allowed = true
    }

    const builder = {
      getSnapshot: vi.fn(async () => raw),
      toModelManifest: vi.fn((snapshot: any) => snapshot),
    }
    const service = new CapabilityGraphSnapshotService(db as any, builder as any)
    const persistedGraph = await withTenant(tenantD, () => service.getCurrentSnapshot(tenantD))
    await awaitPendingCapabilityGraphPersists(db as any)
    const persisted = await withTenant(tenantD, () =>
      service.getSnapshotById(tenantD, persistedGraph.reference.id)
    )
    const reloaded = persisted!.snapshot as any
    const manifest = buildBoundedToolBrokerModelManifest(persisted!.snapshot as any, []) as any
    const byId = new Map(
      (manifest.capabilities as Array<Record<string, unknown>>).map((entry) => [entry.id, entry])
    )

    for (const id of [
      'sara.task.retrieval',
      'sara.document.retrieval',
      'sara.note.retrieval',
      'workspace.read',
    ]) {
      const snapshotKey =
        id === 'workspace.read' ? 'workspace_read' : id.replace('sara.', '').replaceAll('.', '_')
      expect(reloaded[snapshotKey]).toMatchObject({
        available: true,
        readiness,
      })
      expect(byId.get(id)).toMatchObject({
        id,
        available: true,
        readiness,
      })
    }

    const publicWebReadiness = {
      probe_id: 'public_web_search_provider_readiness',
      label: 'Public Web Search',
      probe_status: 'undetermined',
      providers: null,
      decision: 'available_unverified',
    }
    expect(reloaded.public_web.readiness).toEqual(publicWebReadiness)
    expect(
      (persisted!.manifest as any).capabilities.find(
        (capability: any) => capability.id === 'sara.web.research'
      )?.readiness
    ).toEqual(publicWebReadiness)
    expect(byId.get('sara.web.research')?.readiness).toEqual(publicWebReadiness)
    expect(
      persisted!.graph.nodes.find((node) => node.key === 'manifest:sara.web.research@1.0.0')
        ?.attributes.readiness
    ).toEqual(publicWebReadiness)
    expect(reloaded.email_intelligence.coverage).toMatchObject({
      measurement_status: 'undetermined',
      message_count: null,
    })
    expect(
      (persisted!.manifest as any).capabilities.find(
        (capability: any) => capability.id === 'sara.email_intelligence.signals'
      )?.coverage
    ).toMatchObject({ measurement_status: 'undetermined', message_count: null })
    expect(persisted!.input_versions.model_manifest_builder_version).toBe('1.12.0')
  })

  beforeAll(async () => {
    await adminPool.query(
      `INSERT INTO public.tenant (id, name) VALUES ($1, $2), ($3, $4), ($5, $6), ($7, $8), ($9, $10), ($11, $12), ($13, $14), ($15, $16), ($17, $18)`,
      [
        tenantA,
        `capability-graph-a-${tenantA.slice(0, 8)}`,
        tenantB,
        `capability-graph-b-${tenantB.slice(0, 8)}`,
        tenantC,
        `capability-graph-c-${tenantC.slice(0, 8)}`,
        tenantD,
        `capability-graph-d-${tenantD.slice(0, 8)}`,
        tenantE,
        `capability-graph-e-${tenantE.slice(0, 8)}`,
        tenantF,
        `capability-graph-f-${tenantF.slice(0, 8)}`,
        tenantG,
        `capability-graph-g-${tenantG.slice(0, 8)}`,
        tenantH,
        `capability-graph-h-${tenantH.slice(0, 8)}`,
        tenantI,
        `capability-graph-i-${tenantI.slice(0, 8)}`,
      ]
    )
  })

  afterAll(async () => {
    await adminPool.query(`DELETE FROM public.tenant WHERE id = ANY($1::uuid[])`, [
      [tenantA, tenantB, tenantC, tenantD, tenantE, tenantF, tenantG, tenantH, tenantI],
    ])
    await adminPool.end()
    await db.destroy()
  })

  it('persists concurrent turns and reloads with the real sara_app immutable-table privileges', async () => {
    // Separate pools represent separate worker processes: they cannot share the service's in-flight
    // registry. The integration runner supplies the isolated admin URL; startup role selection
    // reduces authority on every connection without granting UPDATE to immutable graph tables.
    const createAppDb = () =>
      new Kysely<any>({
        dialect: new PostgresDialect({
          pool: new pg.Pool({
            connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL!,
            options: `-c role=sara_app -c app.tenant_id=${tenantF} -c app.tenant_role=admin -c app.is_platform_admin=false`,
            max: 2,
          }),
        }),
      })
    const leftDb = createAppDb()
    const rightDb = createAppDb()
    const raw = syntheticSnapshot(tenantF, 1)
    let computed = 0
    let releaseComputations!: () => void
    const bothComputed = new Promise<void>((resolve) => {
      releaseComputations = resolve
    })
    const builder = {
      getSnapshot: vi.fn(async () => {
        // Force both independent workers past the empty-head read before either inserts. The
        // losing insert must take the synchronous repair path concurrently with deferred persist.
        if (++computed === 2) releaseComputations()
        await bothComputed
        return raw
      }),
      toModelManifest: vi.fn((snapshot: any) => snapshot),
    }
    try {
      const privileges = await sql<{
        role: string
        snapshot_update: boolean
        node_update: boolean
        edge_update: boolean
      }>`SELECT current_user AS role,
        has_table_privilege(current_user, 'public.tool_broker_capability_graph_snapshot', 'UPDATE') AS snapshot_update,
        has_table_privilege(current_user, 'public.tool_broker_capability_graph_node', 'UPDATE') AS node_update,
        has_table_privilege(current_user, 'public.tool_broker_capability_graph_edge', 'UPDATE') AS edge_update
      `.execute(leftDb)
      expect(privileges.rows[0]).toEqual({
        role: 'sara_app',
        snapshot_update: false,
        node_update: false,
        edge_update: false,
      })
      // Reproduce the historical failure with the actual role, even when no row matches. The
      // service below must succeed under exactly the same privileges that reject its old lock.
      await expect(
        sql`SELECT id FROM public.tool_broker_capability_graph_snapshot
        WHERE tenant_id = ${tenantF}::uuid FOR UPDATE`.execute(leftDb)
      ).rejects.toMatchObject({ code: '42501' })

      const left = new CapabilityGraphSnapshotService(leftDb, builder as any)
      const right = new CapabilityGraphSnapshotService(rightDb, builder as any)
      const [first, concurrent] = await Promise.all([
        left.getCurrentSnapshot(tenantF),
        right.getCurrentSnapshot(tenantF),
      ])
      await Promise.all([
        awaitPendingCapabilityGraphPersists(leftDb),
        awaitPendingCapabilityGraphPersists(rightDb),
      ])
      expect(concurrent.reference.id).toBe(first.reference.id)
      const reloaded = await right.getCurrentSnapshot(tenantF)
      expect(reloaded.reference.id).toBe(first.reference.id)
      expect(reloaded.materialization.state).toBe('complete')
      expect(reloaded.graph).toEqual(first.graph)
      const head = await right.getPersistedHeadSnapshot(tenantF)
      expect(head?.reference.id).toBe(first.reference.id)
      expect(head?.materialization.state).toBe('complete')
      const nodes = await leftDb
        .selectFrom('tool_broker_capability_graph_node')
        .select('id')
        .where('snapshot_id', '=', first.reference.id)
        .execute()
      const edges = await leftDb
        .selectFrom('tool_broker_capability_graph_edge')
        .select('id')
        .where('snapshot_id', '=', first.reference.id)
        .execute()
      expect(nodes).toHaveLength(first.graph.nodes.length)
      expect(edges).toHaveLength(first.graph.edges.length)
      // Seed a real other-tenant snapshot with the fixture admin, then query its ID without a
      // tenant predicate through sara_app: RLS, not an empty fixture or WHERE clause, must hide it.
      const otherService = new CapabilityGraphSnapshotService(
        db as any,
        {
          getSnapshot: async () => syntheticSnapshot(tenantG, 1),
          toModelManifest: (snapshot: any) => snapshot,
        } as any
      )
      const other = await otherService.getCurrentSnapshot(tenantG)
      await awaitPendingCapabilityGraphPersists(db)
      expect(await left.getSnapshotById(tenantG, other.reference.id)).toBeNull()
      expect(
        await leftDb
          .selectFrom('tool_broker_capability_graph_snapshot')
          .select('id')
          .where('id', '=', other.reference.id)
          .execute()
      ).toEqual([])
      expect(
        await leftDb
          .selectFrom('tool_broker_capability_graph_node')
          .select('id')
          .where('snapshot_id', '=', other.reference.id)
          .execute()
      ).toEqual([])
      expect(
        await leftDb
          .selectFrom('tool_broker_capability_graph_edge')
          .select('id')
          .where('snapshot_id', '=', other.reference.id)
          .execute()
      ).toEqual([])
    } finally {
      await Promise.all([
        awaitPendingCapabilityGraphPersists(leftDb),
        awaitPendingCapabilityGraphPersists(rightDb),
      ])
      await Promise.all([leftDb.destroy(), rightDb.destroy()])
    }
  })

  it('reuses unchanged graph state, persists an immutable changed state, and pins Broker provenance', async () => {
    let recordCount = 1
    const builder = {
      getSnapshot: vi.fn(async (tenantId: string) => syntheticSnapshot(tenantId, recordCount)),
      toModelManifest: vi.fn((snapshot: ReturnType<typeof syntheticSnapshot>) => ({
        schema: snapshot.schema,
        capabilities: Array.from({ length: 120 }, (_, index) => ({
          ...snapshot.capabilities[0],
          id: `synthetic.capability.${index}`,
          purpose:
            'A synthetic capability detail that must be bounded in the model manifest.'.repeat(12),
        })),
        email_intelligence: snapshot.email_intelligence,
        public_web: snapshot.public_web,
        opportunity_research: snapshot.opportunity_research,
        source_chain: snapshot.source_chain,
        evidence_dossier_create: snapshot.evidence_dossier_create,
        source_summary_create: snapshot.source_summary_create,
        memory_firewall: snapshot.memory_firewall,
        atomic_context_read: snapshot.atomic_context_read,
        task_retrieval: snapshot.task_retrieval,
        document_retrieval: snapshot.document_retrieval,
        note_retrieval: snapshot.note_retrieval,
        connector_catalog: [
          {
            id: 'connection-moco',
            display_name: 'Synthetic MOCO',
            base_host: 'example.moco.test',
            status: 'connected',
            resources: Array.from({ length: 80 }, (_, index) => ({
              id: `resource-${index}`,
              resource_key: `resource_${index}`,
              display_name: `Resource ${index}`,
              source_type: 'openapi',
              read_operation_count: 1,
              operation_count: 2,
              semantic_capability_available: index === 0,
              path: `/raw-path-${index}`,
            })),
          },
        ],
        errors: [],
      })),
    }
    const service = new CapabilityGraphSnapshotService(db as any, builder as any)

    const first = await withTenant(tenantA, () => service.getCurrentSnapshot(tenantA))
    const second = await withTenant(tenantA, () => service.getCurrentSnapshot(tenantA))

    expect(second.reference.id).toBe(first.reference.id)
    // Separate the verified next turn below from the first turn's deliberately deferred graph
    // materialization. A larger internal-card graph must not turn this TTL assertion into a race
    // against the in-flight snapshot promise.
    await awaitPendingCapabilityGraphPersists(db as any)
    expect(modelManifestByteLength(first.manifest)).toBeLessThanOrEqual(
      MAX_TOOL_BROKER_MODEL_MANIFEST_BYTES
    )
    expect(first.manifest).toMatchObject({ manifest_truncated: true })
    expect(first.manifest).toMatchObject({ connected_system_count: 1 })
    expect(first.manifest.capabilities).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'sara.task.retrieval',
          available: true,
          operations: ['read'],
          modes: ['search'],
        }),
        expect.objectContaining({
          id: 'sara.note.retrieval',
          available: true,
          operations: ['read'],
          modes: ['search', 'read'],
        }),
      ])
    )
    expect(JSON.stringify(first.manifest)).toContain('capability_id=sara.task.retrieval')
    expect(JSON.stringify(first.manifest)).toContain(
      'date_range={from?:ISO,to?:ISO} filters task.created_at in UTC with inclusive bounds'
    )
    expect(JSON.stringify(first.manifest)).toContain('capability_id=sara.note.retrieval')
    expect(JSON.stringify(first.manifest)).not.toContain('/raw-path-')
    expect(JSON.stringify(first.manifest)).not.toMatch(/secret|access_token|provider_payload/i)

    const run = await withTenant(tenantA, () =>
      runs.create({
        tenantId: tenantA,
        idempotencyKey: 'capability-graph-provenance',
        surface: 'api',
        capabilityId: 'moco.invoice.latest_n',
        capabilityVersion: '1.0.0',
        normalizedSchemaVersion: 'invoice.preview.v1',
        capabilityGraphSnapshotId: first.reference.id,
        executionSnapshot: { capability_graph: first.reference },
        intent: { operation: 'read', entity: 'invoice', mode: 'latest_n' },
      })
    )
    expect(run).toMatchObject({ capability_graph_snapshot_id: first.reference.id })
    await expect(
      withTenant(tenantA, () => runs.getReplayReadiness(tenantA, run.id))
    ).resolves.toMatchObject({
      exact_replay: 'unavailable',
      code: 'RUN_NOT_TERMINAL',
      capability_graph_snapshot: {
        id: first.reference.id,
        graph_hash: first.reference.graph_hash,
        manifest_hash: first.reference.manifest_hash,
      },
    })

    recordCount = 2
    const { changed, historical, hiddenFromTenantB, persisted } =
      await withExpiredVerificationClock(async () => {
        const changed = await withTenant(tenantA, () => service.getCurrentSnapshot(tenantA))
        const historical = await withTenant(tenantA, () =>
          service.getSnapshotById(tenantA, first.reference.id)
        )
        const hiddenFromTenantB = await withTenant(tenantB, () =>
          service.getSnapshotById(tenantB, first.reference.id)
        )
        const persisted = await adminPool.query<{
          snapshots: number
          nodes: number
          edges: number
        }>(
          `
            SELECT
              (SELECT count(*)::int FROM public.tool_broker_capability_graph_snapshot WHERE tenant_id = $1::uuid) AS snapshots,
              (SELECT count(*)::int FROM public.tool_broker_capability_graph_node WHERE tenant_id = $1::uuid) AS nodes,
              (SELECT count(*)::int FROM public.tool_broker_capability_graph_edge WHERE tenant_id = $1::uuid) AS edges
          `,
          [tenantA]
        )
        return { changed, historical, hiddenFromTenantB, persisted }
      })

    expect(changed.reference.id).not.toBe(first.reference.id)
    expect(historical?.reference.id).toBe(first.reference.id)
    expect(historical?.snapshot.capabilities[0]?.coverage.cached_record_count).toBe(1)
    expect(historical?.snapshot.task_retrieval).toMatchObject({
      id: 'sara.task.retrieval',
      available: true,
      tool: 'connected_system_read',
    })
    expect(historical?.snapshot.note_retrieval).toMatchObject({
      id: 'sara.note.retrieval',
      available: true,
      tool: 'connected_system_read',
    })
    expect(hiddenFromTenantB).toBeNull()

    expect(persisted.rows[0]).toMatchObject({ snapshots: 2 })
    expect(persisted.rows[0].nodes).toBeGreaterThan(0)
    expect(persisted.rows[0].edges).toBeGreaterThan(0)
  })

  it('writes node and edge rows once per graph when only a data section changes', async () => {
    const tenantId = randomUUID()
    await adminPool.query(`INSERT INTO public.tenant (id, name) VALUES ($1, $2)`, [
      tenantId,
      `capability-graph-dedup-${tenantId.slice(0, 8)}`,
    ])
    let recordCount = 1
    let preparedSignalCount: number | null = null
    const builder = {
      getSnapshot: vi.fn(async (id: string) => {
        const snapshot = syntheticSnapshot(id, recordCount) as any
        snapshot.email_intelligence.coverage.prepared_signal_count = preparedSignalCount
        return snapshot
      }),
      toModelManifest: vi.fn((snapshot: any) => ({
        schema: snapshot.schema,
        capabilities: snapshot.capabilities,
        errors: [],
      })),
    }
    const service = new CapabilityGraphSnapshotService(db as any, builder as any)
    const rowCounts = async (snapshotId?: string) => {
      const result = await adminPool.query<{ nodes: number; edges: number }>(
        `
          SELECT
            (SELECT count(*)::int FROM public.tool_broker_capability_graph_node
              WHERE tenant_id = $1::uuid ${snapshotId ? 'AND snapshot_id = $2::uuid' : ''}) AS nodes,
            (SELECT count(*)::int FROM public.tool_broker_capability_graph_edge
              WHERE tenant_id = $1::uuid ${snapshotId ? 'AND snapshot_id = $2::uuid' : ''}) AS edges
        `,
        snapshotId ? [tenantId, snapshotId] : [tenantId]
      )
      return result.rows[0]
    }
    try {
      const first = await withTenant(tenantId, () => service.getCurrentSnapshot(tenantId))
      await awaitPendingCapabilityGraphPersists(db as any)
      expect(first.materialization).toEqual({ state: 'complete' })

      // A data section changes, the graph does not: new snapshot row, same graph_hash.
      preparedSignalCount = 7
      const second = await withExpiredVerificationClock(() =>
        withTenant(tenantId, () => service.getCurrentSnapshot(tenantId))
      )
      await awaitPendingCapabilityGraphPersists(db as any)
      expect(second.reference.id).not.toBe(first.reference.id)
      expect(second.reference.graph_hash).toBe(first.reference.graph_hash)
      expect(builder.getSnapshot).toHaveBeenCalledTimes(2)

      const once = await rowCounts()
      expect(once).toEqual({ nodes: first.graph.nodes.length, edges: first.graph.edges.length })
      expect(await rowCounts(second.reference.id)).toEqual({ nodes: 0, edges: 0 })

      // Both snapshots pass the completeness check and serve the same graph.
      const firstRead = await withTenant(tenantId, () =>
        service.getSnapshotById(tenantId, first.reference.id)
      )
      const secondRead = await withTenant(tenantId, () =>
        service.getSnapshotById(tenantId, second.reference.id)
      )
      expect(firstRead?.materialization).toEqual({ state: 'complete' })
      expect(secondRead?.materialization).toEqual({ state: 'complete' })
      expect(hashToolBrokerCapabilityGraph(secondRead!.graph)).toBe(second.reference.graph_hash)
      expect(secondRead!.graph).toEqual(firstRead!.graph)

      const head = await withTenant(tenantId, () => service.getPersistedHeadSnapshot(tenantId))
      expect(head?.reference.id).toBe(second.reference.id)
      expect(head?.materialization).toEqual({ state: 'complete' })

      // A changed graph is a new graph_hash and writes its own rows.
      recordCount = 2
      const changed = await withExpiredVerificationClock(() =>
        withTenant(tenantId, () => service.getCurrentSnapshot(tenantId))
      )
      await awaitPendingCapabilityGraphPersists(db as any)
      expect(changed.reference.graph_hash).not.toBe(second.reference.graph_hash)
      expect(await rowCounts(changed.reference.id)).toEqual({
        nodes: changed.graph.nodes.length,
        edges: changed.graph.edges.length,
      })
    } finally {
      await awaitPendingCapabilityGraphPersists(db as any)
      await adminPool.query(`DELETE FROM public.tenant WHERE id = $1`, [tenantId])
    }
  })

  it('rebuilds a persisted 1.7.0 false-shape head under the current manifest contract', async () => {
    const builder = {
      getSnapshot: vi.fn(async (tenantId: string) => syntheticSnapshot(tenantId, 1)),
      toModelManifest: vi.fn((snapshot: ReturnType<typeof syntheticSnapshot>) => ({
        schema: snapshot.schema,
        capabilities: snapshot.capabilities,
        connector_catalog: snapshot.connector_catalog,
        email_intelligence: snapshot.email_intelligence,
        public_web: snapshot.public_web,
        opportunity_research: snapshot.opportunity_research,
        source_chain: snapshot.source_chain,
        evidence_dossier_create: snapshot.evidence_dossier_create,
        source_summary_create: snapshot.source_summary_create,
        memory_firewall: snapshot.memory_firewall,
        atomic_context_read: snapshot.atomic_context_read,
        task_retrieval: snapshot.task_retrieval,
        document_retrieval: snapshot.document_retrieval,
        note_retrieval: snapshot.note_retrieval,
        errors: [],
      })),
    }
    const service = new CapabilityGraphSnapshotService(db as any, builder as any)
    const current = await withTenant(tenantC, () => service.getCurrentSnapshot(tenantC))
    // The rows this test rewrites by hand are written by a deferred transaction now, so the head
    // has to exist before it is edited.
    await awaitPendingCapabilityGraphPersists(db as any)
    const legacyFingerprint = '15'.repeat(32)
    const legacyManifest = {
      schema: 'sara.toolbroker.capability-snapshot.v1',
      capability_surface_reduced: false,
      capabilities: [
        {
          id: 'sara.web.research',
          version: '1.0.0',
          available: true,
          modes: ['page_read'],
          coverage: { search_available: false, page_read_available: true },
        },
      ],
      stored_contract: '1.7.0',
    }

    await adminPool.query(
      `
        UPDATE public.tool_broker_capability_graph_snapshot
        SET source_fingerprint = $1,
            input_versions_json = jsonb_set(
              input_versions_json,
              '{model_manifest_builder_version}',
              to_jsonb('1.7.0'::text)
            ),
            model_manifest_json = $2::jsonb
        WHERE tenant_id = $3::uuid AND id = $4::uuid
      `,
      [legacyFingerprint, JSON.stringify(legacyManifest), tenantC, current.reference.id]
    )
    await adminPool.query(
      `
        UPDATE public.tool_broker_capability_graph_head
        SET source_fingerprint = $1
        WHERE tenant_id = $2::uuid AND snapshot_id = $3::uuid
      `,
      [legacyFingerprint, tenantC, current.reference.id]
    )

    const rebuilt = await withTenant(tenantC, () => service.getCurrentSnapshot(tenantC))
    const storedLegacy = await withTenant(tenantC, () =>
      service.getSnapshotById(tenantC, current.reference.id)
    )

    expect(builder.getSnapshot).toHaveBeenCalledTimes(2)
    expect(rebuilt.reference.id).not.toBe(current.reference.id)
    expect(rebuilt.input_versions.model_manifest_builder_version).toBe(
      TOOL_BROKER_MODEL_MANIFEST_BUILDER_VERSION
    )
    expect(TOOL_BROKER_MODEL_MANIFEST_BUILDER_VERSION).toBe('1.12.0')
    expect(rebuilt.manifest).not.toHaveProperty('stored_contract')
    expect(storedLegacy?.input_versions.model_manifest_builder_version).toBe('1.7.0')
    const storedLegacyPublicWeb = (storedLegacy!.manifest as any).capabilities.find(
      (capability: any) => capability.id === 'sara.web.research'
    )
    const rebuiltPublicWeb = (rebuilt.manifest as any).capabilities.find(
      (capability: any) => capability.id === 'sara.web.research'
    )
    expect(storedLegacyPublicWeb).toMatchObject({
      modes: ['page_read'],
      coverage: { search_available: false, page_read_available: true },
    })
    expect(storedLegacyPublicWeb).not.toHaveProperty('readiness')
    expect(rebuiltPublicWeb).toMatchObject({
      modes: ['search', 'page_read'],
      readiness: {
        probe_id: 'public_web_search_provider_readiness',
        label: 'Public Web Search',
        probe_status: 'undetermined',
        providers: null,
        decision: 'available_unverified',
      },
    })
  })

  it('invalidates the graph for dynamic catalog, activation, policy, identity, and adapter contract changes', async () => {
    let variant = 0
    const builder = {
      getSnapshot: vi.fn(async (tenantId: string) => {
        const snapshot = syntheticSnapshot(tenantId, 1) as any
        if (variant === 1) {
          snapshot.connector_catalog[0].status = 'error'
          snapshot.capabilities[0].connection.status = 'error'
        }
        if (variant === 2) snapshot.capabilities[0].source_modes = ['synced', 'live', 'hybrid']
        if (variant === 3) {
          snapshot.capabilities[0].rollout = {
            ...snapshot.capabilities[0].rollout,
            managed: true,
            stage: 'shadow',
            execution_allowed: false,
            decision_id: 'synthetic-policy-change',
            reason: 'Synthetic policy change.',
          }
        }
        if (variant === 4) {
          snapshot.email_intelligence.coverage.measurement_status = 'partial'
          snapshot.email_intelligence.coverage.active_owned_reply_identity_count = 1
        }
        if (variant === 5) {
          snapshot.capabilities[0].card.adapter = {
            ...snapshot.capabilities[0].card.adapter,
            version: '2.0.0',
            manifest_version: 'synthetic.adapter.v2',
          }
        }
        return snapshot
      }),
      toModelManifest: vi.fn((snapshot: ReturnType<typeof syntheticSnapshot>) => ({
        schema: snapshot.schema,
        capabilities: snapshot.capabilities,
        connector_catalog: snapshot.connector_catalog.map((connection) => ({
          ...connection,
          resources: connection.resources.map((resource) => ({
            id: resource.id,
            resource_key: resource.resource_key,
            display_name: resource.display_name,
            source_type: resource.source_type,
            read_operation_count: resource.operations.filter(
              (operation) => operation.method === 'GET'
            ).length,
            operation_count: resource.operations.length,
            semantic_capability_available: true,
          })),
        })),
        errors: [],
      })),
    }
    const service = new CapabilityGraphSnapshotService(db as any, builder as any)
    const references = await withExpiredVerificationClock(async () => {
      const references: string[] = []
      for (variant = 0; variant <= 5; variant += 1) {
        const result = await withTenant(tenantB, () => service.getCurrentSnapshot(tenantB))
        references.push(result.reference.id)
        // Each variant is a different graph and the assertion is that each one gets its own
        // snapshot. A snapshot write no longer finishes inside `getCurrentSnapshot`, and a call
        // arriving while one is still in flight is deliberately served that in-flight snapshot
        // instead of recomputing, so the six variants have to be six separated turns.
        await awaitPendingCapabilityGraphPersists(db as any)
        vi.advanceTimersByTime(env.CAPABILITY_GRAPH_SNAPSHOT_VERIFICATION_TTL_MS + 1)
      }
      return references
    })

    expect(new Set(references).size).toBe(6)
  })

  it('invalidates a database-backed connector binding when credential and resource schema revisions change', async () => {
    const connectionId = randomUUID()
    const resourceId = randomUUID()
    const credentialId = randomUUID()
    const verifiedAt = new Date(Date.now() - 1_000).toISOString()
    const schemaBefore = {
      type: 'object',
      properties: { id: { type: 'string' }, number: { type: 'string' } },
    }
    const schemaAfter = {
      type: 'object',
      properties: {
        id: { type: 'string' },
        number: { type: 'string' },
        status: { type: 'string' },
      },
    }
    const operations = [
      { method: 'GET', path: '/invoices', operation_id: 'listInvoices', summary: 'List invoices' },
    ]

    // This fake encrypted record and verified-revision tuple live only in the disposable test
    // database. They are fixture state, not a provider-verification claim or a usable credential.
    await adminPool.query(
      `INSERT INTO public.tenant_api_keys (
        id, tenant_id, provider, provider_type, provider_name,
        key_encrypted, key_iv, key_salt, key_tag, key_last_four
      ) VALUES ($1, $2, 'moco', 'api_key', $3, 'test-ciphertext', 'test-iv', 'test-salt', 'test-tag', '0000')`,
      [credentialId, tenantH, `ar15-moco-${connectionId.slice(0, 8)}`]
    )
    await adminPool.query(
      `INSERT INTO public.uconnector_connection (
        id, tenant_id, display_name, base_url, auth_mode, auth_header_name,
        credential_api_key_id, status, credential_revision, auth_state,
        auth_verified_revision, auth_verified_at
      ) VALUES ($1, $2, 'AR15 fixture connector', 'https://ar15-fixture.mocoapp.com',
        'api_key_header', 'X-API-Key', $3, 'connected', 1, 'verified', 1, $4::timestamptz)`,
      [connectionId, tenantH, credentialId, verifiedAt]
    )
    await adminPool.query(
      `INSERT INTO public.uconnector_resource (
        id, tenant_id, connection_id, resource_key, display_name, source_type,
        operations_json, schema_json
      ) VALUES ($1, $2, $3, 'invoices', 'AR15 fixture invoices', 'openapi', $4::jsonb, $5::jsonb)`,
      [resourceId, tenantH, connectionId, JSON.stringify(operations), JSON.stringify(schemaBefore)]
    )

    const appDb = new Kysely<any>({
      dialect: new PostgresDialect({
        pool: new pg.Pool({
          connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL!,
          options: `-c role=sara_app -c app.tenant_id=${tenantH} -c app.tenant_role=admin -c app.is_platform_admin=false`,
          max: 2,
        }),
      }),
    })
    try {
      const role = await sql<{ role: string }>`SELECT current_user AS role`.execute(appDb)
      expect(role.rows[0]?.role).toBe('sara_app')

      const service = new CapabilityGraphSnapshotService(
        appDb,
        new CapabilityGraphService(appDb, new UniversalConnectorService(appDb))
      )
      type ResolvedSnapshot = Awaited<ReturnType<typeof service.getCurrentSnapshot>>
      type ConnectorCapability = ToolBrokerCapabilityAvailability & {
        binding_evidence: {
          credential_revision: number
          credential_verified_revision: number
          resource_schema_hash: string
        } | null
      }
      const capability = (resolved: ResolvedSnapshot): ConnectorCapability => {
        const found = resolved.snapshot.capabilities.find(
          (entry) => entry.connection.id === connectionId && entry.resource?.id === resourceId
        )
        if (!found) throw new Error('Expected the database-backed MOCO invoice capability.')
        return found as ConnectorCapability
      }
      const manifestCapability = (
        resolved: ResolvedSnapshot,
        capabilityId: string
      ): Record<string, unknown> => {
        const entries = resolved.manifest.capabilities
        if (!Array.isArray(entries)) throw new Error('Expected model-manifest capabilities.')
        const found = entries.find(
          (entry): entry is Record<string, unknown> =>
            Boolean(entry) && typeof entry === 'object' && entry.id === capabilityId
        )
        if (!found) throw new Error('Expected the advertised MOCO invoice capability.')
        return found
      }

      const evidence = await withExpiredVerificationClock(async () => {
        const initial = await service.getCurrentSnapshot(tenantH)
        await awaitPendingCapabilityGraphPersists(appDb)
        expect(initial.snapshot.youtube_transcript).toMatchObject({
          id: 'sara.youtube.transcript',
          version: '1.0.0',
          tool: 'connected_system_read',
        })
        expect((initial.manifest as any).internal_capabilities).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              id: 'sara.youtube.transcript',
              version: '1.0.0',
              normalized_schema_version: 'sara.youtube.final.v1',
            }),
          ])
        )
        const initialCapability = capability(initial)
        const capabilityId = initialCapability.card.id
        expect(capabilityId).toBe('moco.invoice.semantic')
        const initialManifestCapability = manifestCapability(initial, capabilityId)
        expect(initialCapability).toMatchObject({ available: true })
        expect(initialCapability.binding_evidence).toMatchObject({
          credential_revision: 1,
          credential_verified_revision: 1,
        })
        expect(initialManifestCapability).toMatchObject({
          available: true,
          binding: { credential_revision: 1 },
          invocation: expect.any(Object),
        })
        expect(await service.getSnapshotById(tenantB, initial.reference.id)).toBeNull()

        vi.advanceTimersByTime(env.CAPABILITY_GRAPH_SNAPSHOT_VERIFICATION_TTL_MS + 1)
        await adminPool.query(
          `UPDATE public.uconnector_connection SET credential_revision = 2 WHERE id = $1::uuid AND tenant_id = $2::uuid`,
          [connectionId, tenantH]
        )
        const rotated = await service.getCurrentSnapshot(tenantH)
        await awaitPendingCapabilityGraphPersists(appDb)
        const rotatedCapability = capability(rotated)
        const rotatedManifestCapability = manifestCapability(rotated, capabilityId)
        expect(rotated.reference.id).not.toBe(initial.reference.id)
        expect(rotated.reference.source_fingerprint).not.toBe(initial.reference.source_fingerprint)
        expect(rotatedCapability).toMatchObject({
          available: false,
          unavailable_reason: expect.stringContaining('verification'),
          binding_evidence: null,
        })
        expect(rotatedManifestCapability).toMatchObject({ available: false })
        expect(rotatedManifestCapability).not.toHaveProperty('invocation')
        expect(rotatedManifestCapability).not.toHaveProperty('binding')

        vi.advanceTimersByTime(env.CAPABILITY_GRAPH_SNAPSHOT_VERIFICATION_TTL_MS + 1)
        await adminPool.query(
          `UPDATE public.uconnector_connection
          SET auth_verified_revision = 2, auth_verified_at = $2::timestamptz
          WHERE id = $1::uuid AND tenant_id = $3::uuid`,
          [connectionId, verifiedAt, tenantH]
        )
        const reverified = await service.getCurrentSnapshot(tenantH)
        await awaitPendingCapabilityGraphPersists(appDb)
        const reverifiedCapability = capability(reverified)
        expect(reverified.reference.id).not.toBe(rotated.reference.id)
        expect(reverifiedCapability).toMatchObject({
          available: true,
          binding_evidence: {
            credential_revision: 2,
            credential_verified_revision: 2,
          },
        })
        const reverifiedBindingEvidence = reverifiedCapability.binding_evidence
        if (!reverifiedBindingEvidence) {
          throw new Error(
            'Expected current credential and resource binding evidence after re-verification.'
          )
        }

        vi.advanceTimersByTime(env.CAPABILITY_GRAPH_SNAPSHOT_VERIFICATION_TTL_MS + 1)
        await adminPool.query(
          `UPDATE public.uconnector_resource SET schema_json = $2::jsonb
          WHERE id = $1::uuid AND tenant_id = $3::uuid`,
          [resourceId, JSON.stringify(schemaAfter), tenantH]
        )
        const schemaChanged = await service.getCurrentSnapshot(tenantH)
        await awaitPendingCapabilityGraphPersists(appDb)
        const schemaChangedCapability = capability(schemaChanged)
        const schemaChangedManifestCapability = manifestCapability(schemaChanged, capabilityId)
        expect(schemaChanged.reference.id).not.toBe(reverified.reference.id)
        expect(schemaChanged.reference.source_fingerprint).not.toBe(
          reverified.reference.source_fingerprint
        )
        expect(schemaChangedCapability).toMatchObject({
          available: true,
          binding_evidence: {
            credential_revision: 2,
            credential_verified_revision: 2,
          },
        })
        const schemaChangedBindingEvidence = schemaChangedCapability.binding_evidence
        if (!schemaChangedBindingEvidence) {
          throw new Error('Expected current binding evidence after the resource schema change.')
        }
        expect(schemaChangedBindingEvidence.resource_schema_hash).not.toBe(
          reverifiedBindingEvidence.resource_schema_hash
        )
        expect(schemaChangedManifestCapability).toMatchObject({
          available: true,
          binding: { credential_revision: 2 },
          invocation: expect.any(Object),
        })

        return {
          initial: initial.reference.id,
          rotated: rotated.reference.id,
          reverified: reverified.reference.id,
          schemaChanged: schemaChanged.reference.id,
        }
      })

      expect(new Set(Object.values(evidence)).size).toBe(4)
    } finally {
      await awaitPendingCapabilityGraphPersists(appDb)
      await appDb.destroy()
    }
  })

  it('shares the cold Chat catalog resource SELECT and reloads a changed pinned graph under sara_app', async () => {
    const actorId = randomUUID()
    const account = randomUUID()
    const pinned = randomUUID()
    const legacy = randomUUID()
    const foreign = randomUUID()
    const credential = randomUUID()
    const discovery = randomUUID()
    const current = randomUUID()
    const other = randomUUID()
    const actor = { tenantId: tenantI, userId: actorId, tenantRole: 'admin', isPlatformAdmin: false }
    await adminPool.query(`
      INSERT INTO integration_account (id, tenant_id, account_label, scope_type, connector_key,
        connector_definition_revision_id, enabled_products)
      SELECT $1::uuid, $2::uuid, 'Pinned test connector', 'tenant', connector_key, id,
        '{"mail":false,"calendar":false,"contacts":false}'
      FROM connector_definition_revision
      WHERE owner_scope = 'platform' AND connector_key = 'pipedrive' AND version = '1.2.2'
    `, [account, tenantI])
    await adminPool.query(`
      INSERT INTO tenant_api_keys (id, tenant_id, provider, provider_type, provider_name,
        key_encrypted, key_iv, key_salt, key_tag, key_last_four)
      VALUES ($1, $2, 'pipedrive', 'api_key', 's19 fixture',
        'test-ciphertext', 'test-iv', 'test-salt', 'test-tag', '0000')
    `, [credential, tenantI])
    await adminPool.query(`
      INSERT INTO uconnector_connection (id, tenant_id, display_name, base_url, auth_mode,
        auth_header_name, credential_api_key_id, status, credential_revision, auth_state,
        auth_verified_revision, auth_verified_at, canonical_account_id, writes_enabled,
        write_authorization_revision, writes_enabled_at, writes_enabled_by)
      VALUES ($1, $2, 'Pinned test connector', 'https://crm.test', 'api_key_header', 'x-api-token',
        $3, 'connected', 1, 'verified', 1, now() - interval '1 minute', $4, true, 1, now(), $5)
    `, [pinned, tenantI, credential, account, actorId])
    await adminPool.query(`
      INSERT INTO uconnector_connection (id, tenant_id, display_name, base_url, auth_mode, auth_header_name)
      VALUES ($1, $2, 'Legacy test connector', 'https://legacy.test', 'api_key_header', 'x-api-token'),
        ($3, $4, 'Foreign test connector', 'https://foreign.test', 'api_key_header', 'x-api-token')
    `, [legacy, tenantI, foreign, tenantG])
    await adminPool.query(`
      INSERT INTO uconnector_discovery_run (id, tenant_id, connection_id, source_type, status)
      VALUES ($1, $2, $3, 'manual', 'completed')
    `, [discovery, tenantI, pinned])
    await adminPool.query(`
      INSERT INTO uconnector_resource (id, tenant_id, connection_id, discovery_run_id, resource_key,
        display_name, source_type, operations_json, schema_json, raw_json)
      VALUES ($1, $2, $3, $4, 'deals', 'Pinned deals', 'manual', '[]', '{"type":"object"}', '{"fixture":true}'),
        ($5, $2, $6, null, 'deals', 'Legacy deals', 'manual', '[]', '{}', '{}'),
        (gen_random_uuid(), $2, $3, null, 'superseded', 'Superseded', 'manual', '[]', '{}', '{}'),
        (gen_random_uuid(), $7, $8, null, 'deals', 'Foreign deals', 'manual', '[]', '{}', '{}')
    `, [current, tenantI, pinned, discovery, other, legacy, tenantG, foreign])

    let resourceSelects = 0
    const appDb = new Kysely<any>({
      dialect: new PostgresDialect({ pool: new pg.Pool({
        connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL!,
        options: `-c role=sara_app -c app.tenant_id=${tenantI} -c app.tenant_role=admin -c app.user_id=${actorId}`,
        max: 2,
      }) }),
      log(event) {
        if (event.level === 'query' && event.query.sql.includes('from "uconnector_resource"')) resourceSelects++
      },
    })
    try {
      await runWithDatabaseTenantContext(actor, async () => {
        const connector = new UniversalConnectorService(appDb)
        const oldBuilder = new CapabilityGraphService(appDb, {
          listConnections: connector.listConnections.bind(connector),
          listResources: connector.listResources.bind(connector),
          listActivationSummaries: connector.listActivationSummaries.bind(connector),
        })
        const baseline = await oldBuilder.getSnapshot(tenantI)
        const [fullDeals] = await connector.listResources(tenantI, pinned)
        expect(fullDeals).toMatchObject({ id: current, raw_json: { fixture: true }, discovery_current: true })
        expect(fullDeals?.operations_json).toContainEqual(expect.objectContaining({ operation_id: 'deal.list' }))
        expect(await connector.listResources(tenantI, pinned, { include_superseded: true }))
          .toContainEqual(expect.objectContaining({ resource_key: 'superseded', discovery_current: false }))
        const scoped = await connector.listResourceStructures(tenantI, [pinned, legacy, foreign])
        expect(scoped.has(foreign)).toBe(false)
        expect(scoped.get(pinned)).toEqual({ status: 'loaded', resources: [fullDeals] })
        expect(scoped.get(legacy)).toMatchObject({ status: 'loaded', resources: [{ id: other }] })

        resourceSelects = 0
        const service = new CapabilityGraphSnapshotService(appDb)
        const shared = createChatConnectorResourceReader(appDb, actor)!
        const catalog = await loadChatUserContextConnectorCatalog(appDb, actor, shared)
        const cold = await service.getCurrentSnapshot(tenantI, {}, shared)
        await awaitPendingCapabilityGraphPersists(appDb)
        expect(resourceSelects).toBe(1)
        expect(catalog).toMatchObject({ status: 'loaded', connections: expect.arrayContaining([
          expect.objectContaining({ id: pinned, current_resource_keys: ['deals'], resource_count: 1 }),
          expect.objectContaining({ id: legacy, current_resource_keys: ['deals'], resource_count: 1 }),
        ]) })
        expect(cold.snapshot.connector_catalog).toEqual(baseline.connector_catalog)
        expect(cold.snapshot.graph_errors).toEqual(baseline.graph_errors)
        expect(cold.snapshot.capabilities).toEqual(JSON.parse(JSON.stringify(baseline.capabilities)))
        const write = cold.snapshot.capabilities.find(capability => capability.card.id === 'crm.deal.update')
        expect(write).toMatchObject({
          connection: { id: account }, resource: { id: current },
          binding_evidence: { resource_schema_hash: hashCapabilityGraphValue(fullDeals) },
        })

        const warm = createChatConnectorResourceReader(appDb, actor)!
        expect(await loadChatUserContextConnectorCatalog(appDb, actor, warm)).toEqual(catalog)
        expect((await service.getCurrentSnapshot(tenantI, {}, warm)).graph).toEqual(cold.graph)
        expect(resourceSelects).toBe(1)

        await adminPool.query("UPDATE uconnector_resource SET display_name = 'Changed deals' WHERE id = $1", [current])
        const changed = await service.getCurrentSnapshot(tenantI, {}, shared)
        expect(resourceSelects).toBe(2)
        expect(changed.snapshot.connector_catalog.find(connection => connection.id === pinned)?.resources[0]?.display_name)
          .toBe('Changed deals')
      })
    } finally {
      await awaitPendingCapabilityGraphPersists(appDb)
      await appDb.destroy()
    }
  })

  it('answers a turn from the graph it just computed and stores the same one behind it', async () => {
    const builder = {
      getSnapshot: vi.fn(async (tenantId: string) => syntheticSnapshot(tenantId, 7)),
      toModelManifest: vi.fn((snapshot: ReturnType<typeof syntheticSnapshot>) => ({
        schema: snapshot.schema,
        capabilities: snapshot.capabilities,
        errors: [],
      })),
    }

    // The graph and head write is held open on a gate, so "the turn answered before the write
    // landed" is asserted rather than raced. Everything else is the real database.
    let released: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      released = resolve
    })
    let transactionCount = 0
    const gatedDb: any = {
      transaction: () => ({
        execute: async (callback: (trx: any) => Promise<any>) => {
          transactionCount += 1
          // 1 is the snapshot row, which stays on the turn. 2 is the graph and the head.
          if (transactionCount === 2) await gate
          return (db as any).transaction().execute(callback)
        },
      }),
      selectFrom: (...args: unknown[]) => (db as any).selectFrom(...args),
      insertInto: (...args: unknown[]) => (db as any).insertInto(...args),
      updateTable: (...args: unknown[]) => (db as any).updateTable(...args),
    }
    const service = new CapabilityGraphSnapshotService(gatedDb, builder as any)

    const served = await withTenant(tenantE, () => service.getCurrentSnapshot(tenantE))

    // The turn has a usable graph, and the row its `reference.id` names is committed -- three
    // `ON DELETE RESTRICT` foreign keys point at that row from rows this turn still has to write.
    expect(served.graph.nodes.length).toBeGreaterThan(0)
    const committedRow = await adminPool.query(
      `SELECT id FROM public.tool_broker_capability_graph_snapshot WHERE tenant_id = $1 AND id = $2`,
      [tenantE, served.reference.id]
    )
    expect(committedRow.rowCount).toBe(1)
    expect(hashToolBrokerCapabilityGraph(served.graph)).toBe(served.reference.graph_hash)

    // Read on a different connection: nothing of the graph is visible, and the head has not moved.
    const beforeNodes = await adminPool.query(
      `SELECT count(*)::int AS count FROM public.tool_broker_capability_graph_node WHERE tenant_id = $1`,
      [tenantE]
    )
    const beforeHead = await adminPool.query(
      `SELECT snapshot_id FROM public.tool_broker_capability_graph_head WHERE tenant_id = $1`,
      [tenantE]
    )
    expect(beforeNodes.rows[0].count).toBe(0)
    expect(beforeHead.rowCount).toBe(0)

    released()
    await awaitPendingCapabilityGraphPersists(gatedDb)

    const afterNodes = await adminPool.query(
      `SELECT count(*)::int AS count FROM public.tool_broker_capability_graph_node WHERE tenant_id = $1 AND snapshot_id = $2`,
      [tenantE, served.reference.id]
    )
    const afterEdges = await adminPool.query(
      `SELECT count(*)::int AS count FROM public.tool_broker_capability_graph_edge WHERE tenant_id = $1 AND snapshot_id = $2`,
      [tenantE, served.reference.id]
    )
    const afterHead = await adminPool.query(
      `SELECT snapshot_id FROM public.tool_broker_capability_graph_head WHERE tenant_id = $1`,
      [tenantE]
    )
    expect(afterNodes.rows[0].count).toBe(served.graph.nodes.length)
    expect(afterEdges.rows[0].count).toBe(served.graph.edges.length)
    expect(afterHead.rows[0].snapshot_id).toBe(served.reference.id)

    // The claim that matters: what the next turn reads back is what this turn was served.
    const hydrated = await withTenant(tenantE, () =>
      service.getSnapshotById(tenantE, served.reference.id)
    )
    expect(hydrated).not.toBeNull()
    expect(hydrated!.reference).toEqual(served.reference)
    expect(hydrated!.snapshot).toEqual(served.snapshot)
    expect(hydrated!.manifest).toEqual(served.manifest)
    expect(hydrated!.input_versions).toEqual(served.input_versions)
    expect(hashToolBrokerCapabilityGraph(hydrated!.graph)).toBe(
      hashToolBrokerCapabilityGraph(served.graph)
    )
  })

  it('invalidates another reader on committed setting changes/deletes without relying on timestamps', async () => {
    const builder = { getSnapshot: vi.fn(async () => syntheticSnapshot(tenantH, 1)),
      toModelManifest: (snapshot: any) => ({ schema: snapshot.schema, capabilities: snapshot.capabilities,
        connector_catalog: snapshot.connector_catalog, errors: [] }) }
    const createReader = () => new Kysely<any>({ dialect: new PostgresDialect({ pool: new pg.Pool({
      connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL!,
      options: `-c role=sara_app -c app.tenant_id=${tenantH} -c app.tenant_role=admin -c app.is_platform_admin=false`,
      max: 1,
    }) }) })
    const firstDb = createReader(), secondDb = createReader()
    const first = new CapabilityGraphSnapshotService(firstDb as any, builder as any)
    const second = new CapabilityGraphSnapshotService(secondDb as any, builder as any)
    const settingId = randomUUID(), unrelatedId = randomUUID()
    try {
      await withTenant(tenantH, () => first.getCurrentSnapshot(tenantH))
      await awaitPendingCapabilityGraphPersists(firstDb)
      await withTenant(tenantH, () => second.getCurrentSnapshot(tenantH))
      expect(builder.getSnapshot).toHaveBeenCalledTimes(1)
      // An unrelated tenant's private setting must not invalidate this graph.
      await adminPool.query(`INSERT INTO tenant_settings(id,tenant_id,key,value)
        VALUES ($1,$2,'test_graph_revision','{}')`, [unrelatedId, tenantG])
      await withTenant(tenantH, () => second.getCurrentSnapshot(tenantH))
      expect(builder.getSnapshot).toHaveBeenCalledTimes(1)
      await adminPool.query(`INSERT INTO tenant_settings(id,tenant_id,key,value,updated_at)
        VALUES ($1,$2,'test_graph_revision','{"phase":1}','2000-01-01Z')`, [settingId, tenantH])
      const changed = await withTenant(tenantH, () => second.getCurrentSnapshot(tenantH))
      await awaitPendingCapabilityGraphPersists(secondDb)
      expect(builder.getSnapshot).toHaveBeenCalledTimes(2)
      await adminPool.query(`UPDATE tenant_settings SET value='{"phase":2}' WHERE id=$1`, [settingId])
      const updated = await withTenant(tenantH, () => first.getCurrentSnapshot(tenantH))
      await awaitPendingCapabilityGraphPersists(firstDb)
      expect(builder.getSnapshot).toHaveBeenCalledTimes(3)
      expect(updated.reference.id).not.toBe(changed.reference.id)
      await adminPool.query(`DELETE FROM tenant_settings WHERE id=$1`, [settingId])
      await withTenant(tenantH, () => second.getCurrentSnapshot(tenantH))
      await awaitPendingCapabilityGraphPersists(secondDb)
      expect(builder.getSnapshot).toHaveBeenCalledTimes(4)
    } finally {
      await awaitPendingCapabilityGraphPersists(firstDb)
      await awaitPendingCapabilityGraphPersists(secondDb)
      await adminPool.query(`DELETE FROM tenant_settings WHERE id=ANY($1::uuid[])`, [[settingId, unrelatedId]])
      await firstDb.destroy(); await secondDb.destroy()
    }
  })

  it('ignores credential usage touches but detects rotation, disable and delete in the common stamp', async () => {
    const id = randomUUID()
    const stamp = () => withTenant(tenantH, () => loadRuntimeConfigurationRevision(db as any, tenantH))
    try {
      await adminPool.query(`INSERT INTO tenant_api_keys
        (id,tenant_id,provider,provider_type,provider_name,key_encrypted,key_iv,key_salt,key_tag)
        VALUES ($1,$2,'openai','openai','test-revision','test-ciphertext','test-iv','test-salt','test-tag')`, [id,tenantH])
      const initial = await stamp()
      await adminPool.query(`UPDATE tenant_api_keys SET last_used_at=now(),updated_at=now() WHERE id=$1`, [id])
      expect(await stamp()).toBe(initial)
      await adminPool.query(`UPDATE tenant_api_keys SET key_encrypted='test-rotated-ciphertext' WHERE id=$1`, [id])
      const rotated = await stamp()
      expect(rotated).not.toBe(initial)
      await adminPool.query(`UPDATE tenant_api_keys SET is_active=false WHERE id=$1`, [id])
      const disabled = await stamp()
      expect(disabled).not.toBe(rotated)
      await adminPool.query(`DELETE FROM tenant_api_keys WHERE id=$1`, [id])
      expect(await stamp()).not.toBe(disabled)
    } finally { await adminPool.query(`DELETE FROM tenant_api_keys WHERE id=$1`, [id]) }
  })


  it('tracks the legacy agent fallback and effective model catalog dependencies in the common stamp', async () => {
    const agentId = randomUUID(), priceId = randomUUID()
    const evidenceRef = `test-config-stamp-${agentId}`
    const stamp = () => withTenant(tenantH, () => loadRuntimeConfigurationRevision(db as any, tenantH))
    try {
      await adminPool.query(`INSERT INTO agent(id,tenant_id,name,role,agent_key,display_name)
        VALUES ($1,$2,'test-stamp-agent','communicator',$3,'test-stamp-agent')`, [agentId,tenantH,agentId])
      const initial = await stamp()
      await adminPool.query(`INSERT INTO agent_model_config(agent_id,provider,model)
        VALUES ($1,'openai','stamp-test')`, [agentId])
      const legacy = await stamp()
      expect(legacy).not.toBe(initial)
      await adminPool.query(`INSERT INTO model_capability_observation
        (tenant_id,provider,model,capability,value_json,source,observed_at,evidence_ref)
        VALUES ($1,'openai','stamp-test','tools','true','probe',now(),$2)`, [tenantH,evidenceRef])
      const observed = await stamp()
      expect(observed).not.toBe(legacy)
      const rollback = new Error('ROLLBACK_TEST_PRICE')
      await expect(withTenant(tenantH, () => db.transaction().execute(async trx => {
        const beforePrice = await loadRuntimeConfigurationRevision(trx as any, tenantH)
        await sql`INSERT INTO ai_pricing_version(id,scope,tenant_id,resolved_provider,
          exact_model,protocol,sku,unit,currency,rate_micros,unit_quantity,effective_from,effective_until,
          source_kind,source_revision,created_by) VALUES (${priceId}::uuid,'tenant',${tenantH}::uuid,
          'openai','stamp-test','openai_chat_completions','input_tokens','token','USD',1,1,
          now()-interval '1 day',now()+interval '1 day','manual','test-v1','test-stamp')`.execute(trx)
        expect(await loadRuntimeConfigurationRevision(trx as any, tenantH)).not.toBe(beforePrice)
        throw rollback
      }))).rejects.toBe(rollback)
    } finally {
      await adminPool.query(`DELETE FROM model_capability_observation WHERE evidence_ref=$1`, [evidenceRef])
      await adminPool.query(`DELETE FROM agent_model_config WHERE agent_id=$1`, [agentId])
      await adminPool.query(`DELETE FROM agent WHERE id=$1`, [agentId])
    }
  })

})
