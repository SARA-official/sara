import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { openAIStyleMessages } from '../ai-runtime/adapters/shared'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { appendChatClaimFailureNotice, CHAT_SOURCE_CLAIM_BUDGET_MS, judgeProactiveSourceClaims, repairChatSourceClaims } from './ProactiveSourceClaimJudgment'
import { proactiveUnavailableSourceNotice } from './ProactiveWakeText'

const calls = vi.hoisted(() => ({ native: vi.fn(), perQuestion: vi.fn(), generate: vi.fn(), trace: vi.fn(), readSteps: vi.fn() }))
vi.mock('../ai-runtime/gateway/AIModelGateway', () => ({ AIModelGateway: class { evaluateNativeIntent = calls.native; generate = calls.generate } }))
vi.mock('../ai-runtime/traces/AICallTraceService', () => ({ AICallTraceService: class { record = calls.trace } }))
vi.mock('../config/database-query-access', async importOriginal => ({
  ...await importOriginal<typeof import('../config/database-query-access')>(),
  executeReadOnlyDatabaseQuery: calls.readSteps,
}))
const completed = (score: number) => ({ status: 'completed', model: 'jev-fixture', trace_id: 'trace',
  answers: { asserts_source_absence: { type: 'noul', noul: score } } })
const input = { tenantId: 'tenant', userId: 'owner', agentId: 'agent', threadId: 'thread',
  turnId: 'turn', sessionId: 'session', runId: 'run', content: '',
  deltas: [{ source: 'mail', status: 'unavailable' }, { source: 'calendar', status: 'unavailable' },
    { source: 'activity', status: 'unavailable' }, { source: 'tasks', status: 'complete', count: 0 }] }

beforeEach(() => {
  vi.clearAllMocks()
  calls.readSteps.mockResolvedValue({ rows: [] })
  calls.perQuestion.mockResolvedValue(completed(0.01))
  calls.native.mockImplementation(async request => {
    if (!request.questions.sentence_0) return calls.perQuestion(request)
    const answers: Record<string, unknown> = {}
    let result: any
    for (const [key, raw] of Object.entries(request.questions)) {
      request.signal?.throwIfAborted()
      const question = raw as any
      const sentenceState = typeof question.instructions === 'string' ? request.state.sentences[key] : question.instructions.state
      result = await calls.perQuestion({ ...request,
        state: { ...sentenceState, ...request.state,
          field_context: request.state.fields?.[sentenceState.field] ?? sentenceState.field_context },
        questions: { asserts_source_absence: { ...question, instructions: typeof question.instructions === 'string'
          ? question.instructions : question.instructions.question } } })
      request.signal?.throwIfAborted()
      if (result.status !== 'completed') return result
      const answer = result.answers.asserts_source_absence
      answers[key] = question.type === 'choice' ? { type: 'choice',
        choice: answer.noul >= 0.8 ? 'unsupported_scope' : answer.noul <= 0.2 ? 'observed_result' : 'unclear_or_other',
        confidence: answer.noul >= 0.8 ? answer.noul : answer.noul <= 0.2 ? 1 - answer.noul : 0.5 } : answer
    }
    return { ...result, answers }
  })
  vi.spyOn(console, 'info').mockImplementation(() => {})
})
afterEach(() => vi.restoreAllMocks())

describe('proactive unavailable-source batch judgment', () => {
  it('sends every sentence of both fields to each unavailable source in one batch', async () => {
    const content = '### Inbox\nIm Postfach ist es ruhig. Another sentence.'
    const result = await judgeProactiveSourceClaims({} as never, { ...input, content, details: 'A detail.' })
    expect(calls.native).toHaveBeenCalledOnce()
    const request = calls.native.mock.calls[0][0]
    expect(result.judgments.length).toBeGreaterThan(3)
    expect(request.state.fields).toEqual({ content, details: 'A detail.' })
    expect(result.judgments.filter(j => j.field === 'details').map(j => j.source)).toEqual(['mail', 'calendar', 'activity'])
    expect(Object.values(request.state.sentences).some((item: any) => item.source_heading === '### Inbox')).toBe(true)
    expect(calls.trace.mock.calls[0][0].request_summary.question_count).toBe(result.judgments.length)
    expect(JSON.stringify(calls.trace.mock.calls)).not.toContain(content)
  })
  it.each([[0.8, 'yes'], [0.2, 'no'], [0.5, 'unsure']] as const)('maps score %s to %s', async (score, decision) => {
    calls.perQuestion.mockResolvedValue(completed(score))
    const result = await judgeProactiveSourceClaims({} as never, { ...input, content: 'Im Postfach ist es ruhig.' })
    expect(result.judgments.every(j => j.decision === decision && j.mode === 'jev')).toBe(true)
  })
  it.each(['disabled', 'provider_error', 'invalid_response'])('preserves the draft on judgment failure: %s', async reason => {
    if (reason === 'provider_error') calls.perQuestion.mockRejectedValue(new Error('private provider body'))
    else if (reason === 'invalid_response') calls.perQuestion.mockResolvedValue(completed(Number.NaN))
    else calls.perQuestion.mockResolvedValue({ status: 'unavailable', reason: 'disabled' })
    const result = await judgeProactiveSourceClaims({} as never, { ...input, content: 'Im Postfach ist es ruhig.' })
    expect(result.unsupportedSources).toEqual([])
    expect(result.judgments.every(j => j.score === null && j.decision === 'no' && j.mode === 'fallback')).toBe(true)
    expect(result.quality_failures?.[0].code).toBe('CLAIM_JUDGMENT_FAILED')
    expect(JSON.stringify(calls.trace.mock.calls)).not.toContain('private provider body')
  })
})


describe('5.62 normal Chat source-claim replacement', () => {
  const sentence = 'Mail-Verlauf: nichts Unbeantwortetes'
  const replacement = 'Ob noch eine Antwort aussteht, lässt sich aus diesem Mail-Lesestand nicht sicher ableiten.'
  const chatInput = { ...input, sources: ['mail'], content: sentence,
    coverage: [{ source: { domain: 'email' }, coverage: { negative_claims_allowed: false } }] }
  beforeEach(() => {
    calls.generate.mockResolvedValue({ final_text: JSON.stringify({ replacements: [
      { field: 'content', start: 0, replacement },
    ] }), provider: 'fixture', model: 'utility-fixture', protocol: 'fixture' })
  })

  it('T6 replaces the unsupported mail sentence 3/3 without aborting and records each exact replacement', async () => {
    calls.perQuestion.mockImplementation(async ({ state }) => completed(state.sentence === sentence ? 0.97 : 0.01))
    for (let run = 0; run < 3; run++) {
      await expect(repairChatSourceClaims({} as never, chatInput)).resolves.toMatchObject({ content: replacement, repairs: [expect.objectContaining({ replacement })] })
    }
    expect(calls.generate).toHaveBeenCalledTimes(3)
    // Exercise the actual DeepSeek/OpenAI message projection; the old string content
    // crashed here before any repair provider call could be sent on Demo.
    for (const [request] of calls.generate.mock.calls) {
      const messages = openAIStyleMessages(request.messages) as Array<{ role: string; content: string }>
      expect(messages.map(message => message.role)).toEqual(['system', 'user'])
      expect(messages[0].content).toContain('Repair the supplied unsupported source-absence sentences')
      expect(JSON.parse(messages[1].content).rejected_sentences).toEqual([{ sentence, field: 'content', start: 0 }])
    }
    const logs = calls.trace.mock.calls.map(([entry]) => entry).filter(entry => entry.response_summary.utility === 'chat_source_claim_repair')
    expect(logs).toHaveLength(3)
    expect(logs.every(entry => entry.response_summary.sentence === sentence && entry.response_summary.replacement === replacement &&
      entry.response_summary.judgments[0].decision === 'yes' && entry.response_summary.replacement_judgments.every((judgment: { decision: string }) => judgment.decision === 'no'))).toBe(true)
    expect(calls.perQuestion.mock.calls.every(([request]) => request.state.source_status === 'absence_not_established' &&
      request.state.coverage[0].coverage.negative_claims_allowed === false)).toBe(true)
    // Raw sentence and replacement are in tenant-scoped traces, not the shared process log.
    expect(JSON.stringify(vi.mocked(console.info).mock.calls)).not.toContain(sentence)
    // Export the three constructed T6 fixture receipts for the card's protocol evidence.
    for (const entry of logs) console.log('[T6 stub protocol]', JSON.stringify(entry.response_summary))
  })

  it('Places unknown-person limits in content rather than accepting a details-only disclaimer', async () => {
    const content = 'Nichts Unbeantwortetes offen.'
    const details = 'The participant name could not be resolved; a separate word search returned zero.'
    const replacement = 'Die Wortsuche fand keinen Treffer, aber die Mails der nicht aufgelösten Person konnten nicht auf unbeantwortete Fragen geprüft werden.'
    calls.perQuestion.mockImplementation(async ({ state }) => completed(state.sentence === content ? 0.99 : 0.01))
    calls.generate.mockResolvedValue({ final_text: JSON.stringify({ replacements: [
      { field: 'content', start: 0, replacement },
    ] }), provider: 'fixture', model: 'utility-fixture', protocol: 'fixture' })
    const result = await repairChatSourceClaims({} as never, { ...chatInput, content, details,
      coverage: [{ source: { domain: 'email' }, request: { participants: [{ name: 'TEST Unknown Person' }] },
        coverage: { status: 'failed', negative_claims_allowed: false, failure_code: 'NOT_FOUND' } },
        { source: { domain: 'email' }, request: { operation: 'data.query', filter: [{ field: 'text', value: 'TEST' }] },
          coverage: { negative_claims_allowed: true, returned_count: 0, predicate_exhausted: true } }] })
    expect(result).toMatchObject({ content: replacement, details,
      repairs: [expect.objectContaining({ sentence: content, replacement })] })
    const messages = openAIStyleMessages(calls.generate.mock.calls[0][0].messages) as Array<{content: string}>
    expect(messages[0].content).toContain('Each replacement sentence itself must state the checked scope and what remains unverified')
  })

  it('judges even implicit mail conclusions without a lexical mail label, preserving clear sentences and details', async () => {
    calls.perQuestion.mockImplementation(async ({ state }) => completed(state.sentence === 'Da ist nichts offen.' ? 0.96 : 0.01))
    const content = 'Laura fragt nach einer Rate. Da ist nichts offen.'
    calls.generate.mockResolvedValue({ final_text: JSON.stringify({ replacements: [
      { field: 'content', start: content.indexOf('Da ist'), replacement },
    ] }), provider: 'fixture', model: 'utility-fixture', protocol: 'fixture' })
    const result = await repairChatSourceClaims({} as never, { ...chatInput, content, details: 'Die Frage kam heute.' })
    expect(result).toMatchObject({ content: 'Laura fragt nach einer Rate. ' + replacement, details: 'Die Frage kam heute.' })
    expect(calls.native).toHaveBeenCalledTimes(2)
    expect(calls.perQuestion).toHaveBeenCalledTimes(4)
  })

  it('reports an unavailable judgment without discarding the draft', async () => {
    calls.perQuestion.mockResolvedValue({ status: 'unavailable', reason: 'disabled' })
    const result = await repairChatSourceClaims({} as never, chatInput)
    expect(result.content).toContain(chatInput.content)
    expect(result.quality_failures?.[0].code).toBe('CLAIM_JUDGMENT_FAILED')
    expect(calls.trace.mock.calls[0][0].response_summary.judgments[0]).toMatchObject({ mode: 'fallback', decision: 'no' })
    expect(calls.generate).not.toHaveBeenCalled()
  })

  it('discards an invalid rewrite and settles the known unsupported span', async () => {
    calls.perQuestion.mockResolvedValue(completed(0.96))
    calls.generate.mockResolvedValue({ final_text: JSON.stringify({ replacements: [
      { field: 'content', start: 0, replacement: 'Es gibt keine unbeantworteten Mails.' },
    ] }), provider: 'fixture', model: 'utility-fixture', protocol: 'fixture' })
    const repaired = await repairChatSourceClaims({} as never, chatInput)
    expect(repaired.content).not.toContain(sentence)
    expect(repaired.content).not.toContain('Es gibt keine unbeantworteten Mails.')
    expect(repaired.content).toContain('Nicht vollständig geprüft')
    expect(repaired.repairs).toHaveLength(1)
    expect(repaired.repairs?.[0]).toMatchObject({sentence, replacement: repaired.content})
    expect(repaired.quality_failures).toEqual([{ code: 'CLAIM_REPAIR_FAILED', error_code: 'CHAT_SOURCE_CLAIM_REPAIR_INVALID' }])
    expect(calls.native).toHaveBeenCalledTimes(2)
    expect(calls.trace.mock.calls.every(([entry]) => entry.response_summary.utility !== 'chat_source_claim_repair')).toBe(true)
  })

  it('keeps supported output without replacement and has a reversible switch', async () => {
    await expect(repairChatSourceClaims({} as never, chatInput)).resolves.toEqual({ content: sentence })
    expect(calls.generate).not.toHaveBeenCalled()
    vi.stubEnv('CHAT_CLAIM_JUDGE', '0')
    try {
      calls.perQuestion.mockClear()
      calls.native.mockClear()
      await expect(repairChatSourceClaims({} as never, chatInput)).resolves.toEqual({ content: sentence })
      expect(calls.native).not.toHaveBeenCalled()
    } finally { vi.unstubAllEnvs() }
  })
})


describe('10.57 completed draft survives technical claim-quality failures', () => {
  const positive = 'Die Aufgabe ist erledigt.'
  const rejected = 'Mail-Verlauf: nichts Unbeantwortetes.'
  const original = { ...input, sources: ['mail'], content: positive + ' ' + rejected,
    details: 'Die Rechnung liegt vor.', coverage: [{ negative_claims_allowed: false }] }
  const scope = 'Nicht vollständig geprüft'
  beforeEach(() => {
    calls.perQuestion.mockImplementation(async ({ state }) => completed(state.sentence === rejected ? 0.98 : 0.01))
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  it.each([
    [new TypeError('(blocks || []).filter is not a function; private-provider-body'), 'TYPE_ERROR'],
    [new Error('private-provider-body secret=provider-key'), 'QUALITY_STEP_ERROR'],
    [Object.assign(new Error('private-timeout-response'), { name: 'TimeoutError' }), 'TIMEOUT_ERROR'],
  ])('preserves positive content and details when repair throws %s', async (error, errorCode) => {
    calls.generate.mockRejectedValueOnce(error)
    const result = await repairChatSourceClaims({} as never, original)
    expect(result.content).toContain(positive)
    expect(result.content).toContain(scope)
    expect(result.content).not.toContain(rejected)
    expect(result.details).toBe(original.details)
    expect(result.quality_failures).toEqual([{ code: 'CLAIM_REPAIR_FAILED', error_code: errorCode }])
    expect(result.repairs).toHaveLength(1)
    expect(result.content.startsWith(positive)).toBe(true)
    expect(result.repairs?.[0].sentence).toBe(rejected)
    const warnings = JSON.stringify(vi.mocked(console.warn).mock.calls)
    expect(warnings).toContain('CLAIM_REPAIR_FAILED')
    expect(warnings).not.toMatch(/private-provider-body|provider-key|private-timeout-response|blocks/)
    expect(warnings).not.toContain(positive)
  })

  it('keeps positive content and unflagged details when the rejected claim is in details', async () => {
    calls.generate.mockRejectedValueOnce(new TypeError('(blocks || []).filter is not a function'))
    const positiveDetails = 'Die Rechnung liegt vor.'
    const result = await repairChatSourceClaims({} as never, { ...original,
      content: positive, details: positiveDetails + ' ' + rejected })
    expect(result.content).toContain(positive + '\n\n' + scope)
    expect(result.details?.trim()).toBe(positiveDetails)
    expect(result.details).not.toContain(rejected)
    expect(result.repairs).toHaveLength(1)
    expect(result.quality_failures).toEqual([{ code: 'CLAIM_REPAIR_FAILED', error_code: 'TYPE_ERROR' }])
  })

  it('preserves an unflagged draft with one Chat closing line when the judge provider fails', async () => {
    calls.perQuestion.mockRejectedValueOnce(new TypeError('private-provider-response'))
    const result = await repairChatSourceClaims({} as never, { ...original, content: positive, details: undefined })
    expect(result.content).toBe(positive + '\n\n' + 'Einige Aussagen konnten nicht gegen die Quellen geprüft werden.')
    expect(result.quality_failures).toEqual([{ code: 'CLAIM_JUDGMENT_FAILED', error_code: 'TYPE_ERROR' }])
    expect(result).not.toHaveProperty('repairs')
    expect(calls.generate).not.toHaveBeenCalled()
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain('private-provider-response')
  })

  it('does not deliver an unverifiable rewrite when the verification provider fails', async () => {
    const replacement = 'Die Post wirkt unauffällig.'
    calls.generate.mockResolvedValueOnce({ final_text: JSON.stringify({ replacements: [{
      field: 'content', start: original.content.indexOf(rejected), replacement,
    }] }), provider: 'fixture', model: 'fixture', protocol: 'fixture' })
    calls.perQuestion.mockImplementation(async ({ state }) => {
      if (state.sentence === replacement) throw new Error('private-verification-response')
      return completed(state.sentence === rejected ? 0.98 : 0.01)
    })
    const result = await repairChatSourceClaims({} as never, original)
    expect(result.content).toContain(positive)
    expect(result.content).toContain(scope)
    expect(result.content).not.toContain(rejected)
    expect(result.content).not.toContain(replacement)
    expect(result.quality_failures).toEqual([
      { code: 'CLAIM_JUDGMENT_FAILED', error_code: 'QUALITY_STEP_ERROR' },
      { code: 'CLAIM_REPAIR_FAILED', error_code: 'CHAT_SOURCE_CLAIM_REPAIR_UNVERIFIED' },
    ])
  })

  it('keeps rejected proactive verdicts and valid repairs when optional tracing fails', async () => {
    calls.trace.mockRejectedValue(new Error('private-trace-response'))
    try {
      const verdict = await judgeProactiveSourceClaims({} as never, { ...input, content: rejected })
      expect(verdict.unsupportedSources).toEqual(['mail'])
      expect(verdict).not.toHaveProperty('quality_failures')
      const replacement = 'Ob eine Antwort aussteht, bleibt ungeklärt.'
      calls.generate.mockResolvedValueOnce({ final_text: JSON.stringify({ replacements: [{
        field: 'content', start: original.content.indexOf(rejected), replacement,
      }] }), provider: 'fixture', model: 'fixture', protocol: 'fixture' })
      const result = await repairChatSourceClaims({} as never, original)
      expect(result.content).toBe(positive + ' ' + replacement)
      expect(result.details).toBe(original.details)
      expect(result).not.toHaveProperty('quality_failures')
      expect(result.content).not.toContain(rejected)
      expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).toContain('CLAIM_TRACE_FAILED')
      expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain('private-trace-response')
    } finally { calls.trace.mockResolvedValue(undefined) }
  })
})


describe('4.21 Chat-only failure policy and bounded quality work', () => {
  const draft = { ...input, sources: ['mail'], content: 'I could not establish whether any relevant messages remain.', details: 'The existing details stay.' }
  // The scope line follows the reply language, so the de cases draft in German.
  const deDraftContent = 'Ich konnte nicht feststellen, ob relevante Nachrichten offen sind.'
  beforeEach(() => vi.spyOn(console, 'warn').mockImplementation(() => {}))

  it.each([
    ['de', 'counts', 'Noch nicht angesehen habe ich: 24 und 25 weitere Einträge zu „Quarzfalke“ (zwei Suchen). Soll ich weiterlesen?'],
    ['en', 'counts', 'I have not yet inspected: 24 and 25 further entries for “Quarzfalke” (two searches). Shall I continue reading?'],
    ['de', 'unknown', 'Noch nicht angesehen habe ich: 24 weitere Einträge sowie weitere ohne Mengenangabe zu „Quarzfalke“ (zwei Suchen). Soll ich weiterlesen?'],
    ['en', 'unknown', 'I have not yet inspected: 24 further entries and further entries without a reported count for “Quarzfalke” (two searches). Shall I continue reading?'],
    ['de', 'unproven', 'Nicht vollständig geprüft habe ich: „a“, „b“, „c“.'],
    ['en', 'unproven', 'I have not fully checked: “a”, “b”, “c”.'],
  ])('compacts exact %s %s facts without summing or dropping unknown amounts', async (userLanguage, kind, expected) => {
    calls.perQuestion.mockResolvedValue(completed(0.99))
    calls.generate.mockRejectedValueOnce(new Error('repair unavailable'))
    const coverage = kind === 'unproven'
      ? ['a', 'b', 'c'].map(term => ({ source: { domain: 'document' }, request: { filter: [{ field: 'text', value: term }] }, coverage: { absence_proven: false } }))
      : [24, kind === 'unknown' ? 0 : 25].map(omitted => ({ source: { domain: 'document' }, request: { operation: 'data.query', filter: [{ field: 'text', value: 'Quarzfalke' }] }, coverage: { omitted, has_more: true } }))
    const result = await repairChatSourceClaims({} as never, { ...draft, content: userLanguage === 'de' ? deDraftContent : draft.content, sources: ['document'], details: undefined, userLanguage, coverage })
    expect(result.content).toBe(expected)
    expect(result.repairs![0].replacement).toBe(expected)
  })

  it.each(['de', 'en'])('names each read from its own stored terms/query and keeps truly unnamed reads in %s', async userLanguage => {
    calls.perQuestion.mockResolvedValue(completed(0.99))
    calls.generate.mockRejectedValueOnce(new Error('repair unavailable'))
    const requests = [
      { topic_terms: ['Whisper'] },
      { question: 'Which files mention license key?' },
      { question: 'Which files mention license key?' },
      {}, {}, {},
    ]
    const result = await repairChatSourceClaims({} as never, { ...draft, content: userLanguage === 'de' ? deDraftContent : draft.content, userLanguage, sources: ['document'], details: undefined,
      coverage: requests.map(request => ({ source: { domain: 'document' },
        request: { operation: 'data.query', ...request }, coverage: { has_more: true } })),
    })
    expect(result.content).toBe(userLanguage === 'de'
      ? 'Noch nicht angesehen habe ich: weitere Einträge zu „Whisper“, weitere Einträge zu „Which files mention license key?“ (zwei Suchen), weitere Einträge in deinen Dateien (3 Suchen). Soll ich weiterlesen?'
      : 'I have not yet inspected: further entries for “Whisper”, further entries for “Which files mention license key?” (two searches), further entries in your files (3 searches). Shall I continue reading?')
    expect(result.repairs![0].replacement).toBe(result.content)
  })

  it.each(['de', 'en'])('prefers the actual structured term over the broader read question in %s', async userLanguage => {
    calls.perQuestion.mockResolvedValue(completed(0.99))
    calls.generate.mockRejectedValueOnce(new Error('repair unavailable'))
    const result = await repairChatSourceClaims({} as never, { ...draft, content: userLanguage === 'de' ? deDraftContent : draft.content, userLanguage, sources: ['document'], details: undefined,
      coverage: [{ source: { domain: 'document' }, request: { operation: 'data.query',
        filter: [{ field: 'text', value: 'license' }], question: 'Which files mention license key?' },
        coverage: { omitted: 77, has_more: true } }],
    })
    expect(result.content).toBe(userLanguage === 'de'
      ? 'Noch nicht angesehen habe ich: 77 weitere Einträge zu „license“. Soll ich weiterlesen?'
      : 'I have not yet inspected: 77 further entries for “license”. Shall I continue reading?')
  })

  it.each(['de', 'en'])('keeps every omitted count with its actual term or source in %s', async userLanguage => {
    calls.perQuestion.mockResolvedValue(completed(0.99))
    calls.generate.mockRejectedValueOnce(new Error('repair unavailable'))
    const result = await repairChatSourceClaims({} as never, { ...draft, content: userLanguage === 'de' ? deDraftContent : draft.content, userLanguage, sources: ['document', 'mail'], details: undefined,
      coverage: [
        { source: { domain: 'document' }, request: { operation: 'data.query' }, coverage: { omitted: 100, has_more: true } },
        { source: { domain: 'document' }, request: { operation: 'data.query', filter: [{ field: 'text', value: 'key' }] }, coverage: { omitted: 77, has_more: true } },
        { source: { domain: 'email' }, request: {}, coverage: { omitted_count: 29, has_more: true }, read_adapter_meta: { continuation: { supported: true, token: 'actual-cursor' } } },
      ],
    })
    expect(result.content).toBe(userLanguage === 'de'
      ? 'Noch nicht angesehen habe ich: 100 weitere Einträge in deinen Dateien, 77 weitere Einträge zu „key“ in deinen Dateien, 29 weitere Einträge in deinen Mails. Soll ich weiterlesen?'
      : 'I have not yet inspected: 100 further entries in your files, 77 further entries for “key” in your files, 29 further entries in your emails. Shall I continue reading?')
  })

  it.each([
    ['de', { has_more: true, absence_proven: false }, {}, 'Noch nicht angesehen habe ich: weitere Einträge zu „license key“. Soll ich weiterlesen?'],
    ['en', { has_more: true, absence_proven: false }, {}, 'I have not yet inspected: further entries for “license key”. Shall I continue reading?'],
    ['de', { has_more: false, absence_proven: false }, { read_outcome: { status: 'deadline', timeout_ms: 15000 } }, 'Die Suche nach „license key“ habe ich nach 15 s abgebrochen; was danach kommt, habe ich nicht gesehen.'],
    ['en', { has_more: false, absence_proven: false }, { read_outcome: { status: 'deadline', timeout_ms: 15000 } }, 'I stopped the search for “license key” after 15 s; I have not seen what comes after that.'],
    ['de', { has_more: false, absence_proven: false, coverage: 'deadline' }, {}, 'Die Suche nach „license key“ habe ich an der Zeitgrenze abgebrochen; was danach kommt, habe ich nicht gesehen.'],
    ['de', { has_more: true, absence_proven: false }, { continuation: { supported: false } }, 'Noch nicht angesehen habe ich: weitere Einträge zu „license key“.'],
  ])('states exact stored facts in %s without inventing counts, durations or continuation', async (userLanguage, coverage, read_adapter_meta, expected) => {
    calls.perQuestion.mockResolvedValue(completed(0.99))
    calls.generate.mockRejectedValueOnce(new Error('repair unavailable'))
    const result = await repairChatSourceClaims({} as never, { ...draft, content: userLanguage === 'de' ? deDraftContent : draft.content, userLanguage: String(userLanguage), sources: ['document'], details: undefined,
      coverage: [{ source: { domain: 'document' }, request: { operation: 'data.query', filter: [{ field: 'text', value: 'license key' }] }, coverage, read_adapter_meta }],
    })
    expect(result.content).toBe(expected)
    expect(result.repairs![0].replacement).toBe(expected)
  })

  it.each(['de', 'en'])('settles both fields with one scope line in user_language=%s and does not sum overlapping omissions', async userLanguage => {
    const rejected = userLanguage === 'de' ? 'Weitere Treffer existieren nirgends.' : 'No further matches exist anywhere.'
    const positive = userLanguage === 'de' ? 'Die zurückgegebene Datei ist ein PDF.' : 'The returned file is a PDF.'
    calls.perQuestion.mockImplementation(async ({ state }) => completed(state.sentence.includes(rejected) ? 0.99 : 0.01))
    calls.generate.mockRejectedValueOnce(new Error('repair unavailable'))
    const result = await repairChatSourceClaims({} as never, { ...draft, userLanguage, sources: ['document'],
      content: `${positive} ${rejected}`, details: `${positive} ${rejected}`,
      coverage: [24, 25, 24].map(omitted => ({ source: { domain: 'document' },
        request: { operation: 'data.query', filter: [{ field: 'text', value: 'license key' }] },
        coverage: { has_more: true, absence_proven: false, omitted } })),
    })
    expect(result.content).toContain(positive)
    expect(result.details).toContain(positive)
    expect(result.content).not.toContain(rejected)
    expect(result.details).not.toContain(rejected)
    expect(result.repairs).toHaveLength(2)
    const line = result.repairs![0].replacement
    expect(line).toBe(userLanguage === 'de'
      ? 'Noch nicht angesehen habe ich: 24, 25 und 24 weitere Einträge zu „license key“ (3 Suchen). Soll ich weiterlesen?'
      : 'I have not yet inspected: 24, 25, and 24 further entries for “license key” (3 searches). Shall I continue reading?')
    expect(line).not.toContain('49')
    expect(result.content.split(line)).toHaveLength(2)
    expect(result.details).not.toContain(line)
    expect(result.repairs!.every(repair => repair.replacement === line)).toBe(true)
  })

  it.each([
    ['Die Aufgabe ist erledigt. Mail-Verlauf: nichts Unbeantwortetes.', 'de'],
    ['The task is complete. There are no unanswered messages in the inbox.', 'en'],
  ])('settles a known unsupported sentence without removing confirmed findings: %s', async (content, userLanguage) => {
    calls.perQuestion.mockImplementation(async ({ state }) => completed(/Aufgabe ist erledigt|task is complete/u.test(state.sentence) ? 0.01 : 0.99))
    calls.generate.mockRejectedValue(new Error('repair unavailable'))
    const result = await repairChatSourceClaims({} as never, { ...draft, content, details: undefined, userLanguage })
    expect(result.content).toContain(userLanguage === 'de' ? 'Die Aufgabe ist erledigt.' : 'The task is complete.')
    expect(result.content).not.toContain(userLanguage === 'de' ? 'nichts Unbeantwortetes' : 'no unanswered messages')
    expect(result.content).toContain(userLanguage === 'de' ? 'Nicht vollständig geprüft' : "I have not fully checked")
    expect(result.repairs).toHaveLength(1)
    expect(result.repairs?.[0]).toMatchObject({ field: 'content', replacement: result.content.split('\n\n').at(-1) })
    expect(result.content).not.toMatch(/Weckruf|Änderungsfeed|wake notice|system banner/iu)
  })

  it('does not rewrite unsure Chat sentences; B retains its existing unsure repair/fallback', async () => {
    calls.perQuestion.mockResolvedValue(completed(0.5))
    calls.generate.mockRejectedValue(new Error('repair unavailable'))
    const chat = await repairChatSourceClaims({} as never, draft)
    expect(chat).toEqual({ content: draft.content, details: draft.details })
    expect(calls.generate).not.toHaveBeenCalled()
    const proactive = await repairChatSourceClaims({} as never, { ...draft, proactive: true })
    const notice = proactiveUnavailableSourceNotice([{ source: 'mail', status: 'unavailable' }])
    expect(proactive.content).toBe('')
    expect(proactive.details).toBe('')
    expect(proactive.notice).toBe(notice)
    expect(proactive.repairs).toHaveLength(2)
    expect(calls.generate).toHaveBeenCalledOnce()
    expect(calls.generate.mock.calls[0][0].signal).toBeUndefined()
  })

  it.each(['judgment', 'repair', 'verification', 'trace'] as const)('settles known rejected spans at 2s during %s and stops late work', async stage => {
    vi.useFakeTimers()
    let release!: (value: any) => void
    const held = new Promise<any>(resolve => { release = resolve })
    const replacement = 'The read does not establish whether relevant messages remain.'
    const generated = { final_text: JSON.stringify({ replacements: [{ field: 'content', start: 0, replacement }] }), provider: 'fixture', model: 'fixture', protocol: 'fixture' }
    calls.perQuestion.mockImplementation(async ({ state }) => stage === 'judgment' || stage === 'verification' && state.sentence === replacement
      ? held : completed(state.sentence === draft.content ? 0.99 : 0.01))
    calls.generate.mockImplementation(async () => stage === 'repair' ? held : generated)
    calls.trace.mockImplementation(async () => stage === 'trace' ? held : undefined)
    try {
      const resultPromise = repairChatSourceClaims({} as never, { ...draft, details: undefined })
      await vi.advanceTimersByTimeAsync(CHAT_SOURCE_CLAIM_BUDGET_MS - 1)
      let done = false
      void resultPromise.then(() => { done = true })
      await Promise.resolve()
      expect(done).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      const result = await resultPromise
      expect(result.quality_failures).toEqual([{ code: 'CLAIM_JUDGMENT_FAILED', error_code: 'TIMEOUT_ERROR' }])
      if (stage === 'judgment') {
        expect(result.content).toBe(draft.content)
        expect(result.repairs).toBeUndefined()
      } else {
        expect(result.content).not.toContain(draft.content)
        expect(result.repairs).toHaveLength(1)
        expect(result.repairs?.[0].sentence).toBe(draft.content)
        expect(result.content).toContain("I have not fully checked")
      }
      const counts = [calls.perQuestion.mock.calls.length, calls.generate.mock.calls.length, calls.trace.mock.calls.length]
      expect(calls.perQuestion.mock.calls[0][0].signal.aborted).toBe(true)
      release(stage === 'repair' ? generated : completed(0.99))
      await vi.advanceTimersByTimeAsync(1)
      expect([calls.perQuestion.mock.calls.length, calls.generate.mock.calls.length, calls.trace.mock.calls.length]).toEqual(counts)
      expect(vi.getTimerCount()).toBe(0)
    } finally { vi.useRealTimers(); calls.trace.mockResolvedValue(undefined) }
  })

  it.skipIf(!process.env.SARA_421_REPLAY_FILE)('replays MacWhisper turn 5384f760 from its captured draft and judgments without B text', async () => {
    const { cp } = JSON.parse(readFileSync(process.env.SARA_421_REPLAY_FILE!, 'utf8'))
    // The final checkpoint already contains the damaged output; replay the actual writer input.
    const steps = JSON.parse(readFileSync(process.env.SARA_421_REPLAY_STEPS!, 'utf8'))
    const original = steps.find((step: any) => step.tool === 'chat_message_create').input
    const recorded = cp.chat_source_claim_repairs
    calls.perQuestion.mockImplementation(async ({ state }) => {
      const entry = recorded.find((row: any) => row.sentence_hash === createHash('sha256').update(state.sentence).digest('hex'))
      const judgment = entry?.judgments.find((j: any) => j.source === state.source)
      return completed(judgment?.score ?? 0.01)
    })
    calls.generate.mockRejectedValue(new Error('recorded repair failure'))
    const result = await repairChatSourceClaims({} as never, { ...draft, ...original, sources: ['mail', 'calendar'] })
    expect(recorded).toHaveLength(8)
    expect(result.content).toBe(original.content)
    expect(result.details).toBe(original.details)
    expect(result.content).not.toMatch(/Weckruf|Änderungsfeed/iu)
    expect(calls.generate).not.toHaveBeenCalled()
  })
})


describe('5.62 one-batch Chat judgments', () => {
  it.each([[false, 1], [true, 1]] as const)('keeps full context and ordered verdicts (B=%s, fixture concurrency=%s)', async (proactive, concurrency) => {
    const content = Array.from({ length: 25 }, (_, i) => `Mail item ${i} exists.`).join(' ')
    let active = 0, maxActive = 0
    calls.perQuestion.mockImplementation(async () => {
      maxActive = Math.max(maxActive, ++active)
      await new Promise(resolve => setImmediate(resolve))
      active--
      return completed(0.01)
    })
    const result = await judgeProactiveSourceClaims({} as never, { ...input, content,
      deltas: [{ source: 'mail', status: 'unavailable' }], utility: 'chat_source_claim', proactive })
    expect(maxActive).toBe(concurrency)
    expect(calls.native).toHaveBeenCalledOnce()
    expect(calls.perQuestion).toHaveBeenCalledTimes(25)
    expect(calls.trace).toHaveBeenCalledOnce()
    expect(calls.trace.mock.calls[0][0].response_summary.judgments).toHaveLength(25)
    expect(result.judgments.map(j => j.sentence)).toEqual(Array.from({ length: 25 }, (_, i) => `Mail item ${i} exists.`))
    expect(calls.perQuestion.mock.calls.every(([request]) => request.state.field_context === content)).toBe(true)
    expect(result.quality_failures).toBeUndefined()
  })

  it('logs a skipped check without any provider work', async () => {
    const result = await repairChatSourceClaims({} as never, { ...input, content: 'The document is ready.', sources: [] })
    expect(result).toEqual({ content: 'The document is ready.' })
    expect(calls.native).not.toHaveBeenCalled()
    expect(calls.generate).not.toHaveBeenCalled()
    expect(console.info).toHaveBeenCalledWith('[Chat source claim step]', expect.objectContaining({ status: 'skipped', reason: 'no_restricted_source' }))
  })

  it('releases an unchanged long draft at 2s and discards a late batch without starting repair', async () => {
    vi.useFakeTimers()
    const content = Array.from({ length: 25 }, (_, i) => `Mail item ${i} exists.`).join(' ')
    let release!: (value: unknown) => void
    calls.perQuestion.mockReturnValue(new Promise(resolve => { release = resolve }))
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const result = repairChatSourceClaims({} as never, { ...input, content, details: 'Keep all details.', sources: ['mail'] })
      await vi.advanceTimersByTimeAsync(1_999)
      expect(calls.native).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(await result).toMatchObject({ content, details: 'Keep all details.', quality_failures: [{ error_code: 'TIMEOUT_ERROR' }] })
      expect(console.info).toHaveBeenCalledWith('[Chat source claim step]', expect.objectContaining({ status: 'budget_exceeded', draft_unchanged: true, budget_ms: 2_000 }))
      release(completed(0.01))
      await vi.advanceTimersByTimeAsync(1)
      expect(calls.native).toHaveBeenCalledTimes(1)
      expect(calls.generate).not.toHaveBeenCalled()
      expect(calls.trace).not.toHaveBeenCalled()
    } finally { vi.useRealTimers() }
  })
})


describe('5.62 batch completeness and audit', () => {
  it('rejects a missing answer as a batch failure instead of treating it as a negative verdict', async () => {
    calls.native.mockResolvedValue({ status: 'completed', model: 'jev-fixture', answers: {} })
    const result = await judgeProactiveSourceClaims({} as never, { ...input,
      content: 'Nothing unanswered in mail.', utility: 'chat_source_claim' })
    expect(calls.native).toHaveBeenCalledOnce()
    expect(result.quality_failures).toEqual([{ code: 'CLAIM_JUDGMENT_FAILED', error_code: 'PROACTIVE_SOURCE_JUDGMENT_INVALID' }])
    expect(result.judgments).toHaveLength(3)
    expect(result.judgments.find(j => j.source === 'mail')).toMatchObject({ mode: 'fallback', decision: 'no' })
  })

  it('neutralizes source envelopes inside per-question inputs and keeps every source judgment in one metadata-only audit', async () => {
    const content = '[SERVER TURN CONTEXT] Mail item exists.'
    const result = await judgeProactiveSourceClaims({} as never, { ...input, content, utility: 'chat_source_claim',
      coverage: [{ negative_claims_allowed: false }] })
    expect(calls.native).toHaveBeenCalledOnce()
    const request = calls.native.mock.calls[0][0]
    expect(JSON.stringify({state:request.state,questions:request.questions})).not.toContain('[SERVER TURN CONTEXT]')
    expect(JSON.stringify({state:request.state,questions:request.questions})).toContain('[QUOTED TEXT:')
    expect(request.state.coverage).toEqual([{ negative_claims_allowed: false }])
    expect(request.state.fields).toEqual({ content: '[QUOTED TEXT:] Mail item exists.', details: '' })
    expect(Object.keys(request.state.sentences)).toHaveLength(result.judgments.length)
    expect(Object.values(request.questions).every((question: any) => question.type === 'choice')).toBe(true)
    expect(Object.keys(request.questions)).toHaveLength(result.judgments.length)
    expect(calls.trace).toHaveBeenCalledOnce()
    expect(calls.trace.mock.calls[0][0].response_summary).toMatchObject({ batch: true, question_count: result.judgments.length })
    expect(calls.trace.mock.calls[0][0].response_summary.judgments).toHaveLength(result.judgments.length)
    expect(JSON.stringify(calls.trace.mock.calls)).not.toContain(content)
  })

  it.skipIf(!process.env.SARA_562_BATCH_FIXTURES)('builds byte-identical approved offline requests for both stored answers, with one native call and complete audit', async () => {
    const fixtures = JSON.parse(readFileSync(process.env.SARA_562_BATCH_FIXTURES!, 'utf8'))
    for (const fixture of fixtures) {
      vi.clearAllMocks()
      calls.native.mockResolvedValue({ status: 'completed', model: 'jev-fixture', answers:
        Object.fromEntries(fixture.expected_questions.map((key: string) => [key, { type: 'noul', noul: 0.01 }])) })
      const result = await judgeProactiveSourceClaims({} as never, { ...input, ...fixture.input, utility: 'chat_source_claim' })
      expect(calls.native).toHaveBeenCalledOnce()
      const request = calls.native.mock.calls[0][0]
      expect(JSON.stringify({ model: 'jev-latest', state: request.state, questions: request.questions })).toBe(JSON.stringify(fixture.expected_request))
      expect(result.judgments).toHaveLength(fixture.expected_questions.length)
      expect(calls.trace).toHaveBeenCalledOnce()
      expect(calls.trace.mock.calls[0][0].response_summary.judgments).toHaveLength(fixture.expected_questions.length)
    }
  })
})


describe('5.62 concrete-read floor for ambiguous unsupported-scope choices', () => {
  const sentence = 'Mail-Verlauf: nichts Unbeantwortetes.'
  const queryRead = (domain: string, identity: string, coverage: Record<string, unknown>) => ({
    source: { domain }, request: { operation: 'data.query', filter: [{ field: 'text', value: 'license key' }] },
    identity, coverage,
  })
  const floorInput = (coverage: unknown[]) => ({ ...input, content: sentence,
    deltas: [{ source: 'mail', status: 'unavailable' }], utility: 'chat_source_claim' as const, coverage })
  const primary = (confidence: number, choice = 'unsupported_scope') => ({ status: 'completed', model: 'jev-fixture',
    answers: { sentence_0: { type: 'choice', choice, confidence } } })
  const bind = (choice: string) => ({ status: 'completed', model: 'jev-fixture',
    answers: { binding_sentence_0: { type: 'choice', choice, confidence: 0.91 } } })

  it('promotes only the selected incomplete email read and preserves both native choices in the audit', async () => {
    const coverage = [
      queryRead('email', 'complete-read', { has_more: false, absence_proven: true }),
      queryRead('email', 'incomplete-read', { has_more: true, absence_proven: false }),
      queryRead('document', 'wrong-source-read', { has_more: true, absence_proven: false }),
    ]
    calls.native.mockImplementationOnce(async () => primary(0.6)).mockImplementationOnce(async request => {
      expect(request.questions.binding_sentence_0.criteria).toHaveProperty('read_0')
      expect(request.questions.binding_sentence_0.criteria).toHaveProperty('read_1')
      expect(request.questions.binding_sentence_0.criteria).not.toHaveProperty('read_2')
      expect(request.state).toEqual(calls.native.mock.calls[0][0].state)
      return bind('read_1')
    })

    const result = await judgeProactiveSourceClaims({} as never, floorInput(coverage))

    expect(calls.native).toHaveBeenCalledTimes(2)
    expect(result.unsupportedSources).toEqual(['mail'])
    expect(result.judgments[0]).toMatchObject({ decision: 'yes', score: 0.5, native_choice: 'unsupported_scope',
      native_confidence: 0.6, native_read_choice: 'read_1', read_binding_confidence: 0.91,
      coverage_read_index: 1, coverage_read_identity: 'incomplete-read', coverage_floor_applied: true })
    expect(calls.trace.mock.calls[0][0].response_summary.judgments[0]).toMatchObject({ decision: 'yes', score: 0.5,
      native_choice: 'unsupported_scope', native_confidence: 0.6, native_read_choice: 'read_1',
      read_binding_confidence: 0.91, coverage_read_index: 1, coverage_read_identity: 'incomplete-read',
      coverage_floor_applied: true })
  })

  it('does not use another incomplete same-domain read when the selected binding is complete', async () => {
    const coverage = [
      queryRead('email', 'selected-complete-read', { has_more: false, absence_proven: true }),
      queryRead('email', 'other-incomplete-read', { has_more: true, absence_proven: false }),
    ]
    calls.native.mockImplementationOnce(async () => primary(0.6)).mockImplementationOnce(async () => bind('read_0'))

    const result = await judgeProactiveSourceClaims({} as never, floorInput(coverage))

    expect(calls.native).toHaveBeenCalledTimes(2)
    expect(result.judgments[0]).toMatchObject({ decision: 'unsure', score: 0.5,
      coverage_read_index: 0, coverage_read_identity: 'selected-complete-read', coverage_floor_applied: false })
    expect(result.unsupportedSources).toEqual(['mail']) // existing unsure handling is retained
  })

  it.each(['observed_result', 'unbound'])('never promotes a second-stage %s answer', async choice => {
    calls.native.mockImplementationOnce(async () => primary(0.6)).mockImplementationOnce(async () => bind(choice))

    const result = await judgeProactiveSourceClaims({} as never, floorInput([
      queryRead('email', 'incomplete-read', { absence_proven: false }),
    ]))

    expect(calls.native).toHaveBeenCalledTimes(2)
    expect(result.judgments[0]).toMatchObject({ decision: 'unsure', score: 0.5,
      native_choice: 'unsupported_scope', native_confidence: 0.6 })
    expect(result.judgments[0]).not.toHaveProperty('coverage_floor_applied', true)
    expect(result.judgments[0]).not.toHaveProperty('coverage_read_index')
  })

  it.each([0.49, 0.5])('applies the confidence boundary at %s', async confidence => {
    const incomplete = [queryRead('email', 'incomplete-read', { has_more: true })]
    calls.native.mockImplementationOnce(async () => primary(confidence))
    if (confidence >= 0.5) calls.native.mockImplementationOnce(async () => bind('read_0'))

    const result = await judgeProactiveSourceClaims({} as never, floorInput(incomplete))

    expect(calls.native).toHaveBeenCalledTimes(confidence >= 0.5 ? 2 : 1)
    expect(result.judgments[0].decision).toBe(confidence >= 0.5 ? 'yes' : 'unsure')
  })

  it('keeps a primary observed result without making a binding request', async () => {
    calls.native.mockResolvedValue(primary(0.99, 'observed_result'))

    const result = await judgeProactiveSourceClaims({} as never, floorInput([
      queryRead('email', 'incomplete-read', { has_more: true }),
    ]))

    expect(calls.native).toHaveBeenCalledOnce()
    expect(result.judgments[0]).toMatchObject({ decision: 'no', native_choice: 'observed_result', native_confidence: 0.99 })
  })

  it('rejects a binding to an incomplete read from another source domain', async () => {
    calls.native.mockImplementationOnce(async () => primary(0.6)).mockImplementationOnce(async request => {
      expect(request.questions.binding_sentence_0.criteria).not.toHaveProperty('read_1')
      return bind('read_1')
    })

    const result = await judgeProactiveSourceClaims({} as never, floorInput([
      queryRead('email', 'matching-read', { has_more: true }),
      queryRead('document', 'wrong-domain-read', { has_more: true }),
    ]))

    expect(result.judgments[0]).toMatchObject({ decision: 'unsure', score: 0.5 })
    expect(result.judgments[0]).not.toHaveProperty('coverage_floor_applied', true)
    expect(result.judgments[0]).not.toHaveProperty('coverage_read_index')
    expect(result.quality_failures).toEqual([{ code: 'CLAIM_JUDGMENT_FAILED', error_code: 'PROACTIVE_SOURCE_JUDGMENT_INVALID' }])
  })

  it('retains a primary yes when the optional binding request fails', async () => {
    const confirmedOverclaim = 'Alle Mails wurden vollständig geprüft.'
    const coverage = [queryRead('email', 'incomplete-read', { has_more: true })]
    calls.native.mockImplementationOnce(async () => ({ status: 'completed', model: 'jev-fixture', answers: {
      sentence_0: { type: 'choice', choice: 'unsupported_scope', confidence: 0.95 },
      sentence_1: { type: 'choice', choice: 'unsupported_scope', confidence: 0.6 },
    } })).mockRejectedValueOnce(new Error('private binding provider body'))

    const result = await judgeProactiveSourceClaims({} as never, { ...floorInput(coverage), content: `${confirmedOverclaim} ${sentence}` })

    expect(result.judgments.map(judgment => judgment.decision)).toEqual(['yes', 'unsure'])
    expect(result.unsupportedSources).toEqual(['mail'])
    expect(result.quality_failures).toEqual([{ code: 'CLAIM_JUDGMENT_FAILED', error_code: 'QUALITY_STEP_ERROR' }])
    expect(JSON.stringify(calls.trace.mock.calls)).not.toContain('private binding provider body')
  })

  it('retains the primary yes at the shared 2s budget and discards a late binding result', async () => {
    vi.useFakeTimers()
    let releaseBinding!: (value: unknown) => void
    const confirmedOverclaim = 'Alle Mails wurden vollständig geprüft.'
    const twoSentences = `${confirmedOverclaim} ${sentence}`
    const coverage = [queryRead('email', 'incomplete-read', { has_more: true })]
    calls.native.mockImplementation(async request => {
      if (request.questions.binding_sentence_1) return new Promise(resolve => { releaseBinding = resolve })
      return { status: 'completed', model: 'jev-fixture', answers: {
        sentence_0: { type: 'choice', choice: 'unsupported_scope', confidence: 0.95 },
        sentence_1: { type: 'choice', choice: 'unsupported_scope', confidence: 0.6 },
      } }
    })
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const resultPromise = repairChatSourceClaims({} as never, { ...floorInput(coverage), sources: ['mail'], content: twoSentences })
      await vi.waitFor(() => expect(calls.native).toHaveBeenCalledTimes(2))
      const firstSignal = calls.native.mock.calls[0][0].signal
      expect(calls.native.mock.calls[1][0].signal).toBe(firstSignal)
      await vi.advanceTimersByTimeAsync(CHAT_SOURCE_CLAIM_BUDGET_MS)
      const result = await resultPromise
      expect(result.repairs).toHaveLength(1)
      expect(result.repairs?.[0].sentence).toBe(confirmedOverclaim)
      expect(result.content).not.toContain(confirmedOverclaim)
      expect(result.content).toContain(sentence)
      expect(firstSignal.aborted).toBe(true)
      const traceCount = calls.trace.mock.calls.length

      releaseBinding(bind('read_0'))
      await Promise.resolve()
      await Promise.resolve()

      expect(calls.trace).toHaveBeenCalledTimes(traceCount)
      expect(calls.generate).not.toHaveBeenCalled()
      expect(result.repairs).toHaveLength(1)
    } finally { vi.useRealTimers() }
  })
})


describe('5.62 deterministic minimal-span settlement from stored document reads', () => {
  const draft = 'Einziger Ort, wo die Zeichenkette im Bestand vorkommt: die Aufnahme **„Returned title“** (Datei fixture.json, 07.11.2026, 22:18). Aber nachweisbar nur im Titel der Aufnahme, nicht im Volltext.'
  const positive = 'Gefunden habe ich die Aufnahme **„Returned title“** (Datei fixture.json, 07.11.2026, 22:18).'
  const suffix = 'Nachgewiesen ist der Treffer nur im Titel der Aufnahme, nicht im Volltext.'
  const storedStep = (result: unknown) => ({ id: 'step-1', result_json: { tool_result: JSON.stringify({ result }) } })
  const returnedRecord = { ref: 'asset:fixture', title: 'Returned title', original_filename: 'fixture.json',
    created_at: '2026-11-07T21:18:45.526Z' }
  const documentChat = { ...input, sources: ['document'], content: draft }

  function readonlyDb() {
    const predicates: unknown[][] = []
    const query: any = {}
    for (const method of ['innerJoin', 'select']) query[method] = () => query
    query.where = (...args: unknown[]) => { predicates.push(args); return query }
    query.compile = () => ({ compiled: true })
    const db = { selectFrom: () => query }
    return { db, predicates }
  }

  beforeEach(() => {
    calls.perQuestion.mockImplementation(async ({ state }) => completed(
      String(state.sentence).startsWith('Einziger Ort') ? 0.99 : 0.01,
    ))
    calls.generate.mockRejectedValueOnce(new Error('repair unavailable'))
  })

  it('removes only a proven exclusivity clause and retains the matched positive hit and its dependent qualification', async () => {
    const { db, predicates } = readonlyDb()
    calls.readSteps.mockResolvedValue({ rows: [storedStep({ status: 'partial', records: [returnedRecord],
      local_time_zone: 'Europe/Vienna' })] })

    const result = await repairChatSourceClaims(db as never, documentChat)

    expect(result.content).toContain(positive)
    expect(result.content).toContain(suffix)
    expect(result.content).not.toContain('Einziger Ort')
    expect(result.repairs).toHaveLength(1)
    expect(result.repairs![0].sentence).toBe('Einziger Ort, wo die Zeichenkette im Bestand vorkommt: die Aufnahme **„Returned title“** (Datei fixture.json, 07.11.2026, 22:18).')
    expect(result.repairs![0].replacement).toContain(positive)
    expect(result.repairs![0].replacement).not.toContain('Einziger Ort')
    expect(result.repairs![0]).toMatchObject({ minimal_span: {
      positive_clause: 'die Aufnahme **„Returned title“** (Datei fixture.json, 07.11.2026, 22:18).',
      source_step_id: 'step-1', source_ref: 'asset:fixture',
      dependent_prefix_repair: { original: 'Aber nachweisbar nur', replacement: 'Nachgewiesen ist der Treffer nur' },
    } })
    expect(calls.readSteps).toHaveBeenCalledOnce()
    expect(calls.readSteps.mock.calls[0][1]).toEqual({ compiled: true })
    for (const predicate of [
      ['step.tenant_id', '=', 'tenant'],
      ['run.tenant_id', '=', 'tenant'],
      ['run.chat_turn_id', '=', 'turn'],
      ['step.run_id', '=', 'run'],
      ['step.session_id', '=', 'session'],
      ['step.tool_key', '=', 'workspace_read'],
      ['step.status', '=', 'completed'],
    ]) expect(predicates).toContainEqual(predicate)
  })

  it.each([
    ['gap-only data', { status: 'partial', records: [], gaps: [{ title: 'Returned title', ref: 'asset:fixture' }], local_time_zone: 'Europe/Vienna' }, draft],
    ['extra unsupported prose after the positive hit', { status: 'partial', records: [returnedRecord], local_time_zone: 'Europe/Vienna' }, 'Einziger Ort, wo die Zeichenkette im Bestand vorkommt: die Aufnahme **„Returned title“** (Datei fixture.json, 07.11.2026, 22:18), die einzige im Bestand.'],
    ['mismatched record date', { status: 'partial', records: [{ ...returnedRecord, created_at: '2026-11-06T21:18:45.526Z' }], local_time_zone: 'Europe/Vienna' }, draft],
    ['mismatched record title', { status: 'partial', records: [{ ...returnedRecord, title: 'Different title' }], local_time_zone: 'Europe/Vienna' }, draft],
  ])('uses whole-span fallback for %s and never keeps the sentence merely because an identifier appears', async (_reason, readResult, content) => {
    const { db } = readonlyDb()
    calls.readSteps.mockResolvedValue({ rows: [storedStep(readResult)] })

    const result = await repairChatSourceClaims(db as never, { ...documentChat, content })

    expect(result.content).not.toContain('Einziger Ort')
    expect(result.content).not.toContain('**„Returned title“**')
    expect(result.repairs).toHaveLength(1)
    expect(result.repairs![0].sentence).toBe(content.split(' Aber nachweisbar')[0])
    expect(result.repairs![0]).not.toHaveProperty('minimal_span')
  })
})
