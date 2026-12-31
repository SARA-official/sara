import { normalizeKnowledgeWriteChatQuote } from '../../../../db/repositories/agentSession'
import { KNOWLEDGE_CHANGE_ERRORS } from './knowledgeChangeErrorDefinitions'
import { KNOWLEDGE_REMEMBER_ERRORS } from '../../../../services/prepared-work/knowledgeRememberErrors'
import { projectCanonicalWriteResult } from '../contracts/writeResult'
import { applyExecutionToolErrorContract } from './executionToolErrors'
import { beforeEach, describe, expect, it, vi } from 'vitest'
vi.mock('../../../../settings/semantic-memory/SemanticMemoryLearningPolicy', () => ({ semanticMemoryLearningAllowed: vi.fn().mockResolvedValue(true) }))

vi.mock('../../promptContext', async original => ({
  ...await original<object>(),
  loadCanonicalPromptPreferences: vi.fn().mockResolvedValue({ user_language: { primary_language: 'de', ui_locale: 'de' } }),
}))

const state = vi.hoisted(() => ({ authority: vi.fn(), sender: vi.fn(), runFact: vi.fn(), conclude: vi.fn(), remember: vi.fn(), preferenceRemember: vi.fn(), correct: vi.fn(), retract: vi.fn(),
  currentQuoteSource: vi.fn(), explicitFact: vi.fn(),
  prepare: vi.fn(), prepareCorrection: vi.fn(), access: vi.fn(), readReceiptUnit: vi.fn(),
  readHead: vi.fn(), headWhere: vi.fn(), authorizeChatWithdrawal: vi.fn(), quoteSources: vi.fn(), evaluateNativeIntent: vi.fn(), precedingAnswer: vi.fn() }))
vi.mock('../../../../ai-runtime/gateway/AIModelGateway', () => ({
  AIModelGateway: class { evaluateNativeIntent = state.evaluateNativeIntent },
}))
vi.mock('../../../../db/repositories/agentSession', async original => ({
  ...await original<object>(),
  getCurrentKnowledgeWriteChatSource: state.currentQuoteSource,
  listKnowledgeWriteChatQuoteSources: state.quoteSources,
}))
vi.mock('../../../../services/atomic-units/KnowledgeRetractionService', () => ({
  KnowledgeRetractionService: class {
    readReceiptUnit = state.readReceiptUnit
    prepare = state.prepare
    authorizeChatWithdrawal = state.authorizeChatWithdrawal
    prepareCorrection = state.prepareCorrection
    retract = state.retract
  },
}))
vi.mock('../../../../services/atomic-units/KnowledgeRememberService', () => ({
  KnowledgeRememberService: class { remember = state.remember; correct = state.correct },
}))
vi.mock('../../../../services/atomic-units/KnowledgeRunAuthority', async original => ({
  ...await original<object>(), requireKnowledgeRunAuthority: state.authority,
}))
vi.mock('../../../../services/prepared-work/PreparedAtomicUnitChatMaterializationPipelineService', () => ({
  GovernedChatAtomicUnitMaterializer: class {
    materializeRunToolStatement = state.runFact
    materializeExplicitStatement = state.explicitFact
  },
  readChatSourceSenderClass: state.sender,
}))
vi.mock('../../../../services/atomic-units/preferenceDuration', async actual => ({
  ...await actual<typeof import('../../../../services/atomic-units/preferenceDuration')>(), readPrecedingAnswer: state.precedingAnswer,
}))
vi.mock('../../../../services/atomic-units/SaraConclusionWriter', () => ({
  writeSaraConclusion: state.conclude,
}))
vi.mock('../../../../services/atomic-units/KnowledgePreferenceService', () => ({
  KnowledgePreferenceService: class { remember = state.preferenceRemember },
  KnowledgePreferenceError: class extends Error {},
}))
vi.mock('../../../../services/TenantAccessService', () => ({
  tenantAccessService: { resolveTenantContextFresh: state.access },
}))
vi.mock('./shared', async () => {
  const errors = await import('./errors')
  return { resultPayloadString: errors.resultPayloadString, validationError: errors.validationError }
})

import { executeCanonicalAgentKnowledgeRetractionTool } from './knowledgeRetractionTools'
import type { CanonicalAgentExecutorContext } from './shared'
import { canonicalAgentToolExecutionSchemas, exposedToolSchemas } from '../schemas'
import { getCanonicalAgentToolRegistryEntry } from '../registry'
import { KnowledgeRunAuthorityError } from '../../../../services/atomic-units/KnowledgeRunAuthority'
import { semanticMemoryLearningAllowed } from '../../../../settings/semantic-memory/SemanticMemoryLearningPolicy'

const TENANT = '11111111-1111-4111-8111-111111111111'
const USER = '22222222-2222-4222-8222-222222222222'
const profile = { email: 'test1@example.invalid', display_name: 'Alex', full_name: 'Alex Example' }
const quote = 'Lea Probst T1024 schreibt ihre Rechnungen mit Moco.'
const saved_at = '2026-12-01T10:01:00.000Z'
const valid_from = '2026-12-01T10:00:00.000Z'
const saveMetadata = { created_at: new Date(saved_at), observed_at: new Date(valid_from),
  valid_from: null, valid_until: null, activated: true }
const validity = ' · Fakt · Quelle: von dir gesagt · Gilt ab 2026-12-01 11:00 (Wien) bis auf Widerruf · Gespeichert am 2026-12-01 11:01 (Wien)'
function receiptAssertion(value: unknown = { type: 'string', value: quote }, extra: Record<string, unknown> = {}) {
  return { unit_type: 'observation', label_key: 'chat.source_fact', label_schema_version: 3,
    value, qualifiers: { schema_id: 'statement.v1', schema_version: 1, fields: {} },
    activated: true, exposure_state: 'active',
    lineage: { sources: [{ object_type: 'chat_message', object_id: 'message' }], evidence_refs: [{
      object_type: 'chat_message', object_id: 'message',
      provenance: { source: 'owner', form: 'summarized', origin: 'chat' },
    }] }, ...extra }
}
function rememberReceipt(value: unknown = { type: 'string', value: quote }, extra: Record<string, unknown> = {}) {
  const { unit_type, label_key, qualifiers } = receiptAssertion()
  return { unit_type, label_key, value, qualifiers, confirmed: false,
    provenance: { source: 'owner', form: 'summarized', origin: 'chat' }, ...extra }
}
beforeEach(() => {
  state.evaluateNativeIntent.mockReset().mockResolvedValue({ status: 'unavailable', reason: 'disabled' })
  state.authority.mockReset().mockImplementation(async ({ testContent }) => {
    if (testContent === undefined) throw new KnowledgeRunAuthorityError('Run unavailable.')
    return { origin: 'chat', agentId: 'agent', userMessage: testContent }
  })
  state.sender.mockReset().mockResolvedValue('owner')
  state.currentQuoteSource.mockReset().mockResolvedValue({ created_at: new Date(saved_at) })
  state.explicitFact.mockReset()
  state.quoteSources.mockReset().mockImplementation(async ({ trx }, { threadId }, exactQuote) =>
    [...trx.quoteHistory, { id: 'message', threadId: 'thread', content: trx.testContent, sender: 'owner' }]
      .filter(message => message.threadId === threadId && message.content !== undefined &&
        normalizeKnowledgeWriteChatQuote(message.content).includes(normalizeKnowledgeWriteChatQuote(exactQuote)))
      .map(message => ({ ...message, created_at: new Date(valid_from), role: 'user',
        message_params: { sender: { class: message.sender } } })))
  state.runFact.mockReset().mockResolvedValue({ status: 'rejected', reason: 'SAME_RUN_TOOL_QUOTE_REQUIRED' })
  state.conclude.mockReset().mockImplementation(async (_db, { statement }) => ({
    status: 'activated', unitId: 'conclusion-id',
    rememberReceipt: rememberReceipt({ type: 'string', value: statement }, {
      provenance: { source: 'sara', form: 'inferred', origin: 'chat' },
    }),
  }))
  vi.mocked(semanticMemoryLearningAllowed).mockReset().mockResolvedValue(true)
  state.readHead.mockReset().mockResolvedValue(saveMetadata)
  state.headWhere.mockClear()
  state.readReceiptUnit.mockReset().mockResolvedValue(receiptAssertion())
})

type QuoteHistoryMessage = { id: string; threadId: string; content: string; sender: 'owner' | 'agent' | 'owner_delegate' }

function context(content: string | undefined, payload: Record<string, unknown> = {
  statement: quote, quote, category: 'source_fact', label_key: 'chat.source_fact',
}, quoteHistory: QuoteHistoryMessage[] = []) {
  const query: any = {
    innerJoin: () => query, select: () => query, where: () => query,
    executeTakeFirst: async () => content === undefined ? undefined : { content },
  }
  const headQuery = { select: () => headQuery, where: (...where: unknown[]) => {
    state.headWhere(...where)
    return headQuery
  }, executeTakeFirst: state.readHead }
  const profileQuery = { select: () => profileQuery, where: () => profileQuery, executeTakeFirst: async () => profile }
  const agentQuery = { select: () => agentQuery, where: () => agentQuery,
    executeTakeFirst: async () => ({ name: 'TEST SARA Employee' }) }
  return {
    db: { isTransaction: true, testContent: content, quoteHistory,
      selectFrom: (table: string) => {
        if (table === 'user_profiles') return profileQuery
        if (table === 'agent') return agentQuery
        return table === 'atomic_unit as unit' ? headQuery : query
      } },
    parsed: { data: payload },
    input: { tenantId: TENANT, userId: USER, agentId: 'agent-id', toolName: 'knowledge_remember', payload,
      runtime: { chatTurnId: 'turn', chatThreadId: 'thread', sourceMessageId: 'message',
        sessionId: 'session', runId: 'run', stepId: 'step', runLeaseOwner: 'worker', runLeaseGeneration: 1,
        knowledgeWriteContext: { classifierRuntime: { provider: 'openai', model: 'model', promptVersion: 'v1' } } } },
  } as unknown as CanonicalAgentExecutorContext
}

describe('knowledge remember with live source authority', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    state.remember.mockResolvedValue({ status: 'activated', unitId: 'saved-unit', rememberReceipt: rememberReceipt() })
    state.preferenceRemember.mockResolvedValue({ status: 'activated', unitId: 'preference-id',
      rememberReceipt: rememberReceipt({ type: 'string', value: 'Antworte mir zuerst mit dem Ergebnis.' },
        { unit_type: 'preference', label_key: 'user.communication_preference' }) })
  })

  async function remember(content: string | undefined, payload?: Record<string, unknown>, history?: QuoteHistoryMessage[]) {
    const classified = payload && typeof payload.quote === 'string' && payload.preference === undefined &&
      payload.category === undefined && payload.label_key === undefined
      ? { category: 'source_fact', label_key: 'chat.source_fact', ...payload } : payload
    return JSON.parse((await executeCanonicalAgentKnowledgeRetractionTool(context(content, classified, history)))!)
  }

  it('forwards an explicit rule classification into the governed write instead of source_fact', async () => {
    const statement = 'Wir arbeiten nie sonntags.'
    const result = await remember(statement, { statement, quote: statement,
      category: 'constraint', label_key: 'chat.stable_constraint' })
    expect(result).toMatchObject({ status: 'activated' })
    expect(state.remember).toHaveBeenCalledWith(expect.objectContaining({
      memoryScope: 'user',
      proposal: expect.objectContaining({ category: 'constraint', labelKey: 'chat.stable_constraint',
        summary: statement, sourceQuote: statement }),
    }))
  })

  it('forwards an explicit decision classification into the governed write instead of source_fact', async () => {
    const statement = 'Das Testprojekt heißt PROJEKT741.'
    const result = await remember(statement, { statement, quote: statement,
      category: 'decision', label_key: 'chat.confirmed_decision' })
    expect(result).toMatchObject({ status: 'activated' })
    expect(state.remember).toHaveBeenCalledWith(expect.objectContaining({
      proposal: expect.objectContaining({ category: 'decision', labelKey: 'chat.confirmed_decision',
        summary: statement, sourceQuote: statement }),
    }))
  })

  it('keeps an ordinary fact on source_fact when the model supplies the source_fact pair', async () => {
    const statement = 'Die Testfirma hat 15 Mitarbeiter.'
    const result = await remember(statement, { statement, quote: statement,
      category: 'source_fact', label_key: 'chat.source_fact' })
    expect(result).toMatchObject({ status: 'activated' })
    expect(state.remember).toHaveBeenCalledWith(expect.objectContaining({
      proposal: expect.objectContaining({ category: 'source_fact', labelKey: 'chat.source_fact' }),
    }))
  })

  it('keeps a classified rule bound to an owner quote and rejects an agent-only quote', async () => {
    const statement = 'Wir arbeiten nie sonntags.'
    const result = await remember('Please remember what I said earlier.', { statement, quote: statement,
      category: 'constraint', label_key: 'chat.stable_constraint' }, [
      { id: 'agent-message', threadId: 'thread', content: statement, sender: 'agent' },
    ])
    expect(result).toMatchObject({ status: 'rejected', error_code: 'QUOTE_NOT_IN_OWNER_MESSAGE' })
    expect(state.remember).not.toHaveBeenCalled()
  })

  it('passes a classified rule from a reading tool to the existing foreign-facts-only barrier', async () => {
    state.runFact.mockResolvedValue({ status: 'rejected', reason: 'FOREIGN_CONTENT_FACTS_ONLY' })
    await remember('Store the result you read.', { statement: quote, quote,
      category: 'constraint', label_key: 'chat.stable_constraint' })
    expect(state.runFact).toHaveBeenCalledWith(expect.objectContaining({
      proposal: expect.objectContaining({ category: 'constraint', labelKey: 'chat.stable_constraint' }),
    }))
    expect(state.remember).not.toHaveBeenCalled()
  })

  it('preserves an explicit rule classification from a pinned legacy knowledge_remember call', async () => {
    const statement = 'Wir arbeiten nie sonntags.'
    const result = await remember(statement, { kind: 'fact', summary: statement, source_quote: statement,
      assertion_id: 'a1', category: 'constraint', label_key: 'chat.stable_constraint' })
    expect(result).toMatchObject({ status: 'activated' })
    expect(state.remember).toHaveBeenCalledWith(expect.objectContaining({
      memoryScope: 'user',
      proposal: expect.objectContaining({ category: 'constraint', labelKey: 'chat.stable_constraint',
        summary: statement, sourceQuote: statement }),
    }))
  })

  it('derives the exact UTF-16 range and retains grounded validity', async () => {
    const sourceQuote = `Merk dir: ${quote}`
    const content = `🙂 ${sourceQuote}`
    const result = await remember(content, { statement: quote, quote: sourceQuote,
      about: { kind: 'contact', name: 'Lea Probst T1024' }, valid_from: '2026-12-01', valid_until: '2026-12-03' })
    expect(result).toMatchObject({ status: 'activated', canonical_receipt: `Gemerkt: ${quote}${validity}` })
    expect(state.remember).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: TENANT, userId: USER, sourceMessageId: 'message',
      proposal: expect.objectContaining({ sourceQuote, sourceStart: content.indexOf(sourceQuote),
        sourceEnd: content.length, validFrom: '2026-12-01', validUntil: '2026-12-03',
        about: { kind: 'contact', name: 'Lea Probst T1024' } }),
    }))
    expect(state.runFact).not.toHaveBeenCalled()
  })

  it('cites the newest unambiguous owner message in the same thread', async () => {
    const result = await remember('Please remember what I said earlier.', { statement: quote, quote }, [
      { id: 'ambiguous', threadId: 'thread', content: `${quote}\n${quote}`, sender: 'owner' },
      { id: 'earlier-owner', threadId: 'thread', content: `🙂 ${quote}`, sender: 'owner' },
      { id: 'oldest-owner', threadId: 'thread', content: quote, sender: 'owner' },
    ])
    expect(state.remember).toHaveBeenCalledWith(expect.objectContaining({
      turnId: 'turn', sourceMessageId: 'earlier-owner', currentUserMessageId: 'message',
      proposal: expect.objectContaining({ sourceQuote: quote, sourceStart: 3, sourceEnd: 3 + quote.length }),
    }))
    expect(result).toMatchObject({ status: 'activated', entries: [expect.objectContaining({
      said_by: 'owner', source: { source_message_id: 'earlier-owner', thread_id: 'thread', source_quote: quote },
    })] })
    expect(state.conclude).not.toHaveBeenCalled()
  })

  it('normalizes newline and typographic punctuation but stores the original source span', async () => {
    const original = 'Der Planer nennt das „Budget“\r\n  für SARA’s Arbeit.'
    const modelQuote = "Der Planer nennt das \"Budget\" für SARA's Arbeit."
    const content = '🙂  TEST ' + original + ' Danach.'
    const result = await remember('Please remember my earlier statement.', {
      statement: modelQuote, quote: modelQuote,
    }, [{ id: 'earlier-owner', threadId: 'thread', content, sender: 'owner' }])
    const sourceStart = content.indexOf(original)
    expect(state.remember).toHaveBeenCalledWith(expect.objectContaining({
      sourceMessageId: 'earlier-owner', currentUserMessageId: 'message',
      proposal: expect.objectContaining({ sourceQuote: original, sourceStart, sourceEnd: sourceStart + original.length }),
    }))
    expect(result.entries[0].source).toMatchObject({ source_message_id: 'earlier-owner', source_quote: original })
  })

  it('checks uniqueness after normalization within each owner message', async () => {
    const normalized = 'TEST cards are in the marked tray.'
    const duplicate = 'TEST cards are in\n  the marked tray.\n' + normalized
    const result = await remember('Please remember my earlier statement.', {
      statement: normalized, quote: normalized,
    }, [
      { id: 'newer-duplicate', threadId: 'thread', content: duplicate, sender: 'owner' },
      { id: 'older-unique', threadId: 'thread', content: normalized, sender: 'owner' },
    ])
    expect(state.remember).toHaveBeenCalledWith(expect.objectContaining({ sourceMessageId: 'older-unique' }))
    expect(result.entries[0].source.source_message_id).toBe('older-unique')
  })

  it('passes the historical preference clause and its original offset to the preference writer', async () => {
    const statement = 'Antworte mir zuerst mit dem Ergebnis.'
    const sourceQuote = `Merk dir: ${statement}`
    const result = await remember('Please remember the earlier preference.', {
      statement, quote: sourceQuote, preference: 'communication',
    }, [{ id: 'earlier-owner', threadId: 'thread', content: sourceQuote, sender: 'owner' }])
    expect(state.preferenceRemember).toHaveBeenCalledWith(expect.objectContaining({
      sourceMessageId: 'earlier-owner', currentUserMessageId: 'message',
      sourceQuote: statement, sourceStart: sourceQuote.indexOf(statement),
    }))
    expect(result.entries[0].source.source_message_id).toBe('earlier-owner')
  })

  it.each([
    ['agent message in the same thread', 'thread', 'agent'],
    ['owner message in another thread', 'other-thread', 'owner'],
  ] as const)('rejects a quote found only in an %s', async (_label, threadId, sender) => {
    const result = await remember('Please remember what I said earlier.', { statement: quote, quote }, [
      { id: 'ineligible-message', threadId, content: quote, sender },
    ])
    expect(state.quoteSources).toHaveBeenCalledWith(expect.objectContaining({ tenantId: TENANT }),
      expect.objectContaining({ userId: USER, threadId: 'thread', sourceMessageId: 'message' }), quote)
    expect(result).toMatchObject({ status: 'rejected', error_code: 'QUOTE_NOT_IN_OWNER_MESSAGE', activated: false })
    expect(state.remember).not.toHaveBeenCalled()
    expect(state.conclude).not.toHaveBeenCalled()
  })

  it('separates a presentation issue from an independent factual correction and its receipt', async () => {
    const authority = { origin: 'chat', agentId: 'agent', programReadIssue: true, userMessage: quote }
    state.authority.mockResolvedValue(authority)
    const result = await remember(quote, { statement: 'Chat-Transkripte über Code Mode mit Broker-Referenz nicht lesbar (nur nativer Leser).' })
    expect(result).toMatchObject({ status: 'abstained', activated: false, error_code: 'RUN_STATEMENT_POLICY:PROGRAM_SOURCE_REQUIRED',
      retryable_by_agent: false, entries: [{ action: 'rejected', activated: false, unit_id: null }] })
    expect(result).not.toHaveProperty('canonical_receipt')
    expect(state.evaluateNativeIntent).not.toHaveBeenCalled()
    expect(state.conclude).not.toHaveBeenCalled()
    const corrected = await remember(quote, { statement: quote, quote })
    expect(corrected).toMatchObject({ status: 'activated', activated: true, remembered_sentence: quote })
    expect(state.remember).toHaveBeenCalledOnce()
  })

  it('requires a quote when the native judgment attributes words to the profile owner', async () => {
    state.evaluateNativeIntent.mockResolvedValue({ status: 'completed',
      answers: { owner_attribution: { type: 'noul', noul: 0.9 } } })
    const statement = 'Alex Example said the budget is fixed.'
    const result = await remember('Remember the earlier statement.', { statement })
    expect(result).toMatchObject({ status: 'rejected', error_code: 'QUOTE_NOT_IN_OWNER_MESSAGE', retryable_by_agent: true,
      corrective_action: expect.stringContaining('in this thread') })
    expect(state.evaluateNativeIntent).toHaveBeenCalledWith(expect.objectContaining({
      workload: 'chat.memory_write_judgment',
      state: { statement, owner_names: [profile.display_name, profile.full_name] },
      runtime_context: expect.objectContaining({ tenant_id: TENANT, user_id: USER, run_id: 'run',
        metadata: expect.objectContaining({ utility: 'memory_statement_owner_attribution' }) }),
    }))
    expect(state.remember).not.toHaveBeenCalled()
    expect(state.conclude).not.toHaveBeenCalled()
  })

  it('stores a SARA observation when the profile owner is only its subject', async () => {
    state.evaluateNativeIntent.mockResolvedValue({ status: 'completed',
      answers: { owner_attribution: { type: 'noul', noul: 0.1 } } })
    const result = await remember('Keep track of this observation.', { statement: 'Alex Example has a meeting on Friday.' })
    expect(result).toMatchObject({ status: 'activated', stored_as: 'sara_conclusion',
      entries: [expect.objectContaining({ said_by: 'sara' })] })
    expect(state.evaluateNativeIntent).toHaveBeenCalledOnce()
  })

  it('stores a SARA conclusion when the attribution judgment is unavailable', async () => {
    const statement = 'Alex Example said the budget is fixed.'
    const result = await remember('Remember the earlier statement.', { statement })
    expect(result).toMatchObject({ status: 'activated', stored_as: 'sara_conclusion',
      entries: [expect.objectContaining({ said_by: 'sara' })] })
    expect(state.evaluateNativeIntent).toHaveBeenCalledOnce()
    expect(state.remember).not.toHaveBeenCalled()
  })

  it('keeps the existing learning denial without sending the statement to the judgment provider', async () => {
    vi.mocked(semanticMemoryLearningAllowed).mockResolvedValue(false)
    state.conclude.mockResolvedValue({ status: 'rejected', reason: 'RESEARCH_LEARNING_DISABLED_OR_INSTRUCTION_REQUIRED' })
    const result = await remember('Keep track of this observation.', { statement: 'Alex Example has a meeting on Friday.' })
    expect(result).toMatchObject({ status: 'rejected', error_code: 'RESEARCH_LEARNING_DISABLED_OR_INSTRUCTION_REQUIRED' })
    expect(state.evaluateNativeIntent).not.toHaveBeenCalled()
  })

  it.each(['Merk dir: ', ''])('stores the literal owner preference clause with command prefix %j', async prefix => {
    const statement = 'Antworte mir zuerst mit dem Ergebnis.'
    const sourceQuote = prefix + statement
    const result = await remember(sourceQuote, { statement, quote: sourceQuote, preference: 'communication' })
    expect(result).toMatchObject({ status: 'activated', remembered_sentence: statement })
    expect(state.preferenceRemember).toHaveBeenCalledWith(expect.objectContaining({ sourceQuote: statement, dimension: 'communication' }))
    expect(state.conclude).not.toHaveBeenCalled()
  })

  it('saves an instruction for one document for its chat, an agreed rule as a rule and everything else as before', async () => {
    const judged = (choice: string, confidence = 0.9) => state.evaluateNativeIntent.mockResolvedValue({ status: 'completed',
      answers: { preference_duration: { type: 'choice', choice, confidence } } })
    const save = (quote: string, statement: string, extra = {}) => remember('Erstens das. ' + quote,
      { statement, quote, preference: 'communication', ...extra })
    state.precedingAnswer.mockResolvedValue('Soll ich das als Sprachregelung festschreiben: "Gedanke"?')

    judged('this_request_only')
    const once = await save('Hebe den Nutzen im PDF noch mehr hervor.', 'Im PDF vom 9.11.2026 soll der Nutzen stärker hervortreten.')
    expect(state.remember).toHaveBeenLastCalledWith(expect.objectContaining({ memoryScope: 'thread',
      proposal: expect.objectContaining({ labelKey: 'chat.stable_constraint', sourceQuote: 'Hebe den Nutzen im PDF noch mehr hervor.' }) }))
    // SARA and the owner both read that it does not hold in later chats.
    expect(once).toMatchObject({ applies_to: 'this_chat_only', canonical_receipt: expect.stringContaining('nur in diesem Chat') })

    judged('agrees_to_rule')
    const agreed = await save('Ja, so machen wir das.', 'SARA nennt offene Überlegungen "Gedanke".')
    expect(state.remember).toHaveBeenLastCalledWith(expect.objectContaining({ memoryScope: 'user',
      proposal: expect.objectContaining({ summary: 'SARA nennt offene Überlegungen "Gedanke".' }) }))
    expect(agreed).not.toHaveProperty('applies_to')
    // The judgment sees the owner's whole message and what SARA proposed before it.
    expect(JSON.stringify(state.evaluateNativeIntent.mock.lastCall)).toContain('Erstens das.')
    expect(state.evaluateNativeIntent.mock.lastCall![0].state).toMatchObject({ preceding_assistant_message: expect.stringContaining('Sprachregelung') })

    judged('agrees_to_step')
    await save('Ok, dann mach das für morgen so.', 'Der Termin morgen bleibt.')
    expect(state.remember).toHaveBeenLastCalledWith(expect.objectContaining({ memoryScope: 'thread' }))
    expect(state.preferenceRemember).not.toHaveBeenCalled()

    // Lasting, unclear, unsure or not judged at all: SARA's own classification holds, nothing gets lost.
    for (const [choice, confidence] of [['durable', 0.9], ['unclear', 0.9], ['this_request_only', 0.5]] as const) {
      judged(choice, confidence)
      expect(await save('Keine Emojis bitte.', 'Fabian will keine Emojis.')).not.toHaveProperty('applies_to')
    }
    state.evaluateNativeIntent.mockResolvedValue({ status: 'unavailable', reason: 'disabled' })
    await save('Sag immer Du.', 'SARA duzt Fabian.')
    const asked = state.evaluateNativeIntent.mock.calls.length
    await save('Diese Woche zuerst ASMÖ.', 'Diese Woche hat ASMÖ Vorrang.', { preference: 'scheduling', weekly_priority: true })
    expect(state.preferenceRemember).toHaveBeenCalledTimes(5)
    expect(state.evaluateNativeIntent).toHaveBeenCalledTimes(asked)
  })

  it('stores a read-tool fact through the existing source reader even when preference was supplied', async () => {
    state.runFact.mockResolvedValue({ status: 'activated', unitId: 'source-unit', rememberReceipt: rememberReceipt(
      { type: 'string', value: quote }, { provenance: { source: 'web', form: 'literal', origin: 'chat' } }) })
    const result = await remember('Store the result you read.', { statement: quote, quote, preference: 'communication' })
    expect(state.runFact).toHaveBeenCalledWith(expect.objectContaining({ proposal: expect.objectContaining({ sourceQuote: quote, labelKey: 'chat.source_fact' }) }))
    expect(result.entries[0]).toMatchObject({ activated: true, provenance: { source: 'web' } })
    expect(state.preferenceRemember).not.toHaveBeenCalled()
    expect(state.conclude).not.toHaveBeenCalled()
  })

  it('stores an unquoted observation with SARA provenance', async () => {
    const result = await remember('Which invoices are open?', { statement: 'Check Moco for open invoices.' })
    expect(result).toMatchObject({ status: 'activated', stored_as: 'sara_conclusion',
      entries: [expect.objectContaining({ provenance: { source: 'sara', form: 'inferred', origin: 'chat' } })] })
    expect(state.runFact).not.toHaveBeenCalled()
    expect(state.remember).not.toHaveBeenCalled()
  })

  it('asks for an exact owner quote without saving a conclusion when the tool finds no artifact', async () => {
    const statement = 'Der Planer baut die vier Punkte.'
    const result = await remember(`Merk dir: ${statement}`, {
      statement, quote: 'Der Planner baut die vier Punkte.',
    })
    expect(result).toMatchObject({
      status: 'rejected',
      error_code: 'QUOTE_NOT_IN_OWNER_MESSAGE',
      message: expect.stringContaining('in diesem Thread'),
      retryable_by_agent: true,
      planner_retryable: true,
      runtime_retryable: false,
      activated: false,
      entries: [expect.objectContaining({ action: 'rejected', unit_id: null })],
    })
    expect(result).not.toHaveProperty('canonical_receipt')
    expect(state.runFact).toHaveBeenCalledOnce()
    expect(state.remember).not.toHaveBeenCalled()
    expect(state.preferenceRemember).not.toHaveBeenCalled()
    expect(state.conclude).not.toHaveBeenCalled()
  })

  it('uses the writer-confirmed agent span for the visible save receipt', async () => {
    const statement = 'Use the side entrance only on Friday.'
    const quote = 'Please keep this: ' + statement
    state.sender.mockResolvedValue('owner_delegate')
    state.explicitFact.mockResolvedValue({
      status: 'activated', unitId: 'delegate-unit',
      rememberReceipt: { ...rememberReceipt({ type: 'string', value: statement }, {
        provenance: { source: 'agent', form: 'literal', origin: 'chat', sender: { class: 'owner_delegate' } },
      }), sourceQuote: statement },
    })
    const saved = await remember(quote, { statement, quote })
    expect(saved).toMatchObject({ status: 'activated', entries: [expect.objectContaining({
      said_by: 'source', wording: statement,
      source: { source_message_id: 'message', thread_id: 'thread', source_quote: statement },
    })] })
  })

  it('rejects an unsupported delegate quote and stores the verbatim retry as a thread fact', async () => {
    const statement = 'TEST The cards are in the marked tray.'
    const currentMessage = 'Please remember the earlier statement.'
    const history: QuoteHistoryMessage[] = [
      { id: 'earlier-delegate', threadId: 'thread', content: statement, sender: 'owner_delegate' },
    ]
    state.sender.mockResolvedValue('owner_delegate')
    state.explicitFact.mockResolvedValue({
      status: 'activated', unitId: 'delegate-unit',
      rememberReceipt: rememberReceipt({ type: 'string', value: statement }, {
        provenance: { source: 'agent', form: 'literal', origin: 'chat', sender: { class: 'owner_delegate' } },
      }),
    })

    const rejected = await remember(currentMessage, { statement, quote: 'TEST The cards are in the marked box.' }, history)
    expect(rejected).toMatchObject({
      status: 'rejected',
      error_code: 'QUOTE_NOT_IN_DELEGATE_MESSAGE',
      message: expect.stringContaining('delegate'),
      corrective_action: 'Retry knowledge_remember with a verbatim excerpt from an eligible message by the delegate in this thread.',
      retryable_by_agent: true,
      activated: false,
    })
    expect(state.explicitFact).not.toHaveBeenCalled()
    expect(state.conclude).not.toHaveBeenCalled()

    const saved = await remember(currentMessage, { statement, quote: statement }, history)
    expect(state.explicitFact).toHaveBeenCalledOnce()
    expect(state.explicitFact).toHaveBeenCalledWith(expect.objectContaining({
      userMessageId: 'earlier-delegate', currentUserMessageId: 'message', threadId: 'thread',
      memorySourceSender: { class: 'owner_delegate', role: undefined },
      memorySourceForm: 'literal', memoryScope: 'thread',
      proposal: expect.objectContaining({ sourceQuote: statement }),
    }))
    expect(saved).toMatchObject({ status: 'activated', entries: [expect.objectContaining({
      said_by: 'source', source: { source_message_id: 'earlier-delegate', thread_id: 'thread', source_quote: statement },
      provenance: { source: 'agent', form: 'literal', origin: 'chat', sender: { class: 'owner_delegate' } },
    })] })
    expect(state.runFact).toHaveBeenCalledOnce()
    expect(state.remember).not.toHaveBeenCalled()
    expect(state.conclude).not.toHaveBeenCalled()
  })

  it.each([
    ['pasted mail', `From: TEST-Absender
Subject: TEST 1.101

${quote}`, 'CHAT_FOREIGN_SPEAKER'],
    ['duplicate quote despite an old location hint', `${quote}
${quote}`, 'OWNER_QUOTE_AMBIGUOUS'],
  ])('stores a SARA conclusion for %s without owner authority', async (_case, content, reason) => {
    const result = await remember(content, { kind: 'fact', source_quote: quote, summary: quote, source_start: 0, source_end: quote.length,
      category: 'source_fact', label_key: 'chat.source_fact' })
    expect(result).toMatchObject({ status: 'activated', stored_as: 'sara_conclusion', reason_code: reason, reason: expect.any(String),
      entries: [expect.objectContaining({ source: { source_message_id: null, thread_id: 'thread', source_quote: null },
        provenance: { source: 'sara', form: 'inferred', origin: 'chat' } })] })
    expect(state.remember).not.toHaveBeenCalled()
    expect(state.runFact).toHaveBeenCalledOnce()
  })

  it.each(['SUBJECT_UNRESOLVED:0 kind=contact name=Unknown', 'CHAT_EXPLICIT_STATEMENT_PROPOSAL_INVALID'])(
    'stores a SARA conclusion on source form or subject failure %s', async reason => {
      state.remember.mockResolvedValue({ status: 'rejected', reason })
      const result = await remember(quote, { statement: quote, quote, about: { kind: 'contact', name: 'Unknown' } })
      expect(result).toMatchObject({ status: 'activated', stored_as: 'sara_conclusion',
        reason_code: reason.split(':')[0], reason: expect.any(String) })
    })

  it('stores the statement when the exact owner quote contains no literal preference clause', async () => {
    const result = await remember('Merk dir:   ', { statement: quote, quote: 'Merk dir:   ', preference: 'communication' })
    expect(result).toMatchObject({ status: 'activated', stored_as: 'sara_conclusion',
      reason_code: 'PREFERENCE_LITERAL_QUOTE_REQUIRED' })
    expect(state.preferenceRemember).not.toHaveBeenCalled()
  })

  it('passes the TEST delegate statement to the thread-bound conclusion writer', async () => {
    state.sender.mockResolvedValue('owner_delegate')
    const result = await remember(quote)
    expect(result).toMatchObject({ status: 'activated', stored_as: 'sara_conclusion' })
    expect(state.remember).not.toHaveBeenCalled()
    expect(state.conclude).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      scope: expect.objectContaining({ threadId: 'thread', sourceMessageId: 'message' }), statement: quote,
    }))
  })

  it('lets an admitted Planner turn remember as SARA without granting owner authorship', async () => {
    const statement = 'TEST 10.55 SARA should link conclusions to their execution evidence.'
    state.sender.mockResolvedValue('machine')
    state.authority.mockResolvedValue({ origin: 'chat', agentId: 'agent', userMessage: null, plannerQuestion: true })
    const result = await remember('TEST 10.55 Alex Example wants this to be their preference.', { statement })
    expect(result).toMatchObject({ status: 'activated', stored_as: 'sara_conclusion',
      entries: [expect.objectContaining({ provenance: { source: 'sara', form: 'inferred', origin: 'chat' } })] })
    expect(state.remember).not.toHaveBeenCalled()
    expect(state.preferenceRemember).not.toHaveBeenCalled()
    expect(state.conclude).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ statement }))
  })

  it('stores a legacy working_note with no judgment as a conclusion of SARA', async () => {
    const statement = 'Check Moco for open invoices.'
    const result = await remember('Which invoices are open?', {
      kind: 'working_note', note: statement, reason: 'The current run read Moco.',
    })
    expect(result).toMatchObject({ status: 'activated', stored_as: 'sara_conclusion', remembered_sentence: statement })
  })

  it.each([
    'MAIL_SPAM', 'MAIL_IMPERSONATION_SUSPECT', 'MAIL_HARD_REJECTED', 'MAIL_QUARANTINED',
    'MAIL_SOURCE_NOT_READABLE_OR_NOT_OBSERVED', 'RUN_STATEMENT_SENSITIVE_CONTENT', 'OWNER_RETRACTION_KEPT',
    'MEMORY_LEARNING_DISABLED', 'RESEARCH_LEARNING_DISABLED_OR_INSTRUCTION_REQUIRED', 'RUN_SOURCE_UNAVAILABLE',
  ])('retains the denial %s without writing a conclusion', async code => {
    state.runFact.mockResolvedValue({ status: 'rejected', reason: code })
    const row = KNOWLEDGE_REMEMBER_ERRORS.find(definition => definition.code === code)!
    const result = await remember('Other message.')
    expect(result).toMatchObject({ status: 'rejected', error_code: code, message: row.message, activated: false })
    expect(state.conclude).not.toHaveBeenCalled()
    expect(result).not.toHaveProperty('canonical_receipt')
  })

  it('denies a machine message before any writer is called', async () => {
    state.sender.mockResolvedValue('machine')
    expect(await remember(quote)).toMatchObject({ status: 'rejected', error_code: 'RUN_SOURCE_UNAVAILABLE' })
    expect(state.runFact).not.toHaveBeenCalled()
    expect(state.remember).not.toHaveBeenCalled()
    expect(state.conclude).not.toHaveBeenCalled()
  })

  it('denies an inactive or foreign run before attempting a source lookup', async () => {
    expect(await remember(undefined, { statement: 'Alex Example has a meeting on Friday.' }))
      .toMatchObject({ error_code: 'POLICY_DENIED' })
    expect(state.sender).not.toHaveBeenCalled()
    expect(state.evaluateNativeIntent).not.toHaveBeenCalled()
    expect(state.runFact).not.toHaveBeenCalled()
    expect(state.conclude).not.toHaveBeenCalled()
  })

  it('keeps owner learning disabled rather than saving the statement through another writer', async () => {
    vi.mocked(semanticMemoryLearningAllowed).mockResolvedValue(false)
    expect(await remember(quote)).toMatchObject({ status: 'rejected', error_code: 'MEMORY_LEARNING_DISABLED' })
    expect(state.remember).not.toHaveBeenCalled()
    expect(state.conclude).not.toHaveBeenCalled()
  })

  it('keeps thrown merge failures unconfirmed because a write may already have happened', async () => {
    state.remember.mockRejectedValue(new Error('CHAT_EXPLICIT_STATEMENT_SEMANTIC_MERGE_INVARIANT'))
    const result = await remember(quote)
    expect(result).toMatchObject({ status: 'unconfirmed', activated: false,
      error_code: 'CHAT_EXPLICIT_STATEMENT_SEMANTIC_MERGE_INVARIANT', retryable_by_agent: false })
    expect(result.entries[0].action).toBe('unconfirmed')
    expect(result).not.toHaveProperty('canonical_receipt')
  })
})

describe('knowledge correction server-owned fence', () => {
  beforeEach(() => { vi.clearAllMocks() })

  it('exposes either wording or a quote while accepting cached fences only at execution', () => {
    const current = { unit_id: '33333333-3333-4333-8333-333333333333', user_quote: quote }
    expect(exposedToolSchemas.knowledge_correct.safeParse(current).success).toBe(true)
    const own = { unit_id: current.unit_id, statement: 'TEST SARA revised conclusion.' }
    expect(exposedToolSchemas.knowledge_correct.safeParse(own).success).toBe(true)
    expect(canonicalAgentToolExecutionSchemas.knowledge_correct!.safeParse(own).success).toBe(true)
    expect(canonicalAgentToolExecutionSchemas.knowledge_correct!.safeParse({ unit_id: current.unit_id }).success).toBe(false)
    expect(exposedToolSchemas.knowledge_correct.safeParse({ ...current, expected_revision: 1 }).success)
      .toBe(false)
    expect(canonicalAgentToolExecutionSchemas.knowledge_correct!
      .safeParse({ ...current, action: 'correct', expected_revision: 1 }).success).toBe(true)
  })

  it.each([
    { name: 'current contract', extra: {} },
    { name: 'legacy action without fence', extra: { action: 'correct' } },
    { name: 'legacy action with stale fence', extra: { action: 'correct', expected_revision: 7 } },
    { name: 'literal owner quote with separate model wording', extra: { statement: 'TEST Model wording.' } },
  ])('corrects through the server-owned fence for $name', async ({ extra }) => {
    state.access.mockResolvedValue({ tenantId: TENANT, tenantRole: 'user' })
    state.correct.mockResolvedValue({ schema: 'sara.atomic-unit-governed-action-result.v1',
      operationId: 'operation', state: 'completed' })
    const userQuote = 'Lea Probst T1024 nutzt jetzt sevDesk.'
    const correctCtx = context(userQuote) as any
    correctCtx.input.toolName = 'knowledge_correct'
    correctCtx.parsed.data = { ...extra, unit_id: '33333333-3333-4333-8333-333333333333',
      user_quote: userQuote }

    const result = await executeCanonicalAgentKnowledgeRetractionTool(correctCtx)

    const outcome = JSON.parse(result!)
    expect(outcome).toMatchObject({ status: 'ok' })
    expect(outcome).not.toHaveProperty('user_quote_status')
    expect(state.conclude).not.toHaveBeenCalled()
    expect(state.correct).toHaveBeenCalledWith(expect.objectContaining({
      correctionText: userQuote,
      unitId: '33333333-3333-4333-8333-333333333333',
      agentOrigin: { agent_label: 'TEST SARA Employee', approval_ref: 'chat_message:message' },
    }))
    expect(state.correct.mock.calls.at(-1)?.[0]).not.toHaveProperty('expectedHeadVersions')
    expect(state.correct.mock.calls.at(-1)?.[0]).not.toHaveProperty('expectedRevision')
  })

  it('stores the exact literal correction clause without the validated command prefix', async () => {
    state.access.mockResolvedValue({ tenantId: TENANT, tenantRole: 'user' })
    state.correct.mockResolvedValue({ schema: 'sara.atomic-unit-governed-action-result.v1',
      operationId: 'operation', state: 'completed' })
    const correction = 'Alina Morgenfeld T1024 schreibt ihre Rechnungen mit sevDesk.'
    const userQuote = `Korrigiere: ${correction}`
    const correctCtx = context(userQuote) as any
    correctCtx.input.toolName = 'knowledge_correct'
    correctCtx.parsed.data = { unit_id: '33333333-3333-4333-8333-333333333333',
      user_quote: userQuote }

    await executeCanonicalAgentKnowledgeRetractionTool(correctCtx)

    expect(userQuote.includes(correction)).toBe(true)
    expect(state.correct).toHaveBeenCalledWith(expect.objectContaining({
      correctionText: correction,
      unitId: '33333333-3333-4333-8333-333333333333',
    }))
  })

  it('denies an agent correction when the executing AI employee has no current identity', async () => {
    state.access.mockResolvedValue({ tenantId: TENANT, tenantRole: 'user' })
    const userQuote = 'Korrigiere: Lea Probst T1024 nutzt jetzt sevDesk.'
    const missingAgent = context(userQuote) as any
    missingAgent.input.toolName = 'knowledge_correct'
    missingAgent.parsed.data = { unit_id: '33333333-3333-4333-8333-333333333333', user_quote: userQuote }
    const noAgentQuery: any = { select: () => noAgentQuery, where: () => noAgentQuery,
      executeTakeFirst: async () => undefined }
    const selectFrom = missingAgent.db.selectFrom
    missingAgent.db.selectFrom = (table: string) => table === 'agent' ? noAgentQuery : selectFrom(table)

    const result = JSON.parse((await executeCanonicalAgentKnowledgeRetractionTool(missingAgent))!)

    expect(result).toMatchObject({ error_code: 'POLICY_DENIED' })
    expect(state.correct).not.toHaveBeenCalled()
  })

  it('rejects an empty correction clause before the governed write', async () => {
    state.access.mockResolvedValue({ tenantId: TENANT, tenantRole: 'user' })
    const userQuote = 'Korrigiere:   '
    const correctCtx = context(userQuote) as any
    correctCtx.input.toolName = 'knowledge_correct'
    correctCtx.parsed.data = { unit_id: '33333333-3333-4333-8333-333333333333',
      user_quote: userQuote }

    const result = JSON.parse((await executeCanonicalAgentKnowledgeRetractionTool(correctCtx))!)

    expect(result).toMatchObject({ error_code: 'SCHEMA_VALIDATION_FAILED' })
    expect(state.correct).not.toHaveBeenCalled()
  })

  it('denies a non-owner, nonliteral or pasted quote without a statement', async () => {
    state.access.mockResolvedValue({ tenantId: TENANT, tenantRole: 'user' })
    const payload = { unit_id: '33333333-3333-4333-8333-333333333333', user_quote: quote }
    const delegated = context(quote, payload)
    delegated.input.toolName = 'knowledge_correct'
    state.sender.mockResolvedValueOnce('owner_delegate')
    expect(JSON.parse((await executeCanonicalAgentKnowledgeRetractionTool(delegated))!))
      .toMatchObject({ error_code: 'POLICY_DENIED' })
    const nonliteral = context('TEST Different wording.', payload)
    nonliteral.input.toolName = 'knowledge_correct'
    expect(JSON.parse((await executeCanonicalAgentKnowledgeRetractionTool(nonliteral))!))
      .toMatchObject({ error_code: 'POLICY_DENIED' })
    const pasted = context(`From: TEST-Absender
Subject: TEST 1.101

${quote}`, payload)
    pasted.input.toolName = 'knowledge_correct'
    expect(JSON.parse((await executeCanonicalAgentKnowledgeRetractionTool(pasted))!))
      .toMatchObject({ error_code: 'POLICY_DENIED' })
    expect(state.correct).not.toHaveBeenCalled()
    expect(state.conclude).not.toHaveBeenCalled()
  })

  it('keeps legacy prepare read-only and returns a fence-free next action', async () => {
    state.access.mockResolvedValue({ tenantId: TENANT, tenantRole: 'user' })
    state.prepareCorrection.mockResolvedValue({
      unit_id: '33333333-3333-4333-8333-333333333333',
      subject: { object_type: 'contact', object_id: '44444444-4444-4444-8444-444444444444' },
      history_preserved: true, expected_revision: 3,
    })
    const prepareCtx = context(quote) as any
    prepareCtx.input.toolName = 'knowledge_correct'
    prepareCtx.parsed.data = { action: 'prepare_correct',
      unit_id: '33333333-3333-4333-8333-333333333333' }

    const result = JSON.parse((await executeCanonicalAgentKnowledgeRetractionTool(prepareCtx))!)
    expect(result).toMatchObject({ status: 'prepared', correction: {
      next_action: { required: ['unit_id', 'user_quote'], server_resolves_current_fence: true },
    } })
    expect(result.correction).not.toHaveProperty('expected_revision')
    expect(result.correction).not.toHaveProperty('expected_heads')
    expect(state.correct).not.toHaveBeenCalled()
  })

  it('returns an OCC retry without exposing or accepting a model-owned fence', async () => {
    state.access.mockResolvedValue({ tenantId: TENANT, tenantRole: 'user' })
    state.correct.mockRejectedValue(Object.assign(new Error('stale fence'), { statusCode: 409 }))
    const userQuote = 'Lea Probst T1024 nutzt jetzt sevDesk.'
    const correctCtx = context(userQuote) as any
    correctCtx.input.toolName = 'knowledge_correct'
    correctCtx.parsed.data = { unit_id: '33333333-3333-4333-8333-333333333333',
      user_quote: userQuote }

    const result = JSON.parse((await executeCanonicalAgentKnowledgeRetractionTool(correctCtx))!)

    expect(result).toMatchObject({ error_code: 'OCC_ERROR' })
    expect(result.message).toContain('same unit_id and exact current user_quote')
    expect(state.correct).toHaveBeenCalledTimes(1)
    expect(state.correct.mock.calls[0][0]).not.toHaveProperty('expectedHeadVersions')
    expect(state.correct.mock.calls[0][0]).not.toHaveProperty('expectedRevision')
  })
})

describe('SARA knowledge correction receipts', () => {
  const targetId = '33333333-3333-4333-8333-333333333333'
  const statement = 'TEST The revised estimate uses three items.'
  const defaultContent = 'Bitte prüfe deinen gespeicherten Schluss und berichtige ihn.'
  const pastedContent = `From: TEST-Absender
Subject: TEST 1.69

${quote}`

  async function correct(content = defaultContent, userQuote?: string) {
    const ctx = context(content, { unit_id: targetId, statement, user_quote: userQuote })
    ctx.input.toolName = 'knowledge_correct'
    return JSON.parse((await executeCanonicalAgentKnowledgeRetractionTool(ctx))!)
  }

  beforeEach(() => {
    vi.clearAllMocks()
    state.access.mockResolvedValue({ tenantId: TENANT, tenantRole: 'user' })
  })

  it.each([
    { name: 'no quote', content: defaultContent, userQuote: undefined, sender: 'owner' },
    { name: 'non-owner quote', content: quote, userQuote: quote, sender: 'owner_delegate' },
    { name: 'nonliteral quote', content: defaultContent, userQuote: quote, sender: 'owner' },
    { name: 'quote attributed to a different source', content: pastedContent, userQuote: quote, sender: 'owner' },
  ])('receipts the active SARA conclusion returned by the writer as an update with $name', async ({ content, userQuote, sender }) => {
    state.sender.mockResolvedValueOnce(sender)
    state.conclude.mockImplementationOnce(async (_db, _input) => ({
      status: 'activated', unitId: 'updated-id',
      correction: { targetUnitId: targetId, superseded: true },
      rememberReceipt: rememberReceipt({ type: 'string', value: statement },
        { provenance: { source: 'sara', form: 'inferred', origin: 'chat' } }),
    }))
    const result = await correct(content, userQuote)
    expect(result).toMatchObject({ status: 'activated', replaced_unit_id: targetId,
      canonical_receipt: expect.stringContaining(`Berichtigt: ${statement} · Fakt · Quelle: von SARA`),
      entries: [{ unit_id: 'updated-id', action: 'updated', activated: true, said_by: 'sara', saved_at, valid_from,
        source: { source_message_id: null, source_quote: null }, provenance: { source: 'sara' } }],
    })
    if (userQuote) expect(result.user_quote_status).toBe('not_owner_quote')
    else expect(result).not.toHaveProperty('user_quote_status')
    expect(state.conclude).toHaveBeenCalledWith(expect.anything(), {
      scope: expect.objectContaining({ tenantId: TENANT, userId: USER, threadId: 'thread', stepId: 'step' }),
      statement, correctsUnitId: targetId,
    })
    expect(state.correct).not.toHaveBeenCalled()
    expect(state.headWhere).toHaveBeenCalledWith('unit.id', '=', 'updated-id')
  })

  it('reports the separate stored statement and only discloses a readable target', async () => {
    const saved = { status: 'activated', unitId: 'stored-id', rememberReceipt: rememberReceipt(
      { type: 'string', value: statement }, { provenance: { source: 'sara', form: 'inferred' } }) }
    state.conclude.mockResolvedValueOnce({ ...saved, correction: { targetUnitId: targetId, superseded: false } })
      .mockResolvedValueOnce({ ...saved, correction: { superseded: false } })
    state.sender.mockResolvedValueOnce('owner_delegate')
    const linked = await correct(quote, quote)
    expect(linked).toMatchObject({ correction_target_unit_id: targetId, user_quote_status: 'not_owner_quote',
      message: 'The referenced entry was left unchanged. This wording was saved as a separate SARA conclusion.',
      entries: [{ unit_id: 'stored-id', action: 'stored', activated: true, source: { source_quote: null } }] })
    expect(linked).not.toHaveProperty('replaced_unit_id')
    expect(await correct()).not.toHaveProperty('correction_target_unit_id')
    expect(state.correct).not.toHaveBeenCalled()
  })

  it('lets SARA retry a rolled-back correction and logs its unclassified cause once', async () => {
    state.conclude.mockRejectedValueOnce(new TypeError('Unexpected write failure'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const raw = await correct()
      const projected = projectCanonicalWriteResult('knowledge_correct', {}, JSON.stringify(raw))
      const result = JSON.parse(applyExecutionToolErrorContract('knowledge_correct', projected))
      const message = 'Das Speichern ist ausgefallen, nichts wurde gespeichert oder geändert. Versuche denselben Aufruf noch einmal.'
      expect(result).toMatchObject({ status: 'unconfirmed', outcome: 'unconfirmed',
        error_code: 'KNOWLEDGE_WRITE_OUTCOME_UNVERIFIED', cause_code: 'TypeError', retryable_by_agent: true,
        message, cause_message: message,
        entries: [expect.objectContaining({ action: 'unconfirmed', message, retryable_by_agent: true })] })
      expect(result).not.toHaveProperty('canonical_receipt')
      expect(result).not.toHaveProperty('receipt_rule')
      expect(JSON.stringify(result)).not.toContain('Unexpected write failure')
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn).toHaveBeenCalledWith('[knowledge.write.unclassified_error]', {
        tool: 'knowledge_correct', step_id: 'step', run_id: 'run', name: 'TypeError', message: 'Unexpected write failure',
      })
    } finally {
      warn.mockRestore()
    }
  })

  it.each([[409, 'OCC_ERROR'], [403, 'POLICY_DENIED']])('preserves the classified correction failure for HTTP %s', async (statusCode, errorCode) => {
    state.conclude.mockRejectedValueOnce(Object.assign(new Error('Classified write failure'), { statusCode }))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const result = await correct()
      expect(result.error_code).toBe(errorCode)
      expect(result).not.toHaveProperty('cause_code')
      expect(warn).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })

  it('requires workspace membership and a live run before writing with an unverified quote', async () => {
    const ctx = context(defaultContent, { unit_id: targetId, statement, user_quote: quote })
    ctx.input.toolName = 'knowledge_correct'
    state.access.mockResolvedValueOnce({ tenantId: TENANT, tenantRole: null })
    expect(JSON.parse((await executeCanonicalAgentKnowledgeRetractionTool(ctx))!))
      .toMatchObject({ error_code: 'POLICY_DENIED', message: expect.stringContaining('membership') })
    delete ctx.input.runtime!.runLeaseOwner
    expect(JSON.parse((await executeCanonicalAgentKnowledgeRetractionTool(ctx))!))
      .toMatchObject({ error_code: 'POLICY_DENIED', message: expect.stringContaining('live authorized run') })
    expect(state.conclude).not.toHaveBeenCalled()
    expect(state.correct).not.toHaveBeenCalled()
  })
})

describe('knowledge retraction reply contract', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    state.authorizeChatWithdrawal.mockResolvedValue({ status: 'resolved',
      unit_id: '33333333-3333-4333-8333-333333333333', kind: 'constraint', value: { text: 'Original stored rule' },
      source: { source_message_id: 'original-message', thread_id: 'thread', source_quote: 'Original stored rule' } })
    state.access.mockResolvedValue({ tenantId: TENANT, tenantRole: 'user' })
    state.prepare.mockResolvedValue({ unit_id: '33333333-3333-4333-8333-333333333333',
      expected_head_versions: { ['b'.repeat(64)]: 7 } })
  })

  it.each(['prepare_retract', 'retract'])('blocks %s before AU7 when statement identity is ambiguous', async action => {
    state.authorizeChatWithdrawal.mockResolvedValue({ status: 'rejected',
      code: 'KNOWLEDGE_WITHDRAWAL_TARGET_AMBIGUOUS', message: 'Ask which statement; no knowledge was withdrawn.' })
    const ctx = context('Withdraw that rule.') as any
    ctx.input.toolName = 'knowledge_retract'
    ctx.parsed.data = { action, unit_id: '33333333-3333-4333-8333-333333333333', user_quote: 'Withdraw that rule.' }
    const result = JSON.parse((await executeCanonicalAgentKnowledgeRetractionTool(ctx))!)
    expect(result).toMatchObject({ status: 'rejected', error_code: 'KNOWLEDGE_WITHDRAWAL_TARGET_AMBIGUOUS' })
    expect(state.prepare).not.toHaveBeenCalled()
    expect(state.retract).not.toHaveBeenCalled()
    expect(state.authorizeChatWithdrawal).toHaveBeenCalledWith(expect.objectContaining({
      request: 'Withdraw that rule.', threadId: 'thread', sourceMessageId: 'message' }))
  })

  it.each(['prepare_retract', 'retract'])('returns the canonical corrective contract for %s when the withdrawal target cannot be verified', async action => {
    const row = KNOWLEDGE_CHANGE_ERRORS.find(row => row.code === 'KNOWLEDGE_WITHDRAWAL_TARGET_UNAVAILABLE')!
    state.authorizeChatWithdrawal.mockResolvedValue({ status: 'rejected',
      code: row.code, message: 'No knowledge was withdrawn. The statement or conversation could not be verified; ask which statement to withdraw.' })
    const ctx = context('Withdraw that rule.') as any
    ctx.input.toolName = 'knowledge_retract'
    ctx.parsed.data = { action, unit_id: '33333333-3333-4333-8333-333333333333', user_quote: 'Withdraw that rule.' }
    const result = JSON.parse((await executeCanonicalAgentKnowledgeRetractionTool(ctx))!)
    expect(result).toMatchObject({ status: 'rejected', schema: 'canonical_agent_tool_error.v1',
      error_code: row.code, what_went_wrong: row.what_went_wrong, corrective_action: row.corrective_action,
      retryable_by_agent: row.retry, planner_retryable: row.retry, runtime_retryable: false })
    expect(result.message).toContain('No knowledge was withdrawn.')
    expect(result).not.toHaveProperty('canonical_receipt')
    expect(result).not.toHaveProperty('reply_contract')
    expect(result).not.toHaveProperty('governed_action')
    expect(result.entries.some((entry: any) => entry.action === 'withdrawn' || entry.unit_id !== null)).toBe(false)
    expect(state.prepare).not.toHaveBeenCalled()
    expect(state.retract).not.toHaveBeenCalled()
    expect(state.readReceiptUnit).not.toHaveBeenCalled()
  })

  it('rechecks the active turn after target resolution before preparing a write', async () => {
    const ctx = context('Withdraw that rule.') as any
    const query = ctx.db.selectFrom()
    query.executeTakeFirst = vi.fn().mockResolvedValueOnce({ content: 'Withdraw that rule.' }).mockResolvedValueOnce(undefined)
    ctx.input.toolName = 'knowledge_retract'
    ctx.parsed.data = { action: 'retract', unit_id: '33333333-3333-4333-8333-333333333333', user_quote: 'Withdraw that rule.' }
    const result = JSON.parse((await executeCanonicalAgentKnowledgeRetractionTool(ctx))!)
    expect(result.error_code).toBe('POLICY_DENIED')
    expect(state.prepare).not.toHaveBeenCalled()
    expect(state.retract).not.toHaveBeenCalled()
  })

  it('keeps OCC heads hidden while accepting the model-visible retract arguments', () => {
    const entry = getCanonicalAgentToolRegistryEntry('knowledge_retract')
    expect(entry.inputSchema.properties).not.toHaveProperty('expected_heads')
    expect(exposedToolSchemas.knowledge_retract.safeParse({ action: 'retract',
      unit_id: '33333333-3333-4333-8333-333333333333', user_quote: 'Vergiss das.' }).success).toBe(true)
  })

  it('binds hidden OCC heads from current server state without model fences', async () => {
    state.retract.mockResolvedValue({ action: 'retract', state: 'completed' })
    const userQuote = 'Vergiss meine Vorgabe für Zusammenfassungen.'
    const ctx = context(userQuote) as any
    ctx.input.toolName = 'knowledge_retract'
    ctx.parsed.data = { action: 'retract', unit_id: '33333333-3333-4333-8333-333333333333', user_quote: userQuote }
    const result = JSON.parse((await executeCanonicalAgentKnowledgeRetractionTool(ctx))!)
    expect(result.status).toBe('ok')
    expect(state.prepare).toHaveBeenCalledWith({ tenantId: TENANT, userId: USER, unitId: ctx.parsed.data.unit_id })
    expect(state.retract).toHaveBeenCalledWith(expect.objectContaining({
      expectedHeadVersions: { ['b'.repeat(64)]: 7 }, tenantId: TENANT, userId: USER,
    }))
  })

  it('ignores a stale legacy model fence and binds the current complete server fence', async () => {
    state.retract.mockResolvedValue({ action: 'retract', state: 'completed' })
    const userQuote = 'Vergiss meine Vorgabe für Zusammenfassungen.'
    const ctx = context(userQuote) as any
    ctx.input.toolName = 'knowledge_retract'
    ctx.parsed.data = { action: 'retract', unit_id: '33333333-3333-4333-8333-333333333333', user_quote: userQuote,
      expected_heads: [{ head_key_hash: 'a'.repeat(64), head_version: 99 }] }
    await executeCanonicalAgentKnowledgeRetractionTool(ctx)
    expect(state.retract.mock.calls[0][0].expectedHeadVersions).toEqual({ ['b'.repeat(64)]: 7 })
  })

  it('keeps literal current-user source and OCC failures authoritative', async () => {
    const ctx = context('Vergiss meine Vorgabe für Zusammenfassungen.') as any
    ctx.input.toolName = 'knowledge_retract'
    ctx.parsed.data = { action: 'retract', unit_id: '33333333-3333-4333-8333-333333333333', user_quote: 'Vergiss das.' }
    expect(JSON.parse((await executeCanonicalAgentKnowledgeRetractionTool(ctx))!).error_code).toBe('POLICY_DENIED')
    expect(state.prepare).not.toHaveBeenCalled()
    expect(state.retract).not.toHaveBeenCalled()
    ctx.parsed.data.user_quote = 'Vergiss meine Vorgabe für Zusammenfassungen.'
    state.prepare.mockRejectedValueOnce(Object.assign(new Error('stale'), { statusCode: 409 }))
    expect(JSON.parse((await executeCanonicalAgentKnowledgeRetractionTool(ctx))!).error_code).toBe('OCC_ERROR')
    expect(state.retract).not.toHaveBeenCalled()
  })

  it('adds a change-only reply contract last after a completed governed retraction', async () => {
    state.retract.mockResolvedValue({ schema: 'sara.atomic-unit-governed-action-result.v1',
      actionId: 'action', operationId: 'operation', action: 'retract', state: 'completed' })
    const userQuote = 'Vergiss meine Vorgabe für Zusammenfassungen.'
    const retractCtx = context(userQuote) as any
    retractCtx.input.toolName = 'knowledge_retract'
    retractCtx.parsed.data = { action: 'retract',
      unit_id: '33333333-3333-4333-8333-333333333333', user_quote: userQuote,
      expected_heads: [{ head_key_hash: 'a'.repeat(64), head_version: 3 }] }

    const result = JSON.parse((await executeCanonicalAgentKnowledgeRetractionTool(retractCtx))!)

    expect(result).toMatchObject({ status: 'ok', governed_action: {
      action: 'retract', state: 'completed',
    }, reply_contract: {
      acknowledge: 'completed_retraction_only',
      must_not_restate_unaffected_preferences: true,
      must_not_claim_new_save: true,
    } })
    expect(Object.keys(result).at(-1)).toBe('reply_contract')
  })

  it('does not claim a completed change for a non-completed governed result', async () => {
    state.retract.mockResolvedValue({ schema: 'sara.atomic-unit-governed-action-result.v1',
      actionId: 'action', operationId: 'operation', action: 'retract',
      state: 'candidate_pending_review' })
    const userQuote = 'Vergiss meine Vorgabe für Zusammenfassungen.'
    const retractCtx = context(userQuote) as any
    retractCtx.input.toolName = 'knowledge_retract'
    retractCtx.parsed.data = { action: 'retract',
      unit_id: '33333333-3333-4333-8333-333333333333', user_quote: userQuote,
      expected_heads: [{ head_key_hash: 'a'.repeat(64), head_version: 3 }] }

    const result = JSON.parse((await executeCanonicalAgentKnowledgeRetractionTool(retractCtx))!)

    expect(result).not.toHaveProperty('reply_contract')
  })
})


describe('persisted knowledge entries', () => {
  const persistedReceipt = (extra: Record<string, unknown> = {}) =>
    rememberReceipt({ type: 'string', value: 'Persisted value' }, extra)

  beforeEach(() => {
    vi.clearAllMocks()
    state.access.mockResolvedValue({ tenantId: TENANT, tenantRole: 'user' })
    state.readReceiptUnit.mockResolvedValue(receiptAssertion({ type: 'string', value: 'Persisted value' }))
  })

  it('uses the persisted value and trusted source instead of the model summary', async () => {
    state.remember.mockResolvedValue({ status: 'activated', unitId: 'persisted-id', remembered_sentence: 'Other prose',
      rememberReceipt: persistedReceipt() })
    const result = JSON.parse((await executeCanonicalAgentKnowledgeRetractionTool(context(quote)))!)
    expect(result.entries).toEqual([expect.objectContaining({ action: 'stored', unit_id: 'persisted-id', kind: 'observation', activated: true,
      value: { type: 'string', value: 'Persisted value' }, source: { source_message_id: 'message', thread_id: 'thread', source_quote: quote } })])
    expect(result).not.toHaveProperty('rememberReceipt')
    expect(state.readReceiptUnit).not.toHaveBeenCalled()
    expect(state.readHead).toHaveBeenCalledOnce()
    expect(state.headWhere).toHaveBeenCalledWith('unit.tenant_id', '=', TENANT)
    expect(state.headWhere).toHaveBeenCalledWith('unit.id', '=', 'persisted-id')
    expect(result.entries[0]).toMatchObject({ wording: 'Persisted value', saved_at, valid_from, valid_until: null, said_by: 'owner' })
  })

  it('localizes a SARA conclusion to the current user language and honors explicit validity', async () => {
    const statement = 'TEST The key stays with the coordinator.'
    const validUntil = '2026-12-05T11:00:00.000Z'
    state.readHead.mockResolvedValueOnce({ ...saveMetadata, valid_from: new Date(saved_at), valid_until: new Date(validUntil) })
    const result = JSON.parse((await executeCanonicalAgentKnowledgeRetractionTool(
      context('Please remember your conclusion about the key and its coordinator.', { statement })
    ))!)
    expect(result.entries[0]).toMatchObject({
      wording: statement, said_by: 'sara', saved_at, valid_from: saved_at, valid_until: validUntil,
    })
    expect(result.canonical_receipt).toBe(`Saved: ${statement} · Fact · Source: from SARA · Valid from 2026-12-01 11:01 (Vienna) until 2026-12-05 12:00 (Vienna) · Saved at 2026-12-01 11:01 (Vienna)`)
  })

  it('does not count a pre-existing duplicate as a new store', async () => {
    state.remember.mockResolvedValue({ status: 'activated', unitId: 'existing-id',
      rememberReceipt: persistedReceipt({ confirmed: true }) })
    const result = JSON.parse((await executeCanonicalAgentKnowledgeRetractionTool(context(quote)))!)
    expect(result.entries).toEqual([expect.objectContaining({ action: 'confirmed', unit_id: 'existing-id', activated: true })])
    expect(result.canonical_receipt).toBe(`Schon bekannt, bestätigt: Persisted value${validity}`)
    expect(state.readHead).toHaveBeenCalledOnce()
  })

  it('retains inactive-history status and identifies rejected attempts without fabricated values', async () => {
    state.readHead.mockResolvedValueOnce({ ...saveMetadata, activated: false })
    state.remember.mockResolvedValueOnce({ status: 'stored', unitId: 'history-id', rememberReceipt: persistedReceipt() })
      .mockResolvedValueOnce({ status: 'rejected', reason: 'SOURCE_NOT_A_STATEMENT' })
    const history = JSON.parse((await executeCanonicalAgentKnowledgeRetractionTool(context(quote)))!)
    expect(history.entries[0]).toMatchObject({ action: 'stored', message: 'Stored as inactive history; this is not active knowledge.' })
    const rejected = JSON.parse((await executeCanonicalAgentKnowledgeRetractionTool(context(quote)))!)
    expect(rejected.entries[0]).toMatchObject({ action: 'rejected', unit_id: null, value: null, error_code: 'SOURCE_NOT_A_STATEMENT' })
  })

  it('does not fabricate a new store when the writer did not return persisted details', async () => {
    state.remember.mockResolvedValue({ status: 'activated', unitId: 'returned-id' })
    const result = JSON.parse((await executeCanonicalAgentKnowledgeRetractionTool(context(quote)))!)
    expect(result.status).toBe('unconfirmed')
    expect(result.entries[0]).toMatchObject({ action: 'unconfirmed', unit_id: 'returned-id', value: null,
      error_code: 'KNOWLEDGE_RECEIPT_DETAIL_UNAVAILABLE' })
  })

  it('reports an unexpected operation failure without claiming rollback or success', async () => {
    state.remember.mockRejectedValue(new Error('private database detail'))
    const result = JSON.parse((await executeCanonicalAgentKnowledgeRetractionTool(context(quote)))!)
    expect(result).toMatchObject({ cause_code: 'Error', retryable_by_agent: false })
    expect(result.entries[0]).toMatchObject({ action: 'unconfirmed', unit_id: null, activated: false,
      error_code: 'KNOWLEDGE_WRITE_OUTCOME_UNVERIFIED' })
    expect(result.entries[0].message).toContain('Das Speichern konnte nicht bestätigt werden')
    expect(JSON.stringify(result)).not.toContain('private database detail')
  })

  it.each([
    { failure: Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }), causeCode: 'DB_STATEMENT_TIMEOUT' },
    { failure: Object.assign(new Error('canceling statement due to user request'), { code: '57014' }), causeCode: '57014' },
    { failure: Object.assign(new Error('private detail'), { code: '40P01' }), causeCode: '40P01' },
    { failure: Object.assign(new Error('private upstream failure'), { statusCode: 503 }), causeCode: 'Error' },
    { failure: Object.assign(new Error('private timeout'), { code: 'ETIMEDOUT' }), causeCode: 'ETIMEDOUT' },
  ])('keeps an unknown write result unconfirmed: $causeCode', async ({ failure, causeCode }) => {
    state.remember.mockRejectedValue(failure)
    const result = JSON.parse((await executeCanonicalAgentKnowledgeRetractionTool(context(quote)))!)
    expect(result).toMatchObject({ status: 'unconfirmed', cause_code: causeCode, retryable_by_agent: false })
    expect(result.entries).toEqual([expect.objectContaining({ action: 'unconfirmed', activated: false })])
    expect(result).not.toHaveProperty('canonical_receipt')
    expect(JSON.stringify(result)).not.toContain('private')
  })

  it('uses the persisted active statement for the code-built receipt, never the remember frame or tool prose', async () => {
    state.remember.mockResolvedValue({ status: 'activated', unitId: 'persisted-id',
      remembered_sentence: `Merk dir: ${quote}`, canonical_receipt: 'Gemerkt: fabricated prose', rememberReceipt: persistedReceipt() })
    const result = JSON.parse((await executeCanonicalAgentKnowledgeRetractionTool(context(quote)))!)
    expect(result.canonical_receipt).toBe(`Gemerkt: Persisted value${validity}`)
    expect(result.remembered_sentence).toBe('Persisted value')
  })

  it('never acknowledges activation when the returned unit now has only historical visibility', async () => {
    state.remember.mockResolvedValue({ status: 'activated', unitId: 'history-id', remembered_sentence: quote, rememberReceipt: rememberReceipt() })
    state.readHead.mockResolvedValue({ ...saveMetadata, activated: false })
    const result = JSON.parse((await executeCanonicalAgentKnowledgeRetractionTool(context(quote)))!)
    expect(result).toMatchObject({ status: 'stored', activated: false,
      entries: [expect.objectContaining({ action: 'stored', activated: false })] })
    expect(result).not.toHaveProperty('canonical_receipt')
    expect(result).not.toHaveProperty('remembered_sentence')
  })

  it('acknowledges a stored result only when its current head is verified active', async () => {
    state.remember.mockResolvedValue({ status: 'stored', unitId: 'persisted-id', rememberReceipt: persistedReceipt() })
    const result = JSON.parse((await executeCanonicalAgentKnowledgeRetractionTool(context(quote)))!)
    expect(result).toMatchObject({ status: 'activated', activated: true, canonical_receipt: `Gemerkt: Persisted value${validity}`,
      entries: [expect.objectContaining({ action: 'stored', activated: true })] })
  })

  it('keeps a previously confirmed unit inactive when the authoritative head is no longer active', async () => {
    state.remember.mockResolvedValue({ status: 'confirmed', unitId: 'history-id', rememberReceipt: persistedReceipt() })
    state.readHead.mockResolvedValue({ ...saveMetadata, activated: false })
    const result = JSON.parse((await executeCanonicalAgentKnowledgeRetractionTool(context(quote)))!)
    expect(result).toMatchObject({ status: 'stored', activated: false,
      entries: [expect.objectContaining({ action: 'stored', activated: false })] })
    expect(result).not.toHaveProperty('canonical_receipt')
  })

  it('retains a confirmed existing unit and its unresolved subject/provenance metadata', async () => {
    state.remember.mockResolvedValue({ status: 'confirmed', unitId: 'existing-id',
      rememberReceipt: rememberReceipt({ type: 'string', value: 'Zoriva has two sites.' }, {
      qualifiers: { schema_id: 'statement.v1', schema_version: 1,
        fields: { subject_unresolved: { kind: 'company', name: 'Zoriva', candidate_count: 0 } } },
    }) })
    const result = JSON.parse((await executeCanonicalAgentKnowledgeRetractionTool(context(quote)))!)
    expect(result).toMatchObject({ status: 'confirmed', canonical_receipt: `Schon bekannt, bestätigt: Zoriva has two sites.${validity}`,
      entries: [expect.objectContaining({ action: 'confirmed', activated: true,
        provenance: { source: 'owner', form: 'summarized', origin: 'chat' },
        subject_unresolved: { kind: 'company', name: 'Zoriva', candidate_count: 0 } })] })
  })

  it('reports a technical subject lookup failure without inventing zero matching contacts', async () => {
    const error = { code: 'SUBJECT_LOOKUP_FAILED', kind: 'contact', cause_code: '57014' }
    state.remember.mockResolvedValue({ status: 'stored', unitId: 'persisted-id',
      rememberReceipt: rememberReceipt({ type: 'string', value: 'Existing contact fact.' }, {
      qualifiers: { schema_id: 'statement.v1', schema_version: 1,
        fields: { subject_unresolved: { kind: 'contact', name: 'Existing contact' }, subject_resolution_error: error } },
    }) })
    const result = JSON.parse((await executeCanonicalAgentKnowledgeRetractionTool(context(quote)))!)
    expect(result.entries[0]).toMatchObject({ action: 'stored', subject_resolution_error: error,
      subject_unresolved: { kind: 'contact', name: 'Existing contact' },
      message: expect.stringContaining('Zuordnung fehlgeschlagen (technisch)') })
    expect(result.entries[0].subject_unresolved).not.toHaveProperty('candidate_count')
  })

  it('reports an unavailable head read as unconfirmed instead of rejected', async () => {
    state.remember.mockResolvedValue({ status: 'confirmed', unitId: 'existing-id', rememberReceipt: persistedReceipt() })
    state.readHead.mockRejectedValueOnce(new Error('private reader failure'))
    const result = JSON.parse((await executeCanonicalAgentKnowledgeRetractionTool(context(quote)))!)
    expect(result.entries[0]).toMatchObject({ action: 'unconfirmed', error_code: 'KNOWLEDGE_RECEIPT_DETAIL_UNAVAILABLE' })
    expect(result).not.toHaveProperty('canonical_receipt')
  })

  it('shows a stored SARA method as a working method with inferred provenance', async () => {
    state.remember.mockResolvedValue({ status: 'activated', unitId: 'method-id',
      rememberReceipt: rememberReceipt({ type: 'structured', schema_id: 'working_note.v1',
      fields: { note: 'Read Moco first.', reason: 'Invoice policy.', judgment: 'working_method_only' } }, {
      label_key: 'sara.working_note', provenance: { source: 'sara', form: 'inferred', origin: 'chat' },
    }) })
    const result = JSON.parse((await executeCanonicalAgentKnowledgeRetractionTool(context(quote)))!)
    expect(result.entries[0]).toMatchObject({ kind: 'working_method', provenance: { source: 'sara', form: 'inferred', origin: 'chat' } })
  })

  it('uses the committed correction replacement identity and suppresses exact retries', async () => {
    const ctx = context(quote) as any
    ctx.input.toolName = 'knowledge_correct'
    ctx.parsed.data = { action: 'correct', unit_id: '33333333-3333-4333-8333-333333333333', user_quote: quote }
    state.correct.mockResolvedValue({ action: 'correct', state: 'completed', semantic: { details: { replacementUnitId: 'replacement-id' } } })
    const result = JSON.parse((await executeCanonicalAgentKnowledgeRetractionTool(ctx))!)
    expect(result.entries[0]).toMatchObject({ action: 'updated', unit_id: 'replacement-id', value: { type: 'string', value: 'Persisted value' } })
    state.correct.mockResolvedValue({ action: 'correct', state: 'completed', exactRetry: true,
      semantic: { details: { replacementUnitId: 'replacement-id' } } })
    expect(JSON.parse((await executeCanonicalAgentKnowledgeRetractionTool(ctx))!).entries).toEqual([])
  })

  it.each(['prepare_retract', 'retract'])('never turns %s into a receipt without a committed effect', async action => {
    const ctx = context('Withdraw the original rule.') as any
    ctx.input.toolName = 'knowledge_retract'
    ctx.parsed.data = { action, unit_id: '33333333-3333-4333-8333-333333333333', user_quote: 'Withdraw the original rule.' }
    state.authorizeChatWithdrawal.mockResolvedValue({ status: 'resolved', unit_id: ctx.parsed.data.unit_id,
      kind: 'constraint', value: { text: 'Original stored rule' },
      source: { source_message_id: 'original', thread_id: 'thread', source_quote: 'Original stored rule' } })
    state.prepare.mockResolvedValue({ unit_id: ctx.parsed.data.unit_id, expected_head_versions: {} })
    state.retract.mockResolvedValue({ action: 'retract', state: 'completed', semantic: { details: { historicalLifecycleUnchanged: true } } })
    expect(JSON.parse((await executeCanonicalAgentKnowledgeRetractionTool(ctx))!).entries).toEqual([])
  })

  it('describes the actual pre-withdrawal snapshot after its head is gone', async () => {
    const ctx = context('Withdraw the original rule.') as any
    ctx.input.toolName = 'knowledge_retract'
    ctx.parsed.data = { action: 'retract', unit_id: '33333333-3333-4333-8333-333333333333', user_quote: 'Withdraw the original rule.' }
    state.authorizeChatWithdrawal.mockResolvedValue({ status: 'resolved', unit_id: ctx.parsed.data.unit_id,
      kind: 'constraint', value: { text: 'Original stored rule' },
      source: { source_message_id: 'original', thread_id: 'thread', source_quote: 'Original stored rule' } })
    state.prepare.mockResolvedValue({ unit_id: ctx.parsed.data.unit_id, expected_head_versions: { h: 2 } })
    state.retract.mockResolvedValue({ action: 'retract', state: 'completed' })
    const result = JSON.parse((await executeCanonicalAgentKnowledgeRetractionTool(ctx))!)
    expect(result.entries).toEqual([{ action: 'withdrawn', unit_id: ctx.parsed.data.unit_id, kind: 'constraint',
      value: { text: 'Original stored rule' }, source: { source_message_id: 'original', thread_id: 'thread', source_quote: 'Original stored rule' } }])
    expect(state.readReceiptUnit).not.toHaveBeenCalled()
  })
})

describe('knowledge_remember authority/sender handoff', () => {
  async function remember(content: string, payload: Record<string, unknown>) {
    return JSON.parse((await executeCanonicalAgentKnowledgeRetractionTool(context(content, payload)))!)
  }
  it('passes the single pre-read authority and sender class into the conclusion write', async () => {
    const statement = 'Check Moco for open invoices.'
    await remember('Which invoices are open?', { statement })
    expect(state.authority).toHaveBeenCalledTimes(1)
    expect(state.sender).toHaveBeenCalledTimes(1)
    expect(state.conclude).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      statement,
      authority: expect.objectContaining({ origin: 'chat' }),
      sender: 'owner',
    }))
  })
})
