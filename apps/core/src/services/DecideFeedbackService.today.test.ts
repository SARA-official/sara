import { beforeEach, describe, expect, it, vi } from 'vitest'
import Fastify from 'fastify'
import { createRecordingKysely, type RecordedQuery } from '../tests/recording-kysely'
import { runWithDatabaseTenantContext } from './DatabaseTenantContext'

vi.mock('../config/database', () => ({ getDatabase: () => ({}) }))
// Neither thread fixture has an external source. Keep the workspace reader out of this unit test.
vi.mock('./read-adapters/BackgroundWorkReadAdapter', () => ({
  readBackgroundSourceObject: () => { throw new Error('Unexpected workspace source read') },
}))
const auth = vi.hoisted(() => ({ tenantId: '00000000-0000-4000-8000-000000000001', userId: '00000000-0000-4000-8000-000000000002' }))
vi.mock('../middleware/auth', async () => {
  const { enterDatabaseTenantContext } = await import('./DatabaseTenantContext')
  return { requireAuth: async (request: any) => {
    request.tenantId = auth.tenantId; request.user = { id: auth.userId }; enterDatabaseTenantContext(auth)
  } }
})
import { DecideFeedbackService, decideFeedbackService } from './DecideFeedbackService'
import { decideFeedbackRoutes } from '../routes/decide-feedback'
import { projectTodayDecisionReplies, readSystemCFeedback } from './today/SystemCFeedback'

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const actor = { tenantId: id(1), userId: id(2) }, runId = id(3), sourceRef = `task:${id(4)}`
const matter = { matter_key: 'TEST 10.84 1350', section: 'important', title: 'TEST Rückmeldung', summary: 'TEST gespeichert',
  why_shown: 'TEST', expected_action: 'review', action_text: null, deadline: null, urgency: 'normal', importance: 'normal',
  source_refs: [1], items: [], options: [] }
const target = () => ({ output: { greeting: { text: 'TEST', source_refs: [1] }, calendar_judgments: [], matters: [matter], history: [] },
  run: { state: 'ok' }, snapshot: { handle_map: { 1: { ref: sourceRef, source_refs: [`company:${id(98)}`] } } } })
const input = (verdict: 'wichtiger' | 'unwichtiger' | 'falsch_eingeordnet' = 'wichtiger') => ({
  kind: 'today' as const, target_id: runId, request_id: id(5), entry_ref: matter.matter_key,
  origin: 'today.system_c' as const, verdict, text: '  TEST genauer einordnen\n' })
const as = <T>(owner: typeof actor, work: () => T) => runWithDatabaseTenantContext(owner, work)

function fixture(question?: Record<string, any>) {
  const events = new Map<string, any>()
  let saved: any = target()
  const recorded = createRecordingKysely(index => {
    const q: RecordedQuery = recorded.queries[index]!
    if (q.sql.includes('WITH saved AS')) {
      return q.parameters[0] === actor.tenantId && q.parameters[1] === actor.userId &&
        q.parameters[2] === `notification:${id(99)}` ? [saved] : []
    }
    if (q.sql.includes('FROM public.today_system_c_run r')) {
      const [tenant, user, run] = q.parameters.slice(-3)
      return tenant === actor.tenantId && user === actor.userId && run === runId && saved ? [saved] : []
    }
    if (q.sql.includes('from "user_notification"'))
      return q.parameters[0] === actor.tenantId && q.parameters[1] === actor.userId && q.parameters.includes(id(99))
        ? [{ id: id(99), metadata: question }] : []
    if (question && q.sql.startsWith('update "user_notification"')) {
      question.decision_reply = JSON.parse(String(q.parameters[0]))
      return [{ tenant_id: actor.tenantId, user_id: actor.userId }]
    }
    if (question && (q.sql.includes('from "chat_threads"') || q.sql.startsWith('update "lagebild_section"'))) return []
    if (q.sql.startsWith('insert into "learning_event"')) {
      const columns = q.sql.match(/\((.*?)\) values/)![1]!.split(', ').map(value => value.replaceAll('"', ''))
      const row = Object.fromEntries(columns.map((key, i) => [key, q.parameters[i]]))
      if (events.has(row.id)) return []
      events.set(row.id, row); return [{ id: row.id }]
    }
    if (q.sql.includes('from "learning_event"')) {
      const row = events.get(q.parameters[0] as string)
      return row && row.tenant_id === q.parameters[1] && row.actor_user_id === q.parameters[2] ? [row] : []
    }
    throw new Error(`Unexpected fixture query: ${q.sql}`)
  })
  return { ...recorded, events, setTarget: (value: unknown) => { saved = value } }
}
beforeEach(() => { auth.tenantId = actor.tenantId; auth.userId = actor.userId })

describe('System C feedback through the canonical decision writer', () => {
  it('binds Keep as is to the displayed question, leaving calendar and supporting decisions alone', async () => {
    const ref = `notification:${id(99)}`, revision = 'a'.repeat(64)
    const options = [{ action_kind: 'remove', label: 'Remove' }, { action_kind: 'keep_as_is', label: 'Lassen' }]
    const question = { question_key: 'b'.repeat(64), options, needs_decision: true, decision_question: 'Keep this meeting?',
      decision_origins: [{ thread_id: id(50), run_id: id(51), session_id: id(52), step_id: id(53) }] }
    const f = fixture(question), service = new DecideFeedbackService(f.db)
    const primary = [`calendar_event:${id(66)}`, ref]
    f.setTarget({ primary, options, run_id: runId, entry_ref: matter.matter_key, revision })
    const card = { ref: primary[0], decision_primary_refs: primary, section: 'call', id: 'editorial:review', decision_options: options,
      entry_ref: matter.matter_key, editorial_run_id: runId, entry_revision: revision }
    const other = { ...card, id: 'editorial:other', ref: sourceRef, decision_primary_refs: [sourceRef], source_refs: [ref] }
    const page = { items: [card, other], work: [], atHand: { tasks: { total: 0 } } } as any
    const shown = await as(actor, () => projectTodayDecisionReplies(f.db, actor, page))
    expect(shown.items[0]!.decision_notification_id).toBe(id(99))
    expect(shown.items[0]!.decision_question).toBeUndefined()
    expect(shown.items[1]!.keep_as_is).toBeUndefined()
    const binding = shown.items[0]!.keep_as_is!
    expect(binding).toMatchObject({ question_key: question.question_key, option_label: 'Lassen', edition: { entry_revision: revision } })
    const answer = { kind: 'info' as const, target_id: id(99), request_id: id(10), keep_as_is: binding }
    for (const owner of [{ ...actor, userId: id(20) }, { ...actor, tenantId: id(21) }]) {
      await expect(as(owner, () => service.record(owner, answer))).rejects.toMatchObject({ code: 'DECISION_NOT_FOUND' })
    }
    for (const changed of [{ ...binding, edition: undefined }, { ...binding, question_key: 'd'.repeat(64) }, { ...binding, option_label: 'Remove' },
      { ...binding, edition: { ...binding.edition!, entry_revision: 'c'.repeat(64) } }]) {
      await expect(as(actor, () => service.record(actor, { ...answer, keep_as_is: changed }))).rejects.toMatchObject({ statusCode: 409 })
    }
    expect(f.events.size).toBe(0)
    await as(actor, () => service.record(actor, answer))
    await as(actor, () => service.record(actor, answer))
    expect(f.events.size).toBe(1)
    expect(question).toMatchObject({ decision_reply: { event_id: id(10), text: 'Lassen', action_kind: 'keep_as_is' } })
    expect(f.queries.filter(q => q.sql.startsWith('update "user_notification"'))).toHaveLength(1)
    expect(f.queries.some(q => /calendar|agent_session_wait/.test(q.sql))).toBe(false)
    const refreshed = await as(actor, () => projectTodayDecisionReplies(f.db, actor, page))
    expect(refreshed.items).toEqual([other])
    expect(refreshed.counts.call).toBe(1)
  })
  it('accepts a raw saved question without an edition only while the same raw choice is current', async () => {
    const ref = `notification:${id(99)}`
    const options = [{ action_kind: 'change', label: 'Change' }, { action_kind: 'keep_as_is', label: 'Keep' }]
    const question = { question_key: 'f'.repeat(64), options, needs_decision: true, decision_question: 'Keep?',
      decision_origins: [{ thread_id: id(50), run_id: id(51), session_id: id(52), step_id: id(53) }] }
    const f = fixture(question), service = new DecideFeedbackService(f.db)
    const page = { items: [{ id: ref, ref, section: 'call', entry_kind: 'sara_info', decision_options: options }],
      work: [], atHand: { tasks: { total: 0 } } } as any
    const shown = await as(actor, () => projectTodayDecisionReplies(f.db, actor, page))
    const binding = shown.items[0]!.keep_as_is!
    expect(binding.edition).toBeUndefined()
    const answer = { kind: 'info' as const, target_id: id(99), request_id: id(10), keep_as_is: binding }
    f.setTarget({ primary: [ref], options: options.slice(1), run_id: null, entry_ref: null, revision: null })
    await expect(as(actor, () => service.record(actor, answer))).rejects.toMatchObject({ statusCode: 409 })
    f.setTarget({ primary: [ref], options, run_id: null, entry_ref: null, revision: null })
    await as(actor, () => service.record(actor, answer))
    expect(question).toMatchObject({ decision_reply: { text: 'Keep', action_kind: 'keep_as_is' } })
  })
  it('preserves the existing info-comment storage shape', async () => {
    const f = fixture(), service = new DecideFeedbackService(f.db)
    await as(actor, () => service.record(actor, { kind: 'info', target_id: id(99), request_id: id(6), text: 'TEST previous feedback' }))
    expect(f.events.get(id(6))).toMatchObject({ target_type: 'user_notification', target_id: id(99), event_type: 'decision.comment',
      label_json: { comment: 'TEST previous feedback', version: null, decision: null }, features_json: { surface: 'decide' } })
  })
  it.each(['wichtiger', 'unwichtiger', 'falsch_eingeordnet'] as const)('stores %s with server-derived provenance and idempotent request identity', async verdict => {
    const f = fixture(), service = new DecideFeedbackService(f.db)
    await as(actor, () => service.record(actor, input(verdict)))
    await as(actor, () => service.record(actor, input(verdict)))
    expect(f.events.size).toBe(1)
    expect(f.events.get(id(5))).toMatchObject({ tenant_id: actor.tenantId, actor_user_id: actor.userId,
      target_type: 'today_editorial_run', target_id: runId, event_type: 'today.editorial_feedback',
      label_json: { origin: 'today.system_c', entry_ref: matter.matter_key, verdict, comment: input().text,
        section_before: 'important', section_after: null, source_refs: [sourceRef] }, features_json: { surface: 'today' } })
    expect(f.queries[0]!.sql).toContain('s.tenant_id=r.tenant_id AND s.user_id=r.user_id')
    await expect(as(actor, () => service.record(actor, { ...input(verdict), text: 'TEST changed' })))
      .rejects.toMatchObject({ code: 'FEEDBACK_REQUEST_REUSED', statusCode: 409 })
  })
  it('refuses another owner/tenant and absent entries without writing feedback', async () => {
    const f = fixture(), service = new DecideFeedbackService(f.db)
    for (const owner of [{ ...actor, userId: id(20) }, { ...actor, tenantId: id(21) }])
      await expect(as(owner, () => service.record(owner, input()))).rejects.toMatchObject({ code: 'DECISION_NOT_FOUND' })
    await expect(as(actor, () => service.record(actor, { ...input(), entry_ref: 'missing' })))
      .rejects.toMatchObject({ code: 'DECISION_NOT_FOUND' })
    f.setTarget({ ...target(), run: { state: 'failed' } })
    await expect(as(actor, () => service.record(actor, input()))).rejects.toMatchObject({ code: 'DECISION_NOT_FOUND' })
    expect(f.events.size).toBe(0)
  })
  it('denies an actor-context mismatch before reading the run or history', async () => {
    const f = fixture(), service = new DecideFeedbackService(f.db)
    await expect(as({ ...actor, userId: id(20) }, () => service.record(actor, input())))
      .rejects.toMatchObject({ code: 'DECISION_NOT_FOUND' })
    await expect(as({ ...actor, tenantId: id(21) }, () => readSystemCFeedback(f.db, actor, {}, new Date())))
      .rejects.toThrow('TODAY_USER_CONTEXT_REQUIRED')
    expect(f.queries).toHaveLength(0)
  })
  it('reads only the requested owner history with the 30-day bounds and maps its current handle', async () => {
    const now = new Date('2026-11-10T13:50:00Z')
    const recorded = createRecordingKysely(index => {
      const q = recorded.queries[index]!
      return q.parameters[0] === actor.tenantId && q.parameters[1] === actor.userId
        ? [{ id: id(5), created_at: now, label_json: { origin: 'today.system_c', entry_ref: matter.matter_key,
          verdict: 'wichtiger', comment: null, source_refs: [sourceRef] } }] : []
    })
    const result = await as(actor, () => readSystemCFeedback(recorded.db, actor, { 7: { ref: sourceRef } }, now))
    expect(result.feedback).toEqual([{ handle: 7, verdict: 'wichtiger' }])
    expect(recorded.queries[0]!.sql).toContain('"tenant_id" = $1 and "actor_user_id" = $2')
    expect(recorded.queries[0]!.parameters).toEqual([actor.tenantId, actor.userId, 'decision_feedback',
      'today.editorial_feedback', 'today_editorial_run', new Date('2026-10-11T13:50:00Z'), now])
    const foreign = { ...actor, userId: id(20) }
    expect((await as(foreign, () => readSystemCFeedback(recorded.db, foreign, { 7: { ref: sourceRef } }, now))).feedback).toEqual([])
  })
  it('accepts the typed HTTP request and rejects forged origin/actor fields before persistence', async () => {
    const f = fixture(); Object.assign(decideFeedbackService, { db: f.db })
    const app = Fastify(); await app.register(decideFeedbackRoutes)
    try {
      const good = await as(actor, () => app.inject({ method: 'POST', url: '/api/decide/feedback', payload: input() }))
      expect(good.statusCode).toBe(200); expect(good.json()).toEqual({ id: id(5) })
      for (const payload of [{ ...input(), origin: 'chat' }, { ...input(), tenant_id: id(21) }]) {
        const bad = await as(actor, () => app.inject({ method: 'POST', url: '/api/decide/feedback', payload }))
        expect(bad.statusCode).toBe(400)
      }
      expect(f.events.size).toBe(1)
    } finally { await app.close() }
  })
})
