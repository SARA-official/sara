import { randomUUID } from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery, type DatabaseConnection } from 'kysely'
import type { Database } from '../../../../config/database'
import { SARA_OWNER_TENANT_ID } from '../../../../config/ownerTenant'
import { withDatabaseConnectionScope, RequestConnectionProvider } from '../../../../config/database-connection-scope'
import { withDatabaseTransactionReservations, ScopedQueryExecutor } from '../../../../config/database-query-access'
import { runWithDatabaseTenantContext } from '../../../../services/DatabaseTenantContext'

const state = vi.hoisted(() => ({
  rootDb: null as unknown,
  execute: vi.fn(),
  executeParts: vi.fn(),
  scopes: vi.fn(),
  ruleChecks: [] as Array<{ sql: string; readOnly: boolean; write: boolean }>,
}))

const actorId = '10000000-0000-4000-8000-000000000001'
const actor = { tenantId: SARA_OWNER_TENANT_ID, userId: actorId, threadId: '20000000-0000-4000-8000-000000000001' }
const ruleUnitId = '30000000-0000-4000-8000-000000000001'
const agreementUnitId = '30000000-0000-4000-8000-000000000002'

vi.mock('../../../../config/database', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../config/database')>(),
  getDatabase: () => state.rootDb as never,
}))
vi.mock('../../../../services/TenantAccessService', () => ({ TenantAccessService: class {
  resolveTenantContextForRead = async ({ requestedTenantId }: { requestedTenantId: string }) => ({
    tenantId: requestedTenantId, tenantRole: 'owner', memberships: [{ tenant_id: requestedTenantId }],
  })
  resolveTenantContextFresh = this.resolveTenantContextForRead
} }))
vi.mock('../../../../services/retrieval/RetrievalGatewayService', () => ({ PreparedRetrievalBranchProvider: class {
  constructor(private readonly db: unknown) {}
  async prepareAtomicQuestionRanking() {
    // Mirrors the provider accounting boundary: the first egress step writes the attempt row.
    await (this.db as Kysely<Database>).insertInto('ai_provider_attempt' as never)
      .values({ id: randomUUID(), tenant_id: actor.tenantId, idempotency_key: randomUUID() } as never)
      .execute()
    return {
      semanticAvailable: false, limitations: [], rankingIdentity: 'offline',
      embeddingProfile: { provider: 'offline', model: 'test', dimensions: 3 },
      rank: async () => new Map<string, number>(),
      rankWithSimilarity: async () => new Map<string, { rank: number; similarity: number }>(),
      rankRelation: () => undefined,
      vectorLiteral: () => undefined,
      countSimilar: async () => ({ indexed: 0, similar: 0 }),
    }
  }
} }))
vi.mock('../../../../services/atomic-units/AtomicUnitProductionRuntime', () => ({
  getAtomicUnitProductionRuntime: () => ({ contextRead: { execute: state.execute, executeParts: state.executeParts } }),
}))
vi.mock('../../../../db/repositories/atomicUnitContext', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../db/repositories/atomicUnitContext')>(),
  readAtomicPrimaryScopesPage: state.scopes,
}))

import { loadChatMemoryRuleContext, unavailableChatMemorySources } from './ChatMemoryRuleContext'
import { buildChatMemoryContextBlock } from './chatMemoryContextBlock'
import { activeUserResponseInstructions, renderActiveUserResponseInstructionTail } from '../../../../services/atomic-units/KnowledgePreferenceService'
import { renderChatMemoryForModel } from './chatMemoryModelView'
import '../../../../services/read-adapters/KnowledgeAtomicReadGateway'
import '../../../../services/read-adapters/DevelopmentKnowledgeBeforeAction'

type FakeConnection = DatabaseConnection & {
  id: number
  readOnly: boolean
  inTransaction: boolean
  aborted: boolean
}

function fakeDatabase(queries: Array<{ sql: string; connection: number; readOnly: boolean }>) {
  let nextConnection = 1
  const connections: FakeConnection[] = []
  const threadRow = {
    title: 'Owner chat', category: null, context_type: null, context_id: null,
    owner_user_id: actor.userId, visibility: 'private',
    id: '40000000-4000-4000-8000-000000000001', object_type: 'user', object_id: actor.userId,
  }
  const driver = {
    async init() {},
    async acquireConnection() {
      const connection: FakeConnection = {
        id: nextConnection++, readOnly: false, inTransaction: false, aborted: false,
        async executeQuery<R>(compiled: CompiledQuery): Promise<{ rows: R[] }> {
          const text = compiled.sql.trim()
          const write = /^(?:insert|update|delete|merge|create|alter|drop|truncate)\b/iu.test(text)
          queries.push({ sql: text, connection: connection.id, readOnly: connection.readOnly })
          if (write) {
            state.ruleChecks.push({ sql: text, readOnly: connection.readOnly, write })
          }
          if (connection.aborted && !/^(?:rollback|commit)\b/iu.test(text)) {
            throw new Error('current transaction is aborted, commands ignored until end of transaction block')
          }
          if (write && connection.readOnly) {
            connection.aborted = true
            throw Object.assign(new Error(text.startsWith('insert into "ai_provider_attempt"')
              ? 'cannot execute INSERT in a read-only transaction'
              : 'cannot execute write in a read-only transaction'), { code: '25006' })
          }
          if (/^rollback to savepoint\b/iu.test(text)) { connection.aborted = false; return { rows: [] as R[] } }
          if (/^(?:savepoint|release savepoint)\b/iu.test(text)) return { rows: [] as R[] }
          if (text.includes('from "chat_threads" as "thread"') && text.includes('as "subject"')) return { rows: [threadRow] as R[] }
          if (text.includes('AS applied_scope')) return { rows: [{ mode: 'scalar', ids: '{}', edges: 'non_dev' }] as R[] }
          if (text.includes('"scope_type", "scope_id"')) {
            const ids = compiled.parameters.flatMap(parameter => Array.isArray(parameter) ? parameter : [parameter])
              .filter((value): value is string => typeof value === 'string' && /^[0-9a-f-]{36}$/iu.test(value))
            return { rows: [...new Set(ids)].map(unit_id => ({ unit_id, scope_type: 'user', scope_id: actor.userId })) as R[] }
          }
          if (text.includes("current_setting('enable_indexscan')")) return { rows: [{ index_scan: 'on', random_page_cost: '1.1' }] as R[] }
          return { rows: [] as R[] }
        },
        async *streamQuery() { yield* [] },
      } as unknown as FakeConnection
      connections.push(connection)
      return connection
    },
    async releaseConnection() {},
    async beginTransaction(connection: FakeConnection, settings: { accessMode?: string }) {
      connection.inTransaction = true
      connection.readOnly = settings.accessMode === 'read only'
      queries.push({ sql: `begin (${settings.accessMode ?? 'read write'})`, connection: connection.id, readOnly: connection.readOnly })
    },
    async commitTransaction(connection: FakeConnection) {
      connection.inTransaction = false; connection.readOnly = false; connection.aborted = false
    },
    async rollbackTransaction(connection: FakeConnection) {
      connection.inTransaction = false; connection.readOnly = false; connection.aborted = false
    },
    async savepoint() {}, async rollbackToSavepoint() {}, async releaseSavepoint() {}, async destroy() {},
  }
  const config = { dialect: {
    createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: (db: Kysely<any>) => new PostgresIntrospector(db),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  } }
  const root = new Kysely<any>(config)
  const provider = root.getExecutor()
  const db = withDatabaseTransactionReservations(new Kysely<Database>({
    config, dialect: config.dialect, driver: driver as never,
    executor: new ScopedQueryExecutor(provider.withConnectionProvider(new RequestConnectionProvider(provider))),
  }))
  return { db, driver, connections, queries, threadRow }
}

const unit = (id: string, label: string, value: string) => ({
  assertion: {
    unit_id: id, label_key: label, label_schema_version: 3,
    assessment: { authority_class: 'user_confirmed' },
    observed_at: '2026-12-01T00:00:00Z', value: { type: 'string', value }, lineage: { sources: [] },
  },
  head: { exposure_state: 'active' },
})

describe('memory rule read inside a read-only snapshot', () => {
  beforeEach(() => {
    state.ruleChecks.length = 0
    state.execute.mockReset()
    state.executeParts.mockReset()
    state.scopes.mockReset()
    state.scopes.mockResolvedValue({ rows: [
      { unit_id: ruleUnitId, scope_type: 'user', scope_id: actor.userId },
      { unit_id: agreementUnitId, scope_type: 'user', scope_id: actor.userId },
    ], next: null })
  })

  it('loads rules and agreements without writing the provider attempt to the READ ONLY transaction', async () => {
    const queries: Array<{ sql: string; connection: number; readOnly: boolean }> = []
    const fixture = fakeDatabase(queries)
    state.rootDb = fixture.db
    state.execute.mockImplementation(async (input: { label_keys: string[]; object_ref_id: string }) => {
      const label = input.label_keys[0]
      const units = label === 'chat.stable_constraint' ? [unit(ruleUnitId, label, 'Reply in German.')]
        : label === 'chat.confirmed_decision' ? [unit(agreementUnitId, label, 'We ship on Friday.')] : []
      return { context: { schema: 'sara.atomic-context-result.v2', status: 'success',
        current: { units: input.object_ref_id === '40000000-4000-4000-8000-000000000001' ? units : [] },
        omitted_count: 0, limitations: [], coverage: { limitations: [], continuation_available: false } } }
    })
    state.executeParts.mockImplementation(async ({ parts, ...input }: { parts: Record<string, string[]> } & Record<string, unknown>) =>
      Object.fromEntries(await Promise.all(Object.entries(parts).map(async ([part, label_keys]) =>
        [part, await state.execute({ ...input, label_keys })]))))

    vi.stubEnv('SARA_KNOWLEDGE_DOOR_ACTOR_USER_ID', actor.userId)
    try {
      const result = await runWithDatabaseTenantContext(actor, () =>
        withDatabaseConnectionScope(async () => loadChatMemoryRuleContext(fixture.db, actor, {
          message: 'Harness', turnId: 'turn-1', includeWorkingState: true,
        }), { maxConnectionsPerProvider: 1 }))
      // A read-only transaction must never see the provider attempt INSERT.
      expect(state.ruleChecks.filter(check => check.write && check.readOnly)).toEqual([])
      const attempts = queries.filter(query => query.sql.startsWith('insert into "ai_provider_attempt"'))
      expect(attempts).toHaveLength(1)
      expect(attempts[0]!.readOnly).toBe(false)
      expect(result.rules.map(row => row.assertion.unit_id)).toContain(ruleUnitId)
      expect(result.working_state.units.map(row => row.assertion.unit_id)).toContain(agreementUnitId)
    } finally {
      vi.unstubAllEnvs()
      await fixture.db.destroy()
    }
  })

  it('shows the rejected rule reader reason instead of 0 known for rules and agreements', () => {
    const preferenceValue = { complete: true, omitted_count: 0, limitations: [], preferences: [], weekly_priorities: [] }
    const loaded = {
      actor: { tenantId: actor.tenantId, userId: actor.userId },
      targetReadable: true as const,
      preferences: { status: 'fulfilled' as const, value: preferenceValue },
      workingNotes: { status: 'fulfilled' as const, value: { notes: [] } },
      rules: { status: 'rejected' as const, reason: Object.assign(
        new Error('cannot execute INSERT in a read-only transaction'), { code: '25006' }) },
      searchLocale: { status: 'rejected' as const, reason: new Error('SEARCH_LOCALE_UNAVAILABLE') },
      memorySources: unavailableChatMemorySources,
      topics: undefined,
      toolAttempts: { status: 'unavailable' as const, returned_count: 0, examined_count: null,
        total_count: null, complete: false, continue: null, records: [] },
      origin_filtered: { test: 0, planner: 0, development: 0 },
      owner_scope_not_loaded: { facts: 0, rules: 0, conventions: 0 },
      activeUserResponseInstructions,
      renderActiveUserResponseInstructionTail,
    }
    const { text } = buildChatMemoryContextBlock(loaded as never, {
      source: { tenant_id: actor.tenantId, actor_user_id: actor.userId, thread_id: actor.threadId,
        turn_id: 'turn-1', source_message_id: 'message-1' },
    })
    const view = renderChatMemoryForModel(text, { handles: false })
    expect(view).toContain('rules: Not checked (reader unavailable; read only sql transaction)')
    expect(view).toContain('agreements: Not checked (reader unavailable; read only sql transaction)')
    expect(view).not.toContain('reader unavailable; 0 entries loaded, 0 known')
    expect(view).not.toMatch(/rules \| 0 shown, 0 known/)
  })
})
