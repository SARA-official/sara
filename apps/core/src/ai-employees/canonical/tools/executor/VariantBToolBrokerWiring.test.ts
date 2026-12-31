import { attachAutoSourcesToChatPayload } from '../../runtime/chatSourceAttachment'
import { executeCanonicalAgentEvidenceResearchTool } from './evidenceResearchTools'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'

vi.mock('../../../../services/CalDavClient', () => ({
  CalDavClient: class CalDavClient {},
  CalDavError: class CalDavError extends Error {},
}))
vi.mock('../../../../services/CalDavCalendarSync', () => ({
  CalDavCalendarSync: class CalDavCalendarSync {},
}))
vi.mock('ajv-formats', () => ({ default: () => undefined }))
vi.mock('pg', () => {
  class Pool {
    async query() { return { rows: [] } }
    async end() { return undefined }
    on() { return this }
    connect() { return Promise.resolve({ query: async () => ({ rows: [] }), release: () => undefined }) }
  }
  const types = { getTypeParser: () => (value: unknown) => value,
    builtins: { DATE: 1082, TIMESTAMP: 1114, TIMESTAMPTZ: 1184 } }
  return { default: { Pool, types }, Pool, types }
})
vi.mock('../../../../config/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../config/database')>()
  const { Kysely, DummyDriver, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } = await import('kysely')
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({
    executeQuery: async () => ({ rows: [] }),
  }) as never
  const inert = new Kysely<any>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (db: any) => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { ...actual, getDatabase: () => inert }
})
const brokerRead = vi.hoisted(() => vi.fn())
const brokerReadMany = vi.hoisted(() => vi.fn())
const brokerReadiness = vi.hoisted(() => vi.fn())
const brokerHarnessReadiness = vi.hoisted(() => vi.fn())
const sessionStartOrReuse = vi.hoisted(() => vi.fn())
const sessionClose = vi.hoisted(() => vi.fn())
const graphCurrentSnapshot = vi.hoisted(() => vi.fn())
const graphSnapshotById = vi.hoisted(() => vi.fn())
const evidenceResearch = vi.hoisted(() => vi.fn())
const rolloutAssert = vi.hoisted(() => vi.fn())
const youtubeExecute = vi.hoisted(() => vi.fn())
const youtubeStart = vi.hoisted(() => vi.fn())

vi.mock('../../../../youtube/host/BrokerService', () => ({
  YouTubeBrokerService: class YouTubeBrokerService { start = youtubeStart },
}))

vi.mock('../../../../toolbroker/ToolBrokerService', () => ({
  ToolBrokerService: class ToolBrokerService {
    read = brokerRead
    readMany = brokerReadMany
  },
}))

vi.mock('../../../../toolbroker/EvidenceResearchBrokerService', () => ({
  EvidenceResearchBrokerService: class EvidenceResearchBrokerService {
    research = evidenceResearch
  },
}))

vi.mock('../../../../youtube/host/BrokerTool', () => ({
  executeYouTubeTool: youtubeExecute,
}))

vi.mock('../../../../toolbroker/rollout/ToolBrokerRolloutService', () => ({
  ToolBrokerRolloutService: class ToolBrokerRolloutService {
    static forTurn() { return new ToolBrokerRolloutService() }
    assertExecutionAllowed = rolloutAssert
  },
}))

vi.mock('../../../../toolbroker/runtime', () => ({
  getToolBrokerConnectorReadiness: brokerReadiness,
  getToolBrokerHarnessReadiness: brokerHarnessReadiness,
}))

vi.mock('../../../../toolbroker/ToolBrokerSessionService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../toolbroker/ToolBrokerSessionService')>()),
  ToolBrokerSessionService: class ToolBrokerSessionService {
    startOrReuse = sessionStartOrReuse
    close = sessionClose
  },
}))

vi.mock(
  '../../../../toolbroker/capabilities/CapabilityGraphSnapshotService',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('../../../../toolbroker/capabilities/CapabilityGraphSnapshotService')
    >()),
    CapabilityGraphSnapshotService: class CapabilityGraphSnapshotService {
      getCurrentSnapshot = graphCurrentSnapshot
      getSnapshotById = graphSnapshotById
    },
  })
)

import { env } from '../../../../config/env'
import {
  compareEmailQueryDimensions,
  type EmailQueryDimensionsV1,
} from '../../../../services/read-adapters/ReadAdapter'
import {
  replayStoredToolBrokerError,
  ToolBrokerError,
} from '../../../../toolbroker/errors/ToolBrokerError'
import {
  EVIDENCE_RESEARCH_CHILD_CAPABILITY_GRAPH_REF_TYPE,
  EVIDENCE_RESEARCH_CHILD_CAPABILITY_ID,
  EVIDENCE_RESEARCH_CHILD_CAPABILITY_VERSION,
  EVIDENCE_RESEARCH_CHILD_SELECTOR_REF,
  EVIDENCE_RESEARCH_CHILD_SOURCE_TURN_REF_TYPE,
} from '../../subprocess/contracts'
import { enforceRegisteredCanonicalAgentToolResultBudget } from '../../runtime/toolResultBudget'
import { buildRecoveryDiagnostic, parseToolResultError } from '../../runtime/loopToolSupport'
import { withStepTimings } from '../../runtime/stepTimings'
import { metadataMap } from '../metadata'
import { executeCanonicalAgentTool } from './index'
import { executeCanonicalAgentToolBrokerTool, executorErrorCode, formatToolBrokerError } from './toolBrokerTools'

const tenantId = '11111111-1111-4111-8111-111111111111'
const agentId = '22222222-2222-4222-8222-222222222222'
const userId = '33333333-3333-4333-8333-333333333333'
const chatRuntime = {
  sessionId: '77777777-7777-4777-8777-777777777777',
  runId: '88888888-8888-4888-8888-888888888888',
  chatThreadId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  chatTurnId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  capabilityGraphSnapshotId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  sourceMessageId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
}

/** A `selectFrom(table)` chain that resolves to `result` regardless of the `select`/`selectAll`/
 * `where` calls made on it -- enough to stand in for both the `tool_broker_session` row lookup
 * and the tenant-thread mail gate's `chat_threads` visibility lookup. */
function fakeQuery(result: unknown) {
  const builder: any = {
    innerJoin: () => builder,
    select: () => builder,
    selectAll: () => builder,
    where: () => builder,
    executeTakeFirst: async () => result,
  }
  return builder
}

/** Minimal multi-table `ctx.db` fake for tests that reach the tenant-thread mail gate's
 * `chat_threads` lookup, optionally alongside another table (`connected_result_read`'s own
 * `tool_broker_session` row). Defaults to a private thread so a test that only cares about
 * a different assertion is unaffected by the gate. */
function chatThreadDb(
  visibility: 'private' | 'tenant' | null = 'private',
  otherTables: Record<string, unknown> = {},
  rowTenantId = tenantId
): any {
  return {
    selectFrom: (table: string) => {
      if (table === 'chat_threads') {
        let queriedTenantId: unknown
        const builder: any = {
          select: () => builder,
          where: (column: string, _operator: string, value: unknown) => {
            if (column === 'tenant_id') queriedTenantId = value
            return builder
          },
          executeTakeFirst: async () =>
            visibility && queriedTenantId === rowTenantId ? { visibility } : undefined,
        }
        return builder
      }
      if (table in otherTables) return fakeQuery(otherTables[table])
      throw new Error(`unexpected selectFrom(${table})`)
    },
  }
}

import { env } from '../../../../config/env'
import { runWithDatabaseTenantContext } from '../../../../services/DatabaseTenantContext'
import {
  beginVariantBPrewarm,
  evictVariantBPrewarm,
  markVariantBPrewarmStale,
  releaseVariantBPrewarm,
  resetVariantBPrewarmRegistry,
  variantBPrewarmKey,
} from '../../runtime/variantB/prewarm'

function variantDb() {
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({
    // Empty, inert database for this unit-level executor test; the Broker service itself is mocked.
    executeQuery: async () => ({ rows: [] }),
  }) as never
  return new Kysely<any>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (db: any) => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
}

function variantKey() {
  return variantBPrewarmKey({ tenantId, threadId: chatRuntime.chatThreadId, turnId: chatRuntime.chatTurnId })
}

function variantBrokerPage() {
  return {
    broker_run_id: '44444444-4444-4444-8444-444444444444',
    trace_id: '55555555-5555-4555-8555-555555555555',
    capability: { id: 'workspace.read', version: '1.0.0' },
    result: {
      status: 'success',
      records: [{ ref: 'atomic_unit:rule-a', label: 'chat.stable_constraint', text: 'RULE_BODY_A' }],
      read_adapter_meta: {
        query_shape: 'knowledge.atomic_search',
        source_refs: ['atomic_unit:rule-a'],
        limitations: [],
        authority: { entity: 'atomic_unit', source_of_truth: 'atomic_unit_head', tenant_scoped: true,
          read_path: 'canonical_domain_service' },
        coverage: { examined_count: 1, returned_count: 1, has_more: false, predicate_exhausted: true,
          negative_claims_allowed: false, status: 'complete', complete_for_request: true },
        continuation: { supported: true, token: null },
      },
    },
  }
}

describe('Variant B real ToolBroker executor arm wiring (no provider network)', () => {
  beforeEach(() => {
    env.TOOL_BROKER_ENABLED = true
    env.TOOL_BROKER_CONNECTOR_READS_ENABLED = true
    brokerRead.mockReset()
    rolloutAssert.mockReset()
    brokerReadiness.mockReset()
    brokerHarnessReadiness.mockReset()
    sessionStartOrReuse.mockReset()
    graphCurrentSnapshot.mockReset()
    brokerReadiness.mockResolvedValue({ feature_enabled: true, schema_ready: true, ready: true })
    brokerHarnessReadiness.mockResolvedValue({ feature_enabled: true, shadow_enabled: false, schema_ready: true, ready: true })
    sessionStartOrReuse.mockResolvedValue({ session: { id: '99999999-9999-4999-8999-999999999999' }, reused: false })
    const snapshot = { reference: { id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee' },
      snapshot: { capabilities: [], connector_catalog: [] } }
    graphCurrentSnapshot.mockResolvedValue(snapshot)
    rolloutAssert.mockResolvedValue({ execution_allowed: true })
    brokerRead.mockResolvedValue(variantBrokerPage())
    resetVariantBPrewarmRegistry()
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    resetVariantBPrewarmRegistry()
  })

  async function toolCall(armUser: string) {
    return executeCanonicalAgentToolBrokerTool({
      input: { tenantId, agentId, userId: armUser, toolName: 'workspace_read',
        payload: { domain: 'knowledge', read_mode: 'search', answer_contract: 'research',
          question: 'Welche Regel gilt?', count: 2 },
        runtime: { ...chatRuntime } },
      db: variantDb() as any,
      parsed: { success: true, data: { domain: 'knowledge', read_mode: 'search', answer_contract: 'research',
        question: 'Welche Regel gilt?', count: 2 } } as any,
    })
  }

  it('arm B returns explicit preparing while prewarm runs, then uses the canonical reader once ready', async () => {
    vi.stubEnv('VARIANT_B_TEST_USER_ARMS', `${userId}=B`)
    const key = variantKey()
    let release!: (value: any) => void
    const warm = new Promise<any>(resolve => { release = resolve })
    const prewarm = beginVariantBPrewarm({ key, load: () => warm })
    try {
      await runWithDatabaseTenantContext({ tenantId, userId, tenantRole: 'user', isPlatformAdmin: false }, async () => {
        const preparing = JSON.parse((await toolCall(userId))!)
        expect(preparing).toMatchObject({ status: 'preparing', records: [], variant_b_on_demand_gate: true })
        expect(preparing.retry.afterMs).toBeGreaterThan(0)
        expect(preparing.coverage.absenceClaimAllowed).toBe(false)
        expect(brokerRead).not.toHaveBeenCalled()
        release({
          state: 'ready', revision: 'rev-ready', digest: 'digest-ready',
          admission: { reader: 'canonical_chat_memory_read',
            readerInput: { tenantId, userId, threadId: chatRuntime.chatThreadId, turnId: chatRuntime.chatTurnId },
            barriers: ['rls_tenant', 's83', 'noai', 'visibility', 'source', 'deleted', 'trash', 'role'],
            revision: 'rev-ready' },
          objects: [],
        })
        await prewarm
        const ready = JSON.parse((await toolCall(userId))!)
        expect(brokerRead).toHaveBeenCalledOnce()
        expect(ready).toMatchObject({ result: { records: [{ ref: 'atomic_unit:rule-a' }] } })
      })
    } finally {
      releaseVariantBPrewarm(key)
    }
  })

  it('arm C, owner A and an unknown arm bypass the gate and use the canonical reader', async () => {
    const ownerId = '99999999-9999-4999-8999-999999999999'
    vi.stubEnv('VARIANT_B_TEST_USER_ARMS', `${userId}=C,${ownerId}=B,unknown-user=Z`)
    await runWithDatabaseTenantContext({ tenantId, userId, tenantRole: 'user', isPlatformAdmin: false }, async () => {
      const c = JSON.parse((await toolCall(userId))!)
      expect(c).toMatchObject({ result: { records: [{ ref: 'atomic_unit:rule-a' }] } })
    })
    await runWithDatabaseTenantContext({ tenantId, userId: ownerId, tenantRole: 'admin', isPlatformAdmin: false }, async () => {
      const owner = JSON.parse((await toolCall(ownerId))!)
      expect(owner).toMatchObject({ result: { records: [{ ref: 'atomic_unit:rule-a' }] } })
    })
    await runWithDatabaseTenantContext({ tenantId, userId: 'unknown-user', tenantRole: 'user', isPlatformAdmin: false }, async () => {
      const unknown = JSON.parse((await toolCall('unknown-user'))!)
      expect(unknown).toMatchObject({ result: { records: [{ ref: 'atomic_unit:rule-a' }] } })
    })
    expect(brokerRead).toHaveBeenCalledTimes(3)
  })

  it('arm B stale, evict and outage stay explicit without an empty canonical fallback', async () => {
    vi.stubEnv('VARIANT_B_TEST_USER_ARMS', `${userId}=B`)
    const key = variantKey()
    await runWithDatabaseTenantContext({ tenantId, userId, tenantRole: 'user', isPlatformAdmin: false }, async () => {
      await beginVariantBPrewarm({ key, load: async () => ({ state: 'ready', revision: 'r', digest: 'd', objects: [] }) })
      markVariantBPrewarmStale(key)
      expect(JSON.parse((await toolCall(userId))!)).toMatchObject({ status: 'stale', records: [], variant_b_on_demand_gate: true })
      evictVariantBPrewarm(key)
      expect(JSON.parse((await toolCall(userId))!)).toMatchObject({ status: 'evicted', records: [], variant_b_on_demand_gate: true })
      resetVariantBPrewarmRegistry()
      await beginVariantBPrewarm({ key, load: async () => { throw new Error('prewarm store unavailable') } })
      const outage = JSON.parse((await toolCall(userId))!)
      expect(outage).toMatchObject({ status: 'outage', records: [], variant_b_on_demand_gate: true })
      expect(outage.error).toMatchObject({ visible: true })
    })
    expect(brokerRead).not.toHaveBeenCalled()
  })
})
