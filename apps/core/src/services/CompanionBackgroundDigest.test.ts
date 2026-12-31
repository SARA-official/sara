import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { getDatabase } from '../config/database'
import { CompanionBackgroundDigest, COMPANION_BACKGROUND_OFF } from './CompanionBackgroundDigest'

vi.mock('../config/database', () => ({ getDatabase: vi.fn() }))
const handoff = vi.hoisted(() => ({ enabled:vi.fn(),pending:vi.fn() }))
vi.mock('./BResultService', () => ({ BResultService: class { outputViaCEnabled=handoff.enabled;readPendingHandoffs=handoff.pending } }))
vi.mock('../ai-employees/canonical/promptContext', () => ({
  loadCanonicalPromptPreferences: vi.fn(async () => ({ settings_time_zone: 'Europe/Vienna' })),
  resolveCanonicalPromptTemporalContext: vi.fn(() => ({ time_zone: 'Europe/Vienna' })),
  resolveServerTimeZone: vi.fn(() => 'UTC'),
}))

const tenant = 'tenant-test', user = 'user-test', thread = 'b-thread', session = 'b-session'
const since = new Date('2026-11-02T10:00:00Z'), until = new Date('2026-11-02T11:00:00Z')
const uuid = '11111111-1111-4111-8111-111111111111'
const binding = { value: { enabled: true, thread_id: thread, session_id: session } }

function database(rows: Record<string, unknown[]>) {
  const calls: Array<{ table: string; where: unknown[][]; limit?: number }> = []
  const db = { selectFrom(table: string) {
    const call = { table, where: [] as unknown[][], limit: undefined as number | undefined }
    calls.push(call)
    const query: any = {
      select: () => query,
      $if: (enabled: boolean, apply: (value: any) => any) => enabled ? apply(query) : query,
      innerJoin: () => query,
      where: (...args: unknown[]) => { call.where.push(args); return query },
      orderBy: () => query,
      limit: (limit: number) => { call.limit = limit; return query },
      execute: async () => rows[table] ?? [],
      executeTakeFirst: async () => rows[table]?.[0],
    }
    return query
  } }
  return { db: db as unknown as ReturnType<typeof getDatabase>, calls }
}

describe('CompanionBackgroundDigest W3', () => {
  beforeEach(() => { vi.clearAllMocks();handoff.enabled.mockResolvedValue(false);handoff.pending.mockResolvedValue([]) })

  it.each([undefined, { value: { enabled: false } }])('returns the exact off message without initializing or reading B data', async setting => {
    const { db, calls } = database({ user_settings: setting ? [setting] : [] })
    expect(await new CompanionBackgroundDigest(db).read(tenant, user, since, until)).toEqual({
      block: COMPANION_BACKGROUND_OFF, stateKey: 'off', hasNew: false,
    })
    expect(calls).toEqual([{ table: 'user_settings', where: [
      ['tenant_id', '=', tenant], ['user_id', '=', user], ['key', '=', 'sara.proactive'],
    ], limit: undefined }])
  })

  it('refuses a binding to an unowned B thread before reading its conversation or actions', async () => {
    const { db, calls } = database({ user_settings: [binding] })
    await expect(new CompanionBackgroundDigest(db).read(tenant, user, since, until))
      .rejects.toThrow('COMPANION_BACKGROUND_BINDING_UNAVAILABLE')
    expect(calls.map(call => call.table)).toEqual(['user_settings', 'chat_threads'])
    expect(calls[1].where).toContainEqual(['owner_user_id', '=', user])
  })

  it('reports fresh info and action truthfully, with bounded previews and exact coverage', async () => {
    const { db, calls } = database({
      user_settings: [binding], chat_threads: [{ id: thread }],
      agent_session: [{ next_recheck_at: new Date('2026-11-02T12:00:00Z') }],
      user_notification: [{ created_at: until, title: 'TEST info', body: 'Needs a decision',
        metadata: { urgency: 'time_critical', needs_decision: true }, resolved_at: null, total_count: 11 }],
      chat_messages: [{ created_at: until, content: 'x'.repeat(601), total_count: 4 }],
      agent_session_step: [{ created_at: until, tool_key: 'task_create', result_status: 'success', total_count: 12,
        result_json: { tool_result: JSON.stringify({ task: { title: `TEST task ${uuid}` }, raw_secret: 'DO NOT COPY' }) } }],
    })
    const result = await new CompanionBackgroundDigest(db).read(tenant, user, since, until)
    expect(result.hasNew).toBe(true)
    expect(result.block).toContain('My own background work since Monday, 2 November 2026')
    expect(result.block).toContain('prepared is not sent')
    expect(result.block).toContain('TEST info — Needs a decision (time-critical: true; decision needed: true; done: false)')
    expect(result.block).toContain('task_create; result status: success; object: TEST task [internal identifier]')
    expect(result.block).not.toContain(uuid)
    expect(result.block).not.toContain('DO NOT COPY')
    expect(result.block).toContain('preview: first 600 characters')
    expect(result.block).not.toContain('x'.repeat(601))
    expect(result.block).toContain('1 of 11 Info from SARA shown')
    expect(result.block).toContain('1 of 4 background replies shown')
    expect(result.block).toContain('1 of 12 actions shown')
    for (const call of calls.filter(call => call.table !== 'chat_messages')) expect(call.where).toContainEqual(['tenant_id', '=', tenant])
    const notices = calls.find(call => call.table === 'user_notification')!
    expect(notices.where).toContainEqual(['user_id', '=', user])
    expect(notices.where).toContainEqual(['type', '=', 'sara.info'])
    expect(notices.limit).toBe(10)
    const replies = calls.find(call => call.table === 'chat_messages')!
    expect(replies.where).toContainEqual(['owner_thread.tenant_id', '=', tenant])
    expect(replies.where).toContainEqual(['owner_thread.owner_user_id', '=', user])
    expect(replies.where).toContainEqual(['chat_messages.thread_id', '=', thread])
    expect(replies.where).toContainEqual(['chat_messages.role', '=', 'assistant'])
    expect(replies.limit).toBe(3)
    const steps = calls.find(call => call.table === 'agent_session_step')!
    expect(steps.where).toContainEqual(['session_id', '=', session])
    const tools = steps.where.find(condition => condition[0] === 'tool_key')![2] as string[]
    expect(tools).toContain('task_create')
    expect(tools).not.toContain('workspace_read')
    expect(steps.limit).toBe(10)
    for (const call of [notices, steps]) {
      expect(call.where).toContainEqual(['created_at', '>', since])
      expect(call.where).toContainEqual(['created_at', '<=', until])
    }
    expect(replies.where).toContainEqual(['chat_messages.created_at', '>', since])
    expect(replies.where).toContainEqual(['chat_messages.created_at', '<=', until])
  })

  it('emits no new block with no fresh rows, and keeps the state key stable as the cursor advances', async () => {
    const { db } = database({ user_settings: [binding], chat_threads: [{ id: thread }],
      agent_session: [{ next_recheck_at: null }] })
    const digest = new CompanionBackgroundDigest(db)
    const first = await digest.read(tenant, user, since, until)
    expect(first).toEqual({ block: '', stateKey: '{"enabled":true,"next_recheck_at":null}', hasNew: false,
      stateLine: 'My background work is switched on; next scheduled wake: none.' })
    expect(await digest.read(tenant, user, until, new Date(until.getTime() + 60000))).toEqual(first)
  })
  it('leaves pending handoffs for Core and retains the unledgered legacy info reader when ON', async () => {
    handoff.enabled.mockResolvedValue(true)
    const {db,calls}=database({user_settings:[binding],chat_threads:[{id:thread}],agent_session:[{next_recheck_at:null}]})
    const result=await new CompanionBackgroundDigest(db).read(tenant,user,since,until)
    expect(calls.some(call=>call.table==='user_notification')).toBe(true)
    expect(result.block).toBe('')
    expect(result.hasNew).toBe(false)
    expect(handoff.pending).not.toHaveBeenCalled()
    for(const table of ['user_notification','chat_messages','agent_session_step']) {
      expect(calls.find(call=>call.table===table)!.where.some(args=>args.length===1)).toBe(true)
    }
  })
})
