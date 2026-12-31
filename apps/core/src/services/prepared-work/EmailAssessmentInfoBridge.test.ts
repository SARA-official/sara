import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
const dispatchMail = vi.hoisted(() => vi.fn(async () => {}))
vi.mock('../MailRoutineService', () => ({ enqueueSavedMailRoutine: dispatchMail }))
beforeEach(() => dispatchMail.mockClear())

import { NotificationService } from '../NotificationService'
import { EmailAssessmentInfoBridge } from './EmailAssessmentInfoBridge'
import type { EmailMessageAssessmentResult } from './EmailAtomicUnitSemanticEnvelope'
import { EmailSemanticSourceGenerationSchema } from '../semantic-memory/sources/EmailSemanticSourceContracts'

const tenantId = '11111111-1111-4111-8111-111111111111'
const messageId = '55555555-5555-4555-8555-555555555555'
const userId = '44444444-4444-4444-8444-444444444444'
const now = new Date('2026-11-03T12:00:00Z')
const claim = {
  tenantId,
  preparedJobId: '22222222-2222-4222-8222-222222222222',
  sourceGeneration: EmailSemanticSourceGenerationSchema.parse({
    schema: 'sara.email-semantic-source-generation.v1', tenantId,
    workspaceKey: '00000000-0000-4000-8000-000000000000', scopeKind: 'tenant', ownerUserId: null,
    objectRefId: '66666666-6666-4666-8666-666666666666', sourceHash: 'a'.repeat(64), sourceVersion: '1',
    processingRevision: 'b'.repeat(64), observedAt: now.toISOString(), recordedAt: now.toISOString(),
    deleted: false, noAiUsage: false, admissionPolicyHash: 'c'.repeat(64), admissionPolicyRevision: 'rules.v1',
    processingOutcome: 'processing', sourceFamily: 'email_message', sourceObjectType: 'email_message',
    sourceObjectId: messageId, sourceAccountId: '33333333-3333-4333-8333-333333333333',
    providerMessageId: 'provider-message', threadObjectId: '88888888-8888-4888-8888-888888888888',
    direction: 'inbound', sender: { sourceParticipantRef: `email-participant:sha256:${'d'.repeat(64)}`, addressNorm: 'sender@example.com' },
    recipients: [{ sourceParticipantRef: `email-participant:sha256:${'e'.repeat(64)}`, addressNorm: 'owner@example.com' }],
  }),
}
const assessment: EmailMessageAssessmentResult = {
  status: 'complete', provider: 'provider', model: 'model',
  value: { important: true, urgent: true, reason: 'Die Zahlungsfreigabe ist morgen fällig.',
    needs_decision: true, decision_question: 'Soll die Rechnung freigegeben werden?', due_at: '2026-11-04T12:00:00Z' },
}
const source = {
  user_id: userId, subject: 'Freigabe Rechnung', from_name: 'Kanzlei', from_email_norm: 'sender@example.com',
  direction: 'inbound', received_at: new Date('2026-11-03T11:59:00Z'), no_ai_usage: false, deleted: false,
  gate_decision: 'keep_high' as string | null, account_status: 'active', first_sync_mode: 'delta', first_sync_trigger: 'heartbeat',
  notify_preference: null,
}
const databases: Kysely<any>[] = []
afterEach(async () => { await Promise.all(databases.splice(0).map(db => db.destroy())) })

function harness(change: Partial<typeof source> & { mail_routine_settings?: { enabled: boolean }; authority_settings?: unknown; body_html?: string; body_clean_text?: string; owner_language?: string } = {}, available = true) {
  const queries: CompiledQuery[] = []
  const infos: Record<string, any>[] = []
  const transactionAtQuery: boolean[] = []
  let inTransaction = false
  const driver = new DummyDriver()
  driver.beginTransaction = async () => { inTransaction = true }
  driver.commitTransaction = async () => { inTransaction = false }
  driver.rollbackTransaction = async () => { inTransaction = false }
  driver.acquireConnection = async () => ({
    executeQuery: async (query: CompiledQuery) => {
      queries.push(query)
      transactionAtQuery.push(inTransaction)
      if (query.sql.includes('FROM email_message m')) return { rows: available ? [{ ...source, ...(change.direction === 'outbound' ? { gate_decision: null } : {}), ...change }] : [] }
      if (query.sql.includes('FROM user_profiles AS profile')) return { rows: [{ primary_language: change.owner_language ?? 'de' }] }
      if (query.sql.includes('from user_profiles p')) return { rows: [{ id: 'profile' }] }
      if (query.sql.startsWith('insert into "user_notification"')) {
        const columns = query.sql.match(/\(([^)]+)\) values/)![1].split(',').map(x => x.trim().replaceAll('"', ''))
        infos.push({ ...Object.fromEntries(columns.map((column, i) => [column, query.parameters[i]])), id: '99999999-9999-4999-8999-999999999999' })
        return { rows: [], numAffectedRows: 1n }
      }
      if (query.sql.includes('from "user_notification"')) {
        const key = query.parameters.find(value => typeof value === 'string' && value.startsWith('sara.info:'))
        return { rows: infos.filter(row => row.dedupe_key === key) }
      }
      return { rows: [], numAffectedRows: 0n }
    },
    streamQuery: async function* () { yield { rows: [] } },
  }) as never
  const db = new Kysely<any>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: instance => new PostgresIntrospector(instance), createQueryCompiler: () => new PostgresQueryCompiler() } })
  databases.push(db)
  return { db, queries, infos, transactionAtQuery, bridge: new EmailAssessmentInfoBridge(db, { now: () => now }) }
}

describe('assessment persistence and the shared Info delivery path', () => {
  it.each(['inbound', 'outbound'])('uses the mailbox owner and dedupes re-extraction and B for %s mail', async direction => {
    const { db, bridge, queries, infos } = harness({ direction })
    const first = await bridge.saveAndNotify({ claim, assessment })
    expect(first).toMatchObject({ status: 'complete', created: true })
    expect(infos).toHaveLength(1)
    expect(infos[0]).toMatchObject({ tenant_id: tenantId, user_id: userId, type: 'sara.info',
      title: source.subject, dedupe_key: `sara.info:email_message:${messageId}`,
      metadata: expect.objectContaining({ urgency: 'time_critical', needs_decision: true, source_label: 'Mail-Verarbeitung',
        provenance: { actor: 'mail_processing', requested_by_user_id: userId, operation_id: claim.preparedJobId } }) })
    expect(queries.some(query => query.sql.includes('agent_session_run'))).toBe(false)
    const original = structuredClone(infos[0])
    for (let repeat = 0; repeat < 3; repeat++) {
      expect(await bridge.saveAndNotify({ claim, assessment })).toMatchObject({ created: false, notificationId: first.notificationId })
    }
    expect(await new NotificationService(db).notifySaraInfo({ tenantId, userId, title: 'Von B', message: 'Andere Formulierung',
      sourceKey: `email_message:${messageId}`, sourceLabel: 'Mail', entityType: 'email_message', entityId: messageId,
      href: '/emails', urgency: 'normal', needsDecision: false,
      provenance: { actor: 'sara_background', requested_by_user_id: userId, session_id: 'session', run_id: 'run', step_id: 'step', wake_id: null },
    })).toMatchObject({ created: false, id: first.notificationId })
    expect(infos).toEqual([original])
    const stored = queries.find(query => query.sql.includes('INSERT INTO email_message_assessment'))!
    expect(stored.parameters).toContain(userId)
    expect(stored.parameters).toContain(claim.sourceGeneration.sourceHash)
    expect(stored.sql).toContain('ON CONFLICT (tenant_id,email_message_id,source_hash)')
    expect(queries[0].sql).toContain('IS NULL OR m.user_id=')
  })

  it.each([
    ['old mail', { received_at: new Date('2026-10-31T12:00:00Z') }],
    ['never', { notify_preference: 'never' }],
    ['initial import', { first_sync_mode: 'full', first_sync_trigger: 'initial_connect' }],
    ['unknown sync', { first_sync_mode: null }],
    ['initial connect even with delta', { first_sync_trigger: 'initial_connect' }],
    ['unknown direction', { direction: 'unknown' }],
    ['AI disabled', { no_ai_usage: true }],
    ['not kept', { gate_decision: 'discard' }],
    ['deleted', { deleted: true }],
    ['inactive mailbox', { account_status: 'paused' }],
  ].flatMap(([label, change]) => ['inbound', 'outbound'].map(direction =>
    [label, { direction, ...(change as Partial<typeof source>) }] as const
  )))('stores the assessment without notifying for %s (%j)', async (_, change) => {
    const { bridge, queries, infos } = harness(change)
    expect(await bridge.saveAndNotify({ claim, assessment })).toEqual({ status: 'complete', notificationId: null })
    expect(queries.some(query => query.sql.includes('INSERT INTO email_message_assessment'))).toBe(true)
    expect(infos).toHaveLength(0)
  })

  it('keeps inbound mail without a gate verdict silent even when a decision is needed', async () => {
    const { bridge, infos } = harness({ gate_decision: null })
    expect(await bridge.saveAndNotify({ claim, assessment })).toEqual({ status: 'complete', notificationId: null })
    expect(infos).toHaveLength(0)
  })

  it('stores unavailable and only-important results without emitting an Info', async () => {
    const { bridge, queries, infos } = harness()
    await bridge.saveAndNotify({ claim, assessment: { status: 'unavailable', provider: 'provider', model: 'model' } })
    const unavailable = queries.find(query => query.sql.includes('INSERT INTO email_message_assessment'))!
    expect(unavailable.parameters).toContain('unavailable')
    expect(unavailable.parameters).not.toContain(assessment.value.reason)
    await bridge.saveAndNotify({ claim, assessment: { ...assessment, value: { ...assessment.value, urgent: false } } })
    expect(infos).toHaveLength(0)
  })

  it.each([false, true])('notifies for an outbound decision even without importance or urgency (urgent=%s)', async urgent => {
    const { bridge, infos } = harness({ direction: 'outbound',
      subject: 'TEST 9.14 self-sent decision', from_email_norm: 'sara.test_user+test914@gmail.com' })
    const decision = { ...assessment, value: { ...assessment.value, important: false, urgent } }
    expect(await bridge.saveAndNotify({ claim, assessment: decision })).toMatchObject({ created: true })
    expect(await bridge.saveAndNotify({ claim, assessment: decision })).toMatchObject({ created: false })
    expect(infos).toHaveLength(1)
    expect(infos[0]).toMatchObject({ type: 'sara.info', metadata: expect.objectContaining({
      needs_decision: true, urgency: urgent ? 'time_critical' : 'normal',
    }) })
  })

  it('does not notify for outbound mail without a decision or an unavailable assessment', async () => {
    const { bridge, infos } = harness({ direction: 'outbound' })
    await bridge.saveAndNotify({ claim, assessment: { ...assessment,
      value: { ...assessment.value, needs_decision: false } } })
    await bridge.saveAndNotify({ claim, assessment: { status: 'unavailable', provider: 'provider', model: 'model' } })
    expect(infos).toHaveLength(0)
  })

  it('reads eligibility once before the write transaction and reuses it without an Epoch-held read', async () => {
    const { db, bridge, infos, queries, transactionAtQuery } = harness()
    const preparedSource = await bridge.prepareSource(claim)
    await db.transaction().execute(async trx => {
      await new EmailAssessmentInfoBridge(trx, { now: () => now, preparedSource }).saveAndNotify({ claim, assessment })
    })
    expect(infos).toHaveLength(1)
    const reads = queries.flatMap((query, i) => query.sql.includes('FROM email_message m') ? [i] : [])
    expect(reads).toHaveLength(1)
    expect(transactionAtQuery[reads[0]]).toBe(false)
    expect(transactionAtQuery[queries.findIndex(q => q.sql.includes('INSERT INTO email_message_assessment'))]).toBe(true)
  })

  it('keeps source-unavailable as a prepared result without rereading inside the write transaction', async () => {
    const { db, bridge, queries, infos } = harness({}, false)
    const preparedSource = await bridge.prepareSource(claim)
    await db.transaction().execute(async trx => {
      expect(await new EmailAssessmentInfoBridge(trx, { preparedSource }).saveAndNotify({ claim, assessment }))
        .toEqual({ status: 'source_unavailable' })
    })
    expect(queries).toHaveLength(1)
    expect(infos).toHaveLength(0)
  })

  it.each(['tenant', 'job', 'owner', 'hash', 'account', 'message', 'version'])(
    'never reuses eligibility for a different %s binding', async change => {
      const { db, bridge, queries, infos } = harness()
      const preparedSource = await bridge.prepareSource(claim)
      const changed = structuredClone(claim)
      if (change === 'tenant') changed.tenantId = messageId
      if (change === 'job') changed.preparedJobId = messageId
      const generation: any = changed.sourceGeneration
      if (change === 'owner') generation.ownerUserId = userId
      if (change === 'hash') generation.sourceHash = 'f'.repeat(64)
      if (change === 'account') generation.sourceAccountId = messageId
      if (change === 'message') generation.sourceObjectId = userId
      if (change === 'version') generation.sourceVersion = '2'
      await expect(new EmailAssessmentInfoBridge(db, { preparedSource }).saveAndNotify({ claim: changed, assessment }))
        .rejects.toThrow('EMAIL_ASSESSMENT_SOURCE_SCOPE_MISMATCH')
      expect(queries).toHaveLength(1)
      expect(infos).toHaveLength(0)
    })
})


describe('authority delivery one-off reassessment uses the shared Info path', () => {
  const authority = { from_email_norm: ['noreply_meinpostkorb', 'brz.gv.at'].join('@'),
    received_at: new Date('2026-10-01T12:00:00Z'), first_sync_mode: 'full', first_sync_trigger: 'initial_connect',
    body_html: '<table><tr><td>Ende der Abholfrist am</td><td>14.01.2027 um 24.00 Uhr</td></tr></table>' }
  const missing = { status: 'unavailable' as const, provider: 'deterministic', model: 'authority-delivery.v1' }

  it('uses HTML-only mail, bypasses old/import only in the explicit repair, and creates exactly one Info across repeats', async () => {
    const { bridge, infos } = harness(authority)
    expect(await bridge.saveAndNotify({ claim, assessment: missing })).toMatchObject({ notificationId: null })
    for (let i = 0; i < 3; i++) {
      expect(await bridge.saveAndNotify({ claim, assessment: missing, authorityDeliveryBackfill: true }))
        .toMatchObject({ created: i === 0 })
    }
    expect(infos).toHaveLength(1)
    expect(infos[0].body).toContain('15.01.2027 00:00')
    expect(infos[0].dedupe_key).toBe(`sara.info:email_message:${messageId}`)
  })

  it.each([
    { body_html: '<p>Ende der Abholfrist am 01.11.2026 um 24.00 Uhr</p>' },
    { body_html: '<p>Bestätigung Ihrer E-Mail-Adresse</p>' },
    { authority_settings: { senders: [] } },
    { notify_preference: 'never' }, { no_ai_usage: true }, { deleted: true },
    { account_status: 'paused' }, { gate_decision: 'drop' }, { direction: 'outbound' },
  ])('cannot emit on expired/absent deadline, removed sender or an existing deny boundary: %j', async change => {
    const { bridge, infos } = harness({ ...authority, ...change })
    await bridge.saveAndNotify({ claim, assessment: missing, authorityDeliveryBackfill: true })
    expect(infos).toHaveLength(0)
  })

  it('cannot use the historical exception for another sender', async () => {
    const { bridge, infos } = harness({ ...authority, from_email_norm: 'other@example.com' })
    await bridge.saveAndNotify({ claim, assessment, authorityDeliveryBackfill: true })
    expect(infos).toHaveLength(0)
  })
})

describe('Typed authority-delivery results', () => {
  const unavailable = { status: 'unavailable' as const, provider: 'deterministic', model: 'authority-delivery.v1' }
  it.each([
    { body: 'Ende der Abholfrist am 14.01.2027 um 24.00 Uhr', due: '2027-01-14T23:00:00.000Z', status: 'stated' },
    { body: 'Bestätigung Ihrer E-Mail-Adresse', due: null, status: 'not_stated' },
  ])('persists one typed set and delivers one complete Info across repeats ($status)', async ({ body, due, status }) => {
    const subject = 'TEST 8.38 1400 authority delivery'
    const { bridge, queries, infos } = harness({ from_email_norm: ['noreply_meinpostkorb', 'brz.gv.at'].join('@'),
      from_name: 'TEST-Absender', subject, body_clean_text: body })
    for (let repeat = 0; repeat < 2; repeat++) {
      expect(await bridge.saveAndNotify({ claim, assessment: unavailable })).toMatchObject({ created: repeat === 0 })
    }
    const writes = queries.filter(query => query.sql.includes('INSERT INTO public.prepared_object_field'))
    expect(writes).toHaveLength(2)
    for (const write of writes) {
      expect(write.sql).toContain('ON CONFLICT (tenant_id,object_ref_id,field_key,source_method) DO UPDATE')
      expect(write.sql).toContain("'authority_delivery'")
      expect(write.parameters).toEqual(expect.arrayContaining([tenantId, claim.sourceGeneration.objectRefId,
        'deadline.authority', 'TEST-Absender', 'deadline.document_kind', subject, 'deadline.status', status]))
      if (due) expect(write.parameters).toEqual(expect.arrayContaining(['deadline.due_at', due]))
      else expect(write.parameters).not.toContain('deadline.due_at')
    }
    expect(infos).toHaveLength(1)
    expect(infos[0].body).toContain(due ? '15.01.2027 00:00' : 'Frist: nicht angegeben.')
    expect(infos[0].body).toContain('Behörde: TEST-Absender.')
    expect(infos[0].body).toContain(`Art: ${subject}.`)
    expect(infos[0].dedupe_key).toBe(`sara.info:email_message:${messageId}`)
    expect(infos[0].metadata.source_label).toBe('Mail-Verarbeitung')
    if (!due) expect(queries.some(query => query.sql.includes('DELETE FROM public.prepared_object_field')
      && query.parameters.includes(tenantId) && query.parameters.includes(claim.sourceGeneration.objectRefId)
      && query.sql.includes("field_key='deadline.due_at' AND source_method='authority_delivery'"))).toBe(true)
  })

  it('uses the sender domain when the name is absent and the owner locale for labels', async () => {
    const { bridge, infos, queries } = harness({ from_email_norm: ['noreply_meinpostkorb', 'brz.gv.at'].join('@'),
      from_name: null, subject: 'TEST 8.38 1400 notice', body_clean_text: 'No deadline stated.', owner_language: 'en' })
    await bridge.saveAndNotify({ claim, assessment: unavailable })
    expect(queries.find(query => query.sql.includes('INSERT INTO public.prepared_object_field'))?.parameters).toContain('brz.gv.at')
    expect(infos[0].body).toContain('Deadline: not specified. Authority: brz.gv.at. Kind: TEST 8.38 1400 notice.')
  })

  it.each([{ no_ai_usage: true }, { deleted: true }, { gate_decision: 'discard' },
    { account_status: 'paused' }, { authority_settings: { senders: [] } }])('does not create typed fields or an Info for a denied source: %j', async change => {
    const { bridge, infos, queries } = harness({ from_email_norm: ['noreply_meinpostkorb', 'brz.gv.at'].join('@'), ...change })
    await bridge.saveAndNotify({ claim, assessment: unavailable })
    expect(queries.some(query => query.sql.includes('INSERT INTO public.prepared_object_field'))).toBe(false)
    expect(infos).toHaveLength(0)
  })
})


describe('9.7 saved assessment handoff', () => {
  it('does not dispatch for the default-off owner', async () => {
    await harness().bridge.saveAndNotify({ claim, assessment })
    expect(dispatchMail).not.toHaveBeenCalled()
  })

  it('dispatches after its own transaction commits', async () => {
    const { bridge, transactionAtQuery } = harness({ mail_routine_settings: { enabled: true } })
    await bridge.saveAndNotify({ claim, assessment })
    expect(dispatchMail).toHaveBeenCalledWith(expect.anything(), { tenantId, messageId })
    expect(transactionAtQuery.some(Boolean)).toBe(true)
  })

  it('hands an enclosing transaction a deferred effect without dispatching before commit', async () => {
    const { db, bridge } = harness({ mail_routine_settings: { enabled: true } })
    const preparedSource = await bridge.prepareSource(claim)
    const effects: Array<() => Promise<void>> = []
    await db.transaction().execute(async trx => {
      await new EmailAssessmentInfoBridge(trx, { now: () => now, preparedSource,
        afterCommit: effect => effects.push(effect) }).saveAndNotify({ claim, assessment })
      expect(dispatchMail).not.toHaveBeenCalled()
    })
    expect(effects).toHaveLength(1)
    await effects[0]()
    expect(dispatchMail).toHaveBeenCalledOnce()
  })
})
