import { describe, expect, it, vi } from 'vitest'
import type { UconnectorConnection, UconnectorResource } from '../services/uconnector/types'
import { ToolBrokerService } from './ToolBrokerService'
import { ToolBrokerError } from './errors/ToolBrokerError'
import { defaultSemanticConnectorAdapters } from './adapters/SemanticConnectorAdapters'

/*
 * Characterization of `ToolBrokerService.read` BEFORE the internal execution branch exists.
 *
 * `read` serves every semantic read in the product, so the branch must be added under a recorded
 * baseline rather than a reviewed diff. These tests assert the ORDERED sequence of collaborator
 * calls, not just that each one happened: the sequence is the contract that CHAT-010 depends on
 * (the durable run row must exist before provider work starts, the session must be linked before
 * that, and the terminal transition must precede session enrichment). A set-equality assertion
 * would survive reordering the very steps that make a fault distinguishable from a decision.
 *
 * Every assertion here is mutation-proven; see docs/progress for the matrix.
 */

const MOCO_CAPABILITY = 'moco.invoice.semantic'

function adapterManifest(adapterId: string) {
  const adapter = defaultSemanticConnectorAdapters().find(
    (candidate) => candidate.adapter_id === adapterId
  )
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
    credential_revision: 7,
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

/**
 * One ordered log shared by every collaborator fake. Each fake appends BEFORE doing its work, so
 * the log records the order `read` issued the calls in, not the order they resolved in.
 */
function recorder() {
  const log: string[] = []
  return {
    log,
    note(entry: string) {
      log.push(entry)
      return entry
    },
    /** Entries for one collaborator, in order, so a focused assertion stays readable. */
    only(prefix: string) {
      return log.filter((entry) => entry.startsWith(prefix))
    },
  }
}

function recordingRuns(
  rec: ReturnType<typeof recorder>,
  existing?: { status: string; result_json?: unknown }
) {
  const state: Record<string, any> = {
    id: 'broker-run-1',
    trace_id: 'trace-1',
    status: existing?.status ?? 'created',
    result_json: existing?.result_json ?? null,
  }
  return {
    state,
    createOrReplay: vi.fn(async (input: any) => {
      rec.note(`runs.createOrReplay:${input.capabilityId}`)
      if (!existing) return { run: { ...state }, fresh: true }
      const sourceAuthorization = {
        schema: 'sara.toolbroker.source-authorization.v1',
        kind: 'source_set',
        email_scopes: [],
        connector_targets: [
          {
            connection_id: 'moco-1',
            resource_id: 'resource-invoices',
            resource_key: 'invoices',
            provider: 'moco',
            entity: 'invoice',
            capability_id: input.capabilityId,
            capability_version: input.capabilityVersion,
            adapter_id: input.adapterKey,
            adapter_version: input.adapterVersion,
            credential_api_key_id: 'secret-ref',
            credential_revision: 7,
          },
        ],
      }
      return {
        fresh: false,
        run: {
          ...state,
          requested_by: input.requestedBy ?? null,
          capability_id: input.capabilityId,
          capability_version: input.capabilityVersion,
          adapter_key: input.adapterKey,
          adapter_version: input.adapterVersion,
          normalized_schema_version: input.normalizedSchemaVersion,
          capability_graph_snapshot_id: input.capabilityGraphSnapshotId,
          intent_json: input.intent,
          idempotency_key: input.idempotencyKey,
          execution_snapshot_json: {
            ...input.executionSnapshot,
            source_authorization: sourceAuthorization,
          },
        },
      }
    }),
    create: vi.fn(async (input: any) => {
      rec.note(`runs.create:${input.capabilityId}`)
      return { ...state }
    }),
    transition: vi.fn(async (input: any) => {
      rec.note(`runs.transition:${input.to}`)
      state.status = input.to
      if (input.result !== undefined) state.result_json = input.result
      return { ...state }
    }),
    appendEvent: vi.fn(async (input: any) => {
      rec.note(`runs.appendEvent:${input.eventType}`)
      return {}
    }),
    resolvePersistedResult: vi.fn(async () => state.result_json),
    isCancellationRequested: vi.fn(async () => {
      rec.note('runs.isCancellationRequested')
      return false
    }),
  }
}

function recordingConnector(
  rec: ReturnType<typeof recorder>,
  overrides?: {
    executeReadOperation?: (...args: any[]) => Promise<any>
  }
) {
  return {
    listConnections: vi.fn(async () => {
      rec.note('connector.listConnections')
      return [connection()]
    }),
    listResources: vi.fn(async () => {
      rec.note('connector.listResources')
      return [invoicesResource()]
    }),
    getResourceActivation: vi.fn(async () => {
      rec.note('connector.getResourceActivation')
      return null
    }),
    executeReadOperation: vi.fn(async (...args: any[]) => {
      rec.note('connector.executeReadOperation')
      if (overrides?.executeReadOperation) return overrides.executeReadOperation(...args)
      return {
        response: {
          ok: true,
          status: 200,
          url: 'https://tenant.mocoapp.com/api/v1/invoices',
          body_bytes: 123,
        },
        record_count: 2,
        records: [
          { id: 1, date: '2026-07-01', identifier: 'AR-1' },
          { id: 2, date: '2026-07-02', identifier: 'AR-2' },
        ],
      }
    }),
  }
}

function recordingRollout(rec: ReturnType<typeof recorder>) {
  return {
    assertExecutionAllowed: vi.fn(
      async (_tenantId: string, capabilityId: string, version: string) => {
        rec.note(`rollout.assertExecutionAllowed:${capabilityId}`)
        return {
          capability_id: capabilityId,
          capability_version: version,
          managed: false,
          stage: null,
          execution_allowed: true,
          emergency_disabled: false,
          decision_id: null,
          reason: null,
        }
      }
    ),
  }
}

function recordingGraphs(rec: ReturnType<typeof recorder>) {
  const snapshot = {
    reference: {
      id: '11111111-1111-4111-8111-111111111111',
      schema: 'sara.toolbroker.capability-graph.v1',
      graph_hash: 'a'.repeat(64),
      manifest_hash: 'b'.repeat(64),
      source_fingerprint: 'c'.repeat(64),
      generated_at: '2026-07-10T12:00:00.000Z',
    },
    input_versions: {},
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
          resource: {
            id: 'resource-invoices',
            resource_key: 'invoices',
            display_name: 'Invoices',
          },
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
            decision_id: 'decision-1',
            reason: 'Test capability.',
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
    snapshot,
    getCurrentSnapshot: vi.fn(async () => {
      rec.note('graphs.getCurrentSnapshot')
      return snapshot
    }),
    getSnapshotById: vi.fn(async (_tenantId: string, id: string) => {
      rec.note('graphs.getSnapshotById')
      return id === snapshot.reference.id ? snapshot : null
    }),
  }
}

function recordingSessions(rec: ReturnType<typeof recorder>, options?: { markThrows?: Error }) {
  return {
    markBrokerRunActive: vi.fn(async () => {
      rec.note('sessions.markBrokerRunActive')
      if (options?.markThrows) throw options.markThrows
    }),
    attachBrokerRun: vi.fn(async (input: any) => {
      rec.note(`sessions.attachBrokerRun:${input.eventType}`)
    }),
    close: vi.fn(async (input: any) => {
      rec.note(`sessions.close:${input.status}`)
    }),
  }
}

function createService(parts: {
  connector: unknown
  runs: unknown
  rollout: unknown
  graphs: unknown
  sessions?: unknown
}) {
  return new ToolBrokerService(
    undefined as any,
    parts.connector as any,
    parts.runs as any,
    undefined,
    parts.rollout as any,
    undefined,
    parts.graphs as any,
    parts.sessions as any,
    // A poll far beyond the test lifetime keeps the durable cancellation monitor from injecting
    // nondeterministic `runs.isCancellationRequested` entries into the ordered log. The monitor's
    // own behaviour is covered by the cancellation tests in ToolBrokerService.test.ts.
    1_000_000
  )
}

function latestIntent() {
  return {
    operation: 'read',
    entity: 'invoice',
    mode: 'latest_n',
    provider: 'moco',
    count: 2,
    result_level: 'preview',
  }
}

describe('ToolBrokerService.read — dispatch characterization', () => {
  it('dispatches a provider read in one fixed collaborator order', async () => {
    const rec = recorder()
    const runs = recordingRuns(rec)
    const service = createService({
      connector: recordingConnector(rec),
      runs,
      rollout: recordingRollout(rec),
      graphs: recordingGraphs(rec),
    })

    const output = await service.read({ tenantId: 'tenant-1', intent: latestIntent() })

    expect(rec.log).toEqual([
      // The rollout gate and the capability graph are both resolved BEFORE any durable row exists,
      // so a disabled capability never leaves a run row behind.
      `rollout.assertExecutionAllowed:${MOCO_CAPABILITY}`,
      'graphs.getCurrentSnapshot',
      // CHAT-010: the durable run row is created before any provider work begins.
      `runs.createOrReplay:${MOCO_CAPABILITY}`,
      'connector.listConnections',
      'connector.listResources',
      'runs.transition:planning',
      'runs.appendEvent:capability.resolving',
      // Re-checked after planning so an emergency disable applied mid-run still blocks the read.
      `rollout.assertExecutionAllowed:${MOCO_CAPABILITY}`,
      'runs.isCancellationRequested',
      'runs.transition:waiting_for_provider',
      'runs.appendEvent:provider.read.started',
      'connector.getResourceActivation',
      'connector.executeReadOperation',
      // Third gate: an emergency disable landing while the provider was in flight discards the
      // response instead of exposing it.
      `rollout.assertExecutionAllowed:${MOCO_CAPABILITY}`,
      'runs.isCancellationRequested',
      'runs.appendEvent:provider.response.normalizing',
      // Stored bytes become publishable only after the current rollout, connection and exact
      // credential/resource leaf are revalidated.
      `rollout.assertExecutionAllowed:${MOCO_CAPABILITY}`,
      'connector.listConnections',
      'connector.listResources',
      'runs.transition:completed',
      'runs.appendEvent:broker.read.completed',
    ])
    expect(output.capability.id).toBe(MOCO_CAPABILITY)
    expect(output.broker_run_id).toBe('broker-run-1')
  })

  it('links the durable session before provider execution and enriches it after the terminal transition', async () => {
    const rec = recorder()
    const sessions = recordingSessions(rec)
    const service = createService({
      connector: recordingConnector(rec),
      runs: recordingRuns(rec),
      rollout: recordingRollout(rec),
      graphs: recordingGraphs(rec),
      sessions,
    })

    await service.read({
      tenantId: 'tenant-1',
      toolBrokerSessionId: 'session-1',
      intent: latestIntent(),
    })

    const markIndex = rec.log.indexOf('sessions.markBrokerRunActive')
    const createIndex = rec.log.indexOf(`runs.createOrReplay:${MOCO_CAPABILITY}`)
    const providerIndex = rec.log.indexOf('connector.executeReadOperation')
    const terminalIndex = rec.log.indexOf('runs.transition:completed')
    const attachIndex = rec.log.indexOf('sessions.attachBrokerRun:broker.read.completed')

    expect(markIndex).toBeGreaterThan(createIndex)
    expect(markIndex).toBeLessThan(providerIndex)
    expect(attachIndex).toBeGreaterThan(terminalIndex)
    expect(rec.only('sessions.')).toEqual([
      'sessions.markBrokerRunActive',
      'sessions.attachBrokerRun:broker.read.completed',
    ])
  })

  it('answers UNSUPPORTED_INTENT without touching the ledger, the graph, or the rollout gate', async () => {
    const rec = recorder()
    const runs = recordingRuns(rec)
    const rollout = recordingRollout(rec)
    const graphs = recordingGraphs(rec)
    const sessions = recordingSessions(rec)
    const service = createService({
      connector: recordingConnector(rec),
      runs,
      rollout,
      graphs,
      sessions,
    })

    const error = await service
      .read({
        tenantId: 'tenant-1',
        toolBrokerSessionId: 'session-1',
        intent: {
          operation: 'read',
          entity: 'email_message',
          mode: 'search',
          result_level: 'preview',
          query: 'nora gerd',
        },
      })
      .then(
        () => null,
        (thrown: unknown) => thrown
      )

    expect(error).toBeInstanceOf(ToolBrokerError)
    expect((error as ToolBrokerError).code).toBe('UNSUPPORTED_INTENT')
    expect((error as ToolBrokerError).entity).toBe('email_message')
    // This is the whole shape of the gap the internal branch closes: an intent no provider adapter
    // claims produces NO durable Broker state at all — no run row, no session linkage, not even a
    // rollout evaluation. There is nothing for CHAT-010 to point at.
    expect(rec.log).toEqual([])
    expect(runs.createOrReplay).not.toHaveBeenCalled()
    expect(rollout.assertExecutionAllowed).not.toHaveBeenCalled()
    expect(graphs.getCurrentSnapshot).not.toHaveBeenCalled()
    expect(sessions.markBrokerRunActive).not.toHaveBeenCalled()
  })

  it('returns an idempotent completed result without repeating provider work or re-transitioning', async () => {
    const rec = recorder()
    const cached = {
      broker_run_id: 'broker-run-1',
      trace_id: 'trace-1',
      capability: {},
      result: { status: 'success', records: [], coverage: {} },
      suggested_sources: [],
    }
    const runs = recordingRuns(rec, { status: 'completed', result_json: cached })
    const connector = recordingConnector(rec)
    const service = createService({
      connector,
      runs,
      rollout: recordingRollout(rec),
      graphs: recordingGraphs(rec),
    })

    const output = await service.read({ tenantId: 'tenant-1', intent: latestIntent() })

    expect(output).toBe(cached)
    expect(rec.log).toEqual([
      `rollout.assertExecutionAllowed:${MOCO_CAPABILITY}`,
      'graphs.getCurrentSnapshot',
      `runs.createOrReplay:${MOCO_CAPABILITY}`,
      `rollout.assertExecutionAllowed:${MOCO_CAPABILITY}`,
      'connector.listConnections',
      'connector.listResources',
    ])
    expect(connector.executeReadOperation).not.toHaveBeenCalled()
    expect(runs.transition).not.toHaveBeenCalled()
  })

  it('terminalizes the run and releases the session when the provider read fails', async () => {
    const rec = recorder()
    const connector = recordingConnector(rec, {
      executeReadOperation: async () => ({
        response: { ok: false, status: 500, url: 'https://tenant.mocoapp.com/api/v1/invoices' },
        record_count: 0,
        records: [],
      }),
    })
    const service = createService({
      connector,
      runs: recordingRuns(rec),
      rollout: recordingRollout(rec),
      graphs: recordingGraphs(rec),
      sessions: recordingSessions(rec),
    })

    const error = await service
      .read({ tenantId: 'tenant-1', toolBrokerSessionId: 'session-1', intent: latestIntent() })
      .then(
        () => null,
        (thrown: unknown) => thrown
      )

    expect((error as ToolBrokerError).code).toBe('PROVIDER_REQUEST_FAILED')
    // Failure order: the run row reaches `failed` BEFORE the session is told, so the durable
    // ledger is never behind the session view.
    expect(rec.log.slice(rec.log.indexOf('connector.executeReadOperation'))).toEqual([
      'connector.executeReadOperation',
      `rollout.assertExecutionAllowed:${MOCO_CAPABILITY}`,
      'runs.transition:failed',
      'runs.appendEvent:broker.read.failed',
      'sessions.attachBrokerRun:broker.read.failed',
    ])
  })

  it('terminalizes a cancelled run before provider execution and closes the session as cancelled', async () => {
    const rec = recorder()
    const connector = recordingConnector(rec)
    const runs = recordingRuns(rec)
    runs.isCancellationRequested = vi.fn(async () => {
      rec.note('runs.isCancellationRequested')
      return true
    }) as any
    const service = createService({
      connector,
      runs,
      rollout: recordingRollout(rec),
      graphs: recordingGraphs(rec),
      sessions: recordingSessions(rec),
    })

    const error = await service
      .read({ tenantId: 'tenant-1', toolBrokerSessionId: 'session-1', intent: latestIntent() })
      .then(
        () => null,
        (thrown: unknown) => thrown
      )

    expect((error as ToolBrokerError).code).toBe('CANCELLED')
    expect(connector.executeReadOperation).not.toHaveBeenCalled()
    expect(rec.log.slice(rec.log.indexOf('runs.isCancellationRequested'))).toEqual([
      'runs.isCancellationRequested',
      'runs.transition:cancelled',
      'runs.appendEvent:broker.read.cancelled',
      'sessions.close:cancelled',
    ])
  })

  it('never reaches the provider when session linkage fails, and fails the run row first', async () => {
    const rec = recorder()
    const connector = recordingConnector(rec)
    const service = createService({
      connector,
      runs: recordingRuns(rec),
      rollout: recordingRollout(rec),
      graphs: recordingGraphs(rec),
      sessions: recordingSessions(rec, { markThrows: new Error('session gone') }),
    })

    const error = await service
      .read({ tenantId: 'tenant-1', toolBrokerSessionId: 'session-1', intent: latestIntent() })
      .then(
        () => null,
        (thrown: unknown) => thrown
      )

    expect((error as ToolBrokerError).code).toBe('INVALID_EXECUTION_CONTEXT')
    expect(connector.executeReadOperation).not.toHaveBeenCalled()
    expect(rec.log).toEqual([
      `rollout.assertExecutionAllowed:${MOCO_CAPABILITY}`,
      'graphs.getCurrentSnapshot',
      `runs.createOrReplay:${MOCO_CAPABILITY}`,
      'sessions.markBrokerRunActive',
      'runs.transition:failed',
    ])
  })
})
