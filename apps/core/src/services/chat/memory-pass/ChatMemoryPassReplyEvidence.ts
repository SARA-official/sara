import { hasProgramReadIssue } from '../../atomic-units/ProgramMemoryEvidence'
import { originalQuote } from '../../atomic-units/OriginalQuote'
import type { MemoryCommitProposal, MemoryCommitSource } from '../../atomic-units/MemoryCommitService'
import { redactSensitiveText } from '../../logging/SensitiveLogRedaction'
import type { ChatMemoryPassSource } from './ChatMemoryPassTrigger'

export interface MemoryPassReplyEvidence {
  source: ChatMemoryPassSource
  sources: readonly MemoryCommitSource[]
  withheld: { replies: ReadonlySet<string>; steps: ReadonlySet<string> }
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/** Recover an exact raw assistant span across one Markdown bold pair in a single source projection. */
function exactAssistantBoldSpan(content: string, quote: string): string | undefined {
  if (!quote || content.includes(quote)) return undefined
  const codeRanges: Array<[number, number]> = []
  const lines = [...content.matchAll(/.*(?:\n|$)/gu)]
  let fence: { character: '`' | '~'; length: number; start: number } | undefined
  for (const line of lines) {
    const text = line[0]!.replace(/\n$/u, '')
    const at = line.index!
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(text)
    if (fence) {
      const close = new RegExp(`^ {0,3}${fence.character === '`' ? '`' : '~'}{${fence.length},}\\s*$`, 'u')
      if (close.test(text)) {
        codeRanges.push([fence.start, at + text.length])
        fence = undefined
      }
    } else if (marker && (marker[1]![0] !== '`' || !marker[2]!.includes('`'))) {
      fence = { character: marker[1]![0] as '`' | '~', length: marker[1]!.length, start: at }
    }
  }
  if (fence) codeRanges.push([fence.start, content.length])
  codeRanges.sort((left, right) => left[0] - right[0])
  const isInRanges = (at: number, ranges: Array<[number, number]>) => {
    let low = 0, high = ranges.length
    while (low < high) {
      const mid = (low + high) >>> 1
      if (ranges[mid]![0] <= at) low = mid + 1
      else high = mid
    }
    const range = ranges[low - 1]
    return !!range && at < range[1]
  }
  const ticks = [...content.matchAll(/`+/gu)].map(match => ({ at: match.index!, length: match[0].length }))
  for (let i = 0; i < ticks.length; i++) {
    const open = ticks[i]!
    if (isInRanges(open.at, codeRanges)) continue
    const close = ticks.slice(i + 1).find(item => open.length >= 3 ? item.length >= open.length : item.length === open.length)
    if (close) {
      codeRanges.push([open.at, close.at + close.length])
      i = ticks.indexOf(close)
    }
  }
  codeRanges.sort((left, right) => left[0] - right[0])
  const inCode = (at: number) => isInRanges(at, codeRanges)
  const escaped = (at: number) => {
    let slashes = 0
    for (let index = at - 1; index >= 0 && content[index] === '\\'; index--) slashes++
    return slashes % 2 === 1
  }
  const marks: number[] = []
  for (const match of content.matchAll(/\*+/gu)) {
    const at = match.index!
    if (inCode(at) || escaped(at)) continue
    if (match[0].length !== 2) return undefined
    marks.push(at)
  }
  if (!marks.length || marks.length % 2 !== 0) return undefined
  const pairs: Array<{ open: number; close: number }> = []
  for (let i = 0; i < marks.length; i += 2) {
    const open = marks[i]!, close = marks[i + 1]!
    const body = content.slice(open + 2, close)
    if (close <= open + 2 || /\s/u.test(content[open + 2]!) || /\s/u.test(content[close - 1]!) || /\r?\n[ \t]*\r?\n/u.test(body)) return undefined
    pairs.push({ open, close })
  }
  const removed = new Set(pairs.flatMap(({ open, close }) => [open, open + 1, close, close + 1]))
  let visible = ''
  const rawOffsets: number[] = []
  for (let at = 0; at < content.length; at++) if (!removed.has(at)) {
    visible += content[at]!
    rawOffsets.push(at)
  }
  const start = visible.indexOf(quote)
  if (start < 0 || visible.indexOf(quote, start + 1) >= 0) return undefined
  const rawStart = rawOffsets[start]!, rawEnd = rawOffsets[start + quote.length - 1]! + 1
  const omitted = pairs.flatMap(pair => [
    ...(pair.open >= rawStart && pair.open < rawEnd ? [{ marker: 'open' as const, pair }] : []),
    ...(pair.close >= rawStart && pair.close < rawEnd ? [{ marker: 'close' as const, pair }] : []),
  ])
  if (omitted.length === 1) {
    const { marker, pair } = omitted[0]!
    if (marker === 'open' && !(rawStart < pair.open && rawEnd <= pair.close)) return undefined
    if (marker === 'close' && !(rawStart > pair.open && rawEnd > pair.close + 2)) return undefined
  } else if (omitted.length !== 2 || omitted[0]!.pair !== omitted[1]!.pair ||
      omitted[0]!.marker !== 'open' || omitted[1]!.marker !== 'close' ||
      !(rawStart < omitted[0]!.pair.open && rawEnd > omitted[0]!.pair.close + 2)) return undefined
  return content.slice(rawStart, rawEnd)
}

// Only fresh proposals bearing the neutral marker reach this function.
// An explicit legacy ref, including a contradiction, stays the writer's responsibility.
export function resultNoteRef(entry: MemoryCommitProposal, evidence?: MemoryPassReplyEvidence): { ref?: string; quote?: string; reason?: 'quote_not_in_source' } {
  const [anchor] = entry.sources
  if (!evidence || entry.sources.length !== 1 || !anchor || anchor.role !== 'context' || !anchor.quote?.trim() ||
      !/^[agu][0-9]{1,6}$/u.test(anchor.ref) || entry.contains_credential) return {}
  const matches = evidence.sources.filter(source => source.ref === anchor.ref)
  const source = matches[0]
  if (matches.length !== 1 || source?.type !== 'chat_message' ||
      source.role !== (anchor.ref.startsWith('a') ? 'assistant' : anchor.ref.startsWith('g') ? 'agent' : 'user') ||
      (anchor.ref === 'a0' && source.id !== evidence.source.replyMessageId) ||
      ((anchor.ref === 'g0' || anchor.ref === 'u0') && source.id !== evidence.source.userMessageId) ||
      evidence.withheld.replies.has(source.id) || redactSensitiveText(anchor.quote) !== anchor.quote) return {}
  const quote = originalQuote(source.text, anchor.quote)
  if (quote !== undefined) return { ref: 'r' + anchor.ref }
  const recoveredQuote = anchor.ref === 'a0' && source.senderClass === 'self' && !source.programDerived?.length &&
    !evidence.source.splitHistorical && !evidence.source.compactionId && !evidence.source.backgroundCheckpointId &&
    !evidence.source.ownerFeedbackNoReply && !evidence.source.ruleRepair
    ? exactAssistantBoldSpan(source.text, anchor.quote) : undefined
  return recoveredQuote === undefined
    ? { reason: 'quote_not_in_source' }
    : { ref: 'r' + anchor.ref, quote: recoveredQuote }
}

/** The server offered this exact, current answer and all of its supporting steps.
 * These checks only prepare a proposal. The writer still reopens every source. */
export function bindMemoryPassReply(entry: unknown, evidence?: MemoryPassReplyEvidence): unknown {
  if (!evidence || !object(entry) || (entry.scope !== 'thread' && entry.scope !== undefined) || entry.relation !== 'new' ||
      entry.wording !== 'inferred' || entry.instruction || entry.target || entry.contains_credential ||
      !object(entry.subject) || (entry.subject.type !== 'chat_thread' && entry.subject.type !== 'workspace') || Object.keys(entry.subject).length !== 1 ||
      !Array.isArray(entry.sources) || !entry.sources.length) return entry
  const { source, sources, withheld } = evidence
  if (source.backgroundCheckpointId || source.ownerFeedbackNoReply || source.splitHistorical || source.compactionId ||
      source.ruleRepair || withheld.replies.has(source.replyMessageId)) return entry
  const offered = (ref: string) => {
    const matches = sources.filter(item => item.ref === ref)
    return matches.length === 1 ? matches[0] : undefined
  }
  const reply = offered('a0')
  if (reply?.type !== 'chat_message' || reply.role !== 'assistant' || reply.senderClass !== 'self' || reply.id !== source.replyMessageId ||
      !reply.programDerived?.length || new Set(reply.programDerived).size !== reply.programDerived.length ||
      !reply.programDerived.every(ref => {
        const step = offered(ref)
        return step?.type === 'agent_session_step' && step.role === 'tool' && step.program?.replyId === reply.id && !withheld.steps.has(step.id)
      })) return entry
  const exact = (item: unknown, role: string) => object(item) && item.ref === reply.ref && item.role === role &&
    typeof item.quote === 'string' && originalQuote(reply.text, item.quote) !== undefined &&
    redactSensitiveText(item.quote) === item.quote
  // One of the steps supporting this answer had an actual host/read issue.
  // An exact answer anchor still supports a thread note, never independent proof.
  if (entry.kind === 'fact' && entry.derivation === 'sara_research' &&
      entry.sources.every(item => exact(item, 'statement')) &&
      reply.programDerived.some(ref => {
        const program = offered(ref)!.program!
        return program.failedProgramInReply || hasProgramReadIssue(program.reads)
      })) {
    return { ...entry, kind: 'chat_note', derivation: 'sara_note', scope: 'thread', subject: { type: 'chat_thread' },
      sources: entry.sources.map(item => ({ ...item, role: 'context' })) }
  }
  if (entry.scope !== 'thread' || entry.subject.type !== 'chat_thread') return entry
  if (entry.kind === 'chat_note' && entry.ref === 'ra0' && entry.derivation === 'sara_note' && entry.sources.length > 1 &&
      entry.sources.every(item => exact(item, 'context'))) {
    // The result-note identity covers one whole message. Multiple validated
    // anchors on that same original need only one locator, never a second write.
    return { ...entry, sources: [entry.sources[0]] }
  }
  const sender = offered('g0')
  if (entry.kind === 'fact' && entry.derivation === 'sara_research' && entry.sources.length === 1 &&
      exact(entry.sources[0], 'statement') && sender?.type === 'chat_message' && sender.id === source.userMessageId &&
      sender.role === 'agent' && sender.senderClass === 'owner_delegate' && !sources.some(item => item.ref === 'u0')) {
    // The fact schema uses workspace for thread-scoped subject matter.
    // The program writer derives the actual thread from the admitted sender.
    return { ...entry, subject: { type: 'workspace' } }
  }
  return entry
}
