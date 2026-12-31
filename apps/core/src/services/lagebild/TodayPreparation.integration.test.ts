import { randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect, sql } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const demand = vi.hoisted(() => ({ jobs: [] as Array<{ name: string; data: any; opts: any }> }))
vi.mock('../../queues', async original => ({ ...await original<object>(),
  getHeartbeatDispatchQueue: () => ({ add: async (name: string, data: any, opts: any) => { demand.jobs.push({ name, data, opts }); return { id: opts.jobId } } }) }))

// First, as in the worker: the chat services import each other and load only in this order.
import '../AiEmployeeChatRunRecoveryService'
import { closeDatabase, getDatabase } from '../../config/database-runtime'
import { buildLagebild, dispatchLagebild, prepareLagebildCalendar } from '../../heartbeat/lanes/lagebildLane'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { TodayBriefComposer } from '../today/TodayBriefComposer'
import { requestLagebildReadRefresh } from './LagebildDemandRefresh'
import { LagebildService } from './LagebildService'
import { TodayPreparationSettingsService } from './TodayPreparation'
import { LAGEBILD_BUILD_SECTIONS, type LagebildBuildSection } from './types'

// Before the first connection: the pools keep the function they find.
const texts: string[] = [], query = pg.Client.prototype.query
pg.Client.prototype.query = function (this: any, ...args: any[]) { texts.push(String(args[0]?.text ?? args[0])); return (query as any).apply(this, args) } as never

const url = process.env.SARA_TEST_ADMIN_DATABASE_URL
// One connection for the whole file: it carries the tenant that the source triggers ask for.
const admin = url ? new Kysely<any>({ dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: url, max: 1, idleTimeoutMillis: 0 }) }) }) : null
const tenantId = randomUUID(), otherTenant = randomUUID(), hat = randomUUID(), account = randomUUID()
const [normal, marked, guest, employee, absent, foreign] = Array.from({ length: 6 }, () => randomUUID()) as string[]
const people = { normal, marked, guest, employee, absent } as Record<string, string>
const nameOf = (id: string) => Object.entries(people).find(([, value]) => value === id)?.[0] ?? (id === foreign ? 'foreign' : null)
const run = (query: ReturnType<typeof sql>) => query.execute(admin!)
const actor = { traceId: randomUUID(), actorType: 'user', actorId: normal, source: 'settings' } as never
const as = <T>(userId: string, action: () => Promise<T>) =>
  runWithDatabaseTenantContext({ tenantId, userId, tenantRole: 'admin', isPlatformAdmin: false }, action)
const platform = <T>(action: () => Promise<T>) =>
  runWithDatabaseTenantContext({ tenantId: null, userId: null, tenantRole: 'platform_worker', isPlatformAdmin: true } as never, action)
const data = { task: 'lagebild.refresh', worker_id: 'test', tick_number: 1, tick_started_at: new Date().toISOString() } as never

/** Everything that waits for a minute or for an age of 15 minutes, without waiting. */
const letTimePass = (minutes: number, user?: string) => run(sql`UPDATE lagebild_section SET last_started_at=last_started_at-${minutes}*interval '1 minute',
  as_of=as_of-${minutes}*interval '1 minute',stale_since=stale_since-${minutes}*interval '1 minute' WHERE tenant_id=${tenantId}::uuid AND ${user ? sql`user_id=${user}::uuid` : sql`TRUE`}`)
/** One planning round: who gets which sections built? */
async function round(): Promise<Record<string, string[]>> {
  const planned: Record<string, string[]> = {}
  await platform(() => dispatchLagebild(getDatabase(), { add: async (_name: string, job: any) => {
    const scope = job.lagebild ?? job.calendarPrep, name = nameOf(scope.userId)
    if (name) (planned[name] ??= []).push(scope.section ?? 'prep')
  } } as never, data))
  return planned
}
const section = async (user: string, name: string) => (await sql<any>`SELECT * FROM lagebild_section WHERE tenant_id=${tenantId}::uuid AND user_id=${user}::uuid AND section=${name}`.execute(admin!)).rows[0]
const build = (user: string, name: LagebildBuildSection) => platform(() => new LagebildService(getDatabase()).build({ tenantId, userId: user }, name))
async function buildAll(user: string) {
  for (const name of [...LAGEBILD_BUILD_SECTIONS.filter(value => !['today', 'start_learnings'].includes(value)), 'today'] as LagebildBuildSection[]) {
    await letTimePass(2, user); expect(await build(user, name), name).toMatchObject({ built: true })
  }
}
const set = (change: object) => as(normal, async () => { const service = new TodayPreparationSettingsService(getDatabase())
  return service.update(tenantId, normal, { ...change, expected_revision: (await service.read(tenantId)).revision }, actor) })

describe.skipIf(!url)('for whom "Heute" is prepared', () => {
  beforeAll(async () => {
    vi.stubEnv('HEARTBEAT_ALLOW_ALL_TENANTS', 'true')
    for (const id of [tenantId, otherTenant]) await run(sql`INSERT INTO tenant(id,name,status,settings) VALUES (${id}::uuid,${'Today ' + id},'active','{}')`)
    await run(sql`SELECT set_config('app.tenant_id',${tenantId},false)`)
    for (const [name, id] of [...Object.entries(people), ['foreign', foreign] as const]) {
      const tenant = name === 'foreign' ? otherTenant : tenantId
      await run(sql`INSERT INTO auth.users(id,aud,role,email,encrypted_password) VALUES (${id}::uuid,'authenticated','authenticated',${id + '@test.example.com'},'x')`)
      await run(sql`INSERT INTO user_profiles(id,user_id,email,full_name,tenant_id,role,is_active,preferences) VALUES (${id}::uuid,${id}::uuid,${id + '@test.example.com'},${name},${tenant}::uuid,'user',
        true,${JSON.stringify(name === 'marked' ? { is_test: true } : {})}::jsonb)`)
      await run(sql`INSERT INTO user_roles(tenant_id,user_id,role) VALUES (${tenant}::uuid,${id}::uuid,'admin') ON CONFLICT DO NOTHING`)
    }
    // Neither the profile nor its mark says who is a guest or an AI employee: only these tables do.
    await run(sql`INSERT INTO agent(id,name,role,tenant_id,agent_key,display_name,harness) VALUES (${employee}::uuid,'TEST','planner',${tenantId}::uuid,${'k' + employee},'TEST','codex')`)
    await run(sql`INSERT INTO guest_access(tenant_id,account_user_id,main_user_id,agent_id,name) VALUES (${tenantId}::uuid,${guest}::uuid,${normal}::uuid,${employee}::uuid,'TEST')`)
    await run(sql`INSERT INTO hats(id,tenant_id,name) VALUES (${hat}::uuid,${tenantId}::uuid,'Today')`)
    await run(sql`INSERT INTO integration_account(id,tenant_id,user_id,account_label,provider,provider_account_id,status) VALUES (${account}::uuid,${tenantId}::uuid,${normal}::uuid,'T','google',${account},'active')`)
    // All of them have sections already, long out of date, as on Demo.
    for (const id of Object.values(people)) for (const name of LAGEBILD_BUILD_SECTIONS)
      await run(sql`INSERT INTO lagebild_section(tenant_id,user_id,section,as_of,last_started_at,stale_since) VALUES (${tenantId}::uuid,${id}::uuid,${name},now()-interval '30 days',now()-interval '30 days',now()-interval '30 days')`)
  })
  beforeEach(() => { demand.jobs.length = 0 })
  afterAll(async () => { vi.unstubAllEnvs(); pg.Client.prototype.query = query; await admin?.destroy(); await closeDatabase() })

  it('prepares it for real members without any setting, and never for a test account, a guest or an AI employee', async () => {
    const planned = await round()
    expect(Object.keys(planned).sort()).toEqual(['absent', 'foreign', 'normal'])
    expect(planned.normal).toHaveLength(LAGEBILD_BUILD_SECTIONS.length - 1)
  })

  it('offers exactly the members, and refuses to switch anybody else', async () => {
    const state = await as(normal, () => new TodayPreparationSettingsService(getDatabase()).read(tenantId))
    expect(state).toMatchObject({ new_members: true, revision: 0 })
    expect(Object.fromEntries(state.members.map(member => [nameOf(member.user_id), member.prepared]))).toEqual({ absent: true, marked: false, normal: true })
    for (const id of [guest, employee, foreign]) await expect(set({ members: { [id]: true } })).rejects.toMatchObject({ code: 'TODAY_PREPARATION_MEMBER_UNKNOWN' })
  })

  it('follows the setting from the next round on, with one reading per round', async () => {
    // Exactly what the prepared step for the owner's workspace writes: he alone, new members off.
    const state = await set({ new_members: false, members: { [normal]: true, [absent]: false, [marked]: false } })
    expect(state.members.filter(member => member.prepared).map(member => nameOf(member.user_id))).toEqual(['normal'])
    texts.length = 0
    const planned = await round()
    expect(Object.keys(planned).sort()).toEqual(['foreign', 'normal'])
    expect(texts.filter(text => text.includes('tenant_settings AS setting'))).toHaveLength(1)
    // A guest or an AI employee stays out even if somebody writes him into the list.
    await run(sql`UPDATE tenant_settings SET value=jsonb_set(value,'{members}',(value->'members')||${JSON.stringify({ [guest]: true, [employee]: true })}::jsonb) WHERE tenant_id=${tenantId}::uuid`)
    expect(Object.keys(await round()).sort()).toEqual(['foreign', 'normal'])
    // The jobs of a round ask nothing more, and a job queued earlier for somebody who is off ends without a trace.
    const before = await section(absent, 'tasks')
    for (const user of [marked, guest, employee, absent]) {
      expect(await platform(() => buildLagebild(getDatabase(), { ...data as object, lagebild: { tenantId, userId: user, section: 'tasks' } } as never))).toEqual({ built: false })
      expect(await platform(() => prepareLagebildCalendar(getDatabase(), { ...data as object, calendarPrep: { tenantId, userId: user, eventId: randomUUID(), startAt: new Date().toISOString() } } as never))).toEqual({ sent: false })
    }
    expect(await section(absent, 'tasks')).toEqual(before)
  }, 120_000)

  it.each(['marked', 'absent'])('builds the page once when %s opens it, and does not keep it up', async name => {
    const user = people[name]!, scope = { tenantId, userId: user }
    await run(sql`UPDATE lagebild_section SET as_of=NULL,last_started_at=NULL WHERE user_id=${user}::uuid AND section='today'`)
    expect((await as(user, () => requestLagebildReadRefresh(getDatabase(), scope))).refreshing).toEqual({ as_of: expect.any(String) })
    expect(demand.jobs).toHaveLength(1)
    expect(demand.jobs[0]!.data.lagebild).toMatchObject({ section: 'today', onDemand: true })
    expect(demand.jobs[0]!.data.lagebild.before).toHaveLength(LAGEBILD_BUILD_SECTIONS.length - 2)
    expect(await platform(() => buildLagebild(getDatabase(), demand.jobs[0]!.data))).toMatchObject({ built: true })
    expect((await section(user, 'today')).payload.today.page).toBeTruthy()
    expect(Date.now() - new Date((await section(user, 'today')).as_of).getTime()).toBeLessThan(60_000)
    // The change events still say that something is new; nobody rebuilds it for that.
    await run(sql`INSERT INTO task(tenant_id,hat_id,title) VALUES (${tenantId}::uuid,${hat}::uuid,'later')`)
    await letTimePass(20, user)
    expect((await round())[name]).toBeUndefined()
    // Further reads belong to the same visit: the queue holds them back for the gap that ends a visit.
    demand.jobs.length = 0
    await as(user, () => requestLagebildReadRefresh(getDatabase(), scope))
    expect(demand.jobs[0]!.opts.deduplication).toEqual({ id: `lagebild-opening-${tenantId}-${user}`, ttl: 30 * 60_000, extend: true })
  }, 120_000)

  it('serves somebody who is off when he asks for a rebuild himself', async () => {
    await letTimePass(20, absent)
    await run(sql`UPDATE lagebild_section SET stale_since=now()-interval '2 minutes',payload=jsonb_set(payload,'{rebuild_request}','{"request_id":"r","target_dirty_version":"0"}') WHERE user_id=${absent}::uuid AND section='tasks'`)
    expect((await round()).absent).toEqual(['tasks'])
    expect(await platform(() => buildLagebild(getDatabase(), { ...data as object, lagebild: { tenantId, userId: absent, section: 'tasks', requested: true } } as never))).toMatchObject({ built: true })
    await letTimePass(20, absent)
    expect((await round()).absent).toBeUndefined()
  }, 120_000)

  describe('"Heute" of a member it is prepared for never gets old', () => {
    const today = async () => { const row = await section(normal, 'today'); return { dirty: String(row.dirty_version), stale: row.stale_since !== null } }
    const partOf = async (name: string) => (await as(normal, () => new TodayBriefComposer(getDatabase()).read({ tenantId, userId: normal }))).parts[name]!
    beforeAll(async () => { await buildAll(normal) }, 180_000)

    it('is not rebuilt for a section with the same content, and still shows its newer stand', async () => {
      const before = await today()
      expect(before.stale).toBe(false)
      for (const name of LAGEBILD_BUILD_SECTIONS.filter(value => !['today', 'start_learnings'].includes(value))) {
        await letTimePass(2, normal)
        const built = await build(normal, name), row = await section(normal, name)
        expect(built).toMatchObject({ built: true })
        expect(row.payload.build_info.unchanged, name).toBe(true)
        expect((await partOf(name)).as_of, name).toBe(new Date(row.as_of).toISOString())
      }
      expect(await today()).toEqual(before)
    }, 120_000)

    it.each([
      ['a changed task', 'tasks', () => sql`INSERT INTO task(tenant_id,hat_id,title,assignee_user_profile_id) VALUES (${tenantId}::uuid,${hat}::uuid,${'new ' + randomUUID()},${normal}::uuid)`],
      ['a changed calendar entry', 'calendar', () => sql`INSERT INTO calendar_event(tenant_id,user_id,source_provider,source_account_id,source_object_id,title,start_time,end_time)
        VALUES (${tenantId}::uuid,${normal}::uuid,'google',${account}::uuid,${randomUUID()},'new entry',now()+interval '1 hour',now()+interval '2 hours')`],
      ['a new mail', 'important_mail', () => sql`INSERT INTO email_message(tenant_id,user_id,source_provider,source_account_id,source_object_id,subject,received_at,direction)
        VALUES (${tenantId}::uuid,${normal}::uuid,'google',${account}::uuid,${randomUUID()},'new mail',now(),'inbound')`],
    ])('is rebuilt after %s', async (_name, source, change) => {
      await letTimePass(2, normal)
      if ((await today()).stale) expect(await build(normal, 'today')).toMatchObject({ built: true })
      await run(change())
      // The database marks the source at once; the round builds it.
      expect((await section(normal, source)).stale_since).not.toBeNull()
      await letTimePass(2, normal)
      expect((await round()).normal).toContain(source)
      const hash = (await section(normal, source)).payload.build_info.content_hash
      expect(await build(normal, source as LagebildBuildSection)).toMatchObject({ built: true })
      const row = await section(normal, source)
      // New content always reaches Today; a mail no rule calls important leaves its content as it was.
      expect((await today()).stale).toBe(row.payload.build_info.content_hash !== hash)
      if (source !== 'important_mail') expect((await today()).stale).toBe(true)
      await letTimePass(2, normal)
      if ((await today()).stale) expect((await round()).normal).toContain('today')
    }, 120_000)

    it('is not rebuilt for its age alone; opening it after a pause shows since when, and builds it anew', async () => {
      await buildAll(normal); await letTimePass(2, normal)
      if ((await today()).stale) { await build(normal, 'today'); await letTimePass(2, normal) }
      const open = () => as(normal, () => requestLagebildReadRefresh(getDatabase(), { tenantId, userId: normal }))
      const day = async () => run(sql`UPDATE lagebild_section SET built_local_day=(now() AT TIME ZONE 'Europe/Vienna')::date WHERE user_id=${normal}::uuid`)
      await letTimePass(180, normal); await day()
      expect((await round()).normal).toBeUndefined()
      const opened = await open(); await opened.queued
      const asked = demand.jobs.map(job => job.data.lagebild.section)
      expect(asked.sort()).toEqual(LAGEBILD_BUILD_SECTIONS.filter(name => name !== 'start_learnings').sort())
      const oldest = (await sql<any>`SELECT min(as_of) AS as_of FROM lagebild_section WHERE user_id=${normal}::uuid AND section<>'start_learnings'`.execute(admin!)).rows[0].as_of
      expect(opened.refreshing).toEqual({ as_of: new Date(oldest).toISOString() })
      for (const name of [...asked.filter(value => value !== 'today'), 'today']) expect(await build(normal, name)).toMatchObject({ built: true })
      // Everything is new: the page stops asking.
      expect((await today()).stale).toBe(false)
      expect((await open()).refreshing).toBeNull()
    }, 180_000)

    it('is rebuilt on a new day, without any change', async () => {
      await letTimePass(2, normal); await build(normal, 'today'); await letTimePass(2, normal)
      await run(sql`UPDATE lagebild_section SET built_local_day=built_local_day-1 WHERE user_id=${normal}::uuid AND section='today'`)
      expect((await round()).normal).toContain('today')
    }, 120_000)
  })
})
