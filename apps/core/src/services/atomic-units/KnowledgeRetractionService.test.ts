import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ execute: vi.fn(), readContext: vi.fn(), readSubjects: vi.fn(async (): Promise<Map<string, unknown>> => new Map()), conversation: vi.fn(), native: vi.fn(), links: vi.fn() }))

vi.mock('../../connectors/ConnectorSourceAuthorization', () => ({
  connectorContactAiVisibilityPredicate: vi.fn(),
}))
vi.mock('../TenantAccessService', () => ({ TenantAccessService: class {} }))
vi.mock('./AtomicUnitGovernedActionFactory', () => ({
  createAtomicUnitGovernedActionCoordinator: vi.fn(() => ({ execute: state.execute })),
}))
vi.mock('./AtomicUnitProductionRuntime', () => ({ getAtomicUnitProductionRuntime: () => ({ contextRead: { execute: state.readContext, executeExactSubjects: state.readSubjects } }) }))
vi.mock('../chat/ChatPredecider', () => ({ readAuthorizedConversation: state.conversation }))
vi.mock('../../ai-runtime/gateway/AIModelGateway', () => ({ AIModelGateway: class { evaluateNativeIntent = state.native } }))

vi.mock('./ChatNoteCorrectionEvidenceService', () => ({ ChatNoteCorrectionEvidenceService: class { append = state.links } }))

import { KnowledgeRetractionService } from './KnowledgeRetractionService'
import * as atomicUnitReads from '../../db/repositories/atomicUnitReads'
import { createRecordingKysely } from '../../tests/recording-kysely'

describe('KnowledgeRetractionService.correctCurrent', () => {
  beforeEach(() => vi.clearAllMocks())

  it.each([
    { prepared: { expected_revision: 3 }, expectedRevision: 3, expectedHeadVersions: {} },
    { prepared: { expected_head_versions: { ['a'.repeat(64)]: 2 } }, expectedRevision: null,
      expectedHeadVersions: { ['a'.repeat(64)]: 2 } },
  ])('resolves the current governed fence before correcting', async ({
    prepared, expectedRevision, expectedHeadVersions,
  }) => {
    const service = new KnowledgeRetractionService({} as never)
    vi.spyOn(service, 'prepareCorrection').mockResolvedValue(prepared as never)
    const correct = vi.spyOn(service, 'correct').mockResolvedValue({ state: 'completed' } as never)
    const input = { tenantId: '11111111-1111-4111-8111-111111111111',
      userId: '22222222-2222-4222-8222-222222222222',
      unitId: '33333333-3333-4333-8333-333333333333', requestId: 'request',
      correctionText: 'Lea Probst T1024 nutzt jetzt sevDesk.' }

    await expect(service.correctCurrent(input)).resolves.toMatchObject({ state: 'completed' })
    expect(correct).toHaveBeenCalledWith({ ...input, expectedRevision, expectedHeadVersions })
  })

  it('retries a serialization-aborted governed correction with the same request', async () => {
    const failure = Object.assign(new Error('serialization failure'), { code: '40001' })
    state.execute.mockRejectedValueOnce(failure).mockResolvedValue({ state: 'completed' })
    const service = new KnowledgeRetractionService({} as never)
    vi.spyOn(service as never, 'target').mockResolvedValue({
      subject: { object_type: 'contact', object_id: '44444444-4442-4444-8444-444444444444' },
      fence: { labelKey: 'person.style_note', policyRevision: 'policy-1' } })
    const request = { tenantId: '11111111-1111-4111-8111-111111111111',
      userId: '22222222-2222-4222-8222-222222222222',
      unitId: '33333333-3333-4333-8333-333333333333', requestId: 'request',
      expectedHeadVersions: { ['a'.repeat(64)]: 2 },
      correctionText: 'Lea Probst T1024 nutzt jetzt sevDesk.' }
    await expect(service.correct(request)).resolves.toMatchObject({ state: 'completed' })
    expect(state.execute).toHaveBeenCalledTimes(2)
    expect(state.execute.mock.calls[0]?.[0]).toEqual(state.execute.mock.calls[1]?.[0])
  })
})


describe('owned chat-note correctWithEvidence workflow', () => {
  beforeEach(() => vi.clearAllMocks())
  const input = { tenantId: '11111111-1111-4111-8111-111111111111', userId: '22222222-2222-4222-8222-222222222222',
    unitId: '33333333-3333-4333-8333-333333333333', requestId: 'same-correction-request', expectedRevision: 4,
    expectedHeadVersions: {}, correctionText: 'Pipedrive is read-only; SARA is the CRM.',
    evidenceUnitIds: ['44444444-4444-4444-8444-444444444444'] }
  const action = { state: 'completed', operationId: '55555555-5555-4555-8555-555555555555',
    semantic: { status: 'unit_correct', details: { replacementUnitId: '66666666-6666-4666-8666-666666666666' } } }
  function setup() {
    const service = new KnowledgeRetractionService({} as never)
    vi.spyOn(service, 'readReceiptUnits').mockResolvedValue(new Map([[input.evidenceUnitIds[0]!, { activated: true, exposure_state: 'active' }]]) as never)
    const correct = vi.spyOn(service, 'correct').mockResolvedValue(action as never)
    return { service, correct }
  }
  it('uses the existing fenced correct once, then binds evidence to its committed operation', async () => {
    const { service, correct } = setup(); state.links.mockResolvedValue({ status: 'correction_evidence_linked', linkIds: ['edge'] })
    const result = await service.correctWithEvidence(input)
    expect(correct).toHaveBeenCalledWith(input)
    expect(correct).toHaveBeenCalledTimes(1)
    expect(state.links).toHaveBeenCalledWith(expect.objectContaining({ correctionOperationId: action.operationId,
      correctedUnitId: action.semantic.details.replacementUnitId, unitId: input.unitId, evidenceUnitIds: input.evidenceUnitIds }))
    expect(result.governed_action).toBe(action)
  })
  it('does not correct if a nominated evidence fact is not currently admitted', async () => {
    const { service, correct } = setup(); vi.mocked(service.readReceiptUnits).mockResolvedValue(new Map())
    await expect(service.correctWithEvidence(input)).rejects.toMatchObject({ code: 'WIKI_STALE_HEAD' })
    expect(correct).not.toHaveBeenCalled(); expect(state.links).not.toHaveBeenCalled()
  })
  it('reports the committed correction receipt when linking is incomplete; never repeats correction internally', async () => {
    const { service, correct } = setup(); state.links.mockRejectedValue(new Error('evidence revoked'))
    await expect(service.correctWithEvidence(input)).rejects.toMatchObject({ code: 'WIKI_CORRECTION_EVIDENCE_PENDING', governedAction: action })
    expect(correct).toHaveBeenCalledTimes(1); expect(state.links).toHaveBeenCalledTimes(1)
  })
})

describe('chat withdrawal statement binding', () => {
  const input = { tenantId: '11111111-1111-4111-8111-111111111111',
    userId: '22222222-2222-4222-8222-222222222222', unitId: '33333333-3333-4333-8333-333333333333',
    threadId: 'conversation-a', turnId: 'turn', runId: 'run', sessionId: 'session',
    sourceMessageId: 'withdrawal-message', sourceCreatedAt: new Date('2026-10-31T20:00:00Z'),
    request: 'Withdraw that rule.' }
  const context = () => ({ context: { schema: 'sara.atomic-context-result.v2', current: { units: [{
    assertion: { unit_id: input.unitId, unit_type: 'constraint', value: { type: 'string', value: 'Summarize my request first.' },
      lineage: { sources: [{ object_type: 'chat_message', object_id: 'original-message' }], evidence_refs: [] } },
    head: { exposure_state: 'active' } }] }, events: [], coverage: { continuation_available: false } } })
  function service(sourceThread = input.threadId, createdThread?: string, unitId = input.unitId) {
    const query: any = { select: () => query, where: () => query, innerJoin: () => query, orderBy: () => query,
      executeTakeFirst: async () => ({ subject_object_ref_id: 'user-ref', label_key: 'chat.stable_constraint' }),
      execute: async () => [{ id: 'original-message', thread_id: sourceThread }] }
    const creation: any = { select: () => creation, where: () => creation, innerJoin: () => creation,
      executeTakeFirst: async () => createdThread ? { thread_id: createdThread } : undefined }
    const metadata: any = { select: () => metadata, where: () => metadata,
      execute: async () => [{ id: unitId, subject_object_ref_id: 'user-ref', label_key: 'chat.stable_constraint' }] }
    const result = new KnowledgeRetractionService({ selectFrom: (table: string) =>
      table === 'atomic_unit' ? metadata : table === 'atomic_unit_transition as creation' ? creation : query } as never)
    vi.spyOn(result as never, 'target').mockResolvedValue({ subject: {}, fence: {} })
    return result
  }
  beforeEach(() => {
    vi.clearAllMocks()
    state.readContext.mockResolvedValue(context())
    state.conversation.mockResolvedValue({ messages: [{ role: 'user', content: 'Always summarize my request first.' }], ids: ['original-message'] })
    state.native.mockResolvedValue({ status: 'completed', answers: { target: { type: 'choice', choice: 'current_conversation_statement' } } })
  })

  it('denies the independent B rule even if the model wrongly calls it a current-conversation statement', async () => {
    await expect(service('conversation-b').authorizeChatWithdrawal(input)).resolves.toMatchObject({
      status: 'rejected', code: 'KNOWLEDGE_WITHDRAWAL_TARGET_AMBIGUOUS' })
    expect(state.native.mock.calls[0]?.[0].state).toMatchObject({
      proposed_unit_id: input.unitId, source_is_current_conversation: false,
      verified_source_bindings: [{ source_message_id: 'original-message',
        thread_id: 'conversation-b', current_conversation: false }],
    })
    expect(state.execute).not.toHaveBeenCalled()
  })

  it('admits either representation when its exact source belongs to the requested conversation statement', async () => {
    await expect(service().authorizeChatWithdrawal(input)).resolves.toMatchObject({ status: 'resolved', unit_id: input.unitId })
    expect(state.native).toHaveBeenCalledOnce()
    expect(state.execute).not.toHaveBeenCalled()
  })

  it.each([
    {
      marker: 'V21-Q1', unitId: '7fd7098d-c0d9-581b-a47f-2a7b4de90668', color: 'Bernstein',
      reply: 'V21-Q1 → Bernstein als Etikettenfarbe. Eine erfundene Testfirma mit immerhin echtem Farbgeschmack: Bernstein ist ja die Farbe, die entweder nach Premium-Edelharz oder nach Garagengelb kippt, da gibt es wenig dazwischen. Für einen Testfall ist das eine saubere, eindeutige Zuordnung, kein Graubereich.',
    },
    {
      marker: 'V21-Q2', unitId: 'c035b20f-ceed-56a7-a0c9-142996ff8e7d', color: 'Lavendel',
      reply: 'Klar, Testmarker angekommen: V21-Q2 ist eine erfundene Testfirma, ihre Etikettenfarbe ist Lavendel. Ich behandle das als reinen Test-Fakt: keine echte Firma, kein echtes Projekt, und ich leite daraus nichts für echte CRM-Daten ab. Mit dem Marker kannst du weiterprüfen, ob ich ihn später korrekt hervorhole und nicht mit Beispielen wie Nordlicht, Westwind oder Südstern vermische.',
    },
  ])('delivers the verified $marker fact identity through a verbose assistant reply', async fixture => {
    const fact = `Die erfundene Testfirma ${fixture.marker} verwendet ${fixture.color} als Etikettenfarbe.`
    const persisted = context()
    persisted.context.current.units[0]!.assertion.unit_id = fixture.unitId
    persisted.context.current.units[0]!.assertion.unit_type = 'observation'
    persisted.context.current.units[0]!.assertion.value.value = fact
    state.readContext.mockResolvedValue(persisted)
    const messages = [
      { role: 'user', content: `Bitte merk dir diesen TEST-Fakt: ${fact}` },
      { role: 'assistant', content: fixture.reply },
      { role: 'user', content: 'Vergiss das.' },
    ]
    const ids = ['original-message', 'verbose-assistant-message', input.sourceMessageId]
    state.conversation.mockResolvedValue({ messages, ids })
    await expect(service(input.threadId, undefined, fixture.unitId).authorizeChatWithdrawal({ ...input, unitId: fixture.unitId, request: 'Vergiss das.' }))
      .resolves.toMatchObject({ status: 'resolved', unit_id: fixture.unitId,
        source: { source_message_id: 'original-message', thread_id: input.threadId } })
    expect(state.native).toHaveBeenCalledOnce()
    expect(state.native.mock.calls[0]?.[0].state).toEqual({
      current_user_request: 'Vergiss das.', proposed_unit_id: fixture.unitId,
      proposed_statement: { type: 'string', value: fact },
      source_is_current_conversation: true,
      verified_source_bindings: [{ source_message_id: 'original-message',
        thread_id: input.threadId, current_conversation: true }],
      conversation: messages.map((message, index) => ({ ...message, id: ids[index] })),
    })
    expect(state.execute).not.toHaveBeenCalled()
  })

  it('binds a SARA-written tool fact to its verified creation thread without inventing a user quote', async () => {
    const derived = context()
    derived.context.current.units[0]!.assertion.lineage.sources = [{object_type:'chat_run',object_id:'research-run'}]
    state.readContext.mockResolvedValue(derived)
    await expect(service('conversation-b',input.threadId).authorizeChatWithdrawal(input)).resolves.toMatchObject({
      status:'resolved',unit_id:input.unitId,
      source:{source_message_id:null,thread_id:input.threadId,source_quote:null},
    })
    expect(state.native.mock.calls[0]?.[0].state.source_is_current_conversation).toBe(true)
    expect(state.execute).not.toHaveBeenCalled()
  })

  it('does not treat a SARA-written unit from a different thread as this conversation', async () => {
    const derived = context()
    derived.context.current.units[0]!.assertion.lineage.sources = [{object_type:'chat_run',object_id:'research-run'}]
    state.readContext.mockResolvedValue(derived)
    await expect(service('conversation-b','conversation-b').authorizeChatWithdrawal(input)).resolves.toMatchObject({
      status:'rejected',code:'KNOWLEDGE_WITHDRAWAL_TARGET_AMBIGUOUS',
    })
    expect(state.execute).not.toHaveBeenCalled()
  })

  it('permits an explicitly named target from another conversation without changing AU7 authority', async () => {
    state.native.mockResolvedValue({ status: 'completed', answers: { target: { type: 'choice', choice: 'explicitly_named_statement' } } })
    await expect(service('conversation-b').authorizeChatWithdrawal({ ...input,
      request: 'Withdraw the rule to end answers with the marker.' })).resolves.toMatchObject({ status: 'resolved' })
    expect(state.execute).not.toHaveBeenCalled()
  })

  it.each(['ambiguous', 'different_statement', 'not_a_withdrawal'])(
    'does not override native %s with a correct unit ID and current-thread binding', async choice => {
      state.native.mockResolvedValue({ status: 'completed', answers: { target: { type: 'choice', choice } } })
      await expect(service().authorizeChatWithdrawal(input)).resolves.toMatchObject({
        status: 'rejected', code: 'KNOWLEDGE_WITHDRAWAL_TARGET_AMBIGUOUS' })
      expect(state.native.mock.calls[0]?.[0].state).toMatchObject({
        proposed_unit_id: input.unitId, source_is_current_conversation: true,
        verified_source_bindings: [{ source_message_id: 'original-message',
          thread_id: input.threadId, current_conversation: true }],
      })
      expect(state.execute).not.toHaveBeenCalled()
    })

  it('keeps native failure explicit and retryable', async () => {
    state.native.mockRejectedValue(new Error('provider unavailable'))
    await expect(service().authorizeChatWithdrawal(input)).resolves.toMatchObject({ status: 'rejected',
      code: 'KNOWLEDGE_WITHDRAWAL_TARGET_CHECK_UNAVAILABLE_RETRYABLE' })
    expect(state.execute).not.toHaveBeenCalled()
  })

  it('denies changed source content after the decision', async () => {
    state.conversation.mockResolvedValueOnce({ messages: [], ids: [] })
      .mockResolvedValueOnce({ messages: [], ids: [] })
      .mockResolvedValueOnce({ messages: [{ role: 'user', content: 'Changed source.' }], ids: ['changed'] })
    await expect(service().authorizeChatWithdrawal(input)).resolves.toMatchObject({ status: 'rejected',
      code: 'KNOWLEDGE_WITHDRAWAL_SOURCE_CHANGED' })
    expect(state.execute).not.toHaveBeenCalled()
  })

  it('cannot send denied canonical source data to the classifier', async () => {
    state.readContext.mockRejectedValue(Object.assign(new Error('source denied'), { statusCode: 403 }))
    await expect(service().authorizeChatWithdrawal(input)).rejects.toMatchObject({ statusCode: 403 })
    expect(state.native).not.toHaveBeenCalled()
    expect(state.execute).not.toHaveBeenCalled()
  })
})


describe('KnowledgeRetractionService authoritative receipt activation', () => {
  const target = { tenantId: '11111111-1111-4111-8111-111111111111',
    userId: '22222222-2222-4222-8222-222222222222', unitId: '33333333-3333-4333-8333-333333333333' }
  const assertion = { unit_id: target.unitId, label_key: 'chat.source_fact', label_schema_version: 3,
    unit_type: 'observation', value: { type: 'string', value: 'The persisted statement.' } }
  const context = (units: unknown[], events: unknown[], more = false) => ({ context: {
    schema: 'sara.atomic-context-result.v2', current: { units }, events,
    coverage: { continuation_available: more }, continuation_ref: more ? 'a'.repeat(64) : null,
    events_continuation_ref: null,
  } })
  it('excludes canonical trash in the exact scoped metadata query before reading a timeline', async () => {
    state.readContext.mockClear()
    const { db, queries } = createRecordingKysely(() => [])
    await expect(new KnowledgeRetractionService(db).readReceiptUnit(target)).resolves.toBeNull()
    expect(state.readContext).not.toHaveBeenCalled()
    expect(queries).toHaveLength(1)
    expect(queries[0]!.parameters).toEqual([target.tenantId, '00000000-0000-0000-0000-000000000000', [target.unitId]])
    expect(queries[0]!.sql).toContain('trash.tenant_id=atomic_unit.tenant_id')
    expect(queries[0]!.sql).toContain('trash.workspace_key=atomic_unit.workspace_key')
    expect(queries[0]!.sql).toContain('trash.unit_id=atomic_unit.id AND trash.deleted_at IS NOT NULL')
  })

  function service(labelKey = 'chat.source_fact') {
    const query: any = { select: () => query, where: () => query,
      execute: async () => [{ id: target.unitId, subject_object_ref_id: 'subject', label_key: labelKey }] }
    return new KnowledgeRetractionService({ selectFrom: () => query } as never)
  }
  beforeEach(() => vi.clearAllMocks())

  it('does not treat a historical event as proof of an active head', async () => {
    state.readContext.mockResolvedValue(context([], [{ assertion }]))
    await expect(service().readReceiptUnit(target)).resolves.toMatchObject({
      ...assertion, activated: false, exposure_state: null,
    })
  })
  it('finds an active head on a later current page even when the event was already found', async () => {
    state.readContext.mockResolvedValueOnce(context([], [{ assertion }], true))
      .mockResolvedValueOnce(context([{ assertion, head: { exposure_state: 'active' } }], []))
    await expect(service().readReceiptUnit(target)).resolves.toMatchObject({
      ...assertion, activated: true, exposure_state: 'active',
    })
    expect(state.readContext).toHaveBeenCalledTimes(2)
    expect(state.readContext.mock.calls[1]?.[0]).toHaveProperty('after', 'a'.repeat(64))
  })
  it('does not infer inactivity from an incomplete current-head page with no continuation cursor', async () => {
    const incomplete = context([], [{ assertion }], true)
    incomplete.context.continuation_ref = null
    state.readContext.mockResolvedValue(incomplete)
    await expect(service().readReceiptUnit(target)).resolves.toBeNull()
  })
  it('reads a working method through the current profile instead of the event-only timeline', async () => {
    state.readContext.mockResolvedValue(context([{ assertion: { ...assertion, label_key: 'sara.working_note' },
      head: { exposure_state: 'active' } }], []))
    await expect(service('sara.working_note').readReceiptUnit(target)).resolves.toMatchObject({ activated: true })
    expect(state.readContext).toHaveBeenCalledWith(expect.objectContaining({
      profile: 'current', label_keys: ['sara.working_note'],
    }), { coverageScope: { tenantId: target.tenantId, userId: target.userId, exactUnitIds: [target.unitId] } })
  })
  it('reads a shared subject/label batch once and keeps active and historical activation separate', async () => {
    const historicalId = '44444444-4444-4444-8444-444444444444'
    const historical = { ...assertion, unit_id: historicalId }
    const { db, queries } = createRecordingKysely(() => [target.unitId, historicalId].map(id => ({
      id, subject_object_ref_id: 'subject', label_key: 'chat.source_fact',
    })))
    state.readContext.mockResolvedValue(context([{ assertion, head: { exposure_state: 'active' } }], [{ assertion: historical }]))
    const result = await new KnowledgeRetractionService(db).readReceiptUnits(target, [target.unitId, historicalId, target.unitId])
    expect(result.get(target.unitId)).toMatchObject({ ...assertion, activated: true, exposure_state: 'active' })
    expect(result.get(historicalId)).toMatchObject({ ...historical, activated: false, exposure_state: null })
    expect(queries).toHaveLength(1)
    expect(state.readContext).toHaveBeenCalledOnce()
    expect(state.readContext).toHaveBeenCalledWith(expect.objectContaining({ profile: 'timeline', label_keys: ['chat.source_fact'] }), {
      coverageScope: { tenantId: target.tenantId, userId: target.userId, exactUnitIds: [target.unitId, historicalId] },
    })
  })

  it('batches labels only within the same subject and profile and binds each exact unit set', async () => {
    const secondId = '44444444-4444-4444-8444-444444444444'
    const thirdId = '55555555-5555-4555-8555-555555555555'
    const otherSubjectId = '66666666-6666-4666-8666-666666666666'
    const rows = [
      { id: target.unitId, subject_object_ref_id: 'subject-a', label_key: 'sara.working_note' },
      { id: secondId, subject_object_ref_id: 'subject-a', label_key: 'sara.chat_note' },
      { id: thirdId, subject_object_ref_id: 'subject-b', label_key: 'sara.working_note' },
    ]
    const metadataRead = vi.spyOn(atomicUnitReads, 'readReceiptMetadataPage').mockResolvedValue({ rows, next: null } as never)
    state.readContext.mockResolvedValue(context([
      { assertion, head: { exposure_state: 'active' } },
      { assertion: { ...assertion, unit_id: secondId, label_key: 'sara.chat_note' }, head: { exposure_state: 'active' } },
      { assertion: { ...assertion, unit_id: thirdId }, head: { exposure_state: 'active' } },
    ], []))
    const result = await new KnowledgeRetractionService({} as never).readReceiptUnits(target,
      [target.unitId, secondId, thirdId, otherSubjectId])
    expect(result.get(target.unitId)?.activated).toBe(true)
    expect(result.get(secondId)?.activated).toBe(true)
    expect(result.get(thirdId)?.activated).toBe(true)
    expect(state.readContext).toHaveBeenCalledTimes(2)
    expect(state.readContext).toHaveBeenCalledWith(expect.objectContaining({ object_ref_id: 'subject-a',
      profile: 'current', label_keys: ['sara.working_note', 'sara.chat_note'] }),
    { coverageScope: { tenantId: target.tenantId, userId: target.userId, exactUnitIds: [target.unitId, secondId] } })
    expect(state.readContext).toHaveBeenCalledWith(expect.objectContaining({ object_ref_id: 'subject-b',
      profile: 'current', label_keys: ['sara.working_note'] }),
    { coverageScope: { tenantId: target.tenantId, userId: target.userId, exactUnitIds: [thirdId] } })
    metadataRead.mockRestore()
  })

  it('opens what holds now for many subjects in one read, and only the rest one subject at a time', async () => {
    const secondId = '44444444-4444-4444-8444-444444444444', withdrawn = '55555555-5555-4555-8555-555555555555'
    const metadataRead = vi.spyOn(atomicUnitReads, 'readReceiptMetadataPage').mockResolvedValue({ rows: [
      { id: target.unitId, subject_object_ref_id: 'subject-a', label_key: 'sara.working_note' },
      { id: secondId, subject_object_ref_id: 'subject-b', label_key: 'sara.working_note' },
      { id: withdrawn, subject_object_ref_id: 'subject-c', label_key: 'sara.working_note' },
    ], next: null } as never)
    const active = (unit_id: string) => context([{ assertion: { ...assertion, unit_id }, head: { exposure_state: 'active' } }], []).context
    const grouped = () => new Map<string, unknown>([['subject-a', active(target.unitId)], ['subject-b', active(secondId)], ['subject-c', undefined]])
    const ids = [target.unitId, secondId, withdrawn]
    state.readSubjects.mockResolvedValue(grouped())
    state.readContext.mockResolvedValue(context([], [{ assertion: { ...assertion, unit_id: withdrawn } }]))
    const all = await new KnowledgeRetractionService({} as never).readReceiptUnits(target, ids)
    expect(ids.map(id => all.get(id)?.activated)).toEqual([true, true, false])
    expect(state.readSubjects).toHaveBeenCalledTimes(1)
    expect(state.readContext).toHaveBeenCalledTimes(1)
    const current = await new KnowledgeRetractionService({} as never).readReceiptUnits(target, ids, undefined, true)
    expect([...current.keys()]).toEqual([target.unitId, secondId])
    expect(state.readContext).toHaveBeenCalledTimes(1)
    metadataRead.mockRestore()
  })

  it('keeps a contested head unactivated', async () => {
    state.readContext.mockResolvedValue(context([{ assertion, head: { exposure_state: 'contested' } }], []))
    await expect(service().readReceiptUnit(target)).resolves.toMatchObject({ activated: false, exposure_state: 'contested' })
  })
})
