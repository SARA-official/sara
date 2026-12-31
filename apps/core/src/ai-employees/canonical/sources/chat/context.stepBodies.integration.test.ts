import { randomUUID } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { Database } from '../../../../config/database'
import { agentSessionScope, getChatContextStepDetails, getCompactionLookupStepDetails, getReplayCoveredSteps,
  getStepRuntimeReferences, listReplayReadProofsPage } from '../../../../db/repositories/agentSession'
import { runWithDatabaseTenantContext } from '../../../../services/DatabaseTenantContext'
import { seedVariantBChatFixture, type VariantBChatFixture } from '../../../../tests/ai-employees/canonical/variantBTestDbFixture'
import { createTenantContextTestDb, createTestDb } from '../../../../tests/heartbeat/test-fixtures'

const admin = createTestDb(), runtime = createTenantContextTestDb() as Kysely<Database>
const schema = 'sara.canonical-agent.runtime-references.v2'
const timings = Object.fromEntries(Array.from({ length: 2_000 }, (_, index) => [`phase.${index}`, index]))
const canonical = (n: number) => ({ schema, snapshot_kind: 'canonical', web_sources: [{ n, text: 'y'.repeat(20_000) }] })
// Every shape the runtime stores: with a result, a settled reply receipt, a refused reply, a bare result, an empty one.
const shapes: Array<{ tool: string; status: string; result: unknown }> = [
  { tool: 'workspace_read', status: 'success', result: { tool_result: JSON.stringify({ result: { records: [] }, n: 1.50 }), runtime_timings: timings, runtime_references: canonical(1) } },
  { tool: 'calculate', status: 'success', result: { tool_result: { calculation: '1+1', rounded: '2' }, runtime_timings: timings, runtime_references: canonical(2) } },
  { tool: 'my_topics', status: 'success', result: { tool_result: '{"topic":"T1"}', runtime_timings: timings, runtime_references: { schema, snapshot_kind: 'unchanged', canonical_snapshot_hash: 'a'.repeat(64) } } },
  { tool: 'chat_message_create', status: 'success', result: { message_id: randomUUID(), runtime_authority: { step_settled: true, step_id: randomUUID() }, runtime_timings: timings, source_omissions: [{ ref: 'x' }] } },
  { tool: 'chat_message_create', status: 'error', result: { status: 'error', message_id: randomUUID(), runtime_authority: { step_settled: true, step_id: randomUUID() }, runtime_timings: { a: 1 } } },
  { tool: 'knowledge_remember', status: 'success', result: { entries: [], runtime_timings: { a: 1 } } },
  { tool: 'web_browse', status: 'success', result: { tool_result: null, runtime_timings: { a: 1 } } },
  { tool: 'execute', status: 'success', result: 'plain text' },
]
let fixture: VariantBChatFixture
let ids: string[] = []

beforeAll(async () => {
  fixture = await seedVariantBChatFixture(admin)
  ids = shapes.map(() => randomUUID())
  await admin.insertInto('agent_session_step').values(shapes.map((shape, index) => ({
    id: ids[index]!, session_id: fixture.sessionId, run_id: fixture.runId, tenant_id: fixture.tenantId, step_index: index,
    tool_call_id: `call_${index}`, tool_key: shape.tool, handler_kind: 'canonical_executor', status: 'completed',
    input_json: { n: index }, normalized_input_json: { n: index }, result_json: sql`${JSON.stringify(shape.result)}::jsonb`,
    result_status: shape.status, created_at: new Date(Date.UTC(2026, 0, 1, 0, 0, index)),
  })) as never).execute()
})
afterAll(async () => { await admin.destroy(); await runtime.destroy() })

const inTenant = <T>(work: () => Promise<T>) => runWithDatabaseTenantContext({ tenantId: fixture.tenantId,
  userId: fixture.userId, tenantRole: 'user', isPlatformAdmin: false }, work)

describe('step bodies read for a conversation', () => {
  it('leave out only telemetry and repeated snapshots, preserving every result and receipt', async () => {
    const full = await admin.selectFrom('agent_session_step').selectAll().where('session_id', '=', fixture.sessionId)
      .orderBy('step_index').execute()
    const scope = agentSessionScope(fixture.tenantId, runtime)
    const [lean, covered, proofs, lookups] = await inTenant(() => Promise.all([
      getChatContextStepDetails(scope, fixture.sessionId, ids),
      getReplayCoveredSteps(scope, fixture.sessionId, ids),
      listReplayReadProofsPage(scope, fixture.sessionId, ['call_0'], ['workspace_read']),
      getCompactionLookupStepDetails(scope, { sessionId: fixture.sessionId, threadId: fixture.threadId, userId: fixture.userId, stepIds: ids }),
    ]))
    expect(lean).toHaveLength(shapes.length)
    const expected = full.map(({ result_json: result }, index) => {
      if (index >= 4) return result
      const { runtime_timings: _, ...body } = result as Record<string, unknown>
      if (index < 3) body.runtime_references = { schema, snapshot_kind: index < 2 ? 'canonical' : 'unchanged' }
      return body
    })
    expect(lean.map(step => step.result_json)).toEqual(expected)
    expect([...covered].sort((a, b) => a.step_index - b.step_index).map(step => step.result_json)).toEqual(expected)
    for (const row of [lean[0]!, proofs.rows[0]!, lookups.find(row => row.id === ids[0])!]) {
      expect(row.result_json).toEqual({ tool_result: (shapes[0]!.result as { tool_result: string }).tool_result,
        runtime_references: { schema, snapshot_kind: 'canonical' } })
    }
    // A result that is read as a whole stays whole.
    for (const index of [4, 5, 6, 7]) expect(lean[index]!.result_json).toEqual(shapes[index]!.result)
    expect(JSON.stringify(lean).length).toBeLessThan(JSON.stringify(full).length / 20)
  })

  it('still select the newest full snapshot', async () => {
    const lean = await inTenant(() => getChatContextStepDetails(agentSessionScope(fixture.tenantId, runtime), fixture.sessionId, ids))
    const newest = lean.findLast(step => {
      const snapshot = step.result_json?.runtime_references as { schema?: string; snapshot_kind?: string } | undefined
      return snapshot?.schema === schema && snapshot.snapshot_kind === 'canonical'
    })!
    expect(newest.id).toBe(ids[1])
    const read = await inTenant(() => getStepRuntimeReferences(agentSessionScope(fixture.tenantId, runtime), fixture.sessionId, newest.id))
    expect(read?.runtime_references).toEqual(canonical(2))
    const other = await inTenant(() => getStepRuntimeReferences(agentSessionScope(randomUUID(), runtime), fixture.sessionId, newest.id))
    expect(other).toBeUndefined()
  })
})
