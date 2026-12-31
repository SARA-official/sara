import { createHash } from 'node:crypto'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import { describe, expect, it } from 'vitest'
import type { Database } from '../../../config/database'
import { foregroundContactSourceAllowed, type ForegroundContactRequestProof } from './ForegroundContactSource'
import type { AutoContactInput } from './AutoContactCreator'

const tenantId = '00000000-0000-4000-8000-000000000001'
const userId = '11111111-1111-4111-8111-111111111111'
const turnId = '22222222-2222-4222-8222-222222222222'
const threadId = '33333333-3333-4333-8333-333333333333'
const runId = '44444444-4444-4444-8444-444444444444'
const sessionId = '55555555-5555-4555-8555-555555555555'
const messageId = '66666666-6666-4666-8666-666666666666'
const agentId = '88888888-8888-4888-8888-888888888888'
const question = 'Lege DI Dr. TEST Familie, MBA hier als Kontakt an.'
const target = { kind: 'person' as const, name: 'TEST Familie', display_name: 'DI Dr. TEST Familie, MBA',
  honorific_prefix: ['DI', 'Dr'], post_nominals: ['MBA'], create_requested: true as const }
const intent = { purpose: 'person' as const, targets: [target], explicit_contact_create: true as const, contact_create_targets: [target] }
const proof: ForegroundContactRequestProof = { sessionId, sourceMessageId: messageId, leaseOwner: 'TEST-worker', leaseGeneration: 7, intent }
function input(overrides: Partial<AutoContactInput> = {}): AutoContactInput {
  return { tenantId, userId, agentId, firstName: 'TEST', lastName: 'Familie', titleBefore: 'DI Dr.', titleAfter: 'MBA',
    source: { kind: 'chat_contact_request', id: turnId, turnId, threadId, runId, question }, foregroundRequest: proof, ...overrides }
}
function decision() { return { schema: 'sara.chat-feedback-decision.v1',
  source_hash: createHash('sha256').update(question).digest('hex'),
  scope: { tenant_id: tenantId, thread_id: threadId, turn_id: turnId, actor_id: userId, session_id: sessionId, message_id: messageId, agent_id: agentId },
  feedback: { kind: 'full', read_bundle: intent } } }
function database(rows: unknown[]) {
  const statements: CompiledQuery[] = []
  const db = new Kysely<Database>({ dialect: { createAdapter: () => new PostgresAdapter(),
    createDriver: () => new DummyDriver(), createIntrospector: db => new PostgresIntrospector(db),
    createQueryCompiler: () => new PostgresQueryCompiler() } })
  const original = db.getExecutor()
  viablyOverride(original, async query => { statements.push(query); return { rows: rows.shift() as any[] ?? [] } })
  return { db, statements }
}
function viablyOverride(executor: any, run: (query: CompiledQuery) => Promise<{ rows: unknown[] }>) {
  executor.executeQuery = run
}

describe('foreground contact write source admission', () => {
  it('requires the private exact receipt before any database read', async () => {
    const { db, statements } = database([])
    expect(await foregroundContactSourceAllowed(db, input({ foregroundRequest: undefined }))).toBe(false)
    expect(statements).toHaveLength(0)
  })
  it('rejects an absent agent rather than borrowing another active agent context', async () => {
    const { db, statements } = database([])
    expect(await foregroundContactSourceAllowed(db, input({ agentId: null }))).toBe(false)
    expect(statements).toHaveLength(0)
  })
  it('admits only the source-bound Jev target under current role/run lease fences', async () => {
    const { db, statements } = database([[{ decision: decision() }]])
    expect(await foregroundContactSourceAllowed(db, input())).toBe(true)
    expect(statements[0]!.sql).toContain('run.lease_generation=')
    expect(statements[0]!.sql).toContain('run.lease_expires_at>clock_timestamp()')
    expect(statements[0]!.sql).toContain('turn.cancel_requested_at IS NULL')
    expect(statements[0]!.sql).toContain('blocked.no_ai_usage')
    expect(statements[0]!.sql).toContain('FOR SHARE OF turn,thread,message,run,membership,event')
    expect(statements[0]!.parameters).toContain(userId)
    expect(statements[0]!.parameters).toContain('TEST-worker')
    expect(statements[0]!.parameters).toContain(7)
  })
  it.each(['lease_or_policy_denied','wrong_actor','wrong_agent','changed_source','forged_create'])('rejects %s', async reason => {
    const value = decision()
    if (reason === 'wrong_actor') value.scope.actor_id = 'another-user'
    if (reason === 'wrong_agent') value.scope.agent_id = 'another-agent'
    if (reason === 'changed_source') value.source_hash = 'a'.repeat(64)
    if (reason === 'forged_create') value.feedback.read_bundle = { ...intent, explicit_contact_create: undefined } as any
    const { db } = database([reason === 'lease_or_policy_denied' ? [] : [{ decision: value }]])
    expect(await foregroundContactSourceAllowed(db, input())).toBe(false)
  })
  it('rechecks the prepared Google source version and exact channel rather than merging by name', async () => {
    const externalSource = { id: '77777777-7777-4777-8777-777777777777', version: 'etag-1', email: 'test@example.test' }
    const current = database([[{ decision: decision() }], [{ id: externalSource.id }]])
    expect(await foregroundContactSourceAllowed(current.db, input({ email: externalSource.email,
      foregroundRequest: { ...proof, externalSource } }))).toBe(true)
    const stale = database([[{ decision: decision() }], []])
    expect(await foregroundContactSourceAllowed(stale.db, input({ email: externalSource.email,
      foregroundRequest: { ...proof, externalSource } }))).toBe(false)
    expect(stale.statements[1]!.sql).toContain('e.user_id=')
    expect(stale.statements[1]!.sql).toContain('account.status')
    expect(stale.statements[1]!.parameters).toContain('etag-1')
  })
})
