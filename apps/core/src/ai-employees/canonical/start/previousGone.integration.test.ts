// Real tables and RLS as sara_app: which sources are named instead of closing an answer, and under whose role an earlier answer is checked.
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import * as evidence from './previousEvidence'
import { PreparedEmbeddingService } from '../../../services/prepared-work/PreparedEmbeddingService'
import { ChatReadGatewayService } from '../../../services/retrieval/ChatReadGatewayService'
import { collectingSourceDeleted, noteSourceDeleted, markedAnswer } from './previousMarks'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import { createEmailMessage, createIntegrationAccount, createTenantContextTestDb, createTestDb, ensureTenant, id, scopedFixtureWrite } from '../../../tests/heartbeat/test-fixtures'
import { matchesSearchActor } from '../../../db/operations/knowledgeOriginals'
import { runWithDatabaseTenantContext } from '../../../services/DatabaseTenantContext'
import { TENANT_WORKSPACE_KEY } from '../../../services/atomic-units/AtomicUnitStoreDomain'
import { goneSaid, goneSources } from './previousGone'
import { asTheReader } from './previousReader'

const tenantId = id(), admin = createTestDb()
let db: Kysely<Database>
const owner = id(), other = id()

async function person(userId: string, role: string) {
  await sql`INSERT INTO auth.users(id,aud,role,email,encrypted_password,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
    VALUES(${userId}::uuid,'authenticated','authenticated',${userId + '@example.test'},'x','{}','{}',now(),now())`.execute(admin)
  await sql`INSERT INTO user_roles(tenant_id,user_id,role) VALUES(${tenantId}::uuid,${userId}::uuid,${role})`.execute(admin)
  await sql`INSERT INTO user_profiles(id,user_id,email,full_name,tenant_id,role) VALUES (${userId}::uuid,${userId}::uuid,${userId + '@example.test'},'TEST',${tenantId}::uuid,'user') ON CONFLICT DO NOTHING`.execute(admin)
}
beforeAll(async () => {
  db = createTenantContextTestDb()
  await ensureTenant(admin, tenantId)
  await person(owner, 'admin')
  await person(other, 'user')
}, 120_000)
afterAll(async () => { await Promise.all([db?.destroy(), admin.destroy()]) })

const as = <T>(userId: string, tenantRole: string, work: () => T) => runWithDatabaseTenantContext({ tenantId, userId, tenantRole, isPlatformAdmin: false }, work)

/** The account trigger of the contact overview wants the workspace of the writer named. */
const fail = (accountIds: string[]) => scopedFixtureWrite(admin, tenantId, async trx => {
  await trx.updateTable('integration_account').set({ status: 'error' }).where('id', 'in', accountIds).execute()
})

it('counts own mail of a mailbox that waits to be connected again, never somebody else’s, a deleted or a closed one', async () => {
  const mail = async (userId: string) => {
    const accountId = await createIntegrationAccount(admin, { tenantId, userId })
    const messageId = await createEmailMessage(admin, { tenantId, userId, accountId })
    return { accountId, messageId, ref: 'email_message:' + messageId }
  }
  const [mine, theirs, deleted, noAi] = [await mail(owner), await mail(other), await mail(owner), await mail(owner)]
  const all = [mine, theirs, deleted, noAi]
  const read = () => as(owner, 'admin', () => goneSources(db, { tenantId, actorId: owner }, all.map(item => item.ref)))
  expect([...await read()]).toEqual([])
  await fail(all.map(item => item.accountId))
  await scopedFixtureWrite(admin, tenantId, async trx => {
    await trx.updateTable('email_message').set({ deleted_at: new Date() }).where('id', '=', deleted.messageId).execute()
    await sql`INSERT INTO object_ref(tenant_id,object_type,object_id,source_hash,no_ai_usage) VALUES (${tenantId}::uuid,'email_message',${noAi.messageId}::uuid,'TEST',true)
      ON CONFLICT (tenant_id,object_type,object_id) DO UPDATE SET no_ai_usage = true`.execute(trx)
  })
  const gone = await read()
  expect([...gone]).toEqual([[mine.ref, 'unreachable']])
  expect(goneSaid(gone)).toContain('a mail cannot be opened until its account is connected again')
})

// Decision of the decided 30.12.2026: a source deleted by the mailbox or calendar sync keeps the answer, one deleted in SARA
// or without a record of the sync keeps it closed, and whatever closes a source wins over that.
it('counts a deletion only on the sync’s own record of it', async () => {
  const accountId = await createIntegrationAccount(admin, { tenantId, userId: owner })
  const mail = async (set: Record<string, unknown>) => {
    const messageId = await createEmailMessage(admin, { tenantId, userId: owner, accountId })
    await scopedFixtureWrite(admin, tenantId, async trx => { await trx.updateTable('email_message').set({ deleted_at: new Date(), ...set } as never).where('id', '=', messageId).execute() })
    return 'email_message:' + messageId
  }
  const event = async (raw: object) => {
    const eventId = id()
    await scopedFixtureWrite(admin, tenantId, async trx => {
      await trx.insertInto('calendar_event').values({ id: eventId, tenant_id: tenantId, user_id: owner, source_provider: 'google', source_account_id: accountId,
        source_object_id: eventId, title: 'TEST', raw, deleted_at: new Date(), sync_state: 'tombstoned' } as never).execute()
    })
    return 'calendar_event:' + eventId
  }
  const bySync = await mail({ sync_state: 'tombstoned', provider_state: 'deleted' })
  const purged = await mail({ sync_state: 'tombstoned', provider_state: 'deleted' })
  await scopedFixtureWrite(admin, tenantId, async trx => {
    await sql`INSERT INTO email_action_command(id,tenant_id,user_id,source_account_id,message_id,source_provider,source_object_id,request_id,action,status)
      SELECT gen_random_uuid(),tenant_id,user_id,source_account_id,id,source_provider::text,source_object_id,gen_random_uuid(),'trash','succeeded'
      FROM email_message WHERE id=${purged.slice(14)}::uuid`.execute(trx)
  })
  const appointment = await event({ sara_provider_deletion: { reason: 'provider_deleted' } })
  // Deleted in SARA and a deletion whose origin nothing records look the same: there is no record of the sync.
  const inSara = await event({})
  const unrecorded = await mail({})
  const noAi = await mail({ sync_state: 'tombstoned', provider_state: 'deleted' })
  await scopedFixtureWrite(admin, tenantId, async trx => {
    await sql`INSERT INTO object_ref(tenant_id,object_type,object_id,source_hash,no_ai_usage) VALUES (${tenantId}::uuid,'email_message',${noAi.slice(14)}::uuid,'TEST',true)
      ON CONFLICT (tenant_id,object_type,object_id) DO UPDATE SET no_ai_usage = true`.execute(trx)
  })
  const gone = await as(owner, 'admin', () => goneSources(db, { tenantId, actorId: owner }, [bySync, appointment, inSara, unrecorded, noAi, purged]))
  expect([...gone].sort()).toEqual([[appointment, 'deleted'], [bySync, 'deleted']].sort())
  // Said by the tags on the answer, never by a sentence beside it.
  expect(goneSaid(gone)).toBeUndefined()
})

it('distinguishes an executed removal from an explicit cancellation under the same sync tombstone (X21)', async () => {
  const account = await createIntegrationAccount(admin, { tenantId, userId: owner, provider: 'google' })
  const hat = id()
  const refs: string[] = []
  const allowed = await scopedFixtureWrite(admin, tenantId, async trx => {
    await sql`INSERT INTO hats(id,tenant_id,name) VALUES (${hat},${tenantId},'Calendar')`.execute(trx)
    const event = async (reason: string, master?: string) => {
      const key = id()
      await trx.insertInto('calendar_event').values({ id: key, tenant_id: tenantId, user_id: owner, source_provider: 'google',
        source_account_id: account, source_object_id: key, series_master_source_object_id: master ?? null,
        title: 'TEST', raw: { sara_provider_deletion: { reason } }, deleted_at: new Date(), status: 'cancelled', sync_state: 'tombstoned' } as never).execute()
      refs.push('calendar_event:' + key)
      return key
    }
    const write = async (target: string, action?: string, master?: string, executed = true) => {
      const intent = action ? 'calendar.event.update' : 'calendar.event.cancel'
      const payload = { event_id: target, ...(action ? { prepared_effect: { action, scope: master ? 'series' : 'occurrence' } }
        : master ? { whole_series: { master_id: master } } : {}) }
      const result = { status: 'success', execution: { status: executed ? 'executed' : 'skipped' },
        data: [{ type: intent + '.result', status: 'cancelled', provider_event_id: master ?? target, projection_sync: { success: false } }] }
      await sql`INSERT INTO action_log(tenant_id,hat_id,trace_id,source,actor_type,actor_id,intent_json,result_json,status)
        VALUES (${tenantId},${hat},${id()},${action || master ? 'ui' : 'chat'},'user',${owner},
          ${JSON.stringify({ intent, payload })}::jsonb,${JSON.stringify(result)}::jsonb,'success')`.execute(trx)
    }
    const old = 'beim Anbieter gelöscht', series = old + ' (Serie)'
    const cancelled = await event('provider_deleted'), untouched = await event(old), sibling = await event(series, id())
    await write(cancelled, 'cancel')
    await write(untouched, 'remove_copy', undefined, false)
    await write(await event('provider_deleted'))
    await write(await event(old), 'remove_copy')
    await write(await event('provider_deleted'), 'edit')
    for (const action of ['remove_copy', undefined]) {
      const master = await event('provider_deleted')
      await write(await event('provider_series_deleted', master), action, master)
      await event(series, master)
    }
    return [cancelled, untouched, sibling].map(key => ['calendar_event:' + key, 'deleted'])
  })
  const gone = await as(owner, 'admin', () => goneSources(db, { tenantId, actorId: owner }, refs))
  expect([...gone]).toEqual(allowed)
})

// Original slots run from Jan 1 to Jan 3. The first and last were moved across the cut.
// All four rows carry the same sync proof unless the local delete itself wrote the tombstone.
const calendarCases = [
  ['direct', 'occurrence', 'cancelled', 'target'],
  ['cleanup', 'series', 'cancelled', 'all'],
  ['remove_copy', 'occurrence', 'cancelled', 'target'],
  ['remove_copy', 'series', 'cancelled', 'all'],
  ['end', 'from', 'confirmed', 'from'],
  ['end', 'from', 'all-day', 'from'],
  ['decline', 'occurrence', 'confirmed', 'target'],
  ['decline', 'series', 'confirmed', 'all'],
  ['cancel', 'series', 'cancelled', 'none'],
  ['edit', 'occurrence', 'calendar_cancel', 'none'],
  ['edit', 'occurrence', 'calendar_remove_copy', 'target'],
  ['edit', 'occurrence', 'confirmed', 'none'],
  ['move', 'occurrence', 'group', 'last'],
  ['move', 'occurrence', 'group with invalid eventId', 'last'],
  ['end', 'from', 'uncertain', 'from'],
  ['remove_copy', 'series', 'failed', 'all'],
  ['remove_copy', 'occurrence', 'failed-after-write', 'target'],
  ['direct', 'occurrence', 'reserved', 'target'],
  ['remove_copy', 'occurrence', 'rejected', 'none'],
  ['end', 'from', 'noop', 'none'],
  ['local', 'occurrence', 'tombstone', 'target'],
] as const

it.each(calendarCases)('checks calendar %s / %s / %s after sync (X21)', async (action, scope, outcome, closed) => {
  const group = outcome.startsWith('group')
  const provider = group ? 'caldav' : action === 'decline' ? 'microsoft' : 'google'
  const account = await createIntegrationAccount(admin, { tenantId, userId: owner, provider })
  const master = id(), earlier = id(), target = id(), later = id(), hat = id()
  const keys = [master, earlier, target, later]
  const ref = (key: string) => 'calendar_event:' + key
  await scopedFixtureWrite(admin, tenantId, async trx => {
    for (const [i, key] of keys.entries()) {
      const day = '2027-01-0' + (i || 1)
      const allDay = outcome === 'all-day'
      await trx.insertInto('calendar_event').values({
        id: key, tenant_id: tenantId, user_id: owner, source_provider: provider, source_account_id: account,
        source_object_id: key, series_master_source_object_id: i ? master : null,
        is_all_day: allDay, recurrence_id: i && allDay ? day : null, start_date: allDay ? day : null,
        original_start_time: i && !allDay ? new Date(day + 'T09:00:00Z') : null,
        start_time: allDay ? null : new Date('2027-01-0' + (i ? 4 - i : 1) + 'T09:00:00Z'),
        raw: action === 'local' && key === target ? {} : { sara_provider_deletion: { reason: 'provider_deleted' } },
        deleted_at: new Date(), status: 'cancelled', sync_state: 'tombstoned',
      } as never).execute()
    }
    if (action === 'local') return
    const approval = id(), revision = id()
    const direct = action === 'direct' || action === 'cleanup'
    const payload = { event_id: target, ...(action === 'cleanup' ? { whole_series: { master_id: master } }
      : direct ? {} : { prepared_effect: { action, scope, revision } }) }
    const intent = { intent: direct ? 'calendar.event.cancel' : 'calendar.event.update', payload }
    const error = outcome === 'failed' || outcome === 'uncertain' || outcome === 'rejected'
    const code = outcome === 'rejected' ? 'PROVIDER_REJECTED' : outcome === 'failed' ? 'EXECUTION_ERROR' : 'WRITE_OUTCOME_UNCERTAIN'
    const status = outcome === 'cancelled' || outcome === 'failed-after-write' || outcome.startsWith('calendar_') ? 'cancelled' : 'confirmed'
    const result = error ? { status: 'failed', execution: { status: 'error', mutation_count: 0 },
      errors: [{ code: 'EXECUTION_ERROR', details: { code } }], data: [] }
      : { status: outcome === 'failed-after-write' ? 'failed' : 'success', execution: { status: outcome === 'noop' ? 'noop' : 'executed' },
        data: [{ status, provider_event_id: scope === 'occurrence' ? target : master }] }
    await sql`INSERT INTO hats(id,tenant_id,name) VALUES (${hat},${tenantId},${hat})`.execute(trx)
    await sql`INSERT INTO action_log(tenant_id,hat_id,trace_id,source,actor_type,actor_id,idempotency_key,intent_json,result_json,status)
      VALUES (${tenantId},${hat},${id()},${action === 'direct' ? 'chat' : 'ui'},'user',${owner},
        ${'approval:' + approval + ':' + (action === 'edit' ? 'guest-change' : 'first')},${JSON.stringify(intent)}::jsonb,
        ${outcome === 'reserved' ? null : JSON.stringify(result)}::jsonb,
        ${outcome === 'reserved' ? 'queued' : error || outcome === 'failed-after-write' ? 'error' : 'success'})`.execute(trx)
    if (!group && !outcome.startsWith('calendar_')) return
    const effect = (key: string, name: string, kind: string) => ({ display: { id: name, kind },
      decision: { revision, target: { request: { eventId: key, scope, action: kind.replace('calendar_', '') },
        evidence: { provider, accountId: account, masterId: master } } } })
    const effects = group ? [effect(target, 'first', 'calendar_move'), effect(later, 'also', 'calendar_remove_copy'),
      effect(earlier, 'other', 'calendar_remove_copy')] : [effect(target, 'guest-change', outcome)]
    if (outcome === 'group with invalid eventId') effects.push(effect('broken', 'corrupt', 'calendar_remove_copy'))
    const selected = effects.filter(e => e.display.id !== 'other').map(e => e.display.id)
    const results = effects.map(({ display }) => ({ effect_id: display.id, state: selected.includes(display.id) ? 'verified' : 'declined' }))
    // Stored receipt only. No live turn or provider dispatch in this isolated reader fixture.
    await sql`SET LOCAL session_replication_role=replica`.execute(trx)
    await sql`INSERT INTO prepared_chat_approval(id,tenant_id,user_id,thread_id,turn_id,run_id,entry_ref,entry_revision,
      source_key,revision,effects,selected_ids,decided_at,results)
      VALUES (${approval},${tenantId},${owner},${id()},${id()},${id()},'test','test',${approval},${revision},
        ${JSON.stringify(effects)}::jsonb,${selected}::text[],now(),${JSON.stringify(results)}::jsonb)`.execute(trx)
  })
  const gone = await as(owner, 'admin', () => goneSources(db, { tenantId, actorId: owner }, keys.map(ref)))
  const blocked: string[] = { all: keys, from: [target, later], target: [target], last: [later], none: [] }[closed]
  expect([...gone]).toEqual(keys.filter(key => !blocked.includes(key)).map(key => [ref(key), 'deleted']))
})

it('opens the person’s own knowledge under their membership role, inside a running transaction, and nobody else’s', async () => {
  const actor = { tenantId, userId: owner, workspace: TENANT_WORKSPACE_KEY, area: 'knowledge' as const }
  const allowed = async (trx: Kysely<Database>) => (await sql<{ ok: boolean }>`SELECT ${matchesSearchActor(actor)} AS ok`.execute(trx)).rows[0]!.ok
  await as(owner, 'worker', () => db.transaction().execute(async trx => {
    expect(await allowed(trx)).toBe(false)
    expect(await asTheReader(trx, { tenantId, actorId: owner }, () => allowed(trx))).toBe(true)
    // The turn keeps its own role for everything else.
    expect(await allowed(trx)).toBe(false)
  }))
  await as(other, 'worker', () => db.transaction().execute(async trx => {
    expect(await asTheReader(trx, { tenantId, actorId: owner }, () => allowed(trx))).toBe(false)
  }))
})

it('accepts a merged contact only while its target is readable (X21)', async () => {
  const from = id(), to = id(), ref = 'person:' + from
  const read = () => as(owner, 'admin', () => goneSources(db, { tenantId, actorId: owner }, [ref]))
  await scopedFixtureWrite(admin, tenantId, async trx => {
    for (const contact of [from, to]) await sql`INSERT INTO contact(id,tenant_id,first_name,last_name)
      VALUES (${contact}::uuid,${tenantId}::uuid,'Test','Contact')`.execute(trx)
    const operationId = id()
    await sql`INSERT INTO contact_merge_operation(id,tenant_id,actor_id,request_key,request_hash,result)
      VALUES (${operationId}::uuid,${tenantId}::uuid,${owner}::uuid,'x21-merge','x21-merge','{}'::jsonb)`.execute(trx)
    await sql`INSERT INTO contact_merge_redirect(tenant_id,source_id,target_id,operation_id,source_version,target_version)
      VALUES (${tenantId}::uuid,${from}::uuid,${to}::uuid,${operationId}::uuid,1,1)`.execute(trx)
  })
  expect((await read()).get(ref)).toBe('replaced')
  await scopedFixtureWrite(admin, tenantId, async trx => {
    await sql`UPDATE contact SET deleted_at=now(),deleted_by=${owner}::uuid,purge_at=now()+interval '720 hours' WHERE id=${to}::uuid`.execute(trx)
  })
  expect((await read()).has(ref)).toBe(false)
})

it('propagates the checked answer id through search, transcript and refusedSourceRefs (X21)', async () => {
  const threadId = id(), messageId = id(), content = 'Test Orchardmarker'
  await scopedFixtureWrite(admin, tenantId, async trx => {
    await sql`INSERT INTO chat_threads(id,tenant_id,owner_user_id,title,visibility)
      VALUES (${threadId}::uuid,${tenantId}::uuid,${owner}::uuid,'Test','private')`.execute(trx)
    await sql`INSERT INTO chat_messages(id,thread_id,role,content) VALUES (${messageId}::uuid,${threadId}::uuid,'assistant',${content})`.execute(trx)
  })
  const embedding = vi.spyOn(PreparedEmbeddingService.prototype, 'embedQuery').mockRejectedValue(new Error('no provider in this test'))
  const check = vi.spyOn(evidence, 'withheldHistoryAnswers').mockImplementation(async (_, _tenant, _actor, ids) => {
    if (ids.includes(messageId)) noteSourceDeleted([messageId])
    return new Map()
  })
  try {
    await as(owner, 'admin', async () => {
      const reader = new ChatReadGatewayService(db), scope = { tenantId, ownerUserId: owner, threadId }
      const result = await collectingSourceDeleted(() => reader.refusedSourceRefs({ tenantId, userId: owner, recordRefs: ['chat_message:' + messageId] }))
      expect(result).toEqual({ value: [], sourceDeleted: new Set([messageId]) })
      expect((await reader.transcript(scope)).threads[0]!.messages[0]!.content).toBe(markedAnswer(content, true))
      expect((await reader.transcript({ ...scope, messageId })).threads[0]!.messages[0]!.content).toBe(markedAnswer(content, true))
      const search = await reader.topicSearch({ tenantId, ownerUserId: owner, question: 'Orchardmarker' })
      expect(search.threads[0]!.matching_excerpt).toBe(markedAnswer(content, true))
    })
  } finally { check.mockRestore(); embedding.mockRestore() }
})
