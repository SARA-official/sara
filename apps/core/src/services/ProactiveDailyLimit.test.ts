import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import type { BackgroundDailyUsage } from './read-adapters/BackgroundWorkReadAdapter'
vi.hoisted(() => { process.env.DATABASE_URL ??= 'postgresql://unit:tests@127.0.0.1:1/unused' })
const accounting = vi.hoisted(() => ({ read: vi.fn(), binding: vi.fn() }))
vi.mock('./read-adapters/BackgroundWorkReadAdapter', () => ({ readBackgroundDailyUsage: accounting.read }))
vi.mock('./ProactivePolicy', () => ({ readProactiveBinding: accounting.binding }))
import { type ProactiveDailyLimitEvaluation, evaluateProactiveDailyLimit, notifyProactiveDailyLimit, proactiveNotificationRefusal, readDailyLimitProvenance } from './ProactiveDailyLimit'

const tenantId = '81d0c5d3-fd55-4670-a4b7-6a6491dcac54'
const userId = '18dc33a9-0000-4000-8000-000000000001'
const sessionId = '00000000-0000-4000-8000-000000000001'
const now = new Date('2026-11-03T10:00:00.000Z')
const usage = (amount: number, status: 'known' | 'unknown' = 'known'): BackgroundDailyUsage => ({
  cost_usd: status === 'known' ? amount : null, recorded_cost_usd: amount, cost_status: status,
  input_tokens: 20, cached_input_tokens: 10, output_tokens: 5, total_tokens: 25,
  attempts: 1, wakes: 1, time_zone: 'Europe/Vienna',
})
const input = (limit?: number | null, at = now) => ({ tenantId, userId,
  settings: { session_id: sessionId, ...(limit !== undefined ? { daily_limit_usd: limit } : {}) }, now: at })
const provenance = { actor: 'sara_background' as const, requested_by_user_id: userId,
  session_id: sessionId, run_id: 'run', step_id: 'step', wake_id: 'wake' }
// These tests consume an already completed evaluation and exercise the actual notification writer.
// The calendar/accounting evaluation tests remain separate and require the declared calendar package.
const reachedEvaluation = (day = '2026-11-03'): ProactiveDailyLimitEvaluation => ({
  limit_set: true, reached: true, can_wake: false, daily_limit_usd: 0.001,
  recorded_cost_usd: 0.001, cost_status: 'known', day_key: day,
  next_midnight: day === '2026-11-03' ? '2026-11-03T23:00:00.000Z' : '2026-11-04T23:00:00.000Z',
  source_key: `proactive.daily_limit:${day}`, usage: usage(0.001),
})

function notifications() {
  const queries: CompiledQuery[] = [], rows: Array<Record<string, any>> = []
  let producer: Record<string, unknown> | undefined = {run_id: 'a-real-run', step_id: 'a-real-step', wake_id: null}
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
    queries.push(query)
    if (query.sql.includes('from "user_settings"')) return { rows: [{value:{session_id:sessionId,thread_id:'thread'}}] }
    if (query.sql.includes('FROM agent_session_run run JOIN agent_session_step')) return { rows: producer ? [producer] : [] }
    if (query.sql.includes('from "user_profiles"') || query.sql.includes('from user_profiles p')) return { rows: [{ id: 'profile' }] }
    if (query.sql.includes('from "agent_session_run"')) return { rows: [{ tool_scope_snapshot_json: {} }] }
    if (query.sql.startsWith('insert into "user_notification"')) {
      const columns = query.sql.match(/\(([^)]+)\) values/)![1].split(',').map(x => x.trim().replaceAll('"', ''))
      rows.push(Object.fromEntries(columns.map((column, index) => [column, query.parameters[index]])))
      return { rows: [], numAffectedRows: 1n }
    }
    if (query.sql.includes('from "user_notification"')) {
      const key = query.parameters.find(value => typeof value === 'string' && value.startsWith('sara.info:'))
      return { rows: key ? rows.filter(row => row.dedupe_key === key) : rows }
    }
    return { rows: [], numAffectedRows: 0n }
  }, streamQuery: async function* () { yield { rows: [] } } }) as never
  const db = new Kysely<any>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: instance => new PostgresIntrospector(instance), createQueryCompiler: () => new PostgresQueryCompiler() } })
  return { db, rows, queries, setProducer: (value?: Record<string, unknown>) => { producer = value } }
}
beforeEach(() => {
  accounting.read.mockReset().mockResolvedValue(usage(0.001))
  accounting.binding.mockReset().mockResolvedValue({userId,settings:{session_id:sessionId}})
})
describe('9.8 optional daily billed-cost limit mechanism', () => {
  it.each([undefined, null])('unset limit %s does not read accounting or create an Info', async limit => {
    const result = await evaluateProactiveDailyLimit({} as never, input(limit))
    expect(result).toMatchObject({ limit_set: false, reached: false, can_wake: true, cost_status: 'not_checked', usage: null })
    expect(accounting.read).not.toHaveBeenCalled()
    expect(await notifyProactiveDailyLimit({} as never, { tenantId, userId, evaluation: result, provenance }))
      .toMatchObject({ created: false, suppressed: 'limit_not_reached' })
  })
  it('pauses only an explicitly chosen limit, with the actual billed ledger and tokens unchanged', async () => {
    const result = await evaluateProactiveDailyLimit({} as never, input(0.001))
    expect(result).toMatchObject({ limit_set: true, reached: true, can_wake: false, recorded_cost_usd: 0.001,
      day_key: '2026-11-03', source_key: 'proactive.daily_limit:2026-11-03', next_midnight: '2026-11-03T23:00:00.000Z',
      usage: { total_tokens: 25, recorded_cost_usd: 0.001 } })
    expect(accounting.read).toHaveBeenCalledTimes(1)
    expect(accounting.read).toHaveBeenCalledWith(expect.anything(), { tenantId, userId, sessionId, now })
  })
  it('checks the new Vienna day after midnight instead of retaining yesterday’s pause', async () => {
    const before = await evaluateProactiveDailyLimit({} as never, input(0.001, new Date('2026-11-03T22:59:59Z')))
    accounting.read.mockResolvedValue(usage(0))
    const after = await evaluateProactiveDailyLimit({} as never, input(0.001, new Date('2026-11-03T23:00:00Z')))
    expect(before).toMatchObject({ reached: true, day_key: '2026-11-03' })
    expect(after).toMatchObject({ reached: false, can_wake: true, day_key: '2026-11-04', next_midnight: '2026-11-04T23:00:00.000Z' })
  })
  it('uses Vienna wall-clock midnight through both DST changes', async () => {
    const spring = await evaluateProactiveDailyLimit({} as never, input(1, new Date('2026-03-28T23:30:00Z')))
    const autumn = await evaluateProactiveDailyLimit({} as never, input(1, new Date('2026-10-24T22:30:00Z')))
    expect(spring.next_midnight).toBe('2026-03-29T22:00:00.000Z')
    expect(autumn.next_midnight).toBe('2026-10-25T23:00:00.000Z')
  })
  it('distinguishes unknown accounting from reaching the limit rather than assuming zero or a false pause', async () => {
    accounting.read.mockResolvedValue(usage(0, 'unknown'))
    expect(await evaluateProactiveDailyLimit({} as never, input(0.001)))
      .toMatchObject({ reached: false, can_wake: false, cost_status: 'unknown' })
    accounting.read.mockResolvedValue(usage(0.002, 'unknown'))
    expect(await evaluateProactiveDailyLimit({} as never, input(0.001)))
      .toMatchObject({ reached: true, can_wake: false, recorded_cost_usd: 0.002 })
  })
  it('uses the existing REAL notifySaraInfo idempotency so repeated deliveries produce exactly one Info per day', async () => {
    const { db, rows, queries } = notifications()
    const evaluated = reachedEvaluation()
    const first = await notifyProactiveDailyLimit(db, { tenantId, userId, evaluation: evaluated, provenance })
    const second = await notifyProactiveDailyLimit(db, { tenantId, userId, evaluation: evaluated,
      provenance: { ...provenance, run_id: 'a-later-run' } })
    expect(first.created).toBe(true); expect(second).toEqual({ ...first, created: false })
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ type: 'sara.info', href: '/settings/sara/proactive', metadata: {
      source_ref: 'proactive.daily_limit:2026-11-03', needs_decision: false,
    } })
    expect(queries.some(query => /insert into "user_settings"|update "user_settings"/.test(query.sql))).toBe(false)
    expect(queries.find(query => query.sql.includes('from user_profiles p'))?.parameters).toEqual([userId, tenantId])
    const tomorrow = reachedEvaluation('2026-11-04')
    expect((await notifyProactiveDailyLimit(db, { tenantId, userId, evaluation: tomorrow, provenance })).created).toBe(true)
    expect(rows).toHaveLength(2)
    await db.destroy()
  })
  it.each([['never', 'proactive_notify_off'], ['waiting_only', 'proactive_notify_waiting_only']] as const)('does not create a nondecision limit Info under %s', async (notify, reason) => {
    const result = reachedEvaluation()
    expect(await notifyProactiveDailyLimit({} as never, { tenantId, userId, evaluation: result, provenance, notify }))
      .toMatchObject({ created: false, suppressed: reason })
  })
  it('preserves unset notifications and filters waiting_only strictly by needs_decision', () => {
    expect(proactiveNotificationRefusal(undefined, false)).toBeNull()
    expect(proactiveNotificationRefusal(null, false)).toBeNull()
    expect(proactiveNotificationRefusal('waiting_only', false)).toBe('proactive_notify_waiting_only')
    expect(proactiveNotificationRefusal('waiting_only', true)).toBeNull()
    expect(proactiveNotificationRefusal('never', true)).toBe('proactive_notify_off')
  })
  it('reads an actual own B producer and never invents provenance when none exists', async () => {
    const {db,queries,setProducer}=notifications()
    expect(await readDailyLimitProvenance(db,{tenantId,userId,sessionId})).toMatchObject({actor:'sara_background',
      requested_by_user_id:userId,session_id:sessionId,run_id:'a-real-run',step_id:'a-real-step',wake_id:null})
    expect(accounting.binding).toHaveBeenCalledWith(db,tenantId,'thread',userId)
    const owned=queries.find(query=>query.sql.includes('from "user_settings"'))!
    expect(owned.parameters).toEqual([tenantId,userId,'sara.proactive'])
    const actual=queries.find(query=>query.sql.includes('FROM agent_session_run run JOIN agent_session_step'))!
    expect(actual.parameters).toEqual([tenantId,sessionId])
    expect(actual.sql).toContain('step.run_id=run.id AND step.session_id=run.session_id')
    setProducer()
    expect(await readDailyLimitProvenance(db,{tenantId,userId,sessionId})).toBeNull()
    accounting.binding.mockResolvedValue({settings:{session_id:'replacement'}})
    expect(await readDailyLimitProvenance(db,{tenantId,userId,sessionId})).toBeNull()
    await db.destroy()
  })
})
