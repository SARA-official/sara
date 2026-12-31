import { beforeEach, expect, it, vi } from 'vitest'
import { createRecordingKysely } from '../tests/recording-kysely'
import { runWithDatabaseTenantContext } from './DatabaseTenantContext'
const profile = vi.hoisted(() => ({ resolve: vi.fn() }))
vi.mock('../ai-runtime/profiles/RuntimeProfileResolver', () => ({
  RuntimeProfileResolver: class { resolve = profile.resolve }, withoutConfiguredModel: () => ({ profile: null }),
}))
const notification = vi.hoisted(() => ({ send: vi.fn() }))
vi.mock('./NotificationService', () => ({ NotificationService: class { notifySaraInfo = notification.send } }))
import { BResultService, type BResultInput } from './BResultService'

const scope = { tenantId: '00000000-0000-4000-8000-000000000001', userId: '84485db2-0c69-411a-bb35-39eeb31349f1' }
const id = '00000000-0000-4000-8000-000000000002'
beforeEach(() => {
  vi.clearAllMocks()
  notification.send.mockResolvedValue({id:'notification',created:true,created_at:'2026-11-11T06:00:00Z'})
  profile.resolve.mockResolvedValue({profile:{runtime_flags:{b_output_via_c:false}}})
})

it('stores one handoff across source/C attempts and logs the losing attempt once', async () => {
  profile.resolve.mockResolvedValue({profile:{runtime_flags:{b_output_via_c:true}}})
  let attempts = 0
  const recording = createRecordingKysely(index => {
    const query = recording.queries[index].sql
    if (query.includes('FROM public.b_result')) return [{source_ref:`task:${id}`,subject_object_type:'task',subject_object_id:id,revision:'content-revision',urgency:'time_critical'}]
    if (query.includes('INSERT INTO public.structure_handoff')) return ++attempts === 1 ? [{id:'handoff'}] : []
    if (query.includes('SELECT id FROM public.structure_handoff')) return [{id:'handoff'}]
    if (query.includes('INSERT INTO public.audit_activity')) return []
    throw Error('Unexpected query')
  })
  const service = new BResultService(recording.db)
  await runWithDatabaseTenantContext(scope, async () => {
    expect(await service.handoff({...scope,resultId:id,deliveredBy:'source'})).toEqual({id:'handoff',created:true})
    expect(await service.handoff({...scope,resultId:id,deliveredBy:'c'})).toEqual({id:'handoff',created:false})
  })
  const inserts = recording.queries.filter(query => query.sql.includes('INSERT INTO public.structure_handoff'))
  expect(inserts).toHaveLength(2)
  expect(inserts.every(query => query.sql.includes('ON CONFLICT (tenant_id,user_id,handoff_key) DO NOTHING'))).toBe(true)
  expect(inserts[0].parameters.slice(0,4)).toEqual(inserts[1].parameters.slice(0,4))
  const logs = recording.queries.filter(query => query.sql.includes('INSERT INTO public.audit_activity'))
  expect(logs).toHaveLength(1)
  expect(logs[0].parameters).toContain('structure_handoff.duplicate.c')
})

it('does not access handoff storage when the output switch is OFF', async () => {
  const recording = createRecordingKysely(() => [])
  const service = new BResultService(recording.db)
  await runWithDatabaseTenantContext(scope, async () => {
    expect(await service.handoff({...scope,resultId:id,deliveredBy:'c'})).toEqual({id:null,created:false})
  })
  expect(recording.queries).toHaveLength(0)
})

it('rejects skipped and backward state transitions before accessing the database', async () => {
  const recording = createRecordingKysely(() => [])
  const service = new BResultService(recording.db)
  await runWithDatabaseTenantContext(scope, async () => {
    await expect(service.transition({ ...scope, id, from: 'neu', to: 'angezeigt' })).rejects.toThrow('B_RESULT_TRANSITION_INVALID')
    await expect(service.transition({ ...scope, id, from: 'angezeigt', to: 'eingeordnet' })).rejects.toThrow('B_RESULT_TRANSITION_INVALID')
  })
  expect(recording.queries).toHaveLength(0)
})

it('denies a different tenant or owner before accessing the database', async () => {
  const recording = createRecordingKysely(() => [])
  const service = new BResultService(recording.db)
  await runWithDatabaseTenantContext(scope, async () => {
    for (const other of [{ ...scope, tenantId: id }, { ...scope, userId: id }]) {
      await expect(service.transition({ ...other, id, from: 'neu', to: 'eingeordnet' })).rejects.toThrow('B_RESULT_OWNER_CONTEXT_REQUIRED')
      await expect(service.recheckBResultStatements(other)).rejects.toThrow('B_RESULT_OWNER_CONTEXT_REQUIRED')
    }
  })
  expect(recording.queries).toHaveLength(0)
})

it('retains the original transition timestamp when retrying an already completed edge', async () => {
  const transitioned_at = new Date('2026-11-11T06:00:00Z')
  const recording = createRecordingKysely(index => index === 0 ? [] : [{ id, state: 'eingeordnet', transitioned_at }])
  const service = new BResultService(recording.db)
  const result = await runWithDatabaseTenantContext(scope, () => service.transition({ ...scope, id, from: 'neu', to: 'eingeordnet' }))
  expect(result).toEqual({ id, state: 'eingeordnet', transitioned_at, changed: false })
  expect(recording.queries).toHaveLength(2)
  expect(recording.queries[0].sql).toContain('result.state=')
  expect(recording.queries[0].parameters).toEqual(expect.arrayContaining([scope.tenantId, scope.userId, id, 'neu', 'eingeordnet']))
  expect(recording.queries[1].sql).not.toContain('UPDATE')
})

it.each([
  { submitted: 'time_critical' as const, urgency: 'normal' as const, notify: 'important' as const, sends: false },
  { submitted: 'normal' as const, urgency: 'time_critical' as const, notify: 'important' as const, sends: true },
  { submitted: 'normal' as const, urgency: 'time_critical' as const, notify: 'never' as const, sends: false },
])('routes stored urgency=$urgency with preference=$notify and invalidates Today once', async ({submitted,urgency,notify,sends}) => {
  const input: BResultInput = { ...scope,sourceRef:`task:${id}`,sourceLabel:'Source task',subjectObjectType:'task',subjectObjectId:id,
    title:'Submitted title',originalSentence:'Submitted sentence',urgency:submitted,needsDecision:false,
    provenance:{actor:'sara_background',requested_by_user_id:scope.userId,session_id:'session',run_id:'run',step_id:'step',wake_id:null} }
  const stored = {title:'Stored title',original_sentence:'TEST: Dringend – ursprünglicher Text.\nÄÖÜ 🔔 Keine Belegmarkierung.',source_ref:input.sourceRef,
    source_label:input.sourceLabel,subject_object_type:'task',subject_object_id:id,urgency,needs_decision:false,
    decision_question:null,options:null,provenance:input.provenance}
  const recording = createRecordingKysely(index => {
    const query = recording.queries[index].sql
    if (query.includes('INSERT INTO public.b_result (')) return [{id,created_at:'2026-11-11T06:00:00Z',state:'neu'}]
    if (query.includes('SELECT title,original_sentence')) return [stored]
    return []
  })
  const service = new BResultService(recording.db)
  const result = await runWithDatabaseTenantContext(scope, () => service.storeAndRoute(input,{href:'/tasks',notify}))
  expect(result).toMatchObject({id,created:true,notification:sends?'confirmed':'not_required'})
  expect(notification.send).toHaveBeenCalledTimes(sends?1:0)
  if (sends) expect(notification.send).toHaveBeenCalledWith(expect.objectContaining({bResultId:id,
    title:stored.title,message:stored.original_sentence,urgency,sourceKey:input.sourceRef}))
  expect(recording.queries.filter(query => query.sql.includes('dirty_version=dirty_version+1'))).toHaveLength(sends?0:1)
})

it.each(['report', 'work_product'] as const)('checks a newly committed %s once across replays', async (kind) => {
  profile.resolve.mockResolvedValue({ profile: { runtime_flags: { b_output_via_c: true } } })
  const producerText = 'TEST report or artifact.\nOriginal text: ÄÖÜ'
  const title = 'TEST artifact title'
  const stored = { id, created_at: '2026-11-11T06:00:00Z', state: 'neu' }
  let inserted = false
  const recording = createRecordingKysely(index => {
    const query = recording.queries[index].sql
    if (query.includes('AS snapshot_matches')) return [{
      session_id: id, thread_id: id, snapshot_matches: true,
      proactive: { schema: 'sara.proactive.run.v1', user_id: scope.userId, source_turn_id: id },
    }]
    if (query.includes('INSERT INTO public.b_result (')) {
      if (inserted) return []
      inserted = true
      return [stored]
    }
    if (query.includes('SELECT result.id,result.created_at,result.state')) return [stored]
    if (query.includes('INSERT INTO public.b_result_statement')) return [{ id }]
    if (query.includes('INSERT INTO public.b_result_subject') || query.includes('INSERT INTO public.audit_activity')) return []
    throw new Error('Unexpected query')
  })
  const service = new BResultService(recording.db)
  const check = vi.spyOn(service, 'checkStoredStatements').mockResolvedValue(undefined)
  const store = () => recording.db.transaction().execute(trx => {
    const transactionService = new BResultService(trx)
    const input = { ...scope, sessionId: id, runId: id, stepId: id, originalSentence: producerText }
    return kind === 'report'
      ? transactionService.storeRunReport({ ...input, turnId: id, threadId: id, messageId: id, sources: [] })
      : transactionService.storeArtifactResult({ ...input, artifactRef: 'art_example', revisionId: id, title, manifest: {} })
  })

  await runWithDatabaseTenantContext(scope, async () => {
    const created = await store()
    expect(created).toEqual({ ...stored, created: true })
    expect(check).not.toHaveBeenCalled()
    await service.checkCreatedResultStatements(scope, created)
    const replay = await store()
    expect(replay).toEqual({ ...stored, created: false })
    await service.checkCreatedResultStatements(scope, replay)
  })

  expect(check).toHaveBeenCalledTimes(1)
  expect(check).toHaveBeenCalledWith(scope, id)
  expect(recording.queries.find(query => query.sql.includes('INSERT INTO public.b_result ('))?.parameters)
    .toContain(producerText)
  const statements = recording.queries.filter(query => query.sql.includes('INSERT INTO public.b_result_statement'))
  expect(statements).toHaveLength(1)
  expect(statements[0].parameters).toContain(kind === 'report' ? producerText : title)
})

it('appends source judgments without changing the producer sentence', async () => {
  const { verifyBResultStatements } = await import('./BResultStatementVerifier')
  const original = 'Die Ausnutzung ist bestätigt.'
  const quote = 'There is a likelihood that attackers are already exploiting the vulnerability.'
  const ref = `task:${id}`
  const recording = createRecordingKysely(index => {
    const query = recording.queries[index].sql
    if (query.includes('SELECT lineage FROM public.b_result')) return [{lineage:{sources:[{entity_id:ref}]}}]
    if (query.includes('WITH requested AS')) return [{ref,text:quote}]
    if (query.includes('SELECT id,original_sentence FROM public.b_result_statement')) return [{id,original_sentence:original}]
    if (query.includes('pg_advisory_xact_lock')) return []
    if (query.includes('INSERT INTO public.b_result_statement_check')) return [{ id }]
    throw new Error('Unexpected query')
  })
  const evaluate = vi.fn().mockImplementation(async (_scope, _state, questions) => 'sentence' in questions
    ? {sentence:{type:'choice',choice:'s1',confidence:1}}
    : {supports:{type:'noul',noul:.9},same_object:{type:'noul',noul:.9},
      certainty:{type:'choice',choice:'likely_or_suspected',confidence:1},claim_certainty:{type:'choice',choice:'confirmed',confidence:1}})
  await runWithDatabaseTenantContext(scope, async () => {
    await verifyBResultStatements(recording.db, {...scope,resultId:id}, {evaluate})
    await verifyBResultStatements(recording.db, {...scope,resultId:id}, {evaluate})
  })
  const writes = recording.queries.filter(query => query.sql.includes('INSERT INTO public.b_result_statement_check'))
  expect(writes).toHaveLength(2)
  expect(writes.every(query => query.parameters.includes('schwaecher_belegt') && query.parameters.includes(quote))).toBe(true)
  expect(recording.queries.some(query => /UPDATE\s+public\.b_result/i.test(query.sql))).toBe(false)
  expect(evaluate.mock.calls[0][1].statement).toBe(original)
})

const statementId = '00000000-0000-4000-8000-000000000003'
const checkSentence = 'The source reports a confirmed issue.'

function arrangeStatementRecheck({ previous, factCheck }: { previous: number; factCheck: boolean }) {
  const statuses = Array<string>(previous).fill('nicht_geprueft')
  const recording = createRecordingKysely(index => {
    const { sql, parameters } = recording.queries[index]
    if (sql.includes('from "user_roles"')) return [{ user_id: scope.userId }]
    if (sql.includes('from "user_settings"')) return [{ value: { fact_check: factCheck, interval_minutes: 15 } }]
    if (sql.includes('AS statement_ids')) {
      expect(sql).toContain("r.producer_kind = 'b' AND r.created_at < now() - interval '5 minutes'")
      expect(sql).toContain("judgment.status = 'nicht_geprueft' AND count(*) OVER () < 3")
      expect(sql).toContain('ORDER BY judgment.checked_at DESC, judgment.id DESC')
      expect(sql).toContain('ORDER BY r.created_at DESC, r.id DESC')
      expect(parameters).toEqual([scope.tenantId, scope.userId])
      const last = statuses.at(-1)
      return !last || (last === 'nicht_geprueft' && statuses.length < 3)
        ? [{ result_id: id, statement_ids: [statementId] }]
        : []
    }
    if (sql.includes('SELECT lineage FROM public.b_result')) return [{ lineage: { sources: [{ entity_id: `task:${id}` }] } }]
    if (sql.includes('WITH requested AS')) return [{ ref: `task:${id}`, text: checkSentence }]
    if (sql.includes('SELECT id,original_sentence FROM public.b_result_statement')) {
      expect(sql).toContain('AND id = ANY(')
      expect(parameters).toEqual([scope.tenantId, scope.userId, id, [statementId]])
      return [{ id: statementId, original_sentence: checkSentence }]
    }
    if (sql.includes('pg_advisory_xact_lock')) return []
    if (sql.includes('INSERT INTO public.b_result_statement_check')) {
      expect(sql).toContain("judgment.status = 'nicht_geprueft' AND count(*) OVER () < 3")
      statuses.push(parameters.includes('belegt') ? 'belegt' : 'nicht_geprueft')
      return [{ id: statementId }]
    }
    if (sql.includes('INSERT INTO public.audit_activity')) return []
    throw new Error('Unexpected query')
  })
  return {
    recheck: () => runWithDatabaseTenantContext(scope, () => new BResultService(recording.db).recheckBResultStatements(scope)),
    statuses,
    queries: recording.queries,
  }
}

async function mockStatementJudge() {
  const { AIModelGateway } = await import('../ai-runtime/gateway/AIModelGateway')
  return vi.spyOn(AIModelGateway.prototype, 'evaluateNativeIntent').mockResolvedValue({
    status: 'completed',
    trace_id: id,
    provider: 'typesafe',
    model: 'test-jev',
    answers: {
      sentence: { type: 'choice', choice: 's1', confidence: 1 },
      supports: { type: 'noul', noul: 0.9 },
      same_object: { type: 'noul', noul: 0.9 },
      certainty: { type: 'choice', choice: 'confirmed', confidence: 1 },
      claim_certainty: { type: 'choice', choice: 'confirmed', confidence: 1 },
    },
  })
}

it.each([
  { previous: 0, factCheck: true, added: 1 },
  { previous: 1, factCheck: true, added: 1 },
  { previous: 3, factCheck: true, added: 0 },
  { previous: 0, factCheck: false, added: 0 },
])('appends $added recheck with $previous earlier judgments and Fact-Check set to $factCheck', async ({ previous, factCheck, added }) => {
  const judge = await mockStatementJudge()
  try {
    const { recheck, statuses, queries } = arrangeStatementRecheck({ previous, factCheck })
    await recheck()
    expect(statuses).toHaveLength(previous + added)
    if (added) expect(statuses.at(-1)).toBe('belegt')
    if (!factCheck) expect(queries.some(query => query.sql.includes('AS statement_ids'))).toBe(false)
    expect(judge).toHaveBeenCalledTimes(added * 2)
    expect(queries.some(query => /UPDATE\s+public\.b_result/i.test(query.sql))).toBe(false)
  } finally {
    judge.mockRestore()
  }
})

it('audits a Jev failure and appends a second judgment on the next wake', async () => {
  const judge = (await mockStatementJudge()).mockRejectedValueOnce(new Error('Jev unavailable'))
  try {
    const { recheck, statuses, queries } = arrangeStatementRecheck({ previous: 0, factCheck: true })
    await recheck()
    expect(statuses).toEqual(['nicht_geprueft'])
    const audits = queries.filter(query => query.sql.includes('INSERT INTO public.audit_activity'))
    expect(audits).toHaveLength(1)
    expect(audits[0].parameters).toContain('b_result.check.failed')
    await recheck()
    expect(statuses).toEqual(['nicht_geprueft', 'belegt'])
  } finally {
    judge.mockRestore()
  }
})
