import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../../../db/repositories/agentSession', async original => ({
  ...await original<object>(),
  listKnowledgeRememberChatProofsPage: vi.fn(),
}))
vi.mock('../../../../services/atomic-units/KnowledgeRetractionService', () => ({
  KnowledgeRetractionService: vi.fn(),
}))
vi.mock('../../../../coreengine/coreEngine', () => ({ coreEngine: { execute: vi.fn() } }))
vi.mock('./documentOutputReadiness', () => ({ waitForChatDocumentPdfs: vi.fn(async () => undefined) }))
vi.mock('./presentationCompletionReply', () => ({
  loadPresentationCompletionReply: vi.fn(async () => null),
  plainResponseOptions: vi.fn(),
}))
vi.mock('../../../../services/audio-presentation/presentationCompletionReply', () => ({
  checkPresentationCompletionCounts: vi.fn(),
  measuredPresentationFactsLine: vi.fn(),
  removePresentationReplyInternalIds: vi.fn((content: string) => content),
  verifyPresentationCompletionReply: vi.fn(() => []),
}))

import { coreEngine } from '../../../../coreengine/coreEngine'
import { listKnowledgeRememberChatProofsPage } from '../../../../db/repositories/agentSession'
import { executeCanonicalAgentChatTool } from './chatTools'

const THREAD_ID = '11111111-1111-4111-8111-111111111111'
const SESSION_ID = '33333333-3333-4333-8333-333333333333'
const RUN_ID = '44444444-4444-4444-8444-444444444444'
const TURN_ID = '55555555-5555-4555-8555-555555555555'
const SOURCE_ID = '66666666-6666-4666-8666-666666666666'
const PREFERENCE_QUOTE = 'Zusammenfassungen bitte immer als genau drei Aufzählungspunkte.'

function preferenceReceiptRow(overrides: Record<string, unknown> = {}) {
  const sourceQuote = `Merk dir: ${PREFERENCE_QUOTE}`
  return {
    step_tenant_id: 'tenant', step_session_id: SESSION_ID, step_run_id: RUN_ID,
    step_status: 'completed', result_status: 'success',
    input_json: { kind: 'preference', source_quote: sourceQuote },
    result_json: { tool_result: JSON.stringify({ status: 'activated',
      remembered_sentence: PREFERENCE_QUOTE, subject_user_id: 'owner' }) },
    turn_id: TURN_ID, turn_tenant_id: 'tenant', requested_by_user_id: 'owner',
    user_message_id: SOURCE_ID, source_message_id: SOURCE_ID,
    turn_thread_id: THREAD_ID, source_thread_id: THREAD_ID, source_role: 'user',
    source_content: sourceQuote, superseded_by_message_id: null,
    ai_context_enabled: true, ...overrides,
  }
}

const FACT_QUOTE = 'Lea Probst T1400 schreibt ihre Rechnungen mit Moco.'
function factReceiptRow(overrides: Record<string, unknown> = {}) {
  const sourceQuote = `Merk dir: ${FACT_QUOTE}`
  return preferenceReceiptRow({
    input_json: { kind: 'fact', source_quote: sourceQuote },
    result_json: { tool_result: { status: 'activated', activated: true, unitId: 'saved-fact',
      remembered_sentence: FACT_QUOTE, canonical_receipt: `Gemerkt: ${FACT_QUOTE}`,
      entries: [{ action: 'stored', activated: true, unit_id: 'saved-fact',
        value: { type: 'string', value: FACT_QUOTE },
        source: { source_message_id: SOURCE_ID, thread_id: THREAD_ID, source_quote: sourceQuote } }],
    } },
    source_content: sourceQuote, ...overrides,
  })
}

async function executeWith(rows: Record<string, unknown>[], content: string) {
  type ReceiptPage = Awaited<ReturnType<typeof listKnowledgeRememberChatProofsPage>>
  vi.mocked(listKnowledgeRememberChatProofsPage).mockResolvedValue({ rows: rows as ReceiptPage['rows'], next: null })
  const execute = vi.mocked(coreEngine.execute).mockResolvedValue({ status: 'success',
    execution: { status: 'success' },
    data: [{ type: 'chat.message.create.result', message: { id: 'reply' } }] } as any)
  const payload = { thread_id: THREAD_ID, agent_session_id: SESSION_ID,
    agent_session_run_id: RUN_ID, chat_turn_id: TURN_ID, content }
  await executeCanonicalAgentChatTool({
    input: { tenantId: 'tenant', userId: 'owner', agentId: 'agent',
      toolName: 'chat_message_create', payload,
      runtime: { sessionId: SESSION_ID, runId: RUN_ID, chatTurnId: TURN_ID,
        sourceMessageId: SOURCE_ID } },
    db: {} as Parameters<typeof executeCanonicalAgentChatTool>[0]['db'],
    parsed: { data: payload },
  })
  return execute
}

describe('chat canonical remember receipt', () => {
  afterEach(() => vi.clearAllMocks())

  it('appends exact stored quotes to the one canonical Chat write', async () => {
    const second = 'Beginne Antworten bitte immer direkt mit dem Ergebnis.'
    const execute = await executeWith([
      preferenceReceiptRow(),
      preferenceReceiptRow({ input_json: { kind: 'preference', source_quote: `Merk dir: ${second}` },
        result_json: { tool_result: { status: 'activated', remembered_sentence: second,
          subject_user_id: 'owner' } }, source_content: `Merk dir: ${second}` }),
    ], 'Verstanden.')

    expect(execute).toHaveBeenCalledOnce()
    expect((execute.mock.calls[0]![0].raw_intent as any).payload.content).toBe(
      `Verstanden.\n\nGemerkt: ${PREFERENCE_QUOTE}\nGemerkt: ${second}`
    )
  })

  it('keeps each exact verified receipt once while preserving unrelated model prose', async () => {
    const unverified = 'Eine andere Aussage bleibt unverändert.'
    const execute = await executeWith([
      preferenceReceiptRow(),
      preferenceReceiptRow(),
    ], [
      'Gespeichert: Ich antworte künftig entsprechend.',
      '',
      `Gemerkt: ${PREFERENCE_QUOTE}`,
      '',
      `Gemerkt: ${PREFERENCE_QUOTE}`,
      '',
      `Gemerkt: ${unverified}`,
      `Hinweis zu Gemerkt: ${PREFERENCE_QUOTE}`,
    ].join('\n'))

    expect(execute).toHaveBeenCalledOnce()
    expect((execute.mock.calls[0]![0].raw_intent as any).payload.content).toBe([
      'Gespeichert: Ich antworte künftig entsprechend.',
      '',
      `Gemerkt: ${unverified}`,
      `Hinweis zu Gemerkt: ${PREFERENCE_QUOTE}`,
      '',
      `Gemerkt: ${PREFERENCE_QUOTE}`,
    ].join('\n'))
  })

  it.each([
    ['no echo', ''],
    ['ASCII quotes', 'Saved: TEST The key stays with the "coordinator".'],
    ['list marker', '- Saved: TEST The key stays with the “coordinator”.'],
    ['bold', '**Saved:** TEST The key stays with the “coordinator”.'],
    ['old provenance prefix', 'Gemerkt: SARA concluded: TEST The key stays with the “coordinator”.'],
    ['wrapped paragraph', 'Schon bekannt, bestätigt: TEST The key stays\nwith the “coordinator”.'],
  ])('appends a saved SARA conclusion once with %s', async (_label, echo) => {
    const wording = 'TEST The key stays with the “coordinator”.'
    const canonical = `Saved: ${wording} · Fact · Source: from SARA · Valid from 2026-12-01 11:00 (Vienna) until withdrawn · Saved at 2026-12-01 11:01 (Vienna)`
    const row = factReceiptRow({ step_tool_key: 'knowledge_remember', input_json: { statement: wording },
      result_json: { tool_result: { canonical_receipt: canonical, receipt_locale: 'en', remembered_sentence: wording,
        entries: [{ action: 'stored', activated: true, unit_id: 'sara-unit', kind: 'observation', wording,
          value: { type: 'string', value: wording }, said_by: 'sara', source: { thread_id: THREAD_ID },
          saved_at: '2026-12-01T10:01:00.000Z', valid_from: '2026-12-01T10:00:00.000Z', valid_until: null }],
      } },
    })
    const content = ['Understood.', echo, canonical].filter(Boolean).join('\n\n')
    const execute = await executeWith([row, row], content)
    expect((execute.mock.calls[0]![0].raw_intent as any).payload.content).toBe(`Understood.\n\n${canonical}`)
  })

  it('preserves different statements, bare prose, and text adjacent to a normalized echo', async () => {
    const echo = `- **Gemerkt:** ${FACT_QUOTE} · Fakt · Quelle: von dir gesagt`
    const otherText = [
      'Gemerkt: Lea Probst T1400 schreibt ihre Rechnungen mit einer anderen Software.',
      `${FACT_QUOTE} This is ordinary prose.`,
      `Gemerkt: ${FACT_QUOTE} This is additional information.`,
      `Gemerkt: ${FACT_QUOTE} · This is additional information.`,
    ].join('\n')
    const execute = await executeWith([factReceiptRow()], `${echo}\n${otherText}`)

    expect((execute.mock.calls[0]![0].raw_intent as any).payload.content)
      .toBe(`${otherText}\n\nGemerkt: ${FACT_QUOTE}`)
  })

  it('moves an exact multiline correction receipt to one occurrence and keeps the rest of the reply', async () => {
    const wording = 'TEST First part.\n\nTEST Second part.'
    const canonical = `Berichtigt: ${wording} · Fakt · Quelle: von dir gesagt · Gilt ab 2026-12-01 11:00 (Wien) bis auf Widerruf · Gespeichert am 2026-12-01 11:01 (Wien)`
    const row = factReceiptRow({ step_tool_key: 'knowledge_correct', input_json: { user_quote: FACT_QUOTE },
      result_json: { tool_result: { canonical_receipt: canonical, receipt_locale: 'de', remembered_sentence: wording,
        entries: [{ action: 'updated', activated: true, unit_id: 'corrected-unit', kind: 'observation',
          wording, value: { type: 'string', value: wording }, said_by: 'owner',
          source: { thread_id: THREAD_ID, source_message_id: SOURCE_ID, source_quote: FACT_QUOTE },
          saved_at: '2026-12-01T10:01:00.000Z', valid_from: '2026-12-01T10:00:00.000Z', valid_until: null }],
      } },
    })
    const execute = await executeWith([row], `Verstanden.\n\n${canonical}\n\n${canonical}\n\nDanke.`)
    expect((execute.mock.calls[0]![0].raw_intent as any).payload.content).toBe(`Verstanden.\n\nDanke.\n\n${canonical}`)
  })

  it('keeps the exact raw receipt for a completed legacy preference write', async () => {
    const legacySourceQuote = `Merk dir: ${PREFERENCE_QUOTE}`
    const execute = await executeWith([
      preferenceReceiptRow({ result_json: { tool_result: JSON.stringify({ status: 'activated',
        remembered_sentence: legacySourceQuote, subject_user_id: 'owner' }) } }),
    ], 'Verstanden.')

    expect(execute).toHaveBeenCalledOnce()
    expect((execute.mock.calls[0]![0].raw_intent as any).payload.content).toBe(
      `Verstanden.\n\nGemerkt: ${legacySourceQuote}`
    )
  })

  it('gives an activated fact the same exact, deduplicated canonical receipt as a preference', async () => {
    const execute = await executeWith([
      factReceiptRow(), factReceiptRow(), preferenceReceiptRow(),
    ], `Verstanden.\n\nGemerkt: ${FACT_QUOTE}\nGemerkt: ${FACT_QUOTE}`)

    expect((execute.mock.calls[0]![0].raw_intent as any).payload.content).toBe(
      `Verstanden.\n\nGemerkt: ${FACT_QUOTE}\nGemerkt: ${PREFERENCE_QUOTE}`
    )
  })

  it('supplies the literal fact receipt even when the model chooses another save wording', async () => {
    const execute = await executeWith([factReceiptRow()], 'Gespeichert.')
    expect((execute.mock.calls[0]![0].raw_intent as any).payload.content)
      .toBe(`Gespeichert.\n\nGemerkt: ${FACT_QUOTE}`)
  })

  it.each(['stored', 'confirmed'] as const)('appends a verified %s statement independently of its remember-frame quote', async action => {
    const statement = 'Lea Probst verwendet Moco zur Rechnungsstellung.'
    const sourceQuote = `Merk dir: ${FACT_QUOTE}`
    const receipt = `${action === 'confirmed' ? 'Schon bekannt, bestätigt' : 'Gemerkt'}: ${statement}`
    const execute = await executeWith([factReceiptRow({ result_json: { tool_result: {
      status: action === 'confirmed' ? 'confirmed' : 'activated', activated: true, unitId: 'saved-fact',
      remembered_sentence: statement, canonical_receipt: receipt,
      entries: [{ action, activated: true, unit_id: 'saved-fact', value: { type: 'string', value: statement },
        source: { source_message_id: SOURCE_ID, thread_id: THREAD_ID, source_quote: sourceQuote } }],
    } } })], `Verstanden.\n\n${receipt}\n${receipt}`)
    expect((execute.mock.calls[0]![0].raw_intent as any).payload.content).toBe(`Verstanden.\n\n${receipt}`)
  })

  it.each(['unconfirmed', 'stored'] as const)('does not append a %s result with no active head', async status => {
    const execute = await executeWith([factReceiptRow({ result_json: { tool_result: {
      status, activated: false, unitId: 'saved-fact', remembered_sentence: FACT_QUOTE,
      canonical_receipt: `Gemerkt: ${FACT_QUOTE}`,
      entries: [{ action: status, activated: false, unit_id: 'saved-fact',
        value: { type: 'string', value: FACT_QUOTE },
        source: { source_message_id: SOURCE_ID, thread_id: THREAD_ID, source_quote: `Merk dir: ${FACT_QUOTE}` } }],
    } } })], 'Der Stand ist nicht bestätigt.')
    expect((execute.mock.calls[0]![0].raw_intent as any).payload.content).toBe('Der Stand ist nicht bestätigt.')
  })

  it('does not append a receipt whose claimed sentence differs from its verified persisted value', async () => {
    const row = factReceiptRow()
    const result = (row.result_json as any).tool_result
    result.canonical_receipt = 'Gemerkt: An invented statement.'
    result.remembered_sentence = 'An invented statement.'
    const execute = await executeWith([row], 'Unverändert.')
    expect((execute.mock.calls[0]![0].raw_intent as any).payload.content).toBe('Unverändert.')
  })

  it('does not turn unactivated facts, working notes or corrections into remembered receipts', async () => {
    const execute = await executeWith([
      factReceiptRow({ result_json: { tool_result: { status: 'stored', unitId: 'saved-fact',
        remembered_sentence: FACT_QUOTE } } }),
      factReceiptRow({ result_json: { tool_result: { status: 'activated', remembered_sentence: FACT_QUOTE } } }),
      factReceiptRow({ result_json: { tool_result: { status: 'activated', unitId: 'saved-fact',
        remembered_sentence: 'Eine Paraphrase.' } } }),
      factReceiptRow({ result_json: { tool_result: { status: 'activated', unitId: 'saved-fact',
        remembered_sentence: FACT_QUOTE, canonical_receipt: 'Gespeichert: Eine Paraphrase.' } } }),
      factReceiptRow({ step_tenant_id: 'foreign-tenant' }),
      factReceiptRow({ input_json: { kind: 'working_note', source_quote: `Merk dir: ${FACT_QUOTE}` } }),
      factReceiptRow({ result_json: { tool_result: { status: 'ok', state: 'completed',
        remembered_sentence: FACT_QUOTE } } }),
    ], 'Korrigiert: Die Rechnung wird mit sevDesk geschrieben.')

    expect((execute.mock.calls[0]![0].raw_intent as any).payload.content)
      .toBe('Korrigiert: Die Rechnung wird mit sevDesk geschrieben.')
  })

  it('denies failed, rejected, foreign, superseded and non-verbatim claims', async () => {
    const execute = await executeWith([
      preferenceReceiptRow({ result_status: 'error' }),
      preferenceReceiptRow({ result_json: { tool_result: JSON.stringify({ status: 'rejected',
        remembered_sentence: PREFERENCE_QUOTE, subject_user_id: 'owner' }) } }),
      preferenceReceiptRow({ requested_by_user_id: 'foreign' }),
      preferenceReceiptRow({ result_json: { tool_result: JSON.stringify({ status: 'activated',
        remembered_sentence: PREFERENCE_QUOTE, subject_user_id: 'foreign' }) } }),
      preferenceReceiptRow({ superseded_by_message_id: 'replacement' }),
      preferenceReceiptRow({ input_json: { kind: 'fact', source_quote: PREFERENCE_QUOTE } }),
      preferenceReceiptRow({ result_json: { tool_result: JSON.stringify({ status: 'activated',
        remembered_sentence: 'Paraphrasiert.', subject_user_id: 'owner' }) } }),
      preferenceReceiptRow({ turn_id: 'foreign-turn' }),
      preferenceReceiptRow({ turn_thread_id: 'foreign-thread' }),
    ], 'Unverändert.')

    expect(execute).toHaveBeenCalledOnce()
    expect((execute.mock.calls[0]![0].raw_intent as any).payload.content).toBe('Unverändert.')
  })
})
