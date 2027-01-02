// The last evidence check and the memory checkpoint overlap; the commit waits for both.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const ports = vi.hoisted(() => ({ check: vi.fn(), save: vi.fn(), revalidate: vi.fn(), log: [] as string[],
  ask: vi.fn(), lines: vi.fn(), refused: undefined as boolean | undefined, thinking: undefined as string | null | undefined,
  previous: null as unknown, outputs: [] as { status: string; tool_use_id?: string; tool?: string; payload?: object; result?: string }[], issued: [] as unknown[], messages: [] as { role: string; content: string }[], batch: vi.fn(), mayWrite: vi.fn(), beside: undefined as string[] | undefined, sources: undefined as unknown[] | undefined, stop: new AbortController() }))
vi.mock('../../../toolbroker/ToolBrokerPaging', () => ({ withBrokerDeadlineReads: (run: () => unknown) => run() }))
vi.mock('../../../config/database', async original => ({ ...await original<object>(), getDatabase: () => ({}) }))
vi.mock('../start/prepareChatStart', () => ({
  withChatStartScope: (_: unknown, run: () => unknown) => run(),
  prepareChatStart: async () => ({ system: '', authorizedTools: [], key: { threadId: 'thread' }, previous: ports.previous, input: { userText: 'Hi' }, revalidate: ports.revalidate }),
}))
vi.mock('../session', () => ({ openChatRun: async () => ({
  runId: 'run', signal: ports.stop.signal, assertActive: async () => {}, close: () => { ports.log.push('closed') },
  fail: async (error: Error, evidenceRefused?: boolean) => { ports.refused = evidenceRefused; return { status: 'failed', error: error.message } },
  save: async (text: string, options: { beside?: string[] }) => { ports.log.push('saved ' + text + ' beside ' + options.beside) },
  discard: async () => { ports.log.push('discarded') },
  complete: async (text: string, options: { beforeCommit: () => Promise<void>; thinking?: string | null; sources?: unknown[]; beside?: string[]
    settleChatMemory?: { callIds: string[]; drain: (index: number) => Promise<number> } }) => {
    ports.log.push('prepared')
    ports.thinking = options.thinking
    ports.sources = options.sources
    await options.beforeCommit()
    ports.log.push('committed')
    ports.beside = options.beside
    await options.settleChatMemory?.drain(1)
    return { status: 'completed', text }
  },
}) }))
vi.mock('../round/broker', () => ({ createChatBroker: () => ({ referenceStore: { currentTurnWorkspaceSources: ports.issued },
  mayWrite: ports.mayWrite, admit: async (wire: { name: string; arguments: { operation?: string; arguments?: object } }) =>
    wire.name === 'execute' ? { ...wire, name: wire.arguments.operation, arguments: wire.arguments.arguments } : wire }) }))
vi.mock('../round/dispatch', () => ({ createDispatch: () => ({ messages: ports.messages, saveMemory: ports.save, keepRequest: async () => {}, dropRequest: async () => {},
  quotes: createKnowledgeQuotes({ tenantId: 't', actorId: 'a', runId: 'run', turnId: 'turn' }),
  ask: ports.ask, thinkingText: async () => 'Shown thinking', linesStored: ports.lines }) }))
vi.mock('../round/model', () => ({ bindChatModel: async () => ({ modelId: 'm' }), answerIdentity: () => undefined }))
vi.mock('../round/operations', () => ({ executeBatch: async (_: unknown, _broker: unknown, calls: unknown[]) => {
  if (calls.length) ports.log.push('calls')
  return ports.batch(calls)
}, executeOperation: async (_: unknown, _broker: unknown, call: { id: string }, _served: unknown, index: number, _list: unknown, _before: unknown, waited: string) => {
  ports.log.push(`${call.id} at ${index} ${waited}`)
} }))
vi.mock('./stepRecovery', () => ({ appendStepRecord: vi.fn() }))
// Loads every tool. coordinator.wiring.test.ts runs a turn with the real one.
vi.mock('./toolArgumentSyntax', () => ({ repairCanonicalToolArgumentSyntax: (calls: unknown) => calls }))
vi.mock('../sdk/sdkHost', () => ({ assertTurnEvidenceCurrent: ports.check,
  turnReadEvidence: () => ({ sourceRefs: [], wikiReads: [], noteBodies: [], dealReceipts: [] }) }))

import { runCanonicalTurn } from './coordinator'
import { createKnowledgeQuotes } from './knowledgeQuotes'

const run = () => runCanonicalTurn({} as never) as Promise<unknown>
const tick = () => new Promise(resolve => setTimeout(resolve, 5))
function held() {
  let release!: () => void
  return { wait: new Promise<void>(resolve => { release = resolve }), release: () => release() }
}

beforeEach(() => {
  ports.log.length = 0
  ports.refused = undefined
  ports.previous = null
  ports.issued.length = 0
  ports.messages.length = 0
  ports.batch.mockReset().mockImplementation(async (calls: unknown[]) => ({ evidence: [], replaced: new Map(), mailboxStatuses: [], messages: calls.length ? ports.outputs : [] }))
  ports.mayWrite.mockReset().mockResolvedValue(true)
  ports.sources = undefined
  ports.stop = new AbortController()
  ports.ask.mockReset().mockResolvedValue({ content: 'Answer', toolCalls: [] })
  ports.check.mockReset().mockResolvedValue(new Map())
  ports.revalidate.mockReset().mockResolvedValue(undefined)
  ports.save.mockReset().mockResolvedValue(undefined)
  ports.lines.mockReset().mockResolvedValue(undefined)
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('commit of a chat answer', () => {
  const envelope = '<chat_message_create>\ncontent: "Visible"\nfocus: {"subject":"internal"}\nsources: [1]</chat_message_create>'
  it.each([
    { content: envelope, toolCalls: [] },
    { toolCalls: [{ name: 'chat_message_create', id: 'a', arguments: { content: envelope } }] },
    { toolCalls: [{ name: 'chat_message_create', id: 'a', arguments: { content: 'Draft', details: envelope } }] },
  ])('returns a textual reply envelope to the model without displaying or executing it', async first => {
    ports.ask.mockResolvedValueOnce(first).mockResolvedValueOnce({
      toolCalls: [{ name: 'chat_message_create', id: 'b', arguments: { content: 'Complete answer' } }],
    })
    await expect(run()).resolves.toEqual({ status: 'completed', text: 'Complete answer' })
    expect(ports.log).toEqual(['prepared', 'committed', 'closed'])
    expect(ports.messages.at(-1)?.content).toContain('native chat_message_create')
    expect(ports.ask).toHaveBeenCalledTimes(2)
    expect(ports.sources ?? []).not.toContain(1)
  })
  it('keeps literal examples and ordinary text without an extra call', async () => {
    const content = 'Example:\n' + envelope
    ports.ask.mockResolvedValueOnce({ content, toolCalls: [] })
    await expect(run()).resolves.toEqual({ status: 'completed', text: content })
    expect(ports.ask).toHaveBeenCalledOnce()
  })

  it.each(['checkpoint', 'evidence'])('starts both at once and still waits for the slower %s', async slower => {
    const save = held(), check = held()
    ports.save.mockImplementation(() => save.wait)
    ports.check.mockResolvedValueOnce(new Map()).mockImplementation(() => check.wait.then(() => new Map()))
    const done = run()
    await tick()
    expect(ports.save).toHaveBeenCalledOnce()
    // One check before the model call, one before the commit.
    expect(ports.check).toHaveBeenCalledTimes(2)
    ;(slower === 'checkpoint' ? check : save).release()
    await tick()
    expect(ports.log).toEqual(['prepared'])
    ;(slower === 'checkpoint' ? save : check).release()
    await expect(done).resolves.toEqual({ status: 'completed', text: 'Answer' })
    expect(ports.log).toEqual(['prepared', 'committed', 'closed'])
    expect(ports.thinking).toBe('Shown thinking')
  })

  it('writes the last thinking lines beside the checks and commits only after them', async () => {
    const lines = held()
    ports.lines.mockImplementation(() => lines.wait)
    const done = run()
    await tick()
    // The check before the commit does not wait for the lines.
    expect(ports.check).toHaveBeenCalledTimes(2)
    expect(ports.log).toEqual(['prepared'])
    lines.release()
    await expect(done).resolves.toMatchObject({ status: 'completed' })
    expect(ports.log).toEqual(['prepared', 'committed', 'closed'])
  })

  it('stores the thinking lines before the calls of a round run, and before a failed run is ended', async () => {
    const lines = held()
    ports.lines.mockImplementation(() => lines.wait)
    ports.ask.mockResolvedValue({ toolCalls: [{ name: 'workspace_read', id: 'r', arguments: {} }] })
    ports.batch.mockRejectedValue(new Error('READ_FAILED'))
    const done = run()
    await tick()
    expect(ports.log).toEqual([])
    lines.release()
    await expect(done).resolves.toMatchObject({ status: 'failed', error: 'READ_FAILED' })
    expect(ports.log).toEqual(['calls', 'closed'])
  })

  it('delivers the answer although the checkpoint could not be stored', async () => {
    ports.save.mockRejectedValue(new Error('STORAGE_DOWN'))
    await expect(run()).resolves.toMatchObject({ status: 'completed' })
    expect(console.error).toHaveBeenCalledWith('[sdk-chat] Memory checkpoint unavailable', { runId: 'run', code: 'STORAGE_DOWN' })
  })

  it.each(['pending', 'failing'])('commits nothing when a source is withdrawn beside a %s checkpoint', async state => {
    const save = held()
    ports.save.mockImplementation(async () => { await save.wait; if (state === 'failing') throw new Error('LATE') })
    ports.check.mockResolvedValueOnce(new Map()).mockRejectedValue(new Error('SDK_SOURCE_NOT_AUTHORIZED'))
    await expect(run()).resolves.toEqual({ status: 'failed', error: 'SDK_SOURCE_NOT_AUTHORIZED' })
    expect(ports.log).toEqual(['prepared', 'closed'])
    // A checkpoint that fails after the refusal must not surface as an unhandled rejection.
    save.release()
    await tick()
  })
})

describe('an answer and what it leaves to remember', () => {
  const reply = { id: 'reply', name: 'chat_message_create', arguments: { content: 'Answer' } }
  const save = (id: string, args: object = { statement: 'The deadline is Friday.' }) => ({ id, name: 'knowledge_remember', arguments: args })
  const change = (id: string, operation: string) => ({ id, name: 'execute', arguments: { operation,
    arguments: { unit_id: '11111111-1111-4111-8111-111111111111', user_quote: 'It is Monday.' } } })

  it('sends the answer first and saves after its commit, in the order of the calls', async () => {
    ports.ask.mockResolvedValue({ toolCalls: [save('one'), reply, save('two')] })
    await expect(run()).resolves.toMatchObject({ status: 'completed' })
    // Stored first, so no later check can lose it.
    expect(ports.log).toEqual(['saved Answer beside one,two', 'prepared', 'committed', 'one at 2 after_answer', 'two at 3 after_answer', 'closed'])
    // A recovery of this answer knows what it waited for.
    expect(ports.beside).toEqual(['one', 'two'])
    expect(ports.ask).toHaveBeenCalledOnce()
  })

  it('lets a save of an earlier round wait too, and tells the model that nothing is saved yet', async () => {
    ports.ask.mockResolvedValueOnce({ content: '', toolCalls: [save('early')] }).mockResolvedValue({ content: 'Answer', toolCalls: [] })
    await run()
    expect(ports.log).toEqual(['prepared', 'committed', 'early at 2 after_answer', 'closed'])
    expect(ports.beside).toEqual(['early'])
    expect(ports.messages.at(-1)!.content).toContain('do not say that it is saved')
  })

  it('uses the results of both withdrawal and correction before answering', async () => {
    ports.outputs = [{ status: 'success', tool_use_id: 'withdraw', tool: 'execute', payload: {}, result: 'Withdrawn' }]
    ports.ask.mockResolvedValueOnce({ content: '', toolCalls: [change('withdraw', 'knowledge_retract')] })
      .mockResolvedValueOnce({ toolCalls: [change('correct', 'knowledge_correct'), reply] })
      .mockResolvedValue({ toolCalls: [reply] })
    await run()
    expect(ports.log).toEqual(['calls', 'calls', 'prepared', 'committed', 'closed'])
  })

  it('returns an incomplete save to the model at once, with the finished answer already stored', async () => {
    ports.outputs = [{ status: 'success' }]
    ports.ask.mockResolvedValue({ toolCalls: [reply, save('save', {})] })
    await expect(run()).resolves.toMatchObject({ status: 'completed' })
    expect(ports.log).toEqual(['saved Answer beside save', 'calls', 'prepared', 'committed', 'closed'])
  })

  it('saves nothing under rules that changed meanwhile, the model decides again', async () => {
    ports.mayWrite.mockResolvedValueOnce(false)
    ports.outputs = [{ status: 'error', tool_use_id: 'held', tool: 'knowledge_remember', payload: {}, result: '{"error_code":"RULES_CHANGED_BEFORE_WRITE"}' }]
    ports.ask.mockResolvedValueOnce({ toolCalls: [reply, save('held')] }).mockResolvedValue({ content: 'Answer', toolCalls: [] })
    await expect(run()).resolves.toMatchObject({ status: 'completed' })
    expect(ports.log).toEqual(['saved Answer beside held', 'calls', 'discarded', 'prepared', 'committed', 'closed'])
    expect(ports.messages.at(-1)!.content).toContain('RULES_CHANGED_BEFORE_WRITE')
    expect(ports.messages.at(-1)!.content).not.toContain('waits and runs right after')
  })

  it('still saves when no answer comes, but not after a stop', async () => {
    const waiting = { content: '', toolCalls: [save('one')] }
    ports.ask.mockResolvedValueOnce(waiting).mockRejectedValue(new Error('PROVIDER_DOWN'))
    await expect(run()).resolves.toMatchObject({ status: 'failed' })
    expect(ports.log).toEqual(['one at 1 before_failure', 'closed'])
    ports.log.length = 0
    ports.ask.mockReset().mockResolvedValueOnce(waiting).mockImplementation(async () => { ports.stop.abort(); throw new Error('stopped') })
    await run()
    expect(ports.log).toEqual(['closed'])
  })
})

describe('an unusable field beside a finished answer', () => {
  it.each([
    ['focus', { subject: 'Only a subject' }, 'Answer'],
    ['response_choices', ['Yes', 'No'], 'Answer'],
  ])('sends the answer without %s and without another model call', async (field, value, start) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    ports.ask.mockRejectedValue(new Error('SECOND_MODEL_CALL'))
    ports.ask.mockResolvedValueOnce({ toolCalls: [{ id: 'c', name: 'chat_message_create', arguments: { content: 'Answer', [field]: value } }] })
    await expect(run()).resolves.toMatchObject({ status: 'completed', text: expect.stringContaining(start) })
    expect(ports.ask).toHaveBeenCalledOnce()
    expect(console.warn).toHaveBeenCalledWith('[sdk-chat] Unusable reply fields left out', { runId: 'run', fields: [field] })
  })
})

describe('sources of a chat answer', () => {
  const issued = ['a', 'b'].map(id => ({ entity_type: 'atomic_unit', entity_id: 'atomic_unit:' + id,
    evidence_ids: ['atomic_unit:' + id], purpose: 'result', tool: 'workspace_read', title: 'Entry ' + id }))

  it('takes them from the numbers when the answer is plain text', async () => {
    ports.previous = { sources: issued, items: issued.map(({ title }, i) => ({ title, number: i + 1 })), numberCeiling: 3 }
    ports.ask.mockResolvedValue({ content: 'First [2], then [1]. Withdrawn [3], invented [9].', toolCalls: [] })
    await expect(run()).resolves.toMatchObject({ status: 'completed' })
    expect(ports.sources).toEqual([2, 1, 3, 9])
  })

  it.each([
    ['without a list', 'First [2], then [1].', undefined, undefined, [2, 1]],
    ['with an incomplete list', 'First [2], then [1].', [1], undefined, [2, 1]],
    ['with a web page and a title beside the numbers', 'See [2].', [2, 'https://example.com', 'Entry a'], undefined, [2, 'https://example.com', 'Entry a']],
    ['from the details too', 'See [2].', undefined, 'Not opened: [1].', [2, 1]],
    ['including a withdrawn and an invented one', 'See [2], [3] and [9].', [2], undefined, [2, 3, 9]],
  ])('takes them from the numbers of a chat_message_create call %s', async (_, content, sources, details, expected) => {
    ports.previous = { sources: issued, items: issued.map(({ title }, i) => ({ title, number: i + 1 })), numberCeiling: 3 }
    ports.ask.mockResolvedValue({ toolCalls: [{ id: 'c', name: 'chat_message_create', arguments: { content, sources, details } }] })
    await run()
    expect(ports.sources).toEqual(expected)
  })
})

describe('an entry replaced while the turn works', () => {
  const issued = { entity_type: 'atomic_unit', entity_id: 'atomic_unit:a', evidence_ids: ['atomic_unit:a'], purpose: 'result', tool: 'workspace_read', title: 'Entry a' }
  const entry = { id: 'a', original: 'old text', observedAt: '2026-12-24T08:00:00Z', replacedAt: '2026-12-25T02:44:00Z',
    newer: { original: 'NEW TEXT', observedAt: '2026-12-25T02:44:00Z', source: 'development:observation:clear:b' } }
  const found = new Map([['a', entry]])
  const read = { evidence: [{ input: { tenantId: 't' }, grant: 'workspace_read', evidence: () => ({ sourceRefs: ['a'], wikiReads: [], noteBodies: [], dealReceipts: [] }) }],
    replaced: new Map(), mailboxStatuses: [], messages: [{ tool_use_id: 'r', tool: 'workspace_read', payload: {}, status: 'success', result: '## Page' }] }
  const reading = { content: 'I look', toolCalls: [{ id: 'r', name: 'workspace_read', arguments: {} }] }
  const sent = (text: string) => ports.messages.filter(message => message.content.includes(text)).length
  beforeEach(() => {
    ports.issued.push(issued)
    ports.previous = { sources: [issued], items: [{ title: 'Entry a', number: 1 }] }
    ports.batch.mockResolvedValueOnce(read)
  })

  it.each([
    ['plain text', { content: 'It is so [1].', toolCalls: [] }],
    ['a reply call', { toolCalls: [{ id: 'c', name: 'chat_message_create', arguments: { content: 'It is so.', sources: [1] } }] }],
  ])('asks once more when %s cites it and only the last check found out', async (_, draft) => {
    ports.ask.mockResolvedValueOnce(reading).mockResolvedValueOnce(draft).mockResolvedValue({ content: 'Now it is different [1].', toolCalls: [] })
    // Before the first request, before the second, then at the commit and from there on.
    ports.check.mockResolvedValueOnce(new Map()).mockResolvedValueOnce(new Map()).mockResolvedValue(found)
    await expect(run()).resolves.toEqual({ status: 'completed', text: 'Now it is different [1].' })
    expect(ports.ask).toHaveBeenCalledTimes(3)
    expect(sent('NEW TEXT')).toBe(1)
    expect(ports.messages.at(-1)!.content.replaceAll('\\"', '"')).toContain('[1] "Entry a"')
    // Reads and thinking of the turn stay. The newer text is checked with everything else.
    expect(sent('## Page')).toBe(1)
    expect(ports.check.mock.calls.at(-1)![1].flatMap((item: any) => item.evidence().sourceRefs)).toEqual(['a', 'development:observation:clear:b'])
    expect(ports.log).toEqual(['calls', 'prepared', 'prepared', 'committed', 'closed'])
  })

  it('sends an answer that does not cite it', async () => {
    ports.ask.mockResolvedValueOnce(reading).mockResolvedValue({ content: 'Something else.', toolCalls: [] })
    ports.check.mockResolvedValueOnce(new Map()).mockResolvedValueOnce(new Map()).mockResolvedValue(found)
    await expect(run()).resolves.toMatchObject({ status: 'completed', text: 'Something else.' })
    expect(ports.ask).toHaveBeenCalledTimes(2)
    expect(sent('NEW TEXT')).toBe(0)
  })

  it('keeps the page of an entry the turn withdrew itself, says so, and links it no longer', async () => {
    ports.issued.push({ ...issued, entity_id: 'atomic_unit:b', evidence_ids: ['atomic_unit:b'], title: 'Entry b' })
    ports.batch.mockResolvedValueOnce(read)
    ports.ask.mockResolvedValueOnce(reading).mockResolvedValueOnce(reading).mockResolvedValue({ content: 'Forgotten.', toolCalls: [] })
    ports.check.mockResolvedValueOnce(new Map()).mockResolvedValue(new Map([['a', { id: 'a', own: 'atomic_unit:a' }]]))
    await expect(run()).resolves.toEqual({ status: 'completed', text: 'Forgotten.' })
    expect(sent('You changed, withdrew or deleted this yourself in this turn.')).toBe(1)
    expect(ports.messages.at(-1)!.content.replaceAll('\\"', '"')).toContain('- [1] "Entry a"')
    expect(sent('## Page')).toBe(2)
    expect(ports.issued.map((entry: any) => entry.entity_id)).toEqual(['atomic_unit:b'])
  })

  it.each([
    ['as text', { content: 'Forgotten, it said so [1].', toolCalls: [] }],
    ['in the list of a reply call', { toolCalls: [{ id: 'c', name: 'chat_message_create', arguments: { content: 'Forgotten.', sources: [1] } }] }],
  ])('links a result of the previous answer no longer once the turn withdrew it, also when the answer names it %s', async (_, draft) => {
    const ended = new Set<string>()
    ports.previous = { ...ports.previous as object, ended }
    // The turn read nothing itself: the entry stands only in the previous answer.
    ports.batch.mockReset().mockImplementation(async () => {
      ended.add('atomic_unit:a')
      return { evidence: [], replaced: new Map(), mailboxStatuses: [], messages: [{ tool_use_id: 'r', tool: 'execute', payload: {}, status: 'success', result: 'Done' }] }
    })
    ports.ask.mockResolvedValueOnce({ content: '', toolCalls: [{ id: 'r', name: 'execute', arguments: {} }] }).mockResolvedValue(draft)
    await expect(run()).resolves.toMatchObject({ status: 'completed' })
    // Told in the result of its own step, so the answer needs no further round.
    expect(ports.ask).toHaveBeenCalledTimes(2)
    expect(sent('You changed, withdrew or deleted this yourself in this turn.')).toBe(1)
    expect(ports.messages.at(-1)!.content.replaceAll('\\"', '"')).toContain('- [1] "Entry a"')
    expect(ports.issued).toEqual([])
    const { bindKnowledgeCitations } = await import('../session/knowledgeCitations')
    expect(bindKnowledgeCitations(ports.sources!, ports.issued as never, [issued] as never)).toEqual([{}])
  })

  it('puts the remark beside the read that already found out, and only once', async () => {
    ports.batch.mockReset().mockResolvedValue({ ...read, replaced: found })
    ports.ask.mockResolvedValueOnce(reading).mockResolvedValueOnce(reading).mockResolvedValue({ content: 'Current state [1].', toolCalls: [] })
    ports.check.mockResolvedValue(found)
    await expect(run()).resolves.toMatchObject({ status: 'completed', text: 'Current state [1].' })
    expect(sent('NEW TEXT')).toBe(1)
    expect(JSON.parse(ports.messages[1]!.content).tool_results[0]).toMatchObject({ result: expect.stringContaining('## Page'), diagnostic: expect.stringContaining('NEW TEXT') })
  })
})

describe('stored thinking of a turn that ends without an answer', () => {
  it.each([
    ['a withdrawn source before the commit', () => ports.check.mockResolvedValueOnce(new Map()).mockRejectedValue(new Error('SDK_SOURCE_NOT_AUTHORIZED'))],
    ['a changed start before the first send', () => ports.revalidate.mockRejectedValue(new Error('CHAT_START_EVIDENCE_CHANGED'))],
    ['a check that could not be answered', () => ports.check.mockRejectedValue(new Error('connection lost'))],
  ])('is withheld after %s', async (_, arrange) => {
    arrange()
    await expect(run()).resolves.toMatchObject({ status: 'failed' })
    expect(ports.refused).toBe(true)
  })

  it('stays readable after a provider failure', async () => {
    ports.ask.mockRejectedValue(new Error('PROVIDER_HTTP_ERROR'))
    await expect(run()).resolves.toMatchObject({ error: 'PROVIDER_HTTP_ERROR' })
    expect(ports.refused).toBe(false)
  })

  it('stays readable after a stop or a time limit during the check', async () => {
    ports.check.mockImplementation(async () => { ports.stop.abort(); throw new Error('aborted') })
    await run()
    expect(ports.refused).toBe(false)
  })
})
