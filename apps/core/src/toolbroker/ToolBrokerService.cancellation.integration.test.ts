import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { UconnectorConnection, UconnectorResource } from '../services/uconnector/types'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { createTestDb } from '../tests/heartbeat/test-fixtures'
import { BrokerRunAbortRegistry } from './BrokerRunAbortRegistry'
import { ToolBrokerRunService, type CreateToolBrokerRunInput } from './ToolBrokerRunService'
import { ToolBrokerService } from './ToolBrokerService'

const tenantId = randomUUID()
const connectionId = randomUUID()
const resourceId = randomUUID()
const db = createTestDb()
const persistentRuns = new ToolBrokerRunService(db as any)

function withTenant<T>(fn: () => Promise<T>): Promise<T> {
  return runWithDatabaseTenantContext(
    {
      tenantId,
      userId: null,
      tenantRole: 'admin',
      isPlatformAdmin: false,
    },
    fn
  )
}

function connection(): UconnectorConnection {
  return {
    id: connectionId,
    tenant_id: tenantId,
    display_name: 'Cancellation canary MOCO',
    base_url: 'https://cancellation-canary.mocoapp.com/api/v1',
    auth_mode: 'api_key_header',
    auth_header_name: 'Authorization',
    auth_query_param_name: null,
    credential_api_key_id: 'canary-secret-ref',
    openapi_url: null,
    postman_url: null,
    docs_url: null,
    status: 'connected',
    status_message: null,
    last_tested_at: null,
    last_discovered_at: null,
    last_error_json: null,
    metadata_json: {},
    write_access: {
      enabled: false,
      revision: 0,
      enabled_at: null,
      enabled_by: null,
    },
    created_at: '2026-07-11T12:00:00.000Z',
    updated_at: '2026-07-11T12:00:00.000Z',
    hat_ids: [],
  }
}

function resource(): UconnectorResource {
  return {
    id: resourceId,
    tenant_id: tenantId,
    connection_id: connectionId,
    discovery_run_id: null,
    resource_key: 'invoices',
    display_name: 'Invoices',
    description: null,
    source_type: 'openapi',
    sample_path: '/invoices',
    operations_json: [{ method: 'GET', path: '/invoices', operation_id: 'listInvoices' }],
    schema_json: {},
    raw_json: {},
    created_at: '2026-07-11T12:00:00.000Z',
    updated_at: '2026-07-11T12:00:00.000Z',
  }
}

function graphSnapshot() {
  return {
    reference: {
      id: randomUUID(),
      schema: 'sara.toolbroker.capability-graph.v1',
      graph_hash: 'a'.repeat(64),
      manifest_hash: 'b'.repeat(64),
      source_fingerprint: 'c'.repeat(64),
      generated_at: '2026-07-11T12:00:00.000Z',
    },
    input_versions: {},
    snapshot: {
      capabilities: [
        {
          card: {
            id: 'moco.invoice.semantic',
            version: '2.0.0',
            provider: 'moco',
          },
          available: true,
          unavailable_reason: null,
          connection: {
            id: connectionId,
            display_name: 'Cancellation canary MOCO',
            base_host: 'cancellation-canary.mocoapp.com',
            status: 'connected',
          },
          resource: {
            id: resourceId,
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
            capability_id: 'moco.invoice.semantic',
            capability_version: '2.0.0',
            managed: true,
            stage: 'canary',
            execution_allowed: true,
            emergency_disabled: false,
            decision_id: 'cancellation-canary',
            reason: 'DB-backed cancellation integration test.',
          },
        },
      ],
    },
  }
}

describe('ToolBrokerService durable cancellation', () => {
  beforeAll(async () => {
    await db
      .insertInto('tenant')
      .values({ id: tenantId, name: `broker-cancel-${tenantId.slice(0, 8)}` })
      .execute()
  })

  afterAll(async () => {
    await db.deleteFrom('tenant').where('id', '=', tenantId).execute()
    await db.destroy()
  })

  it('aborts an active provider when another service requests cancellation in the database', async () => {
    let providerStarted!: () => void
    const providerStart = new Promise<void>((resolve) => {
      providerStarted = resolve
    })
    const connector = {
      listConnections: vi.fn(async () => [connection()]),
      listResources: vi.fn(async () => [resource()]),
      executeReadOperation: vi.fn(
        async (_tenant: string, _connection: string, _resource: string, input: any) => {
          providerStarted()
          return new Promise<never>((_resolve, reject) => {
            input.signal.addEventListener(
              'abort',
              () => reject(input.signal.reason ?? new Error('Provider read aborted.')),
              { once: true }
            )
          })
        }
      ),
    }
    const graph = graphSnapshot()
    const runs = {
      create: (input: CreateToolBrokerRunInput) =>
        persistentRuns.create({ ...input, capabilityGraphSnapshotId: null }),
      // Unused by this provider-path test, but the port carries it, so the override carries the
      // same snapshot pin rather than silently diverging if an internal read is ever added here.
      createOrReplay: (input: CreateToolBrokerRunInput) =>
        persistentRuns.createOrReplay({ ...input, capabilityGraphSnapshotId: null }),
      transition: persistentRuns.transition.bind(persistentRuns),
      appendEvent: persistentRuns.appendEvent.bind(persistentRuns),
      isCancellationRequested: persistentRuns.isCancellationRequested.bind(persistentRuns),
    }
    const service = new ToolBrokerService(
      db as any,
      connector as any,
      runs as any,
      undefined,
      {
        assertExecutionAllowed: vi.fn(async () => ({
          capability_id: 'moco.invoice.semantic',
          capability_version: '2.0.0',
          managed: true,
          stage: 'canary',
          execution_allowed: true,
          emergency_disabled: false,
          decision_id: 'cancellation-canary',
          reason: null,
        })),
      } as any,
      new BrokerRunAbortRegistry(),
      {
        getCurrentSnapshot: vi.fn(async () => graph),
        getSnapshotById: vi.fn(async () => graph),
      } as any,
      {
        markBrokerRunActive: vi.fn(async () => ({})),
        attachBrokerRun: vi.fn(async () => ({})),
        close: vi.fn(async () => ({})),
      } as any,
      25
    )
    const idempotencyKey = `durable-cancel:${randomUUID()}`
    const read = withTenant(() =>
      service.read({
        tenantId,
        surface: 'worker',
        idempotencyKey,
        intent: {
          operation: 'read',
          provider: 'moco',
          entity: 'invoice',
          mode: 'latest_n',
          count: 3,
          result_level: 'preview',
        },
      })
    )

    await providerStart
    const run = await withTenant(() =>
      db
        .selectFrom('tool_broker_run')
        .select(['id'])
        .where('tenant_id', '=', tenantId)
        .where('idempotency_key', '=', idempotencyKey)
        .executeTakeFirstOrThrow()
    )
    await withTenant(() => persistentRuns.requestCancellation(tenantId, run.id))

    await expect(read).rejects.toMatchObject({ code: 'CANCELLED' })
    await expect(withTenant(() => persistentRuns.get(tenantId, run.id))).resolves.toMatchObject({
      status: 'cancelled',
    })
    expect(connector.executeReadOperation).toHaveBeenCalledTimes(1)
  })
})
