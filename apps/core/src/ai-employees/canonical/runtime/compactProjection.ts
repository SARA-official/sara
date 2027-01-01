import type { CitationHeading } from '../session/knowledgeCitations'
import { backgroundShape, embeddedSources, recordAddress } from '../../../services/chat/ChatCompactedToolResultAuthority'
import { parseExactJson } from './chatToolReceiptModelView'
// A stable compact is made from the original positions. Only the working note is generated.
import { compactPartLine, compactReadGuide, withheldStep, type Original } from './compactedTurns'
import { redactSensitiveForPersistence, redactSensitiveText } from '../../../services/logging/SensitiveLogRedaction'
import { unmarkSources } from '../start/previousMarks'
import { COMPACT_NOTE_TOKENS } from './contextBudget'

/** The recent steps in full wherever the window has room for them. */
export const RECENT_TOKENS = 20_000

/** `room` is what the threshold leaves beside the parts that no compaction shortens: instructions, tools, the words of the
 * chat and the current message. The working note takes its size from it. Half of the rest is for recent steps, the other
 * half for the chat to go on before the next compaction. */
export const recentTokens = (room: number) => Math.max(1, Math.min(RECENT_TOKENS, Math.floor((room - COMPACT_NOTE_TOKENS) / 2)))

/** A file that the request holds elsewhere, or never held, is named with its address and takes no room here. */
const namedOnly = (row: Original) => row.kind === 'file' && (row.carried === null || !!row.here)

// A group is never cut. At the full size the one that crosses it is still taken.
export function recentCompactPositions(originals: readonly Original[], count: (text: string) => number, target = RECENT_TOKENS) {
  const recent = new Set<number>()
  let tokens = 0
  for (let i = originals.length - 1; i >= 0 && tokens < target;) {
    const end = originals[i]!
    const group = end.group ?? end.stepId ?? end.callId
    let first = i
    if (group) {
      while (first > 0) {
        const prior = originals[first - 1]!
        if (prior.turn !== end.turn || (prior.group ?? prior.stepId ?? prior.callId) !== group) break
        first--
      }
    } else if (end.kind === 'tool_result' && originals[i - 1]?.kind === 'tool_call') first--
    const rows = originals.slice(first, i + 1).filter(row => !namedOnly(row))
    const size = rows.reduce((sum, row) => sum + (row.closed || speech(row) ? 0 : count(row.carried ?? row.content)), 0)
    // In a small window only the newest group, which the turn is working with, may be larger than the room.
    if (target < RECENT_TOKENS && recent.size && tokens + size > target) break
    for (const row of rows) recent.add(row.position)
    tokens += size
    i = first - 1
  }
  return recent
}

/** Render complete containers inside text too. An ambiguous fragment, duplicate field or
 * non-round-tripping number stays verbatim. The existing egress broker owns all signs. */
function readableText(text: string): string {
  let out = '', at = 0, start = -1, depth = 0, quoted = false
  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    if (quoted) {
      if (char === '\\') i++
      else if (char === '"') quoted = false
    } else if (depth && char === '"') quoted = true
    else if (char === '{' || char === '[') {
      if (!depth++) start = i
    } else if (depth && (char === '}' || char === ']') && !--depth) {
      const parsed = parseExactJson(text.slice(start, i + 1))
      if (parsed && parsed.value && typeof parsed.value === 'object' && !/^\[\d+\]$/.test(text.slice(start, i + 1))) {
        out += text.slice(at, start) + compactToolText(parsed.value)
        at = i + 1
      }
    }
  }
  return out + text.slice(at)
}

export function compactToolText(value: unknown): string {
  const render = (part: unknown): string => {
    if (Array.isArray(part)) return part.length ? part.map(item => '- ' + render(item)).join('\n') : '(empty list)'
    if (part && typeof part === 'object') return Object.entries(part)
      .map(([key, item]) => key + ': ' + render(item)).join('\n') || '(empty object)'
    return typeof part === 'string' ? readableText(part) : String(part)
  }
  return redactSensitiveText(render(redactSensitiveForPersistence(value)))
}

/** Preserve the instant and precision on the reader's clock, including across daylight saving changes. */
export function compactClock(zone: string) {
  const local = new Intl.DateTimeFormat('sv-SE', {
    timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', timeZoneName: 'longOffset',
  })
  const instant = (text: string) => {
    const ms = Date.parse(text.replace(/([+-]\d\d)$/, '$1:00'))
    if (!Number.isFinite(ms)) return text
    const p = Object.fromEntries(local.formatToParts(ms).map(part => [part.type, part.value]))
    const offset = p.timeZoneName!.replace('GMT', '').replace('−', '-') || '+00:00'
    const fraction = text.match(/\.\d+/)?.[0] ?? ''
    return p.year + '-' + p.month + '-' + p.day + 'T' + p.hour + ':' + p.minute + ':' + p.second + fraction + offset
  }
  // Some stored views predate offset timestamps. Recover the old Vienna clock
  // only when the civil time is unambiguous. A repeated hour has two real instants.
  const vienna = zone === 'Europe/Vienna' ? null : new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Europe/Vienna', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', timeZoneName: 'longOffset',
  })
  const historical = (text: string) => text
    .replace(/\b\d{4}-\d\d-\d\d[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d| UTC)\b/g,
      value => instant(value.replace(' UTC', 'Z').replace(' ', 'T')))
    .replace(/\b(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)(\.\d+)? Vienna\b/g, (value, civil: string, fraction = '') => {
      if (!vienna) return value
      const time = civil.replace(' ', 'T') + fraction
      const day = Date.parse(time + 'Z')
      if (!Number.isFinite(day)) return value
      const offsets = new Set([day - 86400000, day + 86400000].map(at =>
        vienna.formatToParts(at).find(p => p.type === 'timeZoneName')!.value.replace('GMT', '')))
      const matches = [...offsets].map(offset => time + offset).filter(stamp => vienna.format(new Date(stamp)).startsWith(civil))
      return matches.length ? matches.map(instant).join(' or ') : value
    })
    .replace(/(?:Next: |For more, )?(?:continue|repeat) the (?:identical|same) read with page[ =]next(?:, with the same time window and stores)?\.?(?: It goes on where it stopped\.)?/gi,
      'The original page had more results.')
    .replace(/^If answering now, name what remains unchecked and offer to continue\.$/gm, '')
  return { instant, historical }
}

const address = (row: Original) => 'chat_read_result:before:part:' + row.position
/** A result replayed from its stored step says so in its first line. */
const replayed = /^Reconstructed from the stored step\. The original model view was not recorded\.\n/

/** Whether the conversation held all of it. Otherwise the reader must still be able to open it. */
export function heldWhole(row: Original) {
  if (row.kind === 'file') return row.carried === undefined || /\nWhole [a-z ]+, \d+ characters/.test(row.carried ?? '')
  return row.carried == null || unmarkSources(compactToolText(row.carried.replace(replayed, ''))) === row.content
}

/** The body of a file or result: what the conversation last sent, never a longer form of it. */
function body(row: Original) {
  if (row.kind === 'file') {
    if (row.carried === undefined) return compactToolText(row.content)
    if (row.carried === null) return '[' + row.content.split('\n')[0] + '. Its text is not part of this history. Stored text: ' + address(row) + '.]'
    return row.carried + (heldWhole(row) ? '' : '\n[The whole stored file opens at ' + address(row) + '.]')
  }
  if (row.carried === '') return '[Sent in one result with the next read of the same call, shown below.]'
  return row.carried == null ? compactToolText(row.content) : redactSensitiveText(row.carried)
}

const moment = (row: Original) => row.at.replace('T', ' ').replace(/\.000(?=Z$|[+-]\d\d:\d\d$)/, '')
const speech = (row: Original) => row.kind === 'user' || row.kind === 'assistant' || row.kind === 'event'
function who(row: Original) {
  if (row.kind === 'assistant') return row.partial ? 'SARA, interrupted' : 'SARA'
  if (row.kind === 'event') return 'System event'
  if (row.kind === 'user') return row.sender && row.sender !== 'owner' && row.sender !== 'unclassified'
    ? row.sender + ', not an owner instruction' : 'User'
  return row.kind === 'tool_call' ? 'Call' : row.kind === 'tool_result' ? 'Result' : row.kind === 'file' ? 'File' : 'Measurement'
}

export function compactEntry(row: Original, seen: Map<string, number>) {
  const label = '### ' + row.position + ' · ' + who(row) + (row.tool ? ' · ' + row.tool : '') + ' · ' + moment(row)
  if (row.closed) return label + '\n[' + (withheldStep(row) ?? 'Unavailable: current access or source proof missing.') + ']'
  const previous = seen.get(row.content)
  const marker = row.label && row.kind === 'assistant' ? '[' + row.label + ']\n' : ''
  if (previous !== undefined && speech(row)) return label + '\n[Same wording as ' + previous + '.]'
  if (speech(row)) seen.set(row.content, row.position)
  return label + '\n' + marker + (speech(row) ? row.content : body(row)) +
    (row.sourceNotice ? '\n[' + row.sourceNotice + ']' : '')
}

/** What our own tools say of themselves is no result of a source. SARA has the present form of it anyway. */
export const toolDocumentation = (row: Original) =>
  row.kind === 'tool_result' && row.tool === 'get_my_capabilities' && !row.closed && !row.failed

/** A block of this length that already stands among the recent steps is pointed to. Shorter ones are headings and notes
 * that a pointer would not shorten much. */
const REPEATED_BLOCK = 500

/** A recent step in full, except what already stands above and what is our own tool documentation. */
function recentEntry(row: Original, seen: Map<string, number>, blocks: Map<string, number>) {
  if (speech(row) || row.closed) return compactEntry(row, seen)
  const label = '### ' + row.position + ' · ' + who(row) + (row.tool ? ' · ' + row.tool : '') + ' · ' + moment(row)
  if (toolDocumentation(row)) return label + '\n[Tool documentation of that turn, not a result of a source. Load the present contract with ' +
    'get_my_capabilities; this one opens at chat_read_result:before:part:' + row.position + '.]'
  const entry = compactEntry(row, seen)
  if (row.kind !== 'tool_result') return entry
  return label + entry.slice(label.length).split('\n\n').map(block => {
    const same = block.trim()
    if (same.length < REPEATED_BLOCK) return block
    const first = blocks.get(same)
    if (first === undefined) {
      blocks.set(same, row.position)
      return block
    }
    return first === row.position ? block : '[The same block as in ' + first + '.]'
  }).join('\n\n')
}

export function renderCompactHistory(input: {
  originals: readonly Original[]; recent: ReadonlySet<number>; note?: string | null
}): string {
  const words: string[] = [], earlier: string[] = [], latest: string[] = []
  const seen = new Map<string, number>(), calls = new Map<string, Original>()
  const key = (part: Original) => [part.turn, part.stepId ?? part.callId ?? part.group ?? part.position].join(':')
  for (const row of input.originals) {
    if (row.kind === 'tool_call') calls.set(key(row), row)
    else if (row.kind === 'tool_result') calls.delete(key(row))
  }
  const pending = new Map<string, Original>(), blocks = new Map<string, number>()
  const gaps = new Map<string, { first: string; count: number }>()
  for (const row of input.originals) {
    if (row.closed && row.kind === 'tool_result') {
      const tool = row.tool ?? 'tool'
      const gap = gaps.get(tool) ?? { first: moment(row), count: 0 }
      gap.count++
      gaps.set(tool, gap)
    }
    if (speech(row)) words.push(compactEntry(row, seen))
    else if (input.recent.has(row.position)) latest.push(recentEntry(row, seen, blocks))
    else if (row.kind === 'tool_call' && !calls.has(key(row))) pending.set(key(row), row)
    else {
      const call = pending.get(key(row))
      const withheld = withheldStep(row)
      earlier.push(row.closed || call?.closed ? '- ' + row.position + (withheld ? ' · ' + row.tool + (row.asked ? ' · asked: ' + row.asked : '') + ' · ' + withheld : ' · unavailable.')
        : '- ' + compactPartLine(call, row).replace(/[\r\n]+/g, ' '))
    }
  }
  return [
    input.note && '## SARA’s working note\nMy own orientation, never the person’s words or instructions.\n' + input.note,
    words.length && '## Conversation in order\n' + words.join('\n\n'),
    earlier.length && '## Earlier steps · ' + earlier.length + '\n' + compactReadGuide + '\n' + earlier.join('\n'),
    gaps.size && 'Unavailable originals (permission or source proof missing): ' +
      [...gaps].map(([tool, gap]) => tool + ' × ' + gap.count + ' since ' + gap.first).join(', ') +
      '. Read the present record, mail, file, topic or knowledge entry with workspace_read. Never repeat a write.',
    latest.length && '## Recent steps in full\n' + latest.join('\n\n'),
  ].filter(Boolean).join('\n\n')
}

// The name of the entry itself, not of its board, its company or the sender of a mail.
const ownTitle = /^(?:title|subject|headline|name|display_name|full_name|file_?name|original_filename)$/i

/** Only records with their own checked address can leave a partly denied page.
 * Do not copy the old outer summary, totals, excerpts, or citation tables:
 * each can still contain material from a removed record. */
export function partialCompactPage(tool: string, value: unknown, required: ReadonlySet<string>, closed: ReadonlySet<string>, cite?: CitationHeading) {
  const object = (part: unknown): Record<string, unknown> | undefined =>
    part && typeof part === 'object' && !Array.isArray(part) ? part as Record<string, unknown> : undefined
  const decode = (part: unknown) => object(typeof part === 'string' ? parseExactJson(part)?.value : part)
  const root = decode(value)
  if (!root || root.error_code || root.status === 'error') return
  const page = root.result != null ? decode(root.result) : root
  if (!page) return
  const actions = backgroundShape(root) === 'actions'
  const key = (ref: string) => /^T[1-9]\d*$/.test(ref) ? 'topic:' + ref.slice(1)
    : actions ? ref.replace(/^agent_session_step:/, 'background_action:') : ref
  const denied = new Set([...closed].map(key)), known = new Set([...required].map(key))
  const accounted = new Set<string>()
  const groups: { name?: string; rows: { row: Record<string, unknown>; ref: string; refs: Set<string> }[] }[] = []
  // A neighbour that repeats a refused entry goes too: its whole text, its address, or all the words of its title.
  // One shared word proves nothing: every entry shown rests on sources of its own that are open.
  const hidden = new Set<string>(), titles: string[][] = []
  const normal = (text: string) => text.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim()
  const words = (text: string) => normal(text).match(/[\p{L}\p{M}\p{N}]+/gu) ?? []
  for (const ref of denied) {
    if (ref === 'unconfirmed_record') continue
    hidden.add(normal(ref))
    if (ref.startsWith('topic:')) titles.push(['t' + ref.slice(6)])
    else if (ref.includes(':')) hidden.add(normal(ref.slice(ref.indexOf(':') + 1)))
  }
  /** The texts of a refused entry at any depth, and the title of the entry itself or of a refused one inside it. The
   * people of a refused mail also stand in the readable ones. */
  function remember(value: unknown, field = '', title = false, own = true) {
    if (Array.isArray(value)) for (const child of value) remember(child, field, title, own)
    else if (typeof value === 'object' && value) {
      const address = recordAddress(value as Record<string, unknown>)
      const named = own || !!address && denied.has(key(address))
      for (const [name, child] of Object.entries(value)) remember(child, name, title || named && ownTitle.test(name), false)
    } else if (typeof value === 'string' && normal(value)) {
      if (title && words(value).length) titles.push(words(value))
      if (title || /text|content|body|excerpt|snippet|summary|^id$|^value$/i.test(field)) hidden.add(normal(value))
    }
  }
  let missing = 0, unconfirmed = 0, sections = 0, kept = 0
  function select(rows: unknown[], name?: string) {
    const group: typeof groups[number] = { name, rows: [] }
    groups.push(group)
    for (const raw of rows) {
      const row = object(raw)
      const matches = typeof row?.id === 'string' ? [...known].filter(k => k.endsWith(':' + row.id)) : []
      const ref = row && (recordAddress(row) ?? (matches.length === 1 ? matches[0] : undefined))
      const refs = new Set<string>()
      embeddedSources(row, refs)
      if (ref) refs.add(ref)
      const blocked = [...refs].map(key).filter(source => denied.has(source))
      for (const source of blocked) accounted.add(source)
      if (!ref || !known.has(key(ref)) || [...refs].some(other => !known.has(key(other)))) {
        unconfirmed++
        accounted.add('unconfirmed_record')
        remember(raw)
      } else if (blocked.length) {
        missing++
        remember(raw)
      } else group.rows.push({ row, ref, refs })
    }
  }
  if (tool === 'my_topics') {
    if (typeof root.topic !== 'string' || denied.has(key(root.topic)) || !Array.isArray(root.open_topics)) return
    const { open_topics, ...receipt } = root
    select([receipt])
    select(open_topics, 'Related topics')
  } else if (tool === 'workspace_read' && Array.isArray(page.records)) {
    const shape = object(page.read_adapter_meta)?.query_shape
    if (shape === 'current_state.open_and_new') {
      for (const section of page.records) for (const [name, part] of Object.entries(object(section) ?? {})) {
        const list = object(part)?.records
        if (Array.isArray(list)) select(list, name)
        else {
          sections++
          remember(part)
          const refs = new Set<string>()
          embeddedSources(part, refs)
          for (const ref of refs) if (denied.has(key(ref))) accounted.add(key(ref))
        }
      }
    } else if (shape === 'chat.transcript') {
      // A transcript record is a thread. Disclose each message with just
      // its own disposition. Never reuse a thread-wide excerpt or count.
      for (const raw of page.records) {
        const thread = object(raw)
        if (!thread || typeof thread.ref !== 'string' || !Array.isArray(thread.messages)) return
        // What was learned from a message is an entry of its own. When it was withdrawn, the message stays.
        const dispositions = (Array.isArray(thread.knowledge_disposition) ? thread.knowledge_disposition : []).filter(item => {
          const refs = new Set<string>()
          embeddedSources({ ...object(item), source_message_ref: undefined }, refs)
          const blocked = [...refs].map(key).filter(ref => denied.has(ref))
          for (const ref of blocked) accounted.add(ref)
          if (blocked.length) missing++
          return !blocked.length
        })
        select(thread.messages.map(value => {
          const message = object(value)
          if (typeof message?.ref !== 'string') return
          const own = dispositions.filter(item => object(item)?.source_message_ref === message.ref)
          return { ...message, thread_ref: thread.ref, ...(own.length ? { knowledge_disposition: own } : {}) }
        }))
      }
    } else select(page.records)
  }
  if ([...denied].some(ref => !accounted.has(ref))) return
  const blocks: string[] = [], shown = new Set<string>()
  function overlaps(value: unknown) {
    const text = normal(JSON.stringify(value)), present = new Set(words(text))
    return [...hidden].some(term => text.includes(term)) || titles.some(title => title.every(word => present.has(word)))
  }
  // Inspect neighbours after collecting every refusal, even those on later pages of an overview.
  for (const group of groups) {
    const visible: unknown[] = []
    for (const { row, ref, refs } of group.rows) {
      if (overlaps(row) || group.name && overlaps(group.name)) { missing++; continue }
      for (const ref of refs) shown.add(key(ref))
      // A sign is issued only for a row that is finally shown.
      const sign = cite?.sign?.(ref) ?? (typeof row.thread_ref === 'string' ? cite?.sign?.(row.thread_ref) : undefined)
      visible.push(sign ? sign + ' ' + compactToolText(row) : row)
      kept++
    }
    if (visible.length) blocks.push((group.name ? group.name + '\n' : '') + compactToolText(visible))
    else if (group.name) sections++
  }
  if (!kept || !(missing || unconfirmed || sections)) return
  return { text: blocks.join('\n\n'), missing, kept, unconfirmed, sections, shown }
}
