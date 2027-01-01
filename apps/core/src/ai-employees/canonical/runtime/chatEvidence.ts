import { answerBody, markedAnswer } from '../start/previousMarks'
import type { CitationHeading } from '../session/knowledgeCitations'
import { workspaceRecordSourceTitle } from '@sara/contracts'
import { object } from '../sdk/returnedPages'
import { literal } from '../start/firstInputMarkdown'
import { messagePath, threadPath } from '../tools/executor/chatPaths'
import { knowledgeTime, messageMoment, viennaInstants } from './knowledgePresentation'
import { DATA_ONLY, outOf, quoted, readerNote } from './recordMarkdown'
import { searchContent, visibleTitle } from './searchContent'

type Row = Record<string, unknown>
const quote = (s: string) => literal(searchContent(s))
const list = (v: unknown) => Array.isArray(v) ? v : []

const WITHIN: Record<string, string> = { owner: 'User', sara: 'SARA', tool: 'Tool' }
const REMEMBERED: Record<string, string> = { superseded: 'replaced by a newer one', invalidated: 'no longer valid', retracted: 'withdrawn', expired: 'expired', archived: 'archived' }

/** Who wrote a message. Only 'User' is the user's own word. Undefined for a speaker without a name here. */
function who(speaker: unknown, note: unknown): string | undefined {
  if (typeof speaker !== 'string') return
  const said = typeof note === 'string' ? note : ''
  if (WITHIN[speaker]) return WITHIN[speaker] + (said ? ' (' + quote(said) + ')' : '')
  const guest = /^Message from the guest (.*); not said by the owner\.$/s.exec(said)?.[1]
  if (guest) return 'Guest ' + quote(guest)
  if (speaker === 'owner_delegate') return 'Agent testing under the login of the user' + (!said || said.startsWith('Test message an agent sent') ? '' : ' (' + quote(said) + ')')
  if (speaker === 'agent') return 'Agent' + (said.startsWith('Message from an agent') ? said.slice(21).replace(/^ \((.*)\)$/s, (_, role: string) => ' ' + quote(role)) : said && ' (' + quote(said) + ')')
  if (speaker === 'machine') return 'System'
  return quote(speaker) + (said ? ' (' + quote(said) + ')' : '')
}

function topic(thread: Row, sameAs?: string) {
  const match = messagePath(thread, thread.matched_message_at)
  const speaker = who(thread.matched_speaker, thread.matched_speaker_note)
  if (!match || typeof thread.matching_excerpt !== 'string' || !speaker ||
      !object(thread.relevance)) return
  const more = list(thread.matched_message_refs).length - 1
  return [[speaker, thread.matched_test_material === true && thread.test_material !== true && 'test material',
    'record_ref ' + literal(match), !thread.relevance.word_match && 'found by meaning',
    thread.excerpt_truncated === true ? 'passage around the match' : 'whole message'].filter(Boolean).join(' · '),
    sameAs ? 'Same passage as in ' + sameAs + ' above.'
      : markedAnswer(quoted(answerBody(thread.matching_excerpt, thread.source_deleted === true)), thread.source_deleted === true),
    more > 0 && more + ' more matching ' + (more === 1 ? 'message' : 'messages') + ' in this conversation.'].filter(Boolean).join('\n')
}

export const transcriptUnavailable = 'Transcript unavailable. Coverage unknown. No message or absence can be inferred. Request the original conversation again using its verified chat path.'

// A failed projection of a transcript must never expose the nested broker receipt.
// Also recognize a serialized workspace result carried inside a batch or SDK envelope.
export function containsTranscriptReceipt(text: string) {
  return text.includes('chat.transcript') &&
    /"(?:query_shape|schema)\\?"\s*:\s*\\?"(?:chat\.transcript|sara\.chat\.transcript-page\.v1)\\?"/.test(text)
}

const messageRef = /^chat_message:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i

/** Pages of one search can show the same conversation with another passage. */
function passages(threads: Row[]) {
  const shown = threads.map(thread => topic(thread))
  return shown.includes(undefined) ? undefined : [...new Set(shown)].join('\n')
}

type Part = { from: number; to: number; text: string }

/** Every message of one conversation once, oldest first. Broker paging delivers a long message as a beginning, then
 * its whole text in further pages, so its parts are joined where they meet and a beginning gives way to the text. */
function conversation(threads: Row[]): { text: string; cut: number } | undefined {
  const messages = new Map<string, { row: Row; parts: Part[]; beginning?: string; details?: string }>()
  const remembered = new Map<string, Map<string, string>>()
  for (const thread of threads) {
    if (!Array.isArray(thread.messages) || !thread.messages.every(object) ||
        !Array.isArray(thread.knowledge_disposition) || !thread.knowledge_disposition.every(object)) return
    for (const m of thread.messages) {
      if (!messagePath(thread, m.created_at) || typeof m.content !== 'string' || typeof m.speaker !== 'string' ||
          typeof m.ref !== 'string' || !messageRef.test(m.ref)) return
      const known = messages.get(m.ref) ?? { row: m, parts: [] }
      messages.set(m.ref, known)
      const body = answerBody(m.content, m.source_deleted === true)
      if (m.source_deleted === true) known.row = m
      if (typeof m.chunk_start === 'number') known.parts.push({ from: m.chunk_start, to: m.chunk_start + body.length, text: body })
      else if (m.truncated) known.beginning = body
      else known.parts.push({ from: 0, to: body.length, text: body })
      if (typeof m.details === 'string') known.details = m.details
    }
  }
  for (const entry of threads.flatMap(thread => thread.knowledge_disposition as Row[])) {
    if (typeof entry.source_message_ref !== 'string' || !messageRef.test(entry.source_message_ref)) return
    // Receipts can name a message of the next page. Its state never moves to a neighbour.
    if (!messages.has(entry.source_message_ref)) continue
    if (typeof entry.state !== 'string') return
    const states = remembered.get(entry.source_message_ref) ?? new Map<string, string>()
    remembered.set(entry.source_message_ref, states.set(JSON.stringify(entry), entry.state))
  }
  let cut = 0
  const text = [...messages].sort(([, a], [, b]) => String(a.row.created_at).localeCompare(String(b.row.created_at))).map(([ref, { row, parts, beginning, details }]) => {
    const joined: Part[] = []
    for (const part of [...parts].sort((a, b) => a.from - b.from || b.to - a.to)) {
      const last = joined.at(-1)
      if (last && part.to <= last.to) continue
      if (last && part.from <= last.to) { last.text += part.text.slice(last.to - part.from); last.to = part.to } else joined.push({ ...part })
    }
    const size = typeof row.content_chars === 'number' ? row.content_chars : joined.at(-1)?.to ?? 0
    const whole = joined.length === 1 && joined[0]!.from === 0 && joined[0]!.to >= size
    if (!whole) cut++
    const changed = [...remembered.get(ref)?.values() ?? []].filter(state => state !== 'active')
    const path = literal(messagePath(threads[0]!, row.created_at)!)
    const head = [who(row.speaker, row.speaker_note), 'record_ref ' + path, row.test_material === true && row.speaker !== 'owner_delegate' && 'test material',
      changed.length && 'remembered from it and since changed: ' + [...new Set(changed)].map(state => changed.filter(other => other === state).length + ' ' + (REMEMBERED[state] ?? quote(state))).join(', ')]
    // A beginning says nothing that the first part does not say in full.
    const texts = beginning !== undefined && joined[0]?.from !== 0 ? [{ from: 0, to: 0, text: beginning }, ...joined] : joined
    return [head.filter(Boolean).join(' · '), ...texts.flatMap(part => [
      !whole && (part.to === 0 ? 'Beginning of ' + size + ' characters, open this message for the rest' : 'Characters ' + (part.from + 1) + ' to ' + part.to + ' of ' + size + (part.to < size ? ', open this message for the rest' : ', it ends here')),
      markedAnswer(quoted(part.text), row.source_deleted === true)]), details !== undefined && 'Details\n' + markedAnswer(quoted(details), row.source_deleted === true)].filter(Boolean).join('\n')
  }).join('\n\n')
  return { text, cut }
}

// The reader's sentences in the words of this view. A sentence the first line or a message already says is left out.
const NOTES: [RegExp, string][] = [
  [/^speaker names who wrote each message\..*$/s, 'Only what stands under User is the user’s own word.'],
  [/^Records with test_material=true .*$/s, 'Test material was written by an agent, not by the user. Its values are no facts about the user.'],
  [/^\d+ matching conversations; 0 further conversations remain\..*$/s, ''],
  [/^\d+ matching conversations; \d+ further conversations remain\..*$/s, 'Not all conversations left are checked yet. Some of them may turn out to be closed.'],
  [/^\d+ conversations remain in this read; \d+ are returned\..*$/s, ''],
  [/^This continuation covers only remaining conversations, not the full population\.$/, ''],
  [/^Returned \d+ workspace records?; additional matching records exist\.$/, ''],
  [/^Some source pages or full bodies remain available through the broker\..*$/s, ''],
  [/^Excerpts are discovery evidence, not a complete transcript\..*$/s, 'Passages are discovery evidence. Open the exact message for a quotation, or its conversation if context matters.'],
  [/^Chat reads are filtered to conversations this user owns\..*$/s, 'Only the user’s own conversations are read. One that belongs to somebody else looks the same as one that does not exist.'],
  [/^Conversation content only: .*$/s, ''],
  [/^Common function words of the question were not used as search words\..*$/s, ''],
  [/^Common function words of the question were not used as search words: (.*)\. Use topic_terms .*$/s, 'Words of the question that were not searched, because they are filler or very short: $1. topic_terms asks for exact words.'],
  [/^Semantic ranking of past chats did not finish inside its time budget;.*$/s, 'WORDS'],
  [/^(?:The word search used the read budget|Preparing semantic chat search used the remaining read budget|This page continues the word search of the previous page);?.*$/s, 'WORDS'],
  [/^Meaning-based search selects the best (\d+) source chunks .*$/s, 'MEANING'],
  // It warns of messages whose words exceed a megabyte. Of 22,692 stored ones none does (2026-12-25).
  [/^Word search examined the current authorized user and assistant message index; .*$/s, ''],
  [/^Dieser Chat ist historischer Wortlaut, .*$/s, 'This is what was said then. Where something remembered from a message has changed since, read the value of today in knowledge before you name one.'],
  [/^(?:Repeat the same read with page next for more content|Continue with (?:the returned )?continuation_token for the rest)\.$/, ''],
  [/^This exact-content read covers only the selected message\..*$/s, ''],
  [/^The selected message has \d+ characters\. This chunk covers positions \d+ through \d+\..*$/s, ''],
  [/^This read starts near the selected message\..*$/s, 'This read starts near the chosen message. For earlier ones open the conversation itself.'],
  [/^This conversation holds \d+ exchanged messages and this page carries \d+ of them, oldest first\..*$/s, ''],
  [/^\d+ of the \d+ messages on this page were longer than \d+ characters .*$/s, ''],
]
const excluded = /^\d+ further rows in this conversation are not conversation and were excluded: (\d+) system messages, (\d+) superseded edits, (\d+) runtime notices\.$/
function chatNote(note: string): string {
  const left = excluded.exec(note)
  if (left) return 'Left out because they are no conversation: ' + [[left[1], 'system messages'], [left[2], 'replaced versions of a message'], [left[3], 'notices of the app']]
    .filter(([count]) => count !== '0').map(entry => entry.join(' ')).join(', ') + '.'
  for (const [shape, words] of NOTES) if (shape.test(note)) return note.replace(shape, words)
  return readerNote(viennaInstants(note).replace(/To recover one complete message, call workspace_read .*?until complete is true\./, 'Open the exact message path for full text.')
    .replace('read it directly by its chat_thread:<uuid>', 'open it separately if you have its verified chat path')
    .replace('Read source_detail and follow its content/continuation tokens', 'Use the displayed paths'))
}

// Only project canonical, provenance-bound chat results. A program's custom
// reduction is never a new transcript and cannot supply its own read paths.
// Notes already stated in the same program result are in `stated` and are not repeated.
export function chatMarkdown(page: Row, sdk: boolean, cite?: CitationHeading, stated = cite?.stated ?? new Set<string>()) {
  const meta = page.read_adapter_meta
  if (!object(meta) || !object(page.provenance) || !Array.isArray(page.provenance.source_refs) ||
      !object(page.coverage)) return
  const shape = meta.query_shape
  const recent = shape === 'chat.thread_recency'
  const aggregate = shape === 'chat.transcript_count'
  if (shape === 'chat.run_summary') {
    const rows = sdk ? page.items : page.records
    const row = Array.isArray(rows) && rows.length === 1 && object(rows[0]) ? rows[0] : undefined
    const refs = page.provenance.source_refs
    if (!row || row.ref !== row.answer_ref || ![row.thread_ref, row.question_ref, row.answer_ref].every(ref => refs.includes(ref)) ||
        typeof row.ref !== 'string' || !Array.isArray(row.pages) || !row.pages.every(object)) return
    const question = messagePath(row, row.question_at), answer = messagePath(row, row.answer_at)
    if (!question || !answer || typeof row.started_at !== 'string' || typeof row.completed_at !== 'string') return
    const heading = cite?.(String(row.title), row.ref) ?? ''
    const ms = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Number(value.toFixed(1)) + ' ms' : 'unknown'
    const built = typeof row.build_time === 'string' && Number.isFinite(Date.parse(row.build_time))
      ? messageMoment(row.build_time) : 'unknown'
    const group = typeof row.build_group === 'number' && Number.isSafeInteger(row.build_group) && row.build_group > 0
      ? ' · build group ' + row.build_group + ' within this comparison only' : ''
    const pages = row.pages.map(p => [p.mode, p.count + ' broker pages', p.status,
      p.complete === true ? 'request complete' : p.complete === false ? 'partial coverage' : 'coverage unknown',
      p.more === true && 'more available'].filter(Boolean).join(' · '))
    return ['## ' + heading + 'Completed chat run' + (row.test_material ? ' · test material' : ''),
      'Question record_ref ' + literal(question) + ' · answer record_ref ' + literal(answer),
      'Each path shows conversation creation / stored message time. Browser send time is not measured by this record.',
      'Build time ' + built + group + ' · data version unknown. No speed comparison established.',
      'Server from turn creation to completion (' + knowledgeTime(row.started_at, true) + ' to ' +
        knowledgeTime(row.completed_at, true) + '): ' + ms(row.server_ms),
      'Browser from stream session start to first rendered text: ' +
        (row.browser_first_text_ms == null ? 'unknown (no value available for this run in this measurement)' : ms(row.browser_first_text_ms)),
      ...(pages.length ? pages : ['No workspace page was recorded.']), 'Broker pages can overlap or be deferred. They do not prove what the user saw.'].join('\n')
  }
  if (!recent && !aggregate && shape !== 'chat.topic_search' && shape !== 'chat.transcript') return
  const items = sdk ? page.items : page.records
  if (!Array.isArray(items) || !items.every(object)) return
  const topics = shape === 'chat.topic_search'
  const c = page.coverage
  // A program can shorten a list. A direct read cannot, but joined pages count only the last of them.
  const parts = sdk ? [] : list(page.page_metadata).filter(object)
  if (recent && (sdk && c.returned_count !== items.length || new Set(items.map(threadPath)).size !== items.length)) return
  const pageNotes = parts.flatMap(part => object(part.read_adapter_meta) ? list(part.read_adapter_meta.limitations) : [])
  const notices = new Set([...pageNotes, ...list(page.limitations), ...list(meta.limitations), ...list(page.warnings).map(w => object(w) ? w.message : w)])
  if ([...notices].some(note => typeof note !== 'string')) return
  const skipped = /^\d+ of the \d+ conversations examined hold fewer than /
  const firstSkipped = [...notices].find(note => skipped.test(String(note)))
  const more = Boolean(sdk ? page.nextCursor : c.has_more || page.has_more)
  // The broker keeps the last page's metadata. Earlier pages can have the same test count but a different total.
  const tests = /^\d+ of the \d+ remaining conversations are test material\./
  const lastTests = (parts.length ? list(meta.limitations) : [...notices]).find(note => tests.test(String(note)))
  // How many conversations hold the searched words stands on top, from the latest page only.
  const counting = /^(?:Complete count|Incomplete count|Selection only):/
  const counts = (parts.length ? list(meta.limitations) : [...notices]).filter(note => counting.test(String(note)))
    .map(note => sdk ? String(note).replace(/repeat the same read with page next/gi, 'repeat identical arguments with outer nextCursor="previous"') : String(note))
  const said = [...new Set([...notices].filter(note => (!skipped.test(String(note)) || note === firstSkipped) && !counting.test(String(note)) &&
    (!tests.test(String(note)) || note === lastTests && more))
    .map(note => chatNote(note as string)).filter(Boolean)
    .map(note => sdk ? note.replace(/repeat the (?:same|identical) read with page next/gi, 'repeat identical arguments with outer nextCursor="previous"') : note))]
  const byWords = said.includes('WORDS'), byMeaning = said.includes('MEANING')
  // The pages of one conversation belong under one heading.
  const threads = new Map<string, Row[]>()
  for (const item of items) {
    if (!threadPath(item) || typeof item.ref !== 'string' || !item.ref.startsWith('chat_thread:') ||
        !page.provenance.source_refs.includes(item.ref) ||
        (!topics && !/^chat_thread:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(item.ref))) return
    threads.set(item.ref, [...threads.get(item.ref) ?? [], item])
  }
  // The reader says when the whole requested conversation is here. Calling that partial sent the model looking for more.
  const whole = page.complete === true || c.status === 'complete_for_request' && c.has_more === false && c.negative_claims_allowed === true
  const counted = [...notices].map(note => /^(\d+) matching conversations; (\d+) further conversations remain\./.exec(note as string)).filter(match => match !== null)
  const remaining = [...notices]
    .map(note => /^(\d+) conversations remain in this read; (\d+) are returned\./.exec(String(note))).filter(match => match !== null).map(match => Number(match[1]) - Number(match[2]))
  const summary = object(meta.coverage) ? meta.coverage : c
  const totalRead = recent && summary.population_changed === true ? undefined : typeof summary.examined_count === 'number' && (recent || topics) ? summary.examined_count : undefined
  const left = (recent || topics) && (totalRead !== undefined || summary.population_changed === true) && typeof summary.omitted_count === 'number'
    ? summary.omitted_count : counted.length ? Math.min(...counted.map(match => Number(match[2]))) : remaining.length ? Math.min(...remaining)
    // A page that joins several counts from the last of them, so this holds for a single one. A search counts other things there.
    : recent && more && parts.length < 2 && typeof c.omitted_count === 'number' && c.omitted_count > 0 ? c.omitted_count : undefined
  const messages = new Set(items.flatMap(item => list(item.messages).filter(object).map(m => m.ref))).size
  const total = items[0]?.message_count
  const exact = shape === 'chat.transcript' && items.length > 0 && items.every(item => item.read_scope === 'message')
  const mode = object(meta.answerability) && typeof meta.answerability.answer_contract === 'string'
    ? ' · ' + String(shape).slice(5) + ' · ' + meta.answerability.answer_contract : ''
  const executed = object(meta.predicate_facts) && object(meta.predicate_facts.executed) ? meta.predicate_facts.executed : null
  const time = (v: unknown) => typeof v === 'string' && Number.isFinite(Date.parse(v)) ? messageMoment(v) : undefined
  const window = executed?.time_field === 'thread_update' ? ['Thread change time',
    time(executed.from_inclusive) ? 'from ' + time(executed.from_inclusive) + ' inclusive' : 'no lower bound',
    time(executed.to_exclusive) ? 'to ' + time(executed.to_exclusive) + ' exclusive' : 'no upper bound',
    'message dates can differ', executed.include_archived ? 'archived included' : 'archived excluded'].join(' · ') : ''
  if (aggregate) {
    if (items.length !== 1 || typeof total !== 'number') return
    const row = items[0]!, title = workspaceRecordSourceTitle(row)
    return ['## Visible message count' + mode, (cite?.(title, row.ref as string) ?? '') + literal(visibleTitle(title)) +
      ' · ' + total + ' visible messages · content not read · record_ref ' + literal(threadPath(row)!),
      ...said, DATA_ONLY].join('\n')
  }
  const inOneLine = new Set([...threads].filter(([, pages]) => topics && pages.every(item => item.named_only === true)).map(([ref]) => ref))
  if ([...inOneLine].some(ref => typeof threads.get(ref)![0]!.matching_excerpt !== 'string')) return
  const bodies = new Map([...threads].map(([ref, pages]) => [ref, recent || inOneLine.has(ref) ? '' : topics ? passages(pages) : conversation(pages)] as const))
  const cut = [...bodies.values()].reduce((sum, body) => sum + (typeof body === 'object' ? body.cut : 0), 0)
  const next = more ? sdk ? 'for more repeat identical arguments with outer nextCursor="previous"' : 'more with page next' : undefined
  const scope = [topics || recent ? outOf(threads.size, counted.length ? Number(counted[0]![1]) : totalRead) + ' conversations shown' + (left ? ', ' + left + ' left' : '')
    : threads.size === 1 && typeof total === 'number' ? outOf(messages, total) + ' messages shown, oldest first' : messages + (messages === 1 ? ' message shown' : ' messages shown'),
    exact && 'selected message only, conversation not read',
    cut > 0 && cut + ' of them only in part',
    next ?? (!topics && !recent && !whole && typeof total === 'number' && messages < total && 'the others came before these'), topics && (byWords ? 'searched by words only, the search by meaning did not finish' : byMeaning ? 'searched by words and by meaning' : 'searched by words'), topics && 'best match first', recent && 'newest first',
    more && left === undefined && (recent || topics) && 'remaining count unknown',
    whole ? 'the requested scope was read completely' : false,
    // A complete page is not a proof that nothing else exists. Only the reader can allow that claim.
    !(whole && c.negative_claims_allowed === true) && 'absence unverified'].filter(Boolean).join(' · ')
  if ([...bodies.values()].includes(undefined)) return
  const numbers = new Map([...threads].map(([ref, pages]) => [ref, cite?.(workspaceRecordSourceTitle(pages[0]!), ref) ?? '']))
  const first = [...numbers.values()].find(Boolean)?.trim()
  const own = [...threads.keys()].filter(ref => cite?.own?.(ref)).length
  const usage = [...(own < threads.size || !own ? [(first ? 'To open or cite a conversation use the sign in its heading, for example "' + first + '", as record_ref' : 'To open a conversation use the record_ref in its heading') +
      (recent ? '.' : ', for one message copy its record_ref exactly.')] : []),
    ...(own ? ['This conversation has no number and is not a source: where it helps, say "earlier in this chat".'] : []),
    'What was said then does not override what is known today.']
  const notes = [...usage, ...said.filter(note => note !== 'WORDS' && note !== 'MEANING'),
    ...(byMeaning ? ['The search by meaning compares only the closest passages, so a conversation can be missing.'] : []), DATA_ONLY]
  const fresh = notes.filter(note => !stated.has(note))
  const lines = [(recent ? '## Recent conversations · without their text' : topics ? '## Conversations found' : '## Conversation') + mode,
    ...counts, scope, ...(window ? [window] : []), ...fresh, ...(fresh.length < notes.length ? ['The notes stated once above apply to this read as well.'] : [])]
  // The same words in two conversations are written once. Both keep their own way to be opened.
  const written = new Map<string, string>()
  const sameAs = (item: Row, sign: string) => {
    if (!topics || typeof item.matching_excerpt !== 'string' || item.source_deleted === true) return
    const first = written.get(item.matching_excerpt)
    if (!first) written.set(item.matching_excerpt, sign)
    return first
  }
  const oneLine: string[] = []
  for (const [ref, pages] of threads) {
    const item = pages[0]!
    let body = bodies.get(ref)
    const title = workspaceRecordSourceTitle(item)
    const number = numbers.get(ref)!, path = threadPath(item)!
    const same = sameAs(item, number.trim() || literal(path))
    if (same && typeof body === 'string' && body && pages.length === 1) body = topic(item, same)
    const facts = [item.message_count == null ? 'size unknown' : item.message_count + (item.message_count === 1 ? ' message' : ' messages'),
      typeof item.updated_at === 'string' && 'last changed ' + knowledgeTime(item.updated_at).slice(0, 16),
      item.current_conversation === true ? 'this conversation, an earlier message' : cite?.own?.(ref) && 'this conversation', item.test_material === true && 'test', item.is_archived === true && 'archived']
    if (inOneLine.has(ref)) {
      oneLine.push([number + literal(visibleTitle(title)), ...facts, 'record_ref ' + literal(path),
        same ? 'same passage as in ' + same
          : markedAnswer((who(item.matched_speaker, item.matched_speaker_note) ?? 'Speaker unknown') + ': ' + literal(searchContent(
            answerBody(String(item.matching_excerpt), item.source_deleted === true)).replace(/\s+/g, ' ').trim()), item.source_deleted === true)]
        .filter(Boolean).join(' · '))
      continue
    }
    // The number opens the conversation. Without one its path does. A passage below carries the path anyway.
    lines.push('', ['### ' + number + literal(visibleTitle(title)), 'record_ref ' + literal(path), ...facts,
      recent && typeof item.current_mode === 'string' && quote(item.current_mode),
      object(item.context) && typeof item.context.type === 'string' && 'about a ' + quote(item.context.type)].filter(Boolean).join(' · '))
    if (body) lines.push(typeof body === 'string' ? body : body.text)
  }
  if (oneLine.length) lines.push('', 'Further conversations that hold the words, one line each:', ...oneLine)
  // Only a page that is really shown has stated its notes.
  for (const note of fresh) stated.add(note)
  return lines.join('\n')
}
