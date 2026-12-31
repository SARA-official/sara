import { resolveSystemC } from './SystemCResolve'
import { projectSystemC } from './SystemCProjection'
import { retainSystemCEntryMatters } from './SystemCEntryState'
import { afterAll, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { Kysely, PostgresDialect, sql } from 'kysely'
import type { TodayBriefPage } from '@sara/contracts'
import { todayEditorialFeedbackRequestSchema } from '@sara/contracts'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { DecideFeedbackService } from '../DecideFeedbackService'
import {
  projectSystemCEntryStates,
  readSystemCEntryStates,
  systemCEntryIdentity,
  systemCEntryStateInput,
} from './SystemCEntryState'

const url = process.env.TEST_DATABASE_URL
const pool = url ? new pg.Pool({ connectionString: url, max: 1 }) : null
const db = pool ? new Kysely<any>({ dialect: new PostgresDialect({ pool }) }) : null
afterAll(async () => { await db?.destroy() })

async function fixture(test: (f: { trx: any; scope: { tenantId: string; userId: string } }) => Promise<void>) {
  if (!db || !url) throw new Error('Isolated database required')
  const target = new URL(url)
  expect(target.port).toBe('25432')
  expect(target.pathname).toMatch(/^\/sara_test_/)
  const scope = { tenantId: '11111111-1111-4111-8111-111111111111', userId: randomUUID() }
  await db.transaction().execute(async trx => {
    await sql`SET LOCAL statement_timeout='30s'`.execute(trx)
    await sql`SET LOCAL ROLE sara_app`.execute(trx)
    await sql`SELECT set_config('app.tenant_id',${scope.tenantId},true),set_config('app.user_id',${scope.userId},true),set_config('app.is_platform_admin','false',true)`.execute(trx)
    await test({ trx, scope })
  })
}

const now = new Date('2026-11-11T12:00:00.000Z')
const runA = '00000000-0000-4000-8000-000000000101'
const runB = '00000000-0000-4000-8000-000000000102'
const source = (summary = 'TEST Unterlagen prüfen') => ({ ref: 'notification:test-registration', kind: 'notification', title: 'Anmeldung', source_refs: ['notification:test-registration'], original: { summary } })
const revision = (row = source('TEST Unterlagen prüfen')) => systemCEntryIdentity([row]).entry_revision

async function save(trx: any, tenantId: string, userId: string, entryRevision: string, action: 'done' | 'defer' | 'hide' | 'reopen', deferUntil: string | null, runId = runA, entryRef = 'registration', createdAt = '2020-01-01T00:00:00Z') {
  const label = {
    origin: 'today.system_c', entry_ref: entryRef, entry_revision: entryRevision,
    action, defer_until: deferUntil, source_bindings: systemCEntryIdentity([source()]).source_bindings,
    title: '[TEST] Anmeldung prüfen',
  }
  await sql`INSERT INTO public.learning_event(tenant_id,event_family,event_type,target_type,target_id,label_json,features_json,actor_user_id,created_at)
    VALUES(${tenantId}::uuid,'decision_feedback','today.editorial_state','today_editorial_run',${runId}::uuid,${JSON.stringify(label)}::jsonb,'{}'::jsonb,${userId}::uuid,${createdAt}::timestamptz)`.execute(trx)
}

function page(entryRevision: string, editorialRunId = runB, entryRef = 'registration'): TodayBriefPage {
  return {
    greeting: { name: 'TEST owner', part: 'morning' }, summary: [],
    day: { dateLabel: '11. November', now: 720, from: 0, to: 1440, events: [], nextDays: [] },
    items: [{ id: `editorial:${entryRef}`, ref: entryRef, entry_ref: entryRef, entry_revision: entryRevision,
      editorial_run_id: editorialRunId, title: '[TEST] Anmeldung prüfen', section: 'prep', paragraphs: ['TEST Unterlagen prüfen'],
      mark: { kind: 'icon', source: 'note', name: 'TEST' }, basis: { kind: 'unchecked' }, actions: [], sources: [], source_refs: [] } as any],
    atHand: { resume: { title: '', summary: '', prepared: '', stamp: '' }, recent: [], tasks: { total: 0, items: [] }, priorities: [] },
    learned: [], work: [], done: [], evening: { summary: '', groups: [], tomorrow: [] }, visiblePerSection: 5,
  } as TodayBriefPage
}

describe.skipIf(!url)('System C entry state persistence on isolated Schema V1', () => {
  it('persists a TEST owner state across editions, respects source revisions and defer boundary, and scopes reads to the owner', async () => fixture(async ({ trx, scope }) => {
    const originalRevision = revision()
    const foreign = { tenantId: scope.tenantId, userId: randomUUID() }
    // Create a second TEST owner row under its own RLS context, then return to the tested owner.
    await sql`SELECT set_config('app.user_id',${foreign.userId},true)`.execute(trx)
    await save(trx, foreign.tenantId, foreign.userId, originalRevision, 'done', null)
    await sql`SELECT set_config('app.user_id',${scope.userId},true)`.execute(trx)
    await save(trx, scope.tenantId, scope.userId, originalRevision, 'done', null, runA, 'done-registration')
    // A later defer has no reopen semantics: an earlier done remains terminal for this revision.
    await save(trx, scope.tenantId, scope.userId, originalRevision, 'defer', '2026-11-11T12:05:00.000Z', runB, 'done-registration', '2021-01-01T00:00:00Z')
    const doneStates = await runWithDatabaseTenantContext(scope, () => readSystemCEntryStates(trx, scope))
    expect(doneStates).toHaveLength(1)
    expect(doneStates[0]).toMatchObject({ entry_ref: 'done-registration', entry_revision: originalRevision, action: 'done' })
    // A six-year-old state hides the same source revision in a later edition with a different run ID.
    expect(projectSystemCEntryStates(page(originalRevision, runB, 'done-registration'), doneStates, now).items).toHaveLength(0)
    expect(projectSystemCEntryStates(page(revision(source('TEST neue Unterlagenversion')), runB, 'done-registration'), doneStates, now).items).toHaveLength(1)

    await save(trx, scope.tenantId, scope.userId, originalRevision, 'defer', '2026-11-11T12:05:00.000Z', runB)
    const states = await runWithDatabaseTenantContext(scope, () => readSystemCEntryStates(trx, scope))
    expect(states).toHaveLength(2)
    expect(states.find(state => state.entry_ref === 'registration')).toMatchObject({ entry_revision: originalRevision, action: 'defer', editorial_run_id: runB })
    // At its exact return time the defer expires.
    expect(projectSystemCEntryStates(page(originalRevision), states, now).items).toHaveLength(0)
    expect(projectSystemCEntryStates(page(originalRevision), states, new Date('2026-11-11T12:05:00.000Z')).items).toHaveLength(1)

    const changedRevision = revision(source('TEST neue Unterlagenversion'))
    expect(changedRevision).not.toBe(originalRevision)
    expect(projectSystemCEntryStates(page(changedRevision), states, now).items).toHaveLength(1)

    const input = systemCEntryStateInput(states, { 7: source() }, now)
    const modelFacing = JSON.stringify({ counts: input.counts, limitations: input.limitations, protected_handles: input.protected_handles })
    expect(input.counts.deferred).toBe(1)
    expect(input.protected_handles).toEqual([7])
    expect(modelFacing).not.toContain(scope.userId)
    expect(modelFacing).not.toContain(runB)
    expect(modelFacing).not.toContain(originalRevision)
    expect(modelFacing).not.toContain('notification:test-registration')

    // Explicit undo is append-only and stops older done/defer states at this revision.
    for (const entryRef of ['done-registration', 'registration']) {
      await save(trx, scope.tenantId, scope.userId, originalRevision, 'reopen', null, runB, entryRef, '2026-11-11T12:01:00Z')
    }
    const reopened = await runWithDatabaseTenantContext(scope, () => readSystemCEntryStates(trx, scope))
    expect(reopened).toHaveLength(0)
    expect(projectSystemCEntryStates(page(originalRevision, runB, 'done-registration'), reopened, now).items).toHaveLength(1)
    expect(projectSystemCEntryStates(page(originalRevision), reopened, now).items).toHaveLength(1)
    // Subsequent defer is effective, without resurrecting a done from before reopen.
    await save(trx, scope.tenantId, scope.userId, originalRevision, 'defer', '2026-11-11T12:05:00Z', runB, 'done-registration', '2026-11-11T12:02:00Z')
    const afterUndo = await runWithDatabaseTenantContext(scope, () => readSystemCEntryStates(trx, scope))
    expect(afterUndo).toHaveLength(1)
    expect(afterUndo[0].action).toBe('defer')

    await save(trx, scope.tenantId, scope.userId, originalRevision, 'done', null, runB, 'registration', '2026-11-11T12:02:00Z')
    await save(trx, scope.tenantId, scope.userId, originalRevision, 'hide', null, runB, 'registration', '2026-11-11T12:03:00Z')
    // A later invalid historical defer cannot undo hide; an earlier done cannot overwrite it.
    await save(trx, scope.tenantId, scope.userId, originalRevision, 'defer', '2026-11-12T08:00:00+01:00', runB, 'registration', '2026-11-11T12:04:00Z')
    const hidden = await runWithDatabaseTenantContext(scope, () => readSystemCEntryStates(trx, scope))
    expect(hidden.find(state => state.entry_ref === 'registration')?.action).toBe('hide')
    expect(projectSystemCEntryStates(page(originalRevision), hidden, new Date('2035-01-01')).items).toHaveLength(0)
    expect(projectSystemCEntryStates(page(changedRevision), hidden, now).items).toHaveLength(1)
    const hiddenInput = systemCEntryStateInput(hidden, { 7: source() }, now)
    expect(hiddenInput.counts.hidden).toBe(1)
    expect(hiddenInput.limitations.some(text => text.includes('Owner hid'))).toBe(true)

    const storedOutput = page(originalRevision)
    const before = structuredClone(storedOutput)
    projectSystemCEntryStates(storedOutput, states, now)
    expect(storedOutput).toEqual(before)
  }))

  it('writes and replays owner actions through DecideFeedbackService, rejecting invalid deferrals and foreign actors', async () => fixture(async ({ trx, scope }) => {
    const matter = { matter_key: 'registration', section: 'prepared', title: '[TEST] Anmeldung prüfen', summary: 'TEST Unterlagen prüfen.',
      why_shown: 'TEST check', expected_action: 'review', action_text: 'TEST prüfen', deadline: null, urgency: 'normal', importance: 'normal',
      source_refs: [1], items: [{ source_ref: 1, role: null }], options: [] }
    const otherMatter = { ...matter, matter_key: 'second-registration' }
    const output = { greeting: { text: 'TEST greeting', source_refs: [1] }, calendar_judgments: [], matters: [matter, otherMatter], history: [] }
    const snapshot = { handle_map: { 1: { ref: 'notification:test-registration', kind: 'notification', title: 'Anmeldung', source_refs: [], original: { summary: 'TEST Unterlagen prüfen' } } } }
    await sql`INSERT INTO public.today_system_c_run(id,tenant_id,user_id,input_hash,input_snapshot,output,run)
      VALUES(${runA}::uuid,${scope.tenantId}::uuid,${scope.userId}::uuid,'test-input',${JSON.stringify(snapshot)}::jsonb,${JSON.stringify(output)}::jsonb,'{"state":"ok"}'::jsonb)`.execute(trx)
    const service = new DecideFeedbackService({ transaction: () => ({ execute: (fn: (tx: any) => unknown) => fn(trx) }) } as any)
    const requestId = randomUUID()
    const action = { kind: 'today' as const, target_id: runA, request_id: requestId, entry_ref: 'registration', origin: 'today.system_c' as const, action: 'done' as const }
    const first = await runWithDatabaseTenantContext(scope, () => service.record(scope, action))
    const replay = await runWithDatabaseTenantContext(scope, () => service.record(scope, action))
    expect(replay.id).toBe(first.id)
    const persisted = await sql<{ count: string }>`SELECT count(*)::text AS count FROM public.learning_event WHERE id=${requestId}::uuid AND tenant_id=${scope.tenantId}::uuid AND actor_user_id=${scope.userId}::uuid AND event_type='today.editorial_state'`.execute(trx)
    expect(persisted.rows[0]?.count).toBe('1')

    const terminalDefer = { ...action, request_id: randomUUID(), action: 'defer' as const, defer_until: new Date(Date.now()+60*60*1000).toISOString() }
    await expect(runWithDatabaseTenantContext(scope, () => service.record(scope, terminalDefer)))
      .rejects.toMatchObject({ code: 'TODAY_ENTRY_ALREADY_DONE' })
    const deferRequest = { ...terminalDefer, request_id: randomUUID(), entry_ref: 'second-registration' }
    await runWithDatabaseTenantContext(scope, () => service.record(scope, deferRequest))
    expect(todayEditorialFeedbackRequestSchema.safeParse({ ...action, action: 'defer' }).success).toBe(false)
    await expect(runWithDatabaseTenantContext(scope, () => service.record(scope, { ...deferRequest, request_id: randomUUID(), defer_until: '2020-01-01T00:00:00.000Z' })))
      .rejects.toMatchObject({ code: 'TODAY_DEFER_UNTIL_REQUIRED' })
    await expect(runWithDatabaseTenantContext(scope, () => service.record({ ...scope, userId: randomUUID() }, { ...action, request_id: randomUUID() })))
      .rejects.toMatchObject({ code: 'DECISION_NOT_FOUND' })
    const undo = { ...action, request_id: randomUUID(), action: 'reopen' as const }
    expect(todayEditorialFeedbackRequestSchema.safeParse(undo).success).toBe(true)
    const undone = await runWithDatabaseTenantContext(scope, () => service.record(scope, undo))
    expect((await runWithDatabaseTenantContext(scope, () => service.record(scope, undo))).id).toBe(undone.id)
    const statesAfterUndo = await runWithDatabaseTenantContext(scope, () => readSystemCEntryStates(trx, scope))
    expect(statesAfterUndo.some(state => state.entry_ref === 'registration')).toBe(false)
    await runWithDatabaseTenantContext(scope, () => service.record(scope, { ...terminalDefer, request_id: randomUUID() }))
    const hide = { ...action, request_id: randomUUID(), action: 'hide' as const }
    expect(todayEditorialFeedbackRequestSchema.safeParse(hide).success).toBe(true)
    const hidden = await runWithDatabaseTenantContext(scope, () => service.record(scope, hide))
    expect((await runWithDatabaseTenantContext(scope, () => service.record(scope, hide))).id).toBe(hidden.id)
    const hiddenStates = await runWithDatabaseTenantContext(scope, () => readSystemCEntryStates(trx, scope))
    expect(hiddenStates.find(state => state.entry_ref === 'registration')?.action).toBe('hide')
    await expect(runWithDatabaseTenantContext(scope, () => service.record(scope, { ...terminalDefer, request_id: randomUUID() })))
      .rejects.toMatchObject({ code: 'TODAY_ENTRY_ALREADY_HIDDEN' })
    await runWithDatabaseTenantContext(scope, () => service.record(scope, { ...undo, request_id: randomUUID() }))
    expect((await runWithDatabaseTenantContext(scope, () => readSystemCEntryStates(trx, scope))).some(state => state.entry_ref === 'registration')).toBe(false)
    const rows = await sql<{ count: string }>`SELECT count(*)::text AS count FROM public.learning_event WHERE tenant_id=${scope.tenantId}::uuid AND actor_user_id=${scope.userId}::uuid AND event_type='today.editorial_state'`.execute(trx)
    expect(Number(rows.rows[0]?.count)).toBe(6)
  }))
})

// Pure continuation of the TEST fixture: no model, clock advance only.
describe('System C owner-state retained editions', () => {
  it('keeps an omitted or renamed matter state-controlled, with no raw fallback and no call at defer expiry', () => {
    const identity=systemCEntryIdentity([source()])
    const state:any={...identity,entry_ref:'registration',editorial_run_id:runA,title:'[TEST] Anmeldung',action:'defer',defer_until:'2026-11-11T12:05:00Z'}
    const matter:any={...identity,matter_key:'registration',section:'important',category_label:'Wichtig',title:'Anmeldung',summary:'Die Unterlagen sind verfügbar und warten auf deine Prüfung.',
      why_shown:'Die Anmeldung ist noch offen.',expected_action:'review',action_text:'Prüfe die Unterlagen.',deadline:null,urgency:'normal',importance:'normal',source_refs:[source().ref],primary_refs:[source().ref],source_handles:[7],editorial_run_id:runA,
      items:[{handle:7,...source(),at:null,href:null,role:null}],options:[]}
    const retained=retainSystemCEntryMatters([state],{sections:{important:{matters:[matter]}}},{7:source()})
    expect(retained).toHaveLength(1)
    const input:any={input_hash:'new-edition',owner_retained_matters:retained,handle_map:{7:source()},packet:{sources:[]}}
    const editorial:any={greeting:{text:'',source_refs:[]},matters:[],calendar_judgments:[],history:[]}
    const guard:any={ok:true,editorial,greeting_valid:false,invalid_sections:[]}
    const raw=page(identity.entry_revision)
    raw.items=[{...raw.items[0],id:'raw-source',ref:source().ref,title:'Anmeldung',entry_ref:undefined,editorial_run_id:undefined,entry_revision:undefined}]
    for (const renamed of [false,true]) {
      guard.editorial={...editorial,matters:renamed?[{...matter,matter_key:'new-model-key',source_refs:[7],items:[{source_ref:7,role:null}]}]:[]}
      const layer=resolveSystemC(input,guard,now.toISOString())!
      const projected=projectSystemC(raw,layer)
      expect(projected.items.map(item=>item.id)).toEqual(['editorial:registration'])
      expect(projectSystemCEntryStates(projected,[state],now).items).toHaveLength(0)
      expect(projectSystemCEntryStates(projected,[state],new Date(state.defer_until)).items).toHaveLength(1)
      expect(projectSystemCEntryStates(projected,[{...state,action:'done',defer_until:null}],new Date('2035-01-01T00:00:00Z')).items).toHaveLength(0)
    }
    expect(retainSystemCEntryMatters([state],{sections:{important:{matters:[matter]}}},{7:source('Different original facts')})).toEqual([])
  })
})

// The existing next-day 08:00 Europe/Vienna client value is an absolute Core boundary.
describe('W0 TEST next-day deferral boundary', () => {
  it('returns the TEST card at tomorrow 08:00, independently of another model run', () => {
    const identity = systemCEntryIdentity([source()])
    const state: any = { ...identity, entry_ref: 'registration', editorial_run_id: runA,
      title: 'TEST next-day return', action: 'defer', defer_until: '2026-11-12T08:00:00+01:00' }
    expect(projectSystemCEntryStates(page(identity.entry_revision), [state], new Date('2026-11-12T06:59:59.999Z')).items).toHaveLength(0)
    expect(projectSystemCEntryStates(page(identity.entry_revision), [state], new Date('2026-11-12T07:00:00.000Z')).items).toHaveLength(1)
  })
})
