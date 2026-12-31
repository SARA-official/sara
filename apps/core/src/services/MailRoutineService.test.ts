import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
const enqueue = vi.hoisted(() => vi.fn(async () => 'queued'))
vi.mock('../ai-employees/agentTrigger', () => ({ enqueueAiEmployeeRun: enqueue }))
import { enqueueSavedMailRoutine, loadMailRoutineInput } from './MailRoutineService'

const tenantId = '11111111-1111-4111-8111-111111111111'
const messageId = '55555555-5555-4555-8555-555555555555'
const userId = '33333333-3333-4333-8333-333333333333'
const agentId = '22222222-2222-4222-8222-222222222222'
const text = '  Draft a reply.\n'
const now = new Date('2026-11-16T12:00:00Z')
const databases: Kysely<any>[] = []
beforeEach(() => enqueue.mockClear())
afterEach(async () => { await Promise.all(databases.splice(0).map(db => db.destroy())) })

function harness(settings: unknown, prior = false, eligible = true) {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({
    executeQuery: async (query: CompiledQuery) => {
      queries.push(query)
      return { rows: query.sql.includes('FROM email_message m')
        ? eligible ? [{ user_id: userId, agent_id: agentId, received_at: now, settings }] : []
        : prior ? [{ id: 'prior-session' }] : [] }
    },
    streamQuery: async function* () { yield { rows: [] } },
  }) as never
  const db = new Kysely<any>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: instance => new PostgresIntrospector(instance), createQueryCompiler: () => new PostgresQueryCompiler() } })
  databases.push(db)
  return { db, queries }
}

describe('9.7 typed mail admission', () => {
  it.each([undefined, {}, { enabled: false, text }, { enabled: 'true', text }, { enabled: true, text: ' ' }])('does not enqueue for disabled/invalid settings %j', async settings => {
    await enqueueSavedMailRoutine(harness(settings).db, { tenantId, messageId })
    expect(enqueue).not.toHaveBeenCalled()
  })
  it('does not enqueue a filtered source or a message with a durable session receipt', async () => {
    await enqueueSavedMailRoutine(harness({ enabled: true, text }, false, false).db, { tenantId, messageId })
    await enqueueSavedMailRoutine(harness({ enabled: true, text }, true).db, { tenantId, messageId })
    expect(enqueue).not.toHaveBeenCalled()
  })
  it('queues for the stored mailbox owner with the exact instruction and logical mail key', async () => {
    await enqueueSavedMailRoutine(harness({ enabled: true, text }).db, { tenantId, messageId })
    expect(enqueue).toHaveBeenCalledOnce()
    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ tenantId, requestedByUserId: userId,
      sourceType: 'mail_routine', sessionType: 'mail_routine', sourceEntityId: messageId,
      sourceEntityType: 'email_message', queueJobId: `mail_routine:${messageId}`, routineText: text, agentId }))
  })
  it('binds the saved typed verdict to current source, tenant, owner and the 24-hour window', async () => {
    const { db, queries } = harness({ enabled: true, text })
    expect(await loadMailRoutineInput(db, { tenantId, messageId, userId, now })).toMatchObject({ userId, text })
    const query = queries[0]
    expect(query.parameters).toEqual(expect.arrayContaining([tenantId, messageId, userId, new Date('2026-11-15T12:00:00Z'), now]))
    expect(query.sql).toContain("assessment.status='complete' AND assessment.needs_decision IS TRUE")
    expect(query.sql).toContain('assessment.source_hash=o.source_hash')
    expect(query.sql).toContain('assessment.user_id=m.user_id')
    expect(query.sql).toContain('settings.user_id=m.user_id')
    expect(query.sql).toContain('NOT o.no_ai_usage')
    expect(query.sql).toContain('account.user_id=m.user_id')
  })
})
