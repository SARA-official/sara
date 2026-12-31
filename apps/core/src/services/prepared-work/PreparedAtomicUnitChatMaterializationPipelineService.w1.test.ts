import { beforeEach, describe, expect, it, vi } from 'vitest'
const { createCompletion } = vi.hoisted(() => ({ createCompletion: vi.fn() }))
vi.mock('openai', () => ({ default: class { readonly chat = { completions: { create: createCompletion } } } }))
vi.mock('../TenantProviderTransport', () => ({ createProtectedProviderFetch: () => vi.fn() }))
import { OpenAIChatAtomicUnitSemanticExtractor, buildExtractorInput, CHAT_ATOMIC_UNIT_EXTRACTION_SYSTEM_PROMPT,
  preparedAtomicUnitChatMaterializationInternals as internals } from './PreparedAtomicUnitChatMaterializationPipelineService'
const input = { tenantId: '10000000-0000-4000-8000-000000000001', requestedByUserId: '20000000-0000-4000-8000-000000000001',
  threadId: '30000000-0000-4000-8000-000000000001', turnId: '40000000-0000-4000-8000-000000000001',
  runId: '50000000-0000-4000-8000-000000000001', userMessageId: '60000000-0000-4000-8000-000000000001',
  userMessage: 'Clara writes her invoices with Lexoffice.', userMessageStatedAt: '2026-11-02T12:00:00.000Z', userDisplayName: 'Eva', context: [] }
const proposal = { assertion_id: 'a1', source_act: 'assertion', label_key: 'chat.source_fact',
  statement: 'Clara writes her invoices with Lexoffice.', source_quote: input.userMessage,
  provenance: { speaker: 'owner', form: 'summarized' }, concept: 'Invoice software' }
function response(proposals: unknown[], extra = {}) { return { choices: [{ finish_reason: 'stop', message: { content:
  JSON.stringify({ source_message_id: input.userMessageId, abstain: false, proposals, unsupported_statements: [], ...extra }) } }] } }
function extractor() { return new OpenAIChatAtomicUnitSemanticExtractor({} as never, { resolve: async () => ({ execution: {
  provider_name: 'qwen', model: 'qwen3.8-flash', apiKey: 'test', credentialId: 'test' } }) } as never) }
beforeEach(() => createCompletion.mockReset())
describe('W1 extractor v10', () => {
  it('uses the specified stable prompt and fixed JSON data layout without old saved-line instructions', () => {
    expect(CHAT_ATOMIC_UNIT_EXTRACTION_SYSTEM_PROMPT).toHaveLength(9767)
    expect(CHAT_ATOMIC_UNIT_EXTRACTION_SYSTEM_PROMPT).toContain("You are SARA's knowledge extractor.")
    expect(CHAT_ATOMIC_UNIT_EXTRACTION_SYSTEM_PROMPT).toContain('foreign_content_only')
    expect(Object.keys(JSON.parse(buildExtractorInput(input)))).toEqual(['source_message_id','current_user_message',
      'current_user_message_stated_at','user_display_name','context_coverage','bounded_context','known_memory','known_concepts'])
    expect(buildExtractorInput(input)).not.toContain('already saved:')
  })
  it('compiles statement as value, preserves exact quote and server-derived label category', async () => {
    createCompletion.mockResolvedValue(response([proposal]))
    const result = await extractor().extract(input)
    expect(result?.proposals[0]).toMatchObject({ category: 'source_fact', source_quote: input.userMessage,
      source_act: 'assertion', meaning: { value: { type: 'string', value: proposal.statement },
        qualifiers: { schema_id: 'statement.v1', fields: { concept: 'Invoice software' } } } })
    const request = createCompletion.mock.calls[0][0]
    expect(request).toMatchObject({ temperature: 0, max_tokens: 7500, response_format: { type: 'json_object' }, enable_thinking: false })
  })
  it.each([undefined, { kind: 'contact', name: 'Eva' }])('keeps self-descriptions on Du even if person label was proposed (%j)', async about => {
    createCompletion.mockResolvedValue(response([{ ...proposal, label_key: 'person.attribute', about }]))
    expect((await extractor().extract(input))?.proposals[0]).toMatchObject({ category: 'source_fact', meaning: { label: { key: 'chat.source_fact', version: 3 } } })
  })
  it('checks same_as against only the delivered known memory ids', async () => {
    createCompletion.mockResolvedValue(response([{ ...proposal, same_as: 'm99' }]))
    await expect(extractor().extract({ ...input, alreadySavedAssertions: [{ id: 'm1', unitId: input.runId, renderedSentence: input.userMessage }] }))
      .rejects.toThrow('CHAT_ATOMIC_UNIT_ALREADY_SAVED_MATCH_INVALID')
  })
  it('repairs a source/statement language mismatch once', async () => {
    createCompletion.mockResolvedValueOnce(response([{ ...proposal, statement: 'Clara schreibt ihre Rechnungen mit Lexoffice.' }]))
      .mockResolvedValueOnce(response([proposal]))
    expect((await extractor().extract(input))?.proposals).toHaveLength(1)
    expect(createCompletion).toHaveBeenCalledTimes(2)
    expect(JSON.parse(createCompletion.mock.calls[1][0].messages[1].content).repair.reason).toContain('LANGUAGE_MISMATCH')
  })
  it('keeps valid siblings when repairing only the statement in the wrong language', async () => {
    const message = input.userMessage + ' Our office moves to Linz in March 2027.'
    const bad = { ...proposal, assertion_id: 'a2', source_quote: 'Our office moves to Linz in March 2027.',
      statement: 'Unser Büro zieht im März 2027 nach Linz.' }
    createCompletion.mockResolvedValueOnce(response([proposal, bad])).mockResolvedValueOnce(response([
      { ...bad, statement: 'Our office moves to Linz in March 2027.' }]))
    const result = await extractor().extract({ ...input, userMessage: message })
    expect(result?.proposals.map(p => p.meaning.value)).toEqual([
      { type: 'string', value: proposal.statement }, { type: 'string', value: 'Our office moves to Linz in March 2027.' }])
    expect(createCompletion).toHaveBeenCalledTimes(2)
    expect(JSON.parse(createCompletion.mock.calls[1][0].messages[1].content).repair.sourceQuotes).toEqual([bad.source_quote])
  })
  it('keeps valid siblings and exposes the failed statement after one unsuccessful language repair', async () => {
    const message = input.userMessage + ' Our office moves to Linz in March 2027.'
    const bad = { ...proposal, assertion_id: 'a2', source_quote: 'Our office moves to Linz in March 2027.',
      statement: 'Unser Büro zieht im März 2027 nach Linz.' }
    createCompletion.mockResolvedValueOnce(response([proposal, bad])).mockResolvedValueOnce(response([bad]))
    const result = await extractor().extract({ ...input, userMessage: message })
    expect(result?.proposals).toHaveLength(1)
    expect(result?.unstoredStatements).toContainEqual({ source_quote: bad.source_quote, reason: 'CHAT_STATEMENT_LANGUAGE_MISMATCH' })
    expect(createCompletion).toHaveBeenCalledTimes(2)
  })
  it.each(['chat.source_fact', 'chat.open_question', 'chat.pending_action'])('rejects an assistant-directed act for %s', label_key => {
    const source = { ...input, userMessageStatedAt: new Date(input.userMessageStatedAt) }
    const compiled = internals.compileModelProposals([{ category: label_key === 'chat.source_fact' ? 'source_fact' : label_key.slice(5),
      label_key, summary: input.userMessage, assertion_id: 'a1', source_act: 'request_to_assistant', source_quote: input.userMessage,
      source_start: 0, source_end: input.userMessage.length }], { sourceMessageId: input.userMessageId, provider: 'test', model: 'test' })[0]!
    expect(internals.validateProductionProposal(compiled, { sourceAttribution: 'user_explicit', sourceQuote: input.userMessage } as never,
      source as never)).toBe('CHAT_SPEECH_ACT_NOT_KNOWLEDGE')
  })
  it('matches normalized statements deterministically before calling the semantic model', async () => {
    const saved = { unitId: input.runId, renderedSentence: 'Clara writes her invoices with Lexoffice.' }
    const extract = vi.fn()
    const matched = await internals.findSemanticallySavedAssertion({ extract },
      { ...input, userMessageStatedAt: new Date(input.userMessageStatedAt) } as never,
      input.userMessage, [saved] as never, 'Clara  writes her invoices with Lexoffice.')
    expect(matched).toBe(saved)
    expect(extract).not.toHaveBeenCalled()
  })
  it('uses the existing semantic model judgement for a paraphrase with one supplied target', async () => {
    const saved = { unitId: input.runId, renderedSentence: 'Clara creates invoices in Lexoffice.',
      unitType: 'observation', labelKey: 'chat.source_fact', labelSchemaVersion: 3,
      value: { type: 'string', value: 'Clara creates invoices in Lexoffice.' },
      qualifiers: { schema_id: 'statement.v1', schema_version: 1, fields: {} }, observedAt: input.userMessageStatedAt }
    const extract = vi.fn(async (_request: unknown) => ({ sourceAttribution: 'user_explicit', proposals: [{ same_as: input.runId,
      source_act: 'assertion', provenance: { speaker: 'owner' } }] }))
    const matched = await internals.findSemanticallySavedAssertion({ extract } as never,
      { ...input, userMessageStatedAt: new Date(input.userMessageStatedAt) } as never,
      input.userMessage, [saved] as never)
    expect(matched).toBe(saved)
    expect(extract.mock.calls[0]![0]).toMatchObject({ alreadySavedAssertions: [{ id: 'm1', unitId: input.runId,
      renderedSentence: saved.renderedSentence }] })
  })
  it('reads only active heads for v3 duplicate selection, never retired timeline facts', async () => {
    const assertion = { unit_id: input.runId, unit_type: 'observation', label_key: 'chat.source_fact', label_schema_version: 3,
      value: { type: 'string', value: input.userMessage }, qualifiers: { schema_id: 'statement.v1', schema_version: 1, fields: {} },
      observed_at: input.userMessageStatedAt, lineage: { semantic_fingerprint: 'a'.repeat(64), sources: [], evidence_refs: [] } }
    const execute = vi.fn(async (_request: unknown) => ({ context: { schema: 'sara.atomic-context-result.v2',
      current: { units: [{ head: { exposure_state: 'active' }, assertion }] },
      events: [{ assertion: { ...assertion, unit_id: input.threadId } }], coverage: { continuation_available: false } } }))
    const result = await internals.readAlreadySavedSubjectAssertions({ execute } as never,
      { ...input, userMessageStatedAt: new Date(input.userMessageStatedAt) } as never,
      { subjectRefId: input.turnId, labels: ['chat.source_fact'], activeOnly: true })
    expect(result.map(item => item.unitId)).toEqual([input.runId])
    expect(execute.mock.calls[0]![0]).toMatchObject({ profile: 'current' })
  })
  it('reports duplicate facts as confirmed while preserving preference duplicate behavior', () => {
    expect(internals.materializationOutcome({ outcome: 'duplicate_merged', unitId: input.runId },
      'CHAT_EXPLICIT_STATEMENT_RECONCILIATION')).toMatchObject({ status: 'confirmed', unitId: input.runId })
    expect(internals.materializationOutcome({ outcome: 'duplicate_merged', unitId: input.runId })).toMatchObject({ status: 'activated' })
  })
  it.each([
    ['contained', {}, { start: 10, end: 22 }, true],
    ['whole span', {}, { start: 5, end: 40 }, true],
    ['independent clause', {}, { start: 41, end: 48 }, false],
    ['partially overlapping new content', {}, { start: 30, end: 48 }, false],
    ['uncommitted/non-explicit origin', { producer_key: 'chat-extraction' }, { start: 10, end: 22 }, false],
    ['foreign actor', { source_actor_user_id: input.threadId }, { start: 10, end: 22 }, false],
    ['changed source', { source_hash: 'b'.repeat(64) }, { start: 10, end: 22 }, false],
    ['changed source version', { source_version: '8' }, { start: 10, end: 22 }, false],
    ['missing span', { source_span: null }, { start: 10, end: 22 }, false],
    ['invalid span', { source_span: { start: 40, end: 5 } }, { start: 10, end: 22 }, false],
  ] as const)('dedupes only explicit same-turn covered content: %s', async (_name, overrides, span, expected) => {
    const policy = { producer_key: 'chat-explicit-remember-v1', source_actor_user_id: input.requestedByUserId,
      source_hash: 'a'.repeat(64), source_version: '7', source_span: { start: 5, end: 40 }, ...overrides }
    const query: Record<string, unknown> = {}
    for (const method of ['selectFrom', 'innerJoin', 'select', 'where']) query[method] = vi.fn(() => query)
    query.execute = vi.fn(async () => [{ unit_id: input.runId, inherited_policy_json: policy }])
    const qualifiers = { schema_id: 'statement.v1', schema_version: 1, fields: {} }
    const saved = { unitId: input.runId, qualifiers }
    const source = { ...input, userMessage: 'x'.repeat(50) }
    const candidate = { meaning: { qualifiers }, evidence_refs: [{ locator: { type: 'text_span',
      start_offset: span.start, end_offset: span.end } }] }
    const result = await internals.readExplicitTurnSpanCoverage(query as never, source as never,
      { sourceHash: 'a'.repeat(64), sourceVersion: '7' } as never,
      input.turnId, candidate as never, [saved] as never)
    expect(result).toBe(expected ? saved : null)
    expect(query.where).toHaveBeenCalledWith('explicit.tenant_id', '=', input.tenantId)
    expect(query.where).toHaveBeenCalledWith('explicit.subject_object_ref_id', '=', input.turnId)
    expect(query.where).toHaveBeenCalledWith('explicit.origin_turn_id', '=', input.turnId)
    expect(query.where).toHaveBeenCalledWith('explicit.origin_run_id', '=', input.runId)
    expect(query.where).toHaveBeenCalledWith('operation.outcome', 'in', ['activated', 'duplicate_merged'])
    // An unexposed/inactive result and a different unresolved named subject cannot suppress extraction.
    expect(await internals.readExplicitTurnSpanCoverage(query as never, source as never,
      { sourceHash: 'a'.repeat(64), sourceVersion: '7' } as never,
      input.turnId, candidate as never, [] as never)).toBeNull()
    expect(await internals.readExplicitTurnSpanCoverage(query as never, source as never,
      { sourceHash: 'a'.repeat(64), sourceVersion: '7' } as never, input.turnId,
      { ...candidate, meaning: { qualifiers: { ...qualifiers, fields: {
        subject_unresolved: { kind: 'company', name: 'Other company', candidate_count: 0 } } } } } as never,
      [saved] as never)).toBeNull()
  })
  it('bounds known memory and concepts explicitly without adding tool parameters', () => {
    const memory = Array.from({ length: 25 }, (_, i) => ({ unitId: `${i}`, renderedSentence: `Known ${i}` }))
    const payload = JSON.parse(buildExtractorInput({ ...input, alreadySavedAssertions: memory,
      knownConcepts: Array.from({ length: 40 }, (_, i) => `Concept ${i}`),
      knownMemoryCoverage: { supplied: 20, available: 25, complete: false } }))
    expect(payload.known_memory).toHaveLength(20)
    expect(payload.known_concepts).toHaveLength(30)
    expect(payload.context_coverage.known_memory).toEqual({ supplied: 20, available: 25, complete: false })
  })
  it('reports an unavailable known-memory read instead of calling that sample complete', async () => {
    const limitations: string[] = []
    const values = await internals.readAlreadySavedSubjectAssertions({ execute: async () => ({ context: null }) } as never,
      { ...input, userMessageStatedAt: new Date(input.userMessageStatedAt) } as never,
      { subjectRefId: input.turnId, labels: ['chat.source_fact'], activeOnly: true,
        onLimitation: reason => limitations.push(reason) })
    expect(values).toEqual([])
    expect(limitations).toEqual(['KNOWN_MEMORY_CONTEXT_UNAVAILABLE'])
  })
  it('keeps model inference distinct and rejects it without an explained inference-admission class', async () => {
    createCompletion.mockResolvedValue(response([{ ...proposal, provenance: { speaker: 'owner', form: 'inferred' } }]))
    const result = await extractor().extract(input)
    expect(result?.proposals[0]?.provenance?.form).toBe('inferred')
    expect(internals.validateProductionProposal(result!.proposals[0]!, result!, { ...input,
      userMessageStatedAt: new Date(input.userMessageStatedAt) } as never)).toBe('CHAT_INFERENCE_NOT_ADMITTED')
  })
  it('rejects foreign speakers independently of label', async () => {
    createCompletion.mockResolvedValue(response([{ ...proposal, provenance: { speaker: 'sara', form: 'summarized' } }]))
    const result = await extractor().extract(input)
    expect(internals.validateProductionProposal(result!.proposals[0]!, result!, { ...input, userMessageStatedAt: new Date(input.userMessageStatedAt) } as never)).toBe('CHAT_FOREIGN_SPEAKER')
  })
})
