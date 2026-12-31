import { randomUUID } from 'node:crypto'
import { afterAll, expect, it } from 'vitest'
import { Kysely, PostgresDialect, sql } from 'kysely'
import pg from 'pg'
import { todayBriefItemSchema } from '@sara/contracts'
import { getDatabase, closeDatabase } from '../../config/database-runtime'
import { decideFeedbackRequestSchema } from '../../routes/decide-feedback'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { DecideFeedbackService } from '../DecideFeedbackService'
import { projectTodayDecisionReplies } from './SystemCFeedback'
import { projectSystemC } from './SystemCProjection'
import { projectTodaySaraInfo } from './TodayEntryProjection'

const url = process.env.SARA_TEST_ADMIN_DATABASE_URL
const admin = url ? new Kysely<any>({ dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: url, max: 1 }) }) }) : null
afterAll(async () => { await admin?.destroy(); await closeDatabase() })

it('answers only the shown Today question once, without changing its calendar series or reviving the finished chat', async () => {
  if (!admin || !url) throw new Error('Isolated Schema V1 database required')
  expect(new URL(url).port).toBe('25432')
  expect(new URL(url).pathname).toMatch(/^\/sara_test_/)
  const tenantId = '11111111-1111-4111-8111-111111111111'
  const [userId, peer, agent, thread, session, run, account, event, notification, edition, requestId] =
    Array.from({ length: 11 }, () => randomUUID())
  const scope = { tenantId, userId, tenantRole: 'user', isPlatformAdmin: false }
  const ref = 'notification:' + notification, calendar = 'calendar_event:' + event
  const options = [
    { label: 'Remove series', action_kind: 'clean_up_declined_recurring_series' },
    { label: 'Keep', action_kind: 'keep_as_is' },
    { label: 'Ask organizer', action_kind: 'reply_to_organizer_first' },
  ]
  const title = 'Keep the weekly meeting?', now = new Date().toISOString()
  const metadata = { needs_decision: true, decision_question: title, options, question_key: 'a'.repeat(64),
    source_ref: calendar, decision_origins: [{ thread_id: thread, session_id: session, run_id: run, step_id: randomUUID(), source_ref: calendar }] }
  const raw = projectTodaySaraInfo({ id: notification, title, body: 'Recurring meeting', metadata, created_at: now,
    href: '/calendar?event=' + event } as any)!
  const matter = {
    matter_key: 'weekly-meeting', section: 'decision', title, summary: 'Weekly meeting', expected_action: 'decide',
    why_shown: 'An answer is outstanding.', action_text: title, urgency: 'normal', importance: 'normal', deadline: null,
    primary_refs: [ref], source_refs: [ref, calendar], source_handles: [1, 2], item_kinds: ['decision'], options,
    category_label: 'Decision', items: [{ handle: 1, ref, href: raw.href, title, kind: 'Today-Info', at: now, source_refs: [ref, calendar], role: null }],
    editorial_run_id: edition, entry_revision: 'b'.repeat(64),
  }
  const bucket = { editorial_built_at: now, input_hash: 'fixture', matters: [] }
  const system_c = { version: 1, editorial_built_at: now, input_hash: 'fixture', greeting: null,
    calendar_judgments: [], history: [], covered_refs: [ref],
    sections: Object.fromEntries(['decision','important','prepared','good_to_know','communication','calendar','tasks']
      .map(key => [key, key === 'decision' ? { ...bucket, matters: [matter] } : bucket])) }
  const page = { items: [raw], work: [], atHand: { tasks: { total: 0 } }, summary: [] }
  const fixture = async (q: ReturnType<typeof sql>) => (await q.execute(admin)).rows
  await fixture(sql`SELECT set_config('app.is_platform_admin','true',false), set_config('app.tenant_id',${tenantId},false)`)
  for (const id of [userId, peer]) {
    await fixture(sql`INSERT INTO auth.users(id,aud,role,email,encrypted_password)
      VALUES (${id}::uuid,'authenticated','authenticated',${id + '@test.example.com'},'x')`)
    await fixture(sql`INSERT INTO user_profiles(id,user_id,email,full_name,tenant_id,role)
      VALUES (${id}::uuid,${id}::uuid,${id + '@test.example.com'},'Today check',${tenantId}::uuid,'user') ON CONFLICT DO NOTHING`)
    await fixture(sql`INSERT INTO user_roles(tenant_id,user_id,role) VALUES (${tenantId}::uuid,${id}::uuid,'user') ON CONFLICT DO NOTHING`)
  }
  await fixture(sql`INSERT INTO agent(id,tenant_id,name,role,agent_key,display_name)
    VALUES (${agent}::uuid,${tenantId}::uuid,'today-check','communicator',${'today-' + agent},'SARA')`)
  await fixture(sql`INSERT INTO chat_threads(id,tenant_id,owner_user_id,title,visibility)
    VALUES (${thread}::uuid,${tenantId}::uuid,${userId}::uuid,'Weekly meeting','private')`)
  await fixture(sql`INSERT INTO agent_session(id,tenant_id,session_type,source_entity_type,source_entity_id,agent_id)
    VALUES (${session}::uuid,${tenantId}::uuid,'chat','chat_thread',${thread}::uuid,${agent}::uuid)`)
  await fixture(sql`INSERT INTO agent_session_run(id,session_id,tenant_id,run_type,stop_reason,finished_at)
    VALUES (${run}::uuid,${session}::uuid,${tenantId}::uuid,'chat','closing_delivery_failed',now())`)
  await fixture(sql`INSERT INTO integration_account(id,tenant_id,user_id,account_label,provider,provider_account_id,status)
    VALUES (${account}::uuid,${tenantId}::uuid,${userId}::uuid,'Calendar','google',${account},'active')`)
  await fixture(sql`INSERT INTO calendar_event(id,tenant_id,user_id,source_provider,source_account_id,source_object_id,title,start_time,end_time,recurrence_rule)
    VALUES (${event}::uuid,${tenantId}::uuid,${userId}::uuid,'google',${account}::uuid,${event},'Weekly meeting',now(),now()+interval '1 hour','FREQ=WEEKLY')`)
  await fixture(sql`INSERT INTO user_notification(id,tenant_id,user_id,type,severity,title,metadata,dedupe_key)
    VALUES (${notification}::uuid,${tenantId}::uuid,${userId}::uuid,'sara.info','info',${title},${JSON.stringify(metadata)}::jsonb,${notification})`)
  await fixture(sql`INSERT INTO lagebild_section(tenant_id,user_id,section,payload,as_of,state)
    VALUES (${tenantId}::uuid,${userId}::uuid,'today',${JSON.stringify({today:{page},system_c})}::jsonb,now(),'ready')`)
  const calendarRows = () => fixture(sql`SELECT * FROM calendar_event WHERE source_account_id=${account}::uuid`)
  const runs = () => fixture(sql`SELECT * FROM agent_session_run WHERE session_id=${session}::uuid`)
  const before = await calendarRows(), finished = await runs()
  expect(before).toHaveLength(1)
  expect(finished).toHaveLength(1)
  const db = getDatabase(), service = new DecideFeedbackService(db)
  const reload = () => runWithDatabaseTenantContext(scope, async () => {
    const { payload } = await db.selectFrom('lagebild_section').select('payload').where('tenant_id','=',tenantId)
      .where('user_id','=',userId).where('section','=','today').executeTakeFirstOrThrow()
    return projectTodayDecisionReplies(db, scope, projectSystemC(payload!.today.page, payload!.system_c))
  })
  const card = todayBriefItemSchema.parse((await reload()).items[0])
  expect(card.decision_notification_id).toBe(notification)
  expect(card.keep_as_is?.edition?.entry_revision).toBe(matter.entry_revision)
  const post = (who = scope, keep = card.keep_as_is, request = requestId) => runWithDatabaseTenantContext(who, () =>
    service.record(who, decideFeedbackRequestSchema.parse({kind:'info', target_id:card.decision_notification_id, request_id:request, keep_as_is:keep})))
  await expect(post({...scope,userId:peer})).rejects.toMatchObject({code:'DECISION_NOT_FOUND'})
  await expect(post(scope, {...card.keep_as_is!, edition:undefined})).rejects.toMatchObject({code:'TODAY_ENTRY_REVISION_CHANGED'})
  await expect(post(scope, {...card.keep_as_is!, edition:{...card.keep_as_is!.edition!,entry_revision:'c'.repeat(64)}}))
    .rejects.toMatchObject({code:'TODAY_ENTRY_REVISION_CHANGED'})
  await expect(post()).resolves.toEqual({id:requestId})
  await expect(post()).resolves.toEqual({id:requestId})
  await expect(post(scope, card.keep_as_is, randomUUID())).rejects.toMatchObject({code:'DECISION_STATE_CONFLICT'})
  expect(await fixture(sql`SELECT id FROM learning_event WHERE target_id=${notification}::uuid`)).toEqual([{id:requestId}])
  expect(await fixture(sql`SELECT metadata->'decision_reply' AS reply, dismissed_at IS NOT NULL AS closed FROM user_notification WHERE id=${notification}::uuid`))
    .toMatchObject([{reply:{event_id:requestId,action_kind:'keep_as_is',text:'Keep'},closed:true}])
  expect(await fixture(sql`SELECT role,semantic_type,agent_session_run_id FROM chat_messages WHERE thread_id=${thread}::uuid`))
    .toEqual([{role:'system',semantic_type:'system_notice',agent_session_run_id:run}])
  expect(await runs()).toEqual(finished)
  expect(await calendarRows()).toEqual(before)
  const refreshed = await reload()
  expect(refreshed.items).toHaveLength(0)
  expect(refreshed.counts?.call).toBe(0)
})
