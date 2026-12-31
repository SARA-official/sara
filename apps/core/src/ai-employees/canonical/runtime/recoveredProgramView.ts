// Use the independently admitted host result when a program returns a string
// or a reduction instead of its original page. Never parse that text as evidence.
import type { CitationHeading } from '../session/knowledgeCitations'
import type { BoundHostRead } from '../sdk/hostReadEvidence'
import { object } from '../sdk/returnedPages'
import { literal } from '../start/firstInputMarkdown'
import { failureText } from './failureText'
import type { JavaScriptFailure } from '../../../playground/javascriptContract'
import { searchContent } from './searchContent'
import { hidePositions, returnedEvidence } from './returnedEvidence'

function supports(read: BoundHostRead) {
  const operation = read.operation
  return operation === 'get_my_capabilities' || operation === 'knowledge.search' || operation === 'knowledge.changes' || operation === 'mail.latest' ||
    operation === 'workspace_read' || operation === 'data.query' && (!read.host.page ||
      object(read.host.page.read_adapter_meta) && !(object(read.host.page.requested) && read.host.page.requested.select === 'count'))
}

type KnowledgeRefs = ReadonlyMap<number, readonly (string | null)[]>
/** How the host saw the program end. Never derived from guest output. */
export type ProgramEnd = { result?: unknown; incomplete: boolean; reasons?: string[]; readHints?: string[]; failure?: JavaScriptFailure; unwritten?: readonly string[] } & Partial<Omit<ProgramWrites, 'held'>>

/** What became of the writes a program asked for. A held one never started, an open one has no confirmed outcome. */
export type ProgramWrites = { held: readonly string[]; made: readonly string[]; open: readonly string[]; rulesChanged: boolean }

export function heldWritesText({ held, made = [], open = [], rulesChanged = false }: Partial<ProgramWrites>) {
  if (!held?.length) return ''
  const why = rulesChanged ? 'a rule or preference changed after you wrote this program' : 'a read requested before this program failed'
  const next = rulesChanged ? 'Read the lists as they are now and decide again.' : 'Check that read before writing again.'
  if (!made.length && !open.length)
    return `NOT WRITTEN: ${held.join(', ')}. Nothing was saved, because ${why}. Any program text claiming a save is wrong. ${next}`
  return [`NOT WRITTEN: ${held.join(', ')}, because ${why}.`,
    made.length && `WRITTEN: ${made.join(', ')}. Do not repeat it.`,
    open.length && `NO CONFIRMED OUTCOME: ${open.join(', ')}. Check it before writing it again.`,
    'Any program text claiming more than this is wrong.', next].filter(Boolean).join(' ')
}

/** Where and why a program stopped. Call it only after the sources of the program were checked: a program can
 * put what it read into the error it throws. A rejection of ours is already among the hints. */
export function programFailureText(failure: JavaScriptFailure | undefined, hints: readonly string[] = []) {
  if (!failure) return ''
  const place = [failure.line && 'at line ' + failure.line, failure.name && failure.name !== 'Error' && 'with ' + failure.name].filter(Boolean).join(' ')
  return ['The program stopped' + (place && ' ' + place) + (hints.includes(failure.text) ? '.' : ': ' + failure.text.replace(/\s+/g, ' ').trim().replace(/[.]?$/, '.')),
    failure.missing?.length && `${failure.missing.map(name => 'sara.' + name).join(', ')} does not exist.`].filter(Boolean).join(' ')
}

const states = {
  served: 'returned data', empty: 'returned no rows', time_limit: 'interrupted by a time limit',
  failed: 'failed', unreturned: 'without a returned page', denied: 'denied', unverified: 'unverified',
}
type Block = { state: keyof typeof states; partial: boolean; text: string }

function hostBlock(read: BoundHostRead, stopped: boolean, cite?: CitationHeading, refs?: KnowledgeRefs): Block {
  const { host, ...origin } = read
  const { page, status } = host
  // Say which read this was. Two searches of one program differ only in their question.
  const selectors = object(read.workspaceScope?.selectors) ? read.workspaceScope.selectors : {}
  const name = ['Read ' + read.call, read.operation, (read.operation === 'workspace_read' || read.operation === 'data.query') && read.workspaceScope?.entity,
    read.resumeCursor && 'continued page',
    typeof selectors.question === 'string' && literal(searchContent(selectors.question))].filter(Boolean).join(' · ')
  const gap = (state: Block['state'], text: string): Block => ({ state, partial: true, text })
  if (status === 'denied') return gap('denied', name + ' · denied. The source was not authorized. Do not retry.')
  if (status === 'failed') {
    // The host consumes a cursor only together with a delivered page. A continuation that the
    // program's end interrupted therefore still has its position.
    const resume = read.nextCursor && (read.nextCursor !== read.resumeCursor || stopped && !host.code && !read.reason)
      ? ' Repeat identical arguments with outer nextCursor="previous".' : ''
    // A stopped program can leave a read without any host outcome. Do not call that a source failure.
    if (stopped && !host.code && !read.reason) return gap('unreturned', name +
      ' · no page returned. The read failed or was unfinished when the program stopped. Coverage unknown. No absence established.' + resume)
    const code = host.code && /^[A-Z_]{1,60}$/i.test(host.code) ? ' · ' + failureText(host.code) : ''
    // Only the host's validation message can explain a rejected form. Never use guest text or a denied page.
    const correction = (host.code === 'SCHEMA_VALIDATION_FAILED' || host.code === 'VALIDATION_ERROR') && read.reason && read.reason !== host.code
      ? ' ' + literal(searchContent(read.reason.replace(/^\[[A-Z_]+\] /, ''))) : ''
    return gap(host.code === 'time_limit' ? 'time_limit' : 'failed',
      name + ' · failed' + code + '.' + correction + ' Coverage unknown. No absence established.' + resume)
  }
  if (page) {
    const partial = !read.complete || Boolean(read.nextCursor)
    if (read.operation === 'get_my_capabilities' && Array.isArray(page.items) && page.items.every(object) &&
        page.items.every(item => typeof item.operation === 'string')) {
      return { state: 'served', partial, text: ['## SDK catalogue · available in this run · no underlying records read',
        ...page.items.map(item => '- ' + literal(String(item.operation)) +
          (typeof item.description === 'string' ? ' · ' + literal(searchContent(item.description)) : ''))].join('\n') }
    }
    let unverified = false
    const text = returnedEvidence({ operation: 'code.run', reads: [origin],
      result: { result: { original: { status:'fulfilled', value:page } } },
      delivery_coverage: { complete_for_request: !partial },
    }, [{call:read.call,label:'original'}], cite, refs, failures => { unverified = failures > 0 })
    if (text) return { state: unverified ? 'unverified' : status, partial: partial || unverified,
      text: [name + (status === 'empty' ? ' · empty' : ''),
        partial || unverified ? 'Coverage of this read is partial. Absence is unverified.' : 'This read covered its requested scope.',
        text].join('\n') }
    if (status === 'empty') return { state: 'empty', partial, text: name + ' · empty. Zero rows in this authorized window. No wider absence established.' }
  }
  return gap('unverified', name + ' · invalid_result_shape. The page could not be verified. No absence established.')
}

// The program's end and each read's outcome are separate facts. State both once.
function programStatus(end: ProgramEnd, blocks: Block[]) {
  const returned = Object.hasOwn(end, 'result')
  const reasons = end.reasons?.length ? ' · ' + literal(end.reasons.map(failureText).join(', ')) : ''
  const partial = blocks.filter(block => block.partial && (block.state === 'served' || block.state === 'empty')).length
  const tally = Object.entries(states).flatMap(([state, label]) => {
    const count = blocks.filter(block => block.state === state).length
    return count ? [count + ' ' + label] : []
  }).join(', ')
  return ['## Program status',
    returned ? 'The program returned a result' + reasons + '.'
      : 'The program stopped before returning a result' + reasons + '. Its remaining steps and calculations did not finish.',
    'Reads started: ' + blocks.length + '. ' + tally + '.' + (partial ? ' Returned reads with partial coverage: ' + partial + '.' : ''),
    !returned || end.incomplete || blocks.some(block => block.partial)
      ? 'The program as a whole is incomplete. Use the returned reads and name the missing parts. A time limit stated for one read applies to that read only.'
      : 'All reads covered their requested scope.',
    end.failure && literal(searchContent(programFailureText(end.failure, end.readHints))),
    end.readHints?.length && 'Rejected before a read started: ' + literal(end.readHints.join(' ')),
    !returned && end.reasons?.includes('wall_time_limit') &&
      'The 30 s limit covers the whole program. Independent reads started together in one Promise.allSettled overlap and share that time. Reads not listed here were never started and did not fail.',
  ].filter(Boolean).join('\n')
}

// A program may also compute a count or a comparison. Preserve those values
// separately. Serialized pages are replaced by the original, never re-authorized.
function computation(value: unknown): string {
  if (typeof value === 'string') {
    if (/^\s*[[{]/.test(value)) {
      // A failure caught before dispatch has no read receipt. Keep the
      // diagnostic as a guest report, never as an authorization decision.
      try {
        const reported: unknown = JSON.parse(value)
        if (object(reported) && reported.status === 'rejected' && object(reported.reason) &&
            typeof reported.reason.code === 'string' && /^SDK_[A-Z_]+$/.test(reported.reason.code))
          return 'Program reported rejection · ' + literal(reported.reason.code)
      } catch { /* An incomplete serialization is represented by its host read. */ }
      return ''
    }
    return literal(searchContent(value))
  }
  if (Array.isArray(value)) return value.map(computation).filter(Boolean).join('\n')
  if (object(value)) {
    if (Array.isArray(value.items) || value.status === 'fulfilled' && object(value.value) && Array.isArray(value.value.items)) return ''
    return Object.entries(value).flatMap(([key, item]) => {
      const shown = computation(item)
      return shown ? [literal(searchContent(key)) + ' · ' + shown] : []
    }).join('\n')
  }
  return value == null ? '' : String(value)
}

export function recoveredProgramView(reads: BoundHostRead[], guest: unknown, cite?: CitationHeading, refs?: KnowledgeRefs,
  end?: ProgramEnd) {
  const unwritten = heldWritesText({ ...end, held: end?.unwritten })
  // Reads without a view of their own keep the raw receipt. It carries the same message.
  if (!reads.length || !reads.every(supports)) return
  const stopped = Boolean(end && !Object.hasOwn(end, 'result'))
  const blocks = reads.map(read => hostBlock(read, stopped, cite, refs))
  const shape = reads.some(read => read.host.shape === 'invalid_result_shape')
  const reported = computation(guest)
  const text = ['# SDK host reads',
    shape ? 'invalid_result_shape in program output. The original host reads below supersede the serialized excerpts. Return pages intact.'
      : 'Source evidence comes from the original host reads. Program selections do not establish coverage.',
    unwritten, end && programStatus(end, blocks),
    'Dated source reports are evidence about their subject, not receipts for these operations.',
    ...blocks.map(block => block.text),reported && '## Separate program calculation · unverified\n' + reported].filter(Boolean).join('\n\n')
  return hidePositions(text, reads.flatMap(read => [read.nextCursor, read.resumeCursor]))
}
