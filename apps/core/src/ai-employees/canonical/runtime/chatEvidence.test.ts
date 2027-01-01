import { markedAnswer, renderToolAnswers } from '../start/previousMarks'
import { finalizeServerEnvelopeProjection } from './serverEnvelopeNeutralization'
import { chatToolModelView } from './chatToolModelView'
import { describe, expect, it } from 'vitest'
import { projectThreadRefs, rememberChatPaths, resolveChatPath, threadPath, messagePath } from '../tools/executor/chatPaths'
import type { CanonicalAgentToolReferenceStore } from '../tools/executor/references'
import { refreshTranscriptStart, transcriptPosition } from '../sdk/transcriptCursor'
import { matchReturnedPages } from '../sdk/returnedPages'
import { chatMarkdown } from './chatEvidence'
import { returnedEvidence } from './returnedEvidence'

const input = { tenantId: 't', userId: 'u', runtime: { runId: 'r' } }
const ref = 'chat_thread:00000000-0000-4000-8000-000000000001'
const message = { ref: 'chat_message:00000000-0000-4000-8000-000000000002', speaker: 'owner_delegate',
  test_material: true, content: 'Keep this example', created_at: '2026-03-01T11:01:00.001Z',
  content_chars: 902, truncated: true, content_token: 'secret' }
const record = { ref, title: 'Changes', created_at: '2026-03-01T11:00:00.001Z', message_count: 5,
  messages: [message], knowledge_disposition: [{ source_message_ref: message.ref, state: 'retracted' }],
  source_page: { ref: 'chat_transcript_page:' + 'b'.repeat(64), schema: 'sara.chat.transcript-page.v1' } }
const page = { records: [record], provenance: { source_refs: [ref] }, read_adapter_meta: { query_shape: 'chat.transcript' },
  coverage: { returned_count: 1, omitted_count: 4, has_more: true }, limitations: ['word search only'] }
const messageLabel = messagePath(record, message.created_at)!

describe('chat originals in one authenticated turn', () => {
  it('keeps projected recency paths usable without treating guest text as a selector', () => {
    const store = {} as CanonicalAgentToolReferenceStore
    const list = { ...page, read_adapter_meta: { query_shape: 'chat.thread_recency' } }
    const label = threadPath(record)!
    const receipt = { reads: [{ record_ref: ref }], result: [{ ref, content: ref }] }
    const raw = JSON.stringify(receipt)
    const display = (actor = input) => projectThreadRefs(store, actor, receipt, raw)
    expect(display()).toBe(raw)
    rememberChatPaths(store, input, { ...list, provenance: { source_refs: [] } })
    expect(display()).toBe(raw)
    rememberChatPaths(store, input, list)
    expect(JSON.parse(display())).toEqual({ reads: [{ readPath: label }], result: [{ readPath: label, content: ref }] })
    for (const ambiguous of [{ ref, readPath: 'guest' }, { ref, record_ref: ref }]) {
      const serialized = JSON.stringify(ambiguous)
      expect(projectThreadRefs(store, input, ambiguous, serialized)).toBe(serialized)
    }
    expect(JSON.stringify(receipt)).toBe(raw)
    expect(resolveChatPath(store, input, label)).toBe(ref)
    const prefixed = 'chat:' + record.created_at
    expect(resolveChatPath(store, input, prefixed)).toBe(ref)
    expect(resolveChatPath(store, input, prefixed.replace('001Z', '002Z'))).toBeUndefined()
    for (const patch of [{ tenantId: 'other' }, { userId: 'other' }, { runtime: { runId: 'other' } }])
      expect(resolveChatPath(store, { ...input, ...patch }, prefixed)).toBeUndefined()
    expect(resolveChatPath(store, input, messageLabel)).toBeUndefined()
    expect(display({ ...input, userId: 'other' })).toBe(raw)
    const other = ref.slice(0, -1) + '4'
    rememberChatPaths(store, input, { ...list, records: [{ ...record, ref: other }], provenance: { source_refs: [other] } })
    expect(display()).toBe(raw)
    expect(resolveChatPath(store, input, label)).toBeNull()
    expect(resolveChatPath(store, input, prefixed)).toBeNull()
  })

  it('calls a conversation that was read to its end complete, and nothing less', () => {
    const whole = { returned_count: 1, examined_count: 1, omitted_count: 0, has_more: false, status: 'complete_for_request', negative_claims_allowed: true }
    expect(chatMarkdown({ ...page, coverage: whole }, false)).toMatch(/^## Conversation\n1 of 5 messages shown.* · the requested scope was read completely\n/)
    for (const gap of [{ has_more: true }, { negative_claims_allowed: false }, { status: 'partial' }]) {
      const text = chatMarkdown({ ...page, coverage: { ...whole, ...gap } }, false)
      expect(text).toContain(' · absence unverified\n')
      expect(text).not.toContain('read completely')
    }
  })

  it('keeps absence unverified on a complete page the reader does not vouch for', () => {
    const coverage = { returned_count: 1, examined_count: 4, omitted_count: 3, has_more: false, status: 'complete_for_request', negative_claims_allowed: false }
    expect(chatMarkdown({ ...page, complete: true, coverage }, false))
      .toContain(' · the requested scope was read completely · absence unverified\n')
  })

  it('shows one clock and still opens the paths of earlier answers', () => {
    const store = {} as CanonicalAgentToolReferenceStore
    const text = chatMarkdown({ ...page, limitations: ['Read back to 2026-03-01T11:01:00Z.'],
      records: [{ ...record, updated_at: '2026-03-01T23:30:00.500Z' }] }, false)!
    expect(text).toContain('Chat 2026-03-01 12:00:00.001 Vienna')
    expect(text).toContain('Chat 2026-03-01 12:00:00.001 / 2026-03-01 12:01:00.001 Vienna')
    expect(text).toContain('last changed 2026-03-02 00:30')
    expect(text).toContain('Read back to 2026-03-01 12:01:00 Vienna.')
    expect(text).not.toMatch(/T\d\d:\d\d/)
    rememberChatPaths(store, input, page)
    for (const path of ['Chat 2026-03-01T11:00:00.001Z', 'chat:2026-03-01T11:00:00.001Z', 'Chat 2026-03-01 12:00:00.001'])
      expect(resolveChatPath(store, input, path)).toBe(ref)
    expect(resolveChatPath(store, input, 'Chat 2026-03-01T11:00:00.001Z / 2026-03-01T11:01:00.001Z')).toBe(ref + '/' + message.ref)
    // The UTC digits read as a local time name another moment.
    expect(resolveChatPath(store, input, 'Chat 2026-03-01 11:00:00.001 Vienna')).toBeUndefined()
  })

  it('uses the precise server path and retains authority, gaps and withdrawn evidence', () => {
    const store = {} as CanonicalAgentToolReferenceStore
    const text = chatMarkdown(page, false)
    expect(text).toContain(messageLabel)
    for (const word of ['since changed: 1 withdrawn', 'Agent testing under the login of the user', 'Beginning of 902 characters', '1 of 5 messages shown', 'page next', 'word search only'])
      expect(text).toContain(word)
    expect(text).not.toMatch(/secret|chat_message:|chat_thread:|content_token|transcript_page/)
    rememberChatPaths(store, input, page)
    expect(resolveChatPath(store, input, messageLabel)).toBe(ref + '/' + message.ref)
    expect(resolveChatPath(store, input, messageLabel.replace('Chat ', 'chat:'))).toBe(ref + '/' + message.ref)
    for (const patch of [{ tenantId: 'q' }, { userId: 'q' }, { runtime: { runId: 'q' } }])
      expect(resolveChatPath(store, { ...input, ...patch }, messageLabel)).toBeUndefined()
    expect(resolveChatPath({} as CanonicalAgentToolReferenceStore, input, messageLabel)).toBeUndefined()
    const conflict = { ...record, messages: [{ ...message, ref: message.ref.replace(/2$/, '3') }] }
    rememberChatPaths(store, input, { ...page, records: [conflict] })
    expect(resolveChatPath(store, input, messageLabel)).toBeNull()
    expect(resolveChatPath(store, input, threadPath(record)!)).toBe(ref)
    expect(chatMarkdown({ ...page, provenance: { source_refs: [] } }, false)).toBeUndefined()
  })

  it('projects both bound pages when only the lookahead message has later memory states', () => {
    const offPage = 'chat_message:00000000-0000-4000-8000-000000000003'
    const extra = ['retracted', 'inactive', 'retracted'].map(state =>
      ({ source_message_ref: offPage, state, subject_ref: 'broker_reference_228' }))
    const first = { ...record, messages: [{ ...message, content: 'First body' }], knowledge_disposition: [] }
    const second = { ...record, ref: ref.replace(/1$/, '4'), created_at: '2026-03-02T11:00:00.001Z',
      messages: [{ ...message, ref: message.ref.replace(/2$/, '5'), created_at: '2026-03-02T11:01:00.001Z' }],
      knowledge_disposition: extra }
    const values = [first, second].map((item, index) => ({ ...page, items: [item],
      provenance: { source_refs: [item.ref] }, nextCursor: 'private-' + index, complete: false }))
    const reads = values.map((p, index) => ({ call: index + 1, rows: 1, operation: 'workspace_read',
      nextCursor: p.nextCursor, reason: 'source_incomplete', complete: false }))
    const result = { first: values[0], second: values[1] }
    const pageCalls = matchReturnedPages(result, reads, new WeakMap(reads.map((r, i) => [r, values[i]])))
    const receipt = { operation: 'code.run', reads, pageCalls, delivery_coverage: { complete_for_request: false }, result: { result } }
    const source = JSON.stringify(receipt)
    const shown = chatToolModelView('sara_code_mode', {}, source)
    for (const word of ['First body', 'Keep this example', '1 of 5 messages shown', 'nextCursor="previous"', messageLabel,
      messagePath(second, second.messages[0]!.created_at)!]) expect(shown).toContain(word)
    expect(shown).not.toMatch(/broker_|chat_message:|chat_thread:|private-|since changed|secret|source_message_ref|read_adapter_meta/)
    expect(JSON.stringify(receipt)).toBe(source)
    const direct = chatToolModelView('workspace_read', {}, JSON.stringify({ ...values[1], records: [second] }))
    expect(direct).toContain('1 of 5 messages shown')
    expect(direct).toContain('page next')
    expect(direct).not.toMatch(/since changed|secret|chat_message:|broker_|nextCursor/)
    const noMore = chatMarkdown({ ...values[1], nextCursor: null }, true)
    expect(noMore).toContain('1 of 5 messages shown, oldest first · 1 of them only in part · the others came before these')
    expect(noMore).not.toContain('nextCursor="previous"')
  })

  it('never sends raw transcript data or invents a path when binding or message proof is absent', () => {
    const value = { ...page, items: [record], complete: false, nextCursor: 'private' }
    const reads = [{ call: 1, rows: 1, operation: 'workspace_read', nextCursor: 'private', complete: false }]
    const receipt = { operation: 'code.run', reads, pageCalls: [{ label: null, call: 1 }],
      delivery_coverage: { complete_for_request: false }, result: { result: value } }
    const noProof = { ...value, provenance: { source_refs: [] } }
    const noMessage = { ...record, messages: [{ ...message, ref: 'broker_reference_999', content: 'secret' }] }
    const invalid = [
      chatToolModelView('workspace_read', {}, JSON.stringify(noProof)),
      chatToolModelView('workspace_read', {}, JSON.stringify({ ...page, records: [noMessage] })),
      chatToolModelView('code.run', {}, JSON.stringify({ ...receipt, pageCalls: null })),
      chatToolModelView('code.run', {}, JSON.stringify({ ...receipt, result: { result: noProof } })),
    ]
    for (const shown of invalid) {
      expect(shown).toContain('Transcript unavailable')
      expect(shown).toContain('Coverage unknown')
      expect(shown).not.toMatch(/Keep this example|secret|private|chat_message:|chat_thread:|broker_|Chat 2026|knowledge_disposition|read_adapter_meta/)
    }
  })

  it('preserves a readable neighbour when a host page has no transcript provenance', () => {
    const good = { ...page, items: [record], complete: false, nextCursor: 'private' }
    const bad = { ...good, provenance: { source_refs: [] }, nextCursor: 'private-bad',
      items: [{ ...record, messages: [{ ...message, content: 'hidden transcript' }] }] }
    const reads = [good, bad].map((p, index) => ({ call: index + 1, rows: 1, operation: 'workspace_read',
      nextCursor: p.nextCursor, reason: 'source_incomplete', complete: false }))
    const result = { good, bad }
    const pageCalls = matchReturnedPages(result, reads, new WeakMap([[reads[0]!, good], [reads[1]!, bad]]))
    const shown = chatToolModelView('code.run', {}, JSON.stringify({ operation: 'code.run',
      result: { result }, reads, pageCalls, delivery_coverage: { complete_for_request: false } }))
    expect(shown).toContain('Keep this example')
    expect(shown).toContain('Transcript unavailable')
    expect(shown).toContain('1 returned data')
    expect(shown).toContain('1 failed')
    expect(shown).not.toMatch(/hidden transcript|private|secret|chat_message:|broker_|knowledge_disposition|read_adapter_meta/)
  })

  it('retains the available data beside a failed read without promoting modified program results', () => {
    const value = { ...page, items: page.records, complete: false, nextCursor: 'private',
      limitations: ['Repeat the same read with page next for more content.', 'Continue with continuation_token for the rest.'] }
    const error = { error_code: 'UPSTREAM_ERROR', message: 'Search unavailable', corrective_action: 'Name this gap' }
    const reads = [{ call: 1, operation: 'workspace_read', rows: 1, complete: false, nextCursor: 'private', resumeCursor: 'previous' },
      { call: 2, operation: 'workspace_read', rows: null, complete: false, reason: error.message }]
    const issued = new WeakMap<object, unknown>([[reads[0]!, value], [reads[1]!, error]])
    const result = [value, error].map(value => ({ status: 'fulfilled', value }))
    const matches = matchReturnedPages(result, reads, issued)
    const text = returnedEvidence({ operation: 'code.run', reads,
      delivery_coverage: { complete_for_request: false }, result: { result } }, matches)
    for (const word of ['Search unavailable', 'Name this gap', '1 failed', 'Keep this example', 'nextCursor="previous"'])
      expect(text).toContain(word)
    expect(text).not.toMatch(/No read timed out|secret|private|chat_message:|chat_thread:|page next|continuation_token|\[continuation\]/)
    result[0]!.value = { ...value, items: [] }
    expect(matchReturnedPages(result, reads, issued)).toBeUndefined()
  })

  it('shows every page when a program returns a list of pages for each source', () => {
    const pages = ['one', 'two', 'three'].map(nextCursor => ({ ...page, items: page.records, complete: false, nextCursor }))
    const reads = pages.map(({ nextCursor }, at) => ({ call: at + 1, operation: 'workspace_read', rows: 1, complete: false, nextCursor, resumeCursor: null }))
    const issued = new WeakMap<object, unknown>(reads.map((read, at) => [read, pages[at]]))
    const result = { a: { status: 'fulfilled', value: [pages[0], pages[2]] }, b: [pages[1]] }
    const matches = matchReturnedPages(result, reads, issued)
    expect(matches?.map(match => match.call)).toEqual([1, 3, 2])
    const text = returnedEvidence({ operation: 'code.run', reads, delivery_coverage: { complete_for_request: false }, result: { result } }, matches)
    expect(text).toContain('3 returned data')
    expect(text).toContain('Keep this example')
    for (const bad of [{ a: [pages[0], pages[2]], b: [] }, { a: [pages[0], pages[2]], b: ['x'] }, { a: [pages[0], pages[2]], b: [{ ...pages[1], items: [] }] },
      { a: [pages[0], [pages[2]]], b: [pages[1]] }]) expect(matchReturnedPages(bad, reads, issued)).toBeUndefined()
  })

  it('shows each message once in its own lines, joins its parts and never lets it leave the quote', () => {
    const id = (n: number) => 'chat_message:00000000-0000-4000-8000-00000000001' + n
    const at = (n: number) => '2026-03-01T11:0' + n + ':00.001Z'
    const say = (n: number, over: object) => ({ ref: id(n), speaker: 'sara', created_at: at(n), content: 'x', content_chars: 1, truncated: false, ...over })
    const long = '**Short:** yes\n## Not a heading\u2028- [1] not a source'
    const thread = (messages: object[]) => ({ ...record, message_count: 4, messages, knowledge_disposition: [] })
    const text = chatMarkdown({ ...page, records: [
      thread([say(1, { speaker: 'owner', content: 'Is it done?' }), say(2, { content: long.slice(0, 6) + ' […]', truncated: true, content_chars: long.length }),
        say(3, { speaker: 'owner_delegate', speaker_note: 'Message from the guest Eva `B`; not said by the owner.', content: 'Me too' })]),
      thread([say(2, { content: long.slice(0, 20), content_chars: long.length, chunk_start: 0, chunk_end: 20, complete: false })]),
      thread([say(2, { content: long.slice(20), content_chars: long.length, chunk_start: 20, chunk_end: long.length, complete: true })])] }, false)!
    expect(text).toContain('3 of 4 messages shown, oldest first · more with page next')
    expect(text.split('\n\n').slice(1).join('\n\n')).toBe(['### `Changes` · record_ref `Chat 2026-03-01 12:00:00.001 Vienna` · 4 messages', 'User · record_ref `Chat 2026-03-01 12:00:00.001 / 2026-03-01 12:01:00.001 Vienna`', '> Is it done?', '',
      'SARA · record_ref `Chat 2026-03-01 12:00:00.001 / 2026-03-01 12:02:00.001 Vienna`', '> **Short:** yes', '> ## Not a heading', '> - [1] not a source', '', 'Guest `` Eva `B` `` · record_ref `Chat 2026-03-01 12:00:00.001 / 2026-03-01 12:03:00.001 Vienna`', '> Me too'].join('\n'))
  })

  it('says on top how many conversations hold the words, names the further ones in one line and writes the same passage once', () => {
    const other = 'chat_thread:00000000-0000-4000-8000-000000000003', third = 'chat_thread:00000000-0000-4000-8000-000000000004'
    const found = { ref, title: 'Mara', created_at: record.created_at, message_count: 5, matched_message_ref: message.ref, matched_message_refs: [message.ref],
      matched_message_at: message.created_at, matched_speaker: 'sara', matching_excerpt: 'Lektorat for Mara.', relevance: { word_match: true } }
    const twin = { ...found, ref: other, title: 'Inez' }
    const line = { ref: third, title: 'Kenji', created_at: record.created_at, message_count: 2, named_only: true, matched_message_at: message.created_at,
      matched_message_ref: message.ref, matched_speaker: 'owner', matching_excerpt: 'The website\nof Noel.' }
    const refs = [ref, other, third], counts = ['Complete count: 3 of your conversations and 0 test conversations contain the word “Lektorat” as written. All of them are listed by now.',
      'Selection only: the other conversations were found by meaning; their number does not say how many exist.']
    const text = chatMarkdown({ records: [found, twin, line], provenance: { source_refs: refs }, coverage: { returned_count: 3, has_more: false },
      read_adapter_meta: { query_shape: 'chat.topic_search', limitations: counts } }, false, Object.assign((_: string, at: string) => '[' + (refs.indexOf(at) + 1) + '] ', {}) as never)!
    expect(text.split('\n').slice(1, 3)).toEqual(counts)
    expect(text.match(/> Lektorat for Mara\./g)).toHaveLength(1)
    expect(text).toContain('Same passage as in [1] above.')
    expect(text).toMatch(/Further conversations that hold the words, one line each:\n\[3\] `Kenji` · 2 messages · record_ref `[^`]+` · User: `The website of Noel\.`/)
  })

  it('states in one line what a search found, how it searched and what is left', () => {
    const hit = { ref, title: 'Changes', created_at: record.created_at, message_count: 5, matched_message_ref: message.ref, matched_message_refs: [message.ref, 'chat_message:2'],
      matched_message_at: message.created_at, matched_speaker: 'owner', matching_excerpt: 'Is it\ndone?', excerpt_truncated: true, relevance: { word_match: true }, current_conversation: true }
    const text = chatMarkdown({ records: [hit], provenance: { source_refs: [ref] }, coverage: { returned_count: 1, has_more: true }, read_adapter_meta: { query_shape: 'chat.topic_search', limitations: [
      '435 matching conversations; 425 further conversations remain. Continue.', '435 matching conversations; 415 further conversations remain. Continue.', 'Returned 10 workspace records; additional matching records exist.',
      'Semantic ranking of past chats did not finish inside its time budget; these matches come from words.', 'Word search examined the current authorized user and assistant message index; PostgreSQL’s tsvector.',
      'Common function words of the question were not used as search words: mit, ki. Use topic_terms to require an exact word.'] } }, false)!
    expect(text.split('\n')[1]).toBe('1 of 435 conversations shown, 415 left · more with page next · searched by words only, the search by meaning did not finish · best match first · absence unverified')
    expect(text).toContain('filler or very short: mit, ki. topic_terms asks for exact words.')
    // What is left is not all checked, and the view says so once.
    expect(text.match(/Not all conversations left are checked yet\. Some of them may turn out to be closed\./g)).toHaveLength(1)
    expect(text).toContain('· this conversation, an earlier message\nUser · record_ref `' + messageLabel + '` · passage around the match\n> Is it\n> done?\n1 more matching message in this conversation.')
    expect(text).not.toMatch(/tsvector|425|Returned|workspace/)
    // Without the sentence of the reader there is no number: a search counts other things in its coverage.
    expect(chatMarkdown({ records: [hit], provenance: { source_refs: [ref] }, coverage: { returned_count: 1, has_more: true, omitted_count: 4 }, read_adapter_meta: { query_shape: 'chat.topic_search' } }, false)).toContain('\n1 conversations shown · more with page next')
  })

  it('uses the last joined page even when the remaining test count stays equal or falls to zero', () => {
    const hit = { ref, title: 'Changes', created_at: record.created_at, message_count: 5, matched_message_ref: message.ref,
      matched_message_at: message.created_at, matched_speaker: 'owner', matching_excerpt: 'Question', relevance: { word_match: true } }
    const old = '1 of the 4 remaining conversations are test material.'
    const latest = '1 of the 2 remaining conversations are test material.'
    for (const limitations of [[latest], []]) {
      const meta = { query_shape: 'chat.topic_search', limitations }
      const text = chatMarkdown({ records: [hit], provenance: { source_refs: [ref] }, coverage: { returned_count: 1, has_more: true },
        read_adapter_meta: meta, page_metadata: [{ read_adapter_meta: { limitations: [old] } }, { read_adapter_meta: meta }] }, false)!
      expect(text).not.toContain(old)
      expect(text.includes(latest)).toBe(Boolean(limitations.length))
    }
  })

  it('refreshes only an identical first-page position, never another scope, revision or busy continuation', () => {
    const position = transcriptPosition(page)!
    expect(position).toBe(record.source_page.ref)
    const scope = { entity: 'chat', selectors: { read_mode: 'transcript', record_ref: ref } }
    const saved = { position, inFlight: false, scope, brokerCursor: 'old', operation: 'workspace_read' }
    const cursors = new Map([['first', saved]])
    const replace = (s: unknown, p: string) => refreshTranscriptStart(cursors, saved.operation, s, p, 'new')
    expect(replace({}, position)).toBeUndefined()
    expect(replace(scope, position + 'different')).toBeUndefined()
    saved.inFlight = true
    expect(replace(scope, position)).toBeUndefined()
    saved.inFlight = false
    expect(replace(structuredClone(scope), position)).toBe('first')
    expect(saved.brokerCursor).toBe('new')
    expect(cursors.size).toBe(1)
  })
})

const noteRef = 'chat_thread:00000000-0000-4000-8000-000000000001'
const notePage = (limitations: string[], over = {}) => ({ items: [{ ref: noteRef, title: 'T', created_at: '2026-03-02T10:00:00.001Z', updated_at: '2026-03-02T10:00:00.001Z', message_count: 1 }],
  read_adapter_meta: { query_shape: 'chat.thread_recency', limitations: [] }, provenance: { source_refs: [noteRef] }, coverage: { returned_count: 1 }, complete: true, nextCursor: null, limitations, ...over })
describe('notes shared by the reads of one program', () => {
  it('claims shared notes only for a page that has one of them', () => {
    const text = chatMarkdown(notePage(['Archived chats are included.']), true, undefined, new Set(['A note about development knowledge only.']))!
    expect(text).toContain('Archived chats are included.')
    expect(text).not.toContain('stated once above')
  })
  it('keeps a note for the next page when its own page was withheld', () => {
    const stated = new Set<string>()
    expect(chatMarkdown(notePage(['Only the latest openings.'], { provenance: { source_refs: [] } }), true, undefined, stated)).toBeUndefined()
    expect(chatMarkdown(notePage(['Only the latest openings.']), true, undefined, stated)).toContain('Only the latest openings.')
  })
  it('counts joined pages of recent conversations together and says how many are left', () => {
    const items = [1, 2].map(n => ({ ...notePage([]).items[0]!, ref: noteRef.slice(0, -1) + n, created_at: '2026-03-02T10:00:0' + n + '.001Z' }))
    const text = chatMarkdown({ ...notePage(['7 conversations remain in this read; 1 are returned. Continue.', '6 conversations remain in this read; 1 are returned. Continue.']), records: items,
      provenance: { source_refs: items.map(item => item.ref) }, coverage: { returned_count: 1, has_more: true }, complete: false, page_metadata: [{ record_count: 1 }, { record_count: 1 }] }, false)
    expect(text).toContain('\n2 conversations shown, 5 left · more with page next · newest first · absence unverified\n')
  })
  it('takes the number of the page itself for a single page of recent conversations', () => {
    expect(chatMarkdown(notePage([], { records: notePage([]).items, coverage: { returned_count: 1, has_more: true, omitted_count: 4 }, complete: false }), false)).toContain('1 conversations shown, 4 left')
  })
  it('states a repeated note once', () => {
    const stated = new Set<string>()
    expect(chatMarkdown(notePage(['Only the latest openings.']), true, undefined, stated)).toContain('Only the latest openings.')
    const second = chatMarkdown(notePage(['Only the latest openings.']), true, undefined, stated)!
    expect(second).not.toContain('Only the latest openings.'); expect(second).toContain('stated once above')
  })
})

it('binds a measured citation to the exact answer, keeps both message paths and omits internals', async () => {
  const { workspaceReadRecordSources } = await import('../tools/executor/workspaceReadSources')
  const { createCitationChoices } = await import('../session/knowledgeCitations')
  const { directReadEvidence } = await import('../sdk/readEvidence')
  const { bindAnswerPaths } = await import('../tools/executor/chatPaths')
  const store = {} as CanonicalAgentToolReferenceStore
  const receipt = '00000000-0000-4000-8000-000000000005'
  const question = 'chat_message:00000000-0000-4000-8000-000000000003'
  const row = { ref: message.ref, thread_ref: ref, title: 'Completed chat run', created_at: record.created_at,
    question_ref: question, question_at: record.created_at, answer_ref: message.ref, answer_at: message.created_at,
    started_at: record.created_at, completed_at: message.created_at, test_material: true,
    build: '987abcdef0', server_ms: 60000, browser_first_text_ms: null,
    pages: [{ count: 1, mode: 'chat.thread_recency', status: 'partial', more: true, complete: false }] }
  const result = { records: [row], coverage: { returned_count: 1 }, provenance: { source_refs: [ref, question, message.ref] },
    read_adapter_meta: { query_shape: 'chat.run_summary' } }
  const envelope = { broker_run_id: receipt, result }
  const sources = workspaceReadRecordSources(envelope, 'Europe/Vienna')
  expect(sources).toMatchObject([{ entity_id: message.ref, read_receipt: receipt,
    url: '/chat?conversation=' + ref.slice(12) + '&message=' + message.ref.slice(13) }])
  const text = chatMarkdown(result, false, createCitationChoices().headings(sources))!
  expect(text).toContain('[1] Completed chat run · test material')
  expect(text).toContain('60000 ms')
  expect(text).toContain('first rendered text: unknown')
  expect(text).toContain('conversation creation / stored message time')
  expect(text).toContain('Browser send time is not measured by this record')
  expect(text).toContain('Build time unknown')
  expect(text).not.toContain(row.build)
  const timed = chatMarkdown({ ...result, records: [{ ...row, build_time: '2026-03-01T10:00:00Z', build_group: 2,
    browser_first_text_ms: 63772.40000009537 }] }, false)!
  expect(timed).toContain('2026-03-01 11:00:00 Vienna (UTC+01:00) · build group 2 within this comparison only')
  expect(timed).toContain('first rendered text: 63772.4 ms')
  expect(timed).not.toContain(row.build)
  expect(text).toContain('partial coverage')
  expect(text).not.toMatch(/chat_thread:|chat_message:|00000000-|broker_run_id/)
  expect(directReadEvidence(JSON.stringify(envelope))?.sourceRefs)
    .toContain('chat_run_answer:' + ref.slice(12) + ':' + message.ref.slice(13))
  bindAnswerPaths(store, input, ref.slice(12), question.slice(13), message.ref.slice(13))
  rememberChatPaths(store, input, result)
  expect(resolveChatPath(store, input, messageLabel)).toBe(ref + '/' + message.ref)
  expect(resolveChatPath(store, input, 'selected answer')).toBe(ref + '/' + message.ref)
  expect(resolveChatPath(store, input, 'previous answer')).toBe(ref + '/' + question)
  expect(resolveChatPath(store, { ...input, userId: 'other' }, 'selected answer')).toBeUndefined()
})

it('compares full build identities within one turn even when prefixes or recorded build times collide', async () => {
  const { measuredBuild } = await import('../../../services/read-adapters/chatRunSummary')
  const { runWithChatTurnSnapshot } = await import('../../../services/chat/ChatTurnSnapshot')
  const scope = { tenantId: input.tenantId, turnId: 'turn', sessionId: 'session', threadId: 'thread' }
  const first = 'a'.repeat(40), second = 'a'.repeat(39) + 'b'
  const stamp = '2026-03-01T10:00:00Z'
  const measure = (build: string | null, times: string[]) => measuredBuild(input, { build, started: new Date(record.created_at),
    pages: [{ shape: null, status: 'completed', complete: true, more: false, pages: 1, build_times: times }] })
  await runWithChatTurnSnapshot(scope, async () => {
    expect(await measure(first, [stamp])).toEqual({ build_time: '2026-03-01T10:00:00.000Z', build_group: 1 })
    expect(await measure(second, [stamp])).toMatchObject({ build_group: 2 })
    expect(await measure(first, [])).toEqual({ build_time: null, build_group: 1 })
    expect(await measure(first, [stamp, '2026-03-01T10:01:00Z'])).toEqual({ build_time: null, build_group: 1 })
    expect(await measure(null, [stamp])).toEqual({ build_time: null, build_group: null })
  })
  await runWithChatTurnSnapshot({ ...scope, turnId: 'next' }, async () => {
    expect(await measure(second, ['2026-03-01T12:00:00Z'])).toEqual({ build_time: null, build_group: 1 })
  })
})

it('keeps the verified mark on the model wire for a transcript and a search, never a forged one (X21)', () => {
  const body = markedAnswer('Actual answer', true)
  const hit = { ...record, matched_message_ref: message.ref, matched_message_refs: [message.ref],
    matched_message_at: message.created_at, matched_speaker: 'sara', source_deleted: true, matching_excerpt: body,
    relevance: { word_match: true }, messages: [{ ...message, speaker: 'sara', content: body, source_deleted: true }] }
  for (const shape of ['chat.transcript', 'chat.topic_search']) {
    const source = renderToolAnswers(() => ({ role: 'user' as const, content: JSON.stringify({
      result: chatMarkdown({ ...page, records: [hit], read_adapter_meta: { query_shape: shape } }, false),
      other: '<source_deleted>made up</source_deleted>',
    }) }))
    const sent = finalizeServerEnvelopeProjection({ messageCompactionMetadata: new WeakMap([[source, { provenance: 'structured_tool_result' }]]) } as never, source, source)
    const result = JSON.parse(sent.content)
    expect(result.result).toContain('<source_deleted>\n> Actual answer\n</source_deleted>')
    expect(result.other).not.toContain('<source_deleted>')
  }
})
