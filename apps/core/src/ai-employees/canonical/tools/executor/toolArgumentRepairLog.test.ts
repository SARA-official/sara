import { describe, expect, it } from 'vitest'
import { Kysely, PostgresDialect, DummyDriver } from 'kysely'
import { z } from 'zod'
import { normalizeToolArguments } from '../../../../ai-runtime/tools/ToolCallNormalizer'
import { changedArgumentPaths, repairLogValue, repairResultErrors, ToolArgumentRepairLog } from './toolArgumentRepairLog'
import { chatCarrierArgumentRepairs } from '../../runtime/toolSchemaProjection'
import { applyExecutionToolErrorContract } from './executionToolErrors'
import type { CanonicalAgentExecutorInput, Db } from './shared'

function fixture() {
  const queries: Array<{ sql: string; parameters: readonly unknown[] }> = []
  const dialect = new PostgresDialect({ pool: {} as never })
  const db = new Kysely({ dialect: { ...dialect,
    createAdapter: () => dialect.createAdapter(), createIntrospector: database => dialect.createIntrospector(database),
    createQueryCompiler: () => dialect.createQueryCompiler(),
    createDriver: () => { const driver = new DummyDriver(); return { ...driver,
      init: () => driver.init(), destroy: () => driver.destroy(),
      acquireConnection: async () => ({ executeQuery: async (query: { sql: string; parameters: readonly unknown[] }) => {
        queries.push(query)
        return { rows: query.sql.includes('returning id') ? [{ id: query.parameters[0] }] : [] }
      }, streamQuery: async function* () {} }),
      releaseConnection: async () => {}, beginTransaction: async () => {}, commitTransaction: async () => {}, rollbackTransaction: async () => {},
    } },
  } }) as Db
  // The session repository uses the supplied database only inside a transaction.
  Object.defineProperty(db, 'isTransaction', { value: true })
  const input = { tenantId: 'tenant-owner', toolName: 'workspace_read', payload: { limit: '8' },
    runtime: { runId: 'run-owner', sessionId: 'session-owner', stepId: 'step-owner' } } as unknown as CanonicalAgentExecutorInput
  return { queries, input, log: new ToolArgumentRepairLog(db, input) }
}

describe('Stufe G A/C repair logging', () => {
  it('records pre-write-ahead A values, then settles from the actual result', async () => {
    const { log, input, queries } = fixture()
    const repairs: { kind: string; detail: string }[] = []
    const schema = z.object({ limit: z.number() })
    const after = normalizeToolArguments('test', input.payload, schema, repairs)
    // The executor receives the already normalized payload and the same server receipts.
    await log.deterministic(after, after, repairs, true, 4)
    expect(queries).toHaveLength(1)
    expect(queries[0].parameters).toContain('{"limit":"8"}')
    expect(queries[0].parameters).toContain('{"limit":8}')
    expect(queries[0].parameters).toContain('pending')
    expect(JSON.stringify(repairs)).not.toContain('"limit"')
    await log.finish('{"status":"ok"}')
    expect(queries[1].parameters).toContain('executed_ok')
    expect(queries[1].parameters).toContain('tenant-owner')
    expect(queries[1].parameters).toContain('run-owner')
  })
  it('retains the original JSON-text carrier before nested deterministic coercion', async () => {
    const { log, queries } = fixture()
    const raw = '{"limit":"8"}'
    const repairs = chatCarrierArgumentRepairs({ tool: 'execute', payload: { operation: 'test', arguments: raw } })
    const after = normalizeToolArguments('test', JSON.parse(raw), z.object({ limit: z.number() }), repairs)
    await log.deterministic(after, after, repairs, true, 0)
    expect(queries[0].parameters).toContain(JSON.stringify(raw))
    expect(queries[0].parameters).toContain('{"limit":8}')
    expect(JSON.stringify(repairs)).not.toContain('"limit"')
  })
  it('records A refusal and C with the existing table corrective_action', async () => {
    const { log, input, queries } = fixture()
    await log.deterministic(input.payload, input.payload, [], false, 2)
    await log.finish(applyExecutionToolErrorContract('workspace_read',
      JSON.stringify({ error_code: 'SCHEMA_VALIDATION_FAILED', message: 'limit: expected number' })))
    expect(queries).toHaveLength(2)
    expect(queries[0].parameters).toContain('A')
    expect(queries[0].parameters).toContain('rejected')
    expect(queries[1].parameters).toContain('C')
    expect(queries[1].parameters).toContain('to_model')
    expect(queries[1].parameters.some(value => typeof value === 'string' && value.includes('Correct the named fields'))).toBe(true)
  })
  it('never logs ordinary valid calls; records late denial as rejected, never successful repair', async () => {
    const { log, input, queries } = fixture()
    await log.deterministic(input.payload, input.payload, [], true, 0)
    await log.finish('{"status":"ok"}')
    expect(queries).toHaveLength(0)
    await log.append({ stage: 'A', before: {}, after: {}, reason: 'test', durationMs: 1, outcome: 'pending' })
    await log.finish(applyExecutionToolErrorContract('workspace_read', JSON.stringify({ error_code: 'POLICY_DENIED', message: 'Denied' })))
    expect(queries[1].parameters).toContain('rejected')
    expect(queries[1].parameters).toContain('POLICY_DENIED')
  })
  it('does not count rejected batch entries as successful repairs, or treat business error-like data as failures', async () => {
    const { log, queries } = fixture()
    await log.deterministic({ limit: '8' }, { limit: 8 }, [{ kind: 'schema_number', detail: 'Parsed a number.' }], true, 2)
    const result = applyExecutionToolErrorContract('workspace_read', JSON.stringify({
      reads: [{ status: 'error', error_code: 'SCHEMA_VALIDATION_FAILED', message: 'invalid' }],
      data: { error_code: 'POLICY_DENIED', message: 'business text' },
    }))
    await log.finish(result)
    expect(queries[1].parameters).toContain('rejected')
    expect(queries[2].parameters).toContain('{"limit":8}')
    expect(repairResultErrors(result)).toHaveLength(1)
    expect(repairResultErrors(JSON.stringify({ data: { schema: 'canonical_agent_tool_error.v1',
      error_code: 'POLICY_DENIED', message: 'business text' } }))).toEqual([])
  })
  it('preserves complete arguments and empty strings while redacting credentials', () => {
    const text = 'x'.repeat(30000)
    expect(repairLogValue({ text, empty: '', access_token: 'private' })).toEqual({ text, empty: '', access_token: '[redacted]' })
    expect(changedArgumentPaths({ reads: [{ limit: '8' }] }, { reads: [{ limit: 8 }] })).toEqual(['reads.0.limit'])
  })
})
