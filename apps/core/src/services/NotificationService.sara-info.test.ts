import { expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import { NotificationService } from './NotificationService'

function saraInfoFixture() {
  const queries: CompiledQuery[] = []
  const rows: Record<string, any>[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
    queries.push(query)
    if (query.sql.includes('from "user_profiles"') || query.sql.includes('from user_profiles p')) return { rows: [{ id: 'profile' }] }
    if (query.sql.includes('from "agent_session_run"')) return { rows: [{ tool_scope_snapshot_json: {} }] }
    if (query.sql.startsWith('insert into "user_notification"')) {
      const columns = query.sql.match(/\(([^)]+)\) values/)![1].split(',').map(x => x.trim().replaceAll('"', ''))
      rows.push(Object.fromEntries(columns.map((column, i) => [column, query.parameters[i]])))
      return { rows: [], numAffectedRows: 1n }
    }
    if (query.sql.startsWith('update "user_notification"') && query.sql.includes("'{decision_origins}'")) {
      const [origins, tenantId, userId, id] = query.parameters
      const row = rows.find(row => row.tenant_id === tenantId && row.user_id === userId && row.id === id)
      row?.metadata.decision_origins.push(...JSON.parse(String(origins)))
      return { rows: [], numAffectedRows: 1n }
    }
    if (query.sql.includes('from "user_notification"')) {
      if (query.sql.includes("metadata->>'question_key' =")) {
        const [tenantId, userId, type, questionKey, origin] = query.parameters
        return { rows: rows.filter(row => row.tenant_id === tenantId && row.user_id === userId &&
          row.type === type && row.metadata.question_key === questionKey &&
          (origin ? row.metadata.decision_origins.some((item: any) => item.step_id === JSON.parse(String(origin))[0].step_id)
            : row.dismissed_at === null && row.resolved_at === null)) }
      }
      if (query.sql.includes('"dedupe_key" =')) {
        const [tenantId, userId, key, type, entityType, entityId] = query.parameters
        const matches = rows.filter(row => row.tenant_id === tenantId && row.user_id === userId &&
          (row.dedupe_key === key || (query.sql.includes('"entity_id" =') &&
            row.type === type && row.entity_type === entityType && row.entity_id === entityId)))
        if (query.sql.includes('order by "created_at" asc')) {
          matches.sort((a, b) => a.created_at.getTime() - b.created_at.getTime())
        }
        return { rows: matches }
      }
      return { rows: rows
        .filter(row => !query.sql.includes('\"dismissed_at\" is null') || row.dismissed_at === null)
        .filter(row => !query.sql.includes('\"toast_shown_at\" is null') || row.toast_shown_at === null)
        .map(row => ({...row, notification_order_at: row.created_at})) }
    }
    return { rows: [], numAffectedRows: 0n }
  }, streamQuery: async function* () { yield { rows: [] } } }) as never
  const db = new Kysely<any>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: instance => new PostgresIntrospector(instance), createQueryCompiler: () => new PostgresQueryCompiler() } })
  const service = new NotificationService(db as never)
  const input = { tenantId: 'tenant', userId: 'owner', title: 'Eine Frist', message: 'Ich habe eine Frist gefunden.',
    sourceKey: 'task:source', sourceLabel: 'Eine Aufgabe', entityType: 'task', entityId: 'source', href: '/tasks?task=source',
    urgency: 'time_critical' as const, needsDecision: true, decisionQuestion: 'Soll ich fortfahren?',
    options:[{label:'Fortfahren',action_kind:'continue'},{label:'Besprechen',action_kind:'discuss'}],
    provenance: { actor: 'sara_background' as const, requested_by_user_id: 'owner', session_id: 'session', run_id: 'run', step_id: 'step', wake_id: 'wake' } }
  return { db, service, input, queries, rows }
}

it('keeps one immutable recipient-scoped info, and quiet hours postpone only its toast', async () => {
  const { db, service, input, queries, rows } = saraInfoFixture()
  try {
    const first = await service.notifySaraInfo(input)
    expect(first.created).toBe(true)
    expect(rows[0].metadata.options).toEqual(input.options)
    rows[0].read_at = new Date(); rows[0].dismissed_at = new Date(); rows[0].toast_shown_at = new Date()
    const original = structuredClone(rows[0])
    const second = await service.notifySaraInfo({...input, title: 'Neuer Text',options:[{label:'Geändert',action_kind:'changed'}]})
    expect(second).toEqual({...first, created: false})
    expect(rows).toEqual([original])
    expect(queries.filter(q => q.sql.startsWith('update "user_notification"'))).toHaveLength(1)
    for (let i = 1; i < 10; i++) await service.notifySaraInfo({...input, entityId: `source-${i}`})
    expect(rows).toHaveLength(10)
    expect(rows.every(row => row.type === 'sara.info' && row.severity === 'info')).toBe(true)
    expect(rows[1].metadata).toMatchObject({source_label: input.sourceLabel, needs_decision: true, provenance: input.provenance})
    expect(queries.find(q => q.sql.includes('from user_profiles p'))?.parameters).toEqual(['owner', 'tenant'])
    vi.spyOn(service as any, 'resolveFinishedConditions').mockResolvedValue(undefined)
    vi.spyOn(service, 'getDeliveryPause').mockResolvedValue({pause_until: null, active: false})
    const quiet = vi.spyOn(service, 'getQuietHours').mockResolvedValue({quiet_hours: null, active: true, invalid: false})
    expect(await service.listForUser({tenantId: 'tenant', userId: 'owner', state: 'toast_pending', type: 'sara.info'}))
      .toEqual({notifications: [], next_cursor: null})
    const active = await service.listForUser({tenantId: 'tenant', userId: 'owner', state: 'active', type: 'sara.info'})
    expect(active.notifications).toHaveLength(9)
    const list = [...queries].reverse().find(query => query.sql.includes('from "user_notification"'))!
    expect(list.sql).toContain('"type" =')
    expect(list.parameters).toContain('sara.info')
    quiet.mockResolvedValue({quiet_hours: null, active: false, invalid: false})
    expect((await service.listForUser({tenantId: 'tenant', userId: 'owner', state: 'toast_pending', type: 'sara.info'})).notifications).toHaveLength(9)
    await service.notifySaraInfo({...input,entityId:'no-decision',needsDecision:false})
    expect(rows.at(-1).metadata.options).toBeNull()
    await service.notifySaraInfo({...input,entityId:'no-explicit-choices',options:undefined})
    expect(rows.at(-1).metadata.options).toBeNull()
    await service.notifySaraInfo({...input,entityId:'empty-explicit-choices',options:[]})
    expect(rows.at(-1).metadata.options).toBeNull()
    const many=Array.from({length:20},(_,i)=>({label:`Wahl ${i+1}`,action_kind:`choice_${i+1}`}))
    await service.notifySaraInfo({...input,entityId:'complete-options',options:many})
    expect(rows.at(-1).metadata.options).toEqual(many)
    const count=rows.length
    await expect(service.notifySaraInfo({...input,entityId:'bad-options',options:[{label:'',action_kind:'continue'}]})).rejects.toThrow('SARA_INFO_DECISION_OPTIONS_INVALID')
    expect(rows).toHaveLength(count)
  } finally {vi.restoreAllMocks(); await db.destroy()}
})

it('uses one open recipient row for the full source-less question and preserves all asking runs', async () => {
  const { db, service, input, rows } = saraInfoFixture()
  const question = 'Welche der bestehenden Gepflogenheiten soll ich in dieser konkreten Situation anwenden? '.repeat(5).trim()
  const firstOrigin = { session_id: 'task-session', run_id: 'task-run', step_id: 'task-step', thread_id: null, source_ref: null }
  const secondOrigin = { session_id: 'companion-session', run_id: 'companion-run', step_id: 'companion-step', thread_id: 'thread', source_ref: null }
  const sourceLess = { ...input, sourceKey: null, sourceLabel: null, entityType: null, entityId: null, href: '/decide',
    decisionQuestion: question, decisionOrigin: firstOrigin }
  try {
    const first = await service.notifySaraInfo(sourceLess)
    expect(first.created).toBe(true)
    expect(await service.notifySaraInfo({ ...sourceLess, decisionOrigin: secondOrigin })).toEqual({ ...first, created: false })
    expect(await service.notifySaraInfo({ ...sourceLess, decisionOrigin: secondOrigin })).toEqual({ ...first, created: false })
    expect(rows).toHaveLength(1)
    expect(rows[0].metadata).toMatchObject({ decision_question: question, source_ref: null,
      decision_origins: [firstOrigin, secondOrigin] })
    rows[0].dismissed_at = new Date()
    expect(await service.notifySaraInfo(sourceLess)).toEqual({ ...first, created: false })
    expect(await service.notifySaraInfo({ ...sourceLess, decisionOrigin: { ...firstOrigin, step_id: 'next-step' } }))
      .toMatchObject({ created: true })
    expect(rows).toHaveLength(2)
  } finally { await db.destroy() }
})

const emailId = '00000000-0000-4000-8000-000000000101'
const emailSource = { entityType: 'email_message', entityId: emailId, sourceKey: `email_message:${emailId}` }

it('delivers only one info for different B results about the same mail', async () => {
  const { db, service, input, queries, rows } = saraInfoFixture()
  const mail = { ...input, ...emailSource }
  const dedupeKey = `sara.info:email_message:${emailId}`
  try {
    const first = await service.notifySaraInfo({ ...mail, bResultId: 'result-revision-1' })
    expect(first.created).toBe(true)
    expect(rows[0]).toMatchObject({ dedupe_key: dedupeKey, metadata: { b_result_id: 'result-revision-1' } })
    const original = structuredClone(rows[0])

    const second = await service.notifySaraInfo({
      ...mail, bResultId: 'result-revision-2', message: 'Der neue Stand derselben Quelle.',
    })
    expect(second).toEqual({ ...first, created: false })
    expect(rows).toEqual([original])
    const locks = queries.filter(query => query.sql.includes('pg_advisory_xact_lock'))
    const lockParameters = [JSON.stringify([input.tenantId, input.userId, dedupeKey])]
    expect(locks.map(query => query.parameters)).toEqual([lockParameters, lockParameters])
  } finally { await db.destroy() }
})

it('returns the oldest historical B-result-keyed info for the mail without updating it', async () => {
  const { db, service, input, rows } = saraInfoFixture()
  const historical = { tenant_id: input.tenantId, user_id: input.userId, type: 'sara.info',
    entity_type: emailSource.entityType, entity_id: emailId }
  const older = { ...historical, id: 'legacy-first', dedupe_key: 'sara.info:b_result:legacy-first',
    created_at: new Date('2026-11-24T12:28:00Z') }
  rows.push({ ...historical, id: 'legacy-later', dedupe_key: 'sara.info:b_result:legacy-later',
    created_at: new Date('2026-11-26T00:24:00Z') }, older)
  const original = structuredClone(rows)
  try {
    expect(await service.notifySaraInfo({ ...input, ...emailSource, bResultId: 'new-revision' }))
      .toEqual({ id: older.id, created_at: older.created_at.toISOString(), created: false })
    expect(rows).toEqual(original)
  } finally { await db.destroy() }
})

it.each([
  {home:'other-home',member:true},
  {home:'tenant',member:true},
  {home:'other-home',member:false},
])('binds Info to current membership rather than profile home: $home / $member', async ({home,member}) => {
  const rows: Record<string, any>[] = [], queries: CompiledQuery[] = []
  let isMember = member
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (q: CompiledQuery) => {
    queries.push(q)
    if (q.sql.includes('user_profiles')) {
      const oldHomeFilter = q.sql.includes('"tenant_id" =')
      const membershipFilter = q.sql.includes('user_roles')
      return { rows: (oldHomeFilter && home !== 'tenant') || (membershipFilter && !isMember)
        ? [] : [{id:'global-profile'}] }
    }
    if(q.sql.includes('from "agent_session_run"')) return {rows:[{tool_scope_snapshot_json:{}}]}
    if(q.sql.startsWith('insert into "user_notification"')) {
      const cols=q.sql.match(/\(([^)]+)\) values/)![1].split(',').map(x=>x.trim().replaceAll('"',''))
      rows.push(Object.fromEntries(cols.map((col,i)=>[col,q.parameters[i]])))
      return {rows:[],numAffectedRows:1n}
    }
    if(q.sql.includes('from "user_notification"')) return {rows}
    return {rows:[]}
  },streamQuery:async function*(){yield {rows:[]}}}) as never
  const db=new Kysely<any>({dialect:{createAdapter:()=>new PostgresAdapter(),createDriver:()=>driver,
    createIntrospector:d=>new PostgresIntrospector(d),createQueryCompiler:()=>new PostgresQueryCompiler()}})
  const input={tenantId:'tenant',userId:'owner',title:'Eine Info',message:'Ich habe einen Hinweis.',
    sourceKey:'task:source',sourceLabel:'Aufgabe',entityType:'task',entityId:'source',href:'/tasks',
    urgency:'normal' as const,needsDecision:false,provenance:{actor:'sara_background' as const,
      requested_by_user_id:'owner',session_id:'session',run_id:'run',step_id:'step',wake_id:null}}
  try {
    const service=new NotificationService(db)
    if(!member) {
      await expect(service.notifySaraInfo(input)).rejects.toThrow('SARA_INFO_RECIPIENT_UNAVAILABLE')
      expect(rows).toHaveLength(0)
    } else {
      expect((await service.notifySaraInfo(input)).created).toBe(true)
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({tenant_id:'tenant',user_id:'owner',user_profile_id:'global-profile'})
      // Existing receipts do not bypass a later membership withdrawal.
      isMember=false
      await expect(service.notifySaraInfo(input)).rejects.toThrow('SARA_INFO_RECIPIENT_UNAVAILABLE')
      expect(rows).toHaveLength(1)
    }
    const recipient=queries.find(q=>q.sql.includes('user_profiles'))!
    expect(recipient.sql).toContain('user_roles')
    expect(recipient.sql).toContain("r.role in ('admin','user')")
    expect(recipient.sql).not.toContain('p.tenant_id')
    expect(recipient.parameters).toEqual(['owner','tenant'])
  } finally {await db.destroy()}
})
