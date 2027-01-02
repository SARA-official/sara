// The replacement text of a turn that ended without an answer: who may be quoted, and why it ended.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'

const calls = vi.hoisted(() => ({ question: vi.fn(async () => ({ ownerPrefix: '' })), config: undefined as undefined | { recheckSource(): Promise<void> }, model: vi.fn(), check: vi.fn(), db: undefined as unknown, stream: [] as unknown[], asked: '' }))
vi.mock('../../db/connection', async load => ({ ...await load<object>(), resolveTenantConnection: () => calls.db }))
vi.mock('../../ai-employees/canonical/sharedVoice', () => ({ currentTurnResponseLanguageAuthority: vi.fn(),
  loadSourceTurnOwnerPrompt: () => calls.question(), renderSharedSaraVoicePrefix: () => '' }))
vi.mock('../../ai-employees/canonical/chatBehavior', () => ({ loadChatBehavior: async () => ({ instruction: { effective_text: '' } }) }))
vi.mock('../../ai-runtime/workloads', () => ({ persistentAIWorkloadResolver: { resolve: async () => ({ execution: { provider_name: 'p', provider: 'p', model: 'm', apiKey: 'k' } }) } }))
vi.mock('../../ai-runtime/RuntimeProfileResolverFacade', async () => {
  const { testResolvedProfile } = await import('../../ai-runtime/testHelpers')
  return { resolveRuntimeProfile: async () => testResolvedProfile({ max_tokens: 500 }, { contextWindow: 128_000, maxInputTokens: 128_000 }) }
})
vi.mock('../AIService', () => ({ createProfiledAIService: async (config: typeof calls.config) => { calls.config = config; return { chatCompletionWithTools: calls.model } } }))
vi.mock('../TenantAccessService', () => ({ TenantAccessError: class extends Error {}, TenantAccessService: class {
  async resolveTenantContextFresh() { return { memberships: [{ tenant_id: tenant, role: 'user' }] } }
} }))
vi.mock('../../ai-employees/canonical/sdk/sdkHost', () => ({ assertChatSdkReadEvidenceCurrent: calls.check,
  sdkReadGrantFailure: (error: Error) => /^SDK_/.test(error.message) ? error.message : undefined }))
vi.mock('../../ai-employees/canonical/runtime/chatMemoryPassWire', () => ({ readStoredProgramSources: async () => new Map() }))

import { collectStoppedChatReply } from './chatSemanticMessages'

const tenant = '00000000-0000-4000-8000-000000000001'
const unit = '05cbd208-1111-4111-8111-111111111111', task = '7549139b-3e0d-4266-91ba-d63d94e42ba1'
const scope = { tenantId: tenant, threadId: 'thread', userMessageId: 'message', runId: 'run', userId: 'user' }
const at = (second: number) => new Date(Date.UTC(2026, 11, 25, 2, 0, second))
const step = (tool: string, from: number, to: number, result: unknown, more: object = {}) => ({ id: `0000000${from}-1111-4111-8111-111111111111`,
  tool_call_id: 'call-' + from, session_id: 'session', step_index: from, tool_key: tool, status: 'completed', result_status: 'success',
  started_at: at(from), completed_at: at(to), normalized_input_json: { question: 'asked' }, result_json: { tool_result: JSON.stringify(result) }, ...more })
const page = (ref: string, text: string) => ({ result: { records: [{ ref, text }], provenance: { source_refs: [ref] } } })
const note = () => step('workspace_read', 1, 2, page(`atomic_unit:${unit}`, 'NOTE TEXT'))
const parallel = () => step('workspace_read', 1, 3, page(`task:${task}`, 'TASK TEXT'))
const later = () => step('workspace_read', 5, 6, page(`task:${task}`, 'LATER TEXT'), { normalized_input_json: { question: 'about NOTE TEXT' } })
const unsent = (error_json: unknown = null) => step('chat_message_create', 8, 9, {}, { result_status: 'error', error_json,
  normalized_input_json: { content: 'UNSENT ANSWER' } })
const failed = (message: string) => ({ runtimeFailure: { original_error: { name: 'Error', message } } })
const refusing = (ref: string) => calls.check.mockImplementation(async (_db, _scope, evidence) => {
  if (evidence.sourceRefs.some((item: string) => item.includes(ref))) throw new Error('SDK_SOURCE_NOT_AUTHORIZED')
})
const collect = (reason: string, steps: unknown[], cause: object) =>
  collectStoppedChatReply(calls.db as never, scope, reason, steps as never, undefined, undefined, cause as never)
const material = () => JSON.stringify(calls.model.mock.calls[0]![0].messages)
const changed = 'Zwischenstand: Eine gelesene Quelle hat sich währenddessen geändert oder ist nicht mehr verfügbar.'
const nothing = 'Was ich bis dahin gesammelt hatte, kann ich nicht mehr zeigen. Schick die Frage bitte noch einmal.'

beforeEach(() => {
  calls.check.mockReset().mockResolvedValue(undefined)
  calls.stream.length = 0
  calls.asked = 'Was ist der Stand der Karte?'
  calls.model.mockReset().mockResolvedValue({ content: 'Der Bericht ist fertig.', stopReason: 'stop' })
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
    if (query.sql.includes('from "chat_messages"')) return { rows: [{ role: 'user', content: calls.asked }] }
    if (query.sql.includes('from "agent_session_progress_event"')) return { rows: calls.stream }
    if (query.sql.includes('from "agent_session_run"')) return { rows: [{ id: 'run', chat_turn_id: 'turn' }] }
    if (query.sql.includes('from "chat_turn"')) return { rows: [{ id: 'turn', agent_session_id: 'session', user_message_id: 'message' }] }
    return { rows: [] }
  } }) as never
  calls.db = new Kysely<any>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler() } })
})

describe('the reason', () => {
  it.each([
    ['worker_failed', failed('SDK_SOURCE_NOT_AUTHORIZED'), changed],
    ['worker_failed', failed('boom'), 'Zwischenstand: Der Lauf endete vor der Zustellung der Antwort.'],
    ['runtime_timeout', {}, 'Zwischenstand: Das Zeitlimit des Laufs war erreicht.'],
    ['cancelled_by_user', {}, 'Zwischenstand: Der Lauf wurde gestoppt.'],
    // The surrounding notice already names the provider or the context limit.
    ['worker_failed', { providerFailure: { reason: 'timeout' } }, ''],
    ['context_capacity', {}, ''],
  ])('of %s is fixed text, and the writer is not asked for one', async (reason, cause, opening) => {
    const reply = await collect(reason, [note()], cause)
    expect(reply?.content).toBe('Der Bericht ist fertig.')
    expect(reply?.said).toEqual(opening ? [opening] : [])
    expect(material()).toContain('NOTE TEXT')
    expect(material()).not.toContain(reason)
    expect(calls.model.mock.calls[0]![0].systemPrompt).toContain('Never state, guess or explain a reason yourself.')
    // Only a refused answer leaves the turn failed. A partial result after a stop or a failure ends it as before.
    expect(reply?.unanswered).toBe(opening === changed ? true : undefined)
  })
})

it('checks its sources again before a retry or a fallback model writes it', async () => {
  await collect('runtime_timeout', [note()], {})
  await expect(calls.config!.recheckSource()).resolves.toBeUndefined()
  // The question was hidden or deleted meanwhile, although every collected step is still open.
  calls.question.mockRejectedValueOnce(new Error('SOURCE_TURN_OWNER_PROMPT_UNAVAILABLE'))
  await expect(calls.config!.recheckSource()).rejects.toThrow('SOURCE_TURN_OWNER_PROMPT_UNAVAILABLE')
  refusing(unit)
  await expect(calls.config!.recheckSource()).rejects.toThrow('CHAT_REPLY_RECOVERY_SOURCE_CHANGED')
})

it('offers no internal address to the writer and shows none, but keeps a real link', async () => {
  calls.model.mockResolvedValue({ stopReason: 'stop',
    content: `Der Bericht ist fertig (atomic_unit:${unit}). Siehe [Karte](https://app.example.com/card/${unit}).` })
  const reply = await collect('runtime_timeout', [note()], {})
  expect(reply?.content).toContain(`Der Bericht ist fertig. Siehe [Karte](https://app.example.com/card/${unit}).`)
  expect(reply?.content).not.toContain('atomic_unit')
  for (const id of [unit, note().id, 'run_ref":"agent_session_run:0']) expect(material()).not.toContain(id)
})

// Seen live: "scheiterte mit `SCHEMA_VALIDATION_FAILED`".
describe('a failure code', () => {
  const failing = (code: string, result: unknown = { status: 'error', error_code: code, message: 'Failed: ' + code }) =>
    step('workspace_read', 3, 4, result, { result_status: 'error', error_json: { code } })
  it.each([['SCHEMA_VALIDATION_FAILED', 'the details given did not fit'], ['incomplete_read', 'incomplete read'], ['SOME_NEW_CODE', 'technical failure']])(
    'reaches the writer in words only, and never the user: %s', async (code, words) => {
      calls.model.mockResolvedValue({ content: `Ein Aufruf scheiterte (\`${code}\`), noch einer: ${code}.`, stopReason: 'stop' })
      const reply = await collect('runtime_timeout', [note(), failing(code)], {})
      expect(material()).not.toContain(code)
      expect(material()).toContain(words)
      expect(material()).not.toContain('Failed: ')
      expect(reply?.content).toContain('Ein Aufruf scheiterte (technischer Fehler), noch einer: technischer Fehler.')
    })

  // Seen live: "weil der Record-Handle nicht mehr gültig war". The tool message is advice for the model.
  it('comes without the tool message and without the handles of the call', async () => {
    await collect('runtime_timeout', [note(), step('task_update', 3, 4, { error_code: 'SCHEMA_VALIDATION_FAILED', message: 'This record handle is unavailable. task_id: expected valid uuid.' },
      { result_status: 'error', error_json: { code: 'SCHEMA_VALIDATION_FAILED' }, normalized_input_json: { task_id: 'record_task_1', title: 'Neuer Titel', status_message: 'Ich ändere den Titel.' } }),
    step('execute', 5, 6, { error_code: 'CAPABILITY_NOT_LOADED_OR_AUTHORIZED', message: 'This broker reference is unavailable.' },
      { result_status: 'error', error_json: { code: 'CAPABILITY_NOT_LOADED_OR_AUTHORIZED' }, normalized_input_json: { operation: 'task_delete', arguments: { task_id: 'record_task_1' } } })], {})
    const steps = JSON.parse(calls.model.mock.calls[0]![0].messages[0].content).collected_steps_snapshot.steps
    expect(steps[1]).toMatchObject({ tool: 'Update task details', recorded: { input: { title: 'Neuer Titel', status_message: 'Ich ändere den Titel.' },
      result: 'Update task details: failed, the details given did not fit.' } })
    expect(steps[2].recorded.result).toBe('Move task to trash: failed, the action was not available at that moment.')
    expect(JSON.stringify(steps.slice(1))).not.toMatch(/handle|record_task|broker|uuid|task_update|execute/)
  })

  it('says that the reads of a failed program are missing, because it stored no sources to check', async () => {
    const program = (reads: unknown[]) => step('code.run', 3, 4, { error_code: 'incomplete_read', message: 'sara.data.query was not run', reads, result: { result: { found: 'PARTIAL FACT' }, incomplete: true } },
      { result_status: 'error', error_json: { code: 'incomplete_read' } })
    await collect('runtime_timeout', [note(), program([{ domain: 'task' }])], {})
    expect(material()).not.toContain('PARTIAL FACT')
    expect(material()).toContain('A program: failed, incomplete read. It had read something before that. Say that this part is missing.')
    expect(material()).not.toContain('sara.data.query')
  })

  it('leaves words alone that only look like one', async () => {
    calls.model.mockResolvedValue({ content: 'MAX_RETRIES steht im Text, fail_over auch.', stopReason: 'stop' })
    const reply = await collect('runtime_timeout', [step('workspace_read', 1, 2, { text: 'MAX_RETRIES ist 3' }), failing('SCHEMA_VALIDATION_FAILED')], {})
    expect(material()).toContain('MAX_RETRIES ist 3')
    expect(reply?.content).toContain('MAX_RETRIES steht im Text, fail_over auch.')
  })
})

describe('what the turn really did', () => {
  const write = (tool: string, from: number, result_status: string | null = 'success', more: object = {}) =>
    step(tool, from, from + 1, { status: 'ok', title: 'about NOTE TEXT' }, { result_status, status: result_status ? 'completed' : 'running', normalized_input_json: { reason: 'NOTE TEXT' }, ...more })
  const did = 'Das habe ich ausgeführt: Den Zustand von Aufgaben ändern · Eine Aufgabe löschen (Papierkorb)\nDas hat nicht geklappt: Aufgabendetails ändern'
  // As seen live: the title could not be changed, the task was moved at the third try and then deleted.
  const change = (entity: string) => ({ normalized_input_json: { operation: 'data.change', arguments: { entity } } }), general = change('custom_entity_record')
  const turnedAway = { error_json: { code: 'SCHEMA_VALIDATION_FAILED' } }
  const live = () => [note(), write('task_update', 3, 'error', turnedAway), write('task_status_move', 4, 'error', turnedAway), write('task_status_move', 5), write('task_delete', 6)]

  it('stands above the interim text in plain words, also when the sources before it are withheld', async () => {
    refusing(unit)
    const reply = await collect('runtime_timeout', [...live(), parallel()], {})
    expect(reply?.content).toBe('Der Bericht ist fertig.')
    expect(reply?.said).toEqual([did, 'Zwischenstand: Das Zeitlimit des Laufs war erreicht.'])
    // The writer does not see the words of those writes, and is not the one who says whether they happened.
    expect(material()).not.toContain('NOTE TEXT')
    expect(material()).toContain('Move task to trash: carried out. Its details are withheld')
    expect(calls.model.mock.calls[0]![0].systemPrompt).toContain('never ask the user to repeat or resend one')
  })

  it('stands above the text that the rest cannot be shown, without a model, and nobody is asked to send it again', async () => {
    refusing(unit)
    const reply = await collect('worker_failed', live(), failed('CHAT_START_EVIDENCE_CHANGED'))
    expect(calls.model).not.toHaveBeenCalled()
    expect(reply?.content).toBe('')
    expect(reply?.said?.[0]).toBe(did)
    expect(reply?.said).toContain('Was ich sonst gesammelt hatte, kann ich nicht mehr zeigen.')
    expect(reply?.said?.join()).not.toContain('noch einmal')
    expect(reply?.unanswered).toBe(true)
  })

  it.each([['failed', 'error', nothing], ['may have happened', null, 'Was ich sonst gesammelt hatte, kann ich nicht mehr zeigen.']])(
    'asks for the question again only when nothing was changed: the write %s', async (_name, status, text) => {
      const reply = await collect('worker_failed', [note(), write('task_delete', 3, status)], failed('CHAT_START_EVIDENCE_CHANGED'))
      expect(reply?.content).toBe('')
      expect(reply?.said?.at(-1)).toBe(text)
      expect(reply?.said?.[0]).toMatch(status ? /^Das hat nicht geklappt: / : /^Hier ist offen, ob es ausgeführt wurde: /)
    })

  it.each([
    ['one of two went through', [write('task_delete', 3), write('task_delete', 4, 'error')], 'Das habe ich ausgeführt: Eine Aufgabe löschen (Papierkorb)\nDas hat nicht geklappt: Eine Aufgabe löschen (Papierkorb)'],
    ['one of two fails first', [write('task_delete', 3, 'error', { normalized_input_json: { task_id: 'A' }, result_json: { tool_result: '{"error_code":"UPSTREAM_ERROR"}' } }), write('task_delete', 4, 'success', { normalized_input_json: { task_id: 'B' } })],
      'Das habe ich ausgeführt: Eine Aufgabe löschen (Papierkorb)\nDas hat nicht geklappt: Eine Aufgabe löschen (Papierkorb)'],
    ['the same one at the second try', [write('task_delete', 3, 'error', { normalized_input_json: { task_id: 'A' } }), write('task_delete', 4, 'success', { normalized_input_json: { task_id: 'A' } })], 'Das habe ich ausgeführt: Eine Aufgabe löschen (Papierkorb)'],
    ['turned away three times', [3, 4, 5].map(from => write('task_update', from, 'error', { error_json: { code: 'SCHEMA_VALIDATION_FAILED' } })), 'Das hat nicht geklappt: Aufgabendetails ändern'],
    ['a merge that was only previewed', [write('crm_contact_merge', 3, 'success', { result_json: { tool_result: '{"status":"preview"}' } })], ''],
    ['a withdrawal that was only prepared', [write('knowledge_retract', 3, 'success', { result_json: { tool_result: '{"status":"prepared"}' } })], ''],
    ['a change without any effect', [write('note_create', 3, 'success', { result_json: { tool_result: '{"status":"executed_no_effect"}' } })], ''],
    ['a write nobody could confirm', [write('note_create', 3, 'error', { result_json: { tool_result: '{"status":"unconfirmed"}' } })], 'Hier ist offen, ob es ausgeführt wurde: Eine Notiz anlegen'],
    ['a question for approval', [write('request_user_approval', 3, 'success', { result_json: { tool_result: '{"status":"success","state":"pending","executed":false}' } })], 'Das habe ich ausgeführt: Dich um eine Freigabe bitten'],
    ['the same change twice', [write('task_delete', 3), write('task_delete', 4)], 'Das habe ich ausgeführt: Eine Aufgabe löschen (Papierkorb) (2×)'],
    ['a write without an answer', [write('note_create', 3, null)], 'Hier ist offen, ob es ausgeführt wurde: Eine Notiz anlegen'],
    ['a record changed by the general way', [write('execute', 3, 'success', general)], 'Das habe ich ausgeführt: Einen Eintrag anlegen oder ändern'],
    ['a record not changed by the general way', [write('execute', 3, 'error', general)], 'Das hat nicht geklappt: Einen Eintrag anlegen oder ändern'],
    ['the general way turned away, then the own tool', [write('execute', 3, 'error', { ...change('task'), ...turnedAway }), write('task_update', 4)], 'Das habe ich ausgeführt: Aufgabendetails ändern'],
    ['a contact turned away, then a task changed', [write('execute', 3, 'error', { ...change('contact'), ...turnedAway }), write('task_update', 4)], 'Das habe ich ausgeführt: Aufgabendetails ändern\nDas hat nicht geklappt: Einen Eintrag anlegen oder ändern'],
    ['an unnamed kind turned away, then a task changed', [write('data.change', 3, 'error', { normalized_input_json: {}, ...turnedAway }), write('task_update', 4)], 'Das habe ich ausgeführt: Aufgabendetails ändern\nDas hat nicht geklappt: Einen Eintrag anlegen oder ändern'],
    ['reads only', [parallel()], ''],
  ])('counts receipts, not intentions: %s', async (_, steps, expected) => {
    const reply = await collect('cancelled_by_user', [note(), ...steps], {})
    expect(reply?.content).toBe('Der Bericht ist fertig.')
    expect(reply?.said).toEqual([...expected ? [expected] : [], 'Zwischenstand: Der Lauf wurde gestoppt.'])
  })
})

it('leaves out the words of an entry the turn withdrew itself', async () => {
  calls.check.mockImplementation(async (_db, _asked, evidence, _signal, _replaced, own) => {
    if (evidence.sourceRefs.some((ref: string) => ref.includes(unit))) own?.add('atomic_unit:' + unit)
  })
  const reply = await collect('worker_failed', [note(), parallel(), step('knowledge_retract', 5, 6, { status: 'ok', quote: 'NOTE TEXT' })], failed('boom'))
  expect(material()).not.toContain('NOTE TEXT')
  expect(material()).toContain('TASK TEXT')
  expect(reply?.said?.[0]).toContain('Das habe ich ausgeführt: ')
})

describe('an entry the turn withdrew without having read it', () => {
  const receipt = (action: string) => ({ schema: 'receipt', entries: [{ unit_id: unit, action, value: 'NOTE TEXT', source: { source_quote: 'NOTE TEXT' } }] })
  const ended = (tool: string, from: number, action: string) => step(tool, from, from + 1, receipt(action),
    { normalized_input_json: { unit_id: unit, user_quote: 'NOTE TEXT' } })

  it.each([['knowledge_retract', 'withdrawn'], ['knowledge_correct', 'updated']])('is told by %s without its words, also as the only step', async (tool, action) => {
    const reply = await collect('worker_failed', [ended(tool, 1, action)], failed('boom'))
    expect(material()).not.toContain('NOTE TEXT')
    expect(material()).toContain(tool === 'knowledge_retract' ? 'Withdraw knowledge with history: carried out.' : 'Correct knowledge with history: carried out.')
    expect(reply?.content).toContain('Der Bericht ist fertig.')
    expect(reply?.said?.[0]).toContain('Das habe ich ausgeführt: ')
  })

  it('does not come back through a later step, while a later read keeps its result', async () => {
    await collect('worker_failed', [ended('knowledge_retract', 1, 'withdrawn'), step('task_create', 3, 4, { status: 'created', title: 'NOTE TEXT' }), later()], failed('boom'))
    expect(material()).not.toContain('NOTE TEXT')
    expect(material()).toContain('LATER TEXT')
  })

  it('does not come back through the step that saved it earlier in the turn, while another earlier step stays', async () => {
    await collect('worker_failed', [ended('knowledge_remember', 1, 'stored'), step('task_create', 2, 3, { status: 'created', title: 'OTHER TITLE' }, { normalized_input_json: { title: 'OTHER TITLE' } }),
      ended('knowledge_retract', 5, 'withdrawn')], failed('boom'))
    expect(material()).not.toContain('NOTE TEXT')
    expect(material()).toContain('OTHER TITLE')
  })

  const create = (title: string, more: object = {}) => step('task_create', 3, 4, { status: 'created', title }, { normalized_input_json: { title }, ...more })

  it.each([
    ['its title, which the user gave', 'Vergiss das. Lege die Aufgabe Budget planen an.', 'Budget planen', {}, 'carried out. Title: "Budget planen".'],
    ['no title that the user did not give', 'Vergiss das und lege die Aufgabe an.', 'Budget planen', {}, 'carried out.'],
    ['no title that shares a word with the entry', 'Vergiss das und lege die Aufgabe Notes sortieren an.', 'Notes sortieren', {}, 'carried out.'],
    ['its failure', 'Vergiss das. Lege die Aufgabe Budget planen an.', 'Budget planen', { result_status: 'error' }, 'failed. Title: "Budget planen".'],
    ['that it is unclear', 'Vergiss das und lege die Aufgabe an.', 'Budget planen', { status: 'running', result_status: null }, 'not confirmed whether it was carried out.'],
  ])('leaves a later write with its action, its outcome and %s', async (_name, asked, title, more, expected) => {
    calls.asked = asked
    await collect('worker_failed', [ended('knowledge_retract', 1, 'withdrawn'), create(title, more)], failed('boom'))
    const [, later] = JSON.parse(calls.model.mock.calls[0]![0].messages[0].content).collected_steps_snapshot.steps
    expect(later).toMatchObject({ tool: 'Create task or child task', recorded: { input: null,
      result: `Create task or child task: ${expected} Its words are withheld, because this turn withdrew or corrected a saved entry. Do not repeat what the entry said.` } })
    expect(material()).not.toContain('NOTE TEXT')
  })

  it('does not come back through the program that withdrew it, also when that only knew the number', async () => {
    await collect('worker_failed', [step('code.run', 1, 9, { error_code: 'incomplete_read', reads: [{}], result: { result: 'NOTE TEXT' } }, { tool_call_id: 'program', result_status: 'error', normalized_input_json: { code: 'forget [31] NOTE TEXT' } }),
      { ...ended('knowledge_retract', 2, 'withdrawn'), tool_call_id: 'program:sdk:1' }, later()], failed('boom'))
    expect(material()).not.toContain('NOTE TEXT')
    expect(material()).toContain('LATER TEXT')
  })

  it('stays readable when the withdrawal failed, because nothing was withdrawn', async () => {
    await collect('worker_failed', [parallel(), step('knowledge_retract', 5, 6, { error_code: 'SOME_NEW_CODE' }, { result_status: 'error' })], failed('boom'))
    expect(material()).toContain('TASK TEXT')
    expect(material()).not.toContain('Its words are withheld')
  })
})

it('replaces failure codes only, not a value of a record', async () => {
  await collect('runtime_timeout', [step('workspace_read', 1, 2, { product_code: 'BLUE_CHAIR', error_code: 'SOME_NEW_CODE' })], {})
  expect(material()).toContain('BLUE_CHAIR')
  expect(material()).not.toContain('SOME_NEW_CODE')
})

it("asks with the turn, so that the turn's own deletion withholds nothing, and says that it was the turn itself", async () => {
  calls.check.mockImplementation(async (_db, asked, _evidence, _signal, _replaced, own) => {
    if (!asked.turnId) throw new Error('SDK_SOURCE_NOT_AUTHORIZED')
    own?.add('task:' + task)
  })
  await collect('worker_failed', [parallel(), step('task_delete', 5, 6, { status: 'deleted' })], failed('boom'))
  expect(calls.check.mock.calls[0]![1]).toMatchObject({ turnId: 'turn' })
  expect(material()).toContain('TASK TEXT')
  expect(material()).toContain('You changed, withdrew or deleted this yourself in this turn.')
})

describe('an internal address in the evidence', () => {
  const event = 'evt_0123456789abcdef0123', hash = '0123456789abcdef'.repeat(4)
  const ids = [`atomic_unit:${unit}`, unit, event, hash]
  const places = (id: string): [string, unknown][] => [
    ['after a line break', `Zeile\n${id} endet`], ['after a tab', `Spalte\t${id}`], ['after CRLF', `Zeile\r\n${id}`],
    ['at the start', `${id} beginnt`], ['in brackets', `Text (${id}).`], ['after a backslash', `Pfad\\${id}`],
    ['after a quote', `Er schrieb "${id}"`], ['in quoted JSON', JSON.stringify({ a: { b: `eins\n${id}\nzwei` } })],
    ['in JSON quoted twice', JSON.stringify({ a: JSON.stringify({ b: `eins\n${id}` }) })],
    ['in JSON that was cut', JSON.stringify({ a: `eins\n${id}\nzwei` }).slice(0, -3)], ['as a key', { [id]: 'eins', [`${id} alt`]: 'zwei', [`(${id})`]: 'drei' }],
  ]
  it.each(ids.flatMap(id => places(id).map(([place, text]) => [id.slice(0, 14), place, text, id] as const)))(
    'never reaches the writer and never breaks the request: %s %s', async (_, _place, text, id) => {
      const reply = await collect('runtime_timeout', [step('workspace_read', 1, 2, { text, kept: 'BLEIBT STEHEN' })], {})
      expect(reply?.content).toContain('Der Bericht ist fertig.')
      const sent = calls.model.mock.calls[0]![0].messages[0].content
      expect(() => JSON.parse(sent)).not.toThrow()
      expect(sent).toContain('BLEIBT STEHEN')
      expect(sent).not.toContain(id)
    })

  // A step without its own identity is handed over as a value, not as JSON text. The address stands one level higher there.
  it.each(ids.flatMap(id => places(id).map(([place, text]) => [id.slice(0, 14), place, text, id] as const)))(
    'does not break a step that is handed over as a value: %s %s', async (_, _place, text, id) => {
      const plain = step('workspace_read', 1, 2, null, { id: null, tool_call_id: null, normalized_input_json: { question: text },
        result_json: { tool_result: { text, kept: 'BLEIBT STEHEN' } } })
      expect((await collect('runtime_timeout', [plain], {}))?.content).toContain('Der Bericht ist fertig.')
      const sent = calls.model.mock.calls[0]![0].messages[0].content
      expect(JSON.parse(sent).collected_steps_snapshot.steps[0].recorded.result.kept).toBe('BLEIBT STEHEN')
      expect(sent).not.toContain(id)
    })

  it('is removed from the written text after a line break as well', async () => {
    calls.model.mockResolvedValue({ content: ids.map(id => `Punkt\n${id}: fertig`).join('\n'), stopReason: 'stop' })
    const reply = await collect('runtime_timeout', [note()], {})
    for (const id of ids) expect(reply?.content).not.toContain(id)
    expect(reply?.content.match(/fertig/g)).toHaveLength(ids.length)
  })
})

describe('a source that may no longer be shown', () => {
  it('is withheld with everything after it, the parallel read stays', async () => {
    refusing(unit)
    const reply = await collect('runtime_timeout', [note(), parallel(), later()], {})
    expect(material()).toContain('TASK TEXT')
    for (const text of ['NOTE TEXT', 'LATER TEXT']) expect(material()).not.toContain(text)
    expect(calls.model.mock.calls[0]![0].systemPrompt).toContain('Say once that this part is missing.')
    expect(reply?.content).toContain('Der Bericht ist fertig.')
  })

  it('stops the text that was already written, before it is stored', async () => {
    const reply = await collect('runtime_timeout', [note()], {})
    expect(await reply?.revalidateDisclosure?.(calls.db as never)).toBe(true)
    refusing(unit)
    expect(await reply?.revalidateDisclosure?.(calls.db as never)).toBe(false)
    expect(reply?.disclosureFailure).toMatchObject({ content: '', said: ['Zwischenstand: Das Zeitlimit des Laufs war erreicht.', nothing] })
    expect(reply?.disclosureFailure?.unanswered).toBe(true)
  })

  it('leaves a fixed text without a model when nothing else was read', async () => {
    refusing(unit)
    expect(await collect('worker_failed', [note()], failed('SDK_SOURCE_NOT_AUTHORIZED'))).toMatchObject({ content: '', said: [changed, nothing] })
    expect(calls.model).not.toHaveBeenCalled()
  })

  it('counts a program without its stored sources as such', async () => {
    expect(await collect('worker_failed', [step('code.run', 1, 2, { text: 'PROGRAM TEXT' })], failed('SDK_SOURCE_NOT_AUTHORIZED'))).toMatchObject({ content: '', said: [changed, nothing] })
    expect(calls.model).not.toHaveBeenCalled()
  })

  // Seen live on 2027-01-01: stopped 0.6 s after the program began, and the chat said that what it had collected cannot be shown.
  it('holds nothing back of a program that was still running and had no result yet', async () => {
    const program = (stored: object) => step('code.run', 3, 4, {}, { status: 'running', result_status: 'running', completed_at: null, ...stored })
    expect(await collect('cancelled_by_user', [parallel(), program({ result_json: {} })], {})).toMatchObject({ content: 'Der Bericht ist fertig.', said: ['Zwischenstand: Der Lauf wurde gestoppt.'] })
    expect(material()).not.toContain('Withheld')
    calls.model.mockClear()
    expect(await collect('cancelled_by_user', [program({ result_json: { tool_result: 'PROGRAM TEXT' } })], {})).toMatchObject({ content: '', said: ['Zwischenstand: Der Lauf wurde gestoppt.', nothing] })
    expect(calls.model).not.toHaveBeenCalled()
  })

  // Seen live on 2027-01-01: stopped while six searches ran, and the chat said that they had found no invoices.
  it('never tells a search that had not ended as one that found nothing', async () => {
    const search = (tool = 'workspace_read') => step(tool, 3, 4, {}, { status: 'running', result_status: 'running', completed_at: null, result_json: {} })
    expect(await collect('cancelled_by_user', [search(), search()], {})).toBeNull()
    expect(calls.model).not.toHaveBeenCalled()
    await collect('cancelled_by_user', [parallel(), search()], {})
    expect(material()).toContain('TASK TEXT')
    expect(material()).toContain('never tell it as nothing found')
    // A change that had begun may have happened, so it is still told.
    calls.model.mockClear()
    expect(await collect('cancelled_by_user', [search('task_create')], {})).not.toBeNull()
  })

  it('writes nothing when the check could not be answered', async () => {
    calls.check.mockRejectedValue(new Error('connection lost'))
    await expect(collect('runtime_timeout', [note()], {})).rejects.toThrow('connection lost')
    expect(calls.model).not.toHaveBeenCalled()
  })
})

describe('an answer that the last check refused', () => {
  it.each([
    ['the failed run', failed('SDK_SOURCE_NOT_AUTHORIZED'), unsent()],
    ['its closed step after a restart', failed('worker restarted'), unsent({ code: 'SDK_SOURCE_NOT_AUTHORIZED' })],
  ])('is no material, known from %s, and the other reads still are', async (_, cause, draft) => {
    refusing(unit)
    const reply = await collect('worker_failed', [note(), parallel(), draft], cause)
    expect(reply).toMatchObject({ content: 'Der Bericht ist fertig.', said: [changed] })
    expect(reply?.unanswered).toBe(true)
    expect(material()).toContain('TASK TEXT')
    for (const text of ['UNSENT ANSWER', 'NOTE TEXT']) expect(JSON.stringify(calls.model.mock.calls)).not.toContain(text)
  })

  it('does not bring a streamed beginning back, which has no sources to check', async () => {
    const event = { kind: 'reply_delta', tenant_id: tenant, session_id: 'session', chat_turn_id: 'turn', stream_id: 's', offset: 0, content: 'STREAMED TEXT' }
    const query = vi.spyOn(calls.db as Kysely<any>, 'selectFrom')
    calls.stream.push({ session_id: 'session', event_payload: event })
    const reply = await collect('worker_failed', [parallel()], failed('SDK_SOURCE_NOT_AUTHORIZED'))
    expect(reply).toMatchObject({ content: 'Der Bericht ist fertig.', said: [changed] })
    expect(query.mock.calls.map(([table]) => table)).not.toContain('agent_session_progress_event')
  })

  it.each(['CHAT_START_EVIDENCE_CHANGED', 'CHAT_PREVIOUS_EVIDENCE_CHANGED'])('takes everything with it after %s', async code => {
    for (const [cause, draft] of [[failed(code), unsent()], [failed('worker restarted'), unsent({ code })]] as const)
      expect(await collect('worker_failed', [parallel(), draft], cause)).toMatchObject({ content: '',
        said: ['Zwischenstand: Die Frage, die Anweisungen oder der vorige Austausch haben sich währenddessen geändert.', nothing] })
    expect(calls.model).not.toHaveBeenCalled()
  })
})
