import { expect, it } from 'vitest'
import { chatHistory } from '../start/chatHistory'
import { liveBatches } from './compactConversation'
import { makeToolCallBatchMessage, makeToolResultBatchMessage } from './loopToolSupport'
import { historyLoss, readContractWords, rebuildRounds, rememberRound, restsOnLoss, withoutTakenArguments } from './withdrawnHistory'

const TASK = 'task:00000000-0000-4000-8000-000000000001'
const row = (id: string, role: 'user' | 'assistant', content: string, n: number) => ({ id, role, content, open: true,
  at: new Date(n * 60_000), sender: role === 'user' ? 'owner' : null, digest: id, tookMs: null })
const step = (messageId: string, stepId: string, content: string, sourceRefs: string[]) => (['tool_call', 'tool_result'] as const).map((kind, i) => ({
  kind, runId: 'run-' + messageId, callId: stepId, tool: 'workspace_read', stepId, messageId, content: i ? content : 'Read', closed: false,
  sourceRefs, turn: 1, position: i + 1, at: new Date(0).toISOString() }))

function chat(rows: ReturnType<typeof row>[], originals: ReturnType<typeof step> = [], lost: string[] = []) {
  const parts = { rows, originals, lines: new Map<string, string>(), refused: [], sourceDeleted: new Set<string>() }
  const before = chatHistory(parts), after = chatHistory(parts, new Set(lost))
  return { loss: historyLoss(before, after)!, shown: after.turns.map(turn => turn.content) }
}
type Read = { id: string; tool: string; args: Record<string, unknown>; result: string; refs?: string[] }
function round(...calls: Read[]) {
  const outputs = calls.map(({ id, tool, args, result }) => ({ tool_use_id: id, tool, payload: args, result, status: 'success' as const }))
  const result = makeToolResultBatchMessage(outputs, 'chat')
  rememberRound(result, calls.flatMap(({ id, refs }) => refs ? [{ grant: 'workspace_read', input: { runtime: { toolCallId: id } },
    evidence: () => ({ sourceRefs: refs, wikiReads: [], noteBodies: [], dealReceipts: [] }) } as never] : []), outputs)
  return [makeToolCallBatchMessage(calls.map(({ id, tool, args }) => ({ id, name: tool, payload: args })), 'prose'), result]
}
const none = { cited: [], read: [], stillRead: [], texts: '' }

it('takes an argument that quotes only a part of the withdrawn message and what echoes it, and keeps the other rounds', () => {
  const { loss, shown } = chat([row('q', 'user', 'The code of the vault is 471199', 1), row('a', 'assistant', 'Noted', 2),
    row('q2', 'user', 'Look at the boat', 3), row('a2', 'assistant', 'Fine', 4)], [], ['q'])
  const messages = [...round({ id: 'one', tool: 'execute', args: { query: '471199' }, result: '{"status":"ok","found":"no hit for 471199"}' }),
    ...round({ id: 'two', tool: 'execute', args: { query: 'boat' }, result: '{"status":"ok","found":"BOATHOUSE"}' })]
  rebuildRounds(messages, 0, loss, shown)
  const text = JSON.stringify(messages)
  expect(text).not.toContain('471199')
  expect(text).not.toContain('prose')
  expect(text).toContain('BOATHOUSE')
  expect(text).toContain('Do not repeat completed operations')
  expect(messages.map(message => message.role)).toEqual(['assistant', 'user', 'assistant', 'user'])
  // Its stored step still has the words, so compaction must not open it again in this turn.
  expect([...liveBatches([{ role: 'user', content: 'q' }, ...messages]).keys()]).toEqual(['two'])
})

it('keeps the turn\'s own read of a record that also stood in the withdrawn exchange', () => {
  const content = '{\n  "title": "Ship the anchor"\n}'
  const { loss, shown } = chat([row('q', 'user', 'Private question', 1), row('a', 'assistant', 'Private answer', 2)],
    step('q', 'old', content, [TASK]), ['q', 'a'])
  const messages = round({ id: 'own', tool: 'workspace_read', args: { ref: TASK }, result: content, refs: [TASK] })
  const before = JSON.parse(messages[1]!.content)
  const draft = { cited: [TASK], read: [TASK], stillRead: [TASK], texts: ['Ship the anchor', {}] }
  expect(restsOnLoss(loss, draft, [...shown, TASK], messages, 0)).toBe(false)
  rebuildRounds(messages, 0, loss, [...shown, TASK])
  expect(JSON.parse(messages[1]!.content)).toEqual(before)
  // Cited from the withdrawn exchange alone, the same record is no source any more.
  expect(restsOnLoss(loss, { ...draft, read: [], stillRead: [] }, shown, [], 0)).toBe(true)
})

it('gives up a finished text for the withdrawn message and its lines only', () => {
  const { loss, shown } = chat([row('q', 'user', 'OK', 1), row('a', 'assistant', 'Meet at the pier\nBring the red rope', 2)], [], ['q', 'a'])
  const rests = (draft: object) => restsOnLoss(loss, { ...none, ...draft }, shown, [], 0)
  expect(rests({ texts: ['A BROKEN rope at a pier', { details: '{}' }] })).toBe(false)
  expect(rests({ texts: ['As said: Bring the red rope.', {}] })).toBe(true)
  expect(rests({ texts: ['Short', { details: 'Meet at the pier' }] })).toBe(true)
  expect(rests({ cited: ['chat_message:a'] })).toBe(true)
  expect(rests({ read: ['chat_message:a'] })).toBe(true)
  expect(restsOnLoss(loss, { ...none, texts: 'Bring the red rope' }, [...shown, 'Now: Bring the red rope'], [], 0)).toBe(false)
})

it('takes the arguments of an earlier call that quotes a withdrawn result, and touches nothing else', async () => {
  await readContractWords()
  const pair = (id: string, call: string, result: string, refs: string[]) => step('q', id, result, refs).map((row, i) => i ? row : { ...row, content: call })
  const rows = [...pair('gone', 'domain: task\nread_mode: detail', '', []).map(row => ({ ...row, closed: true })),
    ...pair('quote', 'domain: task\nread_mode: open_enumeration\nquery: Nachtrag HOLUNDER', 'No tasks.', []),
    ...pair('echo', 'domain: chat\nquestion: HOLUNDER', 'Nothing found for HOLUNDER', []),
    ...pair('free', 'domain: task\nread_mode: open_enumeration\nquery: Ernte Quitte', 'Quitte', [TASK]),
    ...pair('said', 'domain: task\nquery: Huber', 'No tasks.', [])]
  expect(withoutTakenArguments(rows, [], ['Huber'])).toBe(rows)
  const left = withoutTakenArguments(rows, ['title: Gehaltsliste\ndomain: task\ntext: Huber bekommt HOLUNDER, Quitte'], ['Was ist mit Huber?'])
  const of = (id: string) => left.filter(row => row.stepId === id)
  expect(of('quote').map(row => row.argumentsWithheld)).toEqual([true, true])
  expect(of('quote')[0]!.content).toBe('domain: task\nread_mode: open_enumeration\nquery: Nachtrag [withheld]')
  expect(of('quote')[1]!.content).toBe('No tasks.')
  expect(of('echo')[1]!.content).toBe('Nothing found for [withheld]')
  expect(JSON.stringify(left)).not.toContain('HOLUNDER')
  for (const id of ['gone', 'free', 'said']) expect(of(id)).toEqual(rows.filter(row => row.stepId === id))
})
