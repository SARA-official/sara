import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import { encodeChatResponseChoices } from '@sara/contracts'
import { answerServerNotes, collectStoppedChatReply, recordChatSourceOmission } from './chatSemanticMessages'

const calls = vi.hoisted(() => ({ owner: vi.fn(), model: vi.fn(), titleAvailability: vi.fn(), evidence: vi.fn(), db: undefined as unknown }))
// Repository reads outside a transaction resolve their own connection. It is this file's fixture.
vi.mock('../../db/connection', async load => ({ ...await load<object>(), resolveTenantConnection: () => calls.db }))
vi.mock('../../ai-employees/canonical/sharedVoice', () => ({
  loadSourceTurnOwnerPrompt: calls.owner,
  currentTurnResponseLanguageAuthority: vi.fn(), renderSharedSaraVoicePrefix: vi.fn(),
}))
vi.mock('../../ai-employees/canonical/sdk/sdkHost', () => ({ assertStoredAnswerEvidenceCurrent: calls.evidence }))
vi.mock('../AIService', () => ({ createProfiledAIService: calls.model }))
vi.mock('../../ai-employees/canonical/runtime/chatMemoryPassWire', () => ({
  historicalAnswerSourceReferences: () => new Set(),
  readChatMemoryPassLogicalCheckpoint: async () => null,
}))
vi.mock('../ChatService', () => ({ ChatService: class { async getThreadById() { return { id: 'thread' } } } }))
vi.mock('../TenantAccessService', () => ({ tenantAccessService: {}, TenantAccessService: class { async resolveTenantContextFresh() {} } }))
vi.mock('./ChatSourceTitleReadService', () => ({
  readCurrentChatSourceTitles: async ({ sources }: { sources: object[] }) =>
    sources.map(source => ({ ...source, availability: calls.titleAvailability() })),
}))


const input = { tenantId: 'tenant', threadId: 'thread', userMessageId: 'message', runId: 'run', userId: 'owner' }
const notice = 'Posteingang konnte nicht geprüft werden.'
const retained = 'Unvollständig gespeichert: Der Lauf endete vor der Zustellung der Antwort.'
const held = 'Ich kann diese Antwort gerade nicht anzeigen, weil ich den erforderlichen Zugriff nicht bestätigen kann.'
/** The sentences that stand beside a recovered answer, never in it. */
const notesBeside = (reply: { messageParams?: object } | null | undefined) => answerServerNotes(reply?.messageParams ?? {}, 'de')
const payload = { content: 'Die Aufgabe ist erledigt.', details: 'Die Belege stehen im Bericht.',
  sources: [{ ref: 'chat_message:7549139b-3e0d-4266-91ba-d63d94e42ba1' }], used_snippets: [],
  response_choices: [{ label: 'Details', value: 'Zeige mir die Details.' }],
  thread_id: 'thread', agent_session_id: 'session', agent_session_run_id: 'run', chat_turn_id: 'turn' }
const pin = (quality = 'pending') => ({ schema: 'sara.chat-final-draft.v1', quality, payload: { ...payload }, source_status_notice: notice })
const step = (quality = 'pending') => ({ id: 'step', tenant_id: 'tenant', run_id: 'run', session_id: 'session', step_index: 2,
  tool_key: 'chat_message_create', result_status: 'running', checkpoint_json: { chat_final_draft: pin(quality) }, result_json: null })

function fixture(options: { steps?: any[]; run?: any; turn?: any; legacySteps?: any[] } = {}) {
  const queries: CompiledQuery[] = []
  const rows = options.steps ?? [step()]
  const run = options.run ?? { id: 'run', tenant_id: 'tenant', session_id: 'session', chat_turn_id: 'turn' }
  const turn = options.turn ?? { id: 'turn', tenant_id: 'tenant', thread_id: 'thread', user_message_id: 'message',
    requested_by_user_id: 'owner', agent_session_id: 'session', active_run_id: 'run', status: 'running', final_message_id: null }
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
    queries.push(query)
    if (query.sql.includes('from "agent_session_step"')) return { rows: options.legacySteps ?? rows }
    if (query.sql.includes('from "agent_session_run"')) return { rows: run ? [run] : [] }
    if (query.sql.includes('from "chat_turn"')) return { rows: turn ? [turn] : [] }
    if (query.sql.includes('from "object_ref"')) return { rows: [] }
    if (query.sql.includes('from "chat_messages"')) return { rows: [{ role: 'user', content: 'Was ist der Stand der Aufgabe?' }] }
    // The language of a message that does not show it comes from the reader's settings.
    if (/from "(?:user_settings|user_profiles|tenant_settings)"|runtime_configuration_revision/.test(query.sql)) return { rows: [] }
    throw new Error('Pinned recovery attempted an unrelated query.')
  } }) as never
  const db = new Kysely<any>({ dialect: {
    createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: database => new PostgresIntrospector(database), createQueryCompiler: () => new PostgresQueryCompiler(),
  } })
  calls.db = db
  return { db, queries, run, turn }
}

beforeEach(() => {
  vi.clearAllMocks()
  calls.titleAvailability.mockReturnValue('available')
  calls.owner.mockResolvedValue({ ownerPrefix: '', sourceMessageId: 'message', turnId: 'turn' })
  calls.model.mockImplementation(() => { throw new Error('Pinned drafts must not call a model.') })
})

describe('10.57 pinned final draft recovery through the existing stopped-reply collector', () => {
  it.each(['pending', 'checked', 'failed'])('returns the exact %s draft before raw history or model loading', async quality => {
    const { db, queries } = fixture({ steps: [step(quality)] })
    const result = await collectStoppedChatReply(db, input, 'worker_failed')
    expect(notesBeside(result)).toEqual([retained])
    expect(result).toMatchObject({ content: payload.content, finished: true, sources: payload.sources, usedSnippets: payload.used_snippets,
      messageParams: { details: payload.details, response_choices: encodeChatResponseChoices(payload.response_choices),
        source_status_notice: JSON.stringify({ lines: [notice] }) } })
    expect(calls.model).not.toHaveBeenCalled()
    expect(calls.owner).toHaveBeenCalledWith(db, { tenantId: 'tenant', threadId: 'thread', turnId: 'turn', actorUserId: 'owner',
      sessionId: 'session', sourceMessageId: 'message' })
    expect(queries[0].parameters).toEqual(expect.arrayContaining(['tenant', 'run']))
    expect(await result?.revalidateDisclosure?.(db)).toBe(true)
    await db.destroy()
  })

  it('decodes the native JSON-string source arrays through canonical executor normalization', async () => {
    const native: any = step()
    native.checkpoint_json.chat_final_draft.payload.content = 'Hier ist die fertige Antwort.'
    native.checkpoint_json.chat_final_draft.payload.sources = JSON.stringify(payload.sources)
    native.checkpoint_json.chat_final_draft.payload.used_snippets = JSON.stringify(payload.used_snippets)
    const { db } = fixture({ steps: [native] })
    const result = await collectStoppedChatReply(db, input, 'worker_failed')
    expect(result?.sources).toEqual(payload.sources)
    expect(result?.usedSnippets).toEqual(payload.used_snippets)
    expect(result?.content).toBe('Hier ist die fertige Antwort.')
    expect(notesBeside(result)).toEqual([retained])
    expect(calls.model).not.toHaveBeenCalled()
    await db.destroy()
  })

  it('binds omission reasons from the pinned reply and its remaining links to the recovered step', async () => {
    const draft = step('checked')
    const omissionNotice = 'Eine Quelle konnte nicht verlinkt werden.'
    const linkOmission = recordChatSourceOmission('url', 'link_not_issued', '/dam?asset=unissued')
    const pinnedReply = {
      ...payload, details: '[Datei](/dam?asset=unissued)',
      content: payload.content + '\n\n' + omissionNotice,
      source_omission_notice: omissionNotice,
      source_omissions: [{ family: 'task', reason: 'no_match' }, linkOmission],
    }
    draft.checkpoint_json.chat_final_draft.payload = pinnedReply
    const { db } = fixture({ steps: [draft] })
    const result = await collectStoppedChatReply(db, input, 'worker_failed')
    expect(result?.content).toBe([payload.content, 'Eine Quelle konnte nicht verlinkt werden.'].join('\n\n'))
    expect(notesBeside(result)).toEqual([retained])
    expect(result?.content).not.toContain(notice)
    expect(result?.messageParams).toMatchObject({ details: 'Datei' })
    const start = result!.content.indexOf(omissionNotice)
    expect(JSON.parse(String(result?.messageParams?.source_omissions))).toEqual({
      count: 2, notice: { start, end: start + omissionNotice.length },
    })
    expect(result?.sourceOmissions).toEqual({ stepId: 'step', omissions: [
      { family: 'task', reason: 'no_match' }, linkOmission, linkOmission,
    ] })
    await db.destroy()
  })

  it('uses the newest pin and does not prepend an already attached source-status notice again', async () => {
    const older = step(), newer = step('checked')
    older.step_index = 1
    newer.checkpoint_json.chat_final_draft.payload.content = notice + '\n\nDie neuere Antwort.'
    const { db } = fixture({ steps: [older, newer] })
    const result = await collectStoppedChatReply(db, input, 'worker_failed')
    expect(result?.content).toBe(newer.checkpoint_json.chat_final_draft.payload.content)
    expect(notesBeside(result)).toEqual([retained])
    expect(calls.model).not.toHaveBeenCalled()
    await db.destroy()
  })

  it.each(['schema', 'step-tenant', 'payload-run', 'payload-thread', 'payload-session'])('withholds a %s mismatch without synthesizing around it', async problem => {
    const bad = step()
    if (problem === 'schema') bad.checkpoint_json.chat_final_draft.schema = 'wrong-schema'
    if (problem === 'step-tenant') bad.tenant_id = 'foreign-tenant'
    if (problem === 'payload-run') bad.checkpoint_json.chat_final_draft.payload.agent_session_run_id = 'old-run'
    if (problem === 'payload-thread') bad.checkpoint_json.chat_final_draft.payload.thread_id = 'foreign-thread'
    if (problem === 'payload-session') bad.checkpoint_json.chat_final_draft.payload.agent_session_id = 'foreign-session'
    const { db } = fixture({ steps: [bad] })
    expect(await collectStoppedChatReply(db, input, 'worker_failed')).toBeNull()
    expect(calls.model).not.toHaveBeenCalled()
    await db.destroy()
  })

  it.each(['actor', 'message', 'active-run', 'session', 'finalized'])('withholds a stale/foreign %s turn', async problem => {
    const f = fixture()
    if (problem === 'actor') f.turn.requested_by_user_id = 'foreign-owner'
    if (problem === 'message') f.turn.user_message_id = 'new-message'
    if (problem === 'active-run') f.turn.active_run_id = 'new-run'
    if (problem === 'session') f.turn.agent_session_id = 'foreign-session'
    if (problem === 'finalized') f.turn.final_message_id = 'existing-reply'
    expect(await collectStoppedChatReply(f.db, input, 'worker_failed')).toBeNull()
    expect(calls.owner).not.toHaveBeenCalled()
    expect(calls.model).not.toHaveBeenCalled()
    await f.db.destroy()
  })

  it('respects a fresh Owner/NoAI denial without raw history or model fallback', async () => {
    calls.owner.mockRejectedValueOnce(new Error('SOURCE_TURN_OWNER_PROMPT_UNAVAILABLE'))
    const { db, queries } = fixture()
    expect(await collectStoppedChatReply(db, input, 'worker_failed')).toEqual({
      content: '', said: [held], note: 'access_unconfirmed', sources: [], usedSnippets: [], refusalNotice: true,
    })
    expect(queries.some(query => query.sql.includes('from "chat_turn"'))).toBe(true)
    expect(calls.model).not.toHaveBeenCalled()
    await db.destroy()
  })

  it.each(['quality', 'explicit-result'])('delivers only the existing notice for a real rejection: %s', async rejection => {
    const rejected: any = step(rejection === 'quality' ? 'rejected' : 'checked')
    if (rejection === 'explicit-result') {
      rejected.result_status = 'error'
      rejected.result_json = { tool_result: JSON.stringify({ error_code: 'SCHEMA_VALIDATION_FAILED', detected: {
        core_error_code: 'PROACTIVE_UNAVAILABLE_SOURCE_ZERO_CLAIM', unavailable_sources: ['mail'],
      } }) }
    }
    const { db } = fixture({ steps: [rejected] })
    expect(await collectStoppedChatReply(db, input, 'worker_failed')).toEqual({ content: '', said: [held], note: 'access_unconfirmed', sources: [], usedSnippets: [], refusalNotice: true,
      messageParams: { source_status_notice: JSON.stringify({ lines: [notice] }) } })
    expect(calls.model).not.toHaveBeenCalled()
    await db.destroy()
  })

  it('recovers the exact captured cancellation snapshot with null active run and no new step read', async () => {
    const f = fixture()
    f.turn.active_run_id = null
    f.turn.status = 'cancelled'
    const result = await collectStoppedChatReply(f.db, input, 'cancelled_by_user', [step()])
    expect(result?.content).toBe(payload.content)
    expect(notesBeside(result)).toEqual(['Unvollständig gespeichert: Der Lauf wurde gestoppt.'])
    expect((result?.messageParams as any)?.source_status_notice).toBe(JSON.stringify({ lines: [notice] }))
    expect(f.queries).toHaveLength(2)
    expect(f.queries.some(query => query.sql.includes('agent_session_step'))).toBe(false)
    expect(calls.owner).toHaveBeenCalledOnce()
    expect(calls.model).not.toHaveBeenCalled()
    await f.db.destroy()
  })

  it('recovers a finished write-ahead step without a pinned checkpoint', async () => {
    const { db } = fixture({ legacySteps: [{ ...step(), checkpoint_json: null,
      normalized_input_json: { content: 'Die fertige Antwort.', response_language: 'de' } }] })
    const result = await collectStoppedChatReply(db, input, 'worker_failed')
    expect(result?.content).toBe('Die fertige Antwort.')
    expect(notesBeside(result)).toEqual([retained])
    expect(calls.model).not.toHaveBeenCalled()
    await db.destroy()
  })

  it('checks a cited source again before allowing the failed turn to release the text', async () => {
    const { db } = fixture()
    const result = await collectStoppedChatReply(db, input, 'worker_failed')
    calls.titleAvailability.mockReturnValue('unavailable')
    expect(await result?.revalidateDisclosure?.(db)).toBe(false)
    expect(result?.disclosureFailure).toEqual({ content: '', said: [held], note: 'access_unconfirmed', sources: [], usedSnippets: [], refusalNotice: true })
    expect(calls.model).not.toHaveBeenCalled()
    await db.destroy()
  })

  describe('an SDK chat answer stored before its last check', () => {
    const evidence = { sourceRefs: ['calendar:7549139b-3e0d-4266-91ba-d63d94e42ba1'], wikiReads: [], noteBodies: [], dealReceipts: [] }
    const { payload: _payload, ...stored } = { ...pin(), read_evidence: evidence }
    const saved = (error_json: unknown = null) => ({ ...step(), result_status: 'error', result_json: {}, error_json,
      normalized_input_json: { ...payload, sources: [] }, checkpoint_json: { chat_final_draft: stored } })
    const failed = (message: string) => ({ runtimeFailure: { original_error: { name: 'Error', message } } })
    // No other step is left here, so there is nothing a model could write about.
    const nothingLeft = (why: string) => ({ content: '', said: [`Zwischenstand: ${why}`, 'Was ich bis dahin gesammelt hatte, kann ich nicht mehr zeigen. Schick die Frage bitte noch einmal.'] })
    const collect = (db: any, message: string) =>
      collectStoppedChatReply(db, input, 'worker_failed', undefined, undefined, undefined, failed(message))

    it('is completed without a model call after an unanswered check, and only if the same check passes now', async () => {
      const { db, turn } = fixture({ steps: [saved({ code: 'CHAT_ANSWER_UNCHECKED' })] })
      turn.agent_id = 'agent'
      const result = await collect(db, 'connection lost')
      // The stored text is whole, so nothing below it says otherwise.
      expect(result?.content).toBe(payload.content)
      expect(await result?.revalidateDisclosure?.(db)).toBe(true)
      expect(calls.evidence).toHaveBeenCalledWith(db, { tenantId: 'tenant', userId: 'owner', threadId: 'thread',
        sessionId: 'session', runId: 'run', turnId: 'turn', agentId: 'agent' }, evidence)
      calls.evidence.mockRejectedValueOnce(new Error('SDK_SOURCE_NOT_AUTHORIZED'))
      expect(await result?.revalidateDisclosure?.(db)).toBe(false)
      expect(calls.model).not.toHaveBeenCalled()
      await db.destroy()
    })

    const held4round = (language?: string) => ({ ...saved({ code: 'CHAT_ANSWER_NEEDS_ROUND' }),
      ...(language ? { normalized_input_json: { ...payload, sources: [], response_language: language } } : {}) })
    it.each([
      ['a provider error', 'provider down', undefined, 'Zu einer Quelle dieser Antwort gibt es inzwischen eine neuere Fassung, oder sie wurde zurückgezogen.'],
      ['a restart', 'worker restarted', 'de', 'Zu einer Quelle dieser Antwort gibt es inzwischen eine neuere Fassung, oder sie wurde zurückgezogen.'],
      ['an English answer', 'provider down', 'en', 'One source of this answer now has a newer version or was withdrawn.'],
    ])('delivers an answer that waited for one more round after %s, and says what changed', async (_, message, language, sentence) => {
      const { db } = fixture({ steps: [held4round(language)] })
      const result = await collect(db, message)
      expect(result?.content).toBe(payload.content)
      expect(answerServerNotes(result!.messageParams!, language)).toEqual([sentence])
      expect(calls.model).not.toHaveBeenCalled()
      // A source that was blocked since still takes it back at the moment of storing.
      calls.evidence.mockRejectedValueOnce(new Error('SDK_SOURCE_NOT_AUTHORIZED'))
      expect(await result?.revalidateDisclosure?.(db)).toBe(false)
      await db.destroy()
    })

    it('keeps it back when the round itself ended because a source was refused', async () => {
      const { db } = fixture({ steps: [held4round()] })
      expect((await collect(db, 'SDK_SOURCE_NOT_AUTHORIZED'))?.content).not.toContain(payload.content)
      await db.destroy()
    })

    const beside = (error_json: unknown, status: string) => ({ ...saved(error_json), result_status: status,
      checkpoint_json: { chat_final_draft: { ...stored, beside: ['save-1'] } } })
    const save = (result_status: string | null) => ({ ...step(), id: 'k', step_index: 3, tool_key: 'knowledge_remember',
      tool_call_id: 'save-1', result_status, checkpoint_json: null })
    it.each([
      ['a failed save, then a provider error', [beside({ code: 'CHAT_REPLY_PENDING' }, 'error'), save('error')], 'provider down', true],
      ['a restart while the save runs', [beside(null, 'running'), save('running')], 'worker restarted', true],
      ['a restart before the save starts', [beside(null, 'running')], 'worker restarted', true],
      ['a finished save, then a lost connection', [beside({ code: 'CHAT_ANSWER_UNCHECKED' }, 'error'), save('success')], 'connection lost', false],
    ] as const)('delivers an answer written beside a memory save and corrects its claim unless the save succeeded: %s', async (_, steps, message, corrected) => {
      const { db } = fixture({ steps: steps as never })
      const result = await collectStoppedChatReply(db, input, 'worker_failed', undefined, undefined, undefined,
        { ...failed(message), finishedDraftOnly: true } as never).catch(() => null)
      expect(result?.content).toBe(payload.content)
      expect(notesBeside(result).some(line => line.startsWith('Das Merken zu dieser Antwort ist nicht bestätigt'))).toBe(corrected)
      expect(calls.model).not.toHaveBeenCalled()
      await db.destroy()
    })

    const done = (tool_key: string, result: object) => ({ ...step(), id: tool_key, step_index: 3, tool_key, tool_call_id: tool_key,
      result_status: 'success', checkpoint_json: null, result_json: { tool_result: JSON.stringify(result) } })
    const declined = { ...saved(), normalized_input_json: { ...payload, sources: [], onboarding_website_declined: true } }
    it.each([
      ['a read', [saved(), done('workspace_read', { records: [] })], ''],
      ['a mail draft without a card', [saved(), done('email_draft_create', { state: 'created' })], ''],
      ['a mail draft the writer shows no card for', [saved(), done('email_draft_create', { state: 'failed', mail_compose: {} })], ''],
      ['a mail draft whose card is damaged', [saved(), done('email_draft_create', { state: 'preview', saved: false, sent: false, mail_compose: {} })], 'Die Karte mit dem Mail-Entwurf zu dieser Antwort fehlt wegen eines Fehlers.'],
      ['a save with a receipt', [saved(), done('knowledge_remember', { canonical_receipt: 'Gemerkt: x' })], 'Die Bestätigung, was ich mir gemerkt habe, fehlt wegen eines Fehlers.'],
      ['a declined website', [declined], 'Dass du keine Website angeben möchtest, ist wegen eines Fehlers nicht gespeichert.'],
    ] as const)('names below a whole text only what else is missing: %s', async (_, steps, missing) => {
      const { db } = fixture({ steps: steps as never })
      const result = await collect(db, 'connection lost')
      expect(result?.content).toBe(payload.content)
      expect(notesBeside(result)).toEqual(missing ? [missing] : [])
      await db.destroy()
    })

    it('does not call a receipt missing that SARA wrote into the text herself', async () => {
      const content = payload.content + '\n\n**Gemerkt:** Keine Termine am Freitag.'
      const { db } = fixture({ steps: [{ ...saved(), normalized_input_json: { ...payload, sources: [], content } },
        done('knowledge_remember', { canonical_receipt: 'Gemerkt: Keine Termine am Freitag. · Regel' })] as never })
      expect((await collect(db, 'connection lost'))?.content).toBe(content)
      await db.destroy()
    })

    it('brings the mail card along, exactly as the normal delivery does', async () => {
      const id = '7549139b-3e0d-4266-91ba-d63d94e42ba1'
      const card = { schema: 'sara.mail-compose-preview.v1', request_id: id, subject: 'Termin', body_text: 'Hallo.',
        to_addrs: [{ email: 'a@example.com' }], cc_addrs: [], reply_message_id: null, thread_id: null, source_account_id: null,
        composition: { workload: 'mail.compose', model: 'm', provider: 'p', prompt_id: 'x', trace_id: 't', formality_source: 'f' } }
      const { db } = fixture({ steps: [saved(), done('email_draft_create', { state: 'preview', saved: false, sent: false, mail_compose: card })] as never })
      const result = await collect(db, 'connection lost')
      expect(result?.content).toBe(payload.content)
      expect(JSON.parse(String(result?.messageParams?.mail_compose))).toEqual([card])
      await db.destroy()
    })

    it.each([
      ['SDK_SOURCE_NOT_AUTHORIZED', nothingLeft('Eine gelesene Quelle hat sich währenddessen geändert oder ist nicht mehr verfügbar.')],
      ['CHAT_START_EVIDENCE_CHANGED', nothingLeft('Die Frage, die Anweisungen oder der vorige Austausch haben sich währenddessen geändert.')],
      ['CHAT_PREVIOUS_EVIDENCE_CHANGED', nothingLeft('Die Frage, die Anweisungen oder der vorige Austausch haben sich währenddessen geändert.')],
      ['SDK_PROOF_PIN_MISSING: workspace_read', { content: '', said: [held], refusalNotice: true }],
    ])('stays withheld after the refusal %s, also when a later process recovers it', async (refusal, expected) => {
      for (const [row, message] of [[saved(), refusal], [saved({ code: refusal.split(':')[0] }), 'worker restarted']] as const) {
        const { db } = fixture({ steps: [row] })
        expect(await collect(db, message)).toMatchObject(expected)
        await db.destroy()
      }
      expect(calls.model).not.toHaveBeenCalled()
    })
  })
})
