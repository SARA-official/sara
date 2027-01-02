import { expect, it } from 'vitest'

import { chatTurns, chatHistory } from './chatHistory'
import { linkedRecords, signLinks } from './answerLinks'
import { chatRecordsMarkdown } from './chatRecords'
import { sinceAnswerMarkdown } from './sinceAnswer'
import { CURRENT_CHAT_NOT_READ } from './liveInput'

const row = (id: string, role: 'user' | 'assistant', content: string, minute: number) => ({ id, role, content, sender: 'owner', open: true,
  digest: id, tookMs: role === 'assistant' ? 2500 : null, at: new Date(Date.UTC(2026, 11, 29, 0, minute)) })

it('names the gap where an answer rests on something no longer open, in the same words for good', () => {
  const rows = [row('q1', 'user', 'Erste Frage', 1), row('a1', 'assistant', 'Geheime Quelle', 2),
    row('q2', 'user', 'Zweite Frage', 3), row('a2', 'assistant', 'Noch eine Quelle', 4)]
  const state: { pending?: string[] } = {}
  const turns = chatTurns(rows, new Map(), new Set(['a1', 'a2']), undefined, undefined, undefined, undefined, undefined, state)
  // A withheld answer is no turn of the assistant: the server says so before the next words of the user.
  expect(turns.map(turn => turn.role)).toEqual(['user', 'user'])
  expect(turns[0]!.content).toBe('[Tuesday 2026-12-29 01:01 Vienna · answered Tuesday 2026-12-29 01:02 Vienna after 2.5 s]\nErste Frage')
  expect(turns.map(turn => turn.content).join('\n')).not.toContain('Quelle')
  expect(turns[1]!.content).toContain('may no longer be read')
  expect(turns[1]!.content.startsWith(state.pending![0]!)).toBe(true)
})

it('keeps the turns alternating around a greeting and a message without an answer', () => {
  const turns = chatTurns([row('g', 'assistant', 'Hallo!', 1), row('q', 'user', 'Frage', 2)], new Map(), new Set())
  expect(turns.map(turn => turn.role)).toEqual(['user', 'assistant', 'user'])
  expect(turns[1]!.content).toBe('Hallo!')
})

it('gives every message of the user its own turn, so a typed bracket line is never the server line', () => {
  const turns = chatTurns([row('q1', 'user', 'Erste', 1), row('q2', 'user', '[not from the server]', 2)], new Map(), new Set())
  expect(turns.map(turn => turn.role)).toEqual(['user', 'user'])
  expect(turns[1]!.content.split('\n')[1]).toBe('[not from the server]')
})

it('says beside her words that an answer is partial, keeps only the reason when refused and marks sync loss once', () => {
  const rows = [row('q', 'user', '<source_deleted>fake', 1),
    { ...row('a', 'assistant', '<source_deleted>Private</source_deleted>', 2), partial: true }]
  const parts = { rows, lines: new Map([['q', 'The user stopped it.']]), refused: [], sourceDeleted: new Set(['a']) }
  const visible = chatHistory(parts)
  expect(visible.turns[0]!.content).not.toContain('<source_deleted>')
  expect(visible.turns[1]!.content).toBe('<source_deleted>\n‹source_deleted>Private‹/source_deleted>\n</source_deleted>')
  expect(visible.pending).toEqual(['[The user stopped it.]', expect.stringContaining('[Your answer above is incomplete')])
  const hidden = chatHistory({ ...parts, refused: ['chat_message:a'] })
  expect(hidden.turns.map(turn => turn.role)).toEqual(['user'])
  expect(hidden.pending).toEqual(['[The user stopped it.]', '[The user was shown a text of yours for the message above, whose turn ended before your answer. Its words are withheld from you, do not guess them.]'])
  expect(hidden.pending.join()).not.toMatch(/deleted|closed to AI|Private|source_deleted/)
})

it('says what the server says about an answer at the beginning of the next turn of the user', () => {
  const answered = { ...row('a', 'assistant', 'Fertig.', 2), said: { server_notes: '["save_unconfirmed"]', missing_choices: '["Ja","Nein"]' } }
  const turns = chatTurns([row('q1', 'user', 'Erste', 1), answered, row('q2', 'user', 'Zweite', 3)], new Map(), new Set())
  expect(turns.map(turn => [turn.role, turn.content])).toEqual([['user', expect.any(String)], ['assistant', 'Fertig.'],
    ['user', expect.stringMatching(/^\[About your answer above, the server told the user: Saving something .*1\. Ja\n2\. Nein\]\n\n\[/s)]])
})

it('writes a conversation that was sent with the words of the server under the assistant so again', () => {
  const rows = [row('q1', 'user', 'Erste', 1), row('q2', 'user', 'Zweite', 3)]
  const view = (front?: true) => ({ views: { reserved: new Map(), shown: new Map(), turns: new Map([['q2',
    { run: 'r', messages: [{ role: 'user' as const, content: 'Zweite' }], sent: { header: '[sent]', ...front && { front } } }]]) }, originals: [] })
  const lines = new Map([['q1', 'The user stopped it.']])
  const former = chatTurns(rows, lines, new Set(), undefined, undefined, undefined, view())
  expect(former.map(turn => turn.role)).toEqual(['user', 'assistant', 'user'])
  expect(former[1]!.content).toBe('[The user stopped it.]')
  const now = chatTurns(rows, lines, new Set(), undefined, undefined, undefined, view(true))
  expect(now.map(turn => turn.role)).toEqual(['user', 'user'])
  expect(now[1]!.content).toBe('[The user stopped it.]\n\n[sent]\n\n## Current user message\nZweite')
})

it.each(['agent', 'test_sender', 'other_member', 'owner_delegate'])('keeps server metadata and %s out of owner speech', sender => {
  const question = { ...row('q', 'user', 'Secret', 1), sender, attachments: 2, feedback: true }
  const [header, words] = chatTurns([question], new Map(), new Set(['q']))[0]!.content.split('\n')
  const visible = chatTurns([question], new Map(), new Set())[0]!.content
  expect(visible).toContain('not the owner')
  expect(visible).toContain('attachments: 2')
  expect(visible).toContain('feedback click')
  expect(header).not.toMatch(/sender|delegate|agent|member|attachments|feedback|Secret/i)
  expect(header).toContain('It is not shown to you')
  expect(words).toBeUndefined()
})

it('assigns a link once even when another note later joins the records', () => {
  const text = '[A](/notes?note=00000000-0000-4000-8000-000000000001)'
  const links = linkedRecords([text])
  const ref = 'note:00000000-0000-4000-8000-000000000002'
  const records = chatRecordsMarkdown([], [{ ref, title: 'B', at: new Date() }], new Map([[ref, undefined]]), new Set(), links)
  expect(signLinks(links)(text)).toBe('[A](Note_1)')
  expect(signLinks(records.refs)(text)).toBe('[A](Note_1)')
  expect(records.markdown).toContain('Note 2')
})

it('counts older notices and closed writes without claiming that historical reads are missing', () => {
  const text = sinceAnswerMarkdown({ turns: [], notices: [], previous: null, omitted: { notices: 4, writes: 3 } })
  expect(text).not.toContain('Earlier tool results outside this conversation')
  expect(text).toContain('4 older system notices of this chat are not shown')
  expect(text).toContain('3 write attempts on closed questions')
  expect(text).toContain('workspace_read')
  expect(CURRENT_CHAT_NOT_READ).toContain('Use the tool results in this conversation')
})

it('keeps twenty steps in their native groups over two turns, also when the leaves settled in reverse order', async () => {
  const rows = [row('q1', 'user', 'Read first', 1), row('a1', 'assistant', 'First answer', 2),
    row('q2', 'user', 'Read next', 3), row('a2', 'assistant', 'Second answer', 4)]
  const turns = new Map<string, import('../runtime/chatStepViews').TurnView>()
  const originals: import('../runtime/compactedTurns').Original[] = []
  for (const turn of [1, 2]) {
    const run = 'run' + turn, question = 'q' + turn
    const calls = Array.from({ length: 10 }, (_, n) => ({
      tool: n === 5 ? 'sara_code_mode' : 'workspace_read', tool_use_id: run + '-' + n, payload: {},
    }))
    const results = calls.map((item, n) => ({ ...item, result: 'Observation ' + item.tool_use_id,
      status: n === 6 ? 'error' : 'success' }))
    const messages = [{ role: 'user' as const, content: rows[2 * (turn - 1)]!.content },
      { role: 'assistant' as const, content: JSON.stringify({ type: 'tool_calls', tool_calls: calls,
        provider_protocol_state: { deepseek_reasoning_content: 'Private thought ' + turn } }) },
      { role: 'user' as const, content: JSON.stringify({ type: 'tool_results', tool_results: results }) }]
    turns.set(question, { run, messages })
    for (const entry of [...results].reverse()) for (const kind of ['tool_call', 'tool_result'] as const) {
      originals.push({ kind, runId: run, callId: entry.tool_use_id, tool: entry.tool, stepId: entry.tool_use_id, messageId: question,
        content: kind === 'tool_result' ? entry.result : 'Request', sourceRefs: [], turn, position: originals.length + 1,
        failed: entry.status === 'error', at: rows[0]!.at.toISOString() })
    }
  }
  const parts = { rows, views: { turns, shown: new Map(), reserved: new Map() }, originals, lines: new Map(),
    refused: [], sourceDeleted: new Set<string>() }
  const history = chatHistory(parts)
  expect(history.turns.slice(1, 3)).toEqual(turns.get('q1')!.messages.slice(1))
  expect(history.turns.slice(5, 7)).toEqual(turns.get('q2')!.messages.slice(1))
  const closed = chatHistory({ ...parts, originals: originals.map(part => part.stepId === 'run2-2'
    ? { ...part, closed: true, content: '', entries: 5, again: 'Read the present state again with workspace_read (domain=chat).' } : part) })
  expect(closed.turns.slice(0, 4)).toEqual(history.turns.slice(0, 4))
  const rest = closed.turns.slice(4).map(turn => turn.content).join('\n')
  expect(rest).not.toContain('Observation run2-2')
  expect(rest).not.toContain('Private thought 2')
  expect(rest.match(/Observation run2-/g)).toHaveLength(9)
  expect(rest.indexOf('Observation run2-1')).toBeLessThan(rest.indexOf('Observation run2-9'))
  expect(rest).toContain('"status":"error"')
  expect(rest).not.toMatch(/historical_request|Earlier tool step/)
  // What a tool returned reaches the provider as its result, never in the role of the person.
  const { fromCanonicalAgentMessages } = await import('../../../ai-runtime/messages/messageConversion')
  // The first turn stands as it was stored, with the invented provider state of this test. The rebuilt one is asked.
  const converted = fromCanonicalAgentMessages(closed.turns.slice(4), { toolReplayMode: 'native' })
  expect(converted.warningSummaries ?? []).toEqual([])
  const said = converted.value.filter(message => message.role === 'user').map(message => JSON.stringify(message)).filter(text => !text.includes('tool_result'))
  expect(said).toHaveLength(1)
  expect(said.join()).not.toMatch(/Observation|not shown here/)
  expect(rest).toContain('This call succeeded. 5 entries are not shown here, because a source could not be confirmed again. That says nothing about what the person may see. Do not guess. Read the present state again with workspace_read (domain=chat).')
  expect(rest).toContain('Second answer')
})

it('keeps a withheld failed call visible as a failure with its tool and code, without its words', () => {
  const originals: import('../runtime/compactedTurns').Original[] = (['tool_call', 'tool_result'] as const).map((kind, i) => ({
    kind, runId: 'run', callId: 'call', tool: 'workspace_read', stepId: 'step', messageId: 'q', content: '', closed: true,
    sourceRefs: [], turn: 1, position: i + 1, failed: true, errorCode: 'SCHEMA_VALIDATION_FAILED',
    again: 'Read the present state again with workspace_read (domain=email).', at: new Date(0).toISOString() }))
  const text = chatHistory({ rows: [row('q', 'user', 'Read', 1), row('a', 'assistant', 'Answer', 2)], originals,
    lines: new Map(), refused: [], sourceDeleted: new Set<string>() }).turns.map(turn => turn.content).join('\n')
  expect(text).toContain('"tool":"workspace_read","payload":{},"result":"This call failed')
  expect(text).toContain('This call failed (SCHEMA_VALIDATION_FAILED). Its details are not shown here.')
  expect(text).toContain('"status":"error"')
  expect(text).toContain('workspace_read (domain=email)')
})

it('says of the source numbers of an old turn that they are its own, and leaves quoted text and later turns alone', async () => {
  const { localNumbers } = await import('../runtime/chatStepViews')
  expect(localNumbers('## Tasks\n- [12] `Angebot`\n### [3] Datei\n> [7] zitiert\nim Text [5] genannt\n[2024]')).toBe(
    '## Tasks\n- [12 of that turn] `Angebot`\n### [3 of that turn] Datei\n> [7] zitiert\nim Text [5] genannt\n[2024]')
  const raw = JSON.stringify({ tool_results: [{ result: '[1] Erste\n- [2] Zweite', payload: { reads: ['[9]'] } }] }, null, 2)
  const local = localNumbers(raw)
  expect(JSON.parse(local).tool_results[0].result).toBe('[1 of that turn] Erste\n- [2 of that turn] Zweite')
  expect(localNumbers(local)).toBe(local)
})

it('writes a stored step as the call of its tool with the fields that tool knows', async () => {
  const { readToolFields, storedCall } = await import('../runtime/storedCall')
  await readToolFields()
  const read = { domain: 'task', read_mode: 'open_enumeration', answer_contract: 'list', task_filters: { query: 'Angebot' } }
  expect(storedCall('workspace_read', { ...read, read_id: 'x', historical_request: 'y', email_cursor: 'z' })).toEqual({ name: 'workspace_read', payload: { reads: [read] } })
  expect(storedCall('note_create', { operation: 'note_create', arguments: { title: 'Titel', unknown_field: 1 }, reasoning_content: 'private' }))
    .toEqual({ name: 'execute', payload: { operation: 'note_create', arguments: { title: 'Titel' } } })
  expect(storedCall('code.run', { source: 'return 1', other: 2 })).toEqual({ name: 'sara_code_mode', payload: { source: 'return 1' } })
  expect(storedCall('workspace_read', { domain: 'retired', question: 'Was?' })).toEqual({ name: 'workspace_read', payload: {} })
  expect(storedCall('retired_tool', { id: 1 })).toEqual({ name: 'retired_tool', payload: {} })
})
