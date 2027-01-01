import { describe, expect, it } from 'vitest'
import { createModelReferenceEgress, resolveModelReferences } from '../../../toolbroker/ModelReferenceBroker'
import type { ChatMessage } from '../../../ai-runtime/messages/chatTurnTypes'
import type { CompactScope, Original } from './compactedTurns'
import { compactToolText, recentCompactPositions, recentTokens } from './compactProjection'
import { carryForward, conversationWords, liveBatches, newCompact, projectConversation, type Conversation } from './compactConversation'
import type { ChatHistory } from '../start/chatHistory'

const scope: CompactScope = { tenantId: 'company', userId: 'person', sessionId: 'session',
  conversationId: 'thread', branch: 'session', sourceEntityType: 'chat_thread' }
const time = '2026-12-30T12:00:00.000Z'
const words = ['  Für morgen\r\nZiffer 4? 🙂  ', 'Vier Äpfel.\n\nDavon zwei rot.', 'Bisherige Regel ersetzen.', 'Ja.']
const chat = (): Conversation => ({ all: [], profile: 'Policy\n', groups: new Map(), runId: 'live',
  dropped: 0, tail: [{ role: 'user', content: 'now' }], verify: async () => {} })

function add(input: Conversation, turn: number, kind: Original['kind'], content: string, extra: Partial<Original> = {}) {
  const position = input.all.length + 1
  input.all.push({ turn, position, at: time, content, kind, messageId: String(position), sourceRefs: [], ...extra })
}

function addTurn(input: Conversation, n: number) {
  add(input, n, 'user', words[(n - 1) % 2 * 2]!)
  add(input, n, 'tool_call', 'Read clause ' + n, { stepId: 'step' + n })
  add(input, n, 'tool_result', 'Clause ' + n + '\n' + 'word '.repeat(13000) + 'END' + n, { stepId: 'step' + n })
  add(input, n, 'assistant', words[(n - 1) % 2 * 2 + 1]!, { partial: n === 2 })
}

describe('the compact is a projection of the originals', () => {
  it('keeps exact words, references duplicate speech and renews only the working note over three generations', () => {
    const input = chat()
    addTurn(input, 1)
    add(input, 1, 'file', 'contract.txt\nLime green.', { sourceRefs: ['asset_version:one'] })
    for (let generation = 1; generation <= 3; generation++) {
      addTurn(input, generation + 1)
      const cut = newCompact(scope, input)
      cut.note = 'working note ' + generation
      const { history, originals, recent, present } = projectConversation(input, cut)
      const body = history[0]!.content
      expect(body.indexOf(cut.note)).toBeLessThan(body.indexOf(words[0]!))
      for (const word of words) {
        expect(Buffer.from(body).includes(Buffer.from(word))).toBe(true)
        expect(body.split(word)).toHaveLength(2)
      }
      expect(body).toContain('SARA, interrupted')
      expect(body).toContain('2026-12-30 12:00:00Z')
      expect(body).toContain('contract.txt')
      expect(body).toContain('chat_read_result:before:part:3')
      expect(body).not.toContain('END1')
      expect(body).toContain('END' + (generation + 1))
      for (const item of originals) {
        if (item.kind === 'tool_call') expect(present.has(item.position)).toBe(present.has(item.position + 1))
        if (item.kind === 'user' || item.kind === 'assistant') expect(present.has(item.position)).toBe(true)
      }
    }
  })

  it('says of a withheld failed call which tool failed and with which code, near and far, and none of its words', () => {
    const input = chat()
    const again = 'Read the present state again with workspace_read (domain=chat).'
    const failed = { stepId: 'gone', tool: 'workspace_read', closed: true, again }
    add(input, 1, 'user', 'Look')
    add(input, 1, 'tool_call', '', failed)
    add(input, 1, 'tool_result', '', { ...failed, failed: true, errorCode: 'SCHEMA_VALIDATION_FAILED' })
    add(input, 1, 'tool_result', '', { ...failed, stepId: 'other', tool: 'task_create', again: 'Check the present state with workspace_read. Do not repeat a write.' })
    add(input, 1, 'tool_result', '', { ...failed, stepId: 'page', entries: 75 })
    add(input, 1, 'tool_result', '', { stepId: 'question withdrawn', tool: 'workspace_read', closed: true })
    const told = 'This call failed (SCHEMA_VALIDATION_FAILED).'
    const near = projectConversation(input, newCompact(scope, input)).history[0]!.content
    addTurn(input, 2)
    addTurn(input, 3)
    const far = projectConversation(input, newCompact(scope, input)).history[0]!.content
    expect(far).toContain('- 3 · workspace_read · ' + told + ' Its details are not shown here. Do not guess. ' + again)
    expect(far).toContain('- 6 · unavailable.')
    for (const text of [near, far]) {
      expect(text.split(told)).toHaveLength(2)
      expect(text).toContain('This call succeeded. 75 entries are not shown here, because a source could not be confirmed again. That says nothing about what the person may see. Do not guess. ' + again)
      expect(text).toContain('This call succeeded. Its content is not shown here, because a source could not be confirmed again. That says nothing about what the person may see. Do not guess. Check the present state')
      expect(text).toMatch(new RegExp('workspace_read.*\\n?.*' + told.replace(/[().]/g, '\\$&')))
    }
  })

  it('keeps the accepted history byte for byte as three more exchanges append, until a right changes', () => {
    const input = chat()
    addTurn(input, 1)
    addTurn(input, 2)
    const cut = newCompact(scope, input)
    cut.note = 'sensitive orientation'
    let previous: ChatMessage[] = []
    for (const turn of [3, 4, 5]) {
      const current = projectConversation(input, cut).history
      expect(JSON.stringify(current.slice(0, previous.length))).toBe(JSON.stringify(previous))
      previous = current
      add(input, turn, 'user', 'Question ' + turn)
      add(input, turn, 'assistant', 'Answer ' + turn)
    }
    input.all[0]!.closed = true
    input.all[1]!.closed = input.all[2]!.closed = true
    const text = projectConversation(input, cut).messages.map(row => row.content).join('\n')
    expect(text).not.toContain(cut.note)
    expect(text).not.toContain(words[0]!)
    expect(text).not.toContain('Read clause 1')
    expect(text).toContain('Answer 5')
    expect(text).toContain('Unavailable')
  })

  it('keeps a deleted source mark on a visible reply, and never reads a deleted or refused message', () => {
    const row = (id: string, open: boolean) => ({ id, role: 'assistant', at: new Date(time), open, content: 'text-' + id })
    const parts = { rows: [row('deleted', false), row('refused', true), row('open', true)],
      sourceDeleted: new Set(['open']), lines: new Map() }
    const result = conversationWords({ parts, closed: new Set(['refused']), render: (s: string) => s } as never)
    expect(result.map(item => item.content)).toEqual(['', '', '<source_deleted>\ntext-open\n</source_deleted>'])
    const tool = compactToolText({ status: 'found', ref: 'a'.repeat(64), password: 'withhold', rows: [{ value: 42 }] })
    expect(tool).toContain('value: 42')
    expect(tool).not.toMatch(/withhold|[{}]/)
    expect(tool).toContain('a'.repeat(64))
    const id = '00000000-0000-4000-8000-000000000021'
    const text = compactToolText('Answer [12]\n' + JSON.stringify({ nested: JSON.stringify({ task: 'task:' + id, state: 'done' }) }))
    expect(text).toContain('Answer [12]')
    expect(text).toContain('task:' + id)
    expect(text).not.toMatch(/[{}]/)
    const binding = { tenantId: 'company', actorId: 'reader', sessionId: 'thread', runId: 'run', turnId: 'turn' }
    const store = {}
    const commit = 'abcdef01'.repeat(5)
    const visible = createModelReferenceEgress(store, binding).text(text + ' commit ' + commit)
    expect(visible).not.toContain(id)
    expect(visible).toContain(commit)
    expect(resolveModelReferences(visible, store, binding)).toBe(text + ' commit ' + commit)
  })

  it('binds all leaves of a parallel native call and does not split a picture, an unfinished call or an unmatched result', () => {
    const tail: ChatMessage[] = [{ role: 'user', content: 'Q' },
      { role: 'assistant', content: JSON.stringify({ type: 'tool_calls', tool_calls: [
        { tool: 'workspace_read', tool_use_id: 'a', payload: { reads: [{ domain: 'chat' }, { domain: 'mail' }] } },
        { tool: 'calculate', tool_use_id: 'b', payload: {} }] }) },
      { role: 'user', content: JSON.stringify({ type: 'tool_results', tool_results: [{ tool_use_id: 'b' }, { tool_use_id: 'a' }] }) }]
    expect([...liveBatches(tail).keys()]).toEqual(['a/read/0', 'a/read/1', 'b'])
    expect(liveBatches(tail.slice(0, 2)).size).toBe(0)
    expect(liveBatches([...tail, { role: 'user', content: 'image', imageInput: {} as never }]).size).toBe(0)
    expect(liveBatches([...tail.slice(0, 2), { role: 'user', content: '{}' }]).size).toBe(0)
  })
})

it('points to a repeated result, names tool documentation instead of repeating it, and keeps that place openable', () => {
  const input = chat()
  const page = 'plan records\n' + 'card state open\n'.repeat(60)
  const step = (turn: number, stepId: string, tool: string, content: string, extra: Partial<Original> = {}) => {
    add(input, turn, 'tool_call', 'domain: knowledge', { stepId, tool })
    add(input, turn, 'tool_result', content, { stepId, tool, ...extra })
  }
  add(input, 1, 'user', 'Look')
  step(1, 'one', 'workspace_read', 'First heading\n\n' + page)
  step(1, 'two', 'workspace_read', 'Second heading\n\n' + page)
  step(1, 'catalogue', 'get_my_capabilities', 'CATALOGUE\n' + 'contract line\n'.repeat(50))
  step(1, 'failed', 'get_my_capabilities', 'REFUSED catalogue', { failed: true })
  const { history, present } = projectConversation(input, newCompact(scope, input))
  const body = history[0]!.content
  expect(body.split(page.trim())).toHaveLength(2)
  expect(body).toContain('Second heading\n\n[The same block as in 3.]')
  expect(body).not.toContain('CATALOGUE')
  expect(body).toContain('chat_read_result:before:part:7')
  expect(body).toContain('REFUSED catalogue')
  expect(present.has(5)).toBe(true)
  expect(present.has(7)).toBe(false)
})

it('names what was asked of a closed step in the words of the tool form only', async () => {
  const { stepPair } = await import('./chatStepViews')
  const [, result] = stepPair({ id: 'step', tool_key: 'workspace_read', question: 'question', created_at: new Date(time), run_id: 'run',
    result_status: 'success', input_json: { domain: 'chat', read_mode: 'transcript', question: 'SECRET words', category: 'Not A Word' },
    result_json: { tool_result: 'x' } } as never, new Map(), new Map(), 1)
  expect(result!.asked).toBe('chat transcript')
  const input = chat()
  add(input, 1, 'user', 'Look')
  add(input, 1, 'tool_result', '', { ...result!, position: 0, closed: true, content: '' })
  addTurn(input, 2)
  addTurn(input, 3)
  const body = projectConversation(input, newCompact(scope, input)).history[0]!.content
  expect(body).toContain('- 2 · workspace_read · asked: chat transcript · This call succeeded. Its content is not shown here')
  expect(body).toContain('(domain=chat)')
  expect(body).not.toContain('SECRET')
})

it('separates refused entries, copied words, unverifiable rows and missing sections across the whole overview', async () => {
  const { partialCompactPage } = await import('./compactProjection')
  const ids = Array.from({ length: 6 }, (_, i) => '00000000-0000-4000-8000-' + String(i).padStart(12, '0'))
  const refs = ids.map(id => 'contact:' + id)
  const records = [
    { ref: refs[0], text: 'Still visible' },
    { ref: refs[1], text: 'mentions Résumé elsewhere' },
    { ref: refs[2], arbitrary: [{ nested: { id: ids[5] } }] },
    { ref: refs[3], quote: 'another secret body here' },
    { ref: refs[4], title: 'Hyphenated-name' },
    { text: 'no binding' },
  ]
  const page = { read_adapter_meta: { query_shape: 'current_state.open_and_new' }, records: [
    { earlier: { records }, absent: { count: 10 } },
    { later: { records: [{ ref: refs[5], title: 'Résumé Name', text: 'secret body' }] } },
  ] }
  const view = partialCompactPage('workspace_read', page, new Set(refs), new Set([refs[5]!]))
  // One word shared with the refused title proves no copy: entries 1 and 4 rest on open sources of their own.
  expect(view).toMatchObject({ missing: 3, kept: 3, unconfirmed: 1, sections: 2 })
  expect(view?.text).toContain('Still visible')
  expect(view?.text).not.toMatch(/secret|Résumé Name|no binding|absent|later|nested/)
  expect(view?.shown).toEqual(new Set([refs[0], refs[1], refs[4]]))
  const copied = partialCompactPage('workspace_read', { records: [...records, { ref: refs[5], title: 'Résumé Name' }, { ref: 'note:' + ids[0], text: 'The name on the résumé' }] },
    new Set([...refs, 'note:' + ids[0]]), new Set([refs[5]!]))
  expect(copied?.text).not.toContain('The name on')
})

it('dates results in the person’s zone and retires old page commands without losing the coverage fact', async () => {
  const { compactClock } = await import('./compactProjection')
  const clock = compactClock('America/New_York')
  expect(clock.instant('2026-12-30T01:00:00.123Z')).toBe('2026-12-29T20:00:00.123-05:00')
  expect(clock.historical('2026-07-12 10:30:00 Vienna')).toBe('2026-07-12T04:30:00-04:00')
  expect(clock.historical('2026-07-12T10:30:00+02:00\nNext: continue the identical read with page next. It goes on where it stopped.'))
    .toBe('2026-07-12T04:30:00-04:00\nThe original page had more results.')
})

it('keeps a message whose learned entry was withdrawn, and an own report among refused ones', async () => {
  const { partialCompactPage } = await import('./compactProjection')
  const n = (i: number) => '00000000-0000-4000-8000-' + String(i).padStart(12, '0')
  const [one, two, unit, other] = ['chat_message:' + n(1), 'chat_message:' + n(2), 'atomic_unit:' + n(3), 'atomic_unit:' + n(4)]
  const thread = 'chat_thread:' + n(5)
  const page = { read_adapter_meta: { query_shape: 'chat.transcript' }, records: [{ ref: thread, title: 'Chat', messages: [
    { ref: one, content: 'First words' }, { ref: two, content: 'Second words' }],
  knowledge_disposition: [{ source_message_ref: one, unit_ref: unit }, { source_message_ref: two, unit_ref: other }] }] }
  const known = new Set([one, two, unit, other, thread])
  const view = partialCompactPage('workspace_read', page, known, new Set([unit]))
  expect(view).toMatchObject({ missing: 1, kept: 2 })
  expect(view?.text).toContain('First words')
  expect(view?.text).not.toContain(unit)
  const lost = partialCompactPage('workspace_read', page, known, new Set([one, unit]))
  expect(lost?.text).toContain('Second words')
  expect(lost?.text).not.toContain('First words')
  const [mine, gone] = ['planner_report:' + 'a'.repeat(64), 'planner_report:' + 'b'.repeat(64)]
  const reports = partialCompactPage('workspace_read', { read_adapter_meta: { query_shape: 'my_background_work.reports' },
    records: [{ ref: mine, topic: 'Mine' }, { ref: gone, topic: 'Gone' }] }, new Set([mine, gone]), new Set([gone]))
  expect(reports).toMatchObject({ missing: 1, kept: 1 })
  expect(reports?.text).not.toContain('Gone')
})

it('does not close the other mails of the same people, but closes a copy of a refused record inside an entry', async () => {
  const { partialCompactPage } = await import('./compactProjection')
  const n = (i: number) => '00000000-0000-4000-8000-' + String(i).padStart(12, '0')
  const mail = (i: number) => 'email_message:' + n(i), to = [{ name: 'Same Person', email: 'same@example.org' }]
  const page = { records: [{ ref: mail(1), subject: 'Refused subject', from_name: 'Other Person', to, related: { ref: 'task:' + n(8), title: 'Private plan' } },
    { ref: mail(2), subject: 'Open subject', from_name: 'Other Person', to }, { ref: mail(3), subject: 'Fwd', note: 'The private plan', to }] }
  const view = partialCompactPage('workspace_read', page, new Set([mail(1), mail(2), mail(3), 'task:' + n(8)]), new Set([mail(1), 'task:' + n(8)]))
  expect(view).toMatchObject({ kept: 1, missing: 2 })
  expect(view?.text).toContain('Open subject')
  expect(view?.text).not.toMatch(/Refused|plan/)
})

it('drops the working note when anything it had seen is withdrawn, also a recent step, the question or a record of the start block', () => {
  const build = (next: boolean) => {
    const input = { ...chat(), runId: next ? 'later' : 'now', question: next ? 'q3' : 'q2', startRefs: ['task:one'] }
    addTurn(input, 1)
    if (next) add(input, 2, 'user', 'Read one more', { messageId: 'q2' })
    add(input, 2, 'tool_call', 'Read', { stepId: 'recent', runId: 'now' })
    add(input, 2, 'tool_result', next ? 'Salary 4711 in the later view' : 'Salary 4711', { stepId: 'recent', runId: 'now', sourceRefs: ['task:two'] })
    return input
  }
  const cut = newCompact(scope, build(false))
  cut.note = 'NOTE salary 4711'
  expect(cut.seen).toMatchObject({ steps: ['tool_call:recent', 'tool_result:recent'], question: 'q2', refs: ['task:one'] })
  const shown = (change: (input: ReturnType<typeof build>) => void = () => {}, of = cut) => {
    const input = build(true)
    change(input)
    return projectConversation(input, of).messages.map(row => row.content).join('\n').includes('NOTE salary')
  }
  expect(projectConversation(build(false), cut).history[0]!.content).toContain('NOTE salary')
  expect(shown()).toBe(true)
  expect(shown(input => input.all.filter(row => row.stepId === 'recent').forEach(row => Object.assign(row, { closed: true, content: '' })))).toBe(false)
  expect(shown(input => { input.all.find(row => row.messageId === 'q2')!.closed = true })).toBe(false)
  expect(shown(input => { input.all = input.all.filter(row => row.stepId !== 'recent') })).toBe(false)
  expect(shown(undefined, { ...cut, seen: { ...cut.seen!, withdrawn: true } })).toBe(false)
})

it('takes the form an earlier file or result was last sent in from the history turns of the request', () => {
  const block = (name: string, scope: string) => '### `' + name + '` · text file · 34 kB · datei_1\n' + scope + '\n> Lime green.'
  const cut = block('table.txt', 'Beginning of the stored text, characters 1 to 24000 of 33759. 9759 more are not shown here.')
  const whole = block('notes.txt', 'Whole stored text, 11 characters, nothing is left to open.')
  const turn = '## Evidence\n\n## Files attached to the current message\n\nStored text is evidence.\n\n' + cut + '\n\n' + whole +
    '\n\nCite a file by the number in its heading.\n\n## Current user message\nHere are both.'
  const call = { type: 'tool_calls', tool_calls: [{ tool_use_id: 'c1', tool: 'workspace_read', payload: {} }] }
  const result = { type: 'tool_results', tool_results: [{ tool_use_id: 'c1', tool: 'workspace_read', result: 'two entries as sent' }] }
  const messages: ChatMessage[] = [{ role: 'user', content: turn }, { role: 'assistant', content: JSON.stringify(call) },
    { role: 'user', content: JSON.stringify(result) }, { role: 'assistant', content: 'OK.' }, { role: 'user', content: 'No text was kept of this turn.' }]
  const history = { positions: new Map([['q1', 0], ['q2', 4]]), parts: { fileVersions: new Set(['v1', 'v2', 'v3']),
    views: { turns: new Map([['q1', { sent: { files: { versions: ['v1', 'v2'] } } }]]) } } } as unknown as ChatHistory
  const input = chat()
  for (const [question, version] of [['q1', 'v1'], ['q1', 'v2'], ['q2', 'v3']])
    add(input, 1, 'file', version + '.txt\nThe whole stored text.', { messageId: question, sourceRefs: ['asset_version:' + version] })
  add(input, 1, 'tool_result', 'two entries as stored, in a longer form', { messageId: 'q1', runId: 'r1', callId: 'c1' })
  carryForward(input.all, history, messages, 5, 'now')
  expect(input.all.map(row => row.carried)).toEqual([cut, whole, null, 'two entries as sent'])
  // Two reads of one call, sent as one result: the last step carries it while both are open.
  const batch = { type: 'tool_calls', tool_calls: [{ tool_use_id: 'b', tool: 'workspace_read', payload: { reads: [{ domain: 'chat' }, { domain: 'board' }] } }] }
  const answer = { type: 'tool_results', tool_results: [{ tool_use_id: 'b', tool: 'workspace_read', result: '# Read 1 of 2\n# Read 2 of 2' }] }
  const sent: ChatMessage[] = [messages[0]!, { role: 'assistant', content: JSON.stringify(batch) }, { role: 'user', content: JSON.stringify(answer) }]
  const reads = () => {
    const both = chat()
    for (const n of [0, 1]) add(both, 1, 'tool_result', 'stored read ' + n, { messageId: 'q1', runId: 'r1', callId: 'b/read/' + n })
    return both.all
  }
  const both = reads()
  carryForward(both, history, sent, 3, 'now')
  expect(both.map(row => row.carried)).toEqual(['', '# Read 1 of 2\n# Read 2 of 2'])
  const oneClosed = reads()
  oneClosed[0]!.closed = true
  carryForward(oneClosed, history, sent, 3, 'now')
  expect(oneClosed.map(row => row.carried)).toEqual([undefined, undefined])
  carryForward(input.all, history, messages, 5, '## Files attached to the message before\n\n' + whole.replace('datei_1', 'datei_7'))
  expect(input.all.map(row => !!row.here)).toEqual([false, true, false, false])
})

it('never gives a file or result larger than it was last sent, names what it does not hold and keeps that byte for byte', () => {
  const full = 'word '.repeat(7000) + 'THEEND'
  const sent = '### `table.txt`\nBeginning of the stored text, characters 1 to 20 of 35006.\n> word word word word'
  const input = chat()
  add(input, 1, 'user', 'Here')
  add(input, 1, 'file', 'table.txt · 35006 bytes\n' + full, { carried: sent, sourceRefs: ['asset_version:1'] })
  add(input, 1, 'file', 'lost.txt · 35006 bytes\n' + full, { carried: null, sourceRefs: ['asset_version:2'] })
  add(input, 1, 'file', 'here.txt · 35006 bytes\n' + full, { carried: sent.replace('table', 'here'), here: true, sourceRefs: ['asset_version:3'] })
  add(input, 1, 'tool_result', 'status: success', { stepId: 'same', carried: 'status: success' })
  add(input, 1, 'tool_result', full, { stepId: 'longer', carried: 'the short view' })
  const cut = newCompact(scope, input)
  const { history, present, recent } = projectConversation(input, cut)
  const text = history[0]!.content
  expect(text).not.toContain('THEEND')
  expect(text).toContain(sent + '\n[The whole stored file opens at chat_read_result:before:part:2.]')
  expect([...recent]).not.toContain(3)
  expect([...recent]).not.toContain(4)
  for (const place of [3, 4]) expect(text).toContain('chat_read_result:before:part:' + place)
  expect(text).toContain('the short view')
  // The reader still opens whatever was not held whole.
  expect([...present]).toEqual([1, 5])
  delete input.all[3]!.here
  expect(projectConversation(input, cut).history[0]!.content).toBe(text)
})

it('sizes the recent part by the room the window leaves and keeps the 20,000 tokens of a large one', () => {
  expect([recentTokens(800_000), recentTokens(46_000), recentTokens(10_000), recentTokens(-5)]).toEqual([20_000, 20_000, 2_000, 1])
  const input = chat()
  for (let n = 1; n <= 4; n++) add(input, n, 'tool_result', 'x'.repeat(8_000), { stepId: 's' + n })
  const count = (text: string) => text.length
  const chosen = (target?: number) => [...recentCompactPositions(input.all, count, target)].sort()
  expect(chosen()).toEqual([2, 3, 4])
  expect(chosen(17_000)).toEqual([3, 4])
  expect(chosen(1)).toEqual([4])
})

it('keeps the same recent steps of a Chinese chat in a large window and counts them as tokens in a small one', () => {
  const input = chat()
  for (let n = 1; n <= 8; n++) add(input, n, 'tool_result', '会'.repeat(9_000), { stepId: 's' + n })
  // Large window: 20,000 tokens by characters as ever, seven steps of 3,000.
  expect(newCompact(scope, input, undefined, 800_000).recent).toHaveLength(7)
  expect(newCompact(scope, input).recent).toHaveLength(7)
  // A window that leaves 13,000 tokens for recent steps holds one step of 9,000 real characters, not four.
  expect(newCompact(scope, input, undefined, 32_000).recent).toHaveLength(1)
})
