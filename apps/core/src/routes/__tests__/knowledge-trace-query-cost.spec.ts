/**
 * Bounded query cost for the AU5 C13 knowledge-inspection routes (gate G8, the read-path half).
 *
 * C13-a proved its *token* cost (`AtomicUnitCanonicalAgentContextInjectionService.test.ts:181`,
 * "adds no provider call" plus a persisted character budget). The two read-only inspection routes
 * touch no model at all, so their cost is a database cost, and nothing bounded it. This file does.
 *
 * The instrument is the Kysely driver itself: a scripted `DatabaseConnection` records every
 * `executeQuery` the route causes, so the count is round trips actually issued, not a re-reading of
 * the handler's source. `dbStatementCounterPlugin` (`src/config/db-statement-counter.ts`) is mounted
 * on the same instance as the second, independent witness — the product's own statement counter,
 * used here exactly as it is used to attribute chat-turn statements.
 *
 * ## The bounds, and where they come from
 *
 * **`GET /api/knowledge/traces` -> 1 statement.** `knowledge.ts:663-681` builds exactly one
 * `selectFrom('ai_retrieval_trace')` and executes it once. The page break is taken with
 * `.limit(limit + 1)` and `rows.slice(0, limit)` (`knowledge.ts:680,683`), which is why there is no
 * second `count(*)` query — the route's own comment says so, and this test is what keeps it true.
 * Each returned row is then projected by `presentKnowledgeRetrievalTrace`, a pure function whose
 * only imports are `node:crypto` and a type (`KnowledgeRetrievalTracePresentationService.ts:1-3`),
 * so per-row work never reaches the database. The bound is therefore independent of `limit`
 * (1..`KNOWLEDGE_TRACE_LIST_MAX_LIMIT`), of how many rows come back, and of how many stage results
 * each row carries.
 *
 * **`GET /api/knowledge/traces/:id` -> 1 statement.** `knowledge.ts:718-724` is a single
 * `selectAll().where(tenant).where(id).executeTakeFirst()`, projected by the same pure function.
 *
 * **`GET /api/knowledge/units/:unitId/representations` -> 4 statements, whatever the unit holds.**
 * The governed rollout decision, the tenant-bound `atomic_unit` lookup, the binding list, and one
 * batched artifact-preview read (`AtomicUnitRepresentationStore.readArtifactPreviews`). Until issue
 * 0904 the preview read was issued once per binding inside the `for` loop of
 * `inspectStoredUnitRepresentations`, so the route cost `3 + bindings`: a per-language N+1 that
 * nobody is paying today only because the `au5.representations.v1` cell is off everywhere. The
 * assertions below are equalities across 1, 3 and 25 bindings, so the N+1 cannot come back
 * unnoticed.
 *
 * The list route's *payload* cost is bounded in the same file for the same reason (issue 0900): it
 * counts the four stored stages with `jsonb_array_length` instead of fetching 299-388 KB of `jsonb`
 * per request to read four `.length`s. A statement counter cannot see that -- it is one statement
 * either way -- so what is asserted here is the compiled SQL, and the counts themselves are pinned
 * across the change in `KnowledgeRetrievalTracePresentationService.test.ts`.
 *
 * Both bounds count the *handler's* statements. `requireAuth` is replaced here so that the actor is
 * a fixture rather than a session lookup; the auth layer's own queries are shared by every route in
 * the process and are not part of what these two routes cost.
 *
 * ## What this file does not do
 *
 * It takes no wall-clock reading. A latency assertion on a host that routinely runs at load average
 * 16 is a flaky gate, not evidence; the measured latency for these routes lives in the PR body with
 * the commands that reproduce it, and this bounded-cost guard is the durable check.
 */
import Fastify from 'fastify'
import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
  type Dialect,
  type Driver,
  type QueryResult,
  type TransactionSettings,
} from 'kysely'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { describe, expect, it, vi } from 'vitest'

const harness = vi.hoisted(() => ({
  db: null as unknown,
  actor: {
    tenantId: '00000000-0000-4000-8000-000000000001',
    tenantRole: 'admin' as 'admin' | 'user',
  },
}))

vi.mock('../../config/database', () => ({
  getDatabase: () => harness.db,
}))

/**
 * Only the session lookup is faked. The capability guard below is the real
 * `requireWorkspaceAiRuntimeManage`, so a request that reaches a handler here reached it the way a
 * workspace manager does in production.
 */
vi.mock('../../middleware/auth', () => ({
  requireAuth: async (request: FastifyRequest, _reply: FastifyReply) => {
    request.tenantId = harness.actor.tenantId
    request.tenantRole = harness.actor.tenantRole
    request.isPlatformAdmin = false
    request.user = {
      id: '18dc33a9-818a-44db-ad9f-5734de4dc306',
      email: 'inspection-probe@example.invalid',
      tenant_id: harness.actor.tenantId,
      tenant_role: harness.actor.tenantRole,
      is_platform_admin: false,
    } as FastifyRequest['user']
  },
  requirePlatformAdmin: async () => {},
  setProtectedResponseNoStore: () => {},
}))

import { dbStatementCounterPlugin, measureDbStatements } from '../../config/db-statement-counter'
import {
  ATOMIC_UNIT_REPRESENTATION_EMBEDDING_INDEX_CONTRACT,
  AtomicUnitRepresentationStore,
  InMemoryAtomicUnitRepresentationPersistence,
} from '../../services/atomic-units/AtomicUnitRepresentationStore'
import { ATOMIC_UNIT_AU5_CAPABILITIES } from '../../services/atomic-units/AtomicUnitAu5Routing'
import { ATOMIC_RETRIEVAL_REPRESENTATION_OWNER_SCHEMA } from '../../services/atomic-units/AtomicUnitRetrievalRepresentationTypes'
import {
  KNOWLEDGE_TRACE_LIST_DEFAULT_LIMIT,
  KNOWLEDGE_TRACE_LIST_MAX_LIMIT,
  knowledgeRoutes,
} from '../knowledge'

/**
 * The statement budget per request, derived above from `knowledge.ts`. These are equalities, not
 * ceilings with headroom: a route that starts issuing a second round trip should fail here on the
 * first run, not once it has grown to some arbitrary tolerance.
 */
type InjectedResponse = Awaited<ReturnType<ReturnType<typeof Fastify>['inject']>>

const TRACE_LIST_STATEMENT_BUDGET = 1
const TRACE_DETAIL_STATEMENT_BUDGET = 1
/** Rollout decision + `atomic_unit` lookup + binding list + one batched preview read. */
const REPRESENTATION_STATEMENT_BUDGET = 4

class ScriptedConnection implements DatabaseConnection {
  readonly queries: CompiledQuery[] = []

  constructor(private readonly rowsForQuery: (query: CompiledQuery) => readonly unknown[]) {}

  async executeQuery<R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> {
    this.queries.push(compiledQuery)
    return { rows: [...this.rowsForQuery(compiledQuery)] as R[] }
  }

  async *streamQuery<R>(
    _compiledQuery: CompiledQuery,
    _chunkSize?: number
  ): AsyncIterableIterator<QueryResult<R>> {}
}

class ScriptedDriver implements Driver {
  constructor(readonly connection: ScriptedConnection) {}
  async init(): Promise<void> {}
  async acquireConnection(): Promise<DatabaseConnection> {
    return this.connection
  }
  async beginTransaction(
    _connection: DatabaseConnection,
    _settings: TransactionSettings
  ): Promise<void> {}
  async commitTransaction(): Promise<void> {}
  async rollbackTransaction(): Promise<void> {}
  async releaseConnection(): Promise<void> {}
  async destroy(): Promise<void> {}
}

function scripted(rowsForQuery: (query: CompiledQuery) => readonly unknown[]) {
  const connection = new ScriptedConnection(rowsForQuery)
  const dialect: Dialect = {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new ScriptedDriver(connection),
    createIntrospector: (db) => new PostgresIntrospector(db),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  }
  return {
    db: new Kysely<Record<string, never>>({ dialect, plugins: [dbStatementCounterPlugin] }),
    queries: connection.queries,
  }
}

/** A row shaped like the eight columns the list route selects, with `stageResults` stage entries. */
function traceRow(index: number, stageResults: number): Record<string, unknown> {
  const results = Array.from({ length: stageResults }, (_, item) => ({
    knowledge_record_id: `knowledge-record-${index}-${item}`,
    snippet: 'stored-payload-that-never-leaves-the-server',
  }))
  return {
    id: `00000000-0000-4000-8000-0000000${String(index).padStart(5, '0')}`,
    consumer_type: 'semantic_search',
    lexical_results_json: JSON.stringify(results),
    vector_results_json: JSON.stringify(results),
    fused_results_json: JSON.stringify(results),
    selected_knowledge_record_ids: JSON.stringify(results.map((item) => item.knowledge_record_id)),
    token_estimate: 1234,
    created_at: new Date(Date.UTC(2026, 8, 6, 4, 0, index % 60)),
  }
}

async function withScriptedRoutes(
  rowsForQuery: (query: CompiledQuery) => readonly unknown[],
  run: (app: ReturnType<typeof Fastify>) => Promise<InjectedResponse>
): Promise<{ value: InjectedResponse; queries: CompiledQuery[]; counted: number }> {
  const { db, queries } = scripted(rowsForQuery)
  harness.db = db
  const app = Fastify()
  await app.register(knowledgeRoutes)
  await app.ready()
  try {
    const { value, snapshot } = await measureDbStatements(async () => run(app))
    return { value, queries, counted: snapshot.total }
  } finally {
    await app.close()
    await db.destroy()
  }
}

function withRoutes(
  rows: readonly unknown[],
  run: (app: ReturnType<typeof Fastify>) => Promise<InjectedResponse>
): Promise<{ value: InjectedResponse; queries: CompiledQuery[]; counted: number }> {
  return withScriptedRoutes(() => rows, run)
}

function listRequest(app: ReturnType<typeof Fastify>, query: string): Promise<InjectedResponse> {
  return app.inject({ method: 'GET', url: `/api/knowledge/traces${query}` })
}

const UNIT_ID = '44444444-4444-4444-8444-444444444441'

/**
 * A governed decision that actually switches `au5.representations.v1` on for the acting tenant.
 * The rollout service is the real one here -- faking it would hide the statement it costs, and the
 * whole point of this file is to count the statements the route really issues.
 */
function appliedRepresentationDecision(): Record<string, unknown> {
  return {
    id: 'decision-au5-representations-1',
    tenant_id: harness.actor.tenantId,
    decision_sequence: 1,
    capability_id: ATOMIC_UNIT_AU5_CAPABILITIES.representations.id,
    capability_version: ATOMIC_UNIT_AU5_CAPABILITIES.representations.version,
    from_stage: 'shadow',
    to_stage: 'canary',
    decision: 'applied',
    emergency_disabled: false,
    scorecard_id: 'scorecard-au5-representations-1',
    reason: 'canary read enabled for the inspection route',
    evidence_json: {},
    decision_hash: 'h'.repeat(64),
    created_at: new Date(Date.UTC(2026, 8, 6, 4, 0, 0)),
  }
}

/**
 * `bindingCount` real representations for one unit, materialized through the real store into the
 * in-memory persistence, then handed to the scripted driver as the rows the SQL persistence would
 * have returned. Real rows matter: a binding that fails the frozen contract becomes an omission and
 * never reaches an artifact read, so a hand-rolled row could hide the N+1 instead of exposing it.
 */
async function representationRows(
  bindingCount: number
): Promise<{ bindings: readonly unknown[]; previews: readonly unknown[] }> {
  const persistence = new InMemoryAtomicUnitRepresentationPersistence()
  const store = new AtomicUnitRepresentationStore({
    persistence,
    embedder: {
      embed: async (input: { rag_chunk_id: string }) => ({
        rag_chunk_id: input.rag_chunk_id,
        vector_hash: 'v'.repeat(64),
        provider: 'jina',
        model: 'jina-embeddings-v3',
        runtime: 'local.embedding.chunk',
        dimensions: 1024,
        index_contract: ATOMIC_UNIT_REPRESENTATION_EMBEDDING_INDEX_CONTRACT,
      }),
    },
  })
  for (let index = 0; index < bindingCount; index += 1) {
    await store.materialize({
      owner: {
        schema: ATOMIC_RETRIEVAL_REPRESENTATION_OWNER_SCHEMA,
        tenant_id: harness.actor.tenantId,
        workspace_key: '00000000-0000-0000-0000-000000000000',
        semantic_fingerprint: 'f1'.repeat(32),
        canonical_meaning_hash: 'a7'.repeat(32),
        kind: 'stored_unit',
        atomic_unit_id: UNIT_ID,
        head_key: 'head-key-1',
        head_version: 2,
      },
      language: `lang-${String(index).padStart(2, '0')}`,
      lineage: {
        object_ref_id: '22222222-2222-4222-8222-222222222222',
        source_version: 1,
        source_hash: 'c'.repeat(64),
      },
      unit: {
        label_key: 'travel.arrival',
        unit_type: 'fact',
        sensitivity: 'internal',
        value_json: { type: 'string', value: 'Arrival is at 16:00 in Vienna.' },
      },
      operation_id: `op-cost-${index}`,
    })
  }
  return {
    bindings: persistence.bindings.map((row) => ({ ...row })),
    // The shape `readArtifactPreviews` selects: the text is cut and measured at the database.
    previews: persistence.chunks.map((chunk) => ({
      id: chunk.id,
      chunk_hash: chunk.chunk_hash,
      is_current: chunk.is_current,
      language: chunk.language,
      token_count: chunk.token_count,
      text_prefix: chunk.chunk_text.slice(0, 160),
      text_length: chunk.chunk_text.length,
    })),
  }
}

/** Routes each statement the representation route issues to the table it actually asked for. */
function representationScript(fixture: {
  bindings: readonly unknown[]
  previews: readonly unknown[]
}): (query: CompiledQuery) => readonly unknown[] {
  return (query) => {
    const statement = query.sql
    if (statement.includes('"tool_broker_capability_rollout_decision"')) {
      return [appliedRepresentationDecision()]
    }
    if (statement.includes('"atomic_unit_representation_binding"')) return fixture.bindings
    if (statement.includes('"rag_chunk"')) return fixture.previews
    if (statement.includes('from "atomic_unit"')) return [{ id: UNIT_ID }]
    throw new Error(`unexpected statement: ${statement}`)
  }
}

function representationRequest(app: ReturnType<typeof Fastify>): Promise<InjectedResponse> {
  return app.inject({
    method: 'GET',
    url: `/api/knowledge/units/${UNIT_ID}/representations`,
  })
}

async function inspectWithBindings(bindingCount: number) {
  const fixture = await representationRows(bindingCount)
  return withScriptedRoutes(representationScript(fixture), representationRequest)
}

describe('AU5 C13 inspection routes: bounded query cost', () => {
  it('answers the default trace list in one statement', async () => {
    const rows = Array.from({ length: KNOWLEDGE_TRACE_LIST_DEFAULT_LIMIT + 1 }, (_, index) =>
      traceRow(index, 3)
    )
    const { value, queries, counted } = await withRoutes(rows, (app) => listRequest(app, ''))

    expect(value.statusCode).toBe(200)
    const body = value.json() as { returned_count: number; truncated: boolean }
    expect(body.returned_count).toBe(KNOWLEDGE_TRACE_LIST_DEFAULT_LIMIT)
    expect(body.truncated).toBe(true)
    expect(queries).toHaveLength(TRACE_LIST_STATEMENT_BUDGET)
    expect(counted).toBe(TRACE_LIST_STATEMENT_BUDGET)
  })

  /**
   * The N+1 assertion proper: the same route, asked for one row and then for the maximum page, must
   * cost the same number of round trips. A per-row lookup added anywhere in the handler or in the
   * projection would make the second number 50x the first.
   */
  it('costs the same number of statements for 1 row as for a full page of 50', async () => {
    const single = await withRoutes([traceRow(0, 3)], (app) => listRequest(app, '?limit=1'))
    const fullPage = await withRoutes(
      Array.from({ length: KNOWLEDGE_TRACE_LIST_MAX_LIMIT }, (_, index) => traceRow(index, 3)),
      (app) => listRequest(app, `?limit=${KNOWLEDGE_TRACE_LIST_MAX_LIMIT}`)
    )

    expect(single.value.statusCode).toBe(200)
    expect(fullPage.value.statusCode).toBe(200)
    expect((fullPage.value.json() as { returned_count: number }).returned_count).toBe(
      KNOWLEDGE_TRACE_LIST_MAX_LIMIT
    )
    expect(single.queries).toHaveLength(TRACE_LIST_STATEMENT_BUDGET)
    expect(fullPage.queries).toHaveLength(TRACE_LIST_STATEMENT_BUDGET)
    expect(fullPage.queries.length).toBe(single.queries.length)
  })

  /**
   * The second axis a trace can grow along: not how many rows, but how much each row contains. The
   * projection reads four stored JSON arrays per row; none of that may become a lookup.
   */
  it('costs the same number of statements when each row carries 200 stage results', async () => {
    const heavy = await withRoutes(
      Array.from({ length: KNOWLEDGE_TRACE_LIST_MAX_LIMIT }, (_, index) => traceRow(index, 200)),
      (app) => listRequest(app, `?limit=${KNOWLEDGE_TRACE_LIST_MAX_LIMIT}`)
    )

    expect(heavy.value.statusCode).toBe(200)
    const body = heavy.value.json() as {
      traces: Array<{ stages: { lexical: { result_count: number } } }>
    }
    expect(body.traces[0]?.stages.lexical.result_count).toBe(200)
    expect(heavy.queries).toHaveLength(TRACE_LIST_STATEMENT_BUDGET)
  })

  /**
   * The bound holds because the page break is `limit + 1`. Pinning the compiled statement keeps a
   * later "just add a count query for the total" from passing the count assertions above by
   * replacing the `limit + 1` trick rather than by adding a round trip.
   */
  it('takes the page break with limit + 1 and never a separate count statement', async () => {
    const { queries } = await withRoutes(
      Array.from({ length: 5 }, (_, index) => traceRow(index, 1)),
      (app) => listRequest(app, '?limit=4')
    )

    const [statement] = queries
    expect(statement?.sql).toContain('from "ai_retrieval_trace"')
    expect(statement?.sql).toContain('"tenant_id" = ')
    expect(statement?.sql).toContain('limit')
    expect(statement?.sql).not.toContain('count(')
    expect(statement?.parameters).toContain(5)
  })

  it('answers the trace detail route in one statement', async () => {
    const { value, queries, counted } = await withRoutes([traceRow(0, 12)], (app) =>
      app.inject({
        method: 'GET',
        url: '/api/knowledge/traces/00000000-0000-4000-8000-000000000000',
      })
    )

    expect(value.statusCode).toBe(200)
    expect(queries).toHaveLength(TRACE_DETAIL_STATEMENT_BUDGET)
    expect(counted).toBe(TRACE_DETAIL_STATEMENT_BUDGET)
  })

  /**
   * Issue 0900. One statement is one statement whether it drags 300 KB of stored payload back or
   * four integers, so the round-trip counters above are blind to this; the compiled SQL is not.
   * The counts are taken with `jsonb_array_length`, and each stored stage is handed over only for
   * the shapes the database cannot count -- `case when jsonb_typeof(...) = 'array' then null`.
   */
  it('counts the stored stages at the database instead of fetching them to measure', async () => {
    const { queries } = await withRoutes(
      Array.from({ length: 3 }, (_, index) => traceRow(index, 2)),
      (app) => listRequest(app, '?limit=2')
    )

    const [statement] = queries
    const sql = statement?.sql ?? ''
    for (const column of [
      'lexical_results_json',
      'vector_results_json',
      'fused_results_json',
      'selected_knowledge_record_ids',
    ]) {
      // Counted at the database...
      expect(sql).toContain(`jsonb_array_length("${column}")`)
      // ...and the payload itself only travels for a value that is not a JSON array.
      expect(sql).toContain(`case when jsonb_typeof("${column}") = 'array' then null`)
      // No bare projection of the stored column is left anywhere in the select list.
      expect(sql).not.toContain(`, "${column}",`)
    }
    expect(sql).toContain('"lexical_result_count"')
    expect(sql).toContain('"selected_result_count"')
  })

  /**
   * Issue 0904, the N+1 proper. `inspectStoredUnitRepresentations` used to await
   * `readArtifactPreview` once per binding, so this route cost `3 + bindings`. The equality across
   * 1, 3 and 25 bindings is the assertion; the pinned constant says which four statements they are.
   */
  it('inspects a unit in the same number of statements for 1 binding as for 25', async () => {
    const single = await inspectWithBindings(1)
    const few = await inspectWithBindings(3)
    const many = await inspectWithBindings(25)

    for (const result of [single, few, many]) {
      expect(result.value.statusCode).toBe(200)
      expect(result.counted).toBe(REPRESENTATION_STATEMENT_BUDGET)
      expect(result.queries).toHaveLength(REPRESENTATION_STATEMENT_BUDGET)
    }
    expect(many.queries.length).toBe(single.queries.length)

    // The payload is unchanged by the batching: every binding is listed, with its own artifact.
    const payload = many.value.json() as {
      returned_count: number
      omissions: unknown[]
      representations: Array<{ artifact: { status: string } }>
    }
    expect(payload.returned_count).toBe(25)
    expect(payload.omissions).toEqual([])
    expect(payload.representations.every((entry) => entry.artifact.status === 'available')).toBe(
      true
    )
  })

  /**
   * The same bound stated as a shape rather than a total: exactly one statement reads the artifact
   * chunks, and it names every chunk at once. A reader that goes back per binding fails here even
   * if some other statement disappeared and kept the total at four.
   */
  it('reads every artifact preview of a unit in exactly one statement', async () => {
    const { queries } = await inspectWithBindings(25)

    const previewStatements = queries.filter((query) => query.sql.includes('from "rag_chunk"'))
    expect(previewStatements).toHaveLength(1)
    const [preview] = previewStatements
    expect(preview?.sql).toContain('"id" in (')
    expect(preview?.parameters.filter((value) => typeof value === 'string')).toHaveLength(
      // 25 chunk ids plus the tenant and the `owner_kind != 'source'` bound.
      27
    )
  })

  /** A unit with no artifact to read spends no statement looking for one. */
  it('spends no preview statement when the unit has no representations at all', async () => {
    const { value, queries } = await withScriptedRoutes(
      representationScript({ bindings: [], previews: [] }),
      representationRequest
    )

    expect(value.statusCode).toBe(200)
    const payload = value.json() as { returned_count: number; empty_reason: string }
    expect(payload.returned_count).toBe(0)
    expect(payload.empty_reason).toBe('no_bindings')
    expect(queries.filter((query) => query.sql.includes('from "rag_chunk"'))).toHaveLength(0)
    expect(queries).toHaveLength(REPRESENTATION_STATEMENT_BUDGET - 1)
  })

  it('spends no statement at all when the capability guard denies the request', async () => {
    harness.actor.tenantRole = 'user'
    try {
      const { value, queries } = await withRoutes([traceRow(0, 1)], (app) => listRequest(app, ''))
      expect(value.statusCode).toBe(403)
      expect(queries).toHaveLength(0)
    } finally {
      harness.actor.tenantRole = 'admin'
    }
  })
})
