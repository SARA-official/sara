import { describe, expect, it, vi } from 'vitest'
const { materializeChatNote } = vi.hoisted(() => ({ materializeChatNote: vi.fn() }))
vi.mock('../prepared-work/PreparedAtomicUnitChatMaterializationPipelineService', () => ({
  GovernedChatAtomicUnitMaterializer: class { materializeChatNote = materializeChatNote },
}))
vi.mock('./KnowledgeRetractionService', () => ({ KnowledgeRetractionService: class {} }))
vi.mock('./KnowledgeWorkingNoteService', () => ({ KnowledgeWorkingNoteService: class {} }))
vi.mock('../../settings/semantic-memory/SemanticMemoryLearningPolicy', () => ({ semanticMemoryLearningAllowed: vi.fn() }))
vi.mock('./KnowledgePreferenceService', () => ({ KnowledgePreferenceService: class {} }))
vi.mock('../chat/memory-pass/ChatMemoryPassAuthority', () => ({ readMemoryPassOwnerSource: vi.fn(), requireChatMemoryPassAuthority: vi.fn() }))
import { externalPassCommitRequestSchema } from '../chat/memoryContracts'
import { chatResultNoteId, MemoryCommitService, memoryCommitLabel, resolveAssistantMemoryQuote, subtractMemoryInstruction, type MemoryCommitArguments, type MemoryCommitEntryResult, type MemoryCommitProposal, type MemoryCommitSource, type MemoryCommitWorkingNote } from './MemoryCommitService'
const entry = (data: Partial<MemoryCommitProposal>) => ({ kind: 'fact', subject: { type: 'user_profile' }, ...data }) as MemoryCommitProposal

describe('memory commit server translation', () => {
  it('restores only balanced assistant bold markup to an original contiguous evidence span',()=>{
    const content='📄 Wörtlich: „Testfirma R24B0712-3 wurde **2019** gegründet.“'
    expect(resolveAssistantMemoryQuote(content,'Testfirma R24B0712-3 wurde 2019 gegründet.'))
      .toBe('Testfirma R24B0712-3 wurde **2019** gegründet.')
    expect(resolveAssistantMemoryQuote(content,'Testfirma R24B0712-3 wurde 2021 gegründet.'))
      .toBe('Testfirma R24B0712-3 wurde 2021 gegründet.') // Still unavailable to the authoritative source reader.
    expect(resolveAssistantMemoryQuote('A. **Nicht** B.','A. B.')).toBe('A. B.')
  })
  it('maps personal taste to the existing active v3 fact label and model-independent rule/preference labels', () => {
    expect(memoryCommitLabel(entry({ value: 'Ich trinke gern Verbenentee.' }))).toBe('chat.source_fact')
    expect(memoryCommitLabel(entry({ kind: 'rule', scope: 'thread' }))).toBe('chat.stable_constraint')
    expect(memoryCommitLabel(entry({ kind: 'rule', scope: 'user' }))).toBe('chat.stable_constraint')
    expect(memoryCommitLabel(entry({ kind: 'agreement' }))).toBe('chat.confirmed_decision')
    expect(memoryCommitLabel(entry({ kind: 'preference', dimension: 'communication', scope: 'user' }))).toBe('user.communication_preference')
  })
  it('subtracts the exact instruction span and preserves original offsets and wording', () => {
    const text = 'Bitte merk dir für später: Ich trinke gern Verbenentee.'
    const span = subtractMemoryInstruction(text, text, 'Bitte merk dir für später:')!
    expect(span.quote).toBe('Ich trinke gern Verbenentee.')
    expect(text.slice(span.start, span.end)).toBe(span.quote)
    expect(subtractMemoryInstruction('merk dir das', 'merk dir das', 'merk dir das')).toBeNull()
  })
  it('does not join non-contiguous text or invent a source', () => {
    expect(subtractMemoryInstruction('A merk dir B', 'A merk dir B', 'merk dir')).toBeNull()
    expect(subtractMemoryInstruction('A', 'B')).toBeNull()
    expect(subtractMemoryInstruction('Wie heißt Leas Hund? Ich glaube Bello.', 'Ich glaube Bello.')).toEqual({ quote: 'Ich glaube Bello.', start: 21, end: 38 })
  })
  it.each([
    ['Nein, 2021, merk dir das.', 'merk dir das', 'Nein, 2021'],
    ['Nein, 2021, merk dir das!  ', 'merk dir das. ', 'Nein, 2021'],
    ['No, 2021; remember that.', 'remember that', 'No, 2021'],
    ['No, 2021; remember that!\u00a0', 'remember that…', 'No, 2021'],
    ['Remember this. The year is 2021.', 'Remember this!', 'The year is 2021.'],
    ['Merk dir das: Das Jahr ist 2021.', 'Merk dir das.', 'Das Jahr ist 2021.'],
  ])('subtracts a DE/EN instruction with trailing punctuation without losing provenance: %s', (text,instruction,quote) => {
    const span=subtractMemoryInstruction(text,text,instruction)!
    expect(span.quote).toBe(quote)
    expect(text.slice(span.start,span.end)).toBe(quote)
  })
  it('does not turn punctuation or an interior command into a statement', () => {
    expect(subtractMemoryInstruction('merk dir das. ', 'merk dir das. ', 'merk dir das')).toBeNull()
    expect(subtractMemoryInstruction('remember that!', 'remember that!', 'remember that.')).toBeNull()
    expect(subtractMemoryInstruction('A. Remember that. B.', 'A. Remember that. B.', 'Remember that.')).toBeNull()
  })
})


it('1.65 commit still rejects presentation fields at the business boundary', async () => {
  const service = new MemoryCommitService({} as never)
  await expect(service.commit({ authority: {} as never, arguments: { entries: [], status_message: 'TEST' },
    sources: [], model: 'test', provider: 'test' })).rejects.toMatchObject({ issues: [
      expect.objectContaining({ code: 'unrecognized_keys', keys: ['status_message'] }),
    ] })
})

it('background checkpoint refuses scratchpad and foreign claims before any materializer or write transaction',async()=>{
  const db={transaction:vi.fn(()=>{throw Error('Unexpected write')})}
  const service=new MemoryCommitService(db as never)
  const checkpointId='11111111-1111-4111-8111-111111111111'
  const result=await service.commit({authority:{source:{backgroundCheckpointId:checkpointId} as any,preparedJobId:'job',workerId:'worker',leaseGeneration:1},
    model:'fixture',provider:'fixture',sources:[{ref:'a0',id:'assistant',type:'chat_message',role:'assistant',text:'A research claim.'}],arguments:{entries:[
      {ref:'n1',kind:'chat_note',value:'Unfinished work.',subject:{type:'chat_thread'},scope:'thread',language:'en',derivation:'sara_note',wording:'inferred',relation:'new',sources:[{ref:'a0',quote:'A research claim.',role:'context'}]},
      {ref:'f1',kind:'fact',value:'A research claim.',subject:{type:'chat_thread'},language:'en',derivation:'sara_research',wording:'literal',relation:'new',sources:[{ref:'a0',quote:'A research claim.',role:'statement'}]},
    ]}})
  expect(result.entries.map(entry=>entry.error_code)).toEqual(['BACKGROUND_CHECKPOINT_OWNER_STATEMENTS_ONLY','BACKGROUND_CHECKPOINT_OWNER_STATEMENTS_ONLY'])
  expect(db.transaction).not.toHaveBeenCalled()
})

describe('report result note binding', () => {
  const assistant: MemoryCommitSource = {
    ref: 'a0', id: 'report-message', type: 'chat_message', role: 'assistant', text: 'TEST: All three checks passed.',
  }
  const note = entry({ ref: 'ra0', kind: 'chat_note', subject: { type: 'chat_thread' }, scope: 'thread', language: 'en',
    derivation: 'sara_note', wording: 'inferred', relation: 'new', value: 'TEST: Validation succeeded.',
    sources: [{ ref: 'a0', role: 'context', quote: assistant.text }] })
  const scope = { tenantId: 'tenant', threadId: 'thread' }
  const commit = (proposal: MemoryCommitProposal, sourceRunId = 'run-1', turnId = 'turn-1') =>
    new MemoryCommitService({} as never)['commitChatNote']({
      authority: { source: { ...scope, sourceRunId, turnId } } as never,
      entry: { ...proposal, value: note.value! }, sources: [assistant], provider: 'fixture', model: 'fixture',
    })

  it('keeps a scope-less result on its original thread and reports the confirmed replay without a new effect', async () => {
    const { readMemoryPassProposal } = await import('../chat/memory-pass/ChatMemoryPassModel')
    const { scope: _scope, ...implicit } = note
    const response: Parameters<typeof readMemoryPassProposal>[0] = {
      assistant_message: { role: 'assistant', content: [] }, stop_reason: 'tool_calls', final_text: '', raw_response_summary: {},
      tool_calls: [{ id: 'call', name: 'memory_commit', arguments_json: { entries: [{ ...implicit, ref: '@result' }] } }],
    }
    const parsed = readMemoryPassProposal(response, {
      source: { ...scope, requestedByUserId: 'owner', sessionId: 'session', turnId: 'turn-1',
        sourceRunId: 'run-1', userMessageId: 'question', replyMessageId: assistant.id },
      sources: [assistant], withheld: { replies: new Set(), steps: new Set() },
    })
    expect(parsed.invalidEntries).toBeUndefined()
    const [bound] = parsed.argumentsJson.entries as MemoryCommitProposal[]
    materializeChatNote.mockReset().mockResolvedValueOnce({ status: 'activated', unitId: 'original-unit' })
      .mockResolvedValueOnce({ status: 'confirmed', unitId: 'original-unit' })
    expect(await commit(bound!)).toMatchObject({ action: 'stored', scope: 'thread', unit_id: 'original-unit' })
    expect(await commit(bound!)).toMatchObject({ action: 'unchanged', outcome: 'executed_no_effect', unit_id: 'original-unit' })
    const key = chatResultNoteId(scope, assistant.id)
    expect(materializeChatNote.mock.calls.map(([input]) => input.resultNote.id)).toEqual([key, key])
    expect(await commit({ ...bound!, sources: [] })).toMatchObject({ error_code: 'CHAT_NOTE_SOURCE_REQUIRED' })
    expect(materializeChatNote).toHaveBeenCalledTimes(2)
  })

  it('keeps the original source key across a new pass and returns the canonical stored value', async () => {
    materializeChatNote.mockReset().mockResolvedValue({
      status: 'confirmed', unitId: 'original-unit', statement: 'TEST: Three checks succeeded.',
    })
    await commit(note)
    const result = await commit(note, 'run-2', 'turn-2')
    const resultNote = { id: chatResultNoteId(scope, assistant.id), messageId: assistant.id }
    expect(materializeChatNote.mock.calls.map(([input]) => input.resultNote)).toEqual([resultNote, resultNote])
    expect(materializeChatNote).toHaveBeenLastCalledWith(expect.objectContaining({
      selectedSources: [{ source: assistant, quote: assistant.text }],
    }))
    expect(chatResultNoteId(scope, 'different-message')).not.toBe(resultNote.id)
    expect(chatResultNoteId({ ...scope, threadId: 'another-thread' }, assistant.id)).not.toBe(resultNote.id)
    expect(result).toMatchObject({ unit_id: 'original-unit', outcome: 'executed_no_effect',
      value: 'TEST: Three checks succeeded.', instruction_authority: false })
  })

  it.each([
    { ...note, ref: 'ra1' },
    { ...note, sources: [...note.sources, ...note.sources] },
  ])('refuses mismatched and multiple origin claims before the writer', async proposal => {
    materializeChatNote.mockClear()
    await expect(commit(proposal)).resolves.toMatchObject({ error_code: 'CHAT_RESULT_ORIGINAL_REQUIRED' })
    expect(materializeChatNote).not.toHaveBeenCalled()
  })
})

describe('working note update binding', () => {
  const prior: MemoryCommitWorkingNote = { ref: 'w1', unitId: 'older-note', value: 'TEST: Release review pending.',
    observedAt: '2026-11-04T10:00:00Z', headKeyHash: 'a'.repeat(64), headVersion: 3, cardinalityKey: 'value:prior' }
  const text = 'TEST: The release review has finished.'
  const source: MemoryCommitSource = { ref: 'u0', id: 'current-message', type: 'chat_message', role: 'user', text }
  const update = entry({ ref: 'n1', kind: 'chat_note', subject: { type: 'chat_thread' }, scope: 'thread', language: 'en',
    derivation: 'sara_note', wording: 'inferred', relation: 'updates', target: prior.ref,
    sources: [{ ref: 'u0', role: 'context', quote: text }] })
  const commit = (proposal: MemoryCommitProposal, workingNotes: MemoryCommitWorkingNote[]) =>
    new MemoryCommitService({} as never)['commitChatNote']({
      authority: { source: { tenantId: 'tenant', threadId: 'thread', sourceRunId: 'run', turnId: 'turn' } } as never,
      entry: { ...proposal, value: text }, sources: [source], workingNotes, provider: 'fixture', model: 'fixture',
    })

  it('passes only the offered head and reports a guarded update or its idempotent replay', async () => {
    materializeChatNote.mockReset().mockResolvedValueOnce({
      status: 'activated', unitId: 'new-note', supersededChatNoteId: prior.unitId,
    }).mockResolvedValueOnce({
      status: 'confirmed', unitId: 'new-note', supersededChatNoteId: prior.unitId,
    })
    await expect(commit(update, [prior])).resolves.toMatchObject({ action: 'updated', relation: 'updates',
      target_unit_id: prior.unitId, unit_id: 'new-note', instruction_authority: false })
    expect(materializeChatNote).toHaveBeenLastCalledWith(expect.objectContaining({
      updateTarget: prior, selectedSources: [{ source, quote: text }],
    }))
    await expect(commit(update, [prior])).resolves.toMatchObject({ action: 'unchanged',
      target_unit_id: prior.unitId, unit_id: 'new-note', outcome: 'executed_no_effect' })
  })

  it('returns a separate note on uncertain evidence and rejects an unoffered target before writing', async () => {
    materializeChatNote.mockReset().mockResolvedValue({
      status: 'activated', unitId: 'independent-note', chatNoteUpdateUnproven: true,
    })
    await expect(commit(update, [prior])).resolves.toMatchObject({ action: 'stored', relation: 'new',
      target_unit_id: null, limitations: ['model_only', 'CHAT_NOTE_UPDATE_UNPROVEN'] })
    await expect(commit({ ...update, target: 'm1' }, [prior])).resolves.toMatchObject({
      action: 'rejected', error_code: 'CHAT_NOTE_TARGET_REF_INVALID',
    })
    expect(materializeChatNote).toHaveBeenCalledTimes(1)
  })
})

it('Validates two external pages and writes their entries in page order under one lease', async () => {
  const fact = (index: number) => ({
    ref: `f${index}`, kind: 'fact', value: `TEST statement ${index}`, language: 'en',
    derivation: 'owner_statement', wording: 'literal', relation: 'new',
    sources: [{ ref: 'u0', quote: `TEST statement ${index}`, role: 'statement' }],
  })
  const first = { entries: Array.from({ length: 24 }, (_, i) => fact(i + 1)) }
  const second = { entries: Array.from({ length: 16 }, (_, i) => fact(i + 25)) }
  const request = { checkpoint_id: 'TEST', model: 'TEST model', judged_at: new Date().toISOString() }
  const valid = externalPassCommitRequestSchema.parse({ ...request, pages: [first, second] })
  expect(externalPassCommitRequestSchema.safeParse({ ...request, arguments: first }).success).toBe(true)
  expect(externalPassCommitRequestSchema.safeParse(request).success).toBe(false)
  expect(externalPassCommitRequestSchema.safeParse({ ...request, arguments: first, pages: [first] }).success).toBe(false)
  expect(externalPassCommitRequestSchema.safeParse({ ...request, pages: [first, { entries: [fact(1)] }] }).error?.issues)
    .toMatchObject([{ path: ['pages', 1, 'entries', 0, 'ref'] }])
  expect(externalPassCommitRequestSchema.safeParse({ ...request, pages: [first, { entries: [{ ...fact(25), kind: 'invalid' }] }] }).success)
    .toBe(false)

  const writer = new MemoryCommitService({} as never)
  const commit = vi.spyOn(writer, 'commit').mockImplementation(async input => {
    const entries = (input.arguments as MemoryCommitArguments).entries.map(proposal =>
      ({ ref: proposal.ref, kind: proposal.kind, outcome: 'executed' }) as MemoryCommitEntryResult)
    input.onCommitted?.(entries)
    return { entries, open_question: undefined, question_no_store: 0, reply_promise_unbacked: false }
  })
  const authority = { preparedJobId: 'job', leaseGeneration: 1 } as Parameters<MemoryCommitService['commit']>[0]['authority']
  const order = vi.fn()
  const pages = valid.pages!
  const result = await writer.commitPages({ authority, arguments: { entries: pages.flatMap(page => page.entries) },
    sources: [], model: 'TEST model', provider: 'TEST provider', onCommitted: order },
  pages.map(page => ({ entryCount: page.entries.length })))
  expect(commit.mock.calls.map(([input]) => (input.arguments as MemoryCommitArguments).entries.length)).toEqual([24, 16])
  for (const [input] of commit.mock.calls) expect(input.authority).toBe(authority)
  expect(result.entries.map(entry => entry.ref)).toEqual([...first.entries, ...second.entries].map(entry => entry.ref))
  expect(order.mock.calls.map(([entries]) => entries.length)).toEqual([24, 40])
})
