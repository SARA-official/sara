import { describe, expect, it, vi } from 'vitest'
import { ToolBrokerService } from './ToolBrokerService'
import { defaultSemanticConnectorAdapters } from './adapters/SemanticConnectorAdapters'
import type { UconnectorConnection, UconnectorResource } from '../services/uconnector/types'
import {
  SARA_INTERNAL_PROVIDER,
  SARA_TASK_RETRIEVAL_CAPABILITY_ID,
  SARA_TASK_RETRIEVAL_CAPABILITY_VERSION,
  SARA_TASK_RETRIEVAL_ENTITY,
  SARA_TASK_RETRIEVAL_RESOURCE,
  type ToolBrokerInternalCapabilityExecutor,
} from './internal/InternalCapabilityExecutors'

/*
 * Cross-call source-binding contract for one reusable Tool Broker session. New provider records
 * retain their exact source in `record_source_bindings` -> `record_sources`; expansion translates
 * a qualified public ref to the persisted original ref and exact capability/connection. The old
 * `matched` slot remains only for historical refs written before this binding existed.
 */

const MOCO_CAPABILITY = 'moco.invoice.semantic'

function adapterManifest(adapterId: string) {
  const adapter = defaultSemanticConnectorAdapters().find((c) => c.adapter_id === adapterId)
  if (!adapter) throw new Error(`Missing test adapter ${adapterId}`)
  return adapter.adapter_manifest
}

function connection(): UconnectorConnection {
  return {
    id: 'moco-1',
    tenant_id: 'tenant-1',
    display_name: 'MOCO moco-1',
    base_url: 'https://tenant.mocoapp.com/api/v1',
    auth_mode: 'api_key_header',
    auth_header_name: 'Authorization',
    auth_query_param_name: null,
    credential_api_key_id: 'secret-ref',
    write_access: { enabled: false, revision: 0, enabled_at: null, enabled_by: null },
    openapi_url: null,
    postman_url: null,
    docs_url: null,
    status: 'connected',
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

function invoicesResource(): UconnectorResource {
  return {
    id: 'resource-invoices',
    tenant_id: 'tenant-1',
    connection_id: 'moco-1',
    discovery_run_id: 'discovery-1',
    resource_key: 'invoices',
    display_name: 'Invoices',
    description: null,
    source_type: 'openapi',
    sample_path: '/invoices',
    operations_json: [{ method: 'GET', path: '/invoices', operation_id: 'listInvoices' }],
    schema_json: {},
    raw_json: {},
    created_at: '2026-07-09T10:00:00.000Z',
    updated_at: '2026-07-09T10:00:00.000Z',
  }
}

/** A session double that mirrors the persisted source-map merge used by ToolBrokerSessionService. */
function sharedSession() {
  const state: Record<string, unknown> = {}
  const matchedWrites: Array<Record<string, unknown> | undefined> = []
  return {
    state,
    matchedWrites,
    getRecordBindingState: vi.fn(async () => state),
    markBrokerRunActive: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    attachBrokerRun: vi.fn(async (input: any) => {
      // ToolBrokerSessionService.ts:454-459 -- record_refs is the one unioned key.
      const existing = Array.isArray(state.record_refs) ? (state.record_refs as string[]) : []
      state.record_refs = [...new Set([...existing, ...((input.recordRefs as string[]) ?? [])])]
      const statePatch = input.statePatch ?? {}
      const sourceBindings = {
        ...((state.record_source_bindings as Record<string, unknown>) ?? {}),
        ...((statePatch.record_source_bindings as Record<string, unknown>) ?? {}),
      }
      const sources = {
        ...((state.record_sources as Record<string, unknown>) ?? {}),
        ...((statePatch.record_sources as Record<string, unknown>) ?? {}),
      }
      const otherStatePatch = { ...statePatch }
      delete otherStatePatch.record_source_bindings
      delete otherStatePatch.record_sources
      Object.assign(state, otherStatePatch)
      state.record_source_bindings = {
        ...sourceBindings,
      }
      state.record_sources = sources
      matchedWrites.push((input.statePatch ?? {}).matched)
    }),
  }
}

/** The source-binding and historical-reference paths used by connected_result_read. */
function expandGuardAccepts(state: Record<string, unknown>, recordRef: string): boolean {
  const bindings = (state.record_source_bindings as Record<string, any> | undefined) ?? {}
  const binding = bindings[recordRef]
  if (binding) {
    const sources = (state.record_sources as Record<string, any> | undefined) ?? {}
    const source = sources[binding.source_id]
    return Boolean(
      source?.provider &&
        source?.entity &&
        source?.connection_id &&
        source?.capability_id &&
        source?.capability_version &&
        binding.original_ref
    )
  }
  const refs = Array.isArray(state.record_refs) ? (state.record_refs as string[]) : []
  if (!refs.includes(recordRef)) return false
  const matched =
    state.matched && typeof state.matched === 'object' && !Array.isArray(state.matched)
      ? (state.matched as Record<string, unknown>)
      : {}
  const provider = typeof matched.provider === 'string' ? matched.provider : null
  const entity = typeof matched.entity === 'string' ? matched.entity : null
  return Boolean(provider && entity && recordRef.startsWith(`${provider}:${entity}:`))
}

function runLedger() {
  let n = 0
  const state: Record<string, any> = { status: 'created', result_json: null }
  // Honours `initialStatus`, like the real insert does: a caller that asks to be born in
  // `planning` gets a row in `planning`, and it is still a fresh row.
  const create = vi.fn(async (input: any) => ({
    ...state,
    status: input?.initialStatus ?? state.status,
    id: `run-${++n}`,
    trace_id: `trace-${n}`,
  }))
  return {
    create,
    // Every call here wins its insert -- this ledger hands out a new id each time.
    createOrReplay: vi.fn(async (input: any) => ({ run: await create(input), fresh: true })),
    transition: vi.fn(async () => ({ ...state })),
    appendEvent: vi.fn(async () => ({})),
    isCancellationRequested: vi.fn(async () => false),
  }
}

function rolloutGate() {
  return {
    assertExecutionAllowed: vi.fn(async (_t: string, id: string, v: string) => ({
      capability_id: id,
      capability_version: v,
      managed: false,
      stage: null,
      execution_allowed: true,
      emergency_disabled: false,
      decision_id: null,
      reason: null,
    })),
  }
}

function graphs() {
  const snapshot = {
    reference: {
      id: '11111111-1111-4111-8111-111111111111',
      schema: 'sara.toolbroker.capability-graph.v1',
      graph_hash: 'a'.repeat(64),
      manifest_hash: 'b'.repeat(64),
      source_fingerprint: 'c'.repeat(64),
      generated_at: '2026-08-20T10:00:00.000Z',
    },
    input_versions: {
      capability_cards: [
        {
          id: SARA_TASK_RETRIEVAL_CAPABILITY_ID,
          version: SARA_TASK_RETRIEVAL_CAPABILITY_VERSION,
          schema: 'sara.toolbroker.capability-card.v2',
          normalized_schema_version: 'sara.toolbroker.internal-preview.v1',
          adapter: { id: 'sara.internal', version: '1.0.0' },
        },
      ],
    },
    snapshot: {
      adapter_manifests: [adapterManifest(MOCO_CAPABILITY)],
      capabilities: [
        {
          card: { id: MOCO_CAPABILITY, version: '2.0.0', provider: 'moco' },
          available: true,
          unavailable_reason: null,
          connection: {
            id: 'moco-1',
            display_name: 'MOCO moco-1',
            base_host: 'tenant.mocoapp.com',
            status: 'connected',
          },
          resource: { id: 'resource-invoices', resource_key: 'invoices', display_name: 'Invoices' },
          source_modes: ['live'],
          coverage: {
            cached_record_count: 0,
            latest_sync_status: null,
            latest_sync_completed_at: null,
          },
          rollout: {
            capability_id: MOCO_CAPABILITY,
            capability_version: '2.0.0',
            managed: true,
            stage: 'canary',
            execution_allowed: true,
            emergency_disabled: false,
            decision_id: 'd1',
            reason: 'test',
          },
        },
      ],
      connector_catalog: [
        {
          id: 'moco-1',
          display_name: 'MOCO moco-1',
          base_host: 'tenant.mocoapp.com',
          status: 'connected',
          resources: [
            {
              id: 'resource-invoices',
              resource_key: 'invoices',
              display_name: 'Invoices',
              source_type: 'openapi',
              operations: [{ method: 'GET', path: '/invoices', operation_id: 'listInvoices' }],
            },
          ],
        },
      ],
    },
  }
  return {
    getCurrentSnapshot: vi.fn(async () => snapshot),
    getSnapshotById: vi.fn(async () => snapshot),
  }
}

function connector() {
  return {
    listConnections: vi.fn(async () => [connection()]),
    listResources: vi.fn(async () => [invoicesResource()]),
    getResourceActivation: vi.fn(async () => null),
    executeReadOperation: vi.fn(async () => ({
      response: { ok: true, status: 200, url: 'https://x/invoices', body_bytes: 10 },
      record_count: 1,
      records: [{ id: 8249579, date: '2026-07-01', identifier: 'AR-1' }],
    })),
  }
}

function taskExecutor(): ToolBrokerInternalCapabilityExecutor {
  return {
    capability_id: SARA_TASK_RETRIEVAL_CAPABILITY_ID,
    capability_version: SARA_TASK_RETRIEVAL_CAPABILITY_VERSION,
    entity: SARA_TASK_RETRIEVAL_ENTITY,
    resource: SARA_TASK_RETRIEVAL_RESOURCE,
    canHandle: (intent) => intent.capability_id === SARA_TASK_RETRIEVAL_CAPABILITY_ID,
    validateIntent: (intent) => intent,
    readAvailability: () => ({ available: true, unavailable_reason: null }),
    execute: vi.fn(async () => ({
      status: 'success' as const,
      records: [{ ref: 'task:task-1', title: 'Characterization task' }],
      source_refs: ['task:task-1'],
      limitations: [],
      complete_for_request: true,
      returned_count: 1,
      examined_count: 1,
      omitted_count: 0,
      has_more: false,
      negative_claims_allowed: false,
      effective_query_terms: ['characterization'],
      dropped_query_terms: [],
      order_by: 'updated_at',
      candidate_pool_limit: 1,
    })),
  }
}

function service(
  session: unknown,
  internalExecutors: ToolBrokerInternalCapabilityExecutor[] = [taskExecutor()]
) {
  return new ToolBrokerService(
    undefined as any,
    connector() as any,
    runLedger() as any,
    undefined,
    rolloutGate() as any,
    undefined,
    graphs() as any,
    session as any,
    1_000_000,
    internalExecutors
  )
}

const SESSION = 'session-shared-1'

describe('Broker calls sharing one session', () => {
  it('persists an exact per-record source binding for connector expansion', async () => {
    const session = sharedSession()
    await service(session).read({
      tenantId: 'tenant-1',
      requestedBy: '55555555-5555-4555-8555-555555555555',
      toolBrokerSessionId: SESSION,
      intent: {
        operation: 'read',
        provider: 'moco',
        entity: 'invoice',
        mode: 'latest_n',
        count: 1,
        result_level: 'preview',
      },
    })

    expect(session.state.record_refs).not.toContain('moco:invoice:8249579')
    const binding = (session.state.record_source_bindings as Record<string, any>)[
      'moco:invoice:8249579'
    ]
    expect(binding).toMatchObject({ original_ref: 'moco:invoice:8249579' })
    expect(
      (session.state.record_sources as Record<string, any>)[binding.source_id]
    ).toMatchObject({
      provider: 'moco',
      entity: 'invoice',
      connection_id: 'moco-1',
      capability_id: MOCO_CAPABILITY,
      capability_version: '2.0.0',
    })
    expect(expandGuardAccepts(session.state, 'moco:invoice:8249579')).toBe(true)
  })

  it('an internal read must not take `matched` away from records read earlier in the session', async () => {
    const session = sharedSession()
    const svc = service(session)

    await svc.read({
      tenantId: 'tenant-1',
      requestedBy: '55555555-5555-4555-8555-555555555555',
      toolBrokerSessionId: SESSION,
      intent: {
        operation: 'read',
        provider: 'moco',
        entity: 'invoice',
        mode: 'latest_n',
        count: 1,
        result_level: 'preview',
      },
    })
    expect(expandGuardAccepts(session.state, 'moco:invoice:8249579')).toBe(true)

    await svc.read({
      tenantId: 'tenant-1',
      requestedBy: '55555555-5555-4555-8555-555555555555',
      toolBrokerSessionId: SESSION,
      intent: {
        operation: 'read',
        capability_id: SARA_TASK_RETRIEVAL_CAPABILITY_ID,
        capability_version: SARA_TASK_RETRIEVAL_CAPABILITY_VERSION,
        provider: SARA_INTERNAL_PROVIDER,
        entity: SARA_TASK_RETRIEVAL_ENTITY,
        mode: 'search',
        query: 'characterization',
        count: 1,
        result_level: 'preview',
      },
    })

    expect(expandGuardAccepts(session.state, 'moco:invoice:8249579')).toBe(true)
    expect(session.state.matched).toBeUndefined()
  })

  it('an internal read contributes no `matched` write at all', async () => {
    const session = sharedSession()
    await service(session).read({
      tenantId: 'tenant-1',
      requestedBy: '55555555-5555-4555-8555-555555555555',
      toolBrokerSessionId: SESSION,
      intent: {
        operation: 'read',
        capability_id: SARA_TASK_RETRIEVAL_CAPABILITY_ID,
        capability_version: SARA_TASK_RETRIEVAL_CAPABILITY_VERSION,
        provider: SARA_INTERNAL_PROVIDER,
        entity: SARA_TASK_RETRIEVAL_ENTITY,
        mode: 'search',
        query: 'characterization',
        count: 1,
        result_level: 'preview',
      },
    })

    expect(session.matchedWrites.filter(Boolean)).toEqual([])
    expect(session.state.matched).toBeUndefined()
  })
})


describe('a session that cannot take the result', () => {
  const input = { tenantId: 'tenant', toolBrokerSessionId: 'session', agentSessionRunId: 'run' }
  const refusing = () => {
    const service = Object.create(ToolBrokerService.prototype) as any
    service.sessions = { attachBrokerRun: vi.fn(async () => { throw new Error('session is closed') }) }
    return service
  }

  it('does not take a completed read away from the caller', async () => {
    const service = refusing()
    await expect(service.attachSessionResult({ input, run: { id: 'broker' }, adapter: { provider: 'sara.internal' },
      intent: { result_level: 'preview' }, output: { capability: { id: 'read', version: '1' }, suggested_sources: [],
        result: { records: [], status: 'completed', coverage: {} } }, statePatch: {} })).resolves.toBeUndefined()
    expect(service.sessions.attachBrokerRun).toHaveBeenCalledTimes(1)
  })

  it('does not replace the failure of the read', async () => {
    const service = refusing()
    await expect(service.releaseFailedSession({ input, runId: 'broker', cancelled: false,
      payload: { code: 'ORIGINAL_PROVIDER_ERROR' } })).resolves.toBeUndefined()
    expect(service.sessions.attachBrokerRun).toHaveBeenCalledTimes(1)
  })
})
