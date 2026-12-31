import assert from 'node:assert/strict'
import pg from 'pg'
import {
  Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler,
  type CompiledQuery, type DatabaseConnection, type Driver,
} from 'kysely'
import { assertSafeIntegrationDatabase, verifyIntegrationDatabaseIdentity } from '../validation/integration-database'
import { executeCanonicalAgentEmailTool } from '../../apps/core/src/ai-employees/canonical/tools/executor/emailTools'

// Compile the real product predicate; no mail, mailbox, contact or policy data is written.
async function compiledParticipantCases(selectors: string[], mode: 'any' | 'all') {
  let captured: CompiledQuery | undefined
  const connection: DatabaseConnection = {
    async executeQuery<R>(query: CompiledQuery) {
      if (query.sql.includes('SELECT ia.id\n')) {
        return { rows: [{ id: '33333333-3333-4333-8333-333333333333' }] as R[] }
      }
      if (query.sql.includes('"email_message" as "em"')) captured = query
      else assert(query.sql.includes('set_config'), 'Unexpected query in predicate compiler')
      return { rows: [] as R[] }
    },
    async *streamQuery() { throw new Error('No streaming in predicate compiler') },
  }
  const driver: Driver = {
    async init() {}, async acquireConnection() { return connection },
    async beginTransaction() {}, async commitTransaction() {}, async rollbackTransaction() {},
    async releaseConnection() {}, async destroy() {},
  }
  const db = new Kysely<any>({ dialect: {
    createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: database => new PostgresIntrospector(database),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  } })
  try {
    const data = {
      must_all_terms: [], exclude_terms: [],
      filters: { [`participant_selectors_${mode}`]: selectors.map(email_address => ({ selector_type: 'email_address', email_address })) },
      order_by: 'newest_first', return_format: 'page', page_size: 20, limit: 20,
    }
    await executeCanonicalAgentEmailTool({ db, parsed: { data }, input: {
      tenantId: '11111111-1111-4111-8111-111111111111',
      userId: '22222222-2222-4222-8222-222222222222',
      agentId: 'predicate-smoke', toolName: 'email_message_search', payload: data,
    } } as any)
    assert(captured, 'Real product mail statement was not compiled')
    // Each helper emits one non-nested CASE. Rebind just its actual source parameters.
    const cases = captured.sql.match(/\bCASE\b[\s\S]*?\bEND\b/gi) ?? []
    assert.equal(cases.length, mode === 'any' ? 1 : selectors.length)
    const values: unknown[] = []
    const positions = new Map<number, number>()
    const expression = cases.map(part => `(${part})`).join(' AND ').replace(/\$(\d+)/g, (_, position) => {
      const original = Number(position)
      if (!positions.has(original)) {
        values.push(captured!.parameters[original - 1]); positions.set(original, values.length)
      }
      return `$${positions.get(original)}`
    })
    return { expression, values }
  } finally { await db.destroy() }
}

async function main() {
  const env = { ...process.env, SARA_INTEGRATION_TESTS: '1' }
  const target = assertSafeIntegrationDatabase(env)
  await verifyIntegrationDatabaseIdentity(target, env)
  const client = new pg.Client({ connectionString: target.url, options: '-c default_transaction_read_only=on -c statement_timeout=5000' })
  await client.connect()
  try {
    await client.query('SET SESSION AUTHORIZATION sara_app')
    const identity = (await client.query('SELECT current_user, session_user')).rows[0]
    assert.deepEqual(identity, { current_user: 'sara_app', session_user: 'sara_app' })
    const fixture = `WITH sample_mail(id, thread_id) AS (VALUES
      ('lower',1),('mixed',2),('second',3),('both',4),('absent',5)),
      thread_participant(thread_id,email_norm,contact_id) AS (VALUES
      (1,'reader@example.test',NULL::uuid),
      (2,'Reader@Example.test',NULL::uuid),
      (3,'secondary@example.test',NULL::uuid),
      (4,'Reader@Example.test',NULL::uuid),(4,'Secondary@Example.test',NULL::uuid),
      (5,'unrelated@example.test',NULL::uuid))
      SELECT em.id FROM sample_mail em WHERE `
    const checks: Array<{ mode: 'any' | 'all'; selectors: string[]; expected: string[] }> = [
      { mode: 'any', selectors: ['reader@example.test'], expected: ['both', 'lower', 'mixed'] },
      { mode: 'any', selectors: ['reader@example.test', 'secondary@example.test'], expected: ['both', 'lower', 'mixed', 'second'] },
      { mode: 'all', selectors: ['reader@example.test', 'secondary@example.test'], expected: ['both'] },
      { mode: 'any', selectors: ['absent@example.test'], expected: [] },
    ]
    for (const check of checks) {
      const compiled = await compiledParticipantCases(check.selectors, check.mode)
      const actual = (await client.query(fixture + compiled.expression + ' ORDER BY em.id', compiled.values)).rows.map(row => row.id)
      assert.deepEqual(actual, check.expected, `${check.mode}: lowercase + mixed-case legacy completeness`)
    }
    console.log(JSON.stringify({ check: 'actual compiled mail participant predicates', identity,
      cases: checks.length, legacy_and_normalized: true, any_all_grouping: true,
      scope: 'Synthetic CTE rows only; full real-data RLS equality is measured separately', writes: 0 }))
  } finally { await client.end() }
}
main().catch(error => { console.error(error); process.exitCode = 1 })
