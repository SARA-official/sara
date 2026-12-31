import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sql } from 'kysely'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { executeCanonicalAgentTool } from '../../ai-employees/canonical/tools/executor'
import { closeDatabase } from '../../config/database'
import { env } from '../../config/env'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import { UniversalConnectorHttpClient } from '../../services/uconnector/UniversalConnectorHttpClient'
import { UniversalConnectorService } from '../../services/uconnector/UniversalConnectorService'
import { ToolBrokerService } from '../../toolbroker/ToolBrokerService'
import { awaitPendingCapabilityGraphPersists } from '../../toolbroker/capabilities/CapabilityGraphSnapshotService'
import type { ToolBrokerIntent } from '../../toolbroker/types'
import { createTenantContextTestDb, createTestDb, ensureTenant } from '../heartbeat/test-fixtures'

const admin = createTestDb()
const runtimeDb = createTenantContextTestDb()
const legacy = new UniversalConnectorService(runtimeDb)
const tenantId = randomUUID()
const otherTenantId = randomUUID()
const userId = randomUUID()
const agentId = randomUUID()
const keyDirectory = mkdtempSync(join(tmpdir(), 'connector-parity-'))
const keyPath = join(keyDirectory, 'keyring.json')
const featureState = {
  TOOL_BROKER_ENABLED: env.TOOL_BROKER_ENABLED,
  TOOL_BROKER_CONNECTOR_READS_ENABLED: env.TOOL_BROKER_CONNECTOR_READS_ENABLED,
  TOOL_BROKER_SESSIONS_ENABLED: env.TOOL_BROKER_SESSIONS_ENABLED,
  CHAT_TOOL_INTENT_RESOLVER_ENABLED: env.CHAT_TOOL_INTENT_RESOLVER_ENABLED,
  CANONICAL_AGENT_CONTEXT_BUILDER_V2_ENABLED: env.CANONICAL_AGENT_CONTEXT_BUILDER_V2_ENABLED,
}
let connectionId: string
let authenticatedStatus = 200
let cancelProviderRead: (() => void) | null = null
const providerRequests: Array<{ path: string; authenticated: boolean }> = []

function withTenant<T>(fn: () => T, activeTenant = tenantId): T {
  return runWithDatabaseTenantContext(
    { tenantId: activeTenant, userId, tenantRole: 'admin', isPlatformAdmin: false },
    fn
  )
}

function intent(entity: 'contact' | 'interaction'): ToolBrokerIntent {
  return {
    operation: 'read',
    provider: 'pipedrive',
    entity,
    mode: 'search',
    query: 'Ada',
    connection_id: connectionId,
    count: 2,
    coverage_goal: 'exhaustive',
    result_level: 'preview',
  }
}

async function producerContext() {
  const sessionId = randomUUID()
  const runId = randomUUID()
  const chatThreadId = randomUUID()
  const chatTurnId = randomUUID()
  const sourceMessageId = randomUUID()
  await (admin as any)
    .insertInto('chat_threads')
    .values({
      id: chatThreadId,
      tenant_id: tenantId,
      owner_user_id: userId,
      visibility: 'private',
    })
    .execute()
  await (admin as any)
    .insertInto('chat_messages')
    .values({
      id: sourceMessageId,
      thread_id: chatThreadId,
      role: 'user',
      content: 'Find Ada in Pipedrive.',
    })
    .execute()
  await (admin as any)
    .insertInto('agent_session')
    .values({
      id: sessionId,
      tenant_id: tenantId,
      agent_id: agentId,
      session_type: 'chat',
      source_entity_type: 'chat_thread',
      source_entity_id: chatThreadId,
    })
    .execute()
  await (admin as any)
    .insertInto('chat_turn')
    .values({
      id: chatTurnId,
      tenant_id: tenantId,
      thread_id: chatThreadId,
      user_message_id: sourceMessageId,
      requested_by_user_id: userId,
      agent_id: agentId,
      agent_session_id: sessionId,
      status: 'running',
    })
    .execute()
  await (admin as any)
    .insertInto('agent_session_run')
    .values({
      id: runId,
      tenant_id: tenantId,
      session_id: sessionId,
      execution_mode: 'live',
      chat_turn_id: chatTurnId,
      tool_scope_snapshot_json: {
        schema: 'canonical_agent_tool_scope_snapshot.v1',
        source_type: 'chat',
        tools: [{ name: 'connected_system_read', status: 'available' }],
        withheld_tools: [],
      },
    })
    .execute()
  await (admin as any)
    .updateTable('agent_session')
    .set({ active_run_id: runId })
    .where('tenant_id', '=', tenantId)
    .where('id', '=', sessionId)
    .execute()
  await (admin as any)
    .updateTable('chat_turn')
    .set({ active_run_id: runId })
    .where('tenant_id', '=', tenantId)
    .where('id', '=', chatTurnId)
    .execute()
  return { sessionId, runId, chatThreadId, chatTurnId, sourceMessageId }
}

async function canonicalRead(entity: 'contact' | 'interaction') {
  const runtime = await producerContext()
  const output = JSON.parse(
    await withTenant(() =>
      executeCanonicalAgentTool(
        {
          tenantId,
          userId,
          agentId,
          toolName: 'connected_system_read',
          payload: intent(entity),
          runtime,
        },
        runtimeDb
      )
    )
  )
  expect(output.error_code, JSON.stringify(output)).toBeUndefined()
  expect(output.broker_run_id).toEqual(expect.any(String))
  return { output, runtime }
}

// Preserve business records/filters/coverage, excluding per-request timestamps and trace identities.
function comparable(output: any) {
  return {
    capability: output.capability,
    sources: output.suggested_sources,
    records: output.result.records.map((record: any) => ({
      ref: record.ref,
      entity: record.entity,
      fields: record.fields,
    })),
    status: output.result.status,
    coverage: output.result.coverage,
    warnings: output.result.warnings,
  }
}

describe('neutral connector gateway in the canonical Chat producer on Schema V1', () => {
  beforeAll(async () => {
    // Disposable synthetic encryption material; no product credential or runtime configuration.
    writeFileSync(
      keyPath,
      JSON.stringify({ active: 'parity', keys: { parity: randomBytes(32).toString('hex') } }),
      { mode: 0o600 }
    )
    vi.stubEnv('API_KEY_ENCRYPTION_KEYRING_FILE', keyPath)
    Object.assign(env, {
      TOOL_BROKER_ENABLED: true,
      TOOL_BROKER_CONNECTOR_READS_ENABLED: true,
      TOOL_BROKER_SESSIONS_ENABLED: true,
      CHAT_TOOL_INTENT_RESOLVER_ENABLED: true,
      CANONICAL_AGENT_CONTEXT_BUILDER_V2_ENABLED: true,
    })
    await ensureTenant(admin, tenantId)
    await ensureTenant(admin, otherTenantId)
    await sql`insert into auth.users (id) values (${userId})`.execute(admin)
    await (admin as any)
      .insertInto('user_profiles')
      .values({
        id: userId,
        user_id: userId,
        email: 'connector-parity@example.invalid',
        tenant_id: tenantId,
        role: 'admin',
      })
      .execute()
    await (admin as any)
      .insertInto('user_roles')
      .values({ user_id: userId, tenant_id: tenantId, role: 'admin' })
      .execute()
    await (admin as any)
      .insertInto('agent')
      .values({
        id: agentId,
        tenant_id: tenantId,
        name: 'Connector parity',
        display_name: 'Connector parity',
        agent_key: `connector-parity-${agentId}`,
        role: 'communicator',
      })
      .execute()
    const identity = await withTenant(() =>
      sql<{ role: string; tenant: string }>`
      select current_user as role, public.app_current_tenant_id()::text as tenant
    `.execute(runtimeDb)
    )
    expect(identity.rows[0]).toEqual({ role: 'sara_app', tenant: tenantId })

    // Only the provider boundary is replaced. Authorization, encrypted credentials, verification,
    // bridge, capability graph, Broker, durable run/session and replay use their production owners.
    vi.spyOn(UniversalConnectorHttpClient.prototype, 'fetchPath').mockImplementation(
      async (base, path, options = {}) => {
        const url = new URL(path.replace(/^\//, ''), `${base.replace(/\/$/, '')}/`)
        const authenticated = Boolean(options.auth?.apiKey)
        providerRequests.push({ path: `${url.pathname}${url.search}`, authenticated })
        const status = authenticated ? authenticatedStatus : 401
        cancelProviderRead?.()
        const start = Number(url.searchParams.get('start') ?? 0)
        const interaction = url.pathname.endsWith('/notes')
        const records = interaction
          ? [
              {
                id: start + 1,
                content: 'Ada parity note',
                add_time: '2026-10-01 10:00:00',
                deal_id: 10,
              },
            ]
          : [
              {
                id: start + 1,
                name: 'Ada parity contact',
                email: [{ value: 'ada@example.invalid' }],
                update_time: '2026-10-01 10:00:00',
              },
            ]
        const data =
          status === 200
            ? {
                success: true,
                data: records,
                additional_data: {
                  pagination: {
                    more_items_in_collection: start === 0,
                    next_start: start === 0 ? 1 : null,
                  },
                },
              }
            : { success: false, error: 'Synthetic provider denial' }
        return {
          ok: status === 200,
          status,
          url: url.toString(),
          contentType: 'application/json',
          bodyBytes: Buffer.byteLength(JSON.stringify(data)),
          data,
        }
      }
    )
    const connection = await withTenant(() =>
      legacy.createConnection(tenantId, userId, {
        display_name: 'Pipedrive parity fixture',
        base_url: 'https://api.pipedrive.com/v1',
        auth_mode: 'api_key_query',
        auth_query_param_name: 'api_token',
        api_key: `synthetic-parity-${randomUUID()}`,
      })
    )
    connectionId = connection.id
    for (const key of ['persons', 'notes']) {
      await (admin as any)
        .insertInto('uconnector_resource')
        .values({
          tenant_id: tenantId,
          connection_id: connectionId,
          resource_key: key,
          display_name: key,
          source_type: 'manual',
          sample_path: `/${key}`,
          operations_json: JSON.stringify([
            { method: 'GET', path: `/${key}`, operation_id: `list-${key}` },
          ]),
        })
        .execute()
    }
    expect(await withTenant(() => legacy.testConnection(tenantId, connectionId))).toMatchObject({
      ok: true,
    })
  })

  beforeEach(() => {
    providerRequests.length = 0
    authenticatedStatus = 200
    cancelProviderRead = null
  })

  afterAll(async () => {
    await awaitPendingCapabilityGraphPersists(runtimeDb)
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    Object.assign(env, featureState)
    await Promise.all([admin.destroy(), runtimeDb.destroy(), closeDatabase()])
    rmSync(keyDirectory, { recursive: true })
    // The canonical isolated lifecycle destroys all fixture rows, including append-only events.
  })

  it.each(['contact', 'interaction'] as const)(
    'preserves %s records, source, pagination, coverage and historical replay',
    async (entity) => {
      const { output, runtime } = await canonicalRead(entity)
      expect(output.capability).toMatchObject({
        id: `pipedrive.${entity}.semantic`,
        version: '1.0.0',
      })
      expect(output.result.records).toHaveLength(2)
      expect(providerRequests.filter((request) => request.authenticated)).toHaveLength(2)
      expect(providerRequests[1]?.path).toContain('start=1')

      const oldBroker = new ToolBrokerService(runtimeDb, legacy)
      const baseline = await withTenant(() =>
        oldBroker.read({
          tenantId,
          requestedBy: userId,
          agentSessionId: runtime.sessionId,
          agentSessionRunId: runtime.runId,
          toolBrokerSessionId: output.tool_broker_session_id,
          surface: 'chat',
          intent: intent(entity),
          idempotencyKey: `legacy-parity-${randomUUID()}`,
        })
      )
      expect(comparable(output)).toEqual(comparable(baseline))
      // These Pipedrive list endpoints do not apply free-text search at the provider. Exhausting
      // their pages must preserve the existing honest partial-search contract, not claim completeness.
      expect(output.result.status).toBe('partial')
      expect(output.result.coverage.negative_claims_allowed).toBe(false)

      const row = await (admin as any)
        .selectFrom('tool_broker_run')
        .selectAll()
        .where('id', '=', output.broker_run_id)
        .executeTakeFirstOrThrow()
      expect(row).toMatchObject({
        tenant_id: tenantId,
        requested_by: userId,
        surface: 'chat',
        status: 'partial',
        agent_session_run_id: runtime.runId,
      })
      expect(row.execution_snapshot_json.target.connection_id).toBe(connectionId)
      expect(row.execution_snapshot_json.source_authorization).toBeDefined()
      const callsBeforeReplay = providerRequests.length
      const replay = await withTenant(() =>
        new ToolBrokerService(runtimeDb).read({
          tenantId,
          requestedBy: userId,
          agentSessionId: runtime.sessionId,
          agentSessionRunId: runtime.runId,
          toolBrokerSessionId: output.tool_broker_session_id,
          surface: 'chat',
          intent: intent(entity),
          idempotencyKey: row.idempotency_key,
          capabilityGraphSnapshotId: row.capability_graph_snapshot_id,
        })
      )
      expect(comparable(replay)).toEqual(comparable(output))
      expect(providerRequests).toHaveLength(callsBeforeReplay)
    }
  )

  it('denies a foreign tenant before provider dispatch and revalidates source access before replay', async () => {
    const { output, runtime } = await canonicalRead('contact')
    providerRequests.length = 0
    const foreignRuntime = await producerContext()
    const foreignOutput = JSON.parse(
      await withTenant(
        () =>
          executeCanonicalAgentTool(
            {
              tenantId,
              userId,
              agentId,
              toolName: 'connected_system_read',
              payload: intent('contact'),
              runtime: foreignRuntime,
            },
            runtimeDb
          ),
        otherTenantId
      )
    )
    expect(foreignOutput.error_code, JSON.stringify(foreignOutput)).toBeDefined()
    await expect(
      withTenant(
        () =>
          legacy.executeReadOperation(tenantId, connectionId, 'persons', {
            operation: { method: 'GET', path: '/persons' },
          }),
        otherTenantId
      )
    ).rejects.toThrow()
    expect(providerRequests).toHaveLength(0)

    const row = await (admin as any)
      .selectFrom('tool_broker_run')
      .selectAll()
      .where('id', '=', output.broker_run_id)
      .executeTakeFirstOrThrow()
    await (admin as any)
      .updateTable('uconnector_connection')
      .set({ auth_stale_at: new Date(Date.now() - 1000) })
      .where('id', '=', connectionId)
      .execute()
    await expect(
      withTenant(() =>
        new ToolBrokerService(runtimeDb).read({
          tenantId,
          requestedBy: userId,
          agentSessionId: runtime.sessionId,
          agentSessionRunId: runtime.runId,
          surface: 'chat',
          intent: intent('contact'),
          idempotencyKey: row.idempotency_key,
          capabilityGraphSnapshotId: row.capability_graph_snapshot_id,
        })
      )
    ).rejects.toThrow()
    expect(providerRequests).toHaveLength(0)
    expect(await withTenant(() => legacy.testConnection(tenantId, connectionId))).toMatchObject({
      ok: true,
    })
  })

  it('denies missing credentials before provider dispatch', async () => {
    const connection = await (admin as any)
      .selectFrom('uconnector_connection')
      .select('credential_api_key_id')
      .where('id', '=', connectionId)
      .executeTakeFirstOrThrow()
    await (admin as any)
      .updateTable('uconnector_connection')
      .set({ credential_api_key_id: null })
      .where('id', '=', connectionId)
      .execute()
    try {
      const runtime = await producerContext()
      const output = JSON.parse(
        await withTenant(() =>
          executeCanonicalAgentTool(
            {
              tenantId,
              userId,
              agentId,
              toolName: 'connected_system_read',
              payload: intent('contact'),
              runtime,
            },
            runtimeDb
          )
        )
      )
      expect(output.error_code, JSON.stringify(output)).toBeDefined()
      expect(providerRequests).toHaveLength(0)
    } finally {
      await (admin as any)
        .updateTable('uconnector_connection')
        .set({ credential_api_key_id: connection.credential_api_key_id })
        .where('id', '=', connectionId)
        .execute()
    }
  })

  it.each([401, 403])(
    'preserves HTTP %s as a failed read rather than empty successful records',
    async (status) => {
      authenticatedStatus = status
      const runtime = await producerContext()
      const output = JSON.parse(
        await withTenant(() =>
          executeCanonicalAgentTool(
            {
              tenantId,
              userId,
              agentId,
              toolName: 'connected_system_read',
              payload: intent('interaction'),
              runtime,
            },
            runtimeDb
          )
        )
      )
      expect(output.error_code, JSON.stringify(output)).toBeDefined()
      expect(output.result?.records).toBeUndefined()
      const rows = await (admin as any)
        .selectFrom('tool_broker_run')
        .select(['status'])
        .where('agent_session_run_id', '=', runtime.runId)
        .execute()
      expect(rows).toEqual([{ status: 'failed' }])
      authenticatedStatus = 200
      expect(await withTenant(() => legacy.testConnection(tenantId, connectionId))).toMatchObject({
        ok: true,
      })
    }
  )

  it('does not publish a late success after cancellation at the provider boundary', async () => {
    const controller = new AbortController()
    cancelProviderRead = () => controller.abort()
    const key = `cancel-parity-${randomUUID()}`
    await expect(
      withTenant(() =>
        new ToolBrokerService(runtimeDb).read({
          tenantId,
          requestedBy: userId,
          surface: 'worker',
          serverRunLineage: { kind: 'evaluation_run', runId: randomUUID() },
          intent: intent('contact'),
          idempotencyKey: key,
          signal: controller.signal,
        })
      )
    ).rejects.toThrow()
    const row = await (admin as any)
      .selectFrom('tool_broker_run')
      .select(['status', 'result_json'])
      .where('idempotency_key', '=', key)
      .executeTakeFirstOrThrow()
    expect(row.status).toBe('cancelled')
    expect(row.result_json).toBeNull()
  })
})
