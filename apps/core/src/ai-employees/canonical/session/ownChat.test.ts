// The conversation a turn runs in is not a source.
import { describe, expect, it, vi } from 'vitest'
import { chatMarkdown } from '../runtime/chatEvidence'
import { messagePath, rememberChatPaths, resolveChatPath, threadPath } from '../tools/executor/chatPaths'
import type { CanonicalAgentToolReferenceStore } from '../tools/executor/references'
import { workspaceReadRecordSources } from '../tools/executor/workspaceReadSources'
import { numberPerAnswer } from './answerNumbers'
import { answerSources, createCitationChoices } from './knowledgeCitations'
import { ownChat, withoutRemovedRecords } from './removedRecords'

vi.mock('../../../toolbroker/CaseResearchBrokerService', () => ({}))
vi.mock('../tools', () => ({ parseCanonicalAgentToolError: () => null }))

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const [mine, theirs] = [id(1), id(2)]
const thread = (n: string, title: string, extra: object = {}) => ({ ref: 'chat_thread:' + n, title,
  created_at: `2026-03-01T11:00:0${n.at(-1)}.000Z`, message_count: 3, ...extra })
const own = thread(mine, 'Own planning'), other = thread(theirs, 'Other planning')
const said = { ref: 'chat_message:' + id(3), speaker: 'owner', content: 'Blue', content_chars: 4, created_at: '2026-03-01T11:01:00.000Z' }
const page = (shape: string, records: ({ ref: string } & Record<string, unknown>)[]) => ({ records, provenance: { source_refs: records.map(row => row.ref) },
  coverage: { returned_count: records.length, has_more: false }, read_adapter_meta: { query_shape: shape } })
const transcript = page('chat.transcript', [{ ...own, messages: [said], knowledge_disposition: [] }])
const search = page('chat.topic_search', [own, other].map((row, i) => ({ ...row, matched_message_at: said.created_at,
  matched_speaker: 'owner', matching_excerpt: 'Blue', relevance: { word_match: true }, matched_message_refs: ['chat_message:' + id(4 + i)],
  matched_message_ref: 'chat_message:' + id(4 + i) })))
const sourcesOf = (result: ReturnType<typeof page>) => workspaceReadRecordSources({ result }, 'Europe/Vienna')
const shown = (result: ReturnType<typeof page>, choices = createCitationChoices(null, [], mine)) =>
  chatMarkdown(result, false, choices.headings(sourcesOf(result)))!

describe('the chat of the turn', () => {
  it('prints no number for its own transcript and says to name it in words', () => {
    const choices = createCitationChoices(null, [], mine)
    const text = shown(transcript, choices)
    expect(text).toContain('### `Own planning')
    expect(text).toContain('this conversation')
    expect(text).toContain('say "earlier in this chat"')
    expect(text).not.toContain('"[1]"')
    expect(choices.selections).toHaveLength(0)
  })

  it('keeps the number of another conversation in the same page without a hole', () => {
    const choices = createCitationChoices(null, [], mine)
    const text = shown(search, choices)
    expect(text).toContain('### [1] `Other planning')
    expect(text).toContain('### `Own planning')
    expect(text).toContain('for example "[1]"')
    expect(text).toContain('say "earlier in this chat"')
    expect(choices.selections.map(source => source?.entity_id)).toEqual(['chat_thread:' + theirs])
  })

  it('gives a measured run of its own no number', () => {
    const answer = 'chat_message:' + id(6), question = 'chat_message:' + id(7)
    const row = { ref: answer, answer_ref: answer, question_ref: question, thread_ref: own.ref, title: 'Run', pages: [],
      created_at: own.created_at, question_at: said.created_at, answer_at: said.created_at, started_at: said.created_at, completed_at: said.created_at }
    const result = { ...page('chat.run_summary', [row]), provenance: { source_refs: [own.ref, question, answer] } }
    const choices = createCitationChoices(null, [], mine)
    const sources = sourcesOf(result).map(source => ({ ...source, read_receipt: id(8) }))
    expect(sources[0]!.url).toContain('conversation=' + mine)
    expect(chatMarkdown(result, false, choices.headings(sources))).toContain('## Completed chat run')
    expect(choices.selections).toHaveLength(0)
  })

  it('opens with "this chat", and only the chat of this turn', () => {
    const read = { domain: 'chat', read_mode: 'transcript', record_ref: 'this chat' }
    expect(createCitationChoices(null, [], mine).resolve(read)).toEqual({ ...read, record_ref: own.ref })
    expect(createCitationChoices(null, [], theirs).resolve(read)).toEqual({ ...read, record_ref: other.ref })
    expect(createCitationChoices().resolve(read)).toEqual(read)
  })

  it('leaves every way of citing it out of the stored answer, quietly, and keeps the rest', () => {
    const store = { currentTurnWorkspaceSources: [] } as unknown as CanonicalAgentToolReferenceStore, principal = { tenantId: 't', userId: 'u', runtime: { runId: 'r' } }
    store.currentTurnWorkspaceSources.push(...sourcesOf(search))
    rememberChatPaths(store, principal, search)
    const listed = ['this chat', own.ref, sourcesOf(search)[0]!.title, threadPath(own)!, messagePath(own, said.created_at)!,
      { ref: own.ref }, { title: 'x', url: '/chat?conversation=' + mine }, 1, '[1]', other.ref, 2]
    const content = 'Blue, as said earlier in this chat [1]. Green in the other one [2]. Both [1, 2] [this chat].\n`a[1]`'
    const answer = withoutRemovedRecords({ content, details: 'Again [1].', sources: listed }, undefined, [],
      ownChat(store, principal, mine, [1]))
    expect(answer).toEqual({ content: 'Blue, as said earlier in this chat. Green in the other one [2]. Both [2].\n`a[1]`',
      details: 'Again.', sources: [other.ref, 2] })
    // The number stays reserved: nothing else is ever shown under it.
    expect(answerSources(content, undefined, createCitationChoices({ sources: [], items: [], numberCeiling: 2 }, [], mine).selections)).toEqual([1, 2])
  })
})

describe('the numbers of a stored answer', () => {
  const card = (entity_id: string, citation_number?: number) => ({ entity_id, ...(citation_number ? { citation_number } : {}) })
  const issued = Array.from({ length: 190 }, (_, i) => ({ entity_id: 'note:' + (i + 1) })) as never

  it('keep the chat numbers in content and details, with ranges, stray numbers, code and years', () => {
    const answer = numberPerAnswer({ content: 'B [186], A [185]. All [185]-[187]. Lost [12]. In [2026] `[185]`.', details: 'C [187] [188].',
      sources: [card('note:185'), card('note:186'), card('asset:x'), card('note:187'), card('note:190')] }, issued)
    expect(answer.content).toBe('B [186], A [185]. All [185]-[187]. Lost [12]. In [2026] `[185]`.')
    expect(answer.details).toBe('C [187] [188].')
    expect(answer.sources).toEqual([card('note:185', 185), card('note:186', 186), card('note:187', 187), card('note:190', 190), card('asset:x')])
  })

  it('leave an answer without numbered sources as it is', () => {
    const answer = { content: 'See [3].', sources: [card('asset:x')] }
    expect(numberPerAnswer(answer, issued)).toBe(answer)
  })
})

it('keeps twelve distinct conversation numbers through separate transcripts, checkpoints and a withdrawal', () => {
  const reads = Array.from({ length: 12 }, (_, i) => page('chat.transcript', [
    { ...thread(id(i + 10), 'Transcript ' + i), created_at: '2026-03-01T10:' + (10 + i) + ':00.000Z', messages: [{ ...said, ref: 'chat_message:' + id(i + 30) }], knowledge_disposition: [] },
  ]))
  const first = createCitationChoices(null, [], mine)
  const sources = reads.flatMap(sourcesOf)
  const store = { currentTurnWorkspaceSources: sources } as CanonicalAgentToolReferenceStore
  const principal = { tenantId: 't', userId: 'u', runtime: { runId: 'before' } }
  first.restore(store, { tenantId: 't', actorId: 'u', runId: 'before' })
  for (const [i, read] of reads.entries()) {
    rememberChatPaths(store, principal, read)
    const view = chatMarkdown(read, false, first.headings(sources))
    expect(view).toContain('### [' + (i + 1) + '] ')
    expect(view).toContain('for example "[' + (i + 1) + ']"')
  }
  expect(first.headings(sources).handle?.('note:first')).toBe('Note 1')
  const signs = JSON.parse(JSON.stringify(first.checkpoint('before', store)))
  const open = ['chat_message:' + id(41), ...sources.slice(1).map(s => s.entity_id!)]
  const second = createCitationChoices(null, [], mine, { signs: [signs],
    originals: [{ kind: 'tool_result', runId: 'before', sourceRefs: open }] })
  const current = { currentTurnWorkspaceSources: [] } as unknown as CanonicalAgentToolReferenceStore
  second.restore(current, { tenantId: 't', actorId: 'u', runId: 'after' })
  const last = messagePath(reads[11]!.records[0]!, said.created_at)!
  const after = { ...principal, runtime: { runId: 'after' } }
  expect(resolveChatPath(current, after, last)).toBe(sources[11]!.entity_id + '/chat_message:' + id(41))
  expect(resolveChatPath(current, principal, last)).toBeUndefined()
  expect(second.resolve({ record_ref: 'Note 1' })).toEqual({ record_ref: 'Note 1' })
  expect(second.resolve({ record_ref: '[1]' })).toEqual({ record_ref: '[1]' })
  expect(second.resolve({ record_ref: '[12]' })).toEqual({ record_ref: sources[11]!.entity_id })
  expect(shown(reads[8]!, second)).toContain('### [9] ')
  const next = page('chat.transcript', [{ ...thread(id(52), 'New'), messages: [said], knowledge_disposition: [] }])
  expect(shown(next, second)).toContain('### [13] ')
  expect(second.headings(current.currentTurnWorkspaceSources).handle?.('note:second')).toBe('Note 2')
  second.recheck(current, [{ kind: 'tool_result', runId: 'before', sourceRefs: open.slice(0, -1) }])
  expect(resolveChatPath(current, after, last)).toBeUndefined()
  expect(second.resolve({ record_ref: '[12]' })).toEqual({ record_ref: '[12]' })
  expect(second.resolve({ record_ref: '[3]' })).toEqual({ record_ref: sources[2]!.entity_id })
  expect(current.currentTurnWorkspaceSources.some(source => source.entity_id === sources[11]!.entity_id)).toBe(false)
})
