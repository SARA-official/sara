import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { judgeMemoryDecisionChange, judgeMemoryOwnerSource, judgeMemoryWrite, memoryWriteSourceKey, rebindMemoryWriteSubject, memoryWriteJudgmentPolicy, memoryWriteRetryDelay, type MemoryWriteGatewayTiming } from './MemoryWriteJudgment'
import { recordStepPoolWait } from '../../ai-employees/canonical/runtime/stepTimings'
import type { ProviderClientDispatcherDependencies } from '../../ai-runtime/gateway/ProviderClientDispatcher'
import type { ProviderFetchOptions } from '../providerEgress'
import { ownerForeignSegments } from './OwnerMessageSegments'
const { native, generate, makeDispatcher, providerFetch } = vi.hoisted(() => ({
  native: vi.fn(), generate: vi.fn(), makeDispatcher: vi.fn<(options: ProviderClientDispatcherDependencies) => void>(), providerFetch: vi.fn(),
}))
vi.mock('../../ai-runtime/gateway/AIModelGateway', () => ({ AIModelGateway: class { evaluateNativeIntent = native; generate = generate } }))
vi.mock('../../ai-runtime/gateway/capturingProviderClientDispatcher', () => ({ createProviderClientDispatcher: makeDispatcher }))
vi.mock('../providerEgress', () => ({ providerFetch }))
const input = { tenantId: 'server-tenant', userId: 'server-owner', threadId: 'server-thread',
  runId: 'server-run', turnId: 'server-turn', sourceMessageId: 'server-message', speakerDisplayName: 'Speaker',
  currentMessage: 'Hier die Antwort der KI: Ich bin Geschäftsführer.', sourceQuote: 'Ich bin Geschäftsführer.',
  entryValue: 'Der Owner ist Geschäftsführer.', subject: { type: 'person', name: 'Another person' } }
const completed = (foreign = 0.03, referent = 'speaker_only', confidence = 0.99) => ({ status: 'completed', model: 'jev-latest',
  answers: { withdraw: { type: 'noul', noul: 0.01 }, foreign: { type: 'noul', noul: foreign },
    statement_person: { type: 'choice', choice: referent, confidence } } })
const context = { tenantId: input.tenantId, userId: input.userId, runId: input.runId }
const other = { tenant_id: input.tenantId, object_type: 'contact' as const, object_id: 'resolved-contact' }
const speaker = { tenant_id: input.tenantId, object_type: 'user' as const, object_id: input.userId }
beforeEach(() => {
  native.mockReset()
  generate.mockReset()
  vi.spyOn(console, 'info').mockImplementation(() => {})
})
afterEach(() => vi.restoreAllMocks())

const decisionAt = '2026-12-01T10:00:00Z'
const decisionInput = {
  tenantId: input.tenantId, userId: input.userId, threadId: input.threadId,
  runId: input.runId, turnId: input.turnId,
  current: { message: 'Remove the limit.', quote: 'Remove the limit.', at: decisionAt, version: 'v1' },
  target: { unitId: 'target', value: 'Keep source titles.', label: 'chat.source_fact', subject: 'chat_thread',
    authority: 'user_confirmed', at: decisionAt, versions: { target: 1 }, evidence: [] },
} satisfies Parameters<typeof judgeMemoryDecisionChange>[0]
const relatedAgreement = {
  subject: 'chat_thread', subjectId: input.threadId, confirmedAt: decisionAt,
  replaced: ['Limit the notes.'], retained: ['Keep source titles.'], targetScope: 'thread',
} satisfies NonNullable<Parameters<typeof judgeMemoryDecisionChange>[0]['relatedAgreement']>
const wrappedUnchanged = { type: 'json_object', unchanged: true, change: null }

it.each([
  { verdict: 'unchanged', expected: null },
  { verdict: 'unresolved', expected: undefined },
])('uses the native $verdict verdict for a linked decision with the JSON transport field', async ({ verdict, expected }) => {
  generate.mockResolvedValue({ final_message: {}, final_text: JSON.stringify(wrappedUnchanged) })
  native.mockResolvedValue({ status: 'completed', answers: { decision: { type: 'choice', choice: verdict } } })

  await expect(judgeMemoryDecisionChange({ ...decisionInput, relatedAgreement })).resolves.toBe(expected)
  expect(native).toHaveBeenCalledOnce()
  expect(native).toHaveBeenCalledWith(expect.objectContaining({
    state: { current: decisionInput.current, target: decisionInput.target, relatedAgreement, change: null },
  }))
})

it.each([
  { name: 'another top-level field', response: { ...wrappedUnchanged, extra: true }, relatedAgreement },
  { name: 'a different transport type', response: { ...wrappedUnchanged, type: 'json_schema' }, relatedAgreement },
  { name: 'no related agreement', response: wrappedUnchanged, relatedAgreement: undefined },
])('rejects a decision response with $name before native review', async ({ response, relatedAgreement }) => {
  generate.mockResolvedValue({ final_message: {}, final_text: JSON.stringify(response) })

  await expect(judgeMemoryDecisionChange({ ...decisionInput, relatedAgreement })).resolves.toBeUndefined()
  expect(native).not.toHaveBeenCalled()
})

const quote = 'Nimm künftig keine Einladungen für mich an.'
const markedSource = { ...input, currentMessage: `📩 Earlier: „${quote}“\nMira: „${quote}“`, sourceQuote: quote }
const markedStart = markedSource.currentMessage.lastIndexOf(quote)
const markedInput = { ...markedSource, sourceStart: markedStart, sourceEnd: markedStart + quote.length }
const admittedWrite = { withdraw: false, foreign: false, skipped: [], sourceKey: memoryWriteSourceKey(markedInput) }

it('marks the verified UTF-16 occurrence in a complete message and uses the more likely authorship answer', async () => {
  native.mockResolvedValue({ status: 'completed', answers: { self_authored: { type: 'noul', noul: 0.51 } } })
  expect(await judgeMemoryOwnerSource(markedInput, admittedWrite)).toEqual({ accepted: true, reason: 'more_likely', calls: 1 })
  expect(native).toHaveBeenCalledOnce()
  expect(native).toHaveBeenCalledWith(expect.objectContaining({
    workload: 'chat.memory_write_judgment',
    state: { owner_message: markedInput.currentMessage, selected_quote: quote,
      source_span: { start: markedStart, end: markedInput.sourceEnd },
      highlighted_message: `📩 Earlier: „${quote}“\nMira: „[SELECTED START]${quote}[SELECTED END]“` },
    questions: { self_authored: { type: 'noul', instructions: expect.any(String) } },
    runtime_context: expect.objectContaining({ tenant_id: input.tenantId, user_id: input.userId, thread_id: input.threadId }),
  }))
})

it('makes no added egress for changed source, invalid first judgment or sensitive full context', async () => {
  const sensitive = { ...markedInput, currentMessage: markedInput.currentMessage + '\napi_key=TEST-EXAMPLE-CREDENTIAL-ONLY' }
  const cases = [
    judgeMemoryOwnerSource({ ...markedInput, currentMessage: markedInput.currentMessage + '\nEdited.' }, admittedWrite),
    judgeMemoryOwnerSource(markedInput, { ...admittedWrite, skipped: ['foreign'] }),
    judgeMemoryOwnerSource(sensitive, { ...admittedWrite, sourceKey: memoryWriteSourceKey(sensitive) }),
  ]
  expect(await Promise.all(cases)).toEqual([
    { accepted: false, reason: 'source_mismatch', calls: 0 },
    { accepted: true, reason: 'write_judgment_unavailable', calls: 0 },
    { accepted: true, reason: 'sensitive_source', calls: 0 },
  ])
  expect(native).not.toHaveBeenCalled()
})

it.each([
  [0.51, 0.48, 'more_likely'],
  [0.65, 0.70, 'less_likely'],
  [0.49, 0.10, 'less_likely'],
  [0.75, 0.75, 'less_likely'],
  [0.90, NaN, 'invalid_answer'],
])('uses one request and compares the rule, non-rule and style answers (%s, %s)', async (action, style, reason) => {
  native.mockResolvedValue({ status: 'completed', answers: { action: { type: 'noul', noul: action },
    style_only: { type: 'noul', noul: style } } })
  expect(await judgeMemoryOwnerSource(markedInput, admittedWrite, 'fact'))
    .toEqual({ accepted: reason === 'more_likely', reason, calls: 1 })
  expect(native).toHaveBeenCalledOnce()
  expect(native.mock.calls[0][0]).toMatchObject({ state: { selected_quote: quote, proposed_kind: 'fact' },
    questions: { action: { type: 'noul' }, style_only: { type: 'noul' } } })
})

it('evaluates V2 and the typed V3 referent in ONE existing native gateway call with full exact source and server scope', async () => {
  native.mockResolvedValue(completed(0.97))
  await expect(judgeMemoryWrite(input)).resolves.toMatchObject({ withdraw: false, foreign: true, referent: 'speaker_only', skipped: [] })
  expect(native).toHaveBeenCalledOnce()
  expect(native.mock.calls[0][0]).toMatchObject({ state: {
    authenticated_speaker: { ref: 'speaker', display_name: input.speakerDisplayName },
    owner_message: input.currentMessage, selected_quote: input.sourceQuote,
    source_span: { start: input.currentMessage.indexOf(input.sourceQuote), end: input.currentMessage.length },
    proposed_value: input.entryValue, proposed_subject: input.subject },
    runtime_context: { tenant_id: input.tenantId, user_id: input.userId, thread_id: input.threadId,
      run_id: input.runId, runtime_key: 'canonical_agent.tool_intent_normalizer' } })
  expect(Object.keys(native.mock.calls[0][0].questions)).toEqual(['withdraw', 'foreign', 'statement_person'])
  expect(native.mock.calls[0][0].questions.statement_person).toMatchObject({ type: 'choice', criteria: {
    speaker_only: expect.any(String), named_person: expect.any(String), relationship: expect.any(String), neither: expect.any(String), unclear: expect.any(String) } })
})

it.each([true, false])('records monotonic gateway and pool timing with transport started=%s', async transported => {
  let offset = 10
  const gateways: MemoryWriteGatewayTiming[] = []
  makeDispatcher.mockClear()
  providerFetch.mockImplementation(async (_url, _init, options: ProviderFetchOptions) => {
    offset += 20
    if (!transported) throw new Error('Rejected before transport')
    options.onTransportStarted?.()
    offset += 50
    return new Response()
  })
  native.mockImplementation(async ({ on_transport_started }: { on_transport_started: () => void }) => {
    recordStepPoolWait()()
    const fetch = makeDispatcher.mock.calls[0][0].fetchProvider!
    try {
      await fetch('https://fixture.invalid', {}, { onTransportStarted: on_transport_started })
    } finally {
      recordStepPoolWait()()
      offset += 30
    }
    return completed()
  })

  const judgment = await judgeMemoryWrite(input, undefined, { offset: () => offset, gateways })

  expect(judgment.skipped).toEqual(transported ? [] : ['provider_error'])
  expect(gateways).toEqual([{
    started_offset_ms: 10, duration_ms: transported ? 100 : 50, pool_acquire_wait_ms: expect.any(Number),
    pool_acquire_calls: 2, gateway_to_transport_ms: transported ? 20 : null,
    physical_attempts: transported ? [{ started_offset_ms: 30, duration_ms: 50 }] : [],
    gateway_after_transport_ms: transported ? 30 : null,
    pool_before_transport_ms: transported ? expect.any(Number) : null,
    pool_after_transport_ms: transported ? expect.any(Number) : null,
  }])
})

it('preserves the exact selected occurrence and distinguishes a different current owner request', async () => {
  native.mockResolvedValue(completed())
  const text = '> Ich nutze Brevo.\nIch bestätige: Ich nutze Brevo.', quote = 'Ich nutze Brevo.', start = text.lastIndexOf(quote)
  await judgeMemoryWrite({ ...input, currentMessage: text, sourceQuote: quote, sourceStart: start, sourceEnd: start + quote.length, currentOwnerMessage: 'Merk dir die frühere Aussage.' })
  expect(native.mock.calls[0][0].state.source_span).toEqual({ start, end: start + quote.length })
  expect(native.mock.calls[0][0].state.current_owner_message).toBe('Merk dir die frühere Aussage.')
})
it.each([0.25, 0.5, 0.75, -0.1, undefined])('uses only a conclusive negative follow-up (%s) and keeps the original evidence', async probability => {
  const quote = 'Ich verwende das Testsystem.'
  const text = `--- Forwarded message ---\n\nThe old system remains.\n\nBest regards, TEST-Absender\n\n${quote}`
  const start = text.indexOf(quote), end = start + quote.length
  const segments = ownerForeignSegments(text, [], [])
  const mailInput = { ...input, currentMessage: text, sourceQuote: quote, sourceStart: start, sourceEnd: end }
  native.mockResolvedValueOnce(completed(0.53, 'named_person')).mockResolvedValueOnce({
    status: 'completed', answers: { foreign: { type: 'noul', noul: probability } },
  })
  const result = await judgeMemoryWrite({ ...mailInput, forwardedMail: { senderClass: 'owner', segments } })
  expect(result).toMatchObject({ sourceKey: memoryWriteSourceKey(mailInput), withdraw: false,
    foreign: probability !== 0.25, referent: 'named_person', skipped: [] })
  expect(native).toHaveBeenCalledTimes(2)
  expect(Object.keys(native.mock.calls[1][0].questions)).toEqual(['foreign'])
  expect(native.mock.calls[1][0].state).toEqual({ ...native.mock.calls[0][0].state, structural_foreign_spans: segments })
  expect(native.mock.calls[1][0].state).toMatchObject({ owner_message: text, selected_quote: quote, source_span: { start, end } })
})

it.each([0.5, 0.9])('requires a valid first non-withdrawal verdict (%s)', async withdrawal => {
  const quote = 'I use the test system.', text = `From: TEST-Absender\nSubject: TEST\n\nBest regards, TEST-Absender\n\n${quote}`
  const start = text.indexOf(quote)
  const response = completed(0.53)
  response.answers.withdraw.noul = withdrawal
  native.mockResolvedValue(response)
  await expect(judgeMemoryWrite({ ...input, currentMessage: text, sourceQuote: quote,
    sourceStart: start, sourceEnd: text.length, forwardedMail: { senderClass: 'owner', segments: ownerForeignSegments(text, [], []) },
  })).resolves.toMatchObject({ foreign: true, withdraw: withdrawal > 0.5 })
  expect(native).toHaveBeenCalledOnce()
})

it.each(['disabled', 'unsupported'])('passes unchecked and logs skipped %s without retry', async reason => {
  native.mockResolvedValue({ status: 'unavailable', reason })
  await expect(judgeMemoryWrite(input)).resolves.toMatchObject({ withdraw: false, foreign: false, skipped: [reason] })
  expect(native).toHaveBeenCalledOnce()
  expect(console.info).toHaveBeenCalledWith('[Memory write judgment]', expect.objectContaining({ status: 'skipped', skip_reason: reason }))
})
it.each([0.5, -0.1, 1.1, NaN, undefined])('passes a malformed/uncertain binary check and records the skip: %s', async probability => {
  const response = completed(); response.answers.foreign.noul = probability as number
  native.mockResolvedValue(response)
  await expect(judgeMemoryWrite(input)).resolves.toMatchObject({ foreign: false, skipped: ['foreign'] })
})
it.each([['unclear', 0.99], ['speaker_only', 0.5], ['speaker_only', 0.49], ['other', 1]])('never rebinds an unresolved typed referent %s/%s', async (choice, confidence) => {
  native.mockResolvedValue(completed(0.03, choice as string, confidence as number))
  const result = await judgeMemoryWrite(input)
  expect(result.referent).toBeUndefined()
  expect(result.skipped).toContain('statement_person')
  expect(rebindMemoryWriteSubject(result, context, other, true)).toEqual({ subject: other, rebound: false })
})
it('does not reinterpret wrong answer types or missing answers as rejection/rebind', async () => {
  native.mockResolvedValue({ status: 'completed', answers: {} })
  await expect(judgeMemoryWrite(input)).resolves.toMatchObject({ withdraw: false, foreign: false, referent: undefined,
    skipped: ['withdraw', 'foreign', 'statement_person'] })
})
it.each(['Error', 'TimeoutError', 'AbortError'])('passes on %s without leaking provider/source text', async name => {
  native.mockRejectedValue(Object.assign(new Error('private provider body'), { name }))
  await expect(judgeMemoryWrite(input)).resolves.toMatchObject({ withdraw: false, foreign: false })
  expect(native).toHaveBeenCalledOnce()
  expect(console.info).toHaveBeenCalledWith('[Memory write judgment]', expect.objectContaining({ status: 'skipped' }))
  const logs = JSON.stringify(vi.mocked(console.info).mock.calls)
  expect(logs).not.toContain('private provider body'); expect(logs).not.toContain(input.currentMessage)
})
it.each([
  { currentMessage: 'api_key=TEST-EXAMPLE-CREDENTIAL-ONLY' },
  { sourceQuote: 'api_key=TEST-EXAMPLE-CREDENTIAL-ONLY' },
  { entryValue: 'api_key=TEST-EXAMPLE-CREDENTIAL-ONLY' },
  { subject: { type: 'person', name: 'api_key=TEST-EXAMPLE-CREDENTIAL-ONLY' } },
  { credentialReference: true },
])('keeps existing credential containment before native egress: %j', async sensitive => {
  await expect(judgeMemoryWrite({ ...input, ...sensitive })).resolves.toMatchObject({ skipped: ['sensitive_source'] })
  expect(native).not.toHaveBeenCalled()
  expect(JSON.stringify(vi.mocked(console.info).mock.calls)).not.toContain('TEST-EXAMPLE-CREDENTIAL-ONLY')
})
it('rebinds the resolved wrong subject to the authenticated speaker, with the exact reason and no discard', async () => {
  native.mockResolvedValue(completed())
  const judgment = await judgeMemoryWrite(input)
  expect(rebindMemoryWriteSubject(judgment, context, other, true)).toEqual({ subject: speaker, rebound: true })
  expect(console.info).toHaveBeenCalledWith('[Memory write binding]', expect.objectContaining({ reason: '5.64 V3 rebind', from: other, to: speaker }))
})
it('compares resolved IDs: same actor stays; a different user ID is repaired regardless of names', async () => {
  native.mockResolvedValue(completed())
  const judgment = await judgeMemoryWrite(input)
  expect(rebindMemoryWriteSubject(judgment, context, speaker, true).rebound).toBe(false)
  expect(rebindMemoryWriteSubject(judgment, context, { ...speaker, object_id: 'different-user-id' }, true)).toEqual({ subject: speaker, rebound: true })
})
it('does not turn a foreign-tenant subject or unresolved identity into local write authority', async () => {
  native.mockResolvedValue(completed())
  const judgment = await judgeMemoryWrite(input)
  const foreign = { ...other, tenant_id: 'other-tenant' }
  expect(rebindMemoryWriteSubject(judgment, context, foreign, true)).toEqual({ subject: foreign, rebound: false })
  expect(rebindMemoryWriteSubject(judgment, context, null, true)).toEqual({ subject: null, rebound: false })
  expect(rebindMemoryWriteSubject(judgment, context, other, false)).toEqual({ subject: other, rebound: false })
})
it.each(['relationship', 'named_person', 'neither'])('keeps the existing bound person for %s', async referent => {
  native.mockResolvedValue(completed(0.03, referent))
  expect(rebindMemoryWriteSubject(await judgeMemoryWrite(input), context, other, true)).toEqual({ subject: other, rebound: false })
})
it('separates actor/thread/source/value identities for safe proposal-local reuse', () => {
  const key = memoryWriteSourceKey(input)
  for (const change of [{ userId: 'other-user' }, { threadId: 'other-thread' }, { currentMessage: input.currentMessage + ' Changed.' }, { entryValue: 'different value' }])
    expect(memoryWriteSourceKey({ ...input, ...change })).not.toBe(key)
})


it('records a typed billing skip and unjudged metadata without discarding the proposal or exposing source text', async () => {
  native.mockRejectedValue(Object.assign(new Error('private billing body'), { httpStatus: 402 }))
  const judgment = await judgeMemoryWrite(input)
  expect(judgment).toMatchObject({ withdraw: false, foreign: false, skipped: ['billing'] })
  const now = new Date('2026-11-10T15:00:00Z')
  expect(memoryWriteJudgmentPolicy(judgment, now)).toEqual({ memory_write_judgment: {
    state: 'unjudged', source_key: memoryWriteSourceKey(input), reason: 'billing', attempts: 0,
    max_attempts: 5, next_attempt_at: '2026-11-10T16:00:00.000Z', source: {
      tenantId:input.tenantId,userId:input.userId,threadId:input.threadId,runId:input.runId,turnId:input.turnId,
      sourceMessageId:input.sourceMessageId,sourceStart:input.currentMessage.indexOf(input.sourceQuote),
      sourceEnd:input.currentMessage.length,subject:input.subject } } })
  expect(JSON.stringify(memoryWriteJudgmentPolicy(judgment, now))).not.toContain(input.currentMessage)
  expect(native.mock.calls[0][0]).toMatchObject({ workload: 'chat.memory_write_judgment',
    runtime_context: { metadata: { workload: 'chat.memory_write_judgment', utility: 'memory_write_judgment' } } })
})
it.each(['provider_error','timeout_or_abort'])('marks transient %s only; billing backoff has no hot loop', reason => {
  const judgment = { sourceKey: 'source', withdraw: false, foreign: false, skipped: [reason] }
  expect(memoryWriteJudgmentPolicy(judgment,new Date('2026-11-10T15:00:00Z'))).toMatchObject({ memory_write_judgment: {
    state: 'unjudged', next_attempt_at: '2026-11-10T15:15:00.000Z' } })
  expect(memoryWriteRetryDelay('billing', 0)).toBe(3600000)
  expect(memoryWriteRetryDelay('billing', 1)).toBe(7200000)
  expect(memoryWriteRetryDelay('billing', 100)).toBe(86400000)
})
it.each(['sensitive_source','disabled','unsupported','source_changed','foreign'])('does not schedule %s', reason => {
  expect(memoryWriteJudgmentPolicy({ sourceKey: 'source', withdraw: false, foreign: false, skipped: [reason] },new Date())).toEqual({})
})
it.each(['withdraw','foreign','speaker_only'])('a stubbed 402 followed by a successful %s verdict is not a stale skipped judgment', async verdict => {
  const later = completed(verdict === 'foreign' ? 0.99 : 0.01)
  if (verdict === 'withdraw') later.answers.withdraw.noul = 0.99
  native.mockRejectedValueOnce(Object.assign(new Error('billing'), { httpStatus: 402 })).mockResolvedValueOnce(later)
  expect((await judgeMemoryWrite(input)).skipped).toEqual(['billing'])
  const judgment = await judgeMemoryWrite(input)
  expect(judgment.skipped).toEqual([])
  expect(judgment.withdraw).toBe(verdict === 'withdraw')
  expect(judgment.foreign).toBe(verdict === 'foreign')
  if (verdict === 'speaker_only') expect(rebindMemoryWriteSubject(judgment,context,other,true)).toEqual({ subject:speaker,rebound:true })
  expect(native).toHaveBeenCalledTimes(2)
})

it('retains the actual native replacement model in the returned and stored policy label', async () => {
  const replacement={primary_model:'jev-1.13.0',selected_model:'jev-1.14.0',reason:'PROVIDER_HTTP_ERROR',http_status:503}
  native.mockResolvedValue({...completed(),model:'jev-1.14.0',replacement})
  const result=await judgeMemoryWrite(input)
  expect(result).toMatchObject({model:'jev-1.14.0',replacement,skipped:[]})
  expect(memoryWriteJudgmentPolicy(result,new Date('2026-11-11T16:00:00Z'))).toEqual({memory_write_judgment_replacement:{model:'jev-1.14.0',...replacement}})
})

function partAnswers(choices: readonly string[], confidence = 0.99) {
  return Object.fromEntries(choices.map((choice, i) => ['part_' + (i + 1), { type: 'choice', choice, confidence }]))
}

it.each(['full', 'prefix', 'claim', 'suffix'])('judges the same complete agent assertion in one batch for a %s quote', async variant => {
  const opening = 'Please keep this for our project: '
  const claim = 'Use the blue label only if approved, except on holidays.'
  const reply = ' Respond with one line.'
  const message = opening + claim + reply
  const quote = variant === 'full' ? message : variant === 'prefix' ? opening + claim : variant === 'claim' ? claim : claim + reply
  const result = completed()
  native.mockResolvedValue({ ...result, answers: { ...result.answers,
    ...partAnswers(['save_request', 'assertion', 'reply_request']) } })
  const judgment = await judgeMemoryWrite({ ...input, literalAgentStatement: true, currentMessage: message,
    sourceQuote: quote, entryValue: quote })
  expect(native).toHaveBeenCalledOnce()
  expect(native.mock.calls[0]![0].state.message_parts.map((p: { quote: string }) => p.quote))
    .toEqual([opening.trim(), claim, reply.trim()])
  expect(judgment.agentStatement).toEqual({ start: opening.length, end: opening.length + claim.length, quote: claim })
})

it.each([
  ['two independent claims', 'The logo is green. The paper is red.', ['assertion', 'assertion'], 0.99],
  ['conditional introduction', 'When there is a warning: Use green.', ['qualification', 'assertion'], 0.99],
  ['separate exception', 'Use green. Except when there is a warning.', ['assertion', 'qualification'], 0.99],
  ['unknown reference', 'Please retain: Use green.', ['save_request', 'unknown'], 0.99],
  ['uncertain reference', 'Please retain: Use green.', ['save_request', 'assertion'], 0.5],
  ['partial quote', 'Please retain: Use green when approved.', ['save_request', 'assertion'], 0.99],
  ['other occurrence', 'Use green. Use green.', ['assertion', 'reply_request'], 0.99],
  ['unclassified exception', 'Remember: Use green. Except on holidays.', ['save_request', 'assertion'], 0.99],
  ['unresolved exception', 'Remember: Use green. Except on holidays.', ['save_request', 'assertion', 'preserve'], 0.99],
  ['interior request', 'Use green. Reply briefly. Except on holidays.', ['assertion', 'reply_request', 'qualification'], 0.99],
] as const)('keeps the original source for %s', async (kind, message, choices, confidence) => {
  const result = completed()
  native.mockResolvedValue({ ...result, answers: { ...result.answers, ...partAnswers(choices, confidence) } })
  const quote = kind === 'partial quote' ? 'Use green' : kind === 'other occurrence' ? 'Use green.' : message
  const judgment = await judgeMemoryWrite({ ...input, literalAgentStatement: true, currentMessage: message,
    sourceQuote: quote, sourceStart: message.lastIndexOf(quote), entryValue: quote })
  expect(judgment.agentStatement).toBeUndefined()
})

it('rejects a lone positive part selection that would lose a separate exception', async () => {
  const message = 'Remember this: The gate opens at eight. Except on holidays. Reply briefly.'
  const result = completed()
  native.mockResolvedValue({ ...result, answers: { ...result.answers,
    agent_statement: { type: 'choice', choice: 'part_2', confidence: 0.99 },
    part_2: { type: 'choice', choice: 'assertion', confidence: 0.99 } } })
  const judgment = await judgeMemoryWrite({ ...input, literalAgentStatement: true, currentMessage: message,
    sourceQuote: message, entryValue: message })
  expect(judgment.agentStatement).toBeUndefined()
})

it.each([
  ['The gate opens at eight. Except on holidays.', ['assertion', 'qualification']],
  ['Only in summer: The gate opens at eight.\n  Except on holidays.', ['qualification', 'assertion', 'qualification']],
] as const)('retains the complete multipart statement verbatim: %s', async (claim, roles) => {
  const opening = 'Remember this: '
  const message = opening + claim + ' Reply briefly.'
  const result = completed()
  native.mockResolvedValue({ ...result, answers: { ...result.answers,
    ...partAnswers(['save_request', ...roles, 'reply_request']) } })
  const judgment = await judgeMemoryWrite({ ...input, literalAgentStatement: true, currentMessage: message,
    sourceQuote: message, entryValue: message })
  expect(native).toHaveBeenCalledOnce()
  expect(Object.keys(native.mock.calls[0]![0].questions).filter(k => k.startsWith('part_'))).toHaveLength(roles.length + 2)
  expect(judgment.agentStatement).toEqual({ start: opening.length, end: opening.length + claim.length, quote: claim })
})
