import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Database } from '../../config/database'
import type { AIModelGateway } from '../../ai-runtime/gateway/AIModelGateway'
vi.hoisted(() => { process.env.DATABASE_URL ??= 'postgresql://unit:tests@127.0.0.1:1/unused' })
const canonicalCalendarRead = vi.hoisted(() => vi.fn())
const canonicalCalendarSet = vi.hoisted(() => vi.fn())
vi.mock('../../ai-employees/canonical/tools/executor/shared', () => ({ loadCalendarEventById: canonicalCalendarRead, loadCalendarEventsByIds: canonicalCalendarSet }))
import { EmailOpenThreadJudgmentService } from './EmailOpenThreadJudgment'

type NativeIntentResult = Awaited<ReturnType<AIModelGateway['evaluateNativeIntent']>>

const tenant = '00000000-0000-4000-8000-000000000001'
const user = '00000000-0000-4000-8000-000000000002'
const ids = ['00000000-0000-4000-8000-000000000003','00000000-0000-4000-8000-000000000004']
const refs = ids.map(id => `email_message:${id}`)
const account = '00000000-0000-4000-8000-000000000005'
const calendarIds = ['00000000-0000-4000-8000-000000000006', '00000000-0000-4000-8000-000000000007']
const exactVersion = '2026-11-05 12:00:00.123456+00'
function fixture() {
  const queries: CompiledQuery[] = [], cache = new Map<string, unknown>(), legacyCache = new Map<string, unknown>(), currentCacheOverride = new Map<string, unknown>()
  let setReads = false, admitted = true, threaded = false, text = 'Please join the meeting; no acceptance or rejection has been observed.'
  let calendarCandidates: string[] = []
  let currentNow = new Date('2026-11-05T12:00:00.000Z')
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({
    executeQuery: async (query: CompiledQuery) => {
      queries.push(query)
      const hash = query.parameters.find(value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value)) as string
      const id = query.parameters.find(value => ids.includes(value as string)) as string
      const source = (id: string) => ({ id, thread_id: threaded ? ids[1] : null, user_id: user, source_account_id: account,
        subject: 'Meeting', from_email_norm: 'guest@example.invalid', body: text, body_source: 'body_text',
        to_addrs: [{email:'owner@example.invalid',name:'Owner'}], cc_addrs: [], owner_address:'owner@example.invalid',
        provider_flags: {}, message_at: '2026-11-05T12:00:00.123Z',
        updated_at: query.sql.includes('m.updated_at::text AS updated_at') ? exactVersion : new Date('2026-11-05T12:00:00.123Z') })
      if (query.sql.includes('email_open_thread_source')) return { rows: admitted ? [source(id)] : [] }
      if (query.sql.includes('email_open_thread_set_')) {
        if (!setReads || !admitted) return { rows: [] }
        const asked = (query.parameters.filter(Array.isArray) as string[][]).flat()
        if (query.sql.includes('set_sources')) return { rows: ids.filter(id => asked.includes(id)).map(source) }
        if (query.sql.includes('set_cached')) return { rows: [...cache.entries()].filter(([key]) => asked.includes(key.slice(0, 36)))
          .map(([key, judgment]) => ({ email_message_id: key.slice(0, 36), user_id: user, source_hash: key.slice(36), judgment })) }
        if (query.sql.includes('set_calendar')) return { rows: calendarCandidates.map(id => ({ id, account_id: account, meeting_id: '12345678901' })) }
        return { rows: [] }
      }
      if (query.sql.includes('email_open_thread_context')) return { rows: [
        { id: ids[1], message_kind: 'received', body_source: 'body_text', body: 'Earlier request. '.repeat(30)+'Please choose a monthly rate.', message_at:'2026-11-04T09:00:00.000Z' },
        { id: user, message_kind: 'sent', body_source: 'body_text', body: 'Owner response to the earlier part.', message_at:'2026-11-04T10:00:00.000Z' },
        { id: ids[0], message_kind: 'received', body_source: 'body_text', body: text, message_at:'2026-11-05T12:00:00.123Z' },
      ] }
      if (query.sql.includes('email_open_thread_calendar_candidates')) return { rows: calendarCandidates.map(id => ({ id })) }
      if (query.sql.includes('email_open_thread_cached_legacy')) return { rows: legacyCache.has(id) ? [{ judgment: legacyCache.get(id) }] : [] }
      if (query.sql.includes('email_open_thread_cached')) return { rows: currentCacheOverride.has(id)
        ? [{ judgment: currentCacheOverride.get(id) }] : cache.has(id+hash) ? [{ judgment: cache.get(id+hash) }] : [] }
      if (query.sql.includes('email_open_thread_store')) {
        // Match PostgreSQL's exact timestamptz equality: the driver's Date round-trip
        // loses microseconds and the fenced INSERT then returns no row.
        if (!query.parameters.includes(exactVersion)) return { rows: [] }

        const judgment = JSON.parse(query.parameters.find(value => typeof value === 'string' && value.startsWith('{"is_open"')) as string)
        cache.set(id+hash, judgment)
        return { rows: [{ judgment }] }
      }
      return { rows: [] }
    }, streamQuery: async function* () { throw new Error('unused') },
  }) as never
  const db = new Kysely<Database>({ dialect: {
    createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler(),
  } })
  const evaluate = vi.fn(async (_input: unknown): Promise<NativeIntentResult> => ({ status: 'completed' as const, provider: 'typesafe' as const,
    trace_id: 'test', model: 'jev-test', answers: {
      kind: { type: 'choice' as const, choice: 'invitation', confidence: 0.95 },
      deadline: { type: 'noul' as const, noul: 0.1 }, urgent: { type: 'noul' as const, noul: 0.1 },
      needs_decision: { type: 'noul' as const, noul: 0.1 },
      event_date_precision: { type:'choice' as const, choice:'unknown', confidence:0.99 },
    } }))
  return { db, queries, evaluate, readSets: () => { setReads = true }, setCalendarIds: (value: string[]) => { calendarCandidates = value }, deny: () => { admitted = false }, change: () => { text += ' Changed content.' },
    fullThread: () => { threaded = true }, setText:(value:string)=>{text=value}, advanceNow:(value:string)=>{currentNow=new Date(value)},
    seedLegacy:(id:string,judgment:unknown)=>{legacyCache.set(id,judgment)},
    seedCurrent:(id:string,judgment:unknown)=>{currentCacheOverride.set(id,judgment)},
    storedFor:(id:string)=>[...cache.entries()].find(([key])=>key.startsWith(id))?.[1], now:()=>currentNow }
}
afterEach(() => { vi.unstubAllEnvs(); canonicalCalendarRead.mockReset(); canonicalCalendarSet.mockReset() })
describe('5.62 on-demand open thread judgment', () => {
  it('supplies the complete authorized selected thread, including earlier requests and owner responses, in one judgment', async () => {
    const f=fixture();f.fullThread()
    try {
      const service=new EmailOpenThreadJudgmentService(f.db,{evaluate:f.evaluate,now:f.now})
      await service.judge({tenantId:tenant,userId:user,refs:refs.slice(0,1)})
      const evaluated=f.evaluate.mock.calls[0]![0] as {state:{thread:Array<{id:string;message_kind:string;body:string;message_at:string}>}}
      expect(evaluated.state.thread).toHaveLength(3)
      expect(evaluated.state.thread[0]!.body).toHaveLength('Earlier request. '.repeat(30).length+'Please choose a monthly rate.'.length)
      expect(evaluated.state.thread[0]!.body).toContain('Please choose a monthly rate.')
      expect(evaluated.state.thread[1]!.message_kind).toBe('sent')
      expect(evaluated.state.thread[0]!.message_at).toBe('2026-11-04T09:00:00.000Z')
      expect(f.evaluate).toHaveBeenCalledOnce()
      const context=f.queries.find(query=>query.sql.includes('email_open_thread_context'))!
      expect(context.sql).toContain('policy.no_ai_usage OR policy.deleted_at IS NOT NULL')
      expect(context.sql).toContain('readable_mailbox.user_id = "m"."user_id"')
      expect(context.sql).toMatch(/ORDER BY COALESCE\(m\.received_at,m\.sent_at,m\.ingested_at\),m\.id\s*$/u)
      expect(context.parameters).toEqual(expect.arrayContaining([tenant,user,ids[1]]))
      await service.judge({tenantId:tenant,userId:user,refs:refs.slice(0,1)})
      expect(f.evaluate).toHaveBeenCalledOnce()
    } finally {await f.db.destroy()}
  })
  it('judges only listed representatives, stores invitation provenance and makes zero calls on the second read', async () => {
    const f = fixture()
    try {
      const service = new EmailOpenThreadJudgmentService(f.db, { evaluate: f.evaluate, now:f.now })
      const first = await service.judge({ tenantId: tenant, userId: user, refs })
      expect(f.evaluate).toHaveBeenCalledTimes(2)
      const evaluated = f.evaluate.mock.calls[0]![0] as {state:{mailbox_owner_address:string;to:unknown[]}}
      expect(evaluated.state.mailbox_owner_address).toBe('owner@example.invalid')
      expect(evaluated.state.to).toEqual([{email:'owner@example.invalid',name:'Owner'}])
      expect(first.get(refs[0]!)).toMatchObject({ is_open: true, kind: 'invitation',
        reason: 'invitation_without_observed_acceptance_or_rejection', model: 'jev-test', assessed_at: expect.any(String) })
      expect(await service.judge({ tenantId: tenant, userId: user, refs })).toEqual(first)
      expect(f.evaluate).toHaveBeenCalledTimes(2)
      const source = f.queries.find(query => query.sql.includes('email_open_thread_source'))!
      expect(source.sql).toContain('readable_mailbox.user_id = "m"."user_id"')
      expect(source.parameters).toContain('mailbox_read_grants')
      expect(source.sql).toContain('policy.no_ai_usage OR policy.deleted_at IS NOT NULL')
      expect(source.parameters).toEqual(expect.arrayContaining([tenant,user,ids[0]]))
      expect(f.queries.some(query => query.sql.includes('UPDATE public.email_message'))).toBe(false)
      expect(f.queries.filter(query => query.sql.includes('email_open_thread_store'))).toHaveLength(2)
      expect(f.queries.find(query => query.sql.includes('email_open_thread_store'))?.sql).toContain('m.updated_at=')
      expect(f.queries.filter(query => query.sql.includes('email_open_thread_store')).every(query => query.parameters.includes(exactVersion))).toBe(true)
    } finally { await f.db.destroy() }
  })
  it('warms completed selected judgments before a deadline and retries only the unfinished representative', async () => {
    const f=fixture(), controller=new AbortController()
    const success=await f.evaluate({})
    f.evaluate.mockClear()
    f.evaluate.mockImplementation(async (input: any) => {
      if (input.state.representative_message_id === ids[0]) return success
      return new Promise<never>((_resolve,reject) => input.signal.addEventListener('abort',()=>reject(input.signal.reason),{once:true}))
    })
    try {
      const service=new EmailOpenThreadJudgmentService(f.db,{evaluate:f.evaluate,now:f.now})
      const first=service.judge({tenantId:tenant,userId:user,refs,signal:controller.signal})
      const rejected=expect(first).rejects.toThrow('deadline')
      await vi.waitFor(()=>expect(f.storedFor(ids[0]!)).toBeDefined())
      controller.abort(new Error('deadline'))
      await rejected
      f.evaluate.mockReset().mockResolvedValue(success)
      expect((await service.judge({tenantId:tenant,userId:user,refs,signal:new AbortController().signal})).size).toBe(2)
      expect(f.evaluate).toHaveBeenCalledOnce()
      expect((f.evaluate.mock.calls[0]![0] as any).state.representative_message_id).toBe(ids[1])
    } finally {await f.db.destroy()}
  })
  it('starts no new judgment after the given moment, and still returns the stored ones', async () => {
    const f = fixture()
    const service = new EmailOpenThreadJudgmentService(f.db, { evaluate: f.evaluate, now: f.now })
    expect((await service.judge({ tenantId: tenant, userId: user, refs, until: Date.now() - 1 })).size).toBe(0)
    expect(f.evaluate).not.toHaveBeenCalled()
    await service.judge({ tenantId: tenant, userId: user, refs: refs.slice(0, 1), until: Date.now() + 60_000 })
    expect(f.evaluate).toHaveBeenCalledTimes(1)
    f.readSets()
    expect([...(await service.judge({ tenantId: tenant, userId: user, refs, until: Date.now() - 1 })).keys()]).toEqual(refs.slice(0, 1))
    expect(f.evaluate).toHaveBeenCalledTimes(1)
  })

  it('never exposes a cached judgment or calls Jev after mailbox/policy admission is denied', async () => {
    const f = fixture()
    try {
      const service = new EmailOpenThreadJudgmentService(f.db, { evaluate: f.evaluate })
      await service.judge({ tenantId: tenant, userId: user, refs: refs.slice(0,1) })
      f.deny()
      expect((await service.judge({ tenantId: tenant, userId: user, refs })).size).toBe(0)
      expect(f.evaluate).toHaveBeenCalledOnce()
    } finally { await f.db.destroy() }
  })
  it('uses persisted invitation event dates at read time and moves a future event to the past without another Jev call', async () => {
    const f=fixture()
    const eventAnswers={
      kind:{type:'choice' as const,choice:'invitation',confidence:0.99},
      deadline:{type:'noul' as const,noul:0.1},urgent:{type:'noul' as const,noul:0.1},needs_decision:{type:'noul' as const,noul:0.1},
      event_date_precision:{type:'choice' as const,choice:'minute',confidence:0.99},
      event_year_1:{type:'choice' as const,choice:'2',confidence:0.99},event_year_2:{type:'choice' as const,choice:'0',confidence:0.99},
      event_year_3:{type:'choice' as const,choice:'2',confidence:0.99},event_year_4:{type:'choice' as const,choice:'6',confidence:0.99},
      event_month:{type:'choice' as const,choice:'11',confidence:0.99},event_day:{type:'choice' as const,choice:'08',confidence:0.99},
      event_hour_utc:{type:'choice' as const,choice:'09',confidence:0.99},event_minute_utc:{type:'choice' as const,choice:'30',confidence:0.99},
    }
    f.evaluate.mockResolvedValue({status:'completed',provider:'typesafe',trace_id:'event',model:'jev-test',answers:eventAnswers})
    try {
      const service=new EmailOpenThreadJudgmentService(f.db,{evaluate:f.evaluate,now:f.now})
      const first=await service.judge({tenantId:tenant,userId:user,refs:refs.slice(0,1)})
      expect(first.get(refs[0]!)).toMatchObject({is_open:true,kind:'invitation',invitation_event_at:'2026-11-08T09:30:00.000Z',invitation_event_precision:'minute'})
      f.advanceNow('2026-11-09T00:00:00.000Z')
      const later=await service.judge({tenantId:tenant,userId:user,refs:refs.slice(0,1)})
      expect(later.get(refs[0]!)).toMatchObject({is_open:false,reason:'past_invitation',invitation_event_at:'2026-11-08T09:30:00.000Z'})
      expect(f.evaluate).toHaveBeenCalledOnce()
    } finally {await f.db.destroy()}
  })
  it('stores date-only invitations at Vienna end of day', async () => {
    const f=fixture()
    f.evaluate.mockResolvedValue({status:'completed',provider:'typesafe',trace_id:'day',model:'jev-test',answers:{
      kind:{type:'choice',choice:'invitation',confidence:0.99},deadline:{type:'noul',noul:0},urgent:{type:'noul',noul:0},needs_decision:{type:'noul',noul:0},
      event_date_precision:{type:'choice',choice:'day',confidence:0.99},
      event_year_1:{type:'choice',choice:'2',confidence:0.99},event_year_2:{type:'choice',choice:'0',confidence:0.99},
      event_year_3:{type:'choice',choice:'2',confidence:0.99},event_year_4:{type:'choice',choice:'6',confidence:0.99},
      event_month:{type:'choice',choice:'11',confidence:0.99},event_day:{type:'choice',choice:'06',confidence:0.99},
    }})
    try {
      f.advanceNow('2026-11-09T00:00:00.000Z')
      const service=new EmailOpenThreadJudgmentService(f.db,{evaluate:f.evaluate,now:f.now})
      const result=await service.judge({tenantId:tenant,userId:user,refs:refs.slice(0,1)})
      expect(result.get(refs[0]!)).toMatchObject({is_open:false,reason:'past_invitation',invitation_event_at:'2026-11-06T22:59:59.999Z',invitation_event_precision:'day'})
      expect(f.storedFor(ids[0]!)).toMatchObject({is_open:false,reason:'past_invitation'})
    } finally {await f.db.destroy()}
  })
  it('treats an out-of-range UTC hour as an unknown event date', async () => {
    const f=fixture()
    f.evaluate.mockResolvedValue({status:'completed',provider:'typesafe',trace_id:'bad-hour',model:'jev-test',answers:{
      kind:{type:'choice',choice:'invitation',confidence:0.99},deadline:{type:'noul',noul:0},urgent:{type:'noul',noul:0},needs_decision:{type:'noul',noul:0},
      event_date_precision:{type:'choice',choice:'minute',confidence:0.99},
      event_year_1:{type:'choice',choice:'2',confidence:0.99},event_year_2:{type:'choice',choice:'0',confidence:0.99},
      event_year_3:{type:'choice',choice:'2',confidence:0.99},event_year_4:{type:'choice',choice:'6',confidence:0.99},
      event_month:{type:'choice',choice:'11',confidence:0.99},event_day:{type:'choice',choice:'06',confidence:0.99},
      event_hour_utc:{type:'choice',choice:'24',confidence:0.99},event_minute_utc:{type:'choice',choice:'00',confidence:0.99},
    }})
    try {
      const service=new EmailOpenThreadJudgmentService(f.db,{evaluate:f.evaluate,now:f.now})
      expect((await service.judge({tenantId:tenant,userId:user,refs:refs.slice(0,1)})).get(refs[0]!))
        .toMatchObject({is_open:true,invitation_event_at:null,invitation_event_precision:null})
    } finally {await f.db.destroy()}
  })
  it('applies the undated age rule to a cached invalid event timestamp', async () => {
    const f=fixture()
    f.seedCurrent(ids[0]!,{is_open:true,kind:'invitation',has_deadline:false,urgent:false,needs_decision:false,
      invitation_event_at:'not-a-date',invitation_event_precision:'minute',reason:'invitation_without_observed_acceptance_or_rejection',
      model:'jev-test',assessed_at:'2026-11-05T12:00:00.000Z',trace_id:'cached'})
    try {
      const service=new EmailOpenThreadJudgmentService(f.db,{evaluate:f.evaluate,now:()=>new Date('2036-01-01T00:00:00Z')})
      expect((await service.judge({tenantId:tenant,userId:user,refs:refs.slice(0,1)})).get(refs[0]!))
        .toMatchObject({is_open:false,reason:'undated_invitation_older_than_30_days',invitation_event_at:'not-a-date'})
      expect(f.evaluate).not.toHaveBeenCalled()
    } finally {await f.db.destroy()}
  })
  it('closes ancient undated invitations and treats invalid event dates as undated', async () => {
    const f=fixture()
    try {
      const service=new EmailOpenThreadJudgmentService(f.db,{evaluate:f.evaluate,now:()=>new Date('2036-01-01T00:00:00Z')})
      const undated=await service.judge({tenantId:tenant,userId:user,refs:refs.slice(0,1)})
      expect(undated.get(refs[0]!)).toMatchObject({is_open:false,kind:'invitation',reason:'undated_invitation_older_than_30_days',invitation_event_at:null,invitation_event_precision:null})
      f.evaluate.mockResolvedValueOnce({status:'completed',provider:'typesafe',trace_id:'invalid',model:'jev-test',answers:{
        kind:{type:'choice',choice:'invitation',confidence:0.99},deadline:{type:'noul',noul:0},urgent:{type:'noul',noul:0},needs_decision:{type:'noul',noul:0},
        event_date_precision:{type:'choice',choice:'day',confidence:0.99},
        event_year_1:{type:'choice',choice:'2',confidence:0.99},event_year_2:{type:'choice',choice:'0',confidence:0.99},
        event_year_3:{type:'choice',choice:'2',confidence:0.99},event_year_4:{type:'choice',choice:'6',confidence:0.99},
        event_month:{type:'choice',choice:'02',confidence:0.99},event_day:{type:'choice',choice:'31',confidence:0.99},
      }})
      // Changed source creates a distinct judgment, allowing the malformed date to be assessed.
      f.change()
      const invalid=await service.judge({tenantId:tenant,userId:user,refs:refs.slice(0,1)})
      expect(invalid.get(refs[0]!)).toMatchObject({is_open:false,kind:'invitation',reason:'undated_invitation_older_than_30_days',invitation_event_at:null,invitation_event_precision:null})
    } finally {await f.db.destroy()}
  })
  it('keeps undated invitations open through exactly 30 days, then closes from the same cached judgment', async () => {
    const f=fixture()
    try {
      const service=new EmailOpenThreadJudgmentService(f.db,{evaluate:f.evaluate,now:f.now})
      f.advanceNow('2026-12-05T12:00:00.123Z')
      expect((await service.judge({tenantId:tenant,userId:user,refs:refs.slice(0,1)})).get(refs[0]!)).toMatchObject({is_open:true})
      f.advanceNow('2026-12-05T12:00:00.124Z')
      expect((await service.judge({tenantId:tenant,userId:user,refs:refs.slice(0,1)})).get(refs[0]!))
        .toMatchObject({is_open:false,reason:'undated_invitation_older_than_30_days'})
      expect(f.evaluate).toHaveBeenCalledOnce()
    } finally {await f.db.destroy()}
  })
  it.each([
    ['DTSTART:20261104T090000Z', '2026-11-04T09:00:00.000Z', false],
    ['DTSTART;TZID=Europe/Vienna:20261106T120000', '2026-11-06T11:00:00.000Z', true],
    ['DTSTART;VALUE=DATE:20261105', '2026-11-05T22:59:59.999Z', true],
    ['DTSTART;TZID=Europe/Vienna:20260706T120000', '2026-07-06T10:00:00.000Z', false],
  ])('uses structured ICS %s before an unknown Jev text date', async (start, at, open) => {
    const f=fixture();f.setText(`BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:test\r\n${start}\r\nEND:VEVENT\r\nEND:VCALENDAR`)
    try {
      const service=new EmailOpenThreadJudgmentService(f.db,{evaluate:f.evaluate,now:f.now})
      const result=await service.judge({tenantId:tenant,userId:user,refs:refs.slice(0,1)})
      expect(result.get(refs[0]!)).toMatchObject({is_open:open,invitation_event_at:at})
      await service.judge({tenantId:tenant,userId:user,refs:refs.slice(0,1)})
      expect(f.evaluate).toHaveBeenCalledOnce()
    } finally {await f.db.destroy()}
  })
  it('does not guess one date from a recurring or multi-event ICS', async () => {
    const f=fixture();f.setText('BEGIN:VEVENT\nDTSTART:20261104T090000Z\nRRULE:FREQ=DAILY\nEND:VEVENT')
    try {
      const service=new EmailOpenThreadJudgmentService(f.db,{evaluate:f.evaluate,now:f.now})
      expect((await service.judge({tenantId:tenant,userId:user,refs:refs.slice(0,1)})).get(refs[0]!))
        .toMatchObject({is_open:true,invitation_event_at:null})
    } finally {await f.db.destroy()}
  })
  it('reuses legacy non-invitation judgments but refreshes a legacy invitation once', async () => {
    const f=fixture()
    const legacy={is_open:false,kind:'information',has_deadline:false,urgent:false,needs_decision:false,
      reason:'information_without_request',model:'jev-old',assessed_at:'2026-11-01T00:00:00.000Z',trace_id:'old'}
    try {
      const service=new EmailOpenThreadJudgmentService(f.db,{evaluate:f.evaluate,now:f.now})
      f.seedLegacy(ids[0]!,legacy)
      expect((await service.judge({tenantId:tenant,userId:user,refs:refs.slice(0,1)})).get(refs[0]!)).toMatchObject({kind:'information'})
      expect(f.evaluate).not.toHaveBeenCalled()
      f.seedLegacy(ids[0]!,{...legacy,kind:'invitation',is_open:true,reason:'invitation_without_observed_acceptance_or_rejection'})
      f.change()
      const refreshed=await service.judge({tenantId:tenant,userId:user,refs:refs.slice(0,1)})
      expect(refreshed.get(refs[0]!)).toMatchObject({kind:'invitation',invitation_event_at:null,is_open:true})
      expect(f.evaluate).toHaveBeenCalledOnce()
      await service.judge({tenantId:tenant,userId:user,refs:refs.slice(0,1)})
      expect(f.evaluate).toHaveBeenCalledOnce()
    } finally {await f.db.destroy()}
  })
  it('reuses no stale content judgment and keeps newsletters explicitly not open', async () => {
    const f = fixture()
    try {
      const service = new EmailOpenThreadJudgmentService(f.db, { evaluate: f.evaluate })
      await service.judge({ tenantId: tenant, userId: user, refs: refs.slice(0,1) })
      f.change()
      f.evaluate.mockResolvedValueOnce({ status: 'completed', provider: 'typesafe', trace_id: 'test', model: 'jev-test',
        answers: { kind: { type: 'choice', choice: 'information', confidence: 0.99 },
          deadline: { type: 'noul', noul: 1 }, urgent: { type: 'noul', noul: 1 }, needs_decision: { type: 'noul', noul: 1 } } })
      const result = await service.judge({ tenantId: tenant, userId: user, refs: refs.slice(0,1) })
      expect(result.get(refs[0]!)).toMatchObject({ is_open: false, kind: 'information',
        urgent: false, needs_decision: false, reason: 'information_without_request' })
      expect(f.evaluate).toHaveBeenCalledTimes(2)
    } finally { await f.db.destroy() }
  })
  it('leaves provider failure unassessed and supports the rollback switch without database or model calls', async () => {
    const f = fixture()
    try {
      const service = new EmailOpenThreadJudgmentService(f.db, { evaluate: f.evaluate })
      f.evaluate.mockRejectedValueOnce(new Error('provider unavailable'))
      expect((await service.judge({ tenantId: tenant, userId: user, refs: refs.slice(0,1) })).size).toBe(0)
      expect(f.queries.some(query => query.sql.includes('email_open_thread_store'))).toBe(false)
      f.queries.length = 0
      vi.stubEnv('MAIL_OPEN_JUDGMENT','0')
      expect((await service.judge({ tenantId: tenant, userId: user, refs })).size).toBe(0)
      expect(f.queries).toHaveLength(0)
      expect(f.evaluate).toHaveBeenCalledOnce()
    } finally { await f.db.destroy() }
  })
})


describe('stored judgments of many mails', () => {
  it('reads them with a fixed number of statements, with the same result as one by one', async () => {
    const f = fixture()
    try {
      const service = new EmailOpenThreadJudgmentService(f.db, { evaluate: f.evaluate, now: f.now })
      const alone = await service.judge({ tenantId: tenant, userId: user, refs })
      expect(f.evaluate).toHaveBeenCalledTimes(2)
      f.readSets()
      const count = async (some: string[]) => { f.queries.length = 0; const result = await service.judge({ tenantId: tenant, userId: user, refs: some }); return { result, statements: f.queries.length } }
      const one = await count(refs.slice(0, 1)), both = await count(refs)
      expect(both.result).toEqual(alone)
      expect(both.statements).toBe(one.statements)
      expect(f.evaluate).toHaveBeenCalledTimes(2)
    } finally { await f.db.destroy() }
  })
  it('reads a mail again before its text goes to the model, and shows nothing of a mail that is no longer admitted', async () => {
    const f = fixture(); f.readSets()
    try {
      const service = new EmailOpenThreadJudgmentService(f.db, { evaluate: f.evaluate, now: f.now })
      await service.judge({ tenantId: tenant, userId: user, refs: refs.slice(0, 1) })
      f.change()
      f.queries.length = 0
      await service.judge({ tenantId: tenant, userId: user, refs: refs.slice(0, 1) })
      expect(f.evaluate).toHaveBeenCalledTimes(2)
      const names = f.queries.map(query => /email_open_thread_\w+/.exec(query.sql)?.[0])
      expect(names.indexOf('email_open_thread_source')).toBeGreaterThan(names.indexOf('email_open_thread_set_cached'))
      f.deny()
      expect((await service.judge({ tenantId: tenant, userId: user, refs })).size).toBe(0)
      expect(f.evaluate).toHaveBeenCalledTimes(2)
    } finally { await f.db.destroy() }
  })
  it('takes an invitation date from one canonical read of all named events, and from none that is not exactly named', async () => {
    const f = fixture(); f.setText('Please attend https://us02web.zoom.us/j/12345678901?pwd=TEST')
    const event = { id: calendarIds[0], tenant_id: tenant, user_id: user, source_account_id: account, account_status: 'active', status: 'tentative',
      recurrence_rule: null, recurrence_raw: null, series_master_source_object_id: null, recurrence_id: null, is_all_day: false,
      start_time: new Date('2026-10-28T09:00:00.000Z'), start_date: null, description: 'https://us02web.zoom.us/j/12345678901', location: null, conference: null }
    try {
      const service = new EmailOpenThreadJudgmentService(f.db, { evaluate: f.evaluate, now: f.now })
      await service.judge({ tenantId: tenant, userId: user, refs })
      f.readSets(); f.setCalendarIds([calendarIds[0]!])
      canonicalCalendarSet.mockResolvedValue([event])
      const found = await service.judge({ tenantId: tenant, userId: user, refs })
      for (const ref of refs) expect(found.get(ref)).toMatchObject({ is_open: false, reason: 'past_invitation', invitation_event_at: '2026-10-28T09:00:00.000Z' })
      expect(canonicalCalendarSet).toHaveBeenCalledTimes(1)
      // Discovery names an event, only its canonical read admits it.
      for (const rows of [[], [{ ...event, status: 'cancelled' }], [{ ...event, user_id: tenant }], [{ ...event, description: 'other link' }]]) {
        canonicalCalendarSet.mockResolvedValue(rows)
        expect((await service.judge({ tenantId: tenant, userId: user, refs })).get(refs[0]!)).toMatchObject({ invitation_event_at: null })
      }
    } finally { await f.db.destroy() }
  })
})

describe('5.62 exact stored invitation calendar facts', () => {
  const zoom = 'https://us02web.zoom.us/j/12345678901?' + 'pwd=TEST'
  const calendar = () => ({ id: calendarIds[0], tenant_id: tenant, user_id: user, source_account_id: account,
    account_status: 'active', status: 'tentative', recurrence_rule: null, recurrence_raw: null,
    series_master_source_object_id: null, recurrence_id: null, is_all_day: false,
    start_time: new Date('2026-10-28T09:00:00.000Z'), start_date: null,
    description: zoom, location: null, conference: null })
  it('uses a freshly admitted exact event date, keeps it out of the mail cache, and observes calendar changes', async () => {
    const f = fixture(); f.setText(`Please attend ${zoom}`); f.setCalendarIds([calendarIds[0]!])
    const event = calendar(); canonicalCalendarRead.mockImplementation(async () => event)
    try {
      const service = new EmailOpenThreadJudgmentService(f.db, { evaluate: f.evaluate, now: f.now })
      const first = (await service.judge({ tenantId: tenant, userId: user, refs: refs.slice(0, 1) })).get(refs[0]!)!
      expect(first).toMatchObject({ is_open: false, reason: 'past_invitation', invitation_event_at: '2026-10-28T09:00:00.000Z' })
      expect(f.storedFor(ids[0]!)).toMatchObject({ is_open: true, invitation_event_at: null })
      expect(canonicalCalendarRead).toHaveBeenCalledWith(f.db, expect.objectContaining({ tenantId: tenant, userId: user }), calendarIds[0])
      const candidate = f.queries.find(query => query.sql.includes('email_open_thread_calendar_candidates'))!
      expect(candidate.parameters).toEqual(expect.arrayContaining([tenant, user, account, '12345678901']))
      expect(candidate.sql).toContain('policy.no_ai_usage OR policy.deleted_at IS NOT NULL')
      expect(candidate.sql).toContain("account.status='active'")
      expect(candidate.sql).not.toMatch(/\bLIMIT\b/u)
      event.start_time = new Date('2026-11-19T09:00:00.000Z')
      const second = (await service.judge({ tenantId: tenant, userId: user, refs: refs.slice(0, 1) })).get(refs[0]!)!
      expect(second).toMatchObject({ is_open: true, invitation_event_at: '2026-11-19T09:00:00.000Z' })
      expect(f.evaluate).toHaveBeenCalledOnce()
      f.setCalendarIds([])
      const revoked = (await service.judge({ tenantId: tenant, userId: user, refs: refs.slice(0, 1) })).get(refs[0]!)!
      expect(revoked.invitation_event_at).toBeNull()
      expect(canonicalCalendarRead).toHaveBeenCalledTimes(2)
    } finally { await f.db.destroy() }
  })

  it.each(['denied', 'tenant', 'owner', 'account', 'paused', 'cancelled', 'recurring', 'different_link'])(
    'does not use a %s calendar candidate as invitation evidence', async failure => {
      const f = fixture(); f.setText(`Please attend ${zoom}`); f.setCalendarIds([calendarIds[0]!])
      const event = calendar()
      if (failure === 'tenant') event.tenant_id = ids[0]!
      if (failure === 'owner') event.user_id = ids[0]!
      if (failure === 'account') event.source_account_id = ids[0]!
      if (failure === 'paused') event.account_status = 'paused'
      if (failure === 'cancelled') event.status = 'cancelled'
      if (failure === 'recurring') Object.assign(event, { recurrence_rule: 'FREQ=WEEKLY' })
      if (failure === 'different_link') event.description = 'https://zoom.us/j/98765432101'
      canonicalCalendarRead.mockResolvedValue(failure === 'denied' ? null : event)
      try {
        const result = (await new EmailOpenThreadJudgmentService(f.db, { evaluate: f.evaluate, now: f.now })
          .judge({ tenantId: tenant, userId: user, refs: refs.slice(0, 1) })).get(refs[0]!)!
        expect(result).toMatchObject({ is_open: true, invitation_event_at: null })
      } finally { await f.db.destroy() }
    })

  it('leaves a reused meeting URL ambiguous when admitted events have different dates', async () => {
    const f = fixture(); f.setText(`Please attend ${zoom}`); f.setCalendarIds(calendarIds)
    canonicalCalendarRead.mockImplementation(async (_db, _input, id) => ({ ...calendar(), id,
      start_time: new Date(id === calendarIds[0] ? '2026-10-28T09:00:00.000Z' : '2026-11-19T09:00:00.000Z') }))
    try {
      const result = (await new EmailOpenThreadJudgmentService(f.db, { evaluate: f.evaluate, now: f.now })
        .judge({ tenantId: tenant, userId: user, refs: refs.slice(0, 1) })).get(refs[0]!)!
      expect(result).toMatchObject({ is_open: true, invitation_event_at: null })
      expect(canonicalCalendarRead).toHaveBeenCalledTimes(2)
    } finally { await f.db.destroy() }
  })

  it('keeps literal ICS authoritative without reading calendar candidates', async () => {
    const f = fixture(); f.setText(`Please attend ${zoom}\nBEGIN:VEVENT\nDTSTART:20261119T090000Z\nEND:VEVENT`)
    f.setCalendarIds([calendarIds[0]!]); canonicalCalendarRead.mockResolvedValue(calendar())
    try {
      const result = (await new EmailOpenThreadJudgmentService(f.db, { evaluate: f.evaluate, now: f.now })
        .judge({ tenantId: tenant, userId: user, refs: refs.slice(0, 1) })).get(refs[0]!)!
      expect(result).toMatchObject({ is_open: true, invitation_event_at: '2026-11-19T09:00:00.000Z' })
      expect(canonicalCalendarRead).not.toHaveBeenCalled()
      expect(f.queries.some(query => query.sql.includes('email_open_thread_calendar_candidates'))).toBe(false)
    } finally { await f.db.destroy() }
  })
})


describe('5.62 explicit source-year fact check', () => {
  it.each([
    ['Zeit: 7.Aug. 2025 02:00 PM Wien', '2555-08-07T12:00:00.000Z', '2025-08-07T12:00:00.000Z'],
    ['Zeit: 25.Sept. 2025 10:30 AM Wien', '2555-09-25T08:30:00.000Z', '2025-09-25T08:30:00.000Z'],
    ['7.8.2025', '2555-08-07T12:00:00.000Z', '2025-08-07T12:00:00.000Z'],
    ['August 7, 2025', '2555-08-07T12:00:00.000Z', '2025-08-07T12:00:00.000Z'],
    ['2025-08-07', '2555-08-07T12:00:00.000Z', '2025-08-07T12:00:00.000Z'],
  ])('corrects only the explicitly established year in %s', async (body, selected, expected) => {
    const f = fixture(); f.setText(body)
    f.seedCurrent(ids[0]!, { is_open: true, kind: 'invitation', has_deadline: false, urgent: false, needs_decision: false,
      invitation_event_at: selected, invitation_event_precision: 'minute',
      reason: 'invitation_without_observed_acceptance_or_rejection', model: 'jev-test', assessed_at: f.now().toISOString(), trace_id: 'cached' })
    try {
      const result = (await new EmailOpenThreadJudgmentService(f.db, { evaluate: f.evaluate, now: f.now })
        .judge({ tenantId: tenant, userId: user, refs: refs.slice(0, 1) })).get(refs[0]!)!
      expect(result).toMatchObject({ is_open: false, reason: 'past_invitation', invitation_event_at: expected })
      expect(f.evaluate).not.toHaveBeenCalled()
    } finally { await f.db.destroy() }
  })
  it('does not choose between two explicit years for the same event day/month', async () => {
    const f = fixture(); f.setText('7.Aug. 2025; quoted previous version: 7.Aug. 2024')
    f.seedCurrent(ids[0]!, { is_open: true, kind: 'invitation', has_deadline: false, urgent: false, needs_decision: false,
      invitation_event_at: '2555-08-07T12:00:00.000Z', invitation_event_precision: 'minute',
      reason: 'invitation_without_observed_acceptance_or_rejection', model: 'jev-test', assessed_at: f.now().toISOString(), trace_id: 'cached' })
    try {
      const result = (await new EmailOpenThreadJudgmentService(f.db, { evaluate: f.evaluate, now: f.now })
        .judge({ tenantId: tenant, userId: user, refs: refs.slice(0, 1) })).get(refs[0]!)!
      expect(result.invitation_event_at).toBeNull()
    } finally { await f.db.destroy() }
  })
})
