import { randomUUID } from 'node:crypto'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { sql } from 'kysely'
import { createTestDb, createTenantContextTestDb, ensureTenant } from '../tests/heartbeat/test-fixtures'
import { runWithDatabaseTenantContext } from './DatabaseTenantContext'
import { lockProactive } from './ProactivePolicy'
import { ProactiveService } from './ProactiveService'
import { OperationError } from '../utils/errors'

const queue = vi.hoisted(() => ({
  add: vi.fn(async (_name: string, data: unknown, options: { jobId?: string }) => ({ data, id: options.jobId })),
  getJob: vi.fn(async () => null),
  getJobCounts: vi.fn(async () => ({ waiting: 0, active: 0, delayed: 0 })),
}))
vi.mock('../queues', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../queues')>()),
  getWorkPlannerQueue: () => queue,
  resolveAiEmployeeRunQueueForJob: async () => queue,
}))

// Every case gets a fresh tenant; the user already exists in the Schema V1 fixtures.
const userId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2'
const admin = createTestDb(), db = createTenantContextTestDb()
afterAll(async () => { await Promise.all([admin.destroy(), db.destroy()]) })
async function fixture(interval: 5 | 15 | 30 | 60 = 5) {
  const tenantId = randomUUID()
  await ensureTenant(admin, tenantId)
  await sql`INSERT INTO user_roles(id,user_id,tenant_id,role,assigned_by,assigned_at)
    VALUES(${randomUUID()}::uuid,${userId}::uuid,${tenantId}::uuid,'admin',NULL,now())`.execute(admin)
  const asActor = <T>(run: () => T) => runWithDatabaseTenantContext({
    tenantId, userId, tenantRole: 'admin', isPlatformAdmin: false,
  }, run)
  const service = new ProactiveService(db)
  const initial = await asActor(() => service.getOrInitialize(tenantId, userId))
  const configured = await asActor(() => service.updateSettings(tenantId, userId, initial.config_revision, {
    enabled: true, interval_minutes: interval, system_prompt: 'TEST 9.10 isolated service contract.',
    delta_sources: { mail: false, tasks: false, knowledge: false, activity: false },
  }))
  const sessionId = configured.settings.session_id
  const session = () => admin.selectFrom('agent_session').selectAll().where('id', '=', sessionId).executeTakeFirstOrThrow()
  return { tenantId, sessionId, service, configured, asActor, session }
}

describe('Proactive 9.10 service regressions', () => {
  it('preserves the exact due instant for prompt saves and never postpones an already earlier clock', async () => {
    const f = await fixture(30)
    const original = new Date(Date.now() + 20 * 60_000)
    await admin.updateTable('agent_session').set({ next_recheck_at: original }).where('id', '=', f.sessionId).execute()
    const prompt = await f.asActor(() => f.service.updateSettings(f.tenantId, userId,
      f.configured.config_revision, { system_prompt: 'TEST 9.10 edited prompt only.' }))
    expect((await f.session()).next_recheck_at?.getTime()).toBe(original.getTime())
    const before = Date.now()
    const shorter = await f.asActor(() => f.service.updateSettings(f.tenantId, userId,
      prompt.config_revision, { interval_minutes: 15 }))
    const shortened = (await f.session()).next_recheck_at!.getTime()
    expect(shortened).toBeGreaterThanOrEqual(before + 15 * 60_000)
    expect(shortened).toBeLessThanOrEqual(Date.now() + 15 * 60_000)
    const alreadyDue = new Date(Date.now() + 60_000)
    await admin.updateTable('agent_session').set({ next_recheck_at: alreadyDue }).where('id', '=', f.sessionId).execute()
    await f.asActor(() => f.service.updateSettings(f.tenantId, userId,
      shorter.config_revision, { interval_minutes: 30 }))
    expect((await f.session()).next_recheck_at?.getTime()).toBe(alreadyDue.getTime())
  })

  it('admits one wake/turn for distinct concurrent manual keys and a third call during its run, three times', async () => {
    for (let iteration = 0; iteration < 3; iteration += 1) {
      const f = await fixture()
      const [first, second] = await f.asActor(() => Promise.all([
        f.service.requestWake(f.tenantId, userId, `first-${randomUUID()}`),
        f.service.requestWake(f.tenantId, userId, `second-${randomUUID()}`),
      ]))
      expect(first.wake_id).toBeTruthy()
      expect(second.wake_id).toBe(first.wake_id)
      const event = await admin.selectFrom('agent_session_pending_event').selectAll()
        .where('session_id', '=', f.sessionId).where('event_type', '=', 'proactive.wakeup').executeTakeFirstOrThrow()
      const runId = randomUUID(), now = new Date()
      await sql`INSERT INTO agent_session_run(id,tenant_id,session_id,run_type,execution_mode,agent_loop_version,
        chat_turn_id,started_at,tool_scope_snapshot_json)
        VALUES(${runId}::uuid,${f.tenantId}::uuid,${f.sessionId}::uuid,'manual','active',
          ${(await f.session()).agent_loop_version},${event.event_payload.chat_turn_id}::uuid,${now},'{}'::jsonb)`.execute(admin)
      await admin.updateTable('agent_session').set({ active_run_id: runId }).where('id', '=', f.sessionId).execute()
      const third = await f.asActor(() => f.service.requestWake(f.tenantId, userId, `third-${randomUUID()}`))
      expect(third).toEqual({ status: 'already_running', wake_id: first.wake_id })
      const events = await admin.selectFrom('agent_session_pending_event').select('id')
        .where('session_id', '=', f.sessionId).where('event_type', '=', 'proactive.wakeup').execute()
      const turns = await admin.selectFrom('chat_turn').select('id').where('thread_id', '=', f.configured.settings.thread_id).execute()
      const carriers = await admin.selectFrom('chat_messages').select('id')
        .where('thread_id', '=', f.configured.settings.thread_id).where('role', '=', 'system').execute()
      expect(events).toHaveLength(1)
      expect(turns).toHaveLength(1)
      expect(carriers).toHaveLength(1)
      await admin.updateTable('agent_session_run').set({ finished_at: new Date(), stop_reason: 'cancelled' }).where('id', '=', runId).execute()
      await f.asActor(() => f.service.updateSettings(f.tenantId, userId, f.configured.config_revision, { enabled: false }))
      await admin.updateTable('agent_session').set({ active_run_id: null }).where('id', '=', f.sessionId).execute()
    }
  })

  it('reads an existing binding while a concurrent settings writer still holds its advisory lock', async () => {
    const f = await fixture()
    let signalLocked!: () => void, releaseLock!: () => void
    const locked = new Promise<void>((resolve) => { signalLocked = resolve })
    const release = new Promise<void>((resolve) => { releaseLock = resolve })
    const writer = admin.transaction().execute(async (trx) => {
      await lockProactive(trx, f.tenantId, userId)
      signalLocked()
      await release
    })
    await locked
    let guard: ReturnType<typeof setTimeout> | undefined
    const reading = f.asActor(() => f.service.getOrInitialize(f.tenantId, userId))
    try {
      const result = await Promise.race([reading, new Promise<never>((_, reject) => {
        guard = setTimeout(() => reject(new Error('Read waited behind the settings writer lock')), 10_000)
      })])
      expect(result.settings.session_id).toBe(f.sessionId)
      expect(result.config_revision).toBe(f.configured.config_revision)
    } finally {
      if (guard) clearTimeout(guard)
      releaseLock()
      await writer
      await reading.catch(() => undefined)
    }
  })

  it('paginates fixed run fields without leaking large snapshots or inventing zero usage', async () => {
    const f = await fixture()
    const huge = 'private snapshot '.repeat(10_000)
    for (let index = 0; index < 22; index += 1) {
      await sql`INSERT INTO agent_session_run(id,tenant_id,session_id,agent_loop_version,started_at,finished_at,
        model_id,decision_state_after,cumulative_prompt_tokens,cumulative_completion_tokens,tool_scope_snapshot_json)
        VALUES(${randomUUID()}::uuid,${f.tenantId}::uuid,${f.sessionId}::uuid,
          ${(await f.session()).agent_loop_version},${new Date(Date.now() - index * 1_000)},now(),
          'qwen3.8-flash','completed',0,0,${JSON.stringify({ proactive: { config_revision: 7 }, secret_snapshot: huge })}::jsonb)`.execute(admin)
    }
    const first = await f.asActor(() => f.service.getHistory(f.tenantId, userId))
    expect(first.entries).toHaveLength(20)
    expect(first.has_more).toBe(true)
    expect(first.next_cursor).toBeTruthy()
    expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(50 * 1024)
    for (const entry of first.entries) {
      expect(entry.kind).toBe('run')
      expect(entry.value).toMatchObject({ model: 'qwen3.8-flash', config_revision: 7, chat_turn_id: null,
        attempt_count: 0,
        cumulative_prompt_tokens: null, cumulative_completion_tokens: null, cost_usd: null })
      expect(entry.value).not.toHaveProperty('tool_scope_snapshot_json')
      expect(entry.value).not.toHaveProperty('secret_snapshot')
    }
    const second = await f.asActor(() => f.service.getHistory(f.tenantId, userId, first.next_cursor!))
    expect(second.entries).toHaveLength(2)
    expect(second.has_more).toBe(false)
    expect(new Set([...first.entries, ...second.entries].map((entry) => entry.id)).size).toBe(22)
  })

  it('does not turn a different pending cause into a second heartbeat before the last interval elapsed', async () => {
    const f = await fixture(5)
    const processed = new Date(), priorWake = randomUUID()
    await sql`INSERT INTO agent_session_pending_event(id,tenant_id,session_id,event_type,dedupe_key,created_at,processed_at,event_payload)
      VALUES(${priorWake}::uuid,${f.tenantId}::uuid,${f.sessionId}::uuid,'proactive.wakeup',${`completed-${priorWake}`},
        ${processed},${processed},${JSON.stringify({ trigger: 'heartbeat', outcome: 'completed',
          completed_at: processed.toISOString(), deltas: [] })}::jsonb)`.execute(admin)
    // A different pending source may pull this shared session's due pin into the past.
    await admin.updateTable('agent_session').set({ next_recheck_at: new Date(processed.getTime() - 60_000) })
      .where('id', '=', f.sessionId).execute()
    const receipt = await f.asActor(() => f.service.requestWake(f.tenantId, userId, `another-cause-${randomUUID()}`, 'heartbeat'))
    expect(receipt).toEqual({ status: 'not_due', wake_id: null })
    expect((await f.session()).next_recheck_at?.getTime()).toBe(processed.getTime() + 5 * 60_000)
    const events = await admin.selectFrom('agent_session_pending_event').select('id')
      .where('session_id', '=', f.sessionId).where('event_type', '=', 'proactive.wakeup').execute()
    expect(events).toEqual([{ id: priorWake }])
    const turns = await admin.selectFrom('chat_turn').select('id').where('thread_id', '=', f.configured.settings.thread_id).execute()
    expect(turns).toHaveLength(0)
  })

  it('records one admission failure per clock slot, then doubles after three consecutive failed ticks', async () => {
    const f = await fixture()
    const failure = new OperationError('Loop upgrade required.', 'PROACTIVE_LOOP_UPGRADE_REQUIRED', 409)
    let due = new Date(Date.now() - 60_000)
    await admin.updateTable('agent_session').set({ next_recheck_at: due }).where('id', '=', f.sessionId).execute()
    await f.asActor(() => Promise.all(Array.from({ length: 5 }, () =>
      f.service.recordWakeFailure(f.tenantId, userId, due, failure))))
    const failures = () => admin.selectFrom('agent_session_pending_event').selectAll()
      .where('session_id', '=', f.sessionId).where('event_type', '=', 'proactive.wakeup').execute()
    expect(await failures()).toHaveLength(1)
    for (let tick = 2; tick <= 3; tick += 1) {
      due = new Date(Date.now() - tick * 60_000)
      await admin.updateTable('agent_session').set({ next_recheck_at: due }).where('id', '=', f.sessionId).execute()
      const before = Date.now()
      await f.asActor(() => f.service.recordWakeFailure(f.tenantId, userId, due, failure))
      const next = (await f.session()).next_recheck_at!.getTime()
      const interval = tick === 3 ? 10 : 5
      expect(next).toBeGreaterThanOrEqual(before + interval * 60_000)
      expect(next).toBeLessThanOrEqual(Date.now() + interval * 60_000)
    }
    const events = await failures()
    expect(events).toHaveLength(3)
    expect(events.every((event) => event.processed_at && event.event_payload.outcome === 'failed' &&
      event.event_payload.failure_code === 'PROACTIVE_LOOP_UPGRADE_REQUIRED')).toBe(true)
    const history = await f.asActor(() => f.service.getHistory(f.tenantId, userId))
    expect(history.entries.filter((entry) => entry.kind === 'wake')).toHaveLength(3)
  })
})
