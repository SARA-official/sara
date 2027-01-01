import { randomUUID } from 'node:crypto'
import { env } from '../../config/env'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { MocoInvoiceAdapter } from '../adapters/MocoInvoiceAdapter'
import {
  EMPTY_TOOL_BROKER_CAPABILITY_GRAPH_HASH,
  TOOL_BROKER_MODEL_MANIFEST_BUILDER_VERSION,
  hashToolBrokerCapabilityGraph,
} from './CapabilityGraphContracts'
import {
  CapabilityGraphSnapshotService,
  awaitPendingCapabilityGraphPersists,
} from './CapabilityGraphSnapshotService'
import {
  buildAtomicContextReadCapability,
  buildDocumentRetrievalCapability,
  buildNoteRetrievalCapability,
  buildPublicWebResearchCapability,
  buildTaskRetrievalCapability,
  buildWorkspaceReadCapability,
} from './InternalCapabilityCards'

/**
 * Deferred capability-graph persistence.
 *
 * The subject is the wait, so the fake database below is built to make waiting observable: the node
 * insert blocks on a latch the test releases by hand, and every statement is recorded in order.
 * `jsonb()` values are decoded through Kysely's own compiler so the store holds real JSON and
 * `hydrate()` reads back exactly what a Postgres round trip would hand it.
 */

const jsonbCompiler = new Kysely<any>({
  dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (database: any) => new PostgresIntrospector(database),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  },
})

function decodeStoredValue(value: unknown): unknown {
  if (value && typeof value === 'object' && typeof (value as any).compile === 'function') {
    const compiled = (value as any).compile(jsonbCompiler)
    const parameter = compiled.parameters?.[0]
    return typeof parameter === 'string' ? JSON.parse(parameter) : parameter
  }
  return value
}

function decodeRow(row: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(row).map(([key, value]) => [key, decodeStoredValue(value)])
  )
}

interface FakeStore {
  revision?: string
  snapshots: Array<Record<string, any>>
  nodes: Array<Record<string, any>>
  edges: Array<Record<string, any>>
  head: Record<string, any> | null
  statements: string[]
}

function emptyStore(): FakeStore {
  return { snapshots: [], nodes: [], edges: [], head: null, statements: [] }
}

interface FakeHooks {
  beforeNodeInsert?: () => Promise<void>
  beforeEdgeInsert?: () => Promise<void>
  beforeHeadUpsert?: () => Promise<void>
  denySnapshotUpdate?: boolean
}

function shortColumn(column: string): string {
  const separator = column.lastIndexOf('.')
  return separator === -1 ? column : column.slice(separator + 1)
}

function tableOf(reference: string): string {
  return reference.split(' as ')[0]
}

interface TransactionContext {
  undo: Array<() => void>
  release: Array<() => void>
}

/**
 * A database that keeps the two properties this change depends on and nothing else: a transaction lock
 * serialises the transactions that take it, and a transaction that throws undoes exactly the rows
 * it appended. Both are what the deferred write leans on, so a fake without them would let the
 * concurrency and crash tests pass for the wrong reason.
 */
function createFakeDb(store: FakeStore, hooks: FakeHooks = {}) {
  const locks = new Map<string, Promise<void>>()

  const acquire = async (key: string, context: TransactionContext): Promise<void> => {
    while (locks.has(key)) await locks.get(key)
    const waiter = createDeferred()
    locks.set(key, waiter.promise)
    context.release.push(() => {
      locks.delete(key)
      waiter.resolve()
    })
  }

  const rowsFor = (
    reference: string,
    filters: Array<[string, string, unknown]>
  ): Array<Record<string, any>> => {
    const table = tableOf(reference)
    const matches = (row: Record<string, any>) =>
      filters.every(([column, , value]) => (typeof column === 'string'
        ? row[shortColumn(column)] : row.input_versions_json?.cache_revision) === value)
    if (table === 'tool_broker_capability_graph_head') {
      if (!store.head) return []
      const snapshot = store.snapshots.find((row) => row.id === store.head!.snapshot_id)
      if (!snapshot) return []
      const joined = { ...snapshot, head_verified_at: store.head.updated_at }
      return matches(joined) ? [joined] : []
    }
    if (table === 'tool_broker_capability_graph_snapshot') return store.snapshots.filter(matches)
    if (table === 'tool_broker_capability_graph_node') return store.nodes.filter(matches)
    if (table === 'tool_broker_capability_graph_edge') return store.edges.filter(matches)
    throw new Error(`fake database has no table ${table}`)
  }

  const selectBuilder = (reference: string, context: TransactionContext | null) => {
    const filters: Array<[string, string, unknown]> = []
    let limit: number | null = null
    let locking = false
    const resolve = async () => {
      if (locking) {
        if (
          hooks.denySnapshotUpdate &&
          tableOf(reference) === 'tool_broker_capability_graph_snapshot'
        ) {
          throw Object.assign(
            new Error('permission denied for table tool_broker_capability_graph_snapshot'),
            { code: '42501' }
          )
        }
        if (!context) throw new Error('FOR UPDATE outside a transaction')
        for (const [, , value] of filters) {
          if (typeof value === 'string') await acquire(`${tableOf(reference)}:${value}`, context)
        }
      }
      store.statements.push(`select:${tableOf(reference)}${locking ? ':forUpdate' : ''}`)
      const rows = rowsFor(reference, filters)
      return limit === null ? rows : rows.slice(0, limit)
    }
    const builder: any = {
      selectAll: () => builder,
      select: () => builder,
      innerJoin: () => builder,
      orderBy: () => builder,
      forUpdate: () => {
        locking = true
        return builder
      },
      forNoKeyUpdate: () => {
        locking = true
        return builder
      },
      limit: (value: number) => {
        limit = value
        return builder
      },
      where: (column: string, operator: string, value: unknown) => {
        filters.push([column, operator, value])
        return builder
      },
      execute: async () => resolve(),
      executeTakeFirst: async () => (await resolve())[0],
      executeTakeFirstOrThrow: async () => {
        const row = (await resolve())[0]
        if (!row) throw new Error(`no row in ${reference}`)
        return row
      },
    }
    return builder
  }

  const insertBuilder = (table: string, context: TransactionContext | null) => {
    let values: any = null
    const conflict: { columns: string[]; action: 'nothing' | 'update'; set?: Record<string, any> } =
      { columns: [], action: 'nothing' }
    const conflictApi: any = {
      columns: (columns: string[]) => {
        conflict.columns = columns
        return conflictApi
      },
      column: (column: string) => {
        conflict.columns = [column]
        return conflictApi
      },
      doNothing: () => {
        conflict.action = 'nothing'
        return conflictApi
      },
      doUpdateSet: (set: Record<string, any>) => {
        conflict.action = 'update'
        conflict.set = set
        return conflictApi
      },
    }
    const append = (target: Array<Record<string, any>>, rows: Array<Record<string, any>>) => {
      target.push(...rows)
      context?.undo.push(() => {
        for (const row of rows) {
          const index = target.indexOf(row)
          if (index >= 0) target.splice(index, 1)
        }
      })
    }
    const run = async (): Promise<Array<Record<string, any>>> => {
      store.statements.push(`insert:${table}`)
      if (table === 'tool_broker_capability_graph_snapshot') {
        const existing = store.snapshots.find(
          (row) =>
            row.tenant_id === values.tenant_id &&
            row.source_fingerprint === values.source_fingerprint
        )
        if (existing) return []
        const row = { id: randomUUID(), ...decodeRow(values) }
        append(store.snapshots, [row])
        return [row]
      }
      if (table === 'tool_broker_capability_graph_node') {
        if (hooks.beforeNodeInsert) await hooks.beforeNodeInsert()
        const rows = (values as any[]).map((value) => ({ id: randomUUID(), ...decodeRow(value) }))
        append(store.nodes, rows)
        return rows
      }
      if (table === 'tool_broker_capability_graph_edge') {
        if (hooks.beforeEdgeInsert) await hooks.beforeEdgeInsert()
        const rows = (values as any[]).map((value) => ({ id: randomUUID(), ...decodeRow(value) }))
        append(store.edges, rows)
        return rows
      }
      if (table === 'tool_broker_capability_graph_head') {
        if (hooks.beforeHeadUpsert) await hooks.beforeHeadUpsert()
        const previous = store.head
        context?.undo.push(() => {
          store.head = previous
        })
        if (previous && previous.tenant_id === values.tenant_id) {
          if (conflict.action === 'update') store.head = { ...previous, ...conflict.set }
          return []
        }
        store.head = { ...decodeRow(values) }
        return [store.head]
      }
      throw new Error(`fake database has no table ${table}`)
    }
    const builder: any = {
      values: (input: any) => {
        values = input
        return builder
      },
      onConflict: (callback: (api: any) => any) => {
        callback(conflictApi)
        return builder
      },
      returningAll: () => builder,
      returning: () => builder,
      execute: run,
      executeTakeFirst: async () => (await run())[0],
    }
    return builder
  }

  const handle = (context: TransactionContext | null): any => ({
    getExecutor: () => ({
      transformQuery: (
        ...args: Parameters<ReturnType<typeof jsonbCompiler.getExecutor>['transformQuery']>
      ) => jsonbCompiler.getExecutor().transformQuery(...args),
      compileQuery: (
        ...args: Parameters<ReturnType<typeof jsonbCompiler.getExecutor>['compileQuery']>
      ) => jsonbCompiler.getExecutor().compileQuery(...args),
      executeQuery: async (query: CompiledQuery) => {
        if (query.sql.includes('/* runtime_configuration_revision */')) {
          store.statements.push('select:capability-graph-cache-revision')
          return { rows: [{ revision: store.revision ?? 'initial-authority-version' }] }
        }
        if (!context || !query.sql.includes('pg_advisory_xact_lock(hashtextextended(')) {
          throw new Error(`Unexpected raw query: ${query.sql}`)
        }
        await acquire(String(query.parameters[0]), context)
        store.statements.push('lock:capability-graph-materialization')
        return { rows: [] }
      },
    }),
    transaction: () => ({
      setIsolationLevel() { return this },
      setAccessMode() { return this },
      execute: async (callback: (trx: any) => Promise<any>) => {
        const inner: TransactionContext = { undo: [], release: [] }
        try {
          return await callback(handle(inner))
        } catch (error) {
          for (const undo of [...inner.undo].reverse()) undo()
          throw error
        } finally {
          for (const release of inner.release) release()
        }
      },
    }),
    selectFrom: (reference: string) => selectBuilder(reference, context),
    insertInto: (table: string) => insertBuilder(table, context),
    updateTable: (table: string) => ({
      set: (values: Record<string, any>) => ({
        where: () => ({
          execute: async () => {
            store.statements.push(`update:${table}`)
            if (store.head) store.head = { ...store.head, ...values }
          },
        }),
      }),
    }),
  })

  return handle(null)
}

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

function syntheticSnapshot(tenantId: string, recordCount: number): any {
  const card = new MocoInvoiceAdapter().capability_card
  return {
    schema: 'sara.toolbroker.capability-snapshot.v1',
    generated_at: '2026-09-06T09:00:00.000Z',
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
          // A `Date` somewhere in the computed snapshot, which is what a value straight off `pg`
          // is. It is the difference between "the object this turn built" and "the row the next
          // turn reads", and `buildGraph` does not carry this field into a node, so it probes the
          // snapshot projection without touching graph identity.
          last_verified_at: new Date('2026-09-05T21:34:59.205Z'),
        },
        resource: { id: 'resource-invoices', resource_key: 'invoices', display_name: 'Invoices' },
        source_modes: ['live'],
        coverage: {
          cached_record_count: recordCount,
          latest_sync_status: 'succeeded',
          latest_sync_completed_at: '2026-09-05T21:34:59.205Z',
        },
        rollout,
        binding_evidence: {
          credential_revision: 1,
          credential_verified_revision: 1,
          credential_verified_at: '2026-09-06T08:59:00.000Z',
          credential_stale_at: null,
          adapter_manifest_version: card.adapter.manifest_version,
          adapter_manifest_hash: 'a'.repeat(64),
          normalized_schema_version: card.normalized_schema_version,
          resource_schema_hash: 'b'.repeat(64),
        },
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
      id: 'sara.email_intelligence.signals',
      version: '1.0.0',
      available: false,
      purpose: 'Synthetic prepared email signal coverage.',
      when_to_use: 'Use when source-backed email signals matter.',
      when_not_to_use: 'Do not use for raw email bodies.',
      tool: 'email_classification_read',
      coverage: {
        measurement_status: 'undetermined',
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
    opportunity_research: {
      readiness: { probe_status: 'undetermined' },
      id: 'opportunity.research',
      version: '1.0.0',
      available: false,
      purpose: 'Synthetic opportunity research.',
      when_to_use: 'Use for missed opportunity research.',
      when_not_to_use: 'Do not use as a complete reply proof.',
      tool: 'opportunity_research',
      profiles: ['missed_unanswered_inbound_requests'],
      coverage: {
        measurement_status: 'undetermined',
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
      id: 'sara.source_chain.trace',
      version: '1.0.0',
      available: false,
      purpose: 'Synthetic source-chain tracing.',
      when_to_use: 'Use for evidence provenance.',
      when_not_to_use: 'Do not use as a document conclusion.',
      tool: 'source_chain_trace',
      coverage: {
        measurement_status: 'undetermined',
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
      id: 'case.research',
      version: '1.0.0',
      available: false,
      purpose: 'Synthetic evidence case research.',
      when_to_use: 'Use for source-backed evidence cases.',
      when_not_to_use: 'Do not use as a shortcut around missing evidence.',
      tool: 'evidence_dossier_create',
      profiles: ['forensic_evidence'],
      budget_profiles: ['balanced', 'deep', 'forensic'],
      coverage: {
        measurement_status: 'undetermined',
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
      id: 'toolbroker.brief',
      version: '1.0.0',
      available: true,
      purpose: 'Synthetic multi-source brief.',
      when_to_use: 'Use for a synthetic subject across independent sources.',
      when_not_to_use: 'Do not use for one source or a write.',
      tool: 'source_summary_create',
      source_kinds: ['email_retrieval', 'semantic_connector_read'],
      budget_profiles: ['fast', 'balanced', 'deep'],
      result_modes: ['preview', 'summary'],
      constraints: {
        min_sources: 2,
        max_sources: 8,
        normalized_previews_only: true,
        raw_provider_payloads_allowed: false,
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
      id: 'memory.firewall',
      version: '1.0.0',
      available: false,
      purpose: 'Synthetic memory firewall capability.',
      when_to_use: 'Use for proposed memory changes.',
      when_not_to_use: 'Do not use to promote memory directly.',
      tools: [
        'item_find_by_name',
        'relationship_propose',
        'knowledge_entry_propose',
        'pending_proposals_read',
      ],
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
    workspace_read: { ...buildWorkspaceReadCapability(), rollout: { ...rollout, capability_id: 'workspace.read' } },
    evidence_research: null,
    document_compare: null,
    asset_text_read: null,
    youtube_transcript: null,
    graph_errors: [],
  }
}

function createDeferred<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((resolveInner) => {
    resolve = resolveInner
  })
  return { promise, resolve }
}

function createBuilder(recordCount = { value: 1 }) {
  return {
    getSnapshot: vi.fn(async (tenantId: string) => syntheticSnapshot(tenantId, recordCount.value)),
    toModelManifest: vi.fn((snapshot: any) => ({
      schema: snapshot.schema,
      capabilities: snapshot.capabilities.map((capability: any) => ({
        id: capability.card.id,
        version: capability.card.version,
        available: capability.available,
      })),
      email_intelligence: snapshot.email_intelligence,
      opportunity_research: snapshot.opportunity_research,
      evidence_dossier_create: snapshot.evidence_dossier_create,
      memory_firewall: snapshot.memory_firewall,
      public_web: snapshot.public_web,
    })),
  }
}

describe('capability graph snapshot persistence is not on the turn', () => {
  let tenantId: string

  beforeEach(() => {
    tenantId = randomUUID()
  })

  it('materializes and reloads without UPDATE permission on immutable snapshots', async () => {
    const store = emptyStore()
    const db = createFakeDb(store, { denySnapshotUpdate: true })
    const service = new CapabilityGraphSnapshotService(db, createBuilder() as any)
    const failedPersist = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const first = await service.getCurrentSnapshot(tenantId)
      await awaitPendingCapabilityGraphPersists(db)
      expect(failedPersist).not.toHaveBeenCalled()
      expect(store.nodes).toHaveLength(first.graph.nodes.length)
      expect(store.edges).toHaveLength(first.graph.edges.length)
      expect(store.head?.snapshot_id).toBe(first.reference.id)
      const second = await service.getCurrentSnapshot(tenantId)
      expect(second.reference.id).toBe(first.reference.id)
      expect(second.materialization.state).toBe('complete')
    } finally {
      failedPersist.mockRestore()
    }
  })

  it('answers the turn before a single graph row has been written', async () => {
    const latch = createDeferred()
    const store = emptyStore()
    const db = createFakeDb(store, { beforeNodeInsert: () => latch.promise })
    const service = new CapabilityGraphSnapshotService(db, createBuilder() as any)

    const resolved = await service.getCurrentSnapshot(tenantId)

    // The turn has its answer. The cache the answer will be reused from does not exist yet.
    expect(resolved.graph.nodes.length).toBeGreaterThan(0)
    expect(store.nodes).toHaveLength(0)
    expect(store.edges).toHaveLength(0)
    expect(store.head).toBeNull()
    // The snapshot row itself is committed: three foreign keys point at it from rows this turn
    // still has to write.
    expect(store.snapshots).toHaveLength(1)
    expect(resolved.reference.id).toBe(store.snapshots[0].id)

    latch.resolve()
    await awaitPendingCapabilityGraphPersists(db)

    expect(store.nodes.length).toBe(resolved.graph.nodes.length)
    expect(store.edges.length).toBe(resolved.graph.edges.length)
    expect(store.head?.snapshot_id).toBe(resolved.reference.id)
  })

  it('serves the same snapshot the next turn will read back from the rows', async () => {
    const store = emptyStore()
    const db = createFakeDb(store)
    const service = new CapabilityGraphSnapshotService(db, createBuilder() as any)

    const served = await service.getCurrentSnapshot(tenantId)
    await awaitPendingCapabilityGraphPersists(db)

    const expectedReadiness = {
      probe_id: 'public_web_search_provider_readiness',
      label: 'Public Web Search',
      probe_status: 'undetermined',
      providers: null,
      decision: 'available_unverified',
    }
    expect((served.snapshot as any).public_web.readiness).toEqual(expectedReadiness)
    expect(
      (served.manifest as any).capabilities.find(
        (capability: any) => capability.id === 'sara.web.research'
      )?.readiness
    ).toEqual(expectedReadiness)
    expect(served.input_versions.model_manifest_builder_version).toBe('1.12.0')
    expect(
      served.graph.nodes.find((node) => node.key === 'manifest:sara.web.research@1.0.0')?.attributes
        .readiness
    ).toEqual(expectedReadiness)
    expect(store.snapshots[0].snapshot_json.public_web.readiness).toEqual(expectedReadiness)
    expect((served.snapshot as any).email_intelligence.coverage).toMatchObject({
      measurement_status: 'undetermined',
      message_count: null,
    })
    expect(
      (served.manifest as any).capabilities.find(
        (capability: any) => capability.id === 'sara.email_intelligence.signals'
      )?.coverage
    ).toMatchObject({ measurement_status: 'undetermined', message_count: null })
    expect(store.snapshots[0].snapshot_json.email_intelligence.coverage).toMatchObject({
      measurement_status: 'undetermined',
      message_count: null,
    })

    const hydrated = await service.getSnapshotById(tenantId, served.reference.id)
    expect(hydrated).not.toBeNull()
    expect(hydrated!.reference).toEqual(served.reference)
    expect(hydrated!.snapshot).toEqual(served.snapshot)
    expect(hydrated!.manifest).toEqual(served.manifest)
    expect(hydrated!.input_versions).toEqual(served.input_versions)
    expect((hydrated!.snapshot as any).public_web.readiness).toEqual(expectedReadiness)
    expect(
      (hydrated!.manifest as any).capabilities.find(
        (capability: any) => capability.id === 'sara.web.research'
      )?.readiness
    ).toEqual(expectedReadiness)
    for (const [key, id] of [
      ['opportunity_research', 'opportunity.research'],
      ['evidence_dossier_create', 'case.research'],
      ['memory_firewall', 'memory.firewall'],
    ]) {
      expect((hydrated!.snapshot as any)[key].readiness).toEqual({ probe_status: 'undetermined' })
      expect(
        (hydrated!.manifest as any).internal_capabilities.find(
          (capability: any) => capability.id === id
        )?.readiness
      ).toEqual({ probe_status: 'undetermined' })
      expect(
        hydrated!.graph.nodes.find((node) => node.key === `manifest:${id}@1.0.0`)?.attributes
          .readiness
      ).toEqual({ probe_status: 'undetermined' })
    }
    // Node and edge order is the database's business; the graph identity is not.
    expect(hashToolBrokerCapabilityGraph(hydrated!.graph)).toBe(
      hashToolBrokerCapabilityGraph(served.graph)
    )
    expect(hashToolBrokerCapabilityGraph(served.graph)).toBe(served.reference.graph_hash)
    expect([...hydrated!.graph.nodes].sort((l, r) => l.key.localeCompare(r.key))).toEqual(
      [...served.graph.nodes].sort((l, r) => l.key.localeCompare(r.key))
    )
    // Served in the order `graph_hash` is computed over, so the hash describes the graph handed to
    // this turn as directly as it describes the rows handed to the next one.
    expect(served.graph.nodes.map((node) => node.key)).toEqual(
      [...served.graph.nodes.map((node) => node.key)].sort((left, right) =>
        left.localeCompare(right)
      )
    )
    // A `Date` in the computed snapshot is a string once it has been through `jsonb`; a turn that
    // answers from memory has to see the string too.
    expect(typeof (served.snapshot as any).capabilities[0].connection.last_verified_at).toBe(
      'string'
    )
  })

  it('does not move the head until the graph rows are committed with it', async () => {
    const latch = createDeferred()
    const store = emptyStore()
    const db = createFakeDb(store, { beforeEdgeInsert: () => latch.promise })
    const service = new CapabilityGraphSnapshotService(db, createBuilder() as any)

    await service.getCurrentSnapshot(tenantId)
    expect(store.head).toBeNull()

    latch.resolve()
    await awaitPendingCapabilityGraphPersists(db)
    expect(store.head).not.toBeNull()

    // The lock is taken before the write decides anything. Two processes can otherwise both find
    // the graph rows absent and both insert them; the loser aborts on
    // `tool_broker_capability_graph_node_identity_unique`, and when the loser is the synchronous
    // repair branch that abort reaches `context.ts`, whose `.catch(() => null)` drops the
    // capability graph for that turn.
    const lockIndex = store.statements.indexOf('lock:capability-graph-materialization')
    expect(lockIndex).toBeGreaterThanOrEqual(0)
    expect(lockIndex).toBeLessThan(
      store.statements.indexOf('insert:tool_broker_capability_graph_node')
    )

    const headIndex = store.statements.lastIndexOf('insert:tool_broker_capability_graph_head')
    const edgeIndex = store.statements.lastIndexOf('insert:tool_broker_capability_graph_edge')
    const nodeIndex = store.statements.lastIndexOf('insert:tool_broker_capability_graph_node')
    expect(nodeIndex).toBeGreaterThanOrEqual(0)
    expect(edgeIndex).toBeGreaterThan(nodeIndex)
    expect(headIndex).toBeGreaterThan(edgeIndex)
  })

  it('leaves the head where it was when the deferred write dies, and repairs on the next turn', async () => {
    const store = emptyStore()
    const failure = { active: true }
    const db = createFakeDb(store, {
      beforeEdgeInsert: async () => {
        if (failure.active) throw new Error('process died mid-write')
      },
    })
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const service = new CapabilityGraphSnapshotService(db, createBuilder() as any)

    const served = await service.getCurrentSnapshot(tenantId)
    await awaitPendingCapabilityGraphPersists(db)

    // The turn was answered, and nothing downstream can now read a graph that was never written.
    expect(served.graph.nodes.length).toBeGreaterThan(0)
    expect(store.head).toBeNull()
    expect(store.nodes).toHaveLength(0)
    expect(errors).toHaveBeenCalled()
    errors.mockRestore()

    failure.active = false
    const repaired = await service.getCurrentSnapshot(tenantId)
    await awaitPendingCapabilityGraphPersists(db)

    // Same snapshot row — the fingerprint did not move — but now with its graph and its head.
    expect(repaired.reference.id).toBe(served.reference.id)
    expect(store.snapshots).toHaveLength(1)
    expect(store.nodes.length).toBe(served.graph.nodes.length)
    expect(store.edges.length).toBe(served.graph.edges.length)
    expect(store.head?.snapshot_id).toBe(served.reference.id)
  })

  it('gives a second turn inside the write window the snapshot the first one computed', async () => {
    const latch = createDeferred()
    const store = emptyStore()
    const db = createFakeDb(store, { beforeNodeInsert: () => latch.promise })
    const builder = createBuilder()
    const service = new CapabilityGraphSnapshotService(db, builder as any)

    const first = await service.getCurrentSnapshot(tenantId)
    const second = await new CapabilityGraphSnapshotService(db, builder as any).getCurrentSnapshot(
      tenantId
    )

    // One recompute, one snapshot row, one reported reference. Without this the second turn would
    // recompute and then be handed the older head as the newer snapshot.
    expect(builder.getSnapshot).toHaveBeenCalledTimes(1)
    expect(second.reference.id).toBe(first.reference.id)
    expect(store.snapshots).toHaveLength(1)

    latch.resolve()
    await awaitPendingCapabilityGraphPersists(db)
    expect(store.nodes.length).toBe(first.graph.nodes.length)
    expect(store.edges.length).toBe(first.graph.edges.length)
  })

  it('writes one graph when two turns compute the same snapshot at once', async () => {
    const store = emptyStore()
    const db = createFakeDb(store)
    const builder = createBuilder()
    const first = new CapabilityGraphSnapshotService(db, builder as any).getCurrentSnapshot(
      tenantId
    )
    const second = new CapabilityGraphSnapshotService(db, builder as any).getCurrentSnapshot(
      tenantId
    )
    const [left, right] = await Promise.all([first, second])
    await awaitPendingCapabilityGraphPersists(db)

    expect(left.reference.id).toBe(right.reference.id)
    expect(store.snapshots).toHaveLength(1)
    expect(store.nodes.length).toBe(left.graph.nodes.length)
    expect(store.edges.length).toBe(left.graph.edges.length)
    expect(store.head?.snapshot_id).toBe(left.reference.id)
  })

  it('still takes the unchanged-fingerprint path once the write has landed', async () => {
    const store = emptyStore()
    const db = createFakeDb(store)
    const builder = createBuilder()
    const service = new CapabilityGraphSnapshotService(db, builder as any)

    const first = await service.getCurrentSnapshot(tenantId)
    await awaitPendingCapabilityGraphPersists(db)
    const nodeCount = store.nodes.length

    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(Date.now() + env.CAPABILITY_GRAPH_SNAPSHOT_VERIFICATION_TTL_MS + 1))
    let second
    try {
      second = await service.getCurrentSnapshot(tenantId)
    } finally {
      vi.useRealTimers()
    }
    await awaitPendingCapabilityGraphPersists(db)

    expect(second.reference.id).toBe(first.reference.id)
    expect(store.snapshots).toHaveLength(1)
    expect(store.nodes.length).toBe(nodeCount)
  })

  it('recomputes inside the head TTL when a cached credential proof expires', async () => {
    const initialTime = new Date('2026-09-06T09:00:00.000Z')
    const expiresAt = new Date(initialTime.getTime() + 30_000).toISOString()
    const store = emptyStore()
    const db = createFakeDb(store)
    const builder = createBuilder()
    builder.getSnapshot.mockImplementation(async (requestedTenantId: string) => {
      const snapshot = syntheticSnapshot(requestedTenantId, 1)
      const expired = Date.now() >= new Date(expiresAt).getTime()
      snapshot.capabilities[0].available = !expired
      snapshot.capabilities[0].unavailable_reason = expired
        ? 'The protected-read credential proof expired.'
        : null
      snapshot.capabilities[0].binding_evidence = expired
        ? null
        : {
            ...snapshot.capabilities[0].binding_evidence,
            credential_stale_at: expiresAt,
          }
      return snapshot
    })
    const service = new CapabilityGraphSnapshotService(db, builder as any)

    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(initialTime)
    try {
      const first = await service.getCurrentSnapshot(tenantId)
      await awaitPendingCapabilityGraphPersists(db)
      expect((first.snapshot as any).capabilities[0].available).toBe(true)

      vi.setSystemTime(new Date(initialTime.getTime() + 30_001))
      const second = await service.getCurrentSnapshot(tenantId)
      expect((second.snapshot as any).capabilities[0].available).toBe(false)
      expect(builder.getSnapshot).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it("re-resolves the turn's own snapshot by id without reading half-written rows", async () => {
    const latch = createDeferred()
    const store = emptyStore()
    const db = createFakeDb(store, { beforeNodeInsert: () => latch.promise })
    const service = new CapabilityGraphSnapshotService(db, createBuilder() as any)

    const served = await service.getCurrentSnapshot(tenantId)
    // Chat re-resolves the turn's snapshot by id inside the same turn. The row is there and the
    // graph rows are not, so a plain read would decode an empty graph and call it this snapshot.
    const byId = await service.getSnapshotById(tenantId, served.reference.id)
    expect(byId).not.toBeNull()
    expect(byId!.graph.nodes.length).toBe(served.graph.nodes.length)
    expect(byId!.graph.edges.length).toBe(served.graph.edges.length)
    expect(byId!.reference).toEqual(served.reference)

    // A different id is not the in-flight one and is read from the rows as always.
    expect(await service.getSnapshotById(tenantId, randomUUID())).toBeNull()

    latch.resolve()
    await awaitPendingCapabilityGraphPersists(db)
  })

  it('exposes the deferred write so a caller that must wait still can', async () => {
    const latch = createDeferred()
    const store = emptyStore()
    const db = createFakeDb(store, { beforeNodeInsert: () => latch.promise })
    const service = new CapabilityGraphSnapshotService(db, createBuilder() as any)

    await service.getCurrentSnapshot(tenantId)
    let finished = false
    const pending = awaitPendingCapabilityGraphPersists(db).then(() => {
      finished = true
    })
    await new Promise((resolve) => setImmediate(resolve))
    expect(finished).toBe(false)

    latch.resolve()
    await pending
    expect(finished).toBe(true)
    expect(store.head?.snapshot_id).toBe(store.snapshots[0].id)
  })
})

/**
 * Issue 0887.
 *
 * Reproduced against the live database on 2026-09-07: while the deferred write was held open, a
 * second OS process connected as `sara_app` resolved the same committed snapshot and read 0 nodes
 * and 0 edges where the reference graph is 38 nodes and 28 edges — a complete-looking snapshot with
 * an empty graph, served as if it were confirmed.
 *
 * Reproduced here without racing anything: the second process is a second `createFakeDb` over the
 * same store. It is a different object, so it gets its own `PENDING_CAPABILITY_GRAPH_PERSISTS`
 * entry — which is exactly what a second OS process gets, and exactly why the in-flight branch does
 * not protect it. The window is opened by the node-insert latch and closed by hand.
 */
describe('a snapshot whose graph is not written yet does not read as a complete one', () => {
  let tenantId: string

  beforeEach(() => {
    tenantId = randomUUID()
  })

  it('tells a second process the graph rows are not there instead of handing it an empty graph', async () => {
    const latch = createDeferred()
    const store = emptyStore()
    const writer = createFakeDb(store, { beforeNodeInsert: () => latch.promise })
    const served = await new CapabilityGraphSnapshotService(
      writer,
      createBuilder() as any
    ).getCurrentSnapshot(tenantId)

    // The window is open exactly as the defect describes it: snapshot row committed, graph rows
    // not written, and the writing turn already holding its full answer.
    expect(store.snapshots).toHaveLength(1)
    expect(store.nodes).toHaveLength(0)
    expect(store.edges).toHaveLength(0)
    expect(served.graph.nodes.length).toBeGreaterThan(0)

    const reader = createFakeDb(store)
    const readerService = new CapabilityGraphSnapshotService(reader, createBuilder() as any)
    const inWindow = await readerService.getSnapshotById(tenantId, served.reference.id)

    expect(inWindow).not.toBeNull()
    // The rows are still empty — nothing is invented and nothing is hidden. What changed is that
    // the emptiness now arrives labelled.
    expect(inWindow!.graph.nodes).toHaveLength(0)
    expect(inWindow!.graph.edges).toHaveLength(0)
    expect(inWindow!.reference.graph_hash).toBe(served.reference.graph_hash)
    expect(inWindow!.materialization).toEqual({
      state: 'incomplete',
      reason: 'graph_rows_not_materialized',
      expected_graph_hash: served.reference.graph_hash,
      observed_graph_hash: EMPTY_TOOL_BROKER_CAPABILITY_GRAPH_HASH,
      observed_node_count: 0,
      observed_edge_count: 0,
    })

    latch.resolve()
    await awaitPendingCapabilityGraphPersists(writer)

    const afterWindow = await readerService.getSnapshotById(tenantId, served.reference.id)
    expect(afterWindow!.materialization).toEqual({ state: 'complete' })
    expect(afterWindow!.graph.nodes.length).toBe(served.graph.nodes.length)
    expect(afterWindow!.graph.edges.length).toBe(served.graph.edges.length)
    expect(hashToolBrokerCapabilityGraph(afterWindow!.graph)).toBe(served.reference.graph_hash)
  })

  it('still reads a graph that is finished and empty as complete', async () => {
    const store = emptyStore()
    const snapshotId = randomUUID()
    // Seeded rather than produced, because `buildGraph` currently emits two tool nodes for every
    // tenant, so the live builder cannot reach this state. The state is still reachable in the
    // data — an older or narrower graph, or a builder that stops emitting the unconditional tool
    // nodes — and it is the state the incomplete signal must never be confused with.
    store.snapshots.push({
      id: snapshotId,
      tenant_id: tenantId,
      schema_version: 'sara.toolbroker.capability-graph.v1',
      source_fingerprint: 'finished-and-empty',
      graph_hash: EMPTY_TOOL_BROKER_CAPABILITY_GRAPH_HASH,
      manifest_hash: 'manifest-hash',
      snapshot_json: {},
      model_manifest_json: {},
      input_versions_json: {},
      generated_at: new Date(),
    })
    store.head = {
      tenant_id: tenantId,
      snapshot_id: snapshotId,
      source_fingerprint: 'finished-and-empty',
      updated_at: new Date(),
    }

    const service = new CapabilityGraphSnapshotService(createFakeDb(store), createBuilder() as any)

    const byId = await service.getSnapshotById(tenantId, snapshotId)
    expect(byId!.graph.nodes).toHaveLength(0)
    expect(byId!.graph.edges).toHaveLength(0)
    expect(byId!.materialization).toEqual({ state: 'complete' })

    const head = await service.getPersistedHeadSnapshot(tenantId)
    expect(head!.graph.nodes).toHaveLength(0)
    expect(head!.materialization).toEqual({ state: 'complete' })
  })

  it('does not serve a head whose graph rows are missing as the current snapshot', async () => {
    const store = emptyStore()
    const snapshotId = randomUUID()
    store.snapshots.push({
      id: snapshotId,
      tenant_id: tenantId,
      schema_version: 'sara.toolbroker.capability-graph.v1',
      source_fingerprint: 'head-without-graph-rows',
      // A hash the empty graph does not have: this reference names a graph with content.
      graph_hash: 'f'.repeat(64),
      manifest_hash: 'manifest-hash',
      // Both current disclosure keys are in `INTERNAL_CAPABILITY_SNAPSHOT_KEYS` and absent from
      // the synthetic snapshot; without them the shape gate rejects this head before the
      // freshness check is ever reached — the branch under test would not run.
      snapshot_json: {
        ...syntheticSnapshot(tenantId, 1),
        workspace_read: {},
        evidence_research: null,
      },
      model_manifest_json: {
        input_versions: {
          model_manifest_builder_version: TOOL_BROKER_MODEL_MANIFEST_BUILDER_VERSION,
        },
      },
      input_versions_json: {
        model_manifest_builder_version: TOOL_BROKER_MODEL_MANIFEST_BUILDER_VERSION,
      },
      generated_at: new Date(),
    })
    store.head = {
      tenant_id: tenantId,
      snapshot_id: snapshotId,
      source_fingerprint: 'head-without-graph-rows',
      // Inside the 60 s verification TTL, so without the materialisation check this row is the
      // fast path and is returned outright.
      updated_at: new Date(),
    }
    const db = createFakeDb(store)

    const resolved = await new CapabilityGraphSnapshotService(
      db,
      createBuilder() as any
    ).getCurrentSnapshot(tenantId)
    await awaitPendingCapabilityGraphPersists(db)

    expect(resolved.materialization).toEqual({ state: 'complete' })
    expect(resolved.graph.nodes.length).toBeGreaterThan(0)
    expect(resolved.reference.id).not.toBe(snapshotId)
    expect(store.nodes.length).toBe(resolved.graph.nodes.length)
  })

  /**
   * Constraint 3, asserted rather than asserted about: the snapshot write must not start waiting on
   * the graph again. Both halves are checked — the turn's answer is available with zero graph rows
   * written, and the statement the fix added to the read path is a decode of rows already fetched,
   * so it adds no statement of its own.
   */
  it('leaves the pre-model path free of the graph write', async () => {
    const latch = createDeferred()
    const store = emptyStore()
    const db = createFakeDb(store, { beforeNodeInsert: () => latch.promise })

    const served = await new CapabilityGraphSnapshotService(
      db,
      createBuilder() as any
    ).getCurrentSnapshot(tenantId)

    expect(served.graph.nodes.length).toBeGreaterThan(0)
    expect(served.materialization).toEqual({ state: 'complete' })
    expect(store.nodes).toHaveLength(0)
    expect(store.edges).toHaveLength(0)
    expect(store.head).toBeNull()
    expect(store.statements.filter((statement) => statement.startsWith('insert:'))).toEqual([
      'insert:tool_broker_capability_graph_snapshot',
    ])

    latch.resolve()
    await awaitPendingCapabilityGraphPersists(db)
  })
})


describe('workspace.read scoped pin', () => {
  const grant = { ...rollout, capability_id: 'workspace.read', capability_version: '2.0.0' }

  async function persisted() {
    const tenantId = randomUUID(), store = emptyStore(), db = createFakeDb(store)
    const builder = {
      ...createBuilder(),
      workspaceReadCapability: (decision: typeof grant) => ({
        ...buildWorkspaceReadCapability(), rollout: decision,
      }),
    }
    builder.getSnapshot.mockImplementation(async id => ({
      ...syntheticSnapshot(id, 1), workspace_read: builder.workspaceReadCapability(grant),
    }))
    const original = await new CapabilityGraphSnapshotService(db, builder as any).getCurrentSnapshot(tenantId)
    await awaitPendingCapabilityGraphPersists(db)
    store.head!.updated_at = new Date(0)
    store.statements.length = 0
    const reader = createFakeDb(store)
    const service = new CapabilityGraphSnapshotService(reader, builder as any)
    return { tenantId, store, reader, builder, original, service }
  }

  it('builds one cold graph for parallel workspace reads in the same loop and rechecks the followers', async () => {
    const { tenantId, store, reader, builder, service } = await persisted()
    store.revision = 'new authority revision'
    const wave = { loop: {}, runId: randomUUID(), actorId: randomUUID() }
    const before = builder.getSnapshot.mock.calls.length
    const pins = await Promise.all([service, new CapabilityGraphSnapshotService(reader, builder as any), service]
      .map(s => s.getWorkspaceReadPin(tenantId, grant, wave)))
    await awaitPendingCapabilityGraphPersists(reader)
    expect(builder.getSnapshot.mock.calls.length - before).toBe(1)
    expect(new Set(pins.map(pin => pin.reference.id)).size).toBe(1)
    expect(store.statements.filter(s => s === 'select:capability-graph-cache-revision')).toHaveLength(5)
    expect(pins.every(pin => pin.reference.id === store.head!.snapshot_id)).toBe(true)
  })

  it('does not retain a failed build or a claim on its graph', async () => {
    const { tenantId, store, reader, builder, service } = await persisted()
    store.revision = 'cold'
    const wave = { loop: {}, runId: randomUUID(), actorId: randomUUID() }
    builder.getSnapshot.mockRejectedValueOnce(new Error('builder offline'))
    const read = () => service.getWorkspaceReadPin(tenantId, grant, wave)
    const pair = await Promise.allSettled([read(), read()])
    expect(pair.map(result => result.status)).toEqual(['rejected', 'rejected'])
    expect(builder.getSnapshot).toHaveBeenCalledTimes(2)
    const fresh = await read()
    await awaitPendingCapabilityGraphPersists(reader)
    expect(builder.getSnapshot).toHaveBeenCalledTimes(3)
    expect(fresh.reference.id).toBe(store.head!.snapshot_id)
  })

  it('refreshes a follower if the authority revision changes during the shared build', async () => {
    const { tenantId, store, reader, builder, service } = await persisted()
    store.revision = 'before'
    const wave = { loop: {}, runId: randomUUID(), actorId: randomUUID() }
    const entered = createDeferred(), release = createDeferred()
    builder.getSnapshot.mockImplementationOnce(async id => {
      entered.resolve()
      await release.promise
      return { ...syntheticSnapshot(id, 1), workspace_read: builder.workspaceReadCapability(grant) }
    })
    const read = () => service.getWorkspaceReadPin(tenantId, grant, wave)
    const pair = Promise.all([read(), read()])
    await entered.promise
    await new Promise<void>(resolve => setImmediate(resolve))
    store.revision = 'after'
    release.resolve()
    const [first, second] = await pair
    await awaitPendingCapabilityGraphPersists(reader)
    expect(first.input_versions.cache_revision).not.toBe(second.input_versions.cache_revision)
    expect(builder.getSnapshot).toHaveBeenCalledTimes(3)
  })

  it.each(['actor', 'revisionActor', 'loop', 'run', 'decision', 'transaction', 'connection', 'unscoped'])(
    'separates concurrent cold builds by %s', async change => {
      const { tenantId, store, reader, builder, service } = await persisted()
      store.revision = 'cold'
      const wave = { loop: {}, runId: randomUUID(), actorId: randomUUID() }
      const second = { ...wave }
      if (change === 'actor') second.actorId = randomUUID()
      if (change === 'run') second.runId = randomUUID()
      if (change === 'loop') second.loop = {}
      if (change === 'transaction') Object.defineProperty(reader, 'isTransaction', { value: true })
      const db = change === 'connection' ? createFakeDb(store) : reader
      const another = new CapabilityGraphSnapshotService(db, builder as any)
      // Fail at the build boundary so the fixture never has to model concurrent writes.
      builder.getSnapshot.mockRejectedValue(new Error('stop here'))
      const readSecond = () => another.getWorkspaceReadPin(tenantId,
        change === 'decision' ? { ...grant, decision_id: randomUUID() } : grant,
        change === 'unscoped' ? undefined : second)
      const pair = await Promise.allSettled([service.getWorkspaceReadPin(tenantId, grant, wave),
        change === 'revisionActor' ? runWithDatabaseTenantContext(
          { tenantId, userId: randomUUID(), tenantRole: 'member', isPlatformAdmin: false }, readSecond) : readSecond()])
      expect(pair.map(result => result.status)).toEqual(['rejected', 'rejected'])
      expect(builder.getSnapshot).toHaveBeenCalledTimes(3)
    })

  it('revalidates only the workspace facet and preserves the exact audit input without blessing the whole head', async () => {
    const { tenantId, store, builder, original, service } = await persisted()
    const pin = await service.getWorkspaceReadPin(tenantId, grant)
    expect(pin).toEqual({
      reference: { id: original.reference.id, manifest_hash: original.reference.manifest_hash },
      snapshot: { workspace_read: original.snapshot.workspace_read },
      input_versions: original.input_versions,
    })
    expect(store.statements).toEqual([
      'select:capability-graph-cache-revision', 'select:tool_broker_capability_graph_head',
    ])
    expect(store.head!.updated_at).toEqual(new Date(0))
    expect(builder.getSnapshot).toHaveBeenCalledTimes(1)
    await service.getCurrentSnapshot(tenantId)
    expect(builder.getSnapshot).toHaveBeenCalledTimes(2)
  })

  it.each(['own snapshot', 'other graph', 'card withdrawn'])('reuses only a checked snapshot after another actor moved the head: %s', async change => {
    const { tenantId, store, builder, original, service, reader } = await persisted()
    await runWithDatabaseTenantContext({ tenantId, userId: randomUUID(), tenantRole: 'member', isPlatformAdmin: false },
      () => service.getWorkspaceReadPin(tenantId, grant))
    await awaitPendingCapabilityGraphPersists(reader)
    expect(store.head!.snapshot_id).not.toBe(original.reference.id)
    const own = store.snapshots.find(row => row.id === original.reference.id)!
    if (change === 'other graph') own.graph_hash = 'f'.repeat(64)
    if (change === 'card withdrawn') own.snapshot_json.workspace_read.available = false
    const builds = builder.getSnapshot.mock.calls.length
    const pin = await service.getWorkspaceReadPin(tenantId, grant)
    await awaitPendingCapabilityGraphPersists(reader)
    expect(builder.getSnapshot.mock.calls.length - builds).toBe(change === 'own snapshot' ? 0 : 1)
    if (change === 'own snapshot') expect(pin.reference.id).toBe(original.reference.id)
  })

  it.each(['revision', 'actor', 'card', 'rollout', 'adapter'])('does not project after a change of %s', async change => {
    const { tenantId, store, builder, service, reader } = await persisted()
    const row = store.snapshots[0]
    if (change === 'revision') store.revision = 'authorization changed'
    if (change === 'card') row.snapshot_json.workspace_read.available = false
    if (change === 'adapter') row.input_versions_json.capability_cards
      .find((card: any) => card.id === grant.capability_id).adapter.version = 'obsolete'
    const read = () => service.getWorkspaceReadPin(tenantId, change === 'rollout'
      ? { ...grant, decision_id: randomUUID() } : grant)
    if (change === 'actor') await runWithDatabaseTenantContext(
      { tenantId, userId: randomUUID(), tenantRole: 'member', isPlatformAdmin: false }, read)
    else await read()
    await awaitPendingCapabilityGraphPersists(reader)
    expect(builder.getSnapshot).toHaveBeenCalledTimes(2)
  })
})

describe('graph cache freshness follows source changes across readers', () => {
  it('serves the verified head for fifteen minutes, then actually re-verifies it', async () => {
    const tenantId = randomUUID(), store = emptyStore(), db = createFakeDb(store)
    const builder = createBuilder(), service = new CapabilityGraphSnapshotService(db, builder as any)
    const first = await service.getCurrentSnapshot(tenantId)
    await awaitPendingCapabilityGraphPersists(db)
    const start = Date.now()
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(start + 899_000)
      const diagnostics = {}
      const cached = await new CapabilityGraphSnapshotService(createFakeDb(store), builder as any)
        .getCurrentSnapshot(tenantId, diagnostics)
      expect(cached.reference.id).toBe(first.reference.id)
      expect(builder.getSnapshot).toHaveBeenCalledTimes(1)
      expect(diagnostics).toMatchObject({ cache_hit: true, verification_ttl_ms: 900_000 })
      vi.setSystemTime(start + 900_001)
      await service.getCurrentSnapshot(tenantId)
      expect(builder.getSnapshot).toHaveBeenCalledTimes(2)
    } finally { vi.useRealTimers() }
  })

  it('rejects another process head immediately after a committed authority change', async () => {
      const tenantId = randomUUID(), store = emptyStore(), writer = createFakeDb(store)
      const builder = createBuilder()
      const first = await new CapabilityGraphSnapshotService(writer, builder as any).getCurrentSnapshot(tenantId)
      await awaitPendingCapabilityGraphPersists(writer)
      store.revision = 'connector-access-revoked'
      const reader = createFakeDb(store), diagnostics = {}
      const second = await new CapabilityGraphSnapshotService(reader, builder as any)
        .getCurrentSnapshot(tenantId, diagnostics)
      await awaitPendingCapabilityGraphPersists(reader)
      expect(second.reference.id).not.toBe(first.reference.id)
      expect(builder.getSnapshot).toHaveBeenCalledTimes(2)
      expect(diagnostics).toMatchObject({ cache_hit: false })
    })

  it('does not reuse a different actor head even when database state did not change', async () => {
    const tenantId = randomUUID(), store = emptyStore(), db = createFakeDb(store)
    const builder = createBuilder(), service = new CapabilityGraphSnapshotService(db, builder as any)
    const read = (userId: string) => runWithDatabaseTenantContext(
      { tenantId, userId, tenantRole: 'member', isPlatformAdmin: false },
      () => service.getCurrentSnapshot(tenantId))
    const first = await read(randomUUID())
    await awaitPendingCapabilityGraphPersists(db)
    const second = await read(randomUUID())
    await awaitPendingCapabilityGraphPersists(db)
    expect(second.reference.id).not.toBe(first.reference.id)
    expect(builder.getSnapshot).toHaveBeenCalledTimes(2)
  })

  it('does not return an old in-flight answer after its authority changed', async () => {
    const tenantId = randomUUID(), store = emptyStore(), latch = createDeferred()
    const db = createFakeDb(store, { beforeNodeInsert: () => latch.promise })
    const builder = createBuilder(), service = new CapabilityGraphSnapshotService(db, builder as any)
    const first = await service.getCurrentSnapshot(tenantId)
    store.revision = 'revoked-while-graph-write-pending'
    const second = await service.getCurrentSnapshot(tenantId)
    expect(second.reference.id).not.toBe(first.reference.id)
    expect(builder.getSnapshot).toHaveBeenCalledTimes(2)
    latch.resolve()
    await awaitPendingCapabilityGraphPersists(db)
    expect(second.input_versions.cache_revision).not.toBe(first.input_versions.cache_revision)
    expect(second.reference.graph_hash).toBe(first.reference.graph_hash)
    expect(store.nodes).toHaveLength(first.graph.nodes.length)
    expect(store.edges).toHaveLength(first.graph.edges.length)
    expect(store.head?.snapshot_id).toBe(second.reference.id)
  })

  it('accepts the sixty-second rollback setting and a zero cache lifetime', async () => {
    const ttl = env.CAPABILITY_GRAPH_SNAPSHOT_VERIFICATION_TTL_MS
    const tenantId = randomUUID(), store = emptyStore(), db = createFakeDb(store)
    const builder = createBuilder(), service = new CapabilityGraphSnapshotService(db, builder as any)
    try {
      env.CAPABILITY_GRAPH_SNAPSHOT_VERIFICATION_TTL_MS = 60_000
      await service.getCurrentSnapshot(tenantId)
      await awaitPendingCapabilityGraphPersists(db)
      env.CAPABILITY_GRAPH_SNAPSHOT_VERIFICATION_TTL_MS = 0
      await service.getCurrentSnapshot(tenantId)
      expect(builder.getSnapshot).toHaveBeenCalledTimes(2)
    } finally { env.CAPABILITY_GRAPH_SNAPSHOT_VERIFICATION_TTL_MS = ttl }
  })
})
