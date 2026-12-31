// "page next" on the stored paging state: it has to find the read that was meant, also when several
// reads ran together and when the call repeats only a part of the selectors.
import { randomUUID } from 'node:crypto'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { closeDatabase, getDatabase } from '../config/database-runtime'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { createTestDb, ensureTenant } from '../tests/heartbeat/test-fixtures'
import { ToolBrokerService, type ExecuteToolBrokerReadInput, type ExecuteToolBrokerReadOutput } from './ToolBrokerService'
import type { ToolBrokerIntent } from './types'

const fixtures = createTestDb()
const tenantId = randomUUID(), userId = randomUUID(), otherUser = randomUUID()
const as = <T>(work: () => Promise<T>, user: string = userId) =>
  runWithDatabaseTenantContext({ tenantId, userId: user, tenantRole: 'user', isPlatformAdmin: false }, work)
const intentOf = (workspace: Record<string, unknown>) => ({ operation: 'read', entity: 'workspace', mode: 'read',
  result_level: 'preview', workspace: { answer_contract: 'list', ...workspace } }) as unknown as ToolBrokerIntent

/** One chat with its own sessions. Each source page is a stored run, as in the live service. */
async function conversation() {
  const [chatThreadId, agentSessionId, agentSessionRunId, toolBrokerSessionId] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()]
  const write = (query: ReturnType<typeof sql>) => fixtures.transaction().execute(async trx => {
    await sql`SELECT set_config('app.is_platform_admin','true',true), set_config('app.tenant_id',${tenantId},true)`.execute(trx)
    await sql`SET LOCAL session_replication_role=replica`.execute(trx)
    await query.execute(trx)
  })
  await write(sql`INSERT INTO tool_broker_session(id,tenant_id,goal,expires_at,status,agent_session_id,chat_thread_id)
    VALUES (${toolBrokerSessionId}::uuid,${tenantId}::uuid,'read',now()+interval '1 hour','active',${agentSessionId}::uuid,${chatThreadId}::uuid)`)
  const service = new ToolBrokerService(getDatabase())
  const seen: ToolBrokerIntent[] = []
  vi.spyOn(service as unknown as { readMeasured(input: ExecuteToolBrokerReadInput): Promise<ExecuteToolBrokerReadOutput> }, 'readMeasured')
    .mockImplementation(async request => {
      const run = randomUUID(), second = JSON.stringify(request.intent).includes('page-2-token')
      seen.push(request.intent)
      await write(sql`INSERT INTO tool_broker_run(id,tenant_id,idempotency_key,capability_id,capability_version,normalized_schema_version,surface,status,
          requested_by,agent_session_id,agent_session_run_id,tool_broker_session_id)
        VALUES (${run}::uuid,${tenantId}::uuid,${run},'workspace.read','1','1','chat','completed',${request.requestedBy}::uuid,
          ${agentSessionId}::uuid,${request.agentSessionRunId}::uuid,${request.toolBrokerSessionId}::uuid)`)
      return { broker_run_id: run, trace_id: 'trace', capability: { id: 'workspace.read', version: '1', adapter_id: 'sara', adapter_version: '1' },
        suggested_sources: [], result: { status: 'success', records: [{ ref: second ? 'second' : 'first' }], warnings: [], provenance: { source_refs: [] },
          coverage: { has_more: !second, returned_count: 1 }, read_adapter_meta: { limitations: [], coverage: {}, continuation: { supported: true, token: second ? null : 'page-2-token' } } },
      } as unknown as ExecuteToolBrokerReadOutput
    })
  // `program` is the same read as a program sends it.
  const read = (workspace: Record<string, unknown>, pageNext = false, extra: Partial<ExecuteToolBrokerReadInput> = {}, program: boolean | string = false) => as(() => service.read({
    tenantId, requestedBy: userId, chatThreadId, agentSessionId, agentSessionRunId, toolBrokerSessionId, surface: 'chat',
    // One source page fills the answer, so the second one has to be asked for.
    intent: { ...intentOf(workspace), ...(program ? { sdk_collection_read: { singlePage: true, ...(typeof program === 'string' ? { query: program } : {}) } } : {}) }, pageNext, workspaceResultFits: () => false, ...extra }), extra.requestedBy ?? userId)
  return { read, seen }
}

const window = { start: '2026-12-25T00:00:00+01:00', end: '2027-01-02T00:00:00+01:00' }
// Every domain that pages, with one selector that a follow-up call may leave out.
const reads: Array<[Record<string, unknown>, string]> = [
  [{ domain: 'calendar', read_mode: 'range', time_range: window, filters: { status: 'all', visibility: 'all' } }, 'time_range'],
  [{ domain: 'email', read_mode: 'list', direction: 'inbound', date_range: { from: window.start, to: window.end } }, 'date_range'],
  [{ domain: 'contact', read_mode: 'list', query: 'Muster' }, 'query'],
  [{ domain: 'task', read_mode: 'open_enumeration', filters: { status: 'open' } }, 'filters'],
  [{ domain: 'note', read_mode: 'search', query: 'Angebot' }, 'query'],
  [{ domain: 'document', read_mode: 'search', query: 'Angebot' }, 'query'],
  [{ domain: 'initiative', read_mode: 'overview', query: 'Angebot' }, 'query'],
  [{ domain: 'company', read_mode: 'list', query: 'Muster' }, 'query'],
  [{ domain: 'routine', read_mode: 'list', query: 'Morgen' }, 'query'],
  [{ domain: 'knowledge', read_mode: 'search', question: 'Angebot', category: 'dev' }, 'category'],
  [{ domain: 'board', read_mode: 'list', query: 'Angebot' }, 'query'],
  [{ domain: 'chat', read_mode: 'topic_search', question: 'Angebot', date_range: { from: window.start, to: window.end } }, 'date_range'],
  [{ domain: 'my_background_work', read_mode: 'topics', date_range: { from: window.start, to: window.end } }, 'date_range'],
  [{ domain: 'current_state', read_mode: 'changes_digest', date_range: { from: window.start, to: window.end } }, 'date_range'],
]
const without = (workspace: Record<string, unknown>, key: string) => Object.fromEntries(Object.entries(workspace).filter(([name]) => name !== key))

describe('page next on stored paging state', () => {
  beforeAll(async () => { await ensureTenant(fixtures, tenantId) })
  afterAll(async () => { await fixtures.destroy(); await closeDatabase() })

  it.each(reads.map(([workspace, omitted]) => [String(workspace.domain), workspace, omitted] as const))(
    '%s continues after a wave of reads, with the same selectors and with one left out', async (_domain, workspace, omitted) => {
      for (const follow of [workspace, without(workspace, omitted)]) {
        const { read, seen } = await conversation()
        // The read runs together with one of another domain that also has a next page.
        const beside = workspace.domain === 'calendar' ? reads[1]![0] : reads[0]![0]
        await Promise.all([read(workspace), read(beside)])
        const next = await read(follow, true)
        expect(next.result.records).toEqual([{ ref: 'second' }])
        expect(seen.at(-1)!.workspace).toMatchObject(workspace)
        const said = JSON.stringify((next.model_view as { result: { read_adapter_meta: { limitations: string[] } } }).result.read_adapter_meta.limitations)
        if (follow === workspace) expect(said).not.toContain('left out')
        else expect(said).toContain('This page continues the earlier read with ' + omitted + ' ')
      }
    })

  it('names the open reads when the call fits several of them, and never replaces a selector that was stated', async () => {
    const { read } = await conversation()
    const calendar = reads[0]![0], later = { start: '2027-02-01T00:00:00+01:00', end: '2027-02-08T00:00:00+01:00' }
    await Promise.all([read(calendar), read({ ...calendar, time_range: later })])
    await expect(read(without(calendar, 'time_range'), true)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT',
      message: expect.stringMatching(/time_range start 2027-02-01.*time_range start 2026-12-25|time_range start 2026-12-25.*time_range start 2027-02-01/) })
    expect((await read({ ...calendar, time_range: later }, true)).result.records).toEqual([{ ref: 'second' }])
    // One of them is finished now, so the call names exactly one read with pages left.
    expect((await read(without(calendar, 'time_range'), true)).result.records).toEqual([{ ref: 'second' }])
    await expect(read({ ...calendar, filters: { status: 'confirmed' } }, true)).rejects.toMatchObject({ code: 'RESOURCE_UNAVAILABLE' })
    await expect(read({ ...calendar, query: 'Neu' }, true)).rejects.toMatchObject({ code: 'RESOURCE_UNAVAILABLE' })
  })

  it('continues a read that a program began, and never names how the program collects', async () => {
    const calendar = reads[0]![0], partial = without(calendar, 'time_range')
    const said = (output: ExecuteToolBrokerReadOutput) => JSON.stringify([output.model_view, output.result])
    const alone = await conversation()
    await alone.read(calendar, false, {}, true)
    const next = await alone.read(calendar, true)
    expect(next.result.records).toEqual([{ ref: 'second' }])
    expect(alone.seen.at(-1)).toMatchObject({ workspace: calendar, sdk_collection_read: { singlePage: true } })
    expect(said(next)).not.toMatch(/left out|sdk_collection/)
    // The same read once directly and once from a program is one read. Its newest one goes on.
    const twice = await conversation()
    await twice.read(calendar)
    await twice.read(calendar, false, {}, true)
    const continued = await twice.read(partial, true)
    expect(continued.result.records).toEqual([{ ref: 'second' }])
    expect(said(continued)).toContain('continues the earlier read with time_range start 2026-12-25T00:00:00+01:00, end 2027-01-02T00:00:00+01:00, which')
    expect(said(continued)).not.toContain('sdk_collection')
    expect((await twice.read(partial, true)).result.records).toEqual([{ ref: 'second' }])
  })

  it('names the search text of a project list from a program, and keeps two texts apart', async () => {
    const { read } = await conversation()
    const list = { domain: 'initiative', read_mode: 'overview' }
    await read(list, false, {}, 'Alpha')
    const next = await read(list, true)
    expect(next.result.records).toEqual([{ ref: 'second' }])
    expect(JSON.stringify(next.result)).toContain('continues the earlier read with query Alpha, which')
    const both = await conversation()
    for (const text of ['Alpha', 'Beta']) await both.read(list, false, {}, text)
    await expect(both.read(list, true)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringMatching(/query Beta.*query Alpha/) })
  })

  it('takes the same moment in another notation for the same selector', async () => {
    const { read } = await conversation()
    const calendar = reads[0]![0]
    await read(calendar)
    await expect(read({ ...calendar, time_range: { start: '2026-12-24T23:00:01Z', end: '2027-01-01T23:00:00Z' } }, true)).rejects.toMatchObject({ code: 'RESOURCE_UNAVAILABLE' })
    expect((await read({ ...calendar, time_range: { start: '2026-12-24T23:00:00.000Z', end: '2027-01-01T23:00:00Z' } }, true)).result.records).toEqual([{ ref: 'second' }])
  })

  it('finds nothing in another chat or for another user', async () => {
    const { read } = await conversation()
    const calendar = reads[0]![0], partial = without(calendar, 'time_range')
    await read(calendar)
    for (const extra of [{ chatThreadId: randomUUID() }, { agentSessionId: randomUUID() }, { requestedBy: otherUser }])
      await expect(read(partial, true, extra)).rejects.toMatchObject({ code: 'RESOURCE_UNAVAILABLE' })
  })
})
