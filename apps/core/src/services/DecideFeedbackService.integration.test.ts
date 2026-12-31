import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { OutboundDraftPatchSchema } from '@sara/contracts'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sql } from 'kysely'
import { createTestDb, createTenantContextTestDb, createIntegrationAccount, createEmailMessage, ensureTenant } from '../tests/heartbeat/test-fixtures'
import { runWithDatabaseTenantContext } from './DatabaseTenantContext'
import { DecideFeedbackService } from './DecideFeedbackService'
import { OutboundDraftService } from './outbound/drafts/OutboundDraftService'
import { readDraftDecisionContexts } from './outbound/drafts/OutboundDraftDecisionContext'

const admin = createTestDb(), db = createTenantContextTestDb()
const tenantId = randomUUID(), userId = randomUUID(), otherUser = randomUUID(), otherTenant = randomUUID()
const actor = { tenantId, userId }
const asActor = <T>(owner: typeof actor, run: () => T) => runWithDatabaseTenantContext({ ...owner, tenantRole: 'user', isPlatformAdmin: false }, run)
let accountId: string, messageId: string, threadId: string
const drafts = new OutboundDraftService()
Object.assign(drafts, { db, sender: async () => ({ id: accountId }) })
const feedback = new DecideFeedbackService(db)
const create = () => asActor(actor, () => drafts.create(actor, { request_id: randomUUID(), source_account_id: accountId,
  subject: 'TEST 10.9', body_text: 'Original', reply_message_id: messageId, thread_id: threadId }))

beforeAll(async () => {
  // The existing governed test-db baseline may precede this additive lane migration.
  // createTestDb already refuses every database outside that isolated lifecycle.
  const { rows: [table] } = await sql<{ name: string | null }>`SELECT to_regclass('public.decision_option_set')::text AS name`.execute(admin)
  if (!table.name) await admin.transaction().execute(async tx => {
    await sql`SET LOCAL ROLE sara_migration_admin`.execute(tx)
    await sql.raw(readFileSync(resolve(process.cwd(), '../../database/migrations/V20261103102500__decision_option_set_v1.sql'), 'utf8')).execute(tx)
  })
  await ensureTenant(admin, tenantId)
  await ensureTenant(admin, otherTenant)
  for (const [user, tenant] of [[userId, tenantId], [otherUser, tenantId]]) {
    await sql`INSERT INTO auth.users(id,aud,role,email,encrypted_password,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
      VALUES(${user}::uuid,'authenticated','authenticated',${`test-109-${user}@example.invalid`},'',
        ${JSON.stringify({ tenant_id: tenant })}::jsonb,'{}'::jsonb,now(),now())`.execute(admin)
    await sql`INSERT INTO user_roles(id,user_id,tenant_id,role,assigned_by,assigned_at)
      VALUES(${randomUUID()}::uuid,${user}::uuid,${tenant}::uuid,'user',NULL,now())`.execute(admin)
  }
  accountId = await asActor(actor, () => createIntegrationAccount(db, { tenantId, userId }))
  threadId = randomUUID()
  await asActor(actor, () => sql`INSERT INTO email_thread(id,tenant_id,user_id,source_provider,source_account_id,source_object_id,last_message_at)
    VALUES(${threadId}::uuid,${tenantId}::uuid,${userId}::uuid,'imap',${accountId}::uuid,${randomUUID()},now())`.execute(db))
  messageId = await asActor(actor, () => createEmailMessage(db, { tenantId, userId, accountId }))
  await asActor(actor, () => db.updateTable('email_message').set({ thread_id: threadId,
    from_name: 'TEST Jörg', from_email_norm: 'tester@example.invalid', body_text: 'Zeile eins\nZeile zwei\nVolltext bleibt in der Mail.' })
    .where('id', '=', messageId).execute())
})
afterAll(async () => { await Promise.all([admin.destroy(), db.destroy()]) })

describe('10.9 decision source and user feedback, isolated Schema V1', () => {
  it('reads only the owner reply; denies another user/tenant and a foreign reply reference', async () => {
    const draft = await create()
    const read = await asActor(actor, () => readDraftDecisionContexts(db, actor, [draft.id]))
    expect(read.get(draft.id)?.reply).toMatchObject({ id: messageId, from_name: 'TEST Jörg', from_email: 'tester@example.invalid' })
    expect(read.get(draft.id)?.origin).toBe('unknown')
    const hatId = randomUUID()
    await sql`INSERT INTO hats(id,tenant_id,name) VALUES(${hatId}::uuid,${tenantId}::uuid,'TEST 10.9')`.execute(admin)
    await sql`INSERT INTO action_log(id,tenant_id,hat_id,trace_id,source,actor_type,actor_id,intent_json,result_json,status)
      VALUES(${randomUUID()}::uuid,${tenantId}::uuid,${hatId}::uuid,${randomUUID()}::uuid,'chat','user',${userId}::uuid,
        '{"intent":"email.draft.create"}'::jsonb,${JSON.stringify({ data: [{ draft_id: draft.id }] })}::jsonb,'success')`.execute(admin)
    expect((await asActor(actor, () => readDraftDecisionContexts(db, actor, [draft.id]))).get(draft.id)?.origin).toBe('chat')
    for (const foreign of [{ tenantId, userId: otherUser }, { tenantId: otherTenant, userId }]) {
      const result = await asActor(foreign, () => readDraftDecisionContexts(db, foreign, [draft.id]))
      expect(result.size).toBe(0)
    }
    // Even a corrupted stored reply pointer cannot reveal another owner's mail.
    const otherAccount = await asActor({ tenantId, userId: otherUser }, () => createIntegrationAccount(db, { tenantId, userId: otherUser }))
    const foreignMessage = await asActor({ tenantId, userId: otherUser }, () => createEmailMessage(db, { tenantId, userId: otherUser, accountId: otherAccount }))
    await asActor(actor, () => sql`UPDATE outbound_draft SET reply_message_id=${foreignMessage} WHERE id=${draft.id}::uuid`.execute(db))
    expect((await asActor(actor, () => readDraftDecisionContexts(db, actor, [draft.id]))).get(draft.id)?.reply).toBeNull()
  })

  it('patches as human to version 2, retains version 1, and refuses a foreign patch', async () => {
    const draft = await create()
    const saved = await asActor(actor, () => drafts.patch(actor, draft.id, { request_id: randomUUID(), expected_version: 1, body_text: 'Meine Korrektur' }))
    expect(saved).toMatchObject({ version: 2, body_text: 'Meine Korrektur' })
    const { rows: receipts } = await asActor(actor, () => sql<{ result_version: number; result_snapshot: { body_text: string } }>`
      SELECT result_version,result_snapshot FROM outbound_draft_request WHERE tenant_id=${tenantId}::uuid
        AND user_id=${userId}::uuid AND draft_id=${draft.id}::uuid ORDER BY result_version`.execute(db))
    expect(receipts.map(row => [row.result_version, (row.result_snapshot as { body_text: string }).body_text])).toEqual([[1, 'Original'], [2, 'Meine Korrektur']])
    const foreign = { tenantId, userId: otherUser }
    await expect(asActor(foreign, () => drafts.patch(foreign, draft.id, { request_id: randomUUID(), expected_version: 2, body_text: 'Fremd' }))).rejects.toMatchObject({ statusCode: 404 })
  })

  it('stores the exact optional post-discard words with draft/version/user; empty discard writes no comment', async () => {
    const draft = await create()
    await asActor(actor, () => drafts.discard(actor, draft.id, { request_id: randomUUID(), expected_version: 1 }))
    const input = { kind: 'draft' as const, target_id: draft.id, request_id: randomUUID(), version: 1,
      decision: 'discard' as const, text: '  zu förmlich, bitte kürzer\n' }
    await asActor(actor, () => feedback.record(actor, input))
    await asActor(actor, () => feedback.record(actor, input))
    const events = await asActor(actor, () => db.selectFrom('learning_event').selectAll().where('target_id', '=', draft.id).execute())
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ actor_user_id: userId, tenant_id: tenantId, target_type: 'outbound_draft', label_json: { comment: input.text, version: 1, decision: 'discard' } })
    const foreign = { tenantId, userId: otherUser }
    await expect(asActor(foreign, () => feedback.record(foreign, { ...input, request_id: randomUUID() }))).rejects.toMatchObject({ statusCode: 404 })
    const empty = await create()
    await asActor(actor, () => drafts.discard(actor, empty.id, { request_id: randomUUID(), expected_version: 1 }))
    expect(await asActor(actor, () => db.selectFrom('learning_event').select('id').where('target_id', '=', empty.id).execute())).toEqual([])
  })
})


const alternatives = [
  { label: 'Absage', subject: 'TEST 10.72 Absage', body_text: 'Hallo Fabian, leider passt Donnerstag nicht.' },
  { label: 'Erst nachfragen', subject: 'TEST 10.72 Rückfrage', body_text: 'Hallo Fabian, welche Uhrzeit passt dir?' },
]
async function optionsFor(draft: { id: string; version: number }) {
  const option = await asActor(actor, () => db.insertInto('decision_option_set').values({
    tenant_id: tenantId, user_id: userId, target_type: 'outbound_draft', target_id: draft.id,
    target_version: draft.version, alternatives: sql<typeof alternatives>`${JSON.stringify(alternatives)}::jsonb`,
    rejection_reasons: sql<string[]>`${JSON.stringify(['Zu förmlich'])}::jsonb`,
    producer: 'background', prompt_id: 'test1072', trace_id: randomUUID(), model: 'fixture',
  }).returning('id').executeTakeFirstOrThrow())
  return option.id
}

describe('10.72 stored choice and verbatim feedback, isolated Schema V1', () => {
  it('reads only current owner options and copies a stored alternative into human version +1', async () => {
    const draft = await create(), optionId = await optionsFor(draft)
    const read = await asActor(actor, () => drafts.get(actor, draft.id))
    expect(read.decision_options).toMatchObject({ id: optionId, alternatives })
    const saved = await asActor(actor, () => drafts.patch(actor, draft.id, {
      request_id: randomUUID(), expected_version: draft.version, option_set_id: optionId, alternative_index: 1,
    }))
    expect(saved).toMatchObject({ id: draft.id, version: 2, subject: alternatives[1].subject, body_text: alternatives[1].body_text })
    expect((await asActor(actor, () => drafts.get(actor, draft.id))).decision_options).toBeNull()
    const snapshot = await asActor(actor, () => db.selectFrom('outbound_draft_request').select('result_snapshot')
      .where('draft_id', '=', draft.id).where('result_version', '=', 2).executeTakeFirstOrThrow())
    expect(snapshot.result_snapshot).not.toHaveProperty('decision_options')
    expect(snapshot.result_snapshot).not.toHaveProperty('alternatives')
    for (const foreign of [{ tenantId: otherTenant, userId }, { tenantId, userId: otherUser }]) {
      expect(await asActor(foreign, () => db.selectFrom('decision_option_set').select('id').where('id', '=', optionId).execute())).toEqual([])
      await expect(asActor(foreign, () => drafts.patch(foreign, draft.id, {
        request_id: randomUUID(), expected_version: 2, option_set_id: optionId, alternative_index: 0,
      }))).rejects.toMatchObject({ statusCode: 404 })
    }
    await expect(asActor(actor, () => drafts.patch(actor, draft.id, {
      request_id: randomUUID(), expected_version: 2, option_set_id: optionId, alternative_index: 0,
    }))).rejects.toMatchObject({ statusCode: 409 })
  })

  it('rejects invalid indices, option targets and client replacement text before changing the draft', async () => {
    const draft = await create(), optionId = await optionsFor(draft), other = await create()
    for (const index of [-1, 2]) await expect(asActor(actor, () => drafts.patch(actor, draft.id, {
      request_id: randomUUID(), expected_version: 1, option_set_id: optionId, alternative_index: index,
    }))).rejects.toMatchObject({ statusCode: 400 })
    await expect(asActor(actor, () => drafts.patch(actor, other.id, {
      request_id: randomUUID(), expected_version: 1, option_set_id: optionId, alternative_index: 0,
    }))).rejects.toMatchObject({ statusCode: 404 })
    const forged = { request_id: randomUUID(), expected_version: 1, option_set_id: optionId, alternative_index: 0, body_text: 'Fremder Clienttext' }
    expect(OutboundDraftPatchSchema.safeParse(forged).success).toBe(false)
    expect(OutboundDraftPatchSchema.parse({ request_id: randomUUID(), version: 1, option_set_id: optionId, alternative_index: 0 })).toMatchObject({ expected_version: 1 })
    await expect(asActor(actor, () => drafts.patch(actor, draft.id, forged))).rejects.toMatchObject({ statusCode: 400 })
    expect((await asActor(actor, () => drafts.get(actor, draft.id))).version).toBe(1)
  })

  it('writes exact standard/SARA chips and free text; skipping writes no machine sentence', async () => {
    for (const chips of [[], [{ source: 'standard' as const, key: 'redundant', text: 'Redundant' }],
      [{ source: 'sara' as const, key: 'sara:0', text: 'Zu förmlich' }]]) {
      const draft = await create(), optionId = await optionsFor(draft)
      await asActor(actor, () => drafts.discard(actor, draft.id, { request_id: randomUUID(), expected_version: 1 }))
      const input = { kind: 'draft' as const, target_id: draft.id, request_id: randomUUID(), version: 1,
        choice: 'rejected' as const, option_set_id: optionId, reason_chips: chips,
        ...(chips.length ? { text: '  zu förmlich, bitte kürzer\n' } : {}) }
      const row = await asActor(actor, () => feedback.record(actor, input))
      await asActor(actor, () => feedback.record(actor, input))
      const event = await asActor(actor, () => db.selectFrom('learning_event').selectAll().where('id', '=', row.id).executeTakeFirstOrThrow())
      expect(event.event_type).toBe('decision.choice')
      expect(event.label_json).toEqual({ choice: 'rejected', option_set_id: optionId, alternative_index: null,
        alternative_label: null, reason_chips: chips, comment: input.text ?? null, version: 1 })
      expect(JSON.stringify(event.label_json)).not.toContain('In Entscheiden verworfen')
      await expect(asActor({ tenantId, userId: otherUser }, () => feedback.record({ tenantId, userId: otherUser }, {
        ...input, request_id: randomUUID(),
      }))).rejects.toMatchObject({ statusCode: 404 })
      await expect(asActor(actor, () => feedback.record(actor, { ...input, request_id: randomUUID(),
        reason_chips: [{ source: 'sara', key: 'sara:0', text: 'Erfundener Grund' }],
      }))).rejects.toMatchObject({ statusCode: 400 })
    }
  })

  it('records accepted-as-is and an exact chosen alternative after the version-bound send transition', async () => {
    for (const useAlternative of [false, true]) {
      let draft = await create()
      const originalVersion = draft.version, optionId = await optionsFor(draft)
      if (useAlternative) draft = await asActor(actor, () => drafts.patch(actor, draft.id, {
        request_id: randomUUID(), expected_version: draft.version, option_set_id: optionId, alternative_index: 1,
      }))
      const acceptedVersion = draft.version
      // Exercise feedback after the same canonical draft state transition without provider egress.
      await asActor(actor, () => sql`UPDATE outbound_draft SET state='queued',version=version+1 WHERE id=${draft.id}::uuid`.execute(db))
      const input = { kind: 'draft' as const, target_id: draft.id, request_id: randomUUID(), version: acceptedVersion,
        choice: useAlternative ? 'alternative' as const : 'accepted_as_is' as const, option_set_id: optionId,
        ...(useAlternative ? { alternative_index: 1, alternative_label: alternatives[1].label } : {}) }
      const row = await asActor(actor, () => feedback.record(actor, input))
      const event = await asActor(actor, () => db.selectFrom('learning_event').select('label_json').where('id', '=', row.id).executeTakeFirstOrThrow())
      expect(event.label_json).toMatchObject({ choice: input.choice, reason_chips: [], comment: null,
        version: originalVersion + (useAlternative ? 1 : 0), alternative_label: useAlternative ? alternatives[1].label : null })
    }
  })
})
