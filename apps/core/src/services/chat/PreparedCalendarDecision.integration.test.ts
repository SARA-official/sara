import { randomUUID } from 'node:crypto'
// Load the real governed executor graph at collection, before the timed interaction.
import { coreEngine } from '../../coreengine/coreEngine'
import { ActionApprovalService } from '../ActionApprovalService'
import { googleCalendarService } from '../GoogleCalendarService'
import { integrationAccountService } from '../IntegrationAccountService'
import { integrationSyncService } from '../IntegrationSyncService'
import { afterAll, expect, it, vi } from 'vitest'
import { sql } from 'kysely'
import pg from 'pg'
import { assertSafeIntegrationDatabase, verifyIntegrationDatabaseIdentity } from '../../../../../scripts/validation/integration-database'
import { closeDatabase, getDatabase } from '../../config/database-runtime'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { calendarItemVisibleSql, calendarSettingsVersionSql, updateCalendarOwnerSettings } from '../CalendarOwnerSettings'
import { guardSystemC } from '../today/SystemCGuards'
import { resolveSystemC, revalidateSystemC } from '../today/SystemCResolve'
import type { SystemCInput } from '../today/SystemCInput'
import { DecideFeedbackService } from '../DecideFeedbackService'
import { NotificationService } from '../NotificationService'
import { projectTodayDecisionReplies } from '../today/SystemCFeedback'
import { decidePrepared, prepareForToday, stagePreparedApprovals, projectPreparedSources } from './PreparedApproval'

afterAll(closeDatabase)

it('binds personal calendar effects to a single owner selection and restores only that hidden series', async () => {
  expect(coreEngine.execute).toBeTypeOf('function')
  expect(ActionApprovalService.prototype.executePreparedEffect).toBeTypeOf('function')
  const url = process.env.SARA_TEST_ADMIN_DATABASE_URL
  if (!url) throw new Error('Isolated Schema V1 admin database required')
  const guard = { ...process.env, TEST_DATABASE_URL: url } as NodeJS.ProcessEnv
  for (const key of ['DATABASE_URL','ADMIN_DATABASE_URL','SARA_MIGRATION_DATABASE_URL']) {
    if (guard[key] === url) delete guard[key]
  }
  const target = assertSafeIntegrationDatabase(guard)
  await verifyIntegrationDatabaseIdentity(target, process.env)
  const admin = new pg.Client({ connectionString: url })
  await admin.connect()
  const tenantId = '00000000-0000-4000-8000-000000000001'
  const userId = randomUUID(), peer = randomUUID(), account = randomUUID(), container = randomUUID()
  const run = randomUUID(), event = randomUUID(), sibling = randomUUID(), control = randomUUID()
  const owner = { tenantId, userId, tenantRole: 'user', login: { userId, guest: null } }
  const key = 'calendar-test', revision = 'a'.repeat(64)
  const ref = (id: string) => 'calendar_event:' + id
  const effect = (id: string, target: string, kind: string, after: string) => ({
    id, kind, after, target_ref: ref(target), source_refs: [ref(target)], retained_refs: [], depends_on: [],
    reason: 'Personal calendar preference', before: null, updated_at: null,
  })
  const matter = {
    matter_key: key, editorial_run_id: run, entry_revision: revision, primary_refs: [ref(event)],
    items: [event,control].map(id => ({ ref: ref(id), title: 'Calendar item' })),
    source_bindings: [event,control].map(id => ({ ref: ref(id), revision })),
    proposed_effects: [effect('one',event,'calendar_hide','occurrence'), effect('all',event,'calendar_hide','series'),
      effect('stop',control,'calendar_stop_reminders','occurrence')],
  }
  // Two overlapping series, one synthetic hint and a stale reminder capability.
  // The actual reader must reauthorize the two event refs, never the hint id.
  const title = 'Wöchentliche Besprechung'
  const options = [{ label: 'Bereinigen', action_kind: 'clean_up_declined_recurring_series' },
    { label: 'Beibehalten', action_kind: 'keep_as_is' }]
  const when = '2026-12-30T10:00:00Z'
  const packet: SystemCInput = {
    input_hash: 'calendar', test_count: 0, omitted_count: 0, estimated_tokens: 100,
    token_counting_strategy: 'conservative_estimate', over_budget: false,
    packet: { date: '2026-12-28', snapshot_at: when, time_zone: 'Europe/Vienna', owner_importance_text: '',
      feedback: [], knowledge: [], conflict_candidates: [], limitations: [], sources: [] }, handle_map: {},
  }
  for (const [source, id] of [[1, event], [2, control]] as const) {
    packet.packet.sources.push({ source, kind: 'Kalenderserie', title, at: when, summary: '',
      ...(source === 1 ? { options, needs_decision: true } : {}) })
    packet.handle_map[source] = { ref: ref(id), kind: 'Kalenderserie', title, at: when, href: null,
      source_refs: [ref(id)], original: { ref: ref(id), title, series_master_id: id, start_at: when,
        end_at: '2026-12-30T11:00:00Z', own_response_status: 'declined',
        supported_operations: ['calendar_hide', 'calendar_stop_reminders'] } }
  }
  const hint = 'lagebild_hint:overlap:two-originals'
  packet.packet.sources.push({ source: 3, kind: 'Benachrichtigung', title, at: when, summary: '', related_series: [1, 2] })
  packet.handle_map[3] = { ref: hint, kind: 'Benachrichtigung', title, at: when, href: null, original: {},
    source_refs: [hint, ref(event), ref(control)] }
  const first = guardSystemC(JSON.stringify({ greeting: { text: 'Guten Morgen, Alex!', source_refs: [1] },
    calendar_judgments: [], history: [], matters: [{ matter_key: 'weekly', title, section: 'decision',
      summary: 'Die beiden abgelehnten Termine überschneiden sich. Die Einladungen gehören zu unterschiedlichen Serien.',
      why_shown: 'Die Besprechungen stehen noch im Kalender.', expected_action: 'decide',
      action_text: 'Wähle die passenden Termine aus.', deadline: null, urgency: 'normal', importance: 'normal',
      primary_source: 1, source_refs: [1, 3], items: [], options }] }), 'stop', packet)
  const rebound = revalidateSystemC(packet, packet, first.editorial!)
  const guarded = guardSystemC(JSON.stringify(rebound.editorial), 'stop', packet, true)
  const generated = resolveSystemC(packet, guarded, when)!.sections.decision.matters[0]!
  generated.editorial_run_id = run
  expect(generated.items.map(i => i.ref)).toContain(hint)
  expect(generated.proposed_effects).toHaveLength(8)
  for (const proposal of generated.proposed_effects!) {
    expect(proposal.source_refs.sort()).toEqual([ref(event), ref(control)].sort())
  }
  const holiday = 'lagebild_hint:holiday:2026-12-30'
  const group = 'lagebild_hint:group:0123456789abcdef0123'
  for (const alias of [holiday, group]) {
    generated.items.push({ ...generated.items[0]!, ref: alias, source_refs: [alias, ref(event), ref(control)] })
    for (const proposal of generated.proposed_effects!) proposal.source_refs.push(alias)
  }
  const layer = { input_hash:'fixture',local_day:'2026-12-30',time_zone:'Europe/Vienna',
    sections: { calendar: { matters: [matter] }, decision: { matters: [generated] } } }
  const page = { items: [{ entry_ref: key, editorial_run_id: run, entry_revision: revision, has_proposed_effects: true }] }
  try {
    await admin.query("select set_config('app.is_platform_admin','true',false), set_config('app.tenant_id',$1,false)", [tenantId])
    await admin.query("insert into public.tenant(id,name) values ($1,$2) on conflict (id) do nothing",[tenantId,'Calendar '+tenantId])
    for (const id of [userId, peer]) {
      await admin.query("insert into auth.users(id,aud,role,email,encrypted_password) values ($1,'authenticated','authenticated',$2,'x')", [id, id+'@example.invalid'])
      await admin.query("insert into user_profiles(id,user_id,email,full_name,tenant_id,role) values ($1,$1,$2,'Calendar fixture',$3,'user') on conflict do nothing", [id,id+'@example.invalid',tenantId])
      await admin.query("insert into user_roles(tenant_id,user_id,role) values ($1,$2,'user') on conflict do nothing", [tenantId,id])
    }
    await admin.query(`insert into integration_account(id,tenant_id,user_id,account_label,provider,provider_account_id,status)
      values ($1,$2,$3,'Fixture account','sara',$4,'active')`,[account,tenantId,userId,'sara:'+userId])
    await admin.query(`insert into external_container(id,tenant_id,user_id,source_provider,source_account_id,product,container_type,source_container_id,name)
      values ($1,$2,$3,'sara',$4,'calendar','calendar','default','Personal')`,[container,tenantId,userId,account])
    for (const id of [event,sibling,control]) {
      await admin.query(`insert into calendar_event(id,tenant_id,user_id,source_provider,source_account_id,calendar_container_id,
        source_object_id,series_master_source_object_id,title,start_time,end_time)
        values ($1,$2,$3,'sara',$4,$5,$6,$7,'Calendar item',now(),now()+interval '1 hour')`,
      [id,tenantId,userId,account,container,id,id === control ? 'control' : 'master'])
    }
    await admin.query(`insert into calendar_event_reminders(tenant_id,user_id,calendar_event_id,minutes_before,status)
      values ($1,$2,$3,15,'pending'), ($1,$2,$3,30,'sent')`,[tenantId,userId,control])
    const edition = { id:run, input_hash:'fixture', started_at:when, finished_at:when, state:'ok', trigger:'schedule',
      model:null,thinking:null,duration_ms:0,input_counts:{},output_counts:{},tokens:{input:0,output:0,cache:0,fresh:0},
      cost_usd:0,discarded_refs:0,discarded_matters:0,guards:[],limitations:['APPROVAL_UNAVAILABLE: 1'],backoff_until:null }
    await admin.query(`insert into today_system_c_run(id,tenant_id,user_id,input_hash,input_snapshot,run)
      values ($1,$2,$3,'fixture','{}',$4)`,[run,tenantId,userId,edition])
    await admin.query(`insert into lagebild_section(tenant_id,user_id,section,payload,as_of,state)
      values ($1,$2,'today',$3::jsonb,now(),'ready')`,[tenantId,userId,JSON.stringify({system_c:layer,system_c_run:edition,today:{page}})])
    const db = getDatabase()
    await runWithDatabaseTenantContext(owner, async () => {
      const {SystemCService} = await import('../today/SystemCService')
      const service = new SystemCService(db,{now:()=>new Date(when)})
      const stale = new SystemCService(db,{now:()=>new Date('2026-12-31T12:00:00Z')})
      await expect(stale.republish(owner,run)).rejects.toMatchObject({code:'SNAPSHOT_CHANGED_OR_PRIVATE'})
      await service.republish(owner,run)
      await service.republish(owner,run)
      const mixed = (await prepareForToday(db, owner, { items: [{ entry_ref: generated.matter_key,
        editorial_run_id: run, entry_revision: generated.entry_revision, has_proposed_effects: true }] } as never)).items[0]!.approval!
      expect(mixed.effects).toHaveLength(6)
      for (const effect of mixed.effects) {
        expect(effect.source_refs).not.toContain(holiday)
        expect(effect.source_refs).not.toContain(group)
        expect(effect.source_refs).toEqual(expect.arrayContaining([ref(event),ref(control)]))
      }
      expect(mixed.calendar_choices?.unavailable).toEqual(['occurrence', 'series'].map(after =>
        ({ kind: 'calendar_stop_reminders', target_ref: ref(event), after })))
      const hide = mixed.effects.filter(e => e.target_ref === ref(event) && e.kind === 'calendar_hide')
      expect(hide).toHaveLength(2)
      await expect(decidePrepared(db, owner, mixed.id, { decision: 'accept', revision: mixed.revision,
        effect_ids: hide.map(e => e.id) })).rejects.toMatchObject({ code: 'CHAT_APPROVAL_INVALID_SELECTION' })
      await expect(decidePrepared(db, owner, mixed.id, { decision: 'accept', revision: '0'.repeat(64),
        effect_ids: [hide[0]!.id] })).rejects.toMatchObject({ code: 'CHAT_APPROVAL_STALE_REQUEST' })
      const read = async () => (await prepareForToday(db,owner,page as never)).items[0]!.approval!
      const approval = await read()
      expect(approval.effects[0]!.conflicts).toEqual(['all'])
      expect(approval.effects[2]!.decision?.reminders).toBe(1)
      const choose = (ids: string[], user = owner) => decidePrepared(db,user,approval.id,
        { decision:'accept',revision:approval.revision,effect_ids:ids })
      const other = { ...owner, userId: peer, login:{userId:peer,guest:null} }
      await expect(runWithDatabaseTenantContext(other, () => choose(['all'],other))).rejects.toMatchObject({code:'CHAT_APPROVAL_NOT_FOUND'})
      await expect(choose(['one','all'])).rejects.toMatchObject({code:'CHAT_APPROVAL_INVALID_SELECTION'})
      await admin.query("update integration_account set status='revoked' where id=$1",[account])
      await expect(choose(['all'])).rejects.toMatchObject({code:'STALE_SOURCE'})
      await admin.query("update integration_account set status='active' where id=$1",[account])
      const receipt = await choose(['all','stop'])
      expect(receipt.result?.entries.map(entry=>entry.state)).toEqual(['declined','verified','verified'])
      expect(await choose(['all','stop'])).toEqual(receipt)
      expect(await read()).toEqual(receipt)
      await expect(choose(['one'])).rejects.toMatchObject({code:'CHAT_APPROVAL_ALREADY_DECIDED'})
      const visible = async () => (await db.selectFrom('calendar_event as e')
        .innerJoin('external_container as c','c.id','e.calendar_container_id')
        .where('c.id','=',container).where(calendarItemVisibleSql('e','c')).select('e.id').execute()).map(row=>row.id)
      expect(await visible()).toEqual([control])
      const result = await db.selectFrom('external_container').select([calendarSettingsVersionSql('external_container').as('version')])
        .where('id','=',container).executeTakeFirstOrThrow()
      await updateCalendarOwnerSettings(db, owner, container, { expected_version:result.version,patch:{restore:event} },randomUUID())
      expect((await visible()).sort()).toEqual([event,sibling,control].sort())
      const statuses = await db.selectFrom('calendar_event_reminders').select('status')
        .where('calendar_event_id','=',control).orderBy('minutes_before').execute()
      expect(statuses.map(row=>row.status)).toEqual(['dismissed','sent'])
      const logs = await sql`select id from public.action_log where tenant_id=${tenantId}::uuid and actor_id=${userId}::uuid
        and idempotency_key like ${'approval:'+approval.id+':%'}`.execute(db)
      expect(logs.rows).toHaveLength(2)

      // Provider transport and its sync return are synthetic. Authorization,
      // selection, grant, CoreEngine, comparison, persistence and replay are real.
      const cloud = randomUUID(), collection = randomUUID(), mailbox = userId + '@example.invalid'
      await admin.query(`insert into integration_account(id,tenant_id,user_id,account_label,provider,provider_account_id,account_email,status)
        values ($1,$2,$3,'Synthetic Google','google',$4,$4,'active')`, [cloud,tenantId,userId,mailbox])
      await admin.query(`insert into integration_secret(integration_account_id,secret_kind,secret_ciphertext,scopes,metadata)
        values ($1,'oauth2','not-an-actual-credential',array['https://www.googleapis.com/auth/calendar.events'],'{}'::jsonb)`, [cloud])
      await admin.query(`insert into external_container(id,tenant_id,user_id,source_provider,source_account_id,product,container_type,source_container_id,name,attributes)
        values ($1,$2,$3,'google',$4,'calendar','calendar',$5,'Synthetic calendar','{"accessRole":"owner"}')`,
      [collection,tenantId,userId,cloud,mailbox])
      const emailAlarm = { method: 'email', minutes: 45 }
      const copies = [2,2,2,1].map((count,index) => {
        const id = randomUUID(), master = 'series-' + index
        const base = { iCalUID: master + '@example.invalid', etag: 'initial', status: 'confirmed', summary: title,
          privateCopy: true, organizer: { email: 'host-' + index + '@example.invalid' },
          attendees: [{ email: mailbox, self: true, responseStatus: 'declined' }],
          start: { dateTime: when, timeZone: 'Europe/Vienna' }, end: { dateTime: '2026-12-30T11:00:00Z' } }
        return { id, master: { ...base, id: master, recurrence: ['RRULE:FREQ=WEEKLY;COUNT=4'],
          reminders: { useDefault: false, overrides: [{ method: 'popup', minutes: 5 }] } },
        occurrence: { ...base, id, originalStartTime: base.start, recurringEventId: master,
          reminders: { useDefault: false, overrides: [emailAlarm, ...[15,30].slice(0,count).map(minutes => ({ method: 'popup', minutes }))] } } }
      })
      for (const copy of copies) {
        await admin.query(`insert into calendar_event(id,tenant_id,user_id,source_provider,source_account_id,calendar_container_id,
          source_object_id,series_master_source_object_id,ical_uid,source_etag,title,start_time,end_time)
          values ($1,$2,$3,'google',$4,$5,$6,$7,$8,'initial',$9,$10,$11)`,
        [copy.id,tenantId,userId,cloud,collection,copy.id,copy.master.id,copy.master.iCalUID,title,when,copy.occurrence.end.dateTime])
      }
      const original = copies.map(copy => structuredClone(copy))
      vi.spyOn(integrationAccountService, 'getActiveAccounts').mockResolvedValue([{ id: cloud, user_id: userId,
        tenant_id: tenantId, provider: 'google', provider_account_id: mailbox, enabled_products: { calendar: true }, status: 'active' } as never])
      vi.spyOn(integrationAccountService, 'getValidAccessToken').mockResolvedValue('offline')
      const readRemote = vi.fn(async (master: string, id?: string) => {
        const copy = copies.find(c => c.master.id === master && c.id === id)!
        return structuredClone({ role: 'owner', master: copy.master, occurrence: copy.occurrence,
          exceptions: [], defaults: [], zone: 'Europe/Vienna', primary: true })
      })
      const inventory = vi.spyOn(googleCalendarService, 'seriesReader').mockResolvedValue(readRemote)
      const write = vi.spyOn(googleCalendarService, 'applyDecision').mockImplementation(async (_token, calendar, id, etag, updates, patch) => {
        expect(calendar).toBe(mailbox)
        expect(etag).toBe('initial')
        expect(updates).toBe('none')
        expect(patch).toEqual({ reminders: { useDefault: false, overrides: [emailAlarm] } })
        const copy = copies.find(c => c.id === id)!
        copy.occurrence.etag = 'verified'
        copy.occurrence.reminders.overrides = [emailAlarm]
      })
      vi.spyOn(integrationSyncService, 'getProfileBackedRequest').mockResolvedValue({ products: ['calendar'] } as never)
      const sync = vi.spyOn(integrationSyncService, 'runProviderSync').mockImplementation(async input => {
        expect(input.connectedAccountId).toBe(cloud)
        for (const copy of copies.filter(c => c.occurrence.etag === 'verified')) {
          await admin.query(`update calendar_event set source_etag='verified', raw=$2::jsonb
            where id=$1 and source_etag='initial'`, [copy.id, JSON.stringify(copy.occurrence)])
        }
        return { success: true, results: { calendar: { success: true } } } as never
      })
      const notification = randomUUID(), questionRef = 'notification:' + notification
      const question = { needs_decision:true, decision_question:'Which reminders?', question_key:'b'.repeat(64),
        options, source_ref:ref(copies[0]!.id), decision_origins:[{thread_id:randomUUID(), session_id:randomUUID(),
          step_id:randomUUID(), run_id:randomUUID(), source_ref:null}] }
      await admin.query(`insert into user_notification(id,tenant_id,user_id,type,severity,title,metadata,dedupe_key)
        values($1,$2,$3,'sara.info','info','Meeting',$4::jsonb,$5)`,[notification,tenantId,userId,JSON.stringify(question),notification])
      const remote = { ...matter, matter_key: 'remote', options, primary_refs: [questionRef],
        decision_origin: {notification_id:notification, question_key:question.question_key, source_ref:question.source_ref},
        source_bindings: copies.map(c => ({ ref: ref(c.id), revision })),
        items: [{ref:questionRef,title:'Meeting',source_refs:[questionRef,question.source_ref]}, ...copies.map(c => ({ ref: ref(c.id), title }))],
        proposed_effects: copies.flatMap((c,index) => [effect('date-'+index,c.id,'calendar_silence','occurrence'),
          effect('series-'+index,c.id,'calendar_silence','series')]) }
      const next = { sections: { decision: { matters: [remote] } } }
      await admin.query(`update lagebild_section set payload=jsonb_set(payload,'{system_c}',$3::jsonb)
        where tenant_id=$1 and user_id=$2 and section='today'`, [tenantId,userId,JSON.stringify(next)])
      await db.transaction().execute(await stagePreparedApprovals(db, owner, next as never))
      const reload = async () => projectTodayDecisionReplies(db,owner,await prepareForToday(db, owner, {
        items: [{ ...page.items[0], entry_ref:remote.matter_key, section:'call', decision_options:options,
          decision_primary_refs:[questionRef] }], work:[], atHand:{tasks:{total:0}},
      } as never))
      const card = (await reload()).items[0]!.approval!
      const questionState = async () => (await admin.query('select metadata from user_notification where id=$1',[notification])).rows[0].metadata
      const updateQuestion = (metadata: unknown) => admin.query('update user_notification set metadata=$2 where id=$1',[notification,metadata])
      const linked = async () => (await projectPreparedSources(db,owner,{questionIds:[notification]})).get(notification)?.[0]
      expect(await linked()).toEqual(card)
      expect((await reload()).items[0]?.keep_as_is?.question_key).toBe(question.question_key)
      expect(card.effects).toHaveLength(8)
      expect(inventory).toHaveBeenCalledTimes(1)
      expect(readRemote).toHaveBeenCalledTimes(4)
      expect(card.effects.filter(e => e.after === 'occurrence').map(e => e.decision?.reminders)).toEqual([2,2,2,1])
      expect(card.effects.filter(e => e.after === 'series').map(e => e.decision?.reminders)).toEqual([1,1,1,1])
      const accept = (effect_ids: string[]) => decidePrepared(db, owner, card.id, { decision: 'accept', revision: card.revision, effect_ids })
      await expect(accept(['date-0','series-0'])).rejects.toMatchObject({ code: 'CHAT_APPROVAL_INVALID_SELECTION' })
      const selected = ['date-0','date-1','date-2']
      for (const changed of [{...question,options:[...options].reverse()}, {...question,source_ref:ref(control)},
        {...question,question_key:'c'.repeat(64)}]) {
        await updateQuestion(changed)
        await expect(accept(selected)).rejects.toMatchObject({code:'CHAT_APPROVAL_STALE_REQUEST'})
        expect(await linked()).toBeUndefined()
      }
      await updateQuestion(question)
      copies[2]!.occurrence.etag = 'changed'
      await expect(accept(selected)).rejects.toMatchObject({ code: 'STALE_SOURCE' })
      expect(write).not.toHaveBeenCalled()
      copies[2]!.occurrence.etag = 'initial'
      // A failure after the last remote readback must not leave the producer
      // answered or turn a retry into another provider write.
      const reply = vi.spyOn(NotificationService.prototype,'recordSaraDecisionReply')
        .mockRejectedValueOnce(new Error('interrupted receipt'))
      await expect(accept(selected)).rejects.toThrow('interrupted receipt')
      expect(sync).toHaveBeenCalledTimes(3)
      expect((await questionState()).decision_reply).toBeUndefined()
      const partial = await linked()
      expect(partial?.result?.entries.filter(e=>e.state==='verified')).toHaveLength(2)
      expect(partial?.result?.entries.filter(e=>e.state==='uncertain')).toHaveLength(1)
      const verified = await accept(selected)
      expect((await questionState()).decision_reply).toMatchObject({action_kind:'prepared',event_id:card.id})
      expect((await reload()).items[0]).toMatchObject({section:'done',approval:verified,decision_options:[]})
      expect(await linked()).toEqual(verified)
      expect(reply).toHaveBeenCalledTimes(2)
      expect(verified.result?.entries.filter(e => e.state === 'verified').map(e => e.effect_id)).toEqual(selected)
      expect(verified.result?.entries.filter(e => e.state === 'declined')).toHaveLength(5)
      expect(await accept(selected)).toEqual(verified)
      expect(write.mock.calls.map(args => args[2])).toEqual(copies.slice(0,3).map(c => c.id))
      // Interrupted readback adds exactly one reconciliation read and no write.
      expect(sync).toHaveBeenCalledTimes(4)
      expect(copies[3]).toEqual(original[3])
      expect(copies.map(c => c.master)).toEqual(original.map(c => c.master))
      expect(copies.map(c => c.occurrence.attendees)).toEqual(original.map(c => c.occurrence.attendees))
      const audits = await sql`select id from public.action_log where tenant_id=${tenantId}::uuid and actor_id=${userId}::uuid
        and idempotency_key like ${'approval:'+card.id+':%'}`.execute(db)
      expect(audits.rows).toHaveLength(3)

      // An independent question about the same target has its own lifecycle.
      // Declining the proposed action is not an answer to the producer.
      const otherQuestion = randomUUID(), otherRef = 'notification:' + otherQuestion
      const keepMetadata = {...question, question_key:'d'.repeat(64), decision_question:'Keep the series?'}
      await admin.query(`insert into user_notification(id,tenant_id,user_id,type,severity,title,metadata,dedupe_key)
        values($1,$2,$3,'sara.info','info','Meeting',$4::jsonb,$5)`,[otherQuestion,tenantId,userId,JSON.stringify(keepMetadata),otherQuestion])
      const independent = { ...remote, matter_key:'second', primary_refs:[otherRef], proposed_effects:[
        { ...effect('another',copies[0]!.id,'calendar_hide','occurrence'), source_refs:[ref(copies[0]!.id),ref(event)] }],
        items:[{ref:otherRef,title:'Meeting',source_refs:[otherRef,question.source_ref]}, ...remote.items.slice(1),{ref:ref(event),title:'Supporting meeting'}],
        decision_origin:{notification_id:otherQuestion,question_key:keepMetadata.question_key,source_ref:question.source_ref} }
      const updated={ sections:{decision:{matters:[remote,independent]}} }
      await admin.query(`update lagebild_section set payload=jsonb_set(payload,'{system_c}',$3::jsonb)
        where tenant_id=$1 and user_id=$2 and section='today'`,[tenantId,userId,JSON.stringify(updated)])
      await db.transaction().execute(await stagePreparedApprovals(db, owner, updated as never))
      const otherApproval = (await projectPreparedSources(db,owner,{questionIds:[otherQuestion]})).get(otherQuestion)![0]!
      expect(otherApproval.id).not.toBe(card.id)
      // A non-target original may disappear after publication. Only its dependent
      // proposal becomes unavailable. The verified receipt on this target survives.
      for (const reason of ['deleted','private']) {
        await admin.query(`update calendar_event set deleted_at=case when $2='deleted' then now() end,
          visibility=(case when $2='private' then 'private' else 'default' end)::calendar_visibility_enum where id=$1`,[event,reason])
        const byEvent = await projectPreparedSources(db,owner,{eventId:copies[0]!.id})
        expect(byEvent.get(copies[0]!.id)).toEqual([verified])
        await expect(decidePrepared(db,owner,otherApproval.id,{decision:'accept',revision:otherApproval.revision,
          effect_ids:['another']})).rejects.toMatchObject({code:'CHAT_APPROVAL_NOT_FOUND',statusCode:404})
      }
      await admin.query("update calendar_event set deleted_at=null,visibility='default' where id=$1",[event])
      expect((await projectPreparedSources(db,owner,{questionIds:[otherQuestion]})).get(otherQuestion)).toEqual([otherApproval])
      await decidePrepared(db,owner,otherApproval.id,{decision:'decline',revision:otherApproval.revision})
      const readSecond=async ()=>(await admin.query('select metadata from user_notification where id=$1',[otherQuestion])).rows[0].metadata
      expect((await readSecond()).decision_reply).toBeUndefined()
      const keep = {kind:'info' as const,target_id:otherQuestion,request_id:randomUUID(),keep_as_is:{
        option_label:options[1]!.label,question_key:keepMetadata.question_key,
        edition:{run_id:run,entry_ref:independent.matter_key,entry_revision:revision}}}
      const feedback=new DecideFeedbackService(db)
      await feedback.record(owner,keep)
      await feedback.record(owner,keep)
      expect((await readSecond()).decision_reply).toMatchObject({action_kind:'keep_as_is',event_id:keep.request_id})
      expect((await questionState()).decision_reply.event_id).toBe(card.id)
      const kept = (await projectPreparedSources(db,owner,{questionIds:[otherQuestion]})).get(otherQuestion)![0]!
      expect(kept.result?.entries).toEqual([{state:'declined',reason:'KEEP_AS_IS',effect_id:'another'}])
      await expect(decidePrepared(db,owner,otherApproval.id,{decision:'accept',revision:otherApproval.revision,
        effect_ids:['another']})).rejects.toMatchObject({code:'CHAT_APPROVAL_ALREADY_DECIDED'})
      expect(write).toHaveBeenCalledTimes(3)
      // Direct guest changes reuse the existing approval grant. No write can
      // precede the click, and a participant change invalidates the displayed edit.
      const { prepareGuestChange, checkCalendarDecision } = await import('../calendarDecision')
      const guest = copies[3]!
      Object.assign(guest.master, { privateCopy: false, organizer: { self: true, email: mailbox }, attendees: [{ email: 'guest@example.invalid' }] })
      Object.assign(guest.occurrence, { privateCopy: false, organizer: { self: true, email: mailbox },
        attendees: [{ email: 'guest@example.invalid' }], location: 'Old room', description: 'Old notes' })
      const change = { kind: 'google_guest' as const, eventId: guest.id,
        changes: { title: 'Planning', location: 'New room', description: null, end_time: '2026-12-30T12:00:00Z' } }
      guest.master.organizer.email = 'other-organizer@example.invalid'
      await expect(prepareGuestChange({db,...owner}, change)).rejects.toMatchObject({code:'STALE_SOURCE'})
      await expect(prepareGuestChange({db,...owner}, {...change,changes:null})).rejects.toMatchObject({code:'STALE_SOURCE'})
      guest.master.organizer.email = mailbox
      const edit = await prepareGuestChange({db,...owner}, change)
      expect(edit.display.kind).toBe('calendar_edit')
      expect(edit.display.decision?.participants).toEqual(['guest@example.invalid'])
      expect(edit.display.decision?.changes).toEqual([
        {field:'title',before:title,after:'Planning'},
        {field:'description',before:'Old notes',after:null},
        {field:'location',before:'Old room',after:'New room'},
        {field:'end_time',before:'2026-12-30T11:00:00Z',after:'2026-12-30T12:00:00.000Z'},
      ])
      const cancellation = await prepareGuestChange({db,...owner}, {...change,changes:null})
      expect(cancellation.display.kind).toBe('calendar_cancel')
      expect(cancellation.decision.revision).not.toBe(edit.decision.revision)
      await checkCalendarDecision({db,...owner},edit.decision,'dispatch')
      guest.occurrence.attendees[0]!.email = 'replacement@example.invalid'
      for (const offer of [edit,cancellation]) {
        await expect(checkCalendarDecision({db,...owner},offer.decision,'dispatch')).rejects.toMatchObject({code:'STALE_SOURCE'})
      }
      expect(write).toHaveBeenCalledTimes(3)
      vi.restoreAllMocks()

      // A model-shaped plan must retain the exact order, selection and durable
      // receipt when two surfaces claim it. No provider or planning turn is needed.
      const hat=randomUUID(), task=randomUUID(), taskRef='task:'+task, taskTitle='Termin vorbereiten'
      await admin.query("insert into hats(id,tenant_id,name) values ($1,$2,'Office')",[hat,tenantId])
      await admin.query(`insert into task(id,tenant_id,hat_id,title,status,priority,updated_at)
        values ($1,$2,$3,$4,'backlog','medium',$5)`,[task,tenantId,hat,taskTitle,when])
      const taskInput:SystemCInput={...packet,packet:{...packet.packet,sources:[{
        source:1,kind:'Offene Aufgabe',title:taskTitle,summary:'Termin organisieren',at:when,
      }]},handle_map:{1:{kind:'Offene Aufgabe',ref:taskRef,title:taskTitle,href:null,at:when,source_refs:[taskRef],
        original:{title:taskTitle,status:'backlog',priority:'medium',updated_at:when}}}}
      const proposal=guardSystemC(JSON.stringify({greeting:{text:'Guten Morgen, Alex!',source_refs:[1]},
        calendar_judgments:[],history:[],matters:[{
          matter_key:'planning',title:taskTitle,section:'tasks',summary:'Die Vorbereitung ist noch offen.',
          why_shown:'Für das Gespräch fehlen die Unterlagen.',expected_action:'review',action_text:'Prüfe die Aufgabe.',
          deadline:null,urgency:'normal',importance:'normal',primary_source:1,source_refs:[1],items:[],options:[],
          effects:[
            {id:'title',kind:'task_title',after:'Besprechung vorbereiten',depends_on:[]},
            {id:'priority',kind:'task_priority',after:'high',depends_on:['title']},
            {id:'status',kind:'task_status',after:'in_progress',depends_on:['priority']},
          ].map(e=>({...e,target:1,retained:[],reason:'Die Vorbereitung ist dringend.'})),
        }]}),'stop',taskInput)
      const taskLayer=resolveSystemC(taskInput,proposal,when)!
      const taskMatter=Object.values(taskLayer.sections).flatMap(bucket=>bucket.matters).find(m=>m.matter_key==='planning')!
      expect(taskMatter.proposed_effects).toHaveLength(3)
      taskMatter.editorial_run_id=run
      const publishTask = await stagePreparedApprovals(db, owner, taskLayer)
      const visibleTaskApprovals = async () => (await admin.query(
        "select count(*)::int as n from prepared_user_approval where run_id=$1 and entry_ref='planning'", [run])).rows[0].n
      await db.transaction().execute(async tx => {
        await sql`update lagebild_section set payload=jsonb_set(payload,'{system_c}',${JSON.stringify(taskLayer)}::jsonb)
          where tenant_id=${tenantId} and user_id=${userId} and section='today'`.execute(tx)
        await publishTask(tx)
        expect(await visibleTaskApprovals()).toBe(0)
      })
      expect(await visibleTaskApprovals()).toBe(1)
      const readTaskApproval=async ()=>(await prepareForToday(db,owner,{items:[{...page.items[0],
        entry_ref:'planning',entry_revision:taskMatter.entry_revision}]} as never)).items[0]!.approval!
      const taskApproval=await readTaskApproval()
      const inspectTask=async ()=>(await admin.query('select title,status,priority from task where id=$1',[task])).rows[0]
      expect(await inspectTask()).toEqual({title:taskTitle,status:'backlog',priority:'medium'})
      const commitTask=(effect_ids:string[])=>decidePrepared(db,owner,taskApproval.id,
        {decision:'accept',revision:taskApproval.revision,effect_ids})
      await expect(commitTask(['priority'])).rejects.toMatchObject({code:'CHAT_APPROVAL_INVALID_SELECTION'})
      const approved=['title','priority']
      const dispatch=vi.spyOn(ActionApprovalService.prototype,'executePreparedEffect')
      await Promise.all([commitTask(approved),commitTask(approved)])
      for (const call of dispatch.mock.results) {
        if (call.type === 'throw') throw call.value
        expect(await call.value).toMatchObject({state:'verified'})
      }
      expect(dispatch).toHaveBeenCalledTimes(2)
      const taskReceipt=await commitTask(approved)
      expect(taskReceipt.result?.entries.map(entry=>entry.state)).toEqual(['verified','verified','declined'])
      expect(await readTaskApproval()).toEqual(taskReceipt)
      expect(await inspectTask()).toEqual({title:'Besprechung vorbereiten',status:'backlog',priority:'high'})
      const writes=await sql`select id from public.action_log where tenant_id=${tenantId}::uuid and actor_id=${userId}::uuid
        and idempotency_key like ${'approval:'+taskApproval.id+':%'}`.execute(db)
      expect(writes.rows).toHaveLength(2)
      await admin.query(`update lagebild_section set payload=jsonb_set(payload,'{system_c}',$3::jsonb)
        where tenant_id=$1 and user_id=$2 and section='today'`,[tenantId,userId,JSON.stringify(layer)])

    })
  } finally { vi.restoreAllMocks(); await admin.end() }
})
