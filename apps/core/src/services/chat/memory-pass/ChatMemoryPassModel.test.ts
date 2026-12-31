import { describe, expect, it, vi } from 'vitest'
import type { ParsedProviderResponse } from '../../../ai-runtime/gateway/types'

// These tests exercise the proposal boundary; none resolves credentials or calls a provider.
vi.mock('../../../ai-runtime/gateway/capturingProviderClientDispatcher', () => ({ createProviderClientDispatcher: vi.fn() }))
vi.mock('../../../ai-runtime/profiles', async importOriginal => ({
  ...await importOriginal<typeof import('../../../ai-runtime/profiles')>(), runtimeProfileResolver: { resolve: vi.fn() },
}))
vi.mock('../../../ai-runtime/workloads/PersistentAIWorkloadResolver', () => ({ PersistentAIWorkloadResolver: class {} }))
vi.mock('../../AIModelRuntimeResolver', async importOriginal => ({
  ...await importOriginal<typeof import('../../AIModelRuntimeResolver')>(), AIModelRuntimeResolver: class {},
}))
vi.mock('./ChatMemoryPassRequestBuilder', () => ({ buildChatMemoryPassRequest: vi.fn(), applyChatMemoryPassPrefix: vi.fn() }))

import { runChatMemoryPassModel, memoryPassRequestEvidence, memoryPassSchemaRepairResult, readMemoryPassProposal, redactMemoryPassCredentialEntries } from './ChatMemoryPassModel'

import { ToolResultBuilder } from '../../../ai-runtime/tools/ToolResultBuilder'

const response = (calls: Array<{ name: string; arguments_json: Record<string, unknown>; validation_error?: unknown }>) =>
  ({ tool_calls: calls.map((call, i) => ({ id: `call-${i}`, ...call })) }) as ParsedProviderResponse

describe('memory pass proposal boundary', () => {
  it('accepts only a single schema-valid memory_commit proposal', () => {
    expect(readMemoryPassProposal(response([{ name: 'memory_commit', arguments_json: { entries: [] } }])))
      .toEqual({ argumentsJson: { entries: [] }, refusedToolCalls: [] })
  })

  it('records a foreign tool as not_offered and does not accept adjacent memory proposals', () => {
    const result = readMemoryPassProposal(response([
      { name: 'memory_commit', arguments_json: { entries: [] } },
      { name: 'email_send', arguments_json: { content: 'must never execute' } },
    ]))
    expect(result).toEqual({ argumentsJson: { entries: [] },
      refusedToolCalls: [{ name: 'email_send', outcome: 'rejected', reason: 'not_offered' }] })
  })

  it('rejects missing, duplicated or invalid commit calls', () => {
    expect(() => readMemoryPassProposal(response([]))).toThrow('MEMORY_PASS_EXACTLY_ONE_COMMIT_REQUIRED')
    expect(() => readMemoryPassProposal(response([
      { name: 'memory_commit', arguments_json: { entries: [] } },
      { name: 'memory_commit', arguments_json: { entries: [] } },
    ]))).toThrow('MEMORY_PASS_EXACTLY_ONE_COMMIT_REQUIRED')
    expect(() => readMemoryPassProposal(response([{ name: 'memory_commit', arguments_json: { entries: [{ label_key: 'forged' }] } }])))
      .toThrow('MEMORY_PASS_SCHEMA_INVALID')
  })

  it('requires an explicit relation judgment without changing the public parameter form', () => {
    const entry = { ref: 'f1', kind: 'fact', subject: { type: 'user_profile' },
      value: 'TEST fact', language: 'de', derivation: 'owner_statement', wording: 'literal',
      sources: [{ ref: 'u0', role: 'statement', quote: 'TEST fact' }] }
    expect(() => readMemoryPassProposal(response([{ name: 'memory_commit', arguments_json: { entries: [entry] } }])))
      .toThrow('MEMORY_PASS_SCHEMA_INVALID')
    expect(readMemoryPassProposal(response([{ name: 'memory_commit', arguments_json: { entries: [{ ...entry, relation: 'new' }] } }])))
      .toMatchObject({ argumentsJson: { entries: [{ relation: 'new' }] } })
  })

  it('delivers the actual missing-quote validation paths in the serialized native repair error', () => {
    const entry = { ref: 'f1', kind: 'fact', subject: { type: 'company', name: 'TEST fixture' },
      value: 'TEST fact', language: 'de', derivation: 'sara_research', wording: 'literal',
      sources: [{ ref: 'a0', role: 'statement' }], relation: 'new' }
    let fields: string[] = []
    try { readMemoryPassProposal(response([{ name: 'memory_commit', arguments_json: { entries: [entry, { ...entry, ref: 'f2' }] } }])) }
    catch (error) { fields = (error as { fields: string[] }).fields }
    expect(fields).toEqual(['entries.0.sources.0.quote:custom', 'entries.1.sources.0.quote:custom'])
    const result = memoryPassSchemaRepairResult('call-test', fields)
    const builder = new ToolResultBuilder()
    const canonical = builder.toCanonicalToolMessages([result])[0]!
    const deepseek = (builder.toDeepSeekChatToolMessages([result])[0] as { content: string }).content
    for (const content of [canonical.content, deepseek]) {
      const delivered = JSON.parse(content)
      expect(delivered.error_code).toBe('SCHEMA_INVALID')
      expect(delivered.details.fields).toEqual(fields)
      for (const field of fields) expect(delivered.message).toContain(field)
      expect(delivered.details.corrective_action).toContain('exactly once')
      expect(delivered.message).toContain('No proposal was committed.')
      expect(delivered.message).not.toContain('TEST fact')
    }
    // The missing quotes still fail admission: the error helper never fabricates source text.
    expect(() => readMemoryPassProposal(response([{ name: 'memory_commit', arguments_json: { entries: [entry] } }])))
      .toThrow('MEMORY_PASS_SCHEMA_INVALID')
  })

  it('withholds marked credential values and quotes from both result copies without mutating the source', () => {
    const original = { entries: [{ ref: 'e1', value: 'secret-value', contains_credential: true,
      sources: [{ ref: 'u0', quote: 'secret-quote', role: 'statement' }],
      instruction: { ref: 'u0', quote: 'secret-instruction', role: 'confirmation' } },
    { ref: 'e2', value: 'ordinary', contains_credential: false, sources: [] }] }
    const result = redactMemoryPassCredentialEntries(original)
    expect(result.count).toBe(1)
    expect(JSON.stringify(result.argumentsJson)).not.toContain('secret-')
    expect(JSON.stringify(result.argumentsJson)).toContain('ordinary')
    expect(original.entries[0]!.value).toBe('secret-value')
    expect((result.argumentsJson.entries as Array<Record<string, unknown>>)[0]!.contains_credential).toBe(true)
  })
})


describe('memory pass request evidence', () => {
  it('keeps only the canonical physical capture pointer and hash for a schema repair', () => {
    const storedRequest = { requestFile: '/existing-capture/run/attempt.request.json', sha256: 'physical-body-hash', bytes: 120_000 }
    const physicalStart=new Date('2026-11-05T12:20:00.123Z')
    const evidence = memoryPassRequestEvidence({ identity: { attemptId: 'attempt', resolvedModel: 'test-model', toolRound: 2, startedAt:physicalStart },
      status: 'stored', storedRequest }, { attempt: 2, protocol: 'anthropic_messages', snapshotSha256: 'frozen-hash' })
    expect(evidence).toEqual({ model: 'test-model', protocol: 'anthropic_messages', attempt: 2,
      phase: 'schema-repair', snapshotSha256: 'frozen-hash', providerAttemptId: 'attempt',
      captureStatus: 'stored', storedRequest,providerStartedAt:physicalStart.toISOString() })
    expect(evidence).not.toHaveProperty('requestBody')
  })

  it('records capture absence without inventing a pointer or substituting the frozen-prefix hash', () => {
    const evidence = memoryPassRequestEvidence({ identity: { attemptId: 'attempt', requestedModel: 'test-model' },
      status: 'unavailable', storedRequest: null }, { attempt: 1, protocol: 'openai_responses', snapshotSha256: 'prefix-only-hash' })
    expect(evidence).toMatchObject({ phase: 'initial', captureStatus: 'unavailable', storedRequest: null,
      snapshotSha256: 'prefix-only-hash' })
    expect(evidence).not.toHaveProperty('requestBody')
  })
})


describe('compaction source handoff before credentials or provider dispatch',()=>{
 it('ignores arbitrary recentMessages and uses the canonical reader when no prepared source was provided',async()=>{
  const sources=await import('./ChatMemoryPassCompactionSource')
  const reader=vi.spyOn(sources,'readPreCompactionChat').mockRejectedValueOnce(new Error('TEST canonical source unavailable'))
  const source={tenantId:'tenant',requestedByUserId:'owner',threadId:'thread',sessionId:'session',turnId:'turn',sourceRunId:'run',userMessageId:'u',replyMessageId:'a',compactionId:'checkpoint'}
  const message={id:'a',tenant_id:'tenant',thread_id:'thread',role:'assistant' as const,semantic_type:'plain',content:'FORGED recent input'}
  await expect(runChatMemoryPassModel({} as never,{source,runId:'pass',snapshot:null,reply:message,recentMessages:[message]}))
   .rejects.toThrow('TEST canonical source unavailable')
  expect(reader).toHaveBeenCalledOnce();reader.mockRestore()
 })
 it('requires current validation of an opaque prepared source before provider preparation',async()=>{
  const sources=await import('./ChatMemoryPassCompactionSource'),prepared={} as never
  const validate=vi.spyOn(sources,'revalidatePreCompactionChat').mockRejectedValueOnce(new Error('TEST current source denied'))
  const source={tenantId:'tenant',requestedByUserId:'owner',threadId:'thread',sessionId:'session',turnId:'turn',sourceRunId:'run',userMessageId:'u',replyMessageId:'a',compactionId:'checkpoint'}
  const message={id:'a',tenant_id:'tenant',thread_id:'thread',role:'assistant' as const,semantic_type:'plain',content:'TEST reply'}
  const db={} as never
  await expect(runChatMemoryPassModel(db,{source,runId:'pass',snapshot:null,reply:message,preparedCompactionSource:prepared}))
   .rejects.toThrow('TEST current source denied')
  expect(validate).toHaveBeenCalledWith(db,source,prepared,undefined);validate.mockRestore()
 })
})

describe('result note source selection', () => {
  const evidence: NonNullable<Parameters<typeof readMemoryPassProposal>[1]> = {
    source: { tenantId: 'tenant', requestedByUserId: 'user', threadId: 'thread', sessionId: 'session',
      turnId: 'turn', sourceRunId: 'run', userMessageId: 'question', replyMessageId: 'reply' },
    withheld: { replies: new Set(), steps: new Set() },
    sources: [
      { ref: 'a0', id: 'reply', type: 'chat_message', role: 'assistant', senderClass: 'self', text: 'TEST: Checks passed.' },
      { ref: 'g0', id: 'question', type: 'chat_message', role: 'agent', senderClass: 'owner_delegate', text: 'TEST: Report arrived.' },
      { ref: 'u2', id: 'prior', type: 'chat_message', role: 'user', text: 'TEST: Earlier report.' },
    ],
  }
  const note = { ref: '@result', kind: 'chat_note', subject: { type: 'chat_thread' }, scope: 'thread',
    language: 'en', derivation: 'sara_note', wording: 'inferred', relation: 'new', value: 'TEST result.',
    sources: [{ ref: 'a0', role: 'context', quote: 'Checks passed.' }] }
  function parse(entries: unknown[], offered = evidence) {
    return readMemoryPassProposal(response([{ name: 'memory_commit', arguments_json: { entries } }]), offered)
  }
  it('binds only omitted chat note scopes and keeps the original proposal and its siblings intact', () => {
    const { scope: _scope, ...implicit } = note
    const ordinary = { ...implicit, ref: 'n1', value: 'TEST: Weitere Beobachtung.' }
    const result = parse([ordinary, implicit])
    expect(result.invalidEntries).toBeUndefined()
    expect(result.argumentsJson.entries).toMatchObject([{ ...ordinary, scope: 'thread' }, { ...note, ref: 'ra0' }])
    expect(implicit).not.toHaveProperty('scope')
    expect(parse(result.argumentsJson.entries as unknown[])).toEqual(result)
    for (const invalid of [{ scope: 'user' }, { scope: null }, { scope: 'workspace' }, { subject: undefined },
      { subject: { type: 'workspace' } }, { subject: { type: 'chat_thread', ref: 'foreign' } },
      { sources: [] }, { sources: [{ ...note.sources[0], quote: 'Not offered.' }] }]) {
      const rejected = parse([ordinary, { ...implicit, ...invalid }])
      expect(rejected.argumentsJson.entries).toMatchObject([{ ...ordinary, scope: 'thread' }])
      expect(rejected.invalidEntries).toMatchObject([{ ordinal: 1 }])
    }
    expect(parse([implicit], { ...evidence, source: { ...evidence.source, replyMessageId: 'other' } })
      .argumentsJson.entries).toEqual([])
  })
  it('derives each label once from the chosen original, leaving provider arguments immutable', () => {
    const notes = evidence.sources.map(s => ({ ...note, sources: [{ ref: s.ref, quote: s.text, role: 'context' }] }))
    expect(parse(notes).argumentsJson.entries).toMatchObject([{ ref: 'ra0' }, { ref: 'rg0' }, { ref: 'ru2' }])
    expect(notes.map(n => n.ref)).toEqual(['@result', '@result', '@result'])
  })
  it('leaves explicit legacy labels untouched for the writer, including a contradiction', () => {
    for (const ref of ['ra0', 'rg0', 'n1']) {
      const explicit = { ...note, ref }
      expect(parse([explicit]).argumentsJson.entries).toMatchObject([explicit])
    }
  })
  it('never promotes an unresolved result marker to an ordinary note or loses a valid sibling', () => {
    const ordinary = { ...note, ref: 'n1' }
    for (const sources of [[], [...note.sources, ...note.sources], [{ ...note.sources[0], ref: 'a1' }],
      [{ ...note.sources[0], ref: 'g0' }], [{ ...note.sources[0], quote: 'Invented quote.' }]]) {
      const result = parse([{ ...note, sources }, ordinary])
      expect(result.argumentsJson.entries).toMatchObject([ordinary])
      expect(result.invalidEntries).toMatchObject([{ ordinal: 0 }])
    }
    for (const offered of [{ ...evidence, sources: [...evidence.sources, evidence.sources[0]!] },
      { ...evidence, withheld: { ...evidence.withheld, replies: new Set(['reply']) } },
      { ...evidence, source: { ...evidence.source, replyMessageId: 'another' } }]) {
      expect(parse([note], offered).argumentsJson.entries).toEqual([])
    }
    expect(readMemoryPassProposal(response([{ name: 'memory_commit', arguments_json: { entries: [note] } }])).argumentsJson.entries).toEqual([])
  })
  it('accepts a quote that lost its spelling or whitespace once, and names a quote the answer does not hold', () => {
    const offered = { ...evidence, sources: [{ ...evidence.sources[0]!, text: 'TEST: Checks **passed**. Twice. TWICE.' }, ...evidence.sources.slice(1)] }
    const quoted = (quote: string) => parse([{ ...note, sources: [{ ...note.sources[0], quote }] }], offered)
    expect(quoted('checks**passed**.').argumentsJson.entries).toMatchObject([{ ref: 'ra0' }])
    for (const quote of ['Checks failed.', 'twice.'])
      expect(quoted(quote).invalidEntries).toMatchObject([{ fields: ['entries.0.sources.0.quote:quote_not_in_source'] }])
    expect(parse([{ ...note, sources: [] }], offered).invalidEntries![0]!.fields).not.toContain('entries.0.sources.0.quote:quote_not_in_source')
  })
  it('never creates two proposals for the same result label', () => {
    const legacy = { ...note, ref: 'ra0' }
    expect(parse([note, legacy]).argumentsJson.entries).toMatchObject([legacy])
    expect(parse([note, note]).argumentsJson.entries).toEqual([])
  })
  it('combines distinct authorized passages into one result note without widening its source quote', () => {
    const first = 'The access review passed.'
    const second = 'The launch window is 27 December.'
    const offered = { ...evidence, sources: [
      { ...evidence.sources[0]!, text: `${first} PRIVATE unrelated middle text ${'unrelated '.repeat(24)} ${second}` },
      ...evidence.sources.slice(1),
    ] }
    const proposals = [
      { ...note, value: 'The access review passed.', sources: [{ ref: 'a0', role: 'context', quote: first }] },
      { ...note, value: 'The launch window is 27 December.', sources: [{ ref: 'a0', role: 'context', quote: second }] },
    ]
    const result = parse(proposals, offered)
    expect(result.invalidEntries).toBeUndefined()
    expect(result.argumentsJson.entries).toEqual([{ ...proposals[0], ref: 'ra0', value: proposals.map(item => item.value).join('; ') }])
  })
  it('keeps duplicate guards and rejects conflicting or incompatible result claims', () => {
    const result = parse([note, note])
    expect(result.argumentsJson.entries).toEqual([])
    expect(result.invalidEntries).toMatchObject([
      { ordinal: 0, fields: ['entries.0.ref:duplicate'] },
      { ordinal: 1, fields: ['entries.1.ref:duplicate'] },
    ])
    const conflict = parse([note, { ...note, value: 'A different claim.' }])
    expect(conflict.argumentsJson.entries).toEqual([])
    expect(conflict.invalidEntries).toMatchObject([
      { ordinal: 0, fields: ['entries.0.ref:conflicting_result_for_source'] },
      { ordinal: 1, fields: ['entries.1.ref:conflicting_result_for_source'] },
    ])
    const metadataConflict = parse([note, { ...note, language: 'de', value: 'Eine andere Formulierung.' }])
    expect(metadataConflict.argumentsJson.entries).toEqual([])
    expect(metadataConflict.invalidEntries).toHaveLength(2)
  })
})
